<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { LOCAL_ICON_KEYS } from "../../domain/system/referenceSeed";
import type {
  AuditEventItem,
  BackupModuleStatusData,
  BackupRecordItem,
  CsvImportPreviewResult,
  CsvImportPreviewRow,
  CurrencyItem,
  LocalIconKey,
  OpsStatusData,
  ReferenceDataBundle,
  RestorePreviewResult,
  SessionStatusData,
  SystemPreferences,
} from "../../shared/api";
import {
  ApiClientError,
  createCategoryItem,
  createCurrencyItem,
  createPlatformItem,
  createRegionItem,
  deleteCurrencyItem,
  deleteExchangeRateItem,
  getCsrfToken,
  getOpsStatus,
  getReferenceData,
  getSettings,
  patchSettings,
  restoreSettingsDefaults,
  seedReferenceDefaults,
  submitPasswordChange,
  submitRevokeAllSessions,
  toggleMaintenanceMode,
  updateCategoryItem,
  updateCurrencyItem,
  updatePlatformItem,
  updateRegionItem,
  upsertExchangeRateItem,
} from "../api/client";
import {
  commitSubscriptionsCsvApi,
  getSanitizedDiagnosticsSummaryApi,
  listAuditEventsApi,
  previewSubscriptionsCsvApi,
  runShortTermCleanupApi,
} from "../api/s05";
import {
  commitRestoreApi,
  getBackupStatusApi,
  previewRestoreApi,
  sendBackupToTelegramApi,
  updateBackupScheduleApi,
} from "../api/s06";
import FloatingNotice from "../components/FloatingNotice.vue";
import LocalIcon from "../components/LocalIcon.vue";

const props = defineProps<{
  maintenanceMode: boolean;
}>();

const emit = defineEmits<{
  themeChanged: [theme: SystemPreferences["theme"]];
  maintenanceChanged: [enabled: boolean];
  sessionUpdated: [session: SessionStatusData];
  loggedOut: [];
}>();

type SettingsTab = "general" | "reference" | "rates" | "data" | "security";
const activeTab = ref<SettingsTab>("general");
const loading = ref(false);
const saving = ref(false);
const notice = ref<string | null>(null);
const errorMessage = ref<string | null>(null);

const prefs = ref<SystemPreferences | null>(null);
const refData = ref<ReferenceDataBundle | null>(null);
const opsStatus = ref<OpsStatusData | null>(null);

const prefForm = reactive({
  timezone: "Asia/Shanghai",
  baseCurrency: "CNY",
  theme: "system" as SystemPreferences["theme"],
  dateFormat: "YYYY-MM-DD" as SystemPreferences["dateFormat"],
  sessionTtlDays: 7,
  defaultLeadDays: 7,
  defaultDueOffsetDays: 0,
  defaultTrustMode: "trust" as SystemPreferences["defaultTrustMode"],
  defaultRenewalRemindDays: 7,
  defaultLowBalanceRemindDays: 7,
  defaultDailyNotifyTime: "09:00",
  defaultForecastDays: 30,
});

const restorePassword = ref("");

// 基础资料新增 / 编辑弹窗状态
const showAddPlatformModal = ref(false);
const showAddCategoryModal = ref(false);
const showAddCurrencyModal = ref(false);
const showAddRegionModal = ref(false);
const showAddRateModal = ref(false);

const newCategory = reactive({ name: "", iconKey: "package" as LocalIconKey, sortOrder: 200 });
const newPlatform = reactive({ name: "", categoryId: "", iconKey: "", sortOrder: 200 });
const newCurrency = reactive({ code: "", name: "", symbol: "", minorUnits: 2, sortOrder: 200 });
const editingCurrency = ref<CurrencyItem | null>(null);
const editCurrencyForm = reactive({ name: "", symbol: "", sortOrder: 200 });
const newRegion = reactive({ code: "", name: "", sortOrder: 200 });
const newRate = reactive({ fromCurrency: "USD", toCurrency: "CNY", rateDecimal: "", note: "" });

const pwdForm = reactive({ currentPassword: "", newPassword: "", confirmPassword: "" });
const securityActionPassword = ref("");

const activeCurrencies = computed(() =>
  (refData.value?.currencies ?? []).filter((c) => c.isActive),
);

const currencyMap = computed(() => {
  const map = new Map<string, CurrencyItem>();
  for (const c of refData.value?.currencies ?? []) {
    map.set(c.code, c);
  }
  return map;
});

const ICON_LABELS: Record<LocalIconKey, string> = {
  film: "影音娱乐",
  music: "音乐服务",
  bot: "AI 工具",
  briefcase: "办公效率",
  cloud: "云存储",
  globe: "网络服务",
  link: "域名与网站",
  "key-round": "软件授权",
  "gamepad-2": "游戏服务",
  package: "默认分类",
};

const TABLE_COUNT_LABELS: Record<string, string> = {
  subscriptions: "订阅计划",
  cars: "合租车",
  members: "全局成员",
  car_memberships: "合租关系",
  memberships: "合租关系",
  bills: "账单",
  bill_batches: "合租账单批次",
  bill_adjustments: "账单调整",
  settlements: "收付款记录",
  cash_allocations: "资金分配",
  payment_accounts: "支付账户",
  payment_channels: "支付渠道",
  account_ledger: "账户流水",
  qr_assets: "收款二维码",
  exchange_rates: "参考汇率",
  telegram_targets: "通知群组",
  platforms: "平台档案",
  categories: "订阅分类",
  currencies: "币种清单",
  regions: "订阅地区",
};

function iconLabel(key: LocalIconKey): string {
  return ICON_LABELS[key] ?? "默认图标";
}

function formatCurrencyOption(c: CurrencyItem): string {
  return `${c.symbol} ${c.code} · ${c.name}`;
}

function formatCurrencyDisplay(code: string): string {
  const item = currencyMap.value.get(code);
  return item ? `${item.symbol} ${item.code}` : code;
}

function formatLocalDateTime(iso: string | null | undefined): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function csvRowStatusLabel(status: CsvImportPreviewRow["status"]): string {
  switch (status) {
    case "valid":
      return "有效";
    case "duplicate":
      return "重复跳过";
    case "error":
      return "校验错误";
  }
}

function auditActorLabel(actor: AuditEventItem["actor"]): string {
  return actor === "owner" ? "管理员" : "系统";
}

function restoreStateLabel(state: BackupModuleStatusData["restoreState"]): string {
  switch (state) {
    case "normal":
      return "正常";
    case "restoring":
      return "恢复进行中";
    case "failed":
      return "恢复异常";
  }
}

function restoreStateBadgeClass(state: BackupModuleStatusData["restoreState"]): string {
  switch (state) {
    case "normal":
      return "badge badge-ok";
    case "restoring":
      return "badge badge-degraded";
    case "failed":
      return "badge badge-err";
  }
}

function backupKindLabel(kind: BackupRecordItem["backupKind"]): string {
  switch (kind) {
    case "manual_download":
      return "手动导出";
    case "auto_telegram_dm":
      return "私聊自动备份";
    case "pre_restore_checkpoint":
      return "恢复前保护点";
  }
}

function backupDeliveryLabel(status: BackupRecordItem["deliveryStatus"]): string {
  switch (status) {
    case "downloaded":
      return "已下载";
    case "sent":
      return "已发私聊";
    case "failed":
      return "发送失败";
    case "local_only":
      return "仅本地记录";
  }
}

function backupFrequencyLabel(freq: "weekly" | "daily"): string {
  return freq === "daily" ? "每日" : "每周";
}

function restoreCountEntries(counts: Record<string, number>): Array<{ label: string; count: number }> {
  return Object.entries(counts)
    .filter(([, count]) => count > 0)
    .map(([key, count]) => ({
      label: TABLE_COUNT_LABELS[key] ?? key,
      count,
    }));
}

function syncPrefForm(data: SystemPreferences): void {
  prefs.value = data;
  prefForm.timezone = data.timezone;
  prefForm.baseCurrency = data.baseCurrency;
  prefForm.theme = data.theme;
  prefForm.dateFormat = data.dateFormat;
  prefForm.sessionTtlDays = data.sessionTtlDays;
  prefForm.defaultLeadDays = data.defaultLeadDays;
  prefForm.defaultDueOffsetDays = data.defaultDueOffsetDays;
  prefForm.defaultTrustMode = data.defaultTrustMode;
  prefForm.defaultRenewalRemindDays = data.defaultRenewalRemindDays;
  prefForm.defaultLowBalanceRemindDays = data.defaultLowBalanceRemindDays;
  prefForm.defaultDailyNotifyTime = data.defaultDailyNotifyTime;
  prefForm.defaultForecastDays = data.defaultForecastDays;
  emit("themeChanged", data.theme);
}

async function loadAll(): Promise<void> {
  loading.value = true;
  errorMessage.value = null;
  try {
    const [p, r, o] = await Promise.all([
      getSettings(),
      getReferenceData(),
      getOpsStatus(),
    ]);
    syncPrefForm(p);
    refData.value = r;
    opsStatus.value = o;
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "加载系统设置失败。";
  } finally {
    loading.value = false;
  }
}

async function runAction(
  fn: () => Promise<string | void>,
  fallbackOkMsg: string,
): Promise<void> {
  errorMessage.value = null;
  notice.value = null;
  saving.value = true;
  try {
    const customMsg = await fn();
    notice.value = typeof customMsg === "string" && customMsg.length > 0 ? customMsg : fallbackOkMsg;
  } catch (err) {
    errorMessage.value =
      err instanceof ApiClientError || err instanceof Error ? err.message : "操作失败，请重试。";
  } finally {
    saving.value = false;
  }
}

async function savePreferences(): Promise<void> {
  if (!prefs.value) return;
  const expectedVersion = prefs.value.version;
  await runAction(async () => {
    const updated = await patchSettings({
      expectedVersion,
      timezone: prefForm.timezone,
      baseCurrency: prefForm.baseCurrency,
      theme: prefForm.theme,
      dateFormat: prefForm.dateFormat,
      sessionTtlDays: prefForm.sessionTtlDays,
      defaultLeadDays: prefForm.defaultLeadDays,
      defaultDueOffsetDays: prefForm.defaultDueOffsetDays,
      defaultTrustMode: prefForm.defaultTrustMode,
      defaultRenewalRemindDays: prefForm.defaultRenewalRemindDays,
      defaultLowBalanceRemindDays: prefForm.defaultLowBalanceRemindDays,
      defaultDailyNotifyTime: prefForm.defaultDailyNotifyTime,
      defaultForecastDays: prefForm.defaultForecastDays,
    });
    syncPrefForm(updated);
  }, "系统设置与默认规则已保存。");
}

async function handleRestoreDefaults(): Promise<void> {
  await runAction(async () => {
    const updated = await restoreSettingsDefaults(restorePassword.value);
    restorePassword.value = "";
    syncPrefForm(updated);
  }, "已恢复业务默认设置（历史账单、余额与安全凭据未受影响）。");
}

async function handleSeedDefaults(): Promise<void> {
  await runAction(async () => {
    const res = await seedReferenceDefaults();
    refData.value = res.bundle;
  }, "已完成默认基础资料补缺（未覆盖任何已修改条目）。");
}

async function handleAddCategory(): Promise<void> {
  await runAction(async () => {
    refData.value = await createCategoryItem({
      name: newCategory.name.trim(),
      iconKey: newCategory.iconKey,
      sortOrder: newCategory.sortOrder,
    });
    newCategory.name = "";
    showAddCategoryModal.value = false;
  }, "订阅分类已新增。");
}

async function handleToggleCategory(id: string, currentActive: boolean): Promise<void> {
  await runAction(async () => {
    refData.value = await updateCategoryItem(id, { isActive: !currentActive });
  }, currentActive ? "分类已停用。" : "分类已启用。");
}

async function handleAddPlatform(): Promise<void> {
  await runAction(async () => {
    refData.value = await createPlatformItem({
      name: newPlatform.name.trim(),
      categoryId: newPlatform.categoryId || null,
      iconKey: newPlatform.iconKey || null,
      sortOrder: newPlatform.sortOrder,
    });
    newPlatform.name = "";
    newPlatform.categoryId = "";
    showAddPlatformModal.value = false;
  }, "平台档案已新增。");
}

async function handleTogglePlatform(id: string, currentActive: boolean): Promise<void> {
  await runAction(async () => {
    refData.value = await updatePlatformItem(id, { isActive: !currentActive });
  }, currentActive ? "平台已停用。" : "平台已启用。");
}

async function handleAddCurrency(): Promise<void> {
  await runAction(async () => {
    refData.value = await createCurrencyItem({
      code: newCurrency.code.trim().toUpperCase(),
      name: newCurrency.name.trim(),
      symbol: newCurrency.symbol.trim(),
      minorUnits: newCurrency.minorUnits,
      sortOrder: newCurrency.sortOrder,
    });
    newCurrency.code = "";
    newCurrency.name = "";
    newCurrency.symbol = "";
    newCurrency.minorUnits = 2;
    showAddCurrencyModal.value = false;
  }, "币种已新增。");
}

async function handleToggleCurrency(code: string, currentActive: boolean): Promise<void> {
  await runAction(async () => {
    refData.value = await updateCurrencyItem(code, { isActive: !currentActive });
  }, currentActive ? "币种已停用。" : "币种已启用。");
}

function openEditCurrency(cur: CurrencyItem): void {
  errorMessage.value = null;
  notice.value = null;
  editingCurrency.value = cur;
  editCurrencyForm.name = cur.name;
  editCurrencyForm.symbol = cur.symbol;
  editCurrencyForm.sortOrder = cur.sortOrder;
}

async function handleSaveCurrencyEdit(): Promise<void> {
  const cur = editingCurrency.value;
  if (!cur) return;
  await runAction(async () => {
    refData.value = await updateCurrencyItem(cur.code, {
      name: editCurrencyForm.name.trim(),
      symbol: editCurrencyForm.symbol.trim(),
      sortOrder: editCurrencyForm.sortOrder,
    });
    editingCurrency.value = null;
  }, `币种 ${cur.code} 已更新。`);
}

async function handleDeleteCurrency(cur: CurrencyItem): Promise<void> {
  if (!window.confirm(`确定删除币种「${cur.code} · ${cur.name}」吗？已被历史数据或账户引用的币种无法删除。`)) {
    return;
  }
  await runAction(async () => {
    refData.value = await deleteCurrencyItem(cur.code);
    if (editingCurrency.value?.code === cur.code) {
      editingCurrency.value = null;
    }
  }, `币种 ${cur.code} 已删除。`);
}

async function handleAddRegion(): Promise<void> {
  await runAction(async () => {
    refData.value = await createRegionItem({
      code: newRegion.code.trim().toUpperCase(),
      name: newRegion.name.trim(),
      sortOrder: newRegion.sortOrder,
    });
    newRegion.code = "";
    newRegion.name = "";
    showAddRegionModal.value = false;
  }, "订阅地区已新增。");
}

async function handleToggleRegion(id: string, currentActive: boolean): Promise<void> {
  await runAction(async () => {
    refData.value = await updateRegionItem(id, { isActive: !currentActive });
  }, currentActive ? "地区已停用。" : "地区已启用。");
}

async function handleUpsertRate(): Promise<void> {
  await runAction(async () => {
    refData.value = await upsertExchangeRateItem({
      fromCurrency: newRate.fromCurrency,
      toCurrency: newRate.toCurrency,
      rateDecimal: newRate.rateDecimal.trim(),
      note: newRate.note.trim(),
    });
    newRate.rateDecimal = "";
    newRate.note = "";
    showAddRateModal.value = false;
  }, "参考汇率已保存（仅作当前参考折算，不重算历史记录）。");
}

async function handleDeleteRate(id: string): Promise<void> {
  if (!window.confirm("确定删除这条参考汇率吗？")) return;
  await runAction(async () => {
    refData.value = await deleteExchangeRateItem(id);
  }, "参考汇率已删除。");
}

async function handleChangePassword(): Promise<void> {
  if (pwdForm.newPassword !== pwdForm.confirmPassword) {
    errorMessage.value = "两次输入的新密码不一致。";
    return;
  }
  await runAction(async () => {
    const nextSession = await submitPasswordChange(
      pwdForm.currentPassword,
      pwdForm.newPassword,
    );
    pwdForm.currentPassword = "";
    pwdForm.newPassword = "";
    pwdForm.confirmPassword = "";
    emit("sessionUpdated", nextSession);
  }, "管理员密码已更新，旧会话已全部撤销。");
}

async function handleRevokeAllSessions(): Promise<void> {
  await runAction(async () => {
    await submitRevokeAllSessions(securityActionPassword.value);
    securityActionPassword.value = "";
    emit("loggedOut");
  }, "已清除全部会话。");
}

async function handleToggleMaintenance(): Promise<void> {
  await runAction(async () => {
    const res = await toggleMaintenanceMode(
      !props.maintenanceMode,
      securityActionPassword.value,
    );
    securityActionPassword.value = "";
    emit("maintenanceChanged", res.maintenanceMode);
    opsStatus.value = await getOpsStatus();
    return res.maintenanceMode ? "已开启只读维护模式。" : "已退出只读维护模式。";
  }, "维护模式已更新。");
}

const csvImportText = ref("");
const csvFileName = ref("import.csv");
const csvPreview = ref<CsvImportPreviewResult | null>(null);
const auditEvents = ref<AuditEventItem[]>([]);
const auditActionFilter = ref("");

async function handleCsvFileSelect(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  csvFileName.value = file.name;
  csvImportText.value = await file.text();
  csvPreview.value = null;
}

async function handlePreviewCsv(): Promise<void> {
  await runAction(async () => {
    csvPreview.value = await previewSubscriptionsCsvApi(csvImportText.value);
  }, "已完成 CSV 逐行校验与重复检查。");
}

async function handleCommitCsv(): Promise<void> {
  await runAction(async () => {
    const res = await commitSubscriptionsCsvApi({
      csvText: csvImportText.value,
      fileName: csvFileName.value,
      idempotencyKey: `csv_${crypto.randomUUID()}`,
    });
    csvPreview.value = null;
    csvImportText.value = "";
    return `导入完成：新增 ${res.createdCount} 条，重复跳过 ${res.skippedCount} 条，错误 ${res.errorCount} 条。`;
  }, "订阅 CSV 已导入。");
}

async function handleDownloadDiagnostics(): Promise<void> {
  await runAction(async () => {
    const summary = await getSanitizedDiagnosticsSummaryApi();
    const blob = new Blob([JSON.stringify(summary, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "nexsub-diagnostics-sanitized.json";
    a.click();
    URL.revokeObjectURL(url);
  }, "已导出脱敏诊断摘要。");
}

async function handleShortTermCleanup(): Promise<void> {
  await runAction(async () => {
    const res = await runShortTermCleanupApi();
    return `清理完成：过期会话 ${res.deletedSessions} 条，30 天前任务记录 ${res.deletedJobRuns} 条（长期审计与防重记录已保留）。`;
  }, "短期日志清理完成。");
}

async function loadAuditEvents(silent = false): Promise<void> {
  if (silent) {
    try {
      auditEvents.value = await listAuditEventsApi({
        action: auditActionFilter.value.trim() || undefined,
        limit: 50,
      });
    } catch {
      // ignore silent load error
    }
    return;
  }
  await runAction(async () => {
    auditEvents.value = await listAuditEventsApi({
      action: auditActionFilter.value.trim() || undefined,
      limit: 50,
    });
  }, "审计记录已刷新。");
}

const backupStatus = ref<BackupModuleStatusData | null>(null);
const backupPassphrase = ref("");
const restoreFileBase64 = ref("");
const restorePreview = ref<RestorePreviewResult | null>(null);
const restoreConfirmChecked = ref(false);
const restoreConfirmPassword = ref("");

async function loadBackupStatus(silent = false): Promise<void> {
  if (silent) {
    try {
      backupStatus.value = await getBackupStatusApi();
    } catch {
      // ignore silent load error
    }
    return;
  }
  await runAction(async () => {
    backupStatus.value = await getBackupStatusApi();
  }, "备份与恢复状态已刷新。");
}

async function handleExportEncryptedBackup(): Promise<void> {
  await runAction(async () => {
    const csrf = getCsrfToken();
    const resp = await fetch("/api/v1/backups/export", {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        ...(csrf ? { "X-CSRF-Token": csrf } : {}),
      },
      body: JSON.stringify(
        backupPassphrase.value.trim() ? { keyPassphrase: backupPassphrase.value.trim() } : {},
      ),
    });
    if (!resp.ok) {
      const errJson = (await resp.json()) as { error?: { message?: string } };
      throw new Error(errJson.error?.message ?? `备份导出失败 (${resp.status})`);
    }
    const blob = await resp.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "nexsub-backup.nxbk";
    a.click();
    URL.revokeObjectURL(url);
    backupStatus.value = await getBackupStatusApi();
  }, "全量加密备份包 (.nxbk) 已生成并下载。");
}

async function handleToggleAutoBackup(): Promise<void> {
  if (!backupStatus.value) return;
  const nextEnabled = !backupStatus.value.schedule.autoBackupEnabled;
  await runAction(async () => {
    await updateBackupScheduleApi({
      autoBackupEnabled: nextEnabled,
      frequency: backupStatus.value?.schedule.frequency ?? "weekly",
    });
    backupStatus.value = await getBackupStatusApi();
    return nextEnabled ? "已开启自动私聊加密备份。" : "已关闭自动私聊加密备份。";
  }, "自动加密备份设置已更新。");
}

async function handleChangeBackupFrequency(freq: "weekly" | "daily"): Promise<void> {
  if (!backupStatus.value) return;
  await runAction(async () => {
    await updateBackupScheduleApi({
      autoBackupEnabled: backupStatus.value?.schedule.autoBackupEnabled ?? false,
      frequency: freq,
    });
    backupStatus.value = await getBackupStatusApi();
  }, `自动备份频率已调整为${backupFrequencyLabel(freq)}。`);
}

async function handleSendBackupDm(): Promise<void> {
  await runAction(async () => {
    await sendBackupToTelegramApi(backupPassphrase.value.trim() || undefined);
    backupStatus.value = await getBackupStatusApi();
  }, "已发送全量加密备份至管理员 Telegram 私聊。");
}

async function handleRestoreFileSelect(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  const buf = new Uint8Array(await file.arrayBuffer());
  let bin = "";
  for (let i = 0; i < buf.length; i += 1) {
    bin += String.fromCharCode(buf[i] ?? 0);
  }
  restoreFileBase64.value = btoa(bin);
  restorePreview.value = null;
}

async function handlePreviewRestore(): Promise<void> {
  await runAction(async () => {
    restorePreview.value = await previewRestoreApi({
      backupBase64: restoreFileBase64.value,
      keyPassphrase: backupPassphrase.value.trim() || undefined,
    });
  }, "备份包校验通过，请核对统计数据后决定是否执行替换恢复。");
}

async function handleCommitRestore(): Promise<void> {
  await runAction(async () => {
    const res = await commitRestoreApi({
      backupBase64: restoreFileBase64.value,
      keyPassphrase: backupPassphrase.value.trim() || undefined,
      currentPassword: restoreConfirmPassword.value,
      confirmed: restoreConfirmChecked.value,
    });
    restoreConfirmPassword.value = "";
    restoreConfirmChecked.value = false;
    restorePreview.value = null;
    restoreFileBase64.value = "";
    emit("maintenanceChanged", res.maintenanceMode);
    backupStatus.value = await getBackupStatusApi();
    opsStatus.value = await getOpsStatus();
    return `恢复完成：新运行代次 #${res.newEpoch}，已自动锁定只读维护态，核对无误后请手动解除。`;
  }, "替换式恢复已完成。");
}

function closeAllModals(): void {
  editingCurrency.value = null;
  showAddPlatformModal.value = false;
  showAddCategoryModal.value = false;
  showAddCurrencyModal.value = false;
  showAddRegionModal.value = false;
  showAddRateModal.value = false;
}

function handleEscKey(e: KeyboardEvent): void {
  if (e.key === "Escape") {
    closeAllModals();
  }
}

watch(activeTab, (tab) => {
  if (tab === "data" && !backupStatus.value) {
    void loadBackupStatus(true);
  }
  if (tab === "security" && auditEvents.value.length === 0) {
    void loadAuditEvents(true);
  }
});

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

    <div class="tabs" role="tablist">
      <button
        type="button"
        class="tab"
        :class="{ 'tab-active': activeTab === 'general' }"
        @click="activeTab = 'general'"
      >
        一般与默认规则
      </button>
      <button
        type="button"
        class="tab"
        :class="{ 'tab-active': activeTab === 'reference' }"
        @click="activeTab = 'reference'"
      >
        基础资料
      </button>
      <button
        type="button"
        class="tab"
        :class="{ 'tab-active': activeTab === 'rates' }"
        @click="activeTab = 'rates'"
      >
        参考汇率
      </button>
      <button
        type="button"
        class="tab"
        :class="{ 'tab-active': activeTab === 'data' }"
        @click="activeTab = 'data'"
      >
        导入导出与备份
      </button>
      <button
        type="button"
        class="tab"
        :class="{ 'tab-active': activeTab === 'security' }"
        @click="activeTab = 'security'"
      >
        安全与审计
      </button>
    </div>

    <div v-if="loading && !prefs" class="card stack">
      <span class="skeleton-line" style="width: 35%; height: 1.1rem" />
      <div class="form-grid">
        <span v-for="n in 6" :key="n" class="skeleton-line" style="height: 2.1rem" />
      </div>
    </div>

    <!-- Tab 1: 一般与默认规则 -->
    <section v-if="activeTab === 'general' && prefs" class="card stack">
      <div class="card-header">
        <div>
          <h2 class="card-title">一般设置与全局业务默认值</h2>
          <p class="subtitle">新建订阅与合租车默认继承以下规则；修改后仅影响未来新建或未出账期。</p>
        </div>
        <span class="badge badge-muted">配置 v{{ prefs.version }}</span>
      </div>

      <form class="stack" @submit.prevent="savePreferences">
        <div class="form-section">
          <h3 class="form-section-title">显示与区域</h3>
          <div class="form-grid">
            <label class="field">
              <span>界面语言</span>
              <input value="简体中文" disabled />
            </label>
            <label class="field">
              <span>默认时区</span>
              <input v-model="prefForm.timezone" :disabled="props.maintenanceMode" required />
            </label>
            <label class="field">
              <span>系统本位币</span>
              <select v-model="prefForm.baseCurrency" :disabled="props.maintenanceMode">
                <option v-for="c in activeCurrencies" :key="c.code" :value="c.code">
                  {{ formatCurrencyOption(c) }}
                </option>
              </select>
            </label>
            <label class="field">
              <span>界面配色</span>
              <select v-model="prefForm.theme" :disabled="props.maintenanceMode">
                <option value="system">跟随系统</option>
                <option value="light">浅色模式</option>
                <option value="dark">深色模式</option>
              </select>
            </label>
            <label class="field">
              <span>日期格式</span>
              <select v-model="prefForm.dateFormat" :disabled="props.maintenanceMode">
                <option value="YYYY-MM-DD">YYYY-MM-DD</option>
                <option value="YYYY/MM/DD">YYYY/MM/DD</option>
                <option value="MM-DD">MM-DD</option>
              </select>
            </label>
            <label class="field">
              <span>登录会话有效期（天）</span>
              <input
                v-model.number="prefForm.sessionTtlDays"
                type="number"
                min="1"
                max="90"
                :disabled="props.maintenanceMode"
              />
            </label>
          </div>
        </div>

        <div class="form-section">
          <h3 class="form-section-title">账单与合租默认</h3>
          <div class="form-grid">
            <label class="field">
              <span>默认提前出账天数</span>
              <input
                v-model.number="prefForm.defaultLeadDays"
                type="number"
                min="0"
                max="90"
                :disabled="props.maintenanceMode"
              />
            </label>
            <label class="field">
              <span>默认提前截止天数</span>
              <input
                v-model.number="prefForm.defaultDueOffsetDays"
                type="number"
                min="0"
                max="90"
                :disabled="props.maintenanceMode"
              />
            </label>
            <label class="field">
              <span>默认合租确认模式</span>
              <select v-model="prefForm.defaultTrustMode" :disabled="props.maintenanceMode">
                <option value="trust">自助确认（免审核）</option>
                <option value="review">先报后审（需审核）</option>
              </select>
            </label>
          </div>
        </div>

        <div class="form-section">
          <h3 class="form-section-title">提醒与预测默认</h3>
          <div class="form-grid">
            <label class="field">
              <span>平台续费提醒提前天数</span>
              <input
                v-model.number="prefForm.defaultRenewalRemindDays"
                type="number"
                min="0"
                max="90"
                :disabled="props.maintenanceMode"
              />
            </label>
            <label class="field">
              <span>余额缺口提醒提前天数</span>
              <input
                v-model.number="prefForm.defaultLowBalanceRemindDays"
                type="number"
                min="0"
                max="90"
                :disabled="props.maintenanceMode"
              />
            </label>
            <label class="field">
              <span>日常提醒时间（24 小时制）</span>
              <input
                v-model="prefForm.defaultDailyNotifyTime"
                pattern="^([01]\d|2[0-3]):[0-5]\d$"
                placeholder="09:00"
                :disabled="props.maintenanceMode"
              />
            </label>
            <label class="field">
              <span>默认余额预测窗口（天）</span>
              <input
                v-model.number="prefForm.defaultForecastDays"
                type="number"
                min="1"
                max="365"
                :disabled="props.maintenanceMode"
              />
            </label>
          </div>
        </div>

        <div class="actions-row">
          <button class="button" type="submit" :disabled="saving || props.maintenanceMode">
            {{ saving ? "保存中..." : "保存默认设置" }}
          </button>
        </div>
      </form>

      <div class="divider" />

      <form class="inline-form" @submit.prevent="handleRestoreDefaults">
        <label class="field">
          <span>恢复业务默认设置（需验证当前管理员密码；不会清除历史账单、余额或登录凭据）</span>
          <input
            v-model="restorePassword"
            type="password"
            placeholder="输入当前管理员密码以确认"
            required
            :disabled="props.maintenanceMode"
          />
        </label>
        <button
          class="button button-warn"
          type="submit"
          :disabled="saving || props.maintenanceMode"
        >
          恢复默认设置
        </button>
      </form>
    </section>

    <!-- Tab 2: 基础资料 -->
    <section v-if="activeTab === 'reference' && refData" class="stack">
      <div class="card row-between">
        <div>
          <h2 class="card-title">基础资料与内置图标</h2>
          <p class="subtitle">订阅、合租、资金与汇率共用以下资料；已被业务引用的项目优先停用而非删除。</p>
        </div>
        <button
          class="button button-small button-ghost"
          type="button"
          :disabled="saving || props.maintenanceMode"
          @click="handleSeedDefaults"
        >
          补缺预置资料
        </button>
      </div>

      <!-- 全站币种清单 -->
      <div class="card stack">
        <div class="card-header">
          <div>
            <h3 class="card-title">全站币种清单（{{ refData.currencies.length }}）</h3>
            <p class="subtitle">订阅、合租、支付账户与汇率实时共用此清单；未引用币种可安全删除。</p>
          </div>
          <button
            class="button button-small"
            type="button"
            :disabled="saving || props.maintenanceMode"
            @click="showAddCurrencyModal = true"
          >
            + 新增币种
          </button>
        </div>
        <div class="list-grid">
          <div
            v-for="cur in refData.currencies"
            :key="cur.code"
            class="list-item"
            :class="{ inactive: !cur.isActive }"
          >
            <div>
              <strong>{{ cur.symbol }} {{ cur.code }} · {{ cur.name }}</strong>
              <div class="muted small">{{ cur.minorUnits }} 位小数 · 排序 {{ cur.sortOrder }}</div>
            </div>
            <div class="row-gap">
              <button
                class="button button-small button-ghost"
                type="button"
                :disabled="saving || props.maintenanceMode"
                @click="openEditCurrency(cur)"
              >
                编辑
              </button>
              <button
                class="button button-small button-ghost"
                type="button"
                :disabled="saving || props.maintenanceMode"
                @click="handleToggleCurrency(cur.code, cur.isActive)"
              >
                {{ cur.isActive ? "停用" : "启用" }}
              </button>
              <button
                class="button button-small button-danger"
                type="button"
                :disabled="saving || props.maintenanceMode"
                @click="handleDeleteCurrency(cur)"
              >
                删除
              </button>
            </div>
          </div>
        </div>
      </div>

      <!-- 平台档案 -->
      <div class="card stack">
        <div class="card-header">
          <h3 class="card-title">平台档案（{{ refData.platforms.length }}）</h3>
          <button
            class="button button-small"
            type="button"
            :disabled="saving || props.maintenanceMode"
            @click="showAddPlatformModal = true"
          >
            + 新增平台
          </button>
        </div>
        <div class="list-grid">
          <div
            v-for="p in refData.platforms"
            :key="p.id"
            class="list-item"
            :class="{ inactive: !p.isActive }"
          >
            <div class="row-gap">
              <LocalIcon :name="p.effectiveIconKey" />
              <div>
                <strong>{{ p.name }}</strong>
                <div class="muted small">{{ iconLabel(p.effectiveIconKey) }}</div>
              </div>
            </div>
            <button
              class="button button-small button-ghost"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="handleTogglePlatform(p.id, p.isActive)"
            >
              {{ p.isActive ? "停用" : "启用" }}
            </button>
          </div>
        </div>
      </div>

      <!-- 订阅分类 -->
      <div class="card stack">
        <div class="card-header">
          <h3 class="card-title">订阅分类（{{ refData.categories.length }}）</h3>
          <button
            class="button button-small"
            type="button"
            :disabled="saving || props.maintenanceMode"
            @click="showAddCategoryModal = true"
          >
            + 新增分类
          </button>
        </div>
        <div class="list-grid">
          <div
            v-for="c in refData.categories"
            :key="c.id"
            class="list-item"
            :class="{ inactive: !c.isActive }"
          >
            <div class="row-gap">
              <LocalIcon :name="c.iconKey" />
              <div>
                <strong>{{ c.name }}</strong>
                <div class="muted small">{{ iconLabel(c.iconKey) }}图标</div>
              </div>
            </div>
            <button
              class="button button-small button-ghost"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="handleToggleCategory(c.id, c.isActive)"
            >
              {{ c.isActive ? "停用" : "启用" }}
            </button>
          </div>
        </div>
      </div>

      <!-- 订阅地区 -->
      <div class="card stack">
        <div class="card-header">
          <h3 class="card-title">订阅地区（{{ refData.regions.length }}）</h3>
          <button
            class="button button-small"
            type="button"
            :disabled="saving || props.maintenanceMode"
            @click="showAddRegionModal = true"
          >
            + 新增地区
          </button>
        </div>
        <div class="list-grid">
          <div
            v-for="r in refData.regions"
            :key="r.id"
            class="list-item"
            :class="{ inactive: !r.isActive }"
          >
            <div>
              <strong>{{ r.code }} · {{ r.name }}</strong>
            </div>
            <button
              class="button button-small button-ghost"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="handleToggleRegion(r.id, r.isActive)"
            >
              {{ r.isActive ? "停用" : "启用" }}
            </button>
          </div>
        </div>
      </div>
    </section>

    <!-- Tab 3: 参考汇率 -->
    <section v-if="activeTab === 'rates' && refData" class="card stack">
      <div class="card-header">
        <div>
          <h2 class="card-title">手动参考汇率（{{ refData.exchangeRates.length }}）</h2>
          <p class="subtitle">
            按 <code>1 源币种 = 汇率 目标币种</code> 维护，仅用于当前参考折算，不重算历史资金快照。
          </p>
        </div>
        <button
          class="button button-small"
          type="button"
          :disabled="saving || props.maintenanceMode"
          @click="showAddRateModal = true"
        >
          + 添加参考汇率
        </button>
      </div>

      <div v-if="refData.exchangeRates.length === 0" class="muted">
        暂无手动参考汇率。未配置汇率的异币种金额在报表中将按原币分组展示，不会伪装成 0。
      </div>
      <div v-else class="stack">
        <div
          v-for="rate in refData.exchangeRates"
          :key="rate.id"
          class="list-item"
        >
          <div>
            <strong class="tabular-nums">
              1 {{ formatCurrencyDisplay(rate.fromCurrency) }} = {{ rate.rateDecimal }} {{ formatCurrencyDisplay(rate.toCurrency) }}
            </strong>
            <div class="muted small">
              更新于 {{ formatLocalDateTime(rate.updatedAt) }}{{ rate.note ? ` · ${rate.note}` : "" }}
            </div>
          </div>
          <button
            class="button button-small button-danger"
            type="button"
            :disabled="saving || props.maintenanceMode"
            @click="handleDeleteRate(rate.id)"
          >
            删除
          </button>
        </div>
      </div>
    </section>

    <!-- Tab 4: 导入导出与备份 -->
    <section v-if="activeTab === 'data'" class="stack">
      <!-- 全量加密备份与替换式恢复 -->
      <div class="card stack">
        <div class="card-header">
          <div>
            <h2 class="card-title">全量加密备份与替换式恢复</h2>
            <p class="subtitle">备份包 (.nxbk) 独立加密，不含登录密码、会话与部署密钥。</p>
          </div>
          <div class="actions-row">
            <button class="button button-small button-ghost" type="button" @click="loadBackupStatus(false)">
              刷新状态
            </button>
            <button
              class="button button-small button-ghost"
              type="button"
              :disabled="saving"
              @click="handleSendBackupDm"
            >
              发送至管理员私聊
            </button>
            <button
              class="button button-small"
              type="button"
              :disabled="saving"
              @click="handleExportEncryptedBackup"
            >
              导出加密备份 (.nxbk)
            </button>
          </div>
        </div>

        <div class="form-grid">
          <label class="field">
            <span>独立备份密钥（可选，至少 16 位；留空则使用部署密钥）</span>
            <input
              v-model="backupPassphrase"
              type="password"
              placeholder="建议与登录密码分开并离线妥善保管"
            />
          </label>
          <div v-if="backupStatus" class="field">
            <span>自动私聊加密备份（默认关闭）</span>
            <div class="actions-row">
              <button
                class="button button-small button-ghost"
                type="button"
                :disabled="saving || props.maintenanceMode"
                @click="handleToggleAutoBackup"
              >
                {{
                  backupStatus.schedule.autoBackupEnabled
                    ? `已开启（${backupFrequencyLabel(backupStatus.schedule.frequency)}）`
                    : "已关闭（点击开启）"
                }}
              </button>
              <select
                :value="backupStatus.schedule.frequency"
                style="width: auto"
                :disabled="saving || props.maintenanceMode"
                @change="handleChangeBackupFrequency(($event.target as HTMLSelectElement).value as 'weekly' | 'daily')"
              >
                <option value="weekly">每周备份</option>
                <option value="daily">每日备份</option>
              </select>
              <span :class="restoreStateBadgeClass(backupStatus.restoreState)">
                恢复状态：{{ restoreStateLabel(backupStatus.restoreState) }}
              </span>
            </div>
          </div>
        </div>

        <!-- 最近备份记录 -->
        <div v-if="backupStatus && backupStatus.backups.length > 0" class="stack">
          <h3 class="form-section-title">最近备份记录</h3>
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>快照时间</th>
                  <th>类型</th>
                  <th>大小</th>
                  <th>状态 / 投递</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="b in backupStatus.backups.slice(0, 8)" :key="b.id">
                  <td>{{ formatLocalDateTime(b.snapshotAt) }}</td>
                  <td>{{ backupKindLabel(b.backupKind) }}</td>
                  <td>{{ formatBytes(b.byteSize) }}</td>
                  <td>
                    <span :class="b.status === 'succeeded' ? 'badge badge-ok' : 'badge badge-err'">
                      {{ b.status === "succeeded" ? "成功" : "失败" }}
                    </span>
                    <span class="muted small" style="margin-left: 0.35rem">
                      {{ backupDeliveryLabel(b.deliveryStatus) }}
                    </span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <div class="divider" />

        <!-- 替换式恢复 -->
        <div class="form-section">
          <h3 class="form-section-title">从加密备份包恢复（替换式）</h3>
          <p class="muted small" style="margin: 0">
            恢复前会先校验格式与数据完整性；执行后将生成新运行代次并自动进入只读维护态，旧群消息按钮将失效。
          </p>
          <div class="inline-form">
            <label class="field">
              <span>选择备份文件 (.nxbk)</span>
              <input
                type="file"
                accept=".nxbk,application/octet-stream"
                @change="handleRestoreFileSelect"
              />
            </label>
            <button
              class="button button-small button-ghost"
              type="button"
              :disabled="saving || !restoreFileBase64"
              @click="handlePreviewRestore"
            >
              校验并预览恢复包
            </button>
          </div>

          <div v-if="restorePreview" class="info-box stack">
            <div class="row-between">
              <strong>恢复包预览</strong>
              <span class="muted small">
                快照时间：{{ formatLocalDateTime(restorePreview.snapshotAt) }} ·
                数据结构 v{{ restorePreview.schemaVersion }} · 原代次 #{{ restorePreview.sourceEpoch }}
              </span>
            </div>

            <div class="checkbox-grid">
              <span
                v-for="item in restoreCountEntries(restorePreview.counts)"
                :key="item.label"
                class="badge badge-muted"
              >
                {{ item.label }}：{{ item.count }}
              </span>
            </div>

            <div v-for="w in restorePreview.warnings" :key="w" class="warn-box">{{ w }}</div>

            <div class="form-grid">
              <label class="field">
                <span>管理员密码二次确认</span>
                <input
                  v-model="restoreConfirmPassword"
                  type="password"
                  placeholder="输入当前管理员密码"
                />
              </label>
              <label class="checkbox-row">
                <input v-model="restoreConfirmChecked" type="checkbox" />
                <span>确认以替换方式覆盖当前业务数据（保留认证与会话）</span>
              </label>
            </div>
            <div>
              <button
                class="button button-small button-warn"
                type="button"
                :disabled="saving || !restoreConfirmChecked || !restoreConfirmPassword"
                @click="handleCommitRestore"
              >
                执行替换式恢复
              </button>
            </div>
          </div>
        </div>
      </div>

      <!-- CSV 导出与基础订阅导入 -->
      <div class="card stack">
        <div class="card-header">
          <div>
            <h2 class="card-title">CSV 导出与基础订阅导入</h2>
            <p class="subtitle">导出文件采用 UTF-8 编码并防表格公式注入；普通 CSV 导出不等同于全量加密备份。</p>
          </div>
          <a class="button button-small button-ghost" href="/api/v1/imports/subscriptions/template">
            下载订阅 CSV 模板
          </a>
        </div>

        <div class="form-section">
          <h3 class="form-section-title">按数据集导出 CSV</h3>
          <div class="actions-row">
            <a class="button button-small button-ghost" href="/api/v1/exports/csv?dataset=subscriptions">导出订阅</a>
            <a class="button button-small button-ghost" href="/api/v1/exports/csv?dataset=memberships">导出合租关系</a>
            <a class="button button-small button-ghost" href="/api/v1/exports/csv?dataset=bills">导出账单</a>
            <a class="button button-small button-ghost" href="/api/v1/exports/csv?dataset=settlements">导出收付款</a>
            <a class="button button-small button-ghost" href="/api/v1/exports/csv?dataset=ledger">导出账户流水</a>
            <a class="button button-small button-ghost" href="/api/v1/exports/csv?dataset=finance_summary">导出财务汇总</a>
          </div>
        </div>

        <div class="form-section">
          <h3 class="form-section-title">批量导入基础订阅（仅建订阅计划，不生成历史账单）</h3>
          <label class="field">
            <span>选择 CSV 文件</span>
            <input type="file" accept=".csv,text/csv" @change="handleCsvFileSelect" />
          </label>
          <label class="field">
            <span>或直接粘贴 CSV 内容</span>
            <textarea
              v-model="csvImportText"
              rows="4"
              placeholder="粘贴或上传 CSV 内容后点击下方校验预览..."
            />
          </label>
          <div class="actions-row">
            <button
              class="button button-small button-ghost"
              type="button"
              :disabled="saving || !csvImportText.trim()"
              @click="handlePreviewCsv"
            >
              校验并预览
            </button>
            <button
              v-if="csvPreview && csvPreview.validCount > 0"
              class="button button-small"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="handleCommitCsv"
            >
              确认导入（{{ csvPreview.validCount }} 条有效）
            </button>
          </div>
          <div v-if="csvPreview" class="info-box stack">
            <div>
              总计 <strong>{{ csvPreview.totalRows }}</strong> 行：
              有效 <strong class="tabular-nums">{{ csvPreview.validCount }}</strong> ·
              重复跳过 <strong class="tabular-nums">{{ csvPreview.duplicateCount }}</strong> ·
              校验错误 <strong class="tabular-nums">{{ csvPreview.errorCount }}</strong>
            </div>
            <div
              v-for="r in csvPreview.rows.filter((x) => x.status !== 'valid').slice(0, 10)"
              :key="r.rowNumber"
              class="muted small"
            >
              第 {{ r.rowNumber }} 行（{{ csvRowStatusLabel(r.status) }}）：{{ r.message }}
            </div>
          </div>
        </div>
      </div>
    </section>

    <!-- Tab 5: 安全与审计 -->
    <section v-if="activeTab === 'security'" class="stack">
      <div class="two-col">
        <!-- 修改密码 -->
        <div class="card stack">
          <div>
            <h2 class="card-title">修改管理员密码</h2>
            <p class="subtitle">修改成功后将立即撤销全部旧会话并轮换当前会话。</p>
          </div>
          <form class="stack" @submit.prevent="handleChangePassword">
            <label class="field">
              <span>当前密码</span>
              <input
                v-model="pwdForm.currentPassword"
                type="password"
                autocomplete="current-password"
                required
                :disabled="props.maintenanceMode"
              />
            </label>
            <label class="field">
              <span>新密码（至少 12 位高强度密码）</span>
              <input
                v-model="pwdForm.newPassword"
                type="password"
                autocomplete="new-password"
                required
                :disabled="props.maintenanceMode"
              />
            </label>
            <label class="field">
              <span>确认新密码</span>
              <input
                v-model="pwdForm.confirmPassword"
                type="password"
                autocomplete="new-password"
                required
                :disabled="props.maintenanceMode"
              />
            </label>
            <div>
              <button
                class="button button-small"
                type="submit"
                :disabled="saving || props.maintenanceMode"
              >
                更新密码
              </button>
            </div>
          </form>
        </div>

        <!-- 会话控制与只读维护 -->
        <div class="card stack">
          <div>
            <h2 class="card-title">运行状态与维护门禁</h2>
            <p class="subtitle">只读维护期间将暂停所有业务写入与定时调度。</p>
          </div>
          <dl v-if="opsStatus" class="grid">
            <div class="item">
              <dt>应用与数据结构版本</dt>
              <dd>{{ opsStatus.appVersion }} · v{{ opsStatus.schemaVersion }}（期望 v{{ opsStatus.expectedSchemaVersion }}）</dd>
            </div>
            <div class="item">
              <dt>当前运行代次</dt>
              <dd>#{{ opsStatus.runtimeEpoch ?? "-" }}</dd>
            </div>
            <div class="item">
              <dt>只读维护状态</dt>
              <dd>
                <span :class="props.maintenanceMode ? 'badge badge-degraded' : 'badge badge-ok'">
                  {{ props.maintenanceMode ? "已开启（只读）" : "正常可写" }}
                </span>
              </dd>
            </div>
          </dl>

          <label class="field">
            <span>敏感操作二次验证密码</span>
            <input
              v-model="securityActionPassword"
              type="password"
              placeholder="输入当前管理员密码后执行下方操作"
            />
          </label>

          <div class="actions-row">
            <button
              class="button button-small button-warn"
              type="button"
              :disabled="saving || !securityActionPassword"
              @click="handleToggleMaintenance"
            >
              {{ props.maintenanceMode ? "退出只读维护模式" : "进入只读维护模式" }}
            </button>
            <button
              class="button button-small button-ghost"
              type="button"
              :disabled="saving || !securityActionPassword"
              @click="handleRevokeAllSessions"
            >
              清除全部会话并下线
            </button>
          </div>
        </div>
      </div>

      <!-- 诊断与关键审计检索 -->
      <div class="card stack">
        <div class="card-header">
          <div>
            <h2 class="card-title">运维诊断与关键业务审计</h2>
            <p class="subtitle">短期日志清理仅移除 30 天前过期会话与已完结任务，长期业务审计与防重记录永久保留。</p>
          </div>
          <div class="actions-row">
            <button
              class="button button-small button-ghost"
              type="button"
              :disabled="saving"
              @click="handleDownloadDiagnostics"
            >
              导出脱敏诊断摘要
            </button>
            <button
              class="button button-small button-warn"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="handleShortTermCleanup"
            >
              清理 30 天短期日志
            </button>
          </div>
        </div>

        <div class="row-between">
          <h3 class="form-section-title">最近关键审计记录（{{ auditEvents.length }}）</h3>
          <div class="row-gap">
            <input
              v-model="auditActionFilter"
              placeholder="按操作类型筛选..."
              style="width: 190px"
              @keyup.enter="loadAuditEvents(false)"
            />
            <button
              class="button button-small button-ghost"
              type="button"
              @click="loadAuditEvents(false)"
            >
              查询审计
            </button>
          </div>
        </div>

        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>发生时间</th>
                <th>操作者</th>
                <th>操作类型</th>
                <th>摘要</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="ev in auditEvents" :key="ev.id">
                <td>{{ formatLocalDateTime(ev.createdAt) }}</td>
                <td>
                  <span class="badge badge-muted">{{ auditActorLabel(ev.actor) }}</span>
                </td>
                <td><code>{{ ev.action }}</code></td>
                <td>{{ ev.summary }}</td>
              </tr>
              <tr v-if="auditEvents.length === 0">
                <td colspan="4" class="muted">暂无匹配的审计记录。</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <!-- 弹窗：新增币种 -->
    <div
      v-if="showAddCurrencyModal"
      class="modal-backdrop"
      @click.self="showAddCurrencyModal = false"
    >
      <div class="modal-dialog">
        <div class="modal-header">
          <strong>新增币种</strong>
          <button
            type="button"
            class="button button-ghost button-small"
            aria-label="关闭"
            @click="showAddCurrencyModal = false"
          >
            ✕
          </button>
        </div>
        <form class="modal-body" @submit.prevent="handleAddCurrency">
          <div class="form-grid">
            <label class="field">
              <span>币种代码（3 位大写 ISO）*</span>
              <input v-model="newCurrency.code" placeholder="例如：KRW" maxlength="3" required />
            </label>
            <label class="field">
              <span>币种名称 *</span>
              <input v-model="newCurrency.name" placeholder="例如：韩元" required />
            </label>
            <label class="field">
              <span>货币符号 *</span>
              <input v-model="newCurrency.symbol" placeholder="例如：₩" required />
            </label>
            <label class="field">
              <span>小数位数</span>
              <select v-model.number="newCurrency.minorUnits">
                <option :value="2">2 位小数</option>
                <option :value="0">0 位小数</option>
                <option :value="3">3 位小数</option>
              </select>
            </label>
          </div>
          <div class="actions-row">
            <button class="button" type="submit" :disabled="saving || props.maintenanceMode">
              保存币种
            </button>
            <button
              class="button button-ghost"
              type="button"
              @click="showAddCurrencyModal = false"
            >
              取消
            </button>
          </div>
        </form>
      </div>
    </div>

    <!-- 弹窗：编辑币种 -->
    <div
      v-if="editingCurrency"
      class="modal-backdrop"
      @click.self="editingCurrency = null"
    >
      <div class="modal-dialog">
        <div class="modal-header">
          <strong>编辑币种 · {{ editingCurrency.code }}</strong>
          <button
            type="button"
            class="button button-ghost button-small"
            aria-label="关闭"
            @click="editingCurrency = null"
          >
            ✕
          </button>
        </div>
        <form class="modal-body" @submit.prevent="handleSaveCurrencyEdit">
          <div class="field">
            <span>币种代码与小数位数（创建后不可变更）</span>
            <div class="field-static">
              {{ editingCurrency.code }} · {{ editingCurrency.minorUnits }} 位小数
            </div>
          </div>
          <label class="field">
            <span>币种名称 *</span>
            <input v-model="editCurrencyForm.name" required :disabled="props.maintenanceMode" />
          </label>
          <label class="field">
            <span>货币符号 *</span>
            <input v-model="editCurrencyForm.symbol" required :disabled="props.maintenanceMode" />
          </label>
          <label class="field">
            <span>排序权重（数字越小越靠前）</span>
            <input
              v-model.number="editCurrencyForm.sortOrder"
              type="number"
              min="0"
              max="9999"
              required
              :disabled="props.maintenanceMode"
            />
          </label>
          <div class="actions-row">
            <button class="button" type="submit" :disabled="saving || props.maintenanceMode">
              保存修改
            </button>
            <button
              class="button button-ghost"
              type="button"
              @click="editingCurrency = null"
            >
              取消
            </button>
          </div>
        </form>
      </div>
    </div>

    <!-- 弹窗：新增平台 -->
    <div
      v-if="showAddPlatformModal && refData"
      class="modal-backdrop"
      @click.self="showAddPlatformModal = false"
    >
      <div class="modal-dialog">
        <div class="modal-header">
          <strong>新增平台档案</strong>
          <button
            type="button"
            class="button button-ghost button-small"
            aria-label="关闭"
            @click="showAddPlatformModal = false"
          >
            ✕
          </button>
        </div>
        <form class="modal-body" @submit.prevent="handleAddPlatform">
          <div class="form-grid">
            <label class="field">
              <span>平台名称 *</span>
              <input v-model="newPlatform.name" placeholder="例如：Claude" required />
            </label>
            <label class="field">
              <span>所属分类（用于默认图标）</span>
              <select v-model="newPlatform.categoryId">
                <option value="">未分类（使用默认图标）</option>
                <option v-for="c in refData.categories" :key="c.id" :value="c.id">
                  {{ c.name }}
                </option>
              </select>
            </label>
          </div>
          <div class="actions-row">
            <button class="button" type="submit" :disabled="saving || props.maintenanceMode">
              保存平台
            </button>
            <button
              class="button button-ghost"
              type="button"
              @click="showAddPlatformModal = false"
            >
              取消
            </button>
          </div>
        </form>
      </div>
    </div>

    <!-- 弹窗：新增分类 -->
    <div
      v-if="showAddCategoryModal"
      class="modal-backdrop"
      @click.self="showAddCategoryModal = false"
    >
      <div class="modal-dialog">
        <div class="modal-header">
          <strong>新增订阅分类</strong>
          <button
            type="button"
            class="button button-ghost button-small"
            aria-label="关闭"
            @click="showAddCategoryModal = false"
          >
            ✕
          </button>
        </div>
        <form class="modal-body" @submit.prevent="handleAddCategory">
          <div class="form-grid">
            <label class="field">
              <span>分类名称 *</span>
              <input v-model="newCategory.name" placeholder="例如：阅读学习" required />
            </label>
            <label class="field">
              <span>内置图标</span>
              <select v-model="newCategory.iconKey">
                <option v-for="icon in LOCAL_ICON_KEYS" :key="icon" :value="icon">
                  {{ iconLabel(icon) }}
                </option>
              </select>
            </label>
          </div>
          <div class="actions-row">
            <button class="button" type="submit" :disabled="saving || props.maintenanceMode">
              保存分类
            </button>
            <button
              class="button button-ghost"
              type="button"
              @click="showAddCategoryModal = false"
            >
              取消
            </button>
          </div>
        </form>
      </div>
    </div>

    <!-- 弹窗：新增订阅地区 -->
    <div
      v-if="showAddRegionModal"
      class="modal-backdrop"
      @click.self="showAddRegionModal = false"
    >
      <div class="modal-dialog">
        <div class="modal-header">
          <strong>新增订阅地区</strong>
          <button
            type="button"
            class="button button-ghost button-small"
            aria-label="关闭"
            @click="showAddRegionModal = false"
          >
            ✕
          </button>
        </div>
        <form class="modal-body" @submit.prevent="handleAddRegion">
          <div class="form-grid">
            <label class="field">
              <span>地区代码 *</span>
              <input v-model="newRegion.code" placeholder="例如：MY" required />
            </label>
            <label class="field">
              <span>地区名称 *</span>
              <input v-model="newRegion.name" placeholder="例如：马来西亚" required />
            </label>
          </div>
          <div class="actions-row">
            <button class="button" type="submit" :disabled="saving || props.maintenanceMode">
              保存地区
            </button>
            <button
              class="button button-ghost"
              type="button"
              @click="showAddRegionModal = false"
            >
              取消
            </button>
          </div>
        </form>
      </div>
    </div>

    <!-- 弹窗：添加参考汇率 -->
    <div
      v-if="showAddRateModal"
      class="modal-backdrop"
      @click.self="showAddRateModal = false"
    >
      <div class="modal-dialog">
        <div class="modal-header">
          <strong>添加 / 更新参考汇率</strong>
          <button
            type="button"
            class="button button-ghost button-small"
            aria-label="关闭"
            @click="showAddRateModal = false"
          >
            ✕
          </button>
        </div>
        <form class="modal-body" @submit.prevent="handleUpsertRate">
          <div class="form-grid">
            <label class="field">
              <span>源币种</span>
              <select v-model="newRate.fromCurrency">
                <option v-for="c in activeCurrencies" :key="c.code" :value="c.code">
                  {{ formatCurrencyOption(c) }}
                </option>
              </select>
            </label>
            <label class="field">
              <span>目标币种</span>
              <select v-model="newRate.toCurrency">
                <option v-for="c in activeCurrencies" :key="c.code" :value="c.code">
                  {{ formatCurrencyOption(c) }}
                </option>
              </select>
            </label>
            <label class="field">
              <span>参考汇率（1 源币种 = 多少目标币种）*</span>
              <input v-model="newRate.rateDecimal" placeholder="例如：7.25" required />
            </label>
            <label class="field">
              <span>备注（选填）</span>
              <input v-model="newRate.note" placeholder="例如：本月手工参考" />
            </label>
          </div>
          <div class="actions-row">
            <button class="button" type="submit" :disabled="saving || props.maintenanceMode">
              保存汇率
            </button>
            <button
              class="button button-ghost"
              type="button"
              @click="showAddRateModal = false"
            >
              取消
            </button>
          </div>
        </form>
      </div>
    </div>
  </div>
</template>
