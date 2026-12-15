import type { CycleUnit } from "../cycles/calendar";

export type BusinessType = "personal" | "shared_host" | "shared_participant";
export type BillingMode = "recurring" | "free" | "one_time" | "lifetime";
export type SubscriptionStatus = "active" | "paused" | "archived";
export type JoinChargeMode = "next_cycle" | "full_current" | "custom";

export const MAX_SAFE_MINOR_AMOUNT = 99_999_999_999;

export function isValidBusinessType(value: string): value is BusinessType {
  return (
    value === "personal" ||
    value === "shared_host" ||
    value === "shared_participant"
  );
}

export function isValidBillingMode(value: string): value is BillingMode {
  return (
    value === "recurring" ||
    value === "free" ||
    value === "one_time" ||
    value === "lifetime"
  );
}

export function isValidCycleUnit(value: string): value is CycleUnit {
  return (
    value === "day" ||
    value === "week" ||
    value === "month" ||
    value === "quarter" ||
    value === "year"
  );
}

export function isValidJoinChargeMode(value: string): value is JoinChargeMode {
  return (
    value === "next_cycle" ||
    value === "full_current" ||
    value === "custom"
  );
}

/**
 * Validate integer minor-unit amount safely within bounds (no float drift or overflow).
 */
export function validateMinorAmount(amount: number): boolean {
  return (
    Number.isSafeInteger(amount) &&
    amount >= 0 &&
    amount <= MAX_SAFE_MINOR_AMOUNT
  );
}

/**
 * Telegram User IDs (and Chat IDs) must be lossless decimal integer strings (D271).
 */
export function isValidLosslessTgId(raw: string): boolean {
  return /^-?\d{1,20}$/.test(raw.trim());
}

export interface CarCapacityInput {
  totalCapacity: number;
  reservedOwnerSeats: number;
  reservedPendingSeats: number;
  disabledSeats: number;
}

export interface DerivedSeatSummary {
  totalCapacity: number;
  reservedOwnerSeats: number;
  reservedPendingSeats: number;
  disabledSeats: number;
  externalTotalCapacity: number;
  occupiedSeats: number;
  availableSeats: number;
}

export function validateCarCapacity(
  input: CarCapacityInput,
  occupiedSeats: number,
): { ok: true; summary: DerivedSeatSummary } | { ok: false; message: string } {
  const {
    totalCapacity,
    reservedOwnerSeats,
    reservedPendingSeats,
    disabledSeats,
  } = input;

  if (!Number.isInteger(totalCapacity) || totalCapacity < 1 || totalCapacity > 500) {
    return { ok: false, message: "总席位数须为 1–500 的整数。" };
  }
  if (
    !Number.isInteger(reservedOwnerSeats) ||
    reservedOwnerSeats < 0 ||
    !Number.isInteger(reservedPendingSeats) ||
    reservedPendingSeats < 0 ||
    !Number.isInteger(disabledSeats) ||
    disabledSeats < 0
  ) {
    return { ok: false, message: "自留、预留和停用席位须为非负整数。" };
  }

  const externalTotalCapacity = totalCapacity - reservedOwnerSeats - disabledSeats;
  if (externalTotalCapacity < 0) {
    return { ok: false, message: "自留与停用席位之和不能超过总席位。" };
  }

  if (externalTotalCapacity - reservedPendingSeats - occupiedSeats < 0) {
    return {
      ok: false,
      message: "当前占用与预留席位之和超出可对外分配容量，请先调整成员或释放预留。",
    };
  }

  return {
    ok: true,
    summary: {
      totalCapacity,
      reservedOwnerSeats,
      reservedPendingSeats,
      disabledSeats,
      externalTotalCapacity,
      occupiedSeats,
      availableSeats: externalTotalCapacity - reservedPendingSeats - occupiedSeats,
    },
  };
}

/**
 * Resolve inheritance chain: child override -> parent override -> system default (D189, D258).
 */
export function resolveInheritedOffsets(params: {
  overrides: Array<{
    leadDays: number | null | undefined;
    dueOffsetDays: number | null | undefined;
  }>;
  systemLeadDays: number;
  systemDueOffsetDays: number;
}): { ok: true; leadDays: number; dueOffsetDays: number } | { ok: false; message: string } {
  let leadDays = params.systemLeadDays;
  let dueOffsetDays = params.systemDueOffsetDays;

  // Apply from outermost parent to innermost override
  for (let i = params.overrides.length - 1; i >= 0; i -= 1) {
    const layer = params.overrides[i];
    if (!layer) continue;
    if (layer.leadDays !== null && layer.leadDays !== undefined) {
      leadDays = layer.leadDays;
    }
    if (layer.dueOffsetDays !== null && layer.dueOffsetDays !== undefined) {
      dueOffsetDays = layer.dueOffsetDays;
    }
  }

  if (
    !Number.isInteger(leadDays) ||
    !Number.isInteger(dueOffsetDays) ||
    dueOffsetDays < 0 ||
    leadDays < dueOffsetDays
  ) {
    return {
      ok: false,
      message: "生效的提前出账天数必须大于或等于提前截止天数（且均不小于 0）。",
    };
  }

  return { ok: true, leadDays, dueOffsetDays };
}
