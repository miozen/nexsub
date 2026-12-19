import type { Update } from "grammy/types";
import { timingSafeEqualStrings } from "../../domain/auth/password";
import type { ApiErrorCode } from "../../shared/api";
import { checkDatabaseWriteGate } from "../db/installation";
import { reviewPaymentClaim, submitPaymentClaim } from "../db/settlements";
import {
  consumeAdminBindCode,
  migrateTelegramGroupToSupergroup,
  readTelegramConfig,
  recordTelegramMemberDiscovery,
  resolveTelegramCredentials,
  upsertTelegramTarget,
} from "../db/telegram";
import { resolveRuntimeConfig, type WorkerBindings } from "../env";
import { processOutboxQueue } from "../scheduler/outbox";
import { syncBillBatchToTelegram } from "./batchSync";
import { TelegramApiClient, type TelegramTransport } from "./client";

interface CallbackTokenRow {
  token: string;
  action: "pay_bill" | "claim_accept" | "claim_reject" | "register_member";
  target_kind: "bill" | "claim" | "target";
  target_id: string;
  bill_batch_id: string | null;
  member_id: string | null;
  expected_version: number;
  runtime_epoch: number;
  expires_at: string;
  consumed_at: string | null;
}

export type WebhookHandleResult =
  | {
      httpStatus: 200;
      ok: true;
      code: string;
      message: string;
    }
  | {
      httpStatus: 400 | 401 | 503;
      ok: false;
      code: ApiErrorCode;
      message: string;
    };

export async function handleTelegramWebhookRequest(params: {
  request: Request;
  env: WorkerBindings;
  transport?: TelegramTransport;
  waitUntil?: (promise: Promise<unknown>) => void;
}): Promise<WebhookHandleResult> {
  const { request, env, transport, waitUntil } = params;
  const runBackground = async (fn: () => Promise<void>): Promise<void> => {
    const task = fn().catch((err) => {
      console.error(
        "[nexsub:webhook:bg]",
        err instanceof Error ? err.message : String(err),
      );
    });
    if (waitUntil) {
      waitUntil(task);
      return;
    }
    await task;
  };

  if (!env.DB) {
    return {
      httpStatus: 503,
      ok: false,
      code: "MAINTENANCE_MODE",
      message: "数据库未绑定，Webhook 暂停写入。",
    };
  }

  const runtime = resolveRuntimeConfig(env);
  const [creds, gate, parsedUpdate] = await Promise.all([
    resolveTelegramCredentials(env.DB, env),
    checkDatabaseWriteGate(env.DB, runtime.expectedSchemaVersion),
    request
      .json()
      .then((v) => ({ ok: true as const, value: v as Update }))
      .catch(() => ({ ok: false as const })),
  ]);

  const botToken = creds.botToken;
  const webhookSecret = creds.webhookSecret;
  if (!botToken || !webhookSecret) {
    return {
      httpStatus: 503,
      ok: false,
      code: "TELEGRAM_NOT_CONFIGURED",
      message: "Telegram Bot 尚未配置密钥。",
    };
  }

  const providedSecret = request.headers.get("x-telegram-bot-api-secret-token") ?? "";
  if (!providedSecret || !(await timingSafeEqualStrings(providedSecret, webhookSecret))) {
    return {
      httpStatus: 401,
      ok: false,
      code: "UNAUTHORIZED",
      message: "Webhook Secret 校验失败。",
    };
  }

  if (!env.DB || !gate.compatibility.writable || !gate.installation) {
    return {
      httpStatus: 503,
      ok: false,
      code: "MAINTENANCE_MODE",
      message: "系统处于维护模式或数据库版本不兼容，Webhook 暂停写入。",
    };
  }

  if (!parsedUpdate.ok) {
    return {
      httpStatus: 400,
      ok: false,
      code: "BAD_INPUT",
      message: "无效的 Telegram Update JSON。",
    };
  }
  const update = parsedUpdate.value;

  const db = env.DB;
  const runtimeEpoch = gate.installation.runtimeEpoch;
  const client = new TelegramApiClient({
    botToken,
    baseUrl: env.TELEGRAM_API_BASE_URL,
    transport,
  });

  // 1. Bot membership change in a group / supergroup -> auto-discover target & permissions (D133)
  if (update.my_chat_member) {
    const chat = update.my_chat_member.chat;
    if (chat.type === "group" || chat.type === "supergroup") {
      const status = update.my_chat_member.new_chat_member.status;
      const isActive = status === "member" || status === "administrator";
      const canPin =
        status === "administrator" &&
        "can_pin_messages" in update.my_chat_member.new_chat_member
          ? Boolean(update.my_chat_member.new_chat_member.can_pin_messages)
          : false;
      const canSend =
        status === "administrator"
          ? true
          : status === "member"
            ? true
            : false;

      await upsertTelegramTarget({
        db,
        chatId: String(chat.id),
        chatType: chat.type,
        title: "title" in chat ? (chat.title ?? "") : "",
        botCanSend: canSend,
        botCanPin: canPin,
        isActive,
      });
    }
    return { httpStatus: 200, ok: true, code: "OK", message: "my_chat_member processed" };
  }

  // 2. Member join/update in a group -> discover TG identity ONLY, never auto-join car (D136, D137)
  if (update.chat_member) {
    const chat = update.chat_member.chat;
    const user = update.chat_member.new_chat_member.user;
    if ((chat.type === "group" || chat.type === "supergroup") && !user.is_bot) {
      await upsertTelegramTarget({
        db,
        chatId: String(chat.id),
        chatType: chat.type,
        title: "title" in chat ? (chat.title ?? "") : "",
      });
      await recordTelegramMemberDiscovery({
        db,
        tgUserId: String(user.id),
        tgUsername: user.username ?? null,
        tgDisplayName: [user.first_name, user.last_name].filter(Boolean).join(" "),
        chatId: String(chat.id),
        source: "discovery",
      });
    }
    return { httpStatus: 200, ok: true, code: "OK", message: "chat_member processed" };
  }

  // 2.5 Group -> Supergroup migration event: automatically merge old 10-digit chat_id into new -100 supergroup
  if (update.message && "migrate_to_chat_id" in update.message && update.message.migrate_to_chat_id) {
    await migrateTelegramGroupToSupergroup({
      db,
      oldChatId: String(update.message.chat.id),
      newChatId: String(update.message.migrate_to_chat_id),
    });
    return { httpStatus: 200, ok: true, code: "OK", message: "group migration merged" };
  }
  if (
    update.message &&
    "migrate_from_chat_id" in update.message &&
    update.message.migrate_from_chat_id
  ) {
    await migrateTelegramGroupToSupergroup({
      db,
      oldChatId: String(update.message.migrate_from_chat_id),
      newChatId: String(update.message.chat.id),
    });
    return { httpStatus: 200, ok: true, code: "OK", message: "group migration merged" };
  }

  // 3. Commands only (/start, /bind, /help, /register) — ordinary chat ignored (D146, D147)
  if (update.message && update.message.text) {
    const msg = update.message;
    const rawText = msg.text?.trim() ?? "";
    if (!rawText.startsWith("/")) {
      return { httpStatus: 200, ok: true, code: "IGNORED_CHAT", message: "Ordinary chat ignored" };
    }

    const from = msg.from;
    if (!from || from.is_bot) {
      return { httpStatus: 200, ok: true, code: "IGNORED_BOT", message: "Ignored" };
    }

    const chatId = String(msg.chat.id);
    const topicId = msg.message_thread_id ? String(msg.message_thread_id) : null;
    const commandToken = rawText.split(/\s+/)[0]?.split("@")[0]?.toLowerCase() ?? "";

    if (msg.chat.type === "group" || msg.chat.type === "supergroup") {
      await upsertTelegramTarget({
        db,
        chatId,
        topicId,
        chatType: msg.chat.type,
        title: "title" in msg.chat ? (msg.chat.title ?? "") : "",
      });
    }

    if (commandToken === "/bind") {
      if (msg.chat.type !== "private") {
        return { httpStatus: 200, ok: true, code: "IGNORED_GROUP_BIND", message: "Bind ignored outside DM" };
      }
      const codeArg = rawText.slice(commandToken.length).trim();
      const bindRes = await consumeAdminBindCode({
        db,
        code: codeArg,
        tgUserId: String(from.id),
        tgUsername: from.username ?? null,
        privateChatId: chatId,
      });
      await client.sendMessage({
        chatId,
        text: bindRes.ok
          ? "✅ 管理员 Telegram 身份绑定成功，后续待审核与异常通知将发送至此私聊。"
          : `❌ 绑定失败：${bindRes.message}`,
      });
      return { httpStatus: 200, ok: true, code: "BIND_HANDLED", message: "Bind processed" };
    }

    if (commandToken === "/register" || commandToken === "/start") {
      await recordTelegramMemberDiscovery({
        db,
        tgUserId: String(from.id),
        tgUsername: from.username ?? null,
        tgDisplayName: [from.first_name, from.last_name].filter(Boolean).join(" "),
        chatId,
        topicId,
        source: "registration",
      });
      if (msg.chat.type === "private") {
        await client.sendMessage({
          chatId,
          text: "👋 已记录您的 Telegram 身份。普通成员无需私聊操作，合租账单确认请直接在群内点击对应按钮；管理员请使用 <code>/bind 绑定码</code> 完成绑定。",
        });
      }
      return { httpStatus: 200, ok: true, code: "REGISTER_HANDLED", message: "Registration recorded" };
    }

    if (commandToken === "/help" && msg.chat.type === "private") {
      await client.sendMessage({
        chatId,
        text: "可用命令：\n• <code>/bind 绑定码</code> — 绑定单管理员身份\n• <code>/start</code> — 记录身份\n• <code>/help</code> — 查看帮助",
      });
    }

    return { httpStatus: 200, ok: true, code: "CMD_HANDLED", message: "Command handled" };
  }

  // 4. Inline Callback Queries (D69, D140-144, D263, AC-H02, AC-H10)
  if (update.callback_query) {
    const query = update.callback_query;
    const token = query.data?.trim() ?? "";
    const actorTgUserId = String(query.from.id);

    // Zero-side-effect admin DM callback latency test button
    if (token === "ping_test") {
      const tgConfig = await readTelegramConfig(db, env);
      const isAdmin = tgConfig.adminBound && tgConfig.adminTgUserId === actorTgUserId;
      await client.answerCallbackQuery({
        callbackQueryId: query.id,
        text: isAdmin
          ? "⚡ 回调正常（仅测试响应，未写入任何账单数据）"
          : "仅管理员可使用测试回调按钮。",
        showAlert: false,
      });
      return { httpStatus: 200, ok: true, code: "CB_PING_TEST", message: "Ping test acknowledged" };
    }

    if (!token || token.length > 64) {
      await client.answerCallbackQuery({
        callbackQueryId: query.id,
        text: "无效或已失效的操作按钮。",
        showAlert: true,
      });
      return { httpStatus: 200, ok: true, code: "CB_INVALID", message: "Invalid callback token" };
    }

    const tokenRow = await db
      .prepare(`SELECT * FROM telegram_callback_tokens WHERE token = ? LIMIT 1`)
      .bind(token)
      .first<CallbackTokenRow>();

    const nowIso = new Date().toISOString();
    if (!tokenRow) {
      await client.answerCallbackQuery({
        callbackQueryId: query.id,
        text: "按钮已失效或不存在，请刷新账单消息。",
        showAlert: true,
      });
      return { httpStatus: 200, ok: true, code: "CB_NOT_FOUND", message: "Callback token missing" };
    }

    if (tokenRow.runtime_epoch !== runtimeEpoch) {
      await client.answerCallbackQuery({
        callbackQueryId: query.id,
        text: "系统已恢复到新代次，旧按钮已作废，请使用最新发送的账单消息。",
        showAlert: true,
      });
      return { httpStatus: 200, ok: true, code: "CB_STALE_EPOCH", message: "Stale runtime epoch" };
    }

    if (tokenRow.expires_at <= nowIso) {
      await client.answerCallbackQuery({
        callbackQueryId: query.id,
        text: "该按钮已过期，请联系管理员重新推送账单。",
        showAlert: true,
      });
      return { httpStatus: 200, ok: true, code: "CB_EXPIRED", message: "Callback token expired" };
    }

    const msgChatId = query.message ? String(query.message.chat.id) : "";
    const msgId = query.message ? String(query.message.message_id) : "";
    const msgTopicId =
      query.message && "message_thread_id" in query.message && query.message.message_thread_id
        ? String(query.message.message_thread_id)
        : null;

    if (tokenRow.action === "register_member") {
      const targetRow = await db
        .prepare(`SELECT id, chat_id, topic_id FROM telegram_targets WHERE id = ? LIMIT 1`)
        .bind(tokenRow.target_id)
        .first<{ id: string; chat_id: string; topic_id: string | null }>();

      if (
        !targetRow ||
        targetRow.chat_id !== msgChatId ||
        (targetRow.topic_id ?? null) !== msgTopicId
      ) {
        await client.answerCallbackQuery({
          callbackQueryId: query.id,
          text: "登记按钮与当前群/Topic 不匹配。",
          showAlert: true,
        });
        return { httpStatus: 200, ok: true, code: "CB_TARGET_MISMATCH", message: "Target mismatch" };
      }

      await recordTelegramMemberDiscovery({
        db,
        tgUserId: actorTgUserId,
        tgUsername: query.from.username ?? null,
        tgDisplayName: [query.from.first_name, query.from.last_name].filter(Boolean).join(" "),
        chatId: msgChatId,
        topicId: msgTopicId,
        source: "registration",
      });

      await client.answerCallbackQuery({
        callbackQueryId: query.id,
        text: "✅ 登记成功",
        showAlert: false,
      });
      return { httpStatus: 200, ok: true, code: "CB_REGISTERED", message: "Member discovered" };
    }

    if (tokenRow.action === "pay_bill") {
      // 4a) Validate message & target group/topic provenance (AC-H10 / D263)
      if (!tokenRow.bill_batch_id || !msgChatId || !msgId) {
        await client.answerCallbackQuery({
          callbackQueryId: query.id,
          text: "账单消息上下文无效。",
          showAlert: true,
        });
        return { httpStatus: 200, ok: true, code: "CB_BAD_CONTEXT", message: "Missing context" };
      }

      // Parallelize binding, actor identity & target member binding checks in a single roundtrip
      const [binding, identity, memberBoundRow] = await Promise.all([
        db
          .prepare(
            `SELECT id, chat_id, topic_id, message_id
             FROM telegram_message_bindings
             WHERE bill_batch_id = ? AND chat_id = ? AND message_id = ?
             LIMIT 1`,
          )
          .bind(tokenRow.bill_batch_id, msgChatId, msgId)
          .first<{ id: string; chat_id: string; topic_id: string | null; message_id: string }>(),
        db
          .prepare(`SELECT member_id FROM tg_identities WHERE tg_user_id = ? LIMIT 1`)
          .bind(actorTgUserId)
          .first<{ member_id: string | null }>(),
        tokenRow.member_id
          ? db
              .prepare(`SELECT tg_user_id FROM tg_identities WHERE member_id = ? LIMIT 1`)
              .bind(tokenRow.member_id)
              .first<{ tg_user_id: string }>()
          : Promise.resolve(null),
      ]);

      if (!binding || (binding.topic_id ?? null) !== msgTopicId) {
        await client.answerCallbackQuery({
          callbackQueryId: query.id,
          text: "操作位置无效（群/Topic/消息不匹配或已被新消息替代）。",
          showAlert: true,
        });
        return { httpStatus: 200, ok: true, code: "CB_BINDING_MISMATCH", message: "Binding mismatch" };
      }

      // 4b) Validate sender TG identity matches the bill's member (AC-H10 / D263)
      // Scheme B: If neither the clicker nor the target member has any TG binding yet,
      // allow first-time claim under forced review mode so admin confirms bind + payment in one click.
      const isMatchedBoundActor = Boolean(
        identity?.member_id && tokenRow.member_id && identity.member_id === tokenRow.member_id,
      );
      const isFirstTimeUnboundClaim = Boolean(
        !identity?.member_id && tokenRow.member_id && !memberBoundRow,
      );

      if (!isMatchedBoundActor && !isFirstTimeUnboundClaim) {
        await client.answerCallbackQuery({
          callbackQueryId: query.id,
          text: "仅账单对应成员本人可点击此付款按钮（未绑定或他人按钮不可代点）。",
          showAlert: true,
        });
        return { httpStatus: 200, ok: true, code: "CB_FORBIDDEN_ACTOR", message: "Actor mismatch" };
      }

      if (isFirstTimeUnboundClaim) {
        // Persist unbound clicker identity synchronously before claim/review outbox so admin DM
        // displays their name and one-click accept+bind always finds the tg_identities row.
        await recordTelegramMemberDiscovery({
          db,
          tgUserId: actorTgUserId,
          tgUsername: query.from.username ?? null,
          tgDisplayName: [query.from.first_name, query.from.last_name].filter(Boolean).join(" "),
          chatId: msgChatId,
          topicId: msgTopicId,
          source: "interaction",
        });
      }

      const claimRes = await submitPaymentClaim({
        db,
        billId: tokenRow.target_id,
        memberId: tokenRow.member_id,
        actorTgUserId,
        source: "member_self_report",
        forceReviewMode: isFirstTimeUnboundClaim,
        commandKey: `tg_cb:${token}`,
        requestId: `tg_${query.id}`,
      });

      if (!claimRes.ok) {
        await client.answerCallbackQuery({
          callbackQueryId: query.id,
          text: claimRes.message,
          showAlert: true,
        });
        return { httpStatus: 200, ok: true, code: "CB_CLAIM_REJECTED", message: claimRes.message };
      }

      const toast = claimRes.replayed
        ? "已收到您的确认记录，无需重复点击。"
        : isFirstTimeUnboundClaim
          ? "✅ 已收到付款确认，等待管理员核实关联。"
          : claimRes.mode === "trust"
            ? "✅ 已确认付款"
            : "⏳ 已提交付款申报，等待管理员审核确认。";

      const batchId = tokenRow.bill_batch_id;
      const syncAndDispatch = async (): Promise<void> => {
        // Direct immediate group message edit in parallel with lightweight metadata updates
        const [syncRes] = await Promise.all([
          syncBillBatchToTelegram({
            db,
            client,
            batchId,
            runtimeEpoch,
          }),
          db
            .prepare(
              `UPDATE telegram_callback_tokens
               SET consumed_at = COALESCE(consumed_at, ?)
               WHERE token = ?`,
            )
            .bind(nowIso, token)
            .run(),
          recordTelegramMemberDiscovery({
            db,
            tgUserId: actorTgUserId,
            tgUsername: query.from.username ?? null,
            tgDisplayName: [query.from.first_name, query.from.last_name].filter(Boolean).join(" "),
            chatId: msgChatId,
            topicId: msgTopicId,
            source: "interaction",
          }),
        ]);

        if (syncRes.status === "sent" || syncRes.status === "skipped") {
          // Mark matching batch sync outbox rows as sent so Outbox/Cron won't edit the same message twice
          await db
            .prepare(
              `UPDATE outbox_events
               SET status = 'sent', lease_until = NULL, updated_at = ?
               WHERE target_type = 'bill_batch' AND target_id = ? AND status IN ('pending', 'retry')`,
            )
            .bind(new Date().toISOString(), batchId)
            .run();
        }

        // For review mode (or if direct batch sync failed), flush Outbox to send admin review DM / retry
        if (claimRes.mode === "review" || (syncRes.status !== "sent" && syncRes.status !== "skipped")) {
          await processOutboxQueue({
            db,
            env,
            runtimeEpoch,
            transport,
            limit: 10,
          });
        }
      };

      // Fire answerCallbackQuery immediately AND kick off direct group message edit concurrently
      const bgPromise = runBackground(syncAndDispatch);
      await Promise.all([
        client.answerCallbackQuery({
          callbackQueryId: query.id,
          text: toast,
          showAlert: false,
        }),
        bgPromise,
      ]);

      return { httpStatus: 200, ok: true, code: "CB_PAY_OK", message: "Pay claim processed" };
    }

    if (tokenRow.action === "claim_accept" || tokenRow.action === "claim_reject") {
      const tgConfig = await readTelegramConfig(db, env);
      if (
        !tgConfig.adminBound ||
        tgConfig.adminTgUserId !== actorTgUserId ||
        tgConfig.adminPrivateChatId !== msgChatId
      ) {
        await client.answerCallbackQuery({
          callbackQueryId: query.id,
          text: "仅已绑定的管理员私聊可审核付款申报。",
          showAlert: true,
        });
        return { httpStatus: 200, ok: true, code: "CB_ADMIN_FORBIDDEN", message: "Not bound admin" };
      }

      const decision = tokenRow.action === "claim_accept" ? "accept" : "reject";
      const reviewRes = await reviewPaymentClaim({
        db,
        claimId: tokenRow.target_id,
        decision,
        reviewNote: "Telegram 管理员私聊审核",
        commandKey: `tg_rev:${token}`,
        requestId: `tg_${query.id}`,
      });

      if (!reviewRes.ok) {
        await client.answerCallbackQuery({
          callbackQueryId: query.id,
          text: reviewRes.message,
          showAlert: true,
        });
        return { httpStatus: 200, ok: true, code: "CB_REVIEW_FAILED", message: reviewRes.message };
      }

      const reviewBg = runBackground(async () => {
        const directSyncPromise = tokenRow.bill_batch_id
          ? syncBillBatchToTelegram({
              db,
              client,
              batchId: tokenRow.bill_batch_id,
              runtimeEpoch,
            })
          : Promise.resolve(null);

        const [syncRes] = await Promise.all([
          directSyncPromise,
          db
            .prepare(
              `UPDATE telegram_callback_tokens
               SET consumed_at = COALESCE(consumed_at, ?)
               WHERE token = ?`,
            )
            .bind(nowIso, token)
            .run(),
          msgId
            ? client.editMessageText({
                chatId: msgChatId,
                messageId: msgId,
                text:
                  decision === "accept"
                    ? "✅ <b>已确认收款</b>，群内账单已同步更新。"
                    : "❌ <b>已驳回申报</b>，账单保持待付状态并已同步群消息。",
                replyMarkup: { inline_keyboard: [] },
              })
            : Promise.resolve(),
        ]);

        if (tokenRow.bill_batch_id && syncRes && (syncRes.status === "sent" || syncRes.status === "skipped")) {
          await db
            .prepare(
              `UPDATE outbox_events
               SET status = 'sent', lease_until = NULL, updated_at = ?
               WHERE target_type = 'bill_batch' AND target_id = ? AND status IN ('pending', 'retry')`,
            )
            .bind(new Date().toISOString(), tokenRow.bill_batch_id)
            .run();
        } else {
          await processOutboxQueue({
            db,
            env,
            runtimeEpoch,
            transport,
            limit: 10,
          });
        }
      });

      await Promise.all([
        client.answerCallbackQuery({
          callbackQueryId: query.id,
          text: decision === "accept" ? "✅ 已确认收款" : "❌ 已驳回申报",
          showAlert: false,
        }),
        reviewBg,
      ]);

      return { httpStatus: 200, ok: true, code: "CB_REVIEW_OK", message: "Claim reviewed" };
    }
  }

  return { httpStatus: 200, ok: true, code: "OK", message: "Update acknowledged" };
}
