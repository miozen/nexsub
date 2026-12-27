<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from "vue";
import type { AccountForecastResult } from "../../domain/accounts/forecast";
import type {
  AccountKind,
  AccountLedgerItem,
  CurrencyItem,
  PaymentAccountItem,
  QrAssetItem,
} from "../../shared/api";
import {
  formatMinorToInputString,
  parseDisplayAmountToMinor,
} from "../../shared/money";
import { ApiClientError, getReferenceData, getSettings } from "../api/client";
import { formatMinorMoney } from "../api/s02";
import {
  calibrateAccountApi,
  createAccountApi,
  deleteAccountApi,
  deleteQrAssetApi,
  getAccountForecastApi,
  listAccountLedgerApi,
  listAccountsApi,
  listLedgerApi,
  listQrAssetsApi,
  rechargeAccountApi,
  updateAccountApi,
  uploadQrAssetApi,
} from "../api/s03";
import FloatingNotice from "../components/FloatingNotice.vue";

const props = defineProps<{
  maintenanceMode: boolean;
}>();

const loading = ref(false);
const saving = ref(false);
const errorMessage = ref<string | null>(null);
const notice = ref<string | null>(null);

const accounts = ref<PaymentAccountItem[]>([]);
const currencies = ref<CurrencyItem[]>([]);
const baseCurrency = ref("CNY");
const globalLedger = ref<AccountLedgerItem[]>([]);
const qrAssets = ref<QrAssetItem[]>([]);

const showInactive = ref(false);
const showQrSection = ref(true);
const ledgerFilterAccountId = ref("");

// --- 居中弹窗状态 ---
const showCreateAccountModal = ref(false);
const accountForm = reactive({
  name: "",
  accountKind: "wallet" as AccountKind,
  currencyCode: "CNY",
  balanceEnabled: true,
  initialBalanceInput: "0",
  initialCostCnyInput: "",
  safetyMarginInput: "0",
  notes: "",
});

const showUploadQrModal = ref(false);
const rechargeModalAccount = ref<PaymentAccountItem | null>(null);
const rechargeForm = reactive({
  amountInput: "",
  costCnyInput: "",
  note: "",
});

const calibrateModalAccount = ref<PaymentAccountItem | null>(null);
const calibrateForm = reactive({
  targetInput: "",
  costInput: "",
  note: "人工核对校准",
});

const editingAccount = ref<PaymentAccountItem | null>(null);
const editAccountForm = reactive({
  name: "",
  accountKind: "wallet" as AccountKind,
  balanceEnabled: true,
  safetyMarginInput: "0",
  initialCostCnyInput: "",
  notes: "",
});

const ledgerModalAccount = ref<PaymentAccountItem | null>(null);
const accountLedgerRows = ref<AccountLedgerItem[]>([]);
const loadingAccountLedger = ref(false);

const forecastModalAccount = ref<PaymentAccountItem | null>(null);
const forecastData = ref<AccountForecastResult | null>(null);
const loadingForecast = ref(false);

// --- 收款二维码上传表单 ---
const qrForm = reactive({
  label: "",
  contentType: "image/png" as "image/png" | "image/jpeg" | "image/webp",
  imageBase64: "",
  previewDataUrl: "",
  fileName: "",
});
const qrFileInputRef = ref<HTMLInputElement | null>(null);

const activeCurrencies = computed<CurrencyItem[]>(() =>
  currencies.value.filter((c) => c.isActive),
);

const visibleAccounts = computed<PaymentAccountItem[]>(() =>
  accounts.value
    .filter((a) => (showInactive.value ? true : a.isActive))
    .sort((a, b) => {
      if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
      return a.name.localeCompare(b.name, "zh-CN");
    }),
);

function getMinorUnits(currencyCode: string): 0 | 2 | 3 {
  const matched = currencies.value.find((c) => c.code === currencyCode);
  return matched ? matched.minorUnits : 2;
}

function formatMoney(minor: number, currencyCode: string): string {
  return formatMinorMoney(minor, currencyCode, currencies.value, { showCode: true });
}

function accountKindLabel(kind: AccountKind | string): string {
  switch (kind) {
    case "wallet":
      return "电子钱包 / 平台余额";
    case "bank_card":
      return "银行卡";
    case "gift_card":
      return "礼品卡账户";
    case "other":
      return "其他账户";
    default:
      return "账户";
  }
}

function ledgerKindLabel(kind: AccountLedgerItem["kind"]): string {
  switch (kind) {
    case "bill_payment":
      return "账单收付";
    case "bill_refund":
      return "账单退款";
    case "bill_correction":
      return "账单冲销";
    case "recharge":
      return "账户充值";
    case "calibration":
      return "余额校准";
    case "transfer_out":
      return "账户转出";
    case "transfer_in":
      return "账户转入";
    case "fee":
      return "手续费";
    case "initial":
      return "期初建账";
  }
}

function formatPurchaseCostHint(
  faceMinor: number,
  faceCurrencyCode: string,
  costMinor: number | null,
  costCurrencyCode: string | null,
): string | null {
  if (costMinor === null || costMinor <= 0 || !costCurrencyCode) return null;
  const absFaceMinor = Math.abs(faceMinor);
  if (absFaceMinor <= 0) return null;
  const faceUnits = getMinorUnits(faceCurrencyCode);
  const costUnits = getMinorUnits(costCurrencyCode);
  const faceMajor = absFaceMinor / 10 ** faceUnits;
  const costMajor = costMinor / 10 ** costUnits;
  if (faceMajor <= 0 || costMajor <= 0) return null;
  const perOne = costMajor / faceMajor;
  const costText = formatMoney(costMinor, costCurrencyCode);
  if (faceCurrencyCode === costCurrencyCode) {
    return `实付 ${costText}（约 ${(perOne * 100).toFixed(1)} 折）`;
  }
  return `实付 ${costText}（1 ${faceCurrencyCode} ≈ ${perOne.toFixed(4)} ${costCurrencyCode}）`;
}

const createIsForeignAccount = computed(
  () => accountForm.balanceEnabled && accountForm.currencyCode !== baseCurrency.value,
);

const createNeedsInitialCost = computed(() => {
  if (!createIsForeignAccount.value) return false;
  const parsed = parseDisplayAmountToMinor(
    accountForm.initialBalanceInput.trim() || "0",
    getMinorUnits(accountForm.currencyCode),
  );
  return parsed.ok && parsed.minor > 0;
});

const createInitialCostPreview = computed<string | null>(() => {
  if (!createNeedsInitialCost.value) return null;
  const faceParsed = parseDisplayAmountToMinor(
    accountForm.initialBalanceInput.trim(),
    getMinorUnits(accountForm.currencyCode),
  );
  const costParsed = parseDisplayAmountToMinor(
    accountForm.initialCostCnyInput.trim(),
    getMinorUnits(baseCurrency.value),
  );
  if (!faceParsed.ok || faceParsed.minor <= 0 || !costParsed.ok || costParsed.minor <= 0) {
    return null;
  }
  const faceMajor = faceParsed.minor / 10 ** getMinorUnits(accountForm.currencyCode);
  const costMajor = costParsed.minor / 10 ** getMinorUnits(baseCurrency.value);
  if (faceMajor <= 0 || costMajor <= 0) return null;
  const perOne = costMajor / faceMajor;
  const baseSym = currencies.value.find((c) => c.code === baseCurrency.value)?.symbol ?? baseCurrency.value;
  return `初始基准汇率：1 ${accountForm.currencyCode} ≈ ${baseSym}${perOne.toFixed(4)} ${baseCurrency.value}`;
});

const editCanEditInitialCost = computed(() => {
  const acct = editingAccount.value;
  if (!acct) return false;
  if (acct.currencyCode === baseCurrency.value) return false;
  return (acct.initialBalanceMinor ?? 0) > 0;
});

const editInitialCostPreview = computed<string | null>(() => {
  const acct = editingAccount.value;
  if (!acct || !editCanEditInitialCost.value) return null;
  const initBalanceMinor = acct.initialBalanceMinor ?? 0;
  if (initBalanceMinor <= 0) return null;
  const costParsed = parseDisplayAmountToMinor(
    editAccountForm.initialCostCnyInput.trim(),
    getMinorUnits(baseCurrency.value),
  );
  if (!costParsed.ok || costParsed.minor <= 0) return null;
  const faceMajor = initBalanceMinor / 10 ** getMinorUnits(acct.currencyCode);
  const costMajor = costParsed.minor / 10 ** getMinorUnits(baseCurrency.value);
  if (faceMajor <= 0 || costMajor <= 0) return null;
  const perOne = costMajor / faceMajor;
  const baseSym = currencies.value.find((c) => c.code === baseCurrency.value)?.symbol ?? baseCurrency.value;
  return `期初基准汇率：1 ${acct.currencyCode} ≈ ${baseSym}${perOne.toFixed(4)} ${baseCurrency.value}`;
});

const rechargeCostPreview = computed<string | null>(() => {
  const acct = rechargeModalAccount.value;
  if (!acct) return null;
  const faceText = rechargeForm.amountInput.trim();
  const costText = rechargeForm.costCnyInput.trim();
  if (!faceText || !costText) return null;

  const baseCode = baseCurrency.value;
  const baseSym = currencies.value.find((c) => c.code === baseCode)?.symbol ?? baseCode;

  const faceParsed = parseDisplayAmountToMinor(
    faceText,
    getMinorUnits(acct.currencyCode),
  );
  const costParsed = parseDisplayAmountToMinor(costText, getMinorUnits(baseCode));
  if (!faceParsed.ok || faceParsed.minor <= 0 || !costParsed.ok || costParsed.minor <= 0) {
    return null;
  }

  const faceMajor = faceParsed.minor / 10 ** getMinorUnits(acct.currencyCode);
  const costMajor = costParsed.minor / 10 ** getMinorUnits(baseCode);
  if (faceMajor <= 0 || costMajor <= 0) return null;

  const perOne = costMajor / faceMajor;
  if (acct.currencyCode === baseCode) {
    return `实付折合：1 ${baseCode} ≈ ${baseSym}${perOne.toFixed(4)} ${baseCode}（约 ${(perOne * 100).toFixed(1)} 折）`;
  }
  const per100 = perOne * 100;
  return `成本换算参考：1 ${acct.currencyCode} ≈ ${baseSym}${perOne.toFixed(4)} ${baseCode} · 100 ${acct.currencyCode} ≈ ${baseSym}${per100.toFixed(2)} ${baseCode}`;
});

function closeAllModals(): void {
  showCreateAccountModal.value = false;
  showUploadQrModal.value = false;
  rechargeModalAccount.value = null;
  calibrateModalAccount.value = null;
  editingAccount.value = null;
  ledgerModalAccount.value = null;
  forecastModalAccount.value = null;
  forecastData.value = null;
}

function openCreateAccountModal(): void {
  errorMessage.value = null;
  notice.value = null;
  showCreateAccountModal.value = true;
}

function openUploadQrModal(): void {
  errorMessage.value = null;
  notice.value = null;
  showUploadQrModal.value = true;
}

function handleWindowKeydown(ev: KeyboardEvent): void {
  if (ev.key === "Escape") {
    closeAllModals();
  }
}

onMounted(() => {
  window.addEventListener("keydown", handleWindowKeydown);
  void loadAll();
});

onBeforeUnmount(() => {
  window.removeEventListener("keydown", handleWindowKeydown);
});

async function loadGlobalLedger(): Promise<void> {
  try {
    globalLedger.value = await listLedgerApi(ledgerFilterAccountId.value || undefined);
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "加载资金流水失败。";
  }
}

async function loadAll(): Promise<void> {
  loading.value = true;
  errorMessage.value = null;
  try {
    const [refBundle, accountRows, qrRows, ledgerRows, prefs] = await Promise.all([
      getReferenceData(),
      listAccountsApi(true),
      listQrAssetsApi(),
      listLedgerApi(ledgerFilterAccountId.value || undefined),
      getSettings(),
    ]);
    currencies.value = refBundle.currencies;
    baseCurrency.value = prefs.baseCurrency || "CNY";
    accounts.value = accountRows;
    qrAssets.value = qrRows.filter((q) => !q.isGenerated);
    globalLedger.value = ledgerRows;
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "加载资金数据失败。";
  } finally {
    loading.value = false;
  }
}

async function handleCreateAccount(): Promise<void> {
  errorMessage.value = null;
  notice.value = null;
  const trimmedName = accountForm.name.trim();
  if (!trimmedName) {
    errorMessage.value = "请填写账户名称。";
    return;
  }

  const units = getMinorUnits(accountForm.currencyCode);
  let initialBalanceMinor = 0;
  let initialPurchaseCostMinor: number | null = null;
  let initialPurchaseCostCurrencyCode: string | null = null;
  let safetyMarginMinor = 0;

  if (accountForm.balanceEnabled) {
    const initText = accountForm.initialBalanceInput.trim() || "0";
    const initParsed = parseDisplayAmountToMinor(initText, units);
    if (!initParsed.ok) {
      errorMessage.value = `期初余额格式错误：${initParsed.message}`;
      return;
    }
    initialBalanceMinor = initParsed.minor;

    if (initialBalanceMinor > 0 && accountForm.currencyCode !== baseCurrency.value) {
      const initCostText = accountForm.initialCostCnyInput.trim();
      if (!initCostText) {
        errorMessage.value = `外币账户期初余额大于 0 时，必须填写实付 ${baseCurrency.value} 金额作为初始基准汇率。`;
        return;
      }
      const costParsed = parseDisplayAmountToMinor(
        initCostText,
        getMinorUnits(baseCurrency.value),
      );
      if (!costParsed.ok || costParsed.minor <= 0) {
        errorMessage.value = `期初实付 ${baseCurrency.value} 金额必须大于 0。`;
        return;
      }
      initialPurchaseCostMinor = costParsed.minor;
      initialPurchaseCostCurrencyCode = baseCurrency.value;
    }

    const safetyText = accountForm.safetyMarginInput.trim() || "0";
    const safetyParsed = parseDisplayAmountToMinor(safetyText, units);
    if (!safetyParsed.ok) {
      errorMessage.value = `安全警戒余额格式错误：${safetyParsed.message}`;
      return;
    }
    safetyMarginMinor = safetyParsed.minor;
  }

  saving.value = true;
  try {
    await createAccountApi({
      name: trimmedName,
      accountKind: accountForm.accountKind,
      currencyCode: accountForm.currencyCode,
      balanceEnabled: accountForm.balanceEnabled,
      initialBalanceMinor,
      initialPurchaseCostMinor,
      initialPurchaseCostCurrencyCode,
      safetyMarginMinor,
      notes: accountForm.notes.trim(),
    });
    showCreateAccountModal.value = false;
    notice.value = `已创建账户「${trimmedName}」。`;
    accountForm.name = "";
    accountForm.initialBalanceInput = "0";
    accountForm.initialCostCnyInput = "";
    accountForm.safetyMarginInput = "0";
    accountForm.notes = "";
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "创建账户失败。";
  } finally {
    saving.value = false;
  }
}

function openEditAccountModal(acct: PaymentAccountItem): void {
  errorMessage.value = null;
  editingAccount.value = acct;
  editAccountForm.name = acct.name;
  editAccountForm.accountKind = acct.accountKind;
  editAccountForm.balanceEnabled = acct.balanceEnabled;
  editAccountForm.safetyMarginInput = formatMinorToInputString(
    acct.safetyMarginMinor,
    getMinorUnits(acct.currencyCode),
  );
  editAccountForm.initialCostCnyInput =
    acct.initialPurchaseCostMinor !== null && acct.initialPurchaseCostMinor > 0
      ? formatMinorToInputString(
          acct.initialPurchaseCostMinor,
          getMinorUnits(acct.initialPurchaseCostCurrencyCode || baseCurrency.value),
        )
      : "";
  editAccountForm.notes = acct.notes;
}

async function handleSaveEditAccount(): Promise<void> {
  const acct = editingAccount.value;
  if (!acct) return;
  errorMessage.value = null;
  notice.value = null;

  const trimmedName = editAccountForm.name.trim();
  if (!trimmedName) {
    errorMessage.value = "请填写账户名称。";
    return;
  }

  let safetyMarginMinor = 0;
  if (editAccountForm.balanceEnabled) {
    const safetyText = editAccountForm.safetyMarginInput.trim() || "0";
    const safetyParsed = parseDisplayAmountToMinor(
      safetyText,
      getMinorUnits(acct.currencyCode),
    );
    if (!safetyParsed.ok) {
      errorMessage.value = `安全警戒余额格式错误：${safetyParsed.message}`;
      return;
    }
    safetyMarginMinor = safetyParsed.minor;
  }

  let initialPurchaseCostMinor: number | undefined;
  let initialPurchaseCostCurrencyCode: string | undefined;
  if (editCanEditInitialCost.value) {
    const initCostText = editAccountForm.initialCostCnyInput.trim();
    if (initCostText) {
      const costParsed = parseDisplayAmountToMinor(
        initCostText,
        getMinorUnits(baseCurrency.value),
      );
      if (!costParsed.ok || costParsed.minor <= 0) {
        errorMessage.value = `期初实付 ${baseCurrency.value} 金额必须大于 0。`;
        return;
      }
      initialPurchaseCostMinor = costParsed.minor;
      initialPurchaseCostCurrencyCode = baseCurrency.value;
    } else if (acct.initialPurchaseCostMinor !== null) {
      errorMessage.value = `期初实付 ${baseCurrency.value} 金额必须大于 0。`;
      return;
    }
  }

  saving.value = true;
  try {
    await updateAccountApi(acct.id, {
      expectedVersion: acct.version,
      name: trimmedName,
      accountKind: editAccountForm.accountKind,
      balanceEnabled: editAccountForm.balanceEnabled,
      safetyMarginMinor,
      ...(initialPurchaseCostMinor !== undefined
        ? {
            initialPurchaseCostMinor,
            initialPurchaseCostCurrencyCode,
          }
        : {}),
      notes: editAccountForm.notes.trim(),
    });
    editingAccount.value = null;
    notice.value = `已保存账户「${trimmedName}」的更新。`;
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "保存账户失败。";
  } finally {
    saving.value = false;
  }
}

async function handleToggleAccountActive(acct: PaymentAccountItem): Promise<void> {
  errorMessage.value = null;
  notice.value = null;
  saving.value = true;
  try {
    await updateAccountApi(acct.id, {
      expectedVersion: acct.version,
      isActive: !acct.isActive,
    });
    notice.value = acct.isActive
      ? `已停用账户「${acct.name}」。`
      : `已恢复启用账户「${acct.name}」。`;
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "更新账户状态失败。";
  } finally {
    saving.value = false;
  }
}

async function handleDeleteAccount(acct: PaymentAccountItem): Promise<void> {
  if (!window.confirm(`确定要彻底删除账户「${acct.name}」吗？已有流水或关联订阅的账户无法删除。`)) {
    return;
  }
  errorMessage.value = null;
  notice.value = null;
  saving.value = true;
  try {
    await deleteAccountApi(acct.id, acct.version);
    notice.value = `已删除账户「${acct.name}」。`;
    if (ledgerFilterAccountId.value === acct.id) {
      ledgerFilterAccountId.value = "";
    }
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "删除账户失败。";
  } finally {
    saving.value = false;
  }
}

function openRechargeModal(acct: PaymentAccountItem): void {
  errorMessage.value = null;
  rechargeModalAccount.value = acct;
  rechargeForm.amountInput = "";
  rechargeForm.costCnyInput = "";
  rechargeForm.note = "";
}

async function handleRechargeSubmit(): Promise<void> {
  const acct = rechargeModalAccount.value;
  if (!acct) return;
  errorMessage.value = null;
  notice.value = null;

  const faceParsed = parseDisplayAmountToMinor(
    rechargeForm.amountInput,
    getMinorUnits(acct.currencyCode),
  );
  if (!faceParsed.ok) {
    errorMessage.value = `充值面额格式错误：${faceParsed.message}`;
    return;
  }
  if (faceParsed.minor <= 0) {
    errorMessage.value = "充值面额必须大于 0。";
    return;
  }

  let purchaseCostMinor: number | null = null;
  let purchaseCostCurrencyCode: string | null = null;
  const costText = rechargeForm.costCnyInput.trim();
  const isForeignRecharge = acct.currencyCode !== baseCurrency.value;
  if (isForeignRecharge && !costText) {
    errorMessage.value = `外币账户充值必须填写实付 ${baseCurrency.value} 金额，以便更新实时加权汇率。`;
    return;
  }
  if (costText) {
    const baseCode = baseCurrency.value;
    const costParsed = parseDisplayAmountToMinor(costText, getMinorUnits(baseCode));
    if (!costParsed.ok) {
      errorMessage.value = `实付${baseCode}金额格式错误：${costParsed.message}`;
      return;
    }
    if (costParsed.minor <= 0) {
      errorMessage.value = `实付${baseCode}金额必须大于 0。`;
      return;
    }
    purchaseCostMinor = costParsed.minor;
    purchaseCostCurrencyCode = baseCode;
  }

  saving.value = true;
  try {
    await rechargeAccountApi(acct.id, {
      amountMinor: faceParsed.minor,
      purchaseCostMinor,
      purchaseCostCurrencyCode,
      note: rechargeForm.note.trim() || undefined,
      commandKey: `rech-${crypto.randomUUID()}`,
    });
    rechargeModalAccount.value = null;
    notice.value = `已为「${acct.name}」充值 ${formatMoney(faceParsed.minor, acct.currencyCode)}。`;
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "账户充值失败。";
  } finally {
    saving.value = false;
  }
}

function openCalibrateModal(acct: PaymentAccountItem): void {
  errorMessage.value = null;
  calibrateModalAccount.value = acct;
  calibrateForm.targetInput = formatMinorToInputString(
    acct.currentBalanceMinor ?? 0,
    getMinorUnits(acct.currencyCode),
  );
  calibrateForm.note = "人工核对校准";
  calibrateForm.costInput = "";
}

async function handleCalibrateSubmit(): Promise<void> {
  const acct = calibrateModalAccount.value;
  if (!acct) return;
  errorMessage.value = null;
  notice.value = null;

  const parsed = parseDisplayAmountToMinor(
    calibrateForm.targetInput,
    getMinorUnits(acct.currencyCode),
  );
  if (!parsed.ok) {
    errorMessage.value = `实际余额格式错误：${parsed.message}`;
    return;
  }

  let purchaseCostMinor: number | null = null;
  if (acct.currencyCode !== "CNY" && parsed.minor > (acct.currentBalanceMinor ?? 0) && calibrateForm.costInput.trim()) {
    const cost = parseDisplayAmountToMinor(calibrateForm.costInput, getMinorUnits("CNY"));
    if (!cost.ok || cost.minor < 0) {
      errorMessage.value = "人民币成本必须为非负金额。";
      return;
    }
    purchaseCostMinor = cost.minor;
  }
  saving.value = true;
  try {
    const res = await calibrateAccountApi(acct.id, {
      targetBalanceMinor: parsed.minor,
      purchaseCostMinor,
      note: calibrateForm.note.trim() || undefined,
      commandKey: `cal-${crypto.randomUUID()}`,
    });
    calibrateModalAccount.value = null;
    notice.value =
      res.deltaMinor === 0
        ? `「${acct.name}」账面余额与实际一致，无需调整。`
        : `已校准「${acct.name}」余额（差额 ${res.deltaMinor >= 0 ? "+" : "-"}${formatMoney(Math.abs(res.deltaMinor), acct.currencyCode)}）。`;
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "校准余额失败。";
  } finally {
    saving.value = false;
  }
}

async function openAccountLedgerModal(acct: PaymentAccountItem): Promise<void> {
  errorMessage.value = null;
  ledgerModalAccount.value = acct;
  accountLedgerRows.value = [];
  loadingAccountLedger.value = true;
  try {
    accountLedgerRows.value = await listAccountLedgerApi(acct.id);
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "加载账户流水失败。";
  } finally {
    loadingAccountLedger.value = false;
  }
}

async function openForecastModal(acct: PaymentAccountItem): Promise<void> {
  errorMessage.value = null;
  forecastModalAccount.value = acct;
  forecastData.value = null;
  loadingForecast.value = true;
  try {
    forecastData.value = await getAccountForecastApi(acct.id, 30);
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "加载 30 天预测失败。";
  } finally {
    loadingForecast.value = false;
  }
}

async function handleQrFileChange(ev: Event): Promise<void> {
  const input = ev.target as HTMLInputElement;
  const files = input.files ? Array.from(input.files) : [];
  if (files.length === 0) return;

  for (const file of files) {
    if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
      errorMessage.value = "仅支持 PNG、JPEG、WebP 格式的收款二维码图片。";
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      errorMessage.value = "单张收款码图片大小不能超过 2 MB。";
      return;
    }
  }

  errorMessage.value = null;

  if (files.length === 1 && files[0]) {
    const file = files[0];
    qrForm.contentType = file.type as "image/png" | "image/jpeg" | "image/webp";
    qrForm.fileName = file.name;
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      qrForm.previewDataUrl = result;
      const idx = result.indexOf("base64,");
      qrForm.imageBase64 = idx >= 0 ? result.slice(idx + 7) : result;
    };
    reader.readAsDataURL(file);
    return;
  }

  // 多张图片自动在浏览器横向拼接为一张 PNG
  try {
    const bitmaps = await Promise.all(files.map((f) => createImageBitmap(f)));
    const targetHeight = Math.min(640, Math.max(...bitmaps.map((b) => b.height)));
    const padding = 24;
    const scaledWidths = bitmaps.map((b) =>
      Math.max(120, Math.round((b.width * targetHeight) / b.height)),
    );
    const totalWidth =
      scaledWidths.reduce((s, w) => s + w, 0) + padding * (bitmaps.length + 1);

    const canvas = document.createElement("canvas");
    canvas.width = totalWidth;
    canvas.height = targetHeight + padding * 2;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("当前浏览器不支持图片横向拼接");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    let x = padding;
    bitmaps.forEach((bmp, i) => {
      const w = scaledWidths[i] ?? bmp.width;
      ctx.drawImage(bmp, x, padding, w, targetHeight);
      bmp.close();
      x += w + padding;
    });

    const dataUrl = canvas.toDataURL("image/png");
    const idx = dataUrl.indexOf("base64,");
    qrForm.contentType = "image/png";
    qrForm.previewDataUrl = dataUrl;
    qrForm.imageBase64 = idx >= 0 ? dataUrl.slice(idx + 7) : dataUrl;
    qrForm.fileName = `已横向拼接 ${files.length} 张图片`;
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : "图片拼接失败，请重试。";
  }
}

async function handleUploadQr(): Promise<void> {
  errorMessage.value = null;
  notice.value = null;
  const label = qrForm.label.trim();
  if (!label) {
    errorMessage.value = "请填写二维码名称。";
    return;
  }
  if (!qrForm.imageBase64) {
    errorMessage.value = "请先选择要上传的收款码图片。";
    return;
  }

  saving.value = true;
  try {
    await uploadQrAssetApi({
      label,
      contentType: qrForm.contentType,
      imageBase64: qrForm.imageBase64,
    });
    showUploadQrModal.value = false;
    notice.value = `已上传收款二维码「${label}」。`;
    qrForm.label = "";
    qrForm.imageBase64 = "";
    qrForm.previewDataUrl = "";
    qrForm.fileName = "";
    if (qrFileInputRef.value) {
      qrFileInputRef.value.value = "";
    }
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "上传二维码失败。";
  } finally {
    saving.value = false;
  }
}

async function handleDeleteQr(qr: QrAssetItem): Promise<void> {
  if (!window.confirm(`确定要删除收款二维码「${qr.label}」吗？若合租群推送配置仍在引用，将无法删除。`)) {
    return;
  }
  errorMessage.value = null;
  notice.value = null;
  saving.value = true;
  try {
    await deleteQrAssetApi(qr.id);
    notice.value = `已删除收款二维码「${qr.label}」。`;
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "删除二维码失败。";
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div class="stack">
    <FloatingNotice
      :error="errorMessage"
      :notice="notice"
      @clear-error="errorMessage = null"
      @clear-notice="notice = null"
    />

    <!-- 收款二维码（置顶，列表结构统一） -->
    <section class="card stack">
      <div class="card-header">
        <div class="row-gap" style="flex-wrap: wrap">
          <h2 class="card-title">收款二维码（{{ qrAssets.length }}）</h2>
          <span class="muted small">供 Telegram 群收款通知附带</span>
        </div>
        <div class="row-gap">
          <button
            type="button"
            class="button button-small"
            :disabled="saving || props.maintenanceMode"
            @click="openUploadQrModal"
          >
            + 上传二维码
          </button>
          <button
            type="button"
            class="button button-ghost button-small"
            @click="showQrSection = !showQrSection"
          >
            {{ showQrSection ? "收起" : "展开" }}
          </button>
        </div>
      </div>

      <template v-if="showQrSection">
        <p v-if="!qrAssets.length" class="notice">
          暂未上传收款二维码，请点击右上角「+ 上传二维码」添加。
        </p>
        <div v-else class="stack">
          <div v-for="qr in qrAssets" :key="qr.id" class="list-item">
            <div class="row-gap" style="min-width: 0; flex: 1; gap: 0.7rem">
              <img
                :src="`/api/v1/qr-assets/${qr.id}/image`"
                :alt="qr.label"
                style="
                  width: 44px;
                  height: 44px;
                  object-fit: contain;
                  border-radius: 0.35rem;
                  border: 1px solid var(--border);
                  background: var(--bg);
                  flex-shrink: 0;
                "
              />
              <div style="min-width: 0; flex: 1">
                <div class="row-gap" style="flex-wrap: wrap">
                  <strong>{{ qr.label }}</strong>
                  <span class="badge badge-muted">
                    {{ qr.contentType.replace("image/", "").toUpperCase() }}
                  </span>
                </div>
                <div class="small muted">
                  {{ Math.ceil(qr.byteSize / 1024) }} KB · 上传于 {{ qr.createdAt.slice(0, 10) }}
                </div>
              </div>
            </div>

            <div class="actions-row">
              <a
                class="button button-ghost button-small"
                :href="`/api/v1/qr-assets/${qr.id}/image`"
                target="_blank"
                rel="noopener"
                style="text-decoration: none"
              >
                查看原图
              </a>
              <button
                type="button"
                class="button button-danger button-small"
                :disabled="saving || props.maintenanceMode"
                @click="handleDeleteQr(qr)"
              >
                删除
              </button>
            </div>
          </div>
        </div>
      </template>
    </section>

    <!-- 支付账户与余额列表 -->
    <section class="card stack">
      <div class="card-header">
        <div class="row-gap" style="flex-wrap: wrap">
          <h2 class="card-title">支付账户与余额（{{ visibleAccounts.length }}）</h2>
          <span class="muted small">收款与付款通用账户</span>
        </div>
        <div class="row-gap" style="flex-wrap: wrap">
          <button
            type="button"
            class="button button-small"
            :disabled="saving || props.maintenanceMode"
            @click="openCreateAccountModal"
          >
            + 新建账户
          </button>
          <label class="row-gap small muted">
            <input v-model="showInactive" type="checkbox" style="width: auto" />
            <span>显示已停用</span>
          </label>
          <button
            type="button"
            class="button button-ghost button-small"
            :disabled="loading"
            @click="loadAll"
          >
            刷新
          </button>
        </div>
      </div>

      <p v-if="!visibleAccounts.length" class="notice">
        {{ showInactive ? "暂无账户，请点击右上角「+ 新建账户」创建。" : "暂无启用中的账户。" }}
      </p>

      <div v-else class="stack list-scroll">
        <div
          v-for="acct in visibleAccounts"
          :key="acct.id"
          class="list-item"
          :class="{ inactive: !acct.isActive }"
        >
          <div style="min-width: 0; flex: 1">
            <div class="row-gap" style="flex-wrap: wrap">
              <strong>{{ acct.name }}</strong>
              <span class="badge badge-muted">{{ accountKindLabel(acct.accountKind) }}</span>
              <span class="badge badge-muted">{{ acct.currencyCode }}</span>
              <span v-if="!acct.isActive" class="badge badge-degraded">已停用</span>
              <span
                v-if="acct.balanceEnabled && acct.safetyMarginMinor > 0 && (acct.currentBalanceMinor ?? 0) <= acct.safetyMarginMinor"
                class="badge badge-degraded"
              >
                低于安全线
              </span>
            </div>
            <div class="small muted">
              <template v-if="acct.balanceEnabled">
                当前余额：<strong>{{ formatMoney(acct.currentBalanceMinor ?? 0, acct.currencyCode) }}</strong>
                <template v-if="acct.currencyCode !== 'CNY'">
                  · 人民币剩余成本：{{ acct.remainingCnyCostMinor == null ? "未知" : formatMoney(acct.remainingCnyCostMinor, "CNY") }}
                  · 加权汇率：{{ acct.weightedRateDecimal ?? "暂无准确成本" }}
                </template>
                <template v-if="acct.safetyMarginMinor > 0">
                  · 安全线：{{ formatMoney(acct.safetyMarginMinor, acct.currencyCode) }}
                </template>
              </template>
              <template v-else>
                不追踪余额（通用收付款记录账户）
              </template>
              <template v-if="acct.notes"> · {{ acct.notes }}</template>
            </div>
          </div>

          <div class="actions-row">
            <button
              v-if="acct.balanceEnabled && acct.isActive"
              type="button"
              class="button button-small"
              :disabled="saving || props.maintenanceMode"
              @click="openRechargeModal(acct)"
            >
              充值
            </button>
            <button
              v-if="acct.balanceEnabled && acct.isActive"
              type="button"
              class="button button-ghost button-small"
              :disabled="saving || props.maintenanceMode"
              @click="openCalibrateModal(acct)"
            >
              校准余额
            </button>
            <button
              v-if="acct.balanceEnabled"
              type="button"
              class="button button-ghost button-small"
              :disabled="saving"
              @click="openForecastModal(acct)"
            >
              30 天预测
            </button>
            <button
              type="button"
              class="button button-ghost button-small"
              :disabled="saving"
              @click="openAccountLedgerModal(acct)"
            >
              流水
            </button>
            <button
              type="button"
              class="button button-ghost button-small"
              :disabled="saving || props.maintenanceMode"
              @click="openEditAccountModal(acct)"
            >
              编辑
            </button>
            <button
              type="button"
              class="button button-ghost button-small"
              :disabled="saving || props.maintenanceMode"
              @click="handleToggleAccountActive(acct)"
            >
              {{ acct.isActive ? "停用" : "恢复" }}
            </button>
            <button
              type="button"
              class="button button-danger button-small"
              :disabled="saving || props.maintenanceMode"
              @click="handleDeleteAccount(acct)"
            >
              删除
            </button>
          </div>
        </div>
      </div>
    </section>

    <!-- 最近资金流水 -->
    <section class="card stack">
      <div class="card-header">
        <h2 class="card-title">最近资金流水（{{ globalLedger.length }}）</h2>
        <div class="row-gap">
          <select
            v-model="ledgerFilterAccountId"
            style="width: auto; min-width: 160px"
            @change="loadGlobalLedger"
          >
            <option value="">全部账户</option>
            <option v-for="a in accounts" :key="a.id" :value="a.id">
              {{ a.name }} ({{ a.currencyCode }})
            </option>
          </select>
        </div>
      </div>

      <p v-if="!globalLedger.length" class="notice">暂无资金流水记录。</p>
      <div v-else class="stack list-scroll">
        <div v-for="item in globalLedger" :key="item.id" class="list-item">
          <div style="min-width: 0; flex: 1">
            <div class="row-gap" style="flex-wrap: wrap">
              <span class="badge badge-muted">{{ ledgerKindLabel(item.kind) }}</span>
              <strong>{{ item.accountName ?? item.accountId }}</strong>
              <strong
                :style="{
                  color: item.signedMinor >= 0 ? 'var(--ok-text)' : 'var(--err-text)',
                }"
              >
                {{ item.signedMinor >= 0 ? "+" : "-" }}{{ formatMoney(Math.abs(item.signedMinor), item.currencyCode) }}
              </strong>
            </div>
            <div class="small muted">
              {{ item.occurredAt.slice(0, 10) }}
              <template
                v-if="
                  formatPurchaseCostHint(
                    item.signedMinor,
                    item.currencyCode,
                    item.purchaseCostMinor,
                    item.purchaseCostCurrencyCode,
                  )
                "
              >
                · {{
                  formatPurchaseCostHint(
                    item.signedMinor,
                    item.currencyCode,
                    item.purchaseCostMinor,
                    item.purchaseCostCurrencyCode,
                  )
                }}
              </template>
              <template v-if="item.note"> · {{ item.note }}</template>
            </div>
          </div>
        </div>
      </div>
    </section>

    <!-- 弹窗 0：新建账户 -->
    <div
      v-if="showCreateAccountModal"
      class="modal-backdrop"
      @click.self="showCreateAccountModal = false"
    >
      <div class="modal-dialog">
        <div class="modal-header">
          <strong>新建账户</strong>
          <button
            type="button"
            class="button button-ghost button-small"
            aria-label="关闭"
            @click="showCreateAccountModal = false"
          >
            ✕
          </button>
        </div>
        <form class="modal-body" @submit.prevent="handleCreateAccount">
          <div class="form-grid">
            <label class="field">
              <span>账户名称 *</span>
              <input
                v-model="accountForm.name"
                placeholder="例如：Maya 钱包 / Apple 土耳其 / 微信"
                required
                :disabled="props.maintenanceMode"
              />
            </label>
            <label class="field">
              <span>账户类型</span>
              <select v-model="accountForm.accountKind" :disabled="props.maintenanceMode">
                <option value="wallet">电子钱包 / 平台余额</option>
                <option value="bank_card">银行卡</option>
                <option value="gift_card">礼品卡账户</option>
                <option value="other">其他账户</option>
              </select>
            </label>
            <label class="field">
              <span>账户币种（可在「系统设置 → 基础资料」增减）</span>
              <select v-model="accountForm.currencyCode" :disabled="props.maintenanceMode">
                <option v-for="c in activeCurrencies" :key="c.code" :value="c.code">
                  {{ c.symbol }} {{ c.code }} · {{ c.name }}
                </option>
              </select>
            </label>
            <label class="checkbox-row">
              <input
                v-model="accountForm.balanceEnabled"
                type="checkbox"
                :disabled="props.maintenanceMode"
              />
              <span>启用余额追踪与充值管理</span>
            </label>

            <template v-if="accountForm.balanceEnabled">
              <label class="field">
                <span>期初余额（{{ accountForm.currencyCode }}）</span>
                <input
                  v-model="accountForm.initialBalanceInput"
                  placeholder="0 或 500"
                  :disabled="props.maintenanceMode"
                />
              </label>
              <label v-if="createIsForeignAccount" class="field">
                <span>
                  期初实付金额（{{ baseCurrency }}）{{ createNeedsInitialCost ? " *" : "" }}
                </span>
                <input
                  v-model="accountForm.initialCostCnyInput"
                  :placeholder="
                    createNeedsInitialCost
                      ? `必填：输入对应实付 ${baseCurrency} 金额`
                      : '期初余额大于 0 时填写'
                  "
                  :required="createNeedsInitialCost"
                  :disabled="props.maintenanceMode || !createNeedsInitialCost"
                />
              </label>
              <label class="field">
                <span>安全警戒余额（选填，{{ accountForm.currencyCode }}）</span>
                <input
                  v-model="accountForm.safetyMarginInput"
                  placeholder="0 或 50"
                  :disabled="props.maintenanceMode"
                />
              </label>
              <div v-if="createInitialCostPreview" class="warn-box small full-span">
                {{ createInitialCostPreview }}
              </div>
            </template>

            <label class="field full-span">
              <span>备注（选填）</span>
              <input
                v-model="accountForm.notes"
                placeholder="例如：用于土耳其区或菲律宾区订阅扣款 / 合租收款"
                :disabled="props.maintenanceMode"
              />
            </label>
          </div>

          <div class="row-gap">
            <button type="submit" class="button" :disabled="saving || props.maintenanceMode">
              创建账户
            </button>
            <button
              type="button"
              class="button button-ghost"
              @click="showCreateAccountModal = false"
            >
              取消
            </button>
          </div>
        </form>
      </div>
    </div>

    <!-- 弹窗 0B：上传收款二维码 -->
    <div
      v-if="showUploadQrModal"
      class="modal-backdrop"
      @click.self="showUploadQrModal = false"
    >
      <div class="modal-dialog">
        <div class="modal-header">
          <strong>上传收款二维码</strong>
          <button
            type="button"
            class="button button-ghost button-small"
            aria-label="关闭"
            @click="showUploadQrModal = false"
          >
            ✕
          </button>
        </div>
        <form class="modal-body" @submit.prevent="handleUploadQr">
          <label class="field">
            <span>二维码名称 *</span>
            <input
              v-model="qrForm.label"
              placeholder="例如：微信收款码 / 支付宝收款码"
              required
              :disabled="props.maintenanceMode"
            />
          </label>
          <label class="field">
            <span>选择收款码图片（支持多选，多张将自动横向拼接）*</span>
            <input
              ref="qrFileInputRef"
              type="file"
              accept="image/png,image/jpeg,image/webp"
              multiple
              :disabled="props.maintenanceMode"
              @change="handleQrFileChange"
            />
          </label>
          <div v-if="qrForm.fileName" class="small muted">{{ qrForm.fileName }}</div>
          <img
            v-if="qrForm.previewDataUrl"
            :src="qrForm.previewDataUrl"
            alt="收款码预览"
            style="max-height: 150px; width: auto; align-self: flex-start; border-radius: 6px; border: 1px solid var(--border)"
          />
          <div class="row-gap">
            <button type="submit" class="button" :disabled="saving || props.maintenanceMode">
              上传二维码
            </button>
            <button
              type="button"
              class="button button-ghost"
              @click="showUploadQrModal = false"
            >
              取消
            </button>
          </div>
        </form>
      </div>
    </div>

    <!-- 弹窗 1：充值 -->
    <div
      v-if="rechargeModalAccount"
      class="modal-backdrop"
      @click.self="rechargeModalAccount = null"
    >
      <div class="modal-dialog">
        <div class="modal-header">
          <strong>账户充值 · {{ rechargeModalAccount.name }}</strong>
          <button
            type="button"
            class="button button-ghost button-small"
            aria-label="关闭"
            @click="rechargeModalAccount = null"
          >
            ✕
          </button>
        </div>
        <form class="modal-body" @submit.prevent="handleRechargeSubmit">
          <div class="small muted">
            当前余额：{{
              formatMoney(
                rechargeModalAccount.currentBalanceMinor ?? 0,
                rechargeModalAccount.currencyCode,
              )
            }}
          </div>
          <label class="field">
            <span>充值面额（{{ rechargeModalAccount.currencyCode }}）*</span>
            <input
              v-model="rechargeForm.amountInput"
              placeholder="例如 500 或 100.5"
              required
              :disabled="props.maintenanceMode"
            />
          </label>
          <label class="field">
            <span>
              实付金额（{{ baseCurrency }}）{{
                rechargeModalAccount.currencyCode !== baseCurrency ? " *" : "（选填）"
              }}
            </span>
            <input
              v-model="rechargeForm.costCnyInput"
              :placeholder="
                rechargeModalAccount.currencyCode !== baseCurrency
                  ? `必填：输入本次充值实际花费的 ${baseCurrency} 金额`
                  : '选填：如有折扣可填写实付金额'
              "
              :required="rechargeModalAccount.currencyCode !== baseCurrency"
              :disabled="props.maintenanceMode"
            />
          </label>
          <div v-if="rechargeCostPreview" class="warn-box small">
            {{ rechargeCostPreview }}
          </div>
          <label class="field">
            <span>备注（选填）</span>
            <input
              v-model="rechargeForm.note"
              placeholder="例如：渠道购入礼品卡 / 钱包充值"
              :disabled="props.maintenanceMode"
            />
          </label>
          <div class="row-gap">
            <button type="submit" class="button" :disabled="saving || props.maintenanceMode">
              确认充值
            </button>
            <button
              type="button"
              class="button button-ghost"
              @click="rechargeModalAccount = null"
            >
              取消
            </button>
          </div>
        </form>
      </div>
    </div>

    <!-- 弹窗 2：校准余额 -->
    <div
      v-if="calibrateModalAccount"
      class="modal-backdrop"
      @click.self="calibrateModalAccount = null"
    >
      <div class="modal-dialog">
        <div class="modal-header">
          <strong>校准余额 · {{ calibrateModalAccount.name }}</strong>
          <button
            type="button"
            class="button button-ghost button-small"
            aria-label="关闭"
            @click="calibrateModalAccount = null"
          >
            ✕
          </button>
        </div>
        <form class="modal-body" @submit.prevent="handleCalibrateSubmit">
          <div class="small muted">
            当前账面余额：{{
              formatMoney(
                calibrateModalAccount.currentBalanceMinor ?? 0,
                calibrateModalAccount.currencyCode,
              )
            }}
          </div>
          <label class="field">
            <span>实际余额（{{ calibrateModalAccount.currencyCode }}）*</span>
            <input
              v-model="calibrateForm.targetInput"
              required
              :disabled="props.maintenanceMode"
            />
          </label>
          <label v-if="calibrateModalAccount.currencyCode !== 'CNY'" class="field">
            <span>调增余额的人民币成本（0 为无成本赠送，留空为未知）</span>
            <input v-model="calibrateForm.costInput" :disabled="props.maintenanceMode" />
          </label>
          <label class="field">
            <span>校准说明</span>
            <input
              v-model="calibrateForm.note"
              placeholder="人工核对校准"
              :disabled="props.maintenanceMode"
            />
          </label>
          <div class="row-gap">
            <button type="submit" class="button" :disabled="saving || props.maintenanceMode">
              确认校准
            </button>
            <button
              type="button"
              class="button button-ghost"
              @click="calibrateModalAccount = null"
            >
              取消
            </button>
          </div>
        </form>
      </div>
    </div>

    <!-- 弹窗 3：编辑账户 -->
    <div
      v-if="editingAccount"
      class="modal-backdrop"
      @click.self="editingAccount = null"
    >
      <div class="modal-dialog">
        <div class="modal-header">
          <strong>编辑账户 · {{ editingAccount.name }}</strong>
          <button
            type="button"
            class="button button-ghost button-small"
            aria-label="关闭"
            @click="editingAccount = null"
          >
            ✕
          </button>
        </div>
        <form class="modal-body" @submit.prevent="handleSaveEditAccount">
          <label class="field">
            <span>账户名称 *</span>
            <input
              v-model="editAccountForm.name"
              required
              :disabled="props.maintenanceMode"
            />
          </label>
          <label class="field">
            <span>账户类型</span>
            <select v-model="editAccountForm.accountKind" :disabled="props.maintenanceMode">
              <option value="wallet">电子钱包 / 平台余额</option>
              <option value="bank_card">银行卡</option>
              <option value="gift_card">礼品卡账户</option>
              <option value="other">其他账户</option>
            </select>
          </label>
          <div class="field">
            <span>账户币种（创建后不可更改）</span>
            <div class="field-static">{{ editingAccount.currencyCode }}</div>
          </div>
          <label class="checkbox-row" style="padding-top: 0">
            <input
              v-model="editAccountForm.balanceEnabled"
              type="checkbox"
              :disabled="props.maintenanceMode"
            />
            <span>启用余额追踪与充值管理</span>
          </label>
          <label v-if="editAccountForm.balanceEnabled" class="field">
            <span>安全警戒余额（{{ editingAccount.currencyCode }}）</span>
            <input
              v-model="editAccountForm.safetyMarginInput"
              :disabled="props.maintenanceMode"
            />
          </label>
          <template v-if="editCanEditInitialCost">
            <label class="field">
              <span>
                期初实付金额（{{ baseCurrency }} · 对应期初
                {{
                  formatMoney(
                    editingAccount.initialBalanceMinor ?? 0,
                    editingAccount.currencyCode,
                  )
                }}）
              </span>
              <input
                v-model="editAccountForm.initialCostCnyInput"
                :placeholder="`输入期初余额对应的实付 ${baseCurrency} 金额`"
                :disabled="props.maintenanceMode"
              />
            </label>
            <div v-if="editInitialCostPreview" class="warn-box small">
              {{ editInitialCostPreview }}
            </div>
          </template>
          <label class="field">
            <span>备注</span>
            <input v-model="editAccountForm.notes" :disabled="props.maintenanceMode" />
          </label>
          <div class="row-gap">
            <button type="submit" class="button" :disabled="saving || props.maintenanceMode">
              保存修改
            </button>
            <button
              type="button"
              class="button button-ghost"
              @click="editingAccount = null"
            >
              取消
            </button>
          </div>
        </form>
      </div>
    </div>

    <!-- 弹窗 4：单账户流水 -->
    <div
      v-if="ledgerModalAccount"
      class="modal-backdrop"
      @click.self="ledgerModalAccount = null"
    >
      <div class="modal-dialog">
        <div class="modal-header">
          <strong>账户流水 · {{ ledgerModalAccount.name }}</strong>
          <button
            type="button"
            class="button button-ghost button-small"
            aria-label="关闭"
            @click="ledgerModalAccount = null"
          >
            ✕
          </button>
        </div>
        <div class="modal-body">
          <p v-if="loadingAccountLedger" class="notice">正在加载流水...</p>
          <p v-else-if="!accountLedgerRows.length" class="notice">该账户暂无流水记录。</p>
          <div v-else class="stack">
            <div v-for="row in accountLedgerRows" :key="row.id" class="list-item">
              <div style="min-width: 0; flex: 1">
                <div class="row-gap">
                  <span class="badge badge-muted">{{ ledgerKindLabel(row.kind) }}</span>
                  <strong
                    :style="{
                      color: row.signedMinor >= 0 ? 'var(--ok-text)' : 'var(--err-text)',
                    }"
                  >
                    {{ row.signedMinor >= 0 ? "+" : "-" }}{{ formatMoney(Math.abs(row.signedMinor), row.currencyCode) }}
                  </strong>
                </div>
                <div class="small muted">
                  {{ row.occurredAt.slice(0, 10) }}
                  <template
                    v-if="
                      formatPurchaseCostHint(
                        row.signedMinor,
                        row.currencyCode,
                        row.purchaseCostMinor,
                        row.purchaseCostCurrencyCode,
                      )
                    "
                  >
                    · {{
                      formatPurchaseCostHint(
                        row.signedMinor,
                        row.currencyCode,
                        row.purchaseCostMinor,
                        row.purchaseCostCurrencyCode,
                      )
                    }}
                  </template>
                  <template v-if="row.note"> · {{ row.note }}</template>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 弹窗 5：未来 30 天预测 -->
    <div
      v-if="forecastModalAccount"
      class="modal-backdrop"
      @click.self="forecastModalAccount = null"
    >
      <div class="modal-dialog">
        <div class="modal-header">
          <strong>未来 30 天余额预测 · {{ forecastModalAccount.name }}</strong>
          <button
            type="button"
            class="button button-ghost button-small"
            aria-label="关闭"
            @click="forecastModalAccount = null"
          >
            ✕
          </button>
        </div>
        <div class="modal-body">
          <p v-if="loadingForecast" class="notice">正在计算预测数据...</p>
          <template v-else-if="forecastData">
            <div class="small">
              当前余额：<strong>{{ formatMoney(forecastData.currentBalanceMinor ?? 0, forecastData.currencyCode) }}</strong>
              · 安全警戒线：{{ formatMoney(forecastData.safetyMarginMinor, forecastData.currencyCode) }}
              · 未来 {{ forecastData.windowDays }} 天预计支出：
              <strong>{{ formatMoney(forecastData.totalProjectedOutflowMinor, forecastData.currencyCode) }}</strong>
            </div>
            <div v-if="forecastData.firstShortfallDate" class="error-box small">
              预计将在 {{ forecastData.firstShortfallDate }} 跌破安全线，缺口
              {{ formatMoney(forecastData.firstGapMinor, forecastData.currencyCode) }}；
              建议提前充值 {{ formatMoney(forecastData.suggestedTopUpMinor, forecastData.currencyCode) }}。
            </div>
            <div v-else class="ok-box small">
              未来 {{ forecastData.windowDays }} 天预计余额充足，不会跌破安全线。
            </div>

            <div v-if="forecastData.unassignedPayableCount > 0" class="warn-box small">
              注意：尚有 {{ forecastData.unassignedPayableCount }} 笔应付账单/订阅未绑定付款账户，未计入本账户支出预测。
            </div>

            <div class="stack" style="max-height: 260px; overflow-y: auto">
              <div
                v-for="pt in forecastData.dailyPoints.filter((d) => d.dayOutflowMinor > 0)"
                :key="pt.date"
                class="list-item"
              >
                <div>
                  <strong>{{ pt.date }}</strong>
                  <div class="small muted">
                    当日预计扣款 {{ formatMoney(pt.dayOutflowMinor, forecastData.currencyCode) }}
                    <template v-if="pt.items.length">
                      · {{ pt.items.map((x) => x.title).join("、") }}
                    </template>
                  </div>
                </div>
                <strong
                  :style="{
                    color: pt.isShortfall ? 'var(--err-text)' : 'inherit',
                  }"
                >
                  余 {{ formatMoney(pt.projectedBalanceAfterMinor, forecastData.currencyCode) }}
                </strong>
              </div>
              <p
                v-if="!forecastData.dailyPoints.some((d) => d.dayOutflowMinor > 0)"
                class="notice"
              >
                未来 {{ forecastData.windowDays }} 天该账户名下暂无预计自动扣款或到期账单。
              </p>
            </div>
          </template>
        </div>
      </div>
    </div>
  </div>
</template>
