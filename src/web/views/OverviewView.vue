<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { addDays } from "../../domain/cycles/calendar";
import type {
  AgendaKindFilter,
  AgendaTimelineItem,
  DashboardOverviewData,
  ReferenceDataBundle,
} from "../../shared/api";
import { ApiClientError, getReferenceData } from "../api/client";
import { formatMinorMoney } from "../api/s02";
import { getDashboardOverviewApi } from "../api/s05";
import FloatingNotice from "../components/FloatingNotice.vue";

const emit = defineEmits<{
  navigate: [
    tab: "overview" | "subscriptions" | "cars" | "bills" | "funds" | "finance" | "notifications" | "settings",
  ];
}>();

const loading = ref(false);
const errorMessage = ref<string | null>(null);
const data = ref<DashboardOverviewData | null>(null);
const refData = ref<ReferenceDataBundle | null>(null);
const nowMs = ref(Date.now());

const windowDays = ref<7 | 15 | 30>(30);
const agendaKind = ref<AgendaKindFilter>("all");

let relativeTimer: ReturnType<typeof setInterval> | null = null;

function localTodayStr(): string {
  return new Intl.DateTimeFormat("en-CA", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(nowMs.value));
}

function fmtMoney(minor: number, cur: string): string {
  return formatMinorMoney(minor, cur, refData.value?.currencies ?? [], {
    showCode: true,
  });
}

function fmtBase(minor: number | null, cur: string): string {
  if (minor === null) return "含未折算外币";
  return fmtMoney(minor, cur);
}

const relativeUpdatedText = computed(() => {
  if (!data.value) return "";
  const ts = new Date(data.value.generatedAt).getTime();
  if (Number.isNaN(ts)) return "刚刚更新";
  const diffSec = Math.max(0, Math.floor((nowMs.value - ts) / 1000));
  if (diffSec < 60) return "刚刚更新";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前更新`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours} 小时前更新`;
  const dt = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())} 更新`;
});

// KPI 1: 7 天内续费 & 合租收款（仅用真实日程数据）
const within7Stats = computed(() => {
  const list = data.value?.agenda ?? [];
  const today = localTodayStr();
  const plus7 = addDays(today, 7);
  let renewals = 0;
  let receivables = 0;
  for (const item of list) {
    if (item.date > plus7) continue;
    if (item.kind === "renewal") renewals += 1;
    else if (item.kind === "receivable") receivables += 1;
  }
  return { renewals, receivables };
});

// KPI 2: 待办与紧急待办
const highUrgencyCount = computed(
  () => (data.value?.todos ?? []).filter((t) => t.urgency === "high").length,
);

// KPI 3: 余额缺口账户
const shortfallAccounts = computed(() =>
  (data.value?.accountsOverview ?? []).filter(
    (a) => a.balanceEnabled && a.suggestedTopUpMinor > 0,
  ),
);

const shortfallSummaryText = computed(() => {
  const list = shortfallAccounts.value;
  if (list.length === 0) return "启用账户余额充足";
  if (list.length === 1) {
    const first = list[0];
    return first ? `建议充值 ${fmtMoney(first.suggestedTopUpMinor, first.currencyCode)}` : "";
  }
  const dates = list
    .map((a) => a.firstShortfallDate)
    .filter((d): d is string => Boolean(d))
    .sort();
  return dates[0] ? `最早 ${dates[0]} 出现缺口` : `共 ${list.length} 个账户需补充`;
});

// 日程按日期分组（今天 / 明天 / 具体日期），本地按 agendaKind 过滤而不影响顶部全量 KPI
const agendaGroups = computed(() => {
  const rawList = data.value?.agenda ?? [];
  const list =
    agendaKind.value === "all"
      ? rawList
      : rawList.filter((item) => item.kind === agendaKind.value);
  const today = localTodayStr();
  const tomorrow = addDays(today, 1);
  const map = new Map<string, AgendaTimelineItem[]>();
  for (const item of list) {
    const arr = map.get(item.date);
    if (arr) {
      arr.push(item);
    } else {
      map.set(item.date, [item]);
    }
  }
  return Array.from(map.entries()).map(([date, items]) => {
    const label =
      date === today
        ? `今天 · ${date}`
        : date === tomorrow
          ? `明天 · ${date}`
          : date;
    return { date, label, items };
  });
});

function agendaKindLabel(kind: AgendaTimelineItem["kind"]): string {
  switch (kind) {
    case "renewal":
      return "续费应付";
    case "receivable":
      return "合租收款";
    case "member_change":
      return "成员变动";
  }
}

let overviewSeq = 0;

async function loadOverview(): Promise<void> {
  const seq = ++overviewSeq;
  loading.value = true;
  errorMessage.value = null;
  try {
    const [overview, refs] = await Promise.all([
      getDashboardOverviewApi({
        windowDays: windowDays.value,
        agendaKind: "all",
      }),
      refData.value ? Promise.resolve(refData.value) : getReferenceData(),
    ]);
    if (seq !== overviewSeq) return;
    data.value = overview;
    refData.value = refs;
    nowMs.value = Date.now();
  } catch (err) {
    if (seq !== overviewSeq) return;
    errorMessage.value =
      err instanceof ApiClientError || err instanceof Error
        ? err.message
        : "概览加载失败";
  } finally {
    if (seq === overviewSeq) {
      loading.value = false;
    }
  }
}

onMounted(() => {
  relativeTimer = setInterval(() => {
    nowMs.value = Date.now();
  }, 30000);
  void loadOverview();
});

onBeforeUnmount(() => {
  if (relativeTimer !== null) {
    clearInterval(relativeTimer);
    relativeTimer = null;
  }
});
</script>

<template>
  <div class="stack">
    <FloatingNotice
      :error="errorMessage"
      :notice="null"
      @clear-error="errorMessage = null"
    />

    <!-- 顶部栏 -->
    <section class="card row-between">
      <div class="row-gap" style="flex-wrap: wrap">
        <h2 class="card-title">概览</h2>
        <span v-if="data" class="muted small">{{ relativeUpdatedText }}</span>
      </div>
      <div class="row-gap">
        <select v-model="windowDays" style="width: auto" @change="loadOverview">
          <option :value="7">未来 7 天</option>
          <option :value="15">未来 15 天</option>
          <option :value="30">未来 30 天</option>
        </select>
        <button class="button button-small button-ghost" type="button" :disabled="loading" @click="loadOverview">
          {{ loading ? "刷新中..." : "刷新" }}
        </button>
      </div>
    </section>

    <!-- 加载骨架屏 -->
    <template v-if="loading && !data">
      <div class="kpi-grid">
        <div v-for="n in 4" :key="n" class="kpi-card">
          <span class="skeleton-line" style="width: 48%"></span>
          <span class="skeleton-line" style="width: 68%; height: 1.4rem"></span>
          <span class="skeleton-line" style="width: 55%"></span>
        </div>
      </div>
      <div class="two-col">
        <section class="card stack">
          <span class="skeleton-line" style="width: 40%"></span>
          <span class="skeleton-line" style="width: 100%; height: 2.2rem"></span>
          <span class="skeleton-line" style="width: 92%; height: 2.2rem"></span>
        </section>
        <section class="card stack">
          <span class="skeleton-line" style="width: 40%"></span>
          <span class="skeleton-line" style="width: 100%; height: 2.2rem"></span>
          <span class="skeleton-line" style="width: 88%; height: 2.2rem"></span>
        </section>
      </div>
    </template>

    <section v-else-if="!data && errorMessage" class="card">
      <p class="notice">概览数据加载失败，请点击右上角「刷新」重试。</p>
    </section>

    <template v-else-if="data">
      <!-- 顶部 KPI 小卡片 -->
      <div class="kpi-grid">
        <div class="kpi-card">
          <span class="kpi-label">7 天内续费</span>
          <strong class="kpi-value">{{ within7Stats.renewals }} 笔</strong>
          <span class="kpi-sub">
            {{ within7Stats.receivables > 0 ? `另含 ${within7Stats.receivables} 笔合租收款` : "7 天内无待收合租" }}
          </span>
        </div>

        <div class="kpi-card">
          <span class="kpi-label">待处理事项</span>
          <strong class="kpi-value">{{ data.todosTotal }} 项</strong>
          <span class="kpi-sub">
            <span v-if="highUrgencyCount > 0" class="badge badge-err">含 {{ highUrgencyCount }} 项紧急</span>
            <template v-else>暂无紧急事项</template>
          </span>
        </div>

        <div class="kpi-card">
          <span class="kpi-label">余额缺口账户</span>
          <strong class="kpi-value">{{ shortfallAccounts.length }} 个</strong>
          <span class="kpi-sub">
            <span v-if="shortfallAccounts.length > 0" class="badge badge-degraded">
              {{ shortfallSummaryText }}
            </span>
            <template v-else>{{ shortfallSummaryText }}</template>
          </span>
        </div>

        <div class="kpi-card">
          <span class="kpi-label">本月净支出（{{ data.monthFinance.baseCurrency }}）</span>
          <strong class="kpi-value">
            {{ fmtBase(data.monthFinance.selfCostBaseMinor, data.monthFinance.baseCurrency) }}
          </strong>
          <span class="kpi-sub">
            支出 {{ fmtBase(data.monthFinance.costBase.totalMinor, data.monthFinance.baseCurrency) }}
            · 覆盖率
            {{
              data.monthFinance.coverageRatioPercent === null
                ? "-"
                : `${data.monthFinance.coverageRatioPercent}%`
            }}
          </span>
        </div>
      </div>

      <!-- 主内容两栏：左日程（什么时候） + 右待办（要做什么） -->
      <div class="two-col">
        <!-- 日程：按日期分组 -->
        <section class="card stack">
          <div class="card-header">
            <h3 class="card-title">近期日程（未来 {{ data.windowDays }} 天）</h3>
            <select v-model="agendaKind" style="width: auto">
              <option value="all">全部事件</option>
              <option value="renewal">续费应付</option>
              <option value="receivable">合租收款</option>
              <option value="member_change">成员变动</option>
            </select>
          </div>
          <p v-if="agendaGroups.length === 0" class="notice">
            未来 {{ data.windowDays }} 天内暂无日程安排。
          </p>
          <div v-else class="stack">
            <div v-for="grp in agendaGroups" :key="grp.date" class="agenda-group">
              <div class="agenda-date-header">{{ grp.label }}</div>
              <div v-for="ag in grp.items" :key="ag.id" class="list-item">
                <div class="row-gap" style="flex-wrap: wrap; min-width: 0; flex: 1">
                  <span class="badge badge-muted">{{ agendaKindLabel(ag.kind) }}</span>
                  <strong>{{ ag.title }}</strong>
                  <span v-if="ag.amountLabel" class="muted small tabular-nums">{{ ag.amountLabel }}</span>
                </div>
                <div class="row-gap" style="flex-shrink: 0">
                  <span class="badge badge-degraded">{{ ag.statusLabel }}</span>
                  <button
                    class="button button-small button-ghost"
                    type="button"
                    @click="emit('navigate', ag.targetTab)"
                  >
                    查看
                  </button>
                </div>
              </div>
            </div>
          </div>
        </section>

        <!-- 待办：按紧急度排序，讲要做什么 -->
        <section class="card stack">
          <div class="card-header">
            <h3 class="card-title">待处理事项（{{ data.todosTotal }}）</h3>
          </div>
          <p v-if="data.todos.length === 0" class="notice">暂无待处理事项。</p>
          <div v-else class="stack">
            <div v-for="t in data.todos" :key="t.id" class="list-item">
              <div style="min-width: 0; flex: 1">
                <div class="row-gap" style="flex-wrap: wrap">
                  <span
                    class="badge"
                    :class="
                      t.urgency === 'high'
                        ? 'badge-err'
                        : t.urgency === 'medium'
                          ? 'badge-degraded'
                          : 'badge-muted'
                    "
                  >
                    {{ t.urgency === "high" ? "紧急" : t.urgency === "medium" ? "待办" : "提示" }}
                  </span>
                  <strong>{{ t.title }}</strong>
                </div>
                <div class="muted small tabular-nums">{{ t.detail }}</div>
              </div>
              <button
                class="button button-small"
                :class="{ 'button-ghost': t.urgency !== 'high' }"
                type="button"
                @click="emit('navigate', t.targetTab)"
              >
                {{ t.urgency === "high" ? "立即处理" : "前往处理" }}
              </button>
            </div>
          </div>
        </section>
      </div>

      <!-- 订阅、合租与账户概览 -->
      <section class="card stack">
        <div class="card-header">
          <h3 class="card-title">业务与财务摘要（按账期分摊）</h3>
          <button
            class="button button-small button-ghost"
            type="button"
            @click="emit('navigate', 'finance')"
          >
            进入财务
          </button>
        </div>
        <dl class="grid">
          <div class="item">
            <dt>进行中订阅（个人 / 我开的车 / 我上的车）</dt>
            <dd>
              {{ data.subscriptionCounts.personal }} /
              {{ data.subscriptionCounts.sharedHost }} /
              {{ data.subscriptionCounts.sharedParticipant }}
            </dd>
          </div>
          <div class="item">
            <dt>本月支出 / 合租净收入 ({{ data.monthFinance.baseCurrency }})</dt>
            <dd>
              {{ fmtBase(data.monthFinance.costBase.totalMinor, data.monthFinance.baseCurrency) }}
              /
              {{ fmtBase(data.monthFinance.netIncomeBase.totalMinor, data.monthFinance.baseCurrency) }}
            </dd>
          </div>
          <div class="item">
            <dt>合租车 / 可用席位 / 待审收款申报</dt>
            <dd>
              {{ data.carSummary.activeCars }} 辆 /
              {{ data.carSummary.availableExternalSeats }} 席 /
              {{ data.carSummary.pendingClaimsCount }} 笔待审
            </dd>
          </div>
          <div class="item">
            <dt>待收应收 / 已逾期应收（按原币）</dt>
            <dd>
              <span v-if="data.carSummary.pendingReceivableByCurrency.length === 0">暂无待收</span>
              <span
                v-for="r in data.carSummary.pendingReceivableByCurrency"
                :key="r.currencyCode"
                style="margin-right: 0.55rem"
              >
                {{ fmtMoney(r.minor, r.currencyCode) }}
              </span>
              <template v-if="data.carSummary.overdueReceivableByCurrency.length > 0">
                · 逾期
                <span
                  v-for="r in data.carSummary.overdueReceivableByCurrency"
                  :key="r.currencyCode"
                  class="badge badge-err"
                  style="margin-left: 0.35rem"
                >
                  {{ fmtMoney(r.minor, r.currencyCode) }}
                </span>
              </template>
            </dd>
          </div>
        </dl>
      </section>

      <section class="card stack">
        <div class="card-header">
          <h3 class="card-title">账户资金与未来 {{ data.windowDays }} 天预测</h3>
          <button
            class="button button-small button-ghost"
            type="button"
            @click="emit('navigate', 'funds')"
          >
            前往资金
          </button>
        </div>
        <p v-if="data.accountsOverview.length === 0" class="notice">暂无启用中的账户。</p>
        <div v-else class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>账户</th>
                <th>币种</th>
                <th>当前余额</th>
                <th>预计支出</th>
                <th>余额状态 / 建议充值</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="a in data.accountsOverview" :key="a.accountId">
                <td>{{ a.name }}</td>
                <td>{{ a.currencyCode }}</td>
                <td>
                  {{
                    a.balanceEnabled && a.currentBalanceMinor !== null
                      ? fmtMoney(a.currentBalanceMinor, a.currencyCode)
                      : "未追踪余额"
                  }}
                </td>
                <td>
                  {{
                    a.balanceEnabled
                      ? fmtMoney(a.projectedOutflowMinor, a.currencyCode)
                      : "-"
                  }}
                </td>
                <td>
                  <span v-if="!a.balanceEnabled" class="muted">-</span>
                  <span v-else-if="a.suggestedTopUpMinor > 0" class="badge badge-degraded">
                    建议充值 {{ fmtMoney(a.suggestedTopUpMinor, a.currencyCode) }}（{{ a.firstShortfallDate }}）
                  </span>
                  <span v-else class="badge badge-ok">充足</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </template>
  </div>
</template>
