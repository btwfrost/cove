-- Optional end time for a server or channel notice choice. NULL means no end.
ALTER TABLE notification_prefs ADD COLUMN IF NOT EXISTS expires_at BIGINT;
