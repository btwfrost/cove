-- Modals, OAuth2 bot install and gateway intents.

ALTER TABLE bot_interactions ADD COLUMN IF NOT EXISTS parent_id TEXT REFERENCES bot_interactions(id) ON DELETE SET NULL;
ALTER TABLE bot_interactions ADD COLUMN IF NOT EXISTS modal JSONB;
ALTER TABLE bot_interactions ADD COLUMN IF NOT EXISTS modal_submitted_at BIGINT;

ALTER TABLE bots ADD COLUMN IF NOT EXISTS intents INTEGER NOT NULL DEFAULT 3;
ALTER TABLE bots ADD COLUMN IF NOT EXISTS client_secret_hash TEXT;
ALTER TABLE bots ADD COLUMN IF NOT EXISTS redirect_uris JSONB NOT NULL DEFAULT '[]';

CREATE TABLE IF NOT EXISTS bot_oauth_codes (
  code_hash    TEXT PRIMARY KEY,
  bot_id       TEXT NOT NULL REFERENCES bots(user_id) ON DELETE CASCADE,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  guild_id     TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  redirect_uri TEXT NOT NULL,
  scopes       TEXT NOT NULL DEFAULT 'bot',
  created_at   BIGINT NOT NULL,
  expires_at   BIGINT NOT NULL,
  used_at      BIGINT
);

CREATE INDEX IF NOT EXISTS bot_oauth_codes_bot
  ON bot_oauth_codes (bot_id, expires_at);

CREATE TABLE IF NOT EXISTS bot_oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  bot_id     TEXT NOT NULL REFERENCES bots(user_id) ON DELETE CASCADE,
  scopes     TEXT NOT NULL DEFAULT 'read,write',
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS bot_oauth_tokens_bot
  ON bot_oauth_tokens (bot_id, expires_at);
