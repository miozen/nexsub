-- NexSub R2 Migration 0012:
-- 1) REV-001: persist restore validation state & content digest on backup_records for pre-restore checkpoint gating
-- 2) REV-006: explicitly mark generated composite QR assets so they are excluded from normal source pickers
-- 3) REV-005: lightweight index on account_ledger(source_type, source_id, kind) for fee lookups
-- Note: Cloudflare D1 executes each migration without explicit BEGIN/COMMIT statements.

ALTER TABLE backup_records
  ADD COLUMN restore_validated INTEGER NOT NULL DEFAULT 0 CHECK (restore_validated IN (0, 1));

ALTER TABLE backup_records
  ADD COLUMN content_sha256 TEXT NOT NULL DEFAULT '';

ALTER TABLE backup_records
  ADD COLUMN validation_error TEXT NOT NULL DEFAULT '';

ALTER TABLE qr_assets
  ADD COLUMN is_generated INTEGER NOT NULL DEFAULT 0 CHECK (is_generated IN (0, 1));

UPDATE qr_assets
SET is_generated = 1
WHERE id IN (
  SELECT combined_qr_asset_id
  FROM car_notification_configs
  WHERE combined_qr_asset_id IS NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_account_ledger_source_kind
  ON account_ledger (source_type, source_id, kind);

UPDATE installation
SET
  schema_version = 12,
  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE id = 1 AND schema_version < 12;
