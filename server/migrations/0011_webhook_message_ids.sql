-- Link webhook messages to their webhook so the webhook URL can edit or delete them.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS webhook_id TEXT REFERENCES webhooks(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS messages_webhook ON messages (webhook_id) WHERE webhook_id IS NOT NULL;
