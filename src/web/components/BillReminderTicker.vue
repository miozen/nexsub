<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { addDays } from "../../domain/cycles/calendar";
import type {
  BillItem,
  CurrencyItem,
  MembershipItem,
  SubscriptionItem,
} from "../../shared/api";
import { getReferenceData } from "../api/client";
import {
  formatMinorMoney,
  listBillsApi,
  listMembershipsApi,
  listSubscriptionsApi,
} from "../api/s02";

interface BillTickerEntry {
  id: string;
  kindLabel: string;
  isOverdue: boolean;
  urgent: boolean;
  date: string;
  title: string;
  amountText: string;
  billId: string | null;
}

const props = defineProps<{
  refreshKey: number;
}>();

const emit = defineEmits<{
  (e: "openBill", billId: string | null): void;
}>();

const DISMISS_STORAGE_KEY = "nexsub_bill_ticker_dismissed_date";

const entries = ref<BillTickerEntry[]>([]);
const activeIndex = ref(0);
const paused = ref(false);
const dismissedDate = ref<string>(readDismissedDate());

let rotateTimer: ReturnType<typeof setInterval> | null = null;

function localTodayStr(): string {
  return new Intl.DateTimeFormat("en-CA", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function readDismissedDate(): string {
  try {
    return window.localStorage.getItem(DISMISS_STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

function dismissForToday(): void {
  const today = localTodayStr();
  dismissedDate.value = today;
  try {
    window.localStorage.setItem(DISMISS_STORAGE_KEY, today);
  } catch {
    // Ignore storage unavailable errors
  }
}

const isVisible = computed(
  () => entries.value.length > 0 && dismissedDate.value !== localTodayStr(),
);

const currentEntry = computed<BillTickerEntry | null>(() => {
  if (entries.value.length === 0) return null;
  const idx = activeIndex.value % entries.value.length;
  return entries.value[idx] ?? entries.value[0] ?? null;
});

function buildTickerEntries(
  bills: BillItem[],
  subs: SubscriptionItem[],
  memberships: MembershipItem[],
  currencies: CurrencyItem[],
): BillTickerEntry[] {
  const today = localTodayStr();
  const plus7 = addDays(today, 7);
  const tomorrow = addDays(today, 1);
  const sharedParticipantIds = new Set(
    subs.filter((s) => s.businessType === "shared_participant").map((s) => s.id),
  );

  const pendingBills = bills.filter(
    (b) => b.status === "pending" && b.remainingMinor > 0 && b.dueDate <= plus7,
  );

  const items: BillTickerEntry[] = pendingBills.map((b) => {
    const isCarPayable =
      b.direction === "payable" &&
      b.subjectType === "subscription" &&
      sharedParticipantIds.has(b.subjectId);
    return {
      id: `bill:${b.id}`,
      kindLabel: b.isOverdue
        ? "已逾期"
        : b.direction === "receivable"
          ? "紧急应收"
          : isCarPayable
            ? "紧急拼车"
            : "紧急续费",
      isOverdue: b.isOverdue,
      urgent: b.isOverdue || b.dueDate <= tomorrow,
      date: b.dueDate,
      title: `${b.titleSnapshot}（${b.subjectNameSnapshot}）`,
      amountText: formatMinorMoney(b.remainingMinor, b.currencyCode, currencies, {
        showCode: true,
      }),
      billId: b.id,
    };
  });

  for (const s of subs) {
    if (s.status !== "active" || s.billingMode !== "recurring") continue;
    const nextDate = s.schedule?.nextStartDate;
    if (!nextDate || nextDate < today || nextDate > plus7) continue;
    const alreadyIssued = pendingBills.some(
      (b) =>
        b.subjectType === "subscription" &&
        b.subjectId === s.id &&
        b.serviceStartDate === nextDate,
    );
    if (alreadyIssued) continue;

    items.push({
      id: `sub:${s.id}:${nextDate}`,
      kindLabel: s.businessType === "shared_participant" ? "即将拼车应付" : "即将续费",
      isOverdue: false,
      urgent: nextDate <= tomorrow,
      date: nextDate,
      title: s.name,
      amountText: formatMinorMoney(s.amountMinor, s.currencyCode, currencies, {
        showCode: true,
      }),
      billId: null,
    });
  }

  for (const ms of memberships) {
    if (ms.status !== "active") continue;
    const nextDate = ms.schedule?.nextStartDate;
    if (!nextDate || nextDate < today || nextDate > plus7) continue;
    if (ms.leaveEffectiveDate && nextDate >= ms.leaveEffectiveDate) continue;
    const alreadyIssued = pendingBills.some(
      (b) =>
        b.subjectType === "membership" &&
        b.subjectId === ms.id &&
        b.serviceStartDate === nextDate,
    );
    if (alreadyIssued) continue;

    items.push({
      id: `ms:${ms.id}:${nextDate}`,
      kindLabel: "即将合租收款",
      isOverdue: false,
      urgent: nextDate <= tomorrow,
      date: nextDate,
      title: `${ms.carTitle}（${ms.memberDisplayName}）`,
      amountText: formatMinorMoney(
        ms.effectiveAmountMinor,
        ms.effectiveCurrencyCode,
        currencies,
        { showCode: true },
      ),
      billId: null,
    });
  }

  // 横幅仅提示最紧急项（已逾期或今明两天到期），避免与概览日程/待办三处重复
  const urgentItems = items.filter((it) => it.urgent);
  urgentItems.sort((a, b) => {
    if (a.isOverdue !== b.isOverdue) return a.isOverdue ? -1 : 1;
    return a.date.localeCompare(b.date);
  });
  return urgentItems;
}

async function refreshEntries(): Promise<void> {
  try {
    const [bills, subs, memberships, refData] = await Promise.all([
      listBillsApi(),
      listSubscriptionsApi(),
      listMembershipsApi(),
      getReferenceData(),
    ]);
    entries.value = buildTickerEntries(bills, subs, memberships, refData.currencies);
    if (activeIndex.value >= entries.value.length) {
      activeIndex.value = 0;
    }
  } catch {
    // Keep silent so background ticker never interrupts active page flows
  }
}

function nextEntry(): void {
  if (entries.value.length <= 1) return;
  activeIndex.value = (activeIndex.value + 1) % entries.value.length;
}

function startRotation(): void {
  stopRotation();
  rotateTimer = setInterval(() => {
    if (!paused.value && entries.value.length > 1) {
      nextEntry();
    }
  }, 4500);
}

function stopRotation(): void {
  if (rotateTimer !== null) {
    clearInterval(rotateTimer);
    rotateTimer = null;
  }
}

watch(
  () => props.refreshKey,
  () => {
    void refreshEntries();
  },
);

onMounted(() => {
  void refreshEntries();
  startRotation();
});

onBeforeUnmount(() => {
  stopRotation();
});
</script>

<template>
  <aside
    v-if="isVisible && currentEntry"
    class="bill-ticker"
    aria-label="最紧急账单提醒"
    @mouseenter="paused = true"
    @mouseleave="paused = false"
  >
    <div
      class="bill-ticker-main"
      role="button"
      tabindex="0"
      @click="emit('openBill', currentEntry.billId)"
      @keydown.enter="emit('openBill', currentEntry.billId)"
    >
      <span
        class="badge"
        :class="currentEntry.isOverdue ? 'badge-err' : 'badge-degraded'"
      >
        {{ currentEntry.kindLabel }}
      </span>
      <span class="bill-ticker-text">
        <strong>{{ currentEntry.title }}</strong>
        · {{ currentEntry.date }} 到期
        · <span class="tabular-nums">{{ currentEntry.amountText }}</span>
      </span>
      <span v-if="entries.length > 1" class="badge badge-muted">
        共 {{ entries.length }} 项紧急
      </span>
    </div>

    <div class="bill-ticker-controls">
      <button
        v-if="entries.length > 1"
        class="button button-small button-ghost"
        type="button"
        title="切换下一条紧急提醒"
        @click="nextEntry"
      >
        {{ (activeIndex % entries.length) + 1 }} / {{ entries.length }} ›
      </button>
      <button
        class="button button-small"
        type="button"
        @click="emit('openBill', currentEntry.billId)"
      >
        {{ currentEntry.billId ? "立即处理" : "查看账单" }}
      </button>
      <button
        class="floating-toast-close"
        type="button"
        title="今日收起"
        aria-label="今日收起 7 天内账单提醒"
        @click="dismissForToday"
      >
        ✕
      </button>
    </div>
  </aside>
</template>
