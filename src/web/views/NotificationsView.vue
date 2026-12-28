<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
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
import { ApiClientError, getSettings } from "../api/client";
import { listCarsApi } from "../api/s02";
import { listQrAssetsApi, uploadQrAssetApi, deleteQrAssetApi } from "../api/s03";
import {
  createTelegramTargetApi,
  deleteTelegramDiscoveryApi,
  deleteTelegramTargetApi,
  getMessageTemplateApi,
  getNexBotGatewayConfigApi,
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
  saveNexBotGatewayConfigApi,
  testSendCarNotificationApi,
  saveTelegramCredentialsApi,
  sendTargetRegisterPromptApi,
  testSendMessageTemplateApi,
  toggleAutomationPausedApi,
  type NexBotGatewayConfigView,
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

type NotifyTab = "bot" | "policies" | "template" | "queue";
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
const defaultDailyNotifyTime = ref("09:00");

// 机器人直配弹窗
const showBotConfigModal = ref(false);
const botConfigForm = reactive({
  botToken: "",
  adminTgUserId: "",
});

// NexBot 统一网关配置弹窗（保留原机器人配置，新增网关通道）
const nexbotConfig = ref<NexBotGatewayConfigView | null>(null);
const showNexBotModal = ref(false);
const nexbotForm = reactive({
  mode: "direct" as "direct" | "nexbot",
  apiBaseUrl: "",
  serviceKey: "nexsub",
  apiToken: "",
  callbackSecret: "",
  adminRouteKey: "nexsub.admin.dm",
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

const rulesForm = ref<NotificationRulesConfig | null>(null);
const templateForm = ref<MessageTemplateConfig | null>(null);
const previewResult = ref<RenderedBatchPreview | null>(null);
const previewLoading = ref(false);
let previewDebounceTimer: ReturnType<typeof setTimeout> | null = null;

const isNexBotMode = computed(() => nexbotConfig.value?.mode === "nexbot");
const isNexBotReady = computed(() =>
  Boolean(
    nexbotConfig.value?.mode === "nexbot" &&
      nexbotConfig.value.apiTokenConfigured &&
      (nexbotConfig.value.hasServiceBinding || Boolean(nexbotConfig.value.apiBaseUrl)),
  ),
);
const isAdminDmReady = computed(() =>
  isNexBotMode.value
    ? Boolean(isNexBotReady.value && nexbotConfig.value?.adminRouteKey)
    : Boolean(statusData.value?.config.adminBound),
);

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
  if (theme === "attendant") return "乘务播报";
  if (theme === "plain") return "简洁账单";
  return "跟随默认模板";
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
      return "重试中";
    case "unknown":
      return "待核实";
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
    bill_batch_created: "新账期出账通知",
    car_bill_notify: "合租账单通知",
    bill_reminder: "到期与逾期提醒",
    "car_batch.reminder": "逾期提醒",
    overdue_reminder: "逾期账单提醒",
    renewal_reminder: "余额不足续费提醒",
    low_balance_alert: "账户余额预警",
    claim_pending_alert: "付款待审核提醒",
    daily_digest: "每日待办汇总",
    "admin.reminder": "管理员私聊提醒",
    admin_alert: "系统异常告警",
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
      return "定时触发";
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
      return "纯文字消息";
    case "photo_caption":
      return "图文消息（附收款码）";
    case "text_plus_photo_reply":
      return "图文分条发送";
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
    const [st, nbCfg, tgts, disc, carList, cfgList, qrs, rules, tpl, ob, runs, prefs] = await Promise.all([
      getTelegramStatusApi(),
      getNexBotGatewayConfigApi().catch(() => null),
      listTelegramTargetsApi(),
      listTelegramDiscoveriesApi(),
      listCarsApi(),
      listCarNotificationConfigsApi(),
      listQrAssetsApi(),
      getNotificationRulesApi(),
      getMessageTemplateApi(),
      listOutboxEventsApi(),
      listJobRunsApi(),
      getSettings().catch(() => null),
    ]);
    statusData.value = st;
    if (prefs?.defaultDailyNotifyTime) {
      defaultDailyNotifyTime.value = prefs.defaultDailyNotifyTime;
    }
    nexbotConfig.value = nbCfg;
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
    if (activeTab.value === "template") {
      void refreshTemplatePreview();
    }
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

function openNexBotModal(): void {
  errorMessage.value = null;
  const cur = nexbotConfig.value;
  nexbotForm.mode = cur?.mode ?? "direct";
  nexbotForm.apiBaseUrl = cur?.apiBaseUrl ?? "https://nexbot.miozen.uk";
  nexbotForm.serviceKey = cur?.serviceKey || "nexsub";
  nexbotForm.apiToken = "";
  nexbotForm.callbackSecret = "";
  nexbotForm.adminRouteKey = cur?.adminRouteKey || "nexsub.admin.dm";
  showNexBotModal.value = true;
}

async function handleSaveNexBotConfig(clearSecrets = false): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  try {
    const saved = await saveNexBotGatewayConfigApi({
      mode: nexbotForm.mode,
      apiBaseUrl: nexbotForm.apiBaseUrl.trim(),
      serviceKey: nexbotForm.serviceKey.trim() || "nexsub",
      apiToken: clearSecrets ? undefined : nexbotForm.apiToken.trim() || undefined,
      callbackSecret: clearSecrets ? undefined : nexbotForm.callbackSecret.trim() || undefined,
      adminRouteKey: nexbotForm.adminRouteKey.trim() || "nexsub.admin.dm",
      clearSecrets,
    });
    nexbotConfig.value = saved;
    nexbotForm.apiToken = "";
    nexbotForm.callbackSecret = "";
    if (!clearSecrets) {
      showNexBotModal.value = false;
    }
    notice.value = clearSecrets
      ? "已清除后台保存的 NexBot 网关密钥。"
      : saved.mode === "nexbot"
        ? "已保存并切换至 NexBot 统一网关通道。"
        : "已保存 NexBot 网关配置（当前仍使用原机器人直连）。";
  } catch (err) {
    showError(err);
  } finally {
    saving.value = false;
  }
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
      notice.value = `机器人配置已保存并完成绑定（@${res.config.botUsername ?? res.config.botId}），回调已就绪。`;
    } else {
      notice.value = "机器人与管理员私聊配置已保存。";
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
    notice.value = next ? "已开启默认置顶群账单。" : "已关闭默认置顶群账单。";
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
  if (
    !window.confirm(
      `确定删除已发现的群成员「${d.tgDisplayName || d.tgUserId}」吗？（不会影响成员通讯录或历史账单）`,
    )
  ) {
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
    notice.value = "已在群内发送成员自助登记入口（登记后可在合租页选用上车）。";
  } catch (err) {
    showError(err);
  } finally {
    saving.value = false;
  }
}

function openEditCarConfig(car: CarItem): void {
  errorMessage.value = null;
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
  let newlyCreatedCombinedQrId: string | null = null;
  try {
    const oldConfig = carConfigs.value[car.id];
    const selected = carConfigForm.qrAssetIds.filter((id) => {
      const found = qrAssets.value.find((q) => q.id === id);
      return !found || !found.isGenerated;
    });
    if (selected.length > 6) throw new Error("每辆车最多选择 6 张收款二维码。");
    const unchanged = oldConfig && JSON.stringify(oldConfig.qrAssetIds) === JSON.stringify(selected);
    let combinedQrAssetId = unchanged ? oldConfig.combinedQrAssetId ?? null : null;
    if (selected.length > 1 && !combinedQrAssetId) {
      const images = await Promise.all(selected.map(async id => {
        const response = await fetch(`/api/v1/qr-assets/${encodeURIComponent(id)}/image`);
        if (!response.ok) throw new Error("收款二维码加载失败。");
        return createImageBitmap(await response.blob());
      }));
      try {
        const columns = Math.min(2, images.length);
        const cell = 640;
        const canvas = document.createElement("canvas");
        canvas.width = columns * cell;
        canvas.height = Math.ceil(images.length / columns) * cell;
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("当前浏览器无法合并二维码。");
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.imageSmoothingEnabled = false;
        images.forEach((image, index) => {
          const scale = Math.min((cell - 48) / image.width, (cell - 48) / image.height);
          const w = Math.round(image.width * scale), h = Math.round(image.height * scale);
          ctx.drawImage(image, index % columns * cell + (cell - w) / 2, Math.floor(index / columns) * cell + (cell - h) / 2, w, h);
        });
        const result = await uploadQrAssetApi({
          label: `合租收款码 · ${car.title}`.slice(0, 60), contentType: "image/png",
          imageBase64: canvas.toDataURL("image/png").split(",")[1]!,
          isGenerated: true,
        });
        combinedQrAssetId = result.qrId;
        newlyCreatedCombinedQrId = result.qrId;
      } finally { images.forEach(image => image.close()); }
    }
    await saveCarNotificationConfigApi(car.id, {
      targetId: carConfigForm.targetId || null,
      qrAssetIds: selected,
      combinedQrAssetId,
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
    newlyCreatedCombinedQrId = null;
    if (oldConfig?.combinedQrAssetId && oldConfig.combinedQrAssetId !== combinedQrAssetId) {
      await deleteQrAssetApi(oldConfig.combinedQrAssetId).catch(() => undefined);
    }
    editingCar.value = null;
    notice.value = `「${car.title}」的通知配置已保存。`;
    await loadAll();
  } catch (err) {
    if (newlyCreatedCombinedQrId) {
      await deleteQrAssetApi(newlyCreatedCombinedQrId).catch(() => undefined);
    }
    showError(err);
  } finally {
    saving.value = false;
  }
}

async function handleTestSendCar(car: CarItem): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  try {
    const res = await testSendCarNotificationApi(car.id);
    const sourceText = res.usedRealBatch ? "使用最新真实账期" : "使用在车成员预览";
    const qrText = res.hasQr ? "并附带收款二维码" : "未附带二维码";
    notice.value = `「${car.title}」测试通知已发送到管理员私聊（${sourceText}，${qrText}，未发群）。`;
  } catch (err) {
    showError(err);
  } finally {
    saving.value = false;
  }
}

async function handleSaveRules(): Promise<void> {
  if (!rulesForm.value) return;
  const intervalDays = Number(rulesForm.value.overdueReminderIntervalDays);
  if (!Number.isInteger(intervalDays) || intervalDays < 1 || intervalDays > 30) {
    errorMessage.value = "逾期提醒间隔天数必须为 1 到 30 之间的整数。";
    return;
  }
  saving.value = true;
  errorMessage.value = null;
  try {
    rulesForm.value = await updateNotificationRulesApi({
      globalEnabled: rulesForm.value.globalEnabled,
      renewalEnabled: rulesForm.value.renewalEnabled,
      lowBalanceEnabled: rulesForm.value.lowBalanceEnabled,
      carBillEnabled: rulesForm.value.carBillEnabled,
      overdueReminderEnabled: rulesForm.value.overdueReminderEnabled,
      overdueReminderIntervalDays: intervalDays,
      leaveReminderEnabled: rulesForm.value.leaveReminderEnabled,
      dailyDigestEnabled: rulesForm.value.dailyDigestEnabled,
      dailyDigestOnlyWhenTodos: rulesForm.value.dailyDigestOnlyWhenTodos,
      adminAlertEnabled: rulesForm.value.adminAlertEnabled,
      autoInferredEnabled: rulesForm.value.autoInferredEnabled,
    });
    notice.value = "通知策略已保存。";
  } catch (err) {
    showError(err);
  } finally {
    saving.value = false;
  }
}

interface TgPreviewToken {
  kind: "text" | "bold" | "code";
  text: string;
}

function decodeTgHtmlEntities(raw: string): string {
  return raw
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&amp;", "&");
}

function parseTelegramHtmlLine(line: string): TgPreviewToken[] {
  const tokens: TgPreviewToken[] = [];
  const regex = /<(b|code)>([\s\S]*?)<\/\1>/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({
        kind: "text",
        text: decodeTgHtmlEntities(line.slice(lastIndex, match.index)),
      });
    }
    tokens.push({
      kind: match[1] === "b" ? "bold" : "code",
      text: decodeTgHtmlEntities(match[2] ?? ""),
    });
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < line.length) {
    tokens.push({
      kind: "text",
      text: decodeTgHtmlEntities(line.slice(lastIndex)),
    });
  }
  return tokens;
}

const parsedPreviewLines = computed<TgPreviewToken[][]>(() => {
  if (!previewResult.value) return [];
  return previewResult.value.text.split("\n").map(parseTelegramHtmlLine);
});

async function refreshTemplatePreview(): Promise<void> {
  if (!templateForm.value) return;
  previewLoading.value = true;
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
  } catch {
    // Keep previous preview on transient error
  } finally {
    previewLoading.value = false;
  }
}

function scheduleTemplatePreview(): void {
  if (activeTab.value !== "template") return;
  if (previewDebounceTimer !== null) {
    clearTimeout(previewDebounceTimer);
  }
  previewDebounceTimer = setTimeout(() => {
    previewDebounceTimer = null;
    void refreshTemplatePreview();
  }, 240);
}

watch(activeTab, (tab) => {
  if (tab === "template" && templateForm.value) {
    void refreshTemplatePreview();
  }
});

watch(
  () =>
    templateForm.value
      ? [
          templateForm.value.defaultTheme,
          templateForm.value.salutation,
          templateForm.value.titleTemplate,
          templateForm.value.openingTemplate,
          templateForm.value.closingTemplate,
          templateForm.value.hideOptionalSummary,
        ]
      : null,
  () => {
    scheduleTemplatePreview();
  },
);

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
    notice.value = "群账单模板已保存（后续新账期生效）。";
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
    notice.value = "已重置为默认模板（乘务播报）。";
    await refreshTemplatePreview();
  } catch (err) {
    showError(err);
  } finally {
    saving.value = false;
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
    notice.value = "已通过机器人发送测试消息至管理员私聊。";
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
  if (previewDebounceTimer !== null) {
    clearTimeout(previewDebounceTimer);
    previewDebounceTimer = null;
  }
});
</script>

<template>
  <p v-if="statusData?.config.credentialWarning" class="warn-box">{{ statusData.config.credentialWarning }}</p>
  <div class="stack">
    <FloatingNotice
      :error="errorMessage"
      :notice="notice"
      @clear-error="errorMessage = null"
      @clear-notice="notice = null"
    />

    <!-- 顶部 4 个子页签 + 全局任务操作 -->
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
          :class="{ 'tab-active': activeTab === 'policies' }"
          @click="activeTab = 'policies'"
        >
          通知策略
        </button>
        <button
          type="button"
          class="tab"
          :class="{ 'tab-active': activeTab === 'template' }"
          @click="activeTab = 'template'"
        >
          消息模板
        </button>
        <button
          type="button"
          class="tab"
          :class="{ 'tab-active': activeTab === 'queue' }"
          @click="activeTab = 'queue'"
        >
          发送与执行记录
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

    <!-- 状态摘要 KPI -->
    <div v-if="statusData" class="kpi-grid">
      <div class="kpi-card">
        <span class="kpi-label">{{ isNexBotMode ? "消息通道（NexBot 网关）" : "机器人状态" }}</span>
        <div class="kpi-value">
          <span
            v-if="isNexBotMode"
            :class="isNexBotReady ? 'badge badge-ok' : 'badge badge-degraded'"
          >
            {{ isNexBotReady ? "网关已就绪" : "网关待配置" }}
          </span>
          <span
            v-else
            :class="statusData.config.botTokenConfigured ? 'badge badge-ok' : 'badge badge-muted'"
          >
            {{ statusData.config.botTokenConfigured ? "已配置" : "未配置" }}
          </span>
        </div>
        <span class="kpi-sub">
          <template v-if="isNexBotMode">
            {{
              nexbotConfig?.hasServiceBinding
                ? "Worker 内部直连"
                : nexbotConfig?.apiBaseUrl || "未填写网关地址"
            }}
            · {{ nexbotConfig?.callbackSecretConfigured ? "回调已签" : "回调待配" }}
          </template>
          <template v-else>
            {{
              statusData.config.botTokenConfigured
                ? `${statusData.config.botUsername ? "@" + statusData.config.botUsername + " · " : ""}${statusData.config.webhookSecretConfigured ? "回调正常" : "回调待配置"}`
                : "未配置时仍可纯后台使用"
            }}
          </template>
        </span>
      </div>

      <div class="kpi-card">
        <span class="kpi-label">管理员私聊</span>
        <div class="kpi-value">
          <span
            v-if="isNexBotMode"
            :class="isAdminDmReady ? 'badge badge-ok' : 'badge badge-muted'"
          >
            {{ isAdminDmReady ? "经网关路由" : "未就绪" }}
          </span>
          <span v-else :class="statusData.config.adminBound ? 'badge badge-ok' : 'badge badge-muted'">
            {{ statusData.config.adminBound ? "已绑定" : "未绑定" }}
          </span>
        </div>
        <span class="kpi-sub">
          <template v-if="isNexBotMode">
            路由：{{ nexbotConfig?.adminRouteKey || "nexsub.admin.dm" }}
          </template>
          <template v-else>
            {{
              statusData.config.adminBound
                ? `ID ${statusData.config.adminTgUserId}`
                : "点击下方「配置机器人」直接绑定"
            }}
          </template>
        </span>
      </div>

      <div class="kpi-card">
        <span class="kpi-label">定时任务</span>
        <div class="kpi-value">
          <span :class="statusData.heartbeatHealthy ? 'badge badge-ok' : 'badge badge-degraded'">
            {{ statusData.heartbeatHealthy ? "运行正常" : "待运行 / 异常" }}
          </span>
        </div>
        <span class="kpi-sub">
          {{
            statusData.heartbeatWarning
              ? statusData.heartbeatWarning
              : statusData.lastJobRun
                ? `最近执行：${formatLocalDateTime(statusData.lastJobRun.startedAt)}`
                : "等待首次定时触发"
          }}
        </span>
      </div>

      <div class="kpi-card">
        <span class="kpi-label">消息队列</span>
        <div class="kpi-value">{{ pendingQueueTotal }} 条待发送</div>
        <span class="kpi-sub">
          已送达 {{ statusData.outboxCounts.sent }} · 重试中 {{ statusData.outboxCounts.retry }} ·
          待核实 {{ statusData.outboxCounts.unknown }} · 失败 {{ statusData.outboxCounts.dead }}
        </span>
      </div>
    </div>

    <!-- Tab 1: 机器人与群组 -->
    <template v-if="activeTab === 'bot'">
      <section v-if="statusData" class="card stack">
        <div class="card-header">
          <div>
            <h2 class="card-title">通知机器人配置</h2>
            <p class="subtitle">填写机器人 Token 与管理员 Telegram ID 保存即完成绑定，并自动注册回调。</p>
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
                · 回调状态：{{ statusData.config.webhookSecretConfigured ? "正常" : "待配置" }}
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

        <!-- NexBot 统一网关通道（与原通知机器人并存，可随时切换） -->
        <div class="list-item">
          <div class="stack" style="gap: 0.2rem; flex: 1; min-width: 0">
            <div class="row-gap" style="flex-wrap: wrap">
              <strong>NexBot 统一网关</strong>
              <span
                :class="
                  nexbotConfig?.mode === 'nexbot' ? 'badge badge-ok' : 'badge badge-muted'
                "
              >
                {{ nexbotConfig?.mode === "nexbot" ? "当前生效通道" : "未启用（当前走原机器人直连）" }}
              </span>
              <span v-if="nexbotConfig?.hasServiceBinding" class="badge badge-ok">
                Worker 直连可用
              </span>
            </div>
            <div class="muted small">
              <template v-if="nexbotConfig && (nexbotConfig.apiBaseUrl || nexbotConfig.apiTokenConfigured)">
                网关：{{ nexbotConfig.apiBaseUrl || "Service Binding" }}
                · 应用标识：{{ nexbotConfig.serviceKey }}
                · 令牌：{{ nexbotConfig.apiTokenHint ?? (nexbotConfig.apiTokenConfigured ? "已配置" : "未配置") }}
                · 回调密钥：{{ nexbotConfig.callbackSecretHint ?? (nexbotConfig.callbackSecretConfigured ? "已配置" : "未配置") }}
              </template>
              <template v-else>
                可选接入 NexBot 统一消息网关，保留原通知机器人设置不变，可随时无损切换。
              </template>
            </div>
            <div v-if="nexbotConfig?.warning" class="error-box small">
              {{ nexbotConfig.warning }}
            </div>
          </div>
          <div class="actions-row">
            <button
              class="button button-small button-ghost"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="openNexBotModal"
            >
              配置网关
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
              消息回调 {{ diagnostics.webhookConfigured ? "正常" : "未就绪" }}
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
        <div v-else class="stack list-scroll">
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

      <section class="card stack">
        <div class="card-header">
          <div>
            <h2 class="card-title">已发现的群成员（{{ discoveries.length }}）</h2>
            <p class="subtitle">记录群内交互或自助登记过的 Telegram 身份，在「合租」页上车时可直接选用。</p>
          </div>
        </div>

        <div v-if="discoveries.length === 0" class="muted">暂无已发现的群成员身份。</div>
        <div v-else class="stack list-scroll">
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

    <!-- Tab 2: 通知策略（合租车清单 + 三组清晰开关） -->
    <template v-else-if="activeTab === 'policies'">
      <section class="card stack">
        <div class="card-header">
          <div>
            <h2 class="card-title">合租车通知清单（{{ cars.length }}）</h2>
            <p class="subtitle">集中配置每辆合租车的推送群组、消息风格与附带收款二维码。</p>
          </div>
        </div>

        <div v-if="cars.length === 0" class="muted">
          暂无自建合租车，请先在「合租」页创建合租车。
        </div>
        <div v-else class="stack list-scroll">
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
                · 附带收款码：{{ carConfigs[car.id]?.qrAssetIds.length ?? 0 }} 张
              </div>
            </div>
            <div class="actions-row">
              <button
                class="button button-small button-ghost"
                type="button"
                :disabled="saving || props.maintenanceMode || !isAdminDmReady"
                :title="
                  isAdminDmReady
                    ? '发送到管理员私聊预览（含二维码，不发群）'
                    : isNexBotMode
                      ? '请先完善 NexBot 网关配置'
                      : '请先绑定管理员 Telegram 私聊'
                "
                @click="handleTestSendCar(car)"
              >
                发送测试
              </button>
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

      <section v-if="rulesForm" class="card stack">
        <div class="card-header">
          <div>
            <h2 class="card-title">推送开关策略</h2>
            <p class="subtitle">按作用对象区分管理；关闭推送不影响系统自动出账与后台待办。</p>
          </div>
          <button
            class="button button-small"
            type="button"
            :disabled="saving || props.maintenanceMode"
            @click="handleSaveRules"
          >
            保存策略
          </button>
        </div>

        <div class="form-section">
          <h3 class="form-section-title">全局策略</h3>
          <div class="checkbox-grid">
            <label class="checkbox-chip">
              <input v-model="rulesForm.globalEnabled" type="checkbox" :disabled="props.maintenanceMode" />
              <span>启用消息通知</span>
            </label>
            <label class="checkbox-chip">
              <input v-model="rulesForm.autoInferredEnabled" type="checkbox" :disabled="props.maintenanceMode" />
              <span>自动续费记账</span>
            </label>
          </div>
          <p class="muted small" style="margin: 0">
            关闭「启用消息通知」将暂停全部 Telegram 推送；「自动续费记账」在订阅到期时自动登记支出，支持后续人工核实修正。
          </p>
        </div>

        <div class="form-section">
          <h3 class="form-section-title">合租群通知</h3>
          <div class="checkbox-grid">
            <label class="checkbox-chip">
              <input v-model="rulesForm.carBillEnabled" type="checkbox" :disabled="props.maintenanceMode" />
              <span>新账期出账通知</span>
            </label>
          </div>
        </div>

        <div class="form-section">
          <h3 class="form-section-title">逾期提醒</h3>
          <div class="form-grid" style="align-items: end">
            <label class="checkbox-chip">
              <input v-model="rulesForm.overdueReminderEnabled" type="checkbox" :disabled="props.maintenanceMode" />
              <span>启用逾期提醒</span>
            </label>
            <label class="field">
              <span>提醒间隔天数 N（1–30 天）</span>
              <input
                v-model.number="rulesForm.overdueReminderIntervalDays"
                type="number"
                min="1"
                max="30"
                step="1"
                :disabled="props.maintenanceMode"
              />
            </label>
          </div>
          <p class="muted small" style="margin: 0">
            发送时间：<strong>{{ defaultDailyNotifyTime }}</strong>（跟随系统设置的「日常提醒时间」）。
            规则：账单逾期天数大于 0 且能被 {{ rulesForm.overdueReminderIntervalDays }} 整除时在合租群提醒，付清即停；自动跳过待审核申报、下车冲突及未开启通知的合租车。
          </p>
          <p class="muted small" style="margin: 0">
            运行说明：系统每小时检查一次，单次最多派发 10 条，发送失败最多尝试 5 次，结果不明的不自动重发。
          </p>
        </div>

        <div class="form-section">
          <h3 class="form-section-title">管理员私聊通知</h3>
          <div class="checkbox-grid">
            <label class="checkbox-chip">
              <input v-model="rulesForm.renewalEnabled" type="checkbox" :disabled="props.maintenanceMode" />
              <span>余额不足续费提醒</span>
            </label>
            <label class="checkbox-chip">
              <input v-model="rulesForm.lowBalanceEnabled" type="checkbox" :disabled="props.maintenanceMode" />
              <span>账户余额预警</span>
            </label>
            <label class="checkbox-chip">
              <input v-model="rulesForm.dailyDigestEnabled" type="checkbox" :disabled="props.maintenanceMode" />
              <span>每日待办汇总（{{ defaultDailyNotifyTime }}）</span>
            </label>
            <label class="checkbox-chip">
              <input v-model="rulesForm.dailyDigestOnlyWhenTodos" type="checkbox" :disabled="props.maintenanceMode" />
              <span>仅存在待办时发送汇总</span>
            </label>
            <label class="checkbox-chip">
              <input v-model="rulesForm.adminAlertEnabled" type="checkbox" :disabled="props.maintenanceMode" />
              <span>系统异常告警</span>
            </label>
          </div>
        </div>
      </section>
    </template>

    <!-- Tab 3: 消息模板（独立双栏：左配置 / 右实时预览） -->
    <template v-else-if="activeTab === 'template'">
      <div v-if="templateForm" class="two-col">
        <!-- 左栏：群账单模板配置 -->
        <section class="card stack">
          <div class="card-header">
            <div>
              <h2 class="card-title">群账单模板配置</h2>
              <p class="subtitle">修改仅影响后续新发账单，历史群消息保持原风格同步状态。</p>
            </div>
          </div>

          <div class="form-grid">
            <label class="field">
              <span>消息风格</span>
              <select v-model="templateForm.defaultTheme" :disabled="props.maintenanceMode">
                <option value="attendant">乘务播报（默认）</option>
                <option value="plain">简洁账单</option>
              </select>
            </label>
            <label class="field">
              <span>成员称呼</span>
              <input v-model="templateForm.salutation" :disabled="props.maintenanceMode" />
            </label>
            <label class="field full-span">
              <span>账单标题（支持变量 <code v-pre>{{carTitle}} {{startDate}}</code>）</span>
              <input v-model="templateForm.titleTemplate" :disabled="props.maintenanceMode" />
            </label>
            <label class="field full-span">
              <span>开场说明</span>
              <textarea v-model="templateForm.openingTemplate" rows="2" :disabled="props.maintenanceMode" />
            </label>
            <label class="field full-span">
              <span>底部附言</span>
              <textarea v-model="templateForm.closingTemplate" rows="2" :disabled="props.maintenanceMode" />
            </label>
            <label class="checkbox-chip full-span" style="justify-self: start">
              <input v-model="templateForm.hideOptionalSummary" type="checkbox" :disabled="props.maintenanceMode" />
              <span>精简显示（隐藏金额汇总行）</span>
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
              :disabled="saving || props.maintenanceMode"
              @click="handleTestSendTemplate"
            >
              发送测试消息
            </button>
            <button
              class="button button-small button-ghost"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="handleRestoreTemplate"
            >
              重置为默认
            </button>
          </div>
        </section>

        <!-- 右栏：实时消息效果预览 -->
        <section class="card stack">
          <div class="card-header">
            <div>
              <h2 class="card-title">消息效果预览</h2>
              <p class="subtitle">随左侧编辑自动更新；「发送测试消息」将通过机器人发往管理员私聊。</p>
            </div>
            <span v-if="previewResult" class="badge badge-muted">
              {{ previewModeLabel(previewResult.mode) }}
            </span>
          </div>

          <div v-if="previewLoading && !previewResult" class="stack">
            <span class="skeleton-line" style="width: 60%" />
            <span class="skeleton-line" style="width: 100%; height: 6rem" />
          </div>
          <div v-else-if="previewResult" class="tg-preview-stage">
            <div class="tg-preview-bubble">
              <div v-if="previewResult.mode === 'photo_caption'" class="tg-preview-media">
                <span>🖼️ 收款二维码（图文消息顶部附带）</span>
              </div>
              <div class="tg-preview-body">
                <div
                  v-for="(lineTokens, idx) in parsedPreviewLines"
                  :key="idx"
                  class="tg-preview-line"
                  :class="{ 'tg-preview-line-empty': lineTokens.length === 0 }"
                >
                  <template v-for="(tok, tIdx) in lineTokens" :key="tIdx">
                    <strong v-if="tok.kind === 'bold'">{{ tok.text }}</strong>
                    <code v-else-if="tok.kind === 'code'" class="tg-preview-code">{{ tok.text }}</code>
                    <template v-else>{{ tok.text }}</template>
                  </template>
                </div>
              </div>
              <div class="tg-preview-meta">
                <span>📌 09:00</span>
              </div>
            </div>
            <div v-if="!previewResult.buttonsRemoved" class="stack" style="gap: 0.35rem">
              <div class="tg-preview-btn">
                ✅ 我已付款 · 示例成员 B
              </div>
              <div class="tg-preview-btn">
                ✅ 我已付款 · 示例成员 D
              </div>
            </div>
          </div>
          <p v-else class="muted small">正在准备预览内容...</p>
        </section>
      </div>
    </template>

    <!-- Tab 4: 发送与执行记录 -->
    <template v-else>
      <section class="card stack">
        <div class="card-header">
          <div>
            <h2 class="card-title">消息发送记录与人工核对（{{ outbox.length }}）</h2>
            <p class="subtitle">发送失败最多自动重试 5 次；因网络超时处于「待核实」时请人工确认后再处理。</p>
          </div>
        </div>

        <div v-if="outbox.length === 0" class="muted">暂无消息发送记录。</div>
        <div v-else class="stack list-scroll">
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
          <h2 class="card-title">定时任务执行记录（{{ jobRuns.length }}）</h2>
        </div>

        <div v-if="jobRuns.length === 0" class="muted">暂无任务执行记录。</div>
        <div v-else class="stack list-scroll">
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
                  （待核实 {{ r.outboxUnknown }} / 失败 {{ r.outboxDead }}）
                </template>
              </div>
            </div>
          </div>
        </div>
      </section>
    </template>

    <!-- 弹窗 1：配置通知机器人 -->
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
            输入从 @BotFather 获取的机器人 Token 及你的数字 Telegram ID；保存后加密存储并自动注册回调，不包含在备份包中。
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
              v-if="statusData?.config.credentialsSource === 'db' || statusData?.config.credentialWarning"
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

    <!-- 弹窗 1.5：配置 NexBot 统一网关 -->
    <div
      v-if="showNexBotModal"
      class="modal-backdrop"
      @click.self="showNexBotModal = false"
    >
      <div class="modal-dialog">
        <div class="modal-header">
          <strong>NexBot 统一网关配置</strong>
          <button
            type="button"
            class="button button-ghost button-small"
            aria-label="关闭"
            @click="showNexBotModal = false"
          >
            ✕
          </button>
        </div>
        <form class="stack" @submit.prevent="handleSaveNexBotConfig(false)">
          <label class="field">
            <span>通知通信通道</span>
            <select v-model="nexbotForm.mode" class="input">
              <option value="direct">原通知机器人直连（保留原逻辑）</option>
              <option value="nexbot">NexBot 统一网关</option>
            </select>
          </label>
          <label class="field">
            <span>NexBot 网关地址（不含末尾斜杠）</span>
            <input
              v-model="nexbotForm.apiBaseUrl"
              class="input"
              placeholder="例如：https://nexbot.miozen.uk"
            />
          </label>
          <div class="form-grid">
            <label class="field">
              <span>应用标识（X-NexBot-Service）</span>
              <input v-model="nexbotForm.serviceKey" class="input" placeholder="nexsub" />
            </label>
            <label class="field">
              <span>管理员通知用途（Route Key）</span>
              <input
                v-model="nexbotForm.adminRouteKey"
                class="input"
                placeholder="nexsub.admin.dm"
              />
            </label>
          </div>
          <label class="field">
            <span>
              应用令牌 API Token{{ nexbotConfig?.apiTokenConfigured ? "（留空保持不变）" : "" }}
            </span>
            <input
              v-model="nexbotForm.apiToken"
              class="input"
              type="password"
              autocomplete="off"
              :placeholder="nexbotConfig?.apiTokenHint ? `当前：${nexbotConfig.apiTokenHint}` : '粘贴 NexBot 后台生成的 API Token'"
            />
          </label>
          <label class="field">
            <span>
              回调签名密钥 Callback Secret{{ nexbotConfig?.callbackSecretConfigured ? "（留空保持不变）" : "" }}
            </span>
            <input
              v-model="nexbotForm.callbackSecret"
              class="input"
              type="password"
              autocomplete="off"
              :placeholder="nexbotConfig?.callbackSecretHint ? `当前：${nexbotConfig.callbackSecretHint}` : '粘贴 NexBot 后台生成的 Callback Secret'"
            />
          </label>
          <div class="muted small">
            密钥将使用 Worker 环境变量 <code>TELEGRAM_CREDENTIALS_KEY</code> 经 AES-GCM 加密存储，且不会包含在 .nxbk 业务备份中；在 NexBot 后台「应用」填回调地址时请填本站点域名 + <code>/api/v1/nexbot</code>（不要加 <code>/inbound</code>）。
          </div>
          <div class="row-between">
            <button
              v-if="nexbotConfig?.source === 'db' && (nexbotConfig.apiTokenConfigured || nexbotConfig.callbackSecretConfigured)"
              class="button button-small button-danger"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="handleSaveNexBotConfig(true)"
            >
              清除后台密钥
            </button>
            <div class="actions-row" style="margin-left: auto">
              <button
                class="button button-small button-ghost"
                type="button"
                @click="showNexBotModal = false"
              >
                取消
              </button>
              <button
                class="button button-small"
                type="submit"
                :disabled="saving || props.maintenanceMode"
              >
                {{ saving ? "保存中..." : "保存" }}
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

    <!-- 弹窗 2B：编辑合租群 -->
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

    <!-- 弹窗 2C：编辑已发现群成员昵称 -->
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

    <!-- 弹窗 3：配置合租车通知（仅选取已有收款码） -->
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
              <span>消息风格</span>
              <select v-model="carConfigForm.themeOverride" :disabled="props.maintenanceMode">
                <option value="">跟随默认模板</option>
                <option value="attendant">乘务播报</option>
                <option value="plain">简洁账单</option>
              </select>
            </label>
            <label class="field">
              <span>群账单置顶</span>
              <select v-model="carConfigForm.pinBillOverride" :disabled="props.maintenanceMode">
                <option value="">跟随默认设置</option>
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
            <h3 class="form-section-title">附带收款二维码</h3>
            <p class="muted small" style="margin: 0">
              勾选的收款码将随群账单发送；如需新增或拼接多张收款码，请前往「资金」页维护。
            </p>
            <div v-if="qrAssets.filter((q) => !q.isGenerated).length > 0" class="checkbox-grid">
              <label v-for="q in qrAssets.filter((item) => !item.isGenerated)" :key="q.id" class="checkbox-chip">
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
              暂无已上传收款码，请先前往「资金」页上传。
            </div>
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
