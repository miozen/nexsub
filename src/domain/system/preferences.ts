import type {
  DateFormatPreference,
  SystemPreferences,
  ThemePreference,
  TrustModePreference,
} from "../../shared/api";

export const DEFAULT_PREFERENCES: Omit<SystemPreferences, "version" | "updatedAt"> = {
  language: "zh-CN",
  timezone: "Asia/Shanghai",
  baseCurrency: "CNY",
  theme: "system",
  dateFormat: "YYYY-MM-DD",
  sessionTtlDays: 7,
  defaultLeadDays: 7,
  defaultDueOffsetDays: 0,
  defaultTrustMode: "trust",
  defaultRenewalRemindDays: 7,
  defaultLowBalanceRemindDays: 7,
  defaultDailyNotifyTime: "09:00",
  defaultForecastDays: 30,
};

export interface PreferencesPatchInput {
  timezone?: string;
  baseCurrency?: string;
  theme?: ThemePreference;
  dateFormat?: DateFormatPreference;
  sessionTtlDays?: number;
  defaultLeadDays?: number;
  defaultDueOffsetDays?: number;
  defaultTrustMode?: TrustModePreference;
  defaultRenewalRemindDays?: number;
  defaultLowBalanceRemindDays?: number;
  defaultDailyNotifyTime?: string;
  defaultForecastDays?: number;
  expectedVersion: number;
}

export function isValidIanaTimezone(timezone: string): boolean {
  if (!timezone || timezone.trim().length === 0) {
    return false;
  }
  try {
    Intl.DateTimeFormat(undefined, { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

export function isValidTimeHHMM(value: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

export function validatePreferencesUpdate(
  current: SystemPreferences,
  patch: PreferencesPatchInput,
): { ok: true; next: Omit<SystemPreferences, "version" | "updatedAt"> } | { ok: false; message: string } {
  const timezone = patch.timezone !== undefined ? patch.timezone.trim() : current.timezone;
  if (!isValidIanaTimezone(timezone)) {
    return { ok: false, message: `无效的 IANA 时区: ${timezone}` };
  }

  const baseCurrency =
    patch.baseCurrency !== undefined
      ? patch.baseCurrency.trim().toUpperCase()
      : current.baseCurrency;
  if (!/^[A-Z]{3}$/.test(baseCurrency)) {
    return { ok: false, message: "本位币必须为 3 位标准币种代码（如 CNY）。" };
  }

  const theme = patch.theme ?? current.theme;
  if (theme !== "light" && theme !== "dark" && theme !== "system") {
    return { ok: false, message: "无效的主题模式。" };
  }

  const dateFormat = patch.dateFormat ?? current.dateFormat;
  if (
    dateFormat !== "YYYY-MM-DD" &&
    dateFormat !== "YYYY/MM/DD" &&
    dateFormat !== "MM-DD"
  ) {
    return { ok: false, message: "无效的日期格式。" };
  }

  const sessionTtlDays = patch.sessionTtlDays ?? current.sessionTtlDays;
  if (!Number.isInteger(sessionTtlDays) || sessionTtlDays < 1 || sessionTtlDays > 90) {
    return { ok: false, message: "会话有效期必须为 1 到 90 天的整数。" };
  }

  const defaultLeadDays = patch.defaultLeadDays ?? current.defaultLeadDays;
  if (!Number.isInteger(defaultLeadDays) || defaultLeadDays < 0 || defaultLeadDays > 90) {
    return { ok: false, message: "默认提前出账天数必须为 0 到 90 的整数。" };
  }

  const defaultDueOffsetDays = patch.defaultDueOffsetDays ?? current.defaultDueOffsetDays;
  if (
    !Number.isInteger(defaultDueOffsetDays) ||
    defaultDueOffsetDays < 0 ||
    defaultDueOffsetDays > 90
  ) {
    return { ok: false, message: "默认提前截止天数必须为 0 到 90 的整数。" };
  }

  if (defaultLeadDays < defaultDueOffsetDays) {
    return {
      ok: false,
      message: "默认提前出账天数不得小于提前截止天数（出账日须早于或等于截止日）。",
    };
  }

  const defaultTrustMode = patch.defaultTrustMode ?? current.defaultTrustMode;
  if (defaultTrustMode !== "trust" && defaultTrustMode !== "review") {
    return { ok: false, message: "无效的合租审核模式。" };
  }

  const defaultRenewalRemindDays =
    patch.defaultRenewalRemindDays ?? current.defaultRenewalRemindDays;
  if (
    !Number.isInteger(defaultRenewalRemindDays) ||
    defaultRenewalRemindDays < 0 ||
    defaultRenewalRemindDays > 90
  ) {
    return { ok: false, message: "默认续费提醒天数必须为 0 到 90 的整数。" };
  }

  const defaultLowBalanceRemindDays =
    patch.defaultLowBalanceRemindDays ?? current.defaultLowBalanceRemindDays;
  if (
    !Number.isInteger(defaultLowBalanceRemindDays) ||
    defaultLowBalanceRemindDays < 0 ||
    defaultLowBalanceRemindDays > 90
  ) {
    return { ok: false, message: "默认余额不足提醒天数必须为 0 到 90 的整数。" };
  }

  const defaultDailyNotifyTime =
    patch.defaultDailyNotifyTime !== undefined
      ? patch.defaultDailyNotifyTime.trim()
      : current.defaultDailyNotifyTime;
  if (!isValidTimeHHMM(defaultDailyNotifyTime)) {
    return { ok: false, message: "日常提醒时间必须为 HH:MM（24 小时制）。" };
  }

  const defaultForecastDays = patch.defaultForecastDays ?? current.defaultForecastDays;
  if (
    !Number.isInteger(defaultForecastDays) ||
    defaultForecastDays < 1 ||
    defaultForecastDays > 365
  ) {
    return { ok: false, message: "默认预测天数必须为 1 到 365 的整数。" };
  }

  return {
    ok: true,
    next: {
      language: "zh-CN",
      timezone,
      baseCurrency,
      theme,
      dateFormat,
      sessionTtlDays,
      defaultLeadDays,
      defaultDueOffsetDays,
      defaultTrustMode,
      defaultRenewalRemindDays,
      defaultLowBalanceRemindDays,
      defaultDailyNotifyTime,
      defaultForecastDays,
    },
  };
}

/**
 * Validate positive fixed-point decimal string for reference exchange rate
 * (1 from = rate to). Rejects zero, negatives, NaN, scientific notation.
 */
export function validateRateDecimal(raw: string): string | null {
  const trimmed = raw.trim();
  if (!/^\d{1,12}(\.\d{1,8})?$/.test(trimmed)) {
    return null;
  }
  const normalized = trimmed.replace(/^0+(?=\d)/, "");
  // Must be strictly greater than zero
  if (/^0(\.0+)?$/.test(normalized)) {
    return null;
  }
  return normalized;
}
