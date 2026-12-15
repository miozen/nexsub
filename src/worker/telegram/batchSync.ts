import type { InlineKeyboardMarkup } from "grammy/types";
import {
  renderGroupBatchMessage,
  type BatchMemberRenderLine,
} from "../../domain/notifications/templates";
import type { MessageTheme } from "../../shared/api";
import { getQrAssetBinary } from "../db/accounts";
import {
  issueCallbackToken,
  readCarNotificationConfig,
  readMessageTemplate,
  readTelegramConfig,
} from "../db/telegram";
import { TelegramApiClient, type TelegramApiResponse } from "./client";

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
export async function syncBillBatchToTelegram(params: {
  db: D1Database;
  client: TelegramApiClient;
  batchId: string;
  runtimeEpoch: number;
  forceTemplateRefresh?: boolean;
  skipQrResendOnNew?: boolean;
}): Promise<SyncBatchTelegramResult> {
  const batch = await params.db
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
    .first<BatchContextRow>();

  if (!batch) {
    return { status: "permanent", detail: "合租账单批次不存在。" };
  }

  const carConfig = await readCarNotificationConfig(params.db, batch.car_id);
  if (!carConfig || !carConfig.notifyEnabled || !carConfig.targetId) {
    return { status: "skipped", detail: "该车未绑定群通知目标或已关闭群通知。" };
  }

  const target = await params.db
    .prepare(
      `SELECT id, chat_id, topic_id, bot_can_send, bot_can_pin, is_active
       FROM telegram_targets WHERE id = ? LIMIT 1`,
    )
    .bind(carConfig.targetId)
    .first<TargetDbRow>();

  if (!target || target.is_active !== 1 || target.bot_can_send !== 1) {
    return { status: "skipped", detail: "目标群/Topic 未激活或 Bot 无发送权限。" };
  }

  const billRows = await params.db
    .prepare(
      `SELECT b.id AS bill_id, b.subject_id, mship.member_id, b.subject_name_snapshot AS member_display_name,
              b.service_start_date, b.service_end_date, b.final_amount_minor,
              b.net_settled_minor, b.remaining_minor, b.status, b.version,
              EXISTS(SELECT 1 FROM payment_claims pc WHERE pc.bill_id = b.id AND pc.status = 'pending') AS has_pending_claim
       FROM bills b
       LEFT JOIN memberships mship ON b.subject_type = 'membership' AND mship.id = b.subject_id
       WHERE b.batch_id = ?
       ORDER BY b.subject_name_snapshot ASC, b.created_at ASC`,
    )
    .bind(batch.batch_id)
    .all<BatchBillJoinRow>();

  if (billRows.results.length === 0) {
    return { status: "skipped", detail: "批次内无账单明细。" };
  }

  const existingBinding = await params.db
    .prepare(
      `SELECT * FROM telegram_message_bindings
       WHERE bill_batch_id = ? AND target_id = ?
       LIMIT 1`,
    )
    .bind(batch.batch_id, target.id)
    .first<MessageBindingRow>();

  const globalTemplate = await readMessageTemplate(params.db);
  const tgConfig = await readTelegramConfig(params.db, {});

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
    };
  });

  // Check active QR asset (first selected QR asset — browser merges multi-QR into one image beforehand per D139/D272)
  const primaryQrId = carConfig.qrAssetIds[0] ?? null;
  const qrRow = primaryQrId
    ? await params.db
        .prepare(
          `SELECT id, content_type, telegram_file_id
           FROM qr_assets WHERE id = ? AND is_active = 1 LIMIT 1`,
        )
        .bind(primaryQrId)
        .first<{ id: string; content_type: string; telegram_file_id: string | null }>()
    : null;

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

  // Build compact inline keyboard (1..64 byte opaque tokens only per D69/D263)
  const keyboardRows: InlineKeyboardMarkup["inline_keyboard"] = [];
  if (!rendered.buttonsRemoved) {
    for (const b of billRows.results) {
      if (b.status !== "pending" || b.remaining_minor <= 0 || b.has_pending_claim === 1) {
        continue;
      }
      const token = await issueCallbackToken({
        db: params.db,
        action: "pay_bill",
        targetKind: "bill",
        targetId: b.bill_id,
        billBatchId: batch.batch_id,
        memberId: b.member_id,
        expectedVersion: b.version,
        runtimeEpoch: params.runtimeEpoch,
      });
      keyboardRows.push([
        {
          text: `✅ 我已付款 · ${b.member_display_name.slice(0, 18)}`,
          callback_data: token,
        },
      ]);
    }
  }
  const replyMarkup: InlineKeyboardMarkup = { inline_keyboard: keyboardRows };

  const shouldPin =
    carConfig.pinBillOverride !== null
      ? carConfig.pinBillOverride
      : tgConfig.pinBillsDefault;
  const isBatchClosed = batch.batch_status !== "open";
  const nowIso = new Date().toISOString();

  // Case A: Edit existing group message in place (D142, D143, D151, AC-M10)
  if (existingBinding) {
    // Only edit if state version/epoch/buttons changed or refresh requested
    const editRes: TelegramApiResponse<unknown> =
      existingBinding.qr_mode === "photo" && rendered.text.length <= 1024
        ? await params.client.editMessageCaption({
            chatId: existingBinding.chat_id,
            messageId: existingBinding.message_id,
            caption: rendered.text,
            replyMarkup,
          })
        : await params.client.editMessageText({
            chatId: existingBinding.chat_id,
            messageId: existingBinding.message_id,
            text: rendered.chunks[0] ?? rendered.text,
            replyMarkup,
          });

    if (!editRes.ok) {
      return {
        status: editRes.outcome,
        detail: editRes.description,
        retryAfterSeconds: editRes.retryAfterSeconds,
      };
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

    await params.db
      .prepare(
        `UPDATE telegram_message_bindings
         SET last_rendered_version = MAX(last_rendered_version, ?),
             theme_snapshot = ?,
             template_snapshot_json = ?,
             is_pinned = ?,
             is_closed = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        batch.batch_version,
        theme,
        JSON.stringify(templateSnapshot),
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
          status: chunkRes.outcome,
          detail: chunkRes.description,
          retryAfterSeconds: chunkRes.retryAfterSeconds,
        };
      }
      if (idx === 0) {
        mainMessageId = String(chunkRes.result.message_id);
      } else {
        mainMessageId = String(chunkRes.result.message_id);
      }
    }

    if (qrRow && !params.skipQrResendOnNew) {
      const qrFollowRes = await sendQrHelper({
        qrId: qrRow.id,
        caption: `💳 ${batch.car_title} · 收款二维码`,
        replyToMessageId: mainMessageId,
      });
      if (qrFollowRes.ok) {
        qrMessageId = qrFollowRes.messageId;
        qrMode = "text_split";
      }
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
      JSON.stringify(templateSnapshot),
      params.runtimeEpoch,
      isPinned,
      qrMode,
      nowIso,
      nowIso,
    )
    .run();

  return { status: "sent", detail: "已发送群账单消息。" };
}
