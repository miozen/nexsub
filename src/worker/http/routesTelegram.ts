import {
  renderGroupBatchMessage,
  type BatchMemberRenderLine,
} from "../../domain/notifications/templates";
import type {
  CarNotificationConfigItem,
  MessageTheme,
  OutboxStatus,
  SaveTelegramCredentialsResult,
  TelegramDiagnosticsResult,
  TelegramModuleStatusData,
} from "../../shared/api";
import { setAutomationPaused } from "../db/installation";
import { prepareOutboxStatement } from "../db/settlements";
import {
  clearAdminBinding,
  createAdminBindCode,
  deleteTelegramDiscovery,
  deleteTelegramTarget,
  getOutboxCounts,
  issueCallbackToken,
  listJobRuns,
  listOutboxEvents,
  listTelegramDiscoveries,
  listTelegramTargets,
  readCarNotificationConfig,
  readHeartbeatSummary,
  readMessageTemplate,
  readNotificationRules,
  readTelegramConfig,
  resolveOutboxEvent,
  resolveTelegramCredentials,
  restoreDefaultMessageTemplate,
  retryOutboxEvent,
  saveTelegramBotCredentials,
  updateMessageTemplate,
  updateNotificationRules,
  updateTelegramBotIdentity,
  updateTelegramDiscovery,
  updateTelegramSettings,
  updateTelegramTarget,
  upsertCarNotificationConfig,
  upsertTelegramTarget,
} from "../db/telegram";
import { processOutboxQueue } from "../scheduler/outbox";
import { runScheduledCycle } from "../scheduler/runner";
import {
  sendCarNotificationTestToAdmin,
  syncBillBatchToTelegram,
} from "../telegram/batchSync";
import { TelegramApiClient } from "../telegram/client";
import { lookupTelegramMember } from "../telegram/lookup";
import {
  handleNexBotInboundRequest,
  NexBotGatewayAdapter,
  resolveNexBotGatewayRuntimeConfig,
  saveNexBotGatewayConfig,
  sendCarNotificationTestViaNexBot,
  syncBillBatchViaNexBot,
  toNexBotGatewayConfigView,
} from "../telegram/nexbotGateway";
import { handleTelegramWebhookRequest } from "../telegram/webhook";
import { AppHttpError, jsonErrorResponse, successEnvelope } from "./errors";
import {
  mapFailureCodeToStatus,
  requireAuthenticatedSession,
  requireSchemaGate,
} from "./guards";
import type { NexSubHonoApp } from "./routesAuth";
import {
  parseJsonObject,
  readOptionalBoolean,
  readOptionalNullableString,
  readOptionalString,
  readRequiredString,
} from "./security";

function parseThemeOrNull(raw: string | null | undefined): MessageTheme | null {
  if (!raw) return null;
  if (raw === "attendant" || raw === "plain") return raw;
  throw new AppHttpError(400, "BAD_INPUT", "无效的消息主题类型。");
}

export function registerTelegramAndSchedulerRoutes(app: NexSubHonoApp): void {
  // Public Telegram Webhook (Secret-header authenticated ONLY; never accepts Web cookies)
  app.post("/telegram/webhook", async (c) => {
    let waitUntilFn: ((promise: Promise<unknown>) => void) | undefined;
    try {
      const ctx = c.executionCtx;
      if (ctx && typeof ctx.waitUntil === "function") {
        waitUntilFn = (p) => ctx.waitUntil(p);
      }
    } catch {
      // No ExecutionContext in non-Worker test invocations
    }
    const res = await handleTelegramWebhookRequest({
      request: c.req.raw,
      env: c.env,
      waitUntil: waitUntilFn,
    });
    if (!res.ok) {
      return jsonErrorResponse(
        c,
        res.httpStatus,
        res.code,
        res.message,
        c.get("requestId"),
      );
    }
    return c.json(
      successEnvelope({ acknowledged: true, status: res.code }, c.get("requestId")),
      200,
    );
  });

  // NexBot Unified Gateway Inbound Event Endpoint (HMAC-SHA256 authenticated ONLY; never accepts Web cookies)
  app.post("/api/v1/nexbot/inbound", async (c) => {
    const res = await handleNexBotInboundRequest({
      request: c.req.raw,
      env: c.env,
    });
    if (!res.ok) {
      return jsonErrorResponse(
        c,
        res.httpStatus,
        res.code,
        res.message,
        c.get("requestId"),
      );
    }
    return c.json(res.body, 200);
  });

  app.get("/api/v1/telegram/status", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: false });

    const [config, outboxCounts, heartbeat] = await Promise.all([
      readTelegramConfig(db, c.env),
      getOutboxCounts(db),
      readHeartbeatSummary(db),
    ]);

    const data: TelegramModuleStatusData = {
      config,
      outboxCounts,
      lastJobRun: heartbeat.lastJobRun,
      heartbeatHealthy: heartbeat.heartbeatHealthy,
      heartbeatWarning: heartbeat.heartbeatWarning,
    };
    return c.json(successEnvelope(data, c.get("requestId")), 200);
  });

  app.get("/api/v1/telegram/nexbot-config", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: false });
    const resolved = await resolveNexBotGatewayRuntimeConfig(db, c.env);
    return c.json(
      successEnvelope(toNexBotGatewayConfigView(resolved, c.env), c.get("requestId")),
      200,
    );
  });

  app.put("/api/v1/telegram/nexbot-config", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const modeRaw = readOptionalString(body, "mode");
    const mode =
      modeRaw === "nexbot" || modeRaw === "direct" ? modeRaw : undefined;
    try {
      const saved = await saveNexBotGatewayConfig({
        db,
        env: c.env,
        mode,
        apiBaseUrl: readOptionalString(body, "apiBaseUrl"),
        serviceKey: readOptionalString(body, "serviceKey"),
        apiToken: readOptionalString(body, "apiToken"),
        callbackSecret: readOptionalString(body, "callbackSecret"),
        adminRouteKey: readOptionalString(body, "adminRouteKey"),
        clearSecrets: readOptionalBoolean(body, "clearSecrets") ?? false,
      });
      return c.json(successEnvelope(saved, c.get("requestId")), 200);
    } catch (err) {
      throw new AppHttpError(
        400,
        "BAD_INPUT",
        err instanceof Error ? err.message : "保存 NexBot 网关配置失败。",
      );
    }
  });

  app.put("/api/v1/telegram/credentials", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const botToken = readOptionalString(body, "botToken");
    const adminTgUserId = readOptionalString(body, "adminTgUserId");
    const clearToken = readOptionalBoolean(body, "clearToken") ?? false;

    let creds;
    try {
      creds = await saveTelegramBotCredentials({
        db,
        env: c.env,
        botToken,
        adminTgUserId,
        clearToken,
        requestId: c.get("requestId"),
      });
    } catch (err) {
      throw new AppHttpError(
        400,
        "BAD_INPUT",
        err instanceof Error ? err.message : "Telegram 配置格式无效。",
      );
    }

    let botVerified = false;
    let webhookRegistered = false;
    let warning: string | null = null;

    if (creds.botToken) {
      const client = new TelegramApiClient({
        botToken: creds.botToken,
        baseUrl: c.env.TELEGRAM_API_BASE_URL,
      });
      const me = await client.getMe();
      if (me.ok) {
        botVerified = true;
        const origin = new URL(c.req.url).origin;
        const webhookUrl = `${origin}/telegram/webhook`;
        const wh = await client.setWebhook({
          url: webhookUrl,
          secretToken: creds.webhookSecret,
        });
        if (wh.ok) {
          webhookRegistered = true;
          await updateTelegramBotIdentity({
            db,
            botId: String(me.result.id),
            botUsername: me.result.username ?? "",
            webhookUrl,
          });
        } else {
          await updateTelegramBotIdentity({
            db,
            botId: String(me.result.id),
            botUsername: me.result.username ?? "",
          });
          warning = `机器人已保存并连通（@${me.result.username ?? me.result.id}），但自动注册回调未完成：${wh.description}`;
        }
      } else {
        warning = `凭据已保存，但连通校验失败：${me.description}`;
      }
    }

    const config = await readTelegramConfig(db, c.env);
    const result: SaveTelegramCredentialsResult = {
      config,
      botVerified,
      webhookRegistered,
      warning,
    };
    return c.json(successEnvelope(result, c.get("requestId")), 200);
  });

  app.get("/api/v1/telegram/cars/configs", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: false });
    const carRows = await db
      .prepare(`SELECT id FROM cars ORDER BY created_at DESC`)
      .all<{ id: string }>();
    const rawConfigs = await Promise.all(
      carRows.results.map((r) => readCarNotificationConfig(db, r.id)),
    );
    const configs: CarNotificationConfigItem[] = rawConfigs.filter(
      (item): item is CarNotificationConfigItem => item !== null,
    );
    return c.json(successEnvelope(configs, c.get("requestId")), 200);
  });

  app.patch("/api/v1/telegram/settings", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const pinBillsDefault = readOptionalBoolean(body, "pinBillsDefault");
    if (pinBillsDefault === undefined) {
      throw new AppHttpError(400, "BAD_INPUT", "缺少 pinBillsDefault 参数。");
    }
    await updateTelegramSettings({
      db,
      pinBillsDefault,
      requestId: c.get("requestId"),
    });
    const config = await readTelegramConfig(db, c.env);
    return c.json(successEnvelope(config, c.get("requestId")), 200);
  });

  app.post("/api/v1/telegram/bind-code", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const result = await createAdminBindCode({
      db,
      requestId: c.get("requestId"),
    });
    return c.json(successEnvelope(result, c.get("requestId")), 201);
  });

  app.delete("/api/v1/telegram/admin-binding", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    await clearAdminBinding({ db, requestId: c.get("requestId") });
    return c.json(successEnvelope({ unbound: true }, c.get("requestId")), 200);
  });

  app.get("/api/v1/telegram/targets", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: false });
    const items = await listTelegramTargets(db);
    return c.json(successEnvelope(items, c.get("requestId")), 200);
  });

  app.post("/api/v1/telegram/targets", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const chatId = readRequiredString(body, "chatId", "chatId");
    const chatType = (readOptionalString(body, "chatType") ?? "supergroup") as
      | "group"
      | "supergroup"
      | "private";
    if (chatType !== "group" && chatType !== "supergroup" && chatType !== "private") {
      throw new AppHttpError(400, "BAD_INPUT", "chatType 无效。");
    }
    const targetId = await upsertTelegramTarget({
      db,
      chatId,
      topicId: readOptionalNullableString(body, "topicId"),
      chatType,
      title: readRequiredString(body, "title", "title"),
      topicTitle: readOptionalString(body, "topicTitle") ?? "",
      botCanSend: readOptionalBoolean(body, "botCanSend") ?? true,
      botCanPin: readOptionalBoolean(body, "botCanPin") ?? false,
      isActive: true,
    });
    return c.json(successEnvelope({ targetId }, c.get("requestId")), 201);
  });

  app.patch("/api/v1/telegram/targets/:id", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const res = await updateTelegramTarget({
      db,
      targetId: c.req.param("id"),
      title: readOptionalString(body, "title"),
      topicTitle: readOptionalString(body, "topicTitle"),
      memberVisibilityConfirmed: readOptionalBoolean(body, "memberVisibilityConfirmed"),
      isActive: readOptionalBoolean(body, "isActive"),
      requestId: c.get("requestId"),
    });
    if (!res.ok) {
      throw new AppHttpError(mapFailureCodeToStatus(res.code), res.code, res.message);
    }
    return c.json(successEnvelope({ updated: true }, c.get("requestId")), 200);
  });

  app.delete("/api/v1/telegram/targets/:id", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const res = await deleteTelegramTarget({
      db,
      targetId: c.req.param("id"),
      requestId: c.get("requestId"),
    });
    if (!res.ok) {
      throw new AppHttpError(mapFailureCodeToStatus(res.code), res.code, res.message);
    }
    return c.json(successEnvelope({ deleted: true }, c.get("requestId")), 200);
  });

  app.post("/api/v1/telegram/targets/:id/send-register", async (c) => {
    const { db, installation } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const targets = await listTelegramTargets(db);
    const target = targets.find((t) => t.id === c.req.param("id"));
    if (!target) {
      throw new AppHttpError(404, "NOT_FOUND", "Telegram 目标不存在。");
    }

    const gwCfg = await resolveNexBotGatewayRuntimeConfig(db, c.env);
    if (gwCfg.mode === "nexbot") {
      const adapter = new NexBotGatewayAdapter({ env: c.env, resolvedConfig: gwCfg });
      if (!adapter.isConfigured()) {
        throw new AppHttpError(503, "TELEGRAM_NOT_CONFIGURED", "尚未配置 NexBot 网关地址或 API Token。");
      }
      const sendRes = await adapter.dispatchMessage({
        idempotencyKey: `nexsub:register_prompt:${target.id}:${Date.now()}`,
        targetChatId: target.chatId,
        targetTopicId: target.topicId,
        mode: "create",
        text: "👋 请群内车友点击下方「登记我的 Telegram 身份」完成一次性身份记录（仅用于身份识别，不会自动扣费或上车）。",
        parseMode: "HTML",
        buttons: [
          [
            {
              text: "📝 登记我的 Telegram 身份",
              action: "register_member",
              payload: { targetId: target.id },
            },
          ],
        ],
      });
      if (!sendRes.ok) {
        throw new AppHttpError(502, "TELEGRAM_API_ERROR", sendRes.detail);
      }
      return c.json(
        successEnvelope({ messageId: sendRes.data?.jobId ?? "nexbot_queued" }, c.get("requestId")),
        200,
      );
    }

    const creds = await resolveTelegramCredentials(db, c.env);
    const token = creds.botToken;
    if (!token) {
      throw new AppHttpError(503, "TELEGRAM_NOT_CONFIGURED", "尚未配置 Telegram 机器人 Token。");
    }

    const regToken = await issueCallbackToken({
      db,
      action: "register_member",
      targetKind: "target",
      targetId: target.id,
      runtimeEpoch: installation.runtimeEpoch,
    });

    const client = new TelegramApiClient({
      botToken: token,
      baseUrl: c.env.TELEGRAM_API_BASE_URL,
    });
    const sendRes = await client.sendMessage({
      chatId: target.chatId,
      topicId: target.topicId,
      text: "👋 请群内车友点击下方「登记我的 Telegram 身份」完成一次性身份记录（仅用于身份识别，不会自动扣费或上车）。",
      replyMarkup: {
        inline_keyboard: [[{ text: "📝 登记我的 Telegram 身份", callback_data: regToken }]],
      },
    });
    if (!sendRes.ok) {
      throw new AppHttpError(502, "TELEGRAM_API_ERROR", sendRes.description);
    }
    return c.json(
      successEnvelope({ messageId: String(sendRes.result.message_id) }, c.get("requestId")),
      200,
    );
  });

  app.get("/api/v1/telegram/discoveries", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: false });
    const items = await listTelegramDiscoveries(db);
    return c.json(successEnvelope(items, c.get("requestId")), 200);
  });

  app.patch("/api/v1/telegram/discoveries/:id", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const res = await updateTelegramDiscovery({
      db,
      id: c.req.param("id"),
      displayName: readRequiredString(body, "displayName", "displayName"),
      requestId: c.get("requestId"),
    });
    if (!res.ok) {
      throw new AppHttpError(mapFailureCodeToStatus(res.code), res.code, res.message);
    }
    return c.json(successEnvelope({ updated: true }, c.get("requestId")), 200);
  });

  app.delete("/api/v1/telegram/discoveries/:id", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const res = await deleteTelegramDiscovery({
      db,
      id: c.req.param("id"),
      requestId: c.get("requestId"),
    });
    if (!res.ok) {
      throw new AppHttpError(mapFailureCodeToStatus(res.code), res.code, res.message);
    }
    return c.json(successEnvelope({ deleted: true }, c.get("requestId")), 200);
  });

  app.post("/api/v1/telegram/lookup-member", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const res = await lookupTelegramMember({
      db,
      env: c.env,
      tgUserId: readRequiredString(body, "tgUserId", "tgUserId"),
      chatId: readOptionalNullableString(body, "chatId") ?? null,
    });
    if (!res.ok) {
      throw new AppHttpError(mapFailureCodeToStatus(res.code), res.code, res.message);
    }
    return c.json(successEnvelope(res.result, c.get("requestId")), 200);
  });

  app.get("/api/v1/cars/:id/notification-config", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: false });
    const config = await readCarNotificationConfig(db, c.req.param("id"));
    if (!config) {
      throw new AppHttpError(404, "NOT_FOUND", "合租车不存在。");
    }
    return c.json(successEnvelope(config, c.get("requestId")), 200);
  });

  app.put("/api/v1/cars/:id/notification-config", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const rawQrIds = Array.isArray(body.qrAssetIds)
      ? body.qrAssetIds.filter((x): x is string => typeof x === "string")
      : [];

    const res = await upsertCarNotificationConfig({
      db,
      carId: c.req.param("id"),
      targetId: readOptionalNullableString(body, "targetId") ?? null,
      qrAssetIds: rawQrIds,
      combinedQrAssetId: readOptionalNullableString(body, "combinedQrAssetId"),
      themeOverride: parseThemeOrNull(readOptionalNullableString(body, "themeOverride")),
      pinBillOverride:
        body.pinBillOverride === null
          ? null
          : readOptionalBoolean(body, "pinBillOverride") ?? null,
      customTitle: readOptionalString(body, "customTitle") ?? "",
      customOpening: readOptionalString(body, "customOpening") ?? "",
      customClosing: readOptionalString(body, "customClosing") ?? "",
      customSalutation: readOptionalString(body, "customSalutation") ?? "",
      hideOptionalSummary: readOptionalBoolean(body, "hideOptionalSummary") ?? false,
      notifyEnabled: readOptionalBoolean(body, "notifyEnabled") ?? true,
      requestId: c.get("requestId"),
    });
    if (!res.ok) {
      throw new AppHttpError(mapFailureCodeToStatus(res.code), res.code, res.message);
    }
    return c.json(successEnvelope(res.config, c.get("requestId")), 200);
  });

  app.post("/api/v1/cars/:id/notification-config/test-send", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const gwCfg = await resolveNexBotGatewayRuntimeConfig(db, c.env);
    if (gwCfg.mode === "nexbot") {
      const adapter = new NexBotGatewayAdapter({ env: c.env, resolvedConfig: gwCfg });
      if (!adapter.isConfigured()) {
        throw new AppHttpError(503, "TELEGRAM_NOT_CONFIGURED", "尚未配置 NexBot 网关地址或 API Token。");
      }
      const res = await sendCarNotificationTestViaNexBot({
        db,
        adapter,
        carId: c.req.param("id"),
      });
      if (!res.ok) {
        const status = res.code === "NOT_FOUND" ? 404 : 502;
        throw new AppHttpError(status, res.code, res.message);
      }
      return c.json(
        successEnvelope(
          {
            messageId: res.messageId,
            usedRealBatch: res.usedRealBatch,
            hasQr: res.hasQr,
          },
          c.get("requestId"),
        ),
        200,
      );
    }

    const creds = await resolveTelegramCredentials(db, c.env);
    if (!creds.botToken) {
      throw new AppHttpError(503, "TELEGRAM_NOT_CONFIGURED", "尚未配置 Telegram 机器人 Token。");
    }
    const tgConfig = await readTelegramConfig(db, c.env);
    if (!tgConfig.adminBound || !tgConfig.adminPrivateChatId) {
      throw new AppHttpError(422, "UNPROCESSABLE_ENTITY", "请先绑定管理员 Telegram 私聊。");
    }

    const client = new TelegramApiClient({
      botToken: creds.botToken,
      baseUrl: c.env.TELEGRAM_API_BASE_URL,
    });
    const res = await sendCarNotificationTestToAdmin({
      db,
      client,
      carId: c.req.param("id"),
      adminPrivateChatId: tgConfig.adminPrivateChatId,
    });
    if (!res.ok) {
      const status = res.code === "NOT_FOUND" ? 404 : 502;
      throw new AppHttpError(status, res.code, res.message);
    }
    return c.json(
      successEnvelope(
        {
          messageId: res.messageId,
          usedRealBatch: res.usedRealBatch,
          hasQr: res.hasQr,
        },
        c.get("requestId"),
      ),
      200,
    );
  });

  app.get("/api/v1/notification-rules", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: false });
    const rules = await readNotificationRules(db);
    return c.json(successEnvelope(rules, c.get("requestId")), 200);
  });

  app.patch("/api/v1/notification-rules", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    let overdueReminderIntervalDays: number | undefined;
    if (Object.prototype.hasOwnProperty.call(body, "overdueReminderIntervalDays")) {
      const raw = body.overdueReminderIntervalDays;
      if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > 30) {
        throw new AppHttpError(400, "BAD_INPUT", "逾期提醒间隔天数必须为 1 到 30 之间的整数。");
      }
      overdueReminderIntervalDays = raw;
    }
    const rules = await updateNotificationRules({
      db,
      patch: {
        globalEnabled: readOptionalBoolean(body, "globalEnabled"),
        renewalEnabled: readOptionalBoolean(body, "renewalEnabled"),
        lowBalanceEnabled: readOptionalBoolean(body, "lowBalanceEnabled"),
        carBillEnabled: readOptionalBoolean(body, "carBillEnabled"),
        overdueReminderEnabled: readOptionalBoolean(body, "overdueReminderEnabled"),
        ...(overdueReminderIntervalDays !== undefined
          ? { overdueReminderIntervalDays }
          : {}),
        leaveReminderEnabled: readOptionalBoolean(body, "leaveReminderEnabled"),
        dailyDigestEnabled: readOptionalBoolean(body, "dailyDigestEnabled"),
        dailyDigestOnlyWhenTodos: readOptionalBoolean(body, "dailyDigestOnlyWhenTodos"),
        adminAlertEnabled: readOptionalBoolean(body, "adminAlertEnabled"),
        autoInferredEnabled: readOptionalBoolean(body, "autoInferredEnabled"),
      },
      requestId: c.get("requestId"),
    });
    return c.json(successEnvelope(rules, c.get("requestId")), 200);
  });

  app.get("/api/v1/message-templates", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: false });
    const tpl = await readMessageTemplate(db);
    return c.json(successEnvelope(tpl, c.get("requestId")), 200);
  });

  app.patch("/api/v1/message-templates", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const tpl = await updateMessageTemplate({
      db,
      patch: {
        defaultTheme: parseThemeOrNull(readOptionalString(body, "defaultTheme")) ?? undefined,
        titleTemplate: readOptionalString(body, "titleTemplate"),
        openingTemplate: readOptionalString(body, "openingTemplate"),
        closingTemplate: readOptionalString(body, "closingTemplate"),
        salutation: readOptionalString(body, "salutation"),
        hideOptionalSummary: readOptionalBoolean(body, "hideOptionalSummary"),
      },
      requestId: c.get("requestId"),
    });
    return c.json(successEnvelope(tpl, c.get("requestId")), 200);
  });

  app.post("/api/v1/message-templates/restore-default", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const tpl = await restoreDefaultMessageTemplate(db, c.get("requestId"));
    return c.json(successEnvelope(tpl, c.get("requestId")), 200);
  });

  app.post("/api/v1/message-templates/preview", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const stored = await readMessageTemplate(db);
    const theme =
      parseThemeOrNull(readOptionalString(body, "theme")) ?? stored.defaultTheme;

    const sampleMembers: BatchMemberRenderLine[] = [
      {
        billId: "bill_sim_1",
        memberDisplayName: "示例成员 A",
        serviceStartDate: "2026-12-15",
        serviceEndDate: "2027-01-15",
        finalAmountMinor: 1800,
        netSettledMinor: 1800,
        remainingMinor: 0,
        displayStatus: "settled",
        hasPendingClaim: false,
      },
      {
        billId: "bill_sim_2",
        memberDisplayName: "示例成员 B",
        serviceStartDate: "2026-12-15",
        serviceEndDate: "2027-01-15",
        finalAmountMinor: 1800,
        netSettledMinor: 0,
        remainingMinor: 1800,
        displayStatus: "pending",
        hasPendingClaim: false,
      },
      {
        billId: "bill_sim_3",
        memberDisplayName: "示例成员 C",
        serviceStartDate: "2026-12-15",
        serviceEndDate: "2027-01-15",
        finalAmountMinor: 1800,
        netSettledMinor: 0,
        remainingMinor: 1800,
        displayStatus: "pending",
        hasPendingClaim: true,
      },
      {
        billId: "bill_sim_4",
        memberDisplayName: "示例成员 D",
        serviceStartDate: "2026-12-15",
        serviceEndDate: "2027-01-15",
        finalAmountMinor: 1800,
        netSettledMinor: 1000,
        remainingMinor: 800,
        displayStatus: "partial",
        hasPendingClaim: false,
      },
      {
        billId: "bill_sim_5",
        memberDisplayName: "示例成员 E",
        serviceStartDate: "2026-12-15",
        serviceEndDate: "2027-01-15",
        finalAmountMinor: 1800,
        netSettledMinor: 0,
        remainingMinor: 0,
        displayStatus: "voided",
        hasPendingClaim: false,
        leaveConflict: true,
      },
    ];

    const preview = renderGroupBatchMessage({
      carTitle: "示例合租车（4K 家庭组）",
      startDate: "2026-12-15",
      dueDate: "2026-12-15",
      currencyCode: "CNY",
      minorUnits: 2,
      batchStatus: "open",
      theme,
      template: {
        titleTemplate: readOptionalString(body, "titleTemplate") ?? stored.titleTemplate,
        openingTemplate: readOptionalString(body, "openingTemplate") ?? stored.openingTemplate,
        closingTemplate: readOptionalString(body, "closingTemplate") ?? stored.closingTemplate,
        salutation: readOptionalString(body, "salutation") ?? stored.salutation,
        hideOptionalSummary:
          readOptionalBoolean(body, "hideOptionalSummary") ?? stored.hideOptionalSummary,
      },
      members: sampleMembers,
      hasQr: readOptionalBoolean(body, "hasQr") ?? true,
    });

    return c.json(successEnvelope(preview, c.get("requestId")), 200);
  });

  app.post("/api/v1/message-templates/test-send", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });

    const body = await parseJsonObject(c);
    const stored = await readMessageTemplate(db);
    const theme =
      parseThemeOrNull(readOptionalString(body, "theme")) ?? stored.defaultTheme;

    const preview = renderGroupBatchMessage({
      carTitle: "测试模板车（管理员私聊预览）",
      startDate: "2026-12-15",
      dueDate: "2026-12-15",
      currencyCode: "CNY",
      minorUnits: 2,
      batchStatus: "open",
      theme,
      template: {
        titleTemplate: readOptionalString(body, "titleTemplate") ?? stored.titleTemplate,
        openingTemplate: readOptionalString(body, "openingTemplate") ?? stored.openingTemplate,
        closingTemplate: readOptionalString(body, "closingTemplate") ?? stored.closingTemplate,
        salutation: readOptionalString(body, "salutation") ?? stored.salutation,
        hideOptionalSummary:
          readOptionalBoolean(body, "hideOptionalSummary") ?? stored.hideOptionalSummary,
      },
      members: [
        {
          billId: "bill_test",
          memberDisplayName: "测试成员",
          serviceStartDate: "2026-12-15",
          serviceEndDate: "2027-01-15",
          finalAmountMinor: 1500,
          netSettledMinor: 0,
          remainingMinor: 1500,
          displayStatus: "pending",
          hasPendingClaim: false,
        },
      ],
      hasQr: false,
    });

    const gwCfg = await resolveNexBotGatewayRuntimeConfig(db, c.env);
    if (gwCfg.mode === "nexbot") {
      const adapter = new NexBotGatewayAdapter({ env: c.env, resolvedConfig: gwCfg });
      if (!adapter.isConfigured()) {
        throw new AppHttpError(503, "TELEGRAM_NOT_CONFIGURED", "尚未配置 NexBot 网关地址或 API Token。");
      }
      const sent = await adapter.dispatchMessage({
        idempotencyKey: `nexsub:tpl_test:${Date.now()}`,
        routeKey: adapter.adminRouteKey,
        mode: "create",
        text: `[私聊试发预览]\n\n${preview.text}`,
        parseMode: "HTML",
      });
      if (!sent.ok) {
        throw new AppHttpError(502, "TELEGRAM_API_ERROR", sent.detail);
      }
      return c.json(
        successEnvelope({ messageId: sent.data?.jobId ?? "nexbot_queued" }, c.get("requestId")),
        200,
      );
    }

    const creds = await resolveTelegramCredentials(db, c.env);
    const token = creds.botToken;
    if (!token) {
      throw new AppHttpError(503, "TELEGRAM_NOT_CONFIGURED", "尚未配置 Telegram 机器人 Token。");
    }
    const tgConfig = await readTelegramConfig(db, c.env);
    if (!tgConfig.adminBound || !tgConfig.adminPrivateChatId) {
      throw new AppHttpError(422, "UNPROCESSABLE_ENTITY", "请先绑定管理员 Telegram 私聊。");
    }

    const client = new TelegramApiClient({
      botToken: token,
      baseUrl: c.env.TELEGRAM_API_BASE_URL,
    });
    const sent = await client.sendMessage({
      chatId: tgConfig.adminPrivateChatId,
      text: `[私聊试发预览]\n\n${preview.text}`,
    });
    if (!sent.ok) {
      throw new AppHttpError(502, "TELEGRAM_API_ERROR", sent.description);
    }
    return c.json(
      successEnvelope({ messageId: String(sent.result.message_id) }, c.get("requestId")),
      200,
    );
  });

  app.post("/api/v1/bill-batches/:id/send-telegram", async (c) => {
    const { db, installation } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const forceTemplateRefresh = readOptionalBoolean(body, "forceTemplateRefresh") ?? false;
    const batchId = c.req.param("id");

    const gwCfg = await resolveNexBotGatewayRuntimeConfig(db, c.env);
    if (gwCfg.mode === "nexbot") {
      const adapter = new NexBotGatewayAdapter({ env: c.env, resolvedConfig: gwCfg });
      if (!adapter.isConfigured()) {
        throw new AppHttpError(503, "TELEGRAM_NOT_CONFIGURED", "尚未配置 NexBot 网关地址或 API Token。");
      }
      const res = await syncBillBatchViaNexBot({
        db,
        adapter,
        batchId,
        idempotencySuffix: `manual_${Date.now()}`,
      });
      if (res.status !== "sent" && res.status !== "skipped") {
        const eventKey = `manual_sync:${batchId}:${Date.now()}`;
        const event = prepareOutboxStatement(db, {
          eventKey,
          eventType: "bill_batch.manual_sync",
          targetType: "bill_batch",
          targetId: batchId,
          payload: { batchId, forceTemplateRefresh },
          nowIso: new Date().toISOString(),
        });
        const status = res.status === "unknown" ? "unknown" : res.status === "permanent" ? "dead" : "retry";
        await db.batch([event, db.prepare("UPDATE outbox_events SET status = ?, last_error = ? WHERE event_key = ?")
          .bind(status, res.detail.slice(0, 250), eventKey)]);
        throw new AppHttpError(502, "TELEGRAM_API_ERROR", `发送未完成，请检查发送队列：${res.detail}`);
      }
      return c.json(successEnvelope(res, c.get("requestId")), 200);
    }

    const creds = await resolveTelegramCredentials(db, c.env);
    const token = creds.botToken;
    if (!token) {
      throw new AppHttpError(503, "TELEGRAM_NOT_CONFIGURED", "尚未配置 Telegram 机器人 Token。");
    }

    const client = new TelegramApiClient({
      botToken: token,
      baseUrl: c.env.TELEGRAM_API_BASE_URL,
    });
    const res = await syncBillBatchToTelegram({
      db,
      client,
      batchId,
      runtimeEpoch: installation.runtimeEpoch,
      forceTemplateRefresh,
    });
    if (res.status !== "sent" && res.status !== "skipped") {
      const eventKey = `manual_sync:${batchId}:${Date.now()}`;
      const event = prepareOutboxStatement(db, {
        eventKey,
        eventType: "bill_batch.manual_sync",
        targetType: "bill_batch",
        targetId: batchId,
        payload: { batchId, forceTemplateRefresh },
        nowIso: new Date().toISOString(),
      });
      const status = res.status === "unknown" ? "unknown" : res.status === "permanent" ? "dead" : "retry";
      await db.batch([event, db.prepare("UPDATE outbox_events SET status = ?, last_error = ? WHERE event_key = ?")
        .bind(status, res.detail.slice(0, 250), eventKey)]);
      throw new AppHttpError(502, "TELEGRAM_API_ERROR", `发送未完成，请检查发送队列：${res.detail}`);
    }
    return c.json(successEnvelope(res, c.get("requestId")), 200);
  });

  app.get("/api/v1/telegram/outbox", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: false });
    const status = c.req.query("status") as OutboxStatus | undefined;
    const limitRaw = c.req.query("limit");
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 50;
    const items = await listOutboxEvents(db, status, Number.isFinite(limit) ? limit : 50);
    return c.json(successEnvelope(items, c.get("requestId")), 200);
  });

  app.post("/api/v1/telegram/outbox/:id/retry", async (c) => {
    const { db, installation } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const res = await retryOutboxEvent({
      db,
      outboxId: c.req.param("id"),
      requestId: c.get("requestId"),
    });
    if (!res.ok) {
      throw new AppHttpError(mapFailureCodeToStatus(res.code), res.code, res.message);
    }
    const dispatch = await processOutboxQueue({
      db,
      env: c.env,
      runtimeEpoch: installation.runtimeEpoch,
      limit: 5,
    });
    return c.json(successEnvelope({ retried: true, dispatch }, c.get("requestId")), 200);
  });

  app.post("/api/v1/telegram/outbox/:id/resolve", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const resolution = readRequiredString(body, "resolution", "resolution");
    if (resolution !== "sent" && resolution !== "cancelled") {
      throw new AppHttpError(400, "BAD_INPUT", "resolution 须为 sent 或 cancelled。");
    }
    const res = await resolveOutboxEvent({
      db,
      outboxId: c.req.param("id"),
      resolution,
      note: readOptionalString(body, "note"),
      requestId: c.get("requestId"),
    });
    if (!res.ok) {
      throw new AppHttpError(mapFailureCodeToStatus(res.code), res.code, res.message);
    }
    return c.json(successEnvelope({ resolved: true }, c.get("requestId")), 200);
  });

  app.post("/api/v1/telegram/diagnostics", async (c) => {
    const { db, installation } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });

    const gwCfg = await resolveNexBotGatewayRuntimeConfig(db, c.env);
    if (gwCfg.mode === "nexbot") {
      const issues: string[] = [];
      const adapter = new NexBotGatewayAdapter({ env: c.env, resolvedConfig: gwCfg });
      if (!c.env.NEXBOT_SERVICE && !gwCfg.apiBaseUrl) {
        issues.push("尚未配置 NexBot 网关地址（API Base URL）。");
      }
      if (!gwCfg.apiToken) {
        issues.push("尚未配置 NexBot API Token。");
      }
      if (gwCfg.callbackSecret.length < 16) {
        issues.push("尚未配置有效的 NexBot 回调签名密钥（Callback Secret，至少 16 位）。");
      }

      let botReachable = false;
      let botUsername: string | null = null;
      if (c.env.NEXBOT_SERVICE || gwCfg.apiBaseUrl) {
        const health = await adapter.checkHealth();
        if (health.ok) {
          botReachable = true;
          botUsername = health.botUsername;
          if (health.status !== "ok") {
            issues.push(`NexBot 网关运行状态异常：${health.status}`);
          }
        } else {
          issues.push(`NexBot 网关健康检查失败：${health.detail}`);
        }
      }

      const targets = await listTelegramTargets(db);
      const targetChecks: TelegramDiagnosticsResult["targetChecks"] = targets
        .filter((x) => x.isActive)
        .slice(0, 15)
        .map((t) => ({
          targetId: t.id,
          title: t.title || t.chatId,
          reachable: botReachable && Boolean(gwCfg.apiToken),
          canPin: t.botCanPin,
          detail:
            botReachable && gwCfg.apiToken
              ? `由 NexBot 网关代发（chatId: ${t.chatId}）`
              : "等待 NexBot 网关配置完成",
        }));

      const result: TelegramDiagnosticsResult = {
        botReachable,
        botUsername,
        webhookConfigured: gwCfg.callbackSecret.length >= 16,
        adminDmReachable: botReachable && Boolean(gwCfg.apiToken) && Boolean(gwCfg.adminRouteKey),
        targetChecks,
        issues,
      };
      return c.json(successEnvelope(result, c.get("requestId")), 200);
    }

    const creds = await resolveTelegramCredentials(db, c.env);
    const token = creds.botToken;
    const webhookSecret = creds.webhookSecret;
    const issues: string[] = [];

    if (!token) {
      issues.push("尚未配置机器人 Token。");
    }
    if (!webhookSecret) {
      issues.push("尚未生成消息回调校验密钥。");
    }

    let botReachable = false;
    let botUsername: string | null = null;
    let webhookConfigured = false;
    let adminDmReachable = false;
    const targetChecks: TelegramDiagnosticsResult["targetChecks"] = [];

    if (token) {
      const client = new TelegramApiClient({
        botToken: token,
        baseUrl: c.env.TELEGRAM_API_BASE_URL,
      });
      const me = await client.getMe();
      if (me.ok) {
        botReachable = true;
        botUsername = me.result.username ?? null;
      } else {
        issues.push(`Bot getMe 失败：${me.description}`);
      }

      const wh = await client.getWebhookInfo();
      if (wh.ok && wh.result.url) {
        webhookConfigured = true;
      } else {
        issues.push("Webhook URL 尚未在 Telegram 侧注册或 getWebhookInfo 失败。");
      }

      if (!installation.maintenanceMode && me.ok) {
        await updateTelegramBotIdentity({
          db,
          botId: String(me.result.id),
          botUsername: botUsername ?? "",
          ...(wh.ok && wh.result.url ? { webhookUrl: wh.result.url } : {}),
        });
      }

      const cfg = await readTelegramConfig(db, c.env);
      if (cfg.adminPrivateChatId) {
        const dmCheck = await client.getChat(cfg.adminPrivateChatId);
        adminDmReachable = dmCheck.ok;
        if (!dmCheck.ok) {
          issues.push(`管理员私聊不可达：${dmCheck.description}`);
        }
      } else {
        issues.push("管理员尚未通过 /bind 绑定私聊。");
      }

      const targets = await listTelegramTargets(db);
      for (const t of targets.filter((x) => x.isActive).slice(0, 15)) {
        const chatCheck = await client.getChat(t.chatId);
        targetChecks.push({
          targetId: t.id,
          title: t.title || t.chatId,
          reachable: chatCheck.ok,
          canPin: t.botCanPin,
          detail: chatCheck.ok ? "可达" : chatCheck.description,
        });
      }
    }

    const result: TelegramDiagnosticsResult = {
      botReachable,
      botUsername,
      webhookConfigured,
      adminDmReachable,
      targetChecks,
      issues,
    };
    return c.json(successEnvelope(result, c.get("requestId")), 200);
  });

  app.post("/api/v1/ops/automation", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const paused = readOptionalBoolean(body, "paused");
    if (paused === undefined) {
      throw new AppHttpError(400, "BAD_INPUT", "缺少布尔字段 paused。");
    }
    const updated = await setAutomationPaused({
      db,
      paused,
      requestId: c.get("requestId"),
    });
    return c.json(
      successEnvelope({ automationPaused: updated?.automationPaused ?? paused }, c.get("requestId")),
      200,
    );
  });

  app.post("/api/v1/ops/jobs/run", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const kind = (readOptionalString(body, "runKind") ?? "manual_cron") as
      | "manual_cron"
      | "manual_outbox";
    if (kind !== "manual_cron" && kind !== "manual_outbox") {
      throw new AppHttpError(400, "BAD_INPUT", "runKind 须为 manual_cron 或 manual_outbox。");
    }
    const forceReminders = readOptionalBoolean(body, "forceReminders") ?? false;
    const asOfDate = readOptionalString(body, "asOfDate");
    const result = await runScheduledCycle({
      db,
      env: c.env,
      runKind: kind,
      asOfDate,
      forceReminders,
    });
    return c.json(successEnvelope(result, c.get("requestId")), 200);
  });

  app.get("/api/v1/ops/job-runs", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: false });
    const limitRaw = c.req.query("limit");
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 30;
    const items = await listJobRuns(db, Number.isFinite(limit) ? limit : 30);
    return c.json(successEnvelope(items, c.get("requestId")), 200);
  });
}
