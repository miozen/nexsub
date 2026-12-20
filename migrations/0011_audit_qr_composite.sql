-- Keep selected source QR resources and the optional browser-combined image separately.
ALTER TABLE car_notification_configs ADD COLUMN combined_qr_asset_id TEXT;
UPDATE preferences SET base_currency = 'CNY' WHERE id = 1 AND base_currency <> 'CNY';
CREATE INDEX IF NOT EXISTS idx_bills_history_status ON bills(status, service_start_date, created_at);
UPDATE installation SET schema_version = 11, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = 1 AND schema_version < 11;
