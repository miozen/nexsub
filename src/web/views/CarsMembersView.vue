<script setup lang="ts">
import { computed, onMounted, reactive, ref } from "vue";
import {
  computeInitialScheduleIndex,
  computeOccurrenceStart,
  isValidIsoDate,
  type CycleUnit,
} from "../../domain/cycles/calendar";
import type {
  CarItem,
  CurrencyItem,
  MemberItem,
  MembershipItem,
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
  bindTgToMemberApi,
  confirmPlatformRemovalApi,
  createCarApi,
  createMemberApi,
  createSubscriptionApi,
  deleteCarApi,
  deleteMemberApi,
  deleteSubscriptionApi,
  formatMinorMoney,
  joinCarMemberApi,
  leaveCarMemberApi,
  listCarsApi,
  listMembersApi,
  listMembershipsApi,
  listSubscriptionsApi,
  pauseSubscriptionApi,
  resumeSubscriptionApi,
  reviseSubscriptionScheduleApi,
  toggleArchiveMemberApi,
  unarchiveSubscriptionApi,
  unbindTgFromMemberApi,
  updateCarApi,
  updateMemberApi,
  updateSubscriptionApi,
} from "../api/s02";
import FloatingNotice from "../components/FloatingNotice.vue";
import LocalIcon from "../components/LocalIcon.vue";

const props = defineProps<{
  maintenanceMode: boolean;
}>();

const activeTab = ref<"host" | "participant">("host");
const loading = ref(false);
const saving = ref(false);
const errorMessage = ref<string | null>(null);
const notice = ref<string | null>(null);

const cars = ref<CarItem[]>([]);
const subscriptions = ref<SubscriptionItem[]>([]);
const members = ref<MemberItem[]>([]);
const memberships = ref<MembershipItem[]>([]);
const refData = ref<ReferenceDataBundle | null>(null);

const showEndedMemberships = ref(false);
const showArchivedMembers = ref(false);
const showArchivedJoined = ref(false);

const todayStr = new Date().toISOString().slice(0, 10);
const leaveDates = reactive<Record<string, string>>({});
const bindTgIds = reactive<Record<string, string>>({});
const joinedResumeDates = reactive<Record<string, string>>({});

// --- 1. 我开的车（车主模式）---
const carForm = reactive({
  subscriptionId: "",
  title: "",
  totalCapacity: 6,
  reservedOwnerSeats: 1,
  reservedPendingSeats: 0,
  disabledSeats: 0,
  defaultAmountInput: "15",
  currencyCode: "CNY",
  notes: "",
});

const editingCarId = ref<string | null>(null);
const editCarForm = reactive({
  version: 1,
  title: "",
  totalCapacity: 6,
  reservedOwnerSeats: 1,
  reservedPendingSeats: 0,
  disabledSeats: 0,
  defaultAmountInput: "0",
  currencyCode: "CNY",
  trustModeOverride: "" as "" | "trust" | "review",
  notes: "",
});

const joinForm = reactive({
  carId: "",
  memberId: "",
  platformAccount: "",
  privateNote: "",
  startDate: todayStr,
  joinChargeMode: "next_cycle",
  joinCustomAmountInput: "",
  cycleUnit: "month",
  cycleInterval: 1,
});

const memberForm = reactive({
  displayName: "",
  note: "",
});

const editingMemberId = ref<string | null>(null);
const editMemberForm = reactive({
  version: 1,
  displayName: "",
  note: "",
});

// --- 2. 我上的车（拼车模式，复用 businessType = 'shared_participant'）---
const joinedCurrencyManuallyPicked = ref(false);
const joinedForm = reactive({
  name: "",
  platformId: "",
  regionCode: "",
  planName: "",
  accountIdentifier: "",
  billingMode: "recurring",
  amountInput: "",
  currencyCode: "CNY",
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
  planName: "",
  accountIdentifier: "",
  billingMode: "recurring",
  amountInput: "",
  currencyCode: "CNY",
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

function currencyOptionsWithFallback(code: string): CurrencyItem[] {
  const active = activeCurrencies.value;
  if (active.some((c) => c.code === code)) return active;
  const matched = (refData.value?.currencies ?? []).find((c) => c.code === code);
  return matched ? [...active, matched] : active;
}

function getMinorUnits(currencyCode: string): number {
  const cur = (refData.value?.currencies ?? []).find((c) => c.code === currencyCode);
  return cur?.minorUnits ?? 2;
}

const availableHostSubscriptions = computed(() =>
  subscriptions.value.filter(
    (s) =>
      !s.carId &&
      s.status !== "archived" &&
      s.businessType !== "shared_participant",
  ),
);

const pendingPlatformRemovals = computed(() =>
  memberships.value.filter((m) => m.platformRemovalPending),
);

const endedMembershipsCount = computed(
  () => memberships.value.filter((m) => m.status === "ended").length,
);

const visibleMemberships = computed(() =>
  showEndedMemberships.value
    ? memberships.value
    : memberships.value.filter((m) => m.status !== "ended"),
);

const archivedMembersCount = computed(
  () => members.value.filter((m) => m.isArchived).length,
);

const visibleMembers = computed(() =>
  showArchivedMembers.value
    ? members.value
    : members.value.filter((m) => !m.isArchived),
);

const joinedShares = computed(() =>
  subscriptions.value.filter((s) => s.businessType === "shared_participant"),
);

const archivedJoinedCount = computed(
  () => joinedShares.value.filter((s) => s.status === "archived").length,
);

const visibleJoinedShares = computed(() =>
  showArchivedJoined.value
    ? joinedShares.value
    : joinedShares.value.filter((s) => s.status !== "archived"),
);

const editingJoinedSub = computed(
  () => joinedShares.value.find((s) => s.id === editingJoinedId.value) ?? null,
);

const joinNextBillPreview = computed(() => {
  if (!isValidIsoDate(joinForm.startDate)) return "-";
  if (joinForm.joinChargeMode !== "next_cycle") {
    return joinForm.startDate;
  }
  const interval =
    Number.isInteger(joinForm.cycleInterval) && joinForm.cycleInterval >= 1
      ? Math.min(joinForm.cycleInterval, 120)
      : 1;
  return computeOccurrenceStart(
    joinForm.startDate,
    joinForm.cycleUnit as CycleUnit,
    interval,
    1,
  );
});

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

function formatTrustModeLabel(mode: "trust" | "review"): string {
  return mode === "trust" ? "自助确认（免审核）" : "先报后审（需审核）";
}

function handleHostSubChange(): void {
  const matched = subscriptions.value.find((s) => s.id === carForm.subscriptionId);
  if (matched) {
    carForm.currencyCode = matched.currencyCode;
    if (!carForm.title.trim()) {
      carForm.title = `${matched.name} 合租车`;
    }
  }
}

function handleJoinedRegionChange(): void {
  if (joinedCurrencyManuallyPicked.value || !joinedForm.regionCode) return;
  const suggested = REGION_DEFAULT_CURRENCY_MAP[joinedForm.regionCode];
  if (suggested && activeCurrencies.value.some((c) => c.code === suggested)) {
    joinedForm.currencyCode = suggested;
  }
}

async function loadAll(): Promise<void> {
  loading.value = true;
  try {
    const [c, s, m, ms, r] = await Promise.all([
      listCarsApi(),
      listSubscriptionsApi(),
      listMembersApi(),
      listMembershipsApi(),
      getReferenceData(),
    ]);
    cars.value = c;
    subscriptions.value = s;
    members.value = m;
    memberships.value = ms;
    refData.value = r;
    for (const item of ms) {
      if (!leaveDates[item.id]) {
        leaveDates[item.id] = todayStr;
      }
    }
    for (const sub of s) {
      if (!joinedResumeDates[sub.id]) {
        joinedResumeDates[sub.id] = todayStr;
      }
    }
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "加载合租数据失败。";
  } finally {
    loading.value = false;
  }
}

// --- 车主操作 ---
async function handleCreateCar(): Promise<void> {
  errorMessage.value = null;
  notice.value = null;
  const parsedPrice = parseDisplayAmountToMinor(
    carForm.defaultAmountInput,
    getMinorUnits(carForm.currencyCode),
  );
  if (!parsedPrice.ok) {
    errorMessage.value = parsedPrice.message;
    return;
  }

  saving.value = true;
  try {
    await createCarApi({
      subscriptionId: carForm.subscriptionId,
      title: carForm.title,
      totalCapacity: carForm.totalCapacity,
      reservedOwnerSeats: carForm.reservedOwnerSeats,
      reservedPendingSeats: carForm.reservedPendingSeats,
      disabledSeats: carForm.disabledSeats,
      defaultAmountMinor: parsedPrice.minor,
      currencyCode: carForm.currencyCode,
      notes: carForm.notes,
    });
    carForm.title = "";
    carForm.subscriptionId = "";
    carForm.notes = "";
    notice.value = "合租车已创建。";
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "创建合租车失败。";
  } finally {
    saving.value = false;
  }
}

function openEditCar(car: CarItem): void {
  errorMessage.value = null;
  notice.value = null;
  editingCarId.value = car.id;
  editCarForm.version = car.version;
  editCarForm.title = car.title;
  editCarForm.totalCapacity = car.seats.totalCapacity;
  editCarForm.reservedOwnerSeats = car.seats.reservedOwnerSeats;
  editCarForm.reservedPendingSeats = car.seats.reservedPendingSeats;
  editCarForm.disabledSeats = car.seats.disabledSeats;
  editCarForm.currencyCode = car.currencyCode;
  editCarForm.defaultAmountInput = formatMinorToInputString(
    car.defaultAmountMinor,
    getMinorUnits(car.currencyCode),
  );
  editCarForm.trustModeOverride = car.trustModeOverride ?? "";
  editCarForm.notes = car.notes;
}

async function handleSaveCarEdit(): Promise<void> {
  const id = editingCarId.value;
  if (!id) return;
  errorMessage.value = null;
  notice.value = null;
  const parsedPrice = parseDisplayAmountToMinor(
    editCarForm.defaultAmountInput,
    getMinorUnits(editCarForm.currencyCode),
  );
  if (!parsedPrice.ok) {
    errorMessage.value = parsedPrice.message;
    return;
  }

  saving.value = true;
  try {
    await updateCarApi(id, {
      expectedVersion: editCarForm.version,
      title: editCarForm.title,
      totalCapacity: editCarForm.totalCapacity,
      reservedOwnerSeats: editCarForm.reservedOwnerSeats,
      reservedPendingSeats: editCarForm.reservedPendingSeats,
      disabledSeats: editCarForm.disabledSeats,
      defaultAmountMinor: parsedPrice.minor,
      currencyCode: editCarForm.currencyCode,
      trustModeOverride: editCarForm.trustModeOverride || null,
      notes: editCarForm.notes,
    });
    notice.value = `已保存合租车「${editCarForm.title}」的更新。`;
    editingCarId.value = null;
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "保存合租车失败。";
  } finally {
    saving.value = false;
  }
}

async function handleDeleteCar(car: CarItem): Promise<void> {
  if (!window.confirm(`确定彻底删除合租车「${car.title}」吗？\n删除后关联订阅将恢复为普通订阅状态。`)) {
    return;
  }
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    await deleteCarApi(car.id, car.version);
    if (editingCarId.value === car.id) editingCarId.value = null;
    notice.value = `已删除合租车「${car.title}」。`;
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "删除合租车失败。";
  } finally {
    saving.value = false;
  }
}

// --- 成员与上下车 ---
async function handleCreateMember(): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    await createMemberApi({
      displayName: memberForm.displayName,
      note: memberForm.note,
    });
    memberForm.displayName = "";
    memberForm.note = "";
    notice.value = "成员已创建。";
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "创建成员失败。";
  } finally {
    saving.value = false;
  }
}

function openEditMember(m: MemberItem): void {
  errorMessage.value = null;
  notice.value = null;
  editingMemberId.value = m.id;
  editMemberForm.version = m.version;
  editMemberForm.displayName = m.displayName;
  editMemberForm.note = m.note;
}

async function handleSaveMemberEdit(): Promise<void> {
  const id = editingMemberId.value;
  if (!id) return;
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    await updateMemberApi(id, {
      expectedVersion: editMemberForm.version,
      displayName: editMemberForm.displayName,
      note: editMemberForm.note,
    });
    notice.value = `已更新成员「${editMemberForm.displayName}」。`;
    editingMemberId.value = null;
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "更新成员失败。";
  } finally {
    saving.value = false;
  }
}

async function handleDeleteMember(m: MemberItem): Promise<void> {
  if (!window.confirm(`确定彻底删除成员「${m.displayName}」吗？\n已有上车或付款记录的成员不可删除，请改用归档。`)) {
    return;
  }
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    await deleteMemberApi(m.id, m.version);
    if (editingMemberId.value === m.id) editingMemberId.value = null;
    notice.value = `已删除成员「${m.displayName}」。`;
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "删除成员失败。";
  } finally {
    saving.value = false;
  }
}

async function handleBindTg(memberId: string): Promise<void> {
  const tgUserId = bindTgIds[memberId]?.trim();
  if (!tgUserId) return;
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    await bindTgToMemberApi(memberId, { tgUserId });
    bindTgIds[memberId] = "";
    notice.value = "已绑定成员 Telegram 账号。";
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "绑定失败。";
  } finally {
    saving.value = false;
  }
}

async function handleUnbindTg(memberId: string): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    await unbindTgFromMemberApi(memberId);
    notice.value = "已解除 Telegram 绑定。";
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "解绑失败。";
  } finally {
    saving.value = false;
  }
}

async function handleArchiveMember(m: MemberItem): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    await toggleArchiveMemberApi(m.id, !m.isArchived, m.version);
    notice.value = m.isArchived
      ? `已恢复成员「${m.displayName}」。`
      : `已归档成员「${m.displayName}」（可在“显示已归档”中恢复）。`;
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "操作失败。";
  } finally {
    saving.value = false;
  }
}

async function handleJoinMember(): Promise<void> {
  errorMessage.value = null;
  notice.value = null;
  const selectedCar = cars.value.find((c) => c.id === joinForm.carId);
  let customMinor: number | null = null;

  if (joinForm.joinChargeMode === "custom") {
    const curCode = selectedCar?.currencyCode ?? "CNY";
    const parsed = parseDisplayAmountToMinor(
      joinForm.joinCustomAmountInput,
      getMinorUnits(curCode),
    );
    if (!parsed.ok) {
      errorMessage.value = parsed.message;
      return;
    }
    customMinor = parsed.minor;
  }

  saving.value = true;
  try {
    await joinCarMemberApi(joinForm.carId, {
      memberId: joinForm.memberId,
      platformAccount: joinForm.platformAccount,
      privateNote: joinForm.privateNote,
      startDate: joinForm.startDate,
      joinChargeMode: joinForm.joinChargeMode,
      joinCustomAmountMinor: customMinor,
      cycleUnit: joinForm.cycleUnit,
      cycleInterval: joinForm.cycleInterval,
      priceConfirmed: true,
      expectedCarVersion: selectedCar?.version,
    });
    joinForm.platformAccount = "";
    joinForm.privateNote = "";
    joinForm.joinCustomAmountInput = "";
    notice.value = "成员上车成功。";
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "上车失败。";
  } finally {
    saving.value = false;
  }
}

async function handleLeave(mship: MembershipItem): Promise<void> {
  if (!window.confirm(`确定为成员「${mship.memberDisplayName}」办理下车吗？`)) {
    return;
  }
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    const res = await leaveCarMemberApi(
      mship.id,
      leaveDates[mship.id] || todayStr,
      mship.version,
    );
    notice.value = res.immediate
      ? "已立即下车并释放席位，请在平台移除其账号后确认待办。"
      : "已设置计划下车日期，并生成平台账号移除待办。";
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "下车操作失败。";
  } finally {
    saving.value = false;
  }
}

async function handleConfirmRemoval(mshipId: string): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    await confirmPlatformRemovalApi(mshipId, "已人工移除平台账号");
    notice.value = "已确认平台账号移除完成。";
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "确认失败。";
  } finally {
    saving.value = false;
  }
}

// --- 2. 我上的车（shared_participant）操作 ---
async function handleCreateJoinedShare(): Promise<void> {
  errorMessage.value = null;
  notice.value = null;
  let amountMinor = 0;
  if (joinedForm.billingMode !== "free") {
    const parsed = parseDisplayAmountToMinor(
      joinedForm.amountInput,
      getMinorUnits(joinedForm.currencyCode),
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
      name: joinedForm.name,
      platformId: joinedForm.platformId || null,
      businessType: "shared_participant",
      billingMode: joinedForm.billingMode,
      planName: joinedForm.planName,
      regionCode: joinedForm.regionCode || null,
      accountIdentifier: joinedForm.accountIdentifier,
      amountMinor,
      currencyCode: joinedForm.currencyCode,
      autoRenew: joinedForm.billingMode === "recurring",
      anchorDate: joinedForm.anchorDate,
      cycleUnit: joinedForm.cycleUnit,
      cycleInterval: joinedForm.cycleInterval,
      advancePastPeriods: joinedForm.billingMode === "recurring",
      notes: joinedForm.notes,
    });
    joinedForm.name = "";
    joinedForm.planName = "";
    joinedForm.accountIdentifier = "";
    joinedForm.amountInput = "";
    joinedForm.notes = "";
    joinedCurrencyManuallyPicked.value = false;
    notice.value = "已登记我上的车。";
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "登记失败。";
  } finally {
    saving.value = false;
  }
}

function openEditJoined(sub: SubscriptionItem): void {
  errorMessage.value = null;
  notice.value = null;
  editingJoinedId.value = sub.id;
  editJoinedForm.version = sub.version;
  editJoinedForm.name = sub.name;
  editJoinedForm.platformId = sub.platformId ?? "";
  editJoinedForm.regionCode = sub.regionCode ?? "";
  editJoinedForm.planName = sub.planName;
  editJoinedForm.accountIdentifier = sub.accountIdentifier;
  editJoinedForm.billingMode = sub.billingMode;
  editJoinedForm.currencyCode = sub.currencyCode;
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
  errorMessage.value = null;
  notice.value = null;

  let nextAmountMinor = 0;
  if (editJoinedForm.billingMode !== "free") {
    const parsed = parseDisplayAmountToMinor(
      editJoinedForm.amountInput,
      getMinorUnits(editJoinedForm.currencyCode),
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
        expectedVersion: editJoinedForm.version,
        name: editJoinedForm.name,
        platformId: editJoinedForm.platformId || null,
        billingMode: editJoinedForm.billingMode,
        planName: editJoinedForm.planName,
        regionCode: editJoinedForm.regionCode || null,
        accountIdentifier: editJoinedForm.accountIdentifier,
        amountMinor: nextAmountMinor,
        currencyCode: editJoinedForm.currencyCode,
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
        planName: editJoinedForm.planName,
        regionCode: editJoinedForm.regionCode || null,
        accountIdentifier: editJoinedForm.accountIdentifier,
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

    notice.value = `已保存「${editJoinedForm.name}」的更新。`;
    editingJoinedId.value = null;
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "保存修改失败。";
  } finally {
    saving.value = false;
  }
}

async function handlePauseJoined(sub: SubscriptionItem): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    await pauseSubscriptionApi(sub.id, sub.version);
    notice.value = `已暂停「${sub.name}」。`;
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "暂停失败。";
  } finally {
    saving.value = false;
  }
}

async function handleResumeJoined(sub: SubscriptionItem): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    const resumeDate = joinedResumeDates[sub.id] || todayStr;
    await resumeSubscriptionApi(sub.id, resumeDate, sub.version);
    notice.value = `已恢复「${sub.name}」，恢复后账单日为 ${resumeDate}。`;
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "恢复失败。";
  } finally {
    saving.value = false;
  }
}

async function handleArchiveJoined(sub: SubscriptionItem): Promise<void> {
  if (!window.confirm(`确定归档「${sub.name}」吗？归档后将停止后续出账并保留历史账单。`)) {
    return;
  }
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    await archiveSubscriptionApi(sub.id, sub.version);
    if (editingJoinedId.value === sub.id) editingJoinedId.value = null;
    notice.value = `已归档「${sub.name}」（可在“显示已归档”中恢复）。`;
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "归档失败。";
  } finally {
    saving.value = false;
  }
}

async function handleUnarchiveJoined(sub: SubscriptionItem): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    await unarchiveSubscriptionApi(sub.id, sub.version);
    notice.value = `已恢复「${sub.name}」。`;
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "恢复失败。";
  } finally {
    saving.value = false;
  }
}

async function handleDeleteJoined(sub: SubscriptionItem): Promise<void> {
  if (!window.confirm(`确定彻底删除「${sub.name}」吗？\n删除后不可恢复；已有历史账单请改用「归档」。`)) {
    return;
  }
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    await deleteSubscriptionApi(sub.id, sub.version);
    if (editingJoinedId.value === sub.id) editingJoinedId.value = null;
    notice.value = `已删除「${sub.name}」。`;
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "删除失败。";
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
    <FloatingNotice
      :error="errorMessage"
      :notice="notice"
      :duration-ms="10000"
      @clear-error="errorMessage = null"
      @clear-notice="notice = null"
    />

    <!-- 合租角色页签切换 -->
    <div class="tabs">
      <button
        type="button"
        class="tab"
        :class="{ 'tab-active': activeTab === 'host' }"
        @click="activeTab = 'host'"
      >
        我开的车 ({{ cars.length }})
      </button>
      <button
        type="button"
        class="tab"
        :class="{ 'tab-active': activeTab === 'participant' }"
        @click="activeTab = 'participant'"
      >
        我上的车 ({{ visibleJoinedShares.length }})
      </button>
    </div>

    <!-- ================= 页签 1：我开的车（自己当车主） ================= -->
    <template v-if="activeTab === 'host'">
      <section v-if="pendingPlatformRemovals.length > 0" class="card warn-box stack">
        <strong>下车平台移除待办 ({{ pendingPlatformRemovals.length }})</strong>
        <div
          v-for="item in pendingPlatformRemovals"
          :key="item.id"
          class="row-between"
        >
          <span>
            {{ item.carTitle }} · {{ item.memberDisplayName }}（平台账号：{{ item.platformAccount || "未登记" }}，生效日：{{ item.leaveEffectiveDate }}）
          </span>
          <button
            class="button button-small"
            type="button"
            :disabled="saving || props.maintenanceMode"
            @click="handleConfirmRemoval(item.id)"
          >
            确认已从平台移除
          </button>
        </div>
      </section>

      <!-- 新建合租车 -->
      <section class="card stack">
        <div class="card-header">
          <h2 class="card-title">新建合租车</h2>
        </div>
        <div v-if="availableHostSubscriptions.length === 0" class="muted small">
          暂无尚未建车的订阅，请先在「订阅」页创建一条订阅。
        </div>
        <form v-else class="stack" @submit.prevent="handleCreateCar">
          <div class="form-section">
            <h3 class="form-section-title">基本信息</h3>
            <div class="form-grid">
              <label class="field">
                <span>关联订阅</span>
                <select
                  v-model="carForm.subscriptionId"
                  required
                  :disabled="props.maintenanceMode"
                  @change="handleHostSubChange"
                >
                  <option value="">请选择订阅</option>
                  <option v-for="s in availableHostSubscriptions" :key="s.id" :value="s.id">
                    {{ s.name }}
                  </option>
                </select>
              </label>
              <label class="field">
                <span>合租车名称</span>
                <input
                  v-model="carForm.title"
                  required
                  placeholder="例如 YouTube 一号车"
                  :disabled="props.maintenanceMode"
                />
              </label>
            </div>
          </div>

          <div class="form-section">
            <h3 class="form-section-title">席位与默认价格</h3>
            <div class="form-grid">
              <label class="field">
                <span>总席位数</span>
                <input
                  v-model.number="carForm.totalCapacity"
                  type="number"
                  min="1"
                  :disabled="props.maintenanceMode"
                />
              </label>
              <label class="field">
                <span>自留席位</span>
                <input
                  v-model.number="carForm.reservedOwnerSeats"
                  type="number"
                  min="0"
                  :disabled="props.maintenanceMode"
                />
              </label>
              <label class="field">
                <span>预留席位</span>
                <input
                  v-model.number="carForm.reservedPendingSeats"
                  type="number"
                  min="0"
                  :disabled="props.maintenanceMode"
                />
              </label>
              <label class="field">
                <span>停用席位</span>
                <input
                  v-model.number="carForm.disabledSeats"
                  type="number"
                  min="0"
                  :disabled="props.maintenanceMode"
                />
              </label>
              <label class="field">
                <span>默认成员单价</span>
                <input
                  v-model="carForm.defaultAmountInput"
                  type="text"
                  inputmode="decimal"
                  required
                  placeholder="例如 15 或 25.5"
                  :disabled="props.maintenanceMode"
                />
              </label>
              <label class="field">
                <span>默认币种</span>
                <select v-model="carForm.currencyCode" :disabled="props.maintenanceMode">
                  <option
                    v-for="c in activeCurrencies"
                    :key="c.code"
                    :value="c.code"
                  >
                    {{ c.symbol }} {{ c.code }} · {{ c.name }}
                  </option>
                </select>
              </label>
            </div>
          </div>

          <div class="form-section">
            <h3 class="form-section-title">备注信息</h3>
            <label class="field">
              <span>备注</span>
              <input
                v-model="carForm.notes"
                placeholder="例如 车规说明、群链接备注等（选填）"
                :disabled="props.maintenanceMode"
              />
            </label>
          </div>

          <div class="actions-row">
            <button class="button" type="submit" :disabled="saving || props.maintenanceMode">
              {{ saving ? "创建中..." : "创建合租车" }}
            </button>
          </div>
        </form>
      </section>

      <!-- 我开的车列表 -->
      <section class="card stack">
        <div class="card-header">
          <h2 class="card-title">我开的车 ({{ cars.length }})</h2>
          <button class="button button-small button-ghost" type="button" @click="loadAll">
            刷新
          </button>
        </div>
        <div v-if="loading" class="muted">加载中...</div>
        <div v-else-if="cars.length === 0" class="muted">暂无合租车。</div>
        <div v-else class="stack">
          <template v-for="car in cars" :key="car.id">
            <article class="list-item">
              <div class="stack" style="gap: 0.2rem; flex: 1">
                <div class="row-gap" style="flex-wrap: wrap">
                  <strong>{{ car.title }}</strong>
                  <span class="badge badge-ok">
                    {{ formatTrustModeLabel(car.effectiveTrustMode) }}
                  </span>
                </div>
                <div class="muted small">
                  默认单价：{{
                    formatMinorMoney(
                      car.defaultAmountMinor,
                      car.currencyCode,
                      refData?.currencies ?? [],
                      { showCode: true },
                    )
                  }}
                  · 席位：总 {{ car.seats.totalCapacity }} ｜ 占用 {{ car.seats.occupiedSeats }} ｜ 空闲 {{ car.seats.availableSeats }} ｜ 自留 {{ car.seats.reservedOwnerSeats }} ｜ 预留 {{ car.seats.reservedPendingSeats }} ｜ 停用 {{ car.seats.disabledSeats }}
                  <template v-if="car.notes"> · 备注：{{ car.notes }}</template>
                </div>
              </div>
              <div class="actions-row">
                <button
                  class="button button-small button-ghost"
                  type="button"
                  :disabled="saving || props.maintenanceMode"
                  @click="editingCarId === car.id ? (editingCarId = null) : openEditCar(car)"
                >
                  {{ editingCarId === car.id ? "收起编辑" : "编辑" }}
                </button>
                <button
                  class="button button-small button-danger"
                  type="button"
                  :disabled="saving || props.maintenanceMode"
                  @click="handleDeleteCar(car)"
                >
                  删除
                </button>
              </div>
            </article>

            <!-- 编辑合租车 -->
            <form
              v-if="editingCarId === car.id"
              class="edit-panel"
              @submit.prevent="handleSaveCarEdit"
            >
              <strong>编辑合租车：{{ car.title }}</strong>
              <div class="form-section">
                <h4 class="form-section-title">基本信息与确认模式</h4>
                <div class="form-grid">
                  <label class="field">
                    <span>合租车名称</span>
                    <input v-model="editCarForm.title" required :disabled="props.maintenanceMode" />
                  </label>
                  <label class="field">
                    <span>付款确认模式</span>
                    <select v-model="editCarForm.trustModeOverride" :disabled="props.maintenanceMode">
                      <option value="">跟随系统默认</option>
                      <option value="trust">自助确认（免审核）</option>
                      <option value="review">先报后审（需审核）</option>
                    </select>
                  </label>
                </div>
              </div>
              <div class="form-section">
                <h4 class="form-section-title">席位与默认价格</h4>
                <div class="form-grid">
                  <label class="field">
                    <span>总席位数</span>
                    <input
                      v-model.number="editCarForm.totalCapacity"
                      type="number"
                      min="1"
                      :disabled="props.maintenanceMode"
                    />
                  </label>
                  <label class="field">
                    <span>自留席位</span>
                    <input
                      v-model.number="editCarForm.reservedOwnerSeats"
                      type="number"
                      min="0"
                      :disabled="props.maintenanceMode"
                    />
                  </label>
                  <label class="field">
                    <span>预留席位</span>
                    <input
                      v-model.number="editCarForm.reservedPendingSeats"
                      type="number"
                      min="0"
                      :disabled="props.maintenanceMode"
                    />
                  </label>
                  <label class="field">
                    <span>停用席位</span>
                    <input
                      v-model.number="editCarForm.disabledSeats"
                      type="number"
                      min="0"
                      :disabled="props.maintenanceMode"
                    />
                  </label>
                  <label class="field">
                    <span>默认成员单价</span>
                    <input
                      v-model="editCarForm.defaultAmountInput"
                      type="text"
                      inputmode="decimal"
                      required
                      :disabled="props.maintenanceMode"
                    />
                  </label>
                  <label class="field">
                    <span>默认币种</span>
                    <select v-model="editCarForm.currencyCode" :disabled="props.maintenanceMode">
                      <option
                        v-for="c in currencyOptionsWithFallback(editCarForm.currencyCode)"
                        :key="c.code"
                        :value="c.code"
                      >
                        {{ c.symbol }} {{ c.code }} · {{ c.name }}
                      </option>
                    </select>
                  </label>
                </div>
              </div>
              <div class="form-section">
                <h4 class="form-section-title">备注信息</h4>
                <label class="field">
                  <span>备注</span>
                  <input v-model="editCarForm.notes" :disabled="props.maintenanceMode" />
                </label>
              </div>
              <div class="actions-row">
                <button class="button button-small" type="submit" :disabled="saving || props.maintenanceMode">
                  {{ saving ? "保存中..." : "保存修改" }}
                </button>
                <button
                  class="button button-small button-ghost"
                  type="button"
                  @click="editingCarId = null"
                >
                  取消
                </button>
              </div>
            </form>
          </template>
        </div>
      </section>

      <!-- 成员上车与关系管理 -->
      <section class="card stack">
        <h2 class="card-title">成员上车</h2>
        <form class="stack" @submit.prevent="handleJoinMember">
          <div class="form-section">
            <h3 class="form-section-title">成员与账号</h3>
            <div class="form-grid">
              <label class="field">
                <span>选择合租车</span>
                <select v-model="joinForm.carId" required :disabled="props.maintenanceMode">
                  <option value="">请选择合租车</option>
                  <option v-for="c in cars" :key="c.id" :value="c.id">
                    {{ c.title }}（空闲 {{ c.seats.availableSeats }} 席）
                  </option>
                </select>
              </label>
              <label class="field">
                <span>选择成员</span>
                <select v-model="joinForm.memberId" required :disabled="props.maintenanceMode">
                  <option value="">请选择成员</option>
                  <option
                    v-for="m in members.filter((x) => !x.isArchived)"
                    :key="m.id"
                    :value="m.id"
                  >
                    {{ m.displayName }}
                  </option>
                </select>
              </label>
              <label class="field">
                <span>成员平台账号</span>
                <input
                  v-model="joinForm.platformAccount"
                  placeholder="例如 member@gmail.com（选填）"
                  :disabled="props.maintenanceMode"
                />
              </label>
              <label class="field">
                <span>备注</span>
                <input
                  v-model="joinForm.privateNote"
                  placeholder="例如 车友来源或收款备注（选填）"
                  :disabled="props.maintenanceMode"
                />
              </label>
            </div>
          </div>

          <div class="form-section">
            <h3 class="form-section-title">收费与周期</h3>
            <div class="form-grid">
              <label class="field">
                <span>上车日期</span>
                <input
                  v-model="joinForm.startDate"
                  type="date"
                  required
                  :disabled="props.maintenanceMode"
                />
              </label>
              <label class="field">
                <span>首期收费方式</span>
                <select v-model="joinForm.joinChargeMode" :disabled="props.maintenanceMode">
                  <option value="next_cycle">下期开始计费</option>
                  <option value="full_current">本期全额计费</option>
                  <option value="custom">自定义首期金额</option>
                </select>
              </label>
              <label v-if="joinForm.joinChargeMode === 'custom'" class="field">
                <span>自定义首期金额</span>
                <input
                  v-model="joinForm.joinCustomAmountInput"
                  type="text"
                  inputmode="decimal"
                  required
                  placeholder="例如 10 或 12.5"
                  :disabled="props.maintenanceMode"
                />
              </label>
              <label class="field">
                <span>周期单位</span>
                <select v-model="joinForm.cycleUnit" :disabled="props.maintenanceMode">
                  <option value="day">天</option>
                  <option value="week">周</option>
                  <option value="month">月</option>
                  <option value="quarter">季</option>
                  <option value="year">年</option>
                </select>
              </label>
              <label class="field">
                <span>续费间隔（每 {{ joinForm.cycleInterval }} {{ formatCycleUnit(joinForm.cycleUnit) }}）</span>
                <input
                  v-model.number="joinForm.cycleInterval"
                  type="number"
                  min="1"
                  max="120"
                  :disabled="props.maintenanceMode"
                />
              </label>
              <div class="field">
                <span>预计下次账单日</span>
                <div class="field-static">{{ joinNextBillPreview }}</div>
              </div>
            </div>
          </div>

          <div class="actions-row">
            <button class="button" type="submit" :disabled="saving || props.maintenanceMode">
              确认上车
            </button>
          </div>
        </form>

        <div class="divider" />
        <div class="card-header">
          <h3 class="card-title">车上成员 ({{ visibleMemberships.length }})</h3>
          <button
            v-if="endedMembershipsCount > 0"
            class="button button-small button-ghost"
            type="button"
            @click="showEndedMemberships = !showEndedMemberships"
          >
            {{
              showEndedMemberships
                ? `隐藏已下车 (${endedMembershipsCount})`
                : `显示已下车 (${endedMembershipsCount})`
            }}
          </button>
        </div>

        <div v-if="visibleMemberships.length === 0" class="muted">暂无车上成员。</div>
        <div v-else class="stack">
          <div
            v-for="ms in visibleMemberships"
            :key="ms.id"
            class="list-item"
            :class="{ inactive: ms.status === 'ended' }"
          >
            <div class="stack" style="gap: 0.2rem; flex: 1">
              <div class="row-gap" style="flex-wrap: wrap">
                <strong>{{ ms.carTitle }} · {{ ms.memberDisplayName }}</strong>
                <span :class="statusBadgeClass(ms.status)">{{ formatStatusLabel(ms.status) }}</span>
              </div>
              <div class="muted small">
                每期应付：{{
                  formatMinorMoney(
                    ms.effectiveAmountMinor,
                    ms.effectiveCurrencyCode,
                    refData?.currencies ?? [],
                    { showCode: true },
                  )
                }}
                · 下次账单日：{{ ms.schedule?.nextStartDate ?? "-" }}
                <template v-if="ms.platformAccount"> · 账号：{{ ms.platformAccount }}</template>
                <template v-if="ms.privateNote"> · 备注：{{ ms.privateNote }}</template>
              </div>
            </div>
            <div v-if="ms.status !== 'ended'" class="row-gap">
              <input
                v-model="leaveDates[ms.id]"
                type="date"
                title="下车生效日期"
                style="width: auto"
                :disabled="props.maintenanceMode"
              />
              <button
                class="button button-small button-warn"
                type="button"
                :disabled="saving || props.maintenanceMode"
                @click="handleLeave(ms)"
              >
                下车
              </button>
            </div>
          </div>
        </div>
      </section>

      <!-- 成员库管理 -->
      <section class="card stack">
        <div class="card-header">
          <h2 class="card-title">成员管理 ({{ visibleMembers.length }})</h2>
          <button
            v-if="archivedMembersCount > 0"
            class="button button-small button-ghost"
            type="button"
            @click="showArchivedMembers = !showArchivedMembers"
          >
            {{
              showArchivedMembers
                ? `隐藏已归档 (${archivedMembersCount})`
                : `显示已归档 (${archivedMembersCount})`
            }}
          </button>
        </div>

        <form class="inline-form" @submit.prevent="handleCreateMember">
          <input
            v-model="memberForm.displayName"
            placeholder="成员名称"
            required
            :disabled="props.maintenanceMode"
          />
          <input
            v-model="memberForm.note"
            placeholder="备注（选填）"
            :disabled="props.maintenanceMode"
          />
          <button class="button" type="submit" :disabled="saving || props.maintenanceMode">
            新建成员
          </button>
        </form>

        <div v-if="visibleMembers.length === 0" class="muted">暂无成员记录。</div>
        <div v-else class="stack">
          <template v-for="m in visibleMembers" :key="m.id">
            <div class="list-item" :class="{ inactive: m.isArchived }">
              <div class="stack" style="gap: 0.2rem; flex: 1">
                <div class="row-gap" style="flex-wrap: wrap">
                  <strong>{{ m.displayName }}</strong>
                  <span :class="m.isArchived ? 'badge badge-muted' : 'badge badge-ok'">
                    {{ m.isArchived ? "已归档" : "正常" }}
                  </span>
                </div>
                <div class="muted small">
                  {{
                    m.tgIdentity
                      ? `已绑定 Telegram（ID：${m.tgIdentity.tgUserId}）`
                      : "未绑定 Telegram"
                  }}
                  <template v-if="m.note"> · 备注：{{ m.note }}</template>
                </div>
              </div>
              <div class="actions-row">
                <button
                  v-if="!m.isArchived"
                  class="button button-small button-ghost"
                  type="button"
                  :disabled="saving || props.maintenanceMode"
                  @click="editingMemberId === m.id ? (editingMemberId = null) : openEditMember(m)"
                >
                  {{ editingMemberId === m.id ? "收起编辑" : "编辑" }}
                </button>
                <template v-if="!m.tgIdentity && !m.isArchived">
                  <input
                    v-model="bindTgIds[m.id]"
                    placeholder="输入 Telegram 数字 ID"
                    style="width: 165px"
                    :disabled="props.maintenanceMode"
                  />
                  <button
                    class="button button-small button-ghost"
                    type="button"
                    :disabled="saving || props.maintenanceMode || !bindTgIds[m.id]"
                    @click="handleBindTg(m.id)"
                  >
                    绑定 TG
                  </button>
                </template>
                <button
                  v-else-if="m.tgIdentity"
                  class="button button-small button-ghost"
                  type="button"
                  :disabled="saving || props.maintenanceMode"
                  @click="handleUnbindTg(m.id)"
                >
                  解绑 TG
                </button>
                <button
                  class="button button-small button-ghost"
                  type="button"
                  :disabled="saving || props.maintenanceMode"
                  @click="handleArchiveMember(m)"
                >
                  {{ m.isArchived ? "恢复" : "归档" }}
                </button>
                <button
                  class="button button-small button-danger"
                  type="button"
                  :disabled="saving || props.maintenanceMode"
                  @click="handleDeleteMember(m)"
                >
                  删除
                </button>
              </div>
            </div>

            <form
              v-if="editingMemberId === m.id"
              class="edit-panel"
              @submit.prevent="handleSaveMemberEdit"
            >
              <strong>编辑成员：{{ m.displayName }}</strong>
              <div class="form-grid">
                <label class="field">
                  <span>成员名称</span>
                  <input
                    v-model="editMemberForm.displayName"
                    required
                    :disabled="props.maintenanceMode"
                  />
                </label>
                <label class="field">
                  <span>备注</span>
                  <input v-model="editMemberForm.note" :disabled="props.maintenanceMode" />
                </label>
              </div>
              <div class="actions-row">
                <button class="button button-small" type="submit" :disabled="saving || props.maintenanceMode">
                  保存修改
                </button>
                <button
                  class="button button-small button-ghost"
                  type="button"
                  @click="editingMemberId = null"
                >
                  取消
                </button>
              </div>
            </form>
          </template>
        </div>
      </section>
    </template>

    <!-- ================= 页签 2：我上的车（上别人的车） ================= -->
    <template v-else>
      <section class="card stack">
        <div class="card-header">
          <h2 class="card-title">登记我上的车</h2>
        </div>

        <form class="stack" @submit.prevent="handleCreateJoinedShare">
          <div class="form-section">
            <h3 class="form-section-title">基本信息</h3>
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
                    v-for="p in (refData?.platforms ?? []).filter((x) => x.isActive)"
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
                  @change="handleJoinedRegionChange"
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
                  v-model="joinedForm.planName"
                  placeholder="例如 4K 车位（选填）"
                  :disabled="props.maintenanceMode"
                />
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
            <h3 class="form-section-title">费用信息</h3>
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
                <span>币种</span>
                <select
                  v-model="joinedForm.currencyCode"
                  :disabled="props.maintenanceMode"
                  @change="joinedCurrencyManuallyPicked = true"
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
                <input
                  v-model="joinedForm.anchorDate"
                  type="date"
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
            </div>
          </div>

          <div class="form-section">
            <h3 class="form-section-title">备注信息</h3>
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
            <button class="button" type="submit" :disabled="saving || props.maintenanceMode">
              {{ saving ? "提交中..." : "添加拼车" }}
            </button>
          </div>
        </form>
      </section>

      <section class="card stack">
        <div class="card-header">
          <h2 class="card-title">我上的车 ({{ visibleJoinedShares.length }})</h2>
          <div class="row-gap">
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
            <button class="button button-small button-ghost" type="button" @click="loadAll">
              刷新
            </button>
          </div>
        </div>

        <div v-if="loading" class="muted">加载中...</div>
        <div v-else-if="visibleJoinedShares.length === 0" class="muted">暂无拼车记录。</div>
        <div v-else class="stack">
          <template v-for="sub in visibleJoinedShares" :key="sub.id">
            <article class="list-item" :class="{ inactive: sub.status === 'archived' }">
              <div class="stack" style="gap: 0.25rem; flex: 1">
                <div class="row-gap" style="flex-wrap: wrap">
                  <LocalIcon :name="sub.effectiveIconKey" />
                  <strong>{{ sub.name }}</strong>
                  <span v-if="sub.planName" class="badge badge-muted">{{ sub.planName }}</span>
                  <span class="badge badge-degraded">{{ formatBillingMode(sub.billingMode) }}</span>
                  <span :class="statusBadgeClass(sub.status)">{{ formatStatusLabel(sub.status) }}</span>
                </div>
                <div class="muted small">
                  车费：{{ sub.billingMode === "free" ? "免费" : formatMinorMoney(sub.amountMinor, sub.currencyCode, refData?.currencies ?? [], { showCode: true }) }}
                  <template v-if="sub.billingMode === 'recurring' && sub.schedule">
                    · 周期：每 {{ sub.schedule.cycleInterval }} {{ formatCycleUnit(sub.schedule.cycleUnit) }}
                    · 下次账单日：{{ sub.schedule.nextStartDate ?? "-" }}
                  </template>
                  <template v-else-if="sub.schedule">
                    · 账单日期：{{ sub.schedule.anchorDate }}
                  </template>
                  <template v-if="sub.accountIdentifier"> · 账号：{{ sub.accountIdentifier }}</template>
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
                  @click="editingJoinedId === sub.id ? (editingJoinedId = null) : openEditJoined(sub)"
                >
                  {{ editingJoinedId === sub.id ? "收起编辑" : "编辑" }}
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
                  <input
                    v-model="joinedResumeDates[sub.id]"
                    type="date"
                    title="恢复后账单日期"
                    style="width: auto"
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

            <form
              v-if="editingJoinedId === sub.id"
              class="edit-panel"
              @submit.prevent="handleSaveJoinedEdit"
            >
              <div class="row-between">
                <strong>编辑拼车：{{ sub.name }}</strong>
                <span v-if="sub.billCount > 0" class="muted small">
                  已有 {{ sub.billCount }} 笔历史账单，费用/周期调整将从生效日期起对未来生效
                </span>
              </div>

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
                        v-for="p in (refData?.platforms ?? []).filter((x) => x.isActive)"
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
                    <input v-model="editJoinedForm.planName" :disabled="props.maintenanceMode" />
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
                      :disabled="props.maintenanceMode || sub.billCount > 0"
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
                  <label v-if="sub.billCount === 0" class="field">
                    <span>账单日期</span>
                    <input
                      v-model="editJoinedForm.anchorDate"
                      type="date"
                      required
                      :disabled="props.maintenanceMode"
                    />
                  </label>
                  <label v-else class="field">
                    <span>调价改期生效日期</span>
                    <input
                      v-model="editJoinedForm.effectiveFrom"
                      type="date"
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
          </template>
        </div>
      </section>
    </template>
  </div>
</template>
