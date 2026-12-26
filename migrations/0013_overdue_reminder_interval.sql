-- NexSub Migration 0013:
-- Add configurable overdue reminder interval days (1-30, default 3) on notification_rules.
-- Note: Cloudflare D1 executes each migration without explicit BEGIN/COMMIT statements.

ALTER TABLE notification_rules
  ADD COLUMN overdue_reminder_interval_days INTEGER NOT NULL DEFAULT 3
  CHECK (overdue_reminder_interval_days BETWEEN 1 AND 30);

UPDATE installation
SET
  schema_version = 13,
  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE id = 1 AND schema_version < 13;
