-- Webhooks, message embeds and the welcome screen.

CREATE TABLE IF NOT EXISTS webhooks (
  id          TEXT PRIMARY KEY,
  guild_id    TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  channel_id  TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  token_hash  TEXT NOT NULL,
  created_by  TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at  BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS webhooks_guild ON webhooks (guild_id, created_at);

ALTER TABLE messages ADD COLUMN IF NOT EXISTS embeds JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS webhook_name TEXT;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS webhook_avatar_url TEXT;

ALTER TABLE guilds ADD COLUMN IF NOT EXISTS welcome_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE guilds ADD COLUMN IF NOT EXISTS welcome_description TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS guild_welcome_channels (
  guild_id    TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  channel_id  TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  description TEXT NOT NULL DEFAULT '',
  position    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (guild_id, channel_id)
);

CREATE INDEX IF NOT EXISTS guild_welcome_channels_guild
  ON guild_welcome_channels (guild_id, position);
