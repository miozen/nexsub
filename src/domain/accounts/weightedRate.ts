export interface WeightedLedgerEntry {
  accountId: string;
  currencyCode: string;
  signedMinor: number;
  kind: string;
  purchaseCostMinor: number | null;
  purchaseCostCurrencyCode: string | null;
  occurredAt: string;
}

export interface AccountWeightedState {
  accountId: string;
  currencyCode: string;
  balanceMinor: number;
  costPoolBaseMinor: number | null;
  rateDecimal: string | null;
  lastUpdatedAt: string | null;
}

export interface CurrencyWeightedRateSummary {
  currencyCode: string;
  baseCurrency: string;
  rateDecimal: string;
  remainingNativeMinor: number;
  remainingCostBaseMinor: number;
  updatedAt: string | null;
}

/**
 * Compute exact decimal rate string (1 fromCurrency = rate toCurrency) using BigInt
 * scaled to 6 decimal places, trimming trailing insignificant zeros (keeping >= 4 decimals if < 1).
 */
export function computeDecimalRateFromMinors(params: {
  nativeMinor: bigint;
  nativeMinorUnits: number;
  baseMinor: bigint;
  baseMinorUnits: number;
}): string | null {
  if (params.nativeMinor <= 0n || params.baseMinor < 0n) {
    return null;
  }
  if (params.baseMinor === 0n) return "0";
  const scale = 6n;
  const scaleFactor = 10n ** scale;
  const nativeFactor = 10n ** BigInt(params.nativeMinorUnits);
  const baseFactor = 10n ** BigInt(params.baseMinorUnits);

  // rate = (baseMinor / baseFactor) / (nativeMinor / nativeFactor)
  // scaled = round(baseMinor * nativeFactor * 10^6 / (nativeMinor * baseFactor))
  const numerator = params.baseMinor * nativeFactor * scaleFactor;
  const denominator = params.nativeMinor * baseFactor;
  const scaled = (numerator + denominator / 2n) / denominator;

  if (scaled <= 0n) {
    return "0.000001";
  }

  const intPart = scaled / scaleFactor;
  const fracRaw = (scaled % scaleFactor).toString().padStart(6, "0");
  const fracTrimmed = fracRaw.replace(/0+$/, "");
  if (fracTrimmed.length === 0) {
    return intPart.toString();
  }
  return `${intPart.toString()}.${fracTrimmed}`;
}

/**
 * Compute moving weighted average cost state per account in chronological order.
 *
 * Rules (D291):
 * Positive entries carry actual CNY cost (including explicit zero); a missing
 * cost keeps the pool unknown until exhausted. Negative entries use the locked
 * cost snapshot or proportional remaining cost for older ledger entries.
 */
export function computeMovingWeightedAccountStates(params: {
  entries: readonly WeightedLedgerEntry[];
  baseCurrency: string;
  baseMinorUnits: number;
  minorUnitsMap: ReadonlyMap<string, number>;
}): Map<string, AccountWeightedState> {
  const byAccount = new Map<string, WeightedLedgerEntry[]>();
  for (const e of params.entries) {
    if (e.currencyCode === params.baseCurrency) continue;
    const list = byAccount.get(e.accountId);
    if (list) list.push(e);
    else byAccount.set(e.accountId, [e]);
  }

  const states = new Map<string, AccountWeightedState>();

  for (const [accountId, list] of byAccount.entries()) {
    const sorted = [...list].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
    const currencyCode = sorted[0]?.currencyCode ?? "";
    const nativeMinorUnits = params.minorUnitsMap.get(currencyCode) ?? 2;

    let balance = 0n;
    let costPool: bigint | null = 0n;
    let lastUpdatedAt: string | null = null;

    for (const entry of sorted) {
      const delta = BigInt(entry.signedMinor);
      const explicitCost = entry.purchaseCostMinor !== null &&
        entry.purchaseCostMinor >= 0 &&
        entry.purchaseCostCurrencyCode === params.baseCurrency
        ? BigInt(entry.purchaseCostMinor) : null;
      const nextBalance = balance + delta;
      if (delta > 0n) {
        if (nextBalance <= 0n) {
          costPool = 0n;
        } else if (explicitCost === null) {
          costPool = null;
        } else if (balance <= 0n) {
          costPool = (explicitCost * nextBalance + delta / 2n) / delta;
        } else if (costPool !== null) {
          costPool += explicitCost;
        }
      } else if (delta < 0n) {
        if (nextBalance <= 0n) {
          costPool = 0n;
        } else if (costPool !== null) {
          // REV-003: Ordinary outflows from a known foreign cost pool must deduct by moving weighted average;
          // only explicit error corrections reversing a prior inflow may remove a specific original cost.
          const allowExplicitRemoval = entry.kind === "bill_correction" && explicitCost !== null;
          const removed: bigint = allowExplicitRemoval
            ? explicitCost
            : (costPool * -delta + balance / 2n) / balance;
          costPool = removed <= costPool ? costPool - removed : null;
        }
      }
      balance = nextBalance;
      lastUpdatedAt = entry.occurredAt;
    }

    const currentRate = balance > 0n && costPool !== null
      ? computeDecimalRateFromMinors({
          nativeMinor: balance,
          nativeMinorUnits,
          baseMinor: costPool,
          baseMinorUnits: params.baseMinorUnits,
        })
      : null;

    states.set(accountId, {
      accountId,
      currencyCode,
      balanceMinor: Number(balance),
      costPoolBaseMinor: costPool === null ? null : Number(costPool),
      rateDecimal: currentRate,
      lastUpdatedAt,
    });
  }

  return states;
}

/**
 * Aggregate per-account moving weighted states into currency-level live weighted FX rates.
 * Aggregate positive balances with known cost. An unknown positive balance
 * prevents a currency-level weighted rate from being presented as exact.
 */
export function aggregateCurrencyWeightedRates(params: {
  accountStates: ReadonlyMap<string, AccountWeightedState>;
  baseCurrency: string;
  baseMinorUnits: number;
  minorUnitsMap: ReadonlyMap<string, number>;
}): Map<string, CurrencyWeightedRateSummary> {
  const byCurrency = new Map<string, AccountWeightedState[]>();
  for (const st of params.accountStates.values()) {
    if (st.currencyCode === params.baseCurrency) continue;
    const list = byCurrency.get(st.currencyCode);
    if (list) list.push(st);
    else byCurrency.set(st.currencyCode, [st]);
  }

  const out = new Map<string, CurrencyWeightedRateSummary>();

  for (const [currencyCode, list] of byCurrency.entries()) {
    let totalNative = 0n;
    let totalCost = 0n;
    let latestUpdated: string | null = null;

    for (const st of list) {
      if (st.balanceMinor > 0 && st.costPoolBaseMinor !== null) {
        totalNative += BigInt(st.balanceMinor);
        totalCost += BigInt(st.costPoolBaseMinor);
      }
      if (st.lastUpdatedAt && (!latestUpdated || st.lastUpdatedAt > latestUpdated)) {
        latestUpdated = st.lastUpdatedAt;
      }
    }

    const nativeMinorUnits = params.minorUnitsMap.get(currencyCode) ?? 2;

    if (list.some((st) => st.balanceMinor > 0 && st.costPoolBaseMinor === null)) continue;
    if (totalNative > 0n) {
      const rate = computeDecimalRateFromMinors({
        nativeMinor: totalNative,
        nativeMinorUnits,
        baseMinor: totalCost,
        baseMinorUnits: params.baseMinorUnits,
      });
      if (rate) {
        out.set(currencyCode, {
          currencyCode,
          baseCurrency: params.baseCurrency,
          rateDecimal: rate,
          remainingNativeMinor: Number(totalNative),
          remainingCostBaseMinor: Number(totalCost),
          updatedAt: latestUpdated,
        });
        continue;
      }
    }

  }

  return out;
}
