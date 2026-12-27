import type { ApiErrorCode } from "../../../shared/api";
import { checkDatabaseWriteGate, fenceBusinessWrites } from "../../db/installation";
import { reviewPaymentClaim, submitPaymentClaim } from "../../db/settlements";
import {
  readTelegramConfig,
  recordTelegramMemberDiscovery,
  upsertTelegramTarget,
} from "../../db/telegram";
import { resolveRuntimeConfig, type WorkerBindings } from "../../env";
import { verifyNexBotInboundSignature } from "./client";
import { resolveNexBotGatewayRuntimeConfig } from "./config";

interface NexBotInboundPayload {
  protocolVersion?: string;
  eventId?: string;
  eventType?: string;
  route?: {
    routeKey?: string | null;
    chatType?: string | null;
    chatId?: string | null;
    topicId?: string | null;
  };
  actor?: {
    tgUserId: string;
    tgUsername?: string | null;
    tgDisplayName?: string;
    isAdmin?: boolean;
  } | null;
  message?: {
    messageId?: string;
    text?: string;
    command?: string | null;
  } | null;
  callback?: {
    callbackQueryId?: string;
    token?: string;
    action?: string;
    payload?: Record<string, unknown>;
  } | null;
}

export type NexBotInboundHandleResult =
  | {
      httpStatus: 200;
      ok: true;
      body: {
        ok: true;
        callbackAnswer?: { text: string; showAlert?: boolean };
        reply?: { mode?: "reply_or_edit" | "reply" | "edit"; text: string; parseMode?: "HTML" };
        consumeToken?: boolean;
      };
    }
  | {
      httpStatus: 400 | 401 | 503;
      ok: false;
      code: ApiErrorCode;
      message: string;
    };

/**
 * Inbound event handler for `POST /api/v1/nexbot/inbound` (HMAC-SHA256 verified).
 * Preserves NexSub's `command_receipts` idempotency so duplicate gateway deliveries never double-settle!
 */
export async function handleNexBotInboundRequest(params: {
  request: Request;
  env: WorkerBindings;
}): Promise<NexBotInboundHandleResult> {
  const { request, env } = params;
  if (!env.DB) {
    return { httpStatus: 503, ok: false, code: "MAINTENANCE_MODE", message: "数据库未绑定。" };
  }

  const gwCfg = await resolveNexBotGatewayRuntimeConfig(env.DB, env);
  const secret = gwCfg.callbackSecret;
  if (secret.length < 16) {
    return {
      httpStatus: 503,
      ok: false,
      code: "TELEGRAM_NOT_CONFIGURED",
      message: "未配置 NexBot 回调签名密钥（Callback Secret）。",
    };
  }

  const rawBody = await request.text();
  const sigCheck = await verifyNexBotInboundSignature({
    secret,
    timestampHeader: request.headers.get("X-NexBot-Timestamp"),
    signatureHeader: request.headers.get("X-NexBot-Signature"),
    rawBody,
  });
  if (!sigCheck.ok) {
    return { httpStatus: 401, ok: false, code: "UNAUTHORIZED", message: sigCheck.reason };
  }

  const runtime = resolveRuntimeConfig(env);
  const gate = await checkDatabaseWriteGate(env.DB, runtime.expectedSchemaVersion);
  if (!gate.compatibility.writable || !gate.installation) {
    return { httpStatus: 503, ok: false, code: "MAINTENANCE_MODE", message: "系统处于维护模式。" };
  }

  let payload: NexBotInboundPayload;
  try {
    payload = JSON.parse(rawBody) as NexBotInboundPayload;
  } catch {
    return { httpStatus: 400, ok: false, code: "BAD_INPUT", message: "无效 JSON。" };
  }

  const db = fenceBusinessWrites(env.DB, gate.installation.runtimeEpoch);
  const eventId = payload.eventId?.trim() || crypto.randomUUID();
  const actor = payload.actor ?? null;
  const chatId = payload.route?.chatId ?? null;
  const topicId = payload.route?.topicId ?? null;

  // 1. Member discovery events
  if (
    (payload.eventType === "chat_member" || payload.eventType === "my_chat_member") &&
    chatId
  ) {
    const chatType =
      payload.route?.chatType === "supergroup" ? "supergroup" : "group";
    await upsertTelegramTarget({ db, chatId, topicId, chatType, title: "" });
    if (payload.eventType === "chat_member" && actor) {
      await recordTelegramMemberDiscovery({
        db,
        tgUserId: actor.tgUserId,
        tgUsername: actor.tgUsername ?? null,
        tgDisplayName: actor.tgDisplayName ?? "",
        chatId,
        topicId,
        source: "discovery",
      });
    }
    return { httpStatus: 200, ok: true, body: { ok: true } };
  }

  // 2. Commands (/register, /start)
  if (payload.eventType === "command" && actor && chatId) {
    const cmd = payload.message?.command?.toLowerCase() ?? "";
    if (cmd === "register" || cmd === "start") {
      await recordTelegramMemberDiscovery({
        db,
        tgUserId: actor.tgUserId,
        tgUsername: actor.tgUsername ?? null,
        tgDisplayName: actor.tgDisplayName ?? "",
        chatId,
        topicId,
        source: "registration",
      });
      return {
        httpStatus: 200,
        ok: true,
        body: {
          ok: true,
          reply: {
            mode: "reply",
            text: "👋 已登记您的 Telegram 身份。",
            parseMode: "HTML",
          },
        },
      };
    }
    return { httpStatus: 200, ok: true, body: { ok: true } };
  }

  // 3. Callback queries
  if (payload.eventType === "callback_query" && payload.callback && actor) {
    const action = payload.callback.action ?? "";
    const cbPayload = payload.callback.payload ?? {};
    const cbToken = payload.callback.token ?? eventId;

    if (action === "ping_test") {
      return {
        httpStatus: 200,
        ok: true,
        body: {
          ok: true,
          callbackAnswer: { text: "✅ 回调链路正常（测试按钮，未写入任何账单）", showAlert: false },
        },
      };
    }

    if (action === "register_member" && chatId) {
      await recordTelegramMemberDiscovery({
        db,
        tgUserId: actor.tgUserId,
        tgUsername: actor.tgUsername ?? null,
        tgDisplayName: actor.tgDisplayName ?? "",
        chatId,
        topicId,
        source: "registration",
      });
      return {
        httpStatus: 200,
        ok: true,
        body: { ok: true, callbackAnswer: { text: "✅ 登记成功" } },
      };
    }

    if (action === "pay_bill") {
      const billId = String(cbPayload.billId ?? "");
      const batchId = String(cbPayload.batchId ?? "");
      const memberId = cbPayload.memberId ? String(cbPayload.memberId) : null;
      const expectedVersion = Number(cbPayload.expectedVersion ?? 1);

      const [identity, memberBoundRow] = await Promise.all([
        db
          .prepare(`SELECT member_id FROM tg_identities WHERE tg_user_id = ? LIMIT 1`)
          .bind(actor.tgUserId)
          .first<{ member_id: string | null }>(),
        memberId
          ? db
              .prepare(`SELECT tg_user_id FROM tg_identities WHERE member_id = ? LIMIT 1`)
              .bind(memberId)
              .first<{ tg_user_id: string }>()
          : Promise.resolve(null),
      ]);

      const isMatchedBoundActor = Boolean(
        identity?.member_id && memberId && identity.member_id === memberId,
      );
      const isFirstTimeUnboundClaim = Boolean(
        !identity?.member_id && memberId && !memberBoundRow,
      );

      if (!isMatchedBoundActor && !isFirstTimeUnboundClaim) {
        return {
          httpStatus: 200,
          ok: true,
          body: {
            ok: true,
            callbackAnswer: {
              text: "仅账单对应成员本人可点击此付款按钮（未绑定或他人按钮不可代点）。",
              showAlert: true,
            },
          },
        };
      }

      if (isFirstTimeUnboundClaim && chatId) {
        await recordTelegramMemberDiscovery({
          db,
          tgUserId: actor.tgUserId,
          tgUsername: actor.tgUsername ?? null,
          tgDisplayName: actor.tgDisplayName ?? "",
          chatId,
          topicId,
          source: "interaction",
        });
      }

      const claimRes = await submitPaymentClaim({
        db,
        billId,
        memberId,
        actorTgUserId: actor.tgUserId,
        source: "member_self_report",
        forceReviewMode: isFirstTimeUnboundClaim,
        expectedBillVersion: expectedVersion,
        expectedBatchId: batchId || undefined,
        commandKey: `nexbot_pay:${cbToken}`,
        requestId: `nb_${eventId}`,
      });

      if (!claimRes.ok) {
        return {
          httpStatus: 200,
          ok: true,
          body: {
            ok: true,
            callbackAnswer: { text: claimRes.message, showAlert: true },
          },
        };
      }

      const toast = claimRes.replayed
        ? "已收到您的确认记录，无需重复点击。"
        : isFirstTimeUnboundClaim
          ? "✅ 已收到付款确认，等待管理员核实关联。"
          : claimRes.mode === "trust"
            ? "✅ 已确认付款"
            : "⏳ 已提交付款申报，等待管理员审核确认。";

      return {
        httpStatus: 200,
        ok: true,
        body: {
          ok: true,
          callbackAnswer: { text: toast, showAlert: false },
          consumeToken: true,
        },
      };
    }

    if (action === "claim_accept" || action === "claim_reject") {
      const tgConfig = await readTelegramConfig(db, env);
      const isAuthorizedAdmin =
        Boolean(actor.isAdmin) ||
        (tgConfig.adminBound && tgConfig.adminTgUserId === actor.tgUserId);

      if (!isAuthorizedAdmin) {
        return {
          httpStatus: 200,
          ok: true,
          body: {
            ok: true,
            callbackAnswer: { text: "仅管理员可审核付款申报。", showAlert: true },
          },
        };
      }

      const claimId = String(cbPayload.claimId ?? "");
      const decision = action === "claim_accept" ? "accept" : "reject";
      const reviewRes = await reviewPaymentClaim({
        db,
        claimId,
        decision,
        reviewNote: "NexBot 网关管理员私聊审核",
        commandKey: `nexbot_rev:${cbToken}`,
        requestId: `nb_${eventId}`,
      });

      if (!reviewRes.ok) {
        return {
          httpStatus: 200,
          ok: true,
          body: {
            ok: true,
            callbackAnswer: { text: reviewRes.message, showAlert: true },
          },
        };
      }

      const doneText =
        decision === "accept"
          ? "✅ <b>已确认收款</b>，群账单将同步更新。"
          : "❌ <b>已驳回申报</b>，账单保持待付。";

      return {
        httpStatus: 200,
        ok: true,
        body: {
          ok: true,
          callbackAnswer: { text: decision === "accept" ? "✅ 已确认收款" : "❌ 已驳回申报" },
          reply: { mode: "edit", text: doneText, parseMode: "HTML" },
          consumeToken: true,
        },
      };
    }
  }

  return { httpStatus: 200, ok: true, body: { ok: true } };
}
