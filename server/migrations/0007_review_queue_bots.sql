-- Membership review queue and the first part of the bot platform:
-- gateway slash commands and their interaction callbacks.

ALTER TABLE guilds ADD COLUMN IF NOT EXISTS screening_review BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE guild_members ADD COLUMN IF NOT EXISTS pending_review BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS guild_review_requests (
  id          TEXT PRIMARY KEY,
  guild_id    TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status      TEXT NOT NULL DEFAULT 'pending',
  created_at  BIGINT NOT NULL,
  decided_at  BIGINT,
  decided_by  TEXT REFERENCES users(id) ON DELETE SET NULL,
  UNIQUE (guild_id, user_id)
);

CREATE INDEX IF NOT EXISTS guild_review_requests_guild_status
  ON guild_review_requests (guild_id, status, created_at);

CREATE TABLE IF NOT EXISTS bot_commands (
  id          TEXT PRIMARY KEY,
  bot_id      TEXT NOT NULL REFERENCES bots(user_id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_at  BIGINT NOT NULL,
  UNIQUE (bot_id, name)
);

CREATE INDEX IF NOT EXISTS bot_commands_bot ON bot_commands (bot_id);

CREATE TABLE IF NOT EXISTS bot_interactions (
  id            TEXT PRIMARY KEY,
  bot_id        TEXT NOT NULL REFERENCES bots(user_id) ON DELETE CASCADE,
  command_name  TEXT NOT NULL,
  guild_id      TEXT REFERENCES guilds(id) ON DELETE CASCADE,
  channel_id    TEXT REFERENCES channels(id) ON DELETE CASCADE,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  options       TEXT NOT NULL DEFAULT '',
  response      TEXT,
  created_at    BIGINT NOT NULL,
  responded_at  BIGINT
);

CREATE INDEX IF NOT EXISTS bot_interactions_bot
  ON bot_interactions (bot_id, created_at);
