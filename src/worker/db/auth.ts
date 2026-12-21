import {
  generateRandomHex,
  hashPassword,
  sha256Hex,
  timingSafeEqualStrings,
  verifyPassword,
} from "../../domain/auth/password";
import type { SessionInfo } from "../../shared/api";
import { prepareAuditStatement } from "./audit";
import { buildReferenceSeedStatements } from "./seed";

const MAX_RATE_FAILURES = 5;
const RATE_WINDOW_MS = 15 * 60 * 1000;
const RATE_LOCKOUT_MS = 15 * 60 * 1000;
const MIN_DEPLOY_SECRET_LENGTH = 16;
export const SESSION_IDLE_TIMEOUT_SECONDS = 30 * 60;
const SESSION_IDLE_TIMEOUT_MS = SESSION_IDLE_TIMEOUT_SECONDS * 1000;
const SESSION_TOUCH_INTERVAL_MS = 60 * 1000;

interface OwnerAuthRow {
  id: number;
  kdf_algorithm: string;
  kdf_iterations: number;
  kdf_salt: string;
  password_hash: string;
  auth_version: number;
}

interface SessionRow {
  id: string;
  token_hash: string;
  csrf_token: string;
  auth_version: number;
  expires_at: string;
  revoked_at: string | null;
  created_at: string;
  last_seen_at: string;
}

interface RateLimitRow {
  bucket_key: string;
  failure_count: number;
  window_started_at: string;
  locked_until: string | null;
}

export interface ActiveSessionRecord {
  session: SessionInfo;
  csrfToken: string;
  authVersion: number;
}

export interface RateLimitCheckResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

export async function buildRateLimitBucketKey(
  scope: "login" | "setup" | "recover",
  clientIp: string,
): Promise<string> {
  const normalizedIp = clientIp.trim() || "unknown";
  const digest = await sha256Hex(`${scope}:${normalizedIp}`);
  return `${scope}:${digest.slice(0, 32)}`;
}

export async function checkRateLimit(
  db: D1Database,
  bucketKey: string,
  now: Date = new Date(),
): Promise<RateLimitCheckResult> {
  const row = await db
    .prepare(
      `SELECT bucket_key, failure_count, window_started_at, locked_until
       FROM auth_rate_limits
       WHERE bucket_key = ?
       LIMIT 1`,
    )
    .bind(bucketKey)
    .first<RateLimitRow>();

  if (!row || !row.locked_until) {
    return { allowed: true, retryAfterSeconds: 0 };
  }

  const lockedUntilMs = Date.parse(row.locked_until);
  const nowMs = now.getTime();
  if (Number.isFinite(lockedUntilMs) && lockedUntilMs > nowMs) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((lockedUntilMs - nowMs) / 1000)),
    };
  }

  return { allowed: true, retryAfterSeconds: 0 };
}

export async function recordRateLimitFailure(
  db: D1Database,
  bucketKey: string,
  now: Date = new Date(),
): Promise<{ locked: boolean; retryAfterSeconds: number }> {
  const nowIso = now.toISOString();
  const nowMs = now.getTime();

  const existing = await db
    .prepare(
      `SELECT bucket_key, failure_count, window_started_at, locked_until
       FROM auth_rate_limits
       WHERE bucket_key = ?
       LIMIT 1`,
    )
    .bind(bucketKey)
    .first<RateLimitRow>();

  let nextCount = 1;
  let windowStartedAt = nowIso;

  if (existing) {
    const windowMs = Date.parse(existing.window_started_at);
    const lockedMs = existing.locked_until ? Date.parse(existing.locked_until) : 0;
    const windowActive =
      Number.isFinite(windowMs) && nowMs - windowMs < RATE_WINDOW_MS;
    const lockExpired = !existing.locked_until || lockedMs <= nowMs;

    if (windowActive && lockExpired) {
      nextCount = existing.failure_count + 1;
      windowStartedAt = existing.window_started_at;
    } else if (!lockExpired) {
      nextCount = existing.failure_count;
      windowStartedAt = existing.window_started_at;
    }
  }

  const shouldLock = nextCount >= MAX_RATE_FAILURES;
  const lockedUntil = shouldLock
    ? new Date(nowMs + RATE_LOCKOUT_MS).toISOString()
    : null;

  await db
    .prepare(
      `INSERT INTO auth_rate_limits (
         bucket_key, failure_count, window_started_at, locked_until, updated_at
       ) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(bucket_key) DO UPDATE SET
         failure_count = excluded.failure_count,
         window_started_at = excluded.window_started_at,
         locked_until = excluded.locked_until,
         updated_at = excluded.updated_at`,
    )
    .bind(bucketKey, nextCount, windowStartedAt, lockedUntil, nowIso)
    .run();

  return {
    locked: shouldLock,
    retryAfterSeconds: shouldLock ? Math.ceil(RATE_LOCKOUT_MS / 1000) : 0,
  };
}

export async function clearRateLimit(
  db: D1Database,
  bucketKey: string,
): Promise<void> {
  await db
    .prepare(`DELETE FROM auth_rate_limits WHERE bucket_key = ?`)
    .bind(bucketKey)
    .run();
}

export async function isOwnerInitialized(db: D1Database): Promise<boolean> {
  const row = await db
    .prepare(`SELECT id FROM owner_auth WHERE id = 1 LIMIT 1`)
    .first<{ id: number }>();
  return row !== null;
}

export async function readSessionTtlDays(db: D1Database): Promise<number> {
  const row = await db
    .prepare(`SELECT session_ttl_days FROM preferences WHERE id = 1 LIMIT 1`)
    .first<{ session_ttl_days: number }>();
  if (!row || row.session_ttl_days < 1) {
    return 7;
  }
  return row.session_ttl_days;
}

export interface SetupOwnerResult {
  ok: true;
  sessionToken: string;
  csrfToken: string;
  session: SessionInfo;
}

export type SetupOwnerFailure =
  | { ok: false; code: "SERVICE_UNAVAILABLE" | "FORBIDDEN" | "CONFLICT"; message: string };

/**
 * Initialize the single owner password using deployment-side bootstrap secret.
 * Atomically writes owner_auth singleton, consumes the bootstrap grant hash,
 * seeds default reference data, issues the initial session, and logs an audit event.
 */
export async function setupOwner(params: {
  db: D1Database;
  configuredBootstrapSecret: string | undefined;
  submittedBootstrapSecret: string;
  password: string;
  requestId: string;
}): Promise<SetupOwnerResult | SetupOwnerFailure> {
  const {
    db,
    configuredBootstrapSecret,
    submittedBootstrapSecret,
    password,
    requestId,
  } = params;

  const expectedSecret = configuredBootstrapSecret?.trim() ?? "";
  if (expectedSecret.length < MIN_DEPLOY_SECRET_LENGTH) {
    return {
      ok: false,
      code: "SERVICE_UNAVAILABLE",
      message: "未配置有效的部署初始化密钥 (ADMIN_BOOTSTRAP_SECRET)。",
    };
  }

  if (!(await timingSafeEqualStrings(submittedBootstrapSecret, expectedSecret))) {
    return {
      ok: false,
      code: "FORBIDDEN",
      message: "部署初始化密钥无效。",
    };
  }

  if (await isOwnerInitialized(db)) {
    return {
      ok: false,
      code: "CONFLICT",
      message: "管理员密码已初始化，禁止重复初始化。",
    };
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + SESSION_IDLE_TIMEOUT_MS).toISOString();

  const [kdf, grantHash] = await Promise.all([
    hashPassword(password),
    sha256Hex(expectedSecret),
  ]);

  const sessionId = crypto.randomUUID();
  const sessionToken = generateRandomHex(32);
  const csrfToken = generateRandomHex(32);
  const tokenHash = await sha256Hex(sessionToken);

  try {
    await db.batch([
      db
        .prepare(
          `INSERT INTO owner_auth (
             id, kdf_algorithm, kdf_iterations, kdf_salt, password_hash, auth_version, created_at, updated_at
           ) VALUES (1, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .bind(
          kdf.algorithm,
          kdf.iterations,
          kdf.saltHex,
          kdf.hashHex,
          nowIso,
          nowIso,
        ),
      db
        .prepare(
          `INSERT INTO auth_grants (
             id, grant_type, token_hash, expires_at, consumed_at, created_at
           ) VALUES (?, 'bootstrap', ?, NULL, ?, ?)`,
        )
        .bind(crypto.randomUUID(), grantHash, nowIso, nowIso),
      db
        .prepare(
          `INSERT INTO sessions (
             id, token_hash, csrf_token, auth_version, expires_at, revoked_at, created_at, last_seen_at
           ) VALUES (?, ?, ?, 1, ?, NULL, ?, ?)`,
        )
        .bind(sessionId, tokenHash, csrfToken, expiresAt, nowIso, nowIso),
      ...buildReferenceSeedStatements(db, nowIso),
      prepareAuditStatement(db, {
        actor: "owner",
        action: "auth.setup",
        entityType: "owner_auth",
        entityId: "1",
        summary: "初始化管理员密码并完成默认基础资料补缺",
        requestId,
        createdAt: nowIso,
      }),
    ]);
  } catch (error) {
    const msg = error instanceof Error ? error.message.toLowerCase() : "";
    if (msg.includes("unique") || msg.includes("constraint")) {
      return {
        ok: false,
        code: "CONFLICT",
        message: "管理员密码已初始化，禁止并发或重复初始化。",
      };
    }
    throw error;
  }

  return {
    ok: true,
    sessionToken,
    csrfToken,
    session: {
      id: sessionId,
      expiresAt,
      createdAt: nowIso,
      rememberMe: false,
      idleTimeoutSeconds: SESSION_IDLE_TIMEOUT_SECONDS,
    },
  };
}

export async function loginOwner(params: {
  db: D1Database;
  password: string;
  requestId: string;
  rememberMe?: boolean;
}): Promise<
  | { ok: true; sessionToken: string; csrfToken: string; session: SessionInfo }
  | { ok: false; code: "CONFLICT" | "UNAUTHORIZED"; message: string }
> {
  const { db, password, requestId } = params;
  const rememberMe = params.rememberMe === true;
  const owner = await db
    .prepare(
      `SELECT id, kdf_algorithm, kdf_iterations, kdf_salt, password_hash, auth_version
       FROM owner_auth
       WHERE id = 1
       LIMIT 1`,
    )
    .first<OwnerAuthRow>();

  if (!owner) {
    return {
      ok: false,
      code: "CONFLICT",
      message: "系统尚未初始化管理员密码。",
    };
  }

  const valid = await verifyPassword(password, {
    algorithm: owner.kdf_algorithm,
    iterations: owner.kdf_iterations,
    saltHex: owner.kdf_salt,
    hashHex: owner.password_hash,
  });

  if (!valid) {
    return {
      ok: false,
      code: "UNAUTHORIZED",
      message: "密码错误。",
    };
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt = rememberMe
    ? new Date(
        now.getTime() + (await readSessionTtlDays(db)) * 24 * 60 * 60 * 1000,
      ).toISOString()
    : new Date(now.getTime() + SESSION_IDLE_TIMEOUT_MS).toISOString();

  const sessionId = crypto.randomUUID();
  const sessionToken = generateRandomHex(32);
  const csrfToken = generateRandomHex(32);
  const tokenHash = await sha256Hex(sessionToken);

  await db.batch([
    db
      .prepare(
        `INSERT INTO sessions (
           id, token_hash, csrf_token, auth_version, expires_at, revoked_at, created_at, last_seen_at
         ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .bind(
        sessionId,
        tokenHash,
        csrfToken,
        owner.auth_version,
        expiresAt,
        nowIso,
        nowIso,
      ),
    prepareAuditStatement(db, {
      actor: "owner",
      action: "auth.login",
      entityType: "session",
      entityId: sessionId,
      summary: "管理员登录成功",
      requestId,
      createdAt: nowIso,
    }),
  ]);

  return {
    ok: true,
    sessionToken,
    csrfToken,
    session: {
      id: sessionId,
      expiresAt,
      createdAt: nowIso,
      rememberMe,
      idleTimeoutSeconds: rememberMe ? null : SESSION_IDLE_TIMEOUT_SECONDS,
    },
  };
}

export async function verifyActiveSession(
  db: D1Database,
  rawSessionToken: string | undefined,
  now: Date = new Date(),
): Promise<ActiveSessionRecord | null> {
  if (!rawSessionToken || rawSessionToken.trim().length < 32) {
    return null;
  }

  const tokenHash = await sha256Hex(rawSessionToken.trim());
  const row = await db
    .prepare(
      `SELECT s.id, s.token_hash, s.csrf_token, s.auth_version, s.expires_at, s.revoked_at, s.created_at, s.last_seen_at,
              o.auth_version AS current_auth_version
       FROM sessions s
       INNER JOIN owner_auth o ON o.id = 1
       WHERE s.token_hash = ?
       LIMIT 1`,
    )
    .bind(tokenHash)
    .first<SessionRow & { current_auth_version: number }>();

  if (!row || row.revoked_at !== null) {
    return null;
  }

  if (row.auth_version !== row.current_auth_version) {
    return null;
  }

  const nowMs = now.getTime();
  const expiresMs = Date.parse(row.expires_at);
  if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
    return null;
  }

  const lastSeenMs = Date.parse(row.last_seen_at);
  const isIdleSession =
    Number.isFinite(lastSeenMs) &&
    expiresMs - lastSeenMs <= SESSION_IDLE_TIMEOUT_MS + 60_000;

  if (isIdleSession && nowMs - lastSeenMs >= SESSION_IDLE_TIMEOUT_MS) {
    return null;
  }

  let effectiveExpiresAt = row.expires_at;
  if (!Number.isFinite(lastSeenMs) || nowMs - lastSeenMs >= SESSION_TOUCH_INTERVAL_MS) {
    const nowIso = now.toISOString();
    try {
      if (isIdleSession) {
        effectiveExpiresAt = new Date(nowMs + SESSION_IDLE_TIMEOUT_MS).toISOString();
        await db
          .prepare(
            `UPDATE sessions
             SET last_seen_at = ?, expires_at = ?
             WHERE id = ? AND revoked_at IS NULL`,
          )
          .bind(nowIso, effectiveExpiresAt, row.id)
          .run();
      } else {
        await db
          .prepare(
            `UPDATE sessions
             SET last_seen_at = ?
             WHERE id = ? AND revoked_at IS NULL`,
          )
          .bind(nowIso, row.id)
          .run();
      }
    } catch {
      // Never block read/maintenance checks if session touch write fails transiently
    }
  }

  return {
    session: {
      id: row.id,
      expiresAt: effectiveExpiresAt,
      createdAt: row.created_at,
      rememberMe: !isIdleSession,
      idleTimeoutSeconds: isIdleSession ? SESSION_IDLE_TIMEOUT_SECONDS : null,
    },
    csrfToken: row.csrf_token,
    authVersion: row.auth_version,
  };
}

export async function verifyOwnerCurrentPassword(
  db: D1Database,
  password: string,
): Promise<boolean> {
  const owner = await db
    .prepare(
      `SELECT id, kdf_algorithm, kdf_iterations, kdf_salt, password_hash, auth_version
       FROM owner_auth
       WHERE id = 1
       LIMIT 1`,
    )
    .first<OwnerAuthRow>();

  if (!owner) {
    return false;
  }

  return verifyPassword(password, {
    algorithm: owner.kdf_algorithm,
    iterations: owner.kdf_iterations,
    saltHex: owner.kdf_salt,
    hashHex: owner.password_hash,
  });
}

export async function revokeSingleSession(
  db: D1Database,
  sessionId: string,
  requestId: string,
): Promise<void> {
  const nowIso = new Date().toISOString();
  await db.batch([
    db
      .prepare(
        `UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`,
      )
      .bind(nowIso, sessionId),
    prepareAuditStatement(db, {
      actor: "owner",
      action: "auth.logout",
      entityType: "session",
      entityId: sessionId,
      summary: "管理员退出当前会话",
      requestId,
      createdAt: nowIso,
    }),
  ]);
}

export async function revokeAllSessions(
  db: D1Database,
  requestId: string,
): Promise<void> {
  const nowIso = new Date().toISOString();
  await db.batch([
    db
      .prepare(`UPDATE sessions SET revoked_at = ? WHERE revoked_at IS NULL`)
      .bind(nowIso),
    prepareAuditStatement(db, {
      actor: "owner",
      action: "auth.sessions.revoke_all",
      entityType: "owner_auth",
      entityId: "1",
      summary: "清除全部管理员会话",
      requestId,
      createdAt: nowIso,
    }),
  ]);
}

/**
 * Change owner password, atomically incrementing auth_version, revoking all prior
 * sessions, and issuing a fresh rotated session for the active caller.
 */
export async function changeOwnerPassword(params: {
  db: D1Database;
  currentPassword: string;
  newPassword: string;
  requestId: string;
  rememberMe?: boolean;
}): Promise<
  | { ok: true; sessionToken: string; csrfToken: string; session: SessionInfo }
  | { ok: false; code: "UNAUTHORIZED" | "CONFLICT"; message: string }
> {
  const { db, currentPassword, newPassword, requestId } = params;
  const rememberMe = params.rememberMe === true;
  const owner = await db
    .prepare(
      `SELECT id, kdf_algorithm, kdf_iterations, kdf_salt, password_hash, auth_version
       FROM owner_auth
       WHERE id = 1
       LIMIT 1`,
    )
    .first<OwnerAuthRow>();

  if (!owner) {
    return {
      ok: false,
      code: "CONFLICT",
      message: "系统尚未初始化管理员密码。",
    };
  }

  const valid = await verifyPassword(currentPassword, {
    algorithm: owner.kdf_algorithm,
    iterations: owner.kdf_iterations,
    saltHex: owner.kdf_salt,
    hashHex: owner.password_hash,
  });

  if (!valid) {
    return {
      ok: false,
      code: "UNAUTHORIZED",
      message: "当前密码校验失败。",
    };
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const nextAuthVersion = owner.auth_version + 1;
  const expiresAt = rememberMe
    ? new Date(
        now.getTime() + (await readSessionTtlDays(db)) * 24 * 60 * 60 * 1000,
      ).toISOString()
    : new Date(now.getTime() + SESSION_IDLE_TIMEOUT_MS).toISOString();

  const kdf = await hashPassword(newPassword);
  const sessionId = crypto.randomUUID();
  const sessionToken = generateRandomHex(32);
  const csrfToken = generateRandomHex(32);
  const tokenHash = await sha256Hex(sessionToken);

  const guardId = crypto.randomUUID();
  try {
    await db.batch([
      db
        .prepare(
          `INSERT INTO _d1_guards (id, must_be_one)
           SELECT ?, CASE WHEN (SELECT auth_version FROM owner_auth WHERE id = 1) = ? THEN 1 ELSE 0 END`,
        )
        .bind(guardId, owner.auth_version),
      db
        .prepare(
          `UPDATE owner_auth
           SET kdf_algorithm = ?,
               kdf_iterations = ?,
               kdf_salt = ?,
               password_hash = ?,
               auth_version = ?,
               updated_at = ?
           WHERE id = 1 AND auth_version = ?`,
        )
        .bind(
          kdf.algorithm,
          kdf.iterations,
          kdf.saltHex,
          kdf.hashHex,
          nextAuthVersion,
          nowIso,
          owner.auth_version,
        ),
      db
        .prepare(`UPDATE sessions SET revoked_at = ? WHERE revoked_at IS NULL`)
        .bind(nowIso),
      db
        .prepare(
          `INSERT INTO sessions (
             id, token_hash, csrf_token, auth_version, expires_at, revoked_at, created_at, last_seen_at
           ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
        )
        .bind(
          sessionId,
          tokenHash,
          csrfToken,
          nextAuthVersion,
          expiresAt,
          nowIso,
          nowIso,
        ),
      db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(guardId),
      prepareAuditStatement(db, {
        actor: "owner",
        action: "auth.password.change",
        entityType: "owner_auth",
        entityId: "1",
        summary: "修改管理员密码并撤销旧会话",
        requestId,
        createdAt: nowIso,
      }),
    ]);
  } catch (err) {
    const msg = err instanceof Error ? err.message.toLowerCase() : "";
    if (msg.includes("check") || msg.includes("constraint")) {
      return {
        ok: false,
        code: "CONFLICT",
        message: "密码状态已变更，请重试。",
      };
    }
    throw err;
  }

  return {
    ok: true,
    sessionToken,
    csrfToken,
    session: {
      id: sessionId,
      expiresAt,
      createdAt: nowIso,
      rememberMe,
      idleTimeoutSeconds: rememberMe ? null : SESSION_IDLE_TIMEOUT_SECONDS,
    },
  };
}

/**
 * Controlled one-time deployment-side password recovery (D197, D260, AC-H07).
 * Enforces:
 * - deployment secret configured & >= 16 chars
 * - optional ADMIN_RECOVERY_EXPIRES_AT valid & unexpired
 * - atomic UNIQUE(grant_type, token_hash) insertion so reuse & concurrency both fail
 * - revokes all prior sessions on success
 */
export async function recoverOwnerPassword(params: {
  db: D1Database;
  configuredRecoverySecret: string | undefined;
  configuredRecoveryExpiresAt: string | undefined;
  submittedRecoverySecret: string;
  newPassword: string;
  requestId: string;
}): Promise<
  | { ok: true }
  | {
      ok: false;
      code: "SERVICE_UNAVAILABLE" | "FORBIDDEN" | "CONFLICT";
      message: string;
    }
> {
  const {
    db,
    configuredRecoverySecret,
    configuredRecoveryExpiresAt,
    submittedRecoverySecret,
    newPassword,
    requestId,
  } = params;

  const expectedSecret = configuredRecoverySecret?.trim() ?? "";
  if (expectedSecret.length < MIN_DEPLOY_SECRET_LENGTH) {
    return {
      ok: false,
      code: "SERVICE_UNAVAILABLE",
      message: "部署侧未启用一次性密码恢复凭据 (ADMIN_RECOVERY_SECRET)。",
    };
  }

  const now = new Date();
  let expiresAtIso: string | null = null;
  if (configuredRecoveryExpiresAt && configuredRecoveryExpiresAt.trim().length > 0) {
    const parsedMs = Date.parse(configuredRecoveryExpiresAt.trim());
    if (!Number.isFinite(parsedMs)) {
      return {
        ok: false,
        code: "SERVICE_UNAVAILABLE",
        message: "恢复凭据有效期配置无效。",
      };
    }
    if (parsedMs <= now.getTime()) {
      return {
        ok: false,
        code: "FORBIDDEN",
        message: "恢复凭据已过期，请从部署侧重新签发新凭据。",
      };
    }
    expiresAtIso = new Date(parsedMs).toISOString();
  }

  if (!(await timingSafeEqualStrings(submittedRecoverySecret, expectedSecret))) {
    return {
      ok: false,
      code: "FORBIDDEN",
      message: "一次性恢复凭据无效。",
    };
  }

  const owner = await db
    .prepare(`SELECT id, auth_version FROM owner_auth WHERE id = 1 LIMIT 1`)
    .first<{ id: number; auth_version: number }>();

  if (!owner) {
    return {
      ok: false,
      code: "CONFLICT",
      message: "系统尚未初始化，请使用初始化引导流程。",
    };
  }

  const nowIso = now.toISOString();
  const [kdf, grantHash] = await Promise.all([
    hashPassword(newPassword),
    sha256Hex(expectedSecret),
  ]);

  try {
    await db.batch([
      db
        .prepare(
          `INSERT INTO auth_grants (
             id, grant_type, token_hash, expires_at, consumed_at, created_at
           ) VALUES (?, 'recovery', ?, ?, ?, ?)`,
        )
        .bind(crypto.randomUUID(), grantHash, expiresAtIso, nowIso, nowIso),
      db
        .prepare(
          `UPDATE owner_auth
           SET kdf_algorithm = ?,
               kdf_iterations = ?,
               kdf_salt = ?,
               password_hash = ?,
               auth_version = auth_version + 1,
               updated_at = ?
           WHERE id = 1`,
        )
        .bind(kdf.algorithm, kdf.iterations, kdf.saltHex, kdf.hashHex, nowIso),
      db
        .prepare(`UPDATE sessions SET revoked_at = ? WHERE revoked_at IS NULL`)
        .bind(nowIso),
      prepareAuditStatement(db, {
        actor: "owner",
        action: "auth.recover",
        entityType: "owner_auth",
        entityId: "1",
        summary: "通过部署侧一次性恢复凭据重设管理员密码并清除全部会话",
        requestId,
        createdAt: nowIso,
      }),
    ]);
  } catch (error) {
    const msg = error instanceof Error ? error.message.toLowerCase() : "";
    if (msg.includes("unique") || msg.includes("constraint")) {
      return {
        ok: false,
        code: "FORBIDDEN",
        message: "该恢复凭据已被使用，请从部署侧轮换新的恢复凭据。",
      };
    }
    throw error;
  }

  return { ok: true };
}
