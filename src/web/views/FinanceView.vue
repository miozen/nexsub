<script setup lang="ts">
import { onMounted, reactive, ref } from "vue";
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
import FloatingNotice from "../components/FloatingNotice.vue";

type FinanceTab = "summary" | "dimensions" | "forecast";
const activeTab = ref<FinanceTab>("summary");
const showFilters = ref(false);

const loading = ref(false);
const errorMessage = ref<string | null>(null);
const report = ref<FinancialReportData | null>(null);
const refData = ref<ReferenceDataBundle | null>(null);
const accounts = ref<PaymentAccountItem[]>([]);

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
  if (minor === null) return "含未折算外币";
  return fmtMoney(minor, cur);
}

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

function formatDimensionValues(row: FinanceDimensionRow, baseCurrency: string): string {
  const parts: string[] = [];
  if (row.baseCostMinor !== null) {
    parts.push(`支出 ${fmtMoney(row.baseCostMinor, baseCurrency)}`);
  }
  if (row.baseIncomeMinor !== null) {
    parts.push(`收入 ${fmtMoney(row.baseIncomeMinor, baseCurrency)}`);
  }
  if (row.unconvertedSummary.length > 0) {
    parts.push(`未折算：${row.unconvertedSummary.join("；")}`);
  }
  return parts.length > 0 ? parts.join(" · ") : "暂无金额";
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
    report.value = rep;
    refData.value = refs;
    accounts.value = accts;
    if (!filters.startDate) filters.startDate = rep.startDate;
    if (!filters.endDate) filters.endDate = rep.endDate;
  } catch (err) {
    errorMessage.value =
      err instanceof ApiClientError || err instanceof Error ? err.message : "财务统计加载失败";
  } finally {
    loading.value = false;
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
          <option value="accrual">按服务周期分摊</option>
          <option value="cash">按实际收付日期</option>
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
          <input v-model="filters.startDate" type="date" />
        </label>
        <label class="field">
          <span>结束日期</span>
          <input v-model="filters.endDate" type="date" />
        </label>
        <label class="field">
          <span>预测月数（1–12）</span>
          <input v-model.number="filters.forecastMonths" type="number" min="1" max="12" />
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
      <!-- 顶部人民币核心指标 KPI -->
      <div class="kpi-grid">
        <div class="kpi-card">
          <span class="kpi-label">订阅总支出（{{ report.baseCurrency }}）</span>
          <strong class="kpi-value">
            {{ fmtBase(report.summary.incompleteConversion ? null : report.summary.costBase.totalMinor, report.baseCurrency) }}
          </strong>
          <span class="kpi-sub">
            已核实 {{ fmtBase(report.summary.costBase.verifiedMinor, report.baseCurrency) }}
            · 自动记账 {{ fmtBase(report.summary.costBase.inferredMinor, report.baseCurrency) }}
          </span>
        </div>

        <div class="kpi-card">
          <span class="kpi-label">合租净收入（{{ report.baseCurrency }}）</span>
          <strong class="kpi-value">
            {{ fmtBase(report.summary.incompleteConversion ? null : report.summary.netIncomeBase.totalMinor, report.baseCurrency) }}
          </strong>
          <span class="kpi-sub">
            已核实 {{ fmtBase(report.summary.netIncomeBase.verifiedMinor, report.baseCurrency) }}
            · 成员自报 {{ fmtBase(report.summary.netIncomeBase.selfReportedMinor, report.baseCurrency) }}
          </span>
        </div>

        <div class="kpi-card">
          <span class="kpi-label">实际自担净支出（{{ report.baseCurrency }}）</span>
          <strong class="kpi-value">
            {{ fmtBase(report.summary.selfCostBaseMinor, report.baseCurrency) }}
          </strong>
          <span class="kpi-sub">
            成本覆盖率：{{ report.summary.coverageRatioPercent === null ? "不适用" : `${report.summary.coverageRatioPercent}%` }}
          </span>
        </div>

        <div class="kpi-card">
          <span class="kpi-label">期间账户充值（{{ report.baseCurrency }}）</span>
          <strong class="kpi-value">
            {{ fmtBase(report.summary.rechargeBaseMinor, report.baseCurrency) }}
          </strong>
          <span class="kpi-sub">
            <span v-if="report.summary.incompleteConversion" class="badge badge-degraded">
              部分外币待设汇率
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
              <p class="subtitle">统计区间：{{ report.startDate }} 至 {{ report.endDate }}，外币按账户实时加权平均汇率折算。</p>
            </div>
          </div>

          <div v-if="report.buckets.length === 0" class="muted">当前区间暂无收支数据。</div>
          <div v-else class="stack">
            <div v-for="b in report.buckets" :key="b.bucketKey" class="list-item">
              <div class="stack" style="gap: 0.2rem; flex: 1; min-width: 0">
                <div class="row-gap" style="flex-wrap: wrap">
                  <strong class="tabular-nums">{{ b.label }}</strong>
                  <span v-if="b.coverageRatioPercent !== null" class="badge badge-ok">
                    覆盖率 {{ b.coverageRatioPercent }}%
                  </span>
                  <span v-if="b.incompleteConversion" class="badge badge-degraded">
                    含未折算外币
                  </span>
                </div>
                <div class="muted small tabular-nums">
                  支出 {{ fmtBase(b.incompleteConversion ? null : b.costBase.totalMinor, b.baseCurrency) }}
                  · 合租收入 {{ fmtBase(b.incompleteConversion ? null : b.netIncomeBase.totalMinor, b.baseCurrency) }}
                  <template v-if="b.rechargeBaseMinor > 0">
                    · 充值 {{ fmtBase(b.rechargeBaseMinor, b.baseCurrency) }}
                  </template>
                </div>
              </div>
              <div class="tabular-nums" style="text-align: right; flex-shrink: 0">
                <div class="muted small">自担净支出</div>
                <strong>{{ fmtBase(b.selfCostBaseMinor, b.baseCurrency) }}</strong>
              </div>
            </div>
          </div>
        </section>

        <section v-if="report.summary.byNativeCurrency.length > 0" class="card stack">
          <div class="card-header">
            <div>
              <h3 class="card-title">原币种明细（{{ report.summary.byNativeCurrency.length }}）</h3>
              <p class="subtitle">保留各币种原始发生额，便于与外币账户流水核对。</p>
            </div>
          </div>
          <div class="stack">
            <div v-for="c in report.summary.byNativeCurrency" :key="c.currencyCode" class="list-item">
              <div class="stack" style="gap: 0.2rem; flex: 1; min-width: 0">
                <div class="row-gap" style="flex-wrap: wrap">
                  <strong>{{ c.currencyCode }}</strong>
                  <span class="badge badge-muted">原币净支出 {{ fmtMoney(c.selfCostMinor, c.currencyCode) }}</span>
                </div>
                <div class="muted small tabular-nums">
                  支出 {{ fmtMoney(c.cost.totalMinor, c.currencyCode) }}
                  · 收入 {{ fmtMoney(c.netIncome.totalMinor, c.currencyCode) }}
                  <template v-if="c.rechargeMinor > 0">
                    · 充值 {{ fmtMoney(c.rechargeMinor, c.currencyCode) }}
                  </template>
                </div>
              </div>
            </div>
          </div>
        </section>
      </template>

      <!-- Tab 2: 维度分析 -->
      <template v-else-if="activeTab === 'dimensions'">
        <div class="two-col">
          <section class="card stack">
            <h3 class="card-title">按平台统计（{{ report.byPlatform.length }}）</h3>
            <p v-if="report.byPlatform.length === 0" class="muted small">暂无数据</p>
            <div v-else class="stack">
              <div v-for="d in report.byPlatform" :key="d.dimensionId" class="list-item">
                <strong>{{ d.dimensionName }}</strong>
                <span class="muted small tabular-nums">{{ formatDimensionValues(d, report.baseCurrency) }}</span>
              </div>
            </div>
          </section>

          <section class="card stack">
            <h3 class="card-title">按分类统计（{{ report.byCategory.length }}）</h3>
            <p v-if="report.byCategory.length === 0" class="muted small">暂无数据</p>
            <div v-else class="stack">
              <div v-for="d in report.byCategory" :key="d.dimensionId" class="list-item">
                <strong>{{ d.dimensionName }}</strong>
                <span class="muted small tabular-nums">{{ formatDimensionValues(d, report.baseCurrency) }}</span>
              </div>
            </div>
          </section>

          <section class="card stack">
            <h3 class="card-title">按业务类型统计（{{ report.byBusinessType.length }}）</h3>
            <p v-if="report.byBusinessType.length === 0" class="muted small">暂无数据</p>
            <div v-else class="stack">
              <div v-for="d in report.byBusinessType" :key="d.dimensionId" class="list-item">
                <strong>{{ d.dimensionName }}</strong>
                <span class="muted small tabular-nums">{{ formatDimensionValues(d, report.baseCurrency) }}</span>
              </div>
            </div>
          </section>

          <section class="card stack">
            <h3 class="card-title">按支付账户统计（{{ report.byAccount.length }}）</h3>
            <p v-if="report.byAccount.length === 0" class="muted small">暂无数据</p>
            <div v-else class="stack">
              <div v-for="d in report.byAccount" :key="d.dimensionId" class="list-item">
                <strong>{{ d.dimensionName }}</strong>
                <span class="muted small tabular-nums">{{ formatDimensionValues(d, report.baseCurrency) }}</span>
              </div>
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
              <p class="subtitle">基于当前在用订阅与合租周期，按最新加权平均汇率折算推算。</p>
            </div>
            <div class="row-gap">
              <select v-model.number="filters.forecastMonths" style="width: auto" @change="loadReport">
                <option :value="3">未来 3 个月</option>
                <option :value="6">未来 6 个月</option>
                <option :value="12">未来 12 个月</option>
              </select>
            </div>
          </div>

          <div v-if="report.forecast.length === 0" class="muted">暂无未来收支预测。</div>
          <div v-else class="stack">
            <div v-for="f in report.forecast" :key="f.monthKey" class="list-item">
              <div class="stack" style="gap: 0.2rem; flex: 1; min-width: 0">
                <div class="row-gap" style="flex-wrap: wrap">
                  <strong class="tabular-nums">{{ f.monthKey }}</strong>
                  <span v-if="f.incompleteConversion" class="badge badge-degraded">
                    含未折算外币
                  </span>
                </div>
                <div class="muted small tabular-nums">
                  预计订阅支出：{{ fmtBase(f.projectedCostBaseMinor, f.baseCurrency) }}
                  · 预计合租应收：{{ fmtBase(f.projectedIncomeBaseMinor, f.baseCurrency) }}
                  <template v-if="formatUnconvertedForecast(f)">
                    · 未折算：{{ formatUnconvertedForecast(f) }}
                  </template>
                </div>
              </div>
              <div
                v-if="f.projectedCostBaseMinor !== null && f.projectedIncomeBaseMinor !== null"
                class="tabular-nums"
                style="text-align: right; flex-shrink: 0"
              >
                <div class="muted small">预计自担</div>
                <strong>{{ fmtMoney(f.projectedCostBaseMinor - f.projectedIncomeBaseMinor, f.baseCurrency) }}</strong>
              </div>
            </div>
          </div>
        </section>
      </template>
    </template>
  </div>
</template>
