import {
  renderGroupBatchMessage,
  type BatchMemberRenderLine,
} from "../../domain/notifications/templates";
import type {
  MessageTheme,
  OutboxStatus,
  TelegramDiagnosticsResult,
  TelegramModuleStatusData,
} from "../../shared/api";
import { setAutomationPaused } from "../db/installation";
import { prepareOutboxStatement } from "../db/settlements";
import {
  clearAdminBinding,
  createAdminBindCode,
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
  restoreDefaultMessageTemplate,
  retryOutboxEvent,
  updateMessageTemplate,
  updateNotificationRules,
  updateTelegramBotIdentity,
  updateTelegramSettings,
  updateTelegramTarget,
  upsertCarNotificationConfig,
  upsertTelegramTarget,
} from "../db/telegram";
import { processOutboxQueue } from "../scheduler/outbox";
import { runScheduledCycle } from "../scheduler/runner";
import { syncBillBatchToTelegram } from "../telegram/batchSync";
import { TelegramApiClient } from "../telegram/client";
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
    const res = await handleTelegramWebhookRequest({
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
    return c.json(
      successEnvelope({ acknowledged: true, status: res.code }, c.get("requestId")),
      200,
    );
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

  app.post("/api/v1/telegram/targets/:id/send-register", async (c) => {
    const { db, installation } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const token = c.env.TELEGRAM_BOT_TOKEN?.trim();
    if (!token) {
      throw new AppHttpError(503, "TELEGRAM_NOT_CONFIGURED", "尚未配置 TELEGRAM_BOT_TOKEN。");
    }
    const targets = await listTelegramTargets(db);
    const target = targets.find((t) => t.id === c.req.param("id"));
    if (!target) {
      throw new AppHttpError(404, "NOT_FOUND", "Telegram 目标不存在。");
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
    const rules = await updateNotificationRules({
      db,
      patch: {
        globalEnabled: readOptionalBoolean(body, "globalEnabled"),
        renewalEnabled: readOptionalBoolean(body, "renewalEnabled"),
        lowBalanceEnabled: readOptionalBoolean(body, "lowBalanceEnabled"),
        carBillEnabled: readOptionalBoolean(body, "carBillEnabled"),
        overdueReminderEnabled: readOptionalBoolean(body, "overdueReminderEnabled"),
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
        memberDisplayName: "示例成员 A（季付）",
        serviceStartDate: "2026-12-15",
        serviceEndDate: "2027-03-15",
        finalAmountMinor: 4500,
        netSettledMinor: 4500,
        remainingMinor: 0,
        displayStatus: "settled",
        hasPendingClaim: false,
      },
      {
        billId: "bill_sim_2",
        memberDisplayName: "示例成员 B（月付）",
        serviceStartDate: "2026-12-15",
        serviceEndDate: "2027-01-15",
        finalAmountMinor: 1500,
        netSettledMinor: 0,
        remainingMinor: 1500,
        displayStatus: "pending",
        hasPendingClaim: false,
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
    const token = c.env.TELEGRAM_BOT_TOKEN?.trim();
    if (!token) {
      throw new AppHttpError(503, "TELEGRAM_NOT_CONFIGURED", "尚未配置 TELEGRAM_BOT_TOKEN。");
    }
    const tgConfig = await readTelegramConfig(db, c.env);
    if (!tgConfig.adminBound || !tgConfig.adminPrivateChatId) {
      throw new AppHttpError(422, "UNPROCESSABLE_ENTITY", "请先绑定管理员 Telegram 私聊。");
    }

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
    const token = c.env.TELEGRAM_BOT_TOKEN?.trim();
    if (!token) {
      throw new AppHttpError(503, "TELEGRAM_NOT_CONFIGURED", "尚未配置 TELEGRAM_BOT_TOKEN。");
    }
    const body = await parseJsonObject(c);
    const forceTemplateRefresh = readOptionalBoolean(body, "forceTemplateRefresh") ?? false;
    const batchId = c.req.param("id");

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
      await prepareOutboxStatement(db, {
        eventKey: `manual_sync:${batchId}:${Date.now()}`,
        eventType: "bill_batch.manual_sync",
        targetType: "bill_batch",
        targetId: batchId,
        payload: { batchId, forceTemplateRefresh },
        nowIso: new Date().toISOString(),
      }).run();
      throw new AppHttpError(502, "TELEGRAM_API_ERROR", `已转入 Outbox 重试：${res.detail}`);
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
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });

    const token = c.env.TELEGRAM_BOT_TOKEN?.trim();
    const webhookSecret = c.env.TELEGRAM_WEBHOOK_SECRET?.trim();
    const issues: string[] = [];

    if (!token) {
      issues.push("未配置 TELEGRAM_BOT_TOKEN Secret。");
    }
    if (!webhookSecret) {
      issues.push("未配置 TELEGRAM_WEBHOOK_SECRET Secret。");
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
        await updateTelegramBotIdentity({
          db,
          botId: String(me.result.id),
          botUsername: botUsername ?? "",
        });
      } else {
        issues.push(`Bot getMe 失败：${me.description}`);
      }

      const wh = await client.getWebhookInfo();
      if (wh.ok && wh.result.url) {
        webhookConfigured = true;
        await updateTelegramBotIdentity({
          db,
          botId: me.ok ? String(me.result.id) : "",
          botUsername: botUsername ?? "",
          webhookUrl: wh.result.url,
        });
      } else {
        issues.push("Webhook URL 尚未在 Telegram 侧注册或 getWebhookInfo 失败。");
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
