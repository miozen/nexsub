<script setup lang="ts">
import { onBeforeUnmount, watch } from "vue";

const props = defineProps<{
  error: string | null;
  notice: string | null;
  durationMs?: number;
}>();

const emit = defineEmits<{
  (e: "clearError"): void;
  (e: "clearNotice"): void;
}>();

let errorTimer: ReturnType<typeof setTimeout> | null = null;
let noticeTimer: ReturnType<typeof setTimeout> | null = null;

function clearErrorTimer(): void {
  if (errorTimer !== null) {
    clearTimeout(errorTimer);
    errorTimer = null;
  }
}

function clearNoticeTimer(): void {
  if (noticeTimer !== null) {
    clearTimeout(noticeTimer);
    noticeTimer = null;
  }
}

watch(
  () => props.error,
  (val) => {
    clearErrorTimer();
    if (val) {
      errorTimer = setTimeout(() => {
        emit("clearError");
      }, props.durationMs ?? 10000);
    }
  },
  { immediate: true },
);

watch(
  () => props.notice,
  (val) => {
    clearNoticeTimer();
    if (val) {
      noticeTimer = setTimeout(() => {
        emit("clearNotice");
      }, props.durationMs ?? 10000);
    }
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  clearErrorTimer();
  clearNoticeTimer();
});
</script>

<template>
  <div
    v-if="props.error || props.notice"
    class="floating-toast-stack"
    role="status"
    aria-live="polite"
  >
    <div v-if="props.error" class="error-box floating-toast">
      <span class="floating-toast-text">{{ props.error }}</span>
      <button
        class="floating-toast-close"
        type="button"
        aria-label="关闭错误提示"
        @click="emit('clearError')"
      >
        关闭 ✕
      </button>
    </div>
    <div v-if="props.notice" class="ok-box floating-toast">
      <span class="floating-toast-text">{{ props.notice }}</span>
      <button
        class="floating-toast-close"
        type="button"
        aria-label="关闭成功提示"
        @click="emit('clearNotice')"
      >
        关闭 ✕
      </button>
    </div>
  </div>
</template>
