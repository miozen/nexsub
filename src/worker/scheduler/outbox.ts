import type { InlineKeyboardMarkup } from "grammy/types";
import {
  OUTBOX_MAX_ATTEMPTS,
  computeOutboxBackoffSeconds,
  sanitizeBotErrorMessage,
} from "../../domain/notifications/reminders";
import { escapeTgHtml, formatMinorAmount } from "../../domain/notifications/templates";
import {
  acquireJobLease,
  issueCallbackToken,
  readNotificationRules,
  readTelegramConfig,
  releaseJobLease,
  resolveTelegramCredentials,
} from "../db/telegram";
import type { WorkerBindings } from "../env";
import { syncBillBatchToTelegram } from "../telegram/batchSync";
import { TelegramApiClient, type TelegramTransport } from "../telegram/client";
import {
  dispatchOutboxRowViaNexBot,
  NexBotGatewayAdapter,
  resolveNexBotGatewayRuntimeConfig,
  type GatewayFetchFn,
} from "../telegram/nexbotGateway";

interface OutboxRow {
  id: string;
  event_key: string;
  event_type: string;
  target_type: string;
  target_id: string;
  payload_json: string;
  status: string;
  attempts: number;
  next_attempt_at: string;
}

export interface OutboxDispatchSummary {
  sent: number;
  retried: number;
  dead: number;
  unknown: number;
  skipped: number;
}

/**
 * Process due `outbox_events` up to `limit` items under a lease lock (D148, D221–223, D273, AC-M10).
 * Never rolls back committed accounting records on Telegram failure.
 */
export async function processOutboxQueue(params: {
  db: D1Database;
  env: WorkerBindings;
  runtimeEpoch: number;
  transport?: TelegramTransport;
  gatewayFetch?: GatewayFetchFn;
  limit?: number;
  now?: Date;
}): Promise<OutboxDispatchSummary> {
  const summary: OutboxDispatchSummary = {
    sent: 0,
    retried: 0,
    dead: 0,
    unknown: 0,
    skipped: 0,
  };

  const gwCfg = await resolveNexBotGatewayRuntimeConfig(params.db, params.env);
  const useGateway = gwCfg.mode === "nexbot";
  const gatewayAdapter = useGateway
    ? new NexBotGatewayAdapter({
        env: params.env,
        resolvedConfig: gwCfg,
        gatewayFetch: params.gatewayFetch,
      })
    : null;

  let token: string | null = null;
  if (!useGateway) {
    const creds = await resolveTelegramCredentials(params.db, params.env);
    token = creds.botToken;
    if (!token) {
      return summary;
    }
  } else if (!gatewayAdapter?.isConfigured()) {
    return summary;
  }

  const holderId = `outbox_${crypto.randomUUID().slice(0, 8)}`;
  const leased = await acquireJobLease({
    db: params.db,
    leaseKey: "outbox_dispatch",
    holderId,
    ttlSeconds: 120,
  });
  if (!leased) {
    return summary;
  }

  const client = token
    ? new TelegramApiClient({
        botToken: token,
        baseUrl: params.env.TELEGRAM_API_BASE_URL,
        transport: params.transport,
      })
    : null;
  const now = params.now ?? new Date();
  const nowIso = now.toISOString();
  const maxBatch = Math.min(Math.max(params.limit ?? 20, 1), 50);

  try {
    // Recover stale 'leased' rows whose Worker execution crashed or timed out (D273):
    // - creation sends -> 'unknown' so we never blindly duplicate external sends
    // - idempotent in-place syncs / reviews -> 'retry'
    await params.db.batch([
      params.db
        .prepare(
          `UPDATE outbox_events
           SET status = 'unknown',
               lease_until = NULL,
               last_error = COALESCE(last_error, '派发租约已过期，发送结果未知，请核对后决定是否人工重试'),
               updated_at = ?
           WHERE status = 'leased'
             AND lease_until IS NOT NULL
             AND lease_until <= ?
             AND event_type IN ('bill_batch.issued', 'car_batch.reminder', 'admin.reminder', 'admin.digest', 'admin.alert')`,
        )
        .bind(nowIso, nowIso),
      params.db
        .prepare(
          `UPDATE outbox_events
           SET status = 'retry',
               lease_until = NULL,
               next_attempt_at = ?,
               last_error = COALESCE(last_error, '派发租约已过期，自动回退重试'),
               updated_at = ?
           WHERE status = 'leased'
             AND lease_until IS NOT NULL
             AND lease_until <= ?`,
        )
        .bind(nowIso, nowIso, nowIso),
    ]);

    const dueRows = await params.db
      .prepare(
        `SELECT id, event_key, event_type, target_type, target_id, payload_json,
                status, attempts, next_attempt_at
         FROM outbox_events
         WHERE status IN ('pending', 'retry')
           AND next_attempt_at <= ?
         ORDER BY created_at ASC
         LIMIT ?`,
      )
      .bind(nowIso, maxBatch)
      .all<OutboxRow>();

    if (dueRows.results.length === 0) {
      return summary;
    }

    const rules = await readNotificationRules(params.db);
    const tgConfig = await readTelegramConfig(params.db, params.env);

    // Track per-batch syncs within this dispatch pass so multiple settlements on one batch collapse cleanly
    const syncedBatchesThisRun = new Set<string>();

    for (const row of dueRows.results) {
      // Claim item lease atomically
      const leaseUntil = new Date(now.getTime() + 90 * 1000).toISOString();
      const claimed = await params.db
        .prepare(
          `UPDATE outbox_events
           SET status = 'leased', lease_until = ?, updated_at = ?
           WHERE id = ? AND status IN ('pending', 'retry')`,
        )
        .bind(leaseUntil, nowIso, row.id)
        .run();

      if ((claimed.meta.changes ?? 0) === 0) {
        continue;
      }

      if (!rules.globalEnabled && row.event_type !== "admin.alert") {
        await markOutboxSent(params.db, row.id, "全局通知开关关闭，跳过推送");
        summary.skipped += 1;
        continue;
      }

      try {
        const outcome = gatewayAdapter
          ? await dispatchOutboxRowViaNexBot({
              db: params.db,
              env: params.env,
              adapter: gatewayAdapter,
              row,
              rules,
              syncedBatchesThisRun,
            })
          : await dispatchSingleOutboxRow({
              db: params.db,
              client: client!,
              row,
              runtimeEpoch: params.runtimeEpoch,
              adminChatId: tgConfig.adminPrivateChatId,
              rules,
              syncedBatchesThisRun,
            });

        if (outcome.status === "sent" || outcome.status === "skipped") {
          await markOutboxSent(params.db, row.id, null);
          if (outcome.status === "sent") summary.sent += 1;
          else summary.skipped += 1;
        } else if (outcome.status === "unknown") {
          // D273 / AC-M10: indeterminate send outcome must NOT be automatically retried
          await params.db
            .prepare(
              `UPDATE outbox_events
               SET status = 'unknown',
                   attempts = attempts + 1,
                   lease_until = NULL,
                   last_error = ?,
                   updated_at = ?
               WHERE id = ?`,
            )
            .bind(sanitizeBotErrorMessage(outcome.detail, token ?? undefined), new Date().toISOString(), row.id)
            .run();
          summary.unknown += 1;
        } else if (outcome.status === "permanent" || row.attempts + 1 >= OUTBOX_MAX_ATTEMPTS) {
          await params.db
            .prepare(
              `UPDATE outbox_events
               SET status = 'dead',
                   attempts = attempts + 1,
                   lease_until = NULL,
                   last_error = ?,
                   updated_at = ?
               WHERE id = ?`,
            )
            .bind(sanitizeBotErrorMessage(outcome.detail, token ?? undefined), new Date().toISOString(), row.id)
            .run();
          summary.dead += 1;
        } else {
          const nextAttempts = row.attempts + 1;
          const waitSeconds = computeOutboxBackoffSeconds(
            nextAttempts,
            outcome.retryAfterSeconds,
          );
          const nextAttemptAt = new Date(Date.now() + waitSeconds * 1000).toISOString();
          await params.db
            .prepare(
              `UPDATE outbox_events
               SET status = 'retry',
                   attempts = ?,
                   next_attempt_at = ?,
                   lease_until = NULL,
                   last_error = ?,
                   updated_at = ?
               WHERE id = ?`,
            )
            .bind(
              nextAttempts,
              nextAttemptAt,
              sanitizeBotErrorMessage(outcome.detail, token ?? undefined),
              new Date().toISOString(),
              row.id,
            )
            .run();
          summary.retried += 1;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Outbox dispatch unexpected error";
        const nextAttempts = row.attempts + 1;
        const status = nextAttempts >= OUTBOX_MAX_ATTEMPTS ? "dead" : "retry";
        const nextAt = new Date(
          Date.now() + computeOutboxBackoffSeconds(nextAttempts) * 1000,
        ).toISOString();
        await params.db
          .prepare(
            `UPDATE outbox_events
             SET status = ?,
                 attempts = ?,
                 next_attempt_at = ?,
                 lease_until = NULL,
                 last_error = ?,
                 updated_at = ?
             WHERE id = ?`,
          )
          .bind(status, nextAttempts, nextAt, sanitizeBotErrorMessage(msg, token ?? undefined), new Date().toISOString(), row.id)
          .run();
        if (status === "dead") summary.dead += 1;
        else summary.retried += 1;
      }
    }
  } finally {
    await releaseJobLease(params.db, "outbox_dispatch", holderId);
  }

  return summary;
}

async function markOutboxSent(
  db: D1Database,
  id: string,
  note: string | null,
): Promise<void> {
  await db
    .prepare(
      `UPDATE outbox_events
       SET status = 'sent',
           lease_until = NULL,
           last_error = ?,
           updated_at = ?
       WHERE id = ?`,
    )
    .bind(note, new Date().toISOString(), id)
    .run();
}

async function dispatchSingleOutboxRow(params: {
  db: D1Database;
  client: TelegramApiClient;
  row: OutboxRow;
  runtimeEpoch: number;
  adminChatId: string | null;
  rules: Awaited<ReturnType<typeof readNotificationRules>>;
  syncedBatchesThisRun: Set<string>;
}): Promise<{
  status: "sent" | "skipped" | "retryable" | "permanent" | "unknown";
  detail: string;
  retryAfterSeconds?: number;
}> {
  const { row, db, client, adminChatId } = params;
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(row.payload_json) as Record<string, unknown>;
  } catch {
    payload = {};
  }

  // Group batch sync / issuance / settlement edits (exclude car_batch.reminder which has its own handler below)
  if (
    row.event_type !== "car_batch.reminder" &&
    (row.target_type === "bill_batch" ||
      row.event_type === "bill_batch.issued" ||
      row.event_type === "bill_batch.manual_sync")
  ) {
    if (!params.rules.carBillEnabled && row.event_type !== "bill_batch.manual_sync") {
      return { status: "skipped", detail: "合租账单群通知已关闭。" };
    }
    const batchId = row.target_id;
    if (params.syncedBatchesThisRun.has(batchId)) {
      return { status: "skipped", detail: "本轮已同步过同一批次最新状态。" };
    }
    const forceTemplateRefresh = payload.forceTemplateRefresh === true;
    const res = await syncBillBatchToTelegram({
      db,
      client,
      batchId,
      runtimeEpoch: params.runtimeEpoch,
      forceTemplateRefresh,
    });
    if (res.status === "sent" || res.status === "skipped") {
      params.syncedBatchesThisRun.add(batchId);
    }
    return res;
  }

  // Non-batch bill settlement (e.g. personal bill) doesn't post to group
  if (row.target_type === "bill" && (
    row.event_type === "bill.payment_recorded" ||
    row.event_type === "bill.adjusted" ||
    row.event_type === "bill.refund_recorded" ||
    row.event_type === "bill.correction_recorded" ||
    row.event_type === "bill.voided"
  )) {
    return { status: "skipped", detail: "非合租批次账单无需群消息同步。" };
  }

  // Claim rejected -> refresh parent batch in group to restore button
  if (row.event_type === "claim.rejected") {
    const billRow = await db
      .prepare(`SELECT batch_id FROM bills WHERE id = ? LIMIT 1`)
      .bind(row.target_id)
      .first<{ batch_id: string | null }>();
    if (!billRow?.batch_id) {
      return { status: "skipped", detail: "驳回账单无关联群批次。" };
    }
    if (params.syncedBatchesThisRun.has(billRow.batch_id)) {
      return { status: "skipped", detail: "本轮已同步过同一批次最新状态。" };
    }
    const syncRes = await syncBillBatchToTelegram({
      db,
      client,
      batchId: billRow.batch_id,
      runtimeEpoch: params.runtimeEpoch,
    });
    if (syncRes.status === "sent" || syncRes.status === "skipped") {
      params.syncedBatchesThisRun.add(billRow.batch_id);
    }
    return syncRes;
  }

  // Review-mode claim alert: sync group batch to pending-review AND notify admin DM with Approve/Reject buttons (D144, D157, D159)
  if (row.event_type === "claim.pending_review" || row.event_type === "bill.claim_submitted") {
    const claimId = typeof payload.claimId === "string" ? payload.claimId : row.target_id;
    const claim = await db
      .prepare(
        `SELECT pc.id, pc.bill_id, pc.member_id, pc.actor_tg_user_id, pc.claimed_amount_minor,
                pc.currency_code, pc.status, b.title_snapshot, b.subject_name_snapshot,
                b.batch_id, COALESCE(rc.minor_units, 2) AS minor_units,
                ti.tg_display_name AS actor_display_name, ti.tg_username AS actor_username,
                ti.member_id AS actor_bound_member_id
         FROM payment_claims pc
         INNER JOIN bills b ON b.id = pc.bill_id
         LEFT JOIN reference_currencies rc ON rc.code = pc.currency_code
         LEFT JOIN tg_identities ti ON ti.tg_user_id = pc.actor_tg_user_id
         WHERE pc.id = ? LIMIT 1`,
      )
      .bind(claimId)
      .first<{
        id: string;
        bill_id: string;
        member_id: string | null;
        actor_tg_user_id: string | null;
        claimed_amount_minor: number;
        currency_code: string;
        status: string;
        title_snapshot: string;
        subject_name_snapshot: string;
        batch_id: string | null;
        minor_units: number;
        actor_display_name: string | null;
        actor_username: string | null;
        actor_bound_member_id: string | null;
      }>();

    if (!claim) {
      return { status: "skipped", detail: "申报记录不存在。" };
    }

    if (claim.batch_id && !params.syncedBatchesThisRun.has(claim.batch_id)) {
      const syncRes = await syncBillBatchToTelegram({
        db,
        client,
        batchId: claim.batch_id,
        runtimeEpoch: params.runtimeEpoch,
      });
      if (syncRes.status === "sent" || syncRes.status === "skipped") {
        params.syncedBatchesThisRun.add(claim.batch_id);
      }
    }

    if (claim.status !== "pending") {
      return { status: "skipped", detail: "该申报已不在待审核状态。" };
    }

    if (!adminChatId) {
      return { status: "skipped", detail: "未绑定管理员私聊，待审核申报保留在 Web 待办。" };
    }

    const isFirstTimeBindClaim = Boolean(
      claim.member_id && claim.actor_tg_user_id && !claim.actor_bound_member_id,
    );

    const [acceptToken, rejectToken] = await Promise.all([
      issueCallbackToken({
        db,
        action: "claim_accept",
        targetKind: "claim",
        targetId: claim.id,
        billBatchId: claim.batch_id,
        runtimeEpoch: params.runtimeEpoch,
      }),
      issueCallbackToken({
        db,
        action: "claim_reject",
        targetKind: "claim",
        targetId: claim.id,
        billBatchId: claim.batch_id,
        runtimeEpoch: params.runtimeEpoch,
      }),
    ]);

    const markup: InlineKeyboardMarkup = {
      inline_keyboard: [
        [
          {
            text: isFirstTimeBindClaim ? "✅ 绑定身份并确认收款" : "✅ 确认收款",
            callback_data: acceptToken,
          },
          { text: "❌ 驳回申报", callback_data: rejectToken },
        ],
      ],
    };

    const actorLabel = claim.actor_tg_user_id
      ? [
          claim.actor_display_name || "未命名用户",
          claim.actor_username ? `@${claim.actor_username}` : null,
          `ID: ${claim.actor_tg_user_id}`,
        ]
          .filter(Boolean)
          .join(" · ")
      : null;

    const textLines = [
      isFirstTimeBindClaim
        ? "🔔 <b>付款待审核通知（首次认领并绑定身份）</b>"
        : "🔔 <b>付款待审核通知</b>",
      `成员：<b>${escapeTgHtml(claim.subject_name_snapshot)}</b>`,
      `账单：${escapeTgHtml(claim.title_snapshot)}`,
      `申报金额：<b>${escapeTgHtml(formatMinorAmount(claim.claimed_amount_minor, claim.currency_code, claim.minor_units))}</b>`,
    ];
    if (isFirstTimeBindClaim && actorLabel) {
      textLines.push(`点击人：${escapeTgHtml(actorLabel)}`);
      textLines.push("确认收款后将自动把该 Telegram 身份绑定到上述成员。");
    }
    const text = textLines.join("\n");

    const dmRes = await client.sendMessage({
      chatId: adminChatId,
      text,
      replyMarkup: markup,
    });
    if (!dmRes.ok) {
      return {
        status: dmRes.outcome,
        detail: dmRes.description,
        retryAfterSeconds: dmRes.retryAfterSeconds,
      };
    }
    return { status: "sent", detail: "已发送管理员审核私聊。" };
  }

  // Group car overdue reminder (every N overdue days, D305)
  if (row.event_type === "car_batch.reminder") {
    if (!params.rules.overdueReminderEnabled) {
      return { status: "skipped", detail: "逾期提醒开关已关闭。" };
    }
    const batchId = row.target_id;
    const binding = await db
      .prepare(
        `SELECT chat_id, topic_id, message_id FROM telegram_message_bindings
         WHERE bill_batch_id = ? LIMIT 1`,
      )
      .bind(batchId)
      .first<{ chat_id: string; topic_id: string | null; message_id: string }>();

    if (!binding) {
      // If initial bill message wasn't sent yet, sync the batch directly instead of orphan reminder
      return syncBillBatchToTelegram({
        db,
        client,
        batchId,
        runtimeEpoch: params.runtimeEpoch,
      });
    }

    const unpaid = await db
      .prepare(
        `SELECT b.subject_name_snapshot AS member_name, b.remaining_minor, b.currency_code,
                COALESCE(rc.minor_units, 2) AS minor_units
         FROM bills b
         LEFT JOIN reference_currencies rc ON rc.code = b.currency_code
         WHERE b.batch_id = ?
           AND b.status = 'pending'
           AND b.remaining_minor > 0
           AND b.leave_conflict = 0
           AND NOT EXISTS (SELECT 1 FROM payment_claims pc WHERE pc.bill_id = b.id AND pc.status = 'pending')`,
      )
      .bind(batchId)
      .all<{
        member_name: string;
        remaining_minor: number;
        currency_code: string;
        minor_units: number;
      }>();

    if (unpaid.results.length === 0) {
      return { status: "skipped", detail: "无待提醒成员（已结清或处于待审核状态）。" };
    }

    const reasonLabel =
      typeof payload.reasonLabel === "string" ? payload.reasonLabel : "逾期提醒";
    const listLines = unpaid.results.map(
      (u) =>
        `• <b>${escapeTgHtml(u.member_name)}</b>：待付 ${escapeTgHtml(formatMinorAmount(u.remaining_minor, u.currency_code, u.minor_units))}`,
    );
    const text = [
      `⏰ <b>${escapeTgHtml(reasonLabel)}</b>`,
      ...listLines,
      "请直接点击原账单消息下方按钮完成确认。",
    ].join("\n");

    const res = await client.sendMessage({
      chatId: binding.chat_id,
      topicId: binding.topic_id,
      text,
      replyToMessageId: binding.message_id,
    });
    if (!res.ok) {
      return {
        status: res.outcome,
        detail: res.description,
        retryAfterSeconds: res.retryAfterSeconds,
      };
    }
    return { status: "sent", detail: "已引用原账单发送逾期提醒。" };
  }

  // Generic Admin DM alerts / daily digest / renewal / low balance / scheduled leave
  if (
    row.event_type === "admin.reminder" ||
    row.event_type === "admin.digest" ||
    row.event_type === "admin.alert"
  ) {
    if (!adminChatId) {
      return { status: "skipped", detail: "未绑定管理员私聊。" };
    }
    const text = typeof payload.text === "string" ? payload.text : "";
    if (!text) {
      return { status: "skipped", detail: "空消息内容已跳过。" };
    }
    const res = await client.sendMessage({ chatId: adminChatId, text });
    if (!res.ok) {
      return {
        status: res.outcome,
        detail: res.description,
        retryAfterSeconds: res.retryAfterSeconds,
      };
    }
    return { status: "sent", detail: "已发送管理员私聊提醒。" };
  }

  return { status: "skipped", detail: `忽略未处理 Outbox 事件类型: ${row.event_type}` };
}
