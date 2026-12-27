import {
  escapeTgHtml,
  formatMinorAmount,
  renderGroupBatchMessage,
  type BatchMemberRenderLine,
} from "../../../domain/notifications/templates";
import type { MessageTheme } from "../../../shared/api";
import { getQrAssetBinary } from "../../db/accounts";
import {
  readCarNotificationConfig,
  readMessageTemplate,
  readNotificationRules,
} from "../../db/telegram";
import type { WorkerBindings } from "../../env";
import type { NexBotGatewayAdapter } from "./client";
import { resolveCarDispatchTarget } from "./config";

/**
 * Send a car bill notification test preview to the admin DM route via NexBot Gateway.
 */
export async function sendCarNotificationTestViaNexBot(params: {
  db: D1Database;
  adapter: NexBotGatewayAdapter;
  carId: string;
}): Promise<
  | { ok: true; messageId: string; usedRealBatch: boolean; hasQr: boolean }
  | { ok: false; code: "NOT_FOUND" | "TELEGRAM_API_ERROR"; message: string }
> {
  const car = await params.db
    .prepare(
      `SELECT c.id, c.title, c.currency_code, c.default_amount_minor,
              COALESCE(rc.minor_units, 2) AS minor_units
       FROM cars c
       LEFT JOIN reference_currencies rc ON rc.code = c.currency_code
       WHERE c.id = ? LIMIT 1`,
    )
    .bind(params.carId)
    .first<{
      id: string;
      title: string;
      currency_code: string;
      default_amount_minor: number;
      minor_units: number;
    }>();
  if (!car) {
    return { ok: false, code: "NOT_FOUND", message: "合租车不存在。" };
  }

  const [carConfig, globalTemplate] = await Promise.all([
    readCarNotificationConfig(params.db, car.id),
    readMessageTemplate(params.db),
  ]);

  let targetLabel = "未绑定目标群";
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
  const mediaList: Array<{ type: "photo"; mediaKey: string }> = [];
  if (primaryQrId) {
    const qrBinary = await getQrAssetBinary(params.db, primaryQrId);
    if (qrBinary) {
      const mediaKey = `nexsub:qr:${primaryQrId}`;
      const uploadRes = await params.adapter.uploadMedia({
        mediaKey,
        bytes: qrBinary.bytes,
        contentType: qrBinary.contentType,
        filename: `${primaryQrId}.png`,
        retention: "reusable",
      });
      if (uploadRes.ok) {
        mediaList.push({ type: "photo", mediaKey });
      }
    }
  }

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
    hasQr: mediaList.length > 0,
  });

  const banner = `[测试预览 · 目标群：${escapeTgHtml(targetLabel)}（经 NexBot 仅发管理员私聊，未发群）]`;
  const dispatchRes = await params.adapter.dispatchMessage({
    idempotencyKey: `nexsub:car_test:${car.id}:${Date.now()}`,
    routeKey: params.adapter.adminRouteKey,
    mode: "create",
    text: `${banner}\n\n${rendered.text}`,
    parseMode: "HTML",
    media: mediaList,
    buttons: [
      [
        {
          text: "⚡ 测试回调响应（不写入账单）",
          action: "ping_test",
          payload: { carId: car.id },
        },
      ],
    ],
  });

  if (!dispatchRes.ok) {
    return { ok: false, code: "TELEGRAM_API_ERROR", message: dispatchRes.detail };
  }
  return {
    ok: true,
    messageId: dispatchRes.data?.jobId ?? "nexbot_queued",
    usedRealBatch,
    hasQr: mediaList.length > 0,
  };
}

/**
 * Sync a car bill batch via NexBot gateway (`mode: "upsert"`, logicalMessageKey = `nexsub:batch:<id>`).
 */
export async function syncBillBatchViaNexBot(params: {
  db: D1Database;
  adapter: NexBotGatewayAdapter;
  batchId: string;
  idempotencySuffix: string;
}): Promise<{
  status: "sent" | "skipped" | "retryable" | "permanent" | "unknown";
  detail: string;
}> {
  const [batch, billRows, globalTemplate] = await Promise.all([
    params.db
      .prepare(
        `SELECT bb.id AS batch_id, bb.car_id, c.title AS car_title, bb.start_date,
                bb.due_date, bb.currency_code, COALESCE(rc.minor_units, 2) AS minor_units,
                bb.status AS batch_status, bb.version AS batch_version
         FROM bill_batches bb
         INNER JOIN cars c ON c.id = bb.car_id
         LEFT JOIN reference_currencies rc ON rc.code = bb.currency_code
         WHERE bb.id = ? LIMIT 1`,
      )
      .bind(params.batchId)
      .first<{
        batch_id: string;
        car_id: string;
        car_title: string;
        start_date: string;
        due_date: string;
        currency_code: string;
        minor_units: number;
        batch_status: "open" | "settled" | "voided";
        batch_version: number;
      }>(),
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
      .all<{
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
      }>(),
    readMessageTemplate(params.db),
  ]);

  if (!batch) return { status: "permanent", detail: "合租账单批次不存在。" };
  if (billRows.results.length === 0) return { status: "skipped", detail: "批次内无账单明细。" };

  const carConfig = await readCarNotificationConfig(params.db, batch.car_id);
  if (!carConfig || !carConfig.notifyEnabled) {
    return { status: "skipped", detail: "该车已关闭群通知。" };
  }

  const primaryQrId = carConfig.combinedQrAssetId ?? carConfig.qrAssetIds[0] ?? null;
  const mediaList: Array<{ type: "photo"; mediaKey: string }> = [];
  if (primaryQrId) {
    const qrBinary = await getQrAssetBinary(params.db, primaryQrId);
    if (qrBinary) {
      const mediaKey = `nexsub:qr:${primaryQrId}`;
      const uploadRes = await params.adapter.uploadMedia({
        mediaKey,
        bytes: qrBinary.bytes,
        contentType: qrBinary.contentType,
        filename: `${primaryQrId}.png`,
        retention: "reusable",
      });
      if (uploadRes.ok) {
        mediaList.push({ type: "photo", mediaKey });
      }
    }
  }

  const theme: MessageTheme = carConfig.themeOverride ?? globalTemplate.defaultTheme;
  const templateSnapshot = {
    titleTemplate: carConfig.customTitle || globalTemplate.titleTemplate,
    openingTemplate: carConfig.customOpening || globalTemplate.openingTemplate,
    closingTemplate: carConfig.customClosing || globalTemplate.closingTemplate,
    salutation: carConfig.customSalutation || globalTemplate.salutation,
    hideOptionalSummary:
      carConfig.hideOptionalSummary || globalTemplate.hideOptionalSummary,
  };

  const memberLines: BatchMemberRenderLine[] = billRows.results.map((b) => ({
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
    leaveConflict: b.leave_conflict === 1,
  }));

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
    hasQr: mediaList.length > 0,
  });

  const buttons: Array<
    Array<{ text: string; action: string; payload: Record<string, unknown> }>
  > = [];
  if (!rendered.buttonsRemoved) {
    const actionable = billRows.results.filter(
      (b) => b.status === "pending" && b.remaining_minor > 0 && b.has_pending_claim !== 1,
    );
    for (const b of actionable) {
      buttons.push([
        {
          text: `✅ 我已付款 · ${b.member_display_name}`,
          action: "pay_bill",
          payload: {
            billId: b.bill_id,
            batchId: batch.batch_id,
            memberId: b.member_id,
            expectedVersion: b.version,
          },
        },
      ]);
    }
  }

  const allSettledOrClosed = rendered.buttonsRemoved;
  const carTarget = await resolveCarDispatchTarget(params.db, batch.car_id);
  const dispatchRes = await params.adapter.dispatchMessage({
    idempotencyKey: `nexsub:batch:${batch.batch_id}:${params.idempotencySuffix}`,
    ...carTarget,
    logicalMessageKey: `nexsub:batch:${batch.batch_id}`,
    mode: "upsert",
    text: rendered.chunks.join("\n"),
    parseMode: "HTML",
    media: mediaList,
    buttons,
    options: {
      pin: !allSettledOrClosed,
      unpinOnUpdate: allSettledOrClosed,
      disableNotification: true,
    },
  });

  return { status: dispatchRes.status, detail: dispatchRes.detail };
}

/**
 * Dispatch a single NexSub `outbox_events` row through NexBot Gateway (NB-06).
 */
export async function dispatchOutboxRowViaNexBot(params: {
  db: D1Database;
  env: WorkerBindings;
  adapter: NexBotGatewayAdapter;
  row: {
    id: string;
    event_key: string;
    event_type: string;
    target_type: string;
    target_id: string;
    payload_json: string;
  };
  rules: Awaited<ReturnType<typeof readNotificationRules>>;
  syncedBatchesThisRun: Set<string>;
}): Promise<{
  status: "sent" | "skipped" | "retryable" | "permanent" | "unknown";
  detail: string;
  retryAfterSeconds?: number;
}> {
  const { db, adapter, row, rules, syncedBatchesThisRun } = params;
  let payload: Record<string, unknown> = {};
  try {
    payload = JSON.parse(row.payload_json) as Record<string, unknown>;
  } catch {
    // ignore malformed payload json
  }

  const adminRouteKey = adapter.adminRouteKey;

  if (
    row.event_type !== "car_batch.reminder" &&
    (row.target_type === "bill_batch" ||
      row.event_type === "bill_batch.issued" ||
      row.event_type === "bill_batch.manual_sync")
  ) {
    if (!rules.carBillEnabled && row.event_type !== "bill_batch.manual_sync") {
      return { status: "skipped", detail: "合租账单群通知已关闭。" };
    }
    const batchId = row.target_id;
    if (syncedBatchesThisRun.has(batchId)) {
      return { status: "skipped", detail: "本轮已同步过同一批次最新状态。" };
    }
    const res = await syncBillBatchViaNexBot({
      db,
      adapter,
      batchId,
      idempotencySuffix: row.id,
    });
    if (res.status === "sent" || res.status === "skipped") {
      syncedBatchesThisRun.add(batchId);
    }
    return res;
  }

  if (row.event_type === "claim.rejected") {
    const billRow = await db
      .prepare(`SELECT batch_id FROM bills WHERE id = ? LIMIT 1`)
      .bind(row.target_id)
      .first<{ batch_id: string | null }>();
    if (!billRow?.batch_id) return { status: "skipped", detail: "驳回账单无关联群批次。" };
    if (syncedBatchesThisRun.has(billRow.batch_id)) {
      return { status: "skipped", detail: "本轮已同步过同一批次。" };
    }
    const res = await syncBillBatchViaNexBot({
      db,
      adapter,
      batchId: billRow.batch_id,
      idempotencySuffix: row.id,
    });
    if (res.status === "sent" || res.status === "skipped") {
      syncedBatchesThisRun.add(billRow.batch_id);
    }
    return res;
  }

  if (row.event_type === "claim.pending_review" || row.event_type === "bill.claim_submitted") {
    const claimId = typeof payload.claimId === "string" ? payload.claimId : row.target_id;
    const claim = await db
      .prepare(
        `SELECT pc.id, pc.member_id, pc.actor_tg_user_id, pc.claimed_amount_minor,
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

    if (!claim) return { status: "skipped", detail: "申报记录不存在。" };
    if (claim.batch_id && !syncedBatchesThisRun.has(claim.batch_id)) {
      const syncRes = await syncBillBatchViaNexBot({
        db,
        adapter,
        batchId: claim.batch_id,
        idempotencySuffix: `${row.id}:batch`,
      });
      if (syncRes.status === "sent" || syncRes.status === "skipped") {
        syncedBatchesThisRun.add(claim.batch_id);
      }
    }
    if (claim.status !== "pending") {
      return { status: "skipped", detail: "该申报已不在待审核状态。" };
    }

    const isFirstTimeBind = Boolean(
      claim.member_id && claim.actor_tg_user_id && !claim.actor_bound_member_id,
    );
    const text = [
      isFirstTimeBind
        ? "🔔 <b>付款待审核通知（首次认领并绑定身份）</b>"
        : "🔔 <b>付款待审核通知</b>",
      `成员：<b>${escapeTgHtml(claim.subject_name_snapshot)}</b>`,
      `账单：${escapeTgHtml(claim.title_snapshot)}`,
      `申报金额：<b>${escapeTgHtml(formatMinorAmount(claim.claimed_amount_minor, claim.currency_code, claim.minor_units))}</b>`,
    ].join("\n");

    const dmRes = await adapter.dispatchMessage({
      idempotencyKey: `nexsub:claim_dm:${claim.id}:${row.id}`,
      routeKey: adminRouteKey,
      mode: "create",
      text,
      buttons: [
        [
          {
            text: isFirstTimeBind ? "✅ 绑定身份并确认收款" : "✅ 确认收款",
            action: "claim_accept",
            payload: { claimId: claim.id },
            singleUse: true,
          },
          {
            text: "❌ 驳回申报",
            action: "claim_reject",
            payload: { claimId: claim.id },
            singleUse: true,
          },
        ],
      ],
    });
    return { status: dmRes.status, detail: dmRes.detail };
  }

  if (row.event_type === "car_batch.reminder") {
    if (!rules.overdueReminderEnabled) {
      return { status: "skipped", detail: "逾期提醒开关已关闭。" };
    }
    const batchRow = await db
      .prepare(`SELECT car_id FROM bill_batches WHERE id = ? LIMIT 1`)
      .bind(row.target_id)
      .first<{ car_id: string }>();
    if (!batchRow) return { status: "skipped", detail: "批次不存在。" };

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
      .bind(row.target_id)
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
    const text = [
      `⏰ <b>${escapeTgHtml(reasonLabel)}</b>`,
      ...unpaid.results.map(
        (u) =>
          `• <b>${escapeTgHtml(u.member_name)}</b>：待付 ${escapeTgHtml(formatMinorAmount(u.remaining_minor, u.currency_code, u.minor_units))}`,
      ),
      "请直接点击原账单消息下方按钮完成确认。",
    ].join("\n");

    const carTarget = await resolveCarDispatchTarget(db, batchRow.car_id);
    const remRes = await adapter.dispatchMessage({
      idempotencyKey: `nexsub:reminder:${row.id}`,
      ...carTarget,
      mode: "create",
      text,
      options: { replyToLogicalMessageKey: `nexsub:batch:${row.target_id}` },
    });
    return { status: remRes.status, detail: remRes.detail };
  }

  if (
    row.event_type === "admin.reminder" ||
    row.event_type === "admin.digest" ||
    row.event_type === "admin.alert"
  ) {
    const text = typeof payload.text === "string" ? payload.text : "";
    if (!text) return { status: "skipped", detail: "空消息已跳过。" };
    const dmRes = await adapter.dispatchMessage({
      idempotencyKey: `nexsub:admin:${row.id}`,
      routeKey: adminRouteKey,
      mode: "create",
      text,
    });
    return { status: dmRes.status, detail: dmRes.detail };
  }

  return { status: "skipped", detail: `忽略未处理 Outbox 事件类型: ${row.event_type}` };
}
