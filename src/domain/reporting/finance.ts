import { addDays, isValidIsoDate } from "../cycles/calendar";
import type { FinanceGranularity, SourceStratifiedMinor } from "../../shared/api";

export interface CalendarBucketDef {
  bucketKey: string;
  label: string;
  startDate: string; // inclusive yyyy-MM-dd
  endDate: string;   // exclusive yyyy-MM-dd
}

export function createEmptyStratified(): SourceStratifiedMinor {
  return {
    verifiedMinor: 0,
    selfReportedMinor: 0,
    inferredMinor: 0,
    totalMinor: 0,
  };
}

export function addToStratified(
  target: SourceStratifiedMinor,
  source: "manual_verified" | "self_reported" | "inferred",
  minor: number,
): void {
  if (minor === 0) return;
  if (source === "manual_verified") {
    target.verifiedMinor += minor;
  } else if (source === "self_reported") {
    target.selfReportedMinor += minor;
  } else {
    target.inferredMinor += minor;
  }
  target.totalMinor += minor;
}

/**
 * Exact calendar day difference (endDate - startDate) using UTC midnight epoch days.
 */
export function diffCalendarDays(startDate: string, endDate: string): number {
  if (!isValidIsoDate(startDate) || !isValidIsoDate(endDate) || endDate <= startDate) {
    return 0;
  }
  const sMs = Date.parse(`${startDate}T00:00:00Z`);
  const eMs = Date.parse(`${endDate}T00:00:00Z`);
  return Math.round((eMs - sMs) / 86_400_000);
}

/**
 * Build contiguous `[startDate, endDate)` buckets covering `[rangeStart, rangeEnd]`.
 */
export function buildCalendarBuckets(
  granularity: FinanceGranularity,
  rangeStart: string,
  rangeEnd: string,
): CalendarBucketDef[] {
  const buckets: CalendarBucketDef[] = [];
  const startYear = Number.parseInt(rangeStart.slice(0, 4), 10);
  const startMonth = Number.parseInt(rangeStart.slice(5, 7), 10);
  const endYear = Number.parseInt(rangeEnd.slice(0, 4), 10);
  const endMonth = Number.parseInt(rangeEnd.slice(5, 7), 10);

  if (granularity === "year") {
    for (let y = startYear; y <= endYear && buckets.length < 24; y += 1) {
      buckets.push({
        bucketKey: String(y),
        label: `${y} 年`,
        startDate: `${y}-01-01`,
        endDate: `${y + 1}-01-01`,
      });
    }
    return buckets;
  }

  if (granularity === "quarter") {
    let y = startYear;
    let q = Math.floor((startMonth - 1) / 3) + 1;
    const endKey = `${endYear}-Q${Math.floor((endMonth - 1) / 3) + 1}`;
    while (buckets.length < 48) {
      const key = `${y}-Q${q}`;
      const sm = (q - 1) * 3 + 1;
      const nm = q === 4 ? 1 : sm + 3;
      const ny = q === 4 ? y + 1 : y;
      buckets.push({
        bucketKey: key,
        label: `${y} Q${q}`,
        startDate: `${y}-${String(sm).padStart(2, "0")}-01`,
        endDate: `${ny}-${String(nm).padStart(2, "0")}-01`,
      });
      if (key >= endKey) break;
      if (q === 4) {
        y += 1;
        q = 1;
      } else {
        q += 1;
      }
    }
    return buckets;
  }

  // Monthly buckets
  let y = startYear;
  let m = startMonth;
  const endMonthKey = `${endYear}-${String(endMonth).padStart(2, "0")}`;
  while (buckets.length < 60) {
    const key = `${y}-${String(m).padStart(2, "0")}`;
    const ny = m === 12 ? y + 1 : y;
    const nm = m === 12 ? 1 : m + 1;
    buckets.push({
      bucketKey: key,
      label: key,
      startDate: `${key}-01`,
      endDate: `${ny}-${String(nm).padStart(2, "0")}-01`,
    });
    if (key >= endMonthKey) break;
    y = ny;
    m = nm;
  }
  return buckets;
}

/**
 * Allocate an amount across buckets strictly proportional to overlapping days in
 * `[periodStart, periodEnd)`. Rounding remainder goes strictly to the LAST overlapping
 * bucket so `sum(allocations) === totalMinor` always holds (D268, AC-M05).
 */
export function allocateAmountByOverlapDays(params: {
  totalMinor: number;
  periodStart: string;
  periodEnd: string | null;
  isOneTimeOrPoint: boolean;
  buckets: CalendarBucketDef[];
}): Map<string, number> {
  const result = new Map<string, number>();
  if (params.totalMinor === 0 || params.buckets.length === 0) {
    return result;
  }

  if (
    params.isOneTimeOrPoint ||
    !params.periodEnd ||
    params.periodEnd <= params.periodStart
  ) {
    const targetDate = params.periodStart;
    for (const b of params.buckets) {
      if (targetDate >= b.startDate && targetDate < b.endDate) {
        result.set(b.bucketKey, params.totalMinor);
        break;
      }
    }
    return result;
  }

  const totalPeriodDays = diffCalendarDays(params.periodStart, params.periodEnd);
  if (totalPeriodDays <= 0) {
    return result;
  }

  // Compute exact overlap across full service span buckets (generating synthetic tail if needed?
  // Note: if period extends beyond the report window, we allocate using totalPeriodDays so partial
  // window reports don't over-allocate future months, while giving exact remainder on the final
  // service bucket when all service buckets are inside `buckets`!)
  const overlaps: Array<{ key: string; days: number }> = [];
  let sumOverlapDays = 0;

  for (const b of params.buckets) {
    const oStart = params.periodStart > b.startDate ? params.periodStart : b.startDate;
    const oEnd = params.periodEnd < b.endDate ? params.periodEnd : b.endDate;
    const days = diffCalendarDays(oStart, oEnd);
    if (days > 0) {
      overlaps.push({ key: b.bucketKey, days });
      sumOverlapDays += days;
    }
  }

  if (overlaps.length === 0) {
    return result;
  }

  const fullCover = sumOverlapDays === totalPeriodDays;
  const totalBig = BigInt(params.totalMinor);
  const denomBig = BigInt(totalPeriodDays);
  let distributed = 0;

  for (let i = 0; i < overlaps.length; i += 1) {
    const ov = overlaps[i];
    if (!ov) continue;
    const isLast = i === overlaps.length - 1;
    if (isLast && fullCover) {
      // Exact remainder lands on the final overlapping bucket -> guarantees zero drift (AC-M05)
      result.set(ov.key, params.totalMinor - distributed);
    } else {
      const share = Number((totalBig * BigInt(ov.days)) / denomBig);
      result.set(ov.key, share);
      distributed += share;
    }
  }

  return result;
}

/**
 * Compute cost coverage percentage (`netIncome / cost * 100`) to 1 decimal place.
 * Returns `null` when `costMinor <= 0` ("不适用" per AC-08).
 */
export function computeCoverageRatioPercent(
  costMinor: number,
  netIncomeMinor: number,
): number | null {
  if (!Number.isSafeInteger(costMinor) || costMinor <= 0) {
    return null;
  }
  const num = BigInt(netIncomeMinor) * 1000n;
  const den = BigInt(costMinor);
  const sign = num < 0n ? -1n : 1n;
  const abs = num < 0n ? -num : num;
  const q = abs / den;
  const r = abs % den;
  const rounded = r * 2n >= den ? q + 1n : q;
  return Number(sign * rounded) / 10;
}

/**
 * Generate contiguous future monthly windows `[startDate, endDate)` starting from `anchorMonthDate`.
 */
export function buildForecastMonths(
  fromDate: string,
  months: number,
): CalendarBucketDef[] {
  const safeCount = Math.min(Math.max(months, 1), 12);
  let y = Number.parseInt(fromDate.slice(0, 4), 10);
  let m = Number.parseInt(fromDate.slice(5, 7), 10);
  const out: CalendarBucketDef[] = [];

  for (let i = 0; i < safeCount; i += 1) {
    const key = `${y}-${String(m).padStart(2, "0")}`;
    const ny = m === 12 ? y + 1 : y;
    const nm = m === 12 ? 1 : m + 1;
    const endDate = `${ny}-${String(nm).padStart(2, "0")}-01`;
    out.push({
      bucketKey: key,
      label: key,
      startDate: i === 0 ? fromDate : `${key}-01`,
      endDate,
    });
    y = ny;
    m = nm;
  }
  return out;
}

export function getMonthBounds(dateIso: string): { startDate: string; endDate: string; lastDayInclusive: string } {
  const y = Number.parseInt(dateIso.slice(0, 4), 10);
  const m = Number.parseInt(dateIso.slice(5, 7), 10);
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  const startDate = `${y}-${String(m).padStart(2, "0")}-01`;
  const endDate = `${ny}-${String(nm).padStart(2, "0")}-01`;
  return {
    startDate,
    endDate,
    lastDayInclusive: addDays(endDate, -1),
  };
}
