<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from "vue";
import type {
  MemberItem,
  TelegramMemberLookupResult,
} from "../../../shared/api";
import { ApiClientError } from "../../api/client";
import {
  bindTgToMemberApi,
  createMemberApi,
  deleteMemberApi,
  toggleArchiveMemberApi,
  unbindTgFromMemberApi,
  updateMemberApi,
} from "../../api/s02";
import { lookupTelegramMemberApi } from "../../api/s04";

const props = defineProps<{
  maintenanceMode: boolean;
  loading: boolean;
  members: MemberItem[];
}>();

const emit = defineEmits<{
  refresh: [];
  notice: [message: string | null];
  error: [message: string | null];
}>();

const saving = ref(false);

const showArchivedMembers = ref(false);

const showCreateMemberModal = ref(false);

// 成员通讯录（独立页签 + 弹窗新建/编辑）
const memberForm = reactive({
  displayName: "",
  tgUserId: "",
  note: "",
});
const createTgLookingUp = ref(false);
const createTgLookup = ref<TelegramMemberLookupResult | null>(null);
const createTgLookupError = ref<string | null>(null);

const editingMemberId = ref<string | null>(null);
const editMemberForm = reactive({
  version: 1,
  displayName: "",
  tgUserId: "",
  originalTgUserId: "",
  note: "",
});
const editTgLookingUp = ref(false);
const editTgLookup = ref<TelegramMemberLookupResult | null>(null);
const editTgLookupError = ref<string | null>(null);

const activeMembers = computed(() =>
  props.members
    .filter((x) => !x.isArchived)
    .sort((a, b) => a.displayName.localeCompare(b.displayName, "zh-CN")),
);

const archivedMembersCount = computed(
  () => props.members.filter((m) => m.isArchived).length,
);

const visibleMembers = computed(() => {
  const list = showArchivedMembers.value ? props.members : activeMembers.value;
  return [...list].sort((a, b) => {
    if (a.isArchived !== b.isArchived) return a.isArchived ? 1 : -1;
    return a.displayName.localeCompare(b.displayName, "zh-CN");
  });
});

const editingMember = computed(
  () => props.members.find((m) => m.id === editingMemberId.value) ?? null,
);

// --- 成员通讯录 ---
function openCreateMemberModal(): void {
  emit("error", null);
  emit("notice", null);
  memberForm.displayName = "";
  memberForm.tgUserId = "";
  memberForm.note = "";
  createTgLookup.value = null;
  createTgLookupError.value = null;
  showCreateMemberModal.value = true;
}

function clearCreateTgLookup(): void {
  createTgLookup.value = null;
  createTgLookupError.value = null;
}

function clearEditTgLookup(): void {
  editTgLookup.value = null;
  editTgLookupError.value = null;
}

async function handleLookupMemberTg(mode: "create" | "edit"): Promise<void> {
  const tgUserId = (mode === "create" ? memberForm.tgUserId : editMemberForm.tgUserId).trim();
  const loadingRef = mode === "create" ? createTgLookingUp : editTgLookingUp;
  const resultRef = mode === "create" ? createTgLookup : editTgLookup;
  const errRef = mode === "create" ? createTgLookupError : editTgLookupError;

  resultRef.value = null;
  errRef.value = null;
  if (!tgUserId) {
    errRef.value = "请先输入纯数字 Telegram ID。";
    return;
  }

  loadingRef.value = true;
  try {
    const res = await lookupTelegramMemberApi({ tgUserId });
    resultRef.value = res;
    if (mode === "create" && !memberForm.displayName.trim() && res.tgDisplayName) {
      memberForm.displayName = res.tgDisplayName;
    }
  } catch (err) {
    errRef.value = err instanceof ApiClientError ? err.message : "核实 Telegram ID 失败。";
  } finally {
    loadingRef.value = false;
  }
}

async function handleCreateMember(): Promise<void> {
  saving.value = true;
  emit("error", null);
  emit("notice", null);
  try {
    const tgId = memberForm.tgUserId.trim();
    const verified = createTgLookup.value?.tgUserId === tgId ? createTgLookup.value : null;
    await createMemberApi({
      displayName: memberForm.displayName.trim(),
      note: memberForm.note.trim(),
      tgUserId: tgId || undefined,
      tgDisplayName: verified?.tgDisplayName || undefined,
      tgUsername: verified?.tgUsername || undefined,
    });
    showCreateMemberModal.value = false;
    memberForm.displayName = "";
    memberForm.tgUserId = "";
    memberForm.note = "";
    createTgLookup.value = null;
    createTgLookupError.value = null;
    emit("notice", tgId ? "成员已创建并绑定 Telegram。" : "成员已创建。");
    emit("refresh");
  } catch (err) {
    emit("error", err instanceof ApiClientError ? err.message : "创建成员失败。");
  } finally {
    saving.value = false;
  }
}

function openEditMember(m: MemberItem): void {
  emit("error", null);
  emit("notice", null);
  editingMemberId.value = m.id;
  editMemberForm.version = m.version;
  editMemberForm.displayName = m.displayName;
  editMemberForm.tgUserId = m.tgIdentity?.tgUserId ?? "";
  editMemberForm.originalTgUserId = m.tgIdentity?.tgUserId ?? "";
  editMemberForm.note = m.note;
  editTgLookup.value = null;
  editTgLookupError.value = null;
}

async function handleSaveMemberEdit(): Promise<void> {
  const id = editingMemberId.value;
  if (!id) return;
  saving.value = true;
  emit("error", null);
  emit("notice", null);
  try {
    await updateMemberApi(id, {
      expectedVersion: editMemberForm.version,
      displayName: editMemberForm.displayName.trim(),
      note: editMemberForm.note.trim(),
    });
    const nextTg = editMemberForm.tgUserId.trim();
    const prevTg = editMemberForm.originalTgUserId.trim();
    const verified = editTgLookup.value?.tgUserId === nextTg ? editTgLookup.value : null;
    const hasVerifiedProfile = Boolean(verified && (verified.tgDisplayName || verified.tgUsername));
    if (nextTg !== prevTg) {
      if (nextTg) {
        if (prevTg) {
          await unbindTgFromMemberApi(id);
        }
        await bindTgToMemberApi(id, {
          tgUserId: nextTg,
          ...(verified?.tgDisplayName ? { tgDisplayName: verified.tgDisplayName } : {}),
          ...(verified?.tgUsername ? { tgUsername: verified.tgUsername } : {}),
        });
      } else if (prevTg) {
        await unbindTgFromMemberApi(id);
      }
    } else if (nextTg && hasVerifiedProfile) {
      await bindTgToMemberApi(id, {
        tgUserId: nextTg,
        ...(verified?.tgDisplayName ? { tgDisplayName: verified.tgDisplayName } : {}),
        ...(verified?.tgUsername ? { tgUsername: verified.tgUsername } : {}),
      });
    }
    emit("notice", `已更新成员「${editMemberForm.displayName.trim()}」。`);
    editingMemberId.value = null;
    editTgLookup.value = null;
    editTgLookupError.value = null;
    emit("refresh");
  } catch (err) {
    emit("error", err instanceof ApiClientError ? err.message : "更新成员失败。");
  } finally {
    saving.value = false;
  }
}

async function handleDeleteMember(m: MemberItem): Promise<void> {
  if (!window.confirm(`确定彻底删除成员「${m.displayName}」吗？\n已有上车或付款记录的成员不可删除，请改用归档。`)) {
    return;
  }
  saving.value = true;
  emit("error", null);
  emit("notice", null);
  try {
    await deleteMemberApi(m.id, m.version);
    if (editingMemberId.value === m.id) editingMemberId.value = null;
    emit("notice", `已删除成员「${m.displayName}」。`);
    emit("refresh");
  } catch (err) {
    emit("error", err instanceof ApiClientError ? err.message : "删除成员失败。");
  } finally {
    saving.value = false;
  }
}

async function handleArchiveMember(m: MemberItem): Promise<void> {
  saving.value = true;
  emit("error", null);
  emit("notice", null);
  try {
    await toggleArchiveMemberApi(m.id, !m.isArchived, m.version);
    emit(
      "notice",
      m.isArchived
        ? `已恢复成员「${m.displayName}」。`
        : `已归档成员「${m.displayName}」（可在“显示已归档”中恢复）。`,
    );
    emit("refresh");
  } catch (err) {
    emit("error", err instanceof ApiClientError ? err.message : "操作失败。");
  } finally {
    saving.value = false;
  }
}

function handleEscKey(e: KeyboardEvent): void {
  if (e.key !== "Escape") return;
  if (showCreateMemberModal.value) showCreateMemberModal.value = false;
  if (editingMemberId.value) editingMemberId.value = null;
}

onMounted(() => {
  window.addEventListener("keydown", handleEscKey);
});

onBeforeUnmount(() => {
  window.removeEventListener("keydown", handleEscKey);
});
</script>

<template>
  <div class="stack">
    <!-- ================= 页签 3：成员通讯录（列表优先 + 弹窗新建） ================= -->
    <template v-if="true">
      <section class="card stack">
        <div class="card-header">
          <h2 class="card-title">成员通讯录 ({{ visibleMembers.length }})</h2>
          <div class="row-gap">
            <button
              class="button button-small"
              type="button"
              :disabled="saving || props.maintenanceMode"
              @click="openCreateMemberModal"
            >
              + 新建成员
            </button>
            <button
              v-if="archivedMembersCount > 0"
              class="button button-small button-ghost"
              type="button"
              @click="showArchivedMembers = !showArchivedMembers"
            >
              {{
                showArchivedMembers
                  ? `隐藏已归档 (${archivedMembersCount})`
                  : `显示已归档 (${archivedMembersCount})`
              }}
            </button>
            <button class="button button-small button-ghost" type="button" @click="emit('refresh')">
              刷新
            </button>
          </div>
        </div>

        <div v-if="props.loading" class="muted">加载中...</div>
        <div v-else-if="visibleMembers.length === 0" class="muted">暂无成员记录，点击右上角「+ 新建成员」添加。</div>
        <div v-else class="stack list-scroll">
          <div
            v-for="m in visibleMembers"
            :key="m.id"
            class="list-item"
            :class="{ inactive: m.isArchived }"
          >
            <div class="stack" style="gap: 0.2rem; flex: 1; min-width: 0">
              <div class="row-gap" style="flex-wrap: wrap">
                <strong>{{ m.displayName }}</strong>
                <span :class="m.isArchived ? 'badge badge-muted' : 'badge badge-ok'">
                  {{ m.isArchived ? "已归档" : "正常" }}
                </span>
                <span v-if="m.tgIdentity" class="badge badge-muted">
                  TG: {{ m.tgIdentity.tgUserId }}
                </span>
              </div>
              <div class="muted small">
                {{ m.tgIdentity ? "已绑定 Telegram（支持群内一键确认付款）" : "未绑定 Telegram" }}
                <template v-if="m.note"> · 备注：{{ m.note }}</template>
              </div>
            </div>
            <div class="actions-row">
              <button
                v-if="!m.isArchived"
                class="button button-small button-ghost"
                type="button"
                :disabled="saving || props.maintenanceMode"
                @click="openEditMember(m)"
              >
                编辑
              </button>
              <button
                class="button button-small button-ghost"
                type="button"
                :disabled="saving || props.maintenanceMode"
                @click="handleArchiveMember(m)"
              >
                {{ m.isArchived ? "恢复" : "归档" }}
              </button>
              <button
                class="button button-small button-danger"
                type="button"
                :disabled="saving || props.maintenanceMode"
                @click="handleDeleteMember(m)"
              >
                删除
              </button>
            </div>
          </div>
        </div>
      </section>
    </template>


    <!-- 弹窗 3A：新建成员（含 Telegram ID） -->
    <div
      v-if="showCreateMemberModal"
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      @click.self="showCreateMemberModal = false"
    >
      <div class="modal-dialog">
        <div class="modal-header">
          <h3 class="card-title">新建成员</h3>
          <button
            class="floating-toast-close"
            type="button"
            aria-label="关闭新建成员弹窗"
            @click="showCreateMemberModal = false"
          >
            ✕
          </button>
        </div>
        <form class="modal-body" @submit.prevent="handleCreateMember">
          <div class="form-grid">
            <label class="field">
              <span>成员名称 *</span>
              <input
                v-model="memberForm.displayName"
                placeholder="例如：张三"
                required
                :disabled="props.maintenanceMode"
              />
            </label>
            <label class="field">
              <span>Telegram ID（选填，纯数字）</span>
              <div style="display: flex; gap: 0.5rem; align-items: center;">
                <input
                  v-model="memberForm.tgUserId"
                  style="flex: 1; min-width: 0;"
                  placeholder="例如：123456789"
                  :disabled="props.maintenanceMode"
                  @input="clearCreateTgLookup"
                />
                <button
                  class="button button-small button-ghost"
                  type="button"
                  :disabled="createTgLookingUp || !memberForm.tgUserId.trim()"
                  @click="handleLookupMemberTg('create')"
                >
                  {{ createTgLookingUp ? "核实中..." : "核实" }}
                </button>
              </div>
              <small v-if="createTgLookupError" style="color: var(--danger, #c62828);">
                {{ createTgLookupError }}
              </small>
              <small
                v-else-if="createTgLookup?.boundMember"
                style="color: #b45309; font-weight: 500;"
              >
                该 TG ID 已绑定给成员「{{ createTgLookup.boundMember.displayName }}」，无需重复新建。
              </small>
              <small
                v-else-if="createTgLookup"
                :style="{ color: createTgLookup.found && createTgLookup.inGroup ? '#15803d' : 'var(--text-muted, #64748b)' }"
              >
                {{ createTgLookup.message }}
              </small>
            </label>
            <label class="field full-span">
              <span>备注（选填）</span>
              <input
                v-model="memberForm.note"
                placeholder="选填说明"
                :disabled="props.maintenanceMode"
              />
            </label>
          </div>
          <div class="actions-row">
            <button class="button button-small" type="submit" :disabled="saving || props.maintenanceMode">
              {{ saving ? "保存中..." : "创建成员" }}
            </button>
            <button
              class="button button-small button-ghost"
              type="button"
              @click="showCreateMemberModal = false"
            >
              取消
            </button>
          </div>
        </form>
      </div>
    </div>


    <!-- 弹窗 3：编辑成员 -->
    <div
      v-if="editingMember"
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      @click.self="editingMemberId = null"
    >
      <div class="modal-dialog">
        <div class="modal-header">
          <h3 class="card-title">编辑成员：{{ editingMember.displayName }}</h3>
          <button
            class="floating-toast-close"
            type="button"
            aria-label="关闭编辑成员弹窗"
            @click="editingMemberId = null"
          >
            ✕
          </button>
        </div>
        <form class="modal-body" @submit.prevent="handleSaveMemberEdit">
          <div class="form-grid">
            <label class="field">
              <span>成员名称 *</span>
              <input
                v-model="editMemberForm.displayName"
                required
                :disabled="props.maintenanceMode"
              />
            </label>
            <label class="field">
              <span>Telegram ID（选填，留空即解绑）</span>
              <div style="display: flex; gap: 0.5rem; align-items: center;">
                <input
                  v-model="editMemberForm.tgUserId"
                  style="flex: 1; min-width: 0;"
                  placeholder="输入纯数字 Telegram ID"
                  :disabled="props.maintenanceMode"
                  @input="clearEditTgLookup"
                />
                <button
                  class="button button-small button-ghost"
                  type="button"
                  :disabled="editTgLookingUp || !editMemberForm.tgUserId.trim()"
                  @click="handleLookupMemberTg('edit')"
                >
                  {{ editTgLookingUp ? "核实中..." : "核实" }}
                </button>
              </div>
              <small v-if="editTgLookupError" style="color: var(--danger, #c62828);">
                {{ editTgLookupError }}
              </small>
              <small
                v-else-if="editTgLookup?.boundMember && editTgLookup.boundMember.id !== editingMemberId"
                style="color: #b45309; font-weight: 500;"
              >
                该 TG ID 已绑定给其他成员「{{ editTgLookup.boundMember.displayName }}」，请先解绑后再更换。
              </small>
              <small
                v-else-if="editTgLookup"
                :style="{ color: editTgLookup.found && editTgLookup.inGroup ? '#15803d' : 'var(--text-muted, #64748b)' }"
              >
                {{ editTgLookup.message }}
              </small>
            </label>
            <label class="field full-span">
              <span>备注（选填）</span>
              <input v-model="editMemberForm.note" :disabled="props.maintenanceMode" />
            </label>
          </div>
          <div class="actions-row">
            <button class="button button-small" type="submit" :disabled="saving || props.maintenanceMode">
              保存修改
            </button>
            <button
              class="button button-small button-ghost"
              type="button"
              @click="editingMemberId = null"
            >
              取消
            </button>
          </div>
        </form>
      </div>
    </div>
  </div>
</template>
