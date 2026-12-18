<script setup lang="ts">
import { onBeforeUnmount, watch } from "vue";

const props = defineProps<{
  error: string | null;
  notice: string | null;
  noticeLevel?: "normal" | "important";
  errorDurationMs?: number;
}>();

const emit = defineEmits<{
  (e: "clearError"): void;
  (e: "clearNotice"): void;
}>();

const NORMAL_NOTICE_MS = 4000;
const IMPORTANT_NOTICE_MS = 7000;
const DEFAULT_ERROR_MS = 10000;

interface ToastTimerState {
  timer: ReturnType<typeof setTimeout> | null;
  startedAt: number;
  remainingMs: number;
}

const errorState: ToastTimerState = { timer: null, startedAt: 0, remainingMs: 0 };
const noticeState: ToastTimerState = { timer: null, startedAt: 0, remainingMs: 0 };

function resolveNoticeDuration(text: string): number {
  if (props.noticeLevel === "important") return IMPORTANT_NOTICE_MS;
  if (props.noticeLevel === "normal") return NORMAL_NOTICE_MS;
  const isImportantSummary =
    text.length > 26 ||
    /[:：]\s*\d|成功|失败|退款|冲销|作废|批量|出账|已创建|已删除|请在|可点击|可在/.test(
      text,
    );
  return isImportantSummary ? IMPORTANT_NOTICE_MS : NORMAL_NOTICE_MS;
}

function clearTimer(state: ToastTimerState): void {
  if (state.timer !== null) {
    clearTimeout(state.timer);
    state.timer = null;
  }
}

function startTimer(
  state: ToastTimerState,
  durationMs: number,
  onExpire: () => void,
): void {
  clearTimer(state);
  state.remainingMs = durationMs;
  state.startedAt = Date.now();
  state.timer = setTimeout(() => {
    state.timer = null;
    state.remainingMs = 0;
    onExpire();
  }, durationMs);
}

function pauseTimer(state: ToastTimerState): void {
  if (state.timer === null) return;
  clearTimer(state);
  const elapsed = Date.now() - state.startedAt;
  state.remainingMs = Math.max(1200, state.remainingMs - elapsed);
}

function resumeTimer(state: ToastTimerState, onExpire: () => void): void {
  if (state.timer !== null || state.remainingMs <= 0) return;
  startTimer(state, state.remainingMs, onExpire);
}

watch(
  () => props.error,
  (val) => {
    clearTimer(errorState);
    if (val) {
      startTimer(errorState, props.errorDurationMs ?? DEFAULT_ERROR_MS, () => {
        emit("clearError");
      });
    } else {
      errorState.remainingMs = 0;
    }
  },
  { immediate: true },
);

watch(
  () => props.notice,
  (val) => {
    clearTimer(noticeState);
    if (val) {
      startTimer(noticeState, resolveNoticeDuration(val), () => {
        emit("clearNotice");
      });
    } else {
      noticeState.remainingMs = 0;
    }
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  clearTimer(errorState);
  clearTimer(noticeState);
});
</script>

<template>
  <div
    v-if="props.error || props.notice"
    class="floating-toast-stack"
    role="status"
    aria-live="polite"
  >
    <div
      v-if="props.error"
      class="error-box floating-toast"
      @mouseenter="pauseTimer(errorState)"
      @mouseleave="resumeTimer(errorState, () => emit('clearError'))"
    >
      <span class="floating-toast-text">{{ props.error }}</span>
      <button
        class="floating-toast-close"
        type="button"
        aria-label="关闭错误提示"
        @click="emit('clearError')"
      >
        ✕
      </button>
    </div>
    <div
      v-if="props.notice"
      class="ok-box floating-toast"
      @mouseenter="pauseTimer(noticeState)"
      @mouseleave="resumeTimer(noticeState, () => emit('clearNotice'))"
    >
      <span class="floating-toast-text">{{ props.notice }}</span>
      <button
        class="floating-toast-close"
        type="button"
        aria-label="关闭成功提示"
        @click="emit('clearNotice')"
      >
        ✕
      </button>
    </div>
  </div>
</template>
