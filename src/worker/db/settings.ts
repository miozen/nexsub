import {
  DEFAULT_PREFERENCES,
  validatePreferencesUpdate,
  type PreferencesPatchInput,
} from "../../domain/system/preferences";
import {
  isLocalIconKey,
  resolvePlatformIconKey,
} from "../../domain/system/referenceSeed";
import type {
  CategoryItem,
  CurrencyItem,
  ExchangeRateItem,
  PlatformItem,
  ReferenceDataBundle,
  RegionItem,
  SystemPreferences,
} from "../../shared/api";
import { prepareAuditStatement } from "./audit";
import { readEffectiveCurrencyRates } from "./weightedRates";

interface PreferencesRow {
  id: number;
  language: "zh-CN";
  timezone: string;
  base_currency: string;
  theme: "light" | "dark" | "system";
  date_format: "YYYY-MM-DD" | "YYYY/MM/DD" | "MM-DD";
  session_ttl_days: number;
  default_lead_days: number;
  default_due_offset_days: number;
  default_trust_mode: "trust" | "review";
  default_renewal_remind_days: number;
  default_low_balance_remind_days: number;
  default_daily_notify_time: string;
  default_forecast_days: number;
  version: number;
  updated_at: string;
}

function mapPreferencesRow(row: PreferencesRow): SystemPreferences {
  return {
    language: row.language,
    timezone: row.timezone,
    baseCurrency: row.base_currency,
    theme: row.theme,
    dateFormat: row.date_format,
    sessionTtlDays: row.session_ttl_days,
    defaultLeadDays: row.default_lead_days,
    defaultDueOffsetDays: row.default_due_offset_days,
    defaultTrustMode: row.default_trust_mode,
    defaultRenewalRemindDays: row.default_renewal_remind_days,
    defaultLowBalanceRemindDays: row.default_low_balance_remind_days,
    defaultDailyNotifyTime: row.default_daily_notify_time,
    defaultForecastDays: row.default_forecast_days,
    version: row.version,
    updatedAt: row.updated_at,
  };
}

export async function readPreferences(
  db: D1Database,
): Promise<SystemPreferences> {
  const row = await db
    .prepare(
      `SELECT
         id, language, timezone, base_currency, theme, date_format,
         session_ttl_days, default_lead_days, default_due_offset_days,
         default_trust_mode, default_renewal_remind_days,
         default_low_balance_remind_days, default_daily_notify_time,
         default_forecast_days, version, updated_at
       FROM preferences
       WHERE id = 1
       LIMIT 1`,
    )
    .first<PreferencesRow>();

  if (!row) {
    throw new Error("System preferences row is missing.");
  }
  return mapPreferencesRow(row);
}

export async function updatePreferences(params: {
  db: D1Database;
  patch: PreferencesPatchInput;
  requestId: string;
}): Promise<
  | { ok: true; preferences: SystemPreferences }
  | {
      ok: false;
      code: "BAD_INPUT" | "UNPROCESSABLE_ENTITY" | "CONFLICT";
      message: string;
    }
> {
  const { db, patch, requestId } = params;
  const current = await readPreferences(db);

  if (patch.expectedVersion !== current.version) {
    return {
      ok: false,
      code: "CONFLICT",
      message: "配置已被其他操作更新，请刷新后重试。",
    };
  }

  const validation = validatePreferencesUpdate(current, patch);
  if (!validation.ok) {
    return {
      ok: false,
      code: "UNPROCESSABLE_ENTITY",
      message: validation.message,
    };
  }

  // Verify baseCurrency exists and is active
  const baseCur = await db
    .prepare(
      `SELECT code, is_active FROM reference_currencies WHERE code = ? LIMIT 1`,
    )
    .bind(validation.next.baseCurrency)
    .first<{ code: string; is_active: number }>();

  if (!baseCur || baseCur.is_active !== 1) {
    return {
      ok: false,
      code: "UNPROCESSABLE_ENTITY",
      message: `本位币 ${validation.next.baseCurrency} 未启用或不存在。`,
    };
  }

  const nowIso = new Date().toISOString();
  const next = validation.next;

  const result = await db
    .prepare(
      `UPDATE preferences
       SET timezone = ?,
           base_currency = ?,
           theme = ?,
           date_format = ?,
           session_ttl_days = ?,
           default_lead_days = ?,
           default_due_offset_days = ?,
           default_trust_mode = ?,
           default_renewal_remind_days = ?,
           default_low_balance_remind_days = ?,
           default_daily_notify_time = ?,
           default_forecast_days = ?,
           version = version + 1,
           updated_at = ?
       WHERE id = 1 AND version = ?`,
    )
    .bind(
      next.timezone,
      next.baseCurrency,
      next.theme,
      next.dateFormat,
      next.sessionTtlDays,
      next.defaultLeadDays,
      next.defaultDueOffsetDays,
      next.defaultTrustMode,
      next.defaultRenewalRemindDays,
      next.defaultLowBalanceRemindDays,
      next.defaultDailyNotifyTime,
      next.defaultForecastDays,
      nowIso,
      current.version,
    )
    .run();

  if ((result.meta.changes ?? 0) !== 1) {
    return {
      ok: false,
      code: "CONFLICT",
      message: "配置更新发生并发冲突，请刷新后重试。",
    };
  }

  await prepareAuditStatement(db, {
    actor: "owner",
    action: "settings.preferences.update",
    entityType: "preferences",
    entityId: "1",
    summary: `更新系统设置与业务默认值（本位币=${next.baseCurrency}, 时区=${next.timezone}）`,
    requestId,
    createdAt: nowIso,
  }).run();

  return {
    ok: true,
    preferences: await readPreferences(db),
  };
}

/**
 * Restore ordinary UI and business defaults only (D199).
 * Never alters owner_auth, sessions, auth_grants, or installation state.
 */
export async function restoreDefaultPreferences(params: {
  db: D1Database;
  requestId: string;
}): Promise<SystemPreferences> {
  const { db, requestId } = params;
  const nowIso = new Date().toISOString();

  await db.batch([
    db
      .prepare(
        `UPDATE preferences
         SET language = ?,
             timezone = ?,
             base_currency = ?,
             theme = ?,
             date_format = ?,
             session_ttl_days = ?,
             default_lead_days = ?,
             default_due_offset_days = ?,
             default_trust_mode = ?,
             default_renewal_remind_days = ?,
             default_low_balance_remind_days = ?,
             default_daily_notify_time = ?,
             default_forecast_days = ?,
             version = version + 1,
             updated_at = ?
         WHERE id = 1`,
      )
      .bind(
        DEFAULT_PREFERENCES.language,
        DEFAULT_PREFERENCES.timezone,
        DEFAULT_PREFERENCES.baseCurrency,
        DEFAULT_PREFERENCES.theme,
        DEFAULT_PREFERENCES.dateFormat,
        DEFAULT_PREFERENCES.sessionTtlDays,
        DEFAULT_PREFERENCES.defaultLeadDays,
        DEFAULT_PREFERENCES.defaultDueOffsetDays,
        DEFAULT_PREFERENCES.defaultTrustMode,
        DEFAULT_PREFERENCES.defaultRenewalRemindDays,
        DEFAULT_PREFERENCES.defaultLowBalanceRemindDays,
        DEFAULT_PREFERENCES.defaultDailyNotifyTime,
        DEFAULT_PREFERENCES.defaultForecastDays,
        nowIso,
      ),
    prepareAuditStatement(db, {
      actor: "owner",
      action: "settings.preferences.restore_defaults",
      entityType: "preferences",
      entityId: "1",
      summary: "恢复系统默认设置与业务默认值（不清除历史与安全凭据）",
      requestId,
      createdAt: nowIso,
    }),
  ]);

  return readPreferences(db);
}

export async function readReferenceDataBundle(
  db: D1Database,
): Promise<ReferenceDataBundle> {
  const [catRows, platRows, curRows, regRows, rateRows] = await Promise.all([
    db
      .prepare(
        `SELECT id, seed_key, name, icon_key, sort_order, is_builtin, is_active
         FROM reference_categories
         ORDER BY sort_order ASC, name ASC`,
      )
      .all<{
        id: string;
        seed_key: string | null;
        name: string;
        icon_key: string;
        sort_order: number;
        is_builtin: number;
        is_active: number;
      }>(),
    db
      .prepare(
        `SELECT p.id, p.seed_key, p.name, p.category_id, p.icon_key, p.sort_order, p.is_builtin, p.is_active,
                c.icon_key AS category_icon_key
         FROM reference_platforms p
         LEFT JOIN reference_categories c ON c.id = p.category_id
         ORDER BY p.sort_order ASC, p.name ASC`,
      )
      .all<{
        id: string;
        seed_key: string | null;
        name: string;
        category_id: string | null;
        icon_key: string | null;
        sort_order: number;
        is_builtin: number;
        is_active: number;
        category_icon_key: string | null;
      }>(),
    db
      .prepare(
        `SELECT code, seed_key, name, symbol, minor_units, sort_order, is_builtin, is_active
         FROM reference_currencies
         ORDER BY sort_order ASC, code ASC`,
      )
      .all<{
        code: string;
        seed_key: string | null;
        name: string;
        symbol: string;
        minor_units: 0 | 2 | 3;
        sort_order: number;
        is_builtin: number;
        is_active: number;
      }>(),
    db
      .prepare(
        `SELECT id, seed_key, code, name, sort_order, is_builtin, is_active
         FROM reference_regions
         ORDER BY sort_order ASC, code ASC`,
      )
      .all<{
        id: string;
        seed_key: string | null;
        code: string;
        name: string;
        sort_order: number;
        is_builtin: number;
        is_active: number;
      }>(),
    db
      .prepare(
        `SELECT id, from_currency, to_currency, rate_decimal, effective_at, source, note, updated_at
         FROM exchange_rates
         ORDER BY from_currency ASC, to_currency ASC`,
      )
      .all<{
        id: string;
        from_currency: string;
        to_currency: string;
        rate_decimal: string;
        effective_at: string;
        source: "manual";
        note: string;
        updated_at: string;
      }>(),
  ]);

  const categories: CategoryItem[] = catRows.results.map((r) => ({
    id: r.id,
    seedKey: r.seed_key,
    name: r.name,
    iconKey: isLocalIconKey(r.icon_key) ? r.icon_key : "package",
    sortOrder: r.sort_order,
    isBuiltin: r.is_builtin === 1,
    isActive: r.is_active === 1,
  }));

  const platforms: PlatformItem[] = platRows.results.map((r) => ({
    id: r.id,
    seedKey: r.seed_key,
    name: r.name,
    categoryId: r.category_id,
    iconKey: r.icon_key && isLocalIconKey(r.icon_key) ? r.icon_key : null,
    effectiveIconKey: resolvePlatformIconKey(r.icon_key, r.category_icon_key),
    sortOrder: r.sort_order,
    isBuiltin: r.is_builtin === 1,
    isActive: r.is_active === 1,
  }));

  const currencies: CurrencyItem[] = curRows.results.map((r) => ({
    code: r.code,
    seedKey: r.seed_key,
    name: r.name,
    symbol: r.symbol,
    minorUnits: r.minor_units,
    sortOrder: r.sort_order,
    isBuiltin: r.is_builtin === 1,
    isActive: r.is_active === 1,
  }));

  const regions: RegionItem[] = regRows.results.map((r) => ({
    id: r.id,
    seedKey: r.seed_key,
    code: r.code,
    name: r.name,
    sortOrder: r.sort_order,
    isBuiltin: r.is_builtin === 1,
    isActive: r.is_active === 1,
  }));

  const exchangeRates: ExchangeRateItem[] = rateRows.results.map((r) => ({
    id: r.id,
    fromCurrency: r.from_currency,
    toCurrency: r.to_currency,
    rateDecimal: r.rate_decimal,
    effectiveAt: r.effective_at,
    source: r.source,
    note: r.note,
    updatedAt: r.updated_at,
  }));

  const effective = await readEffectiveCurrencyRates(db);

  return {
    categories,
    platforms,
    currencies,
    regions,
    exchangeRates,
    effectiveRates: effective.items,
  };
}
