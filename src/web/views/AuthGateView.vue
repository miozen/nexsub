<script setup lang="ts">
import { ref } from "vue";
import type { SessionStatusData } from "../../shared/api";
import { ApiClientError, submitLogin, submitRecover, submitSetup } from "../api/client";

const props = defineProps<{
  initialized: boolean;
}>();

const emit = defineEmits<{
  authenticated: [session: SessionStatusData];
}>();

const bootstrapSecret = ref("");
const password = ref("");
const confirmPassword = ref("");
const rememberMe = ref(false);
const showRecovery = ref(false);
const recoverySecret = ref("");
const recoveryNewPassword = ref("");
const recoveryConfirmPassword = ref("");
const submitting = ref(false);
const errorMessage = ref<string | null>(null);
const successMessage = ref<string | null>(null);

async function handleSetup(): Promise<void> {
  errorMessage.value = null;
  if (password.value !== confirmPassword.value) {
    errorMessage.value = "两次输入的密码不一致。";
    return;
  }
  submitting.value = true;
  try {
    const session = await submitSetup(bootstrapSecret.value, password.value);
    bootstrapSecret.value = "";
    password.value = "";
    confirmPassword.value = "";
    emit("authenticated", session);
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "初始化失败，请重试。";
  } finally {
    submitting.value = false;
  }
}

async function handleLogin(): Promise<void> {
  errorMessage.value = null;
  successMessage.value = null;
  submitting.value = true;
  try {
    const session = await submitLogin(password.value, rememberMe.value);
    password.value = "";
    emit("authenticated", session);
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "登录失败，请重试。";
  } finally {
    submitting.value = false;
  }
}

async function handleRecover(): Promise<void> {
  errorMessage.value = null;
  successMessage.value = null;
  if (recoveryNewPassword.value !== recoveryConfirmPassword.value) {
    errorMessage.value = "两次输入的新密码不一致。";
    return;
  }
  submitting.value = true;
  try {
    await submitRecover(recoverySecret.value, recoveryNewPassword.value);
    recoverySecret.value = "";
    recoveryNewPassword.value = "";
    recoveryConfirmPassword.value = "";
    showRecovery.value = false;
    successMessage.value = "管理员密码已通过部署侧一次性凭据重设，请使用新密码登录。";
  } catch (err) {
    errorMessage.value = err instanceof ApiClientError ? err.message : "恢复失败，请重试。";
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <section class="auth-wrap">
    <div class="card auth-card">
      <div class="card-header">
        <div>
          <h1 class="title">NexSub</h1>
          <p class="subtitle">
            {{ props.initialized ? "私人订阅及合租管理 · 管理员登录" : "首次部署初始化引导" }}
          </p>
        </div>
      </div>

      <div v-if="errorMessage" class="error-box">{{ errorMessage }}</div>
      <div v-if="successMessage" class="ok-box">{{ successMessage }}</div>

      <form v-if="!props.initialized" class="stack" @submit.prevent="handleSetup">
        <p class="notice">
          系统无内置默认密码、不开放注册。请输入在 Cloudflare Secrets 或本地 <code>.dev.vars</code> 中配置的部署初始化密钥 <code>ADMIN_BOOTSTRAP_SECRET</code>，并设置高强度管理员密码（至少 12 位）。
        </p>

        <label class="field">
          <span>部署初始化密钥</span>
          <input
            v-model="bootstrapSecret"
            type="password"
            autocomplete="off"
            required
            placeholder="请输入 ADMIN_BOOTSTRAP_SECRET"
          />
        </label>

        <label class="field">
          <span>设置管理员密码</span>
          <input
            v-model="password"
            type="password"
            autocomplete="new-password"
            required
            placeholder="至少 12 位，含大小写/数字/符号中至少 3 类"
          />
        </label>

        <label class="field">
          <span>确认管理员密码</span>
          <input
            v-model="confirmPassword"
            type="password"
            autocomplete="new-password"
            required
            placeholder="再次输入密码"
          />
        </label>

        <button class="button" type="submit" :disabled="submitting">
          {{ submitting ? "初始化中..." : "完成初始化并进入后台" }}
        </button>
      </form>

      <div v-else class="stack">
        <form class="stack" @submit.prevent="handleLogin">
          <label class="field">
            <span>管理员密码</span>
            <input
              v-model="password"
              type="password"
              autocomplete="current-password"
              required
              placeholder="请输入单所有者登录密码"
            />
          </label>
          <label class="checkbox-row">
            <input v-model="rememberMe" type="checkbox" />
            <span>记住此设备（默认关闭浏览器后退出，且 30 分钟无操作自动登出）</span>
          </label>
          <button class="button" type="submit" :disabled="submitting">
            {{ submitting ? "验证中..." : "登录" }}
          </button>
        </form>

        <div class="divider" />

        <button
          class="button button-ghost"
          type="button"
          @click="showRecovery = !showRecovery"
        >
          {{ showRecovery ? "收起部署侧密码恢复" : "忘记密码？通过部署侧一次性凭据恢复" }}
        </button>

        <form v-if="showRecovery" class="stack" @submit.prevent="handleRecover">
          <p class="notice">
            仅支持 Cloudflare 部署所有者通过环境变量 <code>ADMIN_RECOVERY_SECRET</code> 执行一次性恢复，使用后立即失效并撤销全部旧会话。
          </p>
          <label class="field">
            <span>部署恢复凭据</span>
            <input
              v-model="recoverySecret"
              type="password"
              autocomplete="off"
              required
              placeholder="请输入 ADMIN_RECOVERY_SECRET"
            />
          </label>
          <label class="field">
            <span>新管理员密码</span>
            <input
              v-model="recoveryNewPassword"
              type="password"
              autocomplete="new-password"
              required
              placeholder="至少 12 位高强度密码"
            />
          </label>
          <label class="field">
            <span>确认新密码</span>
            <input
              v-model="recoveryConfirmPassword"
              type="password"
              autocomplete="new-password"
              required
              placeholder="再次输入新密码"
            />
          </label>
          <button class="button button-warn" type="submit" :disabled="submitting">
            {{ submitting ? "提交中..." : "执行一次性密码恢复" }}
          </button>
        </form>
      </div>
    </div>
  </section>
</template>
