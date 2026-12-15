import pg from 'pg';
import { directNeonUrl } from './dbUrl.mjs';
import { METRICS_SQL } from './metrics.mjs';

// int8/bigint as a number: timestamps are milliseconds and stay well under 2^53.
pg.types.setTypeParser(20, (value) => (value === null ? null : Number(value)));

const configuredUrl = String(process.env.DATABASE_URL ?? '').trim();

if (!configuredUrl) {
  throw new Error(
    'DATABASE_URL is not set. Copy .env.example to .env and paste the Postgres connection string.',
  );
}

// Neon's pooler keeps an idle backend open after the app has released its
// client. That idle backend wakes the Neon compute and defeats scale-to-zero.
// A small app has few machines, so connect directly by default. Set
// DB_POOLER=1 only when many serverless clients need the pooler.
const connectionString = directNeonUrl(configuredUrl, process.env.DB_POOLER === '1');

// A private CA can be supplied for a self-hosted database. Hosted Postgres and
// other public hosts chain to a normal system root, so the certificate is
// verified by default; turning verification off would let a network attacker
// read or change every message.
const databaseCa = String(process.env.DATABASE_CA_CERT ?? '').replace(/\\n/g, '\n');

export const pool = new pg.Pool({
  connectionString,
  max: Number(process.env.DB_POOL) || 6,
  // Hosted Postgres needs TLS. A local Postgres usually does not.
  ssl: /sslmode=(require|verify-ca|verify-full)|neon\.tech|prisma\.io/.test(connectionString)
    ? { rejectUnauthorized: true, ...(databaseCa ? { ca: databaseCa } : {}) }
    : undefined,
});

pool.on('error', (error) => {
  console.error('[db] idle client error', error.message);
});

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE,
  display_name  TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  avatar_color  TEXT NOT NULL,
  tag           TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'online',
  created_at    BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS guilds (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  icon_color      TEXT NOT NULL,
  owner_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- Days to keep messages, or NULL for ever. Set in server settings.
  retention_days  INTEGER,
  -- Ask admins to turn on two-factor before they act. Set by the owner.
  require_admin_2fa BOOLEAN NOT NULL DEFAULT FALSE,
  created_at      BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS guild_members (
  guild_id  TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  user_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role      TEXT NOT NULL DEFAULT 'member',
  joined_at BIGINT NOT NULL,
  PRIMARY KEY (guild_id, user_id)
);
-- A timeout is a per-server mute. It lives outside the membership row so it
-- survives a leave, kick or rejoin. The old column is kept only for a rolling
-- deploy: new code reads the table, never the column.
ALTER TABLE guild_members ADD COLUMN IF NOT EXISTS timeout_until BIGINT;
CREATE TABLE IF NOT EXISTS guild_timeouts (
  guild_id     TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  until        BIGINT NOT NULL,
  moderator_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at   BIGINT NOT NULL,
  PRIMARY KEY (guild_id, user_id)
);
-- Move an existing timeout once, so a deploy does not lose one already in use.
INSERT INTO guild_timeouts (guild_id, user_id, until, moderator_id, created_at)
SELECT guild_id, user_id, timeout_until, NULL, joined_at FROM guild_members
 WHERE timeout_until IS NOT NULL AND timeout_until > 0
ON CONFLICT (guild_id, user_id) DO NOTHING;
-- The move is done. Clearing the old column stops a later boot from bringing
-- back a timeout that a moderator has already cleared.
UPDATE guild_members SET timeout_until = NULL WHERE timeout_until IS NOT NULL;

-- A ban blocks the invite route, not the whole account. The person can still
-- use other servers and direct messages.
CREATE TABLE IF NOT EXISTS guild_bans (
  guild_id  TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  user_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  banned_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  reason    TEXT,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (guild_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_guild_bans_guild ON guild_bans(guild_id, created_at DESC);

-- Who did what in a server. The target name is copied so the row still reads
-- after the account or message is gone.
CREATE TABLE IF NOT EXISTS guild_audit (
  id          TEXT PRIMARY KEY,
  guild_id    TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  actor_id    TEXT REFERENCES users(id) ON DELETE SET NULL,
  action      TEXT NOT NULL,
  target_id   TEXT,
  target_name TEXT,
  note        TEXT,
  created_at  BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_guild_audit_guild ON guild_audit(guild_id, created_at DESC);

CREATE TABLE IF NOT EXISTS channels (
  id                TEXT PRIMARY KEY,
  guild_id          TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  name              TEXT NOT NULL,
  type              TEXT NOT NULL,
  topic             TEXT,
  position          INTEGER NOT NULL DEFAULT 0,
  -- Seconds between messages, or 0 for off. Set in channel settings.
  slowmode_seconds  INTEGER NOT NULL DEFAULT 0,
  created_at        BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id         TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  author_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content    TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  edited_at  BIGINT,
  media_id   TEXT
);

CREATE TABLE IF NOT EXISTS message_pins (
  message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  pinned_by  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  pinned_at  BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_message_pins_channel ON message_pins(channel_id, pinned_at DESC);

CREATE TABLE IF NOT EXISTS reactions (
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  emoji      TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (message_id, user_id, emoji)
);

CREATE TABLE IF NOT EXISTS reads (
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  channel_id   TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  last_read_at BIGINT NOT NULL,
  PRIMARY KEY (user_id, channel_id)
);

CREATE TABLE IF NOT EXISTS invites (
  code       TEXT PRIMARY KEY,
  guild_id   TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS friendships (
  id           TEXT PRIMARY KEY,
  requester_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  addressee_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status       TEXT NOT NULL DEFAULT 'pending',
  created_at   BIGINT NOT NULL,
  UNIQUE (requester_id, addressee_id)
);

-- One person's block of another. A block is private: the blocked person is
-- not told, and either direction stops DMs, calls and friend requests.
CREATE TABLE IF NOT EXISTS blocks (
  blocker_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (blocker_id, blocked_id),
  CHECK (blocker_id <> blocked_id)
);
CREATE INDEX IF NOT EXISTS idx_blocks_blocked ON blocks(blocked_id);

CREATE TABLE IF NOT EXISTS dms (
  id         TEXT PRIMARY KEY,
  user_a     TEXT REFERENCES users(id) ON DELETE CASCADE,
  user_b     TEXT REFERENCES users(id) ON DELETE CASCADE,
  is_group   BOOLEAN NOT NULL DEFAULT FALSE,
  name       TEXT,
  created_at BIGINT NOT NULL,
  UNIQUE (user_a, user_b)
);

CREATE TABLE IF NOT EXISTS dm_messages (
  id         TEXT PRIMARY KEY,
  dm_id      TEXT NOT NULL REFERENCES dms(id) ON DELETE CASCADE,
  author_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content    TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  edited_at  BIGINT,
  media_id   TEXT
);

CREATE TABLE IF NOT EXISTS dm_reads (
  dm_id        TEXT NOT NULL REFERENCES dms(id) ON DELETE CASCADE,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  last_read_at BIGINT NOT NULL,
  PRIMARY KEY (dm_id, user_id)
);

CREATE TABLE IF NOT EXISTS login_challenges (
  token      TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at BIGINT NOT NULL
);

-- Reports are kept even after the reported account or message is gone, so the
-- ids are plain text: nothing here cascades away with the content.
CREATE TABLE IF NOT EXISTS reports (
  id             TEXT PRIMARY KEY,
  reporter_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_user_id TEXT,
  message_id     TEXT,
  dm_message_id  TEXT,
  dm_id          TEXT,
  dm_name        TEXT,
  guild_id       TEXT,
  reason         TEXT NOT NULL,
  note           TEXT,
  created_at     BIGINT NOT NULL
);

-- Pictures and clips. Without R2 the bytes live here; with R2 the bytes go
-- to the bucket and this row keeps the public address instead.
CREATE TABLE IF NOT EXISTS media (
  id         TEXT PRIMARY KEY,
  owner_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL,
  mime       TEXT NOT NULL,
  bytes      BYTEA,
  url        TEXT,
  size       INTEGER NOT NULL,
  created_at BIGINT NOT NULL
);
-- The original file name for an attachment. Pictures ignore it.
ALTER TABLE media ADD COLUMN IF NOT EXISTS name TEXT;

-- One row per person who joined with a code, so the settings screen can show
-- how many people used each invite.
CREATE TABLE IF NOT EXISTS invite_uses (
  code       TEXT NOT NULL,
  guild_id   TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (code, user_id)
);

-- Private messages to the operator. Only the operator can read them.
CREATE TABLE IF NOT EXISTS contact_messages (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  topic      TEXT NOT NULL,
  message    TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  handled    BOOLEAN NOT NULL DEFAULT false
);

-- Roles a server makes for itself. Permissions is a bitmask, see perms.mjs.
CREATE TABLE IF NOT EXISTS channel_categories (
  id         TEXT PRIMARY KEY,
  guild_id   TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  position   INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS guild_roles (
  id          TEXT PRIMARY KEY,
  guild_id    TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  color       TEXT NOT NULL DEFAULT '#9aa4b2',
  permissions INTEGER NOT NULL DEFAULT 0,
  position    INTEGER NOT NULL DEFAULT 0,
  -- True when this role gets its own group in the member list.
  hoist       BOOLEAN NOT NULL DEFAULT false,
  created_at  BIGINT NOT NULL
);
ALTER TABLE guild_roles ADD COLUMN IF NOT EXISTS hoist BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS guild_member_roles (
  guild_id TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  user_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role_id  TEXT NOT NULL REFERENCES guild_roles(id) ON DELETE CASCADE,
  PRIMARY KEY (guild_id, user_id, role_id)
);

-- Per-channel allow and deny for one role: 'member', 'admin' or a made role.
CREATE TABLE IF NOT EXISTS channel_overrides (
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  role_id    TEXT NOT NULL,
  allow      INTEGER NOT NULL DEFAULT 0,
  deny       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (channel_id, role_id)
);

CREATE INDEX IF NOT EXISTS idx_channel_overrides_channel ON channel_overrides(channel_id);

-- One emoji on one message gives a made role. The role must belong to the same
-- server. A member who removes the reaction loses the role again.
CREATE TABLE IF NOT EXISTS reaction_roles (
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  guild_id   TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  emoji      TEXT NOT NULL,
  role_id    TEXT NOT NULL REFERENCES guild_roles(id) ON DELETE CASCADE,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (message_id, emoji)
);

CREATE INDEX IF NOT EXISTS idx_reaction_roles_guild ON reaction_roles(guild_id);

-- One row per browser or phone that agreed to notices from this site.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint   TEXT NOT NULL UNIQUE,
  p256dh     TEXT NOT NULL,
  auth       TEXT NOT NULL,
  created_at BIGINT NOT NULL
);

-- Profile fields and two-factor state for accounts that already exist.
ALTER TABLE users ADD COLUMN IF NOT EXISTS accent TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS bio TEXT;
-- Discord-style custom status shown under a name. Both empty means not set.
ALTER TABLE users ADD COLUMN IF NOT EXISTS custom_status_text TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS custom_status_emoji TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_secret TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_enabled BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS recovery_codes TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_media_id TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS banner_media_id TEXT;
-- The last background picture uploaded from Appearance settings. It can follow
-- the account to another device and tells the media prune what to keep.
ALTER TABLE users ADD COLUMN IF NOT EXISTS background_media_id TEXT;
-- Paid plans. Stripe is the source of truth; these columns are a local copy
-- so a page load does not call Stripe.
ALTER TABLE users ADD COLUMN IF NOT EXISTS plan TEXT NOT NULL DEFAULT 'free';
-- When this account first copied or shared an invite link. The checklist uses
-- this, not the automatic invite every new server receives.
ALTER TABLE users ADD COLUMN IF NOT EXISTS invite_shared_at BIGINT;
-- Set when the account hides the Get started checklist. It follows the
-- account to every device instead of only the browser that clicked X.
ALTER TABLE users ADD COLUMN IF NOT EXISTS onboarding_dismissed_at BIGINT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS plan_renews_at BIGINT;
-- One renewal reminder per paid period. The two values are claimed together,
-- so only one app machine sends the email.
ALTER TABLE users ADD COLUMN IF NOT EXISTS renewal_reminder_at BIGINT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS renewal_reminder_for BIGINT;
-- The plan terms this account accepted at checkout, and their date. The
-- record makes the no-refund rule checkable later.
ALTER TABLE users ADD COLUMN IF NOT EXISTS plan_terms_accepted_at BIGINT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS plan_terms_version TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS stripe_customer_id TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS stripe_subscription_id TEXT;
CREATE TABLE IF NOT EXISTS stripe_events (
  id         TEXT PRIMARY KEY,
  type       TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS donations (
  session_id   TEXT PRIMARY KEY,
  user_id      TEXT REFERENCES users(id) ON DELETE SET NULL,
  amount_cents INTEGER NOT NULL,
  currency     TEXT NOT NULL DEFAULT 'usd',
  status       TEXT NOT NULL DEFAULT 'paid',
  created_at   BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_donations_created ON donations(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_users_stripe_customer ON users(stripe_customer_id);
ALTER TABLE guilds ADD COLUMN IF NOT EXISTS icon_media_id TEXT;
ALTER TABLE guilds ADD COLUMN IF NOT EXISTS require_admin_2fa BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE dm_messages ADD COLUMN IF NOT EXISTS media_id TEXT;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_id TEXT;
-- Several files in one message. media_id stays as the first file for older
-- clients and for the permission check.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_ids TEXT[];
ALTER TABLE dm_messages ADD COLUMN IF NOT EXISTS media_ids TEXT[];
ALTER TABLE reports ADD COLUMN IF NOT EXISTS handled BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE reports ADD COLUMN IF NOT EXISTS dm_id TEXT;
-- The group name at report time, so a report still has context after a rename or dissolve.
ALTER TABLE reports ADD COLUMN IF NOT EXISTS dm_name TEXT;
ALTER TABLE guilds ADD COLUMN IF NOT EXISTS retention_days INTEGER;
-- A server is private until its owner lists it in the public directory.
ALTER TABLE guilds ADD COLUMN IF NOT EXISTS listed BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE guilds ADD COLUMN IF NOT EXISTS directory_blurb TEXT;
-- The operator can take a server off the public list for good. Its owner
-- cannot list it again until the operator clears this flag.
ALTER TABLE guilds ADD COLUMN IF NOT EXISTS directory_blocked BOOLEAN NOT NULL DEFAULT FALSE;
-- Tags help a person find a server, and an official server is one the operator
-- runs. Featured order is a tie-break above the member count.
ALTER TABLE guilds ADD COLUMN IF NOT EXISTS directory_tags TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE guilds ADD COLUMN IF NOT EXISTS directory_official BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE guilds ADD COLUMN IF NOT EXISTS directory_featured INTEGER NOT NULL DEFAULT 0;
-- Where a join greeting goes and what it says. NULL means the old fallback:
-- #welcome, then #general, then the first text channel.
ALTER TABLE guilds ADD COLUMN IF NOT EXISTS welcome_channel_id TEXT;
ALTER TABLE guilds ADD COLUMN IF NOT EXISTS welcome_message TEXT;
-- A code can have a use limit and an end time. NULL means no limit.
ALTER TABLE invites ADD COLUMN IF NOT EXISTS max_uses INTEGER;
ALTER TABLE invites ADD COLUMN IF NOT EXISTS expires_at BIGINT;
-- A saved server layout. The owner can make a new server from it.
CREATE TABLE IF NOT EXISTS guild_templates (
  id         TEXT PRIMARY KEY,
  owner_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  structure  JSONB NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_guild_templates_owner ON guild_templates(owner_id, created_at DESC);

-- An invitation sent by email. It works once, then it is kept as history.
CREATE TABLE IF NOT EXISTS email_invites (
  id          TEXT PRIMARY KEY,
  guild_id    TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  email       TEXT NOT NULL,
  code        TEXT NOT NULL UNIQUE,
  invited_by  TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at  BIGINT NOT NULL,
  accepted_at BIGINT,
  accepted_by TEXT REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_email_invites_guild ON email_invites(guild_id);
ALTER TABLE channels ADD COLUMN IF NOT EXISTS slowmode_seconds INTEGER NOT NULL DEFAULT 0;
ALTER TABLE channels ADD COLUMN IF NOT EXISTS category_id TEXT;
ALTER TABLE media ADD COLUMN IF NOT EXISTS url TEXT;
ALTER TABLE media ALTER COLUMN bytes DROP NOT NULL;
-- A bot is a user that acts with a token instead of a password, and last seen
-- survives a reload for every account.
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_bot BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_seen BIGINT;
CREATE TABLE IF NOT EXISTS bots (
  user_id      TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  owner_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash   TEXT NOT NULL,
  created_at   BIGINT NOT NULL,
  last_used_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_bots_owner ON bots(owner_id);
-- A bot can ask the operator to appear in the public bot directory.
ALTER TABLE bots ADD COLUMN IF NOT EXISTS listed BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE bots ADD COLUMN IF NOT EXISTS description TEXT;
-- Bot scopes: read and write are separate so a bot can be read-only.
ALTER TABLE bots ADD COLUMN IF NOT EXISTS scopes TEXT NOT NULL DEFAULT 'read,write';
-- Email sign-up. Existing accounts keep a null email and sign in by username.
ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT FALSE;
-- A new address waits here until its code is typed. The old address keeps
-- working for reset codes in the meantime.
ALTER TABLE users ADD COLUMN IF NOT EXISTS pending_email TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users (lower(email)) WHERE email IS NOT NULL;
CREATE TABLE IF NOT EXISTS email_codes (
  user_id    TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  code_hash  TEXT NOT NULL,
  expires_at BIGINT NOT NULL,
  attempts   INT NOT NULL DEFAULT 0,
  sent_at    BIGINT NOT NULL
);
-- Mailjet can deliver a resend before the code sent before it. Keep the last
-- few hashes so the code a person actually reads still works.
ALTER TABLE email_codes ADD COLUMN IF NOT EXISTS extra_hashes TEXT[] NOT NULL DEFAULT '{}';
-- One active password reset per account. The code is hashed like an email code.
CREATE TABLE IF NOT EXISTS password_resets (
  user_id    TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  code_hash  TEXT NOT NULL,
  expires_at BIGINT NOT NULL,
  attempts   INT NOT NULL DEFAULT 0,
  sent_at    BIGINT NOT NULL
);
-- Single-use recovery codes that work without an email address. Only the hash
-- is stored. Making a new set replaces every old code in one transaction.
CREATE TABLE IF NOT EXISTS account_recovery_codes (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash  TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (user_id, code_hash)
);
-- The primary key starts with user_id, so a separate user index is redundant.
-- The last email send is shared by every machine, so a failure on one machine
-- shows on the status page that another machine answers.
CREATE TABLE IF NOT EXISTS mail_health (
  id         SMALLINT PRIMARY KEY CHECK (id = 1),
  last_ok    BOOLEAN NOT NULL,
  last_at    BIGINT NOT NULL,
  last_error TEXT
);
CREATE INDEX IF NOT EXISTS idx_channels_category ON channels(category_id);
CREATE INDEX IF NOT EXISTS idx_categories_guild ON channel_categories(guild_id, position);
ALTER TABLE messages ADD COLUMN IF NOT EXISTS parent_id TEXT REFERENCES messages(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS idx_messages_parent ON messages(parent_id, created_at);

CREATE INDEX IF NOT EXISTS idx_messages_channel ON messages(channel_id, created_at);
CREATE INDEX IF NOT EXISTS idx_members_user ON guild_members(user_id);
CREATE INDEX IF NOT EXISTS idx_channels_guild ON channels(guild_id, position);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_friendships_addressee ON friendships(addressee_id, status);
CREATE INDEX IF NOT EXISTS idx_friendships_requester ON friendships(requester_id, status);
CREATE INDEX IF NOT EXISTS idx_dm_messages_dm ON dm_messages(dm_id, created_at);
CREATE INDEX IF NOT EXISTS idx_dms_users ON dms(user_a, user_b);
CREATE TABLE IF NOT EXISTS hangouts (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  owner_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS hangout_members (
  hangout_id TEXT NOT NULL REFERENCES hangouts(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  joined_at  BIGINT NOT NULL,
  PRIMARY KEY (hangout_id, user_id)
);
CREATE TABLE IF NOT EXISTS hangout_messages (
  id         TEXT PRIMARY KEY,
  hangout_id TEXT NOT NULL REFERENCES hangouts(id) ON DELETE CASCADE,
  author_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content    TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hangout_members_user ON hangout_members(user_id);
CREATE INDEX IF NOT EXISTS idx_hangout_messages_time ON hangout_messages(hangout_id, created_at);
CREATE INDEX IF NOT EXISTS idx_login_challenges_expiry ON login_challenges(expires_at);
CREATE INDEX IF NOT EXISTS idx_reports_created ON reports(created_at);
CREATE INDEX IF NOT EXISTS idx_reports_target ON reports(target_user_id);
CREATE INDEX IF NOT EXISTS idx_reports_reporter ON reports(reporter_id, created_at);
CREATE INDEX IF NOT EXISTS idx_media_owner ON media(owner_id, kind);
CREATE INDEX IF NOT EXISTS idx_invite_uses_code ON invite_uses(code);
CREATE INDEX IF NOT EXISTS idx_contact_created ON contact_messages(created_at);
CREATE INDEX IF NOT EXISTS idx_guild_roles_guild ON guild_roles(guild_id, position);
CREATE INDEX IF NOT EXISTS idx_guilds_listed ON guilds(listed) WHERE listed;
CREATE INDEX IF NOT EXISTS idx_member_roles_user ON guild_member_roles(guild_id, user_id);
CREATE INDEX IF NOT EXISTS idx_messages_author ON messages(author_id, created_at);
CREATE INDEX IF NOT EXISTS idx_dm_messages_author ON dm_messages(author_id, created_at);
CREATE INDEX IF NOT EXISTS idx_media_created ON media(created_at);
CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions(user_id);
CREATE INDEX IF NOT EXISTS idx_users_plan ON users(plan);

-- Message search asks for a part of a word, so it needs a trigram index. The
-- extension is not on every host; if it is missing, search still works and
-- only walks the recent rows.
DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_trgm;
  CREATE INDEX IF NOT EXISTS idx_messages_content_trgm ON messages USING gin (content gin_trgm_ops);
  CREATE INDEX IF NOT EXISTS idx_dm_messages_content_trgm ON dm_messages USING gin (content gin_trgm_ops);
EXCEPTION WHEN others THEN
  RAISE NOTICE 'message search index skipped';
END $$;
${METRICS_SQL}
-- One notification level per server (channel_id = '') and per channel.
CREATE TABLE IF NOT EXISTS notification_prefs (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  guild_id   TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL DEFAULT '',
  level      TEXT NOT NULL,
  PRIMARY KEY (user_id, guild_id, channel_id)
);
-- One row per mention, so the inbox never walks the message text.
CREATE TABLE IF NOT EXISTS mentions (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  guild_id   TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  author_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at BIGINT NOT NULL,
  read_at    BIGINT
);
CREATE INDEX IF NOT EXISTS idx_mentions_user ON mentions(user_id, created_at DESC);
-- One row per direct reply to a person's message. It is separate from a
-- mention, so each list can be read and cleared on its own.
CREATE TABLE IF NOT EXISTS reply_alerts (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  parent_id  TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  guild_id   TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  author_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at BIGINT NOT NULL,
  read_at    BIGINT
);
CREATE INDEX IF NOT EXISTS idx_reply_alerts_user ON reply_alerts(user_id, created_at DESC);
-- A custom emoji a server can use as :name:. The picture is a media row, so
-- the same upload, storage and prune rules apply.
CREATE TABLE IF NOT EXISTS guild_emojis (
  id         TEXT PRIMARY KEY,
  guild_id   TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  media_id   TEXT NOT NULL REFERENCES media(id) ON DELETE CASCADE,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at BIGINT NOT NULL,
  UNIQUE (guild_id, name)
);
CREATE INDEX IF NOT EXISTS idx_guild_emojis_guild ON guild_emojis(guild_id, name);
ALTER TABLE guild_emojis ADD COLUMN IF NOT EXISTS position INTEGER NOT NULL DEFAULT 0;
-- How many messages used this name. The message route adds one per send.
ALTER TABLE guild_emojis ADD COLUMN IF NOT EXISTS uses INTEGER NOT NULL DEFAULT 0;
-- A message one person kept for later. It is private and follows the message:
-- a deleted message leaves the saved list too.
CREATE TABLE IF NOT EXISTS saved_messages (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  saved_at   BIGINT NOT NULL,
  PRIMARY KEY (user_id, message_id)
);
CREATE INDEX IF NOT EXISTS idx_saved_messages_user ON saved_messages(user_id, saved_at DESC);
-- A saved direct message. It lives beside the channel list because a DM has no
-- channel or server to join.
CREATE TABLE IF NOT EXISTS saved_dm_messages (
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dm_message_id TEXT NOT NULL REFERENCES dm_messages(id) ON DELETE CASCADE,
  saved_at      BIGINT NOT NULL,
  PRIMARY KEY (user_id, dm_message_id)
);
CREATE INDEX IF NOT EXISTS idx_saved_dm_user ON saved_dm_messages(user_id, saved_at DESC);
-- A poll is a message with a question and 2 to 10 answers. One vote per
-- person; changing an answer replaces the old row.
CREATE TABLE IF NOT EXISTS polls (
  message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  question   TEXT NOT NULL,
  options    JSONB NOT NULL,
  expires_at BIGINT,
  created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS poll_votes (
  message_id   TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  option_index INTEGER NOT NULL,
  created_at   BIGINT NOT NULL,
  PRIMARY KEY (message_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_poll_votes_message ON poll_votes(message_id);
-- Group direct messages share the dms table. user_a and user_b stay for one
-- to one threads; groups are described by dm_members instead.
ALTER TABLE dms ALTER COLUMN user_a DROP NOT NULL;
ALTER TABLE dms ALTER COLUMN user_b DROP NOT NULL;
ALTER TABLE dms ADD COLUMN IF NOT EXISTS is_group BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE dms ADD COLUMN IF NOT EXISTS name TEXT;
CREATE TABLE IF NOT EXISTS dm_members (
  dm_id     TEXT NOT NULL REFERENCES dms(id) ON DELETE CASCADE,
  user_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  joined_at BIGINT NOT NULL,
  PRIMARY KEY (dm_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_dm_members_user ON dm_members(user_id);
INSERT INTO dm_members (dm_id, user_id, joined_at)
SELECT id, user_a, created_at FROM dms WHERE user_a IS NOT NULL
ON CONFLICT DO NOTHING;
INSERT INTO dm_members (dm_id, user_id, joined_at)
SELECT id, user_b, created_at FROM dms WHERE user_b IS NOT NULL
ON CONFLICT DO NOTHING;
-- Per-group notice choices: all, mentions, or none, plus a sound switch.
CREATE TABLE IF NOT EXISTS dm_notify_prefs (
  dm_id  TEXT NOT NULL REFERENCES dms(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  level  TEXT NOT NULL DEFAULT 'all',
  sound  BOOLEAN NOT NULL DEFAULT TRUE,
  PRIMARY KEY (dm_id, user_id)
);
-- A pending invitation to a group. Accepting adds the person; declining deletes it.
CREATE TABLE IF NOT EXISTS dm_group_invites (
  id         TEXT PRIMARY KEY,
  dm_id      TEXT NOT NULL REFERENCES dms(id) ON DELETE CASCADE,
  inviter_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  invitee_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dm_invites_invitee ON dm_group_invites(invitee_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_dm_invites_pair ON dm_group_invites(dm_id, invitee_id);
-- One shareable link per group. A new link replaces the code; revoke sets revoked_at.
CREATE TABLE IF NOT EXISTS dm_invite_links (
  dm_id      TEXT PRIMARY KEY REFERENCES dms(id) ON DELETE CASCADE,
  code       TEXT NOT NULL UNIQUE,
  created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at BIGINT NOT NULL,
  revoked_at BIGINT
);
-- Missed group or direct call notices, kept until the person dismisses them.
CREATE TABLE IF NOT EXISTS dm_missed_calls (
  id         TEXT PRIMARY KEY,
  dm_id      TEXT NOT NULL REFERENCES dms(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  caller_id  TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dm_missed_user ON dm_missed_calls(dm_id, user_id, created_at DESC);
-- Report context and the operator's private follow-up note.
ALTER TABLE reports ADD COLUMN IF NOT EXISTS context TEXT;
ALTER TABLE reports ADD COLUMN IF NOT EXISTS operator_note TEXT;
-- Device label and last activity for the signed-in devices list.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS device TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS last_seen_at BIGINT NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS login_events (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device     TEXT NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_login_events_user ON login_events(user_id, created_at DESC);
-- Unsent message text kept per person and per conversation or channel.
CREATE TABLE IF NOT EXISTS message_drafts (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope      TEXT NOT NULL,
  content    TEXT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (user_id, scope)
);
-- Messages the server sends later. Only text is scheduled.
CREATE TABLE IF NOT EXISTS scheduled_messages (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope      TEXT NOT NULL,
  target_id  TEXT NOT NULL,
  content    TEXT NOT NULL,
  send_at    BIGINT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_scheduled_due ON scheduled_messages(send_at);
CREATE INDEX IF NOT EXISTS idx_scheduled_user ON scheduled_messages(user_id, send_at);
-- Appearance and server rail folders travel with the account across devices.
ALTER TABLE users ADD COLUMN IF NOT EXISTS appearance TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS server_layout TEXT;
`;

/** Creates the tables. Safe to run on every boot. */
export async function initDb() {
  await pool.query(SCHEMA_SQL);
}

/** Every row of a query. */
export async function all(text, params = []) {
  const result = await pool.query(text, params);
  return result.rows;
}

/** The first row, or null. */
export async function one(text, params = []) {
  const result = await pool.query(text, params);
  return result.rows[0] ?? null;
}

/** Runs a statement and returns the affected row count. */
export async function run(text, params = []) {
  const result = await pool.query(text, params);
  return result.rowCount ?? 0;
}

/** One transaction on one connection. */
export async function tx(work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await work(client);
    await client.query('COMMIT');
    return out;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function closeDb() {
  await pool.end();
}

export const AVATAR_COLORS = [
  '#5865f2',
  '#7c9cff',
  '#f7a3ff',
  '#ffb86b',
  '#ff7a8a',
  '#9fe870',
  '#8cd9ff',
  '#c6a4ff',
  '#8fc8ff',
  '#62ffd0',
  '#ffb27d',
  '#38d9ff',
  '#ff9a5c',
  '#8ee06a',
  '#ff77d1',
  '#cbd5e1',
  '#9ed8ff',
];

export function pickColor(seed) {
  let sum = 0;
  for (const ch of seed) sum += ch.charCodeAt(0);
  return AVATAR_COLORS[sum % AVATAR_COLORS.length];
}
