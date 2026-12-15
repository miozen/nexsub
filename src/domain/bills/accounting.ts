import { MAX_SAFE_MINOR_AMOUNT } from "../subscriptions/rules";

export function validateSignedMinor(value: number): boolean {
  return (
    Number.isSafeInteger(value) &&
    value !== 0 &&
    value >= -MAX_SAFE_MINOR_AMOUNT &&
    value <= MAX_SAFE_MINOR_AMOUNT
  );
}

export function validateNonNegativeMinor(value: number): boolean {
  return (
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_SAFE_MINOR_AMOUNT
  );
}

export interface BillBalanceComputation {
  finalMinor: number;
  netSettledMinor: number;
  remainingMinor: number;
  status: "pending" | "settled";
  displayStatus: "pending" | "partial" | "settled";
}

/**
 * Compute and validate core bill invariants (D257, AC-H04):
 * - final = original + adjustment >= 0
 * - 0 <= netSettled <= final
 * - remaining = final - netSettled
 */
export function computeBillBalances(
  originalMinor: number,
  adjustmentMinor: number,
  netSettledMinor: number,
):
  | { ok: true; value: BillBalanceComputation }
  | { ok: false; message: string } {
  const finalMinor = originalMinor + adjustmentMinor;
  if (!Number.isSafeInteger(finalMinor) || finalMinor < 0) {
    return {
      ok: false,
      message: "调整后最终金额不能小于 0。",
    };
  }
  if (!Number.isSafeInteger(netSettledMinor) || netSettledMinor < 0) {
    return {
      ok: false,
      message: "净结算金额不能小于 0（退款或冲销超出已结算金额）。",
    };
  }
  if (netSettledMinor > finalMinor) {
    return {
      ok: false,
      message: "净结算金额不能大于调整后最终金额，请先登记退款或同步调减。",
    };
  }

  const remainingMinor = finalMinor - netSettledMinor;
  const status = remainingMinor === 0 ? "settled" : "pending";
  const displayStatus =
    remainingMinor === 0
      ? "settled"
      : netSettledMinor > 0
        ? "partial"
        : "pending";

  return {
    ok: true,
    value: {
      finalMinor,
      netSettledMinor,
      remainingMinor,
      status,
      displayStatus,
    },
  };
}

/**
 * Exact integer division rounded half away from zero (ARCHITECTURE §3).
 */
export function roundHalfAwayFromZero(
  numerator: bigint,
  denominator: bigint,
): bigint {
  if (denominator <= 0n) {
    throw new Error("Denominator must be positive.");
  }
  if (numerator === 0n) {
    return 0n;
  }
  const sign = numerator < 0n ? -1n : 1n;
  const absNum = numerator < 0n ? -numerator : numerator;
  const q = absNum / denominator;
  const r = absNum % denominator;
  const rounded = r * 2n >= denominator ? q + 1n : q;
  return sign * rounded;
}

/**
 * Compute gift card proportional reference cost (D92, D269, AC-M06):
 * e.g. face=500, purchaseCost=60, consume=100 -> referenceCost=12.
 * Never overrides manual actual cost entered by owner.
 */
export function computeGiftCardReferenceCost(
  consumeMinor: number,
  faceMinor: number,
  purchaseCostMinor: number,
): number | null {
  if (
    !Number.isSafeInteger(consumeMinor) ||
    !Number.isSafeInteger(faceMinor) ||
    !Number.isSafeInteger(purchaseCostMinor) ||
    consumeMinor <= 0 ||
    faceMinor <= 0 ||
    purchaseCostMinor < 0
  ) {
    return null;
  }
  const result = roundHalfAwayFromZero(
    BigInt(consumeMinor) * BigInt(purchaseCostMinor),
    BigInt(faceMinor),
  );
  const asNum = Number(result);
  if (!Number.isSafeInteger(asNum) || asNum > MAX_SAFE_MINOR_AMOUNT) {
    return null;
  }
  return asNum;
}

/**
 * Convert minor-unit amount from `from` currency to `to` currency using
 * fixed-point decimal rate string (`1 from = rate to`) with zero float drift.
 */
export function convertMinorByRate(
  amountMinor: number,
  fromMinorUnits: number,
  toMinorUnits: number,
  rateDecimal: string,
): number | null {
  const trimmed = rateDecimal.trim();
  const match = /^(\d{1,12})(?:\.(\d{1,8}))?$/.exec(trimmed);
  if (!match || !match[1]) {
    return null;
  }
  const intPart = match[1];
  const fracPart = match[2] ?? "";
  const scale = fracPart.length;
  const rateScaled = BigInt(`${intPart}${fracPart}`);
  if (rateScaled <= 0n) {
    return null;
  }

  const numerator =
    BigInt(amountMinor) * rateScaled * 10n ** BigInt(toMinorUnits);
  const denominator =
    10n ** BigInt(fromMinorUnits) * 10n ** BigInt(scale);

  const converted = roundHalfAwayFromZero(numerator, denominator);
  const asNum = Number(converted);
  if (
    !Number.isSafeInteger(asNum) ||
    Math.abs(asNum) > MAX_SAFE_MINOR_AMOUNT
  ) {
    return null;
  }
  return asNum;
}
