import type { CurrencyItem } from "./api";

export const MAX_SAFE_MINOR_AMOUNT = 99_999_999_999;

export const REGION_DEFAULT_CURRENCY_MAP: Readonly<Record<string, string>> = {
  CN: "CNY",
  HK: "HKD",
  TW: "TWD",
  US: "USD",
  JP: "JPY",
  SG: "SGD",
  TR: "TRY",
  IN: "INR",
  ID: "IDR",
  PH: "PHP",
  VN: "VND",
  NG: "NGN",
  EU: "EUR",
};

export type ParseDisplayAmountResult =
  | { ok: true; minor: number }
  | { ok: false; message: string };

/**
 * Parse a human-entered decimal money string (e.g. "270", "19.99") into exact integer
 * minor units using pure string digit shifting (never floating-point multiplication).
 */
export function parseDisplayAmountToMinor(
  rawInput: string | number,
  minorUnits: number,
  options: { allowNegative?: boolean } = {},
): ParseDisplayAmountResult {
  const normalized = String(rawInput ?? "")
    .trim()
    .replaceAll(",", "")
    .replaceAll(" ", "");

  if (!normalized) {
    return { ok: false, message: "请输入金额。" };
  }

  let sign = 1;
  let unsigned = normalized;
  if (unsigned.startsWith("-")) {
    if (!options.allowNegative) {
      return { ok: false, message: "金额不能为负数。" };
    }
    sign = -1;
    unsigned = unsigned.slice(1);
  } else if (unsigned.startsWith("+")) {
    unsigned = unsigned.slice(1);
  }

  if (!/^\d+(?:\.\d+)?$/.test(unsigned)) {
    return { ok: false, message: "请输入合法的数值金额，例如 270 或 19.99。" };
  }

  const parts = unsigned.split(".");
  const wholePart = parts[0] ?? "0";
  const fracPart = parts[1] ?? "";

  if (minorUnits === 0 && parts.length > 1) {
    return { ok: false, message: "该币种不支持小数位，请输入整数金额。" };
  }
  if (fracPart.length > minorUnits) {
    return {
      ok: false,
      message: `该币种最多支持 ${minorUnits} 位小数。`,
    };
  }

  const paddedFrac = fracPart.padEnd(minorUnits, "0");
  const combinedDigits = `${wholePart}${paddedFrac}`.replace(/^0+(?=\d)/, "");
  const absMinor = Number(combinedDigits);

  if (!Number.isSafeInteger(absMinor) || absMinor > MAX_SAFE_MINOR_AMOUNT) {
    return { ok: false, message: "金额超出允许范围。" };
  }

  const minor = absMinor === 0 ? 0 : sign * absMinor;
  return { ok: true, minor };
}

/**
 * Format integer minor units into an editable plain decimal string (no currency symbol or commas).
 */
export function formatMinorToInputString(
  amountMinor: number,
  minorUnits: number,
): string {
  if (!Number.isSafeInteger(amountMinor)) {
    return "0";
  }
  if (minorUnits === 0) {
    return String(amountMinor);
  }
  const sign = amountMinor < 0 ? "-" : "";
  const abs = Math.abs(amountMinor);
  const divisor = 10 ** minorUnits;
  const whole = Math.floor(abs / divisor);
  const fracNum = abs % divisor;
  if (fracNum === 0) {
    return `${sign}${whole}`;
  }
  const frac = String(fracNum).padStart(minorUnits, "0").replace(/0+$/, "");
  return `${sign}${whole}.${frac}`;
}

/**
 * Format integer minor units for UI display with currency symbol and optional ISO code.
 */
export function formatMinorMoney(
  amountMinor: number,
  currencyCode: string,
  currencies: readonly CurrencyItem[],
  options: { showCode?: boolean } = {},
): string {
  const cur = currencies.find((c) => c.code === currencyCode);
  const minorUnits = cur?.minorUnits ?? 2;
  const symbol = cur?.symbol ?? currencyCode;
  const suffix = options.showCode ? ` ${currencyCode}` : "";
  if (minorUnits === 0) {
    return `${symbol}${amountMinor}${suffix}`;
  }
  const divisor = 10 ** minorUnits;
  const sign = amountMinor < 0 ? "-" : "";
  const abs = Math.abs(amountMinor);
  const whole = Math.floor(abs / divisor);
  const frac = String(abs % divisor).padStart(minorUnits, "0");
  return `${sign}${symbol}${whole}.${frac}${suffix}`;
}
