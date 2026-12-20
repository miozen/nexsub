import type { AccountForecastResult } from "../../domain/accounts/forecast";
import type {
  AccountLedgerItem,
  BillDetailData,
  BulkConfirmResult,
  PaymentAccountItem,
  PaymentChannelItem,
  PaymentClaimItem,
  QrAssetItem,
} from "../../shared/api";
import { requestJson } from "./client";

export function listChannelsApi(): Promise<PaymentChannelItem[]> {
  return requestJson<PaymentChannelItem[]>("/api/v1/channels");
}

export function createChannelApi(payload: {
  name: string;
  kind?: string;
  notes?: string;
}): Promise<{ channelId: string }> {
  return requestJson("/api/v1/channels", { method: "POST", body: payload });
}

export function listAccountsApi(includeCosts = false): Promise<PaymentAccountItem[]> {
  return requestJson<PaymentAccountItem[]>(`/api/v1/accounts?costs=${includeCosts}`);
}

export function createAccountApi(payload: {
  channelId?: string | null;
  name: string;
  accountKind: string;
  currencyCode: string;
  balanceEnabled: boolean;
  initialBalanceMinor?: number;
  initialPurchaseCostMinor?: number | null;
  initialPurchaseCostCurrencyCode?: string | null;
  safetyMarginMinor?: number;
  notes?: string;
}): Promise<{ accountId: string }> {
  return requestJson("/api/v1/accounts", { method: "POST", body: payload });
}

export function updateAccountApi(
  id: string,
  payload: {
    expectedVersion: number;
    name?: string;
    accountKind?: string;
    balanceEnabled?: boolean;
    safetyMarginMinor?: number;
    initialPurchaseCostMinor?: number | null;
    initialPurchaseCostCurrencyCode?: string | null;
    isActive?: boolean;
    notes?: string;
  },
): Promise<{ updated: boolean }> {
  return requestJson(`/api/v1/accounts/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: payload,
  });
}

export function deleteAccountApi(
  id: string,
  expectedVersion: number,
): Promise<{ deleted: boolean }> {
  return requestJson(`/api/v1/accounts/${encodeURIComponent(id)}`, {
    method: "DELETE",
    body: { expectedVersion },
  });
}

export function listLedgerApi(accountId?: string): Promise<AccountLedgerItem[]> {
  const qs = accountId ? `?accountId=${encodeURIComponent(accountId)}` : "";
  return requestJson<AccountLedgerItem[]>(`/api/v1/ledger${qs}`);
}

export function listAccountLedgerApi(accountId: string): Promise<AccountLedgerItem[]> {
  return requestJson<AccountLedgerItem[]>(
    `/api/v1/accounts/${encodeURIComponent(accountId)}/ledger`,
  );
}

export function rechargeAccountApi(
  accountId: string,
  payload: {
    amountMinor: number;
    purchaseCostMinor?: number | null;
    purchaseCostCurrencyCode?: string | null;
    note?: string;
    commandKey: string;
  },
): Promise<{ ledgerId: string; replayed: boolean }> {
  return requestJson(`/api/v1/accounts/${encodeURIComponent(accountId)}/recharge`, {
    method: "POST",
    body: payload,
  });
}

export function calibrateAccountApi(
  accountId: string,
  payload: { targetBalanceMinor: number; purchaseCostMinor?: number | null; note?: string; commandKey: string },
): Promise<{ deltaMinor: number; replayed: boolean }> {
  return requestJson(`/api/v1/accounts/${encodeURIComponent(accountId)}/calibrate`, {
    method: "POST",
    body: payload,
  });
}

export function getAccountForecastApi(
  accountId: string,
  windowDays = 30,
): Promise<AccountForecastResult> {
  return requestJson<AccountForecastResult>(
    `/api/v1/accounts/${encodeURIComponent(accountId)}/forecast?windowDays=${windowDays}`,
  );
}

export function transferBetweenAccountsApi(payload: {
  fromAccountId: string;
  toAccountId: string;
  fromMinor: number;
  toMinor: number;
  feeMinor?: number;
  note?: string;
  commandKey: string;
}): Promise<{ transferId: string; replayed: boolean }> {
  return requestJson("/api/v1/transfers", { method: "POST", body: payload });
}

export function listQrAssetsApi(): Promise<QrAssetItem[]> {
  return requestJson<QrAssetItem[]>("/api/v1/qr-assets");
}

export function uploadQrAssetApi(payload: {
  channelId?: string | null;
  label: string;
  contentType: string;
  imageBase64: string;
  isGenerated?: boolean;
}): Promise<{ qrId: string }> {
  return requestJson("/api/v1/qr-assets", { method: "POST", body: payload });
}

export function deleteQrAssetApi(qrId: string): Promise<{ deleted: boolean }> {
  return requestJson(`/api/v1/qr-assets/${encodeURIComponent(qrId)}`, {
    method: "DELETE",
  });
}

export function getBillDetailApi(billId: string): Promise<BillDetailData> {
  return requestJson<BillDetailData>(`/api/v1/bills/${encodeURIComponent(billId)}`);
}

export function recordBillPaymentApi(
  billId: string,
  payload: {
    billMinor: number;
    source?: string;
    accountId?: string | null;
    accountMinor?: number | null;
    feeMinor?: number;
    baseCostMinor?: number | null;
    baseCostCurrencyCode?: string | null;
    note?: string;
    expectedBillVersion?: number;
    commandKey: string;
  },
): Promise<{ settlementId: string; replayed: boolean }> {
  return requestJson(`/api/v1/bills/${encodeURIComponent(billId)}/payments`, {
    method: "POST",
    body: payload,
  });
}

export function adjustBillApi(
  billId: string,
  payload: {
    signedAmountMinor: number;
    kind: "discount" | "waiver" | "surcharge" | "correction";
    reason: string;
    expectedBillVersion?: number;
    commandKey: string;
  },
): Promise<{ adjustmentId: string }> {
  return requestJson(`/api/v1/bills/${encodeURIComponent(billId)}/adjustments`, {
    method: "POST",
    body: payload,
  });
}

export function refundBillApi(
  billId: string,
  payload: {
    refundMinor: number;
    feeMinor?: number;
    baseCostMinor?: number | null;
    relatedSettlementId?: string | null;
    waiveMinor?: number;
    accountId?: string | null;
    accountMinor?: number | null;
    reason: string;
    expectedBillVersion?: number;
    commandKey: string;
  },
): Promise<{ settlementId: string }> {
  return requestJson(`/api/v1/bills/${encodeURIComponent(billId)}/refunds`, {
    method: "POST",
    body: payload,
  });
}

export function correctBillApi(
  billId: string,
  payload: {
    correctionMinor: number;
    relatedSettlementId?: string | null;
    accountId?: string | null;
    accountMinor?: number | null;
    reason: string;
    expectedBillVersion?: number;
    commandKey: string;
  },
): Promise<{ settlementId: string }> {
  return requestJson(`/api/v1/bills/${encodeURIComponent(billId)}/corrections`, {
    method: "POST",
    body: payload,
  });
}

export function voidBillApi(
  billId: string,
  payload: { reason: string; expectedBillVersion?: number; commandKey: string },
): Promise<{ ok: boolean }> {
  return requestJson(`/api/v1/bills/${encodeURIComponent(billId)}/void`, {
    method: "POST",
    body: payload,
  });
}

export function listPendingClaimsApi(): Promise<PaymentClaimItem[]> {
  return requestJson<PaymentClaimItem[]>("/api/v1/claims/pending");
}

export function reviewClaimApi(
  claimId: string,
  decision: "accept" | "reject",
  payload: { accountId?: string | null; reviewNote?: string; commandKey: string },
): Promise<{ settlementId: string | null }> {
  return requestJson(
    `/api/v1/claims/${encodeURIComponent(claimId)}/${decision}`,
    { method: "POST", body: payload },
  );
}

export function reconcileSettlementApi(
  settlementId: string,
  payload: {
    accountId: string;
    accountMinor?: number | null;
    baseCostMinor?: number | null;
    baseCostCurrencyCode?: string | null;
    commandKey: string;
  },
): Promise<{ ok: boolean }> {
  return requestJson(
    `/api/v1/payments/${encodeURIComponent(settlementId)}/reconcile`,
    { method: "POST", body: payload },
  );
}

export function bulkConfirmBillsApi(payload: {
  confirmed: boolean;
  accountId?: string | null;
  items: Array<{ billId: string; commandKey: string }>;
}): Promise<BulkConfirmResult> {
  return requestJson<BulkConfirmResult>("/api/v1/bills/bulk-confirm", {
    method: "POST",
    body: payload,
  });
}
