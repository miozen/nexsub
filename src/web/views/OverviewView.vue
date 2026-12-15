<script setup lang="ts">
import { onMounted, ref } from "vue";
import type {
  AgendaKindFilter,
  DashboardOverviewData,
  ReferenceDataBundle,
} from "../../shared/api";
import { ApiClientError, getReferenceData } from "../api/client";
import { formatMinorMoney } from "../api/s02";
import { getDashboardOverviewApi } from "../api/s05";

const emit = defineEmits<{
  navigate: [
    tab: "overview" | "subscriptions" | "cars" | "bills" | "funds" | "finance" | "notifications" | "settings",
  ];
}>();

const loading = ref(false);
const errorMessage = ref<string | null>(null);
const data = ref<DashboardOverviewData | null>(null);
const refData = ref<ReferenceDataBundle | null>(null);

const windowDays = ref<7 | 15 | 30>(30);
const agendaKind = ref<AgendaKindFilter>("all");

function fmtBase(minor: number | null, cur: string): string {
  if (minor === null) return "含未折算外币（见财务明细）";
  return formatMinorMoney(minor, cur, refData.value?.currencies ?? []);
}

async function loadOverview(): Promise<void> {
  loading.value = true;
  errorMessage.value = null;
  try {
    const [overview, refs] = await Promise.all([
      getDashboardOverviewApi({
        windowDays: windowDays.value,
        agendaKind: agendaKind.value,
      }),
      refData.value ? Promise.resolve(refData.value) : getReferenceData(),
    ]);
    data.value = overview;
    refData.value = refs;
  } catch (err) {
    errorMessage.value =
      err instanceof ApiClientError || err instanceof Error
        ? err.message
        : "首页概览加载失败";
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  void loadOverview();
});
</script>

<template>
  <div class="stack">
    <section class="card row-between">
      <div class="row-gap">
        <h2 class="card-title">首页待办与近期日程</h2>
        <span v-if="data" class="muted">生成于 {{ data.generatedAt }}</span>
      </div>
      <div class="row-gap">
        <select v-model="windowDays" style="width: auto" @change="loadOverview">
          <option :value="7">未来 7 天</option>
          <option :value="15">未来 15 天</option>
          <option :value="30">未来 30 天</option>
        </select>
        <button class="button button-small button-ghost" type="button" :disabled="loading" @click="loadOverview">
          {{ loading ? "刷新中..." : "手动刷新" }}
        </button>
      </div>
    </section>

    <div v-if="errorMessage" class="warn-box">
      概览查询失败：{{ errorMessage }}（不会伪造零值显示）
    </div>

    <template v-else-if="data">
      <!-- 1. 待办优先 -->
      <section class="card stack">
        <div class="card-header">
          <h3 class="card-title">派生业务待办（总计 {{ data.todosTotal }} 项）</h3>
        </div>
        <div v-if="data.todos.length === 0" class="notice">
          当前无待办或系统异常（业务状态变更后待办会自动消失）。
        </div>
        <div v-else class="stack">
          <div v-for="t in data.todos" :key="t.id" class="list-item">
            <div>
              <span
                class="badge"
                :class="t.urgency === 'high' ? 'badge-degraded' : 'badge-ok'"
              >
                {{ t.urgency === "high" ? "紧急" : t.urgency === "medium" ? "待办" : "提示" }}
              </span>
              <strong>{{ t.title }}</strong>
              <div class="muted">{{ t.detail }}</div>
            </div>
            <button
              class="button button-small button-ghost"
              type="button"
              @click="emit('navigate', t.targetTab)"
            >
              前往处理
            </button>
          </div>
        </div>
      </section>

      <!-- 2. 近期日程时间轴 -->
      <section class="card stack">
        <div class="card-header">
          <h3 class="card-title">未来 {{ data.windowDays }} 天日程（{{ data.agenda.length }}）</h3>
          <select v-model="agendaKind" style="width: auto" @change="loadOverview">
            <option value="all">全部事件</option>
            <option value="renewal">续费应付</option>
            <option value="receivable">合租收款</option>
            <option value="member_change">成员变动</option>
          </select>
        </div>
        <div v-if="data.agenda.length === 0" class="muted">
          未来 {{ data.windowDays }} 天内暂无待处理日程。
        </div>
        <div v-else class="stack">
          <div v-for="ag in data.agenda" :key="ag.id" class="list-item">
            <div>
              <code>{{ ag.date }}</code> · <strong>{{ ag.title }}</strong>
              <span v-if="ag.amountLabel" class="muted"> · {{ ag.amountLabel }}</span>
            </div>
            <button
              class="button button-small button-ghost"
              type="button"
              @click="emit('navigate', ag.targetTab)"
            >
              {{ ag.statusLabel }}
            </button>
          </div>
        </div>
      </section>

      <!-- 3. 订阅、合租与本月财务摘要 -->
      <section class="card stack">
        <div class="card-header">
          <h3 class="card-title">订阅、合租与本月财务摘要（账期分摊）</h3>
          <button
            class="button button-small button-ghost"
            type="button"
            @click="emit('navigate', 'finance')"
          >
            进入财务分析
          </button>
        </div>
        <dl class="grid">
          <div class="item">
            <dt>进行中订阅（个人 / 自建 / 参与）</dt>
            <dd>
              {{ data.subscriptionCounts.personal }} /
              {{ data.subscriptionCounts.sharedHost }} /
              {{ data.subscriptionCounts.sharedParticipant }}
            </dd>
          </div>
          <div class="item">
            <dt>本月成本 / 合租净收入 / 自担成本 ({{ data.monthFinance.baseCurrency }})</dt>
            <dd>
              成本 {{ fmtBase(data.monthFinance.costBase.totalMinor, data.monthFinance.baseCurrency) }}
              <span v-if="data.monthFinance.costBase.inferredMinor > 0" class="muted">
                (含推定 {{ fmtBase(data.monthFinance.costBase.inferredMinor, data.monthFinance.baseCurrency) }})
              </span>
              · 收入 {{ fmtBase(data.monthFinance.netIncomeBase.totalMinor, data.monthFinance.baseCurrency) }}
              · 自担 {{ fmtBase(data.monthFinance.selfCostBaseMinor, data.monthFinance.baseCurrency) }}
            </dd>
          </div>
          <div class="item">
            <dt>成本覆盖率</dt>
            <dd>
              {{
                data.monthFinance.coverageRatioPercent === null
                  ? "不适用（成本为 0 或未完整折算）"
                  : `${data.monthFinance.coverageRatioPercent}%`
              }}
            </dd>
          </div>
          <div class="item">
            <dt>活跃车 / 可用对外席位 / 待审核申报</dt>
            <dd>
              {{ data.carSummary.activeCars }} 辆 /
              {{ data.carSummary.availableExternalSeats }} 席 /
              {{ data.carSummary.pendingClaimsCount }} 笔待审
            </dd>
          </div>
          <div class="item">
            <dt>待收应收（按原币）</dt>
            <dd>
              <span v-if="data.carSummary.pendingReceivableByCurrency.length === 0">暂无待收</span>
              <span v-for="r in data.carSummary.pendingReceivableByCurrency" :key="r.currencyCode" style="margin-right: 0.75rem">
                {{ formatMinorMoney(r.minor, r.currencyCode, refData?.currencies ?? []) }}
              </span>
            </dd>
          </div>
          <div class="item">
            <dt>已逾期应收（按原币）</dt>
            <dd>
              <span v-if="data.carSummary.overdueReceivableByCurrency.length === 0">无逾期</span>
              <span v-for="r in data.carSummary.overdueReceivableByCurrency" :key="r.currencyCode" style="margin-right: 0.75rem">
                {{ formatMinorMoney(r.minor, r.currencyCode, refData?.currencies ?? []) }}
              </span>
            </dd>
          </div>
        </dl>
      </section>

      <!-- 4. 账户资金与缺口概览 -->
      <section class="card stack">
        <div class="card-header">
          <h3 class="card-title">账户资金与 {{ data.windowDays }} 天预测</h3>
          <button
            class="button button-small button-ghost"
            type="button"
            @click="emit('navigate', 'funds')"
          >
            前往资金管理
          </button>
        </div>
        <div v-if="data.accountsOverview.length === 0" class="muted">暂无启用账户。</div>
        <div v-else class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>账户</th>
                <th>币种</th>
                <th>当前账面余额</th>
                <th>预测支出</th>
                <th>建议补充 / 首次缺口</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="a in data.accountsOverview" :key="a.accountId">
                <td>{{ a.name }}</td>
                <td>{{ a.currencyCode }}</td>
                <td>
                  {{
                    a.balanceEnabled && a.currentBalanceMinor !== null
                      ? formatMinorMoney(a.currentBalanceMinor, a.currencyCode, refData?.currencies ?? [])
                      : "未启用余额管理"
                  }}
                </td>
                <td>
                  {{
                    a.balanceEnabled
                      ? formatMinorMoney(a.projectedOutflowMinor, a.currencyCode, refData?.currencies ?? [])
                      : "-"
                  }}
                </td>
                <td>
                  <span v-if="!a.balanceEnabled" class="muted">-</span>
                  <span v-else-if="a.suggestedTopUpMinor > 0" class="badge badge-degraded">
                    缺 {{ formatMinorMoney(a.suggestedTopUpMinor, a.currencyCode, refData?.currencies ?? []) }}
                    ({{ a.firstShortfallDate }})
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
