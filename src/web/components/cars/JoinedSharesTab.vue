<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import {
  computeInitialScheduleIndex,
  isValidIsoDate,
  type CycleUnit,
} from "../../../domain/cycles/calendar";
import type {
  CurrencyItem,
  PaymentAccountItem,
  ReferenceDataBundle,
  SubscriptionItem,
} from "../../../shared/api";
import {
  formatMinorToInputString,
  parseDisplayAmountToMinor,
} from "../../../shared/money";
import { ApiClientError } from "../../api/client";
import {
  archiveSubscriptionApi,
  createSubscriptionApi,
  deleteSubscriptionApi,
  formatMinorMoney,
  pauseSubscriptionApi,
  resumeSubscriptionApi,
  reviseSubscriptionScheduleApi,
  unarchiveSubscriptionApi,
  updateSubscriptionApi,
} from "../../api/s02";
import DateInput from "../DateInput.vue";
import LocalIcon from "../LocalIcon.vue";

const props = defineProps<{
  maintenanceMode: boolean;
  loading: boolean;
  subscriptions: SubscriptionItem[];
  accounts: PaymentAccountItem[];
  refData: ReferenceDataBundle | null;
}>();

const emit = defineEmits<{
  refresh: [];
  notice: [message: string | null];
  error: [message: string | null];
}>();

const saving = ref(false);

const showArchivedJoined = ref(false);

const showCreateJoinedModal = ref(false);

const todayStr = new Intl.DateTimeFormat("en-CA", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
}).format(new Date());

const joinedResumeDates = reactive<Record<string, string>>({});

watch(() => props.subscriptions, (subs) => { for (const sub of subs) { if (!joinedResumeDates[sub.id]) joinedResumeDates[sub.id] = todayStr; } }, { immediate: true });

// --- 2. 我上的车（上别人的车，复用 shared_participant，不含套餐名称）---
const joinedForm = reactive({
  name: "",
  platformId: "",
  regionCode: "",
  accountIdentifier: "",
  billingMode: "recurring",
  amountInput: "",
  currencyCode: "CNY",
  defaultAccountId: "",
  anchorDate: todayStr,
  cycleUnit: "month",
  cycleInterval: 1,
  notes: "",
});

const editingJoinedId = ref<string | null>(null);
const editJoinedForm = reactive({
  version: 1,
  name: "",
  platformId: "",
  regionCode: "",
  accountIdentifier: "",
  billingMode: "recurring",
  amountInput: "",
  currencyCode: "CNY",
  defaultAccountId: "",
  anchorDate: todayStr,
  cycleUnit: "month",
  cycleInterval: 1,
  effectiveFrom: todayStr,
  revisionReason: "",
  notes: "",
});

const activeCurrencies = computed<CurrencyItem[]>(() => (props.refData?.currencies ?? []).filter((x) => x.isActive));

function currencyOptionsWithFallback(code: string): CurrencyItem[] {
  const active = activeCurrencies.value;
  if (active.some((c) => c.code === code)) return active;
  const matched = (props.refData?.currencies ?? []).find((c) => c.code === code);
  return matched ? [...active, matched] : active;
}

const activeAccounts = computed<PaymentAccountItem[]>(() =>
  props.accounts.filter((a) => a.isActive),
);

function accountOptionsWithFallback(selectedId: string): PaymentAccountItem[] {
  const active = activeAccounts.value;
  if (!selectedId || active.some((a) => a.id === selectedId)) {
    return active;
  }
  const matched = props.accounts.find((a) => a.id === selectedId);
  return matched ? [...active, matched] : active;
}

function formatAccountOption(acct: PaymentAccountItem): string {
  const sym =
    (props.refData?.currencies ?? []).find((c) => c.code === acct.currencyCode)
      ?.symbol ?? "";
  return `${acct.name}（${sym} ${acct.currencyCode}）${acct.isActive ? "" : "（已停用）"}`;
}

function getAccountName(accountId: string | null): string {
  if (!accountId) return "";
  return props.accounts.find((a) => a.id === accountId)?.name ?? accountId;
}

function getMinorUnits(currencyCode: string): number {
  const cur = (props.refData?.currencies ?? []).find((c) => c.code === currencyCode);
  return cur?.minorUnits ?? 2;
}

const joinedShares = computed(() =>
  props.subscriptions.filter((s) => s.businessType === "shared_participant"),
);

const archivedJoinedCount = computed(
  () => joinedShares.value.filter((s) => s.status === "archived").length,
);

const visibleJoinedShares = computed(() => {
  const list = showArchivedJoined.value
    ? joinedShares.value
    : joinedShares.value.filter((s) => s.status !== "archived");
  const statusOrder = (s: SubscriptionItem): number =>
    s.status === "active" ? 0 : s.status === "paused" ? 1 : 2;
  return [...list].sort((a, b) => {
    const sa = statusOrder(a);
    const sb = statusOrder(b);
    if (sa !== sb) return sa - sb;
    const da = a.schedule?.nextStartDate ?? "";
    const db = b.schedule?.nextStartDate ?? "";
    if (da && db && da !== db) return da.localeCompare(db);
    if (da && !db) return -1;
    if (!da && db) return 1;
    return a.name.localeCompare(b.name, "zh-CN");
  });
});

const editingJoinedSub = computed(
  () => joinedShares.value.find((s) => s.id === editingJoinedId.value) ?? null,
);

const joinedCreateNextPreview = computed(() => {
  if (!isValidIsoDate(joinedForm.anchorDate)) return "-";
  if (joinedForm.billingMode !== "recurring") return joinedForm.anchorDate;
  const interval =
    Number.isInteger(joinedForm.cycleInterval) && joinedForm.cycleInterval >= 1
      ? Math.min(joinedForm.cycleInterval, 120)
      : 1;
  return computeInitialScheduleIndex({
    anchorDate: joinedForm.anchorDate,
    unit: joinedForm.cycleUnit as CycleUnit,
    interval,
    referenceToday: todayStr,
    advancePastPeriods: true,
  }).nextStartDate;
});

const joinedEditNextPreview = computed(() => {
  const sub = editingJoinedSub.value;
  if (!sub) return "-";
  if (sub.billCount > 0) {
    return isValidIsoDate(editJoinedForm.effectiveFrom)
      ? editJoinedForm.effectiveFrom
      : "-";
  }
  if (!isValidIsoDate(editJoinedForm.anchorDate)) return "-";
  if (editJoinedForm.billingMode !== "recurring") return editJoinedForm.anchorDate;
  const interval =
    Number.isInteger(editJoinedForm.cycleInterval) && editJoinedForm.cycleInterval >= 1
      ? Math.min(editJoinedForm.cycleInterval, 120)
      : 1;
  return computeInitialScheduleIndex({
    anchorDate: editJoinedForm.anchorDate,
    unit: editJoinedForm.cycleUnit as CycleUnit,
    interval,
    referenceToday: todayStr,
    advancePastPeriods: true,
  }).nextStartDate;
});

function formatCycleUnit(unit: string): string {
  if (unit === "day") return "天";
  if (unit === "week") return "周";
  if (unit === "month") return "月";
  if (unit === "quarter") return "季";
  if (unit === "year") return "年";
  return unit;
}

function formatBillingMode(m: string): string {
  if (m === "recurring") return "周期续费";
  if (m === "free") return "免费";
  if (m === "one_time") return "一次性购买";
  if (m === "lifetime") return "永久授权";
  return m;
}

function formatStatusLabel(status: string): string {
  if (status === "active") return "正常";
  if (status === "paused") return "已暂停";
  if (status === "archived") return "已归档";
  if (status === "ended") return "已结束";
  return status;
}

function statusBadgeClass(status: string): string {
  if (status === "active") return "badge badge-ok";
  if (status === "paused") return "badge badge-degraded";
  return "badge badge-muted";
}

// --- 2. 我上的车（shared_participant，不含套餐名称）---
async function handleCreateJoinedShare(): Promise<void> {
  emit("error", null);
  emit("notice", null);
  let amountMinor = 0;
  if (joinedForm.billingMode !== "free") {
    const parsed = parseDisplayAmountToMinor(
      joinedForm.amountInput,
      getMinorUnits(joinedForm.currencyCode),
    );
    if (!parsed.ok) {
      emit("error", parsed.message);
      return;
    }
    amountMinor = parsed.minor;
  }

  saving.value = true;
  try {
    await createSubscriptionApi({
      name: joinedForm.name,
      platformId: joinedForm.platformId || null,
      businessType: "shared_participant",
      billingMode: joinedForm.billingMode,
      regionCode: joinedForm.regionCode || null,
      accountIdentifier: joinedForm.accountIdentifier,
      amountMinor,
      currencyCode: joinedForm.currencyCode,
      defaultAccountId: joinedForm.defaultAccountId || null,
      autoRenew: false,
      anchorDate: joinedForm.anchorDate,
      cycleUnit: joinedForm.cycleUnit,
      cycleInterval: joinedForm.cycleInterval,
      advancePastPeriods: joinedForm.billingMode === "recurring",
      notes: joinedForm.notes,
    });
    joinedForm.name = "";
    joinedForm.accountIdentifier = "";
    joinedForm.amountInput = "";
    joinedForm.currencyCode = "CNY";
    joinedForm.defaultAccountId = "";
    joinedForm.notes = "";
    showCreateJoinedModal.value = false;
    emit("notice", "已登记我上的车。");
    emit("refresh");
  } catch (err) {
    emit("error", err instanceof ApiClientError ? err.message : "登记失败。");
  } finally {
    saving.value = false;
  }
}

function openEditJoined(sub: SubscriptionItem): void {
  emit("error", null);
  emit("notice", null);
  editingJoinedId.value = sub.id;
  editJoinedForm.version = sub.version;
  editJoinedForm.name = sub.name;
  editJoinedForm.platformId = sub.platformId ?? "";
  editJoinedForm.regionCode = sub.regionCode ?? "";
  editJoinedForm.accountIdentifier = sub.accountIdentifier;
  editJoinedForm.billingMode = sub.billingMode;
  editJoinedForm.currencyCode = sub.currencyCode;
  editJoinedForm.defaultAccountId = sub.defaultAccountId ?? "";
  editJoinedForm.amountInput =
    sub.billingMode === "free"
      ? "0"
      : formatMinorToInputString(sub.amountMinor, getMinorUnits(sub.currencyCode));
  editJoinedForm.anchorDate = sub.schedule?.anchorDate ?? todayStr;
  editJoinedForm.cycleUnit = sub.schedule?.cycleUnit ?? "month";
  editJoinedForm.cycleInterval = sub.schedule?.cycleInterval ?? 1;
  editJoinedForm.effectiveFrom = sub.schedule?.nextStartDate ?? todayStr;
  editJoinedForm.revisionReason = "";
  editJoinedForm.notes = sub.notes || sub.paymentMethodNote || "";
}

async function handleSaveJoinedEdit(): Promise<void> {
  const sub = editingJoinedSub.value;
  if (!sub) return;
  emit("error", null);
  emit("notice", null);

  let nextAmountMinor = 0;
  if (editJoinedForm.billingMode !== "free") {
    const parsed = parseDisplayAmountToMinor(
      editJoinedForm.amountInput,
      getMinorUnits(editJoinedForm.currencyCode),
    );
    if (!parsed.ok) {
      emit("error", parsed.message);
      return;
    }
    nextAmountMinor = parsed.minor;
  }

  saving.value = true;
  try {
    const hasBills = sub.billCount > 0;
    if (!hasBills) {
      await updateSubscriptionApi(sub.id, {
        expectedVersion: editJoinedForm.version,
        name: editJoinedForm.name,
        platformId: editJoinedForm.platformId || null,
        billingMode: editJoinedForm.billingMode,
        regionCode: editJoinedForm.regionCode || null,
        accountIdentifier: editJoinedForm.accountIdentifier,
        amountMinor: nextAmountMinor,
        currencyCode: editJoinedForm.currencyCode,
        defaultAccountId: editJoinedForm.defaultAccountId || null,
        anchorDate: editJoinedForm.anchorDate,
        cycleUnit: editJoinedForm.cycleUnit,
        cycleInterval: editJoinedForm.cycleInterval,
        advancePastPeriods: editJoinedForm.billingMode === "recurring",
        notes: editJoinedForm.notes,
        paymentMethodNote: "",
      });
    } else {
      const priceOrCycleChanged =
        nextAmountMinor !== sub.amountMinor ||
        editJoinedForm.currencyCode !== sub.currencyCode ||
        (sub.schedule !== null &&
          (editJoinedForm.cycleUnit !== sub.schedule.cycleUnit ||
            editJoinedForm.cycleInterval !== sub.schedule.cycleInterval));

      const cycleChanged =
        sub.schedule !== null &&
        (editJoinedForm.cycleUnit !== sub.schedule.cycleUnit ||
          editJoinedForm.cycleInterval !== sub.schedule.cycleInterval);

      if (
        cycleChanged &&
        !window.confirm(
          `您变更了周期（每 ${editJoinedForm.cycleInterval} ${formatCycleUnit(editJoinedForm.cycleUnit)}），请确认新周期的每期金额（${editJoinedForm.amountInput} ${editJoinedForm.currencyCode}）准确无误。`,
        )
      ) {
        saving.value = false;
        return;
      }

      await updateSubscriptionApi(sub.id, {
        expectedVersion: editJoinedForm.version,
        name: editJoinedForm.name,
        platformId: editJoinedForm.platformId || null,
        regionCode: editJoinedForm.regionCode || null,
        accountIdentifier: editJoinedForm.accountIdentifier,
        defaultAccountId: editJoinedForm.defaultAccountId || null,
        notes: editJoinedForm.notes,
        paymentMethodNote: "",
      });

      if (priceOrCycleChanged) {
        await reviseSubscriptionScheduleApi(sub.id, {
          expectedVersion: editJoinedForm.version + 1,
          effectiveFrom: editJoinedForm.effectiveFrom,
          cycleUnit: editJoinedForm.cycleUnit,
          cycleInterval: editJoinedForm.cycleInterval,
          amountMinor: nextAmountMinor,
          currencyCode: editJoinedForm.currencyCode,
          priceConfirmed: cycleChanged,
          reason: editJoinedForm.revisionReason || "界面编辑调价改期",
        });
      }
    }

    emit("notice", `已保存「${editJoinedForm.name}」的更新。`);
    editingJoinedId.value = null;
    emit("refresh");
  } catch (err) {
    emit("error", err instanceof ApiClientError ? err.message : "保存修改失败。");
  } finally {
    saving.value = false;
  }
}

async function handlePauseJoined(sub: SubscriptionItem): Promise<void> {
  saving.value = true;
  emit("error", null);
  emit("notice", null);
  try {
    await pauseSubscriptionApi(sub.id, sub.version);
    emit("notice", `已暂停「${sub.name}」。`);
    emit("refresh");
  } catch (err) {
    emit("error", err instanceof ApiClientError ? err.message : "暂停失败。");
  } finally {
    saving.value = false;
  }
}

async function handleResumeJoined(sub: SubscriptionItem): Promise<void> {
  saving.value = true;
  emit("error", null);
  emit("notice", null);
  try {
    const resumeDate = joinedResumeDates[sub.id] || todayStr;
    await resumeSubscriptionApi(sub.id, resumeDate, sub.version);
    emit("notice", `已恢复「${sub.name}」，恢复后账单日为 ${resumeDate}。`);
    emit("refresh");
  } catch (err) {
    emit("error", err instanceof ApiClientError ? err.message : "恢复失败。");
  } finally {
    saving.value = false;
  }
}

async function handleArchiveJoined(sub: SubscriptionItem): Promise<void> {
  if (!window.confirm(`确定归档「${sub.name}」吗？归档后将停止后续出账并保留历史账单。`)) {
    return;
  }
  saving.value = true;
  emit("error", null);
  emit("notice", null);
  try {
    await archiveSubscriptionApi(sub.id, sub.version);
    if (editingJoinedId.value === sub.id) editingJoinedId.value = null;
    emit("notice", `已归档「${sub.name}」（可在“显示已归档”中恢复）。`);
    emit("refresh");
  } catch (err) {
    emit("error", err instanceof ApiClientError ? err.message : "归档失败。");
  } finally {
    saving.value = false;
  }
}

async function handleUnarchiveJoined(sub: SubscriptionItem): Promise<void> {
  saving.value = true;
  emit("error", null);
  emit("notice", null);
  try {
    await unarchiveSubscriptionApi(sub.id, sub.version);
    emit("notice", `已恢复「${sub.name}」。`);
    emit("refresh");
  } catch (err) {
    emit("error", err instanceof ApiClientError ? err.message : "恢复失败。");
  } finally {
    saving.value = false;
  }
}

async function handleDeleteJoined(sub: SubscriptionItem): Promise<void> {
  if (!window.confirm(`确定彻底删除「${sub.name}」吗？\n删除后不可恢复；若仍有未作废账单，请先在「账单」页作废后再删，或改用「归档」。`)) {
    return;
  }
  saving.value = true;
  emit("error", null);
  emit("notice", null);
  try {
    await deleteSubscriptionApi(sub.id, sub.version);
    if (editingJoinedId.value === sub.id) editingJoinedId.value = null;
    emit("notice", `已删除「${sub.name}」。`);
    emit("refresh");
  } catch (err) {
    emit("error", err instanceof ApiClientError ? err.message : "删除失败。");
  } finally {
    saving.value = false;
  }
}

function openCreateJoinedModal(): void {
  emit("error", null);
  emit("notice", null);
  showCreateJoinedModal.value = true;
}

function handleEscKey(e: KeyboardEvent): void {
  if (e.key !== "Escape") return;
  if (showCreateJoinedModal.value) showCreateJoinedModal.value = false;
  if (editingJoinedId.value) editingJoinedId.value = null;
}

onMounted(() => {
  window.addEventListener("keydown", handleEscKey);
});

onBeforeUnmount(() => {
  window.removeEventListener("keydown", handleEscKey);
});
</script>

<template>
  <div class="stack">
    <!-- ================= 页签 2：我上的车（列表优先 + 弹窗添加） ================= -->
    <template v-if="true">
      <section class="card stack">
        <div class="card-header">
          <h2 class="card-title">我上的车 ({{ visibleJoinedShares.length }})</h2>
          <div class="row-gap">
            <button
              class="button button-small"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="openCreateJoinedModal"
            >
              + 添加拼车
            </button>
            <button
              v-if="archivedJoinedCount > 0"
              class="button button-small button-ghost"
              type="button"
              @click="showArchivedJoined = !showArchivedJoined"
            >
              {{
                showArchivedJoined
                  ? `隐藏已归档 (${archivedJoinedCount})`
                  : `显示已归档 (${archivedJoinedCount})`
              }}
            </button>
            <button class="button button-small button-ghost" type="button" @click="emit('refresh')">
              刷新
            </button>
          </div>
        </div>

        <div v-if="props.loading" class="muted">加载中...</div>
        <div v-else-if="visibleJoinedShares.length === 0" class="muted">暂无拼车记录。</div>
        <div v-else class="stack list-scroll">
          <template v-for="sub in visibleJoinedShares" :key="sub.id">
            <article class="list-item" :class="{ inactive: sub.status === 'archived' }">
              <div class="stack" style="gap: 0.25rem; flex: 1">
                <div class="row-gap" style="flex-wrap: wrap">
                  <LocalIcon :name="sub.effectiveIconKey" />
                  <strong>{{ sub.name }}</strong>
                  <span class="badge badge-degraded">{{ formatBillingMode(sub.billingMode) }}</span>
                  <span :class="statusBadgeClass(sub.status)">{{ formatStatusLabel(sub.status) }}</span>
                </div>
                <div class="muted small">
                  车费：{{ sub.billingMode === "free" ? "免费" : formatMinorMoney(sub.amountMinor, sub.currencyCode, props.refData?.currencies ?? [], { showCode: true }) }}
                  <template v-if="sub.billingMode === 'recurring' && sub.schedule">
                    · 周期：每 {{ sub.schedule.cycleInterval }} {{ formatCycleUnit(sub.schedule.cycleUnit) }}
                    · 下次账单日：{{ sub.schedule.nextStartDate ?? "-" }}
                  </template>
                  <template v-else-if="sub.schedule">
                    · 账单日期：{{ sub.schedule.anchorDate }}
                  </template>
                  <template v-if="sub.accountIdentifier"> · 账号：{{ sub.accountIdentifier }}</template>
                  <template v-if="sub.defaultAccountId">
                    · 付款账户：{{ getAccountName(sub.defaultAccountId) }}
                  </template>
                  <template v-if="sub.notes || sub.paymentMethodNote">
                    · 备注：{{ sub.notes || sub.paymentMethodNote }}
                  </template>
                </div>
              </div>

              <div class="actions-row">
                <button
                  v-if="sub.status !== 'archived'"
                  class="button button-small button-ghost"
                  type="button"
                  :disabled="saving || props.maintenanceMode"
                  @click="openEditJoined(sub)"
                >
                  编辑
                </button>
                <button
                  v-if="sub.status === 'active'"
                  class="button button-small button-warn"
                  type="button"
                  :disabled="saving || props.maintenanceMode"
                  @click="handlePauseJoined(sub)"
                >
                  暂停
                </button>
                <template v-if="sub.status === 'paused'">
                  <DateInput
                    v-model="joinedResumeDates[sub.id]"
                    title="恢复后账单日期"
                    style="width: 150px"
                    :disabled="props.maintenanceMode"
                  />
                  <button
                    class="button button-small"
                    type="button"
                    :disabled="saving || props.maintenanceMode"
                    @click="handleResumeJoined(sub)"
                  >
                    恢复
                  </button>
                </template>
                <button
                  v-if="sub.status !== 'archived'"
                  class="button button-small button-ghost"
                  type="button"
                  :disabled="saving || props.maintenanceMode"
                  @click="handleArchiveJoined(sub)"
                >
                  归档
                </button>
                <button
                  v-else
                  class="button button-small"
                  type="button"
                  :disabled="saving || props.maintenanceMode"
                  @click="handleUnarchiveJoined(sub)"
                >
                  恢复
                </button>
                <button
                  class="button button-small button-danger"
                  type="button"
                  :disabled="saving || props.maintenanceMode"
                  @click="handleDeleteJoined(sub)"
                >
                  删除
                </button>
              </div>
            </article>
          </template>
        </div>
      </section>
    </template>


    <!-- 弹窗 0B：添加我上的车 -->
    <div
      v-if="showCreateJoinedModal"
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      @click.self="showCreateJoinedModal = false"
    >
      <div class="modal-dialog">
        <div class="modal-header">
          <h3 class="card-title">添加我上的车</h3>
          <button
            class="floating-toast-close"
            type="button"
            aria-label="关闭添加拼车弹窗"
            @click="showCreateJoinedModal = false"
          >
            ✕
          </button>
        </div>

        <form class="modal-body" @submit.prevent="handleCreateJoinedShare">
          <div class="form-section">
            <h4 class="form-section-title">基本信息</h4>
            <div class="form-grid">
              <label class="field">
                <span>拼车名称</span>
                <input
                  v-model="joinedForm.name"
                  required
                  placeholder="例如 Netflix 车友拼车"
                  :disabled="props.maintenanceMode"
                />
              </label>
              <label class="field">
                <span>所属平台</span>
                <select v-model="joinedForm.platformId" :disabled="props.maintenanceMode">
                  <option value="">自定义</option>
                  <option
                    v-for="p in (props.refData?.platforms ?? []).filter((x) => x.isActive)"
                    :key="p.id"
                    :value="p.id"
                  >
                    {{ p.name }}
                  </option>
                </select>
              </label>
              <label class="field">
                <span>地区</span>
                <select
                  v-model="joinedForm.regionCode"
                  :disabled="props.maintenanceMode"
                >
                  <option value="">未指定</option>
                  <option
                    v-for="r in (props.refData?.regions ?? []).filter((x) => x.isActive)"
                    :key="r.id"
                    :value="r.code"
                  >
                    {{ r.code }} · {{ r.name }}
                  </option>
                </select>
              </label>
              <label class="field">
                <span>我的账号</span>
                <input
                  v-model="joinedForm.accountIdentifier"
                  placeholder="例如 me@example.com（选填）"
                  :disabled="props.maintenanceMode"
                />
              </label>
            </div>
          </div>

          <div class="form-section">
            <h4 class="form-section-title">费用信息</h4>
            <div class="form-grid">
              <label class="field">
                <span>计费方式</span>
                <select v-model="joinedForm.billingMode" :disabled="props.maintenanceMode">
                  <option value="recurring">周期续费</option>
                  <option value="free">免费</option>
                  <option value="one_time">一次性购买</option>
                  <option value="lifetime">永久授权</option>
                </select>
              </label>
              <label class="field">
                <span>每期车费</span>
                <input
                  v-model="joinedForm.amountInput"
                  type="text"
                  inputmode="decimal"
                  :placeholder="joinedForm.billingMode === 'free' ? '0' : '例如 25 或 30.5'"
                  :required="joinedForm.billingMode !== 'free'"
                  :disabled="props.maintenanceMode || joinedForm.billingMode === 'free'"
                />
              </label>
              <label class="field">
                <span>币种（可在「系统设置 → 基础资料」增减）</span>
                <select
                  v-model="joinedForm.currencyCode"
                  :disabled="props.maintenanceMode"
                >
                  <option
                    v-for="c in activeCurrencies"
                    :key="c.code"
                    :value="c.code"
                  >
                    {{ c.symbol }} {{ c.code }} · {{ c.name }}
                  </option>
                </select>
              </label>
              <label class="field">
                <span>账单日期</span>
                <DateInput
                  v-model="joinedForm.anchorDate"
                  required
                  :disabled="props.maintenanceMode"
                />
              </label>
              <label class="field">
                <span>周期单位</span>
                <select
                  v-model="joinedForm.cycleUnit"
                  :disabled="props.maintenanceMode || joinedForm.billingMode !== 'recurring'"
                >
                  <option value="day">天</option>
                  <option value="week">周</option>
                  <option value="month">月</option>
                  <option value="quarter">季</option>
                  <option value="year">年</option>
                </select>
              </label>
              <label class="field">
                <span>续费间隔（每 {{ joinedForm.cycleInterval }} {{ formatCycleUnit(joinedForm.cycleUnit) }}）</span>
                <input
                  v-model.number="joinedForm.cycleInterval"
                  type="number"
                  min="1"
                  max="120"
                  :disabled="props.maintenanceMode || joinedForm.billingMode !== 'recurring'"
                />
              </label>
              <div class="field">
                <span>预计下次账单日</span>
                <div class="field-static">{{ joinedCreateNextPreview }}</div>
              </div>
              <label class="field">
                <span>默认付款账户（选填）</span>
                <select v-model="joinedForm.defaultAccountId" :disabled="props.maintenanceMode">
                  <option value="">不指定</option>
                  <option v-for="a in activeAccounts" :key="a.id" :value="a.id">
                    {{ formatAccountOption(a) }}
                  </option>
                </select>
              </label>
            </div>
          </div>

          <div class="form-section">
            <h4 class="form-section-title">备注信息</h4>
            <label class="field">
              <span>备注</span>
              <input
                v-model="joinedForm.notes"
                placeholder="例如 车主联系方式、合租群名等（选填）"
                :disabled="props.maintenanceMode"
              />
            </label>
          </div>

          <div class="actions-row">
            <button class="button button-small" type="submit" :disabled="saving || props.maintenanceMode">
              {{ saving ? "提交中..." : "添加拼车" }}
            </button>
            <button
              class="button button-small button-ghost"
              type="button"
              @click="showCreateJoinedModal = false"
            >
              取消
            </button>
          </div>
        </form>
      </div>
    </div>


    <!-- 弹窗 4：编辑拼车（我上的车） -->
    <div
      v-if="editingJoinedSub"
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      @click.self="editingJoinedId = null"
    >
      <div class="modal-dialog">
        <div class="modal-header">
          <div class="row-gap" style="flex-wrap: wrap">
            <h3 class="card-title">编辑拼车：{{ editingJoinedSub.name }}</h3>
            <span v-if="editingJoinedSub.billCount > 0" class="muted small">
              已有 {{ editingJoinedSub.billCount }} 笔历史账单，费用/周期调整将从生效日期起对未来生效
            </span>
          </div>
          <button
            class="floating-toast-close"
            type="button"
            aria-label="关闭编辑拼车弹窗"
            @click="editingJoinedId = null"
          >
            ✕
          </button>
        </div>
        <form class="modal-body" @submit.prevent="handleSaveJoinedEdit">
          <div class="form-section">
            <h4 class="form-section-title">基本信息</h4>
            <div class="form-grid">
              <label class="field">
                <span>拼车名称</span>
                <input v-model="editJoinedForm.name" required :disabled="props.maintenanceMode" />
              </label>
              <label class="field">
                <span>所属平台</span>
                <select v-model="editJoinedForm.platformId" :disabled="props.maintenanceMode">
                  <option value="">自定义</option>
                  <option
                    v-for="p in (props.refData?.platforms ?? []).filter((x) => x.isActive)"
                    :key="p.id"
                    :value="p.id"
                  >
                    {{ p.name }}
                  </option>
                </select>
              </label>
              <label class="field">
                <span>地区</span>
                <select v-model="editJoinedForm.regionCode" :disabled="props.maintenanceMode">
                  <option value="">未指定</option>
                  <option
                    v-for="r in (props.refData?.regions ?? []).filter((x) => x.isActive)"
                    :key="r.id"
                    :value="r.code"
                  >
                    {{ r.code }} · {{ r.name }}
                  </option>
                </select>
              </label>
              <label class="field">
                <span>我的账号</span>
                <input v-model="editJoinedForm.accountIdentifier" :disabled="props.maintenanceMode" />
              </label>
            </div>
          </div>

          <div class="form-section">
            <h4 class="form-section-title">费用信息</h4>
            <div class="form-grid">
              <label class="field">
                <span>计费方式</span>
                <select
                  v-model="editJoinedForm.billingMode"
                  :disabled="props.maintenanceMode || editingJoinedSub.billCount > 0"
                >
                  <option value="recurring">周期续费</option>
                  <option value="free">免费</option>
                  <option value="one_time">一次性购买</option>
                  <option value="lifetime">永久授权</option>
                </select>
              </label>
              <label class="field">
                <span>每期车费</span>
                <input
                  v-model="editJoinedForm.amountInput"
                  type="text"
                  inputmode="decimal"
                  :required="editJoinedForm.billingMode !== 'free'"
                  :disabled="props.maintenanceMode || editJoinedForm.billingMode === 'free'"
                />
              </label>
              <label class="field">
                <span>币种</span>
                <select v-model="editJoinedForm.currencyCode" :disabled="props.maintenanceMode">
                  <option
                    v-for="c in currencyOptionsWithFallback(editJoinedForm.currencyCode)"
                    :key="c.code"
                    :value="c.code"
                  >
                    {{ c.symbol }} {{ c.code }} · {{ c.name }}
                  </option>
                </select>
              </label>
              <label v-if="editingJoinedSub.billCount === 0" class="field">
                <span>账单日期</span>
                <DateInput
                  v-model="editJoinedForm.anchorDate"
                  required
                  :disabled="props.maintenanceMode"
                />
              </label>
              <label v-else class="field">
                <span>调价改期生效日期</span>
                <DateInput
                  v-model="editJoinedForm.effectiveFrom"
                  required
                  :disabled="props.maintenanceMode"
                />
              </label>
              <label class="field">
                <span>周期单位</span>
                <select
                  v-model="editJoinedForm.cycleUnit"
                  :disabled="props.maintenanceMode || editJoinedForm.billingMode !== 'recurring'"
                >
                  <option value="day">天</option>
                  <option value="week">周</option>
                  <option value="month">月</option>
                  <option value="quarter">季</option>
                  <option value="year">年</option>
                </select>
              </label>
              <label class="field">
                <span>续费间隔（每 {{ editJoinedForm.cycleInterval }} {{ formatCycleUnit(editJoinedForm.cycleUnit) }}）</span>
                <input
                  v-model.number="editJoinedForm.cycleInterval"
                  type="number"
                  min="1"
                  max="120"
                  :disabled="props.maintenanceMode || editJoinedForm.billingMode !== 'recurring'"
                />
              </label>
              <div class="field">
                <span>预计下次账单日</span>
                <div class="field-static">{{ joinedEditNextPreview }}</div>
              </div>
              <label class="field">
                <span>默认付款账户（选填）</span>
                <select v-model="editJoinedForm.defaultAccountId" :disabled="props.maintenanceMode">
                  <option value="">不指定</option>
                  <option
                    v-for="a in accountOptionsWithFallback(editJoinedForm.defaultAccountId)"
                    :key="a.id"
                    :value="a.id"
                  >
                    {{ formatAccountOption(a) }}
                  </option>
                </select>
              </label>
            </div>
          </div>

          <div class="form-section">
            <h4 class="form-section-title">备注信息</h4>
            <label class="field">
              <span>备注</span>
              <input v-model="editJoinedForm.notes" :disabled="props.maintenanceMode" />
            </label>
          </div>

          <div class="actions-row">
            <button class="button button-small" type="submit" :disabled="saving || props.maintenanceMode">
              {{ saving ? "保存中..." : "保存修改" }}
            </button>
            <button
              class="button button-small button-ghost"
              type="button"
              @click="editingJoinedId = null"
            >
              取消
            </button>
          </div>
        </form>
      </div>
    </div>
  </div>
</template>
