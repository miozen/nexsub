<script setup lang="ts">
import { computed, onMounted, reactive, ref } from "vue";
import type {
  BillBatchItem,
  BillDetailData,
  BillItem,
  PaymentAccountItem,
  PaymentClaimItem,
  ReferenceDataBundle,
} from "../../shared/api";
import { ApiClientError, getReferenceData } from "../api/client";
import {
  formatMinorMoney,
  issueDueBillsApi,
  listBillBatchesApi,
  listBillsApi,
} from "../api/s02";
import {
  adjustBillApi,
  bulkConfirmBillsApi,
  correctBillApi,
  getBillDetailApi,
  listAccountsApi,
  listPendingClaimsApi,
  reconcileSettlementApi,
  recordBillPaymentApi,
  refundBillApi,
  reviewClaimApi,
  voidBillApi,
} from "../api/s03";
import { sendBatchToTelegramApi } from "../api/s04";

const props = defineProps<{
  maintenanceMode: boolean;
}>();

const loading = ref(false);
const saving = ref(false);
const errorMessage = ref<string | null>(null);
const notice = ref<string | null>(null);

const bills = ref<BillItem[]>([]);
const batches = ref<BillBatchItem[]>([]);
const pendingClaims = ref<PaymentClaimItem[]>([]);
const accounts = ref<PaymentAccountItem[]>([]);
const refData = ref<ReferenceDataBundle | null>(null);

const directionFilter = ref<"all" | "payable" | "receivable">("all");
const selectedBillIds = ref<string[]>([]);
const bulkConfirmChecked = ref(false);
const bulkAccountId = ref("");

const activeDetail = ref<BillDetailData | null>(null);

const payForm = reactive({
  billMinor: 0,
  source: "manual_verified",
  accountId: "",
  accountMinor: "",
  feeMinor: 0,
  baseCostMinor: "",
  note: "",
});

const adjForm = reactive({
  signedAmountMinor: 0,
  kind: "discount" as "discount" | "waiver" | "surcharge" | "correction",
  reason: "",
});

const refundForm = reactive({
  mode: "refund" as "refund" | "correction",
  amountMinor: 0,
  waiveMinor: 0,
  accountId: "",
  reason: "",
});

const voidReason = ref("");

const filteredBills = computed(() =>
  directionFilter.value === "all"
    ? bills.value
    : bills.value.filter((b) => b.direction === directionFilter.value),
);

async function loadAll(): Promise<void> {
  loading.value = true;
  errorMessage.value = null;
  try {
    const [b, bt, cl, ac, r] = await Promise.all([
      listBillsApi(),
      listBillBatchesApi(),
      listPendingClaimsApi(),
      listAccountsApi(),
      getReferenceData(),
    ]);
    bills.value = b;
    batches.value = bt;
    pendingClaims.value = cl;
    accounts.value = ac;
    refData.value = r;
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "加载账单数据失败。";
  } finally {
    loading.value = false;
  }
}

async function openDetail(billId: string): Promise<void> {
  errorMessage.value = null;
  try {
    const detail = await getBillDetailApi(billId);
    activeDetail.value = detail;
    payForm.billMinor = detail.bill.remainingMinor;
    payForm.accountMinor = "";
    payForm.baseCostMinor = "";
    refundForm.amountMinor = detail.bill.netSettledMinor;
    refundForm.waiveMinor = 0;
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "加载账单详情失败。";
  }
}

async function runBillAction(fn: () => Promise<void>, okMsg: string): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    await fn();
    notice.value = okMsg;
    await loadAll();
    if (activeDetail.value) {
      await openDetail(activeDetail.value.bill.id);
    }
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "操作失败。";
  } finally {
    saving.value = false;
  }
}

async function handleIssueDue(): Promise<void> {
  await runBillAction(async () => {
    const res = await issueDueBillsApi();
    notice.value = `出账完成：应付 ${res.generatedPayableCount}、应收 ${res.generatedReceivableCount}。`;
  }, "已完成到期出账检查。");
}

async function handleReviewClaim(claimId: string, decision: "accept" | "reject"): Promise<void> {
  await runBillAction(async () => {
    await reviewClaimApi(claimId, decision, {
      commandKey: crypto.randomUUID(),
      reviewNote: decision === "accept" ? "后台核准" : "后台驳回",
    });
  }, decision === "accept" ? "已核准付款申报并入账。" : "已驳回付款申报。");
}

async function handleRecordPayment(): Promise<void> {
  if (!activeDetail.value) return;
  const bill = activeDetail.value.bill;
  await runBillAction(async () => {
    await recordBillPaymentApi(bill.id, {
      billMinor: payForm.billMinor,
      source: payForm.source,
      accountId: payForm.accountId || null,
      accountMinor: payForm.accountMinor ? Number(payForm.accountMinor) : null,
      feeMinor: payForm.feeMinor,
      baseCostMinor: payForm.baseCostMinor ? Number(payForm.baseCostMinor) : null,
      baseCostCurrencyCode: payForm.baseCostMinor ? "CNY" : null,
      note: payForm.note,
      expectedBillVersion: bill.version,
      commandKey: crypto.randomUUID(),
    });
  }, "收付款记录已原子入账。");
}

async function handleAdjust(): Promise<void> {
  if (!activeDetail.value) return;
  const bill = activeDetail.value.bill;
  await runBillAction(async () => {
    await adjustBillApi(bill.id, {
      signedAmountMinor: adjForm.signedAmountMinor,
      kind: adjForm.kind,
      reason: adjForm.reason,
      expectedBillVersion: bill.version,
      commandKey: crypto.randomUUID(),
    });
    adjForm.reason = "";
  }, "账单调整已保存（原始金额保留不变）。");
}

async function handleRefundOrCorrect(): Promise<void> {
  if (!activeDetail.value) return;
  const bill = activeDetail.value.bill;
  await runBillAction(async () => {
    if (refundForm.mode === "refund") {
      await refundBillApi(bill.id, {
        refundMinor: refundForm.amountMinor,
        waiveMinor: refundForm.waiveMinor,
        accountId: refundForm.accountId || null,
        reason: refundForm.reason,
        expectedBillVersion: bill.version,
        commandKey: crypto.randomUUID(),
      });
    } else {
      await correctBillApi(bill.id, {
        correctionMinor: refundForm.amountMinor,
        accountId: refundForm.accountId || null,
        reason: refundForm.reason,
        expectedBillVersion: bill.version,
        commandKey: crypto.randomUUID(),
      });
    }
    refundForm.reason = "";
  }, refundForm.mode === "refund" ? "退款记录已提交。" : "冲销纠错已提交。");
}

async function handleVoid(): Promise<void> {
  if (!activeDetail.value) return;
  const bill = activeDetail.value.bill;
  await runBillAction(async () => {
    await voidBillApi(bill.id, {
      reason: voidReason.value,
      expectedBillVersion: bill.version,
      commandKey: crypto.randomUUID(),
    });
    voidReason.value = "";
  }, "账单已作废（记录保留）。");
}

async function handleReconcile(settlementId: string, accountId: string): Promise<void> {
  if (!accountId) return;
  await runBillAction(async () => {
    await reconcileSettlementApi(settlementId, {
      accountId,
      commandKey: crypto.randomUUID(),
    });
  }, "已核实并关联账户流水（不重复计入账单收入）。");
}

async function handleBulkConfirm(): Promise<void> {
  if (!bulkConfirmChecked.value || selectedBillIds.value.length === 0) return;
  await runBillAction(async () => {
    const res = await bulkConfirmBillsApi({
      confirmed: true,
      accountId: bulkAccountId.value || null,
      items: selectedBillIds.value.map((billId) => ({
        billId,
        commandKey: crypto.randomUUID(),
      })),
    });
    selectedBillIds.value = [];
    bulkConfirmChecked.value = false;
    notice.value = `批量确认完成：成功 ${res.succeeded}，失败 ${res.failed}。`;
  }, "批量确认执行完成。");
}

async function handleSendBatchTelegram(
  batchId: string,
  forceTemplateRefresh: boolean,
): Promise<void> {
  await runBillAction(async () => {
    const res = await sendBatchToTelegramApi(batchId, forceTemplateRefresh);
    notice.value = res.detail;
  }, "已同步合租批次群消息。");
}

onMounted(() => {
  void loadAll();
});
</script>

<template>
  <div class="stack">
    <div v-if="errorMessage" class="error-box">{{ errorMessage }}</div>
    <div v-if="notice" class="ok-box">{{ notice }}</div>

    <section v-if="pendingClaims.length > 0" class="card warn-box stack">
      <strong>待审核付款申报 ({{ pendingClaims.length }})</strong>
      <div v-for="cl in pendingClaims" :key="cl.id" class="row-between">
        <span>
          {{ cl.billTitle }} · {{ cl.memberName ?? "成员" }} · {{ formatMinorMoney(cl.claimedAmountMinor, cl.currencyCode, refData?.currencies ?? []) }}
        </span>
        <div class="row-gap">
          <button
            class="button button-small"
            type="button"
            :disabled="saving || props.maintenanceMode"
            @click="handleReviewClaim(cl.id, 'accept')"
          >
            核准入账
          </button>
          <button
            class="button button-small button-warn"
            type="button"
            :disabled="saving || props.maintenanceMode"
            @click="handleReviewClaim(cl.id, 'reject')"
          >
            驳回
          </button>
        </div>
      </div>
    </section>

    <section class="card row-between">
      <div class="row-gap">
        <h2 class="card-title">账单管理</h2>
        <select v-model="directionFilter" style="width: auto">
          <option value="all">全部方向</option>
          <option value="receivable">合租应收</option>
          <option value="payable">订阅应付</option>
        </select>
      </div>
      <div class="row-gap">
        <button class="button" type="button" :disabled="saving || props.maintenanceMode" @click="handleIssueDue">
          执行到期出账
        </button>
        <button class="button button-ghost" type="button" @click="loadAll">刷新</button>
      </div>
    </section>

    <section v-if="selectedBillIds.length > 0" class="card stack">
      <strong>已选择 {{ selectedBillIds.length }} 笔待付款账单（批量结清需二次确认）</strong>
      <div class="inline-form">
        <select v-model="bulkAccountId">
          <option value="">不指定账户（或按自报）</option>
          <option v-for="a in accounts" :key="a.id" :value="a.id">
            {{ a.name }} ({{ a.currencyCode }})
          </option>
        </select>
        <label class="row-gap">
          <input v-model="bulkConfirmChecked" type="checkbox" style="width: auto" />
          <span>确认批量结清所选账单当前剩余金额</span>
        </label>
        <button
          class="button"
          type="button"
          :disabled="saving || props.maintenanceMode || !bulkConfirmChecked"
          @click="handleBulkConfirm"
        >
          执行批量确认
        </button>
      </div>
    </section>

    <section v-if="batches.length > 0" class="card stack">
      <h3 class="card-title">合租应收批次 ({{ batches.length }})</h3>
      <div v-for="batch in batches" :key="batch.id" class="list-item">
        <div>
          <strong>{{ batch.carTitle }}</strong> · 账期 {{ batch.startDate }} · 截止 {{ batch.dueDate }}
          <span class="muted">
            ({{ batch.billCount }} 笔 · 剩余 {{ formatMinorMoney(batch.totalRemainingMinor, batch.currencyCode, refData?.currencies ?? []) }})
          </span>
        </div>
        <div class="row-gap">
          <button
            class="button button-small button-ghost"
            type="button"
            :disabled="saving || props.maintenanceMode"
            @click="handleSendBatchTelegram(batch.id, false)"
          >
            推送 / 同步群消息
          </button>
          <button
            class="button button-small button-ghost"
            type="button"
            :disabled="saving || props.maintenanceMode"
            @click="handleSendBatchTelegram(batch.id, true)"
          >
            应用新样式刷新
          </button>
        </div>
      </div>
    </section>

    <section class="card stack">
      <h3 class="card-title">账单列表 ({{ filteredBills.length }}) · 批次 {{ batches.length }}</h3>
      <div v-if="loading" class="muted">加载中...</div>
      <div v-else-if="filteredBills.length === 0" class="muted">暂无账单。</div>
      <div v-else class="stack">
        <div v-for="bill in filteredBills" :key="bill.id" class="list-item">
          <div class="row-gap" style="flex: 1">
            <input
              v-if="bill.status === 'pending' && bill.remainingMinor > 0"
              v-model="selectedBillIds"
              type="checkbox"
              :value="bill.id"
              style="width: auto"
            />
            <div class="stack" style="gap: 0.25rem">
              <div class="row-gap">
                <span class="badge" :class="bill.direction === 'receivable' ? 'badge-ok' : 'badge-degraded'">
                  {{ bill.direction === "receivable" ? "应收" : "应付" }}
                </span>
                <strong>{{ bill.titleSnapshot }}</strong>
                <span class="muted small">· {{ bill.subjectNameSnapshot }}</span>
                <span class="badge badge-degraded">{{ bill.displayStatus }}</span>
                <span v-if="bill.hasPendingClaim" class="badge badge-degraded">待审核</span>
                <span v-if="bill.isOverdue" class="badge badge-degraded">逾期</span>
              </div>
              <div class="muted small">
                原额 {{ formatMinorMoney(bill.originalAmountMinor, bill.currencyCode, refData?.currencies ?? []) }}
                · 终额 {{ formatMinorMoney(bill.finalAmountMinor, bill.currencyCode, refData?.currencies ?? []) }}
                · 净已结 {{ formatMinorMoney(bill.netSettledMinor, bill.currencyCode, refData?.currencies ?? []) }}
                · 剩余 {{ formatMinorMoney(bill.remainingMinor, bill.currencyCode, refData?.currencies ?? []) }}
                · 截止 {{ bill.dueDate }}
              </div>
            </div>
          </div>
          <button class="button button-small button-ghost" type="button" @click="openDetail(bill.id)">
            处理 / 详情
          </button>
        </div>
      </div>
    </section>

    <section v-if="activeDetail" class="card stack">
      <div class="card-header">
        <h3 class="card-title">账单处理：{{ activeDetail.bill.titleSnapshot }}</h3>
        <button class="button button-small button-ghost" type="button" @click="activeDetail = null">
          关闭
        </button>
      </div>

      <form
        v-if="activeDetail.bill.status === 'pending' && activeDetail.bill.remainingMinor > 0"
        class="form-grid"
        @submit.prevent="handleRecordPayment"
      >
        <label class="field">
          <span>入账金额（账单币种最小单位）</span>
          <input v-model.number="payForm.billMinor" type="number" min="1" :max="activeDetail.bill.remainingMinor" required />
        </label>
        <label class="field">
          <span>资金来源</span>
          <select v-model="payForm.source">
            <option value="manual_verified">人工核实 (manual_verified)</option>
            <option value="self_reported">成员自报 (self_reported)</option>
            <option value="inferred">自动推定 (inferred)</option>
          </select>
        </label>
        <label class="field">
          <span>收/付款账户</span>
          <select v-model="payForm.accountId">
            <option value="">未知账户（不计账户余额）</option>
            <option v-for="a in accounts" :key="a.id" :value="a.id">
              {{ a.name }} ({{ a.currencyCode }})
            </option>
          </select>
        </label>
        <label class="field">
          <span>账户实际金额（跨币种必填）</span>
          <input v-model="payForm.accountMinor" placeholder="同币留空则等同账单金额" />
        </label>
        <label class="field">
          <span>本位实际成本（CNY 最小单位，选填）</span>
          <input v-model="payForm.baseCostMinor" placeholder="礼品卡/外币实际成本" />
        </label>
        <label class="field">
          <span>备注</span>
          <input v-model="payForm.note" placeholder="选填" />
        </label>
        <div class="actions-row full-span">
          <button class="button" type="submit" :disabled="saving || props.maintenanceMode">
            确认记账
          </button>
        </div>
      </form>

      <div class="divider" />
      <form class="inline-form" @submit.prevent="handleAdjust">
        <select v-model="adjForm.kind">
          <option value="discount">优惠</option>
          <option value="waiver">减免</option>
          <option value="surcharge">补缴</option>
          <option value="correction">纠偏</option>
        </select>
        <input v-model.number="adjForm.signedAmountMinor" type="number" placeholder="有符号金额（减免填负数）" required />
        <input v-model="adjForm.reason" placeholder="调整原因" required />
        <button class="button button-ghost" type="submit" :disabled="saving || props.maintenanceMode">
          提交调整
        </button>
      </form>

      <form
        v-if="activeDetail.bill.netSettledMinor > 0"
        class="inline-form"
        @submit.prevent="handleRefundOrCorrect"
      >
        <select v-model="refundForm.mode">
          <option value="refund">真实退款</option>
          <option value="correction">错误付款冲销</option>
        </select>
        <input v-model.number="refundForm.amountMinor" type="number" min="1" placeholder="退/冲金额" required />
        <input v-if="refundForm.mode === 'refund'" v-model.number="refundForm.waiveMinor" type="number" min="0" placeholder="联动减免额" />
        <select v-model="refundForm.accountId">
          <option value="">不关联账户流水</option>
          <option v-for="a in accounts" :key="a.id" :value="a.id">{{ a.name }}</option>
        </select>
        <input v-model="refundForm.reason" placeholder="原因" required />
        <button class="button button-warn" type="submit" :disabled="saving || props.maintenanceMode">
          执行
        </button>
      </form>

      <form
        v-if="activeDetail.bill.status !== 'voided' && activeDetail.bill.netSettledMinor === 0"
        class="inline-form"
        @submit.prevent="handleVoid"
      >
        <input v-model="voidReason" placeholder="作废理由（有资金记录须先退款/冲销）" required />
        <button class="button button-warn" type="submit" :disabled="saving || props.maintenanceMode">
          作废账单
        </button>
      </form>

      <div v-if="activeDetail.settlements.length > 0" class="stack">
        <strong>收付款流水 ({{ activeDetail.settlements.length }})</strong>
        <div v-for="s in activeDetail.settlements" :key="s.id" class="list-item">
          <div class="small">
            [{{ s.kind }}] {{ s.signedBillMinor }} {{ s.billCurrencyCode }}
            · 来源：{{ s.source }} · 核实：{{ s.verificationStatus }}
            · 账户：{{ s.accountName ?? "未知/未分配" }}
          </div>
          <button
            v-if="s.verificationStatus === 'unverified' && accounts.length > 0"
            class="button button-small button-ghost"
            type="button"
            :disabled="saving || props.maintenanceMode"
            @click="handleReconcile(s.id, accounts[0]?.id ?? '')"
          >
            核实关联账户
          </button>
        </div>
      </div>
    </section>
  </div>
</template>
