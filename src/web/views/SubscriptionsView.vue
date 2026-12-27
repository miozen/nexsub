<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from "vue";
import {
  computeInitialScheduleIndex,
  isValidIsoDate,
  type CycleUnit,
} from "../../domain/cycles/calendar";
import type {
  CurrencyItem,
  PaymentAccountItem,
  ReferenceDataBundle,
  SubscriptionItem,
} from "../../shared/api";
import {
  formatMinorToInputString,
  parseDisplayAmountToMinor,
  REGION_DEFAULT_CURRENCY_MAP,
} from "../../shared/money";
import { ApiClientError, getReferenceData } from "../api/client";
import {
  archiveSubscriptionApi,
  createSubscriptionApi,
  deleteSubscriptionApi,
  formatMinorMoney,
  listSubscriptionsApi,
  pauseSubscriptionApi,
  resumeSubscriptionApi,
  reviseSubscriptionScheduleApi,
  unarchiveSubscriptionApi,
  updateSubscriptionApi,
} from "../api/s02";
import { listAccountsApi } from "../api/s03";
import DateInput from "../components/DateInput.vue";
import FloatingNotice from "../components/FloatingNotice.vue";
import LocalIcon from "../components/LocalIcon.vue";

const props = defineProps<{
  maintenanceMode: boolean;
}>();

const loading = ref(false);
const saving = ref(false);
const errorMessage = ref<string | null>(null);
const notice = ref<string | null>(null);
const subscriptions = ref<SubscriptionItem[]>([]);
const accounts = ref<PaymentAccountItem[]>([]);
const refData = ref<ReferenceDataBundle | null>(null);
const showArchived = ref(false);
const showCreateModal = ref(false);
const currencyManuallyPicked = ref(false);

const todayStr = new Intl.DateTimeFormat("en-CA", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
}).format(new Date());
const resumeDates = reactive<Record<string, string>>({});

const form = reactive({
  name: "",
  platformId: "",
  categoryId: "",
  billingMode: "recurring",
  autoRenew: false,
  planName: "",
  regionCode: "",
  accountIdentifier: "",
  amountInput: "",
  currencyCode: "CNY",
  defaultAccountId: "",
  anchorDate: todayStr,
  cycleUnit: "month",
  cycleInterval: 1,
  notes: "",
});

const editingSubId = ref<string | null>(null);
const editForm = reactive({
  version: 1,
  name: "",
  platformId: "",
  billingMode: "recurring",
  autoRenew: false,
  planName: "",
  regionCode: "",
  accountIdentifier: "",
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

const activeCurrencies = computed<CurrencyItem[]>(() =>
  (refData.value?.currencies ?? []).filter((x) => x.isActive),
);

const editCurrencyOptions = computed<CurrencyItem[]>(() => {
  const active = activeCurrencies.value;
  if (active.some((c) => c.code === editForm.currencyCode)) {
    return active;
  }
  const matched = (refData.value?.currencies ?? []).find(
    (c) => c.code === editForm.currencyCode,
  );
  return matched ? [...active, matched] : active;
});

const activeAccounts = computed<PaymentAccountItem[]>(() =>
  accounts.value.filter((a) => a.isActive),
);

function accountOptionsWithFallback(selectedId: string): PaymentAccountItem[] {
  const active = activeAccounts.value;
  if (!selectedId || active.some((a) => a.id === selectedId)) {
    return active;
  }
  const matched = accounts.value.find((a) => a.id === selectedId);
  return matched ? [...active, matched] : active;
}

function formatAccountOption(acct: PaymentAccountItem): string {
  const sym =
    (refData.value?.currencies ?? []).find((c) => c.code === acct.currencyCode)
      ?.symbol ?? "";
  return `${acct.name}（${sym} ${acct.currencyCode}）${acct.isActive ? "" : "（已停用）"}`;
}

function getAccountName(accountId: string | null): string {
  if (!accountId) return "";
  return accounts.value.find((a) => a.id === accountId)?.name ?? accountId;
}

const sortBy = ref<"next_bill" | "name">("next_bill");

const ownedSubscriptions = computed(() =>
  subscriptions.value.filter((s) => s.businessType !== "shared_participant"),
);

const archivedCount = computed(
  () => ownedSubscriptions.value.filter((s) => s.status === "archived").length,
);

const visibleSubscriptions = computed(() => {
  const list = showArchived.value
    ? ownedSubscriptions.value
    : ownedSubscriptions.value.filter((s) => s.status !== "archived");

  const statusOrder = (s: SubscriptionItem): number =>
    s.status === "active" ? 0 : s.status === "paused" ? 1 : 2;

  return [...list].sort((a, b) => {
    const sa = statusOrder(a);
    const sb = statusOrder(b);
    if (sa !== sb) return sa - sb;
    if (sortBy.value === "next_bill") {
      const da = a.schedule?.nextStartDate ?? "";
      const db = b.schedule?.nextStartDate ?? "";
      if (da && db && da !== db) return da.localeCompare(db);
      if (da && !db) return -1;
      if (!da && db) return 1;
    }
    return a.name.localeCompare(b.name, "zh-CN");
  });
});

const editingSub = computed(
  () => subscriptions.value.find((s) => s.id === editingSubId.value) ?? null,
);

const createNextBillPreview = computed(() => {
  if (form.billingMode !== "recurring") {
    return isValidIsoDate(form.anchorDate) ? form.anchorDate : "-";
  }
  if (!isValidIsoDate(form.anchorDate)) return "-";
  const interval =
    Number.isInteger(form.cycleInterval) && form.cycleInterval >= 1
      ? Math.min(form.cycleInterval, 120)
      : 1;
  return computeInitialScheduleIndex({
    anchorDate: form.anchorDate,
    unit: form.cycleUnit as CycleUnit,
    interval,
    referenceToday: todayStr,
    advancePastPeriods: true,
  }).nextStartDate;
});

const editNextBillPreview = computed(() => {
  const sub = editingSub.value;
  if (!sub) return "-";
  if (sub.billCount > 0) {
    return isValidIsoDate(editForm.effectiveFrom) ? editForm.effectiveFrom : "-";
  }
  if (!isValidIsoDate(editForm.anchorDate)) return "-";
  if (editForm.billingMode !== "recurring") {
    return editForm.anchorDate;
  }
  const interval =
    Number.isInteger(editForm.cycleInterval) && editForm.cycleInterval >= 1
      ? Math.min(editForm.cycleInterval, 120)
      : 1;
  return computeInitialScheduleIndex({
    anchorDate: editForm.anchorDate,
    unit: editForm.cycleUnit as CycleUnit,
    interval,
    referenceToday: todayStr,
    advancePastPeriods: true,
  }).nextStartDate;
});

function getMinorUnits(currencyCode: string): number {
  const cur = (refData.value?.currencies ?? []).find(
    (c) => c.code === currencyCode,
  );
  return cur?.minorUnits ?? 2;
}

function handleCreateRegionChange(): void {
  if (currencyManuallyPicked.value || !form.regionCode) {
    return;
  }
  const suggested = REGION_DEFAULT_CURRENCY_MAP[form.regionCode];
  if (suggested && activeCurrencies.value.some((c) => c.code === suggested)) {
    form.currencyCode = suggested;
  }
}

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
  return status;
}

function statusBadgeClass(status: string): string {
  if (status === "active") return "badge badge-ok";
  if (status === "paused") return "badge badge-degraded";
  return "badge badge-muted";
}

function formatAmountDisplay(sub: SubscriptionItem): string {
  if (sub.billingMode === "free") {
    return "免费";
  }
  return formatMinorMoney(
    sub.amountMinor,
    sub.currencyCode,
    refData.value?.currencies ?? [],
    { showCode: true },
  );
}

async function loadAll(): Promise<void> {
  loading.value = true;
  try {
    const [subs, refs, accts] = await Promise.all([
      listSubscriptionsApi(),
      getReferenceData(),
      listAccountsApi(),
    ]);
    subscriptions.value = subs;
    refData.value = refs;
    accounts.value = accts;
    for (const s of subs) {
      if (!resumeDates[s.id]) {
        resumeDates[s.id] = todayStr;
      }
    }
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "加载订阅失败。";
  } finally {
    loading.value = false;
  }
}

async function handleCreate(): Promise<void> {
  errorMessage.value = null;
  notice.value = null;

  let amountMinor = 0;
  if (form.billingMode !== "free") {
    const parsed = parseDisplayAmountToMinor(
      form.amountInput,
      getMinorUnits(form.currencyCode),
    );
    if (!parsed.ok) {
      errorMessage.value = parsed.message;
      return;
    }
    amountMinor = parsed.minor;
  }

  saving.value = true;
  try {
    await createSubscriptionApi({
      name: form.name,
      platformId: form.platformId || null,
      categoryId: form.categoryId || null,
      businessType: "personal",
      billingMode: form.billingMode,
      planName: form.planName,
      regionCode: form.regionCode || null,
      accountIdentifier: form.accountIdentifier,
      amountMinor,
      currencyCode: form.currencyCode,
      defaultAccountId: form.defaultAccountId || null,
      autoRenew: form.billingMode === "recurring" && form.autoRenew,
      anchorDate: form.anchorDate,
      cycleUnit: form.cycleUnit,
      cycleInterval: form.cycleInterval,
      advancePastPeriods: form.billingMode === "recurring",
      notes: form.notes,
    });
    form.name = "";
    form.autoRenew = false;
    form.planName = "";
    form.accountIdentifier = "";
    form.amountInput = "";
    form.defaultAccountId = "";
    form.notes = "";
    currencyManuallyPicked.value = false;
    showCreateModal.value = false;
    notice.value = "订阅已创建。";
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "创建订阅失败。";
  } finally {
    saving.value = false;
  }
}

function openEdit(sub: SubscriptionItem): void {
  errorMessage.value = null;
  notice.value = null;
  editingSubId.value = sub.id;
  editForm.version = sub.version;
  editForm.name = sub.name;
  editForm.platformId = sub.platformId ?? "";
  editForm.billingMode = sub.billingMode;
  editForm.autoRenew = sub.autoRenew;
  editForm.planName = sub.planName;
  editForm.regionCode = sub.regionCode ?? "";
  editForm.accountIdentifier = sub.accountIdentifier;
  editForm.currencyCode = sub.currencyCode;
  editForm.defaultAccountId = sub.defaultAccountId ?? "";
  editForm.amountInput =
    sub.billingMode === "free"
      ? "0"
      : formatMinorToInputString(sub.amountMinor, getMinorUnits(sub.currencyCode));
  editForm.anchorDate = sub.schedule?.anchorDate ?? todayStr;
  editForm.cycleUnit = sub.schedule?.cycleUnit ?? "month";
  editForm.cycleInterval = sub.schedule?.cycleInterval ?? 1;
  editForm.effectiveFrom = sub.schedule?.nextStartDate ?? todayStr;
  editForm.revisionReason = "";
  editForm.notes = sub.notes || sub.paymentMethodNote || "";
}

function openCreateModal(): void {
  errorMessage.value = null;
  notice.value = null;
  showCreateModal.value = true;
}

function closeEdit(): void {
  editingSubId.value = null;
}

async function handleSaveEdit(): Promise<void> {
  const sub = editingSub.value;
  if (!sub) return;
  errorMessage.value = null;
  notice.value = null;

  let nextAmountMinor = 0;
  if (editForm.billingMode !== "free") {
    const parsed = parseDisplayAmountToMinor(
      editForm.amountInput,
      getMinorUnits(editForm.currencyCode),
    );
    if (!parsed.ok) {
      errorMessage.value = parsed.message;
      return;
    }
    nextAmountMinor = parsed.minor;
  }

  saving.value = true;
  try {
    const hasBills = sub.billCount > 0;

    if (!hasBills) {
      await updateSubscriptionApi(sub.id, {
        expectedVersion: editForm.version,
        name: editForm.name,
        platformId: editForm.platformId || null,
        billingMode: editForm.billingMode,
        planName: editForm.planName,
        regionCode: editForm.regionCode || null,
        accountIdentifier: editForm.accountIdentifier,
        amountMinor: nextAmountMinor,
        currencyCode: editForm.currencyCode,
        defaultAccountId: editForm.defaultAccountId || null,
        autoRenew: editForm.billingMode === "recurring" && editForm.autoRenew,
        anchorDate: editForm.anchorDate,
        cycleUnit: editForm.cycleUnit,
        cycleInterval: editForm.cycleInterval,
        advancePastPeriods: editForm.billingMode === "recurring",
        notes: editForm.notes,
        paymentMethodNote: "",
      });
    } else {
      const priceOrCycleChanged =
        nextAmountMinor !== sub.amountMinor ||
        editForm.currencyCode !== sub.currencyCode ||
        (sub.schedule !== null &&
          (editForm.cycleUnit !== sub.schedule.cycleUnit ||
            editForm.cycleInterval !== sub.schedule.cycleInterval));

      const cycleChanged =
        sub.schedule !== null &&
        (editForm.cycleUnit !== sub.schedule.cycleUnit ||
          editForm.cycleInterval !== sub.schedule.cycleInterval);

      if (
        cycleChanged &&
        !window.confirm(
          `您变更了周期（每 ${editForm.cycleInterval} ${formatCycleUnit(editForm.cycleUnit)}），请确认新周期的每期金额（${editForm.amountInput} ${editForm.currencyCode}）准确无误。`,
        )
      ) {
        saving.value = false;
        return;
      }

      await updateSubscriptionApi(sub.id, {
        expectedVersion: editForm.version,
        name: editForm.name,
        platformId: editForm.platformId || null,
        planName: editForm.planName,
        regionCode: editForm.regionCode || null,
        accountIdentifier: editForm.accountIdentifier,
        defaultAccountId: editForm.defaultAccountId || null,
        autoRenew: editForm.billingMode === "recurring" && editForm.autoRenew,
        notes: editForm.notes,
        paymentMethodNote: "",
      });

      if (priceOrCycleChanged) {
        await reviseSubscriptionScheduleApi(sub.id, {
          expectedVersion: editForm.version + 1,
          effectiveFrom: editForm.effectiveFrom,
          cycleUnit: editForm.cycleUnit,
          cycleInterval: editForm.cycleInterval,
          amountMinor: nextAmountMinor,
          currencyCode: editForm.currencyCode,
          priceConfirmed: cycleChanged,
          reason: editForm.revisionReason || "界面编辑调价改期",
        });
      }
    }

    notice.value = `已保存订阅「${editForm.name}」的更新。`;
    editingSubId.value = null;
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "保存修改失败。";
  } finally {
    saving.value = false;
  }
}

async function handleDelete(sub: SubscriptionItem): Promise<void> {
  if (
    !window.confirm(
      `确定彻底删除订阅「${sub.name}」吗？\n删除后不可恢复；若仍有未作废账单或关联合租车，请先在「账单」页作废对应账单或改用「归档」。`,
    )
  ) {
    return;
  }
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    await deleteSubscriptionApi(sub.id, sub.version);
    if (editingSubId.value === sub.id) {
      editingSubId.value = null;
    }
    notice.value = `已删除订阅「${sub.name}」。`;
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "删除订阅失败。";
  } finally {
    saving.value = false;
  }
}

async function handlePause(sub: SubscriptionItem): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    await pauseSubscriptionApi(sub.id, sub.version);
    notice.value = `已暂停「${sub.name}」（暂停期间不自动生成账单）。`;
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "暂停失败。";
  } finally {
    saving.value = false;
  }
}

async function handleResume(sub: SubscriptionItem): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    const resumeDate = resumeDates[sub.id] || todayStr;
    await resumeSubscriptionApi(sub.id, resumeDate, sub.version);
    notice.value = `已恢复「${sub.name}」，恢复后账单日期为 ${resumeDate}。`;
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "恢复失败。";
  } finally {
    saving.value = false;
  }
}

async function handleArchive(sub: SubscriptionItem): Promise<void> {
  if (!window.confirm(`确定归档订阅「${sub.name}」吗？归档后将停止后续出账并保留历史账单。`)) {
    return;
  }
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    await archiveSubscriptionApi(sub.id, sub.version);
    if (editingSubId.value === sub.id) {
      editingSubId.value = null;
    }
    notice.value = `已归档「${sub.name}」（可在“显示已归档”中恢复）。`;
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "归档失败。";
  } finally {
    saving.value = false;
  }
}

async function handleUnarchive(sub: SubscriptionItem): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    await unarchiveSubscriptionApi(sub.id, sub.version);
    notice.value = `已恢复订阅「${sub.name}」。`;
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "恢复失败。";
  } finally {
    saving.value = false;
  }
}

function handleEscKey(e: KeyboardEvent): void {
  if (e.key !== "Escape") return;
  if (showCreateModal.value) showCreateModal.value = false;
  if (editingSubId.value) closeEdit();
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

    <section class="card stack">
      <div class="card-header">
        <h2 class="card-title">订阅列表 ({{ visibleSubscriptions.length }})</h2>
        <div class="row-gap" style="flex-wrap: wrap">
          <select v-model="sortBy" style="width: auto" title="排序方式">
            <option value="next_bill">按下次续费日</option>
            <option value="name">按名称</option>
          </select>
          <button
            class="button button-small"
            type="button"
            :disabled="saving || props.maintenanceMode"
            @click="openCreateModal"
          >
            + 新建订阅
          </button>
          <button
            v-if="archivedCount > 0"
            class="button button-small button-ghost"
            type="button"
            @click="showArchived = !showArchived"
          >
            {{ showArchived ? `隐藏已归档 (${archivedCount})` : `显示已归档 (${archivedCount})` }}
          </button>
          <button class="button button-small button-ghost" type="button" @click="loadAll">
            刷新
          </button>
        </div>
      </div>

      <div v-if="loading" class="muted">加载中...</div>
      <div v-else-if="visibleSubscriptions.length === 0" class="muted">暂无订阅记录。</div>
      <div v-else class="stack list-scroll">
        <template v-for="sub in visibleSubscriptions" :key="sub.id">
          <article
            class="list-item"
            :class="{ inactive: sub.status === 'archived' }"
          >
            <div class="stack" style="gap: 0.25rem; flex: 1">
              <div class="row-gap" style="flex-wrap: wrap">
                <LocalIcon :name="sub.effectiveIconKey" />
                <strong>{{ sub.name }}</strong>
                <span v-if="sub.planName" class="badge badge-muted">{{ sub.planName }}</span>
                <span v-if="sub.carId" class="badge badge-ok">已建合租车</span>
                <span class="badge badge-degraded">{{ formatBillingMode(sub.billingMode) }}</span>
                <span :class="statusBadgeClass(sub.status)">{{ formatStatusLabel(sub.status) }}</span>
              </div>
              <div class="muted small">
                金额：{{ formatAmountDisplay(sub) }}
                <template v-if="sub.billingMode === 'recurring' && sub.schedule">
                  · 周期：每 {{ sub.schedule.cycleInterval }} {{ formatCycleUnit(sub.schedule.cycleUnit) }}
                  · 下次账单日：{{ sub.schedule.nextStartDate ?? "-" }}
                </template>
                <template v-else-if="sub.schedule">
                  · 账单日期：{{ sub.schedule.anchorDate }}
                </template>
                <template v-if="sub.accountIdentifier">
                  · 账号：{{ sub.accountIdentifier }}
                </template>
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
                @click="openEdit(sub)"
              >
                编辑
              </button>
              <button
                v-if="sub.status === 'active'"
                class="button button-small button-warn"
                type="button"
                :disabled="saving || props.maintenanceMode"
                @click="handlePause(sub)"
              >
                暂停
              </button>
              <template v-if="sub.status === 'paused'">
                <DateInput
                  v-model="resumeDates[sub.id]"
                  title="恢复后账单日期"
                  style="width: 150px"
                  :disabled="props.maintenanceMode"
                />
                <button
                  class="button button-small"
                  type="button"
                  :disabled="saving || props.maintenanceMode"
                  @click="handleResume(sub)"
                >
                  恢复
                </button>
              </template>
              <button
                v-if="sub.status !== 'archived'"
                class="button button-small button-ghost"
                type="button"
                :disabled="saving || props.maintenanceMode"
                @click="handleArchive(sub)"
              >
                归档
              </button>
              <button
                v-else
                class="button button-small"
                type="button"
                :disabled="saving || props.maintenanceMode"
                @click="handleUnarchive(sub)"
              >
                恢复
              </button>
              <button
                class="button button-small button-danger"
                type="button"
                :disabled="saving || props.maintenanceMode"
                @click="handleDelete(sub)"
              >
                删除
              </button>
            </div>
          </article>
        </template>
      </div>
    </section>

    <!-- 页面内居中弹窗：新建订阅 -->
    <div
      v-if="showCreateModal"
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      @click.self="showCreateModal = false"
    >
      <div class="modal-dialog">
        <div class="modal-header">
          <h3 class="card-title">新建订阅</h3>
          <button
            class="floating-toast-close"
            type="button"
            aria-label="关闭新建订阅弹窗"
            @click="showCreateModal = false"
          >
            ✕
          </button>
        </div>

        <form class="modal-body" @submit.prevent="handleCreate">
          <div class="form-section">
            <h4 class="form-section-title">基本信息</h4>
            <div class="form-grid">
              <label class="field">
                <span>订阅名称</span>
                <input
                  v-model="form.name"
                  required
                  placeholder="例如 YouTube Family 菲律宾区"
                  :disabled="props.maintenanceMode"
                />
              </label>

              <label class="field">
                <span>所属平台</span>
                <select v-model="form.platformId" :disabled="props.maintenanceMode">
                  <option value="">自定义</option>
                  <option
                    v-for="p in (refData?.platforms ?? []).filter((x) => x.isActive)"
                    :key="p.id"
                    :value="p.id"
                  >
                    {{ p.name }}
                  </option>
                </select>
              </label>

              <label class="field">
                <span>订阅地区</span>
                <select
                  v-model="form.regionCode"
                  :disabled="props.maintenanceMode"
                  @change="handleCreateRegionChange"
                >
                  <option value="">未指定</option>
                  <option
                    v-for="r in (refData?.regions ?? []).filter((x) => x.isActive)"
                    :key="r.id"
                    :value="r.code"
                  >
                    {{ r.code }} · {{ r.name }}
                  </option>
                </select>
              </label>

              <label class="field">
                <span>套餐名称</span>
                <input
                  v-model="form.planName"
                  placeholder="例如 Family / Pro（选填）"
                  :disabled="props.maintenanceMode"
                />
              </label>

              <label class="field">
                <span>关联账号</span>
                <input
                  v-model="form.accountIdentifier"
                  placeholder="例如 family@example.com（选填）"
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
                <select v-model="form.billingMode" :disabled="props.maintenanceMode">
                  <option value="recurring">周期续费</option>
                  <option value="free">免费</option>
                  <option value="one_time">一次性购买</option>
                  <option value="lifetime">永久授权</option>
                </select>
              </label>

              <label class="field">
                <span>金额</span>
                <input
                  v-model="form.amountInput"
                  type="text"
                  inputmode="decimal"
                  :placeholder="form.billingMode === 'free' ? '0' : '例如 270 或 19.99'"
                  :required="form.billingMode !== 'free'"
                  :disabled="props.maintenanceMode || form.billingMode === 'free'"
                />
              </label>

              <label class="field">
                <span>币种（可在「系统设置 → 基础资料」增减）</span>
                <select
                  v-model="form.currencyCode"
                  :disabled="props.maintenanceMode"
                  @change="currencyManuallyPicked = true"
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
                  v-model="form.anchorDate"
                  required
                  :disabled="props.maintenanceMode"
                />
              </label>

              <label class="field">
                <span>周期单位</span>
                <select
                  v-model="form.cycleUnit"
                  :disabled="props.maintenanceMode || form.billingMode !== 'recurring'"
                >
                  <option value="day">天</option>
                  <option value="week">周</option>
                  <option value="month">月</option>
                  <option value="quarter">季</option>
                  <option value="year">年</option>
                </select>
              </label>

              <label class="field">
                <span>续费间隔（每 {{ form.cycleInterval }} {{ formatCycleUnit(form.cycleUnit) }}）</span>
                <input
                  v-model.number="form.cycleInterval"
                  type="number"
                  min="1"
                  max="120"
                  :disabled="props.maintenanceMode || form.billingMode !== 'recurring'"
                />
              </label>

              <div class="field">
                <span>预计下次账单日</span>
                <div class="field-static">{{ createNextBillPreview }}</div>
              </div>

              <label class="field">
                <span>默认付款账户（选填）</span>
                <select v-model="form.defaultAccountId" :disabled="props.maintenanceMode">
                  <option value="">不指定</option>
                  <option v-for="a in activeAccounts" :key="a.id" :value="a.id">
                    {{ formatAccountOption(a) }}
                  </option>
                </select>
              </label>
              <label v-if="form.billingMode === 'recurring'" class="checkbox-row">
                <input v-model="form.autoRenew" type="checkbox" :disabled="props.maintenanceMode" />
                <span>到期自动推定付款（需已确认的付款条件）</span>
              </label>
            </div>
          </div>

          <div class="form-section">
            <h4 class="form-section-title">备注信息</h4>
            <label class="field">
              <span>备注</span>
              <input
                v-model="form.notes"
                placeholder="例如 绑定卡号尾号、付款渠道说明等（选填）"
                :disabled="props.maintenanceMode"
              />
            </label>
          </div>

          <div class="actions-row">
            <button class="button button-small" type="submit" :disabled="saving || props.maintenanceMode">
              {{ saving ? "提交中..." : "创建订阅" }}
            </button>
            <button
              class="button button-small button-ghost"
              type="button"
              @click="showCreateModal = false"
            >
              取消
            </button>
          </div>
        </form>
      </div>
    </div>

    <!-- 页面内居中弹窗：编辑订阅 -->
    <div
      v-if="editingSub"
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      @click.self="closeEdit"
    >
      <div class="modal-dialog">
        <div class="modal-header">
          <div class="row-gap" style="flex-wrap: wrap">
            <h3 class="card-title">编辑订阅：{{ editingSub.name }}</h3>
            <span v-if="editingSub.billCount > 0" class="muted small">
              已有 {{ editingSub.billCount }} 笔历史账单，费用/周期调整将从生效日期起对未来生效
            </span>
          </div>
          <button
            class="floating-toast-close"
            type="button"
            aria-label="关闭编辑订阅弹窗"
            @click="closeEdit"
          >
            ✕
          </button>
        </div>

        <form class="modal-body" @submit.prevent="handleSaveEdit">
          <div class="form-section">
            <h4 class="form-section-title">基本信息</h4>
            <div class="form-grid">
              <label class="field">
                <span>订阅名称</span>
                <input v-model="editForm.name" required :disabled="props.maintenanceMode" />
              </label>
              <label class="field">
                <span>所属平台</span>
                <select v-model="editForm.platformId" :disabled="props.maintenanceMode">
                  <option value="">自定义</option>
                  <option
                    v-for="p in (refData?.platforms ?? []).filter((x) => x.isActive)"
                    :key="p.id"
                    :value="p.id"
                  >
                    {{ p.name }}
                  </option>
                </select>
              </label>
              <label class="field">
                <span>订阅地区</span>
                <select v-model="editForm.regionCode" :disabled="props.maintenanceMode">
                  <option value="">未指定</option>
                  <option
                    v-for="r in (refData?.regions ?? []).filter((x) => x.isActive)"
                    :key="r.id"
                    :value="r.code"
                  >
                    {{ r.code }} · {{ r.name }}
                  </option>
                </select>
              </label>
              <label class="field">
                <span>套餐名称</span>
                <input v-model="editForm.planName" :disabled="props.maintenanceMode" />
              </label>
              <label class="field">
                <span>关联账号</span>
                <input v-model="editForm.accountIdentifier" :disabled="props.maintenanceMode" />
              </label>
            </div>
          </div>

          <div class="form-section">
            <h4 class="form-section-title">费用信息</h4>
            <div class="form-grid">
              <label class="field">
                <span>计费方式</span>
                <select
                  v-model="editForm.billingMode"
                  :disabled="props.maintenanceMode || editingSub.billCount > 0"
                >
                  <option value="recurring">周期续费</option>
                  <option value="free">免费</option>
                  <option value="one_time">一次性购买</option>
                  <option value="lifetime">永久授权</option>
                </select>
              </label>
              <label class="field">
                <span>金额</span>
                <input
                  v-model="editForm.amountInput"
                  type="text"
                  inputmode="decimal"
                  :required="editForm.billingMode !== 'free'"
                  :disabled="props.maintenanceMode || editForm.billingMode === 'free'"
                />
              </label>
              <label class="field">
                <span>币种</span>
                <select v-model="editForm.currencyCode" :disabled="props.maintenanceMode">
                  <option
                    v-for="c in editCurrencyOptions"
                    :key="c.code"
                    :value="c.code"
                  >
                    {{ c.symbol }} {{ c.code }} · {{ c.name }}
                  </option>
                </select>
              </label>
              <label v-if="editingSub.billCount === 0" class="field">
                <span>账单日期</span>
                <DateInput
                  v-model="editForm.anchorDate"
                  required
                  :disabled="props.maintenanceMode"
                />
              </label>
              <label v-else class="field">
                <span>调价改期生效日期</span>
                <DateInput
                  v-model="editForm.effectiveFrom"
                  required
                  :disabled="props.maintenanceMode"
                />
              </label>
              <label class="field">
                <span>周期单位</span>
                <select
                  v-model="editForm.cycleUnit"
                  :disabled="props.maintenanceMode || editForm.billingMode !== 'recurring'"
                >
                  <option value="day">天</option>
                  <option value="week">周</option>
                  <option value="month">月</option>
                  <option value="quarter">季</option>
                  <option value="year">年</option>
                </select>
              </label>
              <label class="field">
                <span>续费间隔（每 {{ editForm.cycleInterval }} {{ formatCycleUnit(editForm.cycleUnit) }}）</span>
                <input
                  v-model.number="editForm.cycleInterval"
                  type="number"
                  min="1"
                  max="120"
                  :disabled="props.maintenanceMode || editForm.billingMode !== 'recurring'"
                />
              </label>
              <div class="field">
                <span>预计下次账单日</span>
                <div class="field-static">{{ editNextBillPreview }}</div>
              </div>
              <label class="field">
                <span>默认付款账户（选填）</span>
                <select v-model="editForm.defaultAccountId" :disabled="props.maintenanceMode">
                  <option value="">不指定</option>
                  <option
                    v-for="a in accountOptionsWithFallback(editForm.defaultAccountId)"
                    :key="a.id"
                    :value="a.id"
                  >
                    {{ formatAccountOption(a) }}
                  </option>
                </select>
              </label>
              <label v-if="editForm.billingMode === 'recurring'" class="checkbox-row">
                <input v-model="editForm.autoRenew" type="checkbox" :disabled="props.maintenanceMode" />
                <span>到期自动推定付款（需已确认的付款条件）</span>
              </label>
            </div>
          </div>

          <div class="form-section">
            <h4 class="form-section-title">备注信息</h4>
            <label class="field">
              <span>备注</span>
              <input v-model="editForm.notes" :disabled="props.maintenanceMode" />
            </label>
          </div>

          <div class="actions-row">
            <button class="button button-small" type="submit" :disabled="saving || props.maintenanceMode">
              {{ saving ? "保存中..." : "保存修改" }}
            </button>
            <button
              class="button button-small button-ghost"
              type="button"
              @click="closeEdit"
            >
              取消
            </button>
          </div>
        </form>
      </div>
    </div>
  </div>
</template>
