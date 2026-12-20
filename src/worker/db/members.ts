import { sha256Hex } from "../../domain/auth/password";
import { isValidLosslessTgId } from "../../domain/subscriptions/rules";
import type { MemberItem, TgIdentityItem } from "../../shared/api";
import { prepareAuditStatement } from "./audit";

interface MemberWithTgRow {
  id: string;
  display_name: string;
  note: string;
  is_archived: number;
  version: number;
  created_at: string;
  updated_at: string;
  tg_id: string | null;
  tg_user_id: string | null;
  tg_username: string | null;
  tg_display_name: string | null;
  tg_source: "manual" | "discovery" | "interaction" | null;
  tg_updated_at: string | null;
}

interface TgIdentityRow {
  id: string;
  member_id: string | null;
  tg_user_id: string;
  tg_username: string | null;
  tg_display_name: string;
  source: "manual" | "discovery" | "interaction";
  updated_at: string;
}

function mapMemberRow(row: MemberWithTgRow): MemberItem {
  const tgIdentity: TgIdentityItem | null =
    row.tg_id && row.tg_user_id && row.tg_source && row.tg_updated_at
      ? {
          id: row.tg_id,
          memberId: row.id,
          tgUserId: row.tg_user_id,
          tgUsername: row.tg_username,
          tgDisplayName: row.tg_display_name ?? "",
          source: row.tg_source,
          updatedAt: row.tg_updated_at,
        }
      : null;

  return {
    id: row.id,
    displayName: row.display_name,
    note: row.note,
    isArchived: row.is_archived === 1,
    tgIdentity,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function listMembers(db: D1Database): Promise<MemberItem[]> {
  const rows = await db
    .prepare(
      `SELECT m.id, m.display_name, m.note, m.is_archived, m.version, m.created_at, m.updated_at,
              t.id AS tg_id, t.tg_user_id, t.tg_username, t.tg_display_name,
              t.source AS tg_source, t.updated_at AS tg_updated_at
       FROM members m
       LEFT JOIN tg_identities t ON t.member_id = m.id
       ORDER BY m.is_archived ASC, m.display_name ASC`,
    )
    .all<MemberWithTgRow>();

  return rows.results.map(mapMemberRow);
}

export async function listUnboundTgIdentities(
  db: D1Database,
): Promise<TgIdentityItem[]> {
  const rows = await db
    .prepare(
      `SELECT id, member_id, tg_user_id, tg_username, tg_display_name, source, updated_at
       FROM tg_identities
       WHERE member_id IS NULL
       ORDER BY updated_at DESC`,
    )
    .all<TgIdentityRow>();

  return rows.results.map((r) => ({
    id: r.id,
    memberId: r.member_id,
    tgUserId: r.tg_user_id,
    tgUsername: r.tg_username,
    tgDisplayName: r.tg_display_name,
    source: r.source,
    updatedAt: r.updated_at,
  }));
}

export async function createMember(params: {
  db: D1Database;
  displayName: string;
  note?: string;
  tgUserId?: string;
  tgDisplayName?: string;
  tgUsername?: string;
  commandKey?: string;
  requestId: string;
}): Promise<
  | { ok: true; member: MemberItem }
  | { ok: false; code: "BAD_INPUT" | "CONFLICT"; message: string }
> {
  const displayName = params.displayName.trim();
  if (displayName.length < 1 || displayName.length > 60) {
    return { ok: false, code: "BAD_INPUT", message: "成员名称长度须为 1–60 个字符。" };
  }
  const note = (params.note ?? "").trim().slice(0, 300);
  const tgUserId = params.tgUserId?.trim() || null;
  if (tgUserId && !isValidLosslessTgId(tgUserId)) return { ok: false, code: "BAD_INPUT", message: "Telegram ID 格式无效。" };
  const hash = await sha256Hex(JSON.stringify({ displayName, note, tgUserId }));
  const readReplay = async (): Promise<MemberItem | null> => {
    if (!params.commandKey) return null;
    const receipt = await params.db.prepare("SELECT result_json, request_hash FROM command_receipts WHERE command_key = ? AND scope = 'member.create'")
      .bind(params.commandKey).first<{result_json: string; request_hash: string}>();
    if (receipt?.request_hash !== hash) return null;
    const id = (JSON.parse(receipt.result_json) as { id: string }).id;
    return (await listMembers(params.db)).find(m => m.id === id) ?? null;
  };
  const replay = await readReplay();
  if (replay) return { ok: true, member: replay };
  const id = `mem_${crypto.randomUUID().slice(0, 8)}`;
  const nowIso = new Date().toISOString();

  try {
  await params.db.batch([
    params.db
      .prepare(
        `INSERT INTO members (id, display_name, note, is_archived, version, created_at, updated_at)
         VALUES (?, ?, ?, 0, 1, ?, ?)`,
      )
      .bind(id, displayName, note, nowIso, nowIso),
    ...(tgUserId ? [
      params.db.prepare(`INSERT INTO _d1_guards (id,must_be_one) SELECT ?, CASE WHEN NOT EXISTS
        (SELECT 1 FROM tg_identities WHERE tg_user_id = ? AND member_id IS NOT NULL) THEN 1 ELSE 0 END`)
        .bind(id + ":tg", tgUserId),
      params.db.prepare(`INSERT INTO tg_identities (id,member_id,tg_user_id,tg_username,tg_display_name,source,created_at,updated_at)
        VALUES (?, ?, ?, ?, ?, 'manual', ?, ?) ON CONFLICT(tg_user_id) DO UPDATE SET member_id = excluded.member_id, updated_at = excluded.updated_at`)
        .bind(`tgid_${crypto.randomUUID().slice(0, 8)}`, id, tgUserId, params.tgUsername ?? null, params.tgDisplayName ?? displayName, nowIso, nowIso),
      params.db.prepare("DELETE FROM _d1_guards WHERE id = ?").bind(id + ":tg"),
    ] : []),
    ...(params.commandKey ? [params.db.prepare("INSERT INTO command_receipts (command_key,scope,request_hash,result_json,created_at) VALUES (?, 'member.create', ?, ?, ?)")
      .bind(params.commandKey, hash, JSON.stringify({ id }), nowIso)] : []),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "member.create",
      entityType: "member",
      entityId: id,
      summary: `创建成员：${displayName}`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);
  } catch (err) {
    const retry = await readReplay();
    if (retry) return { ok: true, member: retry };
    if (err instanceof Error && /constraint|unique|check/i.test(err.message)) return { ok: false, code: "CONFLICT", message: "成员已创建或 Telegram ID 已绑定，请刷新后选择已有成员。" };
    throw err;
  }
  if (tgUserId) {
    const member = (await listMembers(params.db)).find(m => m.id === id);
    if (member) return { ok: true, member };
  }

  return {
    ok: true,
    member: {
      id,
      displayName,
      note,
      isArchived: false,
      tgIdentity: null,
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  };
}

export async function updateMember(params: {
  db: D1Database;
  id: string;
  displayName?: string;
  note?: string;
  isArchived?: boolean;
  expectedVersion: number;
  requestId: string;
}): Promise<
  | { ok: true }
  | { ok: false; code: "BAD_INPUT" | "NOT_FOUND" | "CONFLICT"; message: string }
> {
  const existing = await params.db
    .prepare(
      `SELECT id, display_name, note, is_archived, version FROM members WHERE id = ? LIMIT 1`,
    )
    .bind(params.id)
    .first<{
      id: string;
      display_name: string;
      note: string;
      is_archived: number;
      version: number;
    }>();

  if (!existing) {
    return { ok: false, code: "NOT_FOUND", message: "成员不存在。" };
  }
  if (existing.version !== params.expectedVersion) {
    return { ok: false, code: "CONFLICT", message: "成员资料已被并发更新，请刷新重试。" };
  }

  const displayName =
    params.displayName !== undefined ? params.displayName.trim() : existing.display_name;
  if (displayName.length < 1 || displayName.length > 60) {
    return { ok: false, code: "BAD_INPUT", message: "成员名称长度须为 1–60 个字符。" };
  }
  const note =
    params.note !== undefined ? params.note.trim().slice(0, 300) : existing.note;
  const isArchived =
    params.isArchived !== undefined ? (params.isArchived ? 1 : 0) : existing.is_archived;

  const nowIso = new Date().toISOString();
  const guardId = crypto.randomUUID();

  try {
    await params.db.batch([
      params.db
        .prepare(
          `INSERT INTO _d1_guards (id, must_be_one)
           SELECT ?, CASE WHEN (SELECT version FROM members WHERE id = ?) = ? THEN 1 ELSE 0 END`,
        )
        .bind(guardId, params.id, params.expectedVersion),
      params.db
        .prepare(
          `UPDATE members
           SET display_name = ?, note = ?, is_archived = ?, version = version + 1, updated_at = ?
           WHERE id = ? AND version = ?`,
        )
        .bind(displayName, note, isArchived, nowIso, params.id, params.expectedVersion),
      params.db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(guardId),
      prepareAuditStatement(params.db, {
        actor: "owner",
        action: isArchived !== existing.is_archived ? "member.archive_toggle" : "member.update",
        entityType: "member",
        entityId: params.id,
        summary: `更新成员资料：${displayName}`,
        requestId: params.requestId,
        createdAt: nowIso,
      }),
    ]);
  } catch (err) {
    const msg = err instanceof Error ? err.message.toLowerCase() : "";
    if (msg.includes("check") || msg.includes("constraint")) {
      return { ok: false, code: "CONFLICT", message: "成员版本冲突，请刷新重试。" };
    }
    throw err;
  }

  return { ok: true };
}

/**
 * Record a Telegram identity from discovery or manual registration without
 * ever auto-merging by nickname or auto-joining any car (D137, D271, AC-M08).
 */
export async function registerTgIdentity(params: {
  db: D1Database;
  tgUserId: string;
  tgUsername?: string | null;
  tgDisplayName?: string;
  source?: "manual" | "discovery" | "interaction";
  requestId: string;
}): Promise<
  | { ok: true; identity: TgIdentityItem }
  | { ok: false; code: "BAD_INPUT"; message: string }
> {
  const tgUserId = params.tgUserId.trim();
  if (!isValidLosslessTgId(tgUserId)) {
    return { ok: false, code: "BAD_INPUT", message: "TG User ID 必须为无损十进制整数字符串。" };
  }
  const tgUsername = params.tgUsername?.trim() || null;
  const tgDisplayName = (params.tgDisplayName ?? "").trim().slice(0, 80);
  const source = params.source ?? "manual";
  const nowIso = new Date().toISOString();
  const id = `tgid_${crypto.randomUUID().slice(0, 8)}`;

  await params.db.batch([
    params.db
      .prepare(
        `INSERT INTO tg_identities (
           id, member_id, tg_user_id, tg_username, tg_display_name, source, created_at, updated_at
         ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(tg_user_id) DO UPDATE SET
           tg_username = COALESCE(excluded.tg_username, tg_identities.tg_username),
           tg_display_name = CASE WHEN excluded.tg_display_name <> '' THEN excluded.tg_display_name ELSE tg_identities.tg_display_name END,
           updated_at = excluded.updated_at`,
      )
      .bind(id, tgUserId, tgUsername, tgDisplayName, source, nowIso, nowIso),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "tg_identity.register",
      entityType: "tg_identity",
      entityId: tgUserId,
      summary: `登记 TG 身份 ${tgUserId}`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);

  const row = await params.db
    .prepare(
      `SELECT id, member_id, tg_user_id, tg_username, tg_display_name, source, updated_at
       FROM tg_identities WHERE tg_user_id = ? LIMIT 1`,
    )
    .bind(tgUserId)
    .first<TgIdentityRow>();

  if (!row) {
    throw new Error("Failed to read registered TG identity.");
  }

  return {
    ok: true,
    identity: {
      id: row.id,
      memberId: row.member_id,
      tgUserId: row.tg_user_id,
      tgUsername: row.tg_username,
      tgDisplayName: row.tg_display_name,
      source: row.source,
      updatedAt: row.updated_at,
    },
  };
}

/**
 * Explicitly bind a TG User ID (either existing unbound identity or manual entry)
 * to a global member. Enforces 1:1 uniqueness without nickname auto-merge (D271, AC-M08).
 */
export async function bindTgIdentityToMember(params: {
  db: D1Database;
  memberId: string;
  tgUserId: string;
  tgUsername?: string | null;
  tgDisplayName?: string;
  requestId: string;
}): Promise<
  | { ok: true }
  | { ok: false; code: "BAD_INPUT" | "NOT_FOUND" | "CONFLICT"; message: string }
> {
  const tgUserId = params.tgUserId.trim();
  if (!isValidLosslessTgId(tgUserId)) {
    return { ok: false, code: "BAD_INPUT", message: "TG User ID 必须为无损十进制整数字符串。" };
  }

  const member = await params.db
    .prepare(`SELECT id, display_name FROM members WHERE id = ? LIMIT 1`)
    .bind(params.memberId)
    .first<{ id: string; display_name: string }>();

  if (!member) {
    return { ok: false, code: "NOT_FOUND", message: "目标成员不存在。" };
  }

  const existingByMember = await params.db
    .prepare(`SELECT id, tg_user_id FROM tg_identities WHERE member_id = ? LIMIT 1`)
    .bind(params.memberId)
    .first<{ id: string; tg_user_id: string }>();

  if (existingByMember && existingByMember.tg_user_id !== tgUserId) {
    return {
      ok: false,
      code: "CONFLICT",
      message: `该成员已绑定 TG ID ${existingByMember.tg_user_id}，请先解绑后再更换。`,
    };
  }

  const existingByTg = await params.db
    .prepare(`SELECT id, member_id FROM tg_identities WHERE tg_user_id = ? LIMIT 1`)
    .bind(tgUserId)
    .first<{ id: string; member_id: string | null }>();

  if (existingByTg && existingByTg.member_id && existingByTg.member_id !== params.memberId) {
    return {
      ok: false,
      code: "CONFLICT",
      message: `TG ID ${tgUserId} 已绑定到其他成员，不可重复绑定。`,
    };
  }

  const nowIso = new Date().toISOString();
  const tgUsername = params.tgUsername?.trim().replace(/^@/, "") || null;
  const tgDisplayName = (params.tgDisplayName ?? "").trim().slice(0, 80);
  const guardId = crypto.randomUUID();
  const syncDiscoveryStmt =
    tgUsername || tgDisplayName
      ? params.db
          .prepare(
            `UPDATE telegram_member_discoveries
             SET tg_username = COALESCE(?, tg_username),
                 tg_display_name = CASE WHEN ? <> '' THEN ? ELSE tg_display_name END,
                 updated_at = ?
             WHERE tg_user_id = ?`,
          )
          .bind(tgUsername, tgDisplayName, tgDisplayName, nowIso, tgUserId)
      : null;

  try {
    if (existingByTg) {
      const statements = [
        params.db
          .prepare(
            `INSERT INTO _d1_guards (id, must_be_one)
             SELECT ?, CASE WHEN (SELECT member_id FROM tg_identities WHERE id = ?) IS NULL OR (SELECT member_id FROM tg_identities WHERE id = ?) = ? THEN 1 ELSE 0 END`,
          )
          .bind(guardId, existingByTg.id, existingByTg.id, params.memberId),
        params.db
          .prepare(
            `UPDATE tg_identities
             SET member_id = ?,
                 tg_username = COALESCE(?, tg_username),
                 tg_display_name = CASE WHEN ? <> '' THEN ? ELSE tg_display_name END,
                 updated_at = ?
             WHERE id = ?`,
          )
          .bind(
            params.memberId,
            tgUsername,
            tgDisplayName,
            tgDisplayName,
            nowIso,
            existingByTg.id,
          ),
        params.db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(guardId),
        prepareAuditStatement(params.db, {
          actor: "owner",
          action: "member.tg_bind",
          entityType: "member",
          entityId: params.memberId,
          summary: `显式绑定 TG ID ${tgUserId} 至成员 ${member.display_name}`,
          requestId: params.requestId,
          createdAt: nowIso,
        }),
      ];
      if (syncDiscoveryStmt) statements.push(syncDiscoveryStmt);
      await params.db.batch(statements);
    } else {
      const statements = [
        params.db
          .prepare(
            `INSERT INTO tg_identities (
               id, member_id, tg_user_id, tg_username, tg_display_name, source, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, 'manual', ?, ?)`,
          )
          .bind(
            `tgid_${crypto.randomUUID().slice(0, 8)}`,
            params.memberId,
            tgUserId,
            tgUsername,
            tgDisplayName,
            nowIso,
            nowIso,
          ),
        prepareAuditStatement(params.db, {
          actor: "owner",
          action: "member.tg_bind",
          entityType: "member",
          entityId: params.memberId,
          summary: `显式绑定 TG ID ${tgUserId} 至成员 ${member.display_name}`,
          requestId: params.requestId,
          createdAt: nowIso,
        }),
      ];
      if (syncDiscoveryStmt) statements.push(syncDiscoveryStmt);
      await params.db.batch(statements);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message.toLowerCase() : "";
    if (msg.includes("unique") || msg.includes("check") || msg.includes("constraint")) {
      return { ok: false, code: "CONFLICT", message: "TG 身份绑定发生并发冲突，请刷新重试。" };
    }
    throw err;
  }

  return { ok: true };
}

export async function unbindTgIdentity(params: {
  db: D1Database;
  memberId: string;
  requestId: string;
}): Promise<{ ok: true }> {
  const nowIso = new Date().toISOString();
  await params.db.batch([
    params.db
      .prepare(
        `UPDATE tg_identities SET member_id = NULL, updated_at = ? WHERE member_id = ?`,
      )
      .bind(nowIso, params.memberId),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "member.tg_unbind",
      entityType: "member",
      entityId: params.memberId,
      summary: "解除成员 TG 身份绑定",
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);
  return { ok: true };
}

/**
 * Permanently delete a member only when they have no memberships or payment claims.
 */
export async function deleteMember(params: {
  db: D1Database;
  id: string;
  expectedVersion: number;
  requestId: string;
}): Promise<
  | { ok: true }
  | { ok: false; code: "NOT_FOUND" | "CONFLICT" | "UNPROCESSABLE_ENTITY"; message: string }
> {
  const member = await params.db
    .prepare(`SELECT id, display_name, version FROM members WHERE id = ? LIMIT 1`)
    .bind(params.id)
    .first<{ id: string; display_name: string; version: number }>();

  if (!member) return { ok: false, code: "NOT_FOUND", message: "成员不存在。" };
  if (member.version !== params.expectedVersion) {
    return { ok: false, code: "CONFLICT", message: "成员版本冲突，请刷新重试。" };
  }

  const [mshipCount, claimCount] = await Promise.all([
    params.db
      .prepare(`SELECT COUNT(*) AS cnt FROM memberships WHERE member_id = ?`)
      .bind(params.id)
      .first<{ cnt: number }>(),
    params.db
      .prepare(`SELECT COUNT(*) AS cnt FROM payment_claims WHERE member_id = ?`)
      .bind(params.id)
      .first<{ cnt: number }>(),
  ]);

  if ((mshipCount?.cnt ?? 0) > 0 || (claimCount?.cnt ?? 0) > 0) {
    return {
      ok: false,
      code: "UNPROCESSABLE_ENTITY",
      message: "该成员已有上车或付款记录，为保护历史账务不可删除，请改用「归档」。",
    };
  }

  const nowIso = new Date().toISOString();
  const guardId = crypto.randomUUID();
  try {
    await params.db.batch([
      params.db
        .prepare(
          `INSERT INTO _d1_guards (id, must_be_one)
           SELECT ?, CASE WHEN (SELECT version FROM members WHERE id = ?) = ? THEN 1 ELSE 0 END`,
        )
        .bind(guardId, params.id, params.expectedVersion),
      params.db
        .prepare(`UPDATE tg_identities SET member_id = NULL, updated_at = ? WHERE member_id = ?`)
        .bind(nowIso, params.id),
      params.db
        .prepare(`DELETE FROM members WHERE id = ? AND version = ?`)
        .bind(params.id, params.expectedVersion),
      params.db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(guardId),
      prepareAuditStatement(params.db, {
        actor: "owner",
        action: "member.delete",
        entityType: "member",
        entityId: params.id,
        summary: `删除成员：${member.display_name}`,
        requestId: params.requestId,
        createdAt: nowIso,
      }),
    ]);
  } catch (err) {
    const msg = err instanceof Error ? err.message.toLowerCase() : "";
    if (msg.includes("check") || msg.includes("constraint")) {
      return { ok: false, code: "CONFLICT", message: "成员版本冲突，请刷新重试。" };
    }
    throw err;
  }

  return { ok: true };
}
