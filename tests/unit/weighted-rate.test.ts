import { describe, expect, it } from "vitest";
import {
  aggregateCurrencyWeightedRates,
  computeMovingWeightedAccountStates,
  type WeightedLedgerEntry,
} from "../../src/domain/accounts/weightedRate";

const minorUnitsMap = new Map<string, number>([
  ["CNY", 2],
  ["INR", 2],
  ["USD", 2],
  ["JPY", 0],
]);

describe("Moving Weighted Average FX (D291)", () => {
  it("computes moving weighted rate across initial, consumption, and subsequent recharge", () => {
    // 1) Initial / recharge: 1000 INR for 80 CNY (rate 0.08)
    // 2) Spend 400 INR -> remaining 600 INR, cost pool 48 CNY (rate stays 0.08)
    // 3) Recharge 1000 INR for 90 CNY -> remaining 1600 INR, cost pool 138 CNY (rate 0.08625)
    const entries: WeightedLedgerEntry[] = [
      {
        accountId: "a1",
        currencyCode: "INR",
        signedMinor: 100_000,
        kind: "initial",
        purchaseCostMinor: 8_000,
        purchaseCostCurrencyCode: "CNY",
        occurredAt: "2026-12-01T00:00:00Z",
      },
      {
        accountId: "a1",
        currencyCode: "INR",
        signedMinor: -40_000,
        kind: "payment",
        purchaseCostMinor: null,
        purchaseCostCurrencyCode: null,
        occurredAt: "2026-12-05T00:00:00Z",
      },
      {
        accountId: "a1",
        currencyCode: "INR",
        signedMinor: 100_000,
        kind: "recharge",
        purchaseCostMinor: 9_000,
        purchaseCostCurrencyCode: "CNY",
        occurredAt: "2026-12-10T00:00:00Z",
      },
    ];

    const states = computeMovingWeightedAccountStates({
      entries,
      baseCurrency: "CNY",
      baseMinorUnits: 2,
      minorUnitsMap,
    });
    const st = states.get("a1");
    expect(st).toBeDefined();
    expect(st?.balanceMinor).toBe(160_000);
    expect(st?.costPoolBaseMinor).toBe(13_800);
    expect(st?.rateDecimal).toBe("0.08625");

    const rates = aggregateCurrencyWeightedRates({
      accountStates: states,
      baseCurrency: "CNY",
      baseMinorUnits: 2,
      minorUnitsMap,
    });
    expect(rates.get("INR")?.rateDecimal).toBe("0.08625");
  });

  it("resets base cleanly when balance is exhausted or negative before next recharge", () => {
    const entries: WeightedLedgerEntry[] = [
      {
        accountId: "a1",
        currencyCode: "USD",
        signedMinor: 1_000, // 10 USD
        kind: "recharge",
        purchaseCostMinor: 7_000, // 70 CNY (7.0)
        purchaseCostCurrencyCode: "CNY",
        occurredAt: "2026-12-01T00:00:00Z",
      },
      {
        accountId: "a1",
        currencyCode: "USD",
        signedMinor: -1_200, // -12 USD -> balance -2 USD, cost pool 0
        kind: "payment",
        purchaseCostMinor: null,
        purchaseCostCurrencyCode: null,
        occurredAt: "2026-12-02T00:00:00Z",
      },
      {
        accountId: "a1",
        currencyCode: "USD",
        signedMinor: 2_000, // +20 USD for 146 CNY -> fresh rate 7.3
        kind: "recharge",
        purchaseCostMinor: 14_600,
        purchaseCostCurrencyCode: "CNY",
        occurredAt: "2026-12-03T00:00:00Z",
      },
    ];

    const states = computeMovingWeightedAccountStates({
      entries,
      baseCurrency: "CNY",
      baseMinorUnits: 2,
      minorUnitsMap,
    });
    expect(states.get("USD")).toBeUndefined();
    expect(states.get("a1")?.rateDecimal).toBe("7.3");
  });

  it("marks unknown cost instead of inventing an average", () => {
    const entries: WeightedLedgerEntry[] = [
      {
        accountId: "a1",
        currencyCode: "USD",
        signedMinor: 10_000, // 100 USD
        kind: "initial",
        purchaseCostMinor: 72_000, // 720 CNY -> 7.2
        purchaseCostCurrencyCode: "CNY",
        occurredAt: "2026-12-01T00:00:00Z",
      },
      {
        accountId: "a1",
        currencyCode: "USD",
        signedMinor: 10_000, // +100 USD without explicit base cost
        kind: "recharge",
        purchaseCostMinor: null,
        purchaseCostCurrencyCode: null,
        occurredAt: "2026-12-02T00:00:00Z",
      },
    ];

    const states = computeMovingWeightedAccountStates({
      entries,
      baseCurrency: "CNY",
      baseMinorUnits: 2,
      minorUnitsMap,
    });
    expect(states.get("a1")?.balanceMinor).toBe(20_000);
    expect(states.get("a1")?.rateDecimal).toBeNull();
  });

  it("handles zero-decimal currency (JPY) and multi-account aggregation", () => {
    const entries: WeightedLedgerEntry[] = [
      {
        accountId: "jp1",
        currencyCode: "JPY",
        signedMinor: 1000, // 1000 JPY
        kind: "initial",
        purchaseCostMinor: 4800, // 48 CNY (0.048)
        purchaseCostCurrencyCode: "CNY",
        occurredAt: "2026-12-01T00:00:00Z",
      },
      {
        accountId: "jp2",
        currencyCode: "JPY",
        signedMinor: 3000, // 3000 JPY
        kind: "recharge",
        purchaseCostMinor: 15600, // 156 CNY (0.052)
        purchaseCostCurrencyCode: "CNY",
        occurredAt: "2026-12-02T00:00:00Z",
      },
    ];

    const states = computeMovingWeightedAccountStates({
      entries,
      baseCurrency: "CNY",
      baseMinorUnits: 2,
      minorUnitsMap,
    });
    const agg = aggregateCurrencyWeightedRates({
      accountStates: states,
      baseCurrency: "CNY",
      baseMinorUnits: 2,
      minorUnitsMap,
    });
    // (48 + 156) / (1000 + 3000) = 204 / 4000 = 0.051
    expect(agg.get("JPY")?.rateDecimal).toBe("0.051");
    expect(agg.get("JPY")?.remainingNativeMinor).toBe(4000);
    expect(agg.get("JPY")?.remainingCostBaseMinor).toBe(20400);
  });

  it("REV-003: ignores bogus manual purchaseCostMinor on ordinary foreign outflows while preserving bill_correction", () => {
    const entries: WeightedLedgerEntry[] = [
      {
        accountId: "php1",
        currencyCode: "PHP",
        signedMinor: 10_000,
        kind: "initial",
        purchaseCostMinor: 1_000,
        purchaseCostCurrencyCode: "CNY",
        occurredAt: "2026-12-01T00:00:00Z",
      },
      {
        accountId: "php1",
        currencyCode: "PHP",
        signedMinor: -1_000,
        kind: "bill_refund",
        purchaseCostMinor: 900, // bogus manual cost MUST NOT drain pool to 100
        purchaseCostCurrencyCode: "CNY",
        occurredAt: "2026-12-02T00:00:00Z",
      },
    ];
    const states = computeMovingWeightedAccountStates({
      entries,
      baseCurrency: "CNY",
      baseMinorUnits: 2,
      minorUnitsMap: new Map([
        ["CNY", 2],
        ["PHP", 2],
      ]),
    });
    expect(states.get("php1")?.balanceMinor).toBe(9_000);
    expect(states.get("php1")?.costPoolBaseMinor).toBe(900);
  });
});
