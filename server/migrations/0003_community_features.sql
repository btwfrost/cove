-- Message requests, server nicknames, forums, AutoMod and link previews.

-- A direct conversation created by a non-friend starts as a request. The
-- recipient accepts or declines before it becomes a normal conversation.
ALTER TABLE dms ADD COLUMN IF NOT EXISTS request_state TEXT NOT NULL DEFAULT 'accepted';
ALTER TABLE dms ADD COLUMN IF NOT EXISTS requested_by TEXT REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE dms ADD COLUMN IF NOT EXISTS requested_at BIGINT;

-- A declined request blocks that one direction until the two people become
-- friends or the declined person starts the conversation themselves.
CREATE TABLE IF NOT EXISTS dm_request_denials (
  requester_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recipient_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (requester_id, recipient_id),
  CHECK (requester_id <> recipient_id)
);

-- A name chosen for one server. Empty means the account display name.
ALTER TABLE guild_members ADD COLUMN IF NOT EXISTS nickname TEXT;

-- Forum channels keep their heading and tag list. A post is a root message in
-- that channel; its replies use the existing parent_id column.
ALTER TABLE channels ADD COLUMN IF NOT EXISTS forum_tags TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE messages ADD COLUMN IF NOT EXISTS forum_title TEXT;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS forum_tags TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE messages ADD COLUMN IF NOT EXISTS forum_locked BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS forum_pinned_at BIGINT;

-- Rules checked before a channel or forum message is stored.
CREATE TABLE IF NOT EXISTS guild_automod_rules (
  id              TEXT PRIMARY KEY,
  guild_id        TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  name            TEXT NOT NULL,
  kind            TEXT NOT NULL,
  words           TEXT NOT NULL DEFAULT '',
  threshold       INTEGER NOT NULL DEFAULT 5,
  action          TEXT NOT NULL,
  timeout_minutes INTEGER,
  enabled         BOOLEAN NOT NULL DEFAULT TRUE,
  created_by      TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at      BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_automod_guild ON guild_automod_rules(guild_id, created_at);

-- A safe link preview cache. The raw URL is kept only as a hash, so a signed
-- address with a token is not copied into the table.
CREATE TABLE IF NOT EXISTS link_previews (
  url_hash    TEXT PRIMARY KEY,
  title       TEXT,
  description TEXT,
  site_name   TEXT,
  image_url   TEXT,
  ok          BOOLEAN NOT NULL DEFAULT FALSE,
  fetched_at  BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_link_previews_fetched ON link_previews(fetched_at);
