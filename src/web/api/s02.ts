import type {
  BillBatchItem,
  BillItem,
  CarItem,
  MemberItem,
  MembershipItem,
  SubscriptionItem,
  TgIdentityItem,
} from "../../shared/api";
import { formatMinorMoney } from "../../shared/money";
import { requestJson } from "./client";

export { formatMinorMoney };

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
  advancePastPeriods?: boolean;
  defaultAccountId?: string | null;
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

export function unarchiveSubscriptionApi(
  id: string,
  expectedVersion: number,
): Promise<{ unarchived: boolean }> {
  return requestJson<{ unarchived: boolean }>(
    `/api/v1/subscriptions/${encodeURIComponent(id)}/unarchive`,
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

export function updateSubscriptionApi(
  id: string,
  payload: {
    expectedVersion: number;
    name?: string;
    platformId?: string | null;
    categoryId?: string | null;
    businessType?: string;
    billingMode?: string;
    planName?: string;
    regionCode?: string | null;
    accountIdentifier?: string;
    amountMinor?: number;
    currencyCode?: string;
    paymentMethodNote?: string;
    autoRenew?: boolean;
    anchorDate?: string;
    cycleUnit?: string;
    cycleInterval?: number;
    advancePastPeriods?: boolean;
    defaultAccountId?: string | null;
    notes?: string;
  },
): Promise<{ updated: boolean }> {
  return requestJson<{ updated: boolean }>(
    `/api/v1/subscriptions/${encodeURIComponent(id)}`,
    { method: "PATCH", body: payload },
  );
}

export function reviseSubscriptionScheduleApi(
  id: string,
  payload: {
    expectedVersion: number;
    effectiveFrom: string;
    cycleUnit: string;
    cycleInterval: number;
    amountMinor: number;
    currencyCode: string;
    priceConfirmed: boolean;
    reason?: string;
  },
): Promise<{ revised: boolean }> {
  return requestJson<{ revised: boolean }>(
    `/api/v1/subscriptions/${encodeURIComponent(id)}/revise-schedule`,
    { method: "POST", body: payload },
  );
}

export function deleteSubscriptionApi(
  id: string,
  expectedVersion: number,
): Promise<{ deleted: boolean }> {
  return requestJson<{ deleted: boolean }>(
    `/api/v1/subscriptions/${encodeURIComponent(id)}`,
    { method: "DELETE", body: { expectedVersion } },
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
  tgUserId?: string;
  tgDisplayName?: string;
  tgUsername?: string;
  commandKey?: string;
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

export function updateMemberApi(
  id: string,
  payload: {
    expectedVersion: number;
    displayName?: string;
    note?: string;
  },
): Promise<{ updated: boolean }> {
  return requestJson<{ updated: boolean }>(
    `/api/v1/members/${encodeURIComponent(id)}`,
    { method: "PATCH", body: payload },
  );
}

export function deleteMemberApi(
  id: string,
  expectedVersion: number,
): Promise<{ deleted: boolean }> {
  return requestJson<{ deleted: boolean }>(
    `/api/v1/members/${encodeURIComponent(id)}`,
    { method: "DELETE", body: { expectedVersion } },
  );
}

export function bindTgToMemberApi(
  memberId: string,
  payload: { tgUserId: string; tgDisplayName?: string; tgUsername?: string | null },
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
  defaultCycleUnit?: string;
  defaultCycleInterval?: number;
  defaultAnchorDate?: string | null;
  trustModeOverride?: "trust" | "review" | null;
  notes?: string;
}): Promise<{ carId: string }> {
  return requestJson<{ carId: string }>("/api/v1/cars", {
    method: "POST",
    body: payload,
  });
}

export function updateCarApi(
  id: string,
  payload: {
    expectedVersion: number;
    title?: string;
    totalCapacity?: number;
    reservedOwnerSeats?: number;
    reservedPendingSeats?: number;
    disabledSeats?: number;
    defaultAmountMinor?: number;
    currencyCode?: string;
    defaultCycleUnit?: string;
    defaultCycleInterval?: number;
    defaultAnchorDate?: string | null;
    trustModeOverride?: "trust" | "review" | null;
    notes?: string;
  },
): Promise<{ updated: boolean }> {
  return requestJson<{ updated: boolean }>(
    `/api/v1/cars/${encodeURIComponent(id)}`,
    { method: "PATCH", body: payload },
  );
}

export function deleteCarApi(
  id: string,
  expectedVersion: number,
): Promise<{ deleted: boolean }> {
  return requestJson<{ deleted: boolean }>(
    `/api/v1/cars/${encodeURIComponent(id)}`,
    { method: "DELETE", body: { expectedVersion } },
  );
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

export function updateMembershipApi(
  membershipId: string,
  payload: {
    expectedVersion: number;
    platformAccount?: string;
    privateNote?: string;
    priceMinorOverride?: number | null;
    currencyOverride?: string | null;
    cycleUnit?: string;
    cycleInterval?: number;
    anchorDate?: string;
  },
): Promise<{ updated: boolean }> {
  return requestJson<{ updated: boolean }>(
    `/api/v1/memberships/${encodeURIComponent(membershipId)}`,
    { method: "PATCH", body: payload },
  );
}

export function leaveCarMemberApi(
  membershipId: string,
  effectiveDate: string,
  expectedVersion: number,
): Promise<{
  left: boolean;
  immediate: boolean;
  closedBillCount: number;
  conflictBillCount: number;
}> {
  return requestJson<{
    left: boolean;
    immediate: boolean;
    closedBillCount: number;
    conflictBillCount: number;
  }>(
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

export function listBillsApi(direction?: "payable" | "receivable", filters: {
  offset?: number; sort?: "priority" | "service_desc" | "due_asc"; status?: "pending" | "settled" | "voided"; includeVoided?: boolean;
  businessType?: "personal_or_host" | "shared_participant";
} = {}): Promise<BillItem[]> {
  const qs = new URLSearchParams();
  if (direction) qs.set("direction", direction);
  for (const [key, value] of Object.entries(filters)) if (value !== undefined) qs.set(key, String(value));
  return requestJson<BillItem[]>(`/api/v1/bills?${qs}`);
}

export function listBillBatchesApi(offset = 0): Promise<BillBatchItem[]> {
  return requestJson<BillBatchItem[]>(`/api/v1/bill-batches?offset=${offset}`);
}
