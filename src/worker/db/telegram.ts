import { generateRandomHex, sha256Hex } from "../../domain/auth/password";
import {
  DEFAULT_TEMPLATE_VALUES,
} from "../../domain/notifications/templates";
import {
  OUTBOX_MAX_ATTEMPTS,
  isHeartbeatStale,
} from "../../domain/notifications/reminders";
import type {
  CarNotificationConfigItem,
  JobRunItem,
  MessageTemplateConfig,
  MessageTheme,
  NotificationRulesConfig,
  OutboxEventItem,
  OutboxStatus,
  TelegramConfigStatus,
  TelegramDiscoveryItem,
  TelegramTargetItem,
} from "../../shared/api";
import type { WorkerBindings } from "../env";
import { prepareAuditStatement } from "./audit";

interface TelegramConfigRow {
  id: number;
  bot_id: string | null;
  bot_username: string | null;
  admin_tg_user_id: string | null;
  admin_tg_username: string | null;
  admin_private_chat_id: string | null;
  webhook_url: string | null;
  webhook_verified_at: string | null;
  pin_bills_default: number;
  updated_at: string;
}

interface TelegramBotSecretsRow {
  id: number;
  bot_token_enc: string | null;
  bot_token_hint: string | null;
  webhook_secret_enc: string | null;
  updated_at: string;
}

export interface ResolvedTelegramCredentials {
  botToken: string | null;
  webhookSecret: string | null;
  botTokenHint: string | null;
  source: "db" | "env" | "none";
  credentialWarning: string | null;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export function maskBotToken(token: string): string {
  const t = token.trim();
  if (t.length <= 10) return "****";
  return `${t.slice(0, 6)}…${t.slice(-4)}`;
}

async function deriveTelegramSecretKey(env: WorkerBindings): Promise<CryptoKey> {
  const seed = env.TELEGRAM_CREDENTIALS_KEY?.trim();
  if (!seed || seed.length < 32) throw new Error("请在 Worker Secrets 配置至少 32 字符的独立 TELEGRAM_CREDENTIALS_KEY 后保存机器人凭据。");
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`nexsub-telegram-secret-key-v1:${seed}`),
  );
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

export async function encryptSecretText(
  env: WorkerBindings,
  plaintext: string,
): Promise<string> {
  const key = await deriveTelegramSecretKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      key,
      new TextEncoder().encode(plaintext),
    ),
  );
  return `v2:${bytesToBase64(iv)}:${bytesToBase64(cipher)}`;
}

export async function decryptSecretText(
  env: WorkerBindings,
  encoded: string | null,
): Promise<string | null> {
  if (!encoded || !encoded.startsWith("v2:")) return null;
  const parts = encoded.split(":");
  if (parts.length !== 3 || !parts[1] || !parts[2]) return null;
  try {
    const key = await deriveTelegramSecretKey(env);
    const iv = base64ToBytes(parts[1]);
    const cipher = base64ToBytes(parts[2]);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv as BufferSource },
      key,
      cipher as BufferSource,
    );
    return new TextDecoder().decode(plain);
  } catch {
    return null;
  }
}

export async function resolveTelegramCredentials(
  db: D1Database,
  env: WorkerBindings,
): Promise<ResolvedTelegramCredentials> {
  let row: TelegramBotSecretsRow | null = null;
  try {
    row = await db
      .prepare(`SELECT * FROM telegram_bot_secrets WHERE id = 1 LIMIT 1`)
      .first<TelegramBotSecretsRow>();
  } catch {
    // Table may not exist yet before migration 0010
  }

  const dbToken = row?.bot_token_enc
    ? await decryptSecretText(env, row.bot_token_enc)
    : null;
  const dbSecret = row?.webhook_secret_enc
    ? await decryptSecretText(env, row.webhook_secret_enc)
    : null;

  const envToken = env.TELEGRAM_BOT_TOKEN?.trim() || null;
  const envSecret = env.TELEGRAM_WEBHOOK_SECRET?.trim() || null;

  const botToken = dbToken && dbSecret ? dbToken : envToken;
  const webhookSecret = dbToken && dbSecret ? dbSecret : envSecret;
  const source: "db" | "env" | "none" = dbToken && dbSecret
    ? "db"
    : envToken
      ? "env"
      : "none";
  const botTokenHint = dbToken && dbSecret
    ? row?.bot_token_hint ?? maskBotToken(dbToken)
    : envToken
      ? maskBotToken(envToken)
      : null;

  return { botToken, webhookSecret, botTokenHint, source, credentialWarning: row?.bot_token_enc && !(dbToken && dbSecret) ? "旧版机器人凭据或密钥不可解。请配置 TELEGRAM_CREDENTIALS_KEY 后重新录入 Bot Token，旧密文仍然保留。" : null };
}

export async function saveTelegramBotCredentials(params: {
  db: D1Database;
  env: WorkerBindings;
  botToken?: string;
  adminTgUserId?: string;
  clearToken?: boolean;
  requestId: string;
}): Promise<ResolvedTelegramCredentials> {
  const nowIso = new Date().toISOString();
  const stmts: D1PreparedStatement[] = [];

  if (params.clearToken) {
    stmts.push(
      params.db
        .prepare(
          `UPDATE telegram_bot_secrets
           SET bot_token_enc = NULL,
               bot_token_hint = NULL,
               webhook_secret_enc = NULL,
               updated_at = ?
           WHERE id = 1`,
        )
        .bind(nowIso),
      params.db
        .prepare(
          `UPDATE telegram_config
           SET bot_id = NULL,
               bot_username = NULL,
               webhook_url = NULL,
               webhook_verified_at = NULL,
               updated_at = ?
           WHERE id = 1`,
        )
        .bind(nowIso),
    );
  } else if (params.botToken !== undefined && params.botToken.trim().length > 0) {
    const cleanToken = params.botToken.trim();
    const tokenEnc = await encryptSecretText(params.env, cleanToken);
    const hint = maskBotToken(cleanToken);
    const existing = await resolveTelegramCredentials(params.db, params.env);
    const nextSecret = existing.botToken === cleanToken && existing.source === "db" && existing.webhookSecret ? existing.webhookSecret : generateRandomHex(24);
    const secretEnc = await encryptSecretText(params.env, nextSecret);

    stmts.push(
      params.db
        .prepare(
          `INSERT INTO telegram_bot_secrets (id, bot_token_enc, bot_token_hint, webhook_secret_enc, updated_at)
           VALUES (1, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             bot_token_enc = excluded.bot_token_enc,
             bot_token_hint = excluded.bot_token_hint,
             webhook_secret_enc = excluded.webhook_secret_enc,
             updated_at = excluded.updated_at`,
        )
        .bind(tokenEnc, hint, secretEnc, nowIso),
    );
  }

  if (params.adminTgUserId !== undefined) {
    const cleanId = params.adminTgUserId.trim();
    if (cleanId.length === 0) {
      stmts.push(
        params.db
          .prepare(
            `UPDATE telegram_config
             SET admin_tg_user_id = NULL,
                 admin_tg_username = NULL,
                 admin_private_chat_id = NULL,
                 updated_at = ?
             WHERE id = 1`,
          )
          .bind(nowIso),
      );
    } else {
      if (!/^\d{4,24}$/.test(cleanId)) {
        throw new Error("管理员 Telegram ID 必须为纯数字。");
      }
      stmts.push(
        params.db
          .prepare(
            `UPDATE telegram_config
             SET admin_tg_user_id = ?,
                 admin_private_chat_id = ?,
                 updated_at = ?
             WHERE id = 1`,
          )
          .bind(cleanId, cleanId, nowIso),
      );
    }
  }

  if (stmts.length > 0) {
    stmts.push(
      prepareAuditStatement(params.db, {
        actor: "owner",
        action: "telegram.credentials.update",
        entityType: "telegram_config",
        entityId: "1",
        summary: params.clearToken
          ? "已清除页面保存的 Telegram 机器人凭据"
          : "已更新 Telegram 机器人配置与管理员绑定",
        requestId: params.requestId,
        createdAt: nowIso,
      }),
    );
    await params.db.batch(stmts);
  }

  return resolveTelegramCredentials(params.db, params.env);
}

export async function readTelegramConfig(
  db: D1Database,
  env: WorkerBindings,
): Promise<TelegramConfigStatus> {
  const [row, creds] = await Promise.all([
    db
      .prepare(`SELECT * FROM telegram_config WHERE id = 1 LIMIT 1`)
      .first<TelegramConfigRow>(),
    resolveTelegramCredentials(db, env),
  ]);

  const hasToken = Boolean(creds.botToken);
  const hasSecret = Boolean(creds.webhookSecret);

  if (!row) {
    return {
      botTokenConfigured: hasToken,
      botTokenHint: creds.botTokenHint,
      credentialsSource: creds.source,
      credentialWarning: creds.credentialWarning,
      webhookSecretConfigured: hasSecret,
      botId: null,
      botUsername: null,
      adminBound: false,
      adminTgUserId: null,
      adminTgUsername: null,
      adminPrivateChatId: null,
      webhookUrl: null,
      webhookVerifiedAt: null,
      pinBillsDefault: false,
      updatedAt: new Date().toISOString(),
    };
  }

  return {
    botTokenConfigured: hasToken,
    botTokenHint: creds.botTokenHint,
    credentialsSource: creds.source,
      credentialWarning: creds.credentialWarning,
    webhookSecretConfigured: hasSecret,
    botId: row.bot_id,
    botUsername: row.bot_username,
    adminBound: Boolean(row.admin_tg_user_id && row.admin_private_chat_id),
    adminTgUserId: row.admin_tg_user_id,
    adminTgUsername: row.admin_tg_username,
    adminPrivateChatId: row.admin_private_chat_id,
    webhookUrl: row.webhook_url,
    webhookVerifiedAt: row.webhook_verified_at,
    pinBillsDefault: row.pin_bills_default === 1,
    updatedAt: row.updated_at,
  };
}

export async function updateTelegramBotIdentity(params: {
  db: D1Database;
  botId: string;
  botUsername: string;
  webhookUrl?: string | null;
  pinBillsDefault?: boolean;
}): Promise<void> {
  const nowIso = new Date().toISOString();
  await params.db
    .prepare(
      `UPDATE telegram_config
       SET bot_id = ?,
           bot_username = ?,
           webhook_url = COALESCE(?, webhook_url),
           pin_bills_default = COALESCE(?, pin_bills_default),
           updated_at = ?
       WHERE id = 1`,
    )
    .bind(
      params.botId,
      params.botUsername,
      params.webhookUrl ?? null,
      params.pinBillsDefault === undefined ? null : params.pinBillsDefault ? 1 : 0,
      nowIso,
    )
    .run();
}

export async function updateTelegramSettings(params: {
  db: D1Database;
  pinBillsDefault: boolean;
  requestId: string;
}): Promise<void> {
  const nowIso = new Date().toISOString();
  await params.db.batch([
    params.db
      .prepare(`UPDATE telegram_config SET pin_bills_default = ?, updated_at = ? WHERE id = 1`)
      .bind(params.pinBillsDefault ? 1 : 0, nowIso),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "telegram.settings.update",
      entityType: "telegram_config",
      entityId: "1",
      summary: `更新群账单默认置顶为：${params.pinBillsDefault ? "开启" : "关闭"}`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);
}

/**
 * Generate a single-use short-lived bind code for owner DM `/bind <code>` (D131).
 */
export async function createAdminBindCode(params: {
  db: D1Database;
  requestId: string;
  ttlMinutes?: number;
}): Promise<{ code: string; expiresAt: string }> {
  const ttlMinutes = params.ttlMinutes ?? 10;
  const rawCode = `NX-${generateRandomHex(6).toUpperCase()}`;
  const codeHash = await sha256Hex(rawCode);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlMinutes * 60 * 1000).toISOString();
  const nowIso = now.toISOString();
  const id = `tbc_${crypto.randomUUID().slice(0, 8)}`;

  await params.db.batch([
    params.db
      .prepare(
        `INSERT INTO telegram_bind_codes (id, code_hash, expires_at, consumed_at, created_at)
         VALUES (?, ?, ?, NULL, ?)`,
      )
      .bind(id, codeHash, expiresAt, nowIso),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "telegram.bind_code.create",
      entityType: "telegram_bind_code",
      entityId: id,
      summary: "生成一次性 Telegram 管理员绑定码",
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);

  return { code: rawCode, expiresAt };
}

export async function consumeAdminBindCode(params: {
  db: D1Database;
  code: string;
  tgUserId: string;
  tgUsername: string | null;
  privateChatId: string;
}): Promise<{ ok: true } | { ok: false; message: string }> {
  const normalized = params.code.trim().toUpperCase();
  if (normalized.length < 6 || normalized.length > 40) {
    return { ok: false, message: "绑定码格式无效。" };
  }
  const codeHash = await sha256Hex(normalized);
  const nowIso = new Date().toISOString();

  const row = await params.db
    .prepare(
      `SELECT id, expires_at, consumed_at
       FROM telegram_bind_codes
       WHERE code_hash = ?
       LIMIT 1`,
    )
    .bind(codeHash)
    .first<{ id: string; expires_at: string; consumed_at: string | null }>();

  if (!row || row.consumed_at !== null || row.expires_at <= nowIso) {
    return { ok: false, message: "绑定码不存在、已使用或已过期。" };
  }

  const guardId = crypto.randomUUID();
  try {
    await params.db.batch([
      params.db
        .prepare(
          `INSERT INTO _d1_guards (id, must_be_one)
           SELECT ?, CASE
             WHEN (SELECT consumed_at FROM telegram_bind_codes WHERE id = ?) IS NULL
              AND (SELECT expires_at FROM telegram_bind_codes WHERE id = ?) > ?
             THEN 1 ELSE 0 END`,
        )
        .bind(guardId, row.id, row.id, nowIso),
      params.db
        .prepare(`UPDATE telegram_bind_codes SET consumed_at = ? WHERE id = ?`)
        .bind(nowIso, row.id),
      params.db
        .prepare(
          `UPDATE telegram_config
           SET admin_tg_user_id = ?,
               admin_tg_username = ?,
               admin_private_chat_id = ?,
               webhook_verified_at = COALESCE(webhook_verified_at, ?),
               updated_at = ?
           WHERE id = 1`,
        )
        .bind(
          params.tgUserId,
          params.tgUsername,
          params.privateChatId,
          nowIso,
          nowIso,
        ),
      params.db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(guardId),
      prepareAuditStatement(params.db, {
        actor: "owner",
        action: "telegram.admin.bind",
        entityType: "telegram_config",
        entityId: "1",
        summary: `绑定单一 Telegram 管理员 (${params.tgUserId})`,
        requestId: `tg_bind_${row.id}`,
        createdAt: nowIso,
      }),
    ]);
  } catch {
    return { ok: false, message: "绑定失败或绑定码已被并发消费。" };
  }

  return { ok: true };
}

export async function clearAdminBinding(params: {
  db: D1Database;
  requestId: string;
}): Promise<void> {
  const nowIso = new Date().toISOString();
  await params.db.batch([
    params.db
      .prepare(
        `UPDATE telegram_config
         SET admin_tg_user_id = NULL,
             admin_tg_username = NULL,
             admin_private_chat_id = NULL,
             updated_at = ?
         WHERE id = 1`,
      )
      .bind(nowIso),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "telegram.admin.unbind",
      entityType: "telegram_config",
      entityId: "1",
      summary: "解除管理员 Telegram 绑定",
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);
}

export async function upsertTelegramTarget(params: {
  db: D1Database;
  chatId: string;
  topicId?: string | null;
  chatType: "group" | "supergroup" | "private";
  title: string;
  topicTitle?: string;
  botCanSend?: boolean;
  botCanPin?: boolean;
  isActive?: boolean;
}): Promise<string> {
  const topicId = params.topicId?.trim() || null;
  const topicKey = topicId ?? "";
  const nowIso = new Date().toISOString();
  const id = `tgt_${crypto.randomUUID().slice(0, 8)}`;

  await params.db
    .prepare(
      `INSERT INTO telegram_targets (
         id, chat_id, topic_id, topic_key, chat_type, title, topic_title,
         bot_can_send, bot_can_pin, member_visibility_confirmed, is_active,
         last_seen_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
       ON CONFLICT(chat_id, topic_key) DO UPDATE SET
         chat_type = excluded.chat_type,
         title = CASE WHEN excluded.title <> '' THEN excluded.title ELSE telegram_targets.title END,
         topic_title = CASE WHEN excluded.topic_title <> '' THEN excluded.topic_title ELSE telegram_targets.topic_title END,
         bot_can_send = excluded.bot_can_send,
         bot_can_pin = excluded.bot_can_pin,
         is_active = excluded.is_active,
         last_seen_at = excluded.last_seen_at,
         updated_at = excluded.updated_at`,
    )
    .bind(
      id,
      params.chatId,
      topicId,
      topicKey,
      params.chatType,
      params.title.slice(0, 120),
      (params.topicTitle ?? "").slice(0, 120),
      params.botCanSend === false ? 0 : 1,
      params.botCanPin ? 1 : 0,
      params.isActive === false ? 0 : 1,
      nowIso,
      nowIso,
      nowIso,
    )
    .run();

  const row = await params.db
    .prepare(`SELECT id FROM telegram_targets WHERE chat_id = ? AND topic_key = ? LIMIT 1`)
    .bind(params.chatId, topicKey)
    .first<{ id: string }>();

  return row?.id ?? id;
}

export async function listTelegramTargets(db: D1Database): Promise<TelegramTargetItem[]> {
  const rows = await db
    .prepare(
      `SELECT id, chat_id, topic_id, chat_type, title, topic_title,
              bot_can_send, bot_can_pin, member_visibility_confirmed, is_active, last_seen_at
       FROM telegram_targets
       ORDER BY is_active DESC, last_seen_at DESC`,
    )
    .all<{
      id: string;
      chat_id: string;
      topic_id: string | null;
      chat_type: "group" | "supergroup" | "private";
      title: string;
      topic_title: string;
      bot_can_send: number;
      bot_can_pin: number;
      member_visibility_confirmed: number;
      is_active: number;
      last_seen_at: string;
    }>();

  return rows.results.map((r) => ({
    id: r.id,
    chatId: r.chat_id,
    topicId: r.topic_id,
    chatType: r.chat_type,
    title: r.title,
    topicTitle: r.topic_title,
    botCanSend: r.bot_can_send === 1,
    botCanPin: r.bot_can_pin === 1,
    memberVisibilityConfirmed: r.member_visibility_confirmed === 1,
    isActive: r.is_active === 1,
    lastSeenAt: r.last_seen_at,
  }));
}

export async function updateTelegramTarget(params: {
  db: D1Database;
  targetId: string;
  title?: string;
  topicTitle?: string;
  memberVisibilityConfirmed?: boolean;
  isActive?: boolean;
  requestId: string;
}): Promise<{ ok: true } | { ok: false; code: "NOT_FOUND"; message: string }> {
  const existing = await params.db
    .prepare(`SELECT id FROM telegram_targets WHERE id = ? LIMIT 1`)
    .bind(params.targetId)
    .first<{ id: string }>();
  if (!existing) {
    return { ok: false, code: "NOT_FOUND", message: "Telegram 群/Topic 目标不存在。" };
  }

  const nowIso = new Date().toISOString();
  await params.db.batch([
    params.db
      .prepare(
        `UPDATE telegram_targets
         SET title = COALESCE(?, title),
             topic_title = COALESCE(?, topic_title),
             member_visibility_confirmed = COALESCE(?, member_visibility_confirmed),
             is_active = COALESCE(?, is_active),
             updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        params.title?.trim() ?? null,
        params.topicTitle?.trim() ?? null,
        params.memberVisibilityConfirmed === undefined
          ? null
          : params.memberVisibilityConfirmed
            ? 1
            : 0,
        params.isActive === undefined ? null : params.isActive ? 1 : 0,
        nowIso,
        params.targetId,
      ),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "telegram.target.update",
      entityType: "telegram_target",
      entityId: params.targetId,
      summary: "更新群组/Topic 目标配置或成员可见性确认状态",
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);

  return { ok: true };
}

export async function deleteTelegramTarget(params: {
  db: D1Database;
  targetId: string;
  requestId: string;
}): Promise<
  | { ok: true }
  | { ok: false; code: "NOT_FOUND" | "CONFLICT"; message: string }
> {
  const existing = await params.db
    .prepare(`SELECT id, title, chat_id FROM telegram_targets WHERE id = ? LIMIT 1`)
    .bind(params.targetId)
    .first<{ id: string; title: string; chat_id: string }>();
  if (!existing) {
    return { ok: false, code: "NOT_FOUND", message: "合租群目标不存在。" };
  }

  const [carRef, msgRef] = await Promise.all([
    params.db
      .prepare(`SELECT COUNT(*) AS cnt FROM car_notification_configs WHERE target_id = ?`)
      .bind(params.targetId)
      .first<{ cnt: number }>(),
    params.db
      .prepare(`SELECT COUNT(*) AS cnt FROM telegram_message_bindings WHERE target_id = ?`)
      .bind(params.targetId)
      .first<{ cnt: number }>(),
  ]);

  if ((carRef?.cnt ?? 0) > 0) {
    return {
      ok: false,
      code: "CONFLICT",
      message: `合租群「${existing.title}」仍被合租车通知绑定，请先在「合租车通知清单」解绑后再删除。`,
    };
  }
  if ((msgRef?.cnt ?? 0) > 0) {
    return {
      ok: false,
      code: "CONFLICT",
      message: `合租群「${existing.title}」已有历史群账单消息记录，无法直接删除。`,
    };
  }

  const nowIso = new Date().toISOString();
  await params.db.batch([
    params.db.prepare(`DELETE FROM telegram_targets WHERE id = ?`).bind(params.targetId),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "telegram.target.delete",
      entityType: "telegram_target",
      entityId: params.targetId,
      summary: `删除合租群目标：${existing.title} (${existing.chat_id})`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);
  return { ok: true };
}

/**
 * Automatically merge an old Telegram basic group chat_id into its upgraded -100 supergroup chat_id.
 */
export async function migrateTelegramGroupToSupergroup(params: {
  db: D1Database;
  oldChatId: string;
  newChatId: string;
}): Promise<void> {
  const oldTargets = await params.db
    .prepare(`SELECT * FROM telegram_targets WHERE chat_id = ?`)
    .bind(params.oldChatId)
    .all<{
      id: string;
      topic_id: string | null;
      topic_key: string;
      title: string;
      topic_title: string;
      member_visibility_confirmed: number;
    }>();

  if (oldTargets.results.length === 0) return;
  const nowIso = new Date().toISOString();

  for (const oldRow of oldTargets.results) {
    const newRow = await params.db
      .prepare(`SELECT id FROM telegram_targets WHERE chat_id = ? AND topic_key = ? LIMIT 1`)
      .bind(params.newChatId, oldRow.topic_key)
      .first<{ id: string }>();

    if (newRow) {
      await params.db.batch([
        params.db
          .prepare(
            `UPDATE car_notification_configs SET target_id = ?, updated_at = ? WHERE target_id = ?`,
          )
          .bind(newRow.id, nowIso, oldRow.id),
        params.db
          .prepare(
            `UPDATE telegram_message_bindings SET target_id = ?, chat_id = ? WHERE target_id = ?`,
          )
          .bind(newRow.id, params.newChatId, oldRow.id),
        params.db
          .prepare(
            `UPDATE telegram_targets
             SET member_visibility_confirmed = MAX(member_visibility_confirmed, ?),
                 updated_at = ?
             WHERE id = ?`,
          )
          .bind(oldRow.member_visibility_confirmed, nowIso, newRow.id),
        params.db.prepare(`DELETE FROM telegram_targets WHERE id = ?`).bind(oldRow.id),
      ]);
    } else {
      await params.db.batch([
        params.db
          .prepare(
            `UPDATE telegram_targets
             SET chat_id = ?, chat_type = 'supergroup', updated_at = ?
             WHERE id = ?`,
          )
          .bind(params.newChatId, nowIso, oldRow.id),
        params.db
          .prepare(`UPDATE telegram_message_bindings SET chat_id = ? WHERE target_id = ?`)
          .bind(params.newChatId, oldRow.id),
      ]);
    }
  }
}

/**
 * Record discovered Telegram user identity cleanly without auto-joining any car (D137, D263, D271).
 */
export async function recordTelegramMemberDiscovery(params: {
  db: D1Database;
  tgUserId: string;
  tgUsername: string | null;
  tgDisplayName: string;
  chatId: string;
  topicId?: string | null;
  source: "discovery" | "interaction" | "registration";
}): Promise<void> {
  const nowIso = new Date().toISOString();
  const discId = `tgd_${crypto.randomUUID().slice(0, 8)}`;
  const tgiId = `tgi_${crypto.randomUUID().slice(0, 8)}`;
  const cleanName = params.tgDisplayName.trim().slice(0, 80) || params.tgUserId;
  const cleanUser = params.tgUsername ? params.tgUsername.replace(/^@/, "").slice(0, 64) : null;
  const tgiSource = params.source === "registration" ? "interaction" : params.source;

  await params.db.batch([
    params.db
      .prepare(
        `INSERT INTO telegram_member_discoveries (
           id, tg_user_id, tg_username, tg_display_name, chat_id, topic_id,
           source, last_seen_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(tg_user_id) DO UPDATE SET
           tg_username = COALESCE(excluded.tg_username, telegram_member_discoveries.tg_username),
           tg_display_name = excluded.tg_display_name,
           chat_id = excluded.chat_id,
           topic_id = excluded.topic_id,
           source = excluded.source,
           last_seen_at = excluded.last_seen_at,
           updated_at = excluded.updated_at`,
      )
      .bind(
        discId,
        params.tgUserId,
        cleanUser,
        cleanName,
        params.chatId,
        params.topicId ?? null,
        params.source,
        nowIso,
        nowIso,
        nowIso,
      ),
    params.db
      .prepare(
        `INSERT INTO tg_identities (
           id, member_id, tg_user_id, tg_username, tg_display_name, source, created_at, updated_at
         ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(tg_user_id) DO UPDATE SET
           tg_username = COALESCE(excluded.tg_username, tg_identities.tg_username),
           tg_display_name = excluded.tg_display_name,
           updated_at = excluded.updated_at`,
      )
      .bind(tgiId, params.tgUserId, cleanUser, cleanName, tgiSource, nowIso, nowIso),
  ]);
}

export async function listTelegramDiscoveries(db: D1Database): Promise<TelegramDiscoveryItem[]> {
  const rows = await db
    .prepare(
      `SELECT d.id, d.tg_user_id, d.tg_username, d.tg_display_name, d.chat_id, d.topic_id,
              d.source, d.last_seen_at, t.member_id, m.display_name AS member_name
       FROM telegram_member_discoveries d
       LEFT JOIN tg_identities t ON t.tg_user_id = d.tg_user_id
       LEFT JOIN members m ON m.id = t.member_id
       ORDER BY d.last_seen_at DESC
       LIMIT 200`,
    )
    .all<{
      id: string;
      tg_user_id: string;
      tg_username: string | null;
      tg_display_name: string;
      chat_id: string;
      topic_id: string | null;
      source: "discovery" | "interaction" | "registration";
      last_seen_at: string;
      member_id: string | null;
      member_name: string | null;
    }>();

  return rows.results.map((r) => ({
    id: r.id,
    tgUserId: r.tg_user_id,
    tgUsername: r.tg_username,
    tgDisplayName: r.tg_display_name,
    chatId: r.chat_id,
    topicId: r.topic_id,
    source: r.source,
    boundMemberId: r.member_id,
    boundMemberName: r.member_name,
    lastSeenAt: r.last_seen_at,
  }));
}

export async function updateTelegramDiscovery(params: {
  db: D1Database;
  id: string;
  displayName: string;
  requestId: string;
}): Promise<{ ok: true } | { ok: false; code: "BAD_INPUT" | "NOT_FOUND"; message: string }> {
  const cleanName = params.displayName.trim();
  if (cleanName.length < 1 || cleanName.length > 60) {
    return { ok: false, code: "BAD_INPUT", message: "显示昵称长度须为 1–60 个字符。" };
  }
  const existing = await params.db
    .prepare(`SELECT id, tg_user_id FROM telegram_member_discoveries WHERE id = ? LIMIT 1`)
    .bind(params.id)
    .first<{ id: string; tg_user_id: string }>();
  if (!existing) {
    return { ok: false, code: "NOT_FOUND", message: "群成员发现记录不存在。" };
  }
  const nowIso = new Date().toISOString();
  await params.db.batch([
    params.db
      .prepare(
        `UPDATE telegram_member_discoveries SET tg_display_name = ?, updated_at = ? WHERE id = ?`,
      )
      .bind(cleanName, nowIso, params.id),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "telegram.discovery.update",
      entityType: "telegram_discovery",
      entityId: params.id,
      summary: `更新已发现群成员昵称：${cleanName}`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);
  return { ok: true };
}

export async function deleteTelegramDiscovery(params: {
  db: D1Database;
  id: string;
  requestId: string;
}): Promise<{ ok: true } | { ok: false; code: "NOT_FOUND"; message: string }> {
  const existing = await params.db
    .prepare(
      `SELECT id, tg_display_name, tg_user_id FROM telegram_member_discoveries WHERE id = ? LIMIT 1`,
    )
    .bind(params.id)
    .first<{ id: string; tg_display_name: string; tg_user_id: string }>();
  if (!existing) {
    return { ok: false, code: "NOT_FOUND", message: "群成员发现记录不存在。" };
  }
  const nowIso = new Date().toISOString();
  await params.db.batch([
    params.db.prepare(`DELETE FROM telegram_member_discoveries WHERE id = ?`).bind(params.id),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "telegram.discovery.delete",
      entityType: "telegram_discovery",
      entityId: params.id,
      summary: `删除群成员发现记录：${existing.tg_display_name || existing.tg_user_id}`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);
  return { ok: true };
}

export async function readCarNotificationConfig(
  db: D1Database,
  carId: string,
): Promise<CarNotificationConfigItem | null> {
  const car = await db
    .prepare(`SELECT id FROM cars WHERE id = ? LIMIT 1`)
    .bind(carId)
    .first<{ id: string }>();
  if (!car) return null;

  const row = await db
    .prepare(`SELECT * FROM car_notification_configs WHERE car_id = ? LIMIT 1`)
    .bind(carId)
    .first<{
      car_id: string;
      target_id: string | null;
      qr_asset_ids_json: string;
      combined_qr_asset_id: string | null;
      theme_override: MessageTheme | null;
      pin_bill_override: number | null;
      custom_title: string;
      custom_opening: string;
      custom_closing: string;
      custom_salutation: string;
      hide_optional_summary: number;
      notify_enabled: number;
      version: number;
      updated_at: string;
    }>();

  if (!row) {
    return {
      carId,
      targetId: null,
      qrAssetIds: [],
      themeOverride: null,
      pinBillOverride: null,
      customTitle: "",
      customOpening: "",
      customClosing: "",
      customSalutation: "",
      hideOptionalSummary: false,
      notifyEnabled: true,
      version: 0,
      updatedAt: new Date().toISOString(),
    };
  }

  let qrAssetIds: string[] = [];
  try {
    const parsed = JSON.parse(row.qr_asset_ids_json) as unknown;
    if (Array.isArray(parsed)) {
      qrAssetIds = parsed.filter((x): x is string => typeof x === "string");
    }
  } catch {
    qrAssetIds = [];
  }

  return {
    carId: row.car_id,
    targetId: row.target_id,
    qrAssetIds,
    combinedQrAssetId: row.combined_qr_asset_id,
    themeOverride: row.theme_override,
    pinBillOverride: row.pin_bill_override === null ? null : row.pin_bill_override === 1,
    customTitle: row.custom_title,
    customOpening: row.custom_opening,
    customClosing: row.custom_closing,
    customSalutation: row.custom_salutation,
    hideOptionalSummary: row.hide_optional_summary === 1,
    notifyEnabled: row.notify_enabled === 1,
    version: row.version,
    updatedAt: row.updated_at,
  };
}

export async function upsertCarNotificationConfig(params: {
  db: D1Database;
  carId: string;
  targetId: string | null;
  qrAssetIds: string[];
  combinedQrAssetId?: string | null;
  themeOverride: MessageTheme | null;
  pinBillOverride: boolean | null;
  customTitle: string;
  customOpening: string;
  customClosing: string;
  customSalutation: string;
  hideOptionalSummary: boolean;
  notifyEnabled: boolean;
  requestId: string;
}): Promise<
  | { ok: true; config: CarNotificationConfigItem }
  | { ok: false; code: "NOT_FOUND" | "UNPROCESSABLE_ENTITY"; message: string }
> {
  const car = await params.db
    .prepare(`SELECT id FROM cars WHERE id = ? LIMIT 1`)
    .bind(params.carId)
    .first<{ id: string }>();
  if (!car) {
    return { ok: false, code: "NOT_FOUND", message: "合租车不存在。" };
  }

  if (params.targetId) {
    const target = await params.db
      .prepare(`SELECT id FROM telegram_targets WHERE id = ? LIMIT 1`)
      .bind(params.targetId)
      .first<{ id: string }>();
    if (!target) {
      return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "关联的 Telegram 群/Topic 不存在。" };
    }
  }

  const nowIso = new Date().toISOString();
  const cleanQrIds = [...new Set(params.qrAssetIds)].slice(0, 6);
  if (cleanQrIds.length > 0) {
    const placeholders = cleanQrIds.map(() => "?").join(", ");
    const sourceRows = await params.db
      .prepare(
        `SELECT id, is_generated FROM qr_assets WHERE id IN (${placeholders}) AND is_active = 1`,
      )
      .bind(...cleanQrIds)
      .all<{ id: string; is_generated: number }>();
    if (sourceRows.results.some((r) => r.is_generated === 1)) {
      return {
        ok: false,
        code: "UNPROCESSABLE_ENTITY",
        message: "自动生成的合并二维码不能再次作为原始收款码选中。",
      };
    }
  }
  const combinedId = cleanQrIds.length > 1 ? params.combinedQrAssetId ?? null : null;
  if (combinedId) {
    const exists = await params.db.prepare("SELECT id FROM qr_assets WHERE id = ? AND is_active = 1").bind(combinedId).first();
    if (!exists) return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "合并二维码不存在。" };
  }

  await params.db.batch([
    params.db
      .prepare(
        `INSERT INTO car_notification_configs (
           car_id, target_id, qr_asset_ids_json, combined_qr_asset_id, theme_override, pin_bill_override,
           custom_title, custom_opening, custom_closing, custom_salutation,
           hide_optional_summary, notify_enabled, version, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
         ON CONFLICT(car_id) DO UPDATE SET
           target_id = excluded.target_id,
           qr_asset_ids_json = excluded.qr_asset_ids_json,
           combined_qr_asset_id = excluded.combined_qr_asset_id,
           theme_override = excluded.theme_override,
           pin_bill_override = excluded.pin_bill_override,
           custom_title = excluded.custom_title,
           custom_opening = excluded.custom_opening,
           custom_closing = excluded.custom_closing,
           custom_salutation = excluded.custom_salutation,
           hide_optional_summary = excluded.hide_optional_summary,
           notify_enabled = excluded.notify_enabled,
           version = car_notification_configs.version + 1,
           updated_at = excluded.updated_at`,
      )
      .bind(
        params.carId,
        params.targetId,
        JSON.stringify(cleanQrIds),
        combinedId,
        params.themeOverride,
        params.pinBillOverride === null ? null : params.pinBillOverride ? 1 : 0,
        params.customTitle.trim().slice(0, 120),
        params.customOpening.trim().slice(0, 300),
        params.customClosing.trim().slice(0, 300),
        params.customSalutation.trim().slice(0, 40),
        params.hideOptionalSummary ? 1 : 0,
        params.notifyEnabled ? 1 : 0,
        nowIso,
      ),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "car.notification_config.update",
      entityType: "car",
      entityId: params.carId,
      summary: "更新合租车群推送与收款二维码配置",
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);

  const updated = await readCarNotificationConfig(params.db, params.carId);
  if (!updated) {
    return { ok: false, code: "NOT_FOUND", message: "合租车不存在。" };
  }
  return { ok: true, config: updated };
}

export async function readNotificationRules(db: D1Database): Promise<NotificationRulesConfig> {
  const row = await db
    .prepare(`SELECT * FROM notification_rules WHERE id = 1 LIMIT 1`)
    .first<{
      global_enabled: number;
      renewal_enabled: number;
      low_balance_enabled: number;
      car_bill_enabled: number;
      overdue_reminder_enabled: number;
      overdue_reminder_interval_days: number | null;
      leave_reminder_enabled: number;
      daily_digest_enabled: number;
      daily_digest_only_when_todos: number;
      admin_alert_enabled: number;
      auto_inferred_enabled: number;
      version: number;
      updated_at: string;
    }>();

  if (!row) {
    return {
      globalEnabled: true,
      renewalEnabled: true,
      lowBalanceEnabled: true,
      carBillEnabled: true,
      overdueReminderEnabled: true,
      overdueReminderIntervalDays: 3,
      leaveReminderEnabled: true,
      dailyDigestEnabled: true,
      dailyDigestOnlyWhenTodos: true,
      adminAlertEnabled: true,
      autoInferredEnabled: true,
      version: 1,
      updatedAt: new Date().toISOString(),
    };
  }

  return {
    globalEnabled: row.global_enabled === 1,
    renewalEnabled: row.renewal_enabled === 1,
    lowBalanceEnabled: row.low_balance_enabled === 1,
    carBillEnabled: row.car_bill_enabled === 1,
    overdueReminderEnabled: row.overdue_reminder_enabled === 1,
    overdueReminderIntervalDays:
      typeof row.overdue_reminder_interval_days === "number" &&
      Number.isInteger(row.overdue_reminder_interval_days) &&
      row.overdue_reminder_interval_days >= 1 &&
      row.overdue_reminder_interval_days <= 30
        ? row.overdue_reminder_interval_days
        : 3,
    leaveReminderEnabled: row.leave_reminder_enabled === 1,
    dailyDigestEnabled: row.daily_digest_enabled === 1,
    dailyDigestOnlyWhenTodos: row.daily_digest_only_when_todos === 1,
    adminAlertEnabled: row.admin_alert_enabled === 1,
    autoInferredEnabled: row.auto_inferred_enabled === 1,
    version: row.version,
    updatedAt: row.updated_at,
  };
}

export async function updateNotificationRules(params: {
  db: D1Database;
  patch: Partial<Omit<NotificationRulesConfig, "version" | "updatedAt">>;
  requestId: string;
}): Promise<NotificationRulesConfig> {
  const current = await readNotificationRules(params.db);
  const next = { ...current, ...params.patch };
  if (
    !Number.isInteger(next.overdueReminderIntervalDays) ||
    next.overdueReminderIntervalDays < 1 ||
    next.overdueReminderIntervalDays > 30
  ) {
    throw new Error("逾期提醒间隔天数必须为 1 到 30 之间的整数。");
  }
  const nowIso = new Date().toISOString();

  await params.db.batch([
    params.db
      .prepare(
        `UPDATE notification_rules
         SET global_enabled = ?,
             renewal_enabled = ?,
             low_balance_enabled = ?,
             car_bill_enabled = ?,
             overdue_reminder_enabled = ?,
             overdue_reminder_interval_days = ?,
             leave_reminder_enabled = ?,
             daily_digest_enabled = ?,
             daily_digest_only_when_todos = ?,
             admin_alert_enabled = ?,
             auto_inferred_enabled = ?,
             version = version + 1,
             updated_at = ?
         WHERE id = 1`,
      )
      .bind(
        next.globalEnabled ? 1 : 0,
        next.renewalEnabled ? 1 : 0,
        next.lowBalanceEnabled ? 1 : 0,
        next.carBillEnabled ? 1 : 0,
        next.overdueReminderEnabled ? 1 : 0,
        next.overdueReminderIntervalDays,
        next.leaveReminderEnabled ? 1 : 0,
        next.dailyDigestEnabled ? 1 : 0,
        next.dailyDigestOnlyWhenTodos ? 1 : 0,
        next.adminAlertEnabled ? 1 : 0,
        next.autoInferredEnabled ? 1 : 0,
        nowIso,
      ),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "notification_rules.update",
      entityType: "notification_rules",
      entityId: "1",
      summary: `更新通知规则开关（总开关=${next.globalEnabled ? "开" : "关"}）`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);

  return readNotificationRules(params.db);
}

export async function readMessageTemplate(db: D1Database): Promise<MessageTemplateConfig> {
  const row = await db
    .prepare(`SELECT * FROM message_templates WHERE id = 1 LIMIT 1`)
    .first<{
      default_theme: MessageTheme;
      title_template: string;
      opening_template: string;
      closing_template: string;
      salutation: string;
      hide_optional_summary: number;
      version: number;
      updated_at: string;
    }>();

  if (!row) {
    return {
      defaultTheme: DEFAULT_TEMPLATE_VALUES.defaultTheme,
      titleTemplate: DEFAULT_TEMPLATE_VALUES.titleTemplate,
      openingTemplate: DEFAULT_TEMPLATE_VALUES.openingTemplate,
      closingTemplate: DEFAULT_TEMPLATE_VALUES.closingTemplate,
      salutation: DEFAULT_TEMPLATE_VALUES.salutation,
      hideOptionalSummary: DEFAULT_TEMPLATE_VALUES.hideOptionalSummary,
      version: 1,
      updatedAt: new Date().toISOString(),
    };
  }

  return {
    defaultTheme: row.default_theme,
    titleTemplate: row.title_template,
    openingTemplate: row.opening_template,
    closingTemplate: row.closing_template,
    salutation: row.salutation,
    hideOptionalSummary: row.hide_optional_summary === 1,
    version: row.version,
    updatedAt: row.updated_at,
  };
}

export async function updateMessageTemplate(params: {
  db: D1Database;
  patch: Partial<Omit<MessageTemplateConfig, "version" | "updatedAt">>;
  requestId: string;
}): Promise<MessageTemplateConfig> {
  const current = await readMessageTemplate(params.db);
  const next = {
    defaultTheme: params.patch.defaultTheme ?? current.defaultTheme,
    titleTemplate: (params.patch.titleTemplate ?? current.titleTemplate).trim().slice(0, 120),
    openingTemplate: (params.patch.openingTemplate ?? current.openingTemplate).trim().slice(0, 300),
    closingTemplate: (params.patch.closingTemplate ?? current.closingTemplate).trim().slice(0, 300),
    salutation: (params.patch.salutation ?? current.salutation).trim().slice(0, 40),
    hideOptionalSummary:
      params.patch.hideOptionalSummary ?? current.hideOptionalSummary,
  };
  const nowIso = new Date().toISOString();

  await params.db.batch([
    params.db
      .prepare(
        `UPDATE message_templates
         SET default_theme = ?,
             title_template = ?,
             opening_template = ?,
             closing_template = ?,
             salutation = ?,
             hide_optional_summary = ?,
             version = version + 1,
             updated_at = ?
         WHERE id = 1`,
      )
      .bind(
        next.defaultTheme,
        next.titleTemplate || DEFAULT_TEMPLATE_VALUES.titleTemplate,
        next.openingTemplate || DEFAULT_TEMPLATE_VALUES.openingTemplate,
        next.closingTemplate || DEFAULT_TEMPLATE_VALUES.closingTemplate,
        next.salutation || DEFAULT_TEMPLATE_VALUES.salutation,
        next.hideOptionalSummary ? 1 : 0,
        nowIso,
      ),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "message_template.update",
      entityType: "message_templates",
      entityId: "1",
      summary: `更新群账单默认模板（主题=${next.defaultTheme}）`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);

  return readMessageTemplate(params.db);
}

export async function restoreDefaultMessageTemplate(
  db: D1Database,
  requestId: string,
): Promise<MessageTemplateConfig> {
  return updateMessageTemplate({
    db,
    patch: {
      defaultTheme: DEFAULT_TEMPLATE_VALUES.defaultTheme,
      titleTemplate: DEFAULT_TEMPLATE_VALUES.titleTemplate,
      openingTemplate: DEFAULT_TEMPLATE_VALUES.openingTemplate,
      closingTemplate: DEFAULT_TEMPLATE_VALUES.closingTemplate,
      salutation: DEFAULT_TEMPLATE_VALUES.salutation,
      hideOptionalSummary: DEFAULT_TEMPLATE_VALUES.hideOptionalSummary,
    },
    requestId,
  });
}

export async function issueCallbackToken(params: {
  db: D1Database;
  action: "pay_bill" | "claim_accept" | "claim_reject" | "register_member";
  targetKind: "bill" | "claim" | "target";
  targetId: string;
  billBatchId?: string | null;
  memberId?: string | null;
  expectedVersion?: number;
  runtimeEpoch: number;
  ttlDays?: number;
}): Promise<string> {
  // 12 random bytes = 24 hex chars -> easily within Telegram 1..64 byte callback_data limit (D69)
  const token = generateRandomHex(12);
  const now = new Date();
  const expiresAt = new Date(
    now.getTime() + (params.ttlDays ?? 60) * 24 * 60 * 60 * 1000,
  ).toISOString();

  await params.db
    .prepare(
      `INSERT INTO telegram_callback_tokens (
         token, action, target_kind, target_id, bill_batch_id, member_id,
         expected_version, runtime_epoch, expires_at, consumed_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    )
    .bind(
      token,
      params.action,
      params.targetKind,
      params.targetId,
      params.billBatchId ?? null,
      params.memberId ?? null,
      params.expectedVersion ?? 1,
      params.runtimeEpoch,
      expiresAt,
      now.toISOString(),
    )
    .run();

  return token;
}

export async function listOutboxEvents(
  db: D1Database,
  statusFilter?: OutboxStatus,
  limit: number = 50,
): Promise<OutboxEventItem[]> {
  const safeLimit = Math.min(Math.max(limit, 1), 100);
  const query = statusFilter
    ? db
        .prepare(
          `SELECT id, event_key, event_type, target_type, target_id, status,
                  attempts, next_attempt_at, last_error, created_at, updated_at
           FROM outbox_events
           WHERE status = ?
           ORDER BY updated_at DESC
           LIMIT ?`,
        )
        .bind(statusFilter, safeLimit)
    : db
        .prepare(
          `SELECT id, event_key, event_type, target_type, target_id, status,
                  attempts, next_attempt_at, last_error, created_at, updated_at
           FROM outbox_events
           ORDER BY CASE status WHEN 'unknown' THEN 0 WHEN 'dead' THEN 1 WHEN 'retry' THEN 2 WHEN 'pending' THEN 3 ELSE 4 END,
                    updated_at DESC
           LIMIT ?`,
        )
        .bind(safeLimit);

  const rows = await query.all<{
    id: string;
    event_key: string;
    event_type: string;
    target_type: string;
    target_id: string;
    status: OutboxStatus;
    attempts: number;
    next_attempt_at: string;
    last_error: string | null;
    created_at: string;
    updated_at: string;
  }>();

  return rows.results.map((r) => ({
    id: r.id,
    eventKey: r.event_key,
    eventType: r.event_type,
    targetType: r.target_type,
    targetId: r.target_id,
    status: r.status,
    attempts: r.attempts,
    nextAttemptAt: r.next_attempt_at,
    lastError: r.last_error,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));
}

export async function getOutboxCounts(db: D1Database): Promise<Record<OutboxStatus, number>> {
  const counts: Record<OutboxStatus, number> = {
    pending: 0,
    leased: 0,
    sent: 0,
    retry: 0,
    unknown: 0,
    dead: 0,
    cancelled: 0,
  };
  const rows = await db
    .prepare(`SELECT status, COUNT(*) AS cnt FROM outbox_events GROUP BY status`)
    .all<{ status: OutboxStatus; cnt: number }>();

  for (const r of rows.results) {
    if (r.status in counts) {
      counts[r.status] = r.cnt;
    }
  }
  return counts;
}

export async function retryOutboxEvent(params: {
  db: D1Database;
  outboxId: string;
  requestId: string;
}): Promise<{ ok: true } | { ok: false; code: "NOT_FOUND" | "UNPROCESSABLE_ENTITY"; message: string }> {
  const row = await params.db
    .prepare(`SELECT id, status FROM outbox_events WHERE id = ? LIMIT 1`)
    .bind(params.outboxId)
    .first<{ id: string; status: OutboxStatus }>();
  if (!row) {
    return { ok: false, code: "NOT_FOUND", message: "Outbox 任务不存在。" };
  }
  if (row.status === "sent" || row.status === "cancelled") {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "已送达或已取消任务无需重试。" };
  }
  const nowIso = new Date().toISOString();
  await params.db.batch([
    params.db
      .prepare(
        `UPDATE outbox_events
         SET status = 'pending',
             attempts = CASE WHEN attempts >= ? THEN 0 ELSE attempts END,
             next_attempt_at = ?,
             lease_until = NULL,
             updated_at = ?
         WHERE id = ?`,
      )
      .bind(OUTBOX_MAX_ATTEMPTS, nowIso, nowIso, params.outboxId),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "outbox.manual_retry",
      entityType: "outbox_event",
      entityId: params.outboxId,
      summary: `管理员手工重试 Outbox 消息任务 (${row.status} -> pending)`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);
  return { ok: true };
}

export async function resolveOutboxEvent(params: {
  db: D1Database;
  outboxId: string;
  resolution: "sent" | "cancelled";
  note?: string;
  requestId: string;
}): Promise<{ ok: true } | { ok: false; code: "NOT_FOUND"; message: string }> {
  const row = await params.db
    .prepare(`SELECT id FROM outbox_events WHERE id = ? LIMIT 1`)
    .bind(params.outboxId)
    .first<{ id: string }>();
  if (!row) {
    return { ok: false, code: "NOT_FOUND", message: "Outbox 任务不存在。" };
  }
  const nowIso = new Date().toISOString();
  await params.db.batch([
    params.db
      .prepare(
        `UPDATE outbox_events
         SET status = ?,
             lease_until = NULL,
             last_error = COALESCE(?, last_error),
             updated_at = ?
         WHERE id = ?`,
      )
      .bind(params.resolution, params.note?.trim() || null, nowIso, params.outboxId),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "outbox.manual_resolve",
      entityType: "outbox_event",
      entityId: params.outboxId,
      summary: `管理员人工核对 Outbox 任务标记为 ${params.resolution}`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);
  return { ok: true };
}

export async function listJobRuns(db: D1Database, limit: number = 30): Promise<JobRunItem[]> {
  const safeLimit = Math.min(Math.max(limit, 1), 100);
  const rows = await db
    .prepare(
      `SELECT id, run_kind, status, started_at, finished_at,
              generated_bills, inferred_payments, scheduled_reminders,
              outbox_sent, outbox_retried, outbox_dead, outbox_unknown, error_summary
       FROM job_runs
       ORDER BY started_at DESC
       LIMIT ?`,
    )
    .bind(safeLimit)
    .all<{
      id: string;
      run_kind: JobRunItem["runKind"];
      status: JobRunItem["status"];
      started_at: string;
      finished_at: string | null;
      generated_bills: number;
      inferred_payments: number;
      scheduled_reminders: number;
      outbox_sent: number;
      outbox_retried: number;
      outbox_dead: number;
      outbox_unknown: number;
      error_summary: string;
    }>();

  return rows.results.map((r) => ({
    id: r.id,
    runKind: r.run_kind,
    status: r.status,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    generatedBills: r.generated_bills,
    inferredPayments: r.inferred_payments,
    scheduledReminders: r.scheduled_reminders,
    outboxSent: r.outbox_sent,
    outboxRetried: r.outbox_retried,
    outboxDead: r.outbox_dead,
    outboxUnknown: r.outbox_unknown,
    errorSummary: r.error_summary,
  }));
}

export async function acquireJobLease(params: {
  db: D1Database;
  leaseKey: string;
  holderId: string;
  ttlSeconds: number;
}): Promise<boolean> {
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + params.ttlSeconds * 1000).toISOString();
  const guardId = crypto.randomUUID();

  try {
    await params.db.batch([
      params.db
        .prepare(
          `INSERT INTO _d1_guards (id, must_be_one)
           SELECT ?, CASE
             WHEN NOT EXISTS (
               SELECT 1 FROM job_leases
               WHERE lease_key = ? AND expires_at > ? AND holder_id <> ?
             ) THEN 1 ELSE 0 END`,
        )
        .bind(guardId, params.leaseKey, nowIso, params.holderId),
      params.db
        .prepare(
          `INSERT INTO job_leases (lease_key, holder_id, expires_at, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(lease_key) DO UPDATE SET
             holder_id = excluded.holder_id,
             expires_at = excluded.expires_at,
             updated_at = excluded.updated_at`,
        )
        .bind(params.leaseKey, params.holderId, expiresAt, nowIso),
      params.db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(guardId),
    ]);
    return true;
  } catch {
    return false;
  }
}

export async function releaseJobLease(
  db: D1Database,
  leaseKey: string,
  holderId: string,
): Promise<void> {
  await db
    .prepare(`DELETE FROM job_leases WHERE lease_key = ? AND holder_id = ?`)
    .bind(leaseKey, holderId)
    .run();
}

export async function readHeartbeatSummary(db: D1Database): Promise<{
  lastJobRun: JobRunItem | null;
  heartbeatHealthy: boolean;
  heartbeatWarning: string | null;
}> {
  const runs = await listJobRuns(db, 1);
  const lastJobRun = runs[0] ?? null;
  if (!lastJobRun) {
    return {
      lastJobRun: null,
      heartbeatHealthy: false,
      heartbeatWarning: "尚未记录任何 Cron 调度心跳。",
    };
  }
  const stale = isHeartbeatStale(lastJobRun.startedAt);
  if (stale) {
    return {
      lastJobRun,
      heartbeatHealthy: false,
      heartbeatWarning: `Cron 心跳已超过 130 分钟未运行（上次：${lastJobRun.startedAt}）。`,
    };
  }
  if (lastJobRun.status === "failed" || lastJobRun.status === "partial_failed") {
    return {
      lastJobRun,
      heartbeatHealthy: false,
      heartbeatWarning: `最近调度异常：${lastJobRun.errorSummary || lastJobRun.status}`,
    };
  }
  return {
    lastJobRun,
    heartbeatHealthy: true,
    heartbeatWarning: null,
  };
}
