<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { HealthStatusData, SessionStatusData, ThemePreference } from "../shared/api";
import {
  ApiClientError,
  getSessionStatus,
  getSettings,
  setUnauthorizedHandler,
  submitLogout,
} from "./api/client";
import { fetchHealthStatus } from "./api/health";
import BillReminderTicker from "./components/BillReminderTicker.vue";
import NavIcon from "./components/NavIcon.vue";
import AuthGateView from "./views/AuthGateView.vue";
import BillsView from "./views/BillsView.vue";
import CarsMembersView from "./views/CarsMembersView.vue";
import FinanceView from "./views/FinanceView.vue";
import FundsView from "./views/FundsView.vue";
import NotificationsView from "./views/NotificationsView.vue";
import OverviewView from "./views/OverviewView.vue";
import SettingsView from "./views/SettingsView.vue";
import SubscriptionsView from "./views/SubscriptionsView.vue";

type PageTab =
  | "overview"
  | "subscriptions"
  | "cars"
  | "bills"
  | "funds"
  | "finance"
  | "notifications"
  | "settings";

const PAGE_LABELS: Record<PageTab, string> = {
  overview: "概览",
  subscriptions: "订阅",
  cars: "合租",
  bills: "账单",
  funds: "资金",
  finance: "财务",
  notifications: "通知与调度",
  settings: "系统设置",
};

const NAV_GROUPS: Array<{ title: string; items: Array<{ id: PageTab; label: string }> }> = [
  {
    title: "业务",
    items: [
      { id: "subscriptions", label: "订阅" },
      { id: "cars", label: "合租" },
    ],
  },
  {
    title: "财务",
    items: [
      { id: "bills", label: "账单" },
      { id: "funds", label: "资金" },
      { id: "finance", label: "财务" },
    ],
  },
  {
    title: "系统",
    items: [
      { id: "notifications", label: "通知与调度" },
      { id: "settings", label: "系统设置" },
    ],
  },
];

const loading = ref(true);
const health = ref<HealthStatusData | null>(null);
const session = ref<SessionStatusData | null>(null);
const bootError = ref<string | null>(null);
const activePage = ref<PageTab>("overview");
const mobileMenuOpen = ref(false);
const tickerRefreshKey = ref(0);
const pendingBillFocusId = ref<string | null>(null);

const activePageLabel = computed(() => PAGE_LABELS[activePage.value]);

function handleOpenBillFromTicker(billId: string | null): void {
  pendingBillFocusId.value = billId;
  activePage.value = "bills";
  mobileMenuOpen.value = false;
}

function handleSwitchPage(page: PageTab): void {
  activePage.value = page;
  mobileMenuOpen.value = false;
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

function handleUnauthorized(): void {
  mobileMenuOpen.value = false;
  if (session.value?.authenticated) {
    session.value = {
      ...session.value,
      authenticated: false,
      csrfToken: null,
      session: null,
    };
  }
}

function handleAuthenticated(nextSession: SessionStatusData): void {
  session.value = nextSession;
  activePage.value = "overview";
  void bootstrap();
}

async function handleLogout(): Promise<void> {
  mobileMenuOpen.value = false;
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

function handleGlobalEsc(ev: KeyboardEvent): void {
  if (ev.key === "Escape" && mobileMenuOpen.value) {
    mobileMenuOpen.value = false;
  }
}

// 30-minute idle auto-logout for non-remembered sessions
let lastUserActivityAt = Date.now();
let idleCheckTimer: ReturnType<typeof setInterval> | null = null;
let idleLogoutInFlight = false;
const ACTIVITY_EVENTS: Array<keyof WindowEventMap> = [
  "pointerdown",
  "keydown",
  "click",
  "touchstart",
  "scroll",
];

function recordUserActivity(): void {
  lastUserActivityAt = Date.now();
}

function checkIdleTimeout(): void {
  const idleSeconds = session.value?.authenticated
    ? (session.value.session?.idleTimeoutSeconds ?? null)
    : null;
  if (!idleSeconds || idleSeconds <= 0 || idleLogoutInFlight) {
    return;
  }
  if (Date.now() - lastUserActivityAt >= idleSeconds * 1000) {
    idleLogoutInFlight = true;
    void handleLogout().finally(() => {
      idleLogoutInFlight = false;
    });
  }
}

function handleVisibilityChange(): void {
  if (document.visibilityState === "visible") {
    checkIdleTimeout();
  }
}

watch(
  () => session.value?.authenticated,
  (authed) => {
    if (authed) {
      lastUserActivityAt = Date.now();
    }
  },
);

onMounted(() => {
  setUnauthorizedHandler(handleUnauthorized);
  window.addEventListener("keydown", handleGlobalEsc);
  for (const evt of ACTIVITY_EVENTS) {
    window.addEventListener(evt, recordUserActivity, { passive: true });
  }
  document.addEventListener("visibilitychange", handleVisibilityChange);
  idleCheckTimer = setInterval(checkIdleTimeout, 15_000);
  void bootstrap();
});

onBeforeUnmount(() => {
  window.removeEventListener("keydown", handleGlobalEsc);
  for (const evt of ACTIVITY_EVENTS) {
    window.removeEventListener(evt, recordUserActivity);
  }
  document.removeEventListener("visibilitychange", handleVisibilityChange);
  if (idleCheckTimer !== null) {
    clearInterval(idleCheckTimer);
    idleCheckTimer = null;
  }
});
</script>

<template>
  <div v-if="loading || bootError || !schemaReady || !session?.authenticated" class="page">
    <div v-if="loading" class="card stack">
      <span class="skeleton-line" style="width: 35%"></span>
      <span class="skeleton-line" style="width: 65%"></span>
    </div>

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
      v-else
      :initialized="Boolean(session?.initialized)"
      @authenticated="handleAuthenticated"
    />
  </div>

  <div v-else class="page-wide">
    <div class="app-shell">
      <div
        v-if="mobileMenuOpen"
        class="drawer-backdrop"
        @click="mobileMenuOpen = false"
      />

      <aside class="sidebar" :class="{ open: mobileMenuOpen }" aria-label="主导航">
        <div class="sidebar-top">
          <div class="sidebar-header">
            <span class="brand-lockup">
              <img class="brand-logo" src="/favicon.svg" alt="" aria-hidden="true" />
              <strong class="brand">NexSub</strong>
            </span>
            <span v-if="session.maintenanceMode" class="badge badge-degraded">维护中</span>
          </div>

          <nav class="sidebar-nav">
            <div class="sidebar-group">
              <button
                type="button"
                class="sidebar-link"
                :class="{ active: activePage === 'overview' }"
                @click="handleSwitchPage('overview')"
              >
                <NavIcon name="overview" />
                <span>概览</span>
              </button>
            </div>

            <div v-for="group in NAV_GROUPS" :key="group.title" class="sidebar-group">
              <div class="sidebar-group-title">{{ group.title }}</div>
              <button
                v-for="item in group.items"
                :key="item.id"
                type="button"
                class="sidebar-link"
                :class="{ active: activePage === item.id }"
                @click="handleSwitchPage(item.id)"
              >
                <NavIcon :name="item.id" />
                <span>{{ item.label }}</span>
              </button>
            </div>
          </nav>
        </div>

        <div class="sidebar-footer">
          <button
            class="button button-small button-ghost"
            type="button"
            style="width: 100%"
            @click="handleLogout"
          >
            退出登录
          </button>
        </div>
      </aside>

      <main class="main-shell">
        <header class="mobile-topbar">
          <div class="row-gap">
            <button
              type="button"
              class="button button-small button-ghost"
              aria-label="打开导航菜单"
              @click="mobileMenuOpen = !mobileMenuOpen"
            >
              ☰
            </button>
            <span class="brand-lockup">
              <img class="brand-logo" src="/favicon.svg" alt="" aria-hidden="true" />
              <strong class="brand">NexSub</strong>
            </span>
            <span class="muted small">· {{ activePageLabel }}</span>
          </div>
          <span v-if="session.maintenanceMode" class="badge badge-degraded">只读维护</span>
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
      </main>
    </div>
  </div>
</template>
