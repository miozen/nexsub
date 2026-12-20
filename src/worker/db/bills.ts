import {
  addDays,
  computeCyclePeriod,
  getLocalDateInTimezone,
  isBillOverdue,
  isValidIsoDate,
  planDueRecurringPeriods,
  type CycleUnit,
} from "../../domain/cycles/calendar";
import { resolveInheritedOffsets } from "../../domain/subscriptions/rules";
import type {
  BillBatchItem,
  BillItem,
  BillingMode,
  MembershipStatus,
  SubscriptionStatus,
} from "../../shared/api";
import { prepareAuditStatement } from "./audit";
import { readPreferences } from "./settings";

interface SubScheduleJoinRow {
  sched_id: string;
  sched_anchor_date: string;
  sched_unit: CycleUnit;
  sched_interval: number;
  sched_next_index: number;
  sched_last_issued_start_date: string | null;
  sched_timezone_snapshot: string;
  sched_version: number;
  sub_id: string;
  sub_name: string;
  billing_mode: BillingMode;
  amount_minor: number;
  currency_code: string;
  sub_status: SubscriptionStatus;
  lead_days_override: number | null;
  due_offset_days_override: number | null;
}

interface MemberScheduleJoinRow {
  sched_id: string;
  sched_anchor_date: string;
  sched_unit: CycleUnit;
  sched_interval: number;
  sched_next_index: number;
  sched_last_issued_start_date: string | null;
  sched_timezone_snapshot: string;
  sched_version: number;
  mship_id: string;
  mship_status: MembershipStatus;
  leave_effective_date: string | null;
  price_minor_override: number | null;
  currency_override: string | null;
  mship_lead_days_override: number | null;
  mship_due_offset_days_override: number | null;
  car_id: string;
  car_title: string;
  car_default_amount_minor: number;
  car_currency_code: string;
  car_lead_days_override: number | null;
  car_due_offset_days_override: number | null;
  car_notify_time_override: string | null;
  sub_status: SubscriptionStatus;
  sub_lead_days_override: number | null;
  sub_due_offset_days_override: number | null;
  member_display_name: string;
}

export interface IssueDueBillsResult {
  generatedPayableCount: number;
  generatedReceivableCount: number;
  endedScheduledLeavesCount: number;
}

/**
 * Generate due bills (and optionally advance-issue up to targetDate) across
 * subscriptions and active memberships (D53, D62, D258, D264, D266, AC-H05, AC-M01, AC-M03).
 * Strict idempotency via UNIQUE(subject_type, subject_id, occurrence_key) & schedule version guard.
 */
export async function issueDueBills(params: {
  db: D1Database;
  subscriptionId?: string;
  membershipId?: string;
  asOfDate?: string;
  maxPeriodsPerSchedule?: number;
  requestId: string;
}): Promise<IssueDueBillsResult> {
  if (params.asOfDate && !isValidIsoDate(params.asOfDate)) {
    throw new Error("Invalid asOfDate format. Expected yyyy-MM-dd.");
  }

  const prefs = await readPreferences(params.db);
  const nowIso = new Date().toISOString();
  const maxPeriods = params.maxPeriodsPerSchedule ?? 24;

  let generatedPayableCount = 0;
  let generatedReceivableCount = 0;
  let endedScheduledLeavesCount = 0;

  // 1. Subscription payable bills
  if (!params.membershipId) {
    const subQuery = `
      SELECT cs.id AS sched_id, cs.anchor_date AS sched_anchor_date,
             cs.cycle_unit AS sched_unit, cs.cycle_interval AS sched_interval,
             cs.next_index AS sched_next_index, cs.last_issued_start_date AS sched_last_issued_start_date,
             cs.timezone_snapshot AS sched_timezone_snapshot, cs.version AS sched_version,
             s.id AS sub_id, s.name AS sub_name, s.billing_mode, s.amount_minor,
             s.currency_code, s.status AS sub_status,
             s.lead_days_override, s.due_offset_days_override
      FROM cycle_schedules cs
      INNER JOIN subscriptions s ON s.id = cs.subject_id
      WHERE cs.subject_type = 'subscription'
        AND cs.status = 'active'
        AND s.status = 'active'
        ${params.subscriptionId ? "AND s.id = ?" : ""}
    `;
    const subRows = await (params.subscriptionId
      ? params.db.prepare(subQuery).bind(params.subscriptionId)
      : params.db.prepare(subQuery)
    ).all<SubScheduleJoinRow>();

    for (const row of subRows.results) {
      // D266 / AC-M03: free subscriptions do not generate payable reminders/bills
      if (row.billing_mode === "free") {
        continue;
      }

      const offsets = resolveInheritedOffsets({
        overrides: [
          { leadDays: row.lead_days_override, dueOffsetDays: row.due_offset_days_override },
        ],
        systemLeadDays: prefs.defaultLeadDays,
        systemDueOffsetDays: prefs.defaultDueOffsetDays,
      });
      if (!offsets.ok) continue;

      const localToday =
        params.asOfDate ?? getLocalDateInTimezone(row.sched_timezone_snapshot);

      if (row.billing_mode === "one_time" || row.billing_mode === "lifetime") {
        if (row.sched_next_index > 0) {
          continue;
        }
        const occurrenceKey =
          row.billing_mode === "one_time" ? "one_time:1" : "lifetime:1";
        const issueDate = addDays(row.sched_anchor_date, -offsets.leadDays);
        if (issueDate > localToday) {
          continue;
        }
        const dueDate = addDays(row.sched_anchor_date, -offsets.dueOffsetDays);
        const isZero = row.amount_minor === 0;
        const guardId = crypto.randomUUID();

        try {
          await params.db.batch([
            params.db
              .prepare(
                `INSERT INTO _d1_guards (id, must_be_one)
                 SELECT ?, CASE WHEN (SELECT version FROM cycle_schedules WHERE id = ?) = ? THEN 1 ELSE 0 END`,
              )
              .bind(guardId, row.sched_id, row.sched_version),
            params.db
              .prepare(
                `INSERT INTO bills (
                   id, direction, subject_type, subject_id, car_id, batch_id,
                   occurrence_key, title_snapshot, subject_name_snapshot, currency_code,
                   original_amount_minor, final_amount_minor, net_settled_minor, remaining_minor,
                   service_start_date, service_end_date, issue_date, due_date,
                   timezone_snapshot, status, leave_conflict, version, created_at, updated_at
                 ) VALUES (
                   ?, 'payable', 'subscription', ?, NULL, NULL,
                   ?, ?, ?, ?, ?, ?, 0, ?, ?, NULL, ?, ?, ?, ?, 0, 1, ?, ?
                 )`,
              )
              .bind(
                `bill_${crypto.randomUUID().slice(0, 8)}`,
                row.sub_id,
                occurrenceKey,
                row.billing_mode === "one_time"
                  ? `${row.sub_name} · 一次性购买`
                  : `${row.sub_name} · 永久授权`,
                row.sub_name,
                row.currency_code,
                row.amount_minor,
                row.amount_minor,
                isZero ? 0 : row.amount_minor,
                row.sched_anchor_date,
                issueDate,
                dueDate,
                row.sched_timezone_snapshot,
                isZero ? "settled" : "pending",
                nowIso,
                nowIso,
              ),
            params.db
              .prepare(
                `UPDATE cycle_schedules
                 SET next_index = 1, last_issued_start_date = ?, status = 'ended',
                     version = version + 1, updated_at = ?
                 WHERE id = ?`,
              )
              .bind(row.sched_anchor_date, nowIso, row.sched_id),
            params.db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(guardId),
            prepareAuditStatement(params.db, {
              actor: "system",
              action: "bill.issue.subscription_single",
              entityType: "subscription",
              entityId: row.sub_id,
              summary: `生成${row.billing_mode === "one_time" ? "一次性" : "永久"}应付账单 (${occurrenceKey})`,
              requestId: params.requestId,
              createdAt: nowIso,
            }),
          ]);
          generatedPayableCount += 1;
        } catch (err) {
          if (!(err instanceof Error) || !/constraint|unique|check/i.test(err.message)) throw err;
          const latest = await params.db.prepare("SELECT version FROM cycle_schedules WHERE id = ?").bind(row.sched_id).first<{version: number}>();
          if (latest?.version === row.sched_version) throw err;
        }
        continue;
      }

      // Recurring subscription
      const periods = planDueRecurringPeriods({
        anchorDate: row.sched_anchor_date,
        unit: row.sched_unit,
        interval: row.sched_interval,
        startIndex: row.sched_next_index,
        leadDays: offsets.leadDays,
        dueOffsetDays: offsets.dueOffsetDays,
        localToday,
        maxPeriods,
      });

      if (periods.length === 0) {
        continue;
      }

      const guardId = crypto.randomUUID();
      const billStatements: D1PreparedStatement[] = [];
      for (const period of periods) {
        const isZero = row.amount_minor === 0;
        billStatements.push(
          params.db
            .prepare(
              `INSERT INTO bills (
                 id, direction, subject_type, subject_id, car_id, batch_id,
                 occurrence_key, title_snapshot, subject_name_snapshot, currency_code,
                 original_amount_minor, final_amount_minor, net_settled_minor, remaining_minor,
                 service_start_date, service_end_date, issue_date, due_date,
                 timezone_snapshot, status, leave_conflict, version, created_at, updated_at
               ) VALUES (
                 ?, 'payable', 'subscription', ?, NULL, NULL,
                 ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?
               )`,
            )
            .bind(
              `bill_${crypto.randomUUID().slice(0, 8)}`,
              row.sub_id,
              period.occurrenceKey,
              `${row.sub_name} · ${period.startDate} ~ ${period.endDate}`,
              row.sub_name,
              row.currency_code,
              row.amount_minor,
              row.amount_minor,
              isZero ? 0 : row.amount_minor,
              period.startDate,
              period.endDate,
              period.issueDate,
              period.dueDate,
              row.sched_timezone_snapshot,
              isZero ? "settled" : "pending",
              nowIso,
              nowIso,
            ),
        );
      }

      const lastPeriod = periods[periods.length - 1];
      if (!lastPeriod) continue;

      try {
        await params.db.batch([
          params.db
            .prepare(
              `INSERT INTO _d1_guards (id, must_be_one)
               SELECT ?, CASE WHEN (SELECT version FROM cycle_schedules WHERE id = ?) = ? THEN 1 ELSE 0 END`,
            )
            .bind(guardId, row.sched_id, row.sched_version),
          ...billStatements,
          params.db
            .prepare(
              `UPDATE cycle_schedules
               SET next_index = ?, last_issued_start_date = ?, version = version + 1, updated_at = ?
               WHERE id = ?`,
            )
            .bind(
              lastPeriod.index + 1,
              lastPeriod.startDate,
              nowIso,
              row.sched_id,
            ),
          params.db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(guardId),
          prepareAuditStatement(params.db, {
            actor: "system",
            action: "bill.issue.subscription_recurring",
            entityType: "subscription",
            entityId: row.sub_id,
            summary: `生成周期应付账单 ${periods.length} 期（末期 ${lastPeriod.startDate}）`,
            requestId: params.requestId,
            createdAt: nowIso,
          }),
        ]);
        generatedPayableCount += periods.length;
      } catch (err) {
        if (!(err instanceof Error) || !/constraint|unique|check/i.test(err.message)) throw err;
        const latest = await params.db.prepare("SELECT version FROM cycle_schedules WHERE id = ?").bind(row.sched_id).first<{version: number}>();
        if (latest?.version === row.sched_version) throw err;
      }
    }
  }

  // 2. Membership receivable bills + scheduled leave finalization
  if (!params.subscriptionId) {
    const mshipQuery = `
      SELECT cs.id AS sched_id, cs.anchor_date AS sched_anchor_date,
             cs.cycle_unit AS sched_unit, cs.cycle_interval AS sched_interval,
             cs.next_index AS sched_next_index, cs.last_issued_start_date AS sched_last_issued_start_date,
             cs.timezone_snapshot AS sched_timezone_snapshot, cs.version AS sched_version,
             m.id AS mship_id, m.status AS mship_status, m.leave_effective_date,
             m.price_minor_override, m.currency_override,
             m.lead_days_override AS mship_lead_days_override,
             m.due_offset_days_override AS mship_due_offset_days_override,
             c.id AS car_id, c.title AS car_title,
             c.default_amount_minor AS car_default_amount_minor,
             c.currency_code AS car_currency_code,
             c.lead_days_override AS car_lead_days_override,
             c.due_offset_days_override AS car_due_offset_days_override,
             c.notify_time_override AS car_notify_time_override,
             s.status AS sub_status,
             s.lead_days_override AS sub_lead_days_override,
             s.due_offset_days_override AS sub_due_offset_days_override,
             mem.display_name AS member_display_name
      FROM cycle_schedules cs
      INNER JOIN memberships m ON m.id = cs.subject_id
      INNER JOIN cars c ON c.id = m.car_id
      INNER JOIN subscriptions s ON s.id = c.subscription_id
      INNER JOIN members mem ON mem.id = m.member_id
      WHERE cs.subject_type = 'membership'
        AND cs.status = 'active'
        AND (m.status = 'active' OR (m.status = 'ended' AND m.leave_effective_date IS NOT NULL))
        AND s.status = 'active'
        ${params.membershipId ? "AND m.id = ?" : ""}
    `;
    const mshipRows = await (params.membershipId
      ? params.db.prepare(mshipQuery).bind(params.membershipId)
      : params.db.prepare(mshipQuery)
    ).all<MemberScheduleJoinRow>();

    for (const row of mshipRows.results) {
      const localToday =
        params.asOfDate ?? getLocalDateInTimezone(row.sched_timezone_snapshot);
      const shouldEndLeaveNow =
        row.leave_effective_date !== null && row.leave_effective_date <= localToday;

      const offsets = resolveInheritedOffsets({
        overrides: [
          {
            leadDays: row.mship_lead_days_override,
            dueOffsetDays: row.mship_due_offset_days_override,
          },
          {
            leadDays: row.car_lead_days_override,
            dueOffsetDays: row.car_due_offset_days_override,
          },
          {
            leadDays: row.sub_lead_days_override,
            dueOffsetDays: row.sub_due_offset_days_override,
          },
        ],
        systemLeadDays: prefs.defaultLeadDays,
        systemDueOffsetDays: prefs.defaultDueOffsetDays,
      });
      if (!offsets.ok) continue;

      const periods = planDueRecurringPeriods({
        anchorDate: row.sched_anchor_date,
        unit: row.sched_unit,
        interval: row.sched_interval,
        startIndex: row.sched_next_index,
        leadDays: offsets.leadDays,
        dueOffsetDays: offsets.dueOffsetDays,
        localToday,
        stopBeforeDate: row.leave_effective_date,
        maxPeriods,
      });

      if (periods.length === 0 && !shouldEndLeaveNow) {
        continue;
      }

      const effectiveAmount =
        row.price_minor_override ?? row.car_default_amount_minor;
      const effectiveCurrency = row.currency_override ?? row.car_currency_code;
      const notifyTime =
        row.car_notify_time_override ?? prefs.defaultDailyNotifyTime;
      const guardId = crypto.randomUUID();
      const batchStatements: D1PreparedStatement[] = [
        params.db
          .prepare(
            `INSERT INTO _d1_guards (id, must_be_one)
             SELECT ?, CASE WHEN (SELECT version FROM cycle_schedules WHERE id = ?) = ? THEN 1 ELSE 0 END`,
          )
          .bind(guardId, row.sched_id, row.sched_version),
      ];

      for (const period of periods) {
        const isZero = effectiveAmount === 0;
        const compatibilityKey = `${row.car_id}:${period.startDate}:${effectiveCurrency}:${period.dueDate}:${notifyTime}:${row.sched_timezone_snapshot}`;
        batchStatements.push(
          params.db
            .prepare(
              `INSERT INTO bill_batches (
                 id, car_id, start_date, currency_code, due_date, lead_days_snapshot,
                 due_offset_days_snapshot, timezone_snapshot, notify_time_snapshot,
                 compatibility_key, status, version, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 1, ?, ?)
               ON CONFLICT(compatibility_key) DO NOTHING`,
            )
            .bind(
              `batch_${crypto.randomUUID().slice(0, 8)}`,
              row.car_id,
              period.startDate,
              effectiveCurrency,
              period.dueDate,
              offsets.leadDays,
              offsets.dueOffsetDays,
              row.sched_timezone_snapshot,
              notifyTime,
              compatibilityKey,
              nowIso,
              nowIso,
            ),
          params.db
            .prepare(
              `INSERT INTO bills (
                 id, direction, subject_type, subject_id, car_id, batch_id,
                 occurrence_key, title_snapshot, subject_name_snapshot, currency_code,
                 original_amount_minor, final_amount_minor, net_settled_minor, remaining_minor,
                 service_start_date, service_end_date, issue_date, due_date,
                 timezone_snapshot, status, leave_conflict, version, created_at, updated_at
               ) VALUES (
                 ?, 'receivable', 'membership', ?, ?,
                 (SELECT id FROM bill_batches WHERE compatibility_key = ? LIMIT 1),
                 ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?
               )`,
            )
            .bind(
              `bill_${crypto.randomUUID().slice(0, 8)}`,
              row.mship_id,
              row.car_id,
              compatibilityKey,
              period.occurrenceKey,
              `${row.car_title} · ${period.startDate} ~ ${period.endDate}`,
              row.member_display_name,
              effectiveCurrency,
              effectiveAmount,
              effectiveAmount,
              isZero ? 0 : effectiveAmount,
              period.startDate,
              period.endDate,
              period.issueDate,
              period.dueDate,
              row.sched_timezone_snapshot,
              isZero ? "settled" : "pending",
              nowIso,
              nowIso,
            ),
        );
      }

      const lastPeriod = periods[periods.length - 1];
      batchStatements.push(
        params.db
          .prepare(
            `UPDATE cycle_schedules
             SET next_index = ?,
                 last_issued_start_date = COALESCE(?, last_issued_start_date),
                 status = ?,
                 version = version + 1,
                 updated_at = ?
             WHERE id = ?`,
          )
          .bind(
            lastPeriod ? lastPeriod.index + 1 : row.sched_next_index,
            lastPeriod ? lastPeriod.startDate : null,
            shouldEndLeaveNow && periods.length < maxPeriods ? "ended" : "active",
            nowIso,
            row.sched_id,
          ),
      );

      if (shouldEndLeaveNow && row.mship_status === "active") {
        batchStatements.push(
          params.db
            .prepare(
              `UPDATE memberships
               SET status = 'ended', version = version + 1, updated_at = ?
               WHERE id = ? AND status = 'active'`,
            )
            .bind(nowIso, row.mship_id),
          params.db
            .prepare(`UPDATE cars SET version = version + 1, updated_at = ? WHERE id = ?`)
            .bind(nowIso, row.car_id),
        );
      }

      batchStatements.push(
        params.db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(guardId),
        prepareAuditStatement(params.db, {
          actor: "system",
          action: "bill.issue.membership_recurring",
          entityType: "membership",
          entityId: row.mship_id,
          summary: `成员 ${row.member_display_name} 生成应收 ${periods.length} 期${shouldEndLeaveNow ? " 并完成到期下车" : ""}`,
          requestId: params.requestId,
          createdAt: nowIso,
        }),
      );

      try {
        await params.db.batch(batchStatements);
        generatedReceivableCount += periods.length;
        if (shouldEndLeaveNow && row.mship_status === "active") {
          endedScheduledLeavesCount += 1;
        }
      } catch (err) {
        if (!(err instanceof Error) || !/constraint|unique|check/i.test(err.message)) throw err;
        const latest = await params.db.prepare("SELECT version FROM cycle_schedules WHERE id = ?").bind(row.sched_id).first<{version: number}>();
        if (latest?.version === row.sched_version) throw err;
      }
    }
  }

  return {
    generatedPayableCount,
    generatedReceivableCount,
    endedScheduledLeavesCount,
  };
}

/**
 * Manually advance-issue the next unissued recurring period for a subscription (D53, AC-05).
 * Idempotent: uses the exact same occurrence_key (`cycle:startDate`) and schedule next_index.
 */
export async function manualAdvanceIssueSubscription(params: {
  db: D1Database;
  subscriptionId: string;
  requestId: string;
}): Promise<
  | { ok: true; startDate: string }
  | { ok: false; code: "NOT_FOUND" | "UNPROCESSABLE_ENTITY" | "CONFLICT"; message: string }
> {
  const row = await params.db
    .prepare(
      `SELECT cs.id AS sched_id, cs.anchor_date AS sched_anchor_date,
              cs.cycle_unit AS sched_unit, cs.cycle_interval AS sched_interval,
              cs.next_index AS sched_next_index, cs.last_issued_start_date AS sched_last_issued_start_date,
              cs.timezone_snapshot AS sched_timezone_snapshot, cs.version AS sched_version,
              s.id AS sub_id, s.name AS sub_name, s.billing_mode, s.amount_minor,
              s.currency_code, s.status AS sub_status,
              s.lead_days_override, s.due_offset_days_override
       FROM cycle_schedules cs
       INNER JOIN subscriptions s ON s.id = cs.subject_id
       WHERE cs.subject_type = 'subscription' AND cs.subject_id = ?
       LIMIT 1`,
    )
    .bind(params.subscriptionId)
    .first<SubScheduleJoinRow>();

  if (!row) return { ok: false, code: "NOT_FOUND", message: "订阅或周期计划不存在。" };
  if (row.sub_status !== "active") {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "仅运行中的订阅支持提前出账。" };
  }
  if (row.billing_mode !== "recurring") {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "仅周期计费订阅支持提前出账。" };
  }

  const prefs = await readPreferences(params.db);
  const offsets = resolveInheritedOffsets({
    overrides: [
      { leadDays: row.lead_days_override, dueOffsetDays: row.due_offset_days_override },
    ],
    systemLeadDays: prefs.defaultLeadDays,
    systemDueOffsetDays: prefs.defaultDueOffsetDays,
  });
  if (!offsets.ok) {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: offsets.message };
  }

  const period = computeCyclePeriod({
    anchorDate: row.sched_anchor_date,
    unit: row.sched_unit,
    interval: row.sched_interval,
    index: row.sched_next_index,
    leadDays: offsets.leadDays,
    dueOffsetDays: offsets.dueOffsetDays,
  });

  const isZero = row.amount_minor === 0;
  const nowIso = new Date().toISOString();
  const guardId = crypto.randomUUID();

  try {
    await params.db.batch([
      params.db
        .prepare(
          `INSERT INTO _d1_guards (id, must_be_one)
           SELECT ?, CASE WHEN (SELECT version FROM cycle_schedules WHERE id = ?) = ? THEN 1 ELSE 0 END`,
        )
        .bind(guardId, row.sched_id, row.sched_version),
      params.db
        .prepare(
          `INSERT INTO bills (
             id, direction, subject_type, subject_id, car_id, batch_id,
             occurrence_key, title_snapshot, subject_name_snapshot, currency_code,
             original_amount_minor, final_amount_minor, net_settled_minor, remaining_minor,
             service_start_date, service_end_date, issue_date, due_date,
             timezone_snapshot, status, leave_conflict, version, created_at, updated_at
           ) VALUES (
             ?, 'payable', 'subscription', ?, NULL, NULL,
             ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?
           )`,
        )
        .bind(
          `bill_${crypto.randomUUID().slice(0, 8)}`,
          row.sub_id,
          period.occurrenceKey,
          `${row.sub_name} · ${period.startDate} ~ ${period.endDate}`,
          row.sub_name,
          row.currency_code,
          row.amount_minor,
          row.amount_minor,
          isZero ? 0 : row.amount_minor,
          period.startDate,
          period.endDate,
          period.issueDate,
          period.dueDate,
          row.sched_timezone_snapshot,
          isZero ? "settled" : "pending",
          nowIso,
          nowIso,
        ),
      params.db
        .prepare(
          `UPDATE cycle_schedules
           SET next_index = ?, last_issued_start_date = ?, version = version + 1, updated_at = ?
           WHERE id = ?`,
        )
        .bind(period.index + 1, period.startDate, nowIso, row.sched_id),
      params.db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(guardId),
      prepareAuditStatement(params.db, {
        actor: "owner",
        action: "bill.issue.manual_advance",
        entityType: "subscription",
        entityId: row.sub_id,
        summary: `手动提前出账：${row.sub_name} (${period.startDate})`,
        requestId: params.requestId,
        createdAt: nowIso,
      }),
    ]);
  } catch (err) {
    const msg = err instanceof Error ? err.message.toLowerCase() : "";
    if (msg.includes("unique") || msg.includes("check") || msg.includes("constraint")) {
      return { ok: false, code: "CONFLICT", message: "该期账单已出账或发生并发冲突。" };
    }
    throw err;
  }

  return { ok: true, startDate: period.startDate };
}

interface BillRow {
  id: string;
  direction: "payable" | "receivable";
  subject_type: "subscription" | "membership";
  subject_id: string;
  car_id: string | null;
  batch_id: string | null;
  occurrence_key: string;
  title_snapshot: string;
  subject_name_snapshot: string;
  currency_code: string;
  original_amount_minor: number;
  adjustment_minor: number;
  final_amount_minor: number;
  net_settled_minor: number;
  remaining_minor: number;
  service_start_date: string;
  service_end_date: string | null;
  issue_date: string;
  due_date: string;
  timezone_snapshot: string;
  status: "pending" | "settled" | "voided";
  leave_conflict: number;
  void_reason: string | null;
  has_pending_claim: number;
  version: number;
  created_at: string;
}

export function mapBillRow(r: BillRow, nowInstant: Date = new Date()): BillItem {
  const localToday = getLocalDateInTimezone(r.timezone_snapshot, nowInstant);
  const displayStatus: BillItem["displayStatus"] =
    r.status === "voided"
      ? "voided"
      : r.status === "settled"
        ? "settled"
        : r.net_settled_minor > 0
          ? "partial"
          : "pending";
  return {
    id: r.id,
    direction: r.direction,
    subjectType: r.subject_type,
    subjectId: r.subject_id,
    carId: r.car_id,
    batchId: r.batch_id,
    occurrenceKey: r.occurrence_key,
    titleSnapshot: r.title_snapshot,
    subjectNameSnapshot: r.subject_name_snapshot,
    currencyCode: r.currency_code,
    originalAmountMinor: r.original_amount_minor,
    adjustmentMinor: r.adjustment_minor ?? 0,
    finalAmountMinor: r.final_amount_minor,
    netSettledMinor: r.net_settled_minor,
    remainingMinor: r.remaining_minor,
    serviceStartDate: r.service_start_date,
    serviceEndDate: r.service_end_date,
    issueDate: r.issue_date,
    dueDate: r.due_date,
    timezoneSnapshot: r.timezone_snapshot,
    status: r.status,
    displayStatus,
    hasPendingClaim: r.has_pending_claim === 1,
    isOverdue: isBillOverdue(r.due_date, r.status, localToday),
    leaveConflict: r.leave_conflict === 1,
    voidReason: r.void_reason ?? null,
    version: r.version,
    createdAt: r.created_at,
  };
}

export async function listBills(
  db: D1Database,
  filters: {
    direction?: "payable" | "receivable";
    carId?: string;
    subjectId?: string;
    asOfInstant?: Date;
    limit?: number;
    offset?: number;
    sort?: "priority" | "service_desc" | "due_asc";
    status?: "pending" | "settled" | "voided";
    includeVoided?: boolean;
    businessType?: "personal_or_host" | "shared_participant";
  } = {},
): Promise<BillItem[]> {
  const clauses: string[] = [];
  const binds: unknown[] = [];

  if (filters.direction) {
    clauses.push("b.direction = ?");
    binds.push(filters.direction);
  }
  if (filters.carId) {
    clauses.push("b.car_id = ?");
    binds.push(filters.carId);
  }
  if (filters.subjectId) {
    clauses.push("b.subject_id = ?");
    binds.push(filters.subjectId);
  }

  if (filters.status) { clauses.push("b.status = ?"); binds.push(filters.status); }
  else if (filters.includeVoided === false) clauses.push("b.status <> 'voided'");
  if (filters.businessType) {
    clauses.push(`b.direction = 'payable' AND ${filters.businessType === "shared_participant" ? "" : "NOT "}EXISTS
      (SELECT 1 FROM subscriptions s WHERE s.id = b.subject_id AND s.business_type = 'shared_participant')`);
  }
  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const limit = Math.min(Math.max(filters.limit ?? 100, 1), 200);
  binds.push(limit, Math.max(0, filters.offset ?? 0));

  const order = filters.sort === "service_desc" ? "b.service_start_date DESC, b.created_at DESC, b.id"
    : filters.sort === "due_asc" ? "b.due_date ASC, b.created_at DESC, b.id"
    : "CASE b.status WHEN 'pending' THEN 0 WHEN 'settled' THEN 1 ELSE 2 END, CASE WHEN b.status = 'pending' THEN b.due_date END ASC, b.service_start_date DESC, b.created_at DESC, b.id";
  const rows = await db
    .prepare(
      `SELECT b.*,
              EXISTS(SELECT 1 FROM payment_claims pc WHERE pc.bill_id = b.id AND pc.status = 'pending') AS has_pending_claim
       FROM bills b
       ${whereSql}
       ORDER BY ${order}
       LIMIT ? OFFSET ?`,
    )
    .bind(...binds)
    .all<BillRow>();

  return rows.results.map((r) => mapBillRow(r, filters.asOfInstant));
}

export async function listBillBatches(
  db: D1Database,
  carId?: string,
  offset = 0,
): Promise<BillBatchItem[]> {
  const batchSql = `
    SELECT b.*, c.title AS car_title
    FROM bill_batches b
    INNER JOIN cars c ON c.id = b.car_id
    ${carId ? "WHERE b.car_id = ?" : ""}
    ORDER BY
      CASE b.status WHEN 'open' THEN 0 ELSE 1 END ASC,
      b.start_date DESC,
      b.created_at DESC, b.id
    LIMIT 100 OFFSET ?
  `;
  const batchRows = await (carId
    ? db.prepare(batchSql).bind(carId, offset)
    : db.prepare(batchSql).bind(offset)
  ).all<{
    id: string;
    car_id: string;
    car_title: string;
    start_date: string;
    currency_code: string;
    due_date: string;
    lead_days_snapshot: number;
    due_offset_days_snapshot: number;
    timezone_snapshot: string;
    notify_time_snapshot: string;
    compatibility_key: string;
    status: "open" | "settled" | "voided";
  }>();

  if (batchRows.results.length === 0) {
    return [];
  }

  const ids = batchRows.results.map(b => b.id);
  const allRows = await db.prepare(`SELECT b.*, EXISTS(SELECT 1 FROM payment_claims pc WHERE pc.bill_id = b.id AND pc.status = 'pending') AS has_pending_claim
    FROM bills b WHERE b.batch_id IN (${ids.map(() => "?").join(",")})`).bind(...ids).all<BillRow>();
  const allBills = allRows.results.map(row => mapBillRow(row));
  const billsByBatch = new Map<string, BillItem[]>();
  for (const bill of allBills) {
    if (!bill.batchId) continue;
    const arr = billsByBatch.get(bill.batchId) ?? [];
    arr.push(bill);
    billsByBatch.set(bill.batchId, arr);
  }

  return batchRows.results.map((b) => {
    const bills = billsByBatch.get(b.id) ?? [];
    let totalOriginalMinor = 0;
    let totalFinalMinor = 0;
    let totalRemainingMinor = 0;
    for (const bill of bills) {
      totalOriginalMinor += bill.originalAmountMinor;
      totalFinalMinor += bill.finalAmountMinor;
      totalRemainingMinor += bill.remainingMinor;
    }

    return {
      id: b.id,
      carId: b.car_id,
      carTitle: b.car_title,
      startDate: b.start_date,
      currencyCode: b.currency_code,
      dueDate: b.due_date,
      leadDaysSnapshot: b.lead_days_snapshot,
      dueOffsetDaysSnapshot: b.due_offset_days_snapshot,
      timezoneSnapshot: b.timezone_snapshot,
      notifyTimeSnapshot: b.notify_time_snapshot,
      compatibilityKey: b.compatibility_key,
      status: b.status,
      totalOriginalMinor,
      totalFinalMinor,
      totalRemainingMinor,
      billCount: bills.length,
      bills,
    };
  });
}
