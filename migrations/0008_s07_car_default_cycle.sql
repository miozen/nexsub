-- NexSub Migration 0008: Car Default Billing Cycle Independent of Subscription Cycle
-- Note: Cloudflare D1 executes each migration without explicit BEGIN/COMMIT statements.

ALTER TABLE cars
  ADD COLUMN default_cycle_unit TEXT NOT NULL DEFAULT 'month'
  CHECK (default_cycle_unit IN ('day', 'week', 'month', 'quarter', 'year'));

ALTER TABLE cars
  ADD COLUMN default_cycle_interval INTEGER NOT NULL DEFAULT 1
  CHECK (default_cycle_interval >= 1);

UPDATE installation
SET
  schema_version = 8,
  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE id = 1 AND schema_version < 8;
