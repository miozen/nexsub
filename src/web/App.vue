<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import type { HealthStatusData } from "../shared/api";
import { fetchHealthStatus } from "./api/health";

const loading = ref(false);
const httpStatus = ref<number | null>(null);
const health = ref<HealthStatusData | null>(null);
const requestId = ref<string | null>(null);
const errorMessage = ref<string | null>(null);

const statusLabel = computed(() => {
  if (loading.value && !health.value && !errorMessage.value) {
    return "检测中";
  }
  if (errorMessage.value) {
    return "连接异常";
  }
  if (health.value?.status === "ok") {
    return "运行正常";
  }
  if (health.value?.status === "degraded") {
    return "降级 / 未初始化";
  }
  return "未知";
});

const badgeClass = computed(() => {
  if (errorMessage.value) {
    return "badge badge-error";
  }
  if (health.value?.status === "ok") {
    return "badge badge-ok";
  }
  return "badge badge-degraded";
});

function formatDbStatus(status: string): string {
  switch (status) {
    case "connected":
      return "已连接";
    case "unconfigured":
      return "未绑定 (DB)";
    case "error":
      return "连接/查询异常";
    default:
      return status;
  }
}

function formatSchemaStatus(status: string): string {
  switch (status) {
    case "compatible":
      return "版本兼容";
    case "uninitialized":
      return "未初始化（需执行迁移）";
    case "incompatible":
      return "版本不兼容";
    case "maintenance":
      return "只读维护模式";
    default:
      return "未知";
  }
}

async function loadHealth(): Promise<void> {
  loading.value = true;
  errorMessage.value = null;

  try {
    const result = await fetchHealthStatus();
    httpStatus.value = result.httpStatus;
    if (result.payload.ok) {
      health.value = result.payload.data;
      requestId.value = result.payload.requestId;
    } else {
      health.value = null;
      requestId.value = result.payload.error.requestId;
      errorMessage.value = `${result.payload.error.code}: ${result.payload.error.message}`;
    }
  } catch (err) {
    health.value = null;
    httpStatus.value = null;
    requestId.value = null;
    errorMessage.value = err instanceof Error ? err.message : "请求健康检查接口失败";
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  void loadHealth();
});
</script>

<template>
  <main class="page">
    <header class="header">
      <div>
        <h1 class="title">NexSub</h1>
        <p class="subtitle">S01.1 工程基础设施与前后端连通验证页</p>
      </div>
      <button class="button" type="button" :disabled="loading" @click="loadHealth">
        {{ loading ? "检测中..." : "重新检测" }}
      </button>
    </header>

    <section class="card" aria-live="polite">
      <div class="card-header">
        <h2 class="card-title">Worker &amp; D1 基础运行状态</h2>
        <span :class="badgeClass">{{ statusLabel }}</span>
      </div>

      <div v-if="errorMessage" class="error-box">
        {{ errorMessage }}
      </div>

      <dl v-if="health" class="grid">
        <div class="item">
          <dt>应用版本 / 环境</dt>
          <dd>{{ health.appVersion }} · {{ health.environment }}</dd>
        </div>
        <div class="item">
          <dt>HTTP 状态</dt>
          <dd>{{ httpStatus ?? "-" }}</dd>
        </div>
        <div class="item">
          <dt>数据库绑定</dt>
          <dd>{{ formatDbStatus(health.checks.database) }}</dd>
        </div>
        <div class="item">
          <dt>Schema 状态</dt>
          <dd>{{ formatSchemaStatus(health.checks.schema) }}</dd>
        </div>
        <div class="item">
          <dt>数据库版本 / 期望版本</dt>
          <dd>
            {{ health.checks.schemaVersion ?? "未初始化" }} /
            {{ health.checks.expectedSchemaVersion }}
          </dd>
        </div>
        <div class="item">
          <dt>请求标识</dt>
          <dd>{{ requestId ?? "-" }}</dd>
        </div>
      </dl>

      <p class="notice">
        当前处于 S01.1 基础设施阶段，仅验证静态资源、API 路由、数据库迁移版本门禁及前后端通信，不含业务功能或敏感配置展示。
      </p>
    </section>
  </main>
</template>
