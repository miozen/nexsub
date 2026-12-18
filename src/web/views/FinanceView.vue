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
  if (minor === null) return "含未折算项（见原币明细）";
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
  if (!item.incompleteConversion) return "全部已折算";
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

    <section class="card stack">
      <div class="card-header">
        <h2 class="card-title">收支统计与财务预测</h2>
        <div class="row-gap">
          <button class="button button-small button-ghost" type="button" :disabled="loading" @click="resetFilters">
            重置筛选
          </button>
          <button class="button button-small" type="button" :disabled="loading" @click="loadReport">
            {{ loading ? "计算中..." : "刷新统计" }}
          </button>
        </div>
      </div>

      <div class="form-grid">
        <label class="field">
          <span>统计口径</span>
          <select v-model="filters.basis" @change="loadReport">
            <option value="accrual">按服务周期分摊</option>
            <option value="cash">按实际收付日期</option>
          </select>
        </label>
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
          <span>预测月数 (1–12)</span>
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

    <section v-if="loading && !report" class="card stack">
      <span class="skeleton-line" style="width: 35%"></span>
      <span class="skeleton-line" style="width: 100%; height: 3.2rem"></span>
      <span class="skeleton-line" style="width: 85%; height: 2.2rem"></span>
    </section>

    <section v-else-if="!report && errorMessage" class="card">
      <p class="notice">财务统计加载失败，请点击右上角「刷新统计」重试。</p>
    </section>

    <template v-else-if="report">
      <section class="card stack">
        <div class="card-header">
          <h3 class="card-title">
            汇总指标（{{ report.basis === "accrual" ? "按服务周期分摊" : "按实际收付日期" }} · 本位币 {{ report.baseCurrency }}）
          </h3>
          <span v-if="report.summary.incompleteConversion" class="badge badge-degraded">
            部分外币未设折算汇率（已按原币单列）
          </span>
        </div>
        <dl class="grid">
          <div class="item">
            <dt>订阅支出（核实 / 推定）</dt>
            <dd>
              <strong>{{ fmtBase(report.summary.incompleteConversion ? null : report.summary.costBase.totalMinor, report.baseCurrency) }}</strong>
              <div class="muted small">
                核实 {{ fmtBase(report.summary.costBase.verifiedMinor, report.baseCurrency) }} ·
                推定 {{ fmtBase(report.summary.costBase.inferredMinor, report.baseCurrency) }}
              </div>
            </dd>
          </div>
          <div class="item">
            <dt>合租净收入（核实 / 自报）</dt>
            <dd>
              <strong>{{ fmtBase(report.summary.incompleteConversion ? null : report.summary.netIncomeBase.totalMinor, report.baseCurrency) }}</strong>
              <div class="muted small">
                核实 {{ fmtBase(report.summary.netIncomeBase.verifiedMinor, report.baseCurrency) }} ·
                自报 {{ fmtBase(report.summary.netIncomeBase.selfReportedMinor, report.baseCurrency) }}
              </div>
            </dd>
          </div>
          <div class="item">
            <dt>实际净支出（订阅支出 − 合租净收入）</dt>
            <dd>{{ fmtBase(report.summary.selfCostBaseMinor, report.baseCurrency) }}</dd>
          </div>
          <div class="item">
            <dt>成本覆盖率</dt>
            <dd>
              {{
                report.summary.coverageRatioPercent === null
                  ? "不适用（支出为 0 或含未折算外币）"
                  : `${report.summary.coverageRatioPercent}%`
              }}
            </dd>
          </div>
          <div class="item">
            <dt>账户充值金额（不计入消费支出）</dt>
            <dd>{{ fmtBase(report.summary.rechargeBaseMinor, report.baseCurrency) }}</dd>
          </div>
        </dl>

        <h4 class="card-title">原币种明细（不跨币直接加总）</h4>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>币种</th>
                <th>订阅支出（核实 / 推定）</th>
                <th>合租净收入（核实 / 自报）</th>
                <th>原币净支出</th>
                <th>原币充值金额</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="c in report.summary.byNativeCurrency" :key="c.currencyCode">
                <td><strong>{{ c.currencyCode }}</strong></td>
                <td>
                  {{ fmtMoney(c.cost.totalMinor, c.currencyCode) }}
                  <span class="muted small">
                    ({{ fmtMoney(c.cost.verifiedMinor, c.currencyCode) }} /
                    {{ fmtMoney(c.cost.inferredMinor, c.currencyCode) }})
                  </span>
                </td>
                <td>
                  {{ fmtMoney(c.netIncome.totalMinor, c.currencyCode) }}
                  <span class="muted small">
                    ({{ fmtMoney(c.netIncome.verifiedMinor, c.currencyCode) }} /
                    {{ fmtMoney(c.netIncome.selfReportedMinor, c.currencyCode) }})
                  </span>
                </td>
                <td>{{ fmtMoney(c.selfCostMinor, c.currencyCode) }}</td>
                <td>{{ fmtMoney(c.rechargeMinor, c.currencyCode) }}</td>
              </tr>
              <tr v-if="report.summary.byNativeCurrency.length === 0">
                <td colspan="5" class="muted">当前区间与筛选条件下暂无收付款记录。</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section class="card stack">
        <h3 class="card-title">期间趋势（{{ formatGranularityLabel(report.granularity) }}）</h3>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>区间</th>
                <th>订阅支出</th>
                <th>合租净收入</th>
                <th>实际净支出</th>
                <th>覆盖率</th>
                <th>充值金额</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="b in report.buckets" :key="b.bucketKey">
                <td>{{ b.label }}</td>
                <td>
                  {{ fmtBase(b.incompleteConversion ? null : b.costBase.totalMinor, b.baseCurrency) }}
                </td>
                <td>
                  {{ fmtBase(b.incompleteConversion ? null : b.netIncomeBase.totalMinor, b.baseCurrency) }}
                </td>
                <td>{{ fmtBase(b.selfCostBaseMinor, b.baseCurrency) }}</td>
                <td>{{ b.coverageRatioPercent === null ? "不适用" : `${b.coverageRatioPercent}%` }}</td>
                <td>{{ fmtBase(b.rechargeBaseMinor, b.baseCurrency) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section class="card stack">
        <h3 class="card-title">未来 {{ report.forecast.length }} 个月预计收支（按当前周期推算）</h3>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>月份</th>
                <th>预计订阅支出 ({{ report.baseCurrency }})</th>
                <th>预计合租应收 ({{ report.baseCurrency }})</th>
                <th>未折算原币明细</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="f in report.forecast" :key="f.monthKey">
                <td>{{ f.monthKey }}</td>
                <td>{{ fmtBase(f.projectedCostBaseMinor, f.baseCurrency) }}</td>
                <td>{{ fmtBase(f.projectedIncomeBaseMinor, f.baseCurrency) }}</td>
                <td class="muted small">{{ formatUnconvertedForecast(f) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section class="card stack">
        <h3 class="card-title">按平台 / 分类 / 业务类型 / 账户统计</h3>
        <div class="form-grid">
          <div class="stack">
            <strong>按平台</strong>
            <p v-if="report.byPlatform.length === 0" class="muted small">暂无数据</p>
            <div v-for="d in report.byPlatform" :key="d.dimensionId" class="list-item">
              <span>{{ d.dimensionName }}</span>
              <span class="muted small">{{ formatDimensionValues(d, report.baseCurrency) }}</span>
            </div>
          </div>
          <div class="stack">
            <strong>按分类</strong>
            <p v-if="report.byCategory.length === 0" class="muted small">暂无数据</p>
            <div v-for="d in report.byCategory" :key="d.dimensionId" class="list-item">
              <span>{{ d.dimensionName }}</span>
              <span class="muted small">{{ formatDimensionValues(d, report.baseCurrency) }}</span>
            </div>
          </div>
          <div class="stack">
            <strong>按业务类型</strong>
            <p v-if="report.byBusinessType.length === 0" class="muted small">暂无数据</p>
            <div v-for="d in report.byBusinessType" :key="d.dimensionId" class="list-item">
              <span>{{ d.dimensionName }}</span>
              <span class="muted small">{{ formatDimensionValues(d, report.baseCurrency) }}</span>
            </div>
          </div>
          <div class="stack">
            <strong>按账户</strong>
            <p v-if="report.byAccount.length === 0" class="muted small">暂无数据</p>
            <div v-for="d in report.byAccount" :key="d.dimensionId" class="list-item">
              <span>{{ d.dimensionName }}</span>
              <span class="muted small">{{ formatDimensionValues(d, report.baseCurrency) }}</span>
            </div>
          </div>
        </div>
      </section>
    </template>
  </div>
</template>
