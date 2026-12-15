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

interface SettlementJoinRow {
  settlement_id: string;
  signed_bill_minor: number;
  bill_currency_code: string;
  source: SettlementSource;
  occurred_at: string;
  account_id: string | null;
  account_name: string | null;
  base_cost_minor: number | null;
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

function buildRateMap(
  rows: Array<{ from_currency: string; to_currency: string; rate_decimal: string }>,
): Map<string, string> {
  const map = new Map<string, string>();
  for (const r of rows) {
    const key = `${r.from_currency}->${r.to_currency}`;
    if (!map.has(key)) {
      map.set(key, r.rate_decimal);
    }
  }
  return map;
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

  const [currenciesRes, ratesRes, settlementsRes, rechargesRes] = await Promise.all([
    db.prepare(`SELECT code, minor_units FROM reference_currencies`).all<{
      code: string;
      minor_units: number;
    }>(),
    db
      .prepare(
        `SELECT from_currency, to_currency, rate_decimal
         FROM exchange_rates
         ORDER BY effective_at DESC, updated_at DESC`,
      )
      .all<{ from_currency: string; to_currency: string; rate_decimal: string }>(),
    db
      .prepare(
        `SELECT st.id AS settlement_id, st.signed_bill_minor, st.bill_currency_code,
                st.source, st.occurred_at, ca.account_id, pa.name AS account_name,
                ca.base_cost_minor, ca.base_cost_currency_code,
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
         WHERE b.status <> 'voided'`,
      )
      .all<SettlementJoinRow>(),
    db
      .prepare(
        `SELECT signed_minor, currency_code, purchase_cost_minor, purchase_cost_currency_code, occurred_at
         FROM account_ledger
         WHERE kind = 'recharge'`,
      )
      .all<RechargeLedgerRow>(),
  ]);

  const minorUnitsMap = new Map(currenciesRes.results.map((c) => [c.code, c.minor_units]));
  const rateMap = buildRateMap(ratesRes.results);
  const baseCurrency = prefs.baseCurrency;
  const baseMinorUnits = minorUnitsMap.get(baseCurrency) ?? 2;

  const buckets = buildCalendarBuckets(granularity, startDate, endDate);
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

    const occurredDate = row.occurred_at.slice(0, 10);
    const allocMap = allocateAmountByOverlapDays({
      totalMinor: row.signed_bill_minor,
      periodStart: basis === "cash" ? occurredDate : row.service_start_date,
      periodEnd: basis === "cash" ? null : row.service_end_date,
      isOneTimeOrPoint:
        basis === "cash" ||
        row.billing_mode === "one_time" ||
        !row.service_end_date,
      buckets,
    });

    if (allocMap.size === 0) continue;

    for (const [bKey, allocatedMinor] of allocMap.entries()) {
      const st = bucketState.get(bKey);
      if (!st) continue;

      const baseConverted = convertToBase({
        minor: allocatedMinor,
        currency: row.bill_currency_code,
        baseCurrency,
        minorUnitsMap,
        rateMap,
        snapshotBaseMinor: row.base_cost_minor,
        snapshotBaseCurrency: row.base_cost_currency_code,
        billSignedTotalMinor: row.signed_bill_minor,
      });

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
            ? "自建合租"
            : "参与合租";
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
    const d = r.occurred_at.slice(0, 10);
    for (const b of buckets) {
      if (d >= b.startDate && d < b.endDate) {
        const st = bucketState.get(b.bucketKey);
        if (st) {
          const nativeBucket = getNativeBucket(st.nativeMap, r.currency_code);
          const nativeSummary = getNativeBucket(summaryNativeMap, r.currency_code);
          nativeBucket.rechargeMinor += r.signed_minor;
          nativeSummary.rechargeMinor += r.signed_minor;
          const conv = convertToBase({
            minor: r.signed_minor,
            currency: r.currency_code,
            baseCurrency,
            minorUnitsMap,
            rateMap,
            snapshotBaseMinor: r.purchase_cost_minor,
            snapshotBaseCurrency: r.purchase_cost_currency_code,
            billSignedTotalMinor: r.signed_minor,
          });
          if (conv !== null) {
            st.rechargeBaseMinor += conv;
            summaryRechargeBase += conv;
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
        !rateMap.has(`${c.currencyCode}->${baseCurrency}`),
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
        `SELECT cs.anchor_date, cs.cycle_unit, cs.cycle_interval, cs.next_index,
                s.amount_minor, s.currency_code, s.billing_mode, s.business_type,
                s.platform_id, s.category_id, s.default_account_id
         FROM cycle_schedules cs
         INNER JOIN subscriptions s ON s.id = cs.subject_id
         WHERE cs.subject_type = 'subscription'
           AND cs.status = 'active'
           AND s.status = 'active'
           AND s.billing_mode = 'recurring'`,
      )
      .all<{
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
        `SELECT cs.anchor_date, cs.cycle_unit, cs.cycle_interval, cs.next_index,
                COALESCE(m.price_minor_override, c.default_amount_minor) AS effective_amount,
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
      .all<{
        anchor_date: string;
        cycle_unit: CycleUnit;
        cycle_interval: number;
        next_index: number;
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

  for (const s of subScheds.results) {
    if (params.platformId && s.platform_id !== params.platformId) continue;
    if (params.categoryId && s.category_id !== params.categoryId) continue;
    if (params.businessType && s.business_type !== params.businessType) continue;
    if (params.accountId && s.default_account_id !== params.accountId) continue;

    for (let idx = s.next_index; idx < s.next_index + 36; idx += 1) {
      const p = computeCyclePeriod({
        anchorDate: s.anchor_date,
        unit: s.cycle_unit,
        interval: s.cycle_interval,
        index: idx,
        leadDays: 0,
        dueOffsetDays: 0,
      });
      if (p.startDate >= fRangeEnd) break;
      if (p.startDate < localToday) continue;
      for (const fb of fBuckets) {
        if (p.startDate >= fb.startDate && p.startDate < fb.endDate) {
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

    for (let idx = m.next_index; idx < m.next_index + 36; idx += 1) {
      const p = computeCyclePeriod({
        anchorDate: m.anchor_date,
        unit: m.cycle_unit,
        interval: m.cycle_interval,
        index: idx,
        leadDays: 0,
        dueOffsetDays: 0,
      });
      if (p.startDate >= fRangeEnd) break;
      if (p.startDate < localToday) continue;
      for (const fb of fBuckets) {
        if (p.startDate >= fb.startDate && p.startDate < fb.endDate) {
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
    pendingRemovalRes,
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
         WHERE mship.platform_removal_pending = 1
         ORDER BY mship.leave_effective_date ASC`,
      )
      .all<{
        id: string;
        display_name: string;
        car_title: string;
        leave_effective_date: string | null;
      }>(),
    db
      .prepare(
        `SELECT mship.id, m.display_name, c.title AS car_title, mship.leave_effective_date
         FROM memberships mship
         INNER JOIN members m ON m.id = mship.member_id
         INNER JOIN cars c ON c.id = mship.car_id
         WHERE mship.leave_effective_date IS NOT NULL
           AND mship.leave_effective_date >= ?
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
      agenda.push({
        id: `ag_bill_${b.id}`,
        date: b.due_date,
        kind: b.direction === "payable" ? "renewal" : "receivable",
        title: `${b.direction === "payable" ? "续费应付" : "合租收款"}：${b.title_snapshot}`,
        amountLabel: amtText,
        statusLabel: "待结清",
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

  for (const p of pendingRemovalRes.results) {
    todos.push({
      id: `todo_rem_${p.id}`,
      kind: "platform_removal",
      urgency: "medium",
      dueDate: p.leave_effective_date,
      title: `待移除平台账号：${p.display_name}`,
      detail: `${p.car_title}${p.leave_effective_date ? ` · 离车日 ${p.leave_effective_date}` : ""}`,
      targetTab: "cars",
    });
  }

  for (const lv of upcomingLeavesRes.results) {
    agenda.push({
      id: `ag_lv_${lv.id}`,
      date: lv.leave_effective_date,
      kind: "member_change",
      title: `成员计划下车：${lv.display_name} (${lv.car_title})`,
      amountLabel: null,
      statusLabel: "待移出",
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
      title: "调度心跳异常 / 尚未运行",
      detail: heartbeat.heartbeatWarning ?? "请检查 Cron 或手动运行",
      targetTab: "notifications",
    });
  }
  if (outboxCounts.unknown > 0 || outboxCounts.dead > 0) {
    todos.push({
      id: "todo_sys_outbox",
      kind: "system_anomaly",
      urgency: "high",
      dueDate: null,
      title: "Telegram 消息存在未解决异常",
      detail: `结果未知 ${outboxCounts.unknown} 条 · 死信 ${outboxCounts.dead} 条`,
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
