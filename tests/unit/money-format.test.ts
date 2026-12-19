import { describe, expect, it } from "vitest";
import { DEFAULT_CURRENCIES } from "../../src/domain/system/referenceSeed";
import type { CurrencyItem } from "../../src/shared/api";
import {
  formatMinorMoney,
  formatMinorToInputString,
  parseDisplayAmountToMinor,
} from "../../src/shared/money";

const currenciesFixture: CurrencyItem[] = DEFAULT_CURRENCIES.map((c) => ({
  code: c.code,
  seedKey: c.seedKey,
  name: c.name,
  symbol: c.symbol,
  minorUnits: c.minorUnits,
  sortOrder: c.sortOrder,
  isBuiltin: true,
  isActive: c.isActive,
}));

describe("Shared decimal display money parser and formatter", () => {
  it("parses standard display amounts into exact integer minor units without float drift", () => {
    expect(parseDisplayAmountToMinor("270", 2)).toEqual({ ok: true, minor: 27000 });
    expect(parseDisplayAmountToMinor("19.99", 2)).toEqual({ ok: true, minor: 1999 });
    expect(parseDisplayAmountToMinor("270.5", 2)).toEqual({ ok: true, minor: 27050 });
    expect(parseDisplayAmountToMinor("1,234.56", 2)).toEqual({ ok: true, minor: 123456 });
    expect(parseDisplayAmountToMinor("1500", 0)).toEqual({ ok: true, minor: 1500 });
    expect(parseDisplayAmountToMinor("0", 2)).toEqual({ ok: true, minor: 0 });
  });

  it("rejects invalid decimals, negative values by default, and precision overflow", () => {
    expect(parseDisplayAmountToMinor("12.345", 2).ok).toBe(false);
    expect(parseDisplayAmountToMinor("1500.5", 0).ok).toBe(false);
    expect(parseDisplayAmountToMinor("-10", 2).ok).toBe(false);
    expect(parseDisplayAmountToMinor("-10.25", 2, { allowNegative: true })).toEqual({
      ok: true,
      minor: -1025,
    });
    expect(parseDisplayAmountToMinor("", 2).ok).toBe(false);
  });

  it("formats minor units back to editable strings and currency symbols accurately", () => {
    expect(formatMinorToInputString(27000, 2)).toBe("270");
    expect(formatMinorToInputString(27050, 2)).toBe("270.5");
    expect(formatMinorToInputString(1500, 0)).toBe("1500");

    expect(formatMinorMoney(27000, "PHP", currenciesFixture)).toBe("₱270.00");
    expect(
      formatMinorMoney(27000, "PHP", currenciesFixture, { showCode: true }),
    ).toBe("₱270.00 PHP");
    expect(formatMinorMoney(279, "TRY", currenciesFixture)).toBe("₺2.79");
    expect(formatMinorMoney(-1500, "VND", currenciesFixture, { showCode: true })).toBe(
      "-₫1500 VND",
    );
    expect(formatMinorMoney(-279, "TRY", currenciesFixture)).toBe("-₺2.79");
  });
});
