-- NexSub S01.2 Migration 0002: Owner Auth, Sessions, Auth Grants, Rate Limits,
-- Global Preferences, Reference Data, Exchange Rates, and Audit Events.

CREATE TABLE IF NOT EXISTS owner_auth (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  kdf_algorithm TEXT NOT NULL CHECK (kdf_algorithm = 'pbkdf2-sha256'),
  kdf_iterations INTEGER NOT NULL CHECK (kdf_iterations >= 100000),
  kdf_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  auth_version INTEGER NOT NULL DEFAULT 1 CHECK (auth_version >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  csrf_token TEXT NOT NULL,
  auth_version INTEGER NOT NULL CHECK (auth_version >= 1),
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_active
  ON sessions (revoked_at, expires_at);

CREATE TABLE IF NOT EXISTS auth_grants (
  id TEXT PRIMARY KEY,
  grant_type TEXT NOT NULL CHECK (grant_type IN ('bootstrap', 'recovery')),
  token_hash TEXT NOT NULL,
  expires_at TEXT,
  consumed_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (grant_type, token_hash)
);

CREATE TABLE IF NOT EXISTS auth_rate_limits (
  bucket_key TEXT PRIMARY KEY,
  failure_count INTEGER NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
  window_started_at TEXT NOT NULL,
  locked_until TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS preferences (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  language TEXT NOT NULL DEFAULT 'zh-CN' CHECK (language = 'zh-CN'),
  timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  base_currency TEXT NOT NULL DEFAULT 'CNY',
  theme TEXT NOT NULL DEFAULT 'system' CHECK (theme IN ('light', 'dark', 'system')),
  date_format TEXT NOT NULL DEFAULT 'YYYY-MM-DD' CHECK (date_format IN ('YYYY-MM-DD', 'YYYY/MM/DD', 'MM-DD')),
  session_ttl_days INTEGER NOT NULL DEFAULT 7 CHECK (session_ttl_days BETWEEN 1 AND 90),
  default_lead_days INTEGER NOT NULL DEFAULT 7 CHECK (default_lead_days BETWEEN 0 AND 90),
  default_due_offset_days INTEGER NOT NULL DEFAULT 0 CHECK (default_due_offset_days BETWEEN 0 AND 90 AND default_due_offset_days <= default_lead_days),
  default_trust_mode TEXT NOT NULL DEFAULT 'trust' CHECK (default_trust_mode IN ('trust', 'review')),
  default_renewal_remind_days INTEGER NOT NULL DEFAULT 7 CHECK (default_renewal_remind_days BETWEEN 0 AND 90),
  default_low_balance_remind_days INTEGER NOT NULL DEFAULT 7 CHECK (default_low_balance_remind_days BETWEEN 0 AND 90),
  default_daily_notify_time TEXT NOT NULL DEFAULT '09:00',
  default_forecast_days INTEGER NOT NULL DEFAULT 30 CHECK (default_forecast_days BETWEEN 1 AND 365),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS reference_categories (
  id TEXT PRIMARY KEY,
  seed_key TEXT UNIQUE,
  name TEXT NOT NULL,
  icon_key TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_builtin INTEGER NOT NULL DEFAULT 0 CHECK (is_builtin IN (0, 1)),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_reference_categories_sort
  ON reference_categories (is_active, sort_order, name);

CREATE TABLE IF NOT EXISTS reference_platforms (
  id TEXT PRIMARY KEY,
  seed_key TEXT UNIQUE,
  name TEXT NOT NULL,
  category_id TEXT REFERENCES reference_categories(id),
  icon_key TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_builtin INTEGER NOT NULL DEFAULT 0 CHECK (is_builtin IN (0, 1)),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_reference_platforms_sort
  ON reference_platforms (is_active, sort_order, name);

CREATE TABLE IF NOT EXISTS reference_currencies (
  code TEXT PRIMARY KEY,
  seed_key TEXT UNIQUE,
  name TEXT NOT NULL,
  symbol TEXT NOT NULL,
  minor_units INTEGER NOT NULL CHECK (minor_units IN (0, 2, 3)),
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_builtin INTEGER NOT NULL DEFAULT 0 CHECK (is_builtin IN (0, 1)),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_reference_currencies_sort
  ON reference_currencies (is_active, sort_order, code);

CREATE TABLE IF NOT EXISTS reference_regions (
  id TEXT PRIMARY KEY,
  seed_key TEXT UNIQUE,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_builtin INTEGER NOT NULL DEFAULT 0 CHECK (is_builtin IN (0, 1)),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_reference_regions_sort
  ON reference_regions (is_active, sort_order, code);

CREATE TABLE IF NOT EXISTS exchange_rates (
  id TEXT PRIMARY KEY,
  from_currency TEXT NOT NULL REFERENCES reference_currencies(code),
  to_currency TEXT NOT NULL REFERENCES reference_currencies(code),
  rate_decimal TEXT NOT NULL,
  effective_at TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source = 'manual'),
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (from_currency <> to_currency),
  UNIQUE (from_currency, to_currency)
);

CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  request_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_events_created
  ON audit_events (created_at DESC);

INSERT INTO preferences (
  id,
  language,
  timezone,
  base_currency,
  theme,
  date_format,
  session_ttl_days,
  default_lead_days,
  default_due_offset_days,
  default_trust_mode,
  default_renewal_remind_days,
  default_low_balance_remind_days,
  default_daily_notify_time,
  default_forecast_days,
  version,
  updated_at
) VALUES (
  1,
  'zh-CN',
  'Asia/Shanghai',
  'CNY',
  'system',
  'YYYY-MM-DD',
  7,
  7,
  0,
  'trust',
  7,
  7,
  '09:00',
  30,
  1,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
)
ON CONFLICT(id) DO NOTHING;

UPDATE installation
SET
  schema_version = 2,
  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE id = 1 AND schema_version < 2;
