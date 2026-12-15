export type ApiErrorCode =
  | "BAD_INPUT"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "CSRF_FAILED"
  | "NOT_FOUND"
  | "CONFLICT"
  | "UNPROCESSABLE_ENTITY"
  | "RATE_LIMITED"
  | "MAINTENANCE_MODE"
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

export interface SessionInfo {
  id: string;
  expiresAt: string;
  createdAt: string;
}

export interface SessionStatusData {
  initialized: boolean;
  authenticated: boolean;
  csrfToken: string | null;
  maintenanceMode: boolean;
  session: SessionInfo | null;
}

export type ThemePreference = "light" | "dark" | "system";
export type DateFormatPreference = "YYYY-MM-DD" | "YYYY/MM/DD" | "MM-DD";
export type TrustModePreference = "trust" | "review";

export interface SystemPreferences {
  language: "zh-CN";
  timezone: string;
  baseCurrency: string;
  theme: ThemePreference;
  dateFormat: DateFormatPreference;
  sessionTtlDays: number;
  defaultLeadDays: number;
  defaultDueOffsetDays: number;
  defaultTrustMode: TrustModePreference;
  defaultRenewalRemindDays: number;
  defaultLowBalanceRemindDays: number;
  defaultDailyNotifyTime: string;
  defaultForecastDays: number;
  version: number;
  updatedAt: string;
}

export type LocalIconKey =
  | "film"
  | "music"
  | "bot"
  | "briefcase"
  | "cloud"
  | "globe"
  | "link"
  | "key-round"
  | "gamepad-2"
  | "package";

export interface CategoryItem {
  id: string;
  seedKey: string | null;
  name: string;
  iconKey: LocalIconKey;
  sortOrder: number;
  isBuiltin: boolean;
  isActive: boolean;
}

export interface PlatformItem {
  id: string;
  seedKey: string | null;
  name: string;
  categoryId: string | null;
  iconKey: LocalIconKey | null;
  effectiveIconKey: LocalIconKey;
  sortOrder: number;
  isBuiltin: boolean;
  isActive: boolean;
}

export interface CurrencyItem {
  code: string;
  seedKey: string | null;
  name: string;
  symbol: string;
  minorUnits: 0 | 2 | 3;
  sortOrder: number;
  isBuiltin: boolean;
  isActive: boolean;
}

export interface RegionItem {
  id: string;
  seedKey: string | null;
  code: string;
  name: string;
  sortOrder: number;
  isBuiltin: boolean;
  isActive: boolean;
}

export interface ExchangeRateItem {
  id: string;
  fromCurrency: string;
  toCurrency: string;
  rateDecimal: string;
  effectiveAt: string;
  source: "manual";
  note: string;
  updatedAt: string;
}

export interface ReferenceDataBundle {
  categories: CategoryItem[];
  platforms: PlatformItem[];
  currencies: CurrencyItem[];
  regions: RegionItem[];
  exchangeRates: ExchangeRateItem[];
}

export interface OpsStatusData {
  appVersion: string;
  environment: string;
  schemaVersion: number | null;
  expectedSchemaVersion: number;
  runtimeEpoch: number | null;
  maintenanceMode: boolean;
  automationPaused: boolean;
  initialized: boolean;
}
