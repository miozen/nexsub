<script setup lang="ts">
import { onMounted, reactive, ref } from "vue";
import type {
  BusinessType,
  FinanceBasis,
  FinanceGranularity,
  FinancialReportData,
  PaymentAccountItem,
  ReferenceDataBundle,
} from "../../shared/api";
import { ApiClientError, getReferenceData } from "../api/client";
import { formatMinorMoney } from "../api/s02";
import { listAccountsApi } from "../api/s03";
import { getFinancialReportApi } from "../api/s05";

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

function fmtBase(minor: number | null, cur: string): string {
  if (minor === null) return "含未折算项（见原币列）";
  return formatMinorMoney(minor, cur, refData.value?.currencies ?? []);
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
    <section class="card stack">
      <div class="card-header">
        <h2 class="card-title">财务统计、分摊口径与趋势预测</h2>
        <button class="button button-small" type="button" :disabled="loading" @click="loadReport">
          {{ loading ? "计算中..." : "应用筛选刷新" }}
        </button>
      </div>

      <div class="form-grid">
        <div class="field">
          <label>统计口径</label>
          <select v-model="filters.basis" @change="loadReport">
            <option value="accrual">账期分摊口径（按有效期重叠天数）</option>
            <option value="cash">实际收付口径（按发生日期）</option>
          </select>
        </div>
        <div class="field">
          <label>趋势粒度</label>
          <select v-model="filters.granularity" @change="loadReport">
            <option value="month">按月</option>
            <option value="quarter">按季</option>
            <option value="year">按年</option>
          </select>
        </div>
        <div class="field">
          <label>开始日期</label>
          <input v-model="filters.startDate" type="date" />
        </div>
        <div class="field">
          <label>结束日期</label>
          <input v-model="filters.endDate" type="date" />
        </div>
        <div class="field">
          <label>预测月数 (1–12)</label>
          <input v-model.number="filters.forecastMonths" type="number" min="1" max="12" />
        </div>
        <div class="field">
          <label>平台筛选</label>
          <select v-model="filters.platformId" @change="loadReport">
            <option value="">全部平台</option>
            <option v-for="p in refData?.platforms ?? []" :key="p.id" :value="p.id">{{ p.name }}</option>
          </select>
        </div>
        <div class="field">
          <label>分类筛选</label>
          <select v-model="filters.categoryId" @change="loadReport">
            <option value="">全部分类</option>
            <option v-for="c in refData?.categories ?? []" :key="c.id" :value="c.id">{{ c.name }}</option>
          </select>
        </div>
        <div class="field">
          <label>业务类型</label>
          <select v-model="filters.businessType" @change="loadReport">
            <option value="">全部类型</option>
            <option value="personal">个人订阅</option>
            <option value="shared_host">自建合租</option>
            <option value="shared_participant">参与合租</option>
          </select>
        </div>
        <div class="field">
          <label>支付账户</label>
          <select v-model="filters.accountId" @change="loadReport">
            <option value="">全部账户</option>
            <option v-for="a in accounts" :key="a.id" :value="a.id">{{ a.name }} ({{ a.currencyCode }})</option>
          </select>
        </div>
      </div>
    </section>

    <div v-if="errorMessage" class="warn-box">{{ errorMessage }}</div>

    <template v-if="report">
      <section class="card stack">
        <div class="card-header">
          <h3 class="card-title">
            汇总指标（{{ report.basis === "accrual" ? "账期分摊" : "实际收付" }} · 本位币 {{ report.baseCurrency }}）
          </h3>
          <span v-if="report.summary.incompleteConversion" class="badge badge-degraded">
            存在缺汇率未折算项，已单独保留原币
          </span>
        </div>
        <dl class="grid">
          <div class="item">
            <dt>订阅消耗成本（核实 / 自报 / 推定）</dt>
            <dd>
              <strong>{{ fmtBase(report.summary.incompleteConversion ? null : report.summary.costBase.totalMinor, report.baseCurrency) }}</strong>
              <div class="muted">
                核实 {{ fmtBase(report.summary.costBase.verifiedMinor, report.baseCurrency) }} ·
                推定 {{ fmtBase(report.summary.costBase.inferredMinor, report.baseCurrency) }}
              </div>
            </dd>
          </div>
          <div class="item">
            <dt>合租净收入（核实 / 自报）</dt>
            <dd>
              <strong>{{ fmtBase(report.summary.incompleteConversion ? null : report.summary.netIncomeBase.totalMinor, report.baseCurrency) }}</strong>
              <div class="muted">
                核实 {{ fmtBase(report.summary.netIncomeBase.verifiedMinor, report.baseCurrency) }} ·
                自报 {{ fmtBase(report.summary.netIncomeBase.selfReportedMinor, report.baseCurrency) }}
              </div>
            </dd>
          </div>
          <div class="item">
            <dt>自担成本（订阅成本 − 合租净收入）</dt>
            <dd>{{ fmtBase(report.summary.selfCostBaseMinor, report.baseCurrency) }}</dd>
          </div>
          <div class="item">
            <dt>成本覆盖率</dt>
            <dd>
              {{
                report.summary.coverageRatioPercent === null
                  ? "不适用（成本为 0 或含未折算外币）"
                  : `${report.summary.coverageRatioPercent}%`
              }}
            </dd>
          </div>
          <div class="item">
            <dt>充值现金流（独立口径，不计入订阅成本）</dt>
            <dd>{{ fmtBase(report.summary.rechargeBaseMinor, report.baseCurrency) }}</dd>
          </div>
        </dl>

        <h4 class="card-title">原币种明细（不跨币直接混加）</h4>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>币种</th>
                <th>订阅成本 (核实/推定)</th>
                <th>合租净收入 (核实/自报)</th>
                <th>原币自担</th>
                <th>原币充值流水</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="c in report.summary.byNativeCurrency" :key="c.currencyCode">
                <td><strong>{{ c.currencyCode }}</strong></td>
                <td>
                  {{ formatMinorMoney(c.cost.totalMinor, c.currencyCode, refData?.currencies ?? []) }}
                  <span class="muted">
                    ({{ formatMinorMoney(c.cost.verifiedMinor, c.currencyCode, refData?.currencies ?? []) }} /
                    {{ formatMinorMoney(c.cost.inferredMinor, c.currencyCode, refData?.currencies ?? []) }})
                  </span>
                </td>
                <td>
                  {{ formatMinorMoney(c.netIncome.totalMinor, c.currencyCode, refData?.currencies ?? []) }}
                  <span class="muted">
                    ({{ formatMinorMoney(c.netIncome.verifiedMinor, c.currencyCode, refData?.currencies ?? []) }} /
                    {{ formatMinorMoney(c.netIncome.selfReportedMinor, c.currencyCode, refData?.currencies ?? []) }})
                  </span>
                </td>
                <td>{{ formatMinorMoney(c.selfCostMinor, c.currencyCode, refData?.currencies ?? []) }}</td>
                <td>{{ formatMinorMoney(c.rechargeMinor, c.currencyCode, refData?.currencies ?? []) }}</td>
              </tr>
              <tr v-if="report.summary.byNativeCurrency.length === 0">
                <td colspan="5" class="muted">当前区间与筛选条件下暂无收付款记录。</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section class="card stack">
        <h3 class="card-title">期间趋势（{{ report.granularity }}）</h3>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>区间</th>
                <th>订阅成本</th>
                <th>合租净收入</th>
                <th>自担成本</th>
                <th>覆盖率</th>
                <th>充值现金流</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="b in report.buckets" :key="b.bucketKey">
                <td><code>{{ b.label }}</code></td>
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
        <h3 class="card-title">未来 {{ report.forecast.length }} 个月计划收支预测（未到账，按活跃周期推演）</h3>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>月份</th>
                <th>预计订阅支出 ({{ report.baseCurrency }})</th>
                <th>预计合租应收 ({{ report.baseCurrency }})</th>
                <th>未折算原币</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="f in report.forecast" :key="f.monthKey">
                <td><code>{{ f.monthKey }}</code></td>
                <td>{{ fmtBase(f.projectedCostBaseMinor, f.baseCurrency) }}</td>
                <td>{{ fmtBase(f.projectedIncomeBaseMinor, f.baseCurrency) }}</td>
                <td class="muted">
                  {{ f.incompleteConversion ? JSON.stringify({ cost: f.unconvertedCostByCurrency, income: f.unconvertedIncomeByCurrency }) : "全部已折算" }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section class="card stack">
        <h3 class="card-title">按平台 / 分类 / 类型 / 账户统计</h3>
        <div class="form-grid">
          <div class="stack">
            <strong>按平台</strong>
            <div v-for="d in report.byPlatform" :key="d.dimensionId" class="list-item">
              <span>{{ d.dimensionName }}</span>
              <span class="muted">
                成本 {{ fmtBase(d.baseCostMinor, report.baseCurrency) }} · 收入 {{ fmtBase(d.baseIncomeMinor, report.baseCurrency) }}
              </span>
            </div>
          </div>
          <div class="stack">
            <strong>按分类</strong>
            <div v-for="d in report.byCategory" :key="d.dimensionId" class="list-item">
              <span>{{ d.dimensionName }}</span>
              <span class="muted">
                成本 {{ fmtBase(d.baseCostMinor, report.baseCurrency) }} · 收入 {{ fmtBase(d.baseIncomeMinor, report.baseCurrency) }}
              </span>
            </div>
          </div>
          <div class="stack">
            <strong>按业务类型</strong>
            <div v-for="d in report.byBusinessType" :key="d.dimensionId" class="list-item">
              <span>{{ d.dimensionName }}</span>
              <span class="muted">
                成本 {{ fmtBase(d.baseCostMinor, report.baseCurrency) }} · 收入 {{ fmtBase(d.baseIncomeMinor, report.baseCurrency) }}
              </span>
            </div>
          </div>
          <div class="stack">
            <strong>按账户</strong>
            <div v-for="d in report.byAccount" :key="d.dimensionId" class="list-item">
              <span>{{ d.dimensionName }}</span>
              <span class="muted">
                成本 {{ fmtBase(d.baseCostMinor, report.baseCurrency) }} · 收入 {{ fmtBase(d.baseIncomeMinor, report.baseCurrency) }}
              </span>
            </div>
          </div>
        </div>
      </section>
    </template>
  </div>
</template>
