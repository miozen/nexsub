<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { addDays } from "../../domain/cycles/calendar";
import type {
  DashboardOverviewData,
  DerivedTodoItem,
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

const windowDays = ref<7 | 15 | 30>(7);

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

// KPI 2: 统一待处理事项中的紧急项计数
const highUrgencyCount = computed(
  () => unifiedActionRows.value.filter((r) => r.urgent).length,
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

interface UnifiedActionRow {
  key: string;
  dateLabel: string;
  dateBadgeClass: string;
  typeLabel: string;
  title: string;
  titlePrefix: string;
  highlightName: string | null;
  titleSuffix: string;
  detail: string;
  amountText: string;
  urgent: boolean;
  sortRank: number;
  sortDate: string;
  targetTab: DerivedTodoItem["targetTab"];
}

function splitHighlightedTitle(
  title: string,
  highlightName?: string | null,
): { titlePrefix: string; highlightName: string | null; titleSuffix: string } {
  if (!highlightName) {
    return { titlePrefix: title, highlightName: null, titleSuffix: "" };
  }
  const idx = title.indexOf(highlightName);
  if (idx === -1) {
    return { titlePrefix: title, highlightName: null, titleSuffix: "" };
  }
  return {
    titlePrefix: title.slice(0, idx),
    highlightName,
    titleSuffix: title.slice(idx + highlightName.length),
  };
}

function todoTypeLabel(kind: DerivedTodoItem["kind"]): string {
  switch (kind) {
    case "low_balance":
      return "充值";
    case "payable_due":
      return "付款";
    case "receivable_overdue":
      return "收款";
    case "claim_pending":
      return "审核";
    case "platform_removal":
      return "下车";
    case "system_anomaly":
      return "异常";
  }
}

function extractCoreEntityId(rawId: string, explicitEntityId?: string | null): string | null {
  if (explicitEntityId && explicitEntityId.trim().length > 0) {
    return explicitEntityId.trim();
  }
  const stripped = rawId.replace(/^(?:todo_pay_|todo_od_|todo_low_|ag_bill_|ag_lv_)/, "");
  if (stripped !== rawId && stripped.length > 0) {
    return stripped;
  }
  const m = /(bill_[a-zA-Z0-9_-]+|sub_[a-zA-Z0-9_-]+|acct_[a-zA-Z0-9_-]+|mship_[a-zA-Z0-9_-]+)/.exec(
    rawId,
  );
  return m?.[1] ?? null;
}

// 统一「待处理事项」表格数据源：合并 todos + 窗口内 agenda，自动去重，按紧急度与日期排序
const unifiedActionRows = computed<UnifiedActionRow[]>(() => {
  const overview = data.value;
  if (!overview) return [];

  const today = localTodayStr();
  const tomorrow = addDays(today, 1);
  const rows: UnifiedActionRow[] = [];
  const seenEntityIds = new Set<string>();
  const seenTitleDates = new Set<string>();

  const accountByName = new Map(
    overview.accountsOverview.map((a) => [a.name, a] as const),
  );
  const accountById = new Map(
    overview.accountsOverview.map((a) => [a.accountId, a] as const),
  );

  for (const t of overview.todos) {
    const coreId = extractCoreEntityId(t.id, t.entityId);
    if (coreId) seenEntityIds.add(coreId);
    if (t.dueDate) {
      seenTitleDates.add(`${t.title}|${t.dueDate}`);
    }

    const isOverdue = Boolean(t.dueDate && t.dueDate < today);
    const isUrgent = t.urgency === "high" || isOverdue;

    let dateLabel = "待处理";
    let dateBadgeClass = "badge-muted";
    if (isOverdue && t.dueDate) {
      dateLabel = `已逾期 · ${t.dueDate.slice(5)}`;
      dateBadgeClass = "badge-err";
    } else if (t.dueDate === today) {
      dateLabel = "今天";
      dateBadgeClass = isUrgent ? "badge-err" : "badge-degraded";
    } else if (t.dueDate === tomorrow) {
      dateLabel = "明天";
      dateBadgeClass = isUrgent ? "badge-err" : "badge-degraded";
    } else if (t.dueDate) {
      dateLabel = t.dueDate;
      dateBadgeClass = isUrgent ? "badge-err" : "badge-muted";
    } else if (isUrgent) {
      dateLabel = "紧急";
      dateBadgeClass = "badge-err";
    }

    let amountText = "-";
    if (t.kind === "low_balance") {
      const acct =
        (coreId ? accountById.get(coreId) : undefined) ??
        accountByName.get(t.title.replace(/^账户余额不足：/, "").trim());
      if (acct && acct.suggestedTopUpMinor > 0) {
        amountText = `建议充值 ${fmtMoney(acct.suggestedTopUpMinor, acct.currencyCode)}`;
      }
    }
    if (amountText === "-") {
      const amtMatch = /(?:待付|逾期|金额|建议充值)\s*([0-9.,]+\s*[A-Z]{3})/.exec(t.detail);
      if (amtMatch?.[1]) {
        amountText = amtMatch[1];
      }
    }

    const titleParts = splitHighlightedTitle(t.title, t.highlightName);
    rows.push({
      key: `todo:${t.id}`,
      dateLabel,
      dateBadgeClass,
      typeLabel: todoTypeLabel(t.kind),
      title: t.title,
      ...titleParts,
      detail: t.detail,
      amountText,
      urgent: isUrgent,
      sortRank: isUrgent ? 0 : t.urgency === "medium" ? 1 : 2,
      sortDate: t.dueDate ?? "0000-00-00",
      targetTab: t.targetTab,
    });
  }

  for (const ag of overview.agenda) {
    const coreId = extractCoreEntityId(ag.id, ag.entityId);
    if (coreId && seenEntityIds.has(coreId)) continue;
    if (seenTitleDates.has(`${ag.title}|${ag.date}`)) continue;

    const isOverdue = ag.date < today;
    const isSoon = ag.date <= tomorrow;
    let dateLabel = ag.date;
    let dateBadgeClass = "badge-muted";
    if (isOverdue) {
      dateLabel = `已逾期 · ${ag.date.slice(5)}`;
      dateBadgeClass = "badge-err";
    } else if (ag.date === today) {
      dateLabel = "今天";
      dateBadgeClass = "badge-degraded";
    } else if (ag.date === tomorrow) {
      dateLabel = "明天";
      dateBadgeClass = "badge-degraded";
    }

    const typeLabel =
      ag.kind === "renewal"
        ? "付款"
        : ag.kind === "receivable"
          ? "收款"
          : "下车";

    const titleParts = splitHighlightedTitle(ag.title, ag.highlightName);
    rows.push({
      key: `ag:${ag.id}`,
      dateLabel,
      dateBadgeClass,
      typeLabel,
      title: ag.title,
      ...titleParts,
      detail: ag.statusLabel,
      amountText: ag.amountLabel ?? "-",
      urgent: isOverdue,
      sortRank: isOverdue ? 0 : isSoon ? 1 : 2,
      sortDate: ag.date,
      targetTab: ag.targetTab,
    });
  }

  return rows.sort((a, b) => {
    if (a.sortRank !== b.sortRank) return a.sortRank - b.sortRank;
    return a.sortDate.localeCompare(b.sortDate);
  });
});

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
      <section class="card stack">
        <span class="skeleton-line" style="width: 32%"></span>
        <span class="skeleton-line" style="width: 100%; height: 2.2rem"></span>
        <span class="skeleton-line" style="width: 96%; height: 2.2rem"></span>
        <span class="skeleton-line" style="width: 90%; height: 2.2rem"></span>
      </section>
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
          <strong class="kpi-value">{{ unifiedActionRows.length }} 项</strong>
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

      <!-- 统一待处理事项表格（合并充值、付款、收款、审核、下车与系统异常） -->
      <section class="card stack">
        <div class="card-header">
          <div class="row-gap" style="flex-wrap: wrap">
            <h3 class="card-title">
              待处理事项（未来 {{ data.windowDays }} 天 · {{ unifiedActionRows.length }}）
            </h3>
            <span v-if="highUrgencyCount > 0" class="badge badge-err">
              {{ highUrgencyCount }} 项紧急
            </span>
          </div>
        </div>

        <p v-if="unifiedActionRows.length === 0" class="notice">
          未来 {{ data.windowDays }} 天内暂无待处理事项。
        </p>
        <div v-else class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>时间 / 状态</th>
                <th>类型</th>
                <th>事项说明</th>
                <th>金额 / 缺口</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in unifiedActionRows" :key="row.key">
                <td>
                  <span class="badge" :class="row.dateBadgeClass">{{ row.dateLabel }}</span>
                </td>
                <td>
                  <span class="badge badge-muted">{{ row.typeLabel }}</span>
                </td>
                <td>
                  <div>
                    <template v-if="row.highlightName">
                      <span class="action-title-prefix">{{ row.titlePrefix }}</span>
                      <span class="action-member-highlight">{{ row.highlightName }}</span>
                      <span v-if="row.titleSuffix">{{ row.titleSuffix }}</span>
                    </template>
                    <strong v-else>{{ row.title }}</strong>
                  </div>
                  <div v-if="row.detail" class="muted small">{{ row.detail }}</div>
                </td>
                <td class="tabular-nums">{{ row.amountText }}</td>
                <td>
                  <button
                    class="button button-small"
                    :class="{ 'button-ghost': !row.urgent }"
                    type="button"
                    @click="emit('navigate', row.targetTab)"
                  >
                    {{ row.urgent ? "立即处理" : "前往处理" }}
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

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
            <dt>进行中订阅（个人 / 开车 / 上车）</dt>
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

<style scoped>
.action-title-prefix {
  font-weight: 600;
}

.action-member-highlight {
  display: inline-block;
  padding: 0.06rem 0.45rem;
  border-radius: 5px;
  font-weight: 700;
  color: var(--accent);
  background: color-mix(in srgb, var(--accent) 14%, transparent);
}
</style>
