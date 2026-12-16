export type CycleUnit = "day" | "week" | "month" | "quarter" | "year";

export interface IsoDateParts {
  year: number;
  month: number;
  day: number;
}

const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

export function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 2:
      return isLeapYear(year) ? 29 : 28;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return 31;
  }
}

export function parseIsoDate(isoDate: string): IsoDateParts {
  const match = ISO_DATE_PATTERN.exec(isoDate.trim());
  if (!match || !match[1] || !match[2] || !match[3]) {
    throw new Error(`Invalid ISO date "${isoDate}". Expected yyyy-MM-dd.`);
  }
  const year = Number.parseInt(match[1], 10);
  const month = Number.parseInt(match[2], 10);
  const day = Number.parseInt(match[3], 10);
  if (month < 1 || month > 12) {
    throw new Error(`Invalid month in ISO date "${isoDate}".`);
  }
  const maxDay = daysInMonth(year, month);
  if (day < 1 || day > maxDay) {
    throw new Error(`Invalid day in ISO date "${isoDate}".`);
  }
  return { year, month, day };
}

export function isValidIsoDate(isoDate: string): boolean {
  try {
    parseIsoDate(isoDate);
    return true;
  } catch {
    return false;
  }
}

export function formatIsoDate(parts: IsoDateParts): string {
  const y = String(parts.year).padStart(4, "0");
  const m = String(parts.month).padStart(2, "0");
  const d = String(parts.day).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/**
 * Pure UTC-safe day arithmetic on calendar yyyy-MM-dd strings.
 */
export function addDays(isoDate: string, deltaDays: number): string {
  const { year, month, day } = parseIsoDate(isoDate);
  const utcMs = Date.UTC(year, month - 1, day + deltaDays);
  const dt = new Date(utcMs);
  return formatIsoDate({
    year: dt.getUTCFullYear(),
    month: dt.getUTCMonth() + 1,
    day: dt.getUTCDate(),
  });
}

/**
 * Compute the start date of the n-th occurrence (0-indexed) from anchorDate,
 * preserving original month-day / leap-day anchor across short months (D52, D258, AC-H05).
 */
export function computeOccurrenceStart(
  anchorDate: string,
  unit: CycleUnit,
  interval: number,
  index: number,
): string {
  if (!Number.isInteger(interval) || interval < 1) {
    throw new Error("Cycle interval must be a positive integer.");
  }
  if (!Number.isInteger(index) || index < 0) {
    throw new Error("Occurrence index must be a non-negative integer.");
  }
  if (index === 0) {
    return formatIsoDate(parseIsoDate(anchorDate));
  }

  const anchor = parseIsoDate(anchorDate);
  if (unit === "day") {
    return addDays(anchorDate, index * interval);
  }
  if (unit === "week") {
    return addDays(anchorDate, index * interval * 7);
  }

  const monthsPerStep =
    unit === "month" ? interval : unit === "quarter" ? interval * 3 : interval * 12;
  const totalMonths = anchor.year * 12 + (anchor.month - 1) + index * monthsPerStep;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = (totalMonths % 12) + 1;
  const clampedDay = Math.min(anchor.day, daysInMonth(targetYear, targetMonth));

  return formatIsoDate({
    year: targetYear,
    month: targetMonth,
    day: clampedDay,
  });
}

export interface PlannedCyclePeriod {
  index: number;
  startDate: string;
  endDate: string;
  issueDate: string;
  dueDate: string;
  occurrenceKey: string;
}

export function computeCyclePeriod(params: {
  anchorDate: string;
  unit: CycleUnit;
  interval: number;
  index: number;
  leadDays: number;
  dueOffsetDays: number;
}): PlannedCyclePeriod {
  if (params.leadDays < params.dueOffsetDays || params.dueOffsetDays < 0) {
    throw new Error("Invalid offsets: leadDays must be >= dueOffsetDays >= 0.");
  }
  const startDate = computeOccurrenceStart(
    params.anchorDate,
    params.unit,
    params.interval,
    params.index,
  );
  const endDate = computeOccurrenceStart(
    params.anchorDate,
    params.unit,
    params.interval,
    params.index + 1,
  );
  const issueDate = addDays(startDate, -params.leadDays);
  const dueDate = addDays(startDate, -params.dueOffsetDays);

  return {
    index: params.index,
    startDate,
    endDate,
    issueDate,
    dueDate,
    occurrenceKey: `cycle:${startDate}`,
  };
}

/**
 * Resolve current local calendar date (yyyy-MM-dd) in the given IANA timezone.
 */
export function getLocalDateInTimezone(
  timezone: string,
  instant: Date = new Date(),
): string {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const parts = formatter.formatToParts(instant);
  const year = parts.find((p) => p.type === "year")?.value;
  const month = parts.find((p) => p.type === "month")?.value;
  const day = parts.find((p) => p.type === "day")?.value;
  if (!year || !month || !day) {
    throw new Error(`Unable to format local date for timezone "${timezone}".`);
  }
  return `${year}-${month}-${day}`;
}

/**
 * Overdue predicate per D270 / AC-M07:
 * due only AFTER dueDate ends in the bill's local timezone.
 */
export function isBillOverdue(
  dueDate: string,
  status: "pending" | "settled" | "voided",
  localToday: string,
): boolean {
  if (status !== "pending") {
    return false;
  }
  return localToday > dueDate;
}

/**
 * Plan all unissued recurring periods whose issueDate <= localToday (i.e. startDate <= localToday + leadDays),
 * bounded by maxPeriods and optional exclusive stopBeforeDate (for scheduled member leave).
 */
export function planDueRecurringPeriods(params: {
  anchorDate: string;
  unit: CycleUnit;
  interval: number;
  startIndex: number;
  leadDays: number;
  dueOffsetDays: number;
  localToday: string;
  stopBeforeDate?: string | null;
  maxPeriods?: number;
}): PlannedCyclePeriod[] {
  const maxPeriods = params.maxPeriods ?? 24;
  const periods: PlannedCyclePeriod[] = [];
  let idx = params.startIndex;

  while (periods.length < maxPeriods) {
    const period = computeCyclePeriod({
      anchorDate: params.anchorDate,
      unit: params.unit,
      interval: params.interval,
      index: idx,
      leadDays: params.leadDays,
      dueOffsetDays: params.dueOffsetDays,
    });

    if (params.stopBeforeDate && period.startDate >= params.stopBeforeDate) {
      break;
    }

    if (period.issueDate > params.localToday) {
      break;
    }

    periods.push(period);
    idx += 1;
  }

  return periods;
}

/**
 * Resolve the starting occurrence index for a newly created or unbilled schedule.
 * When `advancePastPeriods` is true (e.g. recording an already-paid past bill date),
 * advances past occurrences <= referenceToday while preserving the original calendar day anchor.
 */
export function computeInitialScheduleIndex(params: {
  anchorDate: string;
  unit: CycleUnit;
  interval: number;
  referenceToday: string;
  advancePastPeriods: boolean;
  maxAdvance?: number;
}): { nextIndex: number; nextStartDate: string } {
  const normalizedAnchor = formatIsoDate(parseIsoDate(params.anchorDate));
  if (!params.advancePastPeriods) {
    return { nextIndex: 0, nextStartDate: normalizedAnchor };
  }

  const maxAdvance = params.maxAdvance ?? 50000;
  let idx = 0;
  while (idx < maxAdvance) {
    const startDate = computeOccurrenceStart(
      normalizedAnchor,
      params.unit,
      params.interval,
      idx,
    );
    if (startDate > params.referenceToday) {
      return { nextIndex: idx, nextStartDate: startDate };
    }
    idx += 1;
  }

  return {
    nextIndex: idx,
    nextStartDate: computeOccurrenceStart(
      normalizedAnchor,
      params.unit,
      params.interval,
      idx,
    ),
  };
}
