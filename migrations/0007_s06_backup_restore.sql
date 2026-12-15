-- NexSub S06 Migration 0007: Encrypted Backup Records, Restore State Machine & Optional Backup Schedule
-- Note: Cloudflare D1 executes each migration without explicit BEGIN/COMMIT statements.

ALTER TABLE installation
  ADD COLUMN restore_state TEXT NOT NULL DEFAULT 'normal'
  CHECK (restore_state IN ('normal', 'restoring', 'failed'));

CREATE TABLE IF NOT EXISTS backup_records (
  id TEXT PRIMARY KEY,
  backup_kind TEXT NOT NULL CHECK (backup_kind IN ('manual_download', 'auto_telegram_dm', 'pre_restore_checkpoint')),
  format_version INTEGER NOT NULL DEFAULT 1,
  schema_version INTEGER NOT NULL,
  runtime_epoch INTEGER NOT NULL,
  snapshot_at TEXT NOT NULL,
  manifest_sha256 TEXT NOT NULL,
  byte_size INTEGER NOT NULL DEFAULT 0 CHECK (byte_size >= 0),
  record_counts_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL CHECK (status IN ('succeeded', 'failed')),
  delivery_status TEXT NOT NULL CHECK (delivery_status IN ('downloaded', 'sent', 'failed', 'local_only')),
  error_message TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_backup_records_created
  ON backup_records (created_at DESC);

CREATE TABLE IF NOT EXISTS restore_jobs (
  id TEXT PRIMARY KEY,
  source_manifest_sha256 TEXT NOT NULL,
  source_schema_version INTEGER NOT NULL,
  source_snapshot_at TEXT NOT NULL,
  pre_restore_checkpoint_id TEXT,
  previous_epoch INTEGER NOT NULL,
  new_epoch INTEGER,
  status TEXT NOT NULL CHECK (status IN ('previewed', 'applying', 'completed', 'failed', 'rolled_back')),
  summary_json TEXT NOT NULL DEFAULT '{}',
  error_message TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS backup_schedule_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  auto_backup_enabled INTEGER NOT NULL DEFAULT 0 CHECK (auto_backup_enabled IN (0, 1)),
  frequency TEXT NOT NULL DEFAULT 'weekly' CHECK (frequency IN ('weekly', 'daily')),
  last_sent_at TEXT,
  last_status TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at TEXT NOT NULL
);

INSERT INTO backup_schedule_config (id, auto_backup_enabled, frequency, updated_at)
VALUES (1, 0, 'weekly', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
ON CONFLICT(id) DO NOTHING;

UPDATE installation
SET
  schema_version = 7,
  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE id = 1 AND schema_version < 7;
