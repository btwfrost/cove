ALTER TABLE messages ADD COLUMN IF NOT EXISTS components JSONB NOT NULL DEFAULT '[]';
ALTER TABLE bot_commands ADD COLUMN IF NOT EXISTS options JSONB NOT NULL DEFAULT '[]';
ALTER TABLE bot_interactions ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'command';
ALTER TABLE bot_interactions ADD COLUMN IF NOT EXISTS custom_id TEXT;
ALTER TABLE bot_interactions ADD COLUMN IF NOT EXISTS values JSONB NOT NULL DEFAULT '[]';
ALTER TABLE bot_interactions ADD COLUMN IF NOT EXISTS message_id TEXT REFERENCES messages(id) ON DELETE SET NULL;
ALTER TABLE bot_interactions ADD COLUMN IF NOT EXISTS autocomplete JSONB;
ALTER TABLE bot_interactions ALTER COLUMN command_name DROP NOT NULL;

CREATE TABLE IF NOT EXISTS bot_gateway_sessions (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(user_id) ON DELETE CASCADE,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS bot_gateway_sessions_bot ON bot_gateway_sessions (bot_id, expires_at);

CREATE TABLE IF NOT EXISTS bot_gateway_events (
  seq BIGSERIAL PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(user_id) ON DELETE CASCADE,
  dedupe_key TEXT,
  frame JSONB NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS bot_gateway_events_dedupe
  ON bot_gateway_events (bot_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS bot_gateway_events_bot_seq
  ON bot_gateway_events (bot_id, seq);
