-- Server stickers, soundboard sounds and sticker messages.

CREATE TABLE IF NOT EXISTS guild_stickers (
  id          TEXT PRIMARY KEY,
  guild_id    TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  media_id    TEXT NOT NULL REFERENCES media(id) ON DELETE CASCADE,
  created_by  TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at  BIGINT NOT NULL,
  position    INTEGER NOT NULL DEFAULT 0,
  uses        INTEGER NOT NULL DEFAULT 0,
  UNIQUE (guild_id, name)
);
CREATE INDEX IF NOT EXISTS idx_guild_stickers_guild ON guild_stickers(guild_id, position);

CREATE TABLE IF NOT EXISTS guild_sounds (
  id         TEXT PRIMARY KEY,
  guild_id   TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  media_id   TEXT NOT NULL REFERENCES media(id) ON DELETE CASCADE,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at BIGINT NOT NULL,
  position   INTEGER NOT NULL DEFAULT 0,
  uses       INTEGER NOT NULL DEFAULT 0,
  UNIQUE (guild_id, name)
);
CREATE INDEX IF NOT EXISTS idx_guild_sounds_guild ON guild_sounds(guild_id, position);

-- A message that is one server sticker. The picture is also kept in media_id,
-- so the sticker stays visible if the server later removes it.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS sticker_id TEXT REFERENCES guild_stickers(id) ON DELETE SET NULL;
