import type { Hono } from "hono";
import { validatePasswordStrength } from "../../domain/auth/password";
import type { SessionStatusData } from "../../shared/api";
import {
  buildRateLimitBucketKey,
  changeOwnerPassword,
  checkRateLimit,
  clearRateLimit,
  isOwnerInitialized,
  loginOwner,
  readSessionTtlDays,
  recordRateLimitFailure,
  recoverOwnerPassword,
  revokeAllSessions,
  revokeSingleSession,
  setupOwner,
  verifyActiveSession,
  verifyOwnerCurrentPassword,
} from "../db/auth";
import type { WorkerBindings } from "../env";
import { AppHttpError, successEnvelope } from "./errors";
import {
  mapFailureCodeToStatus,
  requireAuthenticatedSession,
  requireSchemaGate,
  type AppVariables,
} from "./guards";
import {
  assertSameOriginRequest,
  buildClearSessionCookie,
  buildSessionCookie,
  getClientIp,
  isHttpsRequest,
  parseCookieValue,
  parseJsonObject,
  readOptionalBoolean,
  readRequiredString,
  SESSION_COOKIE_NAME,
} from "./security";

export type NexSubHonoApp = Hono<{
  Bindings: WorkerBindings;
  Variables: AppVariables;
}>;

export function registerAuthRoutes(app: NexSubHonoApp): void {
  app.get("/api/v1/auth/session", async (c) => {
    const { db, installation } = await requireSchemaGate(c, {
      allowMaintenance: true,
    });
    const initialized = await isOwnerInitialized(db);
    const rawCookie = parseCookieValue(
      c.req.header("Cookie"),
      SESSION_COOKIE_NAME,
    );
    const active = initialized
      ? await verifyActiveSession(db, rawCookie)
      : null;

    const data: SessionStatusData = {
      initialized,
      authenticated: active !== null,
      csrfToken: active ? active.csrfToken : null,
      maintenanceMode: installation.maintenanceMode,
      session: active ? active.session : null,
    };

    return c.json(successEnvelope(data, c.get("requestId")), 200);
  });

  app.post("/api/v1/auth/setup", async (c) => {
    assertSameOriginRequest(c.req.raw);
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    const requestId = c.get("requestId");

    const bucketKey = await buildRateLimitBucketKey(
      "setup",
      getClientIp(c.req.raw),
    );
    const rate = await checkRateLimit(db, bucketKey);
    if (!rate.allowed) {
      c.header("Retry-After", String(rate.retryAfterSeconds));
      throw new AppHttpError(
        429,
        "RATE_LIMITED",
        "尝试次数过多，请稍后再试。",
      );
    }

    const body = await parseJsonObject(c);
    const bootstrapSecret = readRequiredString(
      body,
      "bootstrapSecret",
      "bootstrapSecret",
    );
    const password = readRequiredString(body, "password", "password");

    const strength = validatePasswordStrength(password);
    if (!strength.valid) {
      throw new AppHttpError(
        400,
        "BAD_INPUT",
        strength.reason ?? "密码强度不符合要求。",
      );
    }

    const result = await setupOwner({
      db,
      configuredBootstrapSecret: c.env?.ADMIN_BOOTSTRAP_SECRET,
      submittedBootstrapSecret: bootstrapSecret,
      password,
      requestId,
    });

    if (!result.ok) {
      if (result.code === "FORBIDDEN") {
        await recordRateLimitFailure(db, bucketKey);
      }
      throw new AppHttpError(
        mapFailureCodeToStatus(result.code),
        result.code,
        result.message,
      );
    }

    await clearRateLimit(db, bucketKey);
    c.header(
      "Set-Cookie",
      buildSessionCookie(
        result.sessionToken,
        null,
        isHttpsRequest(c.req.raw),
      ),
    );

    const data: SessionStatusData = {
      initialized: true,
      authenticated: true,
      csrfToken: result.csrfToken,
      maintenanceMode: false,
      session: result.session,
    };
    return c.json(successEnvelope(data, requestId), 201);
  });

  app.post("/api/v1/auth/login", async (c) => {
    assertSameOriginRequest(c.req.raw);
    const { db, installation } = await requireSchemaGate(c, {
      allowMaintenance: true,
    });
    const requestId = c.get("requestId");

    const bucketKey = await buildRateLimitBucketKey(
      "login",
      getClientIp(c.req.raw),
    );
    const rate = await checkRateLimit(db, bucketKey);
    if (!rate.allowed) {
      c.header("Retry-After", String(rate.retryAfterSeconds));
      throw new AppHttpError(
        429,
        "RATE_LIMITED",
        "登录失败次数过多，请稍后再试。",
      );
    }

    const body = await parseJsonObject(c);
    const password = readRequiredString(body, "password", "password");
    const rememberMe = readOptionalBoolean(body, "rememberMe") ?? false;

    const result = await loginOwner({ db, password, requestId, rememberMe });
    if (!result.ok) {
      if (result.code === "UNAUTHORIZED") {
        const failure = await recordRateLimitFailure(db, bucketKey);
        if (failure.locked) {
          c.header("Retry-After", String(failure.retryAfterSeconds));
          throw new AppHttpError(
            429,
            "RATE_LIMITED",
            "登录失败次数过多，账户登录已临时锁定。",
          );
        }
      }
      throw new AppHttpError(
        mapFailureCodeToStatus(result.code),
        result.code,
        result.message,
      );
    }

    await clearRateLimit(db, bucketKey);
    const cookieMaxAge = rememberMe
      ? (await readSessionTtlDays(db)) * 24 * 60 * 60
      : null;
    c.header(
      "Set-Cookie",
      buildSessionCookie(
        result.sessionToken,
        cookieMaxAge,
        isHttpsRequest(c.req.raw),
      ),
    );

    const data: SessionStatusData = {
      initialized: true,
      authenticated: true,
      csrfToken: result.csrfToken,
      maintenanceMode: installation.maintenanceMode,
      session: result.session,
    };
    return c.json(successEnvelope(data, requestId), 200);
  });

  app.post("/api/v1/auth/logout", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    const active = await requireAuthenticatedSession(c, db, {
      verifyCsrf: true,
    });
    const requestId = c.get("requestId");

    await revokeSingleSession(db, active.session.id, requestId);
    c.header(
      "Set-Cookie",
      buildClearSessionCookie(isHttpsRequest(c.req.raw)),
    );

    return c.json(successEnvelope({ loggedOut: true }, requestId), 200);
  });

  app.post("/api/v1/auth/password", async (c) => {
    const { db, installation } = await requireSchemaGate(c, {
      allowMaintenance: false,
    });
    const active = await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const requestId = c.get("requestId");
    const rememberMe = active.session.rememberMe === true;

    const body = await parseJsonObject(c);
    const currentPassword = readRequiredString(
      body,
      "currentPassword",
      "currentPassword",
    );
    const newPassword = readRequiredString(body, "newPassword", "newPassword");

    const strength = validatePasswordStrength(newPassword);
    if (!strength.valid) {
      throw new AppHttpError(
        400,
        "BAD_INPUT",
        strength.reason ?? "新密码强度不符合要求。",
      );
    }

    const result = await changeOwnerPassword({
      db,
      currentPassword,
      newPassword,
      requestId,
      rememberMe,
    });

    if (!result.ok) {
      throw new AppHttpError(
        mapFailureCodeToStatus(result.code),
        result.code,
        result.message,
      );
    }

    const cookieMaxAge = rememberMe
      ? (await readSessionTtlDays(db)) * 24 * 60 * 60
      : null;
    c.header(
      "Set-Cookie",
      buildSessionCookie(
        result.sessionToken,
        cookieMaxAge,
        isHttpsRequest(c.req.raw),
      ),
    );

    const data: SessionStatusData = {
      initialized: true,
      authenticated: true,
      csrfToken: result.csrfToken,
      maintenanceMode: installation.maintenanceMode,
      session: result.session,
    };
    return c.json(successEnvelope(data, requestId), 200);
  });

  app.post("/api/v1/auth/sessions/revoke", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const requestId = c.get("requestId");

    const body = await parseJsonObject(c);
    const currentPassword = readRequiredString(
      body,
      "currentPassword",
      "currentPassword",
    );
    if (!(await verifyOwnerCurrentPassword(db, currentPassword))) {
      throw new AppHttpError(401, "UNAUTHORIZED", "当前密码校验失败。");
    }

    await revokeAllSessions(db, requestId);
    c.header(
      "Set-Cookie",
      buildClearSessionCookie(isHttpsRequest(c.req.raw)),
    );

    return c.json(successEnvelope({ revokedAll: true }, requestId), 200);
  });

  app.post("/api/v1/auth/recover", async (c) => {
    assertSameOriginRequest(c.req.raw);
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    const requestId = c.get("requestId");

    const bucketKey = await buildRateLimitBucketKey(
      "recover",
      getClientIp(c.req.raw),
    );
    const rate = await checkRateLimit(db, bucketKey);
    if (!rate.allowed) {
      c.header("Retry-After", String(rate.retryAfterSeconds));
      throw new AppHttpError(
        429,
        "RATE_LIMITED",
        "恢复尝试次数过多，请稍后再试。",
      );
    }

    const body = await parseJsonObject(c);
    const recoverySecret = readRequiredString(
      body,
      "recoverySecret",
      "recoverySecret",
    );
    const newPassword = readRequiredString(body, "newPassword", "newPassword");

    const strength = validatePasswordStrength(newPassword);
    if (!strength.valid) {
      throw new AppHttpError(
        400,
        "BAD_INPUT",
        strength.reason ?? "新密码强度不符合要求。",
      );
    }

    const result = await recoverOwnerPassword({
      db,
      configuredRecoverySecret: c.env?.ADMIN_RECOVERY_SECRET,
      configuredRecoveryExpiresAt: c.env?.ADMIN_RECOVERY_EXPIRES_AT,
      submittedRecoverySecret: recoverySecret,
      newPassword,
      requestId,
    });

    if (!result.ok) {
      if (result.code === "FORBIDDEN") {
        await recordRateLimitFailure(db, bucketKey);
      }
      throw new AppHttpError(
        mapFailureCodeToStatus(result.code),
        result.code,
        result.message,
      );
    }

    await clearRateLimit(db, bucketKey);
    c.header(
      "Set-Cookie",
      buildClearSessionCookie(isHttpsRequest(c.req.raw)),
    );

    return c.json(
      successEnvelope({ recovered: true, sessionsRevoked: true }, requestId),
      200,
    );
  });
}
