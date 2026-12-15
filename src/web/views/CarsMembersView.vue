<script setup lang="ts">
import { computed, onMounted, reactive, ref } from "vue";
import type {
  CarItem,
  MemberItem,
  MembershipItem,
  ReferenceDataBundle,
  SubscriptionItem,
} from "../../shared/api";
import { ApiClientError, getReferenceData } from "../api/client";
import {
  bindTgToMemberApi,
  confirmPlatformRemovalApi,
  createCarApi,
  createMemberApi,
  formatMinorMoney,
  joinCarMemberApi,
  leaveCarMemberApi,
  listCarsApi,
  listMembersApi,
  listMembershipsApi,
  listSubscriptionsApi,
  toggleArchiveMemberApi,
  unbindTgFromMemberApi,
} from "../api/s02";

const props = defineProps<{
  maintenanceMode: boolean;
}>();

const loading = ref(false);
const saving = ref(false);
const errorMessage = ref<string | null>(null);
const notice = ref<string | null>(null);

const cars = ref<CarItem[]>([]);
const subscriptions = ref<SubscriptionItem[]>([]);
const members = ref<MemberItem[]>([]);
const memberships = ref<MembershipItem[]>([]);
const refData = ref<ReferenceDataBundle | null>(null);

const todayStr = new Date().toISOString().slice(0, 10);
const leaveDates = reactive<Record<string, string>>({});
const bindTgIds = reactive<Record<string, string>>({});

const carForm = reactive({
  subscriptionId: "",
  title: "",
  totalCapacity: 6,
  reservedOwnerSeats: 1,
  reservedPendingSeats: 0,
  disabledSeats: 0,
  defaultAmountMinor: 1500,
  currencyCode: "CNY",
});

const memberForm = reactive({
  displayName: "",
  note: "",
});

const joinForm = reactive({
  carId: "",
  memberId: "",
  platformAccount: "",
  privateNote: "",
  startDate: todayStr,
  joinChargeMode: "next_cycle",
  joinCustomAmountMinor: 0,
  cycleUnit: "month",
  cycleInterval: 1,
  priceConfirmed: true,
});

const hostSubscriptionsWithoutCar = computed(() =>
  subscriptions.value.filter(
    (s) => s.businessType === "shared_host" && !s.carId && s.status !== "archived",
  ),
);

const pendingPlatformRemovals = computed(() =>
  memberships.value.filter((m) => m.platformRemovalPending),
);

async function loadAll(): Promise<void> {
  loading.value = true;
  errorMessage.value = null;
  try {
    const [c, s, m, ms, r] = await Promise.all([
      listCarsApi(),
      listSubscriptionsApi(),
      listMembersApi(),
      listMembershipsApi(),
      getReferenceData(),
    ]);
    cars.value = c;
    subscriptions.value = s;
    members.value = m;
    memberships.value = ms;
    refData.value = r;
    for (const item of ms) {
      if (!leaveDates[item.id]) {
        leaveDates[item.id] = todayStr;
      }
    }
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "加载合租数据失败。";
  } finally {
    loading.value = false;
  }
}

async function handleCreateCar(): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    await createCarApi({
      subscriptionId: carForm.subscriptionId,
      title: carForm.title,
      totalCapacity: carForm.totalCapacity,
      reservedOwnerSeats: carForm.reservedOwnerSeats,
      reservedPendingSeats: carForm.reservedPendingSeats,
      disabledSeats: carForm.disabledSeats,
      defaultAmountMinor: carForm.defaultAmountMinor,
      currencyCode: carForm.currencyCode,
    });
    carForm.title = "";
    carForm.subscriptionId = "";
    notice.value = "合租车已创建。";
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "创建合租车失败。";
  } finally {
    saving.value = false;
  }
}

async function handleCreateMember(): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    await createMemberApi({
      displayName: memberForm.displayName,
      note: memberForm.note,
    });
    memberForm.displayName = "";
    memberForm.note = "";
    notice.value = "成员已创建（可无 Telegram 参与后台合租）。";
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "创建成员失败。";
  } finally {
    saving.value = false;
  }
}

async function handleBindTg(memberId: string): Promise<void> {
  const tgUserId = bindTgIds[memberId]?.trim();
  if (!tgUserId) return;
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    await bindTgToMemberApi(memberId, { tgUserId });
    bindTgIds[memberId] = "";
    notice.value = "已显式绑定 TG User ID。";
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "绑定失败。";
  } finally {
    saving.value = false;
  }
}

async function handleUnbindTg(memberId: string): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    await unbindTgFromMemberApi(memberId);
    notice.value = "已解除 TG 绑定。";
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "解绑失败。";
  } finally {
    saving.value = false;
  }
}

async function handleArchiveMember(m: MemberItem): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    await toggleArchiveMemberApi(m.id, !m.isArchived, m.version);
    notice.value = m.isArchived ? "已恢复成员档案。" : "已归档成员（历史记录完整保留）。";
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "操作失败。";
  } finally {
    saving.value = false;
  }
}

async function handleJoinMember(): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    const selectedCar = cars.value.find((c) => c.id === joinForm.carId);
    await joinCarMemberApi(joinForm.carId, {
      memberId: joinForm.memberId,
      platformAccount: joinForm.platformAccount,
      privateNote: joinForm.privateNote,
      startDate: joinForm.startDate,
      joinChargeMode: joinForm.joinChargeMode,
      joinCustomAmountMinor:
        joinForm.joinChargeMode === "custom" ? joinForm.joinCustomAmountMinor : null,
      cycleUnit: joinForm.cycleUnit,
      cycleInterval: joinForm.cycleInterval,
      priceConfirmed: joinForm.priceConfirmed,
      expectedCarVersion: selectedCar?.version,
    });
    joinForm.platformAccount = "";
    joinForm.privateNote = "";
    notice.value = "成员上车成功。";
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "上车失败。";
  } finally {
    saving.value = false;
  }
}

async function handleLeave(mship: MembershipItem): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    const res = await leaveCarMemberApi(
      mship.id,
      leaveDates[mship.id] || todayStr,
      mship.version,
    );
    notice.value = res.immediate
      ? "已立即下车并释放席位，请在平台手动移除其账号后确认待办。"
      : "已设置计划下车日期，并生成平台账号移除待办。";
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "下车操作失败。";
  } finally {
    saving.value = false;
  }
}

async function handleConfirmRemoval(mshipId: string): Promise<void> {
  saving.value = true;
  errorMessage.value = null;
  notice.value = null;
  try {
    await confirmPlatformRemovalApi(mshipId, "后台已人工移除平台账号");
    notice.value = "已确认平台实际账号移除完成。";
    await loadAll();
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "确认失败。";
  } finally {
    saving.value = false;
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

    <section v-if="pendingPlatformRemovals.length > 0" class="card warn-box stack">
      <strong>下车平台移除待办 ({{ pendingPlatformRemovals.length }})</strong>
      <div
        v-for="item in pendingPlatformRemovals"
        :key="item.id"
        class="row-between"
      >
        <span>
          {{ item.carTitle }} · {{ item.memberDisplayName }}（平台账号：{{ item.platformAccount || "未登记" }}，生效日：{{ item.leaveEffectiveDate }}）
        </span>
        <button
          class="button button-small"
          type="button"
          :disabled="saving || props.maintenanceMode"
          @click="handleConfirmRemoval(item.id)"
        >
          确认已从平台移除
        </button>
      </div>
    </section>

    <section class="card stack">
      <h2 class="card-title">新建合租车（基于自建合租订阅）</h2>
      <div v-if="hostSubscriptionsWithoutCar.length === 0" class="muted small">
        暂无可用的未建车“自建合租”订阅，请先在“订阅”页创建。
      </div>
      <form v-else class="form-grid" @submit.prevent="handleCreateCar">
        <label class="field">
          <span>关联自建合租订阅</span>
          <select v-model="carForm.subscriptionId" required :disabled="props.maintenanceMode">
            <option value="">请选择订阅</option>
            <option v-for="s in hostSubscriptionsWithoutCar" :key="s.id" :value="s.id">
              {{ s.name }}
            </option>
          </select>
        </label>
        <label class="field">
          <span>车名称</span>
          <input v-model="carForm.title" required placeholder="例如 YouTube 一号车" :disabled="props.maintenanceMode" />
        </label>
        <label class="field">
          <span>总席位数</span>
          <input v-model.number="carForm.totalCapacity" type="number" min="1" :disabled="props.maintenanceMode" />
        </label>
        <label class="field">
          <span>自留席位</span>
          <input v-model.number="carForm.reservedOwnerSeats" type="number" min="0" :disabled="props.maintenanceMode" />
        </label>
        <label class="field">
          <span>预留席位</span>
          <input v-model.number="carForm.reservedPendingSeats" type="number" min="0" :disabled="props.maintenanceMode" />
        </label>
        <label class="field">
          <span>停用席位</span>
          <input v-model.number="carForm.disabledSeats" type="number" min="0" :disabled="props.maintenanceMode" />
        </label>
        <label class="field">
          <span>车默认成员单价（最小单位）</span>
          <input v-model.number="carForm.defaultAmountMinor" type="number" min="0" :disabled="props.maintenanceMode" />
        </label>
        <label class="field">
          <span>默认币种</span>
          <select v-model="carForm.currencyCode" :disabled="props.maintenanceMode">
            <option
              v-for="c in (refData?.currencies ?? []).filter((x) => x.isActive)"
              :key="c.code"
              :value="c.code"
            >
              {{ c.code }}
            </option>
          </select>
        </label>
        <div class="actions-row full-span">
          <button class="button" type="submit" :disabled="saving || props.maintenanceMode">
            创建合租车
          </button>
        </div>
      </form>
    </section>

    <section class="card stack">
      <div class="card-header">
        <h2 class="card-title">合租车与席位派生状态 ({{ cars.length }})</h2>
        <button class="button button-small button-ghost" type="button" @click="loadAll">
          刷新
        </button>
      </div>
      <div v-if="loading" class="muted">加载中...</div>
      <div v-else-if="cars.length === 0" class="muted">暂无合租车。</div>
      <div v-else class="grid">
        <div v-for="car in cars" :key="car.id" class="item stack" style="gap: 0.35rem">
          <strong>{{ car.title }}</strong>
          <div class="muted small">
            默认价：{{ formatMinorMoney(car.defaultAmountMinor, car.currencyCode, refData?.currencies ?? []) }}
            · 审核模式：{{ car.effectiveTrustMode === "trust" ? "信任" : "审核" }}
          </div>
          <div class="small">
            总 {{ car.seats.totalCapacity }} ｜ 占用 {{ car.seats.occupiedSeats }} ｜ 空闲 {{ car.seats.availableSeats }} ｜ 自留 {{ car.seats.reservedOwnerSeats }} ｜ 预留 {{ car.seats.reservedPendingSeats }} ｜ 停用 {{ car.seats.disabledSeats }}
          </div>
        </div>
      </div>
    </section>

    <section class="card stack">
      <h2 class="card-title">成员上车（含私有平台账号与首期模式）</h2>
      <form class="form-grid" @submit.prevent="handleJoinMember">
        <label class="field">
          <span>合租车</span>
          <select v-model="joinForm.carId" required :disabled="props.maintenanceMode">
            <option value="">请选择车</option>
            <option v-for="c in cars" :key="c.id" :value="c.id">
              {{ c.title }}（剩余 {{ c.seats.availableSeats }} 席）
            </option>
          </select>
        </label>
        <label class="field">
          <span>成员</span>
          <select v-model="joinForm.memberId" required :disabled="props.maintenanceMode">
            <option value="">请选择成员</option>
            <option
              v-for="m in members.filter((x) => !x.isArchived)"
              :key="m.id"
              :value="m.id"
            >
              {{ m.displayName }} {{ m.tgIdentity ? `(TG:${m.tgIdentity.tgUserId})` : "(非TG)" }}
            </option>
          </select>
        </label>
        <label class="field">
          <span>实际平台账号（仅后台可见）</span>
          <input v-model="joinForm.platformAccount" placeholder="如 member@gmail.com" :disabled="props.maintenanceMode" />
        </label>
        <label class="field">
          <span>上车日期</span>
          <input v-model="joinForm.startDate" type="date" required :disabled="props.maintenanceMode" />
        </label>
        <label class="field">
          <span>中途上车首期收费</span>
          <select v-model="joinForm.joinChargeMode" :disabled="props.maintenanceMode">
            <option value="next_cycle">下期收费</option>
            <option value="full_current">本期全额</option>
            <option value="custom">自定义金额</option>
          </select>
        </label>
        <label v-if="joinForm.joinChargeMode === 'custom'" class="field">
          <span>自定义首期金额（最小单位）</span>
          <input v-model.number="joinForm.joinCustomAmountMinor" type="number" min="0" :disabled="props.maintenanceMode" />
        </label>
        <div class="actions-row full-span">
          <button class="button" type="submit" :disabled="saving || props.maintenanceMode">
            确认上车
          </button>
        </div>
      </form>

      <div class="divider" />
      <h3 class="card-title">车上成员关系 ({{ memberships.length }})</h3>
      <div v-for="ms in memberships" :key="ms.id" class="list-item" :class="{ inactive: ms.status === 'ended' }">
        <div class="stack" style="gap: 0.25rem">
          <strong>{{ ms.carTitle }} · {{ ms.memberDisplayName }}</strong>
          <div class="muted small">
            状态：{{ ms.status }} · 平台账号（私密）：{{ ms.platformAccount || "-" }}
            · 应付：{{ formatMinorMoney(ms.effectiveAmountMinor, ms.effectiveCurrencyCode, refData?.currencies ?? []) }}
            · 下期：{{ ms.schedule?.nextStartDate ?? "-" }}
          </div>
        </div>
        <div v-if="ms.status !== 'ended'" class="row-gap">
          <input
            v-model="leaveDates[ms.id]"
            type="date"
            style="width: auto"
            :disabled="props.maintenanceMode"
          />
          <button
            class="button button-small button-warn"
            type="button"
            :disabled="saving || props.maintenanceMode"
            @click="handleLeave(ms)"
          >
            下车
          </button>
        </div>
      </div>
    </section>

    <section class="card stack">
      <h2 class="card-title">全局成员库（支持非 TG 与显式绑定）</h2>
      <form class="inline-form" @submit.prevent="handleCreateMember">
        <input v-model="memberForm.displayName" placeholder="自定义名称（优先于 TG 昵称）" required :disabled="props.maintenanceMode" />
        <input v-model="memberForm.note" placeholder="备注" :disabled="props.maintenanceMode" />
        <button class="button" type="submit" :disabled="saving || props.maintenanceMode">
          新建成员
        </button>
      </form>

      <div class="stack">
        <div v-for="m in members" :key="m.id" class="list-item" :class="{ inactive: m.isArchived }">
          <div>
            <strong>{{ m.displayName }}</strong>
            <div class="muted small">
              {{ m.tgIdentity ? `已绑定 TG ID: ${m.tgIdentity.tgUserId}` : "非 TG 成员（未绑定）" }}
              {{ m.note ? ` · ${m.note}` : "" }}
            </div>
          </div>
          <div class="row-gap">
            <template v-if="!m.tgIdentity && !m.isArchived">
              <input
                v-model="bindTgIds[m.id]"
                placeholder="输入 TG User ID"
                style="width: 160px"
                :disabled="props.maintenanceMode"
              />
              <button
                class="button button-small button-ghost"
                type="button"
                :disabled="saving || props.maintenanceMode || !bindTgIds[m.id]"
                @click="handleBindTg(m.id)"
              >
                绑定 TG
              </button>
            </template>
            <button
              v-else-if="m.tgIdentity"
              class="button button-small button-ghost"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="handleUnbindTg(m.id)"
            >
              解绑 TG
            </button>
            <button
              class="button button-small button-ghost"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="handleArchiveMember(m)"
            >
              {{ m.isArchived ? "取消归档" : "归档" }}
            </button>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>
