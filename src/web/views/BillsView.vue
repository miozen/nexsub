<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import type {
  BillBatchItem,
  BillDetailData,
  BillItem,
  PaymentAccountItem,
  PaymentClaimItem,
  ReferenceDataBundle,
  SettlementItem,
} from "../../shared/api";
import {
  formatMinorToInputString,
  parseDisplayAmountToMinor,
} from "../../shared/money";
import { ApiClientError, getReferenceData, getSettings } from "../api/client";
import {
  formatMinorMoney,
  issueDueBillsApi,
  listBillBatchesApi,
  listBillsApi,
  listSubscriptionsApi,
} from "../api/s02";
import {
  adjustBillApi,
  bulkConfirmBillsApi,
  correctBillApi,
  getBillDetailApi,
  listAccountsApi,
  listPendingClaimsApi,
  reconcileSettlementApi,
  recordBillPaymentApi,
  refundBillApi,
  reviewClaimApi,
  voidBillApi,
} from "../api/s03";
import { sendBatchToTelegramApi } from "../api/s04";
import FloatingNotice from "../components/FloatingNotice.vue";

const props = defineProps<{
  maintenanceMode: boolean;
  focusBillId?: string | null;
}>();

const emit = defineEmits<{
  (e: "clearFocusBill"): void;
  (e: "billsChanged"): void;
}>();

const loading = ref(false);
const saving = ref(false);
const errorMessage = ref<string | null>(null);
const notice = ref<string | null>(null);

const bills = ref<BillItem[]>([]);
const batches = ref<BillBatchItem[]>([]);
const pendingClaims = ref<PaymentClaimItem[]>([]);
const accounts = ref<PaymentAccountItem[]>([]);
const baseCurrency = ref("CNY");
const sharedParticipantSubIds = ref<Set<string>>(new Set());
const refData = ref<ReferenceDataBundle | null>(null);

const directionFilter = ref<"all" | "receivable" | "sub_payable" | "car_payable">("all");
const statusFilter = ref<"all" | "unsettled" | "settled" | "voided">("all");
const sortBy = ref<"priority" | "service_desc" | "due_asc">("priority");
const showVoided = ref(false);

const showBatches = ref(false);
const showPayAdvanced = ref(false);
const showModalActions = ref(false);

const selectedBillIds = ref<string[]>([]);
const bulkConfirmChecked = ref(false);
const bulkAccountId = ref("");

const claimAccountIds = reactive<Record<string, string>>({});
const reconcileForms = reactive<
  Record<string, { accountId: string; accountAmountInput: string }>
>({});

const activeDetail = ref<BillDetailData | null>(null);

const payForm = reactive({
  amountInput: "",
  source: "manual_verified" as "manual_verified" | "self_reported" | "inferred",
  accountId: "",
  accountAmountInput: "",
  feeInput: "0",
  baseCostInput: "",
  note: "",
});

const adjForm = reactive({
  kind: "discount" as
    | "discount"
    | "waiver"
    | "surcharge"
    | "correction_dec"
    | "correction_inc",
  amountInput: "",
  reason: "",
});

const refundForm = reactive({
  mode: "refund" as "refund" | "correction",
  relatedSettlementId: "",
  amountInput: "",
  waiveInput: "0",
  feeInput: "",
  baseCostInput: "",
  accountId: "",
  accountAmountInput: "",
  reason: "",
});

const voidReason = ref("");

const activeAccounts = computed(() => accounts.value.filter((a) => a.isActive));

function isParticipantPayable(b: BillItem): boolean {
  return (
    b.direction === "payable" &&
    b.subjectType === "subscription" &&
    sharedParticipantSubIds.value.has(b.subjectId)
  );
}

function formatBillDirectionLabel(b: BillItem): string {
  if (b.direction === "receivable") return "合租应收";
  return isParticipantPayable(b) ? "拼车应付" : "订阅应付";
}

const filteredBills = computed(() => {
  const list = bills.value.filter((b) => {
    if (directionFilter.value === "receivable" && b.direction !== "receivable") {
      return false;
    }
    if (
      directionFilter.value === "sub_payable" &&
      !(b.direction === "payable" && !isParticipantPayable(b))
    ) {
      return false;
    }
    if (directionFilter.value === "car_payable" && !isParticipantPayable(b)) {
      return false;
    }
    if (statusFilter.value === "unsettled") {
      return b.status === "pending" && b.remainingMinor > 0;
    }
    if (statusFilter.value === "settled") {
      return b.status === "settled";
    }
    if (statusFilter.value === "voided") {
      return b.status === "voided";
    }
    if (!showVoided.value && b.status === "voided") {
      return false;
    }
    return true;
  });

  const billTier = (b: BillItem): number => {
    if (b.status === "pending" && b.remainingMinor > 0) {
      return b.isOverdue ? 0 : 1;
    }
    if (b.status === "settled") return 2;
    return 3;
  };

  return [...list].sort((a, b) => {
    if (sortBy.value === "service_desc") {
      return (
        b.serviceStartDate.localeCompare(a.serviceStartDate) ||
        b.createdAt.localeCompare(a.createdAt)
      );
    }
    if (sortBy.value === "due_asc") {
      return a.dueDate.localeCompare(b.dueDate) || b.createdAt.localeCompare(a.createdAt);
    }
    // 默认：待处理优先（逾期 → 待结清，按截止日升序；已结清/已作废按账期倒序）
    const ta = billTier(a);
    const tb = billTier(b);
    if (ta !== tb) return ta - tb;
    if (ta <= 1) {
      return a.dueDate.localeCompare(b.dueDate) || a.serviceStartDate.localeCompare(b.serviceStartDate);
    }
    return (
      b.serviceStartDate.localeCompare(a.serviceStartDate) ||
      b.createdAt.localeCompare(a.createdAt)
    );
  });
});

watch([directionFilter, statusFilter, showVoided], () => {
  if (selectedBillIds.value.length === 0) return;
  const visibleIds = new Set(filteredBills.value.map((b) => b.id));
  const next = selectedBillIds.value.filter((id) => visibleIds.has(id));
  if (next.length !== selectedBillIds.value.length) {
    selectedBillIds.value = next;
    bulkConfirmChecked.value = false;
  }
});

const selectedPayAccount = computed(
  () => accounts.value.find((a) => a.id === payForm.accountId) ?? null,
);

const isPayCrossCurrency = computed(() =>
  Boolean(
    activeDetail.value &&
      selectedPayAccount.value &&
      selectedPayAccount.value.currencyCode !== activeDetail.value.bill.currencyCode,
  ),
);

const selectedRefundAccount = computed(
  () => accounts.value.find((a) => a.id === refundForm.accountId) ?? null,
);

const isRefundCrossCurrency = computed(() =>
  Boolean(
    activeDetail.value &&
      selectedRefundAccount.value &&
      selectedRefundAccount.value.currencyCode !== activeDetail.value.bill.currencyCode,
  ),
);

function getMinorUnits(currencyCode: string): number {
  const cur = (refData.value?.currencies ?? []).find((c) => c.code === currencyCode);
  return cur?.minorUnits ?? 2;
}

function currencySymbol(currencyCode: string): string {
  const cur = (refData.value?.currencies ?? []).find((c) => c.code === currencyCode);
  return cur?.symbol ?? currencyCode;
}

function formatAccountOption(a: PaymentAccountItem): string {
  return `${a.name}（${currencySymbol(a.currencyCode)} ${a.currencyCode}）`;
}

function formatMoney(minor: number, currencyCode: string): string {
  return formatMinorMoney(minor, currencyCode, refData.value?.currencies ?? [], {
    showCode: true,
  });
}

function formatBillStatus(
  status: BillItem["displayStatus"],
  leaveConflict = false,
): string {
  if (status === "pending") return "待结算";
  if (status === "partial") return "部分结算";
  if (status === "settled") return "已结清";
  if (status === "voided") return leaveConflict ? "已下车关闭" : "已作废";
  return status;
}

function billStatusBadgeClass(status: BillItem["displayStatus"]): string {
  if (status === "settled") return "badge badge-ok";
  if (status === "voided") return "badge badge-muted";
  return "badge badge-degraded";
}

function formatBatchStatus(status: BillBatchItem["status"]): string {
  if (status === "open") return "待结清";
  if (status === "settled") return "已结清";
  if (status === "voided") return "已作废";
  return status;
}

function formatAdjustmentKind(kind: "discount" | "waiver" | "surcharge" | "correction"): string {
  if (kind === "discount") return "优惠";
  if (kind === "waiver") return "减免";
  if (kind === "surcharge") return "补缴";
  return "纠偏";
}

function formatSettlementKind(kind: SettlementItem["kind"]): string {
  if (kind === "payment") return "收付款";
  if (kind === "refund") return "退款";
  return "纠错冲销";
}

function formatSettlementSource(source: SettlementItem["source"]): string {
  if (source === "manual_verified") return "人工核实";
  if (source === "self_reported") return "成员自报";
  return "自动扣款（推定）";
}

function formatVerificationStatus(status: SettlementItem["verificationStatus"]): string {
  if (status === "verified") return "已核实";
  if (status === "unverified") return "待核实";
  return "自动推定";
}

function getReconcilableBillMinor(s: SettlementItem): number {
  const absBill = Math.abs(s.signedBillMinor);
  if (s.kind !== "payment") return absBill;
  const detail = activeDetail.value;
  if (!detail) return absBill;
  const paymentCount = detail.settlements.filter((item) => item.kind === "payment").length;
  let reversed = 0;
  for (const item of detail.settlements) {
    if (item.kind === "payment") continue;
    if (
      item.relatedSettlementId === s.id ||
      (item.relatedSettlementId === null && paymentCount === 1)
    ) {
      reversed += Math.abs(item.signedBillMinor);
    }
  }
  return Math.max(0, absBill - reversed);
}

function canReconcileSettlement(s: SettlementItem): boolean {
  if (activeDetail.value?.bill.status === "voided") return false;
  if (s.kind === "payment" && getReconcilableBillMinor(s) <= 0) return false;
  return (
    (s.verificationStatus === "unverified" || s.verificationStatus === "inferred") &&
    !s.accountId &&
    activeAccounts.value.length > 0 &&
    Boolean(reconcileForms[s.id])
  );
}

function isReconcileCrossCurrency(s: SettlementItem): boolean {
  const accountId = reconcileForms[s.id]?.accountId;
  if (!accountId) return false;
  const acc = accounts.value.find((a) => a.id === accountId);
  return Boolean(acc && acc.currencyCode !== s.billCurrencyCode);
}

function syncReconcileForms(detail: BillDetailData): void {
  for (const s of detail.settlements) {
    if (!reconcileForms[s.id]) {
      reconcileForms[s.id] = {
        accountId: "",
        accountAmountInput: "",
      };
    }
  }
}

function jumpToCorrectionForVoid(): void {
  showModalActions.value = true;
  refundForm.mode = "correction";
}

function closeModal(): void {
  activeDetail.value = null;
  showPayAdvanced.value = false;
  showModalActions.value = false;
}

function handleEscKey(e: KeyboardEvent): void {
  if (e.key === "Escape" && activeDetail.value) {
    closeModal();
  }
}

const hasMoreBills = ref(false);
const hasMoreBatches = ref(false);
let billQueryGeneration = 0;

async function loadBillPage(append = false): Promise<void> {
  const generation = ++billQueryGeneration;
  const status = statusFilter.value === "unsettled" ? "pending" :
    statusFilter.value === "settled" || statusFilter.value === "voided" ? statusFilter.value : undefined;
  const direction = directionFilter.value === "receivable" ? "receivable" :
    directionFilter.value === "sub_payable" || directionFilter.value === "car_payable" ? "payable" : undefined;
  const businessType = directionFilter.value === "sub_payable" ? "personal_or_host" :
    directionFilter.value === "car_payable" ? "shared_participant" : undefined;
  try {
    const page = await listBillsApi(direction, { offset: append ? bills.value.length : 0, status, sort: sortBy.value, businessType, includeVoided: showVoided.value });
    if (generation !== billQueryGeneration) return;
    bills.value = append ? [...bills.value, ...page] : page;
    hasMoreBills.value = page.length === 100;
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "账单加载失败。";
  }
}

async function loadMoreBatches(): Promise<void> {
  const page = await listBillBatchesApi(batches.value.length);
  batches.value = [...batches.value, ...page];
  hasMoreBatches.value = page.length === 100;
}

watch([directionFilter, statusFilter, showVoided, sortBy], () => { void loadBillPage(); });

async function loadAll(): Promise<void> {
  loading.value = true;
  try {
    const [, bt, cl, ac, subs, r, prefs] = await Promise.all([
      loadBillPage(),
      listBillBatchesApi(),
      listPendingClaimsApi(),
      listAccountsApi(),
      listSubscriptionsApi(),
      getReferenceData(),
      getSettings(),
    ]);
    const b = bills.value;
    batches.value = bt;
    hasMoreBatches.value = bt.length === 100;
    pendingClaims.value = cl;
    accounts.value = ac;
    baseCurrency.value = prefs.baseCurrency || "CNY";
    sharedParticipantSubIds.value = new Set(
      subs.filter((s) => s.businessType === "shared_participant").map((s) => s.id),
    );
    refData.value = r;

    const pendingBillSet = new Set(
      b.filter((x) => x.status === "pending" && x.remainingMinor > 0).map((x) => x.id),
    );
    selectedBillIds.value = selectedBillIds.value.filter((id) => pendingBillSet.has(id));

    if (props.focusBillId) {
      const targetId = props.focusBillId;
      emit("clearFocusBill");
      await openDetail(targetId);
    }
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "加载账单数据失败。";
  } finally {
    loading.value = false;
  }
}

async function openDetail(billId: string): Promise<void> {
  errorMessage.value = null;
  try {
    const detail = await getBillDetailApi(billId);
    activeDetail.value = detail;
    showPayAdvanced.value = false;
    showModalActions.value = false;
    const minorUnits = getMinorUnits(detail.bill.currencyCode);
    payForm.amountInput =
      detail.bill.remainingMinor > 0
        ? formatMinorToInputString(detail.bill.remainingMinor, minorUnits)
        : "";
    payForm.source = "manual_verified";
    payForm.accountId = "";
    payForm.accountAmountInput = "";
    payForm.feeInput = "0";
    payForm.baseCostInput = "";
    payForm.note = "";

    adjForm.kind = "discount";
    adjForm.amountInput = "";
    adjForm.reason = "";

    const hasInferredOnly =
      detail.settlements.length > 0 &&
      detail.settlements.every((s) => s.source === "inferred");
    refundForm.mode = hasInferredOnly ? "correction" : "refund";
    refundForm.amountInput =
      detail.bill.netSettledMinor > 0
        ? formatMinorToInputString(detail.bill.netSettledMinor, minorUnits)
        : "";
    refundForm.waiveInput = "0";
    refundForm.feeInput = "";
    refundForm.baseCostInput = "";
    const original = detail.settlements.find(s => s.kind === "payment");
    refundForm.relatedSettlementId = original?.id ?? "";
    refundForm.accountId = original?.accountId ?? "";
    refundForm.accountAmountInput = "";
    refundForm.reason = "";

    voidReason.value = "";
    syncReconcileForms(detail);
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "加载账单详情失败。";
  }
}

async function runBillAction(
  fn: () => Promise<string | void>,
  fallbackMsg: string,
): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    const customMsg = await fn();
    notice.value = customMsg ?? fallbackMsg;
    emit("billsChanged");
    await loadAll();
    if (activeDetail.value) {
      await openDetail(activeDetail.value.bill.id);
    }
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "操作失败。";
  } finally {
    saving.value = false;
  }
}

async function handleIssueDue(): Promise<void> {
  await runBillAction(async () => {
    const res = await issueDueBillsApi();
    return `出账检查完成：新生成应付 ${res.generatedPayableCount} 笔、应收 ${res.generatedReceivableCount} 笔。`;
  }, "已完成到期出账检查。");
}

async function handleReviewClaim(claim: PaymentClaimItem, decision: "accept" | "reject"): Promise<void> {
  const selectedAccountId = claimAccountIds[claim.id] || null;
  await runBillAction(async () => {
    await reviewClaimApi(claim.id, decision, {
      accountId: decision === "accept" ? selectedAccountId : undefined,
      commandKey: crypto.randomUUID(),
      reviewNote: decision === "accept" ? "后台核准" : "后台驳回",
    });
    if (decision === "accept") {
      return selectedAccountId
        ? "已核准付款申报并计入所选账户。"
        : "已核准付款申报（暂未指定账户，可在流水中补充核实）。";
    }
    return "已驳回付款申报。";
  }, "申报处理完成。");
}

async function handleRecordPayment(): Promise<void> {
  if (!activeDetail.value) return;
  const bill = activeDetail.value.bill;
  const billMinorParsed = parseDisplayAmountToMinor(
    payForm.amountInput,
    getMinorUnits(bill.currencyCode),
  );
  if (!billMinorParsed.ok || billMinorParsed.minor <= 0) {
    errorMessage.value = billMinorParsed.ok ? "入账金额须大于 0。" : billMinorParsed.message;
    return;
  }
  if (billMinorParsed.minor > bill.remainingMinor) {
    errorMessage.value = `入账金额不能超过剩余未结金额（${formatMoney(bill.remainingMinor, bill.currencyCode)}）。`;
    return;
  }

  let accountMinor: number | null = null;
  const acc = selectedPayAccount.value;
  if (acc) {
    if (payForm.accountAmountInput.trim()) {
      const accParsed = parseDisplayAmountToMinor(
        payForm.accountAmountInput,
        getMinorUnits(acc.currencyCode),
      );
      if (!accParsed.ok || accParsed.minor <= 0) {
        errorMessage.value = accParsed.ok
          ? "账户实际金额须大于 0。"
          : accParsed.message;
        return;
      }
      accountMinor = accParsed.minor;
    } else if (acc.currencyCode !== bill.currencyCode) {
      errorMessage.value = `所选账户币种为 ${acc.currencyCode}，与账单币种（${bill.currencyCode}）不同，请填写账户实际金额。`;
      return;
    }
  } else if (payForm.accountAmountInput.trim()) {
    errorMessage.value = "填写账户实际金额前请先选择收/付款账户。";
    return;
  }

  let feeMinor = 0;
  const rawFee = payForm.feeInput.trim();
  if (rawFee && rawFee !== "0") {
    if (!acc) {
      errorMessage.value = "填写手续费时请先选择具体的收/付款账户。";
      return;
    }
    const feeParsed = parseDisplayAmountToMinor(rawFee, getMinorUnits(acc.currencyCode));
    if (!feeParsed.ok || feeParsed.minor < 0) {
      errorMessage.value = feeParsed.ok ? "手续费不能为负数。" : feeParsed.message;
      return;
    }
    feeMinor = feeParsed.minor;
  }

  let baseCostMinor: number | null = null;
  if (payForm.baseCostInput.trim()) {
    const baseParsed = parseDisplayAmountToMinor(
      payForm.baseCostInput,
      getMinorUnits(baseCurrency.value),
    );
    if (!baseParsed.ok || baseParsed.minor < 0) {
      errorMessage.value = baseParsed.ok ? "本位实际成本不能为负数。" : baseParsed.message;
      return;
    }
    baseCostMinor = baseParsed.minor;
  }

  await runBillAction(async () => {
    await recordBillPaymentApi(bill.id, {
      billMinor: billMinorParsed.minor,
      source: payForm.source,
      accountId: payForm.accountId || null,
      accountMinor,
      feeMinor,
      baseCostMinor,
      baseCostCurrencyCode: baseCostMinor !== null ? baseCurrency.value : null,
      note: payForm.note,
      expectedBillVersion: bill.version,
      commandKey: crypto.randomUUID(),
    });
    return "收付款记录已入账。";
  }, "收付款记录已入账。");
}

async function handleAdjust(): Promise<void> {
  if (!activeDetail.value) return;
  const bill = activeDetail.value.bill;
  const parsed = parseDisplayAmountToMinor(
    adjForm.amountInput,
    getMinorUnits(bill.currencyCode),
  );
  if (!parsed.ok || parsed.minor <= 0) {
    errorMessage.value = parsed.ok ? "调整金额须大于 0。" : parsed.message;
    return;
  }

  const isDecrease =
    adjForm.kind === "discount" ||
    adjForm.kind === "waiver" ||
    adjForm.kind === "correction_dec";
  const apiKind: "discount" | "waiver" | "surcharge" | "correction" =
    adjForm.kind === "correction_dec" || adjForm.kind === "correction_inc"
      ? "correction"
      : adjForm.kind;

  await runBillAction(async () => {
    await adjustBillApi(bill.id, {
      signedAmountMinor: isDecrease ? -parsed.minor : parsed.minor,
      kind: apiKind,
      reason: adjForm.reason,
      expectedBillVersion: bill.version,
      commandKey: crypto.randomUUID(),
    });
    adjForm.amountInput = "";
    adjForm.reason = "";
    return "账单调整已保存（原始金额保留不变）。";
  }, "账单调整已保存。");
}

async function handleRefundOrCorrect(): Promise<void> {
  if (!activeDetail.value) return;
  const bill = activeDetail.value.bill;
  const billUnits = getMinorUnits(bill.currencyCode);
  const amountParsed = parseDisplayAmountToMinor(refundForm.amountInput, billUnits);
  if (!amountParsed.ok || amountParsed.minor <= 0) {
    errorMessage.value = amountParsed.ok ? "退/冲金额须大于 0。" : amountParsed.message;
    return;
  }

  let waiveMinor = 0;
  if (refundForm.mode === "refund" && refundForm.waiveInput.trim()) {
    const waiveParsed = parseDisplayAmountToMinor(refundForm.waiveInput, billUnits);
    if (!waiveParsed.ok || waiveParsed.minor < 0) {
      errorMessage.value = waiveParsed.ok ? "联动减免金额不能为负数。" : waiveParsed.message;
      return;
    }
    waiveMinor = waiveParsed.minor;
  }

  let accountMinor: number | null = null;
  const acc = selectedRefundAccount.value;
  if (acc) {
    if (refundForm.accountAmountInput.trim()) {
      const accParsed = parseDisplayAmountToMinor(
        refundForm.accountAmountInput,
        getMinorUnits(acc.currencyCode),
      );
      if (!accParsed.ok || accParsed.minor <= 0) {
        errorMessage.value = accParsed.ok ? "账户实际金额须大于 0。" : accParsed.message;
        return;
      }
      accountMinor = accParsed.minor;
    }
  }

  const feeParsed = parseDisplayAmountToMinor(refundForm.feeInput || "0", getMinorUnits(acc?.currencyCode ?? bill.currencyCode));
  const baseParsed = refundForm.baseCostInput.trim() ? parseDisplayAmountToMinor(refundForm.baseCostInput, getMinorUnits("CNY")) : null;
  if (!feeParsed.ok || feeParsed.minor < 0 || (baseParsed && (!baseParsed.ok || baseParsed.minor < 0))) {
    errorMessage.value = "手续费及实际人民币金额必须为非负金额。";
    return;
  }
  await runBillAction(async () => {
    if (refundForm.mode === "refund") {
      await refundBillApi(bill.id, {
        refundMinor: amountParsed.minor,
        feeMinor: feeParsed.minor,
        baseCostMinor: baseParsed?.ok ? baseParsed.minor : null,
        relatedSettlementId: refundForm.relatedSettlementId || null,
        waiveMinor,
        accountId: refundForm.accountId || null,
        accountMinor,
        reason: refundForm.reason,
        expectedBillVersion: bill.version,
        commandKey: crypto.randomUUID(),
      });
      refundForm.reason = "";
      return "退款记录已提交，已更新账单结算状态。";
    }
    await correctBillApi(bill.id, {
      correctionMinor: amountParsed.minor,
      relatedSettlementId: refundForm.relatedSettlementId || null,
      accountId: refundForm.accountId || null,
      accountMinor,
      reason: refundForm.reason,
      expectedBillVersion: bill.version,
      commandKey: crypto.randomUUID(),
    });
    refundForm.reason = "";
    return "错误付款冲销已提交，已冲回账单余额。";
  }, "操作已提交。");
}

async function handleVoid(): Promise<void> {
  if (!activeDetail.value) return;
  const bill = activeDetail.value.bill;
  if (
    !window.confirm(
      `确定作废账单「${bill.titleSnapshot}」吗？\n作废后不可恢复，账单记录仍会保留用于审计。`,
    )
  ) {
    return;
  }
  await runBillAction(async () => {
    await voidBillApi(bill.id, {
      reason: voidReason.value,
      expectedBillVersion: bill.version,
      commandKey: crypto.randomUUID(),
    });
    voidReason.value = "";
    return "账单已作废（审计记录保留）。";
  }, "账单已作废。");
}

async function handleReconcile(settlement: SettlementItem): Promise<void> {
  const formState = reconcileForms[settlement.id];
  const accountId = formState?.accountId ?? "";
  if (!accountId) {
    errorMessage.value = "请先选择要关联核实的收/付款账户。";
    return;
  }
  const acc = accounts.value.find((a) => a.id === accountId);
  let accountMinor: number | null = null;
  if (acc && formState?.accountAmountInput.trim()) {
    const parsed = parseDisplayAmountToMinor(
      formState.accountAmountInput,
      getMinorUnits(acc.currencyCode),
    );
    if (!parsed.ok || parsed.minor <= 0) {
      errorMessage.value = parsed.ok ? "账户实际金额须大于 0。" : parsed.message;
      return;
    }
    accountMinor = parsed.minor;
  } else if (acc && acc.currencyCode !== settlement.billCurrencyCode) {
    errorMessage.value = `所选账户币种为 ${acc.currencyCode}，与账单币种（${settlement.billCurrencyCode}）不同，请填写账户实际金额。`;
    return;
  }

  await runBillAction(async () => {
    await reconcileSettlementApi(settlement.id, {
      accountId,
      accountMinor,
      commandKey: crypto.randomUUID(),
    });
    return "已核实并关联账户流水（不重复计入账单收入）。";
  }, "已完成核实。");
}

async function handleBulkConfirm(): Promise<void> {
  if (!bulkConfirmChecked.value || selectedBillIds.value.length === 0) return;
  await runBillAction(async () => {
    const res = await bulkConfirmBillsApi({
      confirmed: true,
      accountId: bulkAccountId.value || null,
      items: selectedBillIds.value.map((billId) => ({
        billId,
        commandKey: crypto.randomUUID(),
      })),
    });
    selectedBillIds.value = [];
    bulkConfirmChecked.value = false;
    return `批量结清完成：成功 ${res.succeeded} 笔，失败 ${res.failed} 笔。`;
  }, "批量结清执行完成。");
}

async function handleSendBatchTelegram(
  batchId: string,
  forceTemplateRefresh: boolean,
): Promise<void> {
  await runBillAction(async () => {
    const res = await sendBatchToTelegramApi(batchId, forceTemplateRefresh);
    return res.detail || "已同步合租批次群消息。";
  }, "已同步合租批次群消息。");
}

watch(
  () => props.focusBillId,
  (nextId) => {
    if (nextId && bills.value.some((b) => b.id === nextId)) {
      emit("clearFocusBill");
      void openDetail(nextId);
    }
  },
);

onMounted(() => {
  window.addEventListener("keydown", handleEscKey);
  void loadAll();
});

onBeforeUnmount(() => {
  window.removeEventListener("keydown", handleEscKey);
});
</script>

<template>
  <div class="stack">
    <FloatingNotice
      :error="errorMessage"
      :notice="notice"
      @clear-error="errorMessage = null"
      @clear-notice="notice = null"
    />

    <!-- 顶部栏与筛选控制 -->
    <section class="card stack">
      <div class="row-between">
        <div class="row-gap" style="flex-wrap: wrap">
          <h2 class="card-title">账单管理</h2>
          <select v-model="directionFilter" style="width: auto">
            <option value="all">全部类型</option>
            <option value="receivable">合租应收（我开的车）</option>
            <option value="sub_payable">订阅应付</option>
            <option value="car_payable">拼车应付（我上的车）</option>
          </select>
          <select v-model="statusFilter" style="width: auto">
            <option value="all">全部状态</option>
            <option value="unsettled">待结算</option>
            <option value="settled">已结清</option>
            <option value="voided">已作废</option>
          </select>
          <select v-model="sortBy" style="width: auto" title="排序方式">
            <option value="priority">待处理优先</option>
            <option value="service_desc">按账单日（新→旧）</option>
            <option value="due_asc">按截止日（近→远）</option>
          </select>
          <label
            v-if="statusFilter === 'all'"
            class="row-gap small muted"
            style="cursor: pointer"
          >
            <input v-model="showVoided" type="checkbox" style="width: auto" />
            <span>显示已作废</span>
          </label>
        </div>
        <div class="row-gap" style="flex-wrap: wrap">
          <button
            class="button button-small"
            type="button"
            :disabled="saving || props.maintenanceMode"
            @click="handleIssueDue"
          >
            检查到期出账
          </button>
          <button
            v-if="batches.length > 0"
            class="button button-small button-ghost"
            type="button"
            @click="showBatches = !showBatches"
          >
            {{ showBatches ? `收起合租批次 (${batches.length})` : `合租应收批次 (${batches.length})` }}
          </button>
          <button class="button button-small button-ghost" type="button" @click="loadAll">
            刷新
          </button>
        </div>
      </div>

      <!-- 折叠区：合租应收批次（TG 群消息推送） -->
      <div v-if="showBatches && batches.length > 0" class="edit-panel">
        <div class="row-between">
          <strong class="small">合租应收批次 ({{ batches.length }})</strong>
          <span class="muted small">未配置 Telegram Bot 可忽略此区，直接对账即可</span>
        </div>
        <div v-for="batch in batches" :key="batch.id" class="list-item">
          <div class="small">
            <strong>{{ batch.carTitle }}</strong>
            <span class="badge badge-muted" style="margin-left: 0.35rem">{{ formatBatchStatus(batch.status) }}</span>
            · 账期 {{ batch.startDate }} · 截止 {{ batch.dueDate }}
            <span class="muted">
              （{{ batch.billCount }} 笔 · 剩余 {{ formatMoney(batch.totalRemainingMinor, batch.currencyCode) }}）
            </span>
          </div>
          <div class="actions-row">
            <button
              class="button button-small button-ghost"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="handleSendBatchTelegram(batch.id, false)"
            >
              推送 / 同步群消息
            </button>
            <button
              class="button button-small button-ghost"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="handleSendBatchTelegram(batch.id, true)"
            >
              应用新样式刷新
            </button>
          </div>
        </div>
        <button v-if="hasMoreBatches" class="button button-ghost" @click="loadMoreBatches">加载更多批次</button>
      </div>
    </section>

    <!-- 待审核付款申报 -->
    <section v-if="pendingClaims.length > 0" class="card stack">
      <div class="card-header">
        <h3 class="card-title">待审核付款申报 ({{ pendingClaims.length }})</h3>
      </div>
      <div v-for="cl in pendingClaims" :key="cl.id" class="list-item">
        <div class="small">
          <strong>{{ cl.billTitle }}</strong> · {{ cl.memberName ?? "成员" }}
          · 申报金额：{{ formatMoney(cl.claimedAmountMinor, cl.currencyCode) }}
          <span v-if="cl.actorTgUserId" class="muted"> · 申报者 {{ cl.actorDisplayName || cl.actorUsername || "" }}（Telegram ID {{ cl.actorTgUserId }}）</span>
        </div>
        <div class="row-gap" style="flex-wrap: wrap">
          <select
            v-model="claimAccountIds[cl.id]"
            style="width: auto"
            :disabled="saving || props.maintenanceMode"
          >
            <option value="">暂不指定收款账户</option>
            <option v-for="a in activeAccounts" :key="a.id" :value="a.id">
              {{ formatAccountOption(a) }}
            </option>
          </select>
          <button
            class="button button-small"
            type="button"
            :disabled="saving || props.maintenanceMode"
            @click="handleReviewClaim(cl, 'accept')"
          >
            核准入账
          </button>
          <button
            class="button button-small button-warn"
            type="button"
            :disabled="saving || props.maintenanceMode"
            @click="handleReviewClaim(cl, 'reject')"
          >
            驳回
          </button>
        </div>
      </div>
    </section>

    <!-- 批量结清确认栏 -->
    <section v-if="selectedBillIds.length > 0" class="card stack">
      <div class="row-between">
        <strong>已选择 {{ selectedBillIds.length }} 笔待结算账单（批量结清）</strong>
        <button
          class="button button-small button-ghost"
          type="button"
          @click="selectedBillIds = []; bulkConfirmChecked = false"
        >
          清空选择
        </button>
      </div>
      <div class="inline-form">
        <select v-model="bulkAccountId" :disabled="props.maintenanceMode">
          <option value="">不指定账户（按自报待核实入账）</option>
          <option v-for="a in activeAccounts" :key="a.id" :value="a.id">
            {{ formatAccountOption(a) }}
          </option>
        </select>
        <label class="row-gap small" style="cursor: pointer">
          <input
            v-model="bulkConfirmChecked"
            type="checkbox"
            style="width: auto"
            :disabled="props.maintenanceMode"
          />
          <span>确认批量结清所选账单当前剩余未结金额</span>
        </label>
        <button
          class="button button-small"
          type="button"
          :disabled="saving || props.maintenanceMode || !bulkConfirmChecked"
          @click="handleBulkConfirm"
        >
          执行批量结清
        </button>
      </div>
    </section>

    <!-- 账单列表 -->
    <section class="card stack">
      <div class="card-header">
        <h3 class="card-title">账单列表 ({{ filteredBills.length }})</h3>
      </div>
      <div v-if="loading" class="muted">加载中...</div>
      <div v-else-if="filteredBills.length === 0" class="muted">当前筛选条件下暂无账单。</div>
      <div v-else class="stack list-scroll">
        <div
          v-for="bill in filteredBills"
          :key="bill.id"
          class="list-item"
          :class="{ inactive: bill.status === 'voided' }"
        >
          <div class="row-gap" style="flex: 1; min-width: 0">
            <input
              v-if="bill.status === 'pending' && bill.remainingMinor > 0"
              v-model="selectedBillIds"
              type="checkbox"
              :value="bill.id"
              :disabled="props.maintenanceMode"
              style="width: auto"
            />
            <div class="stack" style="gap: 0.2rem; min-width: 0; flex: 1">
              <div class="row-gap" style="flex-wrap: wrap">
                <span class="badge" :class="bill.direction === 'receivable' ? 'badge-ok' : 'badge-degraded'">
                  {{ formatBillDirectionLabel(bill) }}
                </span>
                <strong>{{ bill.titleSnapshot }}</strong>
                <span class="muted small">· {{ bill.subjectNameSnapshot }}</span>
                <span :class="billStatusBadgeClass(bill.displayStatus)">
                  {{ formatBillStatus(bill.displayStatus, bill.leaveConflict) }}
                </span>
                <span v-if="bill.hasPendingClaim" class="badge badge-degraded">待审核</span>
                <span v-if="bill.isOverdue" class="badge badge-err">已逾期</span>
                <span v-if="bill.leaveConflict" class="badge badge-degraded">下车账期冲突</span>
              </div>
              <div class="muted small tabular-nums">
                <template v-if="bill.status === 'voided'">
                  原金额 {{ formatMoney(bill.originalAmountMinor, bill.currencyCode) }}
                </template>
                <template v-else-if="bill.remainingMinor > 0">
                  {{ bill.direction === "receivable" ? "待收" : "待付" }}
                  <strong style="color: var(--text)">
                    {{ formatMoney(bill.remainingMinor, bill.currencyCode) }}
                  </strong>
                  <template v-if="bill.netSettledMinor > 0">
                    （已结 {{ formatMoney(bill.netSettledMinor, bill.currencyCode) }}）
                  </template>
                  <template v-if="bill.adjustmentMinor !== 0">
                    （已调价 {{ formatMoney(bill.adjustmentMinor, bill.currencyCode) }}）
                  </template>
                </template>
                <template v-else>
                  {{ bill.direction === "receivable" ? "已收" : "已付" }}
                  {{ formatMoney(bill.finalAmountMinor, bill.currencyCode) }}
                </template>
                · 截止 {{ bill.dueDate }}
              </div>
            </div>
          </div>
          <div class="actions-row">
            <button
              v-if="bill.status === 'pending' && bill.remainingMinor > 0"
              class="button button-small"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="openDetail(bill.id)"
            >
              {{ bill.direction === "receivable" ? "确认收款" : "确认付款" }}
            </button>
            <button
              class="button button-small button-ghost"
              type="button"
              @click="openDetail(bill.id)"
            >
              详情
            </button>
          </div>
        </div>
      </div>
      <button v-if="hasMoreBills" class="button button-ghost" @click="loadBillPage(true)">加载更多账单</button>
    </section>

    <!-- 页面内居中弹窗：账单处理与详情 -->
    <div
      v-if="activeDetail"
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      @click.self="closeModal"
    >
      <div class="modal-dialog">
        <div class="modal-header">
          <div class="row-gap" style="flex-wrap: wrap">
            <h3 class="card-title">{{ activeDetail.bill.titleSnapshot }}</h3>
            <span :class="billStatusBadgeClass(activeDetail.bill.displayStatus)">
              {{ formatBillStatus(activeDetail.bill.displayStatus, activeDetail.bill.leaveConflict) }}
            </span>
          </div>
          <button
            class="floating-toast-close"
            type="button"
            aria-label="关闭账单弹窗"
            @click="closeModal"
          >
            ✕
          </button>
        </div>

        <div class="modal-body">
          <!-- 1. 账单概览（精简核心信息） -->
          <div class="form-section">
            <div class="muted small tabular-nums">
              {{ activeDetail.bill.subjectNameSnapshot }}
              · {{ formatBillDirectionLabel(activeDetail.bill) }}
              · 周期 {{ activeDetail.bill.serviceStartDate }} ～ {{ activeDetail.bill.serviceEndDate ?? "-" }}
              · 截止 {{ activeDetail.bill.dueDate }}
            </div>
            <div class="small tabular-nums">
              {{ activeDetail.bill.direction === "receivable" ? "应收" : "应付" }}
              <strong>{{ formatMoney(activeDetail.bill.finalAmountMinor, activeDetail.bill.currencyCode) }}</strong>
              <template v-if="activeDetail.bill.adjustmentMinor !== 0">
                <span class="muted">（原 {{ formatMoney(activeDetail.bill.originalAmountMinor, activeDetail.bill.currencyCode) }}）</span>
              </template>
              · 已结 {{ formatMoney(activeDetail.bill.netSettledMinor, activeDetail.bill.currencyCode) }}
              <template v-if="activeDetail.bill.remainingMinor > 0">
                · 剩余 <strong style="color: var(--err-text)">{{ formatMoney(activeDetail.bill.remainingMinor, activeDetail.bill.currencyCode) }}</strong>
              </template>
            </div>
            <div v-if="activeDetail.bill.voidReason" class="small muted">
              作废原因：{{ activeDetail.bill.voidReason }}
            </div>
          </div>

          <!-- 2. 快捷收付款确认（默认仅留 2 个核心字段） -->
          <form
            v-if="activeDetail.bill.status === 'pending' && activeDetail.bill.remainingMinor > 0"
            class="form-section"
            @submit.prevent="handleRecordPayment"
          >
            <div class="row-between">
              <h4 class="form-section-title">
                {{ activeDetail.bill.direction === "receivable" ? "确认收款" : "确认付款" }}
              </h4>
              <button
                class="button button-small button-ghost"
                type="button"
                @click="showPayAdvanced = !showPayAdvanced"
              >
                {{ showPayAdvanced ? "收起更多选项" : "更多选项（手续费 / 备注 / 成本）" }}
              </button>
            </div>
            <div class="form-grid">
              <label class="field">
                <span>
                  {{ activeDetail.bill.direction === "receivable" ? "实收金额" : "实付金额" }}（{{ activeDetail.bill.currencyCode }}）
                </span>
                <input
                  v-model="payForm.amountInput"
                  type="text"
                  inputmode="decimal"
                  required
                  placeholder="默认全额，可改部分金额"
                  :disabled="props.maintenanceMode"
                />
              </label>
              <label class="field">
                <span>{{ activeDetail.bill.direction === "receivable" ? "收款账户（选填）" : "付款账户（选填）" }}</span>
                <select v-model="payForm.accountId" :disabled="props.maintenanceMode">
                  <option value="">不指定账户（仅记录已结清）</option>
                  <option v-for="a in activeAccounts" :key="a.id" :value="a.id">
                    {{ formatAccountOption(a) }}
                  </option>
                </select>
              </label>
              <label v-if="isPayCrossCurrency && selectedPayAccount" class="field">
                <span>账户实际扣/入账金额（{{ selectedPayAccount.currencyCode }}）*</span>
                <input
                  v-model="payForm.accountAmountInput"
                  type="text"
                  inputmode="decimal"
                  required
                  placeholder="跨币种必填"
                  :disabled="props.maintenanceMode"
                />
              </label>
              <template v-if="showPayAdvanced">
                <label class="field">
                  <span>
                    手续费（选填，默认 0{{ selectedPayAccount ? `，${selectedPayAccount.currencyCode}` : "" }}）
                  </span>
                  <input
                    v-model="payForm.feeInput"
                    type="text"
                    inputmode="decimal"
                    placeholder="0"
                    :disabled="props.maintenanceMode || !payForm.accountId"
                  />
                </label>
                <label class="field">
                  <span>备注（选填）</span>
                  <input v-model="payForm.note" placeholder="选填" :disabled="props.maintenanceMode" />
                </label>
                <label class="field">
                  <span>记录方式</span>
                  <select v-model="payForm.source" :disabled="props.maintenanceMode">
                    <option value="manual_verified">人工核实</option>
                    <option value="self_reported">成员自报</option>
                    <option value="inferred">自动扣款（推定）</option>
                  </select>
                </label>
                <label class="field">
                  <span>折合 {{ baseCurrency }} 成本（选填，默认按账户汇率自动算）</span>
                  <input
                    v-model="payForm.baseCostInput"
                    type="text"
                    inputmode="decimal"
                    :placeholder="`留空自动换算，可手填实际 ${baseCurrency} 成本`"
                    :disabled="props.maintenanceMode"
                  />
                </label>
              </template>
            </div>
            <div class="actions-row">
              <button class="button button-small" type="submit" :disabled="saving || props.maintenanceMode">
                {{ activeDetail.bill.direction === "receivable" ? "确认已收款" : "确认已付款" }}
              </button>
            </div>
          </form>

          <!-- 3. 低频操作统一折叠：改价 / 退款撤回 / 作废 -->
          <div v-if="activeDetail.bill.status !== 'voided'" class="row-between">
            <span class="muted small">需要改价、退款撤回或作废账单？</span>
            <button
              class="button button-small button-ghost"
              type="button"
              @click="showModalActions = !showModalActions"
            >
              {{ showModalActions ? "收起更多操作" : "更多操作（改价 / 退款撤回 / 作废）" }}
            </button>
          </div>

          <template v-if="showModalActions && activeDetail.bill.status !== 'voided'">
            <form class="form-section" @submit.prevent="handleAdjust">
              <h4 class="form-section-title">调整账单金额（少收 / 多收）</h4>
              <div class="form-grid">
                <label class="field">
                  <span>调整方向</span>
                  <select v-model="adjForm.kind" :disabled="props.maintenanceMode">
                    <option value="discount">减少金额（优惠 / 减免）</option>
                    <option value="surcharge">增加金额（补差 / 补缴）</option>
                  </select>
                </label>
                <label class="field">
                  <span>调整金额（{{ activeDetail.bill.currencyCode }}，填正数）</span>
                  <input
                    v-model="adjForm.amountInput"
                    type="text"
                    inputmode="decimal"
                    required
                    placeholder="例如 5 或 10.5"
                    :disabled="props.maintenanceMode"
                  />
                </label>
                <label class="field">
                  <span>原因</span>
                  <input
                    v-model="adjForm.reason"
                    required
                    placeholder="例如 优惠减免、价格微调"
                    :disabled="props.maintenanceMode"
                  />
                </label>
              </div>
              <div class="actions-row">
                <button class="button button-small button-ghost" type="submit" :disabled="saving || props.maintenanceMode">
                  应用金额调整
                </button>
              </div>
            </form>

            <form
              v-if="activeDetail.bill.netSettledMinor > 0"
              class="form-section"
              @submit.prevent="handleRefundOrCorrect"
            >
              <h4 class="form-section-title">退款或撤回误记</h4>
              <div class="form-grid">
                <label class="field">
                  <span>场景选择</span>
                  <select v-model="refundForm.mode" :disabled="props.maintenanceMode">
                    <option value="correction">之前记错了（撤回付款记录）</option>
                    <option value="refund">真实退款（把钱退回对方）</option>
                  </select>
                </label>
                <label class="field">
                  <span>原付款记录</span>
                  <select
                    v-model="refundForm.relatedSettlementId"
                    :disabled="props.maintenanceMode"
                    @change="refundForm.accountId = activeDetail?.settlements.find(s => s.id === refundForm.relatedSettlementId)?.accountId ?? ''"
                  >
                    <option v-for="s in activeDetail.settlements.filter(s => s.kind === 'payment')" :key="s.id" :value="s.id">
                      {{ formatMoney(s.signedBillMinor, activeDetail.bill.currencyCode) }} · {{ s.accountName || '未知账户' }} · {{ s.occurredAt.slice(0, 10) }}
                    </option>
                  </select>
                </label>
                <label class="field">
                  <span>金额（{{ activeDetail.bill.currencyCode }}）</span>
                  <input
                    v-model="refundForm.amountInput"
                    type="text"
                    inputmode="decimal"
                    required
                    placeholder="例如 15"
                    :disabled="props.maintenanceMode"
                  />
                </label>
                <label v-if="refundForm.mode === 'refund'" class="field">
                  <span>同时免除欠款（选填，{{ activeDetail.bill.currencyCode }}）</span>
                  <input
                    v-model="refundForm.waiveInput"
                    type="text"
                    inputmode="decimal"
                    placeholder="0（退了钱且不再收就填相同金额）"
                    :disabled="props.maintenanceMode"
                  />
                </label>
                <label class="field">
                  <span>关联账户（选填）</span>
                  <select v-model="refundForm.accountId" :disabled="props.maintenanceMode">
                    <option value="">不改账户余额</option>
                    <option v-for="a in activeAccounts" :key="a.id" :value="a.id">
                      {{ formatAccountOption(a) }}
                    </option>
                  </select>
                </label>
                <label v-if="refundForm.mode === 'refund'" class="field">
                  <span>退款手续费（选填，账户币种）</span>
                  <input v-model="refundForm.feeInput" placeholder="0" />
                </label>
                <label v-if="refundForm.mode === 'refund' && selectedRefundAccount?.currencyCode !== 'CNY'" class="field">
                  <span>实际人民币成本（金额未知时留空）</span>
                  <input v-model="refundForm.baseCostInput" />
                </label>
                <label v-if="isRefundCrossCurrency && selectedRefundAccount" class="field">
                  <span>账户实际金额（{{ selectedRefundAccount.currencyCode }}）</span>
                  <input
                    v-model="refundForm.accountAmountInput"
                    type="text"
                    inputmode="decimal"
                    required
                    placeholder="跨币种必填"
                    :disabled="props.maintenanceMode"
                  />
                </label>
                <label class="field">
                  <span>原因</span>
                  <input
                    v-model="refundForm.reason"
                    required
                    placeholder="请填写退款或撤回原因"
                    :disabled="props.maintenanceMode"
                  />
                </label>
              </div>
              <div class="actions-row">
                <button class="button button-small button-warn" type="submit" :disabled="saving || props.maintenanceMode">
                  {{ refundForm.mode === "refund" ? "确认退款" : "确认撤回" }}
                </button>
              </div>
            </form>

            <!-- 作废账单（收进更多操作） -->
            <div class="form-section">
              <h4 class="form-section-title">作废账单</h4>
              <form
                v-if="activeDetail.bill.netSettledMinor === 0"
                class="inline-form"
                @submit.prevent="handleVoid"
              >
                <input
                  v-model="voidReason"
                  placeholder="请填写作废原因"
                  required
                  :disabled="props.maintenanceMode"
                />
                <button class="button button-small button-danger" type="submit" :disabled="saving || props.maintenanceMode">
                  作废账单
                </button>
              </form>
              <div v-else class="row-between">
                <span class="muted small">
                  已结清 {{ formatMoney(activeDetail.bill.netSettledMinor, activeDetail.bill.currencyCode) }}，作废前请先在上方「撤回误记」或「退款」。
                </span>
                <button
                  class="button button-small button-ghost"
                  type="button"
                  @click="jumpToCorrectionForVoid"
                >
                  去撤回实付
                </button>
              </div>
            </div>
          </template>

          <!-- 4. 调整历史记录 -->
          <div v-if="activeDetail.adjustments.length > 0" class="form-section">
            <h4 class="form-section-title">调整记录 ({{ activeDetail.adjustments.length }})</h4>
            <div v-for="adj in activeDetail.adjustments" :key="adj.id" class="list-item">
              <div class="small">
                <strong>{{ formatAdjustmentKind(adj.kind) }}</strong>
                · {{ formatMoney(adj.signedAmountMinor, activeDetail.bill.currencyCode) }}
                · 原因：{{ adj.reason }}
                <span class="muted"> · {{ adj.createdAt.slice(0, 10) }}</span>
              </div>
            </div>
          </div>

          <!-- 5. 收付款流水与补录核实 -->
          <div v-if="activeDetail.settlements.length > 0" class="form-section">
            <h4 class="form-section-title">收付款流水 ({{ activeDetail.settlements.length }})</h4>
            <div v-for="s in activeDetail.settlements" :key="s.id" class="list-item" style="flex-wrap: wrap">
              <div class="stack" style="gap: 0.15rem; flex: 1">
                <div class="small">
                  <strong>{{ formatSettlementKind(s.kind) }}</strong>
                  · {{ formatMoney(s.signedBillMinor, s.billCurrencyCode) }}
                  <span class="badge badge-muted" style="margin-left: 0.35rem">
                    {{ formatVerificationStatus(s.verificationStatus) }}
                  </span>
                </div>
                <div class="muted small">
                  来源：{{ formatSettlementSource(s.source) }}
                  · 账户：{{ s.accountName ?? "未知 / 未关联账户" }}
                  <template v-if="s.signedAccountMinor !== null && s.accountCurrencyCode">
                    （{{ formatMoney(s.signedAccountMinor, s.accountCurrencyCode) }}）
                  </template>
                  <template v-if="s.feeMinor > 0">
                    · 手续费：{{ formatMoney(s.feeMinor, s.accountCurrencyCode ?? s.billCurrencyCode) }}
                  </template>
                  <template v-if="s.baseCostMinor !== null && s.baseCostCurrencyCode">
                    · 本位成本：{{ formatMoney(s.baseCostMinor, s.baseCostCurrencyCode) }}
                  </template>
                  <template v-if="s.note"> · 备注：{{ s.note }}</template>
                </div>
              </div>

              <div
                v-if="canReconcileSettlement(s)"
                class="row-gap"
                style="flex-wrap: wrap"
              >
                <select
                  v-model="reconcileForms[s.id]!.accountId"
                  style="width: auto"
                  :disabled="saving || props.maintenanceMode"
                >
                  <option value="">选择核实账户</option>
                  <option v-for="a in activeAccounts" :key="a.id" :value="a.id">
                    {{ formatAccountOption(a) }}
                  </option>
                </select>
                <input
                  v-if="isReconcileCrossCurrency(s)"
                  v-model="reconcileForms[s.id]!.accountAmountInput"
                  type="text"
                  inputmode="decimal"
                  placeholder="账户实际金额"
                  style="width: 120px"
                  :disabled="saving || props.maintenanceMode"
                />
                <button
                  class="button button-small button-ghost"
                  type="button"
                  :disabled="saving || props.maintenanceMode || !reconcileForms[s.id]!.accountId"
                  @click="handleReconcile(s)"
                >
                  核实关联账户
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
