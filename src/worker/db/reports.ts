import { convertMinorByRate } from "../../domain/bills/accounting";
import {
  addDays,
  computeCyclePeriod,
  getLocalDateInTimezone,
  type CycleUnit,
} from "../../domain/cycles/calendar";
import {
  addToStratified,
  allocateAmountByOverlapDays,
  buildCalendarBuckets,
  buildForecastMonths,
  computeCoverageRatioPercent,
  createEmptyStratified,
  getMonthBounds,
} from "../../domain/reporting/finance";
import { formatMinorAmount } from "../../domain/notifications/templates";
import type {
  AgendaKindFilter,
  AgendaTimelineItem,
  BusinessType,
  CurrencyAmountSummary,
  DashboardAccountSnapshot,
  DashboardOverviewData,
  DerivedTodoItem,
  FinanceBasis,
  FinanceBucketItem,
  FinanceDimensionRow,
  FinanceForecastMonthItem,
  FinancialReportData,
  SettlementSource,
} from "../../shared/api";
import type { WorkerBindings } from "../env";
import { computeAccountForecastFromDb, listAccounts } from "./accounts";
import { readInstallationState } from "./installation";
import { readPreferences } from "./settings";
import { getOutboxCounts, readHeartbeatSummary } from "./telegram";
import { readEffectiveCurrencyRates } from "./weightedRates";

interface SettlementJoinRow {
  settlement_id: string;
  kind: "payment" | "refund" | "correction";
  signed_bill_minor: number;
  bill_currency_code: string;
  source: SettlementSource;
  occurred_at: string;
  account_id: string | null;
  account_name: string | null;
  base_cost_minor: number | null;
  signed_account_minor: number | null;
  account_currency_code: string | null;
  fee_minor: number;
  fee_cost_minor: number | null;
  base_cost_currency_code: string | null;
  direction: "payable" | "receivable";
  subject_type: "subscription" | "membership";
  service_start_date: string;
  service_end_date: string | null;
  bill_status: string;
  sub_id: string;
  sub_name: string;
  business_type: BusinessType;
  billing_mode: string;
  platform_id: string | null;
  platform_name: string | null;
  category_id: string | null;
  category_name: string | null;
}

interface RechargeLedgerRow {
  signed_minor: number;
  currency_code: string;
  purchase_cost_minor: number | null;
  purchase_cost_currency_code: string | null;
  occurred_at: string;
}

function convertToBase(params: {
  minor: number;
  currency: string;
  baseCurrency: string;
  minorUnitsMap: ReadonlyMap<string, number>;
  rateMap: ReadonlyMap<string, string>;
  snapshotBaseMinor?: number | null;
  snapshotBaseCurrency?: string | null;
  billSignedTotalMinor?: number;
}): number | null {
  if (
    params.snapshotBaseMinor !== undefined &&
    params.snapshotBaseMinor !== null &&
    params.snapshotBaseCurrency === params.baseCurrency &&
    params.billSignedTotalMinor !== undefined &&
    params.billSignedTotalMinor !== 0
  ) {
    // Preserve exact historical base_cost_minor snapshot, keeping sign consistent with refund/payment
    const sign = params.minor < 0 ? -1 : 1;
    const absSnap = Math.abs(params.snapshotBaseMinor);
    if (Math.abs(params.minor) === Math.abs(params.billSignedTotalMinor)) {
      return sign * absSnap;
    }
    const prop = Number(
      (BigInt(absSnap) * BigInt(Math.abs(params.minor))) /
        BigInt(Math.abs(params.billSignedTotalMinor)),
    );
    return sign * prop;
  }

  if (params.currency === params.baseCurrency) {
    return params.minor;
  }
  const rate = params.rateMap.get(`${params.currency}->${params.baseCurrency}`);
  if (!rate) return null;

  const fromUnits = params.minorUnitsMap.get(params.currency) ?? 2;
  const toUnits = params.minorUnitsMap.get(params.baseCurrency) ?? 2;
  return convertMinorByRate(params.minor, fromUnits, toUnits, rate);
}

export async function computeFinancialReport(
  db: D1Database,
  params: {
    basis?: FinanceBasis;
    granularity?: "month" | "quarter" | "year";
    startDate?: string;
    endDate?: string;
    forecastMonths?: number;
    platformId?: string | null;
    categoryId?: string | null;
    businessType?: BusinessType | null;
    accountId?: string | null;
  } = {},
): Promise<FinancialReportData> {
  const prefs = await readPreferences(db);
  const localToday = getLocalDateInTimezone(prefs.timezone);
  const monthBounds = getMonthBounds(localToday);
  const basis: FinanceBasis = params.basis ?? "accrual";
  const granularity = params.granularity ?? "month";
  const startDate = params.startDate ?? `${localToday.slice(0, 4)}-01-01`;
  const endDate = params.endDate ?? monthBounds.lastDayInclusive;
  const forecastMonths = Math.min(Math.max(params.forecastMonths ?? 6, 1), 12);

  const reportBuckets = buildCalendarBuckets(granularity, startDate, endDate);
  const rangeStart = reportBuckets[0]?.startDate ?? startDate;
  const rangeEnd = reportBuckets[reportBuckets.length - 1]?.endDate ?? addDays(endDate, 1);
  const [currenciesRes, settlementsRes, rechargesRes] = await Promise.all([
    db.prepare(`SELECT code, minor_units FROM reference_currencies`).all<{
      code: string;
      minor_units: number;
    }>(),
    db
      .prepare(
        `SELECT st.id AS settlement_id, st.kind, st.signed_bill_minor, st.bill_currency_code,
                st.source, st.occurred_at, ca.account_id, pa.name AS account_name,
                ca.base_cost_minor, ca.base_cost_currency_code, ca.signed_account_minor, ca.account_currency_code, ca.fee_minor,
                (SELECT purchase_cost_minor FROM account_ledger l WHERE l.source_type = 'settlement' AND l.source_id = st.id AND l.kind = 'fee' AND l.purchase_cost_currency_code = 'CNY' LIMIT 1) AS fee_cost_minor,
                b.direction, b.subject_type, b.service_start_date, b.service_end_date,
                b.status AS bill_status,
                s.id AS sub_id, s.name AS sub_name, s.business_type, s.billing_mode,
                s.platform_id, rp.name AS platform_name,
                s.category_id, rc.name AS category_name
         FROM settlements st
         INNER JOIN bills b ON b.id = st.bill_id
         LEFT JOIN cash_allocations ca ON ca.settlement_id = st.id
         LEFT JOIN payment_accounts pa ON pa.id = ca.account_id
         LEFT JOIN memberships mship ON b.subject_type = 'membership' AND mship.id = b.subject_id
         LEFT JOIN cars c ON c.id = COALESCE(b.car_id, mship.car_id)
         INNER JOIN subscriptions s ON s.id = CASE
           WHEN b.subject_type = 'subscription' THEN b.subject_id
           ELSE c.subscription_id
         END
         LEFT JOIN reference_platforms rp ON rp.id = s.platform_id
         LEFT JOIN reference_categories rc ON rc.id = s.category_id
         WHERE b.status <> 'voided'
           AND ((? = 'cash' AND st.occurred_at >= ? AND st.occurred_at < ?)
             OR (? <> 'cash' AND b.service_start_date < ? AND COALESCE(b.service_end_date, b.service_start_date) >= ?))
           AND (? IS NULL OR s.platform_id = ?) AND (? IS NULL OR s.category_id = ?)
           AND (? IS NULL OR s.business_type = ?) AND (? IS NULL OR ca.account_id = ?)`,
      )
      .bind(basis, addDays(rangeStart, -1), addDays(rangeEnd, 1), basis, rangeEnd, rangeStart,
        params.platformId ?? null, params.platformId ?? null, params.categoryId ?? null, params.categoryId ?? null,
        params.businessType ?? null, params.businessType ?? null, params.accountId ?? null, params.accountId ?? null)
      .all<SettlementJoinRow>(),
    db
      .prepare(
        `SELECT signed_minor, currency_code, purchase_cost_minor, purchase_cost_currency_code, occurred_at
         FROM account_ledger
         WHERE kind = 'recharge' AND occurred_at >= ? AND occurred_at < ? AND (? IS NULL OR account_id = ?)`,
      )
      .bind(addDays(rangeStart, -1), addDays(rangeEnd, 1), params.accountId ?? null, params.accountId ?? null)
      .all<RechargeLedgerRow>(),
  ]);

  const minorUnitsMap = new Map(currenciesRes.results.map((c) => [c.code, c.minor_units]));
  const effectiveRates = await readEffectiveCurrencyRates(db, "CNY");
  const rateMap = effectiveRates.rateMap;
  const baseCurrency = "CNY";
  const baseMinorUnits = minorUnitsMap.get(baseCurrency) ?? 2;

  const buckets = reportBuckets;
  const bucketState = new Map<
    string,
    {
      def: (typeof buckets)[number];
      costBase: ReturnType<typeof createEmptyStratified>;
      netIncomeBase: ReturnType<typeof createEmptyStratified>;
      rechargeBaseMinor: number;
      incompleteConversion: boolean;
      nativeMap: Map<string, CurrencyAmountSummary>;
    }
  >();

  for (const b of buckets) {
    bucketState.set(b.bucketKey, {
      def: b,
      costBase: createEmptyStratified(),
      netIncomeBase: createEmptyStratified(),
      rechargeBaseMinor: 0,
      incompleteConversion: false,
      nativeMap: new Map(),
    });
  }

  const getNativeBucket = (
    map: Map<string, CurrencyAmountSummary>,
    code: string,
  ): CurrencyAmountSummary => {
    const existing = map.get(code);
    if (existing) return existing;
    const created: CurrencyAmountSummary = {
      currencyCode: code,
      minorUnits: minorUnitsMap.get(code) ?? 2,
      cost: createEmptyStratified(),
      netIncome: createEmptyStratified(),
      selfCostMinor: 0,
      rechargeMinor: 0,
    };
    map.set(code, created);
    return created;
  };

  const summaryNativeMap = new Map<string, CurrencyAmountSummary>();
  const summaryCostBase = createEmptyStratified();
  const summaryIncomeBase = createEmptyStratified();
  let summaryIncomplete = false;
  let summaryRechargeBase = 0;

  type DimAcc = {
    id: string;
    name: string;
    costBase: number;
    incomeBase: number;
    hasCostBase: boolean;
    hasIncomeBase: boolean;
    unconverted: Map<string, { cost: number; income: number }>;
  };
  const dimPlat = new Map<string, DimAcc>();
  const dimCat = new Map<string, DimAcc>();
  const dimBiz = new Map<string, DimAcc>();
  const dimAcct = new Map<string, DimAcc>();

  const touchDim = (
    map: Map<string, DimAcc>,
    id: string,
    name: string,
    dir: "payable" | "receivable",
    nativeCur: string,
    nativeMinor: number,
    baseMinor: number | null,
  ) => {
    let acc = map.get(id);
    if (!acc) {
      acc = {
        id,
        name,
        costBase: 0,
        incomeBase: 0,
        hasCostBase: true,
        hasIncomeBase: true,
        unconverted: new Map(),
      };
      map.set(id, acc);
    }
    if (baseMinor !== null) {
      if (dir === "payable") acc.costBase += baseMinor;
      else acc.incomeBase += baseMinor;
    } else {
      if (dir === "payable") acc.hasCostBase = false;
      else acc.hasIncomeBase = false;
      const u = acc.unconverted.get(nativeCur) ?? { cost: 0, income: 0 };
      if (dir === "payable") u.cost += nativeMinor;
      else u.income += nativeMinor;
      acc.unconverted.set(nativeCur, u);
    }
  };

  for (const row of settlementsRes.results) {
    if (params.platformId && row.platform_id !== params.platformId) continue;
    if (params.categoryId && row.category_id !== params.categoryId) continue;
    if (params.businessType && row.business_type !== params.businessType) continue;
    if (params.accountId && row.account_id !== params.accountId) continue;

    const occurredDate = getLocalDateInTimezone(prefs.timezone, new Date(row.occurred_at));
    const allocationPeriod = {
      periodStart: basis === "cash" ? occurredDate : row.service_start_date,
      periodEnd: basis === "cash" ? null : row.service_end_date,
      isOneTimeOrPoint: basis === "cash" || row.billing_mode === "one_time" || !row.service_end_date,
      buckets,
    };
    const allocMap = allocateAmountByOverlapDays({ ...allocationPeriod, totalMinor: row.signed_bill_minor });
    const principalCost = row.base_cost_currency_code === "CNY" && row.base_cost_minor !== null
      ? Math.abs(row.base_cost_minor)
      : row.account_currency_code === "CNY" && row.signed_account_minor !== null
        ? Math.abs(row.signed_account_minor)
        : row.bill_currency_code === "CNY" && (!row.account_currency_code || row.account_currency_code === "CNY") ? Math.abs(row.signed_bill_minor) : null;
    const fee = row.fee_minor > 0 ? (row.fee_cost_minor ?? (row.account_currency_code === "CNY" ? row.fee_minor : null)) : 0;
    const signedPrincipal = Math.sign(row.signed_bill_minor) * (principalCost ?? 0);
    const signedFee = (row.kind === "correction" ? -1 : 1) * (fee ?? 0);
    const historicalCost = principalCost === null || fee === null ? null
      : row.direction === "payable" ? signedPrincipal + signedFee : signedPrincipal - signedFee;
    const baseAllocMap = historicalCost === null ? null : allocateAmountByOverlapDays({
      ...allocationPeriod, totalMinor: historicalCost,
    });

    for (const [bKey, allocatedMinor] of allocMap.entries()) {
      const st = bucketState.get(bKey);
      if (!st) continue;
      const baseConverted = baseAllocMap?.get(bKey) ?? (baseAllocMap ? 0 : null);

      const nativeBucket = getNativeBucket(st.nativeMap, row.bill_currency_code);
      const nativeSummary = getNativeBucket(summaryNativeMap, row.bill_currency_code);

      if (row.direction === "payable") {
        addToStratified(nativeBucket.cost, row.source, allocatedMinor);
        addToStratified(nativeSummary.cost, row.source, allocatedMinor);
        if (baseConverted !== null) {
          addToStratified(st.costBase, row.source, baseConverted);
          addToStratified(summaryCostBase, row.source, baseConverted);
        } else {
          st.incompleteConversion = true;
          summaryIncomplete = true;
        }
      } else {
        addToStratified(nativeBucket.netIncome, row.source, allocatedMinor);
        addToStratified(nativeSummary.netIncome, row.source, allocatedMinor);
        if (baseConverted !== null) {
          addToStratified(st.netIncomeBase, row.source, baseConverted);
          addToStratified(summaryIncomeBase, row.source, baseConverted);
        } else {
          st.incompleteConversion = true;
          summaryIncomplete = true;
        }
      }

      touchDim(
        dimPlat,
        row.platform_id ?? "_none",
        row.platform_name ?? "未指定平台",
        row.direction,
        row.bill_currency_code,
        allocatedMinor,
        baseConverted,
      );
      touchDim(
        dimCat,
        row.category_id ?? "_none",
        row.category_name ?? "未分类",
        row.direction,
        row.bill_currency_code,
        allocatedMinor,
        baseConverted,
      );
      const bizLabel =
        row.business_type === "personal"
          ? "个人订阅"
          : row.business_type === "shared_host"
            ? "我开的车"
            : "我上的车";
      touchDim(
        dimBiz,
        row.business_type,
        bizLabel,
        row.direction,
        row.bill_currency_code,
        allocatedMinor,
        baseConverted,
      );
      touchDim(
        dimAcct,
        row.account_id ?? "_unknown",
        row.account_name ?? "未知/未关联账户",
        row.direction,
        row.bill_currency_code,
        allocatedMinor,
        baseConverted,
      );
    }
  }

  // Separate recharge cashflow metric (NEVER added to subscription cost D107/D125)
  for (const r of rechargesRes.results) {
    const d = getLocalDateInTimezone(prefs.timezone, new Date(r.occurred_at));
    for (const b of buckets) {
      if (d >= b.startDate && d < b.endDate) {
        const st = bucketState.get(b.bucketKey);
        if (st) {
          const nativeBucket = getNativeBucket(st.nativeMap, r.currency_code);
          const nativeSummary = getNativeBucket(summaryNativeMap, r.currency_code);
          nativeBucket.rechargeMinor += r.signed_minor;
          nativeSummary.rechargeMinor += r.signed_minor;
          const conv = r.purchase_cost_currency_code === "CNY" && r.purchase_cost_minor !== null
            ? r.purchase_cost_minor : r.currency_code === "CNY" ? r.signed_minor : null;
          if (conv !== null) {
            st.rechargeBaseMinor += conv;
            summaryRechargeBase += conv;
          } else {
            st.incompleteConversion = true;
            summaryIncomplete = true;
          }
        }
        break;
      }
    }
  }

  const finalizeNative = (map: Map<string, CurrencyAmountSummary>): CurrencyAmountSummary[] =>
    Array.from(map.values()).map((c) => ({
      ...c,
      selfCostMinor: c.cost.totalMinor - c.netIncome.totalMinor,
    }));

  const finalizedBuckets: FinanceBucketItem[] = Array.from(bucketState.values()).map((st) => {
    const unconverted = finalizeNative(st.nativeMap).filter(
      (c) =>
        c.currencyCode !== baseCurrency &&
        st.incompleteConversion,
    );
    const selfCost = st.incompleteConversion
      ? null
      : st.costBase.totalMinor - st.netIncomeBase.totalMinor;
    return {
      bucketKey: st.def.bucketKey,
      label: st.def.label,
      startDate: st.def.startDate,
      endDate: st.def.endDate,
      baseCurrency,
      costBase: st.costBase,
      netIncomeBase: st.netIncomeBase,
      selfCostBaseMinor: selfCost,
      coverageRatioPercent: st.incompleteConversion
        ? null
        : computeCoverageRatioPercent(st.costBase.totalMinor, st.netIncomeBase.totalMinor),
      unconvertedCurrencies: unconverted,
      rechargeBaseMinor: st.rechargeBaseMinor,
      incompleteConversion: st.incompleteConversion,
    };
  });

  const finalizeDims = (map: Map<string, DimAcc>): FinanceDimensionRow[] =>
    Array.from(map.values()).map((d) => ({
      dimensionId: d.id,
      dimensionName: d.name,
      baseCostMinor: d.hasCostBase ? d.costBase : null,
      baseIncomeMinor: d.hasIncomeBase ? d.incomeBase : null,
      unconvertedSummary: Array.from(d.unconverted.entries()).map(([cur, v]) => {
        const u = minorUnitsMap.get(cur) ?? 2;
        return `${cur}: 成本 ${formatMinorAmount(v.cost, cur, u)} / 收入 ${formatMinorAmount(v.income, cur, u)}`;
      }),
    }));

  // 1..12 month forward financial forecast from active recurring schedules (D122)
  const fBuckets = buildForecastMonths(localToday, forecastMonths);
  const fRangeEnd = fBuckets[fBuckets.length - 1]?.endDate ?? addDays(localToday, 30);

  const [subScheds, mshipScheds] = await Promise.all([
    db
      .prepare(
        `SELECT cs.anchor_date, cs.cycle_unit, cs.cycle_interval, cs.next_index, s.id AS subject_id,
                COALESCE(s.due_offset_days_override, ?) AS due_offset, s.amount_minor, s.currency_code, s.billing_mode, s.business_type,
                s.platform_id, s.category_id, s.default_account_id
         FROM cycle_schedules cs
         INNER JOIN subscriptions s ON s.id = cs.subject_id
         WHERE cs.subject_type = 'subscription'
           AND cs.status = 'active'
           AND s.status = 'active'
           AND s.billing_mode = 'recurring'`,
      )
      .bind(prefs.defaultDueOffsetDays)
      .all<{
        subject_id: string;
        due_offset: number;
        anchor_date: string;
        cycle_unit: CycleUnit;
        cycle_interval: number;
        next_index: number;
        amount_minor: number;
        currency_code: string;
        billing_mode: string;
        business_type: BusinessType;
        platform_id: string | null;
        category_id: string | null;
        default_account_id: string | null;
      }>(),
    db
      .prepare(
        `SELECT cs.anchor_date, cs.cycle_unit, cs.cycle_interval, cs.next_index, m.id AS subject_id,
                COALESCE(m.due_offset_days_override, c.due_offset_days_override, s.due_offset_days_override, ?) AS due_offset, m.leave_effective_date, COALESCE(m.price_minor_override, c.default_amount_minor) AS effective_amount,
                COALESCE(m.currency_override, c.currency_code) AS effective_currency,
                s.business_type, s.platform_id, s.category_id, s.default_account_id
         FROM cycle_schedules cs
         INNER JOIN memberships m ON m.id = cs.subject_id
         INNER JOIN cars c ON c.id = m.car_id
         INNER JOIN subscriptions s ON s.id = c.subscription_id
         WHERE cs.subject_type = 'membership'
           AND cs.status = 'active'
           AND m.status = 'active'
           AND s.status = 'active'`,
      )
      .bind(prefs.defaultDueOffsetDays)
      .all<{
        subject_id: string;
        due_offset: number;
        anchor_date: string;
        cycle_unit: CycleUnit;
        cycle_interval: number;
        next_index: number;
        leave_effective_date: string | null;
        effective_amount: number;
        effective_currency: string;
        business_type: BusinessType;
        platform_id: string | null;
        category_id: string | null;
        default_account_id: string | null;
      }>(),
  ]);

  const fState = new Map<
    string,
    {
      def: (typeof fBuckets)[number];
      costBase: number;
      incomeBase: number;
      incomplete: boolean;
      costUnconverted: Record<string, number>;
      incomeUnconverted: Record<string, number>;
    }
  >();
  for (const fb of fBuckets) {
    fState.set(fb.bucketKey, {
      def: fb,
      costBase: 0,
      incomeBase: 0,
      incomplete: false,
      costUnconverted: {},
      incomeUnconverted: {},
    });
  }

  // Already-issued open bills are separate from schedule next_index projections.
  const pending = await db.prepare(
    `SELECT b.direction, b.remaining_minor, b.currency_code, b.due_date,
            s.platform_id, s.category_id, s.business_type, s.default_account_id
     FROM bills b LEFT JOIN cars c ON c.id = b.car_id
     JOIN subscriptions s ON s.id = CASE WHEN b.subject_type = 'subscription' THEN b.subject_id ELSE c.subscription_id END
     WHERE b.status = 'pending' AND b.remaining_minor > 0 AND b.due_date < ?`
  ).bind(fRangeEnd).all<{
    direction: "payable" | "receivable"; remaining_minor: number; currency_code: string; due_date: string;
    platform_id: string | null; category_id: string | null; business_type: BusinessType; default_account_id: string | null;
  }>();
  for (const row of pending.results) {
    if (params.platformId && row.platform_id !== params.platformId) continue;
    if (params.categoryId && row.category_id !== params.categoryId) continue;
    if (params.businessType && row.business_type !== params.businessType) continue;
    if (params.accountId && row.default_account_id !== params.accountId) continue;
    const date = row.due_date < localToday ? localToday : row.due_date;
    const bucket = fBuckets.find(b => date >= b.startDate && date < b.endDate);
    const st = bucket && fState.get(bucket.bucketKey);
    if (!st) continue;
    const converted = convertToBase({ minor: row.remaining_minor, currency: row.currency_code, baseCurrency, minorUnitsMap, rateMap });
    const isCost = row.direction === "payable";
    if (converted === null) {
      st.incomplete = true;
      const unknown = isCost ? st.costUnconverted : st.incomeUnconverted;
      unknown[row.currency_code] = (unknown[row.currency_code] ?? 0) + row.remaining_minor;
    } else if (isCost) st.costBase += converted;
    else st.incomeBase += converted;
  }

  const billedKeys = await db.prepare(`SELECT b.subject_type, b.subject_id, b.occurrence_key
    FROM bills b JOIN cycle_schedules cs ON cs.subject_type = b.subject_type AND cs.subject_id = b.subject_id
    WHERE cs.status = 'active' AND b.service_start_date >= cs.anchor_date AND b.due_date < ?`
  ).bind(fRangeEnd).all<{subject_type: string; subject_id: string; occurrence_key: string}>();
  const existingOccurrenceKeys = new Set(billedKeys.results.map(row => `${row.subject_type}:${row.subject_id}:${row.occurrence_key}`));

  for (const s of subScheds.results) {
    if (params.platformId && s.platform_id !== params.platformId) continue;
    if (params.categoryId && s.category_id !== params.categoryId) continue;
    if (params.businessType && s.business_type !== params.businessType) continue;
    if (params.accountId && s.default_account_id !== params.accountId) continue;

    for (let idx = s.next_index; idx < s.next_index + 1000; idx += 1) {
      const p = computeCyclePeriod({
        anchorDate: s.anchor_date,
        unit: s.cycle_unit,
        interval: s.cycle_interval,
        index: idx,
        leadDays: s.due_offset,
        dueOffsetDays: s.due_offset,
      });
      if (p.dueDate >= fRangeEnd) break;
      if (existingOccurrenceKeys.has(`subscription:${s.subject_id}:${p.occurrenceKey}`)) continue;
      const forecastDate = p.dueDate < localToday ? localToday : p.dueDate;
      for (const fb of fBuckets) {
        if (forecastDate >= fb.startDate && forecastDate < fb.endDate) {
          const st = fState.get(fb.bucketKey);
          if (!st) break;
          const conv = convertToBase({
            minor: s.amount_minor,
            currency: s.currency_code,
            baseCurrency,
            minorUnitsMap,
            rateMap,
          });
          if (conv !== null) st.costBase += conv;
          else {
            st.incomplete = true;
            st.costUnconverted[s.currency_code] =
              (st.costUnconverted[s.currency_code] ?? 0) + s.amount_minor;
          }
          break;
        }
      }
    }
  }

  for (const m of mshipScheds.results) {
    if (params.platformId && m.platform_id !== params.platformId) continue;
    if (params.categoryId && m.category_id !== params.categoryId) continue;
    if (params.businessType && m.business_type !== params.businessType) continue;
    if (params.accountId && m.default_account_id !== params.accountId) continue;

    for (let idx = m.next_index; idx < m.next_index + 1000; idx += 1) {
      const p = computeCyclePeriod({
        anchorDate: m.anchor_date,
        unit: m.cycle_unit,
        interval: m.cycle_interval,
        index: idx,
        leadDays: m.due_offset,
        dueOffsetDays: m.due_offset,
      });
      if (p.dueDate >= fRangeEnd || (m.leave_effective_date && p.startDate >= m.leave_effective_date)) break;
      if (existingOccurrenceKeys.has(`membership:${m.subject_id}:${p.occurrenceKey}`)) continue;
      const forecastDate = p.dueDate < localToday ? localToday : p.dueDate;
      for (const fb of fBuckets) {
        if (forecastDate >= fb.startDate && forecastDate < fb.endDate) {
          const st = fState.get(fb.bucketKey);
          if (!st) break;
          const conv = convertToBase({
            minor: m.effective_amount,
            currency: m.effective_currency,
            baseCurrency,
            minorUnitsMap,
            rateMap,
          });
          if (conv !== null) st.incomeBase += conv;
          else {
            st.incomplete = true;
            st.incomeUnconverted[m.effective_currency] =
              (st.incomeUnconverted[m.effective_currency] ?? 0) + m.effective_amount;
          }
          break;
        }
      }
    }
  }

  const forecast: FinanceForecastMonthItem[] = Array.from(fState.values()).map((st) => ({
    monthKey: st.def.bucketKey,
    startDate: st.def.startDate,
    endDate: st.def.endDate,
    baseCurrency,
    projectedCostBaseMinor: st.incomplete ? null : st.costBase,
    projectedIncomeBaseMinor: st.incomplete ? null : st.incomeBase,
    unconvertedCostByCurrency: st.costUnconverted,
    unconvertedIncomeByCurrency: st.incomeUnconverted,
    incompleteConversion: st.incomplete,
  }));

  return {
    basis,
    granularity,
    startDate,
    endDate,
    baseCurrency,
    baseMinorUnits,
    summary: {
      costBase: summaryCostBase,
      netIncomeBase: summaryIncomeBase,
      selfCostBaseMinor: summaryIncomplete
        ? null
        : summaryCostBase.totalMinor - summaryIncomeBase.totalMinor,
      coverageRatioPercent: summaryIncomplete
        ? null
        : computeCoverageRatioPercent(summaryCostBase.totalMinor, summaryIncomeBase.totalMinor),
      rechargeBaseMinor: summaryRechargeBase,
      incompleteConversion: summaryIncomplete,
      byNativeCurrency: finalizeNative(summaryNativeMap),
    },
    buckets: finalizedBuckets,
    byPlatform: finalizeDims(dimPlat),
    byCategory: finalizeDims(dimCat),
    byBusinessType: finalizeDims(dimBiz),
    byAccount: finalizeDims(dimAcct),
    forecast,
  };
}

/**
 * Derive unified dashboard overview, prioritized business todos, and 7/15/30-day
 * agenda without storing duplicate todo state (M12, D176–186, AC-12, AC-L04).
 */
export async function getDashboardOverview(
  db: D1Database,
  _env: WorkerBindings,
  params: { windowDays?: 7 | 15 | 30; agendaKind?: AgendaKindFilter } = {},
): Promise<DashboardOverviewData> {
  const windowDays: 7 | 15 | 30 = params.windowDays ?? 30;
  const agendaKind: AgendaKindFilter = params.agendaKind ?? "all";
  const prefs = await readPreferences(db);
  const localToday = getLocalDateInTimezone(prefs.timezone);
  const windowEnd = addDays(localToday, windowDays);
  const monthBounds = getMonthBounds(localToday);

  const [
    subCountsRes,
    monthReport,
    carsRes,
    occupiedRes,
    pendingClaimsRes,
    openBillsRes,
    accounts,
    upcomingLeavesRes,
    heartbeat,
    outboxCounts,
    installState,
    currenciesRes,
  ] = await Promise.all([
    db
      .prepare(
        `SELECT business_type, COUNT(*) AS cnt
         FROM subscriptions WHERE status = 'active'
         GROUP BY business_type`,
      )
      .all<{ business_type: BusinessType; cnt: number }>(),
    computeFinancialReport(db, {
      basis: "accrual",
      granularity: "month",
      startDate: monthBounds.startDate,
      endDate: monthBounds.lastDayInclusive,
      forecastMonths: 1,
    }),
    db
      .prepare(
        `SELECT c.id, c.total_capacity, c.reserved_owner_seats, c.reserved_pending_seats, c.disabled_seats
         FROM cars c
         INNER JOIN subscriptions s ON s.id = c.subscription_id
         WHERE s.status = 'active'`,
      )
      .all<{
        id: string;
        total_capacity: number;
        reserved_owner_seats: number;
        reserved_pending_seats: number;
        disabled_seats: number;
      }>(),
    db
      .prepare(
        `SELECT car_id, COUNT(*) AS cnt
         FROM memberships
         WHERE status IN ('active', 'paused')
         GROUP BY car_id`,
      )
      .all<{ car_id: string; cnt: number }>(),
    db
      .prepare(`SELECT COUNT(*) AS cnt FROM payment_claims WHERE status = 'pending'`)
      .first<{ cnt: number }>(),
    db
      .prepare(
        `SELECT id, direction, title_snapshot, subject_name_snapshot, remaining_minor,
                currency_code, due_date
         FROM bills
         WHERE status = 'pending' AND remaining_minor > 0
         ORDER BY due_date ASC
         LIMIT 100`,
      )
      .all<{
        id: string;
        direction: "payable" | "receivable";
        title_snapshot: string;
        subject_name_snapshot: string;
        remaining_minor: number;
        currency_code: string;
        due_date: string;
      }>(),
    listAccounts(db),
    db
      .prepare(
        `SELECT mship.id, m.display_name, c.title AS car_title, mship.leave_effective_date
         FROM memberships mship
         INNER JOIN members m ON m.id = mship.member_id
         INNER JOIN cars c ON c.id = mship.car_id
         WHERE mship.status != 'ended'
           AND mship.leave_effective_date IS NOT NULL
           AND mship.leave_effective_date > ?
           AND mship.leave_effective_date <= ?
         ORDER BY mship.leave_effective_date ASC`,
      )
      .bind(localToday, windowEnd)
      .all<{
        id: string;
        display_name: string;
        car_title: string;
        leave_effective_date: string;
      }>(),
    readHeartbeatSummary(db),
    getOutboxCounts(db),
    readInstallationState(db),
    db.prepare(`SELECT code, minor_units FROM reference_currencies`).all<{
      code: string;
      minor_units: number;
    }>(),
  ]);

  const minorMap = new Map(currenciesRes.results.map((c) => [c.code, c.minor_units]));
  const subCounts = { personal: 0, sharedHost: 0, sharedParticipant: 0 };
  for (const r of subCountsRes.results) {
    if (r.business_type === "personal") subCounts.personal = r.cnt;
    else if (r.business_type === "shared_host") subCounts.sharedHost = r.cnt;
    else if (r.business_type === "shared_participant") subCounts.sharedParticipant = r.cnt;
  }

  const occMap = new Map(occupiedRes.results.map((r) => [r.car_id, r.cnt]));
  let availableExternalSeats = 0;
  for (const c of carsRes.results) {
    const extCap = c.total_capacity - c.reserved_owner_seats - c.disabled_seats;
    const occ = occMap.get(c.id) ?? 0;
    availableExternalSeats += Math.max(0, extCap - occ - c.reserved_pending_seats);
  }

  const todos: DerivedTodoItem[] = [];
  const agenda: AgendaTimelineItem[] = [];
  const pendingRecMap = new Map<string, number>();
  const overdueRecMap = new Map<string, number>();

  for (const b of openBillsRes.results) {
    const units = minorMap.get(b.currency_code) ?? 2;
    const amtText = formatMinorAmount(b.remaining_minor, b.currency_code, units);
    const isOverdue = b.due_date < localToday;

    if (b.direction === "payable" && b.due_date <= addDays(localToday, 7)) {
      todos.push({
        id: `todo_pay_${b.id}`,
        entityId: b.id,
        kind: "payable_due",
        urgency: isOverdue ? "high" : "medium",
        dueDate: b.due_date,
        title: `应付未确认：${b.title_snapshot}`,
        detail: `待付 ${amtText} · 截止 ${b.due_date}`,
        targetTab: "bills",
      });
    }

    if (b.direction === "receivable") {
      pendingRecMap.set(
        b.currency_code,
        (pendingRecMap.get(b.currency_code) ?? 0) + b.remaining_minor,
      );
      if (isOverdue) {
        overdueRecMap.set(
          b.currency_code,
          (overdueRecMap.get(b.currency_code) ?? 0) + b.remaining_minor,
        );
        todos.push({
          id: `todo_od_${b.id}`,
          entityId: b.id,
          highlightName: b.subject_name_snapshot,
          kind: "receivable_overdue",
          urgency: "high",
          dueDate: b.due_date,
          title: `合租逾期未收：${b.subject_name_snapshot}`,
          detail: `${b.title_snapshot} · 待收 ${amtText}（截止 ${b.due_date}）`,
          targetTab: "bills",
        });
      }
    }

    if (b.due_date >= localToday && b.due_date <= windowEnd) {
      const isReceivable = b.direction === "receivable";
      agenda.push({
        id: `ag_bill_${b.id}`,
        entityId: b.id,
        highlightName: isReceivable ? b.subject_name_snapshot : null,
        date: b.due_date,
        kind: isReceivable ? "receivable" : "renewal",
        title: isReceivable
          ? `合租收款：${b.subject_name_snapshot}`
          : `续费应付：${b.title_snapshot}`,
        amountLabel: amtText,
        statusLabel: isReceivable ? b.title_snapshot : "待结清",
        targetTab: "bills",
      });
    }
  }

  const pendingClaimsCount = pendingClaimsRes?.cnt ?? 0;
  if (pendingClaimsCount > 0) {
    todos.push({
      id: "todo_claims_pending",
      kind: "claim_pending",
      urgency: "high",
      dueDate: localToday,
      title: `${pendingClaimsCount} 笔成员付款待审核`,
      detail: "前往账单页核实到账或驳回申报",
      targetTab: "bills",
    });
  }

  for (const lv of upcomingLeavesRes.results) {
    agenda.push({
      id: `ag_lv_${lv.id}`,
      entityId: lv.id,
      highlightName: lv.display_name,
      date: lv.leave_effective_date,
      kind: "member_change",
      title: `计划下车：${lv.display_name}`,
      amountLabel: null,
      statusLabel: `${lv.car_title} · 即将下车`,
      targetTab: "cars",
    });
  }

  const accountsOverview: DashboardAccountSnapshot[] = [];
  for (const acct of accounts) {
    if (!acct.isActive) continue;
    const fc = acct.balanceEnabled
      ? await computeAccountForecastFromDb({
          db,
          accountId: acct.id,
          windowDays,
          asOfDate: localToday,
        })
      : null;
    accountsOverview.push({
      accountId: acct.id,
      name: acct.name,
      currencyCode: acct.currencyCode,
      balanceEnabled: acct.balanceEnabled,
      currentBalanceMinor: acct.currentBalanceMinor,
      projectedOutflowMinor: fc?.totalProjectedOutflowMinor ?? 0,
      suggestedTopUpMinor: fc?.suggestedTopUpMinor ?? 0,
      firstShortfallDate: fc?.firstShortfallDate ?? null,
    });

    if (fc && fc.suggestedTopUpMinor > 0) {
      const units = minorMap.get(acct.currencyCode) ?? 2;
      todos.push({
        id: `todo_low_${acct.id}`,
        entityId: acct.id,
        kind: "low_balance",
        urgency: "high",
        dueDate: fc.firstShortfallDate,
        title: `余额缺口：${acct.name}`,
        detail: `建议充值 ${formatMinorAmount(fc.suggestedTopUpMinor, acct.currencyCode, units)}（预计 ${fc.firstShortfallDate ?? "近期"} 不足）`,
        targetTab: "funds",
      });
    }
  }

  if (!heartbeat.heartbeatHealthy) {
    todos.push({
      id: "todo_sys_heartbeat",
      kind: "system_anomaly",
      urgency: "low",
      dueDate: null,
      title: "定时任务尚未运行或异常",
      detail: heartbeat.heartbeatWarning ?? "可前往「通知与调度」手动触发一次",
      targetTab: "notifications",
    });
  }
  if (outboxCounts.unknown > 0 || outboxCounts.dead > 0) {
    todos.push({
      id: "todo_sys_outbox",
      kind: "system_anomaly",
      urgency: "high",
      dueDate: null,
      title: "Telegram 群消息推送存在异常",
      detail: `状态待核实 ${outboxCounts.unknown} 条 · 发送失败 ${outboxCounts.dead} 条`,
      targetTab: "notifications",
    });
  }
  if (installState.status === "connected" && installState.installation?.maintenanceMode) {
    todos.push({
      id: "todo_sys_maint",
      kind: "system_anomaly",
      urgency: "medium",
      dueDate: null,
      title: "系统处于只读维护模式",
      detail: "维护结束后请至系统设置解除",
      targetTab: "settings",
    });
  }

  const urgencyRank = { high: 0, medium: 1, low: 2 };
  todos.sort((a, b) => {
    const ur = urgencyRank[a.urgency] - urgencyRank[b.urgency];
    if (ur !== 0) return ur;
    return (a.dueDate ?? "9999-12-31").localeCompare(b.dueDate ?? "9999-12-31");
  });

  const filteredAgenda = agenda
    .filter((item) => agendaKind === "all" || item.kind === agendaKind)
    .sort((a, b) => a.date.localeCompare(b.date));

  return {
    generatedAt: new Date().toISOString(),
    windowDays,
    subscriptionCounts: subCounts,
    monthFinance: {
      baseCurrency: monthReport.baseCurrency,
      costBase: monthReport.summary.costBase,
      netIncomeBase: monthReport.summary.netIncomeBase,
      selfCostBaseMinor: monthReport.summary.selfCostBaseMinor,
      coverageRatioPercent: monthReport.summary.coverageRatioPercent,
      incompleteConversion: monthReport.summary.incompleteConversion,
    },
    carSummary: {
      activeCars: carsRes.results.length,
      availableExternalSeats,
      pendingClaimsCount,
      pendingReceivableByCurrency: Array.from(pendingRecMap.entries()).map(
        ([currencyCode, minor]) => ({ currencyCode, minor }),
      ),
      overdueReceivableByCurrency: Array.from(overdueRecMap.entries()).map(
        ([currencyCode, minor]) => ({ currencyCode, minor }),
      ),
    },
    accountsOverview,
    todosTotal: todos.length,
    todos: todos.slice(0, 20),
    agenda: filteredAgenda.slice(0, 50),
  };
}
