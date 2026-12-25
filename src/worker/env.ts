import {
  CURRENT_SCHEMA_VERSION,
  parseExpectedSchemaVersion,
} from "../domain/system/schema";

export interface WorkerBindings {
  DB?: D1Database;
  ASSETS?: Fetcher;
  APP_ENV?: string;
  APP_VERSION?: string;
  EXPECTED_SCHEMA_VERSION?: string;
  ADMIN_BOOTSTRAP_SECRET?: string;
  ADMIN_RECOVERY_SECRET?: string;
  ADMIN_RECOVERY_EXPIRES_AT?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CREDENTIALS_KEY?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  TELEGRAM_API_BASE_URL?: string;
  TELEGRAM_GATEWAY_MODE?: "direct" | "nexbot";
  NEXBOT_SERVICE?: Fetcher;
  NEXBOT_API_BASE_URL?: string;
  NEXBOT_SERVICE_KEY?: string;
  NEXBOT_API_TOKEN?: string;
  NEXBOT_CALLBACK_SECRET?: string;
  NEXBOT_ADMIN_ROUTE_KEY?: string;
  BACKUP_ENCRYPTION_KEY?: string;
}

export interface RuntimeConfig {
  environment: string;
  appVersion: string;
  expectedSchemaVersion: number;
}

/**
 * Resolve non-sensitive Worker configuration with safe fallbacks when
 * optional environment variables are absent.
 */
export function resolveRuntimeConfig(env: WorkerBindings | undefined): RuntimeConfig {
  const rawEnv = env?.APP_ENV?.trim();
  const rawVersion = env?.APP_VERSION?.trim();

  return {
    environment: rawEnv && rawEnv.length > 0 ? rawEnv : "unknown",
    appVersion: rawVersion && rawVersion.length > 0 ? rawVersion : "0.1.0",
    expectedSchemaVersion: parseExpectedSchemaVersion(
      env?.EXPECTED_SCHEMA_VERSION,
      CURRENT_SCHEMA_VERSION,
    ),
  };
}
