export interface ForecastOutflowItem {
  dueDate: string;
  title: string;
  amountMinor: number;
  currencyCode: string;
  source: "pending_bill" | "scheduled_cycle";
}

export interface DailyForecastPoint {
  date: string;
  dayOutflowMinor: number;
  projectedBalanceAfterMinor: number;
  isShortfall: boolean;
  items: ForecastOutflowItem[];
}

export interface AccountForecastResult {
  accountId: string;
  accountName: string;
  currencyCode: string;
  balanceEnabled: boolean;
  currentBalanceMinor: number | null;
  safetyMarginMinor: number;
  windowDays: number;
  totalProjectedOutflowMinor: number;
  firstShortfallDate: string | null;
  firstGapMinor: number;
  suggestedTopUpMinor: number;
  dailyPoints: DailyForecastPoint[];
  unassignedPayableCount: number;
  unassignedPayables: ForecastOutflowItem[];
}

/**
 * Compute daily cashflow forecast in native account currency (D101–D105, D267, AC-M04).
 * - Sums outflows on the same day.
 * - Never includes expected receivable income as available funds.
 * - Excludes already settled/inferred bills before calling.
 * - Reports unassigned/unknown-account payables separately.
 */
export function computeAccountForecast(params: {
  accountId: string;
  accountName: string;
  currencyCode: string;
  balanceEnabled: boolean;
  currentBalanceMinor: number | null;
  safetyMarginMinor: number;
  windowDays: number;
  assignedOutflows: ForecastOutflowItem[];
  unassignedPayables: ForecastOutflowItem[];
}): AccountForecastResult {
  const byDate = new Map<string, ForecastOutflowItem[]>();
  let totalOutflow = 0;

  for (const item of params.assignedOutflows) {
    if (item.currencyCode !== params.currencyCode || item.amountMinor <= 0) {
      continue;
    }
    totalOutflow += item.amountMinor;
    const list = byDate.get(item.dueDate) ?? [];
    list.push(item);
    byDate.set(item.dueDate, list);
  }

  const sortedDates = [...byDate.keys()].sort();
  const dailyPoints: DailyForecastPoint[] = [];

  if (!params.balanceEnabled || params.currentBalanceMinor === null) {
    for (const date of sortedDates) {
      const items = byDate.get(date) ?? [];
      const dayOutflowMinor = items.reduce((sum, x) => sum + x.amountMinor, 0);
      dailyPoints.push({
        date,
        dayOutflowMinor,
        projectedBalanceAfterMinor: 0,
        isShortfall: false,
        items,
      });
    }
    return {
      accountId: params.accountId,
      accountName: params.accountName,
      currencyCode: params.currencyCode,
      balanceEnabled: false,
      currentBalanceMinor: null,
      safetyMarginMinor: params.safetyMarginMinor,
      windowDays: params.windowDays,
      totalProjectedOutflowMinor: totalOutflow,
      firstShortfallDate: null,
      firstGapMinor: 0,
      suggestedTopUpMinor: 0,
      dailyPoints,
      unassignedPayableCount: params.unassignedPayables.length,
      unassignedPayables: params.unassignedPayables,
    };
  }

  let running = params.currentBalanceMinor;
  let firstShortfallDate: string | null = null;
  let firstGapMinor = 0;

  for (const date of sortedDates) {
    const items = byDate.get(date) ?? [];
    const dayOutflowMinor = items.reduce((sum, x) => sum + x.amountMinor, 0);
    running -= dayOutflowMinor;
    const isShortfall = running < params.safetyMarginMinor;
    if (isShortfall && firstShortfallDate === null) {
      firstShortfallDate = date;
      firstGapMinor = params.safetyMarginMinor - running;
    }
    dailyPoints.push({
      date,
      dayOutflowMinor,
      projectedBalanceAfterMinor: running,
      isShortfall,
      items,
    });
  }

  const suggestedTopUpMinor = Math.max(
    0,
    totalOutflow + params.safetyMarginMinor - params.currentBalanceMinor,
  );

  return {
    accountId: params.accountId,
    accountName: params.accountName,
    currencyCode: params.currencyCode,
    balanceEnabled: true,
    currentBalanceMinor: params.currentBalanceMinor,
    safetyMarginMinor: params.safetyMarginMinor,
    windowDays: params.windowDays,
    totalProjectedOutflowMinor: totalOutflow,
    firstShortfallDate,
    firstGapMinor,
    suggestedTopUpMinor,
    dailyPoints,
    unassignedPayableCount: params.unassignedPayables.length,
    unassignedPayables: params.unassignedPayables,
  };
}
