-- NexSub S04 Migration 0005: Telegram Bot Config, Targets, Bindings, Callback Tokens,
-- Notification Rules, Message Templates, Reminder Dispatches, Job Leases & Heartbeat Runs.
-- Note: Cloudflare D1 executes each migration without explicit BEGIN/COMMIT statements.

CREATE TABLE IF NOT EXISTS telegram_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  bot_id TEXT,
  bot_username TEXT,
  admin_tg_user_id TEXT,
  admin_tg_username TEXT,
  admin_private_chat_id TEXT,
  webhook_url TEXT,
  webhook_verified_at TEXT,
  pin_bills_default INTEGER NOT NULL DEFAULT 0 CHECK (pin_bills_default IN (0, 1)),
  updated_at TEXT NOT NULL
);

INSERT INTO telegram_config (id, pin_bills_default, updated_at)
VALUES (1, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
ON CONFLICT(id) DO NOTHING;

CREATE TABLE IF NOT EXISTS telegram_bind_codes (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS telegram_targets (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  topic_id TEXT,
  topic_key TEXT NOT NULL DEFAULT '',
  chat_type TEXT NOT NULL CHECK (chat_type IN ('group', 'supergroup', 'private')),
  title TEXT NOT NULL DEFAULT '',
  topic_title TEXT NOT NULL DEFAULT '',
  bot_can_send INTEGER NOT NULL DEFAULT 1 CHECK (bot_can_send IN (0, 1)),
  bot_can_pin INTEGER NOT NULL DEFAULT 0 CHECK (bot_can_pin IN (0, 1)),
  member_visibility_confirmed INTEGER NOT NULL DEFAULT 0 CHECK (member_visibility_confirmed IN (0, 1)),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  last_seen_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (chat_id, topic_key)
);

CREATE TABLE IF NOT EXISTS telegram_member_discoveries (
  id TEXT PRIMARY KEY,
  tg_user_id TEXT NOT NULL UNIQUE,
  tg_username TEXT,
  tg_display_name TEXT NOT NULL DEFAULT '',
  chat_id TEXT NOT NULL,
  topic_id TEXT,
  source TEXT NOT NULL CHECK (source IN ('discovery', 'interaction', 'registration')),
  last_seen_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS car_notification_configs (
  car_id TEXT PRIMARY KEY REFERENCES cars(id),
  target_id TEXT REFERENCES telegram_targets(id),
  qr_asset_ids_json TEXT NOT NULL DEFAULT '[]',
  theme_override TEXT CHECK (theme_override IS NULL OR theme_override IN ('attendant', 'plain')),
  pin_bill_override INTEGER CHECK (pin_bill_override IS NULL OR pin_bill_override IN (0, 1)),
  custom_title TEXT NOT NULL DEFAULT '',
  custom_opening TEXT NOT NULL DEFAULT '',
  custom_closing TEXT NOT NULL DEFAULT '',
  custom_salutation TEXT NOT NULL DEFAULT '',
  hide_optional_summary INTEGER NOT NULL DEFAULT 0 CHECK (hide_optional_summary IN (0, 1)),
  notify_enabled INTEGER NOT NULL DEFAULT 1 CHECK (notify_enabled IN (0, 1)),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS notification_rules (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  global_enabled INTEGER NOT NULL DEFAULT 1 CHECK (global_enabled IN (0, 1)),
  renewal_enabled INTEGER NOT NULL DEFAULT 1 CHECK (renewal_enabled IN (0, 1)),
  low_balance_enabled INTEGER NOT NULL DEFAULT 1 CHECK (low_balance_enabled IN (0, 1)),
  car_bill_enabled INTEGER NOT NULL DEFAULT 1 CHECK (car_bill_enabled IN (0, 1)),
  overdue_reminder_enabled INTEGER NOT NULL DEFAULT 1 CHECK (overdue_reminder_enabled IN (0, 1)),
  leave_reminder_enabled INTEGER NOT NULL DEFAULT 1 CHECK (leave_reminder_enabled IN (0, 1)),
  daily_digest_enabled INTEGER NOT NULL DEFAULT 1 CHECK (daily_digest_enabled IN (0, 1)),
  daily_digest_only_when_todos INTEGER NOT NULL DEFAULT 1 CHECK (daily_digest_only_when_todos IN (0, 1)),
  admin_alert_enabled INTEGER NOT NULL DEFAULT 1 CHECK (admin_alert_enabled IN (0, 1)),
  auto_inferred_enabled INTEGER NOT NULL DEFAULT 1 CHECK (auto_inferred_enabled IN (0, 1)),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at TEXT NOT NULL
);

INSERT INTO notification_rules (id, updated_at)
VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
ON CONFLICT(id) DO NOTHING;

CREATE TABLE IF NOT EXISTS message_templates (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  default_theme TEXT NOT NULL DEFAULT 'attendant' CHECK (default_theme IN ('attendant', 'plain')),
  title_template TEXT NOT NULL DEFAULT '{{carTitle}} · {{startDate}} 账单',
  opening_template TEXT NOT NULL DEFAULT '各位车友请核对本期分摊，完成付款后点击下方按钮确认。',
  closing_template TEXT NOT NULL DEFAULT '感谢配合，如有疑问请联系管理员。',
  salutation TEXT NOT NULL DEFAULT '车友',
  hide_optional_summary INTEGER NOT NULL DEFAULT 0 CHECK (hide_optional_summary IN (0, 1)),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at TEXT NOT NULL
);

INSERT INTO message_templates (id, updated_at)
VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
ON CONFLICT(id) DO NOTHING;

CREATE TABLE IF NOT EXISTS telegram_message_bindings (
  id TEXT PRIMARY KEY,
  bill_batch_id TEXT NOT NULL REFERENCES bill_batches(id),
  target_id TEXT NOT NULL REFERENCES telegram_targets(id),
  chat_id TEXT NOT NULL,
  topic_id TEXT,
  message_id TEXT NOT NULL,
  qr_message_id TEXT,
  last_rendered_version INTEGER NOT NULL DEFAULT 1 CHECK (last_rendered_version >= 1),
  last_payload_hash TEXT NOT NULL DEFAULT '',
  theme_snapshot TEXT NOT NULL CHECK (theme_snapshot IN ('attendant', 'plain')),
  template_snapshot_json TEXT NOT NULL,
  runtime_epoch INTEGER NOT NULL CHECK (runtime_epoch >= 1),
  is_pinned INTEGER NOT NULL DEFAULT 0 CHECK (is_pinned IN (0, 1)),
  is_closed INTEGER NOT NULL DEFAULT 0 CHECK (is_closed IN (0, 1)),
  qr_mode TEXT NOT NULL DEFAULT 'none' CHECK (qr_mode IN ('none', 'photo', 'text_split')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (bill_batch_id, target_id)
);

CREATE TABLE IF NOT EXISTS telegram_callback_tokens (
  token TEXT PRIMARY KEY,
  action TEXT NOT NULL CHECK (action IN ('pay_bill', 'claim_accept', 'claim_reject', 'register_member')),
  target_kind TEXT NOT NULL CHECK (target_kind IN ('bill', 'claim', 'target')),
  target_id TEXT NOT NULL,
  bill_batch_id TEXT,
  member_id TEXT,
  expected_version INTEGER NOT NULL DEFAULT 1,
  runtime_epoch INTEGER NOT NULL CHECK (runtime_epoch >= 1),
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tg_callback_target
  ON telegram_callback_tokens (target_kind, target_id, expires_at);

CREATE TABLE IF NOT EXISTS reminder_dispatches (
  dispatch_key TEXT PRIMARY KEY,
  rule_kind TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  local_date TEXT NOT NULL,
  outbox_event_id TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS job_leases (
  lease_key TEXT PRIMARY KEY,
  holder_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS job_runs (
  id TEXT PRIMARY KEY,
  run_kind TEXT NOT NULL CHECK (run_kind IN ('cron', 'manual_cron', 'manual_outbox')),
  status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'partial_failed', 'failed', 'skipped_paused', 'skipped_maintenance', 'skipped_lease')),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  generated_bills INTEGER NOT NULL DEFAULT 0,
  inferred_payments INTEGER NOT NULL DEFAULT 0,
  scheduled_reminders INTEGER NOT NULL DEFAULT 0,
  outbox_sent INTEGER NOT NULL DEFAULT 0,
  outbox_retried INTEGER NOT NULL DEFAULT 0,
  outbox_dead INTEGER NOT NULL DEFAULT 0,
  outbox_unknown INTEGER NOT NULL DEFAULT 0,
  error_summary TEXT NOT NULL DEFAULT '',
  details_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_job_runs_started
  ON job_runs (started_at DESC);

UPDATE installation
SET
  schema_version = 5,
  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE id = 1 AND schema_version < 5;
