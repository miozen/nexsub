-- NexSub S08 Migration 0010: Optional encrypted Telegram Bot Token & Webhook Secret storage (D289).
-- Explicitly excluded from portable .nxbk business backups (D205).

CREATE TABLE IF NOT EXISTS telegram_bot_secrets (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  bot_token_enc TEXT,
  bot_token_hint TEXT,
  webhook_secret_enc TEXT,
  updated_at TEXT NOT NULL
);

INSERT INTO telegram_bot_secrets (id, updated_at)
VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
ON CONFLICT(id) DO NOTHING;

UPDATE installation
SET schema_version = 10,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE id = 1 AND schema_version < 10;
