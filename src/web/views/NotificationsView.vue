<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from "vue";
import type {
  CarItem,
  CarNotificationConfigItem,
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
  createTelegramTargetApi,
  deleteTelegramDiscoveryApi,
  deleteTelegramTargetApi,
  getMessageTemplateApi,
  getNotificationRulesApi,
  getTelegramStatusApi,
  listCarNotificationConfigsApi,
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
  saveTelegramCredentialsApi,
  sendTargetRegisterPromptApi,
  testSendMessageTemplateApi,
  toggleAutomationPausedApi,
  updateMessageTemplateApi,
  updateNotificationRulesApi,
  updateTelegramDiscoveryApi,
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
const carConfigs = ref<Record<string, CarNotificationConfigItem>>({});
const qrAssets = ref<QrAssetItem[]>([]);
const outbox = ref<OutboxEventItem[]>([]);
const jobRuns = ref<JobRunItem[]>([]);
const diagnostics = ref<TelegramDiagnosticsResult | null>(null);

// 机器人直配弹窗（输入 Bot Token + 管理员 TG ID 保存即完成绑定）
const showBotConfigModal = ref(false);
const botConfigForm = reactive({
  botToken: "",
  adminTgUserId: "",
});

// 添加 / 编辑合租群弹窗
const showAddTargetModal = ref(false);
const targetForm = reactive({
  chatId: "",
  topicId: "",
  chatType: "supergroup" as "group" | "supergroup" | "private",
  title: "",
  topicTitle: "",
});
const editingTarget = ref<TelegramTargetItem | null>(null);
const editTargetForm = reactive({
  title: "",
  topicTitle: "",
});

// 编辑已发现群成员昵称弹窗
const editingDiscovery = ref<TelegramDiscoveryItem | null>(null);
const editDiscoveryName = ref("");

// 配置合租车通知弹窗
const editingCar = ref<CarItem | null>(null);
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
const mergeQrLabel = ref("合租多码合并图");
const mergePreviewUrl = ref<string | null>(null);

const rulesForm = ref<NotificationRulesConfig | null>(null);
const templateForm = ref<MessageTemplateConfig | null>(null);
const previewResult = ref<RenderedBatchPreview | null>(null);

const targetMap = computed(() => {
  const m = new Map<string, TelegramTargetItem>();
  for (const t of targets.value) m.set(t.id, t);
  return m;
});

const carMap = computed(() => {
  const m = new Map<string, CarItem>();
  for (const c of cars.value) m.set(c.id, c);
  return m;
});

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

function themeLabel(theme: MessageTheme | null | undefined): string {
  if (theme === "attendant") return "乘务员主题";
  if (theme === "plain") return "普通账单主题";
  return "跟随系统默认";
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
      return "状态待确认";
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
    "bill_batch.manual_sync": "合租账单手动同步",
    bill_batch_created: "合租首次出账通知",
    car_bill_notify: "合租账单通知",
    bill_reminder: "合租账单催款",
    overdue_reminder: "逾期账单催款",
    renewal_reminder: "平台续费提醒",
    low_balance_alert: "账户余额缺口预警",
    claim_pending_alert: "付款待审核提醒",
    daily_digest: "每日待办摘要",
    "admin.reminder": "管理员私聊提醒",
    admin_alert: "管理员异常提醒",
    backup_dm: "自动加密备份",
    register_prompt: "群成员登记入口",
  };
  return map[eventType] ?? eventType;
}

function resolveOutboxTargetLabel(item: OutboxEventItem): string {
  if (item.targetType === "admin") return "管理员私聊";
  const t = targetMap.value.get(item.targetId);
  if (t) return t.topicTitle ? `${t.title} / ${t.topicTitle}` : t.title;
  const c = carMap.value.get(item.targetId);
  if (c) return c.title;
  return item.targetType === "bill_batch" ? "合租账单批次" : "通知目标";
}

function jobRunKindLabel(kind: JobRunItem["runKind"]): string {
  switch (kind) {
    case "cron":
      return "自动执行";
    case "manual_cron":
      return "手动执行";
    case "manual_outbox":
      return "手动补发";
  }
}

function jobRunStatusLabel(status: string): string {
  switch (status) {
    case "running":
      return "执行中";
    case "succeeded":
      return "成功";
    case "partial_failed":
      return "部分失败";
    case "failed":
      return "失败";
    case "skipped_paused":
      return "已跳过（自动任务已暂停）";
    case "skipped_maintenance":
      return "已跳过（维护模式）";
    case "skipped_lease":
      return "已跳过（任务执行中）";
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

function carTargetSummary(carId: string): string {
  const cfg = carConfigs.value[carId];
  if (!cfg || !cfg.targetId) return "未绑定合租群（仅后台管理）";
  const t = targetMap.value.get(cfg.targetId);
  if (!t) return "已绑定群组";
  return t.topicTitle ? `${t.title} / ${t.topicTitle}` : t.title;
}

function showError(err: unknown): void {
  errorMessage.value =
    err instanceof ApiClientError || err instanceof Error ? err.message : "操作失败，请重试。";
}

async function loadAll(): Promise<void> {
  loading.value = true;
  errorMessage.value = null;
  try {
    const [st, tgts, disc, carList, cfgList, qrs, rules, tpl, ob, runs] = await Promise.all([
      getTelegramStatusApi(),
      listTelegramTargetsApi(),
      listTelegramDiscoveriesApi(),
      listCarsApi(),
      listCarNotificationConfigsApi(),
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
    const cfgMap: Record<string, CarNotificationConfigItem> = {};
    for (const cfg of cfgList) {
      cfgMap[cfg.carId] = cfg;
    }
    carConfigs.value = cfgMap;
    qrAssets.value = qrs;
    rulesForm.value = rules;
    templateForm.value = tpl;
    outbox.value = ob;
    jobRuns.value = runs;
  } catch (err) {
    showError(err);
  } finally {
    loading.value = false;
  }
}

function openBotConfigModal(): void {
  errorMessage.value = null;
  botConfigForm.botToken = "";
  botConfigForm.adminTgUserId = statusData.value?.config.adminTgUserId ?? "";
  showBotConfigModal.value = true;
}

async function handleSaveBotCredentials(): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  try {
    const res = await saveTelegramCredentialsApi({
      botToken: botConfigForm.botToken.trim() || undefined,
      adminTgUserId: botConfigForm.adminTgUserId.trim(),
    });
    showBotConfigModal.value = false;
    botConfigForm.botToken = "";
    if (res.warning) {
      notice.value = res.warning;
    } else if (res.botVerified && res.webhookRegistered) {
      notice.value = `机器人配置已保存并完成绑定（@${res.config.botUsername ?? res.config.botId}），消息回调已自动就绪。`;
    } else {
      notice.value = "Telegram 机器人与管理员配置已保存。";
    }
    await loadAll();
  } catch (err) {
    showError(err);
  } finally {
    saving.value = false;
  }
}

async function handleClearBotToken(): Promise<void> {
  if (!window.confirm("确定清除页面保存的机器人 Token 吗？清除后将停止 Telegram 推送。")) {
    return;
  }
  saving.value = true;
  errorMessage.value = null;
  try {
    await saveTelegramCredentialsApi({ clearToken: true });
    showBotConfigModal.value = false;
    notice.value = "已清除页面保存的机器人凭据。";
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
    notice.value = "合租群目标已保存。";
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
      ? "已关闭同群成员可见。"
      : "已开启同群成员可见。";
    await loadAll();
  } catch (err) {
    showError(err);
  } finally {
    saving.value = false;
  }
}

function openEditTargetModal(target: TelegramTargetItem): void {
  errorMessage.value = null;
  editingTarget.value = target;
  editTargetForm.title = target.title;
  editTargetForm.topicTitle = target.topicTitle;
}

async function handleSaveTargetEdit(): Promise<void> {
  const target = editingTarget.value;
  if (!target) return;
  saving.value = true;
  errorMessage.value = null;
  try {
    await updateTelegramTargetApi(target.id, {
      title: editTargetForm.title.trim(),
      topicTitle: editTargetForm.topicTitle.trim(),
    });
    editingTarget.value = null;
    notice.value = "合租群信息已更新。";
    await loadAll();
  } catch (err) {
    showError(err);
  } finally {
    saving.value = false;
  }
}

async function handleDeleteTarget(target: TelegramTargetItem): Promise<void> {
  if (!window.confirm(`确定删除合租群「${target.title} (${target.chatId})」吗？`)) {
    return;
  }
  saving.value = true;
  errorMessage.value = null;
  try {
    await deleteTelegramTargetApi(target.id);
    if (editingTarget.value?.id === target.id) editingTarget.value = null;
    notice.value = `已删除合租群「${target.title}」。`;
    await loadAll();
  } catch (err) {
    showError(err);
  } finally {
    saving.value = false;
  }
}

function openEditDiscoveryModal(d: TelegramDiscoveryItem): void {
  errorMessage.value = null;
  editingDiscovery.value = d;
  editDiscoveryName.value = d.tgDisplayName;
}

async function handleSaveDiscoveryEdit(): Promise<void> {
  const d = editingDiscovery.value;
  if (!d) return;
  saving.value = true;
  errorMessage.value = null;
  try {
    await updateTelegramDiscoveryApi(d.id, editDiscoveryName.value.trim());
    editingDiscovery.value = null;
    notice.value = "群成员显示昵称已更新。";
    await loadAll();
  } catch (err) {
    showError(err);
  } finally {
    saving.value = false;
  }
}

async function handleDeleteDiscovery(d: TelegramDiscoveryItem): Promise<void> {
  if (!window.confirm(`确定删除已发现的群成员「${d.tgDisplayName || d.tgUserId}」吗？（不会影响成员通讯录或历史账单）`)) {
    return;
  }
  saving.value = true;
  errorMessage.value = null;
  try {
    await deleteTelegramDiscoveryApi(d.id);
    if (editingDiscovery.value?.id === d.id) editingDiscovery.value = null;
    notice.value = "已删除该群成员发现记录。";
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
    notice.value = "已在群内发送成员自助登记入口（登记后需在后台手动上车）。";
  } catch (err) {
    showError(err);
  } finally {
    saving.value = false;
  }
}

function openEditCarConfig(car: CarItem): void {
  errorMessage.value = null;
  mergePreviewUrl.value = null;
  editingCar.value = car;
  const cfg = carConfigs.value[car.id];
  carConfigForm.targetId = cfg?.targetId ?? "";
  carConfigForm.qrAssetIds = cfg ? [...cfg.qrAssetIds] : [];
  carConfigForm.themeOverride = cfg?.themeOverride ?? "";
  carConfigForm.pinBillOverride =
    cfg?.pinBillOverride === null || cfg?.pinBillOverride === undefined
      ? ""
      : cfg.pinBillOverride
        ? "true"
        : "false";
  carConfigForm.customTitle = cfg?.customTitle ?? "";
  carConfigForm.customOpening = cfg?.customOpening ?? "";
  carConfigForm.customClosing = cfg?.customClosing ?? "";
  carConfigForm.customSalutation = cfg?.customSalutation ?? "";
  carConfigForm.hideOptionalSummary = cfg?.hideOptionalSummary ?? false;
  carConfigForm.notifyEnabled = cfg?.notifyEnabled ?? true;
}

async function handleSaveCarConfig(): Promise<void> {
  const car = editingCar.value;
  if (!car) return;
  saving.value = true;
  errorMessage.value = null;
  try {
    await saveCarNotificationConfigApi(car.id, {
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
    editingCar.value = null;
    notice.value = `「${car.title}」的通知配置已保存。`;
    await loadAll();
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
    notice.value = `已在本地合并 ${files.length} 张二维码并上传，点击下方「保存配置」生效。`;
  } catch (err) {
    showError(err);
  } finally {
    input.value = "";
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
    notice.value = "通知规则已保存（关闭通知不影响自动出账）。";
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
      ? "已暂停自动出账与提醒任务。"
      : "已恢复自动出账与提醒任务。";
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
    notice.value = `任务执行完成（${jobRunStatusLabel(res.status)}）：出账 ${res.generatedBills}，记账 ${res.inferredPayments}，提醒 ${res.scheduledReminders}，送达 ${res.outboxSent}。`;
    await loadAll();
  } catch (err) {
    showError(err);
  } finally {
    saving.value = false;
  }
}

function handleEscKey(e: KeyboardEvent): void {
  if (e.key !== "Escape") return;
  if (showBotConfigModal.value) showBotConfigModal.value = false;
  if (showAddTargetModal.value) showAddTargetModal.value = false;
  if (editingTarget.value) editingTarget.value = null;
  if (editingDiscovery.value) editingDiscovery.value = null;
  if (editingCar.value) editingCar.value = null;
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

    <!-- 顶部子页签 + 全局任务操作 -->
    <div class="row-between">
      <div class="tabs" role="tablist">
        <button
          type="button"
          class="tab"
          :class="{ 'tab-active': activeTab === 'bot' }"
          @click="activeTab = 'bot'"
        >
          机器人与合租群
        </button>
        <button
          type="button"
          class="tab"
          :class="{ 'tab-active': activeTab === 'rules' }"
          @click="activeTab = 'rules'"
        >
          合租车通知与模板
        </button>
        <button
          type="button"
          class="tab"
          :class="{ 'tab-active': activeTab === 'queue' }"
          @click="activeTab = 'queue'"
        >
          推送记录与任务日志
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
          {{ props.automationPaused ? "恢复自动任务" : "暂停自动任务" }}
        </button>
        <button
          class="button button-small"
          type="button"
          :disabled="saving || props.maintenanceMode"
          @click="handleRunJobNow"
        >
          立即执行任务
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

    <!-- 运行状态 KPI -->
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
              ? `${statusData.config.botUsername ? "@" + statusData.config.botUsername + " · " : ""}消息回调：${statusData.config.webhookSecretConfigured ? "已就绪" : "待配置"}`
              : "未配置时仍可纯后台使用"
          }}
        </span>
      </div>

      <div class="kpi-card">
        <span class="kpi-label">管理员绑定</span>
        <div class="kpi-value">
          <span :class="statusData.config.adminBound ? 'badge badge-ok' : 'badge badge-muted'">
            {{ statusData.config.adminBound ? "已绑定" : "未绑定" }}
          </span>
        </div>
        <span class="kpi-sub">
          {{
            statusData.config.adminBound
              ? `Telegram ID：${statusData.config.adminTgUserId}`
              : "点击下方「配置机器人」直接填写 ID"
          }}
        </span>
      </div>

      <div class="kpi-card">
        <span class="kpi-label">自动任务状态</span>
        <div class="kpi-value">
          <span :class="statusData.heartbeatHealthy ? 'badge badge-ok' : 'badge badge-degraded'">
            {{ statusData.heartbeatHealthy ? "正常" : "待运行 / 异常" }}
          </span>
        </div>
        <span class="kpi-sub">
          {{
            statusData.heartbeatWarning
              ? statusData.heartbeatWarning
              : statusData.lastJobRun
                ? `最近执行：${formatLocalDateTime(statusData.lastJobRun.startedAt)}`
                : "等待首次自动任务触发"
          }}
        </span>
      </div>

      <div class="kpi-card">
        <span class="kpi-label">消息推送队列</span>
        <div class="kpi-value">{{ pendingQueueTotal }} 条待处理</div>
        <span class="kpi-sub">
          已送达 {{ statusData.outboxCounts.sent }} · 待重试 {{ statusData.outboxCounts.retry }} ·
          待确认 {{ statusData.outboxCounts.unknown }} · 失败 {{ statusData.outboxCounts.dead }}
        </span>
      </div>
    </div>

    <!-- Tab 1: 机器人与合租群 -->
    <template v-if="activeTab === 'bot'">
      <!-- 机器人配置（列表风格） -->
      <section v-if="statusData" class="card stack">
        <div class="card-header">
          <div>
            <h2 class="card-title">通知机器人配置</h2>
            <p class="subtitle">填写机器人 Token 与管理员 Telegram ID 保存即完成绑定，并自动注册消息回调。</p>
          </div>
          <div class="actions-row">
            <button
              class="button button-small button-ghost"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="handleToggleDefaultPin"
            >
              默认置顶群账单：{{ statusData.config.pinBillsDefault ? "开启" : "关闭" }}
            </button>
            <button
              class="button button-small"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="openBotConfigModal"
            >
              {{ statusData.config.botTokenConfigured ? "修改机器人配置" : "+ 配置机器人" }}
            </button>
          </div>
        </div>

        <div class="list-item">
          <div class="stack" style="gap: 0.2rem; flex: 1; min-width: 0">
            <div class="row-gap" style="flex-wrap: wrap">
              <strong>
                {{
                  statusData.config.botUsername
                    ? `@${statusData.config.botUsername}`
                    : statusData.config.botTokenConfigured
                      ? "Telegram 通知机器人"
                      : "尚未配置通知机器人"
                }}
              </strong>
              <span :class="statusData.config.botTokenConfigured ? 'badge badge-ok' : 'badge badge-muted'">
                {{ statusData.config.botTokenConfigured ? "已启用" : "未配置" }}
              </span>
              <span v-if="statusData.config.adminBound" class="badge badge-muted">
                管理员 ID：{{ statusData.config.adminTgUserId }}
              </span>
            </div>
            <div class="muted small">
              <template v-if="statusData.config.botTokenConfigured">
                Token：{{ statusData.config.botTokenHint ?? "已保存" }}
                · 来源：{{ statusData.config.credentialsSource === "db" ? "后台加密保存" : "部署环境变量" }}
                · 消息回调：{{ statusData.config.webhookSecretConfigured ? "已就绪" : "待配置" }}
              </template>
              <template v-else>
                无需配置也可完整使用后台记账与到期提醒；如需自动群推送，请点击右上角「+ 配置机器人」。
              </template>
            </div>
          </div>
          <div class="actions-row">
            <button
              class="button button-small button-ghost"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="openBotConfigModal"
            >
              编辑
            </button>
          </div>
        </div>

        <div v-if="diagnostics" class="info-box stack">
          <div class="row-gap" style="flex-wrap: wrap">
            <strong>连通诊断结果：</strong>
            <span :class="diagnostics.botReachable ? 'badge badge-ok' : 'badge badge-err'">
              机器人 {{ diagnostics.botReachable ? `@${diagnostics.botUsername ?? "正常"}` : "不可达" }}
            </span>
            <span :class="diagnostics.webhookConfigured ? 'badge badge-ok' : 'badge badge-degraded'">
              消息回调 {{ diagnostics.webhookConfigured ? "已就绪" : "未就绪" }}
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

      <!-- 合租群列表 -->
      <section class="card stack">
        <div class="card-header">
          <div>
            <h2 class="card-title">合租群管理（{{ targets.length }}）</h2>
            <p class="subtitle">将机器人拉入合租群后会自动发现，也可手动登记群号与话题号。</p>
          </div>
          <button
            class="button button-small"
            type="button"
            :disabled="saving || props.maintenanceMode"
            @click="openAddTargetModal"
          >
            + 添加合租群
          </button>
        </div>

        <div v-if="targets.length === 0" class="muted">
          暂无合租群。将机器人加入合租群后会自动发现，或点击右上角「+ 添加合租群」。
        </div>
        <div v-else class="stack">
          <div v-for="t in targets" :key="t.id" class="list-item">
            <div class="stack" style="gap: 0.2rem; flex: 1; min-width: 0">
              <div class="row-gap" style="flex-wrap: wrap">
                <strong>{{ t.title }}</strong>
                <span v-if="t.topicTitle" class="badge badge-muted">话题：{{ t.topicTitle }}</span>
                <span :class="t.botCanSend ? 'badge badge-ok' : 'badge badge-err'">
                  {{ t.botCanSend ? "可发送" : "无发送权限" }}
                </span>
                <span :class="t.botCanPin ? 'badge badge-ok' : 'badge badge-muted'">
                  {{ t.botCanPin ? "可置顶" : "无置顶权限" }}
                </span>
              </div>
              <div class="muted small tabular-nums">
                群号：{{ t.chatId }}<template v-if="t.topicId"> · 话题号：#{{ t.topicId }}</template>
                · 同群可见：{{ t.memberVisibilityConfirmed ? "已开启" : "已关闭" }}
              </div>
            </div>
            <div class="actions-row">
              <button
                class="button button-small button-ghost"
                type="button"
                :disabled="saving || props.maintenanceMode"
                @click="openEditTargetModal(t)"
              >
                编辑
              </button>
              <button
                class="button button-small button-ghost"
                type="button"
                :disabled="saving || props.maintenanceMode"
                @click="handleConfirmVisibility(t)"
              >
                {{ t.memberVisibilityConfirmed ? "关闭同群可见" : "开启同群可见" }}
              </button>
              <button
                class="button button-small button-ghost"
                type="button"
                :disabled="saving || props.maintenanceMode"
                @click="handleSendRegisterPrompt(t.id)"
              >
                发送群内登记入口
              </button>
            </div>
          </div>
        </div>
      </section>

      <!-- 已发现的群成员（列表风格） -->
      <section class="card stack">
        <div class="card-header">
          <div>
            <h2 class="card-title">已发现的群成员（{{ discoveries.length }}）</h2>
            <p class="subtitle">记录在群内交互或自助登记过的 Telegram 身份，便于前往「合租 → 成员通讯录」绑定。</p>
          </div>
        </div>

        <div v-if="discoveries.length === 0" class="muted">暂无已发现的群成员身份。</div>
        <div v-else class="stack">
          <div v-for="d in discoveries" :key="d.id" class="list-item">
            <div class="stack" style="gap: 0.15rem; flex: 1; min-width: 0">
              <div class="row-gap" style="flex-wrap: wrap">
                <strong>{{ d.tgDisplayName }}</strong>
                <span v-if="d.tgUsername" class="muted small">@{{ d.tgUsername }}</span>
                <span class="badge badge-muted">{{ discoverySourceLabel(d.source) }}</span>
              </div>
              <div class="muted small tabular-nums">
                Telegram ID：{{ d.tgUserId }}
              </div>
            </div>
            <div class="actions-row">
              <span v-if="d.boundMemberName" class="badge badge-ok">已关联：{{ d.boundMemberName }}</span>
              <span v-else class="badge badge-muted">上车时可选用</span>
              <button
                class="button button-small button-ghost"
                type="button"
                :disabled="saving || props.maintenanceMode"
                @click="openEditDiscoveryModal(d)"
              >
                编辑
              </button>
            </div>
          </div>
        </div>
      </section>
    </template>

    <!-- Tab 2: 合租车通知与模板 -->
    <template v-if="activeTab === 'rules'">
      <!-- 合租车通知清单（列表优先 + 弹窗配置） -->
      <section class="card stack">
        <div class="card-header">
          <div>
            <h2 class="card-title">合租车通知清单（{{ cars.length }}）</h2>
            <p class="subtitle">集中管理每辆自建合租车的推送群组、账单模板风格与附带收款二维码。</p>
          </div>
        </div>

        <div v-if="cars.length === 0" class="muted">
          暂无自建合租车，请先在「合租」页创建合租车。
        </div>
        <div v-else class="stack">
          <div v-for="car in cars" :key="car.id" class="list-item">
            <div class="stack" style="gap: 0.2rem; flex: 1; min-width: 0">
              <div class="row-gap" style="flex-wrap: wrap">
                <strong>{{ car.title }}</strong>
                <span
                  :class="
                    carConfigs[car.id]?.notifyEnabled !== false && carConfigs[car.id]?.targetId
                      ? 'badge badge-ok'
                      : 'badge badge-muted'
                  "
                >
                  {{
                    carConfigs[car.id]?.notifyEnabled !== false && carConfigs[car.id]?.targetId
                      ? "群推送已启用"
                      : "未启用群推送"
                  }}
                </span>
                <span class="badge badge-muted">
                  {{ themeLabel(carConfigs[car.id]?.themeOverride) }}
                </span>
              </div>
              <div class="muted small">
                推送群组：{{ carTargetSummary(car.id) }}
                · 附带二维码：{{ carConfigs[car.id]?.qrAssetIds.length ?? 0 }} 张
              </div>
            </div>
            <div class="actions-row">
              <button
                class="button button-small button-ghost"
                type="button"
                :disabled="saving || props.maintenanceMode"
                @click="openEditCarConfig(car)"
              >
                配置
              </button>
            </div>
          </div>
        </div>
      </section>

      <!-- 通知规则与群消息模板 -->
      <section v-if="rulesForm && templateForm" class="card stack">
        <div class="card-header">
          <div>
            <h2 class="card-title">全局通知开关与群账单模板</h2>
            <p class="subtitle">关闭通知开关不会影响系统自动出账与后台待办。</p>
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
              <span>到期自动记账（可人工核正）</span>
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

    <!-- Tab 3: 推送记录与任务日志（全列表化） -->
    <template v-if="activeTab === 'queue'">
      <section class="card stack">
        <div class="card-header">
          <div>
            <h2 class="card-title">消息推送记录与人工核对（{{ outbox.length }}）</h2>
            <p class="subtitle">发送失败最多自动重试 5 次；因网络超时处于「状态待确认」时请人工核对后再处理。</p>
          </div>
        </div>

        <div v-if="outbox.length === 0" class="muted">暂无消息推送记录。</div>
        <div v-else class="stack">
          <div v-for="o in outbox" :key="o.id" class="list-item">
            <div class="stack" style="gap: 0.2rem; flex: 1; min-width: 0">
              <div class="row-gap" style="flex-wrap: wrap">
                <strong>{{ outboxEventTypeLabel(o.eventType) }}</strong>
                <span :class="outboxStatusBadgeClass(o.status)">
                  {{ outboxStatusLabel(o.status) }}
                </span>
                <span class="muted small tabular-nums">尝试 {{ o.attempts }}/5</span>
              </div>
              <div class="muted small">
                目标：{{ resolveOutboxTargetLabel(o) }} · 更新：{{ formatLocalDateTime(o.updatedAt) }}
                <template v-if="o.lastError"> · 原因：{{ o.lastError }}</template>
              </div>
            </div>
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
          </div>
        </div>
      </section>

      <section class="card stack">
        <div class="card-header">
          <h2 class="card-title">自动任务执行日志（{{ jobRuns.length }}）</h2>
        </div>

        <div v-if="jobRuns.length === 0" class="muted">暂无任务执行记录。</div>
        <div v-else class="stack">
          <div v-for="r in jobRuns" :key="r.id" class="list-item">
            <div class="stack" style="gap: 0.2rem; flex: 1; min-width: 0">
              <div class="row-gap" style="flex-wrap: wrap">
                <strong class="tabular-nums">{{ formatLocalDateTime(r.startedAt) }}</strong>
                <span class="badge badge-muted">{{ jobRunKindLabel(r.runKind) }}</span>
                <span :class="jobRunStatusBadgeClass(r.status)">
                  {{ jobRunStatusLabel(r.status) }}
                </span>
              </div>
              <div class="muted small tabular-nums">
                出账 {{ r.generatedBills }} · 自动记账 {{ r.inferredPayments }} · 提醒 {{ r.scheduledReminders }} ·
                送达 {{ r.outboxSent }}
                <template v-if="r.outboxUnknown > 0 || r.outboxDead > 0">
                  （待确认 {{ r.outboxUnknown }} / 失败 {{ r.outboxDead }}）
                </template>
              </div>
            </div>
          </div>
        </div>
      </section>
    </template>

    <!-- 弹窗 1：配置通知机器人（Token + 管理员 ID 一步完成） -->
    <div
      v-if="showBotConfigModal"
      class="modal-backdrop"
      @click.self="showBotConfigModal = false"
    >
      <div class="modal-dialog">
        <div class="modal-header">
          <strong>配置 Telegram 通知机器人</strong>
          <button
            type="button"
            class="button button-ghost button-small"
            aria-label="关闭"
            @click="showBotConfigModal = false"
          >
            ✕
          </button>
        </div>
        <form class="modal-body" @submit.prevent="handleSaveBotCredentials">
          <p class="muted small" style="margin: 0">
            从 @BotFather 获取机器人 Token，以及你的个人数字 Telegram ID；保存后将加密存储并自动注册消息回调，不包含在备份包中。
          </p>
          <label class="field">
            <span>
              机器人 Token{{ statusData?.config.botTokenConfigured ? "（留空则保持当前已保存的 Token）" : " *" }}
            </span>
            <input
              v-model="botConfigForm.botToken"
              type="password"
              autocomplete="off"
              :placeholder="statusData?.config.botTokenHint ? `当前：${statusData.config.botTokenHint}` : '例如：123456789:AAH...'"
              :required="!statusData?.config.botTokenConfigured"
            />
          </label>
          <label class="field">
            <span>管理员 Telegram ID（纯数字，留空则解绑管理员私聊）</span>
            <input
              v-model="botConfigForm.adminTgUserId"
              placeholder="例如：123456789"
            />
          </label>
          <div class="row-between">
            <button
              v-if="statusData?.config.credentialsSource === 'db'"
              class="button button-small button-danger"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="handleClearBotToken"
            >
              清除已保存 Token
            </button>
            <div class="actions-row" style="margin-left: auto">
              <button class="button button-small" type="submit" :disabled="saving || props.maintenanceMode">
                {{ saving ? "保存并校验中..." : "保存并绑定" }}
              </button>
              <button
                class="button button-small button-ghost"
                type="button"
                @click="showBotConfigModal = false"
              >
                取消
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>

    <!-- 弹窗 2：添加合租群 -->
    <div
      v-if="showAddTargetModal"
      class="modal-backdrop"
      @click.self="showAddTargetModal = false"
    >
      <div class="modal-dialog">
        <div class="modal-header">
          <strong>添加合租群</strong>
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
              <span>群号（支持负数群 ID）*</span>
              <input v-model="targetForm.chatId" placeholder="-1001234567890" required />
            </label>
            <label class="field">
              <span>话题号（选填）</span>
              <input v-model="targetForm.topicId" placeholder="例如：42" />
            </label>
            <label class="field">
              <span>群名称 *</span>
              <input v-model="targetForm.title" placeholder="例如：家庭合租群" required />
            </label>
            <label class="field">
              <span>话题名称（选填）</span>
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
              class="button button-small"
              type="submit"
              :disabled="saving || props.maintenanceMode || !targetForm.chatId.trim() || !targetForm.title.trim()"
            >
              保存合租群
            </button>
            <button
              class="button button-small button-ghost"
              type="button"
              @click="showAddTargetModal = false"
            >
              取消
            </button>
          </div>
        </form>
      </div>
    </div>

    <!-- 弹窗 2B：编辑合租群（含左下角安全删除） -->
    <div
      v-if="editingTarget"
      class="modal-backdrop"
      @click.self="editingTarget = null"
    >
      <div class="modal-dialog">
        <div class="modal-header">
          <strong>编辑合租群 · {{ editingTarget.title }}</strong>
          <button
            type="button"
            class="button button-ghost button-small"
            aria-label="关闭"
            @click="editingTarget = null"
          >
            ✕
          </button>
        </div>
        <form class="modal-body" @submit.prevent="handleSaveTargetEdit">
          <div class="field">
            <span>群号 / 话题号（只读）</span>
            <div class="field-static tabular-nums">
              {{ editingTarget.chatId }}<template v-if="editingTarget.topicId"> #{{ editingTarget.topicId }}</template>
            </div>
          </div>
          <label class="field">
            <span>群名称 *</span>
            <input v-model="editTargetForm.title" required :disabled="props.maintenanceMode" />
          </label>
          <label class="field">
            <span>话题名称（选填）</span>
            <input v-model="editTargetForm.topicTitle" :disabled="props.maintenanceMode" />
          </label>
          <div class="row-between">
            <button
              class="button button-small button-danger"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="handleDeleteTarget(editingTarget)"
            >
              删除合租群
            </button>
            <div class="actions-row">
              <button class="button button-small" type="submit" :disabled="saving || props.maintenanceMode">
                保存修改
              </button>
              <button
                class="button button-small button-ghost"
                type="button"
                @click="editingTarget = null"
              >
                取消
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>

    <!-- 弹窗 2C：编辑已发现群成员昵称（含左下角删除） -->
    <div
      v-if="editingDiscovery"
      class="modal-backdrop"
      @click.self="editingDiscovery = null"
    >
      <div class="modal-dialog">
        <div class="modal-header">
          <strong>编辑群成员昵称</strong>
          <button
            type="button"
            class="button button-ghost button-small"
            aria-label="关闭"
            @click="editingDiscovery = null"
          >
            ✕
          </button>
        </div>
        <form class="modal-body" @submit.prevent="handleSaveDiscoveryEdit">
          <div class="field">
            <span>Telegram 身份（只读）</span>
            <div class="field-static tabular-nums">
              ID：{{ editingDiscovery.tgUserId }}<template v-if="editingDiscovery.tgUsername"> · @{{ editingDiscovery.tgUsername }}</template>
            </div>
          </div>
          <label class="field">
            <span>显示昵称 *</span>
            <input
              v-model="editDiscoveryName"
              placeholder="输入便于辨认的成员昵称"
              required
              :disabled="props.maintenanceMode"
            />
          </label>
          <div class="row-between">
            <button
              class="button button-small button-danger"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="handleDeleteDiscovery(editingDiscovery)"
            >
              删除记录
            </button>
            <div class="actions-row">
              <button class="button button-small" type="submit" :disabled="saving || props.maintenanceMode">
                保存昵称
              </button>
              <button
                class="button button-small button-ghost"
                type="button"
                @click="editingDiscovery = null"
              >
                取消
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>

    <!-- 弹窗 3：配置单辆合租车的群组、模板与二维码 -->
    <div
      v-if="editingCar"
      class="modal-backdrop"
      @click.self="editingCar = null"
    >
      <div class="modal-dialog">
        <div class="modal-header">
          <strong>通知配置 · {{ editingCar.title }}</strong>
          <button
            type="button"
            class="button button-ghost button-small"
            aria-label="关闭"
            @click="editingCar = null"
          >
            ✕
          </button>
        </div>
        <form class="modal-body" @submit.prevent="handleSaveCarConfig">
          <div class="form-grid">
            <label class="field">
              <span>推送目标合租群</span>
              <select v-model="carConfigForm.targetId" :disabled="props.maintenanceMode">
                <option value="">不发群（仅后台管理）</option>
                <option v-for="t in targets" :key="t.id" :value="t.id">
                  {{ t.title }}{{ t.topicTitle ? ` / ${t.topicTitle}` : "" }} ({{ t.chatId }}{{ t.topicId ? "#" + t.topicId : "" }})
                </option>
              </select>
            </label>
            <label class="field">
              <span>群账单模板风格</span>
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
            <label class="checkbox-row">
              <input
                v-model="carConfigForm.notifyEnabled"
                type="checkbox"
                :disabled="props.maintenanceMode"
              />
              <span>启用该车群推送</span>
            </label>
          </div>

          <div class="form-section">
            <h3 class="form-section-title">随账单附带的收款二维码</h3>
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
              暂无已上传收款二维码，可前往「资金」页上传，或在下方多选本地图片横向合图上传。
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
                <span>多选二维码横向合图上传</span>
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
              style="max-height: 120px; width: auto; align-self: flex-start; border-radius: 6px; border: 1px solid var(--border)"
            />
          </div>

          <div class="actions-row">
            <button class="button button-small" type="submit" :disabled="saving || props.maintenanceMode">
              保存配置
            </button>
            <button
              class="button button-small button-ghost"
              type="button"
              @click="editingCar = null"
            >
              取消
            </button>
          </div>
        </form>
      </div>
    </div>
  </div>
</template>
