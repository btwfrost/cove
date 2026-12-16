import crypto from 'node:crypto';
import { AVATAR_COLORS, all, one, pickColor, run, tx } from './db.mjs';
import {
  DUMMY_HASH,
  createSession,
  createUser,
  destroySession,
  readToken,
  requireAuth,
  setSessionCookie,
  clearSessionCookie,
  userByToken,
  verifyPassword,
} from './auth.mjs';
import { broadcastChannel, broadcastGuild, hasSockets, sendToPeers, sendToUser } from './hub.mjs';
import { notifyUser } from './push.mjs';
import { invalidateGuildCache, leaveGuildRooms } from './rooms.mjs';
import { cachedIceServers } from './rtc.mjs';
import { turnstileEnabled, turnstileSiteKey, verifyTurnstile } from './turnstile.mjs';
import { bump } from './metrics.mjs';
import {
  areFriends,
  friendList,
  friendshipBetween,
  relationFor,
  requestsFor,
} from './friends.mjs';
import {
  dmForUser,
  dmList,
  dmPayload,
  openDm,
  otherMember,
  recentDmMessages,
  shapeDmMessage,
} from './dm.mjs';
import { mediaUrl, publicUser } from './public.mjs';
import { take } from './rate.mjs';
import {
  NAME_POLICY,
  cleanChannelName,
  cleanDisplayName,
  cleanGuildName,
  cleanRoleName,
  cleanUsername,
  cleanVoiceName,
} from './names.mjs';
import {
  BITS,
  CUSTOM_PERMISSIONS,
  ROLE_ADMIN,
  ROLE_MEMBER,
  ROLE_OWNER,
  assignableRole,
  baseBits,
  bitsFromNames,
  channelAccess,
  guildAccess,
  namesFromBits,
  permissionsFor,
  viewableChannelIds,
} from './perms.mjs';
import {
  generateSecret,
  hashRecovery,
  otpauthUrl,
  recoveryCodes,
  takeRecovery,
  verifyTotp,
} from './totp.mjs';

const now = () => Date.now();
const MAX_MESSAGE = 4000;
const MAX_IMAGE = 10 * 1024 * 1024;
const MAX_VIDEO = 8 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// `message` is a picture inside a chat and `video` is a clip in a chat, so
// both are kept instead of being replaced by the next upload.
const IMAGE_KINDS = new Set([
  'avatar',
  'banner',
  'icon',
  // A wide picture behind the app, chosen in Appearance settings.
  'background',
  'message',
  'video',
  // A document or any other file sent in a chat.
  'file',
  // Bot pictures use their own kinds so uploading one does not replace the
  // owner's personal avatar or banner (the route keeps one live image per kind).
  'bot-avatar',
  'bot-banner',
  // A custom emoji a server can use as :name:.
  'emoji',
]);
const CONTACT_TOPICS = new Set(['privacy', 'terms', 'rules', 'security', 'other']);
const MAX_NOTE = 500;
/** The only reasons a report can carry. */
const REPORT_REASONS = new Set([
  'spam',
  'harassment',
  'hate',
  'sexual',
  'violence',
  'scam',
  'other',
]);

function fail(res, status, error) {
  res.status(status).json({ error });
}

/** The real image type from the first bytes, or null. SVG is never accepted. */
function imageMime(buffer) {
  if (buffer.length > 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return 'image/png';
  }
  if (buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  const head = buffer.subarray(0, 6).toString('latin1');
  if (head === 'GIF89a' || head === 'GIF87a') return 'image/gif';
  if (
    buffer.length > 12 &&
    buffer.subarray(0, 4).toString('latin1') === 'RIFF' &&
    buffer.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

/** A message body for the contact form: newlines kept, control bytes gone. */
function contactText(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, 4000);
}

/** The real video type from the first bytes, or null. The name means nothing. */
function videoMime(buffer) {
  if (buffer.length > 12 && buffer.subarray(4, 8).toString('latin1') === 'ftyp') {
    return 'video/mp4';
  }
  if (buffer.length > 4 && buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) {
    return 'video/webm';
  }
  return null;
}

/** The stored type, name and size for a set of uploads, so a row can say what it holds. */
async function mediaTypes(ids) {
  const wanted = [...new Set(ids.filter(Boolean))];
  const map = new Map();
  if (!wanted.length) return map;
  const rows = await all('SELECT id, mime, name, size FROM media WHERE id = ANY($1::text[])', [wanted]);
  for (const row of rows) map.set(row.id, row);
  return map;
}

/** True when the image belongs to this account. */
async function ownsMedia(mediaId, userId) {
  const row = await one('SELECT 1 AS ok FROM media WHERE id = $1 AND owner_id = $2', [mediaId, userId]);
  return Boolean(row);
}

const HEX_COLOR = /^#[0-9a-f]{6}$/i;

/** Role colours fall back to a soft grey, never to an arbitrary string. */
function roleColor(value) {
  return HEX_COLOR.test(String(value ?? '')) ? String(value).toLowerCase() : '#9aa4b2';
}

/** Made roles may only hold the bits meant for them. */
function parsePermissions(value) {
  if (value === undefined || value === null) return { ok: true, names: [] };
  if (!Array.isArray(value)) return { ok: false, bad: 'that value' };
  const names = [...new Set(value.map((entry) => String(entry)))];
  for (const name of names) {
    if (!CUSTOM_PERMISSIONS.includes(name)) return { ok: false, bad: `“${name}”` };
  }
  return { ok: true, names };
}

function shapeRole(row, memberCount) {
  return {
    id: row.id,
    name: row.name,
    color: row.color,
    permissions: namesFromBits(row.permissions),
    position: row.position,
    hoist: Boolean(row.hoist),
    memberCount,
  };
}

function clean(text, max) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function membership(guildId, userId) {
  return one('SELECT role FROM guild_members WHERE guild_id = $1 AND user_id = $2', [
    guildId,
    userId,
  ]);
}

/** Clears the room caches and tells the guild (and the person who left) about it.
 * `roleChangeFor` is true for a role edit that affects everyone, or a user id
 * when only that person's roles changed. Omit it for a join, kick or ban. */
async function afterMembershipChange(guildId, removedUserId, roleChangeFor) {
  if (removedUserId) {
    // A removed person must not get their old made roles back on a later join.
    await run('DELETE FROM guild_member_roles WHERE guild_id = $1 AND user_id = $2', [
      guildId,
      removedUserId,
    ]);
  }
  invalidateGuildCache(removedUserId ?? undefined);
  await broadcastGuild(guildId, {
    type: 'guild:members',
    guildId,
    ...(roleChangeFor ? { roleChange: true } : {}),
    ...(typeof roleChangeFor === 'string' ? { userId: roleChangeFor } : {}),
  });
  if (removedUserId) {
    // A kicked member must leave this server's voice, but a call in another
    // server stays open.
    for (const roomId of await leaveGuildRooms(removedUserId, guildId)) {
      await broadcastChannel(roomId, guildId, {
        type: 'voice:leave',
        channelId: roomId,
        userId: removedUserId,
      });
    }
    sendToUser(removedUserId, { type: 'guild:removed', guildId });
  }
}

function memberPayload(row, roleIds = [], bits = null) {
  const total = bits ?? baseBits(row.role);
  return {
    ...publicUser(row),
    role: row.role,
    roleIds,
    permissions: namesFromBits(total),
    lastSeenAt: row.last_seen ?? null,
    timeoutUntil: Number(row.timeout_until) || null,
  };
}

/** The end of a member's timeout, or 0 when they have none. */
async function memberTimeout(guildId, userId) {
  const row = await one(
    'SELECT until FROM guild_timeouts WHERE guild_id = $1 AND user_id = $2 AND until > $3',
    [guildId, userId, now()],
  );
  return Number(row?.until) || 0;
}

/** Writes one moderation action. A logging failure must not undo the action. */
async function auditLog(guildId, actorId, action, targetId = null, targetName = null, note = null) {
  try {
    await run(
      `INSERT INTO guild_audit
         (id, guild_id, actor_id, action, target_id, target_name, note, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        crypto.randomUUID(),
        guildId,
        actorId,
        action,
        targetId,
        targetName ? String(targetName).slice(0, 80) : null,
        note ? String(note).slice(0, 300) : null,
        now(),
      ],
    );
  } catch {
    /* the action already happened; a missing log row is not worth a 500 */
  }
}

async function channelFor(channelId, userId) {
  const row = await one(
    `SELECT c.* FROM channels c
       JOIN guild_members m ON m.guild_id = c.guild_id
      WHERE c.id = $1 AND m.user_id = $2`,
    [channelId, userId],
  );
  if (!row) return null;
  // A channel can be hidden from a role; a hidden channel answers as missing.
  const access = await channelAccess(row.id, row.guild_id, userId, 'viewChannel');
  return access.ok ? row : null;
}

/** A TOTP code, or a single-use recovery code (which is then removed). */
async function acceptSecondFactor(row, code) {
  if (verifyTotp(row.totp_secret, code)) return true;
  if (!row?.id || !row.recovery_codes) return false;
  // Lock the row while a recovery code is consumed, so two requests racing
  // with the same code cannot both pass it as single-use.
  return tx(async (client) => {
    const current = await client.query(
      'SELECT recovery_codes FROM users WHERE id = $1 FOR UPDATE',
      [row.id],
    );
    const used = takeRecovery(current.rows[0]?.recovery_codes, code);
    if (!used.ok) return false;
    await client.query('UPDATE users SET recovery_codes = $1 WHERE id = $2', [
      used.rest,
      row.id,
    ]);
    return true;
  });
}

async function reactionsFor(messageIds) {
  const map = new Map();
  if (messageIds.length === 0) return map;
  const rows = await all(
    'SELECT message_id, user_id, emoji FROM reactions WHERE message_id = ANY($1::text[])',
    [messageIds],
  );
  for (const row of rows) {
    const list = map.get(row.message_id) ?? [];
    list.push({ emoji: row.emoji, userId: row.user_id });
    map.set(row.message_id, list);
  }
  return map;
}

function shapeMessage(row, reactions, extra = {}) {
  const grouped = {};
  for (const r of reactions ?? []) {
    grouped[r.emoji] = grouped[r.emoji] ? [...grouped[r.emoji], r.userId] : [r.userId];
  }
  return {
    id: row.id,
    channelId: row.channel_id,
    authorId: row.author_id,
    content: row.content,
    createdAt: row.created_at,
    editedAt: row.edited_at ?? null,
    reactions: grouped,
    replyTo: extra.replyTo ?? null,
    replyCount: extra.replyCount ?? 0,
    pinned: Boolean(extra.pinned),
    // Every file on the message, oldest field first. The `media*` fields below
    // stay for an older client and carry the first file.
    attachments:
      Array.isArray(row.media_items) && row.media_items.length
        ? row.media_items
        : row.media_id
          ? [
              {
                url: mediaUrl(row.media_id),
                type: String(row.media_mime ?? '').startsWith('video/')
                  ? 'video'
                  : String(row.media_mime ?? '').startsWith('image/')
                    ? 'image'
                    : 'file',
                name: row.media_name ?? null,
                size: row.media_size ?? null,
              },
            ]
          : [],
    mediaUrl: mediaUrl(row.media_id),
    mediaType: row.media_id
      ? String(row.media_mime ?? '').startsWith('video/')
        ? 'video'
        : String(row.media_mime ?? '').startsWith('image/')
          ? 'image'
          : 'file'
      : null,
    mediaName: row.media_name ?? null,
    mediaSize: row.media_size ?? null,
  };
}

/** The quoted parent and the reply count for a page of messages, in two queries. */
async function replyInfoFor(rows) {
  const parents = new Map();
  const counts = new Map();
  const ids = rows.map((row) => row.id);
  const parentIds = [...new Set(rows.map((row) => row.parent_id).filter(Boolean))];

  // Two independent reads. Running them together saves two round trips on
  // every channel open, which matters when the database is far away. The reply
  // count and the pin flag share one query, so a normal page needs two waits.
  const [found, meta] = await Promise.all([
    parentIds.length
      ? all(
          `SELECT m.id, m.content, u.display_name FROM messages m
             JOIN users u ON u.id = m.author_id
            WHERE m.id = ANY($1::text[])`,
          [parentIds],
        )
      : Promise.resolve([]),
    ids.length
      ? all(
          `SELECT m.id,
                  (SELECT count(*)::int FROM messages r WHERE r.parent_id = m.id) AS replies,
                  (p.message_id IS NOT NULL) AS pinned
             FROM messages m
             LEFT JOIN message_pins p ON p.message_id = m.id
            WHERE m.id = ANY($1::text[])`,
          [ids],
        )
      : Promise.resolve([]),
  ]);

  const pinnedIds = new Set();
  for (const parent of found) {
    parents.set(parent.id, {
      id: parent.id,
      authorName: parent.display_name,
      content: String(parent.content).slice(0, 80),
    });
  }
  for (const entry of meta) {
    counts.set(entry.id, entry.replies);
    if (entry.pinned) pinnedIds.add(entry.id);
  }

  return (row) => ({
    replyTo: row.parent_id ? parents.get(row.parent_id) ?? null : null,
    replyCount: counts.get(row.id) ?? 0,
    pinned: pinnedIds.has(row.id),
  });
}

async function guildPayload(guildId, userId) {
  // The server row and the membership row are the only two reads that must
  // happen before the rest. Everything else can travel together, so a first
  // load waits for three network trips instead of one per table.
  const [guild, mine] = await Promise.all([
    one('SELECT * FROM guilds WHERE id = $1', [guildId]),
    membership(guildId, userId),
  ]);
  if (!guild || !mine) return null;

  const [
    channelRows,
    categoryRows,
    roleRows,
    assignments,
    memberRows,
    invite,
    emojiRows,
    permissions,
  ] = await Promise.all([
      all('SELECT * FROM channels WHERE guild_id = $1 ORDER BY position, created_at', [guildId]),
      all(
        'SELECT * FROM channel_categories WHERE guild_id = $1 ORDER BY position, created_at',
        [guildId],
      ),
      all(
        'SELECT * FROM guild_roles WHERE guild_id = $1 ORDER BY position DESC, created_at',
        [guildId],
      ),
      all('SELECT user_id, role_id FROM guild_member_roles WHERE guild_id = $1', [guildId]),
      all(
        `SELECT u.*, m.role, t.until AS timeout_until
           FROM guild_members m
           JOIN users u ON u.id = m.user_id
           LEFT JOIN guild_timeouts t
             ON t.guild_id = m.guild_id AND t.user_id = m.user_id AND t.until > $2
          WHERE m.guild_id = $1 ORDER BY m.joined_at`,
        [guildId, now()],
      ),
      one('SELECT code FROM invites WHERE guild_id = $1 ORDER BY created_at LIMIT 1', [guildId]),
      all(
        'SELECT id, name, media_id FROM guild_emojis WHERE guild_id = $1 ORDER BY position, name LIMIT 100',
        [guildId],
      ),
      // Load permissions with the other reads. The channel visibility check
      // below reuses this answer instead of asking again.
      permissionsFor(guildId, userId),
    ]);

  const visible = await viewableChannelIds(
    channelRows.map((c) => c.id),
    guildId,
    userId,
    permissions,
  );
  const channels = channelRows
    .filter((c) => visible.has(c.id))
    .map((c) => ({
      id: c.id,
      name: c.name,
      type: c.type,
      topic: c.topic ?? '',
      categoryId: c.category_id ?? null,
    }));
  const categories = categoryRows.map((row) => ({
    id: row.id,
    name: row.name,
    position: row.position,
  }));
  const extraBits = new Map(roleRows.map((role) => [role.id, role.permissions]));
  const rolesByUser = new Map();
  for (const entry of assignments) {
    const list = rolesByUser.get(entry.user_id) ?? [];
    list.push(entry.role_id);
    rolesByUser.set(entry.user_id, list);
  }

  const members = memberRows.map((row) => {
    const roleIds = rolesByUser.get(row.id) ?? [];
    const extra = roleIds.reduce((total, id) => total | (extraBits.get(id) ?? 0), 0);
    return memberPayload(row, roleIds, baseBits(row.role) | extra);
  });

  const baseRole = (id, name, color, position) => ({
    id,
    name,
    color,
    permissions: namesFromBits(baseBits(id)),
    position,
    hoist: false,
    memberCount: members.filter((member) => member.role === id).length,
  });
  const roles = [
    baseRole(ROLE_OWNER, 'Owner', '#ffc978', 300),
    baseRole(ROLE_ADMIN, 'Admin', '#5865f2', 200),
    baseRole(ROLE_MEMBER, 'Member', '#9aa4b2', 100),
    ...roleRows.map((role) => ({
      id: role.id,
      name: role.name,
      color: role.color,
      permissions: namesFromBits(role.permissions),
      position: role.position,
      hoist: Boolean(role.hoist),
      memberCount: assignments.filter((entry) => entry.role_id === role.id).length,
    })),
  ];
  return {
    id: guild.id,
    name: guild.name,
    iconColor: guild.icon_color,
    iconUrl: guild.icon_media_id ? `/api/media/${guild.icon_media_id}` : null,
    ownerId: guild.owner_id,
    role: mine.role,
    channels,
    categories,
    members,
    roles,
    emojis: emojiRows.map((row) => ({
      id: row.id,
      name: row.name,
      url: `/api/media/${row.media_id}`,
    })),
    inviteCode: invite ? invite.code : null,
    welcomeChannelId: guild.welcome_channel_id ?? null,
    welcomeMessage: guild.welcome_message ?? '',
    listed: Boolean(guild.listed),
    directoryBlocked: Boolean(guild.directory_blocked),
    directoryBlurb: guild.directory_blurb ?? '',
    directoryTags: guild.directory_tags ?? [],
    directoryOfficial: Boolean(guild.directory_official),
  };
}

async function newInvite(guildId, userId, options = {}) {
  const code = crypto.randomBytes(8).toString('hex');
  const maxUses = Number.isInteger(options.maxUses) && options.maxUses > 0 ? options.maxUses : null;
  const expiresAt = Number.isFinite(options.expiresAt) ? Number(options.expiresAt) : null;
  await run(
    'INSERT INTO invites (code, guild_id, created_by, created_at, max_uses, expires_at) VALUES ($1, $2, $3, $4, $5, $6)',
    [code, guildId, userId, now(), maxUses, expiresAt],
  );
  void bump('invite');
  return code;
}

/**
 * Says hello when someone joins. The joining person is the author, so the row
 * reads "Name joined the server" with their own face. #welcome is used when it
 * exists; older servers without one get #general or their first text channel.
 * A failure here must never stop the join itself.
 */
async function announceJoin(guildId, userId) {
  try {
    const guild = await one(
      'SELECT welcome_channel_id, welcome_message FROM guilds WHERE id = $1',
      [guildId],
    );
    let channel = guild?.welcome_channel_id
      ? await one(
          "SELECT id FROM channels WHERE id = $1 AND guild_id = $2 AND type = 'text'",
          [guild.welcome_channel_id, guildId],
        )
      : null;
    if (!channel) {
      channel = await one(
        `SELECT id FROM channels
          WHERE guild_id = $1 AND type = 'text'
          ORDER BY (lower(name) = 'welcome') DESC, (lower(name) = 'general') DESC, position ASC
          LIMIT 1`,
        [guildId],
      );
    }
    if (!channel) return;
    const user = await one(
      'SELECT username, display_name, avatar_color FROM users WHERE id = $1',
      [userId],
    );
    if (!user) return;
    const id = crypto.randomUUID();
    const time = now();
    const content = String(guild?.welcome_message ?? '').trim().slice(0, 200) ||
      'joined the server. Say hello!';
    await run(
      'INSERT INTO messages (id, channel_id, author_id, content, created_at) VALUES ($1, $2, $3, $4, $5)',
      [id, channel.id, userId, content, time],
    );
    await broadcastChannel(channel.id, guildId, {
      type: 'message:create',
      message: {
        id,
        channelId: channel.id,
        authorId: userId,
        content,
        createdAt: time,
        editedAt: null,
        reactions: {},
        replyTo: null,
        replyCount: 0,
        pinned: false,
        attachments: [],
        mediaUrl: null,
        mediaType: null,
        mediaName: null,
        mediaSize: null,
      },
      author: {
        id: userId,
        username: user.username,
        displayName: user.display_name,
        avatarColor: user.avatar_color,
      },
    });
  } catch (error) {
    console.error('[join] could not post the welcome message', error?.message ?? error);
  }
}

async function createGuildFor(userId, name, iconColor) {
  const id = crypto.randomUUID();
  const time = now();
  await tx(async (client) => {
    await client.query(
      'INSERT INTO guilds (id, name, icon_color, owner_id, created_at) VALUES ($1, $2, $3, $4, $5)',
      [id, name, iconColor, userId, time],
    );
    await client.query(
      "INSERT INTO guild_members (guild_id, user_id, role, joined_at) VALUES ($1, $2, 'owner', $3)",
      [id, userId, time],
    );
    const welcomeId = crypto.randomUUID();
    await client.query(
      "INSERT INTO channels (id, guild_id, name, type, topic, position, created_at) VALUES ($1, $2, 'welcome', 'text', 'New members appear here. Say hello.', 0, $3)",
      [welcomeId, id, time],
    );
    await client.query('UPDATE guilds SET welcome_channel_id = $1 WHERE id = $2', [welcomeId, id]);
    await client.query(
      "INSERT INTO channels (id, guild_id, name, type, topic, position, created_at) VALUES ($1, $2, 'general', 'text', '', 1, $3)",
      [crypto.randomUUID(), id, time],
    );
    await client.query(
      "INSERT INTO channels (id, guild_id, name, type, topic, position, created_at) VALUES ($1, $2, 'Lounge', 'voice', '', 2, $3)",
      [crypto.randomUUID(), id, time],
    );
    await client.query(
      'INSERT INTO invites (code, guild_id, created_by, created_at) VALUES ($1, $2, $3, $4)',
      [crypto.randomBytes(8).toString('hex'), id, userId, time],
    );
  });
  invalidateGuildCache(userId);
  return id;
}

/* ---------------------------------------------------------------- rate limits */

// Every action limit lives in server/rate.mjs. This wrapper keeps the name and
// shape the routers already use.
function rateLimit(key, max, windowMs) {
  return take(key, max, windowMs);
}

/* ---------------------------------------------------------------------- router */


import { addAccountRoutes } from './routes/account.mjs';
import { addGuildRoutes } from './routes/guilds.mjs';
import { addMessageRoutes } from './routes/messages.mjs';
import { addDmRoutes } from './routes/dms.mjs';
import { addModerationRoutes } from './routes/moderation.mjs';
import { addBotRoutes } from './routes/bots.mjs';
import { addEmailInviteRoutes } from './routes/emailInvites.mjs';
import { addPrivacyRoutes } from './routes/privacy.mjs';
import { addBotDirectoryRoutes } from './routes/botDirectory.mjs';
import { addBillingRoutes } from './routes/billing.mjs';
import { addDiscordImportRoutes } from './routes/discordImport.mjs';
import { addHangoutRoutes } from './routes/hangouts.mjs';
import { addNotificationRoutes } from './routes/notifications.mjs';
import { addInsightsRoutes } from './routes/insights.mjs';

export function createApi(express) {
  const router = express.Router();
  const deps = {
    requireAuth,
    fail,
    rateLimit,
    now,
    imageMime,
    videoMime,
    mediaTypes,
    contactText,
    ownsMedia,
    roleColor,
    parsePermissions,
    shapeRole,
    clean,
    membership,
    afterMembershipChange,
    memberPayload,
    memberTimeout,
    auditLog,
    channelFor,
    channelAccess,
    acceptSecondFactor,
    announceJoin,
    sendToUser,
    reactionsFor,
    shapeMessage,
    replyInfoFor,
    guildPayload,
    newInvite,
    createGuildFor,
    MAX_MESSAGE,
    MAX_IMAGE,
    MAX_VIDEO,
    UUID,
    IMAGE_KINDS,
    CONTACT_TOPICS,
    MAX_NOTE,
    REPORT_REASONS,
  };

  addAccountRoutes(express, router, deps);
  addBillingRoutes(router, deps);
  addDiscordImportRoutes(router, deps);
  addHangoutRoutes(router, deps);
  addNotificationRoutes(router, deps);
  addInsightsRoutes(router, deps);
  addGuildRoutes(router, deps);
  addMessageRoutes(router, deps);
  addDmRoutes(router, deps);
  addModerationRoutes(router, deps);
  // The directory route must answer before /bots/:id, so it is added first.
  addBotDirectoryRoutes(express, router, deps);
  addBotRoutes(express, router, deps);
  addEmailInviteRoutes(express, router, deps);
  addPrivacyRoutes(express, router, deps);

  router.use((_req, res) => fail(res, 404, 'Not found.'));
  return router;
}
