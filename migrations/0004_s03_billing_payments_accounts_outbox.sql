-- NexSub S03 Migration 0004: Payment Channels, Payment Accounts, QR Assets,
-- Bill Adjustments, Payment Claims, Settlements, Cash Allocations, Account Ledger,
-- Transfers, Command Receipts, and Outbox Events.

CREATE TABLE IF NOT EXISTS payment_channels (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'general' CHECK (kind IN ('wechat', 'alipay', 'bank_card', 'gift_card', 'general')),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  notes TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS payment_accounts (
  id TEXT PRIMARY KEY,
  channel_id TEXT REFERENCES payment_channels(id),
  name TEXT NOT NULL,
  account_kind TEXT NOT NULL CHECK (account_kind IN ('bank_card', 'wallet', 'gift_card', 'other')),
  currency_code TEXT NOT NULL REFERENCES reference_currencies(code),
  balance_enabled INTEGER NOT NULL DEFAULT 0 CHECK (balance_enabled IN (0, 1)),
  safety_margin_minor INTEGER NOT NULL DEFAULT 0 CHECK (safety_margin_minor >= 0),
  low_balance_remind_days_override INTEGER CHECK (low_balance_remind_days_override IS NULL OR (low_balance_remind_days_override BETWEEN 0 AND 90)),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  notes TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_payment_accounts_active
  ON payment_accounts (is_active, currency_code, name);

CREATE TABLE IF NOT EXISTS qr_assets (
  id TEXT PRIMARY KEY,
  channel_id TEXT REFERENCES payment_channels(id),
  label TEXT NOT NULL,
  content_type TEXT NOT NULL CHECK (content_type IN ('image/png', 'image/jpeg', 'image/webp')),
  byte_size INTEGER NOT NULL CHECK (byte_size > 0 AND byte_size <= 2097152),
  sha256_hex TEXT NOT NULL,
  image_base64 TEXT NOT NULL,
  telegram_file_id TEXT,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

ALTER TABLE subscriptions ADD COLUMN default_account_id TEXT REFERENCES payment_accounts(id);
ALTER TABLE subscriptions ADD COLUMN default_channel_id TEXT REFERENCES payment_channels(id);

ALTER TABLE bills ADD COLUMN adjustment_minor INTEGER NOT NULL DEFAULT 0;
ALTER TABLE bills ADD COLUMN void_reason TEXT;
ALTER TABLE bills ADD COLUMN voided_at TEXT;

CREATE TABLE IF NOT EXISTS bill_adjustments (
  id TEXT PRIMARY KEY,
  bill_id TEXT NOT NULL REFERENCES bills(id),
  signed_amount_minor INTEGER NOT NULL CHECK (signed_amount_minor <> 0),
  kind TEXT NOT NULL CHECK (kind IN ('discount', 'waiver', 'surcharge', 'correction')),
  reason TEXT NOT NULL,
  command_key TEXT NOT NULL UNIQUE,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bill_adjustments_bill
  ON bill_adjustments (bill_id, created_at);

CREATE TABLE IF NOT EXISTS settlements (
  id TEXT PRIMARY KEY,
  bill_id TEXT NOT NULL REFERENCES bills(id),
  kind TEXT NOT NULL CHECK (kind IN ('payment', 'refund', 'correction')),
  signed_bill_minor INTEGER NOT NULL CHECK (signed_bill_minor <> 0),
  bill_currency_code TEXT NOT NULL REFERENCES reference_currencies(code),
  source TEXT NOT NULL CHECK (source IN ('manual_verified', 'self_reported', 'inferred')),
  verification_status TEXT NOT NULL CHECK (verification_status IN ('verified', 'unverified', 'inferred')),
  related_settlement_id TEXT REFERENCES settlements(id),
  command_key TEXT NOT NULL UNIQUE,
  note TEXT NOT NULL DEFAULT '',
  occurred_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_settlements_bill
  ON settlements (bill_id, occurred_at DESC);

CREATE TABLE IF NOT EXISTS payment_claims (
  id TEXT PRIMARY KEY,
  bill_id TEXT NOT NULL REFERENCES bills(id),
  member_id TEXT REFERENCES members(id),
  actor_tg_user_id TEXT,
  claimed_amount_minor INTEGER NOT NULL CHECK (claimed_amount_minor > 0),
  currency_code TEXT NOT NULL REFERENCES reference_currencies(code),
  status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'rejected')),
  source TEXT NOT NULL CHECK (source IN ('member_self_report', 'web_manual')),
  command_key TEXT NOT NULL UNIQUE,
  review_note TEXT NOT NULL DEFAULT '',
  reviewed_at TEXT,
  settlement_id TEXT REFERENCES settlements(id),
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_claims_one_pending
  ON payment_claims (bill_id)
  WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS cash_allocations (
  id TEXT PRIMARY KEY,
  settlement_id TEXT NOT NULL UNIQUE REFERENCES settlements(id),
  account_id TEXT REFERENCES payment_accounts(id),
  signed_account_minor INTEGER,
  account_currency_code TEXT REFERENCES reference_currencies(code),
  fee_minor INTEGER NOT NULL DEFAULT 0 CHECK (fee_minor >= 0),
  base_cost_minor INTEGER,
  base_cost_currency_code TEXT REFERENCES reference_currencies(code),
  exchange_rate_text TEXT,
  exchange_rate_source TEXT,
  reconciled_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS account_ledger (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES payment_accounts(id),
  signed_minor INTEGER NOT NULL CHECK (signed_minor <> 0),
  currency_code TEXT NOT NULL REFERENCES reference_currencies(code),
  kind TEXT NOT NULL CHECK (kind IN ('bill_payment', 'bill_refund', 'bill_correction', 'recharge', 'calibration', 'transfer_out', 'transfer_in', 'fee', 'initial')),
  source_type TEXT NOT NULL,
  source_id TEXT NOT NULL,
  purchase_cost_minor INTEGER,
  purchase_cost_currency_code TEXT REFERENCES reference_currencies(code),
  command_key TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  occurred_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (account_id, kind, source_type, source_id)
);

CREATE INDEX IF NOT EXISTS idx_account_ledger_acct_time
  ON account_ledger (account_id, occurred_at DESC, created_at DESC);

CREATE TABLE IF NOT EXISTS account_transfers (
  id TEXT PRIMARY KEY,
  from_account_id TEXT NOT NULL REFERENCES payment_accounts(id),
  to_account_id TEXT NOT NULL REFERENCES payment_accounts(id),
  from_minor INTEGER NOT NULL CHECK (from_minor > 0),
  from_currency_code TEXT NOT NULL REFERENCES reference_currencies(code),
  to_minor INTEGER NOT NULL CHECK (to_minor > 0),
  to_currency_code TEXT NOT NULL REFERENCES reference_currencies(code),
  fee_account_id TEXT REFERENCES payment_accounts(id),
  fee_minor INTEGER NOT NULL DEFAULT 0 CHECK (fee_minor >= 0),
  command_key TEXT NOT NULL UNIQUE,
  note TEXT NOT NULL DEFAULT '',
  occurred_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CHECK (from_account_id <> to_account_id)
);

CREATE TABLE IF NOT EXISTS command_receipts (
  command_key TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS outbox_events (
  id TEXT PRIMARY KEY,
  event_key TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'leased', 'sent', 'retry', 'unknown', 'dead', 'cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at TEXT NOT NULL,
  lease_until TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_outbox_pending
  ON outbox_events (status, next_attempt_at);

UPDATE installation
SET
  schema_version = 4,
  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE id = 1 AND schema_version < 4;
