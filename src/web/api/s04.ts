import type {
  CarNotificationConfigItem,
  JobRunItem,
  MessageTemplateConfig,
  MessageTheme,
  NotificationRulesConfig,
  OutboxEventItem,
  OutboxStatus,
  RenderedBatchPreview,
  SaveTelegramCredentialsResult,
  TelegramConfigStatus,
  TelegramDiagnosticsResult,
  TelegramDiscoveryItem,
  TelegramMemberLookupResult,
  TelegramModuleStatusData,
  TelegramTargetItem,
} from "../../shared/api";
import { requestJson } from "./client";

export function getTelegramStatusApi(): Promise<TelegramModuleStatusData> {
  return requestJson<TelegramModuleStatusData>("/api/v1/telegram/status");
}

export function updateTelegramSettingsApi(
  pinBillsDefault: boolean,
): Promise<TelegramConfigStatus> {
  return requestJson<TelegramConfigStatus>("/api/v1/telegram/settings", {
    method: "PATCH",
    body: { pinBillsDefault },
  });
}

export interface NexBotGatewayConfigView {
  mode: "direct" | "nexbot";
  apiBaseUrl: string;
  serviceKey: string;
  apiTokenConfigured: boolean;
  apiTokenHint: string | null;
  callbackSecretConfigured: boolean;
  callbackSecretHint: string | null;
  adminRouteKey: string;
  source: "db" | "env" | "none";
  hasServiceBinding: boolean;
  warning: string | null;
}

export function getNexBotGatewayConfigApi(): Promise<NexBotGatewayConfigView> {
  return requestJson<NexBotGatewayConfigView>("/api/v1/telegram/nexbot-config");
}

export function saveNexBotGatewayConfigApi(input: {
  mode?: "direct" | "nexbot";
  apiBaseUrl?: string;
  serviceKey?: string;
  apiToken?: string;
  callbackSecret?: string;
  adminRouteKey?: string;
  clearSecrets?: boolean;
}): Promise<NexBotGatewayConfigView> {
  return requestJson<NexBotGatewayConfigView>("/api/v1/telegram/nexbot-config", {
    method: "PUT",
    body: input,
  });
}

export function saveTelegramCredentialsApi(input: {
  botToken?: string;
  adminTgUserId?: string;
  clearToken?: boolean;
}): Promise<SaveTelegramCredentialsResult> {
  return requestJson<SaveTelegramCredentialsResult>("/api/v1/telegram/credentials", {
    method: "PUT",
    body: input,
  });
}

export function listCarNotificationConfigsApi(): Promise<CarNotificationConfigItem[]> {
  return requestJson<CarNotificationConfigItem[]>("/api/v1/telegram/cars/configs");
}

export function createTelegramBindCodeApi(): Promise<{
  code: string;
  expiresAt: string;
}> {
  return requestJson<{ code: string; expiresAt: string }>(
    "/api/v1/telegram/bind-code",
    {
      method: "POST",
      body: {},
    },
  );
}

export function clearTelegramAdminBindingApi(): Promise<{ unbound: boolean }> {
  return requestJson<{ unbound: boolean }>("/api/v1/telegram/admin-binding", {
    method: "DELETE",
  });
}

export function listTelegramTargetsApi(): Promise<TelegramTargetItem[]> {
  return requestJson<TelegramTargetItem[]>("/api/v1/telegram/targets");
}

export function createTelegramTargetApi(input: {
  chatId: string;
  topicId?: string | null;
  chatType: "group" | "supergroup" | "private";
  title: string;
  topicTitle?: string;
}): Promise<{ targetId: string }> {
  return requestJson<{ targetId: string }>("/api/v1/telegram/targets", {
    method: "POST",
    body: input,
  });
}

export function updateTelegramTargetApi(
  targetId: string,
  patch: {
    title?: string;
    topicTitle?: string;
    memberVisibilityConfirmed?: boolean;
    isActive?: boolean;
  },
): Promise<{ updated: boolean }> {
  return requestJson<{ updated: boolean }>(`/api/v1/telegram/targets/${targetId}`, {
    method: "PATCH",
    body: patch,
  });
}

export function deleteTelegramTargetApi(
  targetId: string,
): Promise<{ deleted: boolean }> {
  return requestJson<{ deleted: boolean }>(`/api/v1/telegram/targets/${targetId}`, {
    method: "DELETE",
  });
}

export function updateTelegramDiscoveryApi(
  id: string,
  displayName: string,
): Promise<{ updated: boolean }> {
  return requestJson<{ updated: boolean }>(`/api/v1/telegram/discoveries/${id}`, {
    method: "PATCH",
    body: { displayName },
  });
}

export function deleteTelegramDiscoveryApi(
  id: string,
): Promise<{ deleted: boolean }> {
  return requestJson<{ deleted: boolean }>(`/api/v1/telegram/discoveries/${id}`, {
    method: "DELETE",
  });
}

export function sendTargetRegisterPromptApi(
  targetId: string,
): Promise<{ messageId: string }> {
  return requestJson<{ messageId: string }>(
    `/api/v1/telegram/targets/${targetId}/send-register`,
    {
      method: "POST",
      body: {},
    },
  );
}

export function listTelegramDiscoveriesApi(): Promise<TelegramDiscoveryItem[]> {
  return requestJson<TelegramDiscoveryItem[]>("/api/v1/telegram/discoveries");
}

export function lookupTelegramMemberApi(input: {
  tgUserId: string;
  chatId?: string | null;
}): Promise<TelegramMemberLookupResult> {
  return requestJson<TelegramMemberLookupResult>("/api/v1/telegram/lookup-member", {
    method: "POST",
    body: input,
  });
}

export function getCarNotificationConfigApi(
  carId: string,
): Promise<CarNotificationConfigItem> {
  return requestJson<CarNotificationConfigItem>(
    `/api/v1/cars/${carId}/notification-config`,
  );
}

export function saveCarNotificationConfigApi(
  carId: string,
  input: {
    targetId: string | null;
    qrAssetIds: string[];
    combinedQrAssetId?: string | null;
    themeOverride: MessageTheme | null;
    pinBillOverride: boolean | null;
    customTitle: string;
    customOpening: string;
    customClosing: string;
    customSalutation: string;
    hideOptionalSummary: boolean;
    notifyEnabled: boolean;
  },
): Promise<CarNotificationConfigItem> {
  return requestJson<CarNotificationConfigItem>(
    `/api/v1/cars/${carId}/notification-config`,
    {
      method: "PUT",
      body: input,
    },
  );
}

export function testSendCarNotificationApi(
  carId: string,
): Promise<{ messageId: string; usedRealBatch: boolean; hasQr: boolean }> {
  return requestJson<{ messageId: string; usedRealBatch: boolean; hasQr: boolean }>(
    `/api/v1/cars/${carId}/notification-config/test-send`,
    {
      method: "POST",
      body: {},
    },
  );
}

export function getNotificationRulesApi(): Promise<NotificationRulesConfig> {
  return requestJson<NotificationRulesConfig>("/api/v1/notification-rules");
}

export function updateNotificationRulesApi(
  patch: Partial<Omit<NotificationRulesConfig, "version" | "updatedAt">>,
): Promise<NotificationRulesConfig> {
  return requestJson<NotificationRulesConfig>("/api/v1/notification-rules", {
    method: "PATCH",
    body: patch,
  });
}

export function getMessageTemplateApi(): Promise<MessageTemplateConfig> {
  return requestJson<MessageTemplateConfig>("/api/v1/message-templates");
}

export function updateMessageTemplateApi(
  patch: Partial<Omit<MessageTemplateConfig, "version" | "updatedAt">>,
): Promise<MessageTemplateConfig> {
  return requestJson<MessageTemplateConfig>("/api/v1/message-templates", {
    method: "PATCH",
    body: patch,
  });
}

export function restoreDefaultMessageTemplateApi(): Promise<MessageTemplateConfig> {
  return requestJson<MessageTemplateConfig>(
    "/api/v1/message-templates/restore-default",
    {
      method: "POST",
      body: {},
    },
  );
}

export function previewMessageTemplateApi(input: {
  theme?: MessageTheme;
  titleTemplate?: string;
  openingTemplate?: string;
  closingTemplate?: string;
  salutation?: string;
  hideOptionalSummary?: boolean;
  hasQr?: boolean;
}): Promise<RenderedBatchPreview> {
  return requestJson<RenderedBatchPreview>("/api/v1/message-templates/preview", {
    method: "POST",
    body: input,
  });
}

export function testSendMessageTemplateApi(input: {
  theme?: MessageTheme;
  titleTemplate?: string;
  openingTemplate?: string;
  closingTemplate?: string;
  salutation?: string;
  hideOptionalSummary?: boolean;
}): Promise<{ messageId: string }> {
  return requestJson<{ messageId: string }>(
    "/api/v1/message-templates/test-send",
    {
      method: "POST",
      body: input,
    },
  );
}

export function sendBatchToTelegramApi(
  batchId: string,
  forceTemplateRefresh: boolean = false,
): Promise<{ status: string; detail: string }> {
  return requestJson<{ status: string; detail: string }>(
    `/api/v1/bill-batches/${batchId}/send-telegram`,
    {
      method: "POST",
      body: { forceTemplateRefresh },
    },
  );
}

export function listOutboxEventsApi(
  status?: OutboxStatus,
): Promise<OutboxEventItem[]> {
  const query = status ? `?status=${encodeURIComponent(status)}` : "";
  return requestJson<OutboxEventItem[]>(`/api/v1/telegram/outbox${query}`);
}

export function retryOutboxEventApi(
  outboxId: string,
): Promise<{ retried: boolean }> {
  return requestJson<{ retried: boolean }>(
    `/api/v1/telegram/outbox/${outboxId}/retry`,
    {
      method: "POST",
      body: {},
    },
  );
}

export function resolveOutboxEventApi(
  outboxId: string,
  resolution: "sent" | "cancelled",
  note?: string,
): Promise<{ resolved: boolean }> {
  return requestJson<{ resolved: boolean }>(
    `/api/v1/telegram/outbox/${outboxId}/resolve`,
    {
      method: "POST",
      body: { resolution, note },
    },
  );
}

export function runTelegramDiagnosticsApi(): Promise<TelegramDiagnosticsResult> {
  return requestJson<TelegramDiagnosticsResult>("/api/v1/telegram/diagnostics", {
    method: "POST",
    body: {},
  });
}

export function toggleAutomationPausedApi(
  paused: boolean,
): Promise<{ automationPaused: boolean }> {
  return requestJson<{ automationPaused: boolean }>("/api/v1/ops/automation", {
    method: "POST",
    body: { paused },
  });
}

export function runManualOpsJobApi(input: {
  runKind?: "manual_cron" | "manual_outbox";
  forceReminders?: boolean;
}): Promise<{
  jobRunId: string | null;
  status: string;
  generatedBills: number;
  inferredPayments: number;
  scheduledReminders: number;
  outboxSent: number;
}> {
  return requestJson("/api/v1/ops/jobs/run", {
    method: "POST",
    body: input,
  });
}

export function listJobRunsApi(): Promise<JobRunItem[]> {
  return requestJson<JobRunItem[]>("/api/v1/ops/job-runs");
}
