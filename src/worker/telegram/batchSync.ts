import type { InlineKeyboardMarkup } from "grammy/types";
import {
  escapeTgHtml,
  renderGroupBatchMessage,
  type BatchMemberRenderLine,
} from "../../domain/notifications/templates";
import type { MessageTheme } from "../../shared/api";
import { getQrAssetBinary } from "../db/accounts";
import {
  issueCallbackToken,
  acquireJobLease,
  releaseJobLease,
  readCarNotificationConfig,
  readMessageTemplate,
  readTelegramConfig,
} from "../db/telegram";
import { TelegramApiClient } from "./client";

interface BatchContextRow {
  batch_id: string;
  car_id: string;
  car_title: string;
  start_date: string;
  due_date: string;
  currency_code: string;
  minor_units: number;
  batch_status: "open" | "settled" | "voided";
  batch_version: number;
}

interface BatchBillJoinRow {
  bill_id: string;
  subject_id: string;
  member_id: string | null;
  member_display_name: string;
  service_start_date: string;
  service_end_date: string | null;
  final_amount_minor: number;
  net_settled_minor: number;
  remaining_minor: number;
  status: "pending" | "settled" | "voided";
  leave_conflict: number;
  version: number;
  has_pending_claim: number;
}

interface MessageBindingRow {
  id: string;
  bill_batch_id: string;
  target_id: string;
  chat_id: string;
  topic_id: string | null;
  message_id: string;
  qr_message_id: string | null;
  last_rendered_version: number;
  last_payload_hash: string;
  theme_snapshot: MessageTheme;
  template_snapshot_json: string;
  runtime_epoch: number;
  is_pinned: number;
  is_closed: number;
  qr_mode: "none" | "photo" | "text_split";
}

interface TargetDbRow {
  id: string;
  chat_id: string;
  topic_id: string | null;
  bot_can_send: number;
  bot_can_pin: number;
  is_active: number;
}

export interface SyncBatchTelegramResult {
  status: "sent" | "skipped" | "retryable" | "permanent" | "unknown";
  detail: string;
  retryAfterSeconds?: number;
}

/**
 * Render and send/edit a car bill batch message into its configured Telegram group/topic
 * using the latest committed D1 state (D138–143, D151, D170–174, D272–273).
 */
export async function syncBillBatchToTelegram(params: Parameters<typeof syncBillBatchUnlocked>[0]): Promise<SyncBatchTelegramResult> {
  const key = `telegram_batch:${params.batchId}`;
  const holder = crypto.randomUUID();
  const lease = await acquireJobLease({ db: params.db, leaseKey: key, holderId: holder, ttlSeconds: 240 });
  if (!lease) return { status: "retryable", detail: "账单正在同步，请稍后重试。", retryAfterSeconds: 3 };
  try {
    return await syncBillBatchUnlocked(params);
  } finally {
    await releaseJobLease(params.db, key, holder);
  }
}

async function syncBillBatchUnlocked(params: {
  db: D1Database;
  client: TelegramApiClient;
  batchId: string;
  runtimeEpoch: number;
  forceTemplateRefresh?: boolean;
  skipQrResendOnNew?: boolean;
}): Promise<SyncBatchTelegramResult> {
  // Parallelize batch metadata, bills, template & global TG config (cuts ~5 sequential D1 RTTs)
  const [batch, billRows, globalTemplate, tgConfig] = await Promise.all([
    params.db
      .prepare(
        `SELECT bb.id AS batch_id, bb.car_id, c.title AS car_title, bb.start_date,
                bb.due_date, bb.currency_code, COALESCE(rc.minor_units, 2) AS minor_units,
                bb.status AS batch_status, bb.version AS batch_version
         FROM bill_batches bb
         INNER JOIN cars c ON c.id = bb.car_id
         LEFT JOIN reference_currencies rc ON rc.code = bb.currency_code
         WHERE bb.id = ?
         LIMIT 1`,
      )
      .bind(params.batchId)
      .first<BatchContextRow>(),
    params.db
      .prepare(
        `SELECT b.id AS bill_id, b.subject_id, mship.member_id, b.subject_name_snapshot AS member_display_name,
                b.service_start_date, b.service_end_date, b.final_amount_minor,
                b.net_settled_minor, b.remaining_minor, b.status, b.leave_conflict, b.version,
                EXISTS(SELECT 1 FROM payment_claims pc WHERE pc.bill_id = b.id AND pc.status = 'pending') AS has_pending_claim
         FROM bills b
         LEFT JOIN memberships mship ON b.subject_type = 'membership' AND mship.id = b.subject_id
         WHERE b.batch_id = ?
         ORDER BY b.subject_name_snapshot ASC, b.created_at ASC`,
      )
      .bind(params.batchId)
      .all<BatchBillJoinRow>(),
    readMessageTemplate(params.db),
    readTelegramConfig(params.db, {}),
  ]);

  if (!batch) {
    return { status: "permanent", detail: "合租账单批次不存在。" };
  }
  if (billRows.results.length === 0) {
    return { status: "skipped", detail: "批次内无账单明细。" };
  }

  const carConfig = await readCarNotificationConfig(params.db, batch.car_id);
  if (!carConfig || !carConfig.notifyEnabled || !carConfig.targetId) {
    return { status: "skipped", detail: "该车未绑定群通知目标或已关闭群通知。" };
  }

  const primaryQrId = carConfig.combinedQrAssetId ?? carConfig.qrAssetIds[0] ?? null;
  const [target, existingBinding, qrRow] = await Promise.all([
    params.db
      .prepare(
        `SELECT id, chat_id, topic_id, bot_can_send, bot_can_pin, is_active
         FROM telegram_targets WHERE id = ? LIMIT 1`,
      )
      .bind(carConfig.targetId)
      .first<TargetDbRow>(),
    params.db
      .prepare(
        `SELECT * FROM telegram_message_bindings
         WHERE bill_batch_id = ? AND target_id = ?
         LIMIT 1`,
      )
      .bind(batch.batch_id, carConfig.targetId)
      .first<MessageBindingRow>(),
    primaryQrId
      ? params.db
          .prepare(
            `SELECT id, content_type, telegram_file_id
             FROM qr_assets WHERE id = ? AND is_active = 1 LIMIT 1`,
          )
          .bind(primaryQrId)
          .first<{ id: string; content_type: string; telegram_file_id: string | null }>()
      : Promise.resolve(null),
  ]);

  if (!target || target.is_active !== 1 || target.bot_can_send !== 1) {
    return { status: "skipped", detail: "目标群/Topic 未激活或 Bot 无发送权限。" };
  }

  let theme: MessageTheme = carConfig.themeOverride ?? globalTemplate.defaultTheme;
  let templateSnapshot = {
    titleTemplate: carConfig.customTitle || globalTemplate.titleTemplate,
    openingTemplate: carConfig.customOpening || globalTemplate.openingTemplate,
    closingTemplate: carConfig.customClosing || globalTemplate.closingTemplate,
    salutation: carConfig.customSalutation || globalTemplate.salutation,
    hideOptionalSummary:
      carConfig.hideOptionalSummary || globalTemplate.hideOptionalSummary,
  };

  // D174: preserve historical theme/template snapshot when syncing status unless manually refreshed
  if (existingBinding && !params.forceTemplateRefresh) {
    theme = existingBinding.theme_snapshot;
    try {
      const parsed = JSON.parse(existingBinding.template_snapshot_json) as typeof templateSnapshot;
      if (parsed && typeof parsed.titleTemplate === "string") {
        templateSnapshot = parsed;
      }
    } catch {
      // Fallback safely to current config
    }
  }

  const memberLines: BatchMemberRenderLine[] = billRows.results.map((b) => {
    const displayStatus: BatchMemberRenderLine["displayStatus"] =
      b.status === "voided"
        ? "voided"
        : b.remaining_minor === 0
          ? "settled"
          : b.net_settled_minor > 0
            ? "partial"
            : "pending";
    return {
      billId: b.bill_id,
      memberDisplayName: b.member_display_name,
      serviceStartDate: b.service_start_date,
      serviceEndDate: b.service_end_date,
      finalAmountMinor: b.final_amount_minor,
      netSettledMinor: b.net_settled_minor,
      remainingMinor: b.remaining_minor,
      displayStatus,
      hasPendingClaim: b.has_pending_claim === 1,
      leaveConflict: b.leave_conflict === 1,
    };
  });

  const rendered = renderGroupBatchMessage({
    carTitle: batch.car_title,
    startDate: batch.start_date,
    dueDate: batch.due_date,
    currencyCode: batch.currency_code,
    minorUnits: batch.minor_units,
    batchStatus: batch.batch_status,
    theme,
    template: templateSnapshot,
    members: memberLines,
    hasQr: Boolean(qrRow),
  });

  // Build compact inline keyboard in parallel (1..64 byte opaque tokens only per D69/D263)
  let keyboardRows: InlineKeyboardMarkup["inline_keyboard"] = [];
  if (!rendered.buttonsRemoved) {
    const actionableBills = billRows.results.filter(
      (b) => b.status === "pending" && b.remaining_minor > 0 && b.has_pending_claim !== 1,
    );
    const tokens = await Promise.all(
      actionableBills.map((b) =>
        issueCallbackToken({
          db: params.db,
          action: "pay_bill",
          targetKind: "bill",
          targetId: b.bill_id,
          billBatchId: batch.batch_id,
          memberId: b.member_id,
          expectedVersion: b.version,
          runtimeEpoch: params.runtimeEpoch,
        }),
      ),
    );
    keyboardRows = actionableBills.map((b, idx) => [
      {
        text: `✅ 我已付款 · ${b.member_display_name.slice(0, 18)}`,
        callback_data: tokens[idx]!,
      },
    ]);
  }
  const replyMarkup: InlineKeyboardMarkup = { inline_keyboard: keyboardRows };

  const shouldPin =
    carConfig.pinBillOverride !== null
      ? carConfig.pinBillOverride
      : tgConfig.pinBillsDefault;
  const isBatchClosed = batch.batch_status !== "open";
  const nowIso = new Date().toISOString();

  // Case A: Edit existing group message in place (D142, D143, D151, AC-M10, REV-006)
  if (existingBinding) {
    let nextMessageId = existingBinding.message_id;
    let nextQrMessageId = existingBinding.qr_message_id;
    let nextQrMode: "none" | "photo" | "text_split" = existingBinding.qr_mode;
    let nextChunkMessageIds: string[] = [];

    // Parse tracked chunk message IDs from template_snapshot_json if present
    let prevChunkMessageIds: string[] = [existingBinding.message_id];
    try {
      const parsedSnap = JSON.parse(existingBinding.template_snapshot_json) as {
        _chunkMessageIds?: unknown;
      };
      if (
        Array.isArray(parsedSnap._chunkMessageIds) &&
        parsedSnap._chunkMessageIds.every((id) => typeof id === "string" && id.length > 0) &&
        parsedSnap._chunkMessageIds.length > 0
      ) {
        prevChunkMessageIds = parsedSnap._chunkMessageIds as string[];
      }
    } catch {
      prevChunkMessageIds = [existingBinding.message_id];
    }

    if (existingBinding.qr_mode === "photo" && rendered.text.length <= 1024 && rendered.chunks.length === 1) {
      const editRes = await params.client.editMessageCaption({
        chatId: existingBinding.chat_id,
        messageId: existingBinding.message_id,
        caption: rendered.text,
        replyMarkup,
      });
      if (!editRes.ok) {
        return {
          status: editRes.outcome,
          detail: editRes.description,
          retryAfterSeconds: editRes.retryAfterSeconds,
        };
      }
      nextChunkMessageIds = [existingBinding.message_id];
    } else if (existingBinding.qr_mode === "photo") {
      // REV-006: Photo caption exceeded 1024 chars — never silently truncate member rows!
      // Convert cleanly to text_split: strip buttons from the photo caption, send full text chunks.
      const photoCaptionEdit = await params.client.editMessageCaption({
        chatId: existingBinding.chat_id,
        messageId: existingBinding.message_id,
        caption: `💳 ${escapeTgHtml(batch.car_title)} · 收款二维码（账单明细较长，已拆分为下方消息）`,
        replyMarkup: { inline_keyboard: [] },
      });
      if (!photoCaptionEdit.ok) {
        return {
          status: photoCaptionEdit.outcome,
          detail: photoCaptionEdit.description,
          retryAfterSeconds: photoCaptionEdit.retryAfterSeconds,
        };
      }
      let prevSentId = existingBinding.message_id;
      for (let idx = 0; idx < rendered.chunks.length; idx += 1) {
        const isLast = idx === rendered.chunks.length - 1;
        const chunkRes = await params.client.sendMessage({
          chatId: existingBinding.chat_id,
          topicId: existingBinding.topic_id,
          text: rendered.chunks[idx] ?? "",
          replyMarkup: isLast ? replyMarkup : undefined,
          replyToMessageId: prevSentId,
        });
        if (!chunkRes.ok) {
          return {
            status: nextChunkMessageIds.length > 0 ? "unknown" : chunkRes.outcome,
            detail: chunkRes.description,
            retryAfterSeconds: chunkRes.retryAfterSeconds,
          };
        }
        prevSentId = String(chunkRes.result.message_id);
        nextChunkMessageIds.push(prevSentId);
      }
      nextQrMessageId = existingBinding.message_id;
      nextMessageId = nextChunkMessageIds[nextChunkMessageIds.length - 1] ?? existingBinding.message_id;
      nextQrMode = "text_split";
    } else {
      // Text or text_split: update every chunk in place, append new chunks if list grew,
      // and neutralize any excess trailing chunks if list shrank so no stale state remains.
      for (let idx = 0; idx < rendered.chunks.length; idx += 1) {
        const isLast = idx === rendered.chunks.length - 1;
        const chunkText = rendered.chunks[idx] ?? "";
        const targetMsgId = prevChunkMessageIds[idx];
        if (targetMsgId) {
          const editRes = await params.client.editMessageText({
            chatId: existingBinding.chat_id,
            messageId: targetMsgId,
            text: chunkText,
            replyMarkup: isLast ? replyMarkup : { inline_keyboard: [] },
          });
          if (!editRes.ok) {
            return {
              status: idx > 0 ? "unknown" : editRes.outcome,
              detail: editRes.description,
              retryAfterSeconds: editRes.retryAfterSeconds,
            };
          }
          nextChunkMessageIds.push(targetMsgId);
        } else {
          const sendRes = await params.client.sendMessage({
            chatId: existingBinding.chat_id,
            topicId: existingBinding.topic_id,
            text: chunkText,
            replyMarkup: isLast ? replyMarkup : undefined,
            replyToMessageId: nextChunkMessageIds[nextChunkMessageIds.length - 1],
          });
          if (!sendRes.ok) {
            return {
              status: "unknown",
              detail: sendRes.description,
              retryAfterSeconds: sendRes.retryAfterSeconds,
            };
          }
          nextChunkMessageIds.push(String(sendRes.result.message_id));
        }
      }
      // Clear any leftover trailing chunk messages from a previously longer split
      for (let extraIdx = rendered.chunks.length; extraIdx < prevChunkMessageIds.length; extraIdx += 1) {
        const staleMsgId = prevChunkMessageIds[extraIdx];
        if (!staleMsgId) continue;
        await params.client.editMessageText({
          chatId: existingBinding.chat_id,
          messageId: staleMsgId,
          text: `（${escapeTgHtml(batch.car_title)} 明细已合并至上方消息）`,
          replyMarkup: { inline_keyboard: [] },
        });
      }
      nextMessageId = nextChunkMessageIds[nextChunkMessageIds.length - 1] ?? existingBinding.message_id;
    }

    // D151: When settled/voided, unpin ONLY this batch's own message if we pinned it
    let nextPinned = existingBinding.is_pinned;
    if (isBatchClosed && existingBinding.is_pinned === 1) {
      await params.client.unpinChatMessage({
        chatId: existingBinding.chat_id,
        messageId: existingBinding.message_id,
      });
      nextPinned = 0;
    }

    const updatedSnapshotJson = JSON.stringify({
      ...templateSnapshot,
      _chunkMessageIds: nextChunkMessageIds,
    });

    await params.db
      .prepare(
        `UPDATE telegram_message_bindings
         SET message_id = ?,
             qr_message_id = ?,
             qr_mode = ?,
             last_rendered_version = MAX(last_rendered_version, ?),
             theme_snapshot = ?,
             template_snapshot_json = ?,
             is_pinned = ?,
             is_closed = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        nextMessageId,
        nextQrMessageId,
        nextQrMode,
        batch.batch_version,
        theme,
        updatedSnapshotJson,
        nextPinned,
        isBatchClosed ? 1 : 0,
        nowIso,
        existingBinding.id,
      )
      .run();

    return { status: "sent", detail: "已同步更新群账单原消息。" };
  }

  // Case B: Initial send of group batch message
  if (isBatchClosed) {
    return { status: "skipped", detail: "批次已结清或作废，无需新发。" };
  }

  let mainMessageId = "";
  let qrMessageId: string | null = null;
  let qrMode: "none" | "photo" | "text_split" = "none";
  const sentChunkMessageIds: string[] = [];

  const sendQrHelper = async (paramsQr: {
    qrId: string;
    caption?: string;
    markup?: InlineKeyboardMarkup;
    replyToMessageId?: string | null;
  }): Promise<
    | { ok: true; messageId: string }
    | { ok: false; outcome: "retryable" | "permanent" | "unknown"; description: string; retryAfterSeconds?: number }
  > => {
    if (qrRow?.telegram_file_id) {
      const byFileId = await params.client.sendPhotoByFileId({
        chatId: target.chat_id,
        topicId: target.topic_id,
        fileId: qrRow.telegram_file_id,
        caption: paramsQr.caption,
        replyMarkup: paramsQr.markup,
        replyToMessageId: paramsQr.replyToMessageId,
      });
      if (byFileId.ok) {
        return { ok: true, messageId: String(byFileId.result.message_id) };
      }
      if (!byFileId.fileIdInvalid) {
        return {
          ok: false,
          outcome: byFileId.outcome,
          description: byFileId.description,
          retryAfterSeconds: byFileId.retryAfterSeconds,
        };
      }
      // file_id invalidated (e.g., Bot token rotated): fall through to re-upload original binary (D272, AC-M09)
    }

    const binary = await getQrAssetBinary(params.db, paramsQr.qrId);
    if (!binary) {
      return { ok: false, outcome: "permanent", description: "收款二维码原始资源不存在。" };
    }

    const ext = binary.contentType === "image/png" ? "png" : binary.contentType === "image/webp" ? "webp" : "jpg";
    const byBytes = await params.client.sendPhotoByBytes({
      chatId: target.chat_id,
      topicId: target.topic_id,
      bytes: binary.bytes,
      contentType: binary.contentType,
      filename: `qr.${ext}`,
      caption: paramsQr.caption,
      replyMarkup: paramsQr.markup,
      replyToMessageId: paramsQr.replyToMessageId,
    });
    if (!byBytes.ok) {
      return {
        ok: false,
        outcome: byBytes.outcome,
        description: byBytes.description,
        retryAfterSeconds: byBytes.retryAfterSeconds,
      };
    }
    const newFileId = byBytes.result.photo?.[byBytes.result.photo.length - 1]?.file_id;
    if (newFileId) {
      await params.db
        .prepare(`UPDATE qr_assets SET telegram_file_id = ?, updated_at = ? WHERE id = ?`)
        .bind(newFileId, nowIso, paramsQr.qrId)
        .run();
    }
    return { ok: true, messageId: String(byBytes.result.message_id) };
  };

  if (qrRow && rendered.mode === "photo_caption") {
    const res = await sendQrHelper({
      qrId: qrRow.id,
      caption: rendered.text,
      markup: replyMarkup,
    });
    if (!res.ok) {
      return {
        status: res.outcome,
        detail: res.description,
        retryAfterSeconds: res.retryAfterSeconds,
      };
    }
    mainMessageId = res.messageId;
    qrMessageId = res.messageId;
    qrMode = "photo";
    sentChunkMessageIds.push(res.messageId);
  } else {
    // Text-only OR long list degraded into text chunks + reply QR photo (D139, D173, AC-M09)
    for (let idx = 0; idx < rendered.chunks.length; idx += 1) {
      const isLast = idx === rendered.chunks.length - 1;
      const chunkRes = await params.client.sendMessage({
        chatId: target.chat_id,
        topicId: target.topic_id,
        text: rendered.chunks[idx] ?? "",
        replyMarkup: isLast ? replyMarkup : undefined,
        replyToMessageId: idx > 0 && mainMessageId ? mainMessageId : undefined,
      });
      if (!chunkRes.ok) {
        return {
          status: mainMessageId ? "unknown" : chunkRes.outcome,
          detail: chunkRes.description,
          retryAfterSeconds: chunkRes.retryAfterSeconds,
        };
      }
      mainMessageId = String(chunkRes.result.message_id);
      sentChunkMessageIds.push(mainMessageId);
    }

    if (qrRow && !params.skipQrResendOnNew) {
      const qrFollowRes = await sendQrHelper({
        qrId: qrRow.id,
        caption: `💳 ${escapeTgHtml(batch.car_title)} · 收款二维码`,
        replyToMessageId: mainMessageId,
      });
      if (qrFollowRes.ok) {
        qrMessageId = qrFollowRes.messageId;
        qrMode = "text_split";
      } else {
        return { status: "unknown", detail: "账单文字已发送，二维码发送未完成，请核对后重试。" };
      }
    }
  }

  if (!carConfig.combinedQrAssetId) {
    for (const qrId of carConfig.qrAssetIds.slice(1)) {
      const binary = await getQrAssetBinary(params.db, qrId);
      if (!binary) return { status: "unknown", detail: "部分账单已发送，关联收款二维码不存在。" };
      const sent = await params.client.sendPhotoByBytes({
        chatId: target.chat_id, topicId: target.topic_id, bytes: binary.bytes,
        contentType: binary.contentType, filename: "qr", replyToMessageId: mainMessageId,
      });
      if (!sent.ok) return { status: "unknown", detail: "部分收款二维码已发送，请核对群消息后重试。" };
    }
  }

  let isPinned = 0;
  if (shouldPin && target.bot_can_pin === 1 && mainMessageId) {
    const pinRes = await params.client.pinChatMessage({
      chatId: target.chat_id,
      messageId: mainMessageId,
      disableNotification: true,
    });
    if (pinRes.ok) {
      isPinned = 1;
    }
  }

  await params.db
    .prepare(
      `INSERT INTO telegram_message_bindings (
         id, bill_batch_id, target_id, chat_id, topic_id, message_id, qr_message_id,
         last_rendered_version, last_payload_hash, theme_snapshot, template_snapshot_json,
         runtime_epoch, is_pinned, is_closed, qr_mode, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, 0, ?, ?, ?)
       ON CONFLICT(bill_batch_id, target_id) DO UPDATE SET
         message_id = excluded.message_id,
         qr_message_id = excluded.qr_message_id,
         last_rendered_version = excluded.last_rendered_version,
         theme_snapshot = excluded.theme_snapshot,
         template_snapshot_json = excluded.template_snapshot_json,
         runtime_epoch = excluded.runtime_epoch,
         is_pinned = excluded.is_pinned,
         qr_mode = excluded.qr_mode,
         updated_at = excluded.updated_at`,
    )
    .bind(
      `tmb_${crypto.randomUUID().slice(0, 8)}`,
      batch.batch_id,
      target.id,
      target.chat_id,
      target.topic_id,
      mainMessageId,
      qrMessageId,
      batch.batch_version,
      theme,
      JSON.stringify({
        ...templateSnapshot,
        _chunkMessageIds: sentChunkMessageIds,
      }),
      params.runtimeEpoch,
      isPinned,
      qrMode,
      nowIso,
      nowIso,
    )
    .run();

  return { status: "sent", detail: "已发送群账单消息。" };
}

export interface SendCarTestResult {
  ok: true;
  messageId: string;
  usedRealBatch: boolean;
  hasQr: boolean;
}

/**
 * Send a high-fidelity test preview of a specific car's group bill notification
 * ONLY to the bound admin's private DM (never to any group).
 */
export async function sendCarNotificationTestToAdmin(params: {
  db: D1Database;
  client: TelegramApiClient;
  carId: string;
  adminPrivateChatId: string;
}): Promise<
  | SendCarTestResult
  | { ok: false; code: "NOT_FOUND" | "TELEGRAM_API_ERROR"; message: string }
> {
  const car = await params.db
    .prepare(
      `SELECT c.id, c.title, c.default_amount_minor, c.currency_code,
              COALESCE(rc.minor_units, 2) AS minor_units
       FROM cars c
       LEFT JOIN reference_currencies rc ON rc.code = c.currency_code
       WHERE c.id = ?
       LIMIT 1`,
    )
    .bind(params.carId)
    .first<{
      id: string;
      title: string;
      default_amount_minor: number;
      currency_code: string;
      minor_units: number;
    }>();

  if (!car) {
    return { ok: false, code: "NOT_FOUND", message: "合租车不存在。" };
  }

  const [carConfig, globalTemplate] = await Promise.all([
    readCarNotificationConfig(params.db, car.id),
    readMessageTemplate(params.db),
  ]);

  let targetLabel = "未绑定合租群";
  if (carConfig?.targetId) {
    const tgt = await params.db
      .prepare(`SELECT title, topic_title, chat_id FROM telegram_targets WHERE id = ? LIMIT 1`)
      .bind(carConfig.targetId)
      .first<{ title: string; topic_title: string; chat_id: string }>();
    if (tgt) {
      const base = tgt.title || tgt.chat_id;
      targetLabel = tgt.topic_title ? `${base} / ${tgt.topic_title}` : base;
    }
  }

  // Prefer the car's latest non-voided bill batch so admin sees exact real amounts & members
  const latestBatch = await params.db
    .prepare(
      `SELECT bb.id AS batch_id, bb.start_date, bb.due_date, bb.currency_code,
              COALESCE(rc.minor_units, 2) AS minor_units, bb.status AS batch_status
       FROM bill_batches bb
       LEFT JOIN reference_currencies rc ON rc.code = bb.currency_code
       WHERE bb.car_id = ? AND bb.status != 'voided'
       ORDER BY bb.start_date DESC, bb.created_at DESC
       LIMIT 1`,
    )
    .bind(car.id)
    .first<{
      batch_id: string;
      start_date: string;
      due_date: string;
      currency_code: string;
      minor_units: number;
      batch_status: "open" | "settled" | "voided";
    }>();

  let usedRealBatch = false;
  let startDate = new Date().toISOString().slice(0, 10);
  let dueDate = startDate;
  let currencyCode = car.currency_code;
  let minorUnits = car.minor_units;
  let batchStatus: "open" | "settled" | "voided" = "open";
  let memberLines: BatchMemberRenderLine[] = [];

  if (latestBatch) {
    const billRows = await params.db
      .prepare(
        `SELECT b.id AS bill_id, b.subject_name_snapshot AS member_display_name,
                b.service_start_date, b.service_end_date, b.final_amount_minor,
                b.net_settled_minor, b.remaining_minor, b.status,
                EXISTS(SELECT 1 FROM payment_claims pc WHERE pc.bill_id = b.id AND pc.status = 'pending') AS has_pending_claim
         FROM bills b
         WHERE b.batch_id = ?
         ORDER BY b.subject_name_snapshot ASC, b.created_at ASC`,
      )
      .bind(latestBatch.batch_id)
      .all<{
        bill_id: string;
        member_display_name: string;
        service_start_date: string;
        service_end_date: string | null;
        final_amount_minor: number;
        net_settled_minor: number;
        remaining_minor: number;
        status: "pending" | "settled" | "voided";
        has_pending_claim: number;
      }>();

    if (billRows.results.length > 0) {
      usedRealBatch = true;
      startDate = latestBatch.start_date;
      dueDate = latestBatch.due_date;
      currencyCode = latestBatch.currency_code;
      minorUnits = latestBatch.minor_units;
      batchStatus = latestBatch.batch_status;
      memberLines = billRows.results.map((b) => ({
        billId: b.bill_id,
        memberDisplayName: b.member_display_name,
        serviceStartDate: b.service_start_date,
        serviceEndDate: b.service_end_date,
        finalAmountMinor: b.final_amount_minor,
        netSettledMinor: b.net_settled_minor,
        remainingMinor: b.remaining_minor,
        displayStatus:
          b.status === "voided"
            ? "voided"
            : b.remaining_minor === 0
              ? "settled"
              : b.net_settled_minor > 0
                ? "partial"
                : "pending",
        hasPendingClaim: b.has_pending_claim === 1,
      }));
    }
  }

  if (memberLines.length === 0) {
    const activeMembers = await params.db
      .prepare(
        `SELECT m.id, mem.display_name, COALESCE(m.price_minor_override, ?) AS amount_minor
         FROM memberships m
         INNER JOIN members mem ON mem.id = m.member_id
         WHERE m.car_id = ? AND m.status IN ('active', 'leaving_planned')
         ORDER BY mem.display_name ASC`,
      )
      .bind(car.default_amount_minor, car.id)
      .all<{ id: string; display_name: string; amount_minor: number }>();

    const endDt = new Date(`${startDate}T00:00:00Z`);
    endDt.setUTCMonth(endDt.getUTCMonth() + 1);
    const sampleEndDate = endDt.toISOString().slice(0, 10);

    if (activeMembers.results.length > 0) {
      memberLines = activeMembers.results.map((m) => ({
        billId: `preview_${m.id}`,
        memberDisplayName: m.display_name,
        serviceStartDate: startDate,
        serviceEndDate: sampleEndDate,
        finalAmountMinor: m.amount_minor,
        netSettledMinor: 0,
        remainingMinor: m.amount_minor,
        displayStatus: "pending",
        hasPendingClaim: false,
      }));
    } else {
      memberLines = [
        {
          billId: "preview_placeholder",
          memberDisplayName: "示例成员（当前暂无在车成员）",
          serviceStartDate: startDate,
          serviceEndDate: sampleEndDate,
          finalAmountMinor: car.default_amount_minor || 1500,
          netSettledMinor: 0,
          remainingMinor: car.default_amount_minor || 1500,
          displayStatus: "pending",
          hasPendingClaim: false,
        },
      ];
    }
  }

  const primaryQrId = carConfig?.combinedQrAssetId ?? carConfig?.qrAssetIds[0] ?? null;
  const qrRow = primaryQrId
    ? await params.db
        .prepare(
          `SELECT id, content_type, telegram_file_id
           FROM qr_assets WHERE id = ? AND is_active = 1 LIMIT 1`,
        )
        .bind(primaryQrId)
        .first<{ id: string; content_type: string; telegram_file_id: string | null }>()
    : null;

  const theme: MessageTheme = carConfig?.themeOverride ?? globalTemplate.defaultTheme;
  const templateSnapshot = {
    titleTemplate: carConfig?.customTitle || globalTemplate.titleTemplate,
    openingTemplate: carConfig?.customOpening || globalTemplate.openingTemplate,
    closingTemplate: carConfig?.customClosing || globalTemplate.closingTemplate,
    salutation: carConfig?.customSalutation || globalTemplate.salutation,
    hideOptionalSummary:
      Boolean(carConfig?.hideOptionalSummary) || globalTemplate.hideOptionalSummary,
  };

  const rendered = renderGroupBatchMessage({
    carTitle: car.title,
    startDate,
    dueDate,
    currencyCode,
    minorUnits,
    batchStatus,
    theme,
    template: templateSnapshot,
    members: memberLines,
    hasQr: Boolean(qrRow),
  });

  const banner = `[测试预览 · 目标群：${escapeTgHtml(targetLabel)}（仅发管理员私聊，未发群）]`;
  const fullPreviewText = `${banner}\n\n${rendered.text}`;
  const nowIso = new Date().toISOString();

  const testPingMarkup: InlineKeyboardMarkup = {
    inline_keyboard: [
      [{ text: "⚡ 测试回调响应（不写入账单）", callback_data: "ping_test" }],
    ],
  };

  const sendPhotoToAdmin = async (
    qrId: string,
    caption?: string,
    replyToMessageId?: string,
    replyMarkup?: InlineKeyboardMarkup,
  ): Promise<{ ok: true; messageId: string } | { ok: false; description: string }> => {
    if (qrRow?.id === qrId && qrRow.telegram_file_id) {
      const byFileId = await params.client.sendPhotoByFileId({
        chatId: params.adminPrivateChatId,
        fileId: qrRow.telegram_file_id,
        caption,
        replyMarkup,
        replyToMessageId,
      });
      if (byFileId.ok) {
        return { ok: true, messageId: String(byFileId.result.message_id) };
      }
      if (!byFileId.fileIdInvalid) {
        return { ok: false, description: byFileId.description };
      }
    }
    const binary = await getQrAssetBinary(params.db, qrId);
    if (!binary) {
      return { ok: false, description: "关联的收款二维码文件不存在。" };
    }
    const ext =
      binary.contentType === "image/png"
        ? "png"
        : binary.contentType === "image/webp"
          ? "webp"
          : "jpg";
    const byBytes = await params.client.sendPhotoByBytes({
      chatId: params.adminPrivateChatId,
      bytes: binary.bytes,
      contentType: binary.contentType,
      filename: `qr.${ext}`,
      caption,
      replyMarkup,
      replyToMessageId,
    });
    if (!byBytes.ok) {
      return { ok: false, description: byBytes.description };
    }
    const newFileId = byBytes.result.photo?.[byBytes.result.photo.length - 1]?.file_id;
    if (newFileId) {
      await params.db
        .prepare(`UPDATE qr_assets SET telegram_file_id = ?, updated_at = ? WHERE id = ?`)
        .bind(newFileId, nowIso, qrId)
        .run();
    }
    return { ok: true, messageId: String(byBytes.result.message_id) };
  };

  if (qrRow && fullPreviewText.length <= 1000 && (carConfig?.combinedQrAssetId || (carConfig?.qrAssetIds.length ?? 0) <= 1)) {
    const res = await sendPhotoToAdmin(qrRow.id, fullPreviewText, undefined, testPingMarkup);
    if (!res.ok) {
      return { ok: false, code: "TELEGRAM_API_ERROR", message: res.description };
    }
    return { ok: true, messageId: res.messageId, usedRealBatch, hasQr: true };
  }

  const sentText = await params.client.sendMessage({
    chatId: params.adminPrivateChatId,
    text: fullPreviewText,
    replyMarkup: testPingMarkup,
  });
  if (!sentText.ok) {
    return { ok: false, code: "TELEGRAM_API_ERROR", message: sentText.description };
  }
  const msgId = String(sentText.result.message_id);

  if (qrRow) {
    const qrRes = await sendPhotoToAdmin(qrRow.id, `收款二维码 · ${escapeTgHtml(car.title)}`, msgId);
    if (!qrRes.ok) {
      return { ok: false, code: "TELEGRAM_API_ERROR", message: qrRes.description };
    }
  }

  if (!carConfig?.combinedQrAssetId) {
    for (const id of carConfig?.qrAssetIds.slice(1) ?? []) {
      const extra = await sendPhotoToAdmin(id, "收款二维码", msgId);
      if (!extra.ok) return { ok: false, code: "TELEGRAM_API_ERROR", message: extra.description };
    }
  }
  return { ok: true, messageId: msgId, usedRealBatch, hasQr: Boolean(qrRow) };
}
