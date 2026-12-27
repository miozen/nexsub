<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import type {
  CarItem,
  MemberItem,
  MembershipItem,
  PaymentAccountItem,
  ReferenceDataBundle,
  SubscriptionItem,
  TelegramDiscoveryItem,
} from "../../shared/api";
import { ApiClientError, getReferenceData } from "../api/client";
import {
  listCarsApi,
  listMembersApi,
  listMembershipsApi,
  listSubscriptionsApi,
} from "../api/s02";
import { listAccountsApi } from "../api/s03";
import { listTelegramDiscoveriesApi } from "../api/s04";
import FloatingNotice from "../components/FloatingNotice.vue";
import HostCarsTab from "../components/cars/HostCarsTab.vue";
import JoinedSharesTab from "../components/cars/JoinedSharesTab.vue";
import MemberDirectoryTab from "../components/cars/MemberDirectoryTab.vue";

const props = defineProps<{
  maintenanceMode: boolean;
}>();

const activeTab = ref<"host" | "participant" | "directory">("host");
const loading = ref(false);
const errorMessage = ref<string | null>(null);
const notice = ref<string | null>(null);

const cars = ref<CarItem[]>([]);
const subscriptions = ref<SubscriptionItem[]>([]);
const members = ref<MemberItem[]>([]);
const memberships = ref<MembershipItem[]>([]);
const tgDiscoveries = ref<TelegramDiscoveryItem[]>([]);
const accounts = ref<PaymentAccountItem[]>([]);
const refData = ref<ReferenceDataBundle | null>(null);

const joinedSharesCount = computed(
  () => subscriptions.value.filter((s) => s.businessType === "shared_participant").length,
);

const activeMembersCount = computed(
  () => members.value.filter((x) => !x.isArchived).length,
);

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
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "加载合租数据失败。";
  } finally {
    loading.value = false;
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
      @clear-error="errorMessage = null"
      @clear-notice="notice = null"
    />

    <!-- 合租角色页签切换 -->
    <div class="tabs">
      <button
        type="button"
        class="tab-btn"
        :class="{ 'tab-active': activeTab === 'host' }"
        @click="activeTab = 'host'"
      >
        我开的车（{{ cars.length }}）
      </button>
      <button
        type="button"
        class="tab-btn"
        :class="{ 'tab-active': activeTab === 'participant' }"
        @click="activeTab = 'participant'"
      >
        我上的车（{{ joinedSharesCount }}）
      </button>
      <button
        type="button"
        class="tab-btn"
        :class="{ 'tab-active': activeTab === 'directory' }"
        @click="activeTab = 'directory'"
      >
        成员通讯录（{{ activeMembersCount }}）
      </button>
    </div>

    <HostCarsTab
      v-if="activeTab === 'host'"
      :maintenance-mode="props.maintenanceMode"
      :loading="loading"
      :cars="cars"
      :subscriptions="subscriptions"
      :members="members"
      :memberships="memberships"
      :tg-discoveries="tgDiscoveries"
      :ref-data="refData"
      @refresh="loadAll"
      @notice="notice = $event"
      @error="errorMessage = $event"
    />

    <JoinedSharesTab
      v-else-if="activeTab === 'participant'"
      :maintenance-mode="props.maintenanceMode"
      :loading="loading"
      :subscriptions="subscriptions"
      :accounts="accounts"
      :ref-data="refData"
      @refresh="loadAll"
      @notice="notice = $event"
      @error="errorMessage = $event"
    />

    <MemberDirectoryTab
      v-else
      :maintenance-mode="props.maintenanceMode"
      :loading="loading"
      :members="members"
      @refresh="loadAll"
      @notice="notice = $event"
      @error="errorMessage = $event"
    />
  </div>
</template>
