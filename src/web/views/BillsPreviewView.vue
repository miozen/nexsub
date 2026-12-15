<script setup lang="ts">
import { onMounted, ref } from "vue";
import type { BillBatchItem, BillItem, ReferenceDataBundle } from "../../shared/api";
import { ApiClientError, getReferenceData } from "../api/client";
import {
  formatMinorMoney,
  issueDueBillsApi,
  listBillBatchesApi,
  listBillsApi,
} from "../api/s02";

const props = defineProps<{
  maintenanceMode: boolean;
}>();

const loading = ref(false);
const running = ref(false);
const errorMessage = ref<string | null>(null);
const notice = ref<string | null>(null);
const bills = ref<BillItem[]>([]);
const batches = ref<BillBatchItem[]>([]);
const refData = ref<ReferenceDataBundle | null>(null);

async function loadAll(): Promise<void> {
  loading.value = true;
  errorMessage.value = null;
  try {
    const [b, bt, r] = await Promise.all([
      listBillsApi(),
      listBillBatchesApi(),
      getReferenceData(),
    ]);
    bills.value = b;
    batches.value = bt;
    refData.value = r;
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "加载账单预览失败。";
  } finally {
    loading.value = false;
  }
}

async function handleIssueDue(): Promise<void> {
  running.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    const res = await issueDueBillsApi();
    notice.value = `出账完成：生成应付 ${res.generatedPayableCount} 笔、应收 ${res.generatedReceivableCount} 笔、到期下车完结 ${res.endedScheduledLeavesCount} 项。`;
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "触发出账失败。";
  } finally {
    running.value = false;
  }
}

onMounted(() => {
  void loadAll();
});
</script>

<template>
  <div class="stack">
    <div v-if="errorMessage" class="error-box">{{ errorMessage }}</div>
    <div v-if="notice" class="ok-box">{{ notice }}</div>

    <section class="card row-between">
      <div>
        <h2 class="card-title">S02 周期账单生成预览（只读，不含收付款）</h2>
        <p class="muted small">收付款、核销、退款与余额流水将在 S03 实现。</p>
      </div>
      <div class="row-gap">
        <button
          class="button"
          type="button"
          :disabled="running || props.maintenanceMode"
          @click="handleIssueDue"
        >
          {{ running ? "生成中..." : "按当前日期执行到期出账" }}
        </button>
        <button class="button button-ghost" type="button" @click="loadAll">
          刷新
        </button>
      </div>
    </section>

    <section class="card stack">
      <h3 class="card-title">合租应收批次 ({{ batches.length }})</h3>
      <div v-if="loading" class="muted">加载中...</div>
      <div v-else-if="batches.length === 0" class="muted">暂无合租应收批次。</div>
      <div v-else class="stack">
        <div v-for="batch in batches" :key="batch.id" class="item stack" style="gap: 0.4rem">
          <div class="row-between">
            <strong>{{ batch.carTitle }} · 起始日 {{ batch.startDate }}</strong>
            <span>
              总额 {{ formatMinorMoney(batch.totalOriginalMinor, batch.currencyCode, refData?.currencies ?? []) }}
              （{{ batch.billCount }} 笔）
            </span>
          </div>
          <div class="muted small">
            截止日：{{ batch.dueDate }} · 时区：{{ batch.timezoneSnapshot }} · 通知时间：{{ batch.notifyTimeSnapshot }}
          </div>
        </div>
      </div>
    </section>

    <section class="card stack">
      <h3 class="card-title">账单明细 ({{ bills.length }})</h3>
      <div v-if="bills.length === 0" class="muted">暂无已生成账单。</div>
      <div v-else class="stack">
        <div v-for="bill in bills" :key="bill.id" class="list-item">
          <div class="stack" style="gap: 0.25rem">
            <div class="row-gap">
              <span class="badge" :class="bill.direction === 'receivable' ? 'badge-ok' : 'badge-degraded'">
                {{ bill.direction === "receivable" ? "应收" : "应付" }}
              </span>
              <strong>{{ bill.titleSnapshot }}</strong>
              <span class="muted small">· {{ bill.subjectNameSnapshot }}</span>
              <span v-if="bill.isOverdue" class="badge badge-degraded">已逾期</span>
              <span v-if="bill.leaveConflict" class="badge badge-degraded">下车冲突待处理</span>
            </div>
            <div class="muted small">
              金额：{{ formatMinorMoney(bill.originalAmountMinor, bill.currencyCode, refData?.currencies ?? []) }}
              · 状态：{{ bill.status }}
              · 出账日：{{ bill.issueDate }} · 截止日：{{ bill.dueDate }}
              · 唯一键：{{ bill.occurrenceKey }}
            </div>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>
