import { describe, expect, it } from "vitest";
import { computeAccountForecast } from "../../src/domain/accounts/forecast";
import {
  computeBillBalances,
  computeGiftCardReferenceCost,
  convertMinorByRate,
  roundHalfAwayFromZero,
  validateNonNegativeMinor,
  validateSignedMinor,
} from "../../src/domain/bills/accounting";

describe("S03 Accounting & Forecast Pure Domain Logic", () => {
  it("computes bill balance invariants and rejects negative final or over-settled amounts (D257, AC-H04)", () => {
    const partial = computeBillBalances(3000, 0, 1000);
    expect(partial.ok).toBe(true);
    if (partial.ok) {
      expect(partial.value).toEqual({
        finalMinor: 3000,
        netSettledMinor: 1000,
        remainingMinor: 2000,
        status: "pending",
        displayStatus: "partial",
      });
    }

    const waivedAndRefunded = computeBillBalances(3000, -1000, 2000);
    expect(waivedAndRefunded.ok).toBe(true);
    if (waivedAndRefunded.ok) {
      expect(waivedAndRefunded.value).toEqual({
        finalMinor: 2000,
        netSettledMinor: 2000,
        remainingMinor: 0,
        status: "settled",
        displayStatus: "settled",
      });
    }

    expect(computeBillBalances(1000, -1100, 0).ok).toBe(false);
    expect(computeBillBalances(1000, 0, -1).ok).toBe(false);
    expect(computeBillBalances(1000, 0, 1001).ok).toBe(false);
    expect(validateSignedMinor(0)).toBe(false);
    expect(validateSignedMinor(-500)).toBe(true);
    expect(validateNonNegativeMinor(0)).toBe(true);
    expect(validateNonNegativeMinor(-1)).toBe(false);
  });

  it("computes gift card proportional reference cost with zero float drift (D92, AC-M06)", () => {
    expect(computeGiftCardReferenceCost(10000, 50000, 6000)).toBe(1200);
    // Exact half rounds away from zero
    expect(roundHalfAwayFromZero(5n, 2n)).toBe(3n);
    expect(roundHalfAwayFromZero(-5n, 2n)).toBe(-3n);
    expect(computeGiftCardReferenceCost(1, 2, 3)).toBe(2);
    expect(computeGiftCardReferenceCost(0, 50000, 6000)).toBeNull();
  });

  it("converts minor units across currencies including zero-decimal VND (D255, AC-H03)", () => {
    // 379 PHP (37900 minor) at 1 PHP = 0.0175 USD -> 663 cents (6.63 USD)
    expect(convertMinorByRate(37900, 2, 2, "0.0175")).toBe(663);
    // 100 USD (10000 minor) at 1 USD = 25000 VND (0 minor units) -> 2500000 VND
    expect(convertMinorByRate(10000, 2, 0, "25000")).toBe(2500000);
    // Invalid rate
    expect(convertMinorByRate(100, 2, 2, "0")).toBeNull();
    expect(convertMinorByRate(100, 2, 2, "abc")).toBeNull();
  });

  it("computes 30-day native cashflow forecast with shortfalls, same-day grouping, and unassigned payables (AC-M04)", () => {
    const initial = computeAccountForecast({
      accountId: "acc_php",
      accountName: "PHP Wallet",
      currencyCode: "PHP",
      balanceEnabled: true,
      currentBalanceMinor: 50000,
      safetyMarginMinor: 0,
      windowDays: 30,
      assignedOutflows: [
        {
          dueDate: "2026-04-05",
          title: "Sub A",
          amountMinor: 37900,
          currencyCode: "PHP",
          source: "pending_bill",
        },
        {
          dueDate: "2026-04-12",
          title: "Sub B",
          amountMinor: 10000,
          currencyCode: "PHP",
          source: "scheduled_cycle",
        },
        {
          dueDate: "2026-04-12",
          title: "Sub C",
          amountMinor: 13900,
          currencyCode: "PHP",
          source: "scheduled_cycle",
        },
        // Cross-currency item ignored on native PHP forecast
        {
          dueDate: "2026-04-15",
          title: "USD Sub",
          amountMinor: 99900,
          currencyCode: "USD",
          source: "pending_bill",
        },
      ],
      unassignedPayables: [
        {
          dueDate: "2026-04-20",
          title: "Unassigned Sub",
          amountMinor: 20000,
          currencyCode: "PHP",
          source: "pending_bill",
        },
      ],
    });

    expect(initial.totalProjectedOutflowMinor).toBe(61800);
    expect(initial.firstShortfallDate).toBe("2026-04-12");
    expect(initial.firstGapMinor).toBe(11800);
    expect(initial.suggestedTopUpMinor).toBe(11800);
    expect(initial.dailyPoints).toHaveLength(2);
    expect(initial.dailyPoints[1]?.dayOutflowMinor).toBe(23900);
    expect(initial.unassignedPayableCount).toBe(1);

    // After recharging +10000 (+100 PHP), suggested top-up drops from 11800 to 1800
    const afterTopUp = computeAccountForecast({
      accountId: "acc_php",
      accountName: "PHP Wallet",
      currencyCode: "PHP",
      balanceEnabled: true,
      currentBalanceMinor: 60000,
      safetyMarginMinor: 0,
      windowDays: 30,
      assignedOutflows: [
        {
          dueDate: "2026-04-05",
          title: "Sub A",
          amountMinor: 37900,
          currencyCode: "PHP",
          source: "pending_bill",
        },
        {
          dueDate: "2026-04-12",
          title: "Sub B+C",
          amountMinor: 23900,
          currencyCode: "PHP",
          source: "scheduled_cycle",
        },
      ],
      unassignedPayables: [],
    });
    expect(afterTopUp.suggestedTopUpMinor).toBe(1800);

    // Balance-disabled account returns null balance and never invents shortfall
    const disabled = computeAccountForecast({
      accountId: "acc_no_bal",
      accountName: "WeChat Direct",
      currencyCode: "CNY",
      balanceEnabled: false,
      currentBalanceMinor: null,
      safetyMarginMinor: 0,
      windowDays: 30,
      assignedOutflows: [
        {
          dueDate: "2026-04-05",
          title: "Sub D",
          amountMinor: 3000,
          currencyCode: "CNY",
          source: "pending_bill",
        },
      ],
      unassignedPayables: [],
    });
    expect(disabled.currentBalanceMinor).toBeNull();
    expect(disabled.suggestedTopUpMinor).toBe(0);
    expect(disabled.firstShortfallDate).toBeNull();
  });
});
