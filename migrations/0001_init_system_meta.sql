-- NexSub S01.1 Migration 0001: Minimal System Metadata & Schema Version Foundation
-- Note: Do NOT add business tables in S01.1; business tables belong to S01.2+.
-- Note: Cloudflare D1 executes each migration without explicit BEGIN/COMMIT statements.

CREATE TABLE IF NOT EXISTS installation (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
  runtime_epoch INTEGER NOT NULL DEFAULT 1 CHECK (runtime_epoch >= 1),
  maintenance_mode INTEGER NOT NULL DEFAULT 0 CHECK (maintenance_mode IN (0, 1)),
  automation_paused INTEGER NOT NULL DEFAULT 0 CHECK (automation_paused IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT INTO installation (
  id,
  schema_version,
  runtime_epoch,
  maintenance_mode,
  automation_paused,
  created_at,
  updated_at
) VALUES (
  1,
  1,
  1,
  0,
  0,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
)
ON CONFLICT(id) DO NOTHING;
