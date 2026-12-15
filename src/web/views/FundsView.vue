<script setup lang="ts">
import { onMounted, reactive, ref } from "vue";
import type { AccountForecastResult } from "../../domain/accounts/forecast";
import { computeGiftCardReferenceCost } from "../../domain/bills/accounting";
import type {
  AccountLedgerItem,
  PaymentAccountItem,
  PaymentChannelItem,
  QrAssetItem,
  ReferenceDataBundle,
} from "../../shared/api";
import { ApiClientError, getReferenceData } from "../api/client";
import { formatMinorMoney } from "../api/s02";
import {
  calibrateAccountApi,
  createAccountApi,
  createChannelApi,
  getAccountForecastApi,
  listAccountLedgerApi,
  listAccountsApi,
  listChannelsApi,
  listQrAssetsApi,
  rechargeAccountApi,
  transferBetweenAccountsApi,
  uploadQrAssetApi,
} from "../api/s03";

const props = defineProps<{
  maintenanceMode: boolean;
}>();

const loading = ref(false);
const saving = ref(false);
const errorMessage = ref<string | null>(null);
const notice = ref<string | null>(null);

const channels = ref<PaymentChannelItem[]>([]);
const accounts = ref<PaymentAccountItem[]>([]);
const qrAssets = ref<QrAssetItem[]>([]);
const refData = ref<ReferenceDataBundle | null>(null);
const selectedLedger = ref<{ accountName: string; items: AccountLedgerItem[] } | null>(null);
const activeForecast = ref<AccountForecastResult | null>(null);

const channelForm = reactive({ name: "", kind: "general" });
const accountForm = reactive({
  name: "",
  channelId: "",
  accountKind: "bank_card",
  currencyCode: "CNY",
  balanceEnabled: true,
  initialBalanceMinor: 0,
  safetyMarginMinor: 0,
});
const rechargeForm = reactive({
  accountId: "",
  amountMinor: 0,
  purchaseCostMinor: "",
  note: "",
});
const calibrateForm = reactive({
  accountId: "",
  targetBalanceMinor: 0,
  note: "",
});
const transferForm = reactive({
  fromAccountId: "",
  toAccountId: "",
  fromMinor: 0,
  toMinor: 0,
  feeMinor: 0,
  note: "",
});
const qrForm = reactive({ label: "", channelId: "" });

const giftCalc = reactive({ face: 50000, cost: 6000, consume: 10000 });

async function loadAll(): Promise<void> {
  loading.value = true;
  errorMessage.value = null;
  try {
    const [ch, ac, qr, r] = await Promise.all([
      listChannelsApi(),
      listAccountsApi(),
      listQrAssetsApi(),
      getReferenceData(),
    ]);
    channels.value = ch;
    accounts.value = ac;
    qrAssets.value = qr;
    refData.value = r;
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "加载资金数据失败。";
  } finally {
    loading.value = false;
  }
}

async function runAction(fn: () => Promise<void>, okMsg: string): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    await fn();
    notice.value = okMsg;
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "操作失败。";
  } finally {
    saving.value = false;
  }
}

async function handleCreateChannel(): Promise<void> {
  await runAction(async () => {
    await createChannelApi({ name: channelForm.name, kind: channelForm.kind });
    channelForm.name = "";
  }, "支付渠道已创建。");
}

async function handleCreateAccount(): Promise<void> {
  await runAction(async () => {
    await createAccountApi({
      name: accountForm.name,
      channelId: accountForm.channelId || null,
      accountKind: accountForm.accountKind,
      currencyCode: accountForm.currencyCode,
      balanceEnabled: accountForm.balanceEnabled,
      initialBalanceMinor: accountForm.balanceEnabled ? accountForm.initialBalanceMinor : 0,
      safetyMarginMinor: accountForm.safetyMarginMinor,
    });
    accountForm.name = "";
  }, "支付账户已创建。");
}

async function handleRecharge(): Promise<void> {
  await runAction(async () => {
    await rechargeAccountApi(rechargeForm.accountId, {
      amountMinor: rechargeForm.amountMinor,
      purchaseCostMinor: rechargeForm.purchaseCostMinor
        ? Number(rechargeForm.purchaseCostMinor)
        : null,
      purchaseCostCurrencyCode: rechargeForm.purchaseCostMinor ? "CNY" : null,
      note: rechargeForm.note,
      commandKey: crypto.randomUUID(),
    });
    rechargeForm.note = "";
  }, "账户充值流水已入账。");
}

async function handleCalibrate(): Promise<void> {
  await runAction(async () => {
    await calibrateAccountApi(calibrateForm.accountId, {
      targetBalanceMinor: calibrateForm.targetBalanceMinor,
      note: calibrateForm.note,
      commandKey: crypto.randomUUID(),
    });
  }, "账户余额校准流水已生成。");
}

async function handleTransfer(): Promise<void> {
  await runAction(async () => {
    await transferBetweenAccountsApi({
      fromAccountId: transferForm.fromAccountId,
      toAccountId: transferForm.toAccountId,
      fromMinor: transferForm.fromMinor,
      toMinor: transferForm.toMinor,
      feeMinor: transferForm.feeMinor,
      note: transferForm.note,
      commandKey: crypto.randomUUID(),
    });
  }, "账户间划转已完成（双方流水原子生效）。");
}

async function handleViewLedger(acct: PaymentAccountItem): Promise<void> {
  const items = await listAccountLedgerApi(acct.id);
  selectedLedger.value = { accountName: acct.name, items };
}

async function handleForecast(acct: PaymentAccountItem): Promise<void> {
  activeForecast.value = await getAccountForecastApi(acct.id, 30);
}

function handleQrFileChange(event: Event): void {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = async () => {
    const result = typeof reader.result === "string" ? reader.result : "";
    if (!result) return;
    await runAction(async () => {
      await uploadQrAssetApi({
        label: qrForm.label || file.name,
        channelId: qrForm.channelId || null,
        contentType: file.type,
        imageBase64: result,
      });
      qrForm.label = "";
      input.value = "";
    }, "收款二维码已上传（仅认证访问）。");
  };
  reader.readAsDataURL(file);
}

onMounted(() => {
  void loadAll();
});
</script>

<template>
  <div class="stack">
    <div v-if="errorMessage" class="error-box">{{ errorMessage }}</div>
    <div v-if="notice" class="ok-box">{{ notice }}</div>

    <section class="card stack">
      <div class="card-header">
        <h2 class="card-title">支付渠道 ({{ channels.length }}) 与二维码 ({{ qrAssets.length }})</h2>
        <button class="button button-small button-ghost" type="button" @click="loadAll">刷新</button>
      </div>
      <form class="inline-form" @submit.prevent="handleCreateChannel">
        <input v-model="channelForm.name" placeholder="渠道名（如 微信/支付宝/Visa）" required :disabled="props.maintenanceMode" />
        <select v-model="channelForm.kind" :disabled="props.maintenanceMode">
          <option value="wechat">微信</option>
          <option value="alipay">支付宝</option>
          <option value="bank_card">银行卡</option>
          <option value="gift_card">礼品卡</option>
          <option value="general">通用</option>
        </select>
        <button class="button" type="submit" :disabled="saving || props.maintenanceMode">新增渠道</button>
      </form>
      <div class="inline-form">
        <input v-model="qrForm.label" placeholder="二维码名称" :disabled="props.maintenanceMode" />
        <select v-model="qrForm.channelId" :disabled="props.maintenanceMode">
          <option value="">不限渠道</option>
          <option v-for="ch in channels" :key="ch.id" :value="ch.id">{{ ch.name }}</option>
        </select>
        <input type="file" accept="image/png,image/jpeg,image/webp" :disabled="props.maintenanceMode" @change="handleQrFileChange" />
      </div>
      <div v-if="qrAssets.length > 0" class="list-grid">
        <div v-for="qr in qrAssets" :key="qr.id" class="list-item">
          <div>
            <strong>{{ qr.label }}</strong>
            <div class="muted small">{{ qr.channelName ?? "通用" }} · {{ qr.byteSize }} bytes</div>
          </div>
          <a class="button button-small button-ghost" :href="`/api/v1/qr-assets/${qr.id}/image`" target="_blank" rel="noreferrer">
            查看原图
          </a>
        </div>
      </div>
    </section>

    <section class="card stack">
      <h2 class="card-title">支付账户与余额 ({{ accounts.length }})</h2>
      <form class="form-grid" @submit.prevent="handleCreateAccount">
        <label class="field">
          <span>账户名称</span>
          <input v-model="accountForm.name" required placeholder="例如 美区 Apple 礼品卡" :disabled="props.maintenanceMode" />
        </label>
        <label class="field">
          <span>关联渠道（多账户可共享渠道）</span>
          <select v-model="accountForm.channelId" :disabled="props.maintenanceMode">
            <option value="">不关联</option>
            <option v-for="ch in channels" :key="ch.id" :value="ch.id">{{ ch.name }}</option>
          </select>
        </label>
        <label class="field">
          <span>账户类型</span>
          <select v-model="accountForm.accountKind" :disabled="props.maintenanceMode">
            <option value="bank_card">银行卡</option>
            <option value="wallet">电子钱包</option>
            <option value="gift_card">礼品卡</option>
            <option value="other">其他</option>
          </select>
        </label>
        <label class="field">
          <span>币种</span>
          <select v-model="accountForm.currencyCode" :disabled="props.maintenanceMode">
            <option v-for="c in (refData?.currencies ?? []).filter((x) => x.isActive)" :key="c.code" :value="c.code">
              {{ c.code }}
            </option>
          </select>
        </label>
        <label class="field">
          <span>启用账面余额管理</span>
          <select v-model="accountForm.balanceEnabled" :disabled="props.maintenanceMode">
            <option :value="true">启用（按流水计算）</option>
            <option :value="false">不启用（不虚构余额）</option>
          </select>
        </label>
        <label v-if="accountForm.balanceEnabled" class="field">
          <span>初始余额（最小单位）</span>
          <input v-model.number="accountForm.initialBalanceMinor" type="number" :disabled="props.maintenanceMode" />
        </label>
        <label class="field">
          <span>安全余量（最小单位）</span>
          <input v-model.number="accountForm.safetyMarginMinor" type="number" min="0" :disabled="props.maintenanceMode" />
        </label>
        <div class="actions-row full-span">
          <button class="button" type="submit" :disabled="saving || props.maintenanceMode">创建账户</button>
        </div>
      </form>

      <div v-if="loading" class="muted">加载中...</div>
      <div v-else class="stack">
        <div v-for="a in accounts" :key="a.id" class="list-item">
          <div>
            <strong>{{ a.name }}</strong>
            <span class="muted small"> · {{ a.accountKind }} · {{ a.channelName ?? "无渠道" }}</span>
            <div class="muted small">
              账面余额：
              {{ a.balanceEnabled && a.currentBalanceMinor !== null ? formatMinorMoney(a.currentBalanceMinor, a.currencyCode, refData?.currencies ?? []) : "未启用余额管理" }}
              · 安全余量：{{ formatMinorMoney(a.safetyMarginMinor, a.currencyCode, refData?.currencies ?? []) }}
            </div>
          </div>
          <div class="row-gap">
            <button class="button button-small button-ghost" type="button" @click="handleViewLedger(a)">
              流水
            </button>
            <button class="button button-small" type="button" @click="handleForecast(a)">
              30天预测
            </button>
          </div>
        </div>
      </div>
    </section>

    <section class="card stack">
      <h2 class="card-title">充值、校准与账户间划转</h2>
      <form class="inline-form" @submit.prevent="handleRecharge">
        <select v-model="rechargeForm.accountId" required :disabled="props.maintenanceMode">
          <option value="">选择充值账户</option>
          <option v-for="a in accounts.filter((x) => x.balanceEnabled)" :key="a.id" :value="a.id">
            {{ a.name }} ({{ a.currencyCode }})
          </option>
        </select>
        <input v-model.number="rechargeForm.amountMinor" type="number" min="1" placeholder="面值/充值额" required :disabled="props.maintenanceMode" />
        <input v-model="rechargeForm.purchaseCostMinor" placeholder="实际购入成本 CNY(选填)" :disabled="props.maintenanceMode" />
        <input v-model="rechargeForm.note" placeholder="备注" :disabled="props.maintenanceMode" />
        <button class="button" type="submit" :disabled="saving || props.maintenanceMode">充值入账</button>
      </form>

      <form class="inline-form" @submit.prevent="handleCalibrate">
        <select v-model="calibrateForm.accountId" required :disabled="props.maintenanceMode">
          <option value="">选择校准账户</option>
          <option v-for="a in accounts.filter((x) => x.balanceEnabled)" :key="a.id" :value="a.id">
            {{ a.name }} ({{ a.currencyCode }})
          </option>
        </select>
        <input v-model.number="calibrateForm.targetBalanceMinor" type="number" placeholder="核对后实际余额" required :disabled="props.maintenanceMode" />
        <input v-model="calibrateForm.note" placeholder="校准说明" :disabled="props.maintenanceMode" />
        <button class="button button-ghost" type="submit" :disabled="saving || props.maintenanceMode">生成校准流水</button>
      </form>

      <form class="inline-form" @submit.prevent="handleTransfer">
        <select v-model="transferForm.fromAccountId" required :disabled="props.maintenanceMode">
          <option value="">转出账户</option>
          <option v-for="a in accounts.filter((x) => x.balanceEnabled)" :key="a.id" :value="a.id">{{ a.name }} ({{ a.currencyCode }})</option>
        </select>
        <select v-model="transferForm.toAccountId" required :disabled="props.maintenanceMode">
          <option value="">转入账户</option>
          <option v-for="a in accounts.filter((x) => x.balanceEnabled)" :key="a.id" :value="a.id">{{ a.name }} ({{ a.currencyCode }})</option>
        </select>
        <input v-model.number="transferForm.fromMinor" type="number" min="1" placeholder="转出额" required :disabled="props.maintenanceMode" />
        <input v-model.number="transferForm.toMinor" type="number" min="1" placeholder="转入额" required :disabled="props.maintenanceMode" />
        <input v-model.number="transferForm.feeMinor" type="number" min="0" placeholder="手续费" :disabled="props.maintenanceMode" />
        <button class="button button-warn" type="submit" :disabled="saving || props.maintenanceMode">执行划转</button>
      </form>

      <div class="divider" />
      <div class="muted small">
        礼品卡参考分摊计算器（仅作参考，手填实际成本优先）：
        面值 <input v-model.number="giftCalc.face" type="number" style="width: 90px; display: inline" />
        实付 <input v-model.number="giftCalc.cost" type="number" style="width: 90px; display: inline" />
        消耗 <input v-model.number="giftCalc.consume" type="number" style="width: 90px; display: inline" />
        ⇒ 参考成本：<strong>{{ computeGiftCardReferenceCost(giftCalc.consume, giftCalc.face, giftCalc.cost) ?? "-" }}</strong>
      </div>
    </section>

    <section v-if="activeForecast" class="card stack">
      <div class="card-header">
        <h3 class="card-title">30 天资金预测：{{ activeForecast.accountName }} ({{ activeForecast.currencyCode }})</h3>
        <button class="button button-small button-ghost" type="button" @click="activeForecast = null">关闭</button>
      </div>
      <div class="grid">
        <div class="item">
          <dt>预计总支出</dt>
          <dd>{{ formatMinorMoney(activeForecast.totalProjectedOutflowMinor, activeForecast.currencyCode, refData?.currencies ?? []) }}</dd>
        </div>
        <div class="item">
          <dt>首次缺口日期 / 缺口额</dt>
          <dd>{{ activeForecast.firstShortfallDate ? `${activeForecast.firstShortfallDate} (缺 ${activeForecast.firstGapMinor})` : "无缺口" }}</dd>
        </div>
        <div class="item">
          <dt>建议补充金额</dt>
          <dd>{{ formatMinorMoney(activeForecast.suggestedTopUpMinor, activeForecast.currencyCode, refData?.currencies ?? []) }}</dd>
        </div>
        <div class="item">
          <dt>未分配账户应付（单列）</dt>
          <dd>{{ activeForecast.unassignedPayableCount }} 笔</dd>
        </div>
      </div>
    </section>

    <section v-if="selectedLedger" class="card stack">
      <div class="card-header">
        <h3 class="card-title">账户流水：{{ selectedLedger.accountName }}</h3>
        <button class="button button-small button-ghost" type="button" @click="selectedLedger = null">关闭</button>
      </div>
      <div v-for="l in selectedLedger.items" :key="l.id" class="list-item small">
        <span>[{{ l.kind }}] {{ l.signedMinor }} {{ l.currencyCode }} · {{ l.note }}</span>
        <span class="muted">{{ l.occurredAt }}</span>
      </div>
    </section>
  </div>
</template>
