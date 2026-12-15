<script setup lang="ts">
import { onMounted, reactive, ref } from "vue";
import type { ReferenceDataBundle, SubscriptionItem } from "../../shared/api";
import { ApiClientError, getReferenceData } from "../api/client";
import {
  archiveSubscriptionApi,
  createSubscriptionApi,
  formatMinorMoney,
  listSubscriptionsApi,
  manualAdvanceIssueApi,
  pauseSubscriptionApi,
  resumeSubscriptionApi,
} from "../api/s02";
import LocalIcon from "../components/LocalIcon.vue";

const props = defineProps<{
  maintenanceMode: boolean;
}>();

const loading = ref(false);
const saving = ref(false);
const errorMessage = ref<string | null>(null);
const notice = ref<string | null>(null);
const subscriptions = ref<SubscriptionItem[]>([]);
const refData = ref<ReferenceDataBundle | null>(null);

const todayStr = new Date().toISOString().slice(0, 10);
const resumeDates = reactive<Record<string, string>>({});

const form = reactive({
  name: "",
  platformId: "",
  categoryId: "",
  businessType: "personal",
  billingMode: "recurring",
  planName: "",
  regionCode: "",
  accountIdentifier: "",
  amountMinor: 0,
  currencyCode: "CNY",
  paymentMethodNote: "",
  autoRenew: true,
  anchorDate: todayStr,
  cycleUnit: "month",
  cycleInterval: 1,
  notes: "",
});

async function loadAll(): Promise<void> {
  loading.value = true;
  errorMessage.value = null;
  try {
    const [subs, refs] = await Promise.all([
      listSubscriptionsApi(),
      getReferenceData(),
    ]);
    subscriptions.value = subs;
    refData.value = refs;
    for (const s of subs) {
      if (!resumeDates[s.id]) {
        resumeDates[s.id] = todayStr;
      }
    }
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "加载订阅失败。";
  } finally {
    loading.value = false;
  }
}

async function handleCreate(): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    await createSubscriptionApi({
      name: form.name,
      platformId: form.platformId || null,
      categoryId: form.categoryId || null,
      businessType: form.businessType,
      billingMode: form.billingMode,
      planName: form.planName,
      regionCode: form.regionCode || null,
      accountIdentifier: form.accountIdentifier,
      amountMinor: form.billingMode === "free" ? 0 : form.amountMinor,
      currencyCode: form.currencyCode,
      paymentMethodNote: form.paymentMethodNote,
      autoRenew: form.autoRenew,
      anchorDate: form.anchorDate,
      cycleUnit: form.cycleUnit,
      cycleInterval: form.cycleInterval,
      notes: form.notes,
    });
    form.name = "";
    form.planName = "";
    form.accountIdentifier = "";
    form.notes = "";
    notice.value = "订阅实例已创建。";
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "创建订阅失败。";
  } finally {
    saving.value = false;
  }
}

async function handlePause(sub: SubscriptionItem): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    await pauseSubscriptionApi(sub.id, sub.version);
    notice.value = `已暂停 ${sub.name}（暂停期间不自动补账）。`;
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "暂停失败。";
  } finally {
    saving.value = false;
  }
}

async function handleResume(sub: SubscriptionItem): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    const anchor = resumeDates[sub.id] || todayStr;
    await resumeSubscriptionApi(sub.id, anchor, sub.version);
    notice.value = `已恢复 ${sub.name}，新账期锚点为 ${anchor}。`;
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "恢复失败。";
  } finally {
    saving.value = false;
  }
}

async function handleArchive(sub: SubscriptionItem): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    await archiveSubscriptionApi(sub.id, sub.version);
    notice.value = `已归档 ${sub.name}（保留全部账单历史）。`;
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "归档失败。";
  } finally {
    saving.value = false;
  }
}

async function handleAdvanceIssue(sub: SubscriptionItem): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    const res = await manualAdvanceIssueApi(sub.id);
    notice.value = `已提前生成 ${sub.name} 账单（起始日 ${res.issuedStartDate}）。`;
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "提前出账失败。";
  } finally {
    saving.value = false;
  }
}

function formatBusinessType(t: string): string {
  if (t === "personal") return "个人订阅";
  if (t === "shared_host") return "自建合租";
  if (t === "shared_participant") return "参与合租";
  return t;
}

function formatBillingMode(m: string): string {
  if (m === "recurring") return "周期续费";
  if (m === "free") return "免费";
  if (m === "one_time") return "一次性购买";
  if (m === "lifetime") return "永久授权";
  return m;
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
        <h2 class="card-title">新增订阅实例</h2>
        <span class="muted small">不保存平台密码或银行卡密钥</span>
      </div>

      <form class="form-grid" @submit.prevent="handleCreate">
        <label class="field">
          <span>订阅名称</span>
          <input v-model="form.name" required placeholder="例如 YouTube Family HK" :disabled="props.maintenanceMode" />
        </label>

        <label class="field">
          <span>所属平台</span>
          <select v-model="form.platformId" :disabled="props.maintenanceMode">
            <option value="">自定义 / 不关联预置平台</option>
            <option
              v-for="p in (refData?.platforms ?? []).filter((x) => x.isActive)"
              :key="p.id"
              :value="p.id"
            >
              {{ p.name }}
            </option>
          </select>
        </label>

        <label class="field">
          <span>业务类型</span>
          <select v-model="form.businessType" :disabled="props.maintenanceMode">
            <option value="personal">个人订阅</option>
            <option value="shared_host">自建合租（可建车）</option>
            <option value="shared_participant">参与合租</option>
          </select>
        </label>

        <label class="field">
          <span>计费方式</span>
          <select v-model="form.billingMode" :disabled="props.maintenanceMode">
            <option value="recurring">周期计费</option>
            <option value="free">免费</option>
            <option value="one_time">一次性购买</option>
            <option value="lifetime">永久授权</option>
          </select>
        </label>

        <label class="field">
          <span>套餐 / 账号标识（非密码）</span>
          <input v-model="form.accountIdentifier" placeholder="例如 family@example.com" :disabled="props.maintenanceMode" />
        </label>

        <label class="field">
          <span>订阅地区</span>
          <select v-model="form.regionCode" :disabled="props.maintenanceMode">
            <option value="">未指定</option>
            <option
              v-for="r in (refData?.regions ?? []).filter((x) => x.isActive)"
              :key="r.id"
              :value="r.code"
            >
              {{ r.code }} · {{ r.name }}
            </option>
          </select>
        </label>

        <label class="field">
          <span>金额（最小货币单位整数，如分/元）</span>
          <input
            v-model.number="form.amountMinor"
            type="number"
            min="0"
            :disabled="props.maintenanceMode || form.billingMode === 'free'"
          />
        </label>

        <label class="field">
          <span>币种</span>
          <select v-model="form.currencyCode" :disabled="props.maintenanceMode">
            <option
              v-for="c in (refData?.currencies ?? []).filter((x) => x.isActive)"
              :key="c.code"
              :value="c.code"
            >
              {{ c.code }} · {{ c.name }}
            </option>
          </select>
        </label>

        <label class="field">
          <span>账期锚点日期</span>
          <input v-model="form.anchorDate" type="date" required :disabled="props.maintenanceMode" />
        </label>

        <label class="field">
          <span>周期单位</span>
          <select v-model="form.cycleUnit" :disabled="props.maintenanceMode || form.billingMode !== 'recurring'">
            <option value="day">天</option>
            <option value="week">周</option>
            <option value="month">自然月</option>
            <option value="quarter">自然季</option>
            <option value="year">自然年</option>
          </select>
        </label>

        <label class="field">
          <span>周期步长</span>
          <input
            v-model.number="form.cycleInterval"
            type="number"
            min="1"
            max="120"
            :disabled="props.maintenanceMode || form.billingMode !== 'recurring'"
          />
        </label>

        <label class="field">
          <span>支付方式备注</span>
          <input v-model="form.paymentMethodNote" placeholder="例如 Visa 尾号 1234" :disabled="props.maintenanceMode" />
        </label>

        <div class="actions-row full-span">
          <button class="button" type="submit" :disabled="saving || props.maintenanceMode">
            {{ saving ? "提交中..." : "创建订阅" }}
          </button>
        </div>
      </form>
    </section>

    <section class="card stack">
      <div class="card-header">
        <h2 class="card-title">订阅列表 ({{ subscriptions.length }})</h2>
        <button class="button button-small button-ghost" type="button" @click="loadAll">
          刷新
        </button>
      </div>

      <div v-if="loading" class="muted">加载中...</div>
      <div v-else-if="subscriptions.length === 0" class="muted">暂无订阅记录。</div>
      <div v-else class="stack">
        <article
          v-for="sub in subscriptions"
          :key="sub.id"
          class="list-item"
          :class="{ inactive: sub.status === 'archived' }"
        >
          <div class="stack" style="gap: 0.35rem; flex: 1">
            <div class="row-gap">
              <LocalIcon :name="sub.effectiveIconKey" />
              <strong>{{ sub.name }}</strong>
              <span class="badge badge-ok">{{ formatBusinessType(sub.businessType) }}</span>
              <span class="badge badge-degraded">{{ formatBillingMode(sub.billingMode) }}</span>
              <span class="muted small">状态：{{ sub.status }}</span>
            </div>
            <div class="muted small">
              金额：{{ formatMinorMoney(sub.amountMinor, sub.currencyCode, refData?.currencies ?? []) }}
              · 账号：{{ sub.accountIdentifier || "-" }}
              · 下期起始：{{ sub.schedule?.nextStartDate ?? "-" }}
              · 提前出账/截止：{{ sub.effectiveLeadDays }}/{{ sub.effectiveDueOffsetDays }} 天
            </div>
          </div>

          <div class="actions-row">
            <button
              v-if="sub.status === 'active' && sub.billingMode === 'recurring'"
              class="button button-small button-ghost"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="handleAdvanceIssue(sub)"
            >
              手动提前出账
            </button>
            <button
              v-if="sub.status === 'active'"
              class="button button-small button-warn"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="handlePause(sub)"
            >
              暂停
            </button>
            <template v-if="sub.status === 'paused'">
              <input
                v-model="resumeDates[sub.id]"
                type="date"
                style="width: auto"
                :disabled="props.maintenanceMode"
              />
              <button
                class="button button-small"
                type="button"
                :disabled="saving || props.maintenanceMode"
                @click="handleResume(sub)"
              >
                恢复
              </button>
            </template>
            <button
              v-if="sub.status !== 'archived'"
              class="button button-small button-ghost"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="handleArchive(sub)"
            >
              归档
            </button>
          </div>
        </article>
      </div>
    </section>
  </div>
</template>
