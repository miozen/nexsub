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

export type CycleUnit = "day" | "week" | "month" | "quarter" | "year";
export type BusinessType = "personal" | "shared_host" | "shared_participant";
export type BillingMode = "recurring" | "free" | "one_time" | "lifetime";
export type SubscriptionStatus = "active" | "paused" | "archived";
export type MembershipStatus = "active" | "paused" | "ended";
export type JoinChargeMode = "next_cycle" | "full_current" | "custom";

export interface CycleScheduleItem {
  id: string;
  subjectType: "subscription" | "membership";
  subjectId: string;
  anchorDate: string;
  cycleUnit: CycleUnit;
  cycleInterval: number;
  nextIndex: number;
  lastIssuedStartDate: string | null;
  nextStartDate: string | null;
  status: "active" | "paused" | "ended";
  timezoneSnapshot: string;
}

export interface SubscriptionItem {
  id: string;
  name: string;
  platformId: string | null;
  categoryId: string | null;
  effectiveIconKey: LocalIconKey;
  businessType: BusinessType;
  billingMode: BillingMode;
  planName: string;
  regionCode: string | null;
  accountIdentifier: string;
  amountMinor: number;
  currencyCode: string;
  paymentMethodNote: string;
  autoRenew: boolean;
  status: SubscriptionStatus;
  leadDaysOverride: number | null;
  dueOffsetDaysOverride: number | null;
  renewalRemindDaysOverride: number | null;
  effectiveLeadDays: number;
  effectiveDueOffsetDays: number;
  notes: string;
  version: number;
  schedule: CycleScheduleItem | null;
  carId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TgIdentityItem {
  id: string;
  memberId: string | null;
  tgUserId: string;
  tgUsername: string | null;
  tgDisplayName: string;
  source: "manual" | "discovery" | "interaction";
  updatedAt: string;
}

export interface MemberItem {
  id: string;
  displayName: string;
  note: string;
  isArchived: boolean;
  tgIdentity: TgIdentityItem | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface SeatSummary {
  totalCapacity: number;
  reservedOwnerSeats: number;
  reservedPendingSeats: number;
  disabledSeats: number;
  externalTotalCapacity: number;
  occupiedSeats: number;
  availableSeats: number;
}

export interface CarItem {
  id: string;
  subscriptionId: string;
  subscriptionName: string;
  subscriptionStatus: SubscriptionStatus;
  title: string;
  seats: SeatSummary;
  defaultAmountMinor: number;
  currencyCode: string;
  trustModeOverride: TrustModePreference | null;
  effectiveTrustMode: TrustModePreference;
  leadDaysOverride: number | null;
  dueOffsetDaysOverride: number | null;
  effectiveLeadDays: number;
  effectiveDueOffsetDays: number;
  notifyTimeOverride: string | null;
  notes: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface MembershipItem {
  id: string;
  carId: string;
  carTitle: string;
  memberId: string;
  memberDisplayName: string;
  hasTgIdentity: boolean;
  platformAccount: string;
  privateNote: string;
  startDate: string;
  endDate: string | null;
  status: MembershipStatus;
  joinChargeMode: JoinChargeMode;
  joinCustomAmountMinor: number | null;
  priceMinorOverride: number | null;
  currencyOverride: string | null;
  effectiveAmountMinor: number;
  effectiveCurrencyCode: string;
  leadDaysOverride: number | null;
  dueOffsetDaysOverride: number | null;
  effectiveLeadDays: number;
  effectiveDueOffsetDays: number;
  leaveEffectiveDate: string | null;
  platformRemovalPending: boolean;
  platformRemovedAt: string | null;
  platformRemovedNote: string;
  schedule: CycleScheduleItem | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface BillItem {
  id: string;
  direction: "payable" | "receivable";
  subjectType: "subscription" | "membership";
  subjectId: string;
  carId: string | null;
  batchId: string | null;
  occurrenceKey: string;
  titleSnapshot: string;
  subjectNameSnapshot: string;
  currencyCode: string;
  originalAmountMinor: number;
  finalAmountMinor: number;
  netSettledMinor: number;
  remainingMinor: number;
  serviceStartDate: string;
  serviceEndDate: string | null;
  issueDate: string;
  dueDate: string;
  timezoneSnapshot: string;
  status: "pending" | "settled" | "voided";
  isOverdue: boolean;
  leaveConflict: boolean;
  version: number;
  createdAt: string;
}

export interface BillBatchItem {
  id: string;
  carId: string;
  carTitle: string;
  startDate: string;
  currencyCode: string;
  dueDate: string;
  leadDaysSnapshot: number;
  dueOffsetDaysSnapshot: number;
  timezoneSnapshot: string;
  notifyTimeSnapshot: string;
  compatibilityKey: string;
  status: "open" | "settled" | "voided";
  totalOriginalMinor: number;
  totalRemainingMinor: number;
  billCount: number;
  bills: BillItem[];
}

