ALTER TABLE cars ADD COLUMN default_anchor_date TEXT;
UPDATE installation SET schema_version = 9, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = 1 AND schema_version < 9;
