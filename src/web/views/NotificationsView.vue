<script setup lang="ts">
import { onMounted, reactive, ref } from "vue";
import type {
  CarItem,
  JobRunItem,
  MessageTemplateConfig,
  MessageTheme,
  NotificationRulesConfig,
  OutboxEventItem,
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

const props = defineProps<{
  maintenanceMode: boolean;
  automationPaused: boolean;
}>();

const emit = defineEmits<{
  "automation-changed": [paused: boolean];
}>();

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

function showError(err: unknown): void {
  errorMessage.value =
    err instanceof ApiClientError || err instanceof Error ? err.message : "操作失败";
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
    notice.value = "已生成一次性管理员绑定码，请在 Bot 私聊发送 /bind 绑定码。";
  } catch (err) {
    showError(err);
  } finally {
    saving.value = false;
  }
}

async function handleUnbindAdmin(): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  try {
    await clearTelegramAdminBindingApi();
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
    await updateTelegramSettingsApi(!statusData.value.config.pinBillsDefault);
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
    await loadAll();
  } catch (err) {
    showError(err);
  } finally {
    saving.value = false;
  }
}

async function handleAddTarget(): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  try {
    await createTelegramTargetApi({
      chatId: targetForm.chatId,
      topicId: targetForm.topicId || null,
      chatType: targetForm.chatType,
      title: targetForm.title,
      topicTitle: targetForm.topicTitle,
    });
    targetForm.chatId = "";
    targetForm.topicId = "";
    targetForm.title = "";
    targetForm.topicTitle = "";
    notice.value = "已保存群/Topic 目标。";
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
    notice.value = "已在群内发送成员自助登记按钮消息（登记不会自动上车）。";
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
    notice.value = "通知规则已更新（关闭通知不影响定时出账）。";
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
    notice.value = "默认模板已保存（仅影响未来通知，历史消息保持原风格同步）。";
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
    if (!ctx) throw new Error("浏览器不支持 Canvas 合成");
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
    notice.value = `已在浏览器合图并上传私有二维码（${files.length} 张合并）。`;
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
    notice.value = `调度完成（${res.status}）：出账 ${res.generatedBills}，推定 ${res.inferredPayments}，提醒 ${res.scheduledReminders}，发送 ${res.outboxSent}。`;
    await loadAll();
  } catch (err) {
    showError(err);
  } finally {
    saving.value = false;
  }
}

onMounted(() => {
  void loadAll();
});
</script>

<template>
  <div class="stack">
    <div v-if="errorMessage" class="warn-box">{{ errorMessage }}</div>
    <div v-if="notice" class="notice">{{ notice }}</div>

    <!-- 1. Bot 状态、管理员单绑定与诊断 -->
    <section class="card stack">
      <div class="card-header">
        <h2 class="card-title">Telegram Bot 与调度心跳</h2>
        <div class="row-gap">
          <button
            class="button button-small button-ghost"
            type="button"
            :disabled="saving || loading"
            @click="handleDiagnostics"
          >
            按需连通诊断
          </button>
          <button
            class="button button-small"
            type="button"
            :disabled="saving || props.maintenanceMode"
            @click="handleRunJobNow"
          >
            立即运行一轮调度
          </button>
          <button
            class="button button-small button-ghost"
            type="button"
            :disabled="saving || props.maintenanceMode"
            @click="handleToggleAutomation"
          >
            {{ props.automationPaused ? "恢复自动化" : "暂停自动化" }}
          </button>
        </div>
      </div>

      <dl v-if="statusData" class="grid">
        <div class="item">
          <dt>Bot / Webhook Secrets</dt>
          <dd>
            Token：{{ statusData.config.botTokenConfigured ? "已配置" : "未配置（可纯后台闭环）" }} ·
            Webhook Secret：{{ statusData.config.webhookSecretConfigured ? "已配置" : "未配置" }}
          </dd>
        </div>
        <div class="item">
          <dt>单管理员私聊绑定</dt>
          <dd>
            {{
              statusData.config.adminBound
                ? `${statusData.config.adminTgUsername ? "@" + statusData.config.adminTgUsername : ""} (ID: ${statusData.config.adminTgUserId})`
                : "未绑定"
            }}
          </dd>
        </div>
        <div class="item">
          <dt>Cron 调度心跳</dt>
          <dd>
            <span :class="statusData.heartbeatHealthy ? 'badge badge-ok' : 'badge badge-degraded'">
              {{ statusData.heartbeatHealthy ? "正常" : "异常 / 未运行" }}
            </span>
            <span v-if="statusData.heartbeatWarning" class="muted">
              {{ statusData.heartbeatWarning }}
            </span>
          </dd>
        </div>
        <div class="item">
          <dt>Outbox 待处理分布</dt>
          <dd>
            待发 {{ statusData.outboxCounts.pending }} · 重试 {{ statusData.outboxCounts.retry }} ·
            未知 {{ statusData.outboxCounts.unknown }} · 死信 {{ statusData.outboxCounts.dead }} ·
            已送达 {{ statusData.outboxCounts.sent }}
          </dd>
        </div>
      </dl>

      <div class="row-gap">
        <button
          class="button button-small"
          type="button"
          :disabled="saving || props.maintenanceMode"
          @click="handleGenerateBindCode"
        >
          生成一次性管理员绑定码
        </button>
        <button
          v-if="statusData?.config.adminBound"
          class="button button-small button-ghost"
          type="button"
          :disabled="saving || props.maintenanceMode"
          @click="handleUnbindAdmin"
        >
          解除管理员绑定
        </button>
        <button
          v-if="statusData"
          class="button button-small button-ghost"
          type="button"
          :disabled="saving || props.maintenanceMode"
          @click="handleToggleDefaultPin"
        >
          全局默认置顶账单：{{ statusData.config.pinBillsDefault ? "开启（点击关闭）" : "关闭（点击开启）" }}
        </button>
      </div>

      <div v-if="bindCodeResult" class="notice">
        请使用管理员账号私聊 Bot 发送：<code>/bind {{ bindCodeResult.code }}</code>（有效期至 {{ bindCodeResult.expiresAt }}，使用一次即作废）。
      </div>

      <div v-if="diagnostics" class="notice">
        <strong>诊断结果：</strong>
        Bot {{ diagnostics.botReachable ? `@${diagnostics.botUsername ?? "ok"}` : "不可达" }} ｜
        Webhook {{ diagnostics.webhookConfigured ? "已设置" : "未设置" }} ｜
        管理员私聊 {{ diagnostics.adminDmReachable ? "可达" : "不可达" }}
        <ul v-if="diagnostics.issues.length > 0">
          <li v-for="iss in diagnostics.issues" :key="iss">{{ iss }}</li>
        </ul>
      </div>
    </section>

    <!-- 2. 群 / Topic 与成员发现 -->
    <section class="card stack">
      <div class="card-header">
        <h2 class="card-title">群组 / Topic 与成员发现</h2>
      </div>
      <div class="form-grid">
        <div class="field">
          <label>Chat ID（支持负群 ID）</label>
          <input v-model="targetForm.chatId" placeholder="-1001234567890" />
        </div>
        <div class="field">
          <label>Topic ID（可选）</label>
          <input v-model="targetForm.topicId" placeholder="42" />
        </div>
        <div class="field">
          <label>群名称</label>
          <input v-model="targetForm.title" placeholder="例如：家庭合租群" />
        </div>
        <div class="field">
          <label>类型</label>
          <select v-model="targetForm.chatType">
            <option value="supergroup">超级群</option>
            <option value="group">普通群</option>
            <option value="private">私聊</option>
          </select>
        </div>
      </div>
      <div>
        <button
          class="button button-small"
          type="button"
          :disabled="saving || props.maintenanceMode || !targetForm.chatId || !targetForm.title"
          @click="handleAddTarget"
        >
          保存/添加群目标
        </button>
      </div>

      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>群/Topic</th>
              <th>Chat / Topic ID</th>
              <th>权限</th>
              <th>成员可见性确认</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="t in targets" :key="t.id">
              <td>{{ t.title }} <span v-if="t.topicTitle">/ {{ t.topicTitle }}</span></td>
              <td><code>{{ t.chatId }}</code><span v-if="t.topicId"> #{{ t.topicId }}</span></td>
              <td>发送:{{ t.botCanSend ? "✓" : "✗" }} 置顶:{{ t.botCanPin ? "✓" : "✗" }}</td>
              <td>
                <button
                  class="button button-small button-ghost"
                  type="button"
                  :disabled="saving || props.maintenanceMode"
                  @click="handleConfirmVisibility(t)"
                >
                  {{ t.memberVisibilityConfirmed ? "已确认同群可见" : "待确认（点击确认）" }}
                </button>
              </td>
              <td>
                <button
                  class="button button-small button-ghost"
                  type="button"
                  :disabled="saving || props.maintenanceMode"
                  @click="handleSendRegisterPrompt(t.id)"
                >
                  发登记按钮
                </button>
              </td>
            </tr>
            <tr v-if="targets.length === 0">
              <td colspan="5" class="muted">暂无已发现群组。将 Bot 拉入群后会自动发现，或手工添加。</td>
            </tr>
          </tbody>
        </table>
      </div>

      <h3 class="card-title">已发现成员身份（{{ discoveries.length }}，登记不自动上车）</h3>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>TG User ID</th>
              <th>用户名 / 昵称</th>
              <th>来源</th>
              <th>绑定后台成员</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="d in discoveries" :key="d.id">
              <td><code>{{ d.tgUserId }}</code></td>
              <td>{{ d.tgDisplayName }} <span v-if="d.tgUsername">@{{ d.tgUsername }}</span></td>
              <td>{{ d.source }}</td>
              <td>{{ d.boundMemberName ?? "未绑定（请在合租与成员页显式绑定）" }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- 3. 每车发送目标与浏览器端多二维码合图 -->
    <section class="card stack">
      <div class="card-header">
        <h2 class="card-title">合租车通知位置与收款二维码</h2>
      </div>
      <div class="form-grid">
        <div class="field">
          <label>选择合租车</label>
          <select v-model="selectedCarId" @change="loadCarConfig(selectedCarId)">
            <option v-for="c in cars" :key="c.id" :value="c.id">{{ c.title }}</option>
          </select>
        </div>
        <div class="field">
          <label>发送目标群 / Topic</label>
          <select v-model="carConfigForm.targetId">
            <option value="">不发群（纯后台闭环）</option>
            <option v-for="t in targets" :key="t.id" :value="t.id">
              {{ t.title }} ({{ t.chatId }}{{ t.topicId ? "#" + t.topicId : "" }})
            </option>
          </select>
        </div>
        <div class="field">
          <label>车级主题覆盖</label>
          <select v-model="carConfigForm.themeOverride">
            <option value="">继承系统模板主题</option>
            <option value="attendant">乘务员主题</option>
            <option value="plain">普通账单主题</option>
          </select>
        </div>
        <div class="field">
          <label>车级置顶覆盖</label>
          <select v-model="carConfigForm.pinBillOverride">
            <option value="">继承系统默认</option>
            <option value="true">开启账单置顶</option>
            <option value="false">关闭账单置顶</option>
          </select>
        </div>
      </div>

      <div class="stack">
        <label>关联收款二维码（首张将作为群账单附图；多张可用下方工具在浏览器合图）</label>
        <div class="row-gap">
          <label v-for="q in qrAssets" :key="q.id" class="row-gap">
            <input v-model="carConfigForm.qrAssetIds" type="checkbox" :value="q.id" />
            <span>{{ q.label }}</span>
          </label>
        </div>
        <div class="row-gap">
          <input v-model="mergeQrLabel" placeholder="合图名称" />
          <input type="file" accept="image/png,image/jpeg,image/webp" multiple @change="handleMergeQrFiles" />
          <span class="muted">多选二维码图片将在本地浏览器横向拼接后上传</span>
        </div>
        <img v-if="mergePreviewUrl" :src="mergePreviewUrl" alt="合图预览" style="max-height: 140px; width: auto" />
      </div>

      <div class="row-gap">
        <label class="row-gap">
          <input v-model="carConfigForm.notifyEnabled" type="checkbox" />
          启用该车群推送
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
    </section>

    <!-- 4. 通知规则与模板预览 -->
    <section v-if="rulesForm && templateForm" class="card stack">
      <div class="card-header">
        <h2 class="card-title">通知规则与群消息模板</h2>
      </div>
      <div class="row-gap">
        <label><input v-model="rulesForm.globalEnabled" type="checkbox" /> 通知总开关</label>
        <label><input v-model="rulesForm.carBillEnabled" type="checkbox" /> 合租首次出账</label>
        <label><input v-model="rulesForm.overdueReminderEnabled" type="checkbox" /> 截止/逾期催款</label>
        <label><input v-model="rulesForm.renewalEnabled" type="checkbox" /> 平台续费提醒</label>
        <label><input v-model="rulesForm.lowBalanceEnabled" type="checkbox" /> 账户缺口预警</label>
        <label><input v-model="rulesForm.leaveReminderEnabled" type="checkbox" /> 下车移除提醒</label>
        <label><input v-model="rulesForm.dailyDigestEnabled" type="checkbox" /> 每日 09:00 摘要</label>
        <label><input v-model="rulesForm.autoInferredEnabled" type="checkbox" /> 自动续费推定扣款</label>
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

      <div class="form-grid">
        <div class="field">
          <label>默认主题</label>
          <select v-model="templateForm.defaultTheme">
            <option value="attendant">乘务员主题（默认）</option>
            <option value="plain">普通账单主题</option>
          </select>
        </div>
        <div class="field">
          <label>称谓</label>
          <input v-model="templateForm.salutation" />
        </div>
        <div class="field">
          <label>标题模板（支持 <code v-pre>{{carTitle}} {{startDate}}</code>）</label>
          <input v-model="templateForm.titleTemplate" />
        </div>
        <div class="field">
          <label>开场语</label>
          <input v-model="templateForm.openingTemplate" />
        </div>
        <div class="field">
          <label>结尾语</label>
          <input v-model="templateForm.closingTemplate" />
        </div>
        <div class="field">
          <label><input v-model="templateForm.hideOptionalSummary" type="checkbox" /> 隐藏汇总行</label>
        </div>
      </div>

      <div class="row-gap">
        <button class="button button-small" type="button" :disabled="saving || props.maintenanceMode" @click="handleSaveTemplate">
          保存模板
        </button>
        <button class="button button-small button-ghost" type="button" @click="handlePreviewTemplate">
          模拟数据预览
        </button>
        <button class="button button-small button-ghost" type="button" :disabled="saving || props.maintenanceMode" @click="handleTestSendTemplate">
          试发到管理员私聊
        </button>
        <button class="button button-small button-ghost" type="button" :disabled="saving || props.maintenanceMode" @click="handleRestoreTemplate">
          恢复默认
        </button>
      </div>

      <pre v-if="previewResult" class="notice" style="white-space: pre-wrap">{{ previewResult.text }}

[发送模式: {{ previewResult.mode }}]</pre>
    </section>

    <!-- 5. Outbox 队列与 Cron 心跳记录 -->
    <section class="card stack">
      <div class="card-header">
        <h2 class="card-title">Outbox 消息队列与人工核对</h2>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>事件</th>
              <th>状态 / 尝试</th>
              <th>最近错误</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="o in outbox" :key="o.id">
              <td>{{ o.eventType }} <span class="muted">({{ o.targetId }})</span></td>
              <td>{{ o.status }} · {{ o.attempts }}/5</td>
              <td>{{ o.lastError ?? "-" }}</td>
              <td class="row-gap">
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
              </td>
            </tr>
            <tr v-if="outbox.length === 0">
              <td colspan="4" class="muted">暂无 Outbox 事件。</td>
            </tr>
          </tbody>
        </table>
      </div>

      <h3 class="card-title">近期调度执行历史</h3>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>时间 (UTC)</th>
              <th>类型</th>
              <th>状态</th>
              <th>出账 / 推定 / 提醒 / Outbox</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in jobRuns" :key="r.id">
              <td>{{ r.startedAt }}</td>
              <td>{{ r.runKind }}</td>
              <td>{{ r.status }}</td>
              <td>
                账单 {{ r.generatedBills }} / 推定 {{ r.inferredPayments }} / 提醒 {{ r.scheduledReminders }} /
                送达 {{ r.outboxSent }} (未知 {{ r.outboxUnknown }} 死信 {{ r.outboxDead }})
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  </div>
</template>
