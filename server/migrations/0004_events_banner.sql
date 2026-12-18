-- Server banners, scheduled server events and event RSVPs.

ALTER TABLE guilds ADD COLUMN IF NOT EXISTS banner_media_id TEXT;

CREATE TABLE IF NOT EXISTS guild_events (
  id          TEXT PRIMARY KEY,
  guild_id    TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  channel_id  TEXT REFERENCES channels(id) ON DELETE SET NULL,
  created_by  TEXT REFERENCES users(id) ON DELETE SET NULL,
  title       TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  location    TEXT NOT NULL DEFAULT '',
  starts_at   BIGINT NOT NULL,
  ends_at     BIGINT NOT NULL,
  created_at  BIGINT NOT NULL,
  updated_at  BIGINT NOT NULL,
  CHECK (ends_at > starts_at)
);
CREATE INDEX IF NOT EXISTS idx_guild_events_guild_start ON guild_events(guild_id, starts_at);

CREATE TABLE IF NOT EXISTS guild_event_rsvps (
  event_id   TEXT NOT NULL REFERENCES guild_events(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status     TEXT NOT NULL CHECK (status IN ('interested', 'going')),
  created_at BIGINT NOT NULL,
  PRIMARY KEY (event_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_guild_event_rsvps_event ON guild_event_rsvps(event_id, status);
