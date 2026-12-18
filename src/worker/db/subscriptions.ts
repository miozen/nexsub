import {
  computeInitialScheduleIndex,
  computeOccurrenceStart,
  getLocalDateInTimezone,
  isValidIsoDate,
  type CycleUnit,
} from "../../domain/cycles/calendar";
import {
  isValidBillingMode,
  isValidBusinessType,
  isValidCycleUnit,
  resolveInheritedOffsets,
  validateMinorAmount,
} from "../../domain/subscriptions/rules";
import { resolvePlatformIconKey } from "../../domain/system/referenceSeed";
import type {
  BillingMode,
  BusinessType,
  CycleScheduleItem,
  SubscriptionItem,
  SubscriptionStatus,
} from "../../shared/api";
import { prepareAuditStatement } from "./audit";
import { readPreferences } from "./settings";

interface SubscriptionRow {
  id: string;
  name: string;
  platform_id: string | null;
  category_id: string | null;
  business_type: BusinessType;
  billing_mode: BillingMode;
  plan_name: string;
  region_code: string | null;
  account_identifier: string;
  amount_minor: number;
  currency_code: string;
  payment_method_note: string;
  auto_renew: number;
  status: SubscriptionStatus;
  lead_days_override: number | null;
  due_offset_days_override: number | null;
  renewal_remind_days_override: number | null;
  default_account_id: string | null;
  default_channel_id: string | null;
  notes: string;
  version: number;
  created_at: string;
  updated_at: string;
  bill_count?: number;
  plat_icon_key: string | null;
  plat_cat_icon_key: string | null;
  cat_icon_key: string | null;
  car_id: string | null;
  sched_id: string | null;
  sched_anchor_date: string | null;
  sched_unit: CycleUnit | null;
  sched_interval: number | null;
  sched_next_index: number | null;
  sched_last_issued_start_date: string | null;
  sched_status: "active" | "paused" | "ended" | null;
  sched_timezone_snapshot: string | null;
}

function mapSchedule(row: SubscriptionRow): CycleScheduleItem | null {
  if (
    !row.sched_id ||
    !row.sched_anchor_date ||
    !row.sched_unit ||
    row.sched_interval === null ||
    row.sched_next_index === null ||
    !row.sched_status ||
    !row.sched_timezone_snapshot
  ) {
    return null;
  }

  const nextStartDate =
    row.sched_status === "active"
      ? computeOccurrenceStart(
          row.sched_anchor_date,
          row.sched_unit,
          row.sched_interval,
          row.sched_next_index,
        )
      : null;

  return {
    id: row.sched_id,
    subjectType: "subscription",
    subjectId: row.id,
    anchorDate: row.sched_anchor_date,
    cycleUnit: row.sched_unit,
    cycleInterval: row.sched_interval,
    nextIndex: row.sched_next_index,
    lastIssuedStartDate: row.sched_last_issued_start_date,
    nextStartDate,
    status: row.sched_status,
    timezoneSnapshot: row.sched_timezone_snapshot,
  };
}

export async function listSubscriptions(
  db: D1Database,
): Promise<SubscriptionItem[]> {
  const prefs = await readPreferences(db);
  const rows = await db
    .prepare(
      `SELECT s.*,
              (SELECT COUNT(*) FROM bills b WHERE b.subject_type = 'subscription' AND b.subject_id = s.id) AS bill_count,
              p.icon_key AS plat_icon_key,
              pc.icon_key AS plat_cat_icon_key,
              c.icon_key AS cat_icon_key,
              car.id AS car_id,
              cs.id AS sched_id,
              cs.anchor_date AS sched_anchor_date,
              cs.cycle_unit AS sched_unit,
              cs.cycle_interval AS sched_interval,
              cs.next_index AS sched_next_index,
              cs.last_issued_start_date AS sched_last_issued_start_date,
              cs.status AS sched_status,
              cs.timezone_snapshot AS sched_timezone_snapshot
       FROM subscriptions s
       LEFT JOIN reference_platforms p ON p.id = s.platform_id
       LEFT JOIN reference_categories pc ON pc.id = p.category_id
       LEFT JOIN reference_categories c ON c.id = s.category_id
       LEFT JOIN cars car ON car.subscription_id = s.id
       LEFT JOIN cycle_schedules cs ON cs.subject_type = 'subscription' AND cs.subject_id = s.id
       ORDER BY CASE s.status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END, s.name ASC`,
    )
    .all<SubscriptionRow>();

  return rows.results.map((r) => {
    const resolvedOffsets = resolveInheritedOffsets({
      overrides: [
        { leadDays: r.lead_days_override, dueOffsetDays: r.due_offset_days_override },
      ],
      systemLeadDays: prefs.defaultLeadDays,
      systemDueOffsetDays: prefs.defaultDueOffsetDays,
    });
    const effectiveLeadDays = resolvedOffsets.ok
      ? resolvedOffsets.leadDays
      : prefs.defaultLeadDays;
    const effectiveDueOffsetDays = resolvedOffsets.ok
      ? resolvedOffsets.dueOffsetDays
      : prefs.defaultDueOffsetDays;

    return {
      id: r.id,
      name: r.name,
      platformId: r.platform_id,
      categoryId: r.category_id,
      effectiveIconKey: resolvePlatformIconKey(
        r.plat_icon_key,
        r.cat_icon_key ?? r.plat_cat_icon_key,
      ),
      businessType: r.business_type,
      billingMode: r.billing_mode,
      planName: r.plan_name,
      regionCode: r.region_code,
      accountIdentifier: r.account_identifier,
      amountMinor: r.amount_minor,
      currencyCode: r.currency_code,
      paymentMethodNote: r.payment_method_note,
      autoRenew: r.auto_renew === 1,
      status: r.status,
      leadDaysOverride: r.lead_days_override,
      dueOffsetDaysOverride: r.due_offset_days_override,
      renewalRemindDaysOverride: r.renewal_remind_days_override,
      defaultAccountId: r.default_account_id,
      defaultChannelId: r.default_channel_id,
      effectiveLeadDays,
      effectiveDueOffsetDays,
      notes: r.notes,
      version: r.version,
      schedule: mapSchedule(r),
      carId: r.car_id,
      billCount: Number(r.bill_count ?? 0),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  });
}

export async function createSubscription(params: {
  db: D1Database;
  name: string;
  platformId?: string | null;
  categoryId?: string | null;
  businessType: string;
  billingMode: string;
  planName?: string;
  regionCode?: string | null;
  accountIdentifier?: string;
  amountMinor: number;
  currencyCode: string;
  paymentMethodNote?: string;
  autoRenew?: boolean;
  leadDaysOverride?: number | null;
  dueOffsetDaysOverride?: number | null;
  renewalRemindDaysOverride?: number | null;
  defaultAccountId?: string | null;
  defaultChannelId?: string | null;
  notes?: string;
  anchorDate?: string;
  cycleUnit?: string;
  cycleInterval?: number;
  advancePastPeriods?: boolean;
  requestId: string;
}): Promise<
  | { ok: true; subscriptionId: string }
  | { ok: false; code: "BAD_INPUT" | "UNPROCESSABLE_ENTITY"; message: string }
> {
  const name = params.name.trim();
  if (name.length < 1 || name.length > 80) {
    return { ok: false, code: "BAD_INPUT", message: "订阅名称长度须为 1–80 个字符。" };
  }
  if (!isValidBusinessType(params.businessType)) {
    return { ok: false, code: "BAD_INPUT", message: "无效的业务类型。" };
  }
  if (!isValidBillingMode(params.billingMode)) {
    return { ok: false, code: "BAD_INPUT", message: "无效的计费方式。" };
  }

  const amountMinor = params.billingMode === "free" ? 0 : params.amountMinor;
  if (!validateMinorAmount(amountMinor)) {
    return { ok: false, code: "BAD_INPUT", message: "订阅金额必须为合法的非负最小单位整数。" };
  }

  const currencyCode = params.currencyCode.trim().toUpperCase();
  const currencyRow = await params.db
    .prepare(`SELECT code FROM reference_currencies WHERE code = ? LIMIT 1`)
    .bind(currencyCode)
    .first<{ code: string }>();
  if (!currencyRow) {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: `币种 ${currencyCode} 不存在。` };
  }

  const platformId = params.platformId?.trim() || null;
  let resolvedCategoryId = params.categoryId?.trim() || null;
  if (platformId) {
    const plat = await params.db
      .prepare(`SELECT id, category_id FROM reference_platforms WHERE id = ? LIMIT 1`)
      .bind(platformId)
      .first<{ id: string; category_id: string | null }>();
    if (!plat) {
      return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "所选平台不存在。" };
    }
    if (!resolvedCategoryId) {
      resolvedCategoryId = plat.category_id;
    }
  }

  if (resolvedCategoryId) {
    const cat = await params.db
      .prepare(`SELECT id FROM reference_categories WHERE id = ? LIMIT 1`)
      .bind(resolvedCategoryId)
      .first<{ id: string }>();
    if (!cat) {
      return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "所选分类不存在。" };
    }
  }

  const prefs = await readPreferences(params.db);
  const offsetCheck = resolveInheritedOffsets({
    overrides: [
      {
        leadDays: params.leadDaysOverride ?? null,
        dueOffsetDays: params.dueOffsetDaysOverride ?? null,
      },
    ],
    systemLeadDays: prefs.defaultLeadDays,
    systemDueOffsetDays: prefs.defaultDueOffsetDays,
  });
  if (!offsetCheck.ok) {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: offsetCheck.message };
  }

  const anchorDate = params.anchorDate?.trim() || new Date().toISOString().slice(0, 10);
  if (!isValidIsoDate(anchorDate)) {
    return { ok: false, code: "BAD_INPUT", message: "账单日期必须为 yyyy-MM-dd。" };
  }

  const cycleUnit = params.cycleUnit ?? "month";
  if (!isValidCycleUnit(cycleUnit)) {
    return { ok: false, code: "BAD_INPUT", message: "无效的周期单位。" };
  }
  const cycleInterval = params.cycleInterval ?? 1;
  if (!Number.isInteger(cycleInterval) || cycleInterval < 1 || cycleInterval > 120) {
    return { ok: false, code: "BAD_INPUT", message: "续费间隔须为 1–120 的正整数。" };
  }

  const localToday = getLocalDateInTimezone(prefs.timezone);
  const initialSchedule = computeInitialScheduleIndex({
    anchorDate,
    unit: cycleUnit,
    interval: cycleInterval,
    referenceToday: localToday,
    advancePastPeriods:
      params.billingMode === "recurring" && params.advancePastPeriods === true,
  });

  const subscriptionId = `sub_${crypto.randomUUID().slice(0, 8)}`;
  const scheduleId = `sched_${crypto.randomUUID().slice(0, 8)}`;
  const nowIso = new Date().toISOString();

  const defaultAccountId = params.defaultAccountId?.trim() || null;
  const defaultChannelId = params.defaultChannelId?.trim() || null;

  const statements: D1PreparedStatement[] = [
    params.db
      .prepare(
        `INSERT INTO subscriptions (
           id, name, platform_id, category_id, business_type, billing_mode,
           plan_name, region_code, account_identifier, amount_minor, currency_code,
           payment_method_note, auto_renew, status, lead_days_override,
           due_offset_days_override, renewal_remind_days_override,
           default_account_id, default_channel_id, notes,
           version, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .bind(
        subscriptionId,
        name,
        platformId,
        resolvedCategoryId,
        params.businessType,
        params.billingMode,
        (params.planName ?? "").trim().slice(0, 60),
        params.regionCode?.trim() || null,
        (params.accountIdentifier ?? "").trim().slice(0, 120),
        amountMinor,
        currencyCode,
        (params.paymentMethodNote ?? "").trim().slice(0, 80),
        params.autoRenew === false ? 0 : 1,
        params.leadDaysOverride ?? null,
        params.dueOffsetDaysOverride ?? null,
        params.renewalRemindDaysOverride ?? null,
        defaultAccountId,
        defaultChannelId,
        (params.notes ?? "").trim().slice(0, 500),
        nowIso,
        nowIso,
      ),
    params.db
      .prepare(
        `INSERT INTO cycle_schedules (
           id, subject_type, subject_id, anchor_date, cycle_unit, cycle_interval,
           next_index, last_issued_start_date, status, timezone_snapshot,
           version, created_at, updated_at
         ) VALUES (?, 'subscription', ?, ?, ?, ?, ?, NULL, 'active', ?, 1, ?, ?)`,
      )
      .bind(
        scheduleId,
        subscriptionId,
        anchorDate,
        cycleUnit,
        cycleInterval,
        initialSchedule.nextIndex,
        prefs.timezone,
        nowIso,
        nowIso,
      ),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "subscription.create",
      entityType: "subscription",
      entityId: subscriptionId,
      summary: `创建订阅：${name} (${params.businessType}/${params.billingMode})`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ];

  await params.db.batch(statements);
  return { ok: true, subscriptionId };
}

export async function updateSubscription(params: {
  db: D1Database;
  id: string;
  expectedVersion: number;
  name?: string;
  platformId?: string | null;
  categoryId?: string | null;
  businessType?: string;
  billingMode?: string;
  planName?: string;
  regionCode?: string | null;
  accountIdentifier?: string;
  amountMinor?: number;
  currencyCode?: string;
  paymentMethodNote?: string;
  autoRenew?: boolean;
  leadDaysOverride?: number | null;
  dueOffsetDaysOverride?: number | null;
  renewalRemindDaysOverride?: number | null;
  defaultAccountId?: string | null;
  defaultChannelId?: string | null;
  notes?: string;
  anchorDate?: string;
  cycleUnit?: string;
  cycleInterval?: number;
  advancePastPeriods?: boolean;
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
    .prepare(`SELECT * FROM subscriptions WHERE id = ? LIMIT 1`)
    .bind(params.id)
    .first<SubscriptionRow>();

  if (!existing) {
    return { ok: false, code: "NOT_FOUND", message: "订阅不存在。" };
  }
  if (existing.version !== params.expectedVersion) {
    return { ok: false, code: "CONFLICT", message: "订阅版本冲突，请刷新重试。" };
  }
  if (existing.status === "archived") {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "已归档订阅不可编辑。" };
  }

  const name = params.name !== undefined ? params.name.trim() : existing.name;
  if (name.length < 1 || name.length > 80) {
    return { ok: false, code: "BAD_INPUT", message: "订阅名称长度须为 1–80 个字符。" };
  }

  let nextPlatformId = existing.platform_id;
  let nextCategoryId = existing.category_id;
  if (params.platformId !== undefined) {
    const trimmedPlat = params.platformId?.trim() || null;
    if (trimmedPlat) {
      const plat = await params.db
        .prepare(`SELECT id, category_id FROM reference_platforms WHERE id = ? LIMIT 1`)
        .bind(trimmedPlat)
        .first<{ id: string; category_id: string | null }>();
      if (!plat) {
        return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "所选平台不存在。" };
      }
      nextPlatformId = plat.id;
      if (params.categoryId === undefined) {
        nextCategoryId = plat.category_id;
      }
    } else {
      nextPlatformId = null;
    }
  }
  if (params.categoryId !== undefined) {
    const trimmedCat = params.categoryId?.trim() || null;
    if (trimmedCat) {
      const cat = await params.db
        .prepare(`SELECT id FROM reference_categories WHERE id = ? LIMIT 1`)
        .bind(trimmedCat)
        .first<{ id: string }>();
      if (!cat) {
        return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "所选分类不存在。" };
      }
    }
    nextCategoryId = trimmedCat;
  }

  const sched = await params.db
    .prepare(
      `SELECT id, anchor_date, cycle_unit, cycle_interval, next_index, timezone_snapshot
       FROM cycle_schedules
       WHERE subject_type = 'subscription' AND subject_id = ?
       LIMIT 1`,
    )
    .bind(params.id)
    .first<{
      id: string;
      anchor_date: string;
      cycle_unit: CycleUnit;
      cycle_interval: number;
      next_index: number;
      timezone_snapshot: string;
    }>();

  const nextBusinessType = params.businessType ?? existing.business_type;
  if (!isValidBusinessType(nextBusinessType)) {
    return { ok: false, code: "BAD_INPUT", message: "无效的业务类型。" };
  }
  const nextBillingMode = params.billingMode ?? existing.billing_mode;
  if (!isValidBillingMode(nextBillingMode)) {
    return { ok: false, code: "BAD_INPUT", message: "无效的计费方式。" };
  }
  const nextCurrencyCode =
    params.currencyCode !== undefined
      ? params.currencyCode.trim().toUpperCase()
      : existing.currency_code;
  const rawNextAmount =
    params.amountMinor !== undefined ? params.amountMinor : existing.amount_minor;
  const nextAmountMinor = nextBillingMode === "free" ? 0 : rawNextAmount;
  if (!validateMinorAmount(nextAmountMinor)) {
    return { ok: false, code: "BAD_INPUT", message: "订阅金额不合法。" };
  }

  if (nextCurrencyCode !== existing.currency_code) {
    const currencyRow = await params.db
      .prepare(`SELECT code FROM reference_currencies WHERE code = ? LIMIT 1`)
      .bind(nextCurrencyCode)
      .first<{ code: string }>();
    if (!currencyRow) {
      return {
        ok: false,
        code: "UNPROCESSABLE_ENTITY",
        message: `币种 ${nextCurrencyCode} 不存在。`,
      };
    }
  }

  const nextAnchorDate =
    params.anchorDate !== undefined
      ? params.anchorDate.trim()
      : (sched?.anchor_date ?? new Date().toISOString().slice(0, 10));
  if (!isValidIsoDate(nextAnchorDate)) {
    return { ok: false, code: "BAD_INPUT", message: "账单日期必须为 yyyy-MM-dd。" };
  }
  const nextCycleUnit =
    params.cycleUnit !== undefined
      ? params.cycleUnit
      : (sched?.cycle_unit ?? "month");
  if (!isValidCycleUnit(nextCycleUnit)) {
    return { ok: false, code: "BAD_INPUT", message: "无效的周期单位。" };
  }
  const nextCycleInterval =
    params.cycleInterval !== undefined
      ? params.cycleInterval
      : (sched?.cycle_interval ?? 1);
  if (
    !Number.isInteger(nextCycleInterval) ||
    nextCycleInterval < 1 ||
    nextCycleInterval > 120
  ) {
    return { ok: false, code: "BAD_INPUT", message: "续费间隔须为 1–120 的正整数。" };
  }

  const prefs = await readPreferences(params.db);
  const schedulePatchRequested =
    params.anchorDate !== undefined ||
    params.cycleUnit !== undefined ||
    params.cycleInterval !== undefined ||
    params.advancePastPeriods !== undefined;

  const shouldAdvancePast =
    params.advancePastPeriods !== undefined
      ? params.advancePastPeriods
      : (sched?.next_index ?? 0) > 0;
  const computedEditSchedule = schedulePatchRequested
    ? computeInitialScheduleIndex({
        anchorDate: nextAnchorDate,
        unit: nextCycleUnit,
        interval: nextCycleInterval,
        referenceToday: getLocalDateInTimezone(sched?.timezone_snapshot ?? prefs.timezone),
        advancePastPeriods: nextBillingMode === "recurring" && shouldAdvancePast,
      })
    : { nextIndex: sched?.next_index ?? 0, nextStartDate: nextAnchorDate };

  const scheduleFieldsChanged =
    schedulePatchRequested &&
    sched !== null &&
    (nextAnchorDate !== sched.anchor_date ||
      nextCycleUnit !== sched.cycle_unit ||
      nextCycleInterval !== sched.cycle_interval ||
      computedEditSchedule.nextIndex !== sched.next_index);

  const financialOrCycleChanged =
    nextBusinessType !== existing.business_type ||
    nextBillingMode !== existing.billing_mode ||
    nextAmountMinor !== existing.amount_minor ||
    nextCurrencyCode !== existing.currency_code ||
    scheduleFieldsChanged;

  if (financialOrCycleChanged) {
    const [billCountRow, carRow] = await Promise.all([
      params.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM bills WHERE subject_type = 'subscription' AND subject_id = ?`,
        )
        .bind(params.id)
        .first<{ cnt: number }>(),
      params.db
        .prepare(`SELECT id FROM cars WHERE subscription_id = ? LIMIT 1`)
        .bind(params.id)
        .first<{ id: string }>(),
    ]);
    if (carRow && nextBusinessType !== existing.business_type) {
      return {
        ok: false,
        code: "UNPROCESSABLE_ENTITY",
        message: "该订阅已关联合租车，不能变更业务类型。",
      };
    }
    if ((billCountRow?.cnt ?? 0) > 0) {
      return {
        ok: false,
        code: "UNPROCESSABLE_ENTITY",
        message:
          "该订阅已有历史账单，金额/币种/周期变更请通过「调价改期」仅对未来生效，不可静默覆盖旧账单。",
      };
    }
  }

  const leadDaysOverride =
    params.leadDaysOverride !== undefined
      ? params.leadDaysOverride
      : existing.lead_days_override;
  const dueOffsetDaysOverride =
    params.dueOffsetDaysOverride !== undefined
      ? params.dueOffsetDaysOverride
      : existing.due_offset_days_override;

  const offsetCheck = resolveInheritedOffsets({
    overrides: [{ leadDays: leadDaysOverride, dueOffsetDays: dueOffsetDaysOverride }],
    systemLeadDays: prefs.defaultLeadDays,
    systemDueOffsetDays: prefs.defaultDueOffsetDays,
  });
  if (!offsetCheck.ok) {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: offsetCheck.message };
  }

  const nowIso = new Date().toISOString();
  const guardId = crypto.randomUUID();
  const batchStatements: D1PreparedStatement[] = [
    params.db
      .prepare(
        `INSERT INTO _d1_guards (id, must_be_one)
         SELECT ?, CASE WHEN (SELECT version FROM subscriptions WHERE id = ?) = ? THEN 1 ELSE 0 END`,
      )
      .bind(guardId, params.id, params.expectedVersion),
    params.db
      .prepare(
        `UPDATE subscriptions
         SET name = ?, platform_id = ?, category_id = ?, business_type = ?, billing_mode = ?,
             plan_name = ?, region_code = ?, account_identifier = ?,
             amount_minor = ?, currency_code = ?,
             payment_method_note = ?, auto_renew = ?, lead_days_override = ?,
             due_offset_days_override = ?, renewal_remind_days_override = ?,
             default_account_id = ?, default_channel_id = ?,
             notes = ?, version = version + 1, updated_at = ?
         WHERE id = ? AND version = ?`,
      )
      .bind(
        name,
        nextPlatformId,
        nextCategoryId,
        nextBusinessType,
        nextBillingMode,
        params.planName !== undefined
          ? params.planName.trim().slice(0, 60)
          : existing.plan_name,
        params.regionCode !== undefined ? params.regionCode : existing.region_code,
        params.accountIdentifier !== undefined
          ? params.accountIdentifier.trim().slice(0, 120)
          : existing.account_identifier,
        nextAmountMinor,
        nextCurrencyCode,
        params.paymentMethodNote !== undefined
          ? params.paymentMethodNote.trim().slice(0, 80)
          : existing.payment_method_note,
        params.autoRenew !== undefined
          ? params.autoRenew
            ? 1
            : 0
          : existing.auto_renew,
        leadDaysOverride,
        dueOffsetDaysOverride,
        params.renewalRemindDaysOverride !== undefined
          ? params.renewalRemindDaysOverride
          : existing.renewal_remind_days_override,
        params.defaultAccountId !== undefined
          ? params.defaultAccountId?.trim() || null
          : existing.default_account_id,
        params.defaultChannelId !== undefined
          ? params.defaultChannelId?.trim() || null
          : existing.default_channel_id,
        params.notes !== undefined
          ? params.notes.trim().slice(0, 500)
          : existing.notes,
        nowIso,
        params.id,
        params.expectedVersion,
      ),
  ];

  if (scheduleFieldsChanged && sched) {
    batchStatements.push(
      params.db
        .prepare(
          `UPDATE cycle_schedules
           SET anchor_date = ?, cycle_unit = ?, cycle_interval = ?, next_index = ?, version = version + 1, updated_at = ?
           WHERE id = ?`,
        )
        .bind(
          nextAnchorDate,
          nextCycleUnit,
          nextCycleInterval,
          computedEditSchedule.nextIndex,
          nowIso,
          sched.id,
        ),
    );
  }

  batchStatements.push(
    params.db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(guardId),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "subscription.update",
      entityType: "subscription",
      entityId: params.id,
      summary: `更新订阅资料：${name}`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  );

  try {
    await params.db.batch(batchStatements);
  } catch (err) {
    const msg = err instanceof Error ? err.message.toLowerCase() : "";
    if (msg.includes("check") || msg.includes("constraint")) {
      return { ok: false, code: "CONFLICT", message: "订阅版本冲突，请刷新重试。" };
    }
    throw err;
  }

  return { ok: true };
}

/**
 * Revise future subscription schedule/price without altering already-issued bills (D59, D258).
 */
export async function reviseSubscriptionSchedule(params: {
  db: D1Database;
  id: string;
  expectedVersion: number;
  effectiveFrom: string;
  cycleUnit: string;
  cycleInterval: number;
  amountMinor: number;
  currencyCode: string;
  priceConfirmed: boolean;
  reason?: string;
  requestId: string;
}): Promise<
  | { ok: true }
  | {
      ok: false;
      code: "BAD_INPUT" | "NOT_FOUND" | "CONFLICT" | "UNPROCESSABLE_ENTITY";
      message: string;
    }
> {
  if (!isValidIsoDate(params.effectiveFrom)) {
    return { ok: false, code: "BAD_INPUT", message: "生效日期必须为 yyyy-MM-dd。" };
  }
  if (!isValidCycleUnit(params.cycleUnit)) {
    return { ok: false, code: "BAD_INPUT", message: "无效的周期单位。" };
  }
  if (!Number.isInteger(params.cycleInterval) || params.cycleInterval < 1) {
    return { ok: false, code: "BAD_INPUT", message: "周期步长须为正整数。" };
  }
  if (!validateMinorAmount(params.amountMinor)) {
    return { ok: false, code: "BAD_INPUT", message: "金额不合法。" };
  }

  const sub = await params.db
    .prepare(`SELECT * FROM subscriptions WHERE id = ? LIMIT 1`)
    .bind(params.id)
    .first<SubscriptionRow>();
  if (!sub) {
    return { ok: false, code: "NOT_FOUND", message: "订阅不存在。" };
  }
  if (sub.version !== params.expectedVersion) {
    return { ok: false, code: "CONFLICT", message: "订阅版本冲突，请刷新重试。" };
  }

  const sched = await params.db
    .prepare(
      `SELECT * FROM cycle_schedules WHERE subject_type = 'subscription' AND subject_id = ? LIMIT 1`,
    )
    .bind(params.id)
    .first<{
      id: string;
      anchor_date: string;
      cycle_unit: string;
      cycle_interval: number;
      last_issued_start_date: string | null;
    }>();

  if (!sched) {
    return { ok: false, code: "NOT_FOUND", message: "订阅周期计划不存在。" };
  }

  const cycleChanged =
    sched.cycle_unit !== params.cycleUnit ||
    sched.cycle_interval !== params.cycleInterval;
  if (cycleChanged && !params.priceConfirmed) {
    return {
      ok: false,
      code: "UNPROCESSABLE_ENTITY",
      message: "变更周期必须勾选确认每期价格 (priceConfirmed)。",
    };
  }

  if (
    sched.last_issued_start_date &&
    params.effectiveFrom <= sched.last_issued_start_date
  ) {
    return {
      ok: false,
      code: "UNPROCESSABLE_ENTITY",
      message: `新周期生效日必须晚于已出账期起始日 (${sched.last_issued_start_date})，不会静默修改已出账单。`,
    };
  }

  const nextAmount = sub.billing_mode === "free" ? 0 : params.amountMinor;
  const nowIso = new Date().toISOString();
  const guardId = crypto.randomUUID();

  try {
    await params.db.batch([
      params.db
        .prepare(
          `INSERT INTO _d1_guards (id, must_be_one)
           SELECT ?, CASE WHEN (SELECT version FROM subscriptions WHERE id = ?) = ? THEN 1 ELSE 0 END`,
        )
        .bind(guardId, params.id, params.expectedVersion),
      params.db
        .prepare(
          `INSERT INTO cycle_revisions (
             id, schedule_id, effective_from, prev_anchor_date, prev_unit, prev_interval,
             new_anchor_date, new_unit, new_interval, new_amount_minor, new_currency_code,
             price_confirmed, reason, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          `rev_${crypto.randomUUID().slice(0, 8)}`,
          sched.id,
          params.effectiveFrom,
          sched.anchor_date,
          sched.cycle_unit,
          sched.cycle_interval,
          params.effectiveFrom,
          params.cycleUnit,
          params.cycleInterval,
          nextAmount,
          params.currencyCode.trim().toUpperCase(),
          params.priceConfirmed ? 1 : 0,
          (params.reason ?? "").trim().slice(0, 200),
          nowIso,
        ),
      params.db
        .prepare(
          `UPDATE cycle_schedules
           SET anchor_date = ?, cycle_unit = ?, cycle_interval = ?, next_index = 0,
               version = version + 1, updated_at = ?
           WHERE id = ?`,
        )
        .bind(
          params.effectiveFrom,
          params.cycleUnit,
          params.cycleInterval,
          nowIso,
          sched.id,
        ),
      params.db
        .prepare(
          `UPDATE subscriptions
           SET amount_minor = ?, currency_code = ?, version = version + 1, updated_at = ?
           WHERE id = ? AND version = ?`,
        )
        .bind(
          nextAmount,
          params.currencyCode.trim().toUpperCase(),
          nowIso,
          params.id,
          params.expectedVersion,
        ),
      params.db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(guardId),
      prepareAuditStatement(params.db, {
        actor: "owner",
        action: "subscription.revise_schedule",
        entityType: "subscription",
        entityId: params.id,
        summary: `修订订阅未来周期自 ${params.effectiveFrom} 起 (${params.cycleInterval} ${params.cycleUnit})`,
        requestId: params.requestId,
        createdAt: nowIso,
      }),
    ]);
  } catch (err) {
    const msg = err instanceof Error ? err.message.toLowerCase() : "";
    if (msg.includes("check") || msg.includes("constraint")) {
      return { ok: false, code: "CONFLICT", message: "订阅版本冲突，请刷新重试。" };
    }
    throw err;
  }

  return { ok: true };
}

export async function pauseSubscription(params: {
  db: D1Database;
  id: string;
  expectedVersion: number;
  requestId: string;
}): Promise<
  | { ok: true }
  | { ok: false; code: "NOT_FOUND" | "CONFLICT" | "UNPROCESSABLE_ENTITY"; message: string }
> {
  const sub = await params.db
    .prepare(`SELECT id, status, version, name FROM subscriptions WHERE id = ? LIMIT 1`)
    .bind(params.id)
    .first<{ id: string; status: SubscriptionStatus; version: number; name: string }>();

  if (!sub) return { ok: false, code: "NOT_FOUND", message: "订阅不存在。" };
  if (sub.version !== params.expectedVersion) {
    return { ok: false, code: "CONFLICT", message: "订阅版本冲突，请刷新重试。" };
  }
  if (sub.status !== "active") {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "仅运行中的订阅可暂停。" };
  }

  const nowIso = new Date().toISOString();
  const guardId = crypto.randomUUID();
  await params.db.batch([
    params.db
      .prepare(
        `INSERT INTO _d1_guards (id, must_be_one)
         SELECT ?, CASE WHEN (SELECT version FROM subscriptions WHERE id = ?) = ? THEN 1 ELSE 0 END`,
      )
      .bind(guardId, params.id, params.expectedVersion),
    params.db
      .prepare(
        `UPDATE subscriptions SET status = 'paused', version = version + 1, updated_at = ? WHERE id = ?`,
      )
      .bind(nowIso, params.id),
    params.db
      .prepare(
        `UPDATE cycle_schedules SET status = 'paused', version = version + 1, updated_at = ?
         WHERE subject_type = 'subscription' AND subject_id = ?`,
      )
      .bind(nowIso, params.id),
    params.db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(guardId),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "subscription.pause",
      entityType: "subscription",
      entityId: params.id,
      summary: `暂停订阅：${sub.name}`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);
  return { ok: true };
}

export async function resumeSubscription(params: {
  db: D1Database;
  id: string;
  resumeAnchorDate: string;
  expectedVersion: number;
  requestId: string;
}): Promise<
  | { ok: true }
  | {
      ok: false;
      code: "BAD_INPUT" | "NOT_FOUND" | "CONFLICT" | "UNPROCESSABLE_ENTITY";
      message: string;
    }
> {
  if (!isValidIsoDate(params.resumeAnchorDate)) {
    return { ok: false, code: "BAD_INPUT", message: "恢复后账单日期必须为 yyyy-MM-dd。" };
  }

  const sub = await params.db
    .prepare(`SELECT id, status, version, name FROM subscriptions WHERE id = ? LIMIT 1`)
    .bind(params.id)
    .first<{ id: string; status: SubscriptionStatus; version: number; name: string }>();

  if (!sub) return { ok: false, code: "NOT_FOUND", message: "订阅不存在。" };
  if (sub.version !== params.expectedVersion) {
    return { ok: false, code: "CONFLICT", message: "订阅版本冲突，请刷新重试。" };
  }
  if (sub.status !== "paused") {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "仅已暂停的订阅可恢复。" };
  }

  const nowIso = new Date().toISOString();
  const guardId = crypto.randomUUID();
  await params.db.batch([
    params.db
      .prepare(
        `INSERT INTO _d1_guards (id, must_be_one)
         SELECT ?, CASE WHEN (SELECT version FROM subscriptions WHERE id = ?) = ? THEN 1 ELSE 0 END`,
      )
      .bind(guardId, params.id, params.expectedVersion),
    params.db
      .prepare(
        `UPDATE subscriptions SET status = 'active', version = version + 1, updated_at = ? WHERE id = ?`,
      )
      .bind(nowIso, params.id),
    params.db
      .prepare(
        `UPDATE cycle_schedules
         SET anchor_date = ?, next_index = 0, status = 'active', version = version + 1, updated_at = ?
         WHERE subject_type = 'subscription' AND subject_id = ?`,
      )
      .bind(params.resumeAnchorDate, nowIso, params.id),
    params.db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(guardId),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "subscription.resume",
      entityType: "subscription",
      entityId: params.id,
      summary: `恢复订阅 ${sub.name}，新账单日期 ${params.resumeAnchorDate}`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);
  return { ok: true };
}

export async function archiveSubscription(params: {
  db: D1Database;
  id: string;
  expectedVersion: number;
  requestId: string;
}): Promise<
  | { ok: true }
  | { ok: false; code: "NOT_FOUND" | "CONFLICT" | "UNPROCESSABLE_ENTITY"; message: string }
> {
  const sub = await params.db
    .prepare(`SELECT id, status, version, name FROM subscriptions WHERE id = ? LIMIT 1`)
    .bind(params.id)
    .first<{ id: string; status: SubscriptionStatus; version: number; name: string }>();

  if (!sub) return { ok: false, code: "NOT_FOUND", message: "订阅不存在。" };
  if (sub.version !== params.expectedVersion) {
    return { ok: false, code: "CONFLICT", message: "订阅版本冲突，请刷新重试。" };
  }
  if (sub.status === "archived") {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "订阅已归档。" };
  }

  const nowIso = new Date().toISOString();
  const guardId = crypto.randomUUID();
  await params.db.batch([
    params.db
      .prepare(
        `INSERT INTO _d1_guards (id, must_be_one)
         SELECT ?, CASE WHEN (SELECT version FROM subscriptions WHERE id = ?) = ? THEN 1 ELSE 0 END`,
      )
      .bind(guardId, params.id, params.expectedVersion),
    params.db
      .prepare(
        `UPDATE subscriptions SET status = 'archived', version = version + 1, updated_at = ? WHERE id = ?`,
      )
      .bind(nowIso, params.id),
    params.db
      .prepare(
        `UPDATE cycle_schedules SET status = 'ended', version = version + 1, updated_at = ?
         WHERE subject_type = 'subscription' AND subject_id = ?`,
      )
      .bind(nowIso, params.id),
    params.db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(guardId),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "subscription.archive",
      entityType: "subscription",
      entityId: params.id,
      summary: `归档订阅：${sub.name}（保留全部历史）`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);
  return { ok: true };
}

/**
 * Restore an archived subscription back to active without generating a flood of past bills.
 */
export async function unarchiveSubscription(params: {
  db: D1Database;
  id: string;
  expectedVersion: number;
  requestId: string;
}): Promise<
  | { ok: true }
  | { ok: false; code: "NOT_FOUND" | "CONFLICT" | "UNPROCESSABLE_ENTITY"; message: string }
> {
  const sub = await params.db
    .prepare(
      `SELECT id, status, version, name, billing_mode FROM subscriptions WHERE id = ? LIMIT 1`,
    )
    .bind(params.id)
    .first<{
      id: string;
      status: SubscriptionStatus;
      version: number;
      name: string;
      billing_mode: BillingMode;
    }>();

  if (!sub) return { ok: false, code: "NOT_FOUND", message: "订阅不存在。" };
  if (sub.version !== params.expectedVersion) {
    return { ok: false, code: "CONFLICT", message: "订阅版本冲突，请刷新重试。" };
  }
  if (sub.status !== "archived") {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "仅已归档的订阅可恢复。" };
  }

  const sched = await params.db
    .prepare(
      `SELECT id, anchor_date, cycle_unit, cycle_interval, next_index,
              last_issued_start_date, timezone_snapshot
       FROM cycle_schedules
       WHERE subject_type = 'subscription' AND subject_id = ?
       LIMIT 1`,
    )
    .bind(params.id)
    .first<{
      id: string;
      anchor_date: string;
      cycle_unit: CycleUnit;
      cycle_interval: number;
      next_index: number;
      last_issued_start_date: string | null;
      timezone_snapshot: string;
    }>();

  const nowIso = new Date().toISOString();
  const guardId = crypto.randomUUID();
  const statements: D1PreparedStatement[] = [
    params.db
      .prepare(
        `INSERT INTO _d1_guards (id, must_be_one)
         SELECT ?, CASE WHEN (SELECT version FROM subscriptions WHERE id = ?) = ? THEN 1 ELSE 0 END`,
      )
      .bind(guardId, params.id, params.expectedVersion),
    params.db
      .prepare(
        `UPDATE subscriptions SET status = 'active', version = version + 1, updated_at = ? WHERE id = ? AND version = ?`,
      )
      .bind(nowIso, params.id, params.expectedVersion),
  ];

  if (sched) {
    if (sub.billing_mode === "recurring") {
      const localToday = getLocalDateInTimezone(sched.timezone_snapshot);
      let nextIdx = computeInitialScheduleIndex({
        anchorDate: sched.anchor_date,
        unit: sched.cycle_unit,
        interval: sched.cycle_interval,
        referenceToday: localToday,
        advancePastPeriods: true,
      }).nextIndex;
      if (nextIdx < sched.next_index) {
        nextIdx = sched.next_index;
      }
      if (sched.last_issued_start_date) {
        while (
          computeOccurrenceStart(
            sched.anchor_date,
            sched.cycle_unit,
            sched.cycle_interval,
            nextIdx,
          ) <= sched.last_issued_start_date
        ) {
          nextIdx += 1;
        }
      }
      statements.push(
        params.db
          .prepare(
            `UPDATE cycle_schedules
             SET status = 'active', next_index = ?, version = version + 1, updated_at = ?
             WHERE id = ?`,
          )
          .bind(nextIdx, nowIso, sched.id),
      );
    } else {
      const keepEnded =
        (sub.billing_mode === "one_time" || sub.billing_mode === "lifetime") &&
        sched.last_issued_start_date !== null;
      statements.push(
        params.db
          .prepare(
            `UPDATE cycle_schedules
             SET status = ?, version = version + 1, updated_at = ?
             WHERE id = ?`,
          )
          .bind(keepEnded ? "ended" : "active", nowIso, sched.id),
      );
    }
  }

  statements.push(
    params.db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(guardId),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "subscription.unarchive",
      entityType: "subscription",
      entityId: params.id,
      summary: `恢复已归档订阅：${sub.name}`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  );

  await params.db.batch(statements);
  return { ok: true };
}

/**
 * Permanently delete a subscription only when it has no linked car or bills.
 */
export async function deleteSubscription(params: {
  db: D1Database;
  id: string;
  expectedVersion: number;
  requestId: string;
}): Promise<
  | { ok: true }
  | { ok: false; code: "NOT_FOUND" | "CONFLICT" | "UNPROCESSABLE_ENTITY"; message: string }
> {
  const sub = await params.db
    .prepare(`SELECT id, status, version, name FROM subscriptions WHERE id = ? LIMIT 1`)
    .bind(params.id)
    .first<{ id: string; status: SubscriptionStatus; version: number; name: string }>();

  if (!sub) return { ok: false, code: "NOT_FOUND", message: "订阅不存在。" };
  if (sub.version !== params.expectedVersion) {
    return { ok: false, code: "CONFLICT", message: "订阅版本冲突，请刷新重试。" };
  }

  const [carRow, billSummaryRow] = await Promise.all([
    params.db
      .prepare(`SELECT id FROM cars WHERE subscription_id = ? LIMIT 1`)
      .bind(params.id)
      .first<{ id: string }>(),
    params.db
      .prepare(
        `SELECT
           COUNT(CASE WHEN status <> 'voided' OR net_settled_minor <> 0 THEN 1 END) AS blocking_cnt,
           COUNT(CASE WHEN EXISTS(SELECT 1 FROM payment_claims pc WHERE pc.bill_id = bills.id AND pc.status = 'pending') THEN 1 END) AS pending_claim_cnt
         FROM bills
         WHERE subject_type = 'subscription' AND subject_id = ?`,
      )
      .bind(params.id)
      .first<{ blocking_cnt: number; pending_claim_cnt: number }>(),
  ]);

  if (carRow) {
    return {
      ok: false,
      code: "UNPROCESSABLE_ENTITY",
      message: "该订阅已关联合租车，无法直接删除；请先处理合租车，或改用「归档」。",
    };
  }
  const blockingCount = billSummaryRow?.blocking_cnt ?? 0;
  const pendingClaimCount = billSummaryRow?.pending_claim_cnt ?? 0;
  if (blockingCount > 0 || pendingClaimCount > 0) {
    return {
      ok: false,
      code: "UNPROCESSABLE_ENTITY",
      message: `该订阅仍有 ${blockingCount} 笔未作废或已结算的历史账单，不可直接删除；请先在「账单」页作废对应账单（已产生收付款需先冲销退款），或改用「归档」。`,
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
             WHEN (SELECT version FROM subscriptions WHERE id = ?) = ?
              AND (
                SELECT COUNT(*) FROM bills
                WHERE subject_type = 'subscription' AND subject_id = ?
                  AND (status <> 'voided' OR net_settled_minor <> 0)
              ) = 0
             THEN 1 ELSE 0 END`,
        )
        .bind(guardId, params.id, params.expectedVersion, params.id),
      params.db
        .prepare(
          `DELETE FROM cycle_revisions
           WHERE schedule_id IN (
             SELECT id FROM cycle_schedules WHERE subject_type = 'subscription' AND subject_id = ?
           )`,
        )
        .bind(params.id),
      params.db
        .prepare(`DELETE FROM cycle_schedules WHERE subject_type = 'subscription' AND subject_id = ?`)
        .bind(params.id),
      params.db
        .prepare(`DELETE FROM subscriptions WHERE id = ? AND version = ?`)
        .bind(params.id, params.expectedVersion),
      params.db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(guardId),
      prepareAuditStatement(params.db, {
        actor: "owner",
        action: "subscription.delete",
        entityType: "subscription",
        entityId: params.id,
        summary: `删除订阅：${sub.name}`,
        requestId: params.requestId,
        createdAt: nowIso,
      }),
    ]);
  } catch (err) {
    const msg = err instanceof Error ? err.message.toLowerCase() : "";
    if (msg.includes("check") || msg.includes("constraint")) {
      return { ok: false, code: "CONFLICT", message: "订阅版本冲突，请刷新重试。" };
    }
    throw err;
  }

  return { ok: true };
}
