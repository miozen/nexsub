<script setup lang="ts">
import { computed, onMounted, reactive, ref } from "vue";
import type {
  BusinessType,
  FinanceBasis,
  FinanceDimensionRow,
  FinanceForecastMonthItem,
  FinanceGranularity,
  FinancialReportData,
  PaymentAccountItem,
  ReferenceDataBundle,
} from "../../shared/api";
import { ApiClientError, getReferenceData } from "../api/client";
import { formatMinorMoney } from "../api/s02";
import { listAccountsApi } from "../api/s03";
import { getFinancialReportApi } from "../api/s05";
import DateInput from "../components/DateInput.vue";
import FloatingNotice from "../components/FloatingNotice.vue";

type FinanceTab = "summary" | "dimensions" | "forecast";
const activeTab = ref<FinanceTab>("summary");
const showFilters = ref(false);
const showEmptyBuckets = ref(false);

const loading = ref(false);
const errorMessage = ref<string | null>(null);
const report = ref<FinancialReportData | null>(null);
const refData = ref<ReferenceDataBundle | null>(null);
const accounts = ref<PaymentAccountItem[]>([]);
let reportSeq = 0;

const filters = reactive({
  basis: "accrual" as FinanceBasis,
  granularity: "month" as FinanceGranularity,
  startDate: "",
  endDate: "",
  forecastMonths: 6,
  platformId: "",
  categoryId: "",
  businessType: "" as "" | BusinessType,
  accountId: "",
});

function fmtMoney(minor: number, cur: string): string {
  return formatMinorMoney(minor, cur, refData.value?.currencies ?? [], {
    showCode: true,
  });
}

function fmtBase(minor: number | null, cur: string): string {
  if (minor === null) return "-";
  return fmtMoney(minor, cur);
}

const visibleBuckets = computed(() => {
  const all = report.value?.buckets ?? [];
  if (showEmptyBuckets.value) return all;
  return all.filter(
    (b) =>
      b.costBase.totalMinor !== 0 ||
      b.netIncomeBase.totalMinor !== 0 ||
      b.rechargeBaseMinor !== 0 ||
      b.incompleteConversion,
  );
});

const summaryNetSpendMinor = computed<number | null>(() => {
  const s = report.value?.summary;
  if (!s) return null;
  if (s.selfCostBaseMinor !== null) return s.selfCostBaseMinor;
  return s.costBase.totalMinor - s.netIncomeBase.totalMinor;
});

function dimensionNetSpend(row: FinanceDimensionRow, baseCurrency: string): string {
  if (row.baseCostMinor === null && row.baseIncomeMinor === null) return "-";
  return fmtMoney((row.baseCostMinor ?? 0) - (row.baseIncomeMinor ?? 0), baseCurrency);
}

const dimensionSections = computed(() => {
  const rep = report.value;
  if (!rep) return [];
  return [
    { key: "platform", title: "按平台统计", rows: rep.byPlatform },
    { key: "category", title: "按分类统计", rows: rep.byCategory },
    { key: "businessType", title: "按业务类型统计", rows: rep.byBusinessType },
    { key: "account", title: "按支付账户统计", rows: rep.byAccount },
  ];
});

function formatGranularityLabel(g: FinanceGranularity): string {
  switch (g) {
    case "month":
      return "按月";
    case "quarter":
      return "按季";
    case "year":
      return "按年";
  }
}

function formatUnconvertedForecast(item: FinanceForecastMonthItem): string {
  if (!item.incompleteConversion) return "";
  const parts: string[] = [];
  for (const [cur, minor] of Object.entries(item.unconvertedCostByCurrency)) {
    if (minor !== 0) {
      parts.push(`支出 ${fmtMoney(minor, cur)}`);
    }
  }
  for (const [cur, minor] of Object.entries(item.unconvertedIncomeByCurrency)) {
    if (minor !== 0) {
      parts.push(`应收 ${fmtMoney(minor, cur)}`);
    }
  }
  return parts.length > 0 ? parts.join(" · ") : "含未折算项";
}

function resetFilters(): void {
  filters.basis = "accrual";
  filters.granularity = "month";
  filters.startDate = "";
  filters.endDate = "";
  filters.forecastMonths = 6;
  filters.platformId = "";
  filters.categoryId = "";
  filters.businessType = "";
  filters.accountId = "";
  void loadReport();
}

async function loadReport(): Promise<void> {
  const seq = ++reportSeq;
  loading.value = true;
  errorMessage.value = null;
  try {
    const [rep, refs, accts] = await Promise.all([
      getFinancialReportApi({
        basis: filters.basis,
        granularity: filters.granularity,
        startDate: filters.startDate || undefined,
        endDate: filters.endDate || undefined,
        forecastMonths: filters.forecastMonths,
        platformId: filters.platformId || undefined,
        categoryId: filters.categoryId || undefined,
        businessType: filters.businessType || undefined,
        accountId: filters.accountId || undefined,
      }),
      refData.value ? Promise.resolve(refData.value) : getReferenceData(),
      accounts.value.length > 0 ? Promise.resolve(accounts.value) : listAccountsApi(),
    ]);
    if (seq !== reportSeq) return;
    report.value = rep;
    refData.value = refs;
    accounts.value = accts;
    if (!filters.startDate) filters.startDate = rep.startDate;
    if (!filters.endDate) filters.endDate = rep.endDate;
  } catch (err) {
    if (seq !== reportSeq) return;
    errorMessage.value =
      err instanceof ApiClientError || err instanceof Error ? err.message : "财务统计加载失败";
  } finally {
    if (seq === reportSeq) {
      loading.value = false;
    }
  }
}

onMounted(() => {
  void loadReport();
});
</script>

<template>
  <div class="stack">
    <FloatingNotice
      :error="errorMessage"
      :notice="null"
      @clear-error="errorMessage = null"
    />

    <!-- 顶部子页签 + 快捷控制 -->
    <div class="row-between">
      <div class="tabs" role="tablist">
        <button
          type="button"
          class="tab"
          :class="{ 'tab-active': activeTab === 'summary' }"
          @click="activeTab = 'summary'"
        >
          收支概览与趋势
        </button>
        <button
          type="button"
          class="tab"
          :class="{ 'tab-active': activeTab === 'dimensions' }"
          @click="activeTab = 'dimensions'"
        >
          维度分析
        </button>
        <button
          type="button"
          class="tab"
          :class="{ 'tab-active': activeTab === 'forecast' }"
          @click="activeTab = 'forecast'"
        >
          未来预测
        </button>
      </div>

      <div class="actions-row">
        <select v-model="filters.basis" style="width: auto" @change="loadReport">
          <option value="accrual">按月均摊</option>
          <option value="cash">按实际收付日</option>
        </select>
        <button
          class="button button-small button-ghost"
          type="button"
          @click="showFilters = !showFilters"
        >
          {{ showFilters ? "收起筛选" : "更多筛选" }}
        </button>
        <button class="button button-small" type="button" :disabled="loading" @click="loadReport">
          {{ loading ? "计算中..." : "刷新" }}
        </button>
      </div>
    </div>

    <!-- 按需展开的高级筛选 -->
    <section v-if="showFilters" class="card stack">
      <div class="card-header">
        <h3 class="card-title">筛选条件</h3>
        <button class="button button-small button-ghost" type="button" :disabled="loading" @click="resetFilters">
          重置筛选
        </button>
      </div>
      <div class="form-grid">
        <label class="field">
          <span>趋势粒度</span>
          <select v-model="filters.granularity" @change="loadReport">
            <option value="month">按月</option>
            <option value="quarter">按季</option>
            <option value="year">按年</option>
          </select>
        </label>
        <label class="field">
          <span>开始日期</span>
          <DateInput v-model="filters.startDate" @change="loadReport" />
        </label>
        <label class="field">
          <span>结束日期</span>
          <DateInput v-model="filters.endDate" @change="loadReport" />
        </label>
        <label class="field">
          <span>所属平台</span>
          <select v-model="filters.platformId" @change="loadReport">
            <option value="">全部平台</option>
            <option v-for="p in refData?.platforms ?? []" :key="p.id" :value="p.id">{{ p.name }}</option>
          </select>
        </label>
        <label class="field">
          <span>订阅分类</span>
          <select v-model="filters.categoryId" @change="loadReport">
            <option value="">全部分类</option>
            <option v-for="c in refData?.categories ?? []" :key="c.id" :value="c.id">{{ c.name }}</option>
          </select>
        </label>
        <label class="field">
          <span>业务类型</span>
          <select v-model="filters.businessType" @change="loadReport">
            <option value="">全部类型</option>
            <option value="personal">个人订阅</option>
            <option value="shared_host">我开的车</option>
            <option value="shared_participant">我上的车</option>
          </select>
        </label>
        <label class="field">
          <span>支付账户</span>
          <select v-model="filters.accountId" @change="loadReport">
            <option value="">全部账户</option>
            <option v-for="a in accounts" :key="a.id" :value="a.id">{{ a.name }} ({{ a.currencyCode }})</option>
          </select>
        </label>
      </div>
    </section>

    <!-- 加载骨架 -->
    <div v-if="loading && !report" class="kpi-grid">
      <div v-for="n in 4" :key="n" class="kpi-card">
        <span class="skeleton-line" style="width: 45%" />
        <span class="skeleton-line" style="width: 75%; height: 1.35rem; margin-top: 0.25rem" />
        <span class="skeleton-line" style="width: 60%; margin-top: 0.2rem" />
      </div>
    </div>

    <section v-else-if="!report && errorMessage" class="card">
      <p class="notice">财务统计加载失败，请点击右上角「刷新」重试。</p>
    </section>

    <template v-else-if="report">
      <!-- 顶部核心指标 KPI（直接展示已折算金额 + 缺失汇率提醒角标） -->
      <div class="kpi-grid">
        <div class="kpi-card">
          <span class="kpi-label">订阅支出（{{ report.baseCurrency }}）</span>
          <strong class="kpi-value">
            {{ fmtMoney(report.summary.costBase.totalMinor, report.baseCurrency) }}
          </strong>
          <span class="kpi-sub">
            <span v-if="report.summary.incompleteConversion" class="badge badge-degraded">
              部分历史人民币成本未知
            </span>
            <template v-else>
              人工 {{ fmtMoney(report.summary.costBase.verifiedMinor, report.baseCurrency) }}
              · 自动 {{ fmtMoney(report.summary.costBase.inferredMinor, report.baseCurrency) }}
            </template>
          </span>
        </div>

        <div class="kpi-card">
          <span class="kpi-label">合租收入（{{ report.baseCurrency }}）</span>
          <strong class="kpi-value">
            {{ fmtMoney(report.summary.netIncomeBase.totalMinor, report.baseCurrency) }}
          </strong>
          <span class="kpi-sub">
            <span v-if="report.summary.incompleteConversion" class="badge badge-degraded">部分历史成本或收入未知</span>
            人工 {{ fmtMoney(report.summary.netIncomeBase.verifiedMinor, report.baseCurrency) }}
            · 群自报 {{ fmtMoney(report.summary.netIncomeBase.selfReportedMinor, report.baseCurrency) }}
          </span>
        </div>

        <div class="kpi-card">
          <span class="kpi-label">净支出（{{ report.baseCurrency }}）</span>
          <strong class="kpi-value">
            {{ fmtBase(summaryNetSpendMinor, report.baseCurrency) }}
          </strong>
          <span class="kpi-sub">
            合租回血比例：{{ report.summary.coverageRatioPercent === null ? "-" : `${report.summary.coverageRatioPercent}%` }}
          </span>
        </div>

        <div class="kpi-card">
          <span class="kpi-label">账户充值（{{ report.baseCurrency }}）</span>
          <strong class="kpi-value">
            {{ fmtMoney(report.summary.rechargeBaseMinor, report.baseCurrency) }}
          </strong>
          <span class="kpi-sub">
            <span v-if="report.summary.incompleteConversion" class="badge badge-degraded">
              部分历史成本待核实
            </span>
            <template v-else>充值不重复计入订阅支出</template>
          </span>
        </div>
      </div>

      <!-- Tab 1: 收支概览与趋势 -->
      <template v-if="activeTab === 'summary'">
        <section class="card stack">
          <div class="card-header">
            <div>
              <h3 class="card-title">期间收支趋势（{{ formatGranularityLabel(report.granularity) }} · {{ report.baseCurrency }}）</h3>
              <p class="subtitle">区间 {{ report.startDate }} ～ {{ report.endDate }}，外币按账户加权平均汇率折算。</p>
            </div>
            <label class="row-gap small muted" style="cursor: pointer">
              <input v-model="showEmptyBuckets" type="checkbox" style="width: auto" />
              <span>显示无收支月份</span>
            </label>
          </div>

          <p v-if="visibleBuckets.length === 0" class="notice">当前区间暂无收支记录。</p>
          <div v-else class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>期间</th>
                  <th>订阅支出</th>
                  <th>合租收入</th>
                  <th>净支出</th>
                  <th>合租回血</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="b in visibleBuckets" :key="b.bucketKey">
                  <td>
                    <strong>{{ b.label }}</strong>
                    <span
                      v-if="b.incompleteConversion"
                      class="badge badge-degraded"
                      style="margin-left: 0.35rem"
                    >
                      含未折算外币
                    </span>
                  </td>
                  <td>{{ fmtMoney(b.costBase.totalMinor, b.baseCurrency) }}</td>
                  <td>{{ fmtMoney(b.netIncomeBase.totalMinor, b.baseCurrency) }}</td>
                  <td>
                    <strong>
                      {{
                        fmtMoney(
                          b.selfCostBaseMinor ?? (b.costBase.totalMinor - b.netIncomeBase.totalMinor),
                          b.baseCurrency,
                        )
                      }}
                    </strong>
                  </td>
                  <td>
                    <span v-if="b.coverageRatioPercent !== null" class="badge badge-ok">
                      {{ b.coverageRatioPercent }}%
                    </span>
                    <span v-else class="muted">-</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <section v-if="report.summary.byNativeCurrency.length > 0" class="card stack">
          <div class="card-header">
            <div>
              <h3 class="card-title">原币种明细（{{ report.summary.byNativeCurrency.length }}）</h3>
              <p class="subtitle">各币种原始发生额，便于与外币账户流水核对。</p>
            </div>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>币种</th>
                  <th>订阅支出</th>
                  <th>合租收入</th>
                  <th>净支出</th>
                  <th>账户充值</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="c in report.summary.byNativeCurrency" :key="c.currencyCode">
                  <td><strong>{{ c.currencyCode }}</strong></td>
                  <td>{{ fmtMoney(c.cost.totalMinor, c.currencyCode) }}</td>
                  <td>{{ fmtMoney(c.netIncome.totalMinor, c.currencyCode) }}</td>
                  <td><strong>{{ fmtMoney(c.selfCostMinor, c.currencyCode) }}</strong></td>
                  <td>{{ c.rechargeMinor > 0 ? fmtMoney(c.rechargeMinor, c.currencyCode) : "-" }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>
      </template>

      <!-- Tab 2: 维度分析 -->
      <template v-else-if="activeTab === 'dimensions'">
        <div class="two-col">
          <section v-for="sec in dimensionSections" :key="sec.key" class="card stack">
            <h3 class="card-title">{{ sec.title }}（{{ sec.rows.length }}）</h3>
            <p v-if="sec.rows.length === 0" class="muted small">暂无数据</p>
            <div v-else class="table-wrap">
              <table class="data-table">
                <thead>
                  <tr>
                    <th>名称</th>
                    <th>支出</th>
                    <th>合租收入</th>
                    <th>净支出</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="d in sec.rows" :key="d.dimensionId">
                    <td>
                      <strong>{{ d.dimensionName }}</strong>
                      <div v-if="d.unconvertedSummary.length > 0" class="muted small">
                        未折算：{{ d.unconvertedSummary.join("；") }}
                      </div>
                    </td>
                    <td>{{ fmtBase(d.baseCostMinor, report.baseCurrency) }}</td>
                    <td>{{ fmtBase(d.baseIncomeMinor, report.baseCurrency) }}</td>
                    <td><strong>{{ dimensionNetSpend(d, report.baseCurrency) }}</strong></td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>
        </div>
      </template>

      <!-- Tab 3: 未来预测 -->
      <template v-else>
        <section class="card stack">
          <div class="card-header">
            <div>
              <h3 class="card-title">未来 {{ report.forecast.length }} 个月预计收支（{{ report.baseCurrency }}）</h3>
              <p class="subtitle">基于当前在用订阅与合租周期，按最新加权平均汇率推算。</p>
            </div>
            <div class="row-gap">
              <select v-model.number="filters.forecastMonths" style="width: auto" @change="loadReport">
                <option :value="3">未来 3 个月</option>
                <option :value="6">未来 6 个月</option>
                <option :value="12">未来 12 个月</option>
              </select>
            </div>
          </div>

          <p v-if="report.forecast.length === 0" class="notice">暂无未来收支预测。</p>
          <div v-else class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>月份</th>
                  <th>预计支出</th>
                  <th>预计合租收入</th>
                  <th>预计净支出</th>
                  <th>外币提示</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="f in report.forecast" :key="f.monthKey">
                  <td><strong>{{ f.monthKey }}</strong></td>
                  <td>{{ fmtBase(f.projectedCostBaseMinor, f.baseCurrency) }}</td>
                  <td>{{ fmtBase(f.projectedIncomeBaseMinor, f.baseCurrency) }}</td>
                  <td>
                    <strong v-if="f.projectedCostBaseMinor !== null && f.projectedIncomeBaseMinor !== null">
                      {{ fmtMoney(f.projectedCostBaseMinor - f.projectedIncomeBaseMinor, f.baseCurrency) }}
                    </strong>
                    <span v-else class="muted">-</span>
                  </td>
                  <td>
                    <span v-if="formatUnconvertedForecast(f)" class="badge badge-degraded">
                      {{ formatUnconvertedForecast(f) }}
                    </span>
                    <span v-else class="muted">-</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>
      </template>
    </template>
  </div>
</template>
