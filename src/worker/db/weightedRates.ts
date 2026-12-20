import {
  aggregateCurrencyWeightedRates,
  computeMovingWeightedAccountStates,
  type WeightedLedgerEntry,
} from "../../domain/accounts/weightedRate";
import type { EffectiveExchangeRateItem } from "../../shared/api";

export interface EffectiveRatesResult {
  baseCurrency: string;
  items: EffectiveExchangeRateItem[];
  rateMap: Map<string, string>;
  accountRates: Map<string, string>;
  accountStates: ReturnType<typeof computeMovingWeightedAccountStates>;
}

/**
 * Compute live moving weighted average FX rates from account_ledger, merged with manual
 * exchange_rates as fallback, filtered to currencies actually used in business data (D291).
 */
export async function readEffectiveCurrencyRates(
  db: D1Database,
  baseCurrencyInput?: string,
): Promise<EffectiveRatesResult> {
  const baseCurrency = (baseCurrencyInput ?? "CNY").toUpperCase();

  const [curRows, ledgerRows, manualRows, usedSubRows, usedCarRows, usedAcctRows, usedBillRows] =
    await Promise.all([
      db
        .prepare(`SELECT code, minor_units FROM reference_currencies`)
        .all<{ code: string; minor_units: number }>(),
      db
        .prepare(
          `SELECT account_id, currency_code, signed_minor, kind,
                  purchase_cost_minor, purchase_cost_currency_code, created_at AS occurred_at
           FROM account_ledger
           WHERE currency_code <> ? ORDER BY created_at ASC, rowid ASC`,
        )
        .bind(baseCurrency)
        .all<{
          account_id: string;
          currency_code: string;
          signed_minor: number;
          kind: string;
          purchase_cost_minor: number | null;
          purchase_cost_currency_code: string | null;
          occurred_at: string;
        }>(),
      db
        .prepare(
          `SELECT id, from_currency, to_currency, rate_decimal, note, updated_at
           FROM exchange_rates
           WHERE to_currency = ?
           ORDER BY effective_at DESC`,
        )
        .bind(baseCurrency)
        .all<{
          id: string;
          from_currency: string;
          to_currency: string;
          rate_decimal: string;
          note: string;
          updated_at: string;
        }>(),
      db
        .prepare(`SELECT DISTINCT currency_code FROM subscriptions WHERE status != 'archived'`)
        .all<{ currency_code: string }>(),
      db
        .prepare(`SELECT DISTINCT currency_code FROM cars`)
        .all<{ currency_code: string }>(),
      db
        .prepare(`SELECT DISTINCT currency_code FROM payment_accounts WHERE is_active = 1`)
        .all<{ currency_code: string }>(),
      db
        .prepare(`SELECT DISTINCT currency_code FROM bills WHERE status != 'voided'`)
        .all<{ currency_code: string }>(),
    ]);

  const minorUnitsMap = new Map<string, number>();
  for (const r of curRows.results) {
    minorUnitsMap.set(r.code, r.minor_units);
  }
  const baseMinorUnits = minorUnitsMap.get(baseCurrency) ?? 2;

  const entries: WeightedLedgerEntry[] = ledgerRows.results.map((r) => ({
    accountId: r.account_id,
    currencyCode: r.currency_code,
    signedMinor: r.signed_minor,
    kind: r.kind,
    purchaseCostMinor: r.purchase_cost_minor,
    purchaseCostCurrencyCode: r.purchase_cost_currency_code,
    occurredAt: r.occurred_at,
  }));

  const accountStates = computeMovingWeightedAccountStates({
    entries,
    baseCurrency,
    baseMinorUnits,
    minorUnitsMap,
  });

  const weightedByCurrency = aggregateCurrencyWeightedRates({
    accountStates,
    baseCurrency,
    baseMinorUnits,
    minorUnitsMap,
  });

  const manualByCurrency = new Map<
    string,
    { id: string; rateDecimal: string; note: string; updatedAt: string }
  >();
  for (const m of manualRows.results) {
    if (!manualByCurrency.has(m.from_currency)) {
      manualByCurrency.set(m.from_currency, {
        id: m.id,
        rateDecimal: m.rate_decimal,
        note: m.note,
        updatedAt: m.updated_at,
      });
    }
  }

  // Collect only currencies actually used across active subscriptions, cars, accounts, bills, or manual rates
  const usedCurrencies = new Set<string>();
  for (const r of usedSubRows.results) usedCurrencies.add(r.currency_code);
  for (const r of usedCarRows.results) usedCurrencies.add(r.currency_code);
  for (const r of usedAcctRows.results) usedCurrencies.add(r.currency_code);
  for (const r of usedBillRows.results) usedCurrencies.add(r.currency_code);
  for (const c of weightedByCurrency.keys()) usedCurrencies.add(c);
  for (const c of manualByCurrency.keys()) usedCurrencies.add(c);
  usedCurrencies.delete(baseCurrency);

  const items: EffectiveExchangeRateItem[] = [];
  const rateMap = new Map<string, string>();
  const accountRates = new Map<string, string>();

  for (const [acctId, st] of accountStates.entries()) {
    if (st.rateDecimal) {
      accountRates.set(acctId, st.rateDecimal);
    }
  }

  for (const cur of Array.from(usedCurrencies).sort()) {
    const weighted = weightedByCurrency.get(cur);
    const manual = manualByCurrency.get(cur);
    if (weighted) {
      rateMap.set(`${cur}->${baseCurrency}`, weighted.rateDecimal);
      items.push({
        currencyCode: cur,
        baseCurrency,
        rateDecimal: weighted.rateDecimal,
        source: "weighted",
        remainingNativeMinor: weighted.remainingNativeMinor,
        remainingCostBaseMinor: weighted.remainingCostBaseMinor,
        updatedAt: weighted.updatedAt,
        manualRateId: manual?.id ?? null,
        note: "按账户剩余余额与充值实付自动加权",
      });
    } else if (manual) {
      rateMap.set(`${cur}->${baseCurrency}`, manual.rateDecimal);
      items.push({
        currencyCode: cur,
        baseCurrency,
        rateDecimal: manual.rateDecimal,
        source: "manual",
        remainingNativeMinor: null,
        remainingCostBaseMinor: null,
        updatedAt: manual.updatedAt,
        manualRateId: manual.id,
        note: manual.note || "手工兜底参考汇率",
      });
    } else {
      items.push({
        currencyCode: cur,
        baseCurrency,
        rateDecimal: null,
        source: "missing",
        remainingNativeMinor: null,
        remainingCostBaseMinor: null,
        updatedAt: null,
        manualRateId: null,
        note: "尚未有充值记录或手工参考汇率",
      });
    }
  }

  return { baseCurrency, items, rateMap, accountRates, accountStates };
}

/** Exact proportional cost in CNY minor units; unknown balances never use reference FX. */
export async function readAccountWeightedState(db: D1Database, accountId: string) {
  const rows = await db.prepare(
    `SELECT account_id, currency_code, signed_minor, kind, purchase_cost_minor,
            purchase_cost_currency_code, created_at AS occurred_at FROM account_ledger
     WHERE account_id = ? ORDER BY created_at, rowid`
  ).bind(accountId).all<{
    account_id: string; currency_code: string; signed_minor: number; kind: string;
    purchase_cost_minor: number | null; purchase_cost_currency_code: string | null; occurred_at: string;
  }>();
  return computeMovingWeightedAccountStates({
    entries: rows.results.map(r => ({
      accountId: r.account_id, currencyCode: r.currency_code, signedMinor: r.signed_minor,
      kind: r.kind, purchaseCostMinor: r.purchase_cost_minor,
      purchaseCostCurrencyCode: r.purchase_cost_currency_code, occurredAt: r.occurred_at,
    })),
    baseCurrency: "CNY", baseMinorUnits: 2, minorUnitsMap: new Map(),
  }).get(accountId);
}

export async function readAccountConsumptionCost(db: D1Database, accountId: string, amount: number): Promise<number | null> {
  const state = await readAccountWeightedState(db, accountId);
  if (!state || state.costPoolBaseMinor === null || state.balanceMinor <= 0 || amount > state.balanceMinor) return null;
  const balance = BigInt(state.balanceMinor);
  return Number((BigInt(state.costPoolBaseMinor) * BigInt(amount) + balance / 2n) / balance);
}
