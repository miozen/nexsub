import { decryptSecretText, encryptSecretText, maskBotToken } from "../../db/telegram";
import type { WorkerBindings } from "../../env";

export function isNexBotGatewayMode(env: WorkerBindings | undefined): boolean {
  return env?.TELEGRAM_GATEWAY_MODE?.trim().toLowerCase() === "nexbot";
}

export interface ResolvedNexBotGatewayConfig {
  mode: "direct" | "nexbot";
  apiBaseUrl: string;
  serviceKey: string;
  apiToken: string;
  apiTokenHint: string | null;
  callbackSecret: string;
  callbackSecretHint: string | null;
  adminRouteKey: string;
  source: "db" | "env" | "none";
  warning: string | null;
}

export interface NexBotGatewayConfigView {
  mode: "direct" | "nexbot";
  apiBaseUrl: string;
  serviceKey: string;
  apiTokenConfigured: boolean;
  apiTokenHint: string | null;
  callbackSecretConfigured: boolean;
  callbackSecretHint: string | null;
  adminRouteKey: string;
  source: "db" | "env" | "none";
  hasServiceBinding: boolean;
  warning: string | null;
}

interface NexBotGatewayConfigRow {
  mode: string;
  api_base_url: string | null;
  service_key: string | null;
  api_token_enc: string | null;
  api_token_hint: string | null;
  callback_secret_enc: string | null;
  callback_secret_hint: string | null;
  admin_route_key: string | null;
}

async function ensureNexBotGatewayConfigTable(db: D1Database): Promise<void> {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS nexbot_gateway_config (
         id INTEGER PRIMARY KEY CHECK (id = 1),
         mode TEXT NOT NULL DEFAULT 'direct',
         api_base_url TEXT,
         service_key TEXT,
         api_token_enc TEXT,
         api_token_hint TEXT,
         callback_secret_enc TEXT,
         callback_secret_hint TEXT,
         admin_route_key TEXT,
         updated_at TEXT NOT NULL
       )`,
    )
    .run();
}

export async function resolveNexBotGatewayRuntimeConfig(
  db: D1Database | undefined,
  env: WorkerBindings,
): Promise<ResolvedNexBotGatewayConfig> {
  let row: NexBotGatewayConfigRow | null = null;
  if (db) {
    try {
      row = await db
        .prepare(`SELECT * FROM nexbot_gateway_config WHERE id = 1 LIMIT 1`)
        .first<NexBotGatewayConfigRow>();
    } catch {
      // Table not created yet
    }
  }

  const dbToken = row?.api_token_enc ? await decryptSecretText(env, row.api_token_enc) : null;
  const dbCallback = row?.callback_secret_enc
    ? await decryptSecretText(env, row.callback_secret_enc)
    : null;

  const envMode: "direct" | "nexbot" = isNexBotGatewayMode(env) ? "nexbot" : "direct";
  const envBase = env.NEXBOT_API_BASE_URL?.trim().replace(/\/+$/, "") ?? "";
  const envSvcKey = env.NEXBOT_SERVICE_KEY?.trim() || "nexsub";
  const envToken = env.NEXBOT_API_TOKEN?.trim() ?? "";
  const envCallback = env.NEXBOT_CALLBACK_SECRET?.trim() ?? "";
  const envAdminRoute = resolveNexBotAdminRouteKey(env);

  const hasDbRow = Boolean(row);
  const mode: "direct" | "nexbot" = hasDbRow
    ? row?.mode === "nexbot"
      ? "nexbot"
      : "direct"
    : envMode;
  const apiBaseUrl = (row?.api_base_url?.trim() || envBase).replace(/\/+$/, "");
  const serviceKey = row?.service_key?.trim() || envSvcKey;
  const apiToken = dbToken ?? envToken;
  const callbackSecret = dbCallback ?? envCallback;
  const adminRouteKey = row?.admin_route_key?.trim() || envAdminRoute;

  const warning =
    (row?.api_token_enc && !dbToken) || (row?.callback_secret_enc && !dbCallback)
      ? "后台保存的 NexBot 密钥无法解密，请检查 TELEGRAM_CREDENTIALS_KEY 并重新保存。"
      : null;

  const source: "db" | "env" | "none" = hasDbRow
    ? "db"
    : envMode === "nexbot" || envBase || envToken || envCallback
      ? "env"
      : "none";

  return {
    mode,
    apiBaseUrl,
    serviceKey,
    apiToken,
    apiTokenHint: dbToken
      ? row?.api_token_hint ?? maskBotToken(dbToken)
      : envToken
        ? maskBotToken(envToken)
        : null,
    callbackSecret,
    callbackSecretHint: dbCallback
      ? row?.callback_secret_hint ?? maskBotToken(dbCallback)
      : envCallback
        ? maskBotToken(envCallback)
        : null,
    adminRouteKey,
    source,
    warning,
  };
}

export function toNexBotGatewayConfigView(
  cfg: ResolvedNexBotGatewayConfig,
  env: WorkerBindings,
): NexBotGatewayConfigView {
  return {
    mode: cfg.mode,
    apiBaseUrl: cfg.apiBaseUrl,
    serviceKey: cfg.serviceKey,
    apiTokenConfigured: cfg.apiToken.length > 0,
    apiTokenHint: cfg.apiTokenHint,
    callbackSecretConfigured: cfg.callbackSecret.length > 0,
    callbackSecretHint: cfg.callbackSecretHint,
    adminRouteKey: cfg.adminRouteKey,
    source: cfg.source,
    hasServiceBinding: Boolean(env.NEXBOT_SERVICE),
    warning: cfg.warning,
  };
}

export async function saveNexBotGatewayConfig(params: {
  db: D1Database;
  env: WorkerBindings;
  mode?: "direct" | "nexbot";
  apiBaseUrl?: string;
  serviceKey?: string;
  apiToken?: string;
  callbackSecret?: string;
  adminRouteKey?: string;
  clearSecrets?: boolean;
}): Promise<NexBotGatewayConfigView> {
  await ensureNexBotGatewayConfigTable(params.db);
  const existingRow = await params.db
    .prepare(`SELECT * FROM nexbot_gateway_config WHERE id = 1 LIMIT 1`)
    .first<NexBotGatewayConfigRow>();

  const nextMode: "direct" | "nexbot" =
    params.mode === "nexbot" || params.mode === "direct"
      ? params.mode
      : existingRow?.mode === "nexbot"
        ? "nexbot"
        : isNexBotGatewayMode(params.env)
          ? "nexbot"
          : "direct";

  const nextBaseUrl =
    params.apiBaseUrl !== undefined
      ? params.apiBaseUrl.trim().replace(/\/+$/, "")
      : existingRow?.api_base_url ?? "";
  if (nextBaseUrl && !/^https?:\/\//i.test(nextBaseUrl)) {
    throw new Error("NexBot 网关地址须以 http:// 或 https:// 开头。");
  }

  const nextServiceKey =
    params.serviceKey !== undefined
      ? params.serviceKey.trim() || "nexsub"
      : existingRow?.service_key || "nexsub";
  const nextAdminRouteKey =
    params.adminRouteKey !== undefined
      ? params.adminRouteKey.trim() || "nexsub.admin.dm"
      : existingRow?.admin_route_key || "nexsub.admin.dm";

  let nextTokenEnc = existingRow?.api_token_enc ?? null;
  let nextTokenHint = existingRow?.api_token_hint ?? null;
  let nextCbEnc = existingRow?.callback_secret_enc ?? null;
  let nextCbHint = existingRow?.callback_secret_hint ?? null;

  if (params.clearSecrets) {
    nextTokenEnc = null;
    nextTokenHint = null;
    nextCbEnc = null;
    nextCbHint = null;
  } else {
    const cleanToken = params.apiToken?.trim() ?? "";
    if (cleanToken) {
      nextTokenEnc = await encryptSecretText(params.env, cleanToken);
      nextTokenHint = maskBotToken(cleanToken);
    }
    const cleanCb = params.callbackSecret?.trim() ?? "";
    if (cleanCb) {
      nextCbEnc = await encryptSecretText(params.env, cleanCb);
      nextCbHint = maskBotToken(cleanCb);
    }
  }

  const nowIso = new Date().toISOString();
  await params.db
    .prepare(
      `INSERT INTO nexbot_gateway_config (
         id, mode, api_base_url, service_key,
         api_token_enc, api_token_hint,
         callback_secret_enc, callback_secret_hint,
         admin_route_key, updated_at
       ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         mode = excluded.mode,
         api_base_url = excluded.api_base_url,
         service_key = excluded.service_key,
         api_token_enc = excluded.api_token_enc,
         api_token_hint = excluded.api_token_hint,
         callback_secret_enc = excluded.callback_secret_enc,
         callback_secret_hint = excluded.callback_secret_hint,
         admin_route_key = excluded.admin_route_key,
         updated_at = excluded.updated_at`,
    )
    .bind(
      nextMode,
      nextBaseUrl || null,
      nextServiceKey,
      nextTokenEnc,
      nextTokenHint,
      nextCbEnc,
      nextCbHint,
      nextAdminRouteKey,
      nowIso,
    )
    .run();

  const resolved = await resolveNexBotGatewayRuntimeConfig(params.db, params.env);
  return toNexBotGatewayConfigView(resolved, params.env);
}

export function resolveNexBotAdminRouteKey(env: WorkerBindings | undefined): string {
  return env?.NEXBOT_ADMIN_ROUTE_KEY?.trim() || "nexsub.admin.dm";
}

export function resolveNexBotCarRouteKey(carId: string): string {
  return `nexsub.car.${carId}`;
}

export async function resolveCarDispatchTarget(
  db: D1Database,
  carId: string,
): Promise<{
  routeKey?: string;
  targetChatId?: string;
  targetTopicId?: string | null;
}> {
  const row = await db
    .prepare(
      `SELECT tt.chat_id, tt.topic_id
       FROM car_notification_configs cfg
       JOIN telegram_targets tt ON tt.id = cfg.target_id
       WHERE cfg.car_id = ?
       LIMIT 1`,
    )
    .bind(carId)
    .first<{ chat_id: string; topic_id: string | null }>();

  if (row?.chat_id?.trim()) {
    return {
      targetChatId: row.chat_id.trim(),
      targetTopicId: row.topic_id?.trim() || null,
    };
  }
  return { routeKey: resolveNexBotCarRouteKey(carId) };
}
