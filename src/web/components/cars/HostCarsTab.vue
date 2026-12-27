<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from "vue";
import {
  computeInitialScheduleIndex,
  computeOccurrenceStart,
  isValidIsoDate,
  type CycleUnit,
} from "../../../domain/cycles/calendar";
import type {
  CarItem,
  CurrencyItem,
  MemberItem,
  MembershipItem,
  ReferenceDataBundle,
  SubscriptionItem,
  TelegramDiscoveryItem,
} from "../../../shared/api";
import {
  formatMinorToInputString,
  parseDisplayAmountToMinor,
} from "../../../shared/money";
import { ApiClientError } from "../../api/client";
import {
  createCarApi,
  createMemberApi,
  deleteCarApi,
  formatMinorMoney,
  joinCarMemberApi,
  leaveCarMemberApi,
  updateCarApi,
  updateMembershipApi,
} from "../../api/s02";
import DateInput from "../DateInput.vue";

const props = defineProps<{
  maintenanceMode: boolean;
  loading: boolean;
  cars: CarItem[];
  subscriptions: SubscriptionItem[];
  members: MemberItem[];
  memberships: MembershipItem[];
  tgDiscoveries: TelegramDiscoveryItem[];
  refData: ReferenceDataBundle | null;
}>();

const emit = defineEmits<{
  refresh: [];
  notice: [message: string | null];
  error: [message: string | null];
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

const saving = ref(false);

const showCreateCarModal = ref(false);

const todayStr = new Intl.DateTimeFormat("en-CA", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
}).format(new Date());
const leavingMembership = ref<MembershipItem | null>(null);
const leaveModalDate = ref(todayStr);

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
  const hasExisting = props.members.some((m) => !m.isArchived);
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
    emit("error", `车友席位为 ${carForm.memberCapacity}，不能超过可用车友席位。`);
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
    emit("error", `车友席位为 ${editCarForm.memberCapacity}，不能超过可用车友席位。`);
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

const activeCurrencies = computed<CurrencyItem[]>(() => (props.refData?.currencies ?? []).filter((x) => x.isActive));

function currencyOptionsWithFallback(code: string): CurrencyItem[] {
  const active = activeCurrencies.value;
  if (active.some((c) => c.code === code)) return active;
  const matched = (props.refData?.currencies ?? []).find((c) => c.code === code);
  return matched ? [...active, matched] : active;
}

function getMinorUnits(currencyCode: string): number {
  const cur = (props.refData?.currencies ?? []).find((c) => c.code === currencyCode);
  return cur?.minorUnits ?? 2;
}

const availableHostSubscriptions = computed(() =>
  props.subscriptions.filter(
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
  [...props.cars].sort((a, b) => {
    const da = a.defaultNextBillDate ?? "";
    const db = b.defaultNextBillDate ?? "";
    if (da && db && da !== db) return da.localeCompare(db);
    if (da && !db) return -1;
    if (!da && db) return 1;
    return a.title.localeCompare(b.title, "zh-CN");
  }),
);

const activeMembers = computed(() =>
  props.members
    .filter((x) => !x.isArchived)
    .sort((a, b) => a.displayName.localeCompare(b.displayName, "zh-CN")),
);
const unboundTgDiscoveries = computed(() =>
  props.tgDiscoveries.filter((d) => !d.boundMemberId),
);
const hasSelectableMembers = computed(
  () => activeMembers.value.length > 0 || unboundTgDiscoveries.value.length > 0,
);

const editingCar = computed(
  () => props.cars.find((c) => c.id === editingCarId.value) ?? null,
);

const addingMemberCar = computed(
  () => props.cars.find((c) => c.id === addingMemberCarId.value) ?? null,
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
  return props.memberships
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

function formatCycleUnit(unit: string): string {
  if (unit === "day") return "天";
  if (unit === "week") return "周";
  if (unit === "month") return "月";
  if (unit === "quarter") return "季";
  if (unit === "year") return "年";
  return unit;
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
  const matched = props.subscriptions.find((s) => s.id === carForm.subscriptionId);
  if (matched && !carForm.title.trim()) {
    carForm.title = `${matched.name} 合租车`;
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
      const disc = props.tgDiscoveries.find((d) => d.id === discId);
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
  emit("error", null);
  emit("notice", null);

  if (!Number.isInteger(carForm.totalCapacity) || carForm.totalCapacity < 1 || carForm.totalCapacity > 500) {
    emit("error", "总车位须为 1–500 的整数。");
    return;
  }
  if (
    !Number.isInteger(carForm.memberCapacity) ||
    carForm.memberCapacity < 1 ||
    carForm.memberCapacity > carForm.totalCapacity
  ) {
    emit("error", `车友席位须为 1 至总车位（${carForm.totalCapacity}）之间的整数。`);
    return;
  }
  if (initialMembers.value.length > carForm.memberCapacity) {
    emit("error", `合租成员人数 (${initialMembers.value.length}) 不能超过车友席位 (${carForm.memberCapacity})。`);
    return;
  }

  const parsedPrice = parseDisplayAmountToMinor(
    carForm.defaultAmountInput,
    getMinorUnits(carForm.currencyCode),
  );
  if (!parsedPrice.ok) {
    emit("error", parsedPrice.message);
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
      emit("error", "请为每位合租成员选择已有成员或填写新成员名称。");
      return;
    }
    const dedupKey = `${row.memberMode}:${label}`;
    if (seenKeys.has(dedupKey)) {
      emit("error", "合租成员列表中存在重复成员，请检查。");
      return;
    }
    seenKeys.add(dedupKey);

    if (row.joinChargeMode === "custom") {
      const p = parseDisplayAmountToMinor(row.joinCustomAmountInput, carMinorUnits);
      if (!p.ok) {
        emit("error", p.message);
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
    emit(
      "notice",
      joinedCount > 0
        ? `合租车已创建，并完成 ${joinedCount} 位合租成员登记。`
        : "合租车已创建。",
    );
    emit("refresh");
  } catch (err) {
    const message = err instanceof ApiClientError ? err.message : "创建合租车失败。";
    emit("refresh");
    const existing = props.cars.find(car => car.id === createdCarId || car.subscriptionId === carForm.subscriptionId);
    if (existing) {
      showCreateCarModal.value = false;
      initialMembers.value = [];
      openEditCar(existing);
      emit("error", `合租车已保存，已完成 ${joinedCount} 位车友登记。请在此继续完善剩余成员。详情：${message}`);
    } else {
      emit("error", message);
    }
  } finally {
    saving.value = false;
  }
}

function openEditCar(car: CarItem): void {
  emit("error", null);
  emit("notice", null);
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

  const activeMs = props.memberships.filter(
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
  emit("error", null);
  emit("notice", null);
  if (
    !Number.isInteger(editCarForm.totalCapacity) ||
    editCarForm.totalCapacity < 1 ||
    editCarForm.totalCapacity > 500
  ) {
    emit("error", "总车位须为 1–500 的整数。");
    return;
  }
  if (
    !Number.isInteger(editCarForm.memberCapacity) ||
    editCarForm.memberCapacity < 1 ||
    editCarForm.memberCapacity > editCarForm.totalCapacity
  ) {
    emit("error", `车友席位须为 1 至总车位（${editCarForm.totalCapacity}）之间的整数。`);
    return;
  }
  const totalMemberCount = editCarMembers.value.length + editCarNewMembers.value.length;
  if (totalMemberCount > editCarForm.memberCapacity) {
    emit("error", `合租成员人数 (${totalMemberCount}) 不能超过车友席位 (${editCarForm.memberCapacity})。`);
    return;
  }
  const carMinorUnits = getMinorUnits(editCarForm.currencyCode);
  const parsedPrice = parseDisplayAmountToMinor(
    editCarForm.defaultAmountInput,
    carMinorUnits,
  );
  if (!parsedPrice.ok) {
    emit("error", parsedPrice.message);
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
          emit("error", `成员「${row.memberDisplayName}」单独单价无效：${parsed.message}`);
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
        emit("error", `成员「${row.memberDisplayName}」收款间隔须为 1–120 的整数。`);
        return;
      }
      if (!isValidIsoDate(row.nextBillDate)) {
        emit("error", `成员「${row.memberDisplayName}」下次账单日期格式须为 YYYY-MM-DD。`);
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
      emit("error", "请为每位新增合租成员选择已有成员或填写新成员名称。");
      return;
    }
    if (seenKeys.has(dedupKey)) {
      emit("error", "合租成员列表中存在重复成员，请检查。");
      return;
    }
    seenKeys.add(dedupKey);
    if (row.joinChargeMode === "custom") {
      const p = parseDisplayAmountToMinor(row.joinCustomAmountInput, carMinorUnits);
      if (!p.ok) {
        emit("error", p.message);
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
    emit("notice", `${parts.join("，")}。`);
    editingCarId.value = null;
    editCarMembers.value = [];
    editCarNewMembers.value = [];
    emit("refresh");
  } catch (err) {
    emit("error", err instanceof ApiClientError ? err.message : "保存合租车失败。");
    emit("refresh");
  } finally {
    saving.value = false;
  }
}

async function handleDeleteCar(car: CarItem): Promise<void> {
  if (!window.confirm(`确定彻底删除合租车「${car.title}」吗？\n删除后关联订阅将恢复为普通订阅状态。`)) {
    return;
  }
  saving.value = true;
  emit("error", null);
  emit("notice", null);
  try {
    await deleteCarApi(car.id, car.version);
    if (editingCarId.value === car.id) editingCarId.value = null;
    if (addingMemberCarId.value === car.id) addingMemberCarId.value = null;
    emit("notice", `已删除合租车「${car.title}」。`);
    emit("refresh");
  } catch (err) {
    emit("error", err instanceof ApiClientError ? err.message : "删除合租车失败。");
  } finally {
    saving.value = false;
  }
}

// --- 车卡内联 "+ 成员上车" ---
function openCarJoin(car: CarItem): void {
  emit("error", null);
  emit("notice", null);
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
  emit("error", null);
  emit("notice", null);

  if (carJoinForm.memberMode === "existing" && !carJoinForm.memberId) {
    emit("error", "请选择成员或切换为直接输入新成员。");
    return;
  }
  if (carJoinForm.memberMode === "new" && !carJoinForm.newMemberName.trim()) {
    emit("error", "请输入新成员名称。");
    return;
  }

  let customMinor: number | null = null;
  if (carJoinForm.joinChargeMode === "custom") {
    const parsed = parseDisplayAmountToMinor(
      carJoinForm.joinCustomAmountInput,
      getMinorUnits(car.currencyCode),
    );
    if (!parsed.ok) {
      emit("error", parsed.message);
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
    emit("notice", `成员已加入「${car.title}」。`);
    emit("refresh");
  } catch (err) {
    emit("error", err instanceof ApiClientError ? err.message : "上车失败。");
  } finally {
    saving.value = false;
  }
}

function openLeaveModal(mship: MembershipItem): void {
  emit("error", null);
  emit("notice", null);
  leavingMembership.value = mship;
  leaveModalDate.value = mship.leaveEffectiveDate || todayStr;
}

async function handleConfirmLeave(): Promise<void> {
  const mship = leavingMembership.value;
  if (!mship) return;
  const effective = leaveModalDate.value.trim() || todayStr;
  if (!isValidIsoDate(effective)) {
    emit("error", "下车生效日期格式须为 YYYY-MM-DD。");
    return;
  }
  saving.value = true;
  emit("error", null);
  emit("notice", null);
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
    emit("notice", extra.length > 0 ? `${baseMsg}；${extra.join("，")}。` : `${baseMsg}。`);
    emit("refresh");
  } catch (err) {
    emit("error", err instanceof ApiClientError ? err.message : "下车操作失败。");
  } finally {
    saving.value = false;
  }
}

function openCreateCarModal(): void {
  emit("error", null);
  emit("notice", null);
  showCreateCarModal.value = true;
}

function handleEscKey(e: KeyboardEvent): void {
  if (e.key !== "Escape") return;
  if (showCreateCarModal.value) showCreateCarModal.value = false;
  if (addingMemberCarId.value) addingMemberCarId.value = null;
  if (editingCarId.value) editingCarId.value = null;
  if (leavingMembership.value) leavingMembership.value = null;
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
    <!-- ================= 页签 1：我开的车（列表优先 + 弹窗建车） ================= -->
    <template v-if="true">
      <!-- 我开的车列表（含车内成员与内联上车） -->
      <section class="card stack">
        <div class="card-header">
          <h2 class="card-title">我开的车 ({{ props.cars.length }})</h2>
          <div class="row-gap">
            <button
              class="button button-small"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="openCreateCarModal"
            >
              + 新建合租车
            </button>
            <button class="button button-small button-ghost" type="button" @click="emit('refresh')">
              刷新
            </button>
          </div>
        </div>
        <div v-if="props.loading" class="muted">加载中...</div>
        <div v-else-if="sortedCars.length === 0" class="muted">暂无合租车。</div>
        <div v-else class="stack list-scroll">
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
