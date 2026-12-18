<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import type { HealthStatusData, SessionStatusData, ThemePreference } from "../shared/api";
import {
  ApiClientError,
  getSessionStatus,
  getSettings,
  submitLogout,
} from "./api/client";
import { fetchHealthStatus } from "./api/health";
import BillReminderTicker from "./components/BillReminderTicker.vue";
import AuthGateView from "./views/AuthGateView.vue";
import BillsView from "./views/BillsView.vue";
import CarsMembersView from "./views/CarsMembersView.vue";
import FundsView from "./views/FundsView.vue";
import FinanceView from "./views/FinanceView.vue";
import NotificationsView from "./views/NotificationsView.vue";
import OverviewView from "./views/OverviewView.vue";
import SettingsView from "./views/SettingsView.vue";
import SubscriptionsView from "./views/SubscriptionsView.vue";

const loading = ref(true);
const health = ref<HealthStatusData | null>(null);
const session = ref<SessionStatusData | null>(null);
const bootError = ref<string | null>(null);
const activePage = ref<
  "overview" | "subscriptions" | "cars" | "bills" | "funds" | "finance" | "notifications" | "settings"
>("overview");
const tickerRefreshKey = ref(0);
const pendingBillFocusId = ref<string | null>(null);

function handleOpenBillFromTicker(billId: string | null): void {
  pendingBillFocusId.value = billId;
  activePage.value = "bills";
}

function handleSwitchPage(
  page:
    | "overview"
    | "subscriptions"
    | "cars"
    | "bills"
    | "funds"
    | "finance"
    | "notifications"
    | "settings",
): void {
  activePage.value = page;
  tickerRefreshKey.value += 1;
}

function applyTheme(theme: ThemePreference): void {
  const root = document.documentElement;
  if (theme === "system") {
    root.removeAttribute("data-theme");
  } else {
    root.setAttribute("data-theme", theme);
  }
}

const schemaReady = computed(
  () =>
    health.value?.checks.database === "connected" &&
    (health.value?.checks.schema === "compatible" ||
      health.value?.checks.schema === "maintenance"),
);

async function bootstrap(): Promise<void> {
  loading.value = true;
  bootError.value = null;
  try {
    const healthRes = await fetchHealthStatus();
    if (healthRes.payload.ok) {
      health.value = healthRes.payload.data;
    } else {
      bootError.value = healthRes.payload.error.message;
      return;
    }

    if (schemaReady.value) {
      session.value = await getSessionStatus();
      if (session.value.authenticated) {
        try {
          const prefs = await getSettings();
          applyTheme(prefs.theme);
        } catch {
          // Keep system theme fallback if prefs read fails
        }
      }
    } else {
      session.value = null;
    }
  } catch (err) {
    bootError.value = err instanceof ApiClientError || err instanceof Error
      ? err.message
      : "连接服务失败";
  } finally {
    loading.value = false;
  }
}

function handleAuthenticated(nextSession: SessionStatusData): void {
  session.value = nextSession;
  activePage.value = "overview";
  void bootstrap();
}

async function handleLogout(): Promise<void> {
  try {
    await submitLogout();
  } catch {
    // Ignore already-revoked errors
  }
  await bootstrap();
}

function handleAutomationChanged(paused: boolean): void {
  if (health.value) {
    health.value = {
      ...health.value,
      checks: {
        ...health.value.checks,
        automationPaused: paused,
      },
    };
  }
}

function handleMaintenanceChanged(enabled: boolean): void {
  if (session.value) {
    session.value = { ...session.value, maintenanceMode: enabled };
  }
  if (health.value) {
    health.value = {
      ...health.value,
      status: enabled ? "degraded" : "ok",
      checks: {
        ...health.value.checks,
        maintenanceMode: enabled,
        schema: enabled ? "maintenance" : "compatible",
      },
    };
  }
}

onMounted(() => {
  void bootstrap();
});
</script>

<template>
  <div class="page">
    <div v-if="loading" class="card">正在检查 NexSub 服务与会话状态...</div>

    <div v-else-if="bootError || !schemaReady" class="card stack">
      <div class="card-header">
        <h1 class="title">NexSub · 环境未就绪</h1>
        <button class="button" type="button" @click="bootstrap">重新检测</button>
      </div>
      <div v-if="bootError" class="error-box">{{ bootError }}</div>
      <dl v-if="health" class="grid">
        <div class="item">
          <dt>数据库绑定</dt>
          <dd>{{ health.checks.database }}</dd>
        </div>
        <div class="item">
          <dt>Schema 状态</dt>
          <dd>{{ health.checks.schema }}</dd>
        </div>
        <div class="item">
          <dt>实际 / 期望版本</dt>
          <dd>
            {{ health.checks.schemaVersion ?? "未初始化" }} /
            {{ health.checks.expectedSchemaVersion }}
          </dd>
        </div>
      </dl>
      <p class="notice">
        系统不会在请求中自动建表或迁移。请先完成受控数据库迁移后再刷新本页。
      </p>
    </div>

    <AuthGateView
      v-else-if="!session?.authenticated"
      :initialized="Boolean(session?.initialized)"
      @authenticated="handleAuthenticated"
    />

    <div v-else class="stack">
      <header class="topbar card">
        <div class="row-gap">
          <strong class="brand">NexSub</strong>
          <nav class="nav">
            <button
              type="button"
              class="nav-btn"
              :class="{ active: activePage === 'overview' }"
              @click="handleSwitchPage('overview')"
            >
              系统概览
            </button>
            <button
              type="button"
              class="nav-btn"
              :class="{ active: activePage === 'subscriptions' }"
              @click="handleSwitchPage('subscriptions')"
            >
              订阅
            </button>
            <button
              type="button"
              class="nav-btn"
              :class="{ active: activePage === 'cars' }"
              @click="handleSwitchPage('cars')"
            >
              合租
            </button>
            <button
              type="button"
              class="nav-btn"
              :class="{ active: activePage === 'bills' }"
              @click="handleSwitchPage('bills')"
            >
              账单
            </button>
            <button
              type="button"
              class="nav-btn"
              :class="{ active: activePage === 'funds' }"
              @click="handleSwitchPage('funds')"
            >
              资金
            </button>
            <button
              type="button"
              class="nav-btn"
              :class="{ active: activePage === 'finance' }"
              @click="handleSwitchPage('finance')"
            >
              财务
            </button>
            <button
              type="button"
              class="nav-btn"
              :class="{ active: activePage === 'notifications' }"
              @click="handleSwitchPage('notifications')"
            >
              通知与调度
            </button>
            <button
              type="button"
              class="nav-btn"
              :class="{ active: activePage === 'settings' }"
              @click="handleSwitchPage('settings')"
            >
              系统设置
            </button>
          </nav>
        </div>
        <div class="row-gap">
          <span v-if="session.maintenanceMode" class="badge badge-degraded">
            只读维护模式
          </span>
          <button class="button button-small button-ghost" type="button" @click="handleLogout">
            退出登录
          </button>
        </div>
      </header>

      <BillReminderTicker
        :refresh-key="tickerRefreshKey"
        @open-bill="handleOpenBillFromTicker"
      />

      <div v-if="session.maintenanceMode" class="warn-box">
        当前实例处于只读维护模式：除诊断、认证与维护切换外，系统设置及后续业务写入均已暂停。
      </div>

      <OverviewView
        v-if="activePage === 'overview'"
        @navigate="(tab) => handleSwitchPage(tab)"
      />

      <SubscriptionsView
        v-else-if="activePage === 'subscriptions'"
        :maintenance-mode="session.maintenanceMode"
      />

      <CarsMembersView
        v-else-if="activePage === 'cars'"
        :maintenance-mode="session.maintenanceMode"
      />

      <BillsView
        v-else-if="activePage === 'bills'"
        :maintenance-mode="session.maintenanceMode"
        :focus-bill-id="pendingBillFocusId"
        @clear-focus-bill="pendingBillFocusId = null"
        @bills-changed="tickerRefreshKey += 1"
      />

      <FundsView
        v-else-if="activePage === 'funds'"
        :maintenance-mode="session.maintenanceMode"
      />

      <FinanceView v-else-if="activePage === 'finance'" />

      <NotificationsView
        v-else-if="activePage === 'notifications'"
        :maintenance-mode="session.maintenanceMode"
        :automation-paused="health?.checks.automationPaused ?? false"
        @automation-changed="handleAutomationChanged"
      />

      <SettingsView
        v-else
        :maintenance-mode="session.maintenanceMode"
        @theme-changed="applyTheme"
        @maintenance-changed="handleMaintenanceChanged"
        @session-updated="(next) => (session = next)"
        @logged-out="bootstrap"
      />
    </div>
  </div>
</template>
