<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from "vue";
import type {
  CarItem,
  JobRunItem,
  MessageTemplateConfig,
  MessageTheme,
  NotificationRulesConfig,
  OutboxEventItem,
  OutboxStatus,
  QrAssetItem,
  RenderedBatchPreview,
  TelegramDiagnosticsResult,
  TelegramDiscoveryItem,
  TelegramModuleStatusData,
  TelegramTargetItem,
} from "../../shared/api";
import { ApiClientError } from "../api/client";
import { listCarsApi } from "../api/s02";
import { listQrAssetsApi, uploadQrAssetApi } from "../api/s03";
import {
  clearTelegramAdminBindingApi,
  createTelegramBindCodeApi,
  createTelegramTargetApi,
  getCarNotificationConfigApi,
  getMessageTemplateApi,
  getNotificationRulesApi,
  getTelegramStatusApi,
  listJobRunsApi,
  listOutboxEventsApi,
  listTelegramDiscoveriesApi,
  listTelegramTargetsApi,
  previewMessageTemplateApi,
  resolveOutboxEventApi,
  restoreDefaultMessageTemplateApi,
  retryOutboxEventApi,
  runManualOpsJobApi,
  runTelegramDiagnosticsApi,
  saveCarNotificationConfigApi,
  sendTargetRegisterPromptApi,
  testSendMessageTemplateApi,
  toggleAutomationPausedApi,
  updateMessageTemplateApi,
  updateNotificationRulesApi,
  updateTelegramSettingsApi,
  updateTelegramTargetApi,
} from "../api/s04";
import FloatingNotice from "../components/FloatingNotice.vue";

const props = defineProps<{
  maintenanceMode: boolean;
  automationPaused: boolean;
}>();

const emit = defineEmits<{
  "automation-changed": [paused: boolean];
}>();

type NotifyTab = "bot" | "rules" | "queue";
const activeTab = ref<NotifyTab>("bot");

const loading = ref(false);
const saving = ref(false);
const errorMessage = ref<string | null>(null);
const notice = ref<string | null>(null);

const statusData = ref<TelegramModuleStatusData | null>(null);
const targets = ref<TelegramTargetItem[]>([]);
const discoveries = ref<TelegramDiscoveryItem[]>([]);
const cars = ref<CarItem[]>([]);
const qrAssets = ref<QrAssetItem[]>([]);
const outbox = ref<OutboxEventItem[]>([]);
const jobRuns = ref<JobRunItem[]>([]);
const diagnostics = ref<TelegramDiagnosticsResult | null>(null);

const bindCodeResult = ref<{ code: string; expiresAt: string } | null>(null);

const showAddTargetModal = ref(false);
const targetForm = reactive({
  chatId: "",
  topicId: "",
  chatType: "supergroup" as "group" | "supergroup" | "private",
  title: "",
  topicTitle: "",
});

const selectedCarId = ref("");
const carConfigForm = reactive({
  targetId: "",
  qrAssetIds: [] as string[],
  themeOverride: "" as "" | MessageTheme,
  pinBillOverride: "" as "" | "true" | "false",
  customTitle: "",
  customOpening: "",
  customClosing: "",
  customSalutation: "",
  hideOptionalSummary: false,
  notifyEnabled: true,
});

const rulesForm = ref<NotificationRulesConfig | null>(null);
const templateForm = ref<MessageTemplateConfig | null>(null);
const previewResult = ref<RenderedBatchPreview | null>(null);

const mergeQrLabel = ref("合租多码合并图");
const mergePreviewUrl = ref<string | null>(null);

const pendingQueueTotal = computed(() => {
  if (!statusData.value) return 0;
  const c = statusData.value.outboxCounts;
  return c.pending + c.leased + c.retry + c.unknown + c.dead;
});

const attentionQueueCount = computed(() => {
  if (!statusData.value) return 0;
  const c = statusData.value.outboxCounts;
  return c.unknown + c.dead;
});

function formatLocalDateTime(iso: string | null | undefined): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function discoverySourceLabel(source: TelegramDiscoveryItem["source"]): string {
  switch (source) {
    case "discovery":
      return "入群发现";
    case "interaction":
      return "按钮交互";
    case "registration":
      return "自助登记";
  }
}

function outboxStatusLabel(status: OutboxStatus): string {
  switch (status) {
    case "pending":
      return "待发送";
    case "leased":
      return "发送中";
    case "sent":
      return "已送达";
    case "retry":
      return "待重试";
    case "unknown":
      return "结果未知";
    case "dead":
      return "发送失败";
    case "cancelled":
      return "已取消";
  }
}

function outboxStatusBadgeClass(status: OutboxStatus): string {
  switch (status) {
    case "sent":
      return "badge badge-ok";
    case "retry":
    case "unknown":
      return "badge badge-degraded";
    case "dead":
      return "badge badge-err";
    default:
      return "badge badge-muted";
  }
}

function outboxEventTypeLabel(eventType: string): string {
  const map: Record<string, string> = {
    bill_batch_sync: "合租账单群同步",
    bill_batch_created: "合租首次出账通知",
    car_bill_notify: "合租账单通知",
    bill_reminder: "合租账单催款",
    overdue_reminder: "逾期账单催款",
    renewal_reminder: "平台续费提醒",
    low_balance_alert: "账户余额缺口预警",
    claim_pending_alert: "付款待审核提醒",
    daily_digest: "每日待办摘要",
    admin_alert: "管理员异常提醒",
    backup_dm: "自动加密备份",
    register_prompt: "群成员登记引导",
  };
  return map[eventType] ?? eventType;
}

function jobRunKindLabel(kind: JobRunItem["runKind"]): string {
  switch (kind) {
    case "cron":
      return "定时调度";
    case "manual_cron":
      return "手动调度";
    case "manual_outbox":
      return "手动重发队列";
  }
}

function jobRunStatusLabel(status: string): string {
  switch (status) {
    case "running":
      return "运行中";
    case "succeeded":
      return "成功";
    case "partial_failed":
      return "部分失败";
    case "failed":
      return "失败";
    case "skipped_paused":
      return "已跳过（自动化已暂停）";
    case "skipped_maintenance":
      return "已跳过（只读维护）";
    case "skipped_lease":
      return "已跳过（并发执行中）";
    default:
      return status;
  }
}

function jobRunStatusBadgeClass(status: JobRunItem["status"]): string {
  switch (status) {
    case "succeeded":
      return "badge badge-ok";
    case "partial_failed":
    case "running":
      return "badge badge-degraded";
    case "failed":
      return "badge badge-err";
    default:
      return "badge badge-muted";
  }
}

function previewModeLabel(mode: RenderedBatchPreview["mode"]): string {
  switch (mode) {
    case "single_message":
      return "纯文字单条消息";
    case "photo_caption":
      return "二维码附图 + 文字说明";
    case "text_plus_photo_reply":
      return "长文案拆分（文字 + 附图回复）";
  }
}

function showError(err: unknown): void {
  errorMessage.value =
    err instanceof ApiClientError || err instanceof Error ? err.message : "操作失败，请重试。";
}

async function loadAll(): Promise<void> {
  loading.value = true;
  errorMessage.value = null;
  try {
    const [st, tgts, disc, carList, qrs, rules, tpl, ob, runs] = await Promise.all([
      getTelegramStatusApi(),
      listTelegramTargetsApi(),
      listTelegramDiscoveriesApi(),
      listCarsApi(),
      listQrAssetsApi(),
      getNotificationRulesApi(),
      getMessageTemplateApi(),
      listOutboxEventsApi(),
      listJobRunsApi(),
    ]);
    statusData.value = st;
    targets.value = tgts;
    discoveries.value = disc;
    cars.value = carList;
    qrAssets.value = qrs;
    rulesForm.value = rules;
    templateForm.value = tpl;
    outbox.value = ob;
    jobRuns.value = runs;
    if (!selectedCarId.value && carList.length > 0 && carList[0]) {
      selectedCarId.value = carList[0].id;
      await loadCarConfig(carList[0].id);
    }
  } catch (err) {
    showError(err);
  } finally {
    loading.value = false;
  }
}

async function loadCarConfig(carId: string): Promise<void> {
  if (!carId) return;
  try {
    const cfg = await getCarNotificationConfigApi(carId);
    carConfigForm.targetId = cfg.targetId ?? "";
    carConfigForm.qrAssetIds = [...cfg.qrAssetIds];
    carConfigForm.themeOverride = cfg.themeOverride ?? "";
    carConfigForm.pinBillOverride =
      cfg.pinBillOverride === null ? "" : cfg.pinBillOverride ? "true" : "false";
    carConfigForm.customTitle = cfg.customTitle;
    carConfigForm.customOpening = cfg.customOpening;
    carConfigForm.customClosing = cfg.customClosing;
    carConfigForm.customSalutation = cfg.customSalutation;
    carConfigForm.hideOptionalSummary = cfg.hideOptionalSummary;
    carConfigForm.notifyEnabled = cfg.notifyEnabled;
  } catch (err) {
    showError(err);
  }
}

async function handleGenerateBindCode(): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  try {
    bindCodeResult.value = await createTelegramBindCodeApi();
    notice.value = "已生成一次性管理员绑定码，请在机器人私聊中发送 /bind 绑定码。";
  } catch (err) {
    showError(err);
  } finally {
    saving.value = false;
  }
}

async function handleUnbindAdmin(): Promise<void> {
  if (!window.confirm("确定解除管理员 Telegram 绑定吗？解除后将不再收到私聊提醒。")) {
    return;
  }
  saving.value = true;
  errorMessage.value = null;
  try {
    await clearTelegramAdminBindingApi();
    bindCodeResult.value = null;
    notice.value = "已解除管理员 Telegram 绑定。";
    await loadAll();
  } catch (err) {
    showError(err);
  } finally {
    saving.value = false;
  }
}

async function handleToggleDefaultPin(): Promise<void> {
  if (!statusData.value) return;
  saving.value = true;
  errorMessage.value = null;
  try {
    const next = !statusData.value.config.pinBillsDefault;
    await updateTelegramSettingsApi(next);
    notice.value = next ? "已开启全局默认置顶群账单。" : "已关闭全局默认置顶群账单。";
    await loadAll();
  } catch (err) {
    showError(err);
  } finally {
    saving.value = false;
  }
}

async function handleDiagnostics(): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  try {
    diagnostics.value = await runTelegramDiagnosticsApi();
    notice.value =
      diagnostics.value.issues.length === 0
        ? "连通诊断完成，未发现异常。"
        : `连通诊断完成，发现 ${diagnostics.value.issues.length} 项待处理问题。`;
    await loadAll();
  } catch (err) {
    showError(err);
  } finally {
    saving.value = false;
  }
}

function openAddTargetModal(): void {
  errorMessage.value = null;
  targetForm.chatId = "";
  targetForm.topicId = "";
  targetForm.chatType = "supergroup";
  targetForm.title = "";
  targetForm.topicTitle = "";
  showAddTargetModal.value = true;
}

async function handleAddTarget(): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  try {
    await createTelegramTargetApi({
      chatId: targetForm.chatId.trim(),
      topicId: targetForm.topicId.trim() || null,
      chatType: targetForm.chatType,
      title: targetForm.title.trim(),
      topicTitle: targetForm.topicTitle.trim(),
    });
    showAddTargetModal.value = false;
    notice.value = "群组通知目标已保存。";
    await loadAll();
  } catch (err) {
    showError(err);
  } finally {
    saving.value = false;
  }
}

async function handleConfirmVisibility(target: TelegramTargetItem): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  try {
    await updateTelegramTargetApi(target.id, {
      memberVisibilityConfirmed: !target.memberVisibilityConfirmed,
    });
    notice.value = target.memberVisibilityConfirmed
      ? "已取消同群成员名单可见确认。"
      : "已确认同群成员名单可见。";
    await loadAll();
  } catch (err) {
    showError(err);
  } finally {
    saving.value = false;
  }
}

async function handleSendRegisterPrompt(targetId: string): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  try {
    await sendTargetRegisterPromptApi(targetId);
    notice.value = "已在群内发送成员自助登记按钮消息（登记后需在后台手动上车）。";
  } catch (err) {
    showError(err);
  } finally {
    saving.value = false;
  }
}

async function handleSaveCarConfig(): Promise<void> {
  if (!selectedCarId.value) return;
  saving.value = true;
  errorMessage.value = null;
  try {
    await saveCarNotificationConfigApi(selectedCarId.value, {
      targetId: carConfigForm.targetId || null,
      qrAssetIds: carConfigForm.qrAssetIds,
      themeOverride: carConfigForm.themeOverride || null,
      pinBillOverride:
        carConfigForm.pinBillOverride === ""
          ? null
          : carConfigForm.pinBillOverride === "true",
      customTitle: carConfigForm.customTitle,
      customOpening: carConfigForm.customOpening,
      customClosing: carConfigForm.customClosing,
      customSalutation: carConfigForm.customSalutation,
      hideOptionalSummary: carConfigForm.hideOptionalSummary,
      notifyEnabled: carConfigForm.notifyEnabled,
    });
    notice.value = "合租车通知与二维码配置已保存。";
    await loadCarConfig(selectedCarId.value);
  } catch (err) {
    showError(err);
  } finally {
    saving.value = false;
  }
}

async function handleSaveRules(): Promise<void> {
  if (!rulesForm.value) return;
  saving.value = true;
  errorMessage.value = null;
  try {
    rulesForm.value = await updateNotificationRulesApi({
      globalEnabled: rulesForm.value.globalEnabled,
      renewalEnabled: rulesForm.value.renewalEnabled,
      lowBalanceEnabled: rulesForm.value.lowBalanceEnabled,
      carBillEnabled: rulesForm.value.carBillEnabled,
      overdueReminderEnabled: rulesForm.value.overdueReminderEnabled,
      leaveReminderEnabled: rulesForm.value.leaveReminderEnabled,
      dailyDigestEnabled: rulesForm.value.dailyDigestEnabled,
      dailyDigestOnlyWhenTodos: rulesForm.value.dailyDigestOnlyWhenTodos,
      adminAlertEnabled: rulesForm.value.adminAlertEnabled,
      autoInferredEnabled: rulesForm.value.autoInferredEnabled,
    });
    notice.value = "通知规则已保存（关闭通知不影响定时出账）。";
  } catch (err) {
    showError(err);
  } finally {
    saving.value = false;
  }
}

async function handleSaveTemplate(): Promise<void> {
  if (!templateForm.value) return;
  saving.value = true;
  errorMessage.value = null;
  try {
    templateForm.value = await updateMessageTemplateApi({
      defaultTheme: templateForm.value.defaultTheme,
      titleTemplate: templateForm.value.titleTemplate,
      openingTemplate: templateForm.value.openingTemplate,
      closingTemplate: templateForm.value.closingTemplate,
      salutation: templateForm.value.salutation,
      hideOptionalSummary: templateForm.value.hideOptionalSummary,
    });
    notice.value = "群消息默认模板已保存（仅影响后续新发账单）。";
  } catch (err) {
    showError(err);
  } finally {
    saving.value = false;
  }
}

async function handleRestoreTemplate(): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  try {
    templateForm.value = await restoreDefaultMessageTemplateApi();
    notice.value = "已恢复默认模板（乘务员主题）。";
  } catch (err) {
    showError(err);
  } finally {
    saving.value = false;
  }
}

async function handlePreviewTemplate(): Promise<void> {
  if (!templateForm.value) return;
  errorMessage.value = null;
  try {
    previewResult.value = await previewMessageTemplateApi({
      theme: templateForm.value.defaultTheme,
      titleTemplate: templateForm.value.titleTemplate,
      openingTemplate: templateForm.value.openingTemplate,
      closingTemplate: templateForm.value.closingTemplate,
      salutation: templateForm.value.salutation,
      hideOptionalSummary: templateForm.value.hideOptionalSummary,
      hasQr: true,
    });
  } catch (err) {
    showError(err);
  }
}

async function handleTestSendTemplate(): Promise<void> {
  if (!templateForm.value) return;
  saving.value = true;
  errorMessage.value = null;
  try {
    await testSendMessageTemplateApi({
      theme: templateForm.value.defaultTheme,
      titleTemplate: templateForm.value.titleTemplate,
      openingTemplate: templateForm.value.openingTemplate,
      closingTemplate: templateForm.value.closingTemplate,
      salutation: templateForm.value.salutation,
      hideOptionalSummary: templateForm.value.hideOptionalSummary,
    });
    notice.value = "已发送模拟预览消息至管理员 Telegram 私聊。";
  } catch (err) {
    showError(err);
  } finally {
    saving.value = false;
  }
}

async function handleMergeQrFiles(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const files = input.files ? Array.from(input.files) : [];
  if (files.length === 0) return;

  errorMessage.value = null;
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
    if (!ctx) throw new Error("当前浏览器不支持画布合图");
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
    mergePreviewUrl.value = dataUrl;
    const created = await uploadQrAssetApi({
      label: mergeQrLabel.value.trim() || "合成收款二维码",
      contentType: "image/png",
      imageBase64: dataUrl,
    });
    qrAssets.value = await listQrAssetsApi();
    if (!carConfigForm.qrAssetIds.includes(created.qrId)) {
      carConfigForm.qrAssetIds = [created.qrId, ...carConfigForm.qrAssetIds];
    }
    notice.value = `已在本地合并 ${files.length} 张二维码并上传，请记得保存该车通知配置。`;
  } catch (err) {
    showError(err);
  } finally {
    input.value = "";
  }
}

async function handleRetryOutbox(id: string): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  try {
    await retryOutboxEventApi(id);
    notice.value = "已提交手工重发请求。";
    await loadAll();
  } catch (err) {
    showError(err);
  } finally {
    saving.value = false;
  }
}

async function handleResolveOutbox(
  id: string,
  resolution: "sent" | "cancelled",
): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  try {
    await resolveOutboxEventApi(id, resolution, "管理员人工核对确认");
    notice.value = resolution === "sent" ? "已人工标记为已送达。" : "已取消该待发消息。";
    await loadAll();
  } catch (err) {
    showError(err);
  } finally {
    saving.value = false;
  }
}

async function handleToggleAutomation(): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  try {
    const res = await toggleAutomationPausedApi(!props.automationPaused);
    emit("automation-changed", res.automationPaused);
    notice.value = res.automationPaused
      ? "已暂停自动化出账与提醒调度。"
      : "已恢复自动化出账与提醒调度。";
    await loadAll();
  } catch (err) {
    showError(err);
  } finally {
    saving.value = false;
  }
}

async function handleRunJobNow(): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  try {
    const res = await runManualOpsJobApi({
      runKind: "manual_cron",
      forceReminders: true,
    });
    notice.value = `调度完成（${jobRunStatusLabel(res.status)}）：出账 ${res.generatedBills}，推定 ${res.inferredPayments}，提醒 ${res.scheduledReminders}，送达 ${res.outboxSent}。`;
    await loadAll();
  } catch (err) {
    showError(err);
  } finally {
    saving.value = false;
  }
}

function handleEscKey(e: KeyboardEvent): void {
  if (e.key === "Escape" && showAddTargetModal.value) {
    showAddTargetModal.value = false;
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
    <FloatingNotice
      :error="errorMessage"
      :notice="notice"
      @clear-error="errorMessage = null"
      @clear-notice="notice = null"
    />

    <!-- 顶部子页签 + 全局快捷操作 -->
    <div class="row-between">
      <div class="tabs" role="tablist">
        <button
          type="button"
          class="tab"
          :class="{ 'tab-active': activeTab === 'bot' }"
          @click="activeTab = 'bot'"
        >
          机器人与群组
        </button>
        <button
          type="button"
          class="tab"
          :class="{ 'tab-active': activeTab === 'rules' }"
          @click="activeTab = 'rules'"
        >
          车通知与模板
        </button>
        <button
          type="button"
          class="tab"
          :class="{ 'tab-active': activeTab === 'queue' }"
          @click="activeTab = 'queue'"
        >
          发送队列与调度
          <span v-if="attentionQueueCount > 0" class="badge badge-err" style="margin-left: 0.35rem">
            {{ attentionQueueCount }}
          </span>
        </button>
      </div>

      <div class="actions-row">
        <button
          class="button button-small button-ghost"
          type="button"
          :disabled="saving || loading"
          @click="handleDiagnostics"
        >
          连通诊断
        </button>
        <button
          class="button button-small button-ghost"
          type="button"
          :disabled="saving || props.maintenanceMode"
          @click="handleToggleAutomation"
        >
          {{ props.automationPaused ? "恢复自动化" : "暂停自动化" }}
        </button>
        <button
          class="button button-small"
          type="button"
          :disabled="saving || props.maintenanceMode"
          @click="handleRunJobNow"
        >
          立即运行调度
        </button>
      </div>
    </div>

    <!-- 加载骨架 -->
    <div v-if="loading && !statusData" class="kpi-grid">
      <div v-for="n in 4" :key="n" class="kpi-card">
        <span class="skeleton-line" style="width: 45%" />
        <span class="skeleton-line" style="width: 75%; height: 1.25rem; margin-top: 0.25rem" />
        <span class="skeleton-line" style="width: 60%; margin-top: 0.2rem" />
      </div>
    </div>

    <!-- 状态摘要 KPI -->
    <div v-if="statusData" class="kpi-grid">
      <div class="kpi-card">
        <span class="kpi-label">Telegram 机器人</span>
        <div class="kpi-value">
          <span
            :class="statusData.config.botTokenConfigured ? 'badge badge-ok' : 'badge badge-muted'"
          >
            {{ statusData.config.botTokenConfigured ? "已配置" : "未配置" }}
          </span>
        </div>
        <span class="kpi-sub">
          {{
            statusData.config.botTokenConfigured
              ? `Webhook 密钥：${statusData.config.webhookSecretConfigured ? "已配置" : "未配置"}`
              : "未配置时仍可纯后台使用"
          }}
        </span>
      </div>

      <div class="kpi-card">
        <span class="kpi-label">管理员私聊绑定</span>
        <div class="kpi-value">
          <span :class="statusData.config.adminBound ? 'badge badge-ok' : 'badge badge-muted'">
            {{ statusData.config.adminBound ? "已绑定" : "未绑定" }}
          </span>
        </div>
        <span class="kpi-sub">
          {{
            statusData.config.adminBound
              ? `${statusData.config.adminTgUsername ? "@" + statusData.config.adminTgUsername + " · " : ""}ID ${statusData.config.adminTgUserId}`
              : "用于接收提醒与审核付款"
          }}
        </span>
      </div>

      <div class="kpi-card">
        <span class="kpi-label">定时调度心跳</span>
        <div class="kpi-value">
          <span :class="statusData.heartbeatHealthy ? 'badge badge-ok' : 'badge badge-degraded'">
            {{ statusData.heartbeatHealthy ? "正常" : "异常 / 未运行" }}
          </span>
        </div>
        <span class="kpi-sub">
          {{
            statusData.heartbeatWarning
              ? statusData.heartbeatWarning
              : statusData.lastJobRun
                ? `最近运行：${formatLocalDateTime(statusData.lastJobRun.startedAt)}`
                : "等待首次定时调度"
          }}
        </span>
      </div>

      <div class="kpi-card">
        <span class="kpi-label">消息发送队列</span>
        <div class="kpi-value">{{ pendingQueueTotal }} 条待处理</div>
        <span class="kpi-sub">
          已送达 {{ statusData.outboxCounts.sent }} · 重试 {{ statusData.outboxCounts.retry }} ·
          未知 {{ statusData.outboxCounts.unknown }} · 失败 {{ statusData.outboxCounts.dead }}
        </span>
      </div>
    </div>

    <!-- Tab 1: 机器人与群组 -->
    <template v-if="activeTab === 'bot'">
      <section v-if="statusData" class="card stack">
        <div class="card-header">
          <h2 class="card-title">管理员绑定与全局推送选项</h2>
        </div>

        <div class="actions-row">
          <button
            class="button button-small"
            type="button"
            :disabled="saving || props.maintenanceMode"
            @click="handleGenerateBindCode"
          >
            生成一次性管理员绑定码
          </button>
          <button
            v-if="statusData.config.adminBound"
            class="button button-small button-ghost"
            type="button"
            :disabled="saving || props.maintenanceMode"
            @click="handleUnbindAdmin"
          >
            解除管理员绑定
          </button>
          <button
            class="button button-small button-ghost"
            type="button"
            :disabled="saving || props.maintenanceMode"
            @click="handleToggleDefaultPin"
          >
            全局默认置顶群账单：{{ statusData.config.pinBillsDefault ? "开启" : "关闭" }}
          </button>
        </div>

        <div v-if="bindCodeResult" class="info-box">
          请使用管理员 Telegram 账号私聊机器人并发送：
          <code>/bind {{ bindCodeResult.code }}</code>
          <span class="muted small">
            （有效期至 {{ formatLocalDateTime(bindCodeResult.expiresAt) }}，使用一次即失效）
          </span>
        </div>

        <div v-if="diagnostics" class="info-box stack">
          <div class="row-gap" style="flex-wrap: wrap">
            <strong>连通诊断结果：</strong>
            <span :class="diagnostics.botReachable ? 'badge badge-ok' : 'badge badge-err'">
              机器人 {{ diagnostics.botReachable ? `@${diagnostics.botUsername ?? "正常"}` : "不可达" }}
            </span>
            <span :class="diagnostics.webhookConfigured ? 'badge badge-ok' : 'badge badge-degraded'">
              Webhook {{ diagnostics.webhookConfigured ? "已设置" : "未设置" }}
            </span>
            <span :class="diagnostics.adminDmReachable ? 'badge badge-ok' : 'badge badge-degraded'">
              管理员私聊 {{ diagnostics.adminDmReachable ? "可达" : "不可达" }}
            </span>
          </div>
          <ul v-if="diagnostics.issues.length > 0" style="margin: 0; padding-left: 1.2rem">
            <li v-for="iss in diagnostics.issues" :key="iss">{{ iss }}</li>
          </ul>
        </div>
      </section>

      <section class="card stack">
        <div class="card-header">
          <div>
            <h2 class="card-title">群组 / 话题目标（{{ targets.length }}）</h2>
            <p class="subtitle">将机器人拉入合租群后会自动发现，也可手动登记。</p>
          </div>
          <button
            class="button button-small"
            type="button"
            :disabled="saving || props.maintenanceMode"
            @click="openAddTargetModal"
          >
            + 添加群目标
          </button>
        </div>

        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>群组 / 话题</th>
                <th>群 ID / 话题 ID</th>
                <th>机器人权限</th>
                <th>同群可见性</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="t in targets" :key="t.id">
                <td>
                  <strong>{{ t.title }}</strong>
                  <span v-if="t.topicTitle" class="muted"> / {{ t.topicTitle }}</span>
                </td>
                <td>
                  <code>{{ t.chatId }}</code>
                  <span v-if="t.topicId" class="muted"> #{{ t.topicId }}</span>
                </td>
                <td>
                  <span :class="t.botCanSend ? 'badge badge-ok' : 'badge badge-err'">
                    发送 {{ t.botCanSend ? "正常" : "无权限" }}
                  </span>
                  <span
                    :class="t.botCanPin ? 'badge badge-ok' : 'badge badge-muted'"
                    style="margin-left: 0.3rem"
                  >
                    置顶 {{ t.botCanPin ? "正常" : "未授权" }}
                  </span>
                </td>
                <td>
                  <button
                    class="button button-small button-ghost"
                    type="button"
                    :disabled="saving || props.maintenanceMode"
                    @click="handleConfirmVisibility(t)"
                  >
                    {{ t.memberVisibilityConfirmed ? "已确认同群可见" : "待确认" }}
                  </button>
                </td>
                <td>
                  <button
                    class="button button-small button-ghost"
                    type="button"
                    :disabled="saving || props.maintenanceMode"
                    @click="handleSendRegisterPrompt(t.id)"
                  >
                    发送登记按钮
                  </button>
                </td>
              </tr>
              <tr v-if="targets.length === 0">
                <td colspan="5" class="muted">
                  暂无群组目标。将机器人加入合租群后会自动发现，或点击右上角「+ 添加群目标」。
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section class="card stack">
        <div class="card-header">
          <div>
            <h2 class="card-title">已发现的 Telegram 成员（{{ discoveries.length }}）</h2>
            <p class="subtitle">仅记录交互或登记过的成员身份，不会自动加入任何合租车。</p>
          </div>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>Telegram ID</th>
                <th>昵称 / 用户名</th>
                <th>发现来源</th>
                <th>后台成员绑定</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="d in discoveries" :key="d.id">
                <td><code>{{ d.tgUserId }}</code></td>
                <td>
                  {{ d.tgDisplayName }}
                  <span v-if="d.tgUsername" class="muted">@{{ d.tgUsername }}</span>
                </td>
                <td>
                  <span class="badge badge-muted">{{ discoverySourceLabel(d.source) }}</span>
                </td>
                <td>
                  <span v-if="d.boundMemberName" class="badge badge-ok">{{ d.boundMemberName }}</span>
                  <span v-else class="muted">未绑定（请前往「合租」页绑定）</span>
                </td>
              </tr>
              <tr v-if="discoveries.length === 0">
                <td colspan="4" class="muted">暂无已发现的群成员身份。</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </template>

    <!-- Tab 2: 车通知与模板 -->
    <template v-if="activeTab === 'rules'">
      <section class="card stack">
        <div class="card-header">
          <div>
            <h2 class="card-title">合租车通知位置与收款二维码</h2>
            <p class="subtitle">为每辆自建合租车指定推送群组、主题风格与随账单附带的收款二维码。</p>
          </div>
        </div>

        <div v-if="cars.length === 0" class="muted">
          暂无自建合租车，请先在「合租」页创建合租车。
        </div>

        <template v-else>
          <div class="form-grid">
            <label class="field">
              <span>选择合租车</span>
              <select v-model="selectedCarId" @change="loadCarConfig(selectedCarId)">
                <option v-for="c in cars" :key="c.id" :value="c.id">{{ c.title }}</option>
              </select>
            </label>
            <label class="field">
              <span>发送目标群组 / 话题</span>
              <select v-model="carConfigForm.targetId" :disabled="props.maintenanceMode">
                <option value="">不发群（仅后台管理）</option>
                <option v-for="t in targets" :key="t.id" :value="t.id">
                  {{ t.title }}{{ t.topicTitle ? ` / ${t.topicTitle}` : "" }} ({{ t.chatId }}{{ t.topicId ? "#" + t.topicId : "" }})
                </option>
              </select>
            </label>
            <label class="field">
              <span>消息主题</span>
              <select v-model="carConfigForm.themeOverride" :disabled="props.maintenanceMode">
                <option value="">跟随系统默认</option>
                <option value="attendant">乘务员主题</option>
                <option value="plain">普通账单主题</option>
              </select>
            </label>
            <label class="field">
              <span>群账单置顶</span>
              <select v-model="carConfigForm.pinBillOverride" :disabled="props.maintenanceMode">
                <option value="">跟随系统默认</option>
                <option value="true">开启置顶</option>
                <option value="false">关闭置顶</option>
              </select>
            </label>
          </div>

          <div class="form-section">
            <h3 class="form-section-title">关联收款二维码</h3>
            <p class="muted small" style="margin: 0">
              勾选的二维码将随群账单发送（首张作为主附图）；如需同时展示微信和支付宝，可在下方多选本地图片横向合成为一张图。
            </p>
            <div v-if="qrAssets.length > 0" class="checkbox-grid">
              <label v-for="q in qrAssets" :key="q.id" class="checkbox-chip">
                <input
                  v-model="carConfigForm.qrAssetIds"
                  type="checkbox"
                  :value="q.id"
                  :disabled="props.maintenanceMode"
                />
                <span>{{ q.label }}</span>
              </label>
            </div>
            <div v-else class="muted small">
              暂无已上传收款二维码，请先在「资金」页上传，或直接使用下方多图合成上传。
            </div>

            <div class="inline-form">
              <label class="field">
                <span>合图名称</span>
                <input
                  v-model="mergeQrLabel"
                  placeholder="例如：微信+支付宝合图"
                  :disabled="props.maintenanceMode"
                />
              </label>
              <label class="field">
                <span>选择多张二维码横向合成并上传</span>
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  multiple
                  :disabled="props.maintenanceMode"
                  @change="handleMergeQrFiles"
                />
              </label>
            </div>
            <img
              v-if="mergePreviewUrl"
              :src="mergePreviewUrl"
              alt="合图预览"
              style="max-height: 140px; width: auto; align-self: flex-start; border-radius: 6px; border: 1px solid var(--border)"
            />
          </div>

          <div class="row-between">
            <label class="checkbox-chip">
              <input
                v-model="carConfigForm.notifyEnabled"
                type="checkbox"
                :disabled="props.maintenanceMode"
              />
              <span>启用该合租车的群通知推送</span>
            </label>
            <button
              class="button button-small"
              type="button"
              :disabled="saving || props.maintenanceMode || !selectedCarId"
              @click="handleSaveCarConfig"
            >
              保存车通知配置
            </button>
          </div>
        </template>
      </section>

      <section v-if="rulesForm && templateForm" class="card stack">
        <div class="card-header">
          <div>
            <h2 class="card-title">通知规则与群消息模板</h2>
            <p class="subtitle">关闭通知渠道不会影响系统自动出账与后台待办。</p>
          </div>
        </div>

        <div class="form-section">
          <h3 class="form-section-title">推送开关</h3>
          <div class="checkbox-grid">
            <label class="checkbox-chip">
              <input v-model="rulesForm.globalEnabled" type="checkbox" :disabled="props.maintenanceMode" />
              <span>通知总开关</span>
            </label>
            <label class="checkbox-chip">
              <input v-model="rulesForm.carBillEnabled" type="checkbox" :disabled="props.maintenanceMode" />
              <span>合租首次出账通知</span>
            </label>
            <label class="checkbox-chip">
              <input v-model="rulesForm.overdueReminderEnabled" type="checkbox" :disabled="props.maintenanceMode" />
              <span>截止前 / 逾期催款</span>
            </label>
            <label class="checkbox-chip">
              <input v-model="rulesForm.renewalEnabled" type="checkbox" :disabled="props.maintenanceMode" />
              <span>平台续费提醒</span>
            </label>
            <label class="checkbox-chip">
              <input v-model="rulesForm.lowBalanceEnabled" type="checkbox" :disabled="props.maintenanceMode" />
              <span>账户余额缺口预警</span>
            </label>
            <label class="checkbox-chip">
              <input v-model="rulesForm.dailyDigestEnabled" type="checkbox" :disabled="props.maintenanceMode" />
              <span>每日 09:00 待办摘要</span>
            </label>
            <label class="checkbox-chip">
              <input v-model="rulesForm.dailyDigestOnlyWhenTodos" type="checkbox" :disabled="props.maintenanceMode" />
              <span>仅存在待办时发摘要</span>
            </label>
            <label class="checkbox-chip">
              <input v-model="rulesForm.adminAlertEnabled" type="checkbox" :disabled="props.maintenanceMode" />
              <span>关键异常私聊告警</span>
            </label>
            <label class="checkbox-chip">
              <input v-model="rulesForm.autoInferredEnabled" type="checkbox" :disabled="props.maintenanceMode" />
              <span>到期自动推定扣款</span>
            </label>
          </div>
          <div>
            <button
              class="button button-small"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="handleSaveRules"
            >
              保存通知规则
            </button>
          </div>
        </div>

        <div class="form-section">
          <h3 class="form-section-title">默认群账单模板</h3>
          <div class="form-grid">
            <label class="field">
              <span>默认主题</span>
              <select v-model="templateForm.defaultTheme" :disabled="props.maintenanceMode">
                <option value="attendant">乘务员主题（默认）</option>
                <option value="plain">普通账单主题</option>
              </select>
            </label>
            <label class="field">
              <span>成员称谓</span>
              <input v-model="templateForm.salutation" :disabled="props.maintenanceMode" />
            </label>
            <label class="field">
              <span>标题模板（可用 <code v-pre>{{carTitle}} {{startDate}}</code>）</span>
              <input v-model="templateForm.titleTemplate" :disabled="props.maintenanceMode" />
            </label>
            <label class="field">
              <span>开场语</span>
              <input v-model="templateForm.openingTemplate" :disabled="props.maintenanceMode" />
            </label>
            <label class="field">
              <span>结尾语</span>
              <input v-model="templateForm.closingTemplate" :disabled="props.maintenanceMode" />
            </label>
            <label class="checkbox-row">
              <input v-model="templateForm.hideOptionalSummary" type="checkbox" :disabled="props.maintenanceMode" />
              <span>隐藏非必要汇总行</span>
            </label>
          </div>

          <div class="actions-row">
            <button
              class="button button-small"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="handleSaveTemplate"
            >
              保存模板
            </button>
            <button
              class="button button-small button-ghost"
              type="button"
              @click="handlePreviewTemplate"
            >
              模拟数据预览
            </button>
            <button
              class="button button-small button-ghost"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="handleTestSendTemplate"
            >
              试发到管理员私聊
            </button>
            <button
              class="button button-small button-ghost"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="handleRestoreTemplate"
            >
              恢复默认模板
            </button>
          </div>

          <div v-if="previewResult" class="info-box stack">
            <div class="row-between">
              <strong>模板预览</strong>
              <span class="badge badge-muted">发送模式：{{ previewModeLabel(previewResult.mode) }}</span>
            </div>
            <pre class="preview-pre">{{ previewResult.text }}</pre>
          </div>
        </div>
      </section>
    </template>

    <!-- Tab 3: 发送队列与调度 -->
    <template v-if="activeTab === 'queue'">
      <section class="card stack">
        <div class="card-header">
          <div>
            <h2 class="card-title">消息发送队列与人工核对（{{ outbox.length }}）</h2>
            <p class="subtitle">发送失败最多自动重试 5 次；网络超时导致结果未知时，请人工核对后再处理。</p>
          </div>
        </div>

        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>通知类型</th>
                <th>状态 / 尝试次数</th>
                <th>最近错误原因</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="o in outbox" :key="o.id">
                <td>
                  <strong>{{ outboxEventTypeLabel(o.eventType) }}</strong>
                  <div class="muted small">目标：{{ o.targetId }}</div>
                </td>
                <td>
                  <span :class="outboxStatusBadgeClass(o.status)">
                    {{ outboxStatusLabel(o.status) }}
                  </span>
                  <span class="muted small" style="margin-left: 0.35rem">{{ o.attempts }}/5</span>
                </td>
                <td>{{ o.lastError ?? "-" }}</td>
                <td>
                  <div class="actions-row">
                    <button
                      v-if="o.status === 'retry' || o.status === 'dead' || o.status === 'unknown'"
                      class="button button-small button-ghost"
                      type="button"
                      :disabled="saving || props.maintenanceMode"
                      @click="handleRetryOutbox(o.id)"
                    >
                      手工重试
                    </button>
                    <button
                      v-if="o.status === 'unknown' || o.status === 'dead'"
                      class="button button-small button-ghost"
                      type="button"
                      :disabled="saving || props.maintenanceMode"
                      @click="handleResolveOutbox(o.id, 'sent')"
                    >
                      标记已送达
                    </button>
                    <button
                      v-if="o.status === 'unknown' || o.status === 'dead'"
                      class="button button-small button-ghost"
                      type="button"
                      :disabled="saving || props.maintenanceMode"
                      @click="handleResolveOutbox(o.id, 'cancelled')"
                    >
                      取消
                    </button>
                  </div>
                </td>
              </tr>
              <tr v-if="outbox.length === 0">
                <td colspan="4" class="muted">暂无消息队列记录。</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section class="card stack">
        <div class="card-header">
          <h2 class="card-title">近期调度执行历史（{{ jobRuns.length }}）</h2>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>开始时间</th>
                <th>触发方式</th>
                <th>执行结果</th>
                <th>处理统计</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="r in jobRuns" :key="r.id">
                <td>{{ formatLocalDateTime(r.startedAt) }}</td>
                <td>{{ jobRunKindLabel(r.runKind) }}</td>
                <td>
                  <span :class="jobRunStatusBadgeClass(r.status)">
                    {{ jobRunStatusLabel(r.status) }}
                  </span>
                </td>
                <td>
                  出账 {{ r.generatedBills }} · 推定 {{ r.inferredPayments }} · 提醒 {{ r.scheduledReminders }} ·
                  送达 {{ r.outboxSent }}
                  <span v-if="r.outboxUnknown > 0 || r.outboxDead > 0" class="muted">
                    （未知 {{ r.outboxUnknown }} / 失败 {{ r.outboxDead }}）
                  </span>
                </td>
              </tr>
              <tr v-if="jobRuns.length === 0">
                <td colspan="4" class="muted">暂无调度执行记录。</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </template>

    <!-- 添加群目标弹窗 -->
    <div
      v-if="showAddTargetModal"
      class="modal-backdrop"
      @click.self="showAddTargetModal = false"
    >
      <div class="modal-dialog">
        <div class="modal-header">
          <strong>添加群组 / 话题目标</strong>
          <button
            type="button"
            class="button button-ghost button-small"
            aria-label="关闭"
            @click="showAddTargetModal = false"
          >
            ✕
          </button>
        </div>
        <form class="modal-body" @submit.prevent="handleAddTarget">
          <div class="form-grid">
            <label class="field">
              <span>群组 ID（支持负数群 ID）*</span>
              <input v-model="targetForm.chatId" placeholder="-1001234567890" required />
            </label>
            <label class="field">
              <span>话题 ID（可选）</span>
              <input v-model="targetForm.topicId" placeholder="例如：42" />
            </label>
            <label class="field">
              <span>群组名称 *</span>
              <input v-model="targetForm.title" placeholder="例如：家庭合租群" required />
            </label>
            <label class="field">
              <span>话题名称（可选）</span>
              <input v-model="targetForm.topicTitle" placeholder="例如：账单通知" />
            </label>
            <label class="field">
              <span>群组类型</span>
              <select v-model="targetForm.chatType">
                <option value="supergroup">超级群</option>
                <option value="group">普通群</option>
                <option value="private">私聊</option>
              </select>
            </label>
          </div>
          <div class="actions-row">
            <button
              class="button"
              type="submit"
              :disabled="saving || props.maintenanceMode || !targetForm.chatId.trim() || !targetForm.title.trim()"
            >
              保存目标
            </button>
            <button
              class="button button-ghost"
              type="button"
              @click="showAddTargetModal = false"
            >
              取消
            </button>
          </div>
        </form>
      </div>
    </div>
  </div>
</template>
