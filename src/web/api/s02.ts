import type {
  BillBatchItem,
  BillItem,
  CarItem,
  CurrencyItem,
  MemberItem,
  MembershipItem,
  SubscriptionItem,
  TgIdentityItem,
} from "../../shared/api";
import { requestJson } from "./client";

export function formatMinorMoney(
  amountMinor: number,
  currencyCode: string,
  currencies: readonly CurrencyItem[],
): string {
  const cur = currencies.find((c) => c.code === currencyCode);
  const minorUnits = cur?.minorUnits ?? 2;
  const symbol = cur?.symbol ?? currencyCode;
  if (minorUnits === 0) {
    return `${symbol}${amountMinor}`;
  }
  const divisor = 10 ** minorUnits;
  const sign = amountMinor < 0 ? "-" : "";
  const abs = Math.abs(amountMinor);
  const whole = Math.floor(abs / divisor);
  const frac = String(abs % divisor).padStart(minorUnits, "0");
  return `${sign}${symbol}${whole}.${frac}`;
}

export function listSubscriptionsApi(): Promise<SubscriptionItem[]> {
  return requestJson<SubscriptionItem[]>("/api/v1/subscriptions");
}

export function createSubscriptionApi(payload: {
  name: string;
  platformId?: string | null;
  categoryId?: string | null;
  businessType: string;
  billingMode: string;
  planName?: string;
  regionCode?: string | null;
  accountIdentifier?: string;
  amountMinor: number;
  currencyCode: string;
  paymentMethodNote?: string;
  autoRenew?: boolean;
  anchorDate?: string;
  cycleUnit?: string;
  cycleInterval?: number;
  notes?: string;
}): Promise<{ subscriptionId: string }> {
  return requestJson<{ subscriptionId: string }>("/api/v1/subscriptions", {
    method: "POST",
    body: payload,
  });
}

export function pauseSubscriptionApi(
  id: string,
  expectedVersion: number,
): Promise<{ paused: boolean }> {
  return requestJson<{ paused: boolean }>(
    `/api/v1/subscriptions/${encodeURIComponent(id)}/pause`,
    { method: "POST", body: { expectedVersion } },
  );
}

export function resumeSubscriptionApi(
  id: string,
  resumeAnchorDate: string,
  expectedVersion: number,
): Promise<{ resumed: boolean }> {
  return requestJson<{ resumed: boolean }>(
    `/api/v1/subscriptions/${encodeURIComponent(id)}/resume`,
    { method: "POST", body: { resumeAnchorDate, expectedVersion } },
  );
}

export function archiveSubscriptionApi(
  id: string,
  expectedVersion: number,
): Promise<{ archived: boolean }> {
  return requestJson<{ archived: boolean }>(
    `/api/v1/subscriptions/${encodeURIComponent(id)}/archive`,
    { method: "POST", body: { expectedVersion } },
  );
}

export function manualAdvanceIssueApi(
  id: string,
): Promise<{ issuedStartDate: string }> {
  return requestJson<{ issuedStartDate: string }>(
    `/api/v1/subscriptions/${encodeURIComponent(id)}/issue`,
    { method: "POST" },
  );
}

export function listMembersApi(): Promise<MemberItem[]> {
  return requestJson<MemberItem[]>("/api/v1/members");
}

export function listUnboundTgIdentitiesApi(): Promise<TgIdentityItem[]> {
  return requestJson<TgIdentityItem[]>("/api/v1/tg-identities/unbound");
}

export function createMemberApi(payload: {
  displayName: string;
  note?: string;
}): Promise<MemberItem> {
  return requestJson<MemberItem>("/api/v1/members", {
    method: "POST",
    body: payload,
  });
}

export function toggleArchiveMemberApi(
  id: string,
  isArchived: boolean,
  expectedVersion: number,
): Promise<{ updated: boolean }> {
  return requestJson<{ updated: boolean }>(
    `/api/v1/members/${encodeURIComponent(id)}`,
    { method: "PATCH", body: { isArchived, expectedVersion } },
  );
}

export function bindTgToMemberApi(
  memberId: string,
  payload: { tgUserId: string; tgDisplayName?: string },
): Promise<{ bound: boolean }> {
  return requestJson<{ bound: boolean }>(
    `/api/v1/members/${encodeURIComponent(memberId)}/bind-tg`,
    { method: "POST", body: payload },
  );
}

export function unbindTgFromMemberApi(
  memberId: string,
): Promise<{ unbound: boolean }> {
  return requestJson<{ unbound: boolean }>(
    `/api/v1/members/${encodeURIComponent(memberId)}/unbind-tg`,
    { method: "POST" },
  );
}

export function listCarsApi(): Promise<CarItem[]> {
  return requestJson<CarItem[]>("/api/v1/cars");
}

export function createCarApi(payload: {
  subscriptionId: string;
  title: string;
  totalCapacity: number;
  reservedOwnerSeats: number;
  reservedPendingSeats: number;
  disabledSeats: number;
  defaultAmountMinor: number;
  currencyCode: string;
}): Promise<{ carId: string }> {
  return requestJson<{ carId: string }>("/api/v1/cars", {
    method: "POST",
    body: payload,
  });
}

export function listMembershipsApi(carId?: string): Promise<MembershipItem[]> {
  const qs = carId ? `?carId=${encodeURIComponent(carId)}` : "";
  return requestJson<MembershipItem[]>(`/api/v1/memberships${qs}`);
}

export function joinCarMemberApi(
  carId: string,
  payload: {
    memberId: string;
    platformAccount?: string;
    privateNote?: string;
    startDate: string;
    anchorDate?: string;
    cycleUnit?: string;
    cycleInterval?: number;
    joinChargeMode?: string;
    joinCustomAmountMinor?: number | null;
    priceMinorOverride?: number | null;
    priceConfirmed?: boolean;
    expectedCarVersion?: number;
  },
): Promise<{ membershipId: string }> {
  return requestJson<{ membershipId: string }>(
    `/api/v1/cars/${encodeURIComponent(carId)}/memberships`,
    { method: "POST", body: payload },
  );
}

export function leaveCarMemberApi(
  membershipId: string,
  effectiveDate: string,
  expectedVersion: number,
): Promise<{ left: boolean; immediate: boolean }> {
  return requestJson<{ left: boolean; immediate: boolean }>(
    `/api/v1/memberships/${encodeURIComponent(membershipId)}/leave`,
    { method: "POST", body: { effectiveDate, expectedVersion } },
  );
}

export function confirmPlatformRemovalApi(
  membershipId: string,
  note?: string,
): Promise<{ confirmed: boolean }> {
  return requestJson<{ confirmed: boolean }>(
    `/api/v1/memberships/${encodeURIComponent(membershipId)}/confirm-platform-removal`,
    { method: "POST", body: note ? { note } : {} },
  );
}

export function issueDueBillsApi(asOfDate?: string): Promise<{
  generatedPayableCount: number;
  generatedReceivableCount: number;
  endedScheduledLeavesCount: number;
}> {
  return requestJson("/api/v1/bills/issue-due", {
    method: "POST",
    body: asOfDate ? { asOfDate } : {},
  });
}

export function listBillsApi(direction?: "payable" | "receivable"): Promise<BillItem[]> {
  const qs = direction ? `?direction=${direction}` : "";
  return requestJson<BillItem[]>(`/api/v1/bills${qs}`);
}

export function listBillBatchesApi(): Promise<BillBatchItem[]> {
  return requestJson<BillBatchItem[]>("/api/v1/bill-batches");
}
