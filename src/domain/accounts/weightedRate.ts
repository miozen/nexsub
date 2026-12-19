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
  costPoolBaseMinor: number;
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
  if (params.nativeMinor <= 0n || params.baseMinor <= 0n) {
    return null;
  }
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
 * - initial / recharge with base purchase cost:
 *   If prior balance <= 0, reset pool cleanly to (delta, cost) so negative/exhausted balances never skew FX.
 *   Otherwise add (balance + delta, costPool + cost) and recompute weighted rate.
 * - outflows (signedMinor < 0):
 *   Proportionally reduce costPool while preserving current weighted rate.
 * - refunds / positive corrections without explicit cost:
 *   Restore costPool proportionally using last valid rate if available.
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
    let costPool = 0n;
    let lastRate: string | null = null;
    let lastUpdatedAt: string | null = null;

    for (const entry of sorted) {
      const delta = BigInt(entry.signedMinor);
      const hasValidBaseCost =
        entry.purchaseCostMinor !== null &&
        entry.purchaseCostMinor > 0 &&
        entry.purchaseCostCurrencyCode === params.baseCurrency;

      if ((entry.kind === "initial" || entry.kind === "recharge") && delta > 0n) {
        if (hasValidBaseCost) {
          const addedCost = BigInt(entry.purchaseCostMinor as number);
          if (balance <= 0n || costPool <= 0n) {
            balance = delta;
            costPool = addedCost;
          } else {
            balance += delta;
            costPool += addedCost;
          }
          lastRate = computeDecimalRateFromMinors({
            nativeMinor: balance,
            nativeMinorUnits,
            baseMinor: costPool,
            baseMinorUnits: params.baseMinorUnits,
          });
          lastUpdatedAt = entry.occurredAt;
        } else {
          // Positive inflow without cost info: keep existing weighted rate by scaling costPool
          if (balance > 0n && costPool > 0n) {
            const addedCost = (costPool * delta + balance / 2n) / balance;
            costPool += addedCost;
          }
          balance += delta;
        }
      } else if (delta < 0n) {
        const absOut = -delta;
        if (balance > 0n && costPool > 0n) {
          if (absOut >= balance) {
            costPool = 0n;
          } else {
            const costOut = (costPool * absOut + balance / 2n) / balance;
            costPool = costPool > costOut ? costPool - costOut : 0n;
          }
        }
        balance += delta;
      } else if (delta > 0n) {
        // Positive refund / correction / calibration inflow
        if (hasValidBaseCost) {
          const addedCost = BigInt(entry.purchaseCostMinor as number);
          if (balance <= 0n || costPool <= 0n) {
            balance = delta;
            costPool = addedCost;
          } else {
            balance += delta;
            costPool += addedCost;
          }
          lastRate = computeDecimalRateFromMinors({
            nativeMinor: balance,
            nativeMinorUnits,
            baseMinor: costPool,
            baseMinorUnits: params.baseMinorUnits,
          });
          lastUpdatedAt = entry.occurredAt;
        } else {
          if (balance > 0n && costPool > 0n) {
            const addedCost = (costPool * delta + balance / 2n) / balance;
            costPool += addedCost;
          }
          balance += delta;
        }
      }
    }

    const currentRate =
      balance > 0n && costPool > 0n
        ? computeDecimalRateFromMinors({
            nativeMinor: balance,
            nativeMinorUnits,
            baseMinor: costPool,
            baseMinorUnits: params.baseMinorUnits,
          })
        : lastRate;

    states.set(accountId, {
      accountId,
      currencyCode,
      balanceMinor: Number(balance),
      costPoolBaseMinor: Number(costPool),
      rateDecimal: currentRate,
      lastUpdatedAt,
    });
  }

  return states;
}

/**
 * Aggregate per-account moving weighted states into currency-level live weighted FX rates.
 * Active accounts with positive balance & cost pool are aggregated together; if all accounts
 * of a currency have exhausted balance, fall back to the most recently updated account rate.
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
      if (st.balanceMinor > 0 && st.costPoolBaseMinor > 0) {
        totalNative += BigInt(st.balanceMinor);
        totalCost += BigInt(st.costPoolBaseMinor);
      }
      if (st.lastUpdatedAt && (!latestUpdated || st.lastUpdatedAt > latestUpdated)) {
        latestUpdated = st.lastUpdatedAt;
      }
    }

    const nativeMinorUnits = params.minorUnitsMap.get(currencyCode) ?? 2;

    if (totalNative > 0n && totalCost > 0n) {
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

    // Fallback: most recently updated account that has a last valid weighted rate
    const fallback = [...list]
      .filter((s) => s.rateDecimal !== null)
      .sort((a, b) => (b.lastUpdatedAt ?? "").localeCompare(a.lastUpdatedAt ?? ""))[0];

    if (fallback && fallback.rateDecimal) {
      out.set(currencyCode, {
        currencyCode,
        baseCurrency: params.baseCurrency,
        rateDecimal: fallback.rateDecimal,
        remainingNativeMinor: Math.max(0, fallback.balanceMinor),
        remainingCostBaseMinor: Math.max(0, fallback.costPoolBaseMinor),
        updatedAt: fallback.lastUpdatedAt,
      });
    }
  }

  return out;
}
