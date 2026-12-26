<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from "vue";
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
  PaymentAccountItem,
  ReferenceDataBundle,
  SubscriptionItem,
  TelegramDiscoveryItem,
  TelegramMemberLookupResult,
} from "../../shared/api";
import {
  formatMinorToInputString,
  parseDisplayAmountToMinor,
} from "../../shared/money";
import { ApiClientError, getReferenceData } from "../api/client";
import {
  archiveSubscriptionApi,
  bindTgToMemberApi,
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
  updateMembershipApi,
  updateSubscriptionApi,
} from "../api/s02";
import { listAccountsApi } from "../api/s03";
import { listTelegramDiscoveriesApi, lookupTelegramMemberApi } from "../api/s04";
import DateInput from "../components/DateInput.vue";
import FloatingNotice from "../components/FloatingNotice.vue";
import LocalIcon from "../components/LocalIcon.vue";

const props = defineProps<{
  maintenanceMode: boolean;
}>();

interface InitialMemberDraft {
  key: string;
  memberMode: "existing" | "new";
  memberId: string;
  newMemberName: string;
  platformAccount: string;
  startDate: string;
  joinChargeMode: "next_cycle" | "full_current" | "custom";
  joinCustomAmountInput: string;
  privateNote: string;
}

const activeTab = ref<"host" | "participant" | "directory">("host");
const loading = ref(false);
const saving = ref(false);
const errorMessage = ref<string | null>(null);
const notice = ref<string | null>(null);

const cars = ref<CarItem[]>([]);
const subscriptions = ref<SubscriptionItem[]>([]);
const members = ref<MemberItem[]>([]);
const memberships = ref<MembershipItem[]>([]);
const tgDiscoveries = ref<TelegramDiscoveryItem[]>([]);
const accounts = ref<PaymentAccountItem[]>([]);
const refData = ref<ReferenceDataBundle | null>(null);

const showArchivedMembers = ref(false);
const showArchivedJoined = ref(false);
const showCreateCarModal = ref(false);
const showCreateJoinedModal = ref(false);
const showCreateMemberModal = ref(false);

const todayStr = new Intl.DateTimeFormat("en-CA", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
}).format(new Date());
const leavingMembership = ref<MembershipItem | null>(null);
const leaveModalDate = ref(todayStr);
const joinedResumeDates = reactive<Record<string, string>>({});

// --- 1. 我开的车（一步建车 + 上车）---
const carForm = reactive({
  subscriptionId: "",
  title: "",
  totalCapacity: 6,
  memberCapacity: 5,
  defaultAmountInput: "15",
  currencyCode: "CNY",
  defaultCycleUnit: "month" as CycleUnit,
  defaultCycleInterval: 1,
  defaultAnchorDate: todayStr,
  trustModeOverride: "" as "" | "trust" | "review",
  notes: "",
});
const initialMembers = ref<InitialMemberDraft[]>([]);

function handleCreateTotalCapacityChange(): void {
  if (Number.isInteger(carForm.totalCapacity) && carForm.totalCapacity >= 1 && carForm.memberCapacity > carForm.totalCapacity) {
    carForm.memberCapacity = carForm.totalCapacity;
  }
}

function createInitialMemberDraft(): InitialMemberDraft {
  const hasExisting = members.value.some((m) => !m.isArchived);
  return {
    key: `row_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    memberMode: hasExisting ? "existing" : "new",
    memberId: "",
    newMemberName: "",
    platformAccount: "",
    startDate: todayStr,
    joinChargeMode: "next_cycle",
    joinCustomAmountInput: "",
    privateNote: "",
  };
}

function addInitialMemberRow(): void {
  if (initialMembers.value.length >= carForm.memberCapacity) {
    errorMessage.value = `车友席位为 ${carForm.memberCapacity}，不能超过可用车友席位。`;
    return;
  }
  initialMembers.value.push(createInitialMemberDraft());
}

function removeInitialMemberRow(index: number): void {
  initialMembers.value.splice(index, 1);
}

interface EditMemberDraft {
  id: string;
  version: number;
  memberId: string;
  memberDisplayName: string;
  platformAccount: string;
  origPlatformAccount: string;
  privateNote: string;
  origPrivateNote: string;
  priceOverrideInput: string;
  origPriceOverrideInput: string;
  cycleUnit: CycleUnit;
  origCycleUnit: CycleUnit;
  cycleInterval: number;
  origCycleInterval: number;
  nextBillDate: string;
  origNextBillDate: string;
  hasSchedule: boolean;
}

// 编辑合租车
const editingCarId = ref<string | null>(null);
const editCarForm = reactive({
  version: 1,
  title: "",
  totalCapacity: 6,
  memberCapacity: 5,
  defaultAmountInput: "0",
  currencyCode: "CNY",
  defaultCycleUnit: "month" as CycleUnit,
  defaultCycleInterval: 1,
  defaultAnchorDate: todayStr,
  trustModeOverride: "" as "" | "trust" | "review",
  notes: "",
});
const editCarMembers = ref<EditMemberDraft[]>([]);
const editCarNewMembers = ref<InitialMemberDraft[]>([]);

function addEditCarMemberRow(): void {
  const totalCount = editCarMembers.value.length + editCarNewMembers.value.length;
  if (totalCount >= editCarForm.memberCapacity) {
    errorMessage.value = `车友席位为 ${editCarForm.memberCapacity}，不能超过可用车友席位。`;
    return;
  }
  editCarNewMembers.value.push(createInitialMemberDraft());
}

function removeEditCarMemberRow(index: number): void {
  editCarNewMembers.value.splice(index, 1);
}

function handleEditTotalCapacityChange(): void {
  if (
    Number.isInteger(editCarForm.totalCapacity) &&
    editCarForm.totalCapacity >= 1 &&
    editCarForm.memberCapacity > editCarForm.totalCapacity
  ) {
    editCarForm.memberCapacity = editCarForm.totalCapacity;
  }
}

// 车卡内联 "+ 成员上车"
const addingMemberCarId = ref<string | null>(null);
const carJoinForm = reactive({
  memberMode: "existing" as "existing" | "new",
  memberId: "",
  newMemberName: "",
  platformAccount: "",
  privateNote: "",
  startDate: todayStr,
  joinChargeMode: "next_cycle" as "next_cycle" | "full_current" | "custom",
  joinCustomAmountInput: "",
  cycleUnit: "month" as CycleUnit,
  cycleInterval: 1,
});

// 成员通讯录（独立页签 + 弹窗新建/编辑）
const memberForm = reactive({
  displayName: "",
  tgUserId: "",
  note: "",
});
const createTgLookingUp = ref(false);
const createTgLookup = ref<TelegramMemberLookupResult | null>(null);
const createTgLookupError = ref<string | null>(null);

const editingMemberId = ref<string | null>(null);
const editMemberForm = reactive({
  version: 1,
  displayName: "",
  tgUserId: "",
  originalTgUserId: "",
  note: "",
});
const editTgLookingUp = ref(false);
const editTgLookup = ref<TelegramMemberLookupResult | null>(null);
const editTgLookupError = ref<string | null>(null);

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

const activeCurrencies = computed<CurrencyItem[]>(() =>
  (refData.value?.currencies ?? []).filter((x) => x.isActive),
);

function currencyOptionsWithFallback(code: string): CurrencyItem[] {
  const active = activeCurrencies.value;
  if (active.some((c) => c.code === code)) return active;
  const matched = (refData.value?.currencies ?? []).find((c) => c.code === code);
  return matched ? [...active, matched] : active;
}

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

const expandedCarIds = ref<Record<string, boolean>>({});

function toggleCarMembers(carId: string): void {
  expandedCarIds.value = {
    ...expandedCarIds.value,
    [carId]: !expandedCarIds.value[carId],
  };
}

const sortedCars = computed(() =>
  [...cars.value].sort((a, b) => {
    const da = a.defaultNextBillDate ?? "";
    const db = b.defaultNextBillDate ?? "";
    if (da && db && da !== db) return da.localeCompare(db);
    if (da && !db) return -1;
    if (!da && db) return 1;
    return a.title.localeCompare(b.title, "zh-CN");
  }),
);

const activeMembers = computed(() =>
  members.value
    .filter((x) => !x.isArchived)
    .sort((a, b) => a.displayName.localeCompare(b.displayName, "zh-CN")),
);
const unboundTgDiscoveries = computed(() =>
  tgDiscoveries.value.filter((d) => !d.boundMemberId),
);
const hasSelectableMembers = computed(
  () => activeMembers.value.length > 0 || unboundTgDiscoveries.value.length > 0,
);

const archivedMembersCount = computed(
  () => members.value.filter((m) => m.isArchived).length,
);

const visibleMembers = computed(() => {
  const list = showArchivedMembers.value ? members.value : activeMembers.value;
  return [...list].sort((a, b) => {
    if (a.isArchived !== b.isArchived) return a.isArchived ? 1 : -1;
    return a.displayName.localeCompare(b.displayName, "zh-CN");
  });
});

const joinedShares = computed(() =>
  subscriptions.value.filter((s) => s.businessType === "shared_participant"),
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

const editingCar = computed(
  () => cars.value.find((c) => c.id === editingCarId.value) ?? null,
);

const addingMemberCar = computed(
  () => cars.value.find((c) => c.id === addingMemberCarId.value) ?? null,
);

const editingMember = computed(
  () => members.value.find((m) => m.id === editingMemberId.value) ?? null,
);

const editingJoinedSub = computed(
  () => joinedShares.value.find((s) => s.id === editingJoinedId.value) ?? null,
);

const carCreateNextPreview = computed(() => {
  if (!isValidIsoDate(carForm.defaultAnchorDate)) return "-";
  const interval =
    Number.isInteger(carForm.defaultCycleInterval) && carForm.defaultCycleInterval >= 1
      ? Math.min(carForm.defaultCycleInterval, 120)
      : 1;
  return computeInitialScheduleIndex({
    anchorDate: carForm.defaultAnchorDate,
    unit: carForm.defaultCycleUnit,
    interval,
    referenceToday: todayStr,
    advancePastPeriods: true,
  }).nextStartDate;
});

const carEditNextPreview = computed(() => {
  if (!isValidIsoDate(editCarForm.defaultAnchorDate)) return "-";
  const interval =
    Number.isInteger(editCarForm.defaultCycleInterval) && editCarForm.defaultCycleInterval >= 1
      ? Math.min(editCarForm.defaultCycleInterval, 120)
      : 1;
  return computeInitialScheduleIndex({
    anchorDate: editCarForm.defaultAnchorDate,
    unit: editCarForm.defaultCycleUnit,
    interval,
    referenceToday: todayStr,
    advancePastPeriods: true,
  }).nextStartDate;
});

function membershipsForCar(carId: string): MembershipItem[] {
  const statusOrder = (m: MembershipItem): number =>
    m.status === "active" ? 0 : m.status === "paused" ? 1 : 2;
  return memberships.value
    .filter((m) => m.carId === carId && m.status !== "ended")
    .sort((a, b) => {
      const sa = statusOrder(a);
      const sb = statusOrder(b);
      if (sa !== sb) return sa - sb;
      const da = a.schedule?.nextStartDate ?? "";
      const db = b.schedule?.nextStartDate ?? "";
      if (da && db && da !== db) return da.localeCompare(db);
      if (da && !db) return -1;
      if (!da && db) return 1;
      return (
        a.startDate.localeCompare(b.startDate) ||
        a.memberDisplayName.localeCompare(b.memberDisplayName, "zh-CN")
      );
    });
}

const carJoinNextBillPreview = computed(() => {
  const car = addingMemberCar.value;
  if (car?.defaultAnchorDate && isValidIsoDate(car.defaultAnchorDate)) {
    const interval =
      Number.isInteger(carJoinForm.cycleInterval) && carJoinForm.cycleInterval >= 1
        ? Math.min(carJoinForm.cycleInterval, 120)
        : 1;
    const aligned = computeInitialScheduleIndex({
      anchorDate: car.defaultAnchorDate,
      unit: carJoinForm.cycleUnit,
      interval,
      referenceToday: todayStr,
      advancePastPeriods: true,
    });
    if (carJoinForm.joinChargeMode === "next_cycle") {
      return aligned.nextStartDate;
    }
    return `${carJoinForm.startDate}（后续对齐 ${aligned.nextStartDate}）`;
  }
  if (!isValidIsoDate(carJoinForm.startDate)) return "-";
  if (carJoinForm.joinChargeMode !== "next_cycle") {
    return carJoinForm.startDate;
  }
  const interval =
    Number.isInteger(carJoinForm.cycleInterval) && carJoinForm.cycleInterval >= 1
      ? Math.min(carJoinForm.cycleInterval, 120)
      : 1;
  return computeOccurrenceStart(
    carJoinForm.startDate,
    carJoinForm.cycleUnit,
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
  if (matched && !carForm.title.trim()) {
    carForm.title = `${matched.name} 合租车`;
  }
}

async function loadAll(): Promise<void> {
  loading.value = true;
  try {
    const [c, s, m, ms, r, accts, disc] = await Promise.all([
      listCarsApi(),
      listSubscriptionsApi(),
      listMembersApi(),
      listMembershipsApi(),
      getReferenceData(),
      listAccountsApi(),
      listTelegramDiscoveriesApi().catch(() => [] as TelegramDiscoveryItem[]),
    ]);
    cars.value = c;
    subscriptions.value = s;
    members.value = m;
    memberships.value = ms;
    refData.value = r;
    accounts.value = accts;
    tgDiscoveries.value = disc;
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

async function resolveMemberId(
  mode: "existing" | "new",
  existingMemberId: string,
  newName: string,
  commandKey?: string,
): Promise<string> {
  if (mode === "existing") {
    if (existingMemberId.startsWith("tg:")) {
      const discId = existingMemberId.slice(3);
      const disc = tgDiscoveries.value.find((d) => d.id === discId);
      if (!disc) {
        throw new Error("未找到选中的 Telegram 登记成员，请刷新重试。");
      }
      if (disc.boundMemberId) {
        return disc.boundMemberId;
      }
      const displayName =
        disc.tgDisplayName.trim() ||
        (disc.tgUsername ? `@${disc.tgUsername}` : `TG用户_${disc.tgUserId.slice(-4)}`);
      const created = await createMemberApi({ displayName, note: "", tgUserId: disc.tgUserId, commandKey });
      return created.id;
    }
    return existingMemberId;
  }
  const cleanName = newName.trim();
  const matched = activeMembers.value.find(
    (m) => m.displayName.trim().toLowerCase() === cleanName.toLowerCase(),
  );
  if (matched) {
    return matched.id;
  }
  const created = await createMemberApi({ displayName: cleanName, note: "", commandKey });
  return created.id;
}

// --- 1. 一步新建合租车 + 合租成员 ---
async function handleCreateCar(): Promise<void> {
  errorMessage.value = null;
  notice.value = null;

  if (!Number.isInteger(carForm.totalCapacity) || carForm.totalCapacity < 1 || carForm.totalCapacity > 500) {
    errorMessage.value = "总车位须为 1–500 的整数。";
    return;
  }
  if (
    !Number.isInteger(carForm.memberCapacity) ||
    carForm.memberCapacity < 1 ||
    carForm.memberCapacity > carForm.totalCapacity
  ) {
    errorMessage.value = `车友席位须为 1 至总车位（${carForm.totalCapacity}）之间的整数。`;
    return;
  }
  if (initialMembers.value.length > carForm.memberCapacity) {
    errorMessage.value = `合租成员人数 (${initialMembers.value.length}) 不能超过车友席位 (${carForm.memberCapacity})。`;
    return;
  }

  const parsedPrice = parseDisplayAmountToMinor(
    carForm.defaultAmountInput,
    getMinorUnits(carForm.currencyCode),
  );
  if (!parsedPrice.ok) {
    errorMessage.value = parsedPrice.message;
    return;
  }

  const carMinorUnits = getMinorUnits(carForm.currencyCode);
  const parsedCustomAmounts: (number | null)[] = [];
  const seenKeys = new Set<string>();
  for (const row of initialMembers.value) {
    const label =
      row.memberMode === "existing"
        ? row.memberId
        : row.newMemberName.trim().toLowerCase();
    if (!label) {
      errorMessage.value = "请为每位合租成员选择已有成员或填写新成员名称。";
      return;
    }
    const dedupKey = `${row.memberMode}:${label}`;
    if (seenKeys.has(dedupKey)) {
      errorMessage.value = "合租成员列表中存在重复成员，请检查。";
      return;
    }
    seenKeys.add(dedupKey);

    if (row.joinChargeMode === "custom") {
      const p = parseDisplayAmountToMinor(row.joinCustomAmountInput, carMinorUnits);
      if (!p.ok) {
        errorMessage.value = p.message;
        return;
      }
      parsedCustomAmounts.push(p.minor);
    } else {
      parsedCustomAmounts.push(null);
    }
  }

  let createdCarId: string | null = null;
  let joinedCount = 0;
  saving.value = true;
  try {
    const createdCar = await createCarApi({
      subscriptionId: carForm.subscriptionId,
      title: carForm.title,
      totalCapacity: carForm.totalCapacity,
      reservedOwnerSeats: carForm.totalCapacity - carForm.memberCapacity,
      reservedPendingSeats: 0,
      disabledSeats: 0,
      defaultAmountMinor: parsedPrice.minor,
      currencyCode: carForm.currencyCode,
      defaultCycleUnit: carForm.defaultCycleUnit,
      defaultCycleInterval: carForm.defaultCycleInterval,
      defaultAnchorDate: carForm.defaultAnchorDate || null,
      trustModeOverride: carForm.trustModeOverride || null,
      notes: carForm.notes,
    });

    createdCarId = createdCar.carId;
    let currentCarVersion = 1;
    for (let i = 0; i < initialMembers.value.length; i += 1) {
      const row = initialMembers.value[i];
      if (!row) continue;
      const memberId = await resolveMemberId(
        row.memberMode,
        row.memberId,
        row.newMemberName,
        row.key,
      );
      await joinCarMemberApi(createdCar.carId, {
        memberId,
        platformAccount: row.platformAccount,
        privateNote: row.privateNote,
        startDate: row.startDate,
        joinChargeMode: row.joinChargeMode,
        joinCustomAmountMinor: parsedCustomAmounts[i] ?? null,
        cycleUnit: carForm.defaultCycleUnit,
        cycleInterval: carForm.defaultCycleInterval,
        priceConfirmed: true,
        expectedCarVersion: currentCarVersion,
      });
      currentCarVersion += 1;
      joinedCount += 1;
    }

    carForm.title = "";
    carForm.subscriptionId = "";
    carForm.totalCapacity = 6;
    carForm.memberCapacity = 5;
    carForm.currencyCode = "CNY";
    carForm.defaultCycleUnit = "month";
    carForm.defaultCycleInterval = 1;
    carForm.defaultAnchorDate = todayStr;
    carForm.trustModeOverride = "";
    carForm.notes = "";
    initialMembers.value = [];
    showCreateCarModal.value = false;
    notice.value =
      joinedCount > 0
        ? `合租车已创建，并完成 ${joinedCount} 位合租成员登记。`
        : "合租车已创建。";
    await loadAll();
  } catch (err) {
    const message = err instanceof ApiClientError ? err.message : "创建合租车失败。";
    await loadAll();
    const existing = cars.value.find(car => car.id === createdCarId || car.subscriptionId === carForm.subscriptionId);
    if (existing) {
      showCreateCarModal.value = false;
      initialMembers.value = [];
      openEditCar(existing);
      errorMessage.value = `合租车已保存，已完成 ${joinedCount} 位车友登记。请在此继续完善剩余成员。详情：${message}`;
    } else {
      errorMessage.value = message;
    }
  } finally {
    saving.value = false;
  }
}

function openEditCar(car: CarItem): void {
  errorMessage.value = null;
  notice.value = null;
  addingMemberCarId.value = null;
  editingCarId.value = car.id;
  editCarForm.version = car.version;
  editCarForm.title = car.title;
  editCarForm.totalCapacity = Math.max(1, car.seats.totalCapacity);
  editCarForm.memberCapacity = Math.min(
    editCarForm.totalCapacity,
    Math.max(1, car.seats.externalTotalCapacity),
  );
  editCarForm.currencyCode = car.currencyCode;
  editCarForm.defaultAmountInput = formatMinorToInputString(
    car.defaultAmountMinor,
    getMinorUnits(car.currencyCode),
  );
  editCarForm.defaultCycleUnit = car.defaultCycleUnit;
  editCarForm.defaultCycleInterval = car.defaultCycleInterval;
  editCarForm.defaultAnchorDate = car.defaultAnchorDate ?? todayStr;
  editCarForm.trustModeOverride = car.trustModeOverride ?? "";
  editCarForm.notes = car.notes;

  const activeMs = memberships.value.filter(
    (m) => m.carId === car.id && m.status !== "ended",
  );
  editCarMembers.value = activeMs.map((m) => {
    const priceStr =
      m.priceMinorOverride !== null
        ? formatMinorToInputString(
            m.priceMinorOverride,
            getMinorUnits(m.currencyOverride ?? car.currencyCode),
          )
        : "";
    const unit = (m.schedule?.cycleUnit ?? car.defaultCycleUnit) as CycleUnit;
    const interval = m.schedule?.cycleInterval ?? car.defaultCycleInterval;
    const nextDate = m.schedule?.nextStartDate ?? m.schedule?.anchorDate ?? car.defaultAnchorDate ?? todayStr;
    return {
      id: m.id,
      version: m.version,
      memberId: m.memberId,
      memberDisplayName: m.memberDisplayName,
      platformAccount: m.platformAccount,
      origPlatformAccount: m.platformAccount,
      privateNote: m.privateNote,
      origPrivateNote: m.privateNote,
      priceOverrideInput: priceStr,
      origPriceOverrideInput: priceStr,
      cycleUnit: unit,
      origCycleUnit: unit,
      cycleInterval: interval,
      origCycleInterval: interval,
      nextBillDate: nextDate,
      origNextBillDate: nextDate,
      hasSchedule: Boolean(m.schedule),
    };
  });
  editCarNewMembers.value = [];
}

async function handleSaveCarEdit(): Promise<void> {
  const id = editingCarId.value;
  if (!id) return;
  errorMessage.value = null;
  notice.value = null;
  if (
    !Number.isInteger(editCarForm.totalCapacity) ||
    editCarForm.totalCapacity < 1 ||
    editCarForm.totalCapacity > 500
  ) {
    errorMessage.value = "总车位须为 1–500 的整数。";
    return;
  }
  if (
    !Number.isInteger(editCarForm.memberCapacity) ||
    editCarForm.memberCapacity < 1 ||
    editCarForm.memberCapacity > editCarForm.totalCapacity
  ) {
    errorMessage.value = `车友席位须为 1 至总车位（${editCarForm.totalCapacity}）之间的整数。`;
    return;
  }
  const totalMemberCount = editCarMembers.value.length + editCarNewMembers.value.length;
  if (totalMemberCount > editCarForm.memberCapacity) {
    errorMessage.value = `合租成员人数 (${totalMemberCount}) 不能超过车友席位 (${editCarForm.memberCapacity})。`;
    return;
  }
  const carMinorUnits = getMinorUnits(editCarForm.currencyCode);
  const parsedPrice = parseDisplayAmountToMinor(
    editCarForm.defaultAmountInput,
    carMinorUnits,
  );
  if (!parsedPrice.ok) {
    errorMessage.value = parsedPrice.message;
    return;
  }

  // 校验在车成员改动
  const memberPayloads: Array<{
    id: string;
    payload: Parameters<typeof updateMembershipApi>[1];
  }> = [];
  for (const row of editCarMembers.value) {
    const trimmedPrice = row.priceOverrideInput.trim();
    let priceMinorOverride: number | null | undefined = undefined;
    if (trimmedPrice !== row.origPriceOverrideInput.trim()) {
      if (!trimmedPrice) {
        priceMinorOverride = null;
      } else {
        const parsed = parseDisplayAmountToMinor(trimmedPrice, carMinorUnits);
        if (!parsed.ok) {
          errorMessage.value = `成员「${row.memberDisplayName}」单独单价无效：${parsed.message}`;
          return;
        }
        priceMinorOverride = parsed.minor;
      }
    }

    const scheduleChanged =
      row.hasSchedule &&
      (row.cycleUnit !== row.origCycleUnit ||
        row.cycleInterval !== row.origCycleInterval ||
        row.nextBillDate !== row.origNextBillDate);
    if (scheduleChanged) {
      if (!Number.isInteger(row.cycleInterval) || row.cycleInterval < 1 || row.cycleInterval > 120) {
        errorMessage.value = `成员「${row.memberDisplayName}」收款间隔须为 1–120 的整数。`;
        return;
      }
      if (!isValidIsoDate(row.nextBillDate)) {
        errorMessage.value = `成员「${row.memberDisplayName}」下次账单日期格式须为 YYYY-MM-DD。`;
        return;
      }
    }

    const changed =
      row.platformAccount.trim() !== row.origPlatformAccount.trim() ||
      row.privateNote.trim() !== row.origPrivateNote.trim() ||
      priceMinorOverride !== undefined ||
      scheduleChanged;
    if (changed) {
      memberPayloads.push({
        id: row.id,
        payload: {
          expectedVersion: row.version,
          platformAccount: row.platformAccount.trim(),
          privateNote: row.privateNote.trim(),
          ...(priceMinorOverride !== undefined ? { priceMinorOverride } : {}),
          ...(scheduleChanged
            ? {
                cycleUnit: row.cycleUnit,
                cycleInterval: row.cycleInterval,
                anchorDate: row.nextBillDate,
              }
            : {}),
        },
      });
    }
  }

  // 校验新添加成员
  const seenKeys = new Set<string>(editCarMembers.value.map((m) => `id:${m.memberId}`));
  const parsedNewCustomAmounts: Array<number | null> = [];
  for (const row of editCarNewMembers.value) {
    const dedupKey =
      row.memberMode === "existing"
        ? `id:${row.memberId}`
        : `name:${row.newMemberName.trim().toLowerCase()}`;
    if (
      (row.memberMode === "existing" && !row.memberId) ||
      (row.memberMode === "new" && !row.newMemberName.trim())
    ) {
      errorMessage.value = "请为每位新增合租成员选择已有成员或填写新成员名称。";
      return;
    }
    if (seenKeys.has(dedupKey)) {
      errorMessage.value = "合租成员列表中存在重复成员，请检查。";
      return;
    }
    seenKeys.add(dedupKey);
    if (row.joinChargeMode === "custom") {
      const p = parseDisplayAmountToMinor(row.joinCustomAmountInput, carMinorUnits);
      if (!p.ok) {
        errorMessage.value = p.message;
        return;
      }
      parsedNewCustomAmounts.push(p.minor);
    } else {
      parsedNewCustomAmounts.push(null);
    }
  }

  saving.value = true;
  try {
    await updateCarApi(id, {
      expectedVersion: editCarForm.version,
      title: editCarForm.title,
      totalCapacity: editCarForm.totalCapacity,
      reservedOwnerSeats: editCarForm.totalCapacity - editCarForm.memberCapacity,
      reservedPendingSeats: 0,
      disabledSeats: 0,
      defaultAmountMinor: parsedPrice.minor,
      currencyCode: editCarForm.currencyCode,
      defaultCycleUnit: editCarForm.defaultCycleUnit,
      defaultCycleInterval: editCarForm.defaultCycleInterval,
      defaultAnchorDate: editCarForm.defaultAnchorDate || null,
      trustModeOverride: editCarForm.trustModeOverride || null,
      notes: editCarForm.notes,
    });

    for (const item of memberPayloads) {
      await updateMembershipApi(item.id, item.payload);
    }

    let currentCarVersion = editCarForm.version + 1;
    let joinedCount = 0;
    for (let i = 0; i < editCarNewMembers.value.length; i += 1) {
      const row = editCarNewMembers.value[i];
      if (!row) continue;
      const memberId = await resolveMemberId(
        row.memberMode,
        row.memberId,
        row.newMemberName,
      );
      await joinCarMemberApi(id, {
        memberId,
        platformAccount: row.platformAccount,
        privateNote: row.privateNote,
        startDate: row.startDate,
        joinChargeMode: row.joinChargeMode,
        joinCustomAmountMinor: parsedNewCustomAmounts[i] ?? null,
        cycleUnit: editCarForm.defaultCycleUnit,
        cycleInterval: editCarForm.defaultCycleInterval,
        priceConfirmed: true,
        expectedCarVersion: currentCarVersion,
      });
      currentCarVersion += 1;
      joinedCount += 1;
    }

    const parts: string[] = [`已保存合租车「${editCarForm.title}」`];
    if (memberPayloads.length > 0) parts.push(`更新 ${memberPayloads.length} 位成员`);
    if (joinedCount > 0) parts.push(`新增 ${joinedCount} 位成员`);
    notice.value = `${parts.join("，")}。`;
    editingCarId.value = null;
    editCarMembers.value = [];
    editCarNewMembers.value = [];
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "保存合租车失败。";
    await loadAll();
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
    if (addingMemberCarId.value === car.id) addingMemberCarId.value = null;
    notice.value = `已删除合租车「${car.title}」。`;
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "删除合租车失败。";
  } finally {
    saving.value = false;
  }
}

// --- 车卡内联 "+ 成员上车" ---
function openCarJoin(car: CarItem): void {
  errorMessage.value = null;
  notice.value = null;
  editingCarId.value = null;
  addingMemberCarId.value = car.id;
  carJoinForm.memberMode = hasSelectableMembers.value ? "existing" : "new";
  carJoinForm.memberId = "";
  carJoinForm.newMemberName = "";
  carJoinForm.platformAccount = "";
  carJoinForm.privateNote = "";
  carJoinForm.startDate = todayStr;
  carJoinForm.joinChargeMode = "next_cycle";
  carJoinForm.joinCustomAmountInput = "";
  carJoinForm.cycleUnit = car.defaultCycleUnit;
  carJoinForm.cycleInterval = car.defaultCycleInterval;
}

async function handleCarJoinSubmit(car: CarItem): Promise<void> {
  errorMessage.value = null;
  notice.value = null;

  if (carJoinForm.memberMode === "existing" && !carJoinForm.memberId) {
    errorMessage.value = "请选择成员或切换为直接输入新成员。";
    return;
  }
  if (carJoinForm.memberMode === "new" && !carJoinForm.newMemberName.trim()) {
    errorMessage.value = "请输入新成员名称。";
    return;
  }

  let customMinor: number | null = null;
  if (carJoinForm.joinChargeMode === "custom") {
    const parsed = parseDisplayAmountToMinor(
      carJoinForm.joinCustomAmountInput,
      getMinorUnits(car.currencyCode),
    );
    if (!parsed.ok) {
      errorMessage.value = parsed.message;
      return;
    }
    customMinor = parsed.minor;
  }

  saving.value = true;
  try {
    const memberId = await resolveMemberId(
      carJoinForm.memberMode,
      carJoinForm.memberId,
      carJoinForm.newMemberName,
    );
    await joinCarMemberApi(car.id, {
      memberId,
      platformAccount: carJoinForm.platformAccount,
      privateNote: carJoinForm.privateNote,
      startDate: carJoinForm.startDate,
      joinChargeMode: carJoinForm.joinChargeMode,
      joinCustomAmountMinor: customMinor,
      cycleUnit: carJoinForm.cycleUnit,
      cycleInterval: carJoinForm.cycleInterval,
      priceConfirmed: true,
      expectedCarVersion: car.version,
    });
    addingMemberCarId.value = null;
    notice.value = `成员已加入「${car.title}」。`;
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "上车失败。";
  } finally {
    saving.value = false;
  }
}

function openLeaveModal(mship: MembershipItem): void {
  errorMessage.value = null;
  notice.value = null;
  leavingMembership.value = mship;
  leaveModalDate.value = mship.leaveEffectiveDate || todayStr;
}

async function handleConfirmLeave(): Promise<void> {
  const mship = leavingMembership.value;
  if (!mship) return;
  const effective = leaveModalDate.value.trim() || todayStr;
  if (!isValidIsoDate(effective)) {
    errorMessage.value = "下车生效日期格式须为 YYYY-MM-DD。";
    return;
  }
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    const res = await leaveCarMemberApi(
      mship.id,
      effective,
      mship.version,
    );
    leavingMembership.value = null;
    const baseMsg = res.immediate
      ? `成员「${mship.memberDisplayName}」已立即下车并释放席位`
      : `已为「${mship.memberDisplayName}」设置计划下车日期（${effective}）`;
    const extra: string[] = [];
    if (res.closedBillCount > 0) {
      extra.push(`已自动关闭 ${res.closedBillCount} 笔下期预出账单并停止逾期提醒`);
    }
    if (res.conflictBillCount > 0) {
      extra.push(`${res.conflictBillCount} 笔下期账单已有收款或待审申报，已屏蔽自动逾期提醒，请前往账单页核对`);
    }
    notice.value = extra.length > 0 ? `${baseMsg}；${extra.join("，")}。` : `${baseMsg}。`;
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "下车操作失败。";
  } finally {
    saving.value = false;
  }
}

// --- 成员通讯录 ---
function openCreateMemberModal(): void {
  errorMessage.value = null;
  notice.value = null;
  memberForm.displayName = "";
  memberForm.tgUserId = "";
  memberForm.note = "";
  createTgLookup.value = null;
  createTgLookupError.value = null;
  showCreateMemberModal.value = true;
}

function clearCreateTgLookup(): void {
  createTgLookup.value = null;
  createTgLookupError.value = null;
}

function clearEditTgLookup(): void {
  editTgLookup.value = null;
  editTgLookupError.value = null;
}

async function handleLookupMemberTg(mode: "create" | "edit"): Promise<void> {
  const tgUserId = (mode === "create" ? memberForm.tgUserId : editMemberForm.tgUserId).trim();
  const loadingRef = mode === "create" ? createTgLookingUp : editTgLookingUp;
  const resultRef = mode === "create" ? createTgLookup : editTgLookup;
  const errRef = mode === "create" ? createTgLookupError : editTgLookupError;

  resultRef.value = null;
  errRef.value = null;
  if (!tgUserId) {
    errRef.value = "请先输入纯数字 Telegram ID。";
    return;
  }

  loadingRef.value = true;
  try {
    const res = await lookupTelegramMemberApi({ tgUserId });
    resultRef.value = res;
    if (mode === "create" && !memberForm.displayName.trim() && res.tgDisplayName) {
      memberForm.displayName = res.tgDisplayName;
    }
  } catch (err) {
    errRef.value = err instanceof ApiClientError ? err.message : "核实 Telegram ID 失败。";
  } finally {
    loadingRef.value = false;
  }
}

async function handleCreateMember(): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    const tgId = memberForm.tgUserId.trim();
    const verified = createTgLookup.value?.tgUserId === tgId ? createTgLookup.value : null;
    await createMemberApi({
      displayName: memberForm.displayName.trim(),
      note: memberForm.note.trim(),
      tgUserId: tgId || undefined,
      tgDisplayName: verified?.tgDisplayName || undefined,
      tgUsername: verified?.tgUsername || undefined,
    });
    showCreateMemberModal.value = false;
    memberForm.displayName = "";
    memberForm.tgUserId = "";
    memberForm.note = "";
    createTgLookup.value = null;
    createTgLookupError.value = null;
    notice.value = tgId ? "成员已创建并绑定 Telegram。" : "成员已创建。";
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
  editMemberForm.tgUserId = m.tgIdentity?.tgUserId ?? "";
  editMemberForm.originalTgUserId = m.tgIdentity?.tgUserId ?? "";
  editMemberForm.note = m.note;
  editTgLookup.value = null;
  editTgLookupError.value = null;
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
      displayName: editMemberForm.displayName.trim(),
      note: editMemberForm.note.trim(),
    });
    const nextTg = editMemberForm.tgUserId.trim();
    const prevTg = editMemberForm.originalTgUserId.trim();
    const verified = editTgLookup.value?.tgUserId === nextTg ? editTgLookup.value : null;
    const hasVerifiedProfile = Boolean(verified && (verified.tgDisplayName || verified.tgUsername));
    if (nextTg !== prevTg) {
      if (nextTg) {
        if (prevTg) {
          await unbindTgFromMemberApi(id);
        }
        await bindTgToMemberApi(id, {
          tgUserId: nextTg,
          ...(verified?.tgDisplayName ? { tgDisplayName: verified.tgDisplayName } : {}),
          ...(verified?.tgUsername ? { tgUsername: verified.tgUsername } : {}),
        });
      } else if (prevTg) {
        await unbindTgFromMemberApi(id);
      }
    } else if (nextTg && hasVerifiedProfile) {
      await bindTgToMemberApi(id, {
        tgUserId: nextTg,
        ...(verified?.tgDisplayName ? { tgDisplayName: verified.tgDisplayName } : {}),
        ...(verified?.tgUsername ? { tgUsername: verified.tgUsername } : {}),
      });
    }
    notice.value = `已更新成员「${editMemberForm.displayName.trim()}」。`;
    editingMemberId.value = null;
    editTgLookup.value = null;
    editTgLookupError.value = null;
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

// --- 2. 我上的车（shared_participant，不含套餐名称）---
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
  if (!window.confirm(`确定彻底删除「${sub.name}」吗？\n删除后不可恢复；若仍有未作废账单，请先在「账单」页作废后再删，或改用「归档」。`)) {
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

function openCreateCarModal(): void {
  errorMessage.value = null;
  notice.value = null;
  showCreateCarModal.value = true;
}

function openCreateJoinedModal(): void {
  errorMessage.value = null;
  notice.value = null;
  showCreateJoinedModal.value = true;
}

function handleEscKey(e: KeyboardEvent): void {
  if (e.key !== "Escape") return;
  if (showCreateCarModal.value) showCreateCarModal.value = false;
  if (showCreateJoinedModal.value) showCreateJoinedModal.value = false;
  if (showCreateMemberModal.value) showCreateMemberModal.value = false;
  if (addingMemberCarId.value) addingMemberCarId.value = null;
  if (editingCarId.value) editingCarId.value = null;
  if (editingMemberId.value) editingMemberId.value = null;
  if (editingJoinedId.value) editingJoinedId.value = null;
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
      <button
        type="button"
        class="tab"
        :class="{ 'tab-active': activeTab === 'directory' }"
        @click="activeTab = 'directory'"
      >
        成员通讯录 ({{ activeMembers.length }})
      </button>
    </div>

    <!-- ================= 页签 1：我开的车（列表优先 + 弹窗建车） ================= -->
    <template v-if="activeTab === 'host'">
      <!-- 我开的车列表（含车内成员与内联上车） -->
      <section class="card stack">
        <div class="card-header">
          <h2 class="card-title">我开的车 ({{ cars.length }})</h2>
          <div class="row-gap">
            <button
              class="button button-small"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="openCreateCarModal"
            >
              + 新建合租车
            </button>
            <button class="button button-small button-ghost" type="button" @click="loadAll">
              刷新
            </button>
          </div>
        </div>
        <div v-if="loading" class="muted">加载中...</div>
        <div v-else-if="sortedCars.length === 0" class="muted">暂无合租车。</div>
        <div v-else class="stack">
          <div v-for="car in sortedCars" :key="car.id" class="car-card">
            <div class="row-between">
              <div class="stack" style="gap: 0.2rem; flex: 1">
                <div class="row-gap" style="flex-wrap: wrap">
                  <strong>{{ car.title }}</strong>
                  <span class="badge badge-ok">
                    {{ formatTrustModeLabel(car.effectiveTrustMode) }}
                  </span>
                  <span
                    v-if="car.seats.availableSeats > 0"
                    class="badge"
                    style="background: #fff7ed; color: #c2410c; border: 1px solid #fdba74; font-weight: 600"
                  >
                    空闲 {{ car.seats.availableSeats }} / {{ car.seats.externalTotalCapacity }} 席
                  </span>
                  <span v-else class="badge badge-muted">已满员</span>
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
                  · 收款周期：每 {{ car.defaultCycleInterval }} {{ formatCycleUnit(car.defaultCycleUnit) }}
                  <template v-if="car.defaultAnchorDate">
                    · 账单日期：{{ car.defaultAnchorDate }}（下次收款：{{ car.defaultNextBillDate ?? "-" }}）
                  </template>
                  · 总车位：{{ car.seats.totalCapacity }}
                  · 已上车：{{ car.seats.occupiedSeats }} / {{ car.seats.externalTotalCapacity }}
                  <template v-if="car.notes"> · 备注：{{ car.notes }}</template>
                </div>
              </div>
              <div class="actions-row">
                <button
                  class="button button-small button-ghost"
                  type="button"
                  @click="toggleCarMembers(car.id)"
                >
                  {{
                    expandedCarIds[car.id]
                      ? `收起成员 (${membershipsForCar(car.id).length})`
                      : `展开成员 (${membershipsForCar(car.id).length})`
                  }}
                </button>
                <button
                  class="button button-small"
                  type="button"
                  :disabled="saving || props.maintenanceMode || car.seats.availableSeats <= 0"
                  @click="openCarJoin(car)"
                >
                  + 成员上车
                </button>
                <button
                  class="button button-small button-ghost"
                  type="button"
                  :disabled="saving || props.maintenanceMode"
                  @click="openEditCar(car)"
                >
                  编辑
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
            </div>

            <!-- 车内成员列表（默认折叠，点击展开） -->
            <template v-if="expandedCarIds[car.id]">
              <div v-if="membershipsForCar(car.id).length > 0" class="nested-list">
                <div
                  v-for="ms in membershipsForCar(car.id)"
                  :key="ms.id"
                  class="list-item"
                  :class="{ inactive: ms.status === 'ended' }"
                >
                  <div class="stack" style="gap: 0.15rem; flex: 1">
                    <div class="row-gap" style="flex-wrap: wrap">
                      <strong>{{ ms.memberDisplayName }}</strong>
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
                      <template v-if="ms.schedule">
                        · 周期：每 {{ ms.schedule.cycleInterval }} {{ formatCycleUnit(ms.schedule.cycleUnit) }}
                        · 下次账单日：{{ ms.schedule.nextStartDate ?? "-" }}
                      </template>
                      <template v-if="ms.leaveEffectiveDate"> · 下车日：{{ ms.leaveEffectiveDate }}</template>
                      <template v-if="ms.platformAccount"> · 账号：{{ ms.platformAccount }}</template>
                      <template v-if="ms.privateNote"> · 备注：{{ ms.privateNote }}</template>
                    </div>
                  </div>
                  <div v-if="ms.status !== 'ended'" class="row-gap">
                    <button
                      class="button button-small button-warn"
                      type="button"
                      :disabled="saving || props.maintenanceMode"
                      @click="openLeaveModal(ms)"
                    >
                      下车
                    </button>
                  </div>
                </div>
              </div>
              <div v-else class="muted small">
                当前无在车成员，点击右侧「+ 成员上车」添加。
              </div>
            </template>
          </div>
        </div>
      </section>
    </template>

    <!-- ================= 页签 2：我上的车（列表优先 + 弹窗添加） ================= -->
    <template v-else-if="activeTab === 'participant'">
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

    <!-- ================= 页签 3：成员通讯录（列表优先 + 弹窗新建） ================= -->
    <template v-else>
      <section class="card stack">
        <div class="card-header">
          <h2 class="card-title">成员通讯录 ({{ visibleMembers.length }})</h2>
          <div class="row-gap">
            <button
              class="button button-small"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="openCreateMemberModal"
            >
              + 新建成员
            </button>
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
            <button class="button button-small button-ghost" type="button" @click="loadAll">
              刷新
            </button>
          </div>
        </div>

        <div v-if="loading" class="muted">加载中...</div>
        <div v-else-if="visibleMembers.length === 0" class="muted">暂无成员记录，点击右上角「+ 新建成员」添加。</div>
        <div v-else class="stack">
          <div
            v-for="m in visibleMembers"
            :key="m.id"
            class="list-item"
            :class="{ inactive: m.isArchived }"
          >
            <div class="stack" style="gap: 0.2rem; flex: 1; min-width: 0">
              <div class="row-gap" style="flex-wrap: wrap">
                <strong>{{ m.displayName }}</strong>
                <span :class="m.isArchived ? 'badge badge-muted' : 'badge badge-ok'">
                  {{ m.isArchived ? "已归档" : "正常" }}
                </span>
                <span v-if="m.tgIdentity" class="badge badge-muted">
                  TG: {{ m.tgIdentity.tgUserId }}
                </span>
              </div>
              <div class="muted small">
                {{ m.tgIdentity ? "已绑定 Telegram（支持群内一键确认付款）" : "未绑定 Telegram" }}
                <template v-if="m.note"> · 备注：{{ m.note }}</template>
              </div>
            </div>
            <div class="actions-row">
              <button
                v-if="!m.isArchived"
                class="button button-small button-ghost"
                type="button"
                :disabled="saving || props.maintenanceMode"
                @click="openEditMember(m)"
              >
                编辑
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
        </div>
      </section>
    </template>

    <!-- 弹窗 0A：新建合租车（含同步登记合租成员） -->
    <div
      v-if="showCreateCarModal"
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      @click.self="showCreateCarModal = false"
    >
      <div class="modal-dialog">
        <div class="modal-header">
          <h3 class="card-title">新建合租车</h3>
          <button
            class="floating-toast-close"
            type="button"
            aria-label="关闭新建合租车弹窗"
            @click="showCreateCarModal = false"
          >
            ✕
          </button>
        </div>

        <div v-if="availableHostSubscriptions.length === 0" class="modal-body">
          <p class="notice">暂无尚未建车的订阅，请先在「订阅」页创建一条订阅。</p>
          <div class="actions-row">
            <button
              class="button button-small button-ghost"
              type="button"
              @click="showCreateCarModal = false"
            >
              关闭
            </button>
          </div>
        </div>

        <form v-else class="modal-body" @submit.prevent="handleCreateCar">
          <div class="form-section">
            <h4 class="form-section-title">基本信息与确认模式</h4>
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
                  placeholder="例如 Apple One 季度车"
                  :disabled="props.maintenanceMode"
                />
              </label>
              <label class="field">
                <span>付款确认模式</span>
                <select v-model="carForm.trustModeOverride" :disabled="props.maintenanceMode">
                  <option value="">跟随系统默认</option>
                  <option value="trust">自助确认（免审核）</option>
                  <option value="review">先报后审（需审核）</option>
                </select>
              </label>
            </div>
          </div>

          <div class="form-section">
            <h4 class="form-section-title">席位与收款规则</h4>
            <div class="form-grid">
              <label class="field">
                <span>总车位</span>
                <input
                  v-model.number="carForm.totalCapacity"
                  type="number"
                  min="1"
                  max="500"
                  required
                  :disabled="props.maintenanceMode"
                  @input="handleCreateTotalCapacityChange"
                />
              </label>
              <label class="field">
                <span>
                  车友席位（自留 {{ Math.max(0, carForm.totalCapacity - carForm.memberCapacity) }} 位）
                </span>
                <input
                  v-model.number="carForm.memberCapacity"
                  type="number"
                  min="1"
                  :max="carForm.totalCapacity"
                  required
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
                  placeholder="例如 15 或 45.5"
                  :disabled="props.maintenanceMode"
                />
              </label>
              <label class="field">
                <span>默认币种（可在「系统设置 → 基础资料」增减）</span>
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
              <label class="field">
                <span>合租车账单日期</span>
                <DateInput
                  v-model="carForm.defaultAnchorDate"
                  required
                  :disabled="props.maintenanceMode"
                />
              </label>
              <label class="field">
                <span>收款周期单位</span>
                <select v-model="carForm.defaultCycleUnit" :disabled="props.maintenanceMode">
                  <option value="day">天</option>
                  <option value="week">周</option>
                  <option value="month">月</option>
                  <option value="quarter">季</option>
                  <option value="year">年</option>
                </select>
              </label>
              <label class="field">
                <span>收款间隔（每 {{ carForm.defaultCycleInterval }} {{ formatCycleUnit(carForm.defaultCycleUnit) }}）</span>
                <input
                  v-model.number="carForm.defaultCycleInterval"
                  type="number"
                  min="1"
                  max="120"
                  :disabled="props.maintenanceMode"
                />
              </label>
              <div class="field">
                <span>预计下次收款日</span>
                <div class="field-static">{{ carCreateNextPreview }}</div>
              </div>
            </div>
          </div>

          <div class="form-section">
            <div class="row-between">
              <h4 class="form-section-title">合租成员（可选，共 {{ initialMembers.length }} 位）</h4>
              <button
                class="button button-small button-ghost"
                type="button"
                :disabled="props.maintenanceMode || initialMembers.length >= carForm.memberCapacity"
                @click="addInitialMemberRow"
              >
                + 添加成员
              </button>
            </div>
            <div v-if="initialMembers.length === 0" class="muted small">
              可在建车时一并登记合租成员（默认对齐合租车账单日统一收款），也可创建后在编辑弹窗或车卡内随时添加。
            </div>
            <div
              v-for="(row, idx) in initialMembers"
              :key="row.key"
              class="car-card"
            >
              <div class="row-between">
                <strong class="small">成员 #{{ idx + 1 }}</strong>
                <button
                  class="floating-toast-close"
                  type="button"
                  aria-label="移除该行成员"
                  @click="removeInitialMemberRow(idx)"
                >
                  ✕
                </button>
              </div>
              <div class="form-grid">
                <label class="field">
                  <span>选择方式</span>
                  <select v-model="row.memberMode" :disabled="props.maintenanceMode">
                    <option v-if="hasSelectableMembers" value="existing">选择已有 / TG 登记成员</option>
                    <option value="new">直接输入新成员</option>
                  </select>
                </label>
                <label v-if="row.memberMode === 'existing'" class="field">
                  <span>成员</span>
                  <select v-model="row.memberId" required :disabled="props.maintenanceMode">
                    <option value="">请选择成员</option>
                    <optgroup v-if="activeMembers.length > 0" label="成员通讯录">
                      <option v-for="m in activeMembers" :key="m.id" :value="m.id">
                        {{ m.displayName }}{{ m.tgIdentity ? " (已绑 TG)" : "" }}
                      </option>
                    </optgroup>
                    <optgroup v-if="unboundTgDiscoveries.length > 0" label="TG 自助登记成员（上车自动建档绑定）">
                      <option v-for="d in unboundTgDiscoveries" :key="d.id" :value="`tg:${d.id}`">
                        {{ d.tgDisplayName || d.tgUserId }}{{ d.tgUsername ? ` (@${d.tgUsername})` : "" }}
                      </option>
                    </optgroup>
                  </select>
                </label>
                <label v-else class="field">
                  <span>新成员名称</span>
                  <input
                    v-model="row.newMemberName"
                    required
                    placeholder="例如 小明"
                    :disabled="props.maintenanceMode"
                  />
                </label>
                <label class="field">
                  <span>平台账号</span>
                  <input
                    v-model="row.platformAccount"
                    placeholder="例如 member@gmail.com（选填）"
                    :disabled="props.maintenanceMode"
                  />
                </label>
                <label class="field">
                  <span>上车日期</span>
                  <DateInput
                    v-model="row.startDate"
                    required
                    :disabled="props.maintenanceMode"
                  />
                </label>
                <label class="field">
                  <span>首期收费方式</span>
                  <select v-model="row.joinChargeMode" :disabled="props.maintenanceMode">
                    <option value="next_cycle">下期开始计费</option>
                    <option value="full_current">本期全额计费</option>
                    <option value="custom">自定义首期金额</option>
                  </select>
                </label>
                <label v-if="row.joinChargeMode === 'custom'" class="field">
                  <span>自定义首期金额</span>
                  <input
                    v-model="row.joinCustomAmountInput"
                    type="text"
                    inputmode="decimal"
                    required
                    placeholder="例如 10 或 12.5"
                    :disabled="props.maintenanceMode"
                  />
                </label>
                <label class="field">
                  <span>备注</span>
                  <input
                    v-model="row.privateNote"
                    placeholder="例如 微信联系（选填）"
                    :disabled="props.maintenanceMode"
                  />
                </label>
              </div>
            </div>
          </div>

          <div class="form-section">
            <h4 class="form-section-title">备注信息</h4>
            <label class="field">
              <span>备注</span>
              <input
                v-model="carForm.notes"
                placeholder="例如 车规说明、合租群备注等（选填）"
                :disabled="props.maintenanceMode"
              />
            </label>
          </div>

          <div class="actions-row">
            <button class="button button-small" type="submit" :disabled="saving || props.maintenanceMode">
              {{
                saving
                  ? "创建中..."
                  : initialMembers.length > 0
                    ? `创建合租车并登记成员 (${initialMembers.length})`
                    : "创建合租车"
              }}
            </button>
            <button
              class="button button-small button-ghost"
              type="button"
              @click="showCreateCarModal = false"
            >
              取消
            </button>
          </div>
        </form>
      </div>
    </div>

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

    <!-- 弹窗 1：添加成员上车 -->
    <div
      v-if="addingMemberCar"
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      @click.self="addingMemberCarId = null"
    >
      <div class="modal-dialog">
        <div class="modal-header">
          <h3 class="card-title">添加成员到「{{ addingMemberCar.title }}」</h3>
          <button
            class="floating-toast-close"
            type="button"
            aria-label="关闭添加成员弹窗"
            @click="addingMemberCarId = null"
          >
            ✕
          </button>
        </div>
        <form class="modal-body" @submit.prevent="handleCarJoinSubmit(addingMemberCar)">
          <div class="form-section">
            <h4 class="form-section-title">成员与账号</h4>
            <div class="form-grid">
              <label class="field">
                <span>选择方式</span>
                <select v-model="carJoinForm.memberMode" :disabled="props.maintenanceMode">
                  <option v-if="hasSelectableMembers" value="existing">选择已有 / TG 登记成员</option>
                  <option value="new">直接输入新成员</option>
                </select>
              </label>
              <label v-if="carJoinForm.memberMode === 'existing'" class="field">
                <span>选择成员</span>
                <select v-model="carJoinForm.memberId" required :disabled="props.maintenanceMode">
                  <option value="">请选择成员</option>
                  <optgroup v-if="activeMembers.length > 0" label="成员通讯录">
                    <option v-for="m in activeMembers" :key="m.id" :value="m.id">
                      {{ m.displayName }}{{ m.tgIdentity ? " (已绑 TG)" : "" }}
                    </option>
                  </optgroup>
                  <optgroup v-if="unboundTgDiscoveries.length > 0" label="TG 自助登记成员（上车自动建档绑定）">
                    <option v-for="d in unboundTgDiscoveries" :key="d.id" :value="`tg:${d.id}`">
                      {{ d.tgDisplayName || d.tgUserId }}{{ d.tgUsername ? ` (@${d.tgUsername})` : "" }}
                    </option>
                  </optgroup>
                </select>
              </label>
              <label v-else class="field">
                <span>新成员名称</span>
                <input
                  v-model="carJoinForm.newMemberName"
                  required
                  placeholder="例如 小明"
                  :disabled="props.maintenanceMode"
                />
              </label>
              <label class="field">
                <span>成员平台账号</span>
                <input
                  v-model="carJoinForm.platformAccount"
                  placeholder="例如 member@gmail.com（选填）"
                  :disabled="props.maintenanceMode"
                />
              </label>
              <label class="field">
                <span>备注</span>
                <input
                  v-model="carJoinForm.privateNote"
                  placeholder="例如 微信联系（选填）"
                  :disabled="props.maintenanceMode"
                />
              </label>
            </div>
          </div>
          <div class="form-section">
            <h4 class="form-section-title">首期收费与收款周期（默认对齐合租车账单日）</h4>
            <div class="form-grid">
              <label class="field">
                <span>上车日期</span>
                <DateInput
                  v-model="carJoinForm.startDate"
                  required
                  :disabled="props.maintenanceMode"
                />
              </label>
              <label class="field">
                <span>首期收费方式</span>
                <select v-model="carJoinForm.joinChargeMode" :disabled="props.maintenanceMode">
                  <option value="next_cycle">下期开始计费</option>
                  <option value="full_current">本期全额计费</option>
                  <option value="custom">自定义首期金额</option>
                </select>
              </label>
              <label v-if="carJoinForm.joinChargeMode === 'custom'" class="field">
                <span>自定义首期金额</span>
                <input
                  v-model="carJoinForm.joinCustomAmountInput"
                  type="text"
                  inputmode="decimal"
                  required
                  placeholder="例如 10 或 12.5"
                  :disabled="props.maintenanceMode"
                />
              </label>
              <label class="field">
                <span>收款周期单位</span>
                <select v-model="carJoinForm.cycleUnit" :disabled="props.maintenanceMode">
                  <option value="day">天</option>
                  <option value="week">周</option>
                  <option value="month">月</option>
                  <option value="quarter">季</option>
                  <option value="year">年</option>
                </select>
              </label>
              <label class="field">
                <span>续费间隔（每 {{ carJoinForm.cycleInterval }} {{ formatCycleUnit(carJoinForm.cycleUnit) }}）</span>
                <input
                  v-model.number="carJoinForm.cycleInterval"
                  type="number"
                  min="1"
                  max="120"
                  :disabled="props.maintenanceMode"
                />
              </label>
              <div class="field">
                <span>预计出账日期</span>
                <div class="field-static">{{ carJoinNextBillPreview }}</div>
              </div>
            </div>
          </div>
          <div class="actions-row">
            <button class="button button-small" type="submit" :disabled="saving || props.maintenanceMode">
              {{ saving ? "提交中..." : "确认上车" }}
            </button>
            <button
              class="button button-small button-ghost"
              type="button"
              @click="addingMemberCarId = null"
            >
              取消
            </button>
          </div>
        </form>
      </div>
    </div>

    <!-- 弹窗 2：编辑合租车 -->
    <div
      v-if="editingCar"
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      @click.self="editingCarId = null"
    >
      <div class="modal-dialog">
        <div class="modal-header">
          <h3 class="card-title">编辑合租车：{{ editingCar.title }}</h3>
          <button
            class="floating-toast-close"
            type="button"
            aria-label="关闭编辑合租车弹窗"
            @click="editingCarId = null"
          >
            ✕
          </button>
        </div>
        <form class="modal-body" @submit.prevent="handleSaveCarEdit">
          <div class="form-section">
            <h4 class="form-section-title">基本信息与确认模式</h4>
            <div class="form-grid">
              <div class="field">
                <span>关联订阅</span>
                <div class="field-static">{{ editingCar.subscriptionName }}</div>
              </div>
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
            <h4 class="form-section-title">席位与收款规则</h4>
            <div class="form-grid">
              <label class="field">
                <span>总车位</span>
                <input
                  v-model.number="editCarForm.totalCapacity"
                  type="number"
                  min="1"
                  max="500"
                  required
                  :disabled="props.maintenanceMode"
                  @input="handleEditTotalCapacityChange"
                />
              </label>
              <label class="field">
                <span>
                  车友席位（自留 {{ Math.max(0, editCarForm.totalCapacity - editCarForm.memberCapacity) }} 位）
                </span>
                <input
                  v-model.number="editCarForm.memberCapacity"
                  type="number"
                  min="1"
                  :max="editCarForm.totalCapacity"
                  required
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
              <label class="field">
                <span>合租车账单日期</span>
                <DateInput
                  v-model="editCarForm.defaultAnchorDate"
                  required
                  :disabled="props.maintenanceMode"
                />
              </label>
              <label class="field">
                <span>收款周期单位</span>
                <select v-model="editCarForm.defaultCycleUnit" :disabled="props.maintenanceMode">
                  <option value="day">天</option>
                  <option value="week">周</option>
                  <option value="month">月</option>
                  <option value="quarter">季</option>
                  <option value="year">年</option>
                </select>
              </label>
              <label class="field">
                <span>收款间隔（每 {{ editCarForm.defaultCycleInterval }} {{ formatCycleUnit(editCarForm.defaultCycleUnit) }}）</span>
                <input
                  v-model.number="editCarForm.defaultCycleInterval"
                  type="number"
                  min="1"
                  max="120"
                  :disabled="props.maintenanceMode"
                />
              </label>
              <div class="field">
                <span>预计下次收款日</span>
                <div class="field-static">{{ carEditNextPreview }}</div>
              </div>
            </div>
          </div>

          <div class="form-section">
            <div class="row-between">
              <h4 class="form-section-title">
                合租成员（共 {{ editCarMembers.length + editCarNewMembers.length }} 位）
              </h4>
              <button
                class="button button-small button-ghost"
                type="button"
                :disabled="props.maintenanceMode || editCarMembers.length + editCarNewMembers.length >= editCarForm.memberCapacity"
                @click="addEditCarMemberRow"
              >
                + 添加成员
              </button>
            </div>
            <div
              v-if="editCarMembers.length === 0 && editCarNewMembers.length === 0"
              class="muted small"
            >
              当前暂无在车成员，可点击右侧「+ 添加成员」直接上车。
            </div>
            <div
              v-for="(mRow, idx) in editCarMembers"
              :key="mRow.id"
              class="car-card"
            >
              <div class="row-between">
                <strong class="small">成员 #{{ idx + 1 }} · {{ mRow.memberDisplayName }}</strong>
                <span class="muted small">单价留空跟随车价（改价改期仅影响后续未出账单）</span>
              </div>
              <div class="form-grid">
                <label class="field">
                  <span>平台账号</span>
                  <input
                    v-model="mRow.platformAccount"
                    placeholder="例如 member@gmail.com（选填）"
                    :disabled="props.maintenanceMode"
                  />
                </label>
                <label class="field">
                  <span>单独单价（选填，留空跟随车价）</span>
                  <input
                    v-model="mRow.priceOverrideInput"
                    type="text"
                    inputmode="decimal"
                    :placeholder="`默认 ${editCarForm.defaultAmountInput} ${editCarForm.currencyCode}`"
                    :disabled="props.maintenanceMode"
                  />
                </label>
                <label v-if="mRow.hasSchedule" class="field">
                  <span>下次账单日</span>
                  <DateInput
                    v-model="mRow.nextBillDate"
                    required
                    :disabled="props.maintenanceMode"
                  />
                </label>
                <label v-if="mRow.hasSchedule" class="field">
                  <span>收款周期单位</span>
                  <select v-model="mRow.cycleUnit" :disabled="props.maintenanceMode">
                    <option value="day">天</option>
                    <option value="week">周</option>
                    <option value="month">月</option>
                    <option value="quarter">季</option>
                    <option value="year">年</option>
                  </select>
                </label>
                <label v-if="mRow.hasSchedule" class="field">
                  <span>收款间隔（每 {{ mRow.cycleInterval }} {{ formatCycleUnit(mRow.cycleUnit) }}）</span>
                  <input
                    v-model.number="mRow.cycleInterval"
                    type="number"
                    min="1"
                    max="120"
                    :disabled="props.maintenanceMode"
                  />
                </label>
                <label class="field">
                  <span>备注</span>
                  <input
                    v-model="mRow.privateNote"
                    placeholder="例如 微信联系（选填）"
                    :disabled="props.maintenanceMode"
                  />
                </label>
              </div>
            </div>

            <div
              v-for="(row, idx) in editCarNewMembers"
              :key="row.key"
              class="car-card"
            >
              <div class="row-between">
                <strong class="small">新增成员 #{{ idx + 1 }}</strong>
                <button
                  class="floating-toast-close"
                  type="button"
                  aria-label="移除该行新增成员"
                  @click="removeEditCarMemberRow(idx)"
                >
                  ✕
                </button>
              </div>
              <div class="form-grid">
                <label class="field">
                  <span>选择方式</span>
                  <select v-model="row.memberMode" :disabled="props.maintenanceMode">
                    <option v-if="hasSelectableMembers" value="existing">选择已有 / TG 登记成员</option>
                    <option value="new">直接输入新成员</option>
                  </select>
                </label>
                <label v-if="row.memberMode === 'existing'" class="field">
                  <span>选择成员</span>
                  <select v-model="row.memberId" required :disabled="props.maintenanceMode">
                    <option value="">请选择成员</option>
                    <optgroup v-if="activeMembers.length > 0" label="成员通讯录">
                      <option v-for="m in activeMembers" :key="m.id" :value="m.id">
                        {{ m.displayName }}{{ m.tgIdentity ? " (已绑 TG)" : "" }}
                      </option>
                    </optgroup>
                    <optgroup v-if="unboundTgDiscoveries.length > 0" label="TG 自助登记成员（上车自动建档绑定）">
                      <option v-for="d in unboundTgDiscoveries" :key="d.id" :value="`tg:${d.id}`">
                        {{ d.tgDisplayName || d.tgUserId }}{{ d.tgUsername ? ` (@${d.tgUsername})` : "" }}
                      </option>
                    </optgroup>
                  </select>
                </label>
                <label v-else class="field">
                  <span>新成员名称</span>
                  <input
                    v-model="row.newMemberName"
                    required
                    placeholder="例如 小明"
                    :disabled="props.maintenanceMode"
                  />
                </label>
                <label class="field">
                  <span>平台账号</span>
                  <input
                    v-model="row.platformAccount"
                    placeholder="例如 member@gmail.com（选填）"
                    :disabled="props.maintenanceMode"
                  />
                </label>
                <label class="field">
                  <span>上车日期</span>
                  <DateInput
                    v-model="row.startDate"
                    required
                    :disabled="props.maintenanceMode"
                  />
                </label>
                <label class="field">
                  <span>首期收费方式</span>
                  <select v-model="row.joinChargeMode" :disabled="props.maintenanceMode">
                    <option value="next_cycle">下期开始计费</option>
                    <option value="full_current">本期全额计费</option>
                    <option value="custom">自定义首期金额</option>
                  </select>
                </label>
                <label v-if="row.joinChargeMode === 'custom'" class="field">
                  <span>自定义首期金额</span>
                  <input
                    v-model="row.joinCustomAmountInput"
                    type="text"
                    inputmode="decimal"
                    required
                    placeholder="例如 10 或 12.5"
                    :disabled="props.maintenanceMode"
                  />
                </label>
                <label class="field">
                  <span>备注</span>
                  <input
                    v-model="row.privateNote"
                    placeholder="例如 微信联系（选填）"
                    :disabled="props.maintenanceMode"
                  />
                </label>
              </div>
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
      </div>
    </div>

    <!-- 弹窗 3A：新建成员（含 Telegram ID） -->
    <div
      v-if="showCreateMemberModal"
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      @click.self="showCreateMemberModal = false"
    >
      <div class="modal-dialog">
        <div class="modal-header">
          <h3 class="card-title">新建成员</h3>
          <button
            class="floating-toast-close"
            type="button"
            aria-label="关闭新建成员弹窗"
            @click="showCreateMemberModal = false"
          >
            ✕
          </button>
        </div>
        <form class="modal-body" @submit.prevent="handleCreateMember">
          <div class="form-grid">
            <label class="field">
              <span>成员名称 *</span>
              <input
                v-model="memberForm.displayName"
                placeholder="例如：张三"
                required
                :disabled="props.maintenanceMode"
              />
            </label>
            <label class="field">
              <span>Telegram ID（选填，纯数字）</span>
              <div style="display: flex; gap: 0.5rem; align-items: center;">
                <input
                  v-model="memberForm.tgUserId"
                  style="flex: 1; min-width: 0;"
                  placeholder="例如：123456789"
                  :disabled="props.maintenanceMode"
                  @input="clearCreateTgLookup"
                />
                <button
                  class="button button-small button-ghost"
                  type="button"
                  :disabled="createTgLookingUp || !memberForm.tgUserId.trim()"
                  @click="handleLookupMemberTg('create')"
                >
                  {{ createTgLookingUp ? "核实中..." : "核实" }}
                </button>
              </div>
              <small v-if="createTgLookupError" style="color: var(--danger, #c62828);">
                {{ createTgLookupError }}
              </small>
              <small
                v-else-if="createTgLookup?.boundMember"
                style="color: #b45309; font-weight: 500;"
              >
                该 TG ID 已绑定给成员「{{ createTgLookup.boundMember.displayName }}」，无需重复新建。
              </small>
              <small
                v-else-if="createTgLookup"
                :style="{ color: createTgLookup.found && createTgLookup.inGroup ? '#15803d' : 'var(--text-muted, #64748b)' }"
              >
                {{ createTgLookup.message }}
              </small>
            </label>
            <label class="field full-span">
              <span>备注（选填）</span>
              <input
                v-model="memberForm.note"
                placeholder="选填说明"
                :disabled="props.maintenanceMode"
              />
            </label>
          </div>
          <div class="actions-row">
            <button class="button button-small" type="submit" :disabled="saving || props.maintenanceMode">
              {{ saving ? "保存中..." : "创建成员" }}
            </button>
            <button
              class="button button-small button-ghost"
              type="button"
              @click="showCreateMemberModal = false"
            >
              取消
            </button>
          </div>
        </form>
      </div>
    </div>

    <!-- 弹窗 3：编辑成员 -->
    <div
      v-if="editingMember"
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      @click.self="editingMemberId = null"
    >
      <div class="modal-dialog">
        <div class="modal-header">
          <h3 class="card-title">编辑成员：{{ editingMember.displayName }}</h3>
          <button
            class="floating-toast-close"
            type="button"
            aria-label="关闭编辑成员弹窗"
            @click="editingMemberId = null"
          >
            ✕
          </button>
        </div>
        <form class="modal-body" @submit.prevent="handleSaveMemberEdit">
          <div class="form-grid">
            <label class="field">
              <span>成员名称 *</span>
              <input
                v-model="editMemberForm.displayName"
                required
                :disabled="props.maintenanceMode"
              />
            </label>
            <label class="field">
              <span>Telegram ID（选填，留空即解绑）</span>
              <div style="display: flex; gap: 0.5rem; align-items: center;">
                <input
                  v-model="editMemberForm.tgUserId"
                  style="flex: 1; min-width: 0;"
                  placeholder="输入纯数字 Telegram ID"
                  :disabled="props.maintenanceMode"
                  @input="clearEditTgLookup"
                />
                <button
                  class="button button-small button-ghost"
                  type="button"
                  :disabled="editTgLookingUp || !editMemberForm.tgUserId.trim()"
                  @click="handleLookupMemberTg('edit')"
                >
                  {{ editTgLookingUp ? "核实中..." : "核实" }}
                </button>
              </div>
              <small v-if="editTgLookupError" style="color: var(--danger, #c62828);">
                {{ editTgLookupError }}
              </small>
              <small
                v-else-if="editTgLookup?.boundMember && editTgLookup.boundMember.id !== editingMemberId"
                style="color: #b45309; font-weight: 500;"
              >
                该 TG ID 已绑定给其他成员「{{ editTgLookup.boundMember.displayName }}」，请先解绑后再更换。
              </small>
              <small
                v-else-if="editTgLookup"
                :style="{ color: editTgLookup.found && editTgLookup.inGroup ? '#15803d' : 'var(--text-muted, #64748b)' }"
              >
                {{ editTgLookup.message }}
              </small>
            </label>
            <label class="field full-span">
              <span>备注（选填）</span>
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

    <!-- 弹窗 5：成员办理下车确认 -->
    <div
      v-if="leavingMembership"
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      @click.self="leavingMembership = null"
    >
      <div class="modal-dialog" style="max-width: 440px">
        <div class="modal-header">
          <h3 class="card-title">办理下车：{{ leavingMembership.memberDisplayName }}</h3>
          <button
            class="floating-toast-close"
            type="button"
            aria-label="关闭办理下车弹窗"
            @click="leavingMembership = null"
          >
            ✕
          </button>
        </div>
        <form class="modal-body" @submit.prevent="handleConfirmLeave">
          <p class="muted small" style="margin: 0">
            选择当天或过去日期将立即下车并释放车位；选择未来日期将设为计划下车（不会自动踢出平台账号）。
          </p>
          <label class="field">
            <span>下车生效日期 *</span>
            <DateInput
              v-model="leaveModalDate"
              required
              :disabled="props.maintenanceMode"
            />
          </label>
          <div class="actions-row">
            <button
              class="button button-small button-warn"
              type="submit"
              :disabled="saving || props.maintenanceMode"
            >
              {{ saving ? "处理中..." : "确认下车" }}
            </button>
            <button
              class="button button-small button-ghost"
              type="button"
              @click="leavingMembership = null"
            >
              取消
            </button>
          </div>
        </form>
      </div>
    </div>
  </div>
</template>
