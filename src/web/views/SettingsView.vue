<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { LOCAL_ICON_KEYS } from "../../domain/system/referenceSeed";
import type {
  AuditEventItem,
  BackupModuleStatusData,
  BackupRecordItem,
  CategoryItem,
  CurrencyItem,
  LocalIconKey,
  OpsStatusData,
  PlatformItem,
  ReferenceDataBundle,
  RegionItem,
  RestoreJobItem,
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
  deleteCategoryItem,
  deleteCurrencyItem,
  deleteExchangeRateItem,
  deletePlatformItem,
  deleteRegionItem,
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
import { formatMinorMoney } from "../api/s02";
import {
  getSanitizedDiagnosticsSummaryApi,
  listAuditEventsApi,
  runShortTermCleanupApi,
} from "../api/s05";
import {
  clearBackupLogsApi,
  commitRestoreApi,
  getBackupStatusApi,
  previewRestoreApi,
  resetSystemToInitialApi,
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

// 新增弹窗
const showAddPlatformModal = ref(false);
const showAddCategoryModal = ref(false);
const showAddCurrencyModal = ref(false);
const showAddRegionModal = ref(false);
const showAddRateModal = ref(false);

const newCategory = reactive({ name: "", iconKey: "package" as LocalIconKey });
const newPlatform = reactive({ name: "", categoryId: "" });
const newCurrency = reactive({ code: "", name: "", symbol: "", minorUnits: 2 });
const newRegion = reactive({ code: "", name: "" });
const newRate = reactive({ fromCurrency: "USD", toCurrency: "CNY", rateDecimal: "", note: "" });

// 编辑弹窗（统一支持编辑与左下角安全删除）
const editingCurrency = ref<CurrencyItem | null>(null);
const editCurrencyForm = reactive({ name: "", symbol: "" });

const editingPlatform = ref<PlatformItem | null>(null);
const editPlatformForm = reactive({ name: "", categoryId: "" });

const editingCategory = ref<CategoryItem | null>(null);
const editCategoryForm = reactive({ name: "", iconKey: "package" as LocalIconKey });

const editingRegion = ref<RegionItem | null>(null);
const editRegionForm = reactive({ name: "" });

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
  members: "成员",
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
  telegram_targets: "合租群",
  platforms: "平台档案",
  categories: "订阅分类",
  currencies: "币种清单",
  regions: "订阅地区",
};

const AUDIT_ACTION_LABELS: Record<string, string> = {
  "auth.setup": "初始化管理员密码",
  "auth.login": "管理员登录",
  "auth.logout": "退出登录",
  "auth.password.change": "修改管理员密码",
  "auth.sessions.revoke_all": "清除全部会话",
  "auth.recover": "恢复重置密码",
  "installation.maintenance.toggle": "切换系统维护模式",
  "installation.automation.toggle": "切换自动任务开关",
  "settings.update": "更新系统默认设置",
  "settings.restore_defaults": "恢复默认业务设置",
  "reference.category.create": "新增订阅分类",
  "reference.category.update": "更新订阅分类",
  "reference.category.delete": "删除订阅分类",
  "reference.platform.create": "新增平台档案",
  "reference.platform.update": "更新平台档案",
  "reference.platform.delete": "删除平台档案",
  "reference.currency.create": "新增币种",
  "reference.currency.update": "更新币种",
  "reference.currency.delete": "删除币种",
  "reference.region.create": "新增订阅地区",
  "reference.region.update": "更新订阅地区",
  "reference.region.delete": "删除订阅地区",
  "reference.rate.upsert": "保存参考汇率",
  "reference.rate.delete": "删除参考汇率",
  "subscription.create": "新建订阅",
  "subscription.update": "编辑订阅",
  "subscription.pause": "暂停订阅",
  "subscription.resume": "恢复订阅",
  "subscription.archive": "归档订阅",
  "subscription.delete": "删除订阅",
  "car.create": "新建合租车",
  "car.update": "编辑合租车",
  "car.delete": "删除合租车",
  "member.create": "新建成员",
  "member.update": "编辑成员",
  "member.delete": "删除成员",
  "membership.join": "成员上车",
  "membership.leave": "成员下车",
  "bill.issue": "生成账单",
  "bill.payment": "记录收付款",
  "bill.refund": "登记退款",
  "bill.correction": "账务纠错",
  "bill.void": "作废账单",
  "account.create": "新建支付账户",
  "account.recharge": "账户充值",
  "account.calibrate": "余额校准",
  "telegram.credentials.update": "更新机器人配置",
  "telegram.settings.update": "更新群推送设置",
  "backup.export": "导出全量备份",
  "backup.restore": "执行替换恢复",
  "backup.logs.clear": "清理备份恢复日志",
  "system.factory_reset": "恢复系统初始状态",
};

function auditActionLabel(action: string): string {
  return AUDIT_ACTION_LABELS[action] ?? action;
}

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

function restoreJobStatusLabel(status: RestoreJobItem["status"]): string {
  switch (status) {
    case "completed":
      return "恢复完成";
    case "applying":
      return "恢复中";
    case "previewed":
      return "已校验预览";
    case "rolled_back":
      return "已回滚";
    case "failed":
      return "恢复失败";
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
  }, "已恢复业务默认设置（历史账单、余额与登录凭据未受影响）。");
}

async function handleSeedDefaults(): Promise<void> {
  await runAction(async () => {
    const res = await seedReferenceDefaults();
    refData.value = res.bundle;
  }, "已完成默认基础资料补缺（未覆盖任何已修改条目）。");
}

// --- 币种 CRUD ---
async function handleAddCurrency(): Promise<void> {
  await runAction(async () => {
    refData.value = await createCurrencyItem({
      code: newCurrency.code.trim().toUpperCase(),
      name: newCurrency.name.trim(),
      symbol: newCurrency.symbol.trim(),
      minorUnits: newCurrency.minorUnits,
    });
    newCurrency.code = "";
    newCurrency.name = "";
    newCurrency.symbol = "";
    newCurrency.minorUnits = 2;
    showAddCurrencyModal.value = false;
  }, "币种已新增。");
}

function openEditCurrency(cur: CurrencyItem): void {
  errorMessage.value = null;
  editingCurrency.value = cur;
  editCurrencyForm.name = cur.name;
  editCurrencyForm.symbol = cur.symbol;
}

async function handleSaveCurrencyEdit(): Promise<void> {
  const cur = editingCurrency.value;
  if (!cur) return;
  await runAction(async () => {
    refData.value = await updateCurrencyItem(cur.code, {
      name: editCurrencyForm.name.trim(),
      symbol: editCurrencyForm.symbol.trim(),
      sortOrder: cur.sortOrder,
    });
    editingCurrency.value = null;
  }, `币种 ${cur.code} 已更新。`);
}

async function handleToggleCurrency(code: string, currentActive: boolean): Promise<void> {
  await runAction(async () => {
    refData.value = await updateCurrencyItem(code, { isActive: !currentActive });
  }, currentActive ? "币种已停用。" : "币种已启用。");
}

async function handleDeleteCurrency(cur: CurrencyItem): Promise<void> {
  if (!window.confirm(`确定删除币种「${cur.code} · ${cur.name}」吗？已被历史数据或账户引用的币种无法删除。`)) {
    return;
  }
  await runAction(async () => {
    refData.value = await deleteCurrencyItem(cur.code);
    if (editingCurrency.value?.code === cur.code) editingCurrency.value = null;
  }, `币种 ${cur.code} 已删除。`);
}

// --- 平台 CRUD ---
async function handleAddPlatform(): Promise<void> {
  await runAction(async () => {
    refData.value = await createPlatformItem({
      name: newPlatform.name.trim(),
      categoryId: newPlatform.categoryId || null,
    });
    newPlatform.name = "";
    newPlatform.categoryId = "";
    showAddPlatformModal.value = false;
  }, "平台档案已新增。");
}

function openEditPlatform(p: PlatformItem): void {
  errorMessage.value = null;
  editingPlatform.value = p;
  editPlatformForm.name = p.name;
  editPlatformForm.categoryId = p.categoryId ?? "";
}

async function handleSavePlatformEdit(): Promise<void> {
  const p = editingPlatform.value;
  if (!p) return;
  await runAction(async () => {
    refData.value = await updatePlatformItem(p.id, {
      name: editPlatformForm.name.trim(),
      categoryId: editPlatformForm.categoryId || null,
    });
    editingPlatform.value = null;
  }, `平台「${editPlatformForm.name.trim()}」已更新。`);
}

async function handleTogglePlatform(id: string, currentActive: boolean): Promise<void> {
  await runAction(async () => {
    refData.value = await updatePlatformItem(id, { isActive: !currentActive });
  }, currentActive ? "平台已停用。" : "平台已启用。");
}

async function handleDeletePlatform(p: PlatformItem): Promise<void> {
  if (!window.confirm(`确定删除平台「${p.name}」吗？已被订阅引用的平台无法删除。`)) {
    return;
  }
  await runAction(async () => {
    refData.value = await deletePlatformItem(p.id);
    if (editingPlatform.value?.id === p.id) editingPlatform.value = null;
  }, `平台「${p.name}」已删除。`);
}

// --- 分类 CRUD ---
async function handleAddCategory(): Promise<void> {
  await runAction(async () => {
    refData.value = await createCategoryItem({
      name: newCategory.name.trim(),
      iconKey: newCategory.iconKey,
    });
    newCategory.name = "";
    showAddCategoryModal.value = false;
  }, "订阅分类已新增。");
}

function openEditCategory(c: CategoryItem): void {
  errorMessage.value = null;
  editingCategory.value = c;
  editCategoryForm.name = c.name;
  editCategoryForm.iconKey = c.iconKey;
}

async function handleSaveCategoryEdit(): Promise<void> {
  const c = editingCategory.value;
  if (!c) return;
  await runAction(async () => {
    refData.value = await updateCategoryItem(c.id, {
      name: editCategoryForm.name.trim(),
      iconKey: editCategoryForm.iconKey,
    });
    editingCategory.value = null;
  }, `分类「${editCategoryForm.name.trim()}」已更新。`);
}

async function handleToggleCategory(id: string, currentActive: boolean): Promise<void> {
  await runAction(async () => {
    refData.value = await updateCategoryItem(id, { isActive: !currentActive });
  }, currentActive ? "分类已停用。" : "分类已启用。");
}

async function handleDeleteCategory(c: CategoryItem): Promise<void> {
  if (!window.confirm(`确定删除分类「${c.name}」吗？已被订阅或平台引用的分类无法删除。`)) {
    return;
  }
  await runAction(async () => {
    refData.value = await deleteCategoryItem(c.id);
    if (editingCategory.value?.id === c.id) editingCategory.value = null;
  }, `分类「${c.name}」已删除。`);
}

// --- 地区 CRUD ---
async function handleAddRegion(): Promise<void> {
  await runAction(async () => {
    refData.value = await createRegionItem({
      code: newRegion.code.trim().toUpperCase(),
      name: newRegion.name.trim(),
    });
    newRegion.code = "";
    newRegion.name = "";
    showAddRegionModal.value = false;
  }, "订阅地区已新增。");
}

function openEditRegion(r: RegionItem): void {
  errorMessage.value = null;
  editingRegion.value = r;
  editRegionForm.name = r.name;
}

async function handleSaveRegionEdit(): Promise<void> {
  const r = editingRegion.value;
  if (!r) return;
  await runAction(async () => {
    refData.value = await updateRegionItem(r.id, {
      name: editRegionForm.name.trim(),
    });
    editingRegion.value = null;
  }, `地区「${r.code}」已更新。`);
}

async function handleToggleRegion(id: string, currentActive: boolean): Promise<void> {
  await runAction(async () => {
    refData.value = await updateRegionItem(id, { isActive: !currentActive });
  }, currentActive ? "地区已停用。" : "地区已启用。");
}

async function handleDeleteRegion(r: RegionItem): Promise<void> {
  if (!window.confirm(`确定删除地区「${r.code} · ${r.name}」吗？已被订阅引用的地区无法删除。`)) {
    return;
  }
  await runAction(async () => {
    refData.value = await deleteRegionItem(r.id);
    if (editingRegion.value?.id === r.id) editingRegion.value = null;
  }, `地区「${r.code} · ${r.name}」已删除。`);
}

function openAddRateModalForCurrency(fromCode?: string): void {
  errorMessage.value = null;
  newRate.fromCurrency = fromCode || (activeCurrencies.value.find((c) => c.code !== (prefs.value?.baseCurrency ?? "CNY"))?.code ?? "USD");
  newRate.toCurrency = prefs.value?.baseCurrency ?? "CNY";
  newRate.rateDecimal = "";
  newRate.note = "";
  showAddRateModal.value = true;
}

function formatMoneyByRef(minor: number, code: string): string {
  return formatMinorMoney(minor, code, refData.value?.currencies ?? [], {
    showCode: true,
  });
}

// --- 汇率 ---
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

// --- 安全与维护 ---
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
    return res.maintenanceMode ? "已开启系统维护模式（暂停写入）。" : "已退出系统维护模式。";
  }, "系统维护模式已更新。");
}

// --- 日志 ---
const auditEvents = ref<AuditEventItem[]>([]);
const auditActionFilter = ref("");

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
    return `清理完成：过期会话 ${res.deletedSessions} 条，30 天前任务记录 ${res.deletedJobRuns} 条（长期操作日志与防重记录已保留）。`;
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
  }, "操作日志已刷新。");
}

// --- 备份与恢复 ---
const backupStatus = ref<BackupModuleStatusData | null>(null);
const backupPassphrase = ref("");
const restorePassphrase = ref("");
const restoreFileBase64 = ref("");
const restoreFileInputRef = ref<HTMLInputElement | null>(null);
const restorePreview = ref<RestorePreviewResult | null>(null);
const restoreConfirmChecked = ref(false);
const restoreConfirmPassword = ref("");
const factoryResetPassword = ref("");
const factoryResetConfirmed = ref(false);

interface MergedBackupLogEntry {
  key: string;
  kind: "backup" | "restore";
  timestamp: string;
  ok: boolean;
  statusLabel: string;
  typeLabel: string;
  detailLine: string;
  errorMessage: string;
}

const mergedBackupRestoreLogs = computed<MergedBackupLogEntry[]>(() => {
  const st = backupStatus.value;
  if (!st) return [];
  const entries: MergedBackupLogEntry[] = [];

  for (const b of st.backups) {
    const countSummary = restoreCountEntries(b.recordCounts)
      .slice(0, 4)
      .map((c) => `${c.label} ${c.count}`)
      .join(" · ");
    const shaShort = b.manifestSha256 ? ` · 校验 ${b.manifestSha256.slice(0, 8)}` : "";
    entries.push({
      key: `b_${b.id}`,
      kind: "backup",
      timestamp: b.createdAt || b.snapshotAt,
      ok: b.status === "succeeded",
      statusLabel: b.status === "succeeded" ? "成功" : "失败",
      typeLabel: `备份 · ${backupKindLabel(b.backupKind)}`,
      detailLine: `大小 ${formatBytes(b.byteSize)} · 投递：${backupDeliveryLabel(b.deliveryStatus)}${countSummary ? ` · ${countSummary}` : ""}${shaShort}`,
      errorMessage: b.errorMessage,
    });
  }

  for (const r of st.restores) {
    const epochText =
      r.newEpoch !== null
        ? `代次 #${r.previousEpoch} → #${r.newEpoch}`
        : `原代次 #${r.previousEpoch}`;
    const cpText = r.preRestoreCheckpointId ? ` · 检查点 ${r.preRestoreCheckpointId}` : "";
    entries.push({
      key: `r_${r.id}`,
      kind: "restore",
      timestamp: r.createdAt,
      ok: r.status === "completed",
      statusLabel: restoreJobStatusLabel(r.status),
      typeLabel: "恢复 · 替换式恢复",
      detailLine: `来源快照 ${formatLocalDateTime(r.sourceSnapshotAt)} (v${r.sourceSchemaVersion}) · ${epochText}${cpText}`,
      errorMessage: r.errorMessage,
    });
  }

  return entries.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
});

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

const restoreCheckpointId = ref("");

async function handleExportEncryptedBackup(): Promise<void> {
  const pass = backupPassphrase.value.trim();
  const isEncrypted = pass.length > 0;
  await runAction(async () => {
    const csrf = getCsrfToken();
    const resp = await fetch("/api/v1/backups/export", {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        ...(csrf ? { "X-CSRF-Token": csrf } : {}),
      },
      body: JSON.stringify({ keyPassphrase: pass }),
    });
    if (!resp.ok) {
      let msg = `备份导出失败 (${resp.status})`;
      const ct = resp.headers.get("content-type") ?? "";
      if (ct.toLowerCase().includes("application/json")) {
        try {
          const errJson = (await resp.json()) as { error?: { message?: string } };
          if (errJson.error?.message) msg = errJson.error.message;
        } catch {
          // ignore json parse failure
        }
      }
      throw new Error(msg);
    }
    const disposition = resp.headers.get("content-disposition") ?? "";
    const filenameMatch = /filename="([^"]+)"/.exec(disposition);
    const downloadName =
      filenameMatch?.[1] ?? (isEncrypted ? "nexsub-backup.nxbk" : "nexsub-backup.zip");
    const blob = await resp.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = downloadName;
    a.click();
    URL.revokeObjectURL(url);
    const restoreValidated = resp.headers.get("X-Backup-Restore-Validated") !== "0";
    if (props.maintenanceMode && restoreValidated) {
      restoreCheckpointId.value = resp.headers.get("X-Backup-Id") ?? "";
    }
    backupStatus.value = await getBackupStatusApi();
    if (!restoreValidated) {
      return "全量备份包已导出（仅供诊断排查），但未通过恢复校验，不能作为替换式恢复的回滚保护点。";
    }
    return isEncrypted
      ? "全量加密备份包 (.nxbk) 已生成并下载。"
      : "全量备份包 (.zip) 已生成并下载。";
  }, "全量备份包已生成并下载。");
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
    return nextEnabled ? "已开启自动私聊备份。" : "已关闭自动私聊备份。";
  }, "自动备份设置已更新。");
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
  const pass = backupPassphrase.value.trim();
  await runAction(async () => {
    await sendBackupToTelegramApi(pass);
    backupStatus.value = await getBackupStatusApi();
    return pass
      ? "已发送全量加密备份 (.nxbk) 至管理员 Telegram 私聊。"
      : "已发送全量备份 (.zip) 至管理员 Telegram 私聊。";
  }, "已发送全量备份至管理员 Telegram 私聊。");
}

async function handleClearBackupLogs(): Promise<void> {
  if (
    !window.confirm(
      "确定要清理历史备份与恢复过程日志吗？不会影响任何业务数据或已下载的备份文件。",
    )
  ) {
    return;
  }
  await runAction(async () => {
    const res = await clearBackupLogsApi();
    backupStatus.value = await getBackupStatusApi();
    return `已清理备份日志 ${res.deletedBackups} 条、恢复日志 ${res.deletedRestores} 条。`;
  }, "备份与恢复过程日志已清理。");
}

function handleRestoreFileSelect(event: Event): void {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  restorePreview.value = null;
  const reader = new FileReader();
  reader.onload = () => {
    const result = typeof reader.result === "string" ? reader.result : "";
    const commaIdx = result.indexOf(",");
    restoreFileBase64.value = commaIdx >= 0 ? result.slice(commaIdx + 1) : result;
  };
  reader.readAsDataURL(file);
}

async function handlePreviewRestore(): Promise<void> {
  await runAction(async () => {
    restorePreview.value = await previewRestoreApi({
      backupBase64: restoreFileBase64.value,
      keyPassphrase: restorePassphrase.value.trim() || undefined,
    });
  }, "备份包校验通过，请核对统计数据后决定是否执行替换恢复。");
}

async function handleCommitRestore(): Promise<void> {
  await runAction(async () => {
    const res = await commitRestoreApi({
      backupBase64: restoreFileBase64.value,
      keyPassphrase: restorePassphrase.value.trim() || undefined,
      checkpointBackupId: restoreCheckpointId.value,
      currentPassword: restoreConfirmPassword.value,
      confirmed: restoreConfirmChecked.value,
    });
    restoreCheckpointId.value = "";
    restoreConfirmPassword.value = "";
    restorePassphrase.value = "";
    restoreConfirmChecked.value = false;
    restorePreview.value = null;
    restoreFileBase64.value = "";
    if (restoreFileInputRef.value) {
      restoreFileInputRef.value.value = "";
    }
    emit("maintenanceChanged", res.maintenanceMode);
    backupStatus.value = await getBackupStatusApi();
    opsStatus.value = await getOpsStatus();
    return `恢复完成（批次 #${res.newEpoch}），已自动进入维护模式，核对无误后请手动退出。`;
  }, "替换式恢复已完成。");
}

async function handleFactoryReset(): Promise<void> {
  if (
    !window.confirm(
      "高危确认：即将清空全部业务数据、二维码与 Telegram 机器人配置并恢复出厂初始状态（仅保留当前登录密码）。确定继续吗？",
    )
  ) {
    return;
  }
  await runAction(async () => {
    const res = await resetSystemToInitialApi({
      currentPassword: factoryResetPassword.value,
      confirmed: factoryResetConfirmed.value,
    });
    factoryResetPassword.value = "";
    factoryResetConfirmed.value = false;
    restorePreview.value = null;
    restoreFileBase64.value = "";
    emit("maintenanceChanged", false);
    await loadAll();
    return `系统已恢复至初始状态（新代次 #${res.newEpoch}），全部业务数据与 Telegram 配置已清空。`;
  }, "系统已恢复至初始状态。");
}

function closeAllModals(): void {
  editingCurrency.value = null;
  editingPlatform.value = null;
  editingCategory.value = null;
  editingRegion.value = null;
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
        备份与恢复
      </button>
      <button
        type="button"
        class="tab"
        :class="{ 'tab-active': activeTab === 'security' }"
        @click="activeTab = 'security'"
      >
        安全与日志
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
              <input value="人民币 CNY" disabled />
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
            <label class="field" title="仅在登录页勾选「记住此设备」时生效；未勾选时默认关闭浏览器退出且 30 分钟无操作自动登出">
              <span>记住设备有效期（天）</span>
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
              <span>提前出账天数</span>
              <input
                v-model.number="prefForm.defaultLeadDays"
                type="number"
                min="0"
                max="90"
                :disabled="props.maintenanceMode"
              />
            </label>
            <label class="field">
              <span>收款截止提前天数</span>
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
          <button class="button button-small" type="submit" :disabled="saving || props.maintenanceMode">
            {{ saving ? "保存中..." : "保存默认设置" }}
          </button>
        </div>
      </form>

      <div class="divider" />

      <form class="inline-form" @submit.prevent="handleRestoreDefaults">
        <label class="field">
          <span>恢复业务默认设置（需验证当前管理员密码；不影响历史账单、余额或登录凭据）</span>
          <input
            v-model="restorePassword"
            type="password"
            placeholder="输入当前管理员密码以确认"
            required
            :disabled="props.maintenanceMode"
          />
        </label>
        <button
          class="button button-small button-warn"
          type="submit"
          :disabled="saving || props.maintenanceMode"
        >
          恢复默认设置
        </button>
      </form>
    </section>

    <!-- Tab 2: 基础资料（4 列统一对齐，均支持编辑 / 停用 / 弹窗内删除） -->
    <section v-if="activeTab === 'reference' && refData" class="stack">
      <div class="card row-between">
        <div>
          <h2 class="card-title">基础资料与内置图标</h2>
          <p class="subtitle">订阅、合租、资金与汇率共用以下资料；点击「编辑」可修改或删除未引用项。</p>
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
          <h3 class="card-title">全站币种清单（{{ refData.currencies.length }}）</h3>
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
            <div style="min-width: 0">
              <strong>{{ cur.symbol }} {{ cur.code }} · {{ cur.name }}</strong>
              <div v-if="cur.minorUnits !== 2" class="muted small">
                {{ cur.minorUnits === 0 ? "整数币种" : `${cur.minorUnits} 位小数` }}
              </div>
            </div>
            <div class="row-gap" style="flex-shrink: 0">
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
            <div class="row-gap" style="min-width: 0">
              <LocalIcon :name="p.effectiveIconKey" />
              <div style="min-width: 0">
                <strong>{{ p.name }}</strong>
                <div class="muted small">{{ iconLabel(p.effectiveIconKey) }}</div>
              </div>
            </div>
            <div class="row-gap" style="flex-shrink: 0">
              <button
                class="button button-small button-ghost"
                type="button"
                :disabled="saving || props.maintenanceMode"
                @click="openEditPlatform(p)"
              >
                编辑
              </button>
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
            <div class="row-gap" style="min-width: 0">
              <LocalIcon :name="c.iconKey" />
              <div style="min-width: 0">
                <strong>{{ c.name }}</strong>
                <div class="muted small">{{ iconLabel(c.iconKey) }}</div>
              </div>
            </div>
            <div class="row-gap" style="flex-shrink: 0">
              <button
                class="button button-small button-ghost"
                type="button"
                :disabled="saving || props.maintenanceMode"
                @click="openEditCategory(c)"
              >
                编辑
              </button>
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
            <div style="min-width: 0">
              <strong>{{ r.code }} · {{ r.name }}</strong>
            </div>
            <div class="row-gap" style="flex-shrink: 0">
              <button
                class="button button-small button-ghost"
                type="button"
                :disabled="saving || props.maintenanceMode"
                @click="openEditRegion(r)"
              >
                编辑
              </button>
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
      </div>
    </section>

    <!-- Tab 3: 参考汇率（账户实时加权平均优先 + 手工兜底，仅展示实际用到的外币） -->
    <section v-if="activeTab === 'rates' && refData" class="card stack">
      <div class="card-header">
        <div>
          <h2 class="card-title">实时参考汇率（{{ refData.effectiveRates.length }}）</h2>
          <p class="subtitle">
            仅展示业务中实际用到的外币；有充值或期初成本的币种自动按账户余额与实付人民币计算移动加权平均汇率，未充值外币可设置手工兜底汇率。
          </p>
        </div>
        <button
          class="button button-small"
          type="button"
          :disabled="saving || props.maintenanceMode"
          @click="openAddRateModalForCurrency()"
        >
          + 设置手工兜底汇率
        </button>
      </div>

      <div v-if="refData.effectiveRates.length === 0" class="muted">
        当前业务均使用本位币（{{ prefs?.baseCurrency ?? "CNY" }}），暂无外币汇率记录。
      </div>
      <div v-else class="stack">
        <div
          v-for="item in refData.effectiveRates"
          :key="item.currencyCode"
          class="list-item"
        >
          <div class="stack" style="gap: 0.2rem; flex: 1; min-width: 0">
            <div class="row-gap" style="flex-wrap: wrap">
              <strong class="tabular-nums">
                <template v-if="item.rateDecimal">
                  1 {{ formatCurrencyDisplay(item.currencyCode) }} = {{ item.rateDecimal }} {{ formatCurrencyDisplay(item.baseCurrency) }}
                </template>
                <template v-else>
                  {{ formatCurrencyDisplay(item.currencyCode) }} → {{ formatCurrencyDisplay(item.baseCurrency) }}（待设置）
                </template>
              </strong>
              <span
                :class="
                  item.source === 'weighted'
                    ? 'badge badge-ok'
                    : item.source === 'manual'
                      ? 'badge badge-muted'
                      : 'badge badge-degraded'
                "
              >
                {{
                  item.source === "weighted"
                    ? "账户加权"
                    : item.source === "manual"
                      ? "手工参考"
                      : "待设置"
                }}
              </span>
            </div>
            <div class="muted small tabular-nums">
              <template
                v-if="
                  item.source === 'weighted' &&
                    item.remainingNativeMinor !== null &&
                    item.remainingCostBaseMinor !== null
                "
              >
                当前余额：{{ formatMoneyByRef(item.remainingNativeMinor, item.currencyCode) }}
                · 成本池：{{ formatMoneyByRef(item.remainingCostBaseMinor, item.baseCurrency) }}
                <template v-if="item.updatedAt"> · 更新于 {{ formatLocalDateTime(item.updatedAt) }}</template>
              </template>
              <template v-else>
                {{ item.note }}<template v-if="item.updatedAt"> · 更新于 {{ formatLocalDateTime(item.updatedAt) }}</template>
              </template>
            </div>
          </div>
          <div class="actions-row">
            <button
              v-if="item.source !== 'weighted'"
              class="button button-small button-ghost"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="openAddRateModalForCurrency(item.currencyCode)"
            >
              {{ item.source === "manual" ? "修改" : "设置汇率" }}
            </button>
            <button
              v-if="item.manualRateId"
              class="button button-small button-danger"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="handleDeleteRate(item.manualRateId)"
            >
              删除手工汇率
            </button>
          </div>
        </div>
      </div>
    </section>

    <!-- Tab 4: 备份与恢复 -->
    <section v-if="activeTab === 'data'" class="stack">
      <!-- 全量备份与替换式恢复 -->
      <div class="card stack">
        <div class="card-header">
          <div>
            <h2 class="card-title">全量备份与替换式恢复</h2>
            <p class="subtitle">默认导出免密标准 .zip（可设任意密码加密为 .nxbk）；不含登录密码、会话及机器人凭据。</p>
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
              {{ backupPassphrase.trim() ? "导出加密备份 (.nxbk)" : "导出备份 (.zip)" }}
            </button>
          </div>
        </div>

        <div class="form-grid">
          <label class="field">
            <span>备份密码（选填，留空则不加密）</span>
            <input
              v-model="backupPassphrase"
              type="password"
              placeholder="留空导出 .zip；填写任意密码则加密导出 .nxbk"
            />
          </label>
          <div v-if="backupStatus" class="field">
            <span>自动私聊备份（默认关闭）</span>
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

        <div class="divider" />

        <!-- 替换式恢复 -->
        <div class="form-section">
          <h3 class="form-section-title">从备份包恢复（替换式）</h3>
          <p class="muted small" style="margin: 0">
            先在安全与维护中开启维护模式，再下载当前全量备份，确认文件已保存后执行替换。旧群按钮将在恢复后失效。
          </p>
          <div class="form-grid">
            <label class="field">
              <span>选择备份文件 (.zip / .nxbk)</span>
              <input
                ref="restoreFileInputRef"
                type="file"
                accept=".zip,.nxbk,application/zip,application/octet-stream"
                @change="handleRestoreFileSelect"
              />
            </label>
            <label class="field">
              <span>解密密码（仅加密包 .nxbk 需要，免密包留空）</span>
              <input
                v-model="restorePassphrase"
                type="password"
                placeholder="免密 .zip 无需填写"
              />
            </label>
          </div>
          <div class="actions-row">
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
              <div class="row-gap" style="flex-wrap: wrap">
                <strong>恢复包预览</strong>
                <span :class="restorePreview.encrypted ? 'badge badge-warn' : 'badge badge-muted'">
                  {{ restorePreview.encrypted ? "加密包 (.nxbk)" : "免密包 (.zip)" }}
                </span>
              </div>
              <span class="muted small">
                快照时间：{{ formatLocalDateTime(restorePreview.snapshotAt) }} ·
                数据库 v{{ restorePreview.schemaVersion }}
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
              <label class="field">
                <span>本次恢复前已下载的备份</span>
                <select v-model="restoreCheckpointId">
                  <option value="">请选择已确认保存的备份</option>
                  <option v-for="record in backupStatus?.backups.filter(b => b.backupKind === 'manual_download' && b.deliveryStatus === 'downloaded' && b.status === 'succeeded' && b.restoreValidated) ?? []" :key="record.id" :value="record.id">
                    {{ formatLocalDateTime(record.snapshotAt) }} · {{ record.id }}
                  </option>
                </select>
              </label>
              <label class="checkbox-row">
                <input v-model="restoreConfirmChecked" type="checkbox" />
                <span>已保存恢复前备份，确认替换当前业务数据（保留认证与会话）</span>
              </label>
            </div>
            <div>
              <button
                class="button button-small button-warn"
                type="button"
                :disabled="saving || !props.maintenanceMode || !restoreCheckpointId || !restoreConfirmChecked || !restoreConfirmPassword"
                @click="handleCommitRestore"
              >
                执行替换式恢复
              </button>
            </div>
          </div>
        </div>
      </div>

      <!-- 备份与恢复过程日志（按时间倒序合并展示，支持清理） -->
      <div class="card stack">
        <div class="card-header">
          <div>
            <h2 class="card-title">备份与恢复过程日志（{{ mergedBackupRestoreLogs.length }}）</h2>
            <p class="subtitle">按时间倒序合并记录每次备份导出、私聊投递与替换式恢复的执行结果。</p>
          </div>
          <div class="actions-row">
            <button
              class="button button-small button-ghost"
              type="button"
              :disabled="saving"
              @click="loadBackupStatus(false)"
            >
              刷新
            </button>
            <button
              class="button button-small button-danger"
              type="button"
              :disabled="saving || props.maintenanceMode || mergedBackupRestoreLogs.length === 0"
              @click="handleClearBackupLogs"
            >
              清理日志
            </button>
          </div>
        </div>

        <p v-if="mergedBackupRestoreLogs.length === 0" class="notice">
          暂无备份或恢复过程日志。
        </p>
        <div v-else class="stack list-scroll">
          <div v-for="entry in mergedBackupRestoreLogs" :key="entry.key" class="list-item">
            <div class="stack" style="gap: 0.2rem; flex: 1; min-width: 0">
              <div class="row-gap" style="flex-wrap: wrap">
                <strong class="tabular-nums">{{ formatLocalDateTime(entry.timestamp) }}</strong>
                <span class="badge badge-muted">{{ entry.typeLabel }}</span>
                <span :class="entry.ok ? 'badge badge-ok' : 'badge badge-err'">
                  {{ entry.statusLabel }}
                </span>
              </div>
              <div class="muted small tabular-nums">{{ entry.detailLine }}</div>
              <div v-if="entry.errorMessage" class="small" style="color: var(--err-text)">
                原因：{{ entry.errorMessage }}
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- 恢复系统初始状态（高危操作） -->
      <div class="card stack">
        <div>
          <h2 class="card-title">恢复系统初始状态</h2>
          <p class="subtitle">
            清空全部订阅、合租、成员、账单、资金流水、收款二维码、汇率及 Telegram 机器人配置与密钥，恢复默认设置与预置资料（仅保留当前管理员登录密码与会话）。操作不可撤销，建议先在上方导出备份。
          </p>
        </div>
        <div class="form-grid">
          <label class="field">
            <span>当前管理员密码</span>
            <input
              v-model="factoryResetPassword"
              type="password"
              autocomplete="current-password"
              placeholder="输入当前管理员密码以验证身份"
            />
          </label>
          <label class="checkbox-row">
            <input v-model="factoryResetConfirmed" type="checkbox" />
            <span>我已知晓将清空全部业务数据与 Telegram 配置并恢复出厂初始状态</span>
          </label>
        </div>
        <div>
          <button
            class="button button-small button-danger"
            type="button"
            :disabled="saving || !factoryResetConfirmed || !factoryResetPassword"
            @click="handleFactoryReset"
          >
            恢复系统初始状态
          </button>
        </div>
      </div>
    </section>

    <!-- Tab 5: 安全与日志 -->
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

        <!-- 系统运行状态与维护模式 -->
        <div class="card stack">
          <div>
            <h2 class="card-title">系统运行状态与维护模式</h2>
            <p class="subtitle">开启维护模式后将暂停所有业务写入与自动任务。</p>
          </div>
          <dl v-if="opsStatus" class="grid">
            <div class="item">
              <dt>系统与数据库版本</dt>
              <dd>
                v{{ opsStatus.appVersion }} · 数据库 v{{ opsStatus.schemaVersion }}
                <span
                  :class="
                    opsStatus.schemaVersion === opsStatus.expectedSchemaVersion
                      ? 'badge badge-ok'
                      : 'badge badge-err'
                  "
                  style="margin-left: 0.35rem"
                >
                  {{ opsStatus.schemaVersion === opsStatus.expectedSchemaVersion ? "正常" : "待升级" }}
                </span>
              </dd>
            </div>
            <div class="item">
              <dt>系统维护模式</dt>
              <dd>
                <span :class="props.maintenanceMode ? 'badge badge-degraded' : 'badge badge-ok'">
                  {{ props.maintenanceMode ? "维护中（暂停写入）" : "正常运行" }}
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
              {{ props.maintenanceMode ? "退出维护模式" : "开启维护模式（暂停写入）" }}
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

      <!-- 运维诊断与操作日志（列表风格） -->
      <div class="card stack">
        <div class="card-header">
          <div>
            <h2 class="card-title">运维诊断与关键操作日志</h2>
            <p class="subtitle">短期日志清理仅移除 30 天前过期会话与已完结任务，长期操作日志永久保留。</p>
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
          <h3 class="form-section-title">最近操作记录（{{ auditEvents.length }}）</h3>
          <div class="row-gap">
            <input
              v-model="auditActionFilter"
              placeholder="按关键词筛选..."
              style="width: 190px"
              @keyup.enter="loadAuditEvents(false)"
            />
            <button
              class="button button-small button-ghost"
              type="button"
              @click="loadAuditEvents(false)"
            >
              查询日志
            </button>
          </div>
        </div>

        <div v-if="auditEvents.length === 0" class="muted">暂无匹配的操作记录。</div>
        <div v-else class="stack list-scroll">
          <div v-for="ev in auditEvents" :key="ev.id" class="list-item">
            <div class="stack" style="gap: 0.15rem; flex: 1; min-width: 0">
              <div class="row-gap" style="flex-wrap: wrap">
                <strong>{{ auditActionLabel(ev.action) }}</strong>
                <span class="badge badge-muted">{{ auditActorLabel(ev.actor) }}</span>
                <span class="muted small tabular-nums">{{ formatLocalDateTime(ev.createdAt) }}</span>
              </div>
              <div class="muted small">{{ ev.summary }}</div>
            </div>
          </div>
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
                <option :value="2">2 位小数（默认）</option>
                <option :value="0">0 位小数（整数）</option>
                <option :value="3">3 位小数</option>
              </select>
            </label>
          </div>
          <div class="actions-row">
            <button class="button button-small" type="submit" :disabled="saving || props.maintenanceMode">
              保存币种
            </button>
            <button
              class="button button-small button-ghost"
              type="button"
              @click="showAddCurrencyModal = false"
            >
              取消
            </button>
          </div>
        </form>
      </div>
    </div>

    <!-- 弹窗：编辑币种（含左下角安全删除） -->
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
            <span>币种代码与精度（创建后不可变更）</span>
            <div class="field-static">
              {{ editingCurrency.code }} · {{ editingCurrency.minorUnits === 0 ? "整数币种" : `${editingCurrency.minorUnits} 位小数` }}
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
          <div class="row-between">
            <button
              class="button button-small button-danger"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="handleDeleteCurrency(editingCurrency)"
            >
              删除币种
            </button>
            <div class="actions-row">
              <button class="button button-small" type="submit" :disabled="saving || props.maintenanceMode">
                保存修改
              </button>
              <button
                class="button button-small button-ghost"
                type="button"
                @click="editingCurrency = null"
              >
                取消
              </button>
            </div>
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
            <button class="button button-small" type="submit" :disabled="saving || props.maintenanceMode">
              保存平台
            </button>
            <button
              class="button button-small button-ghost"
              type="button"
              @click="showAddPlatformModal = false"
            >
              取消
            </button>
          </div>
        </form>
      </div>
    </div>

    <!-- 弹窗：编辑平台（含左下角安全删除） -->
    <div
      v-if="editingPlatform && refData"
      class="modal-backdrop"
      @click.self="editingPlatform = null"
    >
      <div class="modal-dialog">
        <div class="modal-header">
          <strong>编辑平台 · {{ editingPlatform.name }}</strong>
          <button
            type="button"
            class="button button-ghost button-small"
            aria-label="关闭"
            @click="editingPlatform = null"
          >
            ✕
          </button>
        </div>
        <form class="modal-body" @submit.prevent="handleSavePlatformEdit">
          <div class="form-grid">
            <label class="field">
              <span>平台名称 *</span>
              <input v-model="editPlatformForm.name" required :disabled="props.maintenanceMode" />
            </label>
            <label class="field">
              <span>所属分类（用于默认图标）</span>
              <select v-model="editPlatformForm.categoryId" :disabled="props.maintenanceMode">
                <option value="">未分类（使用默认图标）</option>
                <option v-for="c in refData.categories" :key="c.id" :value="c.id">
                  {{ c.name }}
                </option>
              </select>
            </label>
          </div>
          <div class="row-between">
            <button
              class="button button-small button-danger"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="handleDeletePlatform(editingPlatform)"
            >
              删除平台
            </button>
            <div class="actions-row">
              <button class="button button-small" type="submit" :disabled="saving || props.maintenanceMode">
                保存修改
              </button>
              <button
                class="button button-small button-ghost"
                type="button"
                @click="editingPlatform = null"
              >
                取消
              </button>
            </div>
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
            <button class="button button-small" type="submit" :disabled="saving || props.maintenanceMode">
              保存分类
            </button>
            <button
              class="button button-small button-ghost"
              type="button"
              @click="showAddCategoryModal = false"
            >
              取消
            </button>
          </div>
        </form>
      </div>
    </div>

    <!-- 弹窗：编辑分类（含左下角安全删除） -->
    <div
      v-if="editingCategory"
      class="modal-backdrop"
      @click.self="editingCategory = null"
    >
      <div class="modal-dialog">
        <div class="modal-header">
          <strong>编辑分类 · {{ editingCategory.name }}</strong>
          <button
            type="button"
            class="button button-ghost button-small"
            aria-label="关闭"
            @click="editingCategory = null"
          >
            ✕
          </button>
        </div>
        <form class="modal-body" @submit.prevent="handleSaveCategoryEdit">
          <div class="form-grid">
            <label class="field">
              <span>分类名称 *</span>
              <input v-model="editCategoryForm.name" required :disabled="props.maintenanceMode" />
            </label>
            <label class="field">
              <span>内置图标</span>
              <select v-model="editCategoryForm.iconKey" :disabled="props.maintenanceMode">
                <option v-for="icon in LOCAL_ICON_KEYS" :key="icon" :value="icon">
                  {{ iconLabel(icon) }}
                </option>
              </select>
            </label>
          </div>
          <div class="row-between">
            <button
              class="button button-small button-danger"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="handleDeleteCategory(editingCategory)"
            >
              删除分类
            </button>
            <div class="actions-row">
              <button class="button button-small" type="submit" :disabled="saving || props.maintenanceMode">
                保存修改
              </button>
              <button
                class="button button-small button-ghost"
                type="button"
                @click="editingCategory = null"
              >
                取消
              </button>
            </div>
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
            <button class="button button-small" type="submit" :disabled="saving || props.maintenanceMode">
              保存地区
            </button>
            <button
              class="button button-small button-ghost"
              type="button"
              @click="showAddRegionModal = false"
            >
              取消
            </button>
          </div>
        </form>
      </div>
    </div>

    <!-- 弹窗：编辑地区（含左下角安全删除） -->
    <div
      v-if="editingRegion"
      class="modal-backdrop"
      @click.self="editingRegion = null"
    >
      <div class="modal-dialog">
        <div class="modal-header">
          <strong>编辑地区 · {{ editingRegion.code }}</strong>
          <button
            type="button"
            class="button button-ghost button-small"
            aria-label="关闭"
            @click="editingRegion = null"
          >
            ✕
          </button>
        </div>
        <form class="modal-body" @submit.prevent="handleSaveRegionEdit">
          <div class="field">
            <span>地区代码（创建后不可变更）</span>
            <div class="field-static">{{ editingRegion.code }}</div>
          </div>
          <label class="field">
            <span>地区名称 *</span>
            <input v-model="editRegionForm.name" required :disabled="props.maintenanceMode" />
          </label>
          <div class="row-between">
            <button
              class="button button-small button-danger"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="handleDeleteRegion(editingRegion)"
            >
              删除地区
            </button>
            <div class="actions-row">
              <button class="button button-small" type="submit" :disabled="saving || props.maintenanceMode">
                保存修改
              </button>
              <button
                class="button button-small button-ghost"
                type="button"
                @click="editingRegion = null"
              >
                取消
              </button>
            </div>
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
            <button class="button button-small" type="submit" :disabled="saving || props.maintenanceMode">
              保存汇率
            </button>
            <button
              class="button button-small button-ghost"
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
