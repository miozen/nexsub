import {
  computeCyclePeriod,
  computeInitialScheduleIndex,
  computeOccurrenceStart,
  getLocalDateInTimezone,
  isValidIsoDate,
  type CycleUnit,
} from "../../domain/cycles/calendar";
import {
  isValidCycleUnit,
  isValidJoinChargeMode,
  resolveInheritedOffsets,
  validateCarCapacity,
  validateMinorAmount,
} from "../../domain/subscriptions/rules";
import { isValidTimeHHMM } from "../../domain/system/preferences";
import type {
  CarItem,
  CycleScheduleItem,
  JoinChargeMode,
  MembershipItem,
  MembershipStatus,
  SubscriptionStatus,
  TrustModePreference,
} from "../../shared/api";
import { prepareAuditStatement } from "./audit";
import { readPreferences } from "./settings";
import {
  prepareBatchStatusSyncStatement,
  prepareOutboxStatement,
} from "./settlements";

interface CarRow {
  id: string;
  subscription_id: string;
  subscription_name: string;
  subscription_status: SubscriptionStatus;
  sub_lead_days_override: number | null;
  sub_due_offset_days_override: number | null;
  title: string;
  total_capacity: number;
  reserved_owner_seats: number;
  reserved_pending_seats: number;
  disabled_seats: number;
  default_amount_minor: number;
  currency_code: string;
  default_cycle_unit: CycleUnit;
  default_cycle_interval: number;
  default_anchor_date: string | null;
  trust_mode_override: TrustModePreference | null;
  lead_days_override: number | null;
  due_offset_days_override: number | null;
  notify_time_override: string | null;
  notes: string;
  version: number;
  created_at: string;
  updated_at: string;
  occupied_seats: number;
}

interface MembershipRow {
  id: string;
  car_id: string;
  car_title: string;
  car_default_amount_minor: number;
  car_currency_code: string;
  car_lead_days_override: number | null;
  car_due_offset_days_override: number | null;
  sub_lead_days_override: number | null;
  sub_due_offset_days_override: number | null;
  member_id: string;
  member_display_name: string;
  has_tg_identity: number;
  platform_account: string;
  private_note: string;
  start_date: string;
  end_date: string | null;
  status: MembershipStatus;
  join_charge_mode: JoinChargeMode;
  join_custom_amount_minor: number | null;
  price_minor_override: number | null;
  currency_override: string | null;
  lead_days_override: number | null;
  due_offset_days_override: number | null;
  leave_effective_date: string | null;
  platform_removal_pending: number;
  platform_removed_at: string | null;
  platform_removed_note: string;
  version: number;
  created_at: string;
  updated_at: string;
  sched_id: string | null;
  sched_anchor_date: string | null;
  sched_unit: CycleUnit | null;
  sched_interval: number | null;
  sched_next_index: number | null;
  sched_last_issued_start_date: string | null;
  sched_status: "active" | "paused" | "ended" | null;
  sched_timezone_snapshot: string | null;
}

export async function listCars(db: D1Database): Promise<CarItem[]> {
  const prefs = await readPreferences(db);
  const localToday = getLocalDateInTimezone(prefs.timezone);
  const rows = await db
    .prepare(
      `SELECT c.*,
              s.name AS subscription_name,
              s.status AS subscription_status,
              s.lead_days_override AS sub_lead_days_override,
              s.due_offset_days_override AS sub_due_offset_days_override,
              (SELECT COUNT(*) FROM memberships m WHERE m.car_id = c.id AND m.status IN ('active', 'paused')) AS occupied_seats
       FROM cars c
       INNER JOIN subscriptions s ON s.id = c.subscription_id
       ORDER BY c.title ASC`,
    )
    .all<CarRow>();

  return rows.results.map((r) => {
    const cap = validateCarCapacity(
      {
        totalCapacity: r.total_capacity,
        reservedOwnerSeats: r.reserved_owner_seats,
        reservedPendingSeats: r.reserved_pending_seats,
        disabledSeats: r.disabled_seats,
      },
      r.occupied_seats,
    );
    const offsets = resolveInheritedOffsets({
      overrides: [
        { leadDays: r.lead_days_override, dueOffsetDays: r.due_offset_days_override },
        { leadDays: r.sub_lead_days_override, dueOffsetDays: r.sub_due_offset_days_override },
      ],
      systemLeadDays: prefs.defaultLeadDays,
      systemDueOffsetDays: prefs.defaultDueOffsetDays,
    });

    return {
      id: r.id,
      subscriptionId: r.subscription_id,
      subscriptionName: r.subscription_name,
      subscriptionStatus: r.subscription_status,
      title: r.title,
      seats: cap.ok
        ? cap.summary
        : {
            totalCapacity: r.total_capacity,
            reservedOwnerSeats: r.reserved_owner_seats,
            reservedPendingSeats: r.reserved_pending_seats,
            disabledSeats: r.disabled_seats,
            externalTotalCapacity: Math.max(
              0,
              r.total_capacity - r.reserved_owner_seats - r.disabled_seats,
            ),
            occupiedSeats: r.occupied_seats,
            availableSeats: 0,
          },
      defaultAmountMinor: r.default_amount_minor,
      currencyCode: r.currency_code,
      defaultCycleUnit: r.default_cycle_unit ?? "month",
      defaultCycleInterval: Number(r.default_cycle_interval ?? 1),
      defaultAnchorDate: r.default_anchor_date ?? null,
      defaultNextBillDate: r.default_anchor_date
        ? computeInitialScheduleIndex({
            anchorDate: r.default_anchor_date,
            unit: r.default_cycle_unit ?? "month",
            interval: Number(r.default_cycle_interval ?? 1),
            referenceToday: localToday,
            advancePastPeriods: true,
          }).nextStartDate
        : null,
      trustModeOverride: r.trust_mode_override,
      effectiveTrustMode: r.trust_mode_override ?? prefs.defaultTrustMode,
      leadDaysOverride: r.lead_days_override,
      dueOffsetDaysOverride: r.due_offset_days_override,
      effectiveLeadDays: offsets.ok ? offsets.leadDays : prefs.defaultLeadDays,
      effectiveDueOffsetDays: offsets.ok
        ? offsets.dueOffsetDays
        : prefs.defaultDueOffsetDays,
      notifyTimeOverride: r.notify_time_override,
      notes: r.notes,
      version: r.version,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  });
}

export async function listMemberships(
  db: D1Database,
  carId?: string,
): Promise<MembershipItem[]> {
  const prefs = await readPreferences(db);
  const query = `
    SELECT m.*,
           c.title AS car_title,
           c.default_amount_minor AS car_default_amount_minor,
           c.currency_code AS car_currency_code,
           c.lead_days_override AS car_lead_days_override,
           c.due_offset_days_override AS car_due_offset_days_override,
           s.lead_days_override AS sub_lead_days_override,
           s.due_offset_days_override AS sub_due_offset_days_override,
           mem.display_name AS member_display_name,
           EXISTS(SELECT 1 FROM tg_identities t WHERE t.member_id = mem.id) AS has_tg_identity,
           cs.id AS sched_id,
           cs.anchor_date AS sched_anchor_date,
           cs.cycle_unit AS sched_unit,
           cs.cycle_interval AS sched_interval,
           cs.next_index AS sched_next_index,
           cs.last_issued_start_date AS sched_last_issued_start_date,
           cs.status AS sched_status,
           cs.timezone_snapshot AS sched_timezone_snapshot
    FROM memberships m
    INNER JOIN cars c ON c.id = m.car_id
    INNER JOIN subscriptions s ON s.id = c.subscription_id
    INNER JOIN members mem ON mem.id = m.member_id
    LEFT JOIN cycle_schedules cs ON cs.subject_type = 'membership' AND cs.subject_id = m.id
    ${carId ? "WHERE m.car_id = ?" : ""}
    ORDER BY CASE m.status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END, m.start_date DESC
  `;

  const stmt = carId ? db.prepare(query).bind(carId) : db.prepare(query);
  const rows = await stmt.all<MembershipRow>();

  return rows.results.map((r) => {
    const offsets = resolveInheritedOffsets({
      overrides: [
        { leadDays: r.lead_days_override, dueOffsetDays: r.due_offset_days_override },
        { leadDays: r.car_lead_days_override, dueOffsetDays: r.car_due_offset_days_override },
        { leadDays: r.sub_lead_days_override, dueOffsetDays: r.sub_due_offset_days_override },
      ],
      systemLeadDays: prefs.defaultLeadDays,
      systemDueOffsetDays: prefs.defaultDueOffsetDays,
    });

    let schedule: CycleScheduleItem | null = null;
    if (
      r.sched_id &&
      r.sched_anchor_date &&
      r.sched_unit &&
      r.sched_interval !== null &&
      r.sched_next_index !== null &&
      r.sched_status &&
      r.sched_timezone_snapshot
    ) {
      schedule = {
        id: r.sched_id,
        subjectType: "membership",
        subjectId: r.id,
        anchorDate: r.sched_anchor_date,
        cycleUnit: r.sched_unit,
        cycleInterval: r.sched_interval,
        nextIndex: r.sched_next_index,
        lastIssuedStartDate: r.sched_last_issued_start_date,
        nextStartDate:
          r.sched_status === "active"
            ? computeOccurrenceStart(
                r.sched_anchor_date,
                r.sched_unit,
                r.sched_interval,
                r.sched_next_index,
              )
            : null,
        status: r.sched_status,
        timezoneSnapshot: r.sched_timezone_snapshot,
      };
    }

    return {
      id: r.id,
      carId: r.car_id,
      carTitle: r.car_title,
      memberId: r.member_id,
      memberDisplayName: r.member_display_name,
      hasTgIdentity: r.has_tg_identity === 1,
      platformAccount: r.platform_account,
      privateNote: r.private_note,
      startDate: r.start_date,
      endDate: r.end_date,
      status: r.status,
      joinChargeMode: r.join_charge_mode,
      joinCustomAmountMinor: r.join_custom_amount_minor,
      priceMinorOverride: r.price_minor_override,
      currencyOverride: r.currency_override,
      effectiveAmountMinor: r.price_minor_override ?? r.car_default_amount_minor,
      effectiveCurrencyCode: r.currency_override ?? r.car_currency_code,
      leadDaysOverride: r.lead_days_override,
      dueOffsetDaysOverride: r.due_offset_days_override,
      effectiveLeadDays: offsets.ok ? offsets.leadDays : prefs.defaultLeadDays,
      effectiveDueOffsetDays: offsets.ok
        ? offsets.dueOffsetDays
        : prefs.defaultDueOffsetDays,
      leaveEffectiveDate: r.leave_effective_date,
      platformRemovalPending: r.platform_removal_pending === 1,
      platformRemovedAt: r.platform_removed_at,
      platformRemovedNote: r.platform_removed_note,
      schedule,
      version: r.version,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  });
}

export async function createCar(params: {
  db: D1Database;
  subscriptionId: string;
  title: string;
  totalCapacity: number;
  reservedOwnerSeats: number;
  reservedPendingSeats: number;
  disabledSeats: number;
  defaultAmountMinor: number;
  currencyCode: string;
  defaultCycleUnit?: string;
  defaultCycleInterval?: number;
  defaultAnchorDate?: string | null;
  trustModeOverride?: TrustModePreference | null;
  leadDaysOverride?: number | null;
  dueOffsetDaysOverride?: number | null;
  notifyTimeOverride?: string | null;
  notes?: string;
  requestId: string;
}): Promise<
  | { ok: true; carId: string }
  | {
      ok: false;
      code: "BAD_INPUT" | "NOT_FOUND" | "CONFLICT" | "UNPROCESSABLE_ENTITY";
      message: string;
    }
> {
  const title = params.title.trim();
  if (title.length < 1 || title.length > 80) {
    return { ok: false, code: "BAD_INPUT", message: "合租车名称长度须为 1–80 个字符。" };
  }

  const sub = await params.db
    .prepare(
      `SELECT id, business_type, status, lead_days_override, due_offset_days_override
       FROM subscriptions WHERE id = ? LIMIT 1`,
    )
    .bind(params.subscriptionId)
    .first<{
      id: string;
      business_type: string;
      status: string;
      lead_days_override: number | null;
      due_offset_days_override: number | null;
    }>();

  if (!sub) {
    return { ok: false, code: "NOT_FOUND", message: "关联订阅不存在。" };
  }
  if (sub.status === "archived") {
    return {
      ok: false,
      code: "UNPROCESSABLE_ENTITY",
      message: "已归档订阅不可创建合租车。",
    };
  }
  if (!validateMinorAmount(params.defaultAmountMinor)) {
    return { ok: false, code: "BAD_INPUT", message: "车级默认金额不合法。" };
  }

  const defaultCycleUnit = params.defaultCycleUnit ?? "month";
  if (!isValidCycleUnit(defaultCycleUnit)) {
    return { ok: false, code: "BAD_INPUT", message: "无效的周期单位。" };
  }
  const defaultCycleInterval = params.defaultCycleInterval ?? 1;
  if (!Number.isInteger(defaultCycleInterval) || defaultCycleInterval < 1 || defaultCycleInterval > 120) {
    return { ok: false, code: "BAD_INPUT", message: "续费间隔须为 1–120 的正整数。" };
  }
  const defaultAnchorDate = params.defaultAnchorDate?.trim() || null;
  if (defaultAnchorDate !== null && !isValidIsoDate(defaultAnchorDate)) {
    return { ok: false, code: "BAD_INPUT", message: "合租车账单日期必须为 yyyy-MM-dd。" };
  }

  const capCheck = validateCarCapacity(
    {
      totalCapacity: params.totalCapacity,
      reservedOwnerSeats: params.reservedOwnerSeats,
      reservedPendingSeats: params.reservedPendingSeats,
      disabledSeats: params.disabledSeats,
    },
    0,
  );
  if (!capCheck.ok) {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: capCheck.message };
  }

  const currencyCode = params.currencyCode.trim().toUpperCase();
  const curRow = await params.db
    .prepare(`SELECT code FROM reference_currencies WHERE code = ? LIMIT 1`)
    .bind(currencyCode)
    .first<{ code: string }>();
  if (!curRow) {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: `币种 ${currencyCode} 不存在。` };
  }

  const notifyTime = params.notifyTimeOverride?.trim() || null;
  if (notifyTime && !isValidTimeHHMM(notifyTime)) {
    return { ok: false, code: "BAD_INPUT", message: "通知时间必须为 HH:MM。" };
  }

  const prefs = await readPreferences(params.db);
  const offsetCheck = resolveInheritedOffsets({
    overrides: [
      {
        leadDays: params.leadDaysOverride ?? null,
        dueOffsetDays: params.dueOffsetDaysOverride ?? null,
      },
      {
        leadDays: sub.lead_days_override,
        dueOffsetDays: sub.due_offset_days_override,
      },
    ],
    systemLeadDays: prefs.defaultLeadDays,
    systemDueOffsetDays: prefs.defaultDueOffsetDays,
  });
  if (!offsetCheck.ok) {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: offsetCheck.message };
  }

  const carId = `car_${crypto.randomUUID().slice(0, 8)}`;
  const nowIso = new Date().toISOString();

  const batchStatements: D1PreparedStatement[] = [
    params.db
      .prepare(
        `INSERT INTO cars (
           id, subscription_id, title, total_capacity, reserved_owner_seats,
           reserved_pending_seats, disabled_seats, default_amount_minor, currency_code,
           default_cycle_unit, default_cycle_interval, default_anchor_date,
           trust_mode_override, lead_days_override, due_offset_days_override,
           notify_time_override, notes, version, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .bind(
        carId,
        params.subscriptionId,
        title,
        params.totalCapacity,
        params.reservedOwnerSeats,
        params.reservedPendingSeats,
        params.disabledSeats,
        params.defaultAmountMinor,
        currencyCode,
        defaultCycleUnit,
        defaultCycleInterval,
        defaultAnchorDate,
        params.trustModeOverride ?? null,
        params.leadDaysOverride ?? null,
        params.dueOffsetDaysOverride ?? null,
        notifyTime,
        (params.notes ?? "").trim().slice(0, 400),
        nowIso,
        nowIso,
      ),
  ];
  if (sub.business_type !== "shared_host") {
    batchStatements.push(
      params.db
        .prepare(
          `UPDATE subscriptions
           SET business_type = 'shared_host', version = version + 1, updated_at = ?
           WHERE id = ?`,
        )
        .bind(nowIso, params.subscriptionId),
    );
  }
  batchStatements.push(
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "car.create",
      entityType: "car",
      entityId: carId,
      summary: `创建合租车：${title}（总席位 ${params.totalCapacity}）`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  );

  try {
    await params.db.batch(batchStatements);
  } catch (err) {
    const msg = err instanceof Error ? err.message.toLowerCase() : "";
    if (msg.includes("unique")) {
      return { ok: false, code: "CONFLICT", message: "该订阅已绑定合租车，每订阅至多一辆车。" };
    }
    throw err;
  }

  return { ok: true, carId };
}

export async function updateCar(params: {
  db: D1Database;
  id: string;
  expectedVersion: number;
  title?: string;
  totalCapacity?: number;
  reservedOwnerSeats?: number;
  reservedPendingSeats?: number;
  disabledSeats?: number;
  defaultAmountMinor?: number;
  currencyCode?: string;
  defaultCycleUnit?: string;
  defaultCycleInterval?: number;
  defaultAnchorDate?: string | null;
  trustModeOverride?: TrustModePreference | null;
  leadDaysOverride?: number | null;
  dueOffsetDaysOverride?: number | null;
  notifyTimeOverride?: string | null;
  notes?: string;
  requestId: string;
}): Promise<
  | { ok: true }
  | {
      ok: false;
      code: "BAD_INPUT" | "NOT_FOUND" | "CONFLICT" | "UNPROCESSABLE_ENTITY";
      message: string;
    }
> {
  const existing = await params.db
    .prepare(
      `SELECT c.*,
              s.lead_days_override AS sub_lead_days_override,
              s.due_offset_days_override AS sub_due_offset_days_override,
              (SELECT COUNT(*) FROM memberships m WHERE m.car_id = c.id AND m.status IN ('active', 'paused')) AS occupied_seats
       FROM cars c
       INNER JOIN subscriptions s ON s.id = c.subscription_id
       WHERE c.id = ? LIMIT 1`,
    )
    .bind(params.id)
    .first<CarRow>();

  if (!existing) return { ok: false, code: "NOT_FOUND", message: "合租车不存在。" };
  if (existing.version !== params.expectedVersion) {
    return { ok: false, code: "CONFLICT", message: "合租车版本冲突，请刷新重试。" };
  }

  const title = params.title !== undefined ? params.title.trim() : existing.title;
  if (title.length < 1 || title.length > 80) {
    return { ok: false, code: "BAD_INPUT", message: "合租车名称长度须为 1–80 个字符。" };
  }

  const totalCapacity = params.totalCapacity ?? existing.total_capacity;
  const reservedOwnerSeats = params.reservedOwnerSeats ?? existing.reserved_owner_seats;
  const reservedPendingSeats = params.reservedPendingSeats ?? existing.reserved_pending_seats;
  const disabledSeats = params.disabledSeats ?? existing.disabled_seats;

  const capCheck = validateCarCapacity(
    { totalCapacity, reservedOwnerSeats, reservedPendingSeats, disabledSeats },
    existing.occupied_seats,
  );
  if (!capCheck.ok) {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: capCheck.message };
  }

  const defaultAmountMinor = params.defaultAmountMinor ?? existing.default_amount_minor;
  if (!validateMinorAmount(defaultAmountMinor)) {
    return { ok: false, code: "BAD_INPUT", message: "车级默认金额不合法。" };
  }

  const defaultCycleUnit = params.defaultCycleUnit ?? existing.default_cycle_unit ?? "month";
  if (!isValidCycleUnit(defaultCycleUnit)) {
    return { ok: false, code: "BAD_INPUT", message: "无效的周期单位。" };
  }
  const defaultCycleInterval =
    params.defaultCycleInterval ?? existing.default_cycle_interval ?? 1;
  if (
    !Number.isInteger(defaultCycleInterval) ||
    defaultCycleInterval < 1 ||
    defaultCycleInterval > 120
  ) {
    return { ok: false, code: "BAD_INPUT", message: "续费间隔须为 1–120 的正整数。" };
  }
  const defaultAnchorDate =
    params.defaultAnchorDate !== undefined
      ? params.defaultAnchorDate?.trim() || null
      : existing.default_anchor_date;
  if (defaultAnchorDate !== null && !isValidIsoDate(defaultAnchorDate)) {
    return { ok: false, code: "BAD_INPUT", message: "合租车账单日期必须为 yyyy-MM-dd。" };
  }

  const leadDaysOverride =
    params.leadDaysOverride !== undefined
      ? params.leadDaysOverride
      : existing.lead_days_override;
  const dueOffsetDaysOverride =
    params.dueOffsetDaysOverride !== undefined
      ? params.dueOffsetDaysOverride
      : existing.due_offset_days_override;

  const prefs = await readPreferences(params.db);
  const offsetCheck = resolveInheritedOffsets({
    overrides: [
      { leadDays: leadDaysOverride, dueOffsetDays: dueOffsetDaysOverride },
      {
        leadDays: existing.sub_lead_days_override,
        dueOffsetDays: existing.sub_due_offset_days_override,
      },
    ],
    systemLeadDays: prefs.defaultLeadDays,
    systemDueOffsetDays: prefs.defaultDueOffsetDays,
  });
  if (!offsetCheck.ok) {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: offsetCheck.message };
  }

  const nowIso = new Date().toISOString();
  const guardId = crypto.randomUUID();
  try {
    await params.db.batch([
      params.db
        .prepare(
          `INSERT INTO _d1_guards (id, must_be_one)
           SELECT ?, CASE WHEN (SELECT version FROM cars WHERE id = ?) = ?
                           AND (SELECT COUNT(*) FROM memberships WHERE car_id = ? AND status IN ('active', 'paused')) <= (? - ? - ? - ?)
                      THEN 1 ELSE 0 END`,
        )
        .bind(
          guardId,
          params.id,
          params.expectedVersion,
          params.id,
          totalCapacity,
          reservedOwnerSeats,
          disabledSeats,
          reservedPendingSeats,
        ),
      params.db
        .prepare(
          `UPDATE cars
           SET title = ?, total_capacity = ?, reserved_owner_seats = ?,
               reserved_pending_seats = ?, disabled_seats = ?, default_amount_minor = ?,
               currency_code = ?, default_cycle_unit = ?, default_cycle_interval = ?,
               default_anchor_date = ?,
               trust_mode_override = ?, lead_days_override = ?,
               due_offset_days_override = ?, notify_time_override = ?, notes = ?,
               version = version + 1, updated_at = ?
           WHERE id = ? AND version = ?`,
        )
        .bind(
          title,
          totalCapacity,
          reservedOwnerSeats,
          reservedPendingSeats,
          disabledSeats,
          defaultAmountMinor,
          params.currencyCode?.trim().toUpperCase() ?? existing.currency_code,
          defaultCycleUnit,
          defaultCycleInterval,
          defaultAnchorDate,
          params.trustModeOverride !== undefined
            ? params.trustModeOverride
            : existing.trust_mode_override,
          leadDaysOverride,
          dueOffsetDaysOverride,
          params.notifyTimeOverride !== undefined
            ? params.notifyTimeOverride?.trim() || null
            : existing.notify_time_override,
          params.notes !== undefined ? params.notes.trim().slice(0, 400) : existing.notes,
          nowIso,
          params.id,
          params.expectedVersion,
        ),
      params.db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(guardId),
      prepareAuditStatement(params.db, {
        actor: "owner",
        action: "car.update",
        entityType: "car",
        entityId: params.id,
        summary: `更新合租车配置：${title}`,
        requestId: params.requestId,
        createdAt: nowIso,
      }),
    ]);
  } catch (err) {
    const msg = err instanceof Error ? err.message.toLowerCase() : "";
    if (msg.includes("check") || msg.includes("constraint")) {
      return { ok: false, code: "CONFLICT", message: "合租车更新并发冲突或容量不足，请刷新重试。" };
    }
    throw err;
  }

  return { ok: true };
}

/**
 * Permanently delete a car only when it has no memberships, bill batches, or bills.
 */
export async function deleteCar(params: {
  db: D1Database;
  id: string;
  expectedVersion: number;
  requestId: string;
}): Promise<
  | { ok: true }
  | { ok: false; code: "NOT_FOUND" | "CONFLICT" | "UNPROCESSABLE_ENTITY"; message: string }
> {
  const car = await params.db
    .prepare(`SELECT id, subscription_id, title, version FROM cars WHERE id = ? LIMIT 1`)
    .bind(params.id)
    .first<{ id: string; subscription_id: string; title: string; version: number }>();

  if (!car) return { ok: false, code: "NOT_FOUND", message: "合租车不存在。" };
  if (car.version !== params.expectedVersion) {
    return { ok: false, code: "CONFLICT", message: "合租车版本冲突，请刷新重试。" };
  }

  const [activeMshipCount, batchCount, billCount] = await Promise.all([
    params.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM memberships
         WHERE car_id = ? AND status IN ('active', 'paused')`,
      )
      .bind(params.id)
      .first<{ cnt: number }>(),
    params.db
      .prepare(`SELECT COUNT(*) AS cnt FROM bill_batches WHERE car_id = ?`)
      .bind(params.id)
      .first<{ cnt: number }>(),
    params.db
      .prepare(`SELECT COUNT(*) AS cnt FROM bills WHERE car_id = ?`)
      .bind(params.id)
      .first<{ cnt: number }>(),
  ]);

  if ((activeMshipCount?.cnt ?? 0) > 0) {
    return {
      ok: false,
      code: "UNPROCESSABLE_ENTITY",
      message: "该合租车仍有在车成员，请先办理下车后再删除。",
    };
  }
  if ((batchCount?.cnt ?? 0) > 0 || (billCount?.cnt ?? 0) > 0) {
    return {
      ok: false,
      code: "UNPROCESSABLE_ENTITY",
      message: "该合租车已有历史账单记录，不可直接删除。",
    };
  }

  const nowIso = new Date().toISOString();
  const guardId = crypto.randomUUID();
  try {
    await params.db.batch([
      params.db
        .prepare(
          `INSERT INTO _d1_guards (id, must_be_one)
           SELECT ?, CASE
             WHEN (SELECT version FROM cars WHERE id = ?) = ?
              AND (SELECT COUNT(*) FROM memberships WHERE car_id = ? AND status IN ('active', 'paused')) = 0
              AND (SELECT COUNT(*) FROM bill_batches WHERE car_id = ?) = 0
              AND (SELECT COUNT(*) FROM bills WHERE car_id = ?) = 0
             THEN 1 ELSE 0 END`,
        )
        .bind(guardId, params.id, params.expectedVersion, params.id, params.id, params.id),
      params.db
        .prepare(
          `DELETE FROM cycle_revisions
           WHERE schedule_id IN (
             SELECT id FROM cycle_schedules
             WHERE subject_type = 'membership'
               AND subject_id IN (SELECT id FROM memberships WHERE car_id = ?)
           )`,
        )
        .bind(params.id),
      params.db
        .prepare(
          `DELETE FROM cycle_schedules
           WHERE subject_type = 'membership'
             AND subject_id IN (SELECT id FROM memberships WHERE car_id = ?)`,
        )
        .bind(params.id),
      params.db
        .prepare(`DELETE FROM memberships WHERE car_id = ? AND status = 'ended'`)
        .bind(params.id),
      params.db
        .prepare(`DELETE FROM car_notification_configs WHERE car_id = ?`)
        .bind(params.id),
      params.db
        .prepare(`DELETE FROM cars WHERE id = ? AND version = ?`)
        .bind(params.id, params.expectedVersion),
      params.db
        .prepare(
          `UPDATE subscriptions
           SET business_type = 'personal', version = version + 1, updated_at = ?
           WHERE id = ? AND business_type = 'shared_host'`,
        )
        .bind(nowIso, car.subscription_id),
      params.db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(guardId),
      prepareAuditStatement(params.db, {
        actor: "owner",
        action: "car.delete",
        entityType: "car",
        entityId: params.id,
        summary: `删除合租车：${car.title}`,
        requestId: params.requestId,
        createdAt: nowIso,
      }),
    ]);
  } catch (err) {
    const msg = err instanceof Error ? err.message.toLowerCase() : "";
    if (msg.includes("check") || msg.includes("constraint")) {
      return { ok: false, code: "CONFLICT", message: "合租车版本冲突，请刷新重试。" };
    }
    throw err;
  }

  return { ok: true };
}

/**
 * Join a member onto a car with atomic D1 seat capacity guard (_d1_guards),
 * real platform account note, inheritance/override, and join charge modes (AC-M02 / D35 / D265).
 */
export async function joinCarMember(params: {
  db: D1Database;
  carId: string;
  memberId: string;
  platformAccount?: string;
  privateNote?: string;
  startDate: string;
  anchorDate?: string;
  cycleUnit?: string;
  cycleInterval?: number;
  joinChargeMode?: string;
  joinCustomAmountMinor?: number | null;
  priceMinorOverride?: number | null;
  currencyOverride?: string | null;
  leadDaysOverride?: number | null;
  dueOffsetDaysOverride?: number | null;
  priceConfirmed?: boolean;
  expectedCarVersion?: number;
  requestId: string;
}): Promise<
  | { ok: true; membershipId: string }
  | {
      ok: false;
      code: "BAD_INPUT" | "NOT_FOUND" | "CONFLICT" | "UNPROCESSABLE_ENTITY";
      message: string;
    }
> {
  if (!isValidIsoDate(params.startDate)) {
    return { ok: false, code: "BAD_INPUT", message: "上车日期必须为 yyyy-MM-dd。" };
  }

  const joinChargeMode = params.joinChargeMode ?? "next_cycle";
  if (!isValidJoinChargeMode(joinChargeMode)) {
    return { ok: false, code: "BAD_INPUT", message: "无效的上车计费模式。" };
  }

  if (
    params.priceMinorOverride !== undefined &&
    params.priceMinorOverride !== null &&
    !validateMinorAmount(params.priceMinorOverride)
  ) {
    return { ok: false, code: "BAD_INPUT", message: "成员价格不合法。" };
  }

  if (joinChargeMode === "custom") {
    if (
      params.joinCustomAmountMinor === undefined ||
      params.joinCustomAmountMinor === null ||
      !validateMinorAmount(params.joinCustomAmountMinor)
    ) {
      return { ok: false, code: "BAD_INPUT", message: "自定义首期收费模式须填写合法的非负金额。" };
    }
  }

  const [car, member, prefs] = await Promise.all([
    params.db
      .prepare(
        `SELECT c.*,
                s.status AS subscription_status,
                s.lead_days_override AS sub_lead_days_override,
                s.due_offset_days_override AS sub_due_offset_days_override
         FROM cars c
         INNER JOIN subscriptions s ON s.id = c.subscription_id
         WHERE c.id = ? LIMIT 1`,
      )
      .bind(params.carId)
      .first<
        CarRow & {
          subscription_status: SubscriptionStatus;
          sub_lead_days_override: number | null;
          sub_due_offset_days_override: number | null;
        }
      >(),
    params.db
      .prepare(`SELECT id, display_name, is_archived FROM members WHERE id = ? LIMIT 1`)
      .bind(params.memberId)
      .first<{ id: string; display_name: string; is_archived: number }>(),
    readPreferences(params.db),
  ]);

  if (!car) return { ok: false, code: "NOT_FOUND", message: "合租车不存在。" };
  if (car.subscription_status === "archived") {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "所属订阅已归档，不能新增上车成员。" };
  }
  if (!member) return { ok: false, code: "NOT_FOUND", message: "成员不存在。" };
  if (member.is_archived === 1) {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "已归档成员不可直接上车。" };
  }

  const cycleUnit = params.cycleUnit ?? car.default_cycle_unit ?? "month";
  if (!isValidCycleUnit(cycleUnit)) {
    return { ok: false, code: "BAD_INPUT", message: "无效的周期单位。" };
  }
  const cycleInterval = params.cycleInterval ?? car.default_cycle_interval ?? 1;
  if (!Number.isInteger(cycleInterval) || cycleInterval < 1 || cycleInterval > 120) {
    return { ok: false, code: "BAD_INPUT", message: "续费间隔须为 1–120 的正整数。" };
  }
  const cycleOverridesCar =
    cycleUnit !== (car.default_cycle_unit ?? "month") ||
    cycleInterval !== Number(car.default_cycle_interval ?? 1);
  if (cycleOverridesCar && params.priceConfirmed === false) {
    return {
      ok: false,
      code: "UNPROCESSABLE_ENTITY",
      message: "独立覆盖成员周期须确认每期价格 (priceConfirmed)。",
    };
  }

  if (
    params.expectedCarVersion !== undefined &&
    car.version !== params.expectedCarVersion
  ) {
    return { ok: false, code: "CONFLICT", message: "席位状态已变化，请刷新重试。" };
  }

  const offsets = resolveInheritedOffsets({
    overrides: [
      {
        leadDays: params.leadDaysOverride ?? null,
        dueOffsetDays: params.dueOffsetDaysOverride ?? null,
      },
      {
        leadDays: car.lead_days_override,
        dueOffsetDays: car.due_offset_days_override,
      },
      {
        leadDays: car.sub_lead_days_override,
        dueOffsetDays: car.sub_due_offset_days_override,
      },
    ],
    systemLeadDays: prefs.defaultLeadDays,
    systemDueOffsetDays: prefs.defaultDueOffsetDays,
  });
  if (!offsets.ok) {
    return {
      ok: false,
      code: "UNPROCESSABLE_ENTITY",
      message: offsets.message,
    };
  }

  const effectiveAmount = params.priceMinorOverride ?? car.default_amount_minor;
  const effectiveCurrency =
    params.currencyOverride?.trim().toUpperCase() || car.currency_code;

  const localToday = getLocalDateInTimezone(prefs.timezone);
  let anchorDate: string;
  let initialNextIndex = joinChargeMode === "full_current" ? 1 : 0;
  let customEndDate: string | null = null;

  if (params.anchorDate?.trim()) {
    anchorDate = params.anchorDate.trim();
  } else if (car.default_anchor_date) {
    const carSched = computeInitialScheduleIndex({
      anchorDate: car.default_anchor_date,
      unit: cycleUnit,
      interval: cycleInterval,
      referenceToday: localToday,
      advancePastPeriods: true,
    });
    if (joinChargeMode === "full_current") {
      anchorDate =
        carSched.nextIndex > 0
          ? computeOccurrenceStart(
              car.default_anchor_date,
              cycleUnit,
              cycleInterval,
              carSched.nextIndex - 1,
            )
          : car.default_anchor_date;
      initialNextIndex = 1;
    } else {
      let alignedNext = carSched.nextStartDate;
      if (joinChargeMode === "custom" && alignedNext <= params.startDate) {
        alignedNext = computeOccurrenceStart(alignedNext, cycleUnit, cycleInterval, 1);
      }
      anchorDate = alignedNext;
      customEndDate = alignedNext;
      initialNextIndex = 0;
    }
  } else {
    anchorDate =
      joinChargeMode === "next_cycle" || joinChargeMode === "custom"
        ? computeOccurrenceStart(params.startDate, cycleUnit, cycleInterval, 1)
        : params.startDate;
  }

  if (!isValidIsoDate(anchorDate)) {
    return { ok: false, code: "BAD_INPUT", message: "成员账期锚点必须为 yyyy-MM-dd。" };
  }

  const membershipId = `mship_${crypto.randomUUID().slice(0, 8)}`;
  const scheduleId = `sched_${crypto.randomUUID().slice(0, 8)}`;
  const guardId = crypto.randomUUID();
  const nowIso = new Date().toISOString();
  const notifyTime = car.notify_time_override ?? prefs.defaultDailyNotifyTime;

  let lastIssuedStartDate: string | null = null;
  const extraStatements: D1PreparedStatement[] = [];

  if (joinChargeMode === "full_current" || joinChargeMode === "custom") {
    const period =
      joinChargeMode === "full_current"
        ? computeCyclePeriod({
            anchorDate,
            unit: cycleUnit,
            interval: cycleInterval,
            index: 0,
            leadDays: offsets.leadDays,
            dueOffsetDays: offsets.dueOffsetDays,
          })
        : {
            index: 0,
            startDate: params.startDate,
            endDate: customEndDate ?? anchorDate,
            issueDate: params.startDate,
            dueDate: params.startDate,
            occurrenceKey: `join:${params.startDate}`,
          };

    const billAmount =
      joinChargeMode === "custom"
        ? (params.joinCustomAmountMinor ?? 0)
        : effectiveAmount;
    const isZero = billAmount === 0;
    const billStatus = isZero ? "settled" : "pending";
    const remainingMinor = isZero ? 0 : billAmount;
    const compatibilityKey = `${car.id}:${period.startDate}:${effectiveCurrency}:${period.dueDate}:${notifyTime}:${prefs.timezone}`;
    lastIssuedStartDate = joinChargeMode === "full_current" ? period.startDate : null;

    extraStatements.push(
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
          car.id,
          period.startDate,
          effectiveCurrency,
          period.dueDate,
          offsets.leadDays,
          offsets.dueOffsetDays,
          prefs.timezone,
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
          membershipId,
          car.id,
          compatibilityKey,
          period.occurrenceKey,
          `${car.title} · 首期上车`,
          member.display_name,
          effectiveCurrency,
          billAmount,
          billAmount,
          remainingMinor,
          period.startDate,
          period.endDate,
          period.issueDate,
          period.dueDate,
          prefs.timezone,
          billStatus,
          nowIso,
          nowIso,
        ),
    );
  }

  try {
    await params.db.batch([
      // Atomic guard: verify live seat availability and optional expectedCarVersion
      params.db
        .prepare(
          `INSERT INTO _d1_guards (id, must_be_one)
           SELECT ?, CASE
             WHEN (? IS NULL OR (SELECT version FROM cars WHERE id = ?) = ?)
              AND (SELECT COUNT(*) FROM memberships WHERE car_id = ? AND status IN ('active', 'paused'))
                  < (SELECT total_capacity - reserved_owner_seats - disabled_seats - reserved_pending_seats FROM cars WHERE id = ?)
             THEN 1 ELSE 0 END`,
        )
        .bind(
          guardId,
          params.expectedCarVersion ?? null,
          car.id,
          params.expectedCarVersion ?? 0,
          car.id,
          car.id,
        ),
      params.db
        .prepare(
          `INSERT INTO memberships (
             id, car_id, member_id, platform_account, private_note,
             start_date, end_date, status, join_charge_mode, join_custom_amount_minor,
             price_minor_override, currency_override, lead_days_override, due_offset_days_override,
             leave_effective_date, platform_removal_pending, platform_removed_at,
             platform_removed_note, version, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, NULL, 'active', ?, ?, ?, ?, ?, ?, NULL, 0, NULL, '', 1, ?, ?)`,
        )
        .bind(
          membershipId,
          car.id,
          member.id,
          (params.platformAccount ?? "").trim().slice(0, 120),
          (params.privateNote ?? "").trim().slice(0, 300),
          params.startDate,
          joinChargeMode,
          params.joinCustomAmountMinor ?? null,
          params.priceMinorOverride ?? null,
          params.currencyOverride?.trim().toUpperCase() || null,
          params.leadDaysOverride ?? null,
          params.dueOffsetDaysOverride ?? null,
          nowIso,
          nowIso,
        ),
      params.db
        .prepare(
          `INSERT INTO cycle_schedules (
             id, subject_type, subject_id, anchor_date, cycle_unit, cycle_interval,
             next_index, last_issued_start_date, status, timezone_snapshot,
             version, created_at, updated_at
           ) VALUES (?, 'membership', ?, ?, ?, ?, ?, ?, 'active', ?, 1, ?, ?)`,
        )
        .bind(
          scheduleId,
          membershipId,
          anchorDate,
          cycleUnit,
          cycleInterval,
          initialNextIndex,
          lastIssuedStartDate,
          prefs.timezone,
          nowIso,
          nowIso,
        ),
      ...extraStatements,
      params.db
        .prepare(`UPDATE cars SET version = version + 1, updated_at = ? WHERE id = ?`)
        .bind(nowIso, car.id),
      params.db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(guardId),
      prepareAuditStatement(params.db, {
        actor: "owner",
        action: "membership.join",
        entityType: "membership",
        entityId: membershipId,
        summary: `成员 ${member.display_name} 上车至 ${car.title}（${joinChargeMode}）`,
        requestId: params.requestId,
        createdAt: nowIso,
      }),
    ]);
  } catch (err) {
    const msg = err instanceof Error ? err.message.toLowerCase() : "";
    if (msg.includes("idx_memberships_active_unique")) {
      return {
        ok: false,
        code: "CONFLICT",
        message: "该成员已在当前合租车中持有有效席位。",
      };
    }
    if (msg.includes("check") || msg.includes("constraint")) {
      return {
        ok: false,
        code: "CONFLICT",
        message: "车位已满或并发抢占冲突，请刷新席位状态。",
      };
    }
    throw err;
  }

  return { ok: true, membershipId };
}

/**
 * Immediate or scheduled leave (D36, D37, D265, D280, D304, AC-H05, AC-M02).
 * Releases seat when effectiveDate <= localToday; automatically closes unpaid,
 * claim-free pre-issued bills starting on or after effectiveDate (syncing batch
 * status and Telegram group message), and flags settled/pending-claim conflict
 * bills as leave_conflict without erasing paid amounts.
 */
export async function leaveCarMember(params: {
  db: D1Database;
  membershipId: string;
  effectiveDate: string;
  expectedVersion: number;
  requestId: string;
}): Promise<
  | {
      ok: true;
      immediate: boolean;
      closedBillCount: number;
      conflictBillCount: number;
    }
  | {
      ok: false;
      code: "BAD_INPUT" | "NOT_FOUND" | "CONFLICT" | "UNPROCESSABLE_ENTITY";
      message: string;
    }
> {
  if (!isValidIsoDate(params.effectiveDate)) {
    return { ok: false, code: "BAD_INPUT", message: "下车生效日期必须为 yyyy-MM-dd。" };
  }

  const mship = await params.db
    .prepare(
      `SELECT m.id, m.car_id, m.status, m.start_date, m.version, mem.display_name
       FROM memberships m
       INNER JOIN members mem ON mem.id = m.member_id
       WHERE m.id = ? LIMIT 1`,
    )
    .bind(params.membershipId)
    .first<{
      id: string;
      car_id: string;
      status: MembershipStatus;
      start_date: string;
      version: number;
      display_name: string;
    }>();

  if (!mship) return { ok: false, code: "NOT_FOUND", message: "合租关系不存在。" };
  if (mship.version !== params.expectedVersion) {
    return { ok: false, code: "CONFLICT", message: "合租关系版本冲突，请刷新重试。" };
  }
  if (mship.status === "ended") {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "该成员已下车。" };
  }
  if (params.effectiveDate < mship.start_date) {
    return {
      ok: false,
      code: "UNPROCESSABLE_ENTITY",
      message: `下车日期不能早于上车日期 (${mship.start_date})。`,
    };
  }

  const futurePendingBills = await params.db
    .prepare(
      `SELECT b.id, b.batch_id, b.net_settled_minor, b.version,
              EXISTS(SELECT 1 FROM payment_claims pc WHERE pc.bill_id = b.id AND pc.status = 'pending') AS has_pending_claim
       FROM bills b
       WHERE b.subject_type = 'membership'
         AND b.subject_id = ?
         AND b.status = 'pending'
         AND b.service_start_date >= ?`,
    )
    .bind(mship.id, params.effectiveDate)
    .all<{
      id: string;
      batch_id: string | null;
      net_settled_minor: number;
      version: number;
      has_pending_claim: number;
    }>();

  const closableBills = futurePendingBills.results.filter(
    (b) => b.net_settled_minor === 0 && b.has_pending_claim === 0,
  );
  const conflictOnlyBills = futurePendingBills.results.filter(
    (b) => b.net_settled_minor > 0 || b.has_pending_claim === 1,
  );

  const prefs = await readPreferences(params.db);
  const localToday = getLocalDateInTimezone(prefs.timezone);
  const immediate = params.effectiveDate <= localToday;
  const nextStatus: MembershipStatus = immediate ? "ended" : "active";
  const nowIso = new Date().toISOString();
  const guardIds: string[] = [];
  const mainGuardId = crypto.randomUUID();
  guardIds.push(mainGuardId);

  const statements: D1PreparedStatement[] = [
    params.db
      .prepare(
        `INSERT INTO _d1_guards (id, must_be_one)
         SELECT ?, CASE WHEN (SELECT version FROM memberships WHERE id = ?) = ? THEN 1 ELSE 0 END`,
      )
      .bind(mainGuardId, mship.id, params.expectedVersion),
    params.db
      .prepare(
        `UPDATE memberships
         SET status = ?,
             end_date = ?,
             leave_effective_date = ?,
             platform_removal_pending = 0,
             version = version + 1,
             updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        nextStatus,
        params.effectiveDate,
        params.effectiveDate,
        nowIso,
        mship.id,
      ),
  ];

  const affectedBatchIds = new Set<string>();
  for (const bill of closableBills) {
    const billGuardId = crypto.randomUUID();
    guardIds.push(billGuardId);
    statements.push(
      params.db
        .prepare(
          `INSERT INTO _d1_guards (id, must_be_one)
           SELECT ?, CASE
             WHEN (SELECT status FROM bills WHERE id = ?) = 'pending'
              AND (SELECT net_settled_minor FROM bills WHERE id = ?) = 0
              AND (SELECT version FROM bills WHERE id = ?) = ?
              AND NOT EXISTS (SELECT 1 FROM payment_claims WHERE bill_id = ? AND status = 'pending')
             THEN 1 ELSE 0 END`,
        )
        .bind(billGuardId, bill.id, bill.id, bill.id, bill.version, bill.id),
      params.db
        .prepare(
          `UPDATE bills
           SET status = 'voided',
               remaining_minor = 0,
               leave_conflict = 1,
               void_reason = '成员已办理下车，系统自动关闭下期预出账单',
               voided_at = ?,
               version = version + 1,
               updated_at = ?
           WHERE id = ?`,
        )
        .bind(nowIso, nowIso, bill.id),
    );
    if (bill.batch_id) {
      affectedBatchIds.add(bill.batch_id);
    }
  }

  for (const bill of conflictOnlyBills) {
    statements.push(
      params.db
        .prepare(
          `UPDATE bills
           SET leave_conflict = 1, updated_at = ?
           WHERE id = ?`,
        )
        .bind(nowIso, bill.id),
    );
  }

  for (const batchId of affectedBatchIds) {
    statements.push(
      ...prepareBatchStatusSyncStatement(params.db, batchId, nowIso),
      prepareOutboxStatement(params.db, {
        eventKey: `bill.void:leave:${batchId}:${mship.id}`,
        eventType: "bill.voided",
        targetType: "bill_batch",
        targetId: batchId,
        payload: {
          membershipId: mship.id,
          reason: "成员已办理下车，系统自动关闭下期预出账单",
        },
        nowIso,
      }),
    );
  }

  if (immediate) {
    statements.push(
      params.db
        .prepare(
          `UPDATE cycle_schedules
           SET version = version + 1, updated_at = ?
           WHERE subject_type = 'membership' AND subject_id = ?`,
        )
        .bind(nowIso, mship.id),
      params.db
        .prepare(`UPDATE cars SET version = version + 1, updated_at = ? WHERE id = ?`)
        .bind(nowIso, mship.car_id),
    );
  }

  const summaryParts = [
    `${mship.display_name} ${immediate ? "立即下车" : `计划于 ${params.effectiveDate} 下车`}`,
  ];
  if (closableBills.length > 0) {
    summaryParts.push(`自动关闭 ${closableBills.length} 笔下期预出账单`);
  }
  if (conflictOnlyBills.length > 0) {
    summaryParts.push(`标记 ${conflictOnlyBills.length} 笔冲突账单待核对`);
  }

  for (const gid of guardIds) {
    statements.push(
      params.db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(gid),
    );
  }
  statements.push(
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: immediate ? "membership.leave.immediate" : "membership.leave.scheduled",
      entityType: "membership",
      entityId: mship.id,
      summary: summaryParts.join("，"),
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  );

  try {
    await params.db.batch(statements);
  } catch (err) {
    const msg = err instanceof Error ? err.message.toLowerCase() : "";
    if (msg.includes("check") || msg.includes("constraint")) {
      return { ok: false, code: "CONFLICT", message: "下车状态或关联账单发生并发冲突，请刷新重试。" };
    }
    throw err;
  }

  return {
    ok: true,
    immediate,
    closedBillCount: closableBills.length,
    conflictBillCount: conflictOnlyBills.length,
  };
}

export async function confirmMembershipPlatformRemoval(params: {
  db: D1Database;
  membershipId: string;
  note?: string;
  requestId: string;
}): Promise<{ ok: true } | { ok: false; code: "NOT_FOUND"; message: string }> {
  const existing = await params.db
    .prepare(
      `SELECT m.id, mem.display_name
       FROM memberships m
       INNER JOIN members mem ON mem.id = m.member_id
       WHERE m.id = ? LIMIT 1`,
    )
    .bind(params.membershipId)
    .first<{ id: string; display_name: string }>();

  if (!existing) {
    return { ok: false, code: "NOT_FOUND", message: "合租关系不存在。" };
  }

  const nowIso = new Date().toISOString();
  const note = (params.note ?? "").trim().slice(0, 200);
  await params.db.batch([
    params.db
      .prepare(
        `UPDATE memberships
         SET platform_removal_pending = 0,
             platform_removed_at = ?,
             platform_removed_note = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .bind(nowIso, note, nowIso, params.membershipId),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "membership.platform_removal.confirm",
      entityType: "membership",
      entityId: params.membershipId,
      summary: `已人工确认移除成员 ${existing.display_name} 的实际平台账号`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);

  return { ok: true };
}

export async function updateCarMembership(params: {
  db: D1Database;
  membershipId: string;
  expectedVersion: number;
  platformAccount?: string;
  privateNote?: string;
  priceMinorOverride?: number | null;
  currencyOverride?: string | null;
  cycleUnit?: string;
  cycleInterval?: number;
  anchorDate?: string;
  requestId: string;
}): Promise<
  | { ok: true }
  | {
      ok: false;
      code: "BAD_INPUT" | "NOT_FOUND" | "CONFLICT" | "UNPROCESSABLE_ENTITY";
      message: string;
    }
> {
  const existing = await params.db
    .prepare(
      `SELECT ms.id, ms.car_id, ms.member_id, ms.platform_account, ms.private_note,
              ms.price_minor_override, ms.currency_override, ms.status, ms.version,
              m.display_name AS member_name,
              cs.id AS schedule_id, cs.anchor_date, cs.cycle_unit, cs.cycle_interval, cs.next_index
       FROM memberships ms
       INNER JOIN members m ON m.id = ms.member_id
       LEFT JOIN cycle_schedules cs ON cs.subject_type = 'membership' AND cs.subject_id = ms.id
       WHERE ms.id = ? LIMIT 1`,
    )
    .bind(params.membershipId)
    .first<{
      id: string;
      car_id: string;
      member_id: string;
      platform_account: string;
      private_note: string;
      price_minor_override: number | null;
      currency_override: string | null;
      status: MembershipStatus;
      version: number;
      member_name: string;
      schedule_id: string | null;
      anchor_date: string | null;
      cycle_unit: CycleUnit | null;
      cycle_interval: number | null;
      next_index: number | null;
    }>();

  if (!existing) {
    return { ok: false, code: "NOT_FOUND", message: "合租成员记录不存在。" };
  }
  if (existing.status === "ended") {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "已下车的成员记录不可编辑。" };
  }
  if (existing.version !== params.expectedVersion) {
    return { ok: false, code: "CONFLICT", message: "合租成员版本冲突，请刷新重试。" };
  }

  const platformAccount =
    params.platformAccount !== undefined
      ? params.platformAccount.trim().slice(0, 120)
      : existing.platform_account;
  const privateNote =
    params.privateNote !== undefined
      ? params.privateNote.trim().slice(0, 300)
      : existing.private_note;

  const priceMinorOverride =
    params.priceMinorOverride !== undefined
      ? params.priceMinorOverride
      : existing.price_minor_override;
  if (priceMinorOverride !== null && !validateMinorAmount(priceMinorOverride)) {
    return { ok: false, code: "BAD_INPUT", message: "成员单独单价不合法。" };
  }

  let currencyOverride =
    params.currencyOverride !== undefined
      ? params.currencyOverride?.trim().toUpperCase() || null
      : existing.currency_override;
  if (priceMinorOverride === null && params.currencyOverride === undefined) {
    // Clearing price override also clears stale currency override unless explicitly set
    currencyOverride = null;
  }
  if (currencyOverride !== null) {
    const curRow = await params.db
      .prepare(`SELECT code FROM reference_currencies WHERE code = ? LIMIT 1`)
      .bind(currencyOverride)
      .first<{ code: string }>();
    if (!curRow) {
      return {
        ok: false,
        code: "UNPROCESSABLE_ENTITY",
        message: `币种 ${currencyOverride} 不存在。`,
      };
    }
  }

  const hasSchedulePatch =
    params.cycleUnit !== undefined ||
    params.cycleInterval !== undefined ||
    params.anchorDate !== undefined;

  let nextScheduleUpdate: {
    scheduleId: string;
    anchorDate: string;
    cycleUnit: CycleUnit;
    cycleInterval: number;
    nextIndex: number;
  } | null = null;

  if (hasSchedulePatch && existing.schedule_id && existing.anchor_date && existing.cycle_unit) {
    const nextUnit = params.cycleUnit ?? existing.cycle_unit;
    if (!isValidCycleUnit(nextUnit)) {
      return { ok: false, code: "BAD_INPUT", message: "无效的周期单位。" };
    }
    const nextInterval = params.cycleInterval ?? existing.cycle_interval ?? 1;
    if (!Number.isInteger(nextInterval) || nextInterval < 1 || nextInterval > 120) {
      return { ok: false, code: "BAD_INPUT", message: "收款间隔须为 1–120 的正整数。" };
    }
    const nextAnchor = (params.anchorDate ?? existing.anchor_date).trim();
    if (!isValidIsoDate(nextAnchor)) {
      return { ok: false, code: "BAD_INPUT", message: "账单日期必须为 yyyy-MM-dd。" };
    }

    const prefs = await readPreferences(params.db);
    const todayIso = getLocalDateInTimezone(prefs.timezone);
    const nextIndex =
      nextAnchor >= todayIso
        ? 0
        : computeInitialScheduleIndex({
            anchorDate: nextAnchor,
            unit: nextUnit,
            interval: nextInterval,
            referenceToday: todayIso,
            advancePastPeriods: true,
          }).nextIndex;

    nextScheduleUpdate = {
      scheduleId: existing.schedule_id,
      anchorDate: nextAnchor,
      cycleUnit: nextUnit,
      cycleInterval: nextInterval,
      nextIndex,
    };
  }

  const nowIso = new Date().toISOString();
  const guardId = crypto.randomUUID();
  const statements: D1PreparedStatement[] = [
    params.db
      .prepare(
        `INSERT INTO _d1_guards (id, must_be_one)
         SELECT ?, CASE WHEN (SELECT version FROM memberships WHERE id = ?) = ?
                         AND (SELECT status FROM memberships WHERE id = ?) <> 'ended'
                    THEN 1 ELSE 0 END`,
      )
      .bind(guardId, params.membershipId, params.expectedVersion, params.membershipId),
    params.db
      .prepare(
        `UPDATE memberships
         SET platform_account = ?,
             private_note = ?,
             price_minor_override = ?,
             currency_override = ?,
             version = version + 1,
             updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        platformAccount,
        privateNote,
        priceMinorOverride,
        currencyOverride,
        nowIso,
        params.membershipId,
      ),
  ];

  if (nextScheduleUpdate) {
    statements.push(
      params.db
        .prepare(
          `UPDATE cycle_schedules
           SET anchor_date = ?,
               cycle_unit = ?,
               cycle_interval = ?,
               next_index = ?,
               version = version + 1,
               updated_at = ?
           WHERE id = ?`,
        )
        .bind(
          nextScheduleUpdate.anchorDate,
          nextScheduleUpdate.cycleUnit,
          nextScheduleUpdate.cycleInterval,
          nextScheduleUpdate.nextIndex,
          nowIso,
          nextScheduleUpdate.scheduleId,
        ),
    );
  }

  statements.push(
    params.db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(guardId),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "membership.update",
      entityType: "membership",
      entityId: params.membershipId,
      summary: `更新合租成员 ${existing.member_name} 信息`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  );

  try {
    await params.db.batch(statements);
  } catch (err) {
    const msg = err instanceof Error ? err.message.toLowerCase() : "";
    if (msg.includes("check") || msg.includes("constraint")) {
      return { ok: false, code: "CONFLICT", message: "合租成员并发版本冲突，请刷新重试。" };
    }
    throw err;
  }

  return { ok: true };
}
