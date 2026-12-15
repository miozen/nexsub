import type {
  BackupModuleStatusData,
  BackupScheduleConfig,
  RestoreCommitResult,
  RestorePreviewResult,
} from "../../shared/api";
import { requestJson } from "./client";

export function getBackupStatusApi(): Promise<BackupModuleStatusData> {
  return requestJson<BackupModuleStatusData>("/api/v1/backups");
}

export function updateBackupScheduleApi(input: {
  autoBackupEnabled: boolean;
  frequency: "weekly" | "daily";
}): Promise<BackupScheduleConfig> {
  return requestJson<BackupScheduleConfig>("/api/v1/backups/schedule", {
    method: "PATCH",
    body: input,
  });
}

export function sendBackupToTelegramApi(
  keyPassphrase?: string,
): Promise<{ backupId: string; messageId: string }> {
  return requestJson<{ backupId: string; messageId: string }>(
    "/api/v1/backups/send-telegram",
    {
      method: "POST",
      body: keyPassphrase ? { keyPassphrase } : {},
    },
  );
}

export function previewRestoreApi(input: {
  backupBase64: string;
  keyPassphrase?: string;
}): Promise<RestorePreviewResult> {
  return requestJson<RestorePreviewResult>("/api/v1/restore/preview", {
    method: "POST",
    body: input,
  });
}

export function commitRestoreApi(input: {
  backupBase64: string;
  keyPassphrase?: string;
  currentPassword: string;
  confirmed: boolean;
}): Promise<RestoreCommitResult> {
  return requestJson<RestoreCommitResult>("/api/v1/restore/commit", {
    method: "POST",
    body: input,
  });
}
