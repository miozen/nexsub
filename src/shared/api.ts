export type ApiErrorCode =
  | "BAD_INPUT"
  | "NOT_FOUND"
  | "SERVICE_UNAVAILABLE"
  | "INTERNAL_ERROR"
  | "TELEGRAM_NOT_CONFIGURED";

export interface ApiSuccess<T> {
  ok: true;
  data: T;
  requestId: string;
}

export interface ApiErrorDetail {
  code: ApiErrorCode;
  message: string;
  requestId: string;
}

export interface ApiErrorBody {
  ok: false;
  error: ApiErrorDetail;
}

export type ApiResponse<T> = ApiSuccess<T> | ApiErrorBody;

export type DatabaseHealthState = "connected" | "unconfigured" | "error";

export type SchemaHealthState =
  | "compatible"
  | "uninitialized"
  | "incompatible"
  | "maintenance"
  | "unknown";

export interface HealthStatusData {
  service: "nexsub";
  status: "ok" | "degraded";
  environment: string;
  appVersion: string;
  checks: {
    database: DatabaseHealthState;
    schema: SchemaHealthState;
    schemaVersion: number | null;
    expectedSchemaVersion: number;
    maintenanceMode: boolean | null;
    automationPaused: boolean | null;
  };
  timestamp: string;
}
