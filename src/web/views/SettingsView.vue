<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from "vue";
import { LOCAL_ICON_KEYS } from "../../domain/system/referenceSeed";
import type {
  AuditEventItem,
  BackupModuleStatusData,
  CsvImportPreviewResult,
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
  getCsrfToken,
  createCategoryItem,
  createCurrencyItem,
  createPlatformItem,
  createRegionItem,
  deleteCurrencyItem,
  deleteExchangeRateItem,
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

type SettingsTab = "general" | "reference" | "rates" | "security";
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
    errorMessage.value = err instanceof ApiClientError ? err.message : "加载设置失败。";
  } finally {
    loading.value = false;
  }
}

async function runAction(fn: () => Promise<void>, okMsg: string): Promise<void> {
  errorMessage.value = null;
  notice.value = null;
  saving.value = true;
  try {
    await fn();
    notice.value = okMsg;
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "操作失败，请重试。";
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
  }, "已恢复业务默认设置（历史记录与安全凭据未受影响）。");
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
      name: newCategory.name,
      iconKey: newCategory.iconKey,
      sortOrder: newCategory.sortOrder,
    });
    newCategory.name = "";
  }, "分类已新增。");
}

async function handleToggleCategory(id: string, currentActive: boolean): Promise<void> {
  await runAction(async () => {
    refData.value = await updateCategoryItem(id, { isActive: !currentActive });
  }, currentActive ? "分类已停用。" : "分类已启用。");
}

async function handleAddPlatform(): Promise<void> {
  await runAction(async () => {
    refData.value = await createPlatformItem({
      name: newPlatform.name,
      categoryId: newPlatform.categoryId || null,
      iconKey: newPlatform.iconKey || null,
      sortOrder: newPlatform.sortOrder,
    });
    newPlatform.name = "";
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
      code: newCurrency.code,
      name: newCurrency.name,
      symbol: newCurrency.symbol,
      minorUnits: newCurrency.minorUnits,
      sortOrder: newCurrency.sortOrder,
    });
    newCurrency.code = "";
    newCurrency.name = "";
    newCurrency.symbol = "";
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
      name: editCurrencyForm.name,
      symbol: editCurrencyForm.symbol,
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
      code: newRegion.code,
      name: newRegion.name,
      sortOrder: newRegion.sortOrder,
    });
    newRegion.code = "";
    newRegion.name = "";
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
      rateDecimal: newRate.rateDecimal,
      note: newRate.note,
    });
    newRate.rateDecimal = "";
    newRate.note = "";
  }, "参考汇率已保存（仅作参考，不修改历史资金记录）。");
}

async function handleDeleteRate(id: string): Promise<void> {
  await runAction(async () => {
    refData.value = await deleteExchangeRateItem(id);
  }, "参考汇率已移除。");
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
  }, props.maintenanceMode ? "已退出只读维护模式。" : "已开启只读维护模式。");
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
  }, "已完成 CSV 行级校验与重复检查。");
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
    notice.value = `导入完成：新增 ${res.createdCount}，重复跳过 ${res.skippedCount}，错误 ${res.errorCount}。`;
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
    notice.value = `清理完成：过期会话 ${res.deletedSessions} 条，30 天前已完结任务记录 ${res.deletedJobRuns} 条。`;
  }, "短期日志清理完成（长期审计与防重记录已保留）。");
}

async function loadAuditEvents(): Promise<void> {
  await runAction(async () => {
    auditEvents.value = await listAuditEventsApi({
      action: auditActionFilter.value.trim() || undefined,
      limit: 50,
    });
  }, "审计日志已刷新。");
}

const backupStatus = ref<BackupModuleStatusData | null>(null);
const backupPassphrase = ref("");
const restoreFileBase64 = ref("");
const restorePreview = ref<RestorePreviewResult | null>(null);
const restoreConfirmChecked = ref(false);
const restoreConfirmPassword = ref("");

async function loadBackupStatus(): Promise<void> {
  await runAction(async () => {
    backupStatus.value = await getBackupStatusApi();
  }, "备份与恢复状态已加载。");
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
  }, "全量加密备份包已生成并下载。");
}

async function handleToggleAutoBackup(): Promise<void> {
  if (!backupStatus.value) return;
  await runAction(async () => {
    await updateBackupScheduleApi({
      autoBackupEnabled: !backupStatus.value?.schedule.autoBackupEnabled,
      frequency: backupStatus.value?.schedule.frequency ?? "weekly",
    });
    backupStatus.value = await getBackupStatusApi();
  }, "自动加密备份配置已更新。");
}

async function handleSendBackupDm(): Promise<void> {
  await runAction(async () => {
    await sendBackupToTelegramApi(backupPassphrase.value.trim() || undefined);
    backupStatus.value = await getBackupStatusApi();
  }, "已发送加密全量备份至管理员 Telegram 私聊。");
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
  }, "备份包校验通过，请核对预览统计后决定是否替换恢复。");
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
    notice.value = `恢复完成：新代次 Epoch ${res.newEpoch}，已自动锁定只读维护态，请核实后手工解除。`;
  }, "替换式恢复执行完成。");
}

function handleEscKey(e: KeyboardEvent): void {
  if (e.key === "Escape" && editingCurrency.value) {
    editingCurrency.value = null;
  }
}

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
        :class="{ 'tab-active': activeTab === 'security' }"
        @click="activeTab = 'security'"
      >
        安全与维护
      </button>
    </div>

    <div v-if="errorMessage" class="error-box">{{ errorMessage }}</div>
    <div v-if="notice" class="ok-box">{{ notice }}</div>
    <div v-if="loading" class="card">正在加载系统设置...</div>

    <section v-if="activeTab === 'general' && prefs" class="card stack">
      <div class="card-header">
        <h2 class="card-title">一般设置与全局业务默认值</h2>
        <span class="muted">版本 v{{ prefs.version }}</span>
      </div>

      <form class="form-grid" @submit.prevent="savePreferences">
        <label class="field">
          <span>界面语言</span>
          <input value="简体中文 (zh-CN)" disabled />
        </label>

        <label class="field">
          <span>默认时区 (IANA)</span>
          <input v-model="prefForm.timezone" :disabled="props.maintenanceMode" required />
        </label>

        <label class="field">
          <span>本位币</span>
          <select v-model="prefForm.baseCurrency" :disabled="props.maintenanceMode">
            <option v-for="c in activeCurrencies" :key="c.code" :value="c.code">
              {{ c.code }} · {{ c.name }} ({{ c.symbol }})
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
          <span>会话有效期（天）</span>
          <input
            v-model.number="prefForm.sessionTtlDays"
            type="number"
            min="1"
            max="90"
            :disabled="props.maintenanceMode"
          />
        </label>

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
          <span>默认合租审核模式</span>
          <select v-model="prefForm.defaultTrustMode" :disabled="props.maintenanceMode">
            <option value="trust">信任模式（默认）</option>
            <option value="review">审核模式</option>
          </select>
        </label>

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
          <span>日常提醒时间 (HH:MM)</span>
          <input
            v-model="prefForm.defaultDailyNotifyTime"
            pattern="^([01]\d|2[0-3]):[0-5]\d$"
            :disabled="props.maintenanceMode"
          />
        </label>

        <label class="field">
          <span>默认预测窗口（天）</span>
          <input
            v-model.number="prefForm.defaultForecastDays"
            type="number"
            min="1"
            max="365"
            :disabled="props.maintenanceMode"
          />
        </label>

        <div class="actions-row full-span">
          <button
            class="button"
            type="submit"
            :disabled="saving || props.maintenanceMode"
          >
            {{ saving ? "保存中..." : "保存默认设置" }}
          </button>
        </div>
      </form>

      <div class="divider" />

      <form class="inline-form" @submit.prevent="handleRestoreDefaults">
        <label class="field">
          <span>恢复业务默认设置（需二次验证密码；不影响账单、余额或安全凭据）</span>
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

    <section v-if="activeTab === 'reference' && refData" class="stack">
      <div class="card row-between">
        <div>
          <h2 class="card-title">基础资料与本地默认图标</h2>
          <p class="muted">仅使用内置 SVG 图标，不向外部请求图标资源；引用或预置项优先停用而非硬删。</p>
        </div>
        <button
          class="button button-ghost"
          type="button"
          :disabled="saving || props.maintenanceMode"
          @click="handleSeedDefaults"
        >
          补缺默认预置资料
        </button>
      </div>

      <div class="card stack">
        <h3 class="card-title">平台档案 ({{ refData.platforms.length }})</h3>
        <form class="inline-form" @submit.prevent="handleAddPlatform">
          <input
            v-model="newPlatform.name"
            placeholder="新平台名称"
            required
            :disabled="props.maintenanceMode"
          />
          <select v-model="newPlatform.categoryId" :disabled="props.maintenanceMode">
            <option value="">默认分类（未分类用“其他”图标）</option>
            <option v-for="c in refData.categories" :key="c.id" :value="c.id">
              {{ c.name }}
            </option>
          </select>
          <button class="button" type="submit" :disabled="saving || props.maintenanceMode">
            新增平台
          </button>
        </form>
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
                <div class="muted small">{{ p.effectiveIconKey }}</div>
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

      <div class="card stack">
        <h3 class="card-title">订阅分类 ({{ refData.categories.length }})</h3>
        <form class="inline-form" @submit.prevent="handleAddCategory">
          <input
            v-model="newCategory.name"
            placeholder="新分类名称"
            required
            :disabled="props.maintenanceMode"
          />
          <select v-model="newCategory.iconKey" :disabled="props.maintenanceMode">
            <option v-for="icon in LOCAL_ICON_KEYS" :key="icon" :value="icon">
              图标: {{ icon }}
            </option>
          </select>
          <button class="button" type="submit" :disabled="saving || props.maintenanceMode">
            新增分类
          </button>
        </form>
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
                <div class="muted small">{{ c.iconKey }}</div>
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

      <div class="card stack">
        <div>
          <h3 class="card-title">全站币种清单 ({{ refData.currencies.length }})</h3>
          <p class="muted small" style="margin: 0.2rem 0 0">
            订阅、合租、支付账户与汇率共用此清单；可随时自助新增、编辑、停用或删除未引用币种。
          </p>
        </div>
        <form class="inline-form" @submit.prevent="handleAddCurrency">
          <input
            v-model="newCurrency.code"
            placeholder="ISO代码 (如 KRW)"
            maxlength="3"
            required
            :disabled="props.maintenanceMode"
          />
          <input
            v-model="newCurrency.name"
            placeholder="名称 (如 韩元)"
            required
            :disabled="props.maintenanceMode"
          />
          <input
            v-model="newCurrency.symbol"
            placeholder="符号 (如 ₩)"
            required
            :disabled="props.maintenanceMode"
          />
          <select v-model.number="newCurrency.minorUnits" :disabled="props.maintenanceMode">
            <option :value="2">2 位小数</option>
            <option :value="0">0 位小数</option>
            <option :value="3">3 位小数</option>
          </select>
          <button class="button" type="submit" :disabled="saving || props.maintenanceMode">
            新增币种
          </button>
        </form>
        <div class="list-grid">
          <div
            v-for="cur in refData.currencies"
            :key="cur.code"
            class="list-item"
            :class="{ inactive: !cur.isActive }"
          >
            <div>
              <strong>{{ cur.symbol }} {{ cur.code }} · {{ cur.name }}</strong>
              <div class="muted small">精度 {{ cur.minorUnits }} 位 · 排序 {{ cur.sortOrder }}</div>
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

      <div class="card stack">
        <h3 class="card-title">订阅地区 ({{ refData.regions.length }})</h3>
        <form class="inline-form" @submit.prevent="handleAddRegion">
          <input
            v-model="newRegion.code"
            placeholder="地区代码 (如 MY)"
            required
            :disabled="props.maintenanceMode"
          />
          <input
            v-model="newRegion.name"
            placeholder="地区名称 (如 马来西亚)"
            required
            :disabled="props.maintenanceMode"
          />
          <button class="button" type="submit" :disabled="saving || props.maintenanceMode">
            新增地区
          </button>
        </form>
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

    <section v-if="activeTab === 'rates' && refData" class="card stack">
      <div>
        <h2 class="card-title">手动参考汇率</h2>
        <p class="muted">
          遵循 <code>1 源币种 = 汇率 目标币种</code>，仅作当前参考折算，不自动拉取外部汇率，也不重算历史资金快照。
        </p>
      </div>

      <form class="inline-form" @submit.prevent="handleUpsertRate">
        <select v-model="newRate.fromCurrency" :disabled="props.maintenanceMode">
          <option v-for="c in activeCurrencies" :key="c.code" :value="c.code">
            {{ c.code }}
          </option>
        </select>
        <span>→</span>
        <select v-model="newRate.toCurrency" :disabled="props.maintenanceMode">
          <option v-for="c in activeCurrencies" :key="c.code" :value="c.code">
            {{ c.code }}
          </option>
        </select>
        <input
          v-model="newRate.rateDecimal"
          placeholder="汇率（如 7.25）"
          required
          :disabled="props.maintenanceMode"
        />
        <input
          v-model="newRate.note"
          placeholder="备注（选填）"
          :disabled="props.maintenanceMode"
        />
        <button class="button" type="submit" :disabled="saving || props.maintenanceMode">
          保存汇率
        </button>
      </form>

      <div v-if="refData.exchangeRates.length === 0" class="muted">
        暂无手动参考汇率；系统不会把缺失折算伪装成 0。
      </div>
      <div v-else class="stack">
        <div
          v-for="rate in refData.exchangeRates"
          :key="rate.id"
          class="list-item"
        >
          <div>
            <strong>1 {{ rate.fromCurrency }} = {{ rate.rateDecimal }} {{ rate.toCurrency }}</strong>
            <div class="muted small">
              更新：{{ rate.updatedAt }} {{ rate.note ? `· ${rate.note}` : "" }}
            </div>
          </div>
          <button
            class="button button-small button-warn"
            type="button"
            :disabled="saving || props.maintenanceMode"
            @click="handleDeleteRate(rate.id)"
          >
            删除
          </button>
        </div>
      </div>
    </section>

    <section v-if="activeTab === 'security'" class="stack">
      <div class="card stack">
        <h2 class="card-title">修改管理员密码</h2>
        <p class="muted">修改成功后将立即撤销全部既有会话并轮换当前会话。</p>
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
              class="button"
              type="submit"
              :disabled="saving || props.maintenanceMode"
            >
              更新密码
            </button>
          </div>
        </form>
      </div>

      <div class="card stack">
        <h2 class="card-title">会话控制与只读维护门禁</h2>
        <div v-if="opsStatus" class="grid">
          <div class="item">
            <dt>应用 / Schema 版本</dt>
            <dd>{{ opsStatus.appVersion }} · v{{ opsStatus.schemaVersion }} / v{{ opsStatus.expectedSchemaVersion }}</dd>
          </div>
          <div class="item">
            <dt>运行代次 (Epoch)</dt>
            <dd>{{ opsStatus.runtimeEpoch ?? "-" }}</dd>
          </div>
          <div class="item">
            <dt>维护模式</dt>
            <dd>{{ props.maintenanceMode ? "已开启（只读）" : "正常可写" }}</dd>
          </div>
        </div>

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
            class="button button-warn"
            type="button"
            :disabled="saving || !securityActionPassword"
            @click="handleToggleMaintenance"
          >
            {{ props.maintenanceMode ? "退出只读维护模式" : "进入只读维护模式" }}
          </button>
          <button
            class="button button-ghost"
            type="button"
            :disabled="saving || !securityActionPassword"
            @click="handleRevokeAllSessions"
          >
            清除全部会话并下线
          </button>
        </div>
      </div>
    </section>

    <!-- S05: CSV 导入导出、脱敏诊断导出、审计查询与短期清理 -->
    <section class="card stack">
      <div class="card-header">
        <h2 class="card-title">数据导入导出与运维审计</h2>
        <div class="row-gap">
          <a class="button button-small button-ghost" href="/api/v1/imports/subscriptions/template">
            下载订阅 CSV 模板
          </a>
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

      <div class="stack">
        <strong>按数据集导出 CSV（UTF-8 BOM，防公式注入）</strong>
        <div class="row-gap">
          <a class="button button-small button-ghost" href="/api/v1/exports/csv?dataset=subscriptions">导出订阅</a>
          <a class="button button-small button-ghost" href="/api/v1/exports/csv?dataset=memberships">导出合租关系</a>
          <a class="button button-small button-ghost" href="/api/v1/exports/csv?dataset=bills">导出账单</a>
          <a class="button button-small button-ghost" href="/api/v1/exports/csv?dataset=settlements">导出收付款</a>
          <a class="button button-small button-ghost" href="/api/v1/exports/csv?dataset=ledger">导出账户流水</a>
          <a class="button button-small button-ghost" href="/api/v1/exports/csv?dataset=finance_summary">导出财务汇总</a>
        </div>
      </div>

      <div class="stack">
        <strong>基础订阅 CSV 导入（仅建订阅计划，不补历史账单）</strong>
        <input type="file" accept=".csv,text/csv" @change="handleCsvFileSelect" />
        <textarea
          v-model="csvImportText"
          rows="4"
          placeholder="粘贴或选择 CSV 内容..."
        />
        <div class="row-gap">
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
            确认导入 ({{ csvPreview.validCount }} 条有效)
          </button>
        </div>
        <div v-if="csvPreview" class="notice">
          总计 {{ csvPreview.totalRows }} 行：有效 {{ csvPreview.validCount }} · 重复跳过 {{ csvPreview.duplicateCount }} · 错误 {{ csvPreview.errorCount }}
          <div v-for="r in csvPreview.rows.filter((x) => x.status !== 'valid').slice(0, 10)" :key="r.rowNumber" class="muted">
            第 {{ r.rowNumber }} 行 ({{ r.status }}): {{ r.message }}
          </div>
        </div>
      </div>

      <div class="stack">
        <div class="row-between">
          <strong>关键业务审计检索</strong>
          <div class="row-gap">
            <input v-model="auditActionFilter" placeholder="按 action 过滤..." style="width: 180px" />
            <button class="button button-small button-ghost" type="button" @click="loadAuditEvents">
              查询审计
            </button>
          </div>
        </div>
        <div v-if="auditEvents.length > 0" class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>时间 (UTC)</th>
                <th>操作者</th>
                <th>Action</th>
                <th>摘要</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="ev in auditEvents" :key="ev.id">
                <td><code>{{ ev.createdAt }}</code></td>
                <td>{{ ev.actor }}</td>
                <td><code>{{ ev.action }}</code></td>
                <td>{{ ev.summary }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <!-- S06: 全量加密备份与替换式恢复 -->
    <section class="card stack">
      <div class="card-header">
        <h2 class="card-title">全量加密备份与替换式恢复</h2>
        <div class="row-gap">
          <button class="button button-small button-ghost" type="button" @click="loadBackupStatus">
            刷新备份状态
          </button>
          <button class="button button-small" type="button" :disabled="saving" @click="handleExportEncryptedBackup">
            导出加密备份 (.nxbk)
          </button>
          <button
            class="button button-small button-ghost"
            type="button"
            :disabled="saving"
            @click="handleSendBackupDm"
          >
            加密发送至管理员私聊
          </button>
        </div>
      </div>

      <div class="form-grid">
        <label class="field">
          <span>独立备份加密/解密密钥（可选覆盖，至少 16 位；不填写则使用部署 Secret）</span>
          <input
            v-model="backupPassphrase"
            type="password"
            placeholder="建议独立离线保管，与登录密码分开"
          />
        </label>
        <div v-if="backupStatus" class="field">
          <span>自动私聊备份（默认关）</span>
          <div class="row-gap">
            <button
              class="button button-small button-ghost"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="handleToggleAutoBackup"
            >
              {{ backupStatus.schedule.autoBackupEnabled ? `已开启 (${backupStatus.schedule.frequency})` : "已关闭（点击开启）" }}
            </button>
            <span class="muted">恢复状态：{{ backupStatus.restoreState }}</span>
          </div>
        </div>
      </div>

      <div class="stack">
        <strong>替换式恢复（需预览校验、二次确认及管理员密码，恢复后将生成新代次并保持维护态）</strong>
        <input type="file" accept=".nxbk,application/octet-stream" @change="handleRestoreFileSelect" />
        <div class="row-gap">
          <button
            class="button button-small button-ghost"
            type="button"
            :disabled="saving || !restoreFileBase64"
            @click="handlePreviewRestore"
          >
            校验并预览恢复包
          </button>
        </div>

        <div v-if="restorePreview" class="notice stack">
          <div>
            快照时间：{{ restorePreview.snapshotAt }} · Schema v{{ restorePreview.schemaVersion }} · 原代次 Epoch {{ restorePreview.sourceEpoch }}
          </div>
          <div class="muted">
            表记录统计：{{ JSON.stringify(restorePreview.counts) }}
          </div>
          <div v-for="w in restorePreview.warnings" :key="w" class="warn-box">{{ w }}</div>
          <div class="form-grid">
            <label class="field">
              <span>管理员密码二次确认</span>
              <input v-model="restoreConfirmPassword" type="password" placeholder="输入当前管理员密码" />
            </label>
            <label class="row-gap">
              <input v-model="restoreConfirmChecked" type="checkbox" style="width: auto" />
              <span>确认以替换方式覆盖当前业务数据（保留认证与会话，旧 TG 按钮将作废）</span>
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
    </section>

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
            <span>ISO 代码与小数精度（创建后不可变更）</span>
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
          <div class="row-gap">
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
  </div>
</template>
