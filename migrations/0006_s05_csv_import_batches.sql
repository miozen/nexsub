-- NexSub S05 Migration 0006: CSV Import Batches (Idempotent Import Audit)
-- Note: Cloudflare D1 executes each migration without explicit BEGIN/COMMIT statements.

CREATE TABLE IF NOT EXISTS import_batches (
  id TEXT PRIMARY KEY,
  import_kind TEXT NOT NULL CHECK (import_kind IN ('subscriptions_csv')),
  idempotency_key TEXT NOT NULL UNIQUE,
  file_name TEXT NOT NULL DEFAULT '',
  row_count INTEGER NOT NULL DEFAULT 0 CHECK (row_count >= 0),
  created_count INTEGER NOT NULL DEFAULT 0 CHECK (created_count >= 0),
  skipped_count INTEGER NOT NULL DEFAULT 0 CHECK (skipped_count >= 0),
  error_count INTEGER NOT NULL DEFAULT 0 CHECK (error_count >= 0),
  status TEXT NOT NULL CHECK (status IN ('committed', 'partial')),
  summary_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

UPDATE installation
SET
  schema_version = 6,
  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE id = 1 AND schema_version < 6;
