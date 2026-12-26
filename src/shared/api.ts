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
  | "TELEGRAM_NOT_CONFIGURED"
  | "TELEGRAM_API_ERROR";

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
  rememberMe?: boolean;
  idleTimeoutSeconds?: number | null;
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

export interface EffectiveExchangeRateItem {
  currencyCode: string;
  baseCurrency: string;
  rateDecimal: string | null;
  source: "weighted" | "manual" | "missing";
  remainingNativeMinor: number | null;
  remainingCostBaseMinor: number | null;
  updatedAt: string | null;
  manualRateId: string | null;
  note: string;
}

export interface ReferenceDataBundle {
  categories: CategoryItem[];
  platforms: PlatformItem[];
  currencies: CurrencyItem[];
  regions: RegionItem[];
  exchangeRates: ExchangeRateItem[];
  effectiveRates: EffectiveExchangeRateItem[];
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
  defaultAccountId: string | null;
  defaultChannelId: string | null;
  effectiveLeadDays: number;
  effectiveDueOffsetDays: number;
  notes: string;
  version: number;
  schedule: CycleScheduleItem | null;
  carId: string | null;
  billCount: number;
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
  defaultCycleUnit: CycleUnit;
  defaultCycleInterval: number;
  defaultAnchorDate: string | null;
  defaultNextBillDate: string | null;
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
  adjustmentMinor: number;
  finalAmountMinor: number;
  netSettledMinor: number;
  remainingMinor: number;
  serviceStartDate: string;
  serviceEndDate: string | null;
  issueDate: string;
  dueDate: string;
  timezoneSnapshot: string;
  status: "pending" | "settled" | "voided";
  displayStatus: "pending" | "partial" | "settled" | "voided";
  hasPendingClaim: boolean;
  isOverdue: boolean;
  leaveConflict: boolean;
  voidReason: string | null;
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
  totalFinalMinor: number;
  totalRemainingMinor: number;
  billCount: number;
  bills: BillItem[];
}

export type ChannelKind = "wechat" | "alipay" | "bank_card" | "gift_card" | "general";
export type AccountKind = "bank_card" | "wallet" | "gift_card" | "other";
export type SettlementSource = "manual_verified" | "self_reported" | "inferred";
export type VerificationStatus = "verified" | "unverified" | "inferred";

export interface PaymentChannelItem {
  id: string;
  name: string;
  kind: ChannelKind;
  isActive: boolean;
  notes: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface PaymentAccountItem {
  id: string;
  channelId: string | null;
  channelName: string | null;
  name: string;
  accountKind: AccountKind;
  currencyCode: string;
  balanceEnabled: boolean;
  currentBalanceMinor: number | null;
  remainingCnyCostMinor?: number | null;
  weightedRateDecimal?: string | null;
  initialBalanceMinor: number | null;
  initialPurchaseCostMinor: number | null;
  initialPurchaseCostCurrencyCode: string | null;
  safetyMarginMinor: number;
  lowBalanceRemindDaysOverride: number | null;
  isActive: boolean;
  notes: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface QrAssetItem {
  id: string;
  channelId: string | null;
  channelName: string | null;
  label: string;
  contentType: "image/png" | "image/jpeg" | "image/webp";
  byteSize: number;
  sha256Hex: string;
  isActive: boolean;
  isGenerated: boolean;
  sortOrder: number;
  createdAt: string;
}

export interface BillAdjustmentItem {
  id: string;
  billId: string;
  signedAmountMinor: number;
  kind: "discount" | "waiver" | "surcharge" | "correction";
  reason: string;
  actor: string;
  createdAt: string;
}

export interface SettlementItem {
  id: string;
  billId: string;
  kind: "payment" | "refund" | "correction";
  signedBillMinor: number;
  billCurrencyCode: string;
  source: SettlementSource;
  verificationStatus: VerificationStatus;
  relatedSettlementId: string | null;
  note: string;
  occurredAt: string;
  accountId: string | null;
  accountName: string | null;
  signedAccountMinor: number | null;
  accountCurrencyCode: string | null;
  feeMinor: number;
  baseCostMinor: number | null;
  baseCostCurrencyCode: string | null;
  exchangeRateText: string | null;
  reconciledAt: string | null;
}

export interface PaymentClaimItem {
  id: string;
  billId: string;
  billTitle: string;
  memberId: string | null;
  memberName: string | null;
  actorTgUserId?: string | null;
  actorDisplayName?: string | null;
  actorUsername?: string | null;
  claimedAmountMinor: number;
  currencyCode: string;
  status: "pending" | "accepted" | "rejected";
  source: "member_self_report" | "web_manual";
  reviewNote: string;
  reviewedAt: string | null;
  settlementId: string | null;
  createdAt: string;
}

export interface BillDetailData {
  bill: BillItem;
  adjustments: BillAdjustmentItem[];
  settlements: SettlementItem[];
  claims: PaymentClaimItem[];
}

export interface AccountLedgerItem {
  id: string;
  accountId: string;
  accountName?: string;
  signedMinor: number;
  currencyCode: string;
  kind:
    | "bill_payment"
    | "bill_refund"
    | "bill_correction"
    | "recharge"
    | "calibration"
    | "transfer_out"
    | "transfer_in"
    | "fee"
    | "initial";
  sourceType: string;
  sourceId: string;
  purchaseCostMinor: number | null;
  purchaseCostCurrencyCode: string | null;
  note: string;
  occurredAt: string;
  createdAt: string;
}

export interface BulkConfirmResultItem {
  billId: string;
  ok: boolean;
  code?: string;
  message?: string;
}

export interface BulkConfirmResult {
  total: number;
  succeeded: number;
  failed: number;
  results: BulkConfirmResultItem[];
}

export type MessageTheme = "attendant" | "plain";

export type OutboxStatus =
  | "pending"
  | "leased"
  | "sent"
  | "retry"
  | "unknown"
  | "dead"
  | "cancelled";

export interface TelegramConfigStatus {
  botTokenConfigured: boolean;
  botTokenHint: string | null;
  credentialsSource: "db" | "env" | "none";
  credentialWarning?: string | null;
  webhookSecretConfigured: boolean;
  botId: string | null;
  botUsername: string | null;
  adminBound: boolean;
  adminTgUserId: string | null;
  adminTgUsername: string | null;
  adminPrivateChatId: string | null;
  webhookUrl: string | null;
  webhookVerifiedAt: string | null;
  pinBillsDefault: boolean;
  updatedAt: string;
}

export interface SaveTelegramCredentialsResult {
  config: TelegramConfigStatus;
  botVerified: boolean;
  webhookRegistered: boolean;
  warning: string | null;
}

export interface TelegramTargetItem {
  id: string;
  chatId: string;
  topicId: string | null;
  chatType: "group" | "supergroup" | "private";
  title: string;
  topicTitle: string;
  botCanSend: boolean;
  botCanPin: boolean;
  memberVisibilityConfirmed: boolean;
  isActive: boolean;
  lastSeenAt: string;
}

export interface TelegramDiscoveryItem {
  id: string;
  tgUserId: string;
  tgUsername: string | null;
  tgDisplayName: string;
  chatId: string;
  topicId: string | null;
  source: "discovery" | "interaction" | "registration";
  boundMemberId: string | null;
  boundMemberName: string | null;
  lastSeenAt: string;
}

export interface TelegramMemberLookupResult {
  tgUserId: string;
  botConfigured: boolean;
  found: boolean;
  inGroup: boolean;
  status: string | null;
  tgDisplayName: string;
  tgUsername: string | null;
  matchedChatId: string | null;
  matchedChatTitle: string | null;
  boundMember: { id: string; displayName: string } | null;
  localDiscovery: {
    tgDisplayName: string;
    tgUsername: string | null;
    lastSeenAt: string;
  } | null;
  message: string;
}

export interface CarNotificationConfigItem {
  carId: string;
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
  version: number;
  updatedAt: string;
}

export interface NotificationRulesConfig {
  globalEnabled: boolean;
  renewalEnabled: boolean;
  lowBalanceEnabled: boolean;
  carBillEnabled: boolean;
  overdueReminderEnabled: boolean;
  overdueReminderIntervalDays: number;
  leaveReminderEnabled: boolean;
  dailyDigestEnabled: boolean;
  dailyDigestOnlyWhenTodos: boolean;
  adminAlertEnabled: boolean;
  autoInferredEnabled: boolean;
  version: number;
  updatedAt: string;
}

export interface MessageTemplateConfig {
  defaultTheme: MessageTheme;
  titleTemplate: string;
  openingTemplate: string;
  closingTemplate: string;
  salutation: string;
  hideOptionalSummary: boolean;
  version: number;
  updatedAt: string;
}

export interface OutboxEventItem {
  id: string;
  eventKey: string;
  eventType: string;
  targetType: string;
  targetId: string;
  status: OutboxStatus;
  attempts: number;
  nextAttemptAt: string;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface JobRunItem {
  id: string;
  runKind: "cron" | "manual_cron" | "manual_outbox";
  status:
    | "running"
    | "succeeded"
    | "partial_failed"
    | "failed"
    | "skipped_paused"
    | "skipped_maintenance"
    | "skipped_lease";
  startedAt: string;
  finishedAt: string | null;
  generatedBills: number;
  inferredPayments: number;
  scheduledReminders: number;
  outboxSent: number;
  outboxRetried: number;
  outboxDead: number;
  outboxUnknown: number;
  errorSummary: string;
}

export interface TelegramDiagnosticsResult {
  botReachable: boolean;
  botUsername: string | null;
  webhookConfigured: boolean;
  adminDmReachable: boolean;
  targetChecks: Array<{
    targetId: string;
    title: string;
    reachable: boolean;
    canPin: boolean;
    detail: string;
  }>;
  issues: string[];
}

export interface TelegramModuleStatusData {
  config: TelegramConfigStatus;
  outboxCounts: Record<OutboxStatus, number>;
  lastJobRun: JobRunItem | null;
  heartbeatHealthy: boolean;
  heartbeatWarning: string | null;
}

export interface RenderedBatchPreview {
  text: string;
  mode: "single_message" | "photo_caption" | "text_plus_photo_reply";
  buttonsRemoved: boolean;
}

export type FinanceBasis = "cash" | "accrual";
export type FinanceGranularity = "month" | "quarter" | "year";

export interface SourceStratifiedMinor {
  verifiedMinor: number;
  selfReportedMinor: number;
  inferredMinor: number;
  totalMinor: number;
}

export interface CurrencyAmountSummary {
  currencyCode: string;
  minorUnits: number;
  cost: SourceStratifiedMinor;
  netIncome: SourceStratifiedMinor;
  selfCostMinor: number;
  rechargeMinor: number;
}

export interface FinanceBucketItem {
  bucketKey: string;
  label: string;
  startDate: string;
  endDate: string;
  baseCurrency: string;
  costBase: SourceStratifiedMinor;
  netIncomeBase: SourceStratifiedMinor;
  selfCostBaseMinor: number | null;
  coverageRatioPercent: number | null;
  unconvertedCurrencies: CurrencyAmountSummary[];
  rechargeBaseMinor: number;
  incompleteConversion: boolean;
}

export interface FinanceDimensionRow {
  dimensionId: string;
  dimensionName: string;
  baseCostMinor: number | null;
  baseIncomeMinor: number | null;
  unconvertedSummary: string[];
}

export interface FinanceForecastMonthItem {
  monthKey: string;
  startDate: string;
  endDate: string;
  baseCurrency: string;
  projectedCostBaseMinor: number | null;
  projectedIncomeBaseMinor: number | null;
  unconvertedCostByCurrency: Record<string, number>;
  unconvertedIncomeByCurrency: Record<string, number>;
  incompleteConversion: boolean;
}

export interface FinancialReportData {
  basis: FinanceBasis;
  granularity: FinanceGranularity;
  startDate: string;
  endDate: string;
  baseCurrency: string;
  baseMinorUnits: number;
  summary: {
    costBase: SourceStratifiedMinor;
    netIncomeBase: SourceStratifiedMinor;
    selfCostBaseMinor: number | null;
    coverageRatioPercent: number | null;
    rechargeBaseMinor: number;
    incompleteConversion: boolean;
    byNativeCurrency: CurrencyAmountSummary[];
  };
  buckets: FinanceBucketItem[];
  byPlatform: FinanceDimensionRow[];
  byCategory: FinanceDimensionRow[];
  byBusinessType: FinanceDimensionRow[];
  byAccount: FinanceDimensionRow[];
  forecast: FinanceForecastMonthItem[];
}

export type DerivedTodoKind =
  | "payable_due"
  | "claim_pending"
  | "low_balance"
  | "receivable_overdue"
  | "platform_removal"
  | "system_anomaly";

export interface DerivedTodoItem {
  id: string;
  entityId?: string | null;
  highlightName?: string | null;
  kind: DerivedTodoKind;
  urgency: "high" | "medium" | "low";
  dueDate: string | null;
  title: string;
  detail: string;
  targetTab: "subscriptions" | "cars" | "bills" | "funds" | "notifications" | "settings";
}

export type AgendaKindFilter = "all" | "renewal" | "receivable" | "member_change";

export interface AgendaTimelineItem {
  id: string;
  entityId?: string | null;
  highlightName?: string | null;
  date: string;
  kind: Exclude<AgendaKindFilter, "all">;
  title: string;
  amountLabel: string | null;
  statusLabel: string;
  targetTab: "subscriptions" | "cars" | "bills";
}

export interface DashboardAccountSnapshot {
  accountId: string;
  name: string;
  currencyCode: string;
  balanceEnabled: boolean;
  currentBalanceMinor: number | null;
  projectedOutflowMinor: number;
  suggestedTopUpMinor: number;
  firstShortfallDate: string | null;
}

export interface DashboardOverviewData {
  generatedAt: string;
  windowDays: 7 | 15 | 30;
  subscriptionCounts: {
    personal: number;
    sharedHost: number;
    sharedParticipant: number;
  };
  monthFinance: {
    baseCurrency: string;
    costBase: SourceStratifiedMinor;
    netIncomeBase: SourceStratifiedMinor;
    selfCostBaseMinor: number | null;
    coverageRatioPercent: number | null;
    incompleteConversion: boolean;
  };
  carSummary: {
    activeCars: number;
    availableExternalSeats: number;
    pendingClaimsCount: number;
    pendingReceivableByCurrency: Array<{ currencyCode: string; minor: number }>;
    overdueReceivableByCurrency: Array<{ currencyCode: string; minor: number }>;
  };
  accountsOverview: DashboardAccountSnapshot[];
  todosTotal: number;
  todos: DerivedTodoItem[];
  agenda: AgendaTimelineItem[];
}

export interface CsvImportPreviewRow {
  rowNumber: number;
  status: "valid" | "duplicate" | "error";
  message: string;
  name: string;
  businessType: BusinessType;
  billingMode: BillingMode;
  amountMinor: number;
  currencyCode: string;
  cycleUnit: CycleUnit;
  cycleInterval: number;
  anchorDate: string;
  platformName: string;
  categoryName: string;
}

export interface CsvImportPreviewResult {
  totalRows: number;
  validCount: number;
  duplicateCount: number;
  errorCount: number;
  rows: CsvImportPreviewRow[];
}

export interface CsvImportCommitResult {
  batchId: string;
  replayed: boolean;
  createdCount: number;
  skippedCount: number;
  errorCount: number;
}

export interface AuditEventItem {
  id: string;
  actor: "owner" | "system";
  action: string;
  entityType: string;
  entityId: string;
  summary: string;
  requestId: string;
  createdAt: string;
}

export interface SanitizedDiagnosticsSummary {
  exportedAt: string;
  appVersion: string;
  environment: string;
  schemaVersion: number;
  expectedSchemaVersion: number;
  runtimeEpoch: number;
  maintenanceMode: boolean;
  automationPaused: boolean;
  initialized: boolean;
  telegramSecretsConfigured: boolean;
  adminTelegramBound: boolean;
  outboxCounts: Record<OutboxStatus, number>;
  recentJobRuns: JobRunItem[];
  recentAuditErrors: AuditEventItem[];
}

export interface BackupRecordItem {
  id: string;
  backupKind: "manual_download" | "auto_telegram_dm" | "pre_restore_checkpoint";
  formatVersion: number;
  schemaVersion: number;
  runtimeEpoch: number;
  snapshotAt: string;
  manifestSha256: string;
  byteSize: number;
  recordCounts: Record<string, number>;
  status: "succeeded" | "failed";
  deliveryStatus: "downloaded" | "sent" | "failed" | "local_only";
  restoreValidated: boolean;
  validationError: string;
  errorMessage: string;
  createdAt: string;
}

export interface RestoreJobItem {
  id: string;
  sourceManifestSha256: string;
  sourceSchemaVersion: number;
  sourceSnapshotAt: string;
  preRestoreCheckpointId: string | null;
  previousEpoch: number;
  newEpoch: number | null;
  status: "previewed" | "applying" | "completed" | "failed" | "rolled_back";
  errorMessage: string;
  createdAt: string;
  updatedAt: string;
}

export interface BackupScheduleConfig {
  autoBackupEnabled: boolean;
  frequency: "weekly" | "daily";
  lastSentAt: string | null;
  lastStatus: string | null;
  keyConfigured: boolean;
  version: number;
  updatedAt: string;
}

export interface BackupModuleStatusData {
  restoreState: "normal" | "restoring" | "failed";
  schedule: BackupScheduleConfig;
  backups: BackupRecordItem[];
  restores: RestoreJobItem[];
}

export interface RestorePreviewResult {
  formatVersion: number;
  schemaVersion: number;
  sourceEpoch: number;
  encrypted: boolean;
  snapshotAt: string;
  manifestSha256: string;
  counts: Record<string, number>;
  billTotalsByCurrency: Array<{
    currencyCode: string;
    originalMinor: number;
    finalMinor: number;
    netSettledMinor: number;
    remainingMinor: number;
  }>;
  accountBalanceSums: Array<{
    accountId: string;
    name: string;
    currencyCode: string;
    ledgerSumMinor: number;
  }>;
  warnings: string[];
}

export interface RestoreCommitResult {
  restoreJobId: string;
  checkpointBackupId: string | null;
  previousEpoch: number;
  newEpoch: number;
  maintenanceMode: boolean;
  automationPaused: boolean;
  restoredCounts: Record<string, number>;
}





