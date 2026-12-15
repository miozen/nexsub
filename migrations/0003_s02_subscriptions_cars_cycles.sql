-- NexSub S02 Migration 0003: Subscriptions, Global Members, TG Identities,
-- Cars, Memberships, Cycle Schedules & Revisions, Bill Batches, Bills, and Atomic Guards.

-- Atomic D1 batch guard scratch table: CHECK (must_be_one = 1) aborts entire
-- D1 batch when concurrent preconditions (version, seat capacity, overlap) fail.
CREATE TABLE IF NOT EXISTS _d1_guards (
  id TEXT PRIMARY KEY,
  must_be_one INTEGER NOT NULL CHECK (must_be_one = 1)
);

CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  is_archived INTEGER NOT NULL DEFAULT 0 CHECK (is_archived IN (0, 1)),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_members_active
  ON members (is_archived, display_name);

CREATE TABLE IF NOT EXISTS tg_identities (
  id TEXT PRIMARY KEY,
  member_id TEXT UNIQUE REFERENCES members(id),
  tg_user_id TEXT NOT NULL UNIQUE,
  tg_username TEXT,
  tg_display_name TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'discovery', 'interaction')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  platform_id TEXT REFERENCES reference_platforms(id),
  category_id TEXT REFERENCES reference_categories(id),
  business_type TEXT NOT NULL CHECK (business_type IN ('personal', 'shared_host', 'shared_participant')),
  billing_mode TEXT NOT NULL CHECK (billing_mode IN ('recurring', 'free', 'one_time', 'lifetime')),
  plan_name TEXT NOT NULL DEFAULT '',
  region_code TEXT,
  account_identifier TEXT NOT NULL DEFAULT '',
  amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),
  currency_code TEXT NOT NULL REFERENCES reference_currencies(code),
  payment_method_note TEXT NOT NULL DEFAULT '',
  auto_renew INTEGER NOT NULL DEFAULT 1 CHECK (auto_renew IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'archived')),
  lead_days_override INTEGER CHECK (lead_days_override IS NULL OR (lead_days_override BETWEEN 0 AND 90)),
  due_offset_days_override INTEGER CHECK (due_offset_days_override IS NULL OR (due_offset_days_override BETWEEN 0 AND 90)),
  renewal_remind_days_override INTEGER CHECK (renewal_remind_days_override IS NULL OR (renewal_remind_days_override BETWEEN 0 AND 90)),
  notes TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_subscriptions_status
  ON subscriptions (status, business_type, name);

CREATE TABLE IF NOT EXISTS cars (
  id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL UNIQUE REFERENCES subscriptions(id),
  title TEXT NOT NULL,
  total_capacity INTEGER NOT NULL CHECK (total_capacity >= 1),
  reserved_owner_seats INTEGER NOT NULL DEFAULT 1 CHECK (reserved_owner_seats >= 0),
  reserved_pending_seats INTEGER NOT NULL DEFAULT 0 CHECK (reserved_pending_seats >= 0),
  disabled_seats INTEGER NOT NULL DEFAULT 0 CHECK (disabled_seats >= 0),
  default_amount_minor INTEGER NOT NULL DEFAULT 0 CHECK (default_amount_minor >= 0),
  currency_code TEXT NOT NULL REFERENCES reference_currencies(code),
  trust_mode_override TEXT CHECK (trust_mode_override IS NULL OR trust_mode_override IN ('trust', 'review')),
  lead_days_override INTEGER CHECK (lead_days_override IS NULL OR (lead_days_override BETWEEN 0 AND 90)),
  due_offset_days_override INTEGER CHECK (due_offset_days_override IS NULL OR (due_offset_days_override BETWEEN 0 AND 90)),
  notify_time_override TEXT,
  notes TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (reserved_owner_seats + reserved_pending_seats + disabled_seats <= total_capacity)
);

CREATE TABLE IF NOT EXISTS memberships (
  id TEXT PRIMARY KEY,
  car_id TEXT NOT NULL REFERENCES cars(id),
  member_id TEXT NOT NULL REFERENCES members(id),
  platform_account TEXT NOT NULL DEFAULT '',
  private_note TEXT NOT NULL DEFAULT '',
  start_date TEXT NOT NULL,
  end_date TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'ended')),
  join_charge_mode TEXT NOT NULL DEFAULT 'next_cycle' CHECK (join_charge_mode IN ('next_cycle', 'full_current', 'custom')),
  join_custom_amount_minor INTEGER CHECK (join_custom_amount_minor IS NULL OR join_custom_amount_minor >= 0),
  price_minor_override INTEGER CHECK (price_minor_override IS NULL OR price_minor_override >= 0),
  currency_override TEXT REFERENCES reference_currencies(code),
  lead_days_override INTEGER CHECK (lead_days_override IS NULL OR (lead_days_override BETWEEN 0 AND 90)),
  due_offset_days_override INTEGER CHECK (due_offset_days_override IS NULL OR (due_offset_days_override BETWEEN 0 AND 90)),
  leave_effective_date TEXT,
  platform_removal_pending INTEGER NOT NULL DEFAULT 0 CHECK (platform_removal_pending IN (0, 1)),
  platform_removed_at TEXT,
  platform_removed_note TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Enforce that the same member cannot hold two simultaneous active/paused seats on the same car,
-- while permitting re-joining as a new membership record after ending (D47, D265).
CREATE UNIQUE INDEX IF NOT EXISTS idx_memberships_active_unique
  ON memberships (car_id, member_id)
  WHERE status IN ('active', 'paused');

CREATE INDEX IF NOT EXISTS idx_memberships_car_status
  ON memberships (car_id, status, start_date);

CREATE INDEX IF NOT EXISTS idx_memberships_pending_removal
  ON memberships (platform_removal_pending, leave_effective_date);

CREATE TABLE IF NOT EXISTS cycle_schedules (
  id TEXT PRIMARY KEY,
  subject_type TEXT NOT NULL CHECK (subject_type IN ('subscription', 'membership')),
  subject_id TEXT NOT NULL,
  anchor_date TEXT NOT NULL,
  cycle_unit TEXT NOT NULL CHECK (cycle_unit IN ('day', 'week', 'month', 'quarter', 'year')),
  cycle_interval INTEGER NOT NULL DEFAULT 1 CHECK (cycle_interval >= 1),
  next_index INTEGER NOT NULL DEFAULT 0 CHECK (next_index >= 0),
  last_issued_start_date TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'ended')),
  timezone_snapshot TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (subject_type, subject_id)
);

CREATE INDEX IF NOT EXISTS idx_cycle_schedules_active
  ON cycle_schedules (status, subject_type);

CREATE TABLE IF NOT EXISTS cycle_revisions (
  id TEXT PRIMARY KEY,
  schedule_id TEXT NOT NULL REFERENCES cycle_schedules(id),
  effective_from TEXT NOT NULL,
  prev_anchor_date TEXT NOT NULL,
  prev_unit TEXT NOT NULL,
  prev_interval INTEGER NOT NULL,
  new_anchor_date TEXT NOT NULL,
  new_unit TEXT NOT NULL CHECK (new_unit IN ('day', 'week', 'month', 'quarter', 'year')),
  new_interval INTEGER NOT NULL CHECK (new_interval >= 1),
  new_amount_minor INTEGER CHECK (new_amount_minor IS NULL OR new_amount_minor >= 0),
  new_currency_code TEXT REFERENCES reference_currencies(code),
  price_confirmed INTEGER NOT NULL DEFAULT 0 CHECK (price_confirmed IN (0, 1)),
  reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bill_batches (
  id TEXT PRIMARY KEY,
  car_id TEXT NOT NULL REFERENCES cars(id),
  start_date TEXT NOT NULL,
  currency_code TEXT NOT NULL REFERENCES reference_currencies(code),
  due_date TEXT NOT NULL,
  lead_days_snapshot INTEGER NOT NULL CHECK (lead_days_snapshot >= 0),
  due_offset_days_snapshot INTEGER NOT NULL CHECK (due_offset_days_snapshot >= 0),
  timezone_snapshot TEXT NOT NULL,
  notify_time_snapshot TEXT NOT NULL,
  compatibility_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'settled', 'voided')),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bill_batches_car_start
  ON bill_batches (car_id, start_date DESC);

CREATE TABLE IF NOT EXISTS bills (
  id TEXT PRIMARY KEY,
  direction TEXT NOT NULL CHECK (direction IN ('payable', 'receivable')),
  subject_type TEXT NOT NULL CHECK (subject_type IN ('subscription', 'membership')),
  subject_id TEXT NOT NULL,
  car_id TEXT REFERENCES cars(id),
  batch_id TEXT REFERENCES bill_batches(id),
  occurrence_key TEXT NOT NULL,
  title_snapshot TEXT NOT NULL,
  subject_name_snapshot TEXT NOT NULL,
  currency_code TEXT NOT NULL REFERENCES reference_currencies(code),
  original_amount_minor INTEGER NOT NULL CHECK (original_amount_minor >= 0),
  final_amount_minor INTEGER NOT NULL CHECK (final_amount_minor >= 0),
  net_settled_minor INTEGER NOT NULL DEFAULT 0 CHECK (net_settled_minor >= 0),
  remaining_minor INTEGER NOT NULL CHECK (remaining_minor >= 0),
  service_start_date TEXT NOT NULL,
  service_end_date TEXT,
  issue_date TEXT NOT NULL,
  due_date TEXT NOT NULL,
  timezone_snapshot TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'settled', 'voided')),
  leave_conflict INTEGER NOT NULL DEFAULT 0 CHECK (leave_conflict IN (0, 1)),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (subject_type, subject_id, occurrence_key)
);

CREATE INDEX IF NOT EXISTS idx_bills_direction_due
  ON bills (direction, status, due_date);

CREATE INDEX IF NOT EXISTS idx_bills_batch
  ON bills (batch_id);

UPDATE installation
SET
  schema_version = 3,
  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE id = 1 AND schema_version < 3;
