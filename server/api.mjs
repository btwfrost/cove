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
import { broadcastGuild, hasSockets, sendToPeers, sendToUser } from './hub.mjs';
import { notifyUser } from './push.mjs';
import { invalidateGuildCache } from './rooms.mjs';
import { cachedIceServers } from './rtc.mjs';
import { turnstileEnabled, turnstileSiteKey, verifyTurnstile } from './turnstile.mjs';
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
  guildAccess,
  namesFromBits,
  permissionsFor,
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
const MAX_IMAGE = 2 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IMAGE_KINDS = new Set(['avatar', 'banner', 'icon']);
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

/** Clears the room caches and tells the guild (and the person who left) about it. */
async function afterMembershipChange(guildId, removedUserId) {
  invalidateGuildCache(removedUserId ?? undefined);
  await broadcastGuild(guildId, { type: 'guild:members', guildId });
  if (removedUserId) sendToUser(removedUserId, { type: 'guild:removed', guildId });
}

function memberPayload(row, roleIds = [], bits = null) {
  const total = bits ?? baseBits(row.role);
  return {
    ...publicUser(row),
    role: row.role,
    roleIds,
    permissions: namesFromBits(total),
  };
}

function channelFor(channelId, userId) {
  return one(
    `SELECT c.* FROM channels c
       JOIN guild_members m ON m.guild_id = c.guild_id
      WHERE c.id = $1 AND m.user_id = $2`,
    [channelId, userId],
  );
}

/** A TOTP code, or a single-use recovery code (which is then removed). */
async function acceptSecondFactor(row, code) {
  if (verifyTotp(row.totp_secret, code)) return true;
  const used = takeRecovery(row.recovery_codes, code);
  if (!used.ok) return false;
  await run('UPDATE users SET recovery_codes = $1 WHERE id = $2', [used.rest, row.id]);
  return true;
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
  };
}

/** The quoted parent and the reply count for a page of messages, in two queries. */
async function replyInfoFor(rows) {
  const parents = new Map();
  const counts = new Map();
  const ids = rows.map((row) => row.id);
  const parentIds = [...new Set(rows.map((row) => row.parent_id).filter(Boolean))];

  if (parentIds.length) {
    const found = await all(
      `SELECT m.id, m.content, u.display_name FROM messages m
         JOIN users u ON u.id = m.author_id
        WHERE m.id = ANY($1::text[])`,
      [parentIds],
    );
    for (const parent of found) {
      parents.set(parent.id, {
        id: parent.id,
        authorName: parent.display_name,
        content: String(parent.content).slice(0, 80),
      });
    }
  }

  if (ids.length) {
    const grouped = await all(
      'SELECT parent_id, COUNT(*)::int AS n FROM messages WHERE parent_id = ANY($1::text[]) GROUP BY parent_id',
      [ids],
    );
    for (const entry of grouped) counts.set(entry.parent_id, entry.n);
  }

  return (row) => ({
    replyTo: row.parent_id ? parents.get(row.parent_id) ?? null : null,
    replyCount: counts.get(row.id) ?? 0,
  });
}

async function guildPayload(guildId, userId) {
  const guild = await one('SELECT * FROM guilds WHERE id = $1', [guildId]);
  if (!guild) return null;
  const mine = await membership(guildId, userId);
  if (!mine) return null;
  const channels = (
    await all('SELECT * FROM channels WHERE guild_id = $1 ORDER BY position, created_at', [guildId])
  ).map((c) => ({ id: c.id, name: c.name, type: c.type, topic: c.topic ?? '' }));
  const roleRows = await all(
    'SELECT * FROM guild_roles WHERE guild_id = $1 ORDER BY position DESC, created_at',
    [guildId],
  );
  const assignments = await all(
    'SELECT user_id, role_id FROM guild_member_roles WHERE guild_id = $1',
    [guildId],
  );
  const extraBits = new Map(roleRows.map((role) => [role.id, role.permissions]));
  const rolesByUser = new Map();
  for (const entry of assignments) {
    const list = rolesByUser.get(entry.user_id) ?? [];
    list.push(entry.role_id);
    rolesByUser.set(entry.user_id, list);
  }

  const members = (
    await all(
      `SELECT u.*, m.role FROM guild_members m JOIN users u ON u.id = m.user_id
        WHERE m.guild_id = $1 ORDER BY m.joined_at`,
      [guildId],
    )
  ).map((row) => {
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
    memberCount: members.filter((member) => member.role === id).length,
  });
  const roles = [
    baseRole(ROLE_OWNER, 'Owner', '#ffc978', 300),
    baseRole(ROLE_ADMIN, 'Admin', '#7ff0d4', 200),
    baseRole(ROLE_MEMBER, 'Member', '#9aa4b2', 100),
    ...roleRows.map((role) => ({
      id: role.id,
      name: role.name,
      color: role.color,
      permissions: namesFromBits(role.permissions),
      position: role.position,
      memberCount: assignments.filter((entry) => entry.role_id === role.id).length,
    })),
  ];
  const invite = await one(
    'SELECT code FROM invites WHERE guild_id = $1 ORDER BY created_at LIMIT 1',
    [guildId],
  );
  return {
    id: guild.id,
    name: guild.name,
    iconColor: guild.icon_color,
    iconUrl: guild.icon_media_id ? `/api/media/${guild.icon_media_id}` : null,
    ownerId: guild.owner_id,
    role: mine.role,
    channels,
    members,
    roles,
    inviteCode: invite ? invite.code : null,
  };
}

async function newInvite(guildId, userId) {
  const code = crypto.randomBytes(4).toString('hex');
  await run('INSERT INTO invites (code, guild_id, created_by, created_at) VALUES ($1, $2, $3, $4)', [
    code,
    guildId,
    userId,
    now(),
  ]);
  return code;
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
    await client.query(
      "INSERT INTO channels (id, guild_id, name, type, topic, position, created_at) VALUES ($1, $2, 'general', 'text', '', 0, $3)",
      [crypto.randomUUID(), id, time],
    );
    await client.query(
      "INSERT INTO channels (id, guild_id, name, type, topic, position, created_at) VALUES ($1, $2, 'Lounge', 'voice', '', 1, $3)",
      [crypto.randomUUID(), id, time],
    );
    await client.query(
      'INSERT INTO invites (code, guild_id, created_by, created_at) VALUES ($1, $2, $3, $4)',
      [crypto.randomBytes(4).toString('hex'), id, userId, time],
    );
  });
  invalidateGuildCache(userId);
  return id;
}

/* ---------------------------------------------------------------- rate limits */

const buckets = new Map();

function rateLimit(key, max, windowMs) {
  const time = now();
  const entry = buckets.get(key);
  if (!entry || time > entry.reset) {
    buckets.set(key, { count: 1, reset: time + windowMs });
    return true;
  }
  entry.count += 1;
  return entry.count <= max;
}

setInterval(() => {
  const time = now();
  for (const [key, entry] of buckets) if (time > entry.reset) buckets.delete(key);
}, 60_000).unref();

/* ---------------------------------------------------------------------- router */

export function createApi(express) {
  const router = express.Router();

  router.get('/health', (_req, res) => res.json({ ok: true, at: now() }));

  /* ------------------------------------------------------------------ auth */

  router.post('/auth/register', async (req, res) => {
    const ip = req.clientIp ?? 'unknown';
    if (!rateLimit(`reg:${ip}`, 10, 60 * 60_000))
      return fail(res, 429, 'Too many accounts from here. Try later.');
    if (process.env.ALLOW_SIGNUP === 'false')
      return fail(res, 403, 'Sign-ups are closed on this Cove.');

    const bot = await verifyTurnstile(String(req.body?.turnstileToken ?? ''), ip);
    if (!bot.ok) return fail(res, 400, 'Please finish the bot check and try again.');

    const checkedUsername = cleanUsername(req.body?.username);
    if (!checkedUsername.ok) return fail(res, 400, checkedUsername.error);
    const username = checkedUsername.value;
    const wanted = String(req.body?.displayName ?? '').trim();
    const checkedDisplay = wanted ? cleanDisplayName(wanted) : { ok: true, value: username };
    if (!checkedDisplay.ok) return fail(res, 400, checkedDisplay.error);
    const displayName = checkedDisplay.value;
    const password = String(req.body?.password ?? '');

    if (password.length < 8) return fail(res, 400, 'Password must be at least 8 characters.');
    if (password.length > 200) return fail(res, 400, 'Password is too long.');

    const exists = await one('SELECT 1 AS taken FROM users WHERE username = $1', [username]);
    if (exists) return fail(res, 409, 'That username is taken.');

    const user = await createUser({ username, displayName, password });
    await createGuildFor(user.id, `${displayName}'s Cove`, pickColor(user.id));

    const token = await createSession(user.id);
    setSessionCookie(req, res, token);
    res.status(201).json({ user });
  });

  router.post('/auth/login', async (req, res) => {
    const ip = req.clientIp ?? 'unknown';
    if (!rateLimit(`login:${ip}`, 25, 10 * 60_000))
      return fail(res, 429, 'Too many attempts. Wait a few minutes.');

    const username = String(req.body?.username ?? '').trim().toLowerCase();
    const password = String(req.body?.password ?? '');
    const row = await one('SELECT * FROM users WHERE username = $1', [username]);

    // Always run a bcrypt compare, even for unknown usernames, so the response
    // time does not tell an attacker which usernames exist.
    const valid = verifyPassword(password.slice(0, 200), row ? row.password_hash : DUMMY_HASH);
    if (!row || !valid) {
      return fail(res, 401, 'Wrong username or password.');
    }

    // A second factor means no cookie yet: the browser gets a short challenge
    // and has to send a code to /auth/2fa before the session is created.
    if (row.totp_enabled) {
      await run('DELETE FROM login_challenges WHERE expires_at < $1', [now()]);
      const challenge = crypto.randomBytes(32).toString('base64url');
      await run('INSERT INTO login_challenges (token, user_id, expires_at) VALUES ($1, $2, $3)', [
        challenge,
        row.id,
        now() + 5 * 60_000,
      ]);
      res.json({ twoFactor: true, challenge });
      return;
    }

    const token = await createSession(row.id);
    setSessionCookie(req, res, token);
    res.json({ user: publicUser(row) });
  });

  router.post('/auth/2fa', async (req, res) => {
    const ip = req.clientIp ?? 'unknown';
    if (!rateLimit(`twofa:${ip}`, 15, 10 * 60_000))
      return fail(res, 429, 'Too many attempts. Wait a few minutes.');

    const challenge = String(req.body?.challenge ?? '');
    const code = String(req.body?.code ?? '');
    const pending = challenge
      ? await one('SELECT * FROM login_challenges WHERE token = $1 AND expires_at > $2', [
          challenge,
          now(),
        ])
      : null;
    if (!pending) return fail(res, 401, 'That sign-in expired. Try again.');

    const row = await one('SELECT * FROM users WHERE id = $1', [pending.user_id]);
    if (!row || !(await acceptSecondFactor(row, code))) {
      return fail(res, 401, 'Wrong code.');
    }

    await run('DELETE FROM login_challenges WHERE token = $1', [challenge]);
    const token = await createSession(row.id);
    setSessionCookie(req, res, token);
    res.json({ user: publicUser(row) });
  });

  router.post('/auth/logout', async (req, res) => {
    await destroySession(readToken(req));
    clearSessionCookie(res);
    res.json({ ok: true });
  });

  router.get('/me', async (req, res) => {
    const user = await userByToken(readToken(req));
    if (!user) return fail(res, 401, 'You are signed out.');
    res.json({ user });
  });

  router.get('/config', (_req, res) => {
    res.json({
      turnstileSiteKey: turnstileEnabled() ? turnstileSiteKey() : '',
      siteOrigin: process.env.SITE_ORIGIN || null,
    });
  });

  // The same limits the server enforces, so the client can show them.
  router.get('/names/policy', (_req, res) => res.json(NAME_POLICY));

  router.get('/rtc-config', requireAuth, async (_req, res) => {
    try {
      res.json(await cachedIceServers());
    } catch (error) {
      console.error('[rtc]', error);
      res.json({ iceServers: [], provider: 'none' });
    }
  });

  /* ---------------------------------------------------------------- images */

  // Raw image bytes, not JSON: the body limit here is only for this route.
  router.post(
    '/media',
    requireAuth,
    express.raw({ type: 'image/*', limit: '2500kb' }),
    async (req, res) => {
      if (!rateLimit(`media:${req.user.id}`, 20, 60 * 60_000)) {
        return fail(res, 429, 'Too many image uploads. Try again later.');
      }
      const kind = String(req.query.kind ?? '');
      if (!IMAGE_KINDS.has(kind)) return fail(res, 400, 'Pick avatar, banner or icon.');

      const body = Buffer.isBuffer(req.body) ? req.body : null;
      if (!body || body.length === 0) return fail(res, 400, 'Send an image file.');
      if (body.length > MAX_IMAGE) return fail(res, 413, 'That image is too large. Keep it under 2 MB.');

      const mime = imageMime(body);
      if (!mime) return fail(res, 415, 'Use a PNG, JPEG, WebP or GIF image.');

      const id = crypto.randomUUID();
      await run(
        'INSERT INTO media (id, owner_id, kind, mime, bytes, size, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        [id, req.user.id, kind, mime, body, body.length, now()],
      );
      // One live image per person per kind: drop the ones this replaces.
      await run('DELETE FROM media WHERE owner_id = $1 AND kind = $2 AND id <> $3', [
        req.user.id,
        kind,
        id,
      ]);
      res.status(201).json({ media: { id, url: `/api/media/${id}` } });
    },
  );

  // The random id is the key, like an unguessable link. A year of cache is fine
  // because a new upload gets a new id.
  router.get('/media/:id', async (req, res) => {
    if (!UUID.test(req.params.id)) return fail(res, 404, 'No such image.');
    const row = await one('SELECT mime, bytes FROM media WHERE id = $1', [req.params.id]);
    if (!row) return fail(res, 404, 'No such image.');
    res.setHeader('Content-Type', row.mime);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.send(row.bytes);
  });

  /* -------------------------------------------------------------- bootstrap */

  router.get('/bootstrap', requireAuth, async (req, res) => {
    const userId = req.user.id;
    const guildRows = await all(
      'SELECT guild_id FROM guild_members WHERE user_id = $1 ORDER BY joined_at',
      [userId],
    );
    const guilds = [];
    for (const row of guildRows) {
      const guild = await guildPayload(row.guild_id, userId);
      if (guild) guilds.push(guild);
    }

    const readRows = await all('SELECT channel_id, last_read_at FROM reads WHERE user_id = $1', [
      userId,
    ]);
    const readState = {};
    for (const row of readRows) readState[row.channel_id] = row.last_read_at;

    const channelIds = guilds.flatMap((guild) => guild.channels.map((channel) => channel.id));
    const channelMeta = {};
    if (channelIds.length) {
      const rows = await all(
        `SELECT channel_id, MAX(created_at) AS last FROM messages
          WHERE channel_id = ANY($1::text[]) GROUP BY channel_id`,
        [channelIds],
      );
      for (const row of rows) channelMeta[row.channel_id] = row.last;
    }

    const operatorName = (process.env.OPERATOR_USERNAME || 'hunter').toLowerCase();
    res.json({
      user: { ...req.user, isOperator: req.user.username === operatorName },
      guilds,
      readState,
      channelMeta,
      siteOrigin: process.env.SITE_ORIGIN || null,
    });
  });

  /* ------------------------------------------------------------------ users */

  router.patch('/me', requireAuth, async (req, res) => {
    const status = String(req.body?.status ?? '');
    if (String(req.body?.displayName ?? '').trim() !== '') {
      const checked = cleanDisplayName(req.body.displayName);
      if (!checked.ok) return fail(res, 400, checked.error);
      await run('UPDATE users SET display_name = $1 WHERE id = $2', [checked.value, req.user.id]);
    }
    if (['online', 'idle', 'dnd', 'invisible'].includes(status)) {
      await run('UPDATE users SET status = $1 WHERE id = $2', [status, req.user.id]);
    }
    const accent = String(req.body?.accent ?? '');
    if (AVATAR_COLORS.includes(accent)) {
      await run('UPDATE users SET accent = $1 WHERE id = $2', [accent, req.user.id]);
    }
    if (typeof req.body?.bio === 'string') {
      await run('UPDATE users SET bio = $1 WHERE id = $2', [clean(req.body.bio, 190) || null, req.user.id]);
    }
    for (const [field, column] of [
      ['avatarMediaId', 'avatar_media_id'],
      ['bannerMediaId', 'banner_media_id'],
    ]) {
      if (!req.body || !(field in req.body)) continue;
      const value = req.body[field];
      if (value === null || value === '') {
        await run(`UPDATE users SET ${column} = NULL WHERE id = $1`, [req.user.id]);
        continue;
      }
      if (typeof value !== 'string' || !UUID.test(value)) {
        return fail(res, 400, 'That image is not valid.');
      }
      if (!(await ownsMedia(value, req.user.id))) return fail(res, 400, 'That image is not yours.');
      await run(`UPDATE users SET ${column} = $1 WHERE id = $2`, [value, req.user.id]);
    }
    const row = await one('SELECT * FROM users WHERE id = $1', [req.user.id]);
    const user = publicUser(row);
    await sendToPeers(req.user.id, { type: 'user:update', user });
    sendToUser(req.user.id, { type: 'user:update', user });
    res.json({ user });
  });

  /* ----------------------------------------------------------------- guilds */

  router.post('/guilds', requireAuth, async (req, res) => {
    const checked = cleanGuildName(req.body?.name);
    if (!checked.ok) return fail(res, 400, checked.error);
    const name = checked.value;
    const iconColor = /^#[0-9a-fA-F]{6}$/.test(String(req.body?.iconColor))
      ? String(req.body.iconColor)
      : pickColor(name);
    // Five servers per person is plenty for a small host and keeps one account
    // from filling the database.
    const owned = await one('SELECT count(*)::int AS n FROM guilds WHERE owner_id = $1', [
      req.user.id,
    ]);
    if ((owned?.n ?? 0) >= 5) {
      return fail(res, 400, 'You run five servers already. Delete one to make another.');
    }
    const id = await createGuildFor(req.user.id, name, iconColor);
    const guild = await guildPayload(id, req.user.id);
    res.status(201).json({ guild });
  });

  router.patch('/guilds/:guildId', requireAuth, async (req, res) => {
    const { guildId } = req.params;
    const access = await guildAccess(guildId, req.user.id, 'manageGuild');
    if (!access.ok) return fail(res, access.status, access.error);

    let name = null;
    if (String(req.body?.name ?? '').trim() !== '') {
      const checked = cleanGuildName(req.body.name);
      if (!checked.ok) return fail(res, 400, checked.error);
      name = checked.value;
    }
    const iconColor = /^#[0-9a-fA-F]{6}$/.test(String(req.body?.iconColor))
      ? String(req.body.iconColor)
      : null;
    if (name) await run('UPDATE guilds SET name = $1 WHERE id = $2', [name, guildId]);
    if (iconColor)
      await run('UPDATE guilds SET icon_color = $1 WHERE id = $2', [iconColor, guildId]);
    if (req.body && 'iconMediaId' in req.body) {
      const value = req.body.iconMediaId;
      if (value === null || value === '') {
        await run('UPDATE guilds SET icon_media_id = NULL WHERE id = $1', [guildId]);
      } else if (typeof value === 'string' && UUID.test(value)) {
        if (!(await ownsMedia(value, req.user.id))) return fail(res, 400, 'That image is not yours.');
        await run('UPDATE guilds SET icon_media_id = $1 WHERE id = $2', [value, guildId]);
      } else {
        return fail(res, 400, 'That image is not valid.');
      }
    }

    const guild = await guildPayload(guildId, req.user.id);
    await broadcastGuild(guildId, { type: 'guild:update', guild });
    res.json({ guild });
  });

  router.delete('/guilds/:guildId', requireAuth, async (req, res) => {
    const { guildId } = req.params;
    const guild = await one('SELECT * FROM guilds WHERE id = $1', [guildId]);
    if (!guild) return fail(res, 404, 'Server not found.');
    if (guild.owner_id !== req.user.id)
      return fail(res, 403, 'Only the owner can delete this server.');

    await broadcastGuild(guildId, { type: 'guild:delete', guildId });
    await run('DELETE FROM guilds WHERE id = $1', [guildId]);
    invalidateGuildCache();
    res.json({ ok: true });
  });

  router.post('/guilds/:guildId/leave', requireAuth, async (req, res) => {
    const { guildId } = req.params;
    const mine = await membership(guildId, req.user.id);
    if (!mine) return fail(res, 404, 'Server not found.');

    const members = await all(
      'SELECT user_id FROM guild_members WHERE guild_id = $1 ORDER BY joined_at',
      [guildId],
    );

    if (members.length <= 1) {
      await broadcastGuild(guildId, { type: 'guild:delete', guildId });
      await run('DELETE FROM guilds WHERE id = $1', [guildId]);
    } else {
      await run('DELETE FROM guild_members WHERE guild_id = $1 AND user_id = $2', [
        guildId,
        req.user.id,
      ]);
      if (mine.role === 'owner') {
        const next = members.find((m) => m.user_id !== req.user.id);
        await run(
          "UPDATE guild_members SET role = 'owner' WHERE guild_id = $1 AND user_id = $2",
          [guildId, next.user_id],
        );
        await run('UPDATE guilds SET owner_id = $1 WHERE id = $2', [next.user_id, guildId]);
      }
      await broadcastGuild(guildId, { type: 'guild:members', guildId });
      sendToUser(req.user.id, { type: 'guild:removed', guildId });
    }
    invalidateGuildCache();
    res.json({ ok: true });
  });

  router.post('/guilds/:guildId/invite', requireAuth, async (req, res) => {
    const { guildId } = req.params;
    const access = await guildAccess(guildId, req.user.id, 'createInvite');
    if (!access.ok) return fail(res, access.status, access.error);
    if (req.body?.rotate) {
      await run('DELETE FROM invites WHERE guild_id = $1', [guildId]);
      const rotated = await newInvite(guildId, req.user.id);
      await broadcastGuild(guildId, { type: 'guild:members', guildId });
      return res.json({ code: rotated });
    }
    const existing = await one(
      'SELECT code FROM invites WHERE guild_id = $1 ORDER BY created_at LIMIT 1',
      [guildId],
    );
    const code = existing ? existing.code : await newInvite(guildId, req.user.id);
    res.json({ code });
  });

  // Preview for the join dialog: the name and size, never the member list.
  router.get('/invites/:code', requireAuth, async (req, res) => {
    const invite = await one('SELECT * FROM invites WHERE code = $1', [
      req.params.code.toLowerCase(),
    ]);
    if (!invite) return fail(res, 404, 'That invite is not valid.');

    const guild = await one('SELECT * FROM guilds WHERE id = $1', [invite.guild_id]);
    if (!guild) return fail(res, 404, 'That invite is not valid.');

    const count = await one('SELECT COUNT(*)::int AS n FROM guild_members WHERE guild_id = $1', [
      guild.id,
    ]);
    res.json({
      guild: {
        id: guild.id,
        name: guild.name,
        iconColor: guild.icon_color,
        iconUrl: guild.icon_media_id ? `/api/media/${guild.icon_media_id}` : null,
        memberCount: count?.n ?? 0,
      },
      alreadyMember: Boolean(await membership(guild.id, req.user.id)),
    });
  });

  router.post('/invites/:code', requireAuth, async (req, res) => {
    const invite = await one('SELECT * FROM invites WHERE code = $1', [
      req.params.code.toLowerCase(),
    ]);
    if (!invite) return fail(res, 404, 'That invite is not valid.');

    if (!(await membership(invite.guild_id, req.user.id))) {
      await run(
        "INSERT INTO guild_members (guild_id, user_id, role, joined_at) VALUES ($1, $2, 'member', $3)",
        [invite.guild_id, req.user.id, now()],
      );
      await run(
        'INSERT INTO invite_uses (code, guild_id, user_id, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING',
        [invite.code, invite.guild_id, req.user.id, now()],
      );
      invalidateGuildCache(req.user.id);
      const joined = await guildPayload(invite.guild_id, req.user.id);
      await broadcastGuild(invite.guild_id, { type: 'guild:members', guildId: invite.guild_id });
      sendToUser(req.user.id, { type: 'guild:join', guild: joined });
      await sendToPeers(req.user.id, {
        type: 'presence',
        userId: req.user.id,
        status: req.user.status,
      });
    }

    const guild = await guildPayload(invite.guild_id, req.user.id);
    res.json({ guild });
  });

  /* ------------------------------------------------------------- contact */

  // A private note to the operator. Nothing here is ever public.
  router.post('/contact', requireAuth, async (req, res) => {
    const ip = req.clientIp ?? 'unknown';
    if (!rateLimit(`contact:${req.user.id}`, 3, 24 * 60 * 60_000)) {
      return fail(res, 429, 'You have sent enough messages today. Try again tomorrow.');
    }
    if (!rateLimit(`contact-ip:${ip}`, 10, 24 * 60 * 60_000)) {
      return fail(res, 429, 'Too many messages from here today.');
    }

    const topic = String(req.body?.topic ?? '');
    if (!CONTACT_TOPICS.has(topic)) return fail(res, 400, 'Pick a topic.');
    const message = contactText(req.body?.message);
    if (message.length < 10) return fail(res, 400, 'Write a little more (10 characters or more).');

    await run(
      'INSERT INTO contact_messages (id, user_id, topic, message, created_at) VALUES ($1, $2, $3, $4, $5)',
      [crypto.randomUUID(), req.user.id, topic, message, now()],
    );
    res.json({ ok: true });
  });

  // Only the operator reads the inbox. Everyone else gets 403.
  router.get('/contact', requireAuth, async (req, res) => {
    const operator = (process.env.OPERATOR_USERNAME || 'hunter').toLowerCase();
    if (req.user.username !== operator) return fail(res, 403, 'Not yours to read.');

    const rows = await all(
      `SELECT c.*, u.username, u.display_name FROM contact_messages c
         JOIN users u ON u.id = c.user_id
        ORDER BY c.created_at DESC LIMIT 100`,
      [],
    );
    res.json({
      messages: rows.map((row) => ({
        id: row.id,
        topic: row.topic,
        message: row.message,
        createdAt: row.created_at,
        handled: Boolean(row.handled),
        user: { id: row.user_id, username: row.username, displayName: row.display_name },
      })),
    });
  });

  // The report inbox. Only the operator reads it.
  router.get('/reports', requireAuth, async (req, res) => {
    const operator = (process.env.OPERATOR_USERNAME || 'hunter').toLowerCase();
    if (req.user.username !== operator) return fail(res, 403, 'Not yours to read.');

    const rows = await all(
      `SELECT r.*,
              reporter.username AS reporter_username,
              reporter.display_name AS reporter_name,
              target.username AS target_username,
              target.display_name AS target_name,
              g.name AS guild_name
         FROM reports r
         JOIN users reporter ON reporter.id = r.reporter_id
         LEFT JOIN users target ON target.id = r.target_user_id
         LEFT JOIN guilds g ON g.id = r.guild_id
        ORDER BY r.created_at DESC LIMIT 100`,
      [],
    );

    res.json({
      reports: rows.map((row) => ({
        id: row.id,
        reason: row.reason,
        note: row.note ?? null,
        createdAt: row.created_at,
        handled: Boolean(row.handled),
        reporter: { id: row.reporter_id, username: row.reporter_username, displayName: row.reporter_name },
        target: row.target_user_id
          ? { id: row.target_user_id, username: row.target_username, displayName: row.target_name }
          : null,
        guildName: row.guild_name ?? null,
        messageId: row.message_id ?? null,
        dmMessageId: row.dm_message_id ?? null,
      })),
    });
  });

  router.patch('/reports/:id', requireAuth, async (req, res) => {
    const operator = (process.env.OPERATOR_USERNAME || 'hunter').toLowerCase();
    if (req.user.username !== operator) return fail(res, 403, 'Not yours to change.');
    const handled = Boolean(req.body?.handled);
    await run('UPDATE reports SET handled = $1 WHERE id = $2', [handled, req.params.id]);
    res.json({ ok: true, handled });
  });

  router.patch('/contact/:id', requireAuth, async (req, res) => {
    const operator = (process.env.OPERATOR_USERNAME || 'hunter').toLowerCase();
    if (req.user.username !== operator) return fail(res, 403, 'Not yours to change.');
    const handled = Boolean(req.body?.handled);
    await run('UPDATE contact_messages SET handled = $1 WHERE id = $2', [handled, req.params.id]);
    res.json({ ok: true, handled });
  });

  /* -------------------------------------------------------- members and roles */

  router.patch('/guilds/:guildId/members/:userId', requireAuth, async (req, res) => {
    const { guildId, userId } = req.params;
    const access = await guildAccess(guildId, req.user.id, 'manageRoles');
    if (!access.ok) return fail(res, access.status, access.error);

    const role = assignableRole(String(req.body?.role ?? ''));
    if (!role) return fail(res, 400, 'Pick admin or member.');
    if (userId === req.user.id) return fail(res, 400, 'You cannot change your own role.');

    const target = await membership(guildId, userId);
    if (!target) return fail(res, 404, 'That person is not in this server.');
    if (target.role === ROLE_OWNER) {
      return fail(res, 400, 'The owner keeps that role. Transfer ownership instead.');
    }

    await run('UPDATE guild_members SET role = $1 WHERE guild_id = $2 AND user_id = $3', [
      role,
      guildId,
      userId,
    ]);
    await afterMembershipChange(guildId);

    const row = await one(
      `SELECT u.*, m.role FROM guild_members m JOIN users u ON u.id = m.user_id
        WHERE m.guild_id = $1 AND m.user_id = $2`,
      [guildId, userId],
    );
    const mine = await permissionsFor(guildId, userId);
    const roleIds = (
      await all('SELECT role_id FROM guild_member_roles WHERE guild_id = $1 AND user_id = $2', [
        guildId,
        userId,
      ])
    ).map((entry) => entry.role_id);
    res.json({ ok: true, member: memberPayload(row, roleIds, mine?.bits) });
  });

  router.delete('/guilds/:guildId/members/:userId', requireAuth, async (req, res) => {
    const { guildId, userId } = req.params;
    const access = await guildAccess(guildId, req.user.id, 'kickMembers');
    if (!access.ok) return fail(res, access.status, access.error);

    const target = await membership(guildId, userId);
    if (!target) return fail(res, 404, 'That person is not in this server.');
    if (target.role === ROLE_OWNER) {
      return fail(res, 400, 'The owner cannot be removed. Transfer ownership first.');
    }
    if (userId === req.user.id) return fail(res, 400, 'Use Leave to exit a server yourself.');
    // An admin may only remove plain members; admin-vs-admin is the owner's call.
    if (access.role === ROLE_ADMIN && target.role !== ROLE_MEMBER) {
      return fail(res, 403, 'Only the owner can remove another admin.');
    }

    await run('DELETE FROM guild_members WHERE guild_id = $1 AND user_id = $2', [guildId, userId]);
    await afterMembershipChange(guildId, userId);
    res.json({ ok: true });
  });

  router.post('/guilds/:guildId/transfer', requireAuth, async (req, res) => {
    const { guildId } = req.params;
    const guild = await one('SELECT * FROM guilds WHERE id = $1', [guildId]);
    if (!guild) return fail(res, 404, 'Server not found.');
    if (guild.owner_id !== req.user.id) {
      return fail(res, 403, 'Only the owner can hand over this server.');
    }

    const userId = String(req.body?.userId ?? '');
    if (userId === req.user.id) return fail(res, 400, 'You already own this server.');
    const target = await membership(guildId, userId);
    if (!target) return fail(res, 400, 'Pick someone who is in this server.');

    await tx(async (client) => {
      await client.query(
        'UPDATE guild_members SET role = $1 WHERE guild_id = $2 AND user_id = $3',
        [ROLE_ADMIN, guildId, req.user.id],
      );
      await client.query(
        'UPDATE guild_members SET role = $1 WHERE guild_id = $2 AND user_id = $3',
        [ROLE_OWNER, guildId, userId],
      );
      await client.query('UPDATE guilds SET owner_id = $1 WHERE id = $2', [userId, guildId]);
    });
    await afterMembershipChange(guildId);

    const mine = await guildPayload(guildId, req.user.id);
    res.json({ ok: true, guild: mine });
  });

  /* ----------------------------------------------------------- made roles */

  router.get('/guilds/:guildId/roles', requireAuth, async (req, res) => {
    const { guildId } = req.params;
    const mine = await permissionsFor(guildId, req.user.id);
    if (!mine) return fail(res, 404, 'Server not found.');
    const guild = await guildPayload(guildId, req.user.id);
    res.json({ roles: guild.roles });
  });

  router.post('/guilds/:guildId/roles', requireAuth, async (req, res) => {
    const { guildId } = req.params;
    const access = await guildAccess(guildId, req.user.id, 'manageRoles');
    if (!access.ok) return fail(res, access.status, access.error);

    const checkedRole = cleanRoleName(req.body?.name);
    if (!checkedRole.ok) return fail(res, 400, checkedRole.error);
    const name = checkedRole.value;
    const parsed = parsePermissions(req.body?.permissions);
    if (!parsed.ok) return fail(res, 400, `A made role cannot have ${parsed.bad}.`);

    const count = await one('SELECT COUNT(*)::int AS n FROM guild_roles WHERE guild_id = $1', [guildId]);
    if ((count?.n ?? 0) >= 20) return fail(res, 400, 'A server can have 20 made roles.');

    const top = await one(
      'SELECT COALESCE(MAX(position), 100) AS top FROM guild_roles WHERE guild_id = $1',
      [guildId],
    );
    const id = crypto.randomUUID();
    await run(
      'INSERT INTO guild_roles (id, guild_id, name, color, permissions, position, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [id, guildId, name, roleColor(req.body?.color), bitsFromNames(parsed.names), (top?.top ?? 100) + 10, now()],
    );
    await afterMembershipChange(guildId);

    const row = await one('SELECT * FROM guild_roles WHERE id = $1', [id]);
    res.status(201).json({ role: shapeRole(row, 0) });
  });

  router.patch('/guilds/:guildId/roles/:roleId', requireAuth, async (req, res) => {
    const { guildId, roleId } = req.params;
    const access = await guildAccess(guildId, req.user.id, 'manageRoles');
    if (!access.ok) return fail(res, access.status, access.error);

    const row = await one('SELECT * FROM guild_roles WHERE id = $1 AND guild_id = $2', [roleId, guildId]);
    if (!row) return fail(res, 404, 'That role is not in this server.');

    let name = row.name;
    if (req.body?.name !== undefined) {
      const checkedRole = cleanRoleName(req.body.name);
      if (!checkedRole.ok) return fail(res, 400, checkedRole.error);
      name = checkedRole.value;
    }
    const parsed =
      req.body?.permissions === undefined
        ? { ok: true, names: namesFromBits(row.permissions) }
        : parsePermissions(req.body.permissions);
    if (!parsed.ok) return fail(res, 400, `A made role cannot have ${parsed.bad}.`);

    await run('UPDATE guild_roles SET name = $1, color = $2, permissions = $3 WHERE id = $4', [
      name,
      req.body?.color === undefined ? row.color : roleColor(req.body.color),
      bitsFromNames(parsed.names),
      roleId,
    ]);
    await afterMembershipChange(guildId);

    const used = await one(
      'SELECT COUNT(*)::int AS n FROM guild_member_roles WHERE guild_id = $1 AND role_id = $2',
      [guildId, roleId],
    );
    const updated = await one('SELECT * FROM guild_roles WHERE id = $1', [roleId]);
    res.json({ role: shapeRole(updated, used?.n ?? 0) });
  });

  router.delete('/guilds/:guildId/roles/:roleId', requireAuth, async (req, res) => {
    const { guildId, roleId } = req.params;
    const access = await guildAccess(guildId, req.user.id, 'manageRoles');
    if (!access.ok) return fail(res, access.status, access.error);

    const removed = await run('DELETE FROM guild_roles WHERE id = $1 AND guild_id = $2', [roleId, guildId]);
    if (!removed) return fail(res, 404, 'That role is not in this server.');
    await afterMembershipChange(guildId);
    res.json({ ok: true });
  });

  router.put('/guilds/:guildId/members/:userId/roles', requireAuth, async (req, res) => {
    const { guildId, userId } = req.params;
    const access = await guildAccess(guildId, req.user.id, 'manageRoles');
    if (!access.ok) return fail(res, access.status, access.error);

    const target = await permissionsFor(guildId, userId);
    if (!target) return fail(res, 404, 'That person is not in this server.');
    if (!Array.isArray(req.body?.roleIds)) return fail(res, 400, 'Send a list of role ids.');

    const wanted = [...new Set(req.body.roleIds.map((value) => String(value)))];
    if (wanted.length > 20) return fail(res, 400, 'Too many roles for one person.');
    if (wanted.length > 0) {
      const known = await all(
        'SELECT id FROM guild_roles WHERE guild_id = $1 AND id = ANY($2::text[])',
        [guildId, wanted],
      );
      if (known.length !== wanted.length) return fail(res, 400, 'That role is not in this server.');
    }

    await tx(async (client) => {
      await client.query('DELETE FROM guild_member_roles WHERE guild_id = $1 AND user_id = $2', [
        guildId,
        userId,
      ]);
      for (const roleId of wanted) {
        await client.query(
          'INSERT INTO guild_member_roles (guild_id, user_id, role_id) VALUES ($1, $2, $3)',
          [guildId, userId, roleId],
        );
      }
    });
    await afterMembershipChange(guildId);
    res.json({ ok: true, roleIds: wanted });
  });

  /* ------------------------------------------------------- server settings */

  // Everything the settings screen needs in one answer: the guild and its codes.
  router.get('/guilds/:guildId/settings', requireAuth, async (req, res) => {
    const { guildId } = req.params;
    const access = await guildAccess(guildId, req.user.id, 'manageGuild');
    if (!access.ok) return fail(res, access.status, access.error);

    const guild = await guildPayload(guildId, req.user.id);
    if (!guild) return fail(res, 404, 'Server not found.');

    const rows = await all(
      'SELECT code, created_at FROM invites WHERE guild_id = $1 ORDER BY created_at',
      [guildId],
    );
    const invites = [];
    for (const row of rows) {
      const used = await one('SELECT COUNT(*)::int AS n FROM invite_uses WHERE code = $1', [row.code]);
      invites.push({ code: row.code, uses: used?.n ?? 0, createdAt: row.created_at });
    }
    res.json({ guild, invites });
  });

  router.delete('/guilds/:guildId/invites/:code', requireAuth, async (req, res) => {
    const { guildId } = req.params;
    const access = await guildAccess(guildId, req.user.id, 'manageGuild');
    if (!access.ok) return fail(res, access.status, access.error);

    const removed = await run('DELETE FROM invites WHERE guild_id = $1 AND code = $2', [
      guildId,
      String(req.params.code ?? '').toLowerCase(),
    ]);
    if (!removed) return fail(res, 404, 'That invite is not valid.');
    res.json({ ok: true });
  });

  /* --------------------------------------------------------------- channels */

  router.post('/guilds/:guildId/channels', requireAuth, async (req, res) => {
    const { guildId } = req.params;
    const access = await guildAccess(guildId, req.user.id, 'manageChannels');
    if (!access.ok) return fail(res, access.status, access.error);

    const type = req.body?.type === 'voice' ? 'voice' : 'text';
    const checkedName = type === 'voice' ? cleanVoiceName(req.body?.name) : cleanChannelName(req.body?.name);
    if (!checkedName.ok) return fail(res, 400, checkedName.error);
    const name = checkedName.value;

    const position = (
      await one(
        'SELECT COALESCE(MAX(position), 0) + 1 AS p FROM channels WHERE guild_id = $1',
        [guildId],
      )
    ).p;
    const channel = { id: crypto.randomUUID(), name, type, topic: '' };
    await run(
      'INSERT INTO channels (id, guild_id, name, type, topic, position, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [channel.id, guildId, name, type, '', position, now()],
    );

    await broadcastGuild(guildId, { type: 'channel:create', guildId, channel });
    res.status(201).json({ channel });
  });

  router.patch('/channels/:channelId', requireAuth, async (req, res) => {
    const channel = await channelFor(req.params.channelId, req.user.id);
    if (!channel) return fail(res, 404, 'Channel not found.');
    const access = await guildAccess(channel.guild_id, req.user.id, 'manageChannels');
    if (!access.ok) return fail(res, access.status, access.error);

    const topic = clean(req.body?.topic, 200);
    if (String(req.body?.name ?? '').trim() !== '') {
      const checkedName =
        channel.type === 'voice' ? cleanVoiceName(req.body.name) : cleanChannelName(req.body.name);
      if (!checkedName.ok) return fail(res, 400, checkedName.error);
      await run('UPDATE channels SET name = $1 WHERE id = $2', [checkedName.value, channel.id]);
    }
    if (typeof req.body?.topic === 'string') {
      await run('UPDATE channels SET topic = $1 WHERE id = $2', [topic, channel.id]);
    }

    const updated = await one('SELECT * FROM channels WHERE id = $1', [channel.id]);
    const payload = {
      id: updated.id,
      name: updated.name,
      type: updated.type,
      topic: updated.topic ?? '',
    };
    await broadcastGuild(channel.guild_id, {
      type: 'channel:update',
      guildId: channel.guild_id,
      channel: payload,
    });
    res.json({ channel: payload });
  });

  router.delete('/channels/:channelId', requireAuth, async (req, res) => {
    const channel = await channelFor(req.params.channelId, req.user.id);
    if (!channel) return fail(res, 404, 'Channel not found.');
    const access = await guildAccess(channel.guild_id, req.user.id, 'manageChannels');
    if (!access.ok) return fail(res, access.status, access.error);
    if (channel.type === 'text') {
      const texts = await one(
        "SELECT COUNT(*) AS n FROM channels WHERE guild_id = $1 AND type = 'text'",
        [channel.guild_id],
      );
      if (texts.n <= 1) return fail(res, 400, 'Keep at least one text channel.');
    }

    await broadcastGuild(channel.guild_id, {
      type: 'channel:delete',
      guildId: channel.guild_id,
      channelId: channel.id,
    });
    await run('DELETE FROM channels WHERE id = $1', [channel.id]);
    res.json({ ok: true });
  });

  /* --------------------------------------------------------------- messages */

  router.get('/channels/:channelId/messages', requireAuth, async (req, res) => {
    const channel = await channelFor(req.params.channelId, req.user.id);
    if (!channel) return fail(res, 404, 'Channel not found.');
    const before = Number(req.query.before);
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);

    const rows =
      Number.isFinite(before) && before > 0
        ? await all(
            'SELECT * FROM messages WHERE channel_id = $1 AND created_at < $2 ORDER BY created_at DESC LIMIT $3',
            [channel.id, before, limit],
          )
        : await all(
            'SELECT * FROM messages WHERE channel_id = $1 ORDER BY created_at DESC LIMIT $2',
            [channel.id, limit],
          );

    rows.reverse();
    const reactions = await reactionsFor(rows.map((r) => r.id));
    const info = await replyInfoFor(rows);
    res.json({
      messages: rows.map((row) => shapeMessage(row, reactions.get(row.id), info(row))),
      hasMore: rows.length === limit,
    });
  });

  // One thread: the parent and its replies, oldest first.
  router.get('/messages/:messageId/replies', requireAuth, async (req, res) => {
    const row = await one('SELECT * FROM messages WHERE id = $1', [req.params.messageId]);
    if (!row) return fail(res, 404, 'Message not found.');
    const channel = await channelFor(row.channel_id, req.user.id);
    if (!channel) return fail(res, 404, 'Message not found.');

    const replies = await all(
      'SELECT * FROM messages WHERE parent_id = $1 ORDER BY created_at ASC LIMIT 100',
      [row.id],
    );
    const allRows = [row, ...replies];
    const reactions = await reactionsFor(allRows.map((entry) => entry.id));
    const info = await replyInfoFor(allRows);
    res.json({
      parent: shapeMessage(row, reactions.get(row.id), info(row)),
      replies: replies.map((entry) => shapeMessage(entry, reactions.get(entry.id), info(entry))),
    });
  });

  router.post('/channels/:channelId/messages', requireAuth, async (req, res) => {
    const channel = await channelFor(req.params.channelId, req.user.id);
    if (!channel) return fail(res, 404, 'Channel not found.');
    if (channel.type !== 'text') return fail(res, 400, 'You can only write in text channels.');

    const content = String(req.body?.content ?? '').replace(/\r\n/g, '\n').trim();
    if (!content) return fail(res, 400, 'Message is empty.');
    if (content.length > MAX_MESSAGE) return fail(res, 400, 'Message is too long.');

    const access = await guildAccess(channel.guild_id, req.user.id, 'sendMessages');
    if (!access.ok) return fail(res, access.status, access.error);
    // A made role without the ping bit may not call the whole room.
    if (/@(everyone|here)\b/i.test(content) && (access.bits & BITS.mentionEveryone) === 0) {
      return fail(res, 403, 'You cannot ping everyone in this server.');
    }

    if (!rateLimit(`msg:${req.user.id}`, 12, 10_000)) {
      return fail(res, 429, 'Slow down a moment.');
    }

    const requested = String(req.body?.id ?? '');
    const id = /^[a-zA-Z0-9-]{8,64}$/.test(requested) ? requested : crypto.randomUUID();
    if (await one('SELECT 1 AS sent FROM messages WHERE id = $1', [id])) {
      return fail(res, 409, 'Message already sent.');
    }

    // A reply sticks to a message in the same channel, and only to that.
    let parentId = null;
    let replyTo = null;
    const replyToRequested = String(req.body?.replyTo ?? '').trim();
    if (replyToRequested) {
      const parent = await one('SELECT id, channel_id, content, author_id FROM messages WHERE id = $1', [
        replyToRequested,
      ]);
      if (!parent || parent.channel_id !== channel.id) {
        return fail(res, 400, 'You can only reply to a message in this channel.');
      }
      const parentAuthor = await one('SELECT display_name FROM users WHERE id = $1', [parent.author_id]);
      parentId = parent.id;
      replyTo = {
        id: parent.id,
        authorName: parentAuthor?.display_name ?? 'Someone',
        content: String(parent.content).slice(0, 80),
      };
    }

    const time = now();
    await run(
      'INSERT INTO messages (id, channel_id, author_id, content, parent_id, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [id, channel.id, req.user.id, content, parentId, time],
    );
    const message = shapeMessage(
      {
        id,
        channel_id: channel.id,
        author_id: req.user.id,
        content,
        parent_id: parentId,
        created_at: time,
        edited_at: null,
      },
      [],
      { replyTo, replyCount: 0 },
    );
    await broadcastGuild(channel.guild_id, {
      type: 'message:create',
      message,
      author: req.user,
    });
    res.status(201).json({ message });
  });

  router.patch('/messages/:messageId', requireAuth, async (req, res) => {
    const row = await one('SELECT * FROM messages WHERE id = $1', [req.params.messageId]);
    if (!row) return fail(res, 404, 'Message not found.');
    if (row.author_id !== req.user.id)
      return fail(res, 403, 'You can only edit your own messages.');

    const channel = await channelFor(row.channel_id, req.user.id);
    if (!channel) return fail(res, 404, 'Message not found.');

    const content = String(req.body?.content ?? '').replace(/\r\n/g, '\n').trim();
    if (!content) return fail(res, 400, 'Message is empty.');
    if (content.length > MAX_MESSAGE) return fail(res, 400, 'Message is too long.');

    const edited = now();
    await run('UPDATE messages SET content = $1, edited_at = $2 WHERE id = $3', [
      content,
      edited,
      row.id,
    ]);
    const reactions = await reactionsFor([row.id]);
    const message = shapeMessage({ ...row, content, edited_at: edited }, reactions.get(row.id));
    await broadcastGuild(channel.guild_id, { type: 'message:update', message });
    res.json({ message });
  });

  router.delete('/messages/:messageId', requireAuth, async (req, res) => {
    const row = await one('SELECT * FROM messages WHERE id = $1', [req.params.messageId]);
    if (!row) return fail(res, 404, 'Message not found.');
    const channel = await channelFor(row.channel_id, req.user.id);
    if (!channel) return fail(res, 404, 'Message not found.');
    const mine = await membership(channel.guild_id, req.user.id);
    const canDelete =
      row.author_id === req.user.id || (mine && (mine.role === 'owner' || mine.role === 'admin'));
    if (!canDelete) return fail(res, 403, 'You cannot delete this message.');

    await run('DELETE FROM messages WHERE id = $1', [row.id]);
    await broadcastGuild(channel.guild_id, {
      type: 'message:delete',
      messageId: row.id,
      channelId: row.channel_id,
    });
    res.json({ ok: true });
  });

  router.post('/messages/:messageId/reactions', requireAuth, async (req, res) => {
    if (!rateLimit(`react:${req.user.id}`, 60, 60_000)) return fail(res, 429, 'Slow down a moment.');
    const row = await one('SELECT * FROM messages WHERE id = $1', [req.params.messageId]);
    if (!row) return fail(res, 404, 'Message not found.');
    const channel = await channelFor(row.channel_id, req.user.id);
    if (!channel) return fail(res, 404, 'Message not found.');

    const access = await guildAccess(channel.guild_id, req.user.id, 'addReactions');
    if (!access.ok) return fail(res, access.status, access.error);

    const emoji = String(req.body?.emoji ?? '').slice(0, 8);
    if (!emoji) return fail(res, 400, 'Pick an emoji.');

    const existing = await one(
      'SELECT 1 AS mine FROM reactions WHERE message_id = $1 AND user_id = $2 AND emoji = $3',
      [row.id, req.user.id, emoji],
    );
    if (existing) {
      await run('DELETE FROM reactions WHERE message_id = $1 AND user_id = $2 AND emoji = $3', [
        row.id,
        req.user.id,
        emoji,
      ]);
    } else {
      await run(
        'INSERT INTO reactions (message_id, user_id, emoji, created_at) VALUES ($1, $2, $3, $4)',
        [row.id, req.user.id, emoji, now()],
      );
    }

    const reactions = await reactionsFor([row.id]);
    const message = shapeMessage(row, reactions.get(row.id));
    await broadcastGuild(channel.guild_id, { type: 'message:update', message });
    res.json({ message });
  });

  router.post('/channels/:channelId/read', requireAuth, async (req, res) => {
    const channel = await channelFor(req.params.channelId, req.user.id);
    if (!channel) return fail(res, 404, 'Channel not found.');
    const at = Number(req.body?.at) || now();
    await run(
      `INSERT INTO reads (user_id, channel_id, last_read_at) VALUES ($1, $2, $3)
       ON CONFLICT (user_id, channel_id) DO UPDATE SET last_read_at = excluded.last_read_at`,
      [req.user.id, channel.id, at],
    );
    res.json({ ok: true });
  });

  router.post('/channels/:channelId/typing', requireAuth, async (req, res) => {
    if (!rateLimit(`typing:${req.user.id}`, 90, 60_000))
      return fail(res, 429, 'Slow down a moment.');
    const channel = await channelFor(req.params.channelId, req.user.id);
    if (!channel) return fail(res, 404, 'Channel not found.');
    await broadcastGuild(
      channel.guild_id,
      {
        type: 'typing',
        channelId: channel.id,
        userId: req.user.id,
        displayName: req.user.displayName,
      },
      req.user.id,
    );
    res.json({ ok: true });
  });

  /* ----------------------------------------------------------------- friends */

  router.get('/friends', requireAuth, async (req, res) => {
    const { incoming, outgoing } = await requestsFor(req.user.id);
    res.json({ friends: await friendList(req.user.id), incoming, outgoing });
  });

  router.post('/friends/request', requireAuth, async (req, res) => {
    if (!rateLimit(`friend:${req.user.id}`, 30, 60 * 60_000))
      return fail(res, 429, 'Too many requests. Try again later.');
    const username = String(req.body?.username ?? '').trim().toLowerCase();
    if (!username) return fail(res, 400, 'Type a username.');
    const target = await one('SELECT * FROM users WHERE username = $1', [username]);
    if (!target) return fail(res, 404, 'No one has that username.');
    if (target.id === req.user.id) return fail(res, 400, 'That is you.');

    const existing = await friendshipBetween(req.user.id, target.id);
    if (existing) {
      if (existing.status === 'accepted') return fail(res, 409, 'You are already friends.');
      if (existing.requester_id === req.user.id) return fail(res, 409, 'You already asked.');
      return fail(res, 409, 'They asked you first. Accept it in your friend list.');
    }

    await run(
      "INSERT INTO friendships (id, requester_id, addressee_id, status, created_at) VALUES ($1, $2, $3, 'pending', $4)",
      [crypto.randomUUID(), req.user.id, target.id, now()],
    );
    sendToUser(target.id, { type: 'friend:request', user: req.user, peer: req.user });
    res.status(201).json({ user: publicUser(target), request: { user: publicUser(target) } });
  });

  router.post('/friends/accept', requireAuth, async (req, res) => {
    const userId = String(req.body?.userId ?? '');
    const row = await one(
      "SELECT * FROM friendships WHERE requester_id = $1 AND addressee_id = $2 AND status = 'pending'",
      [userId, req.user.id],
    );
    if (!row) return fail(res, 404, 'That request is gone.');
    await run("UPDATE friendships SET status = 'accepted' WHERE id = $1", [row.id]);
    const other = await one('SELECT * FROM users WHERE id = $1', [userId]);
    const friend = other ? publicUser(other) : null;
    if (friend) sendToUser(userId, { type: 'friend:accept', user: friend, peer: req.user });
    res.json({ ok: true, friend });
  });

  router.post('/friends/decline', requireAuth, async (req, res) => {
    const userId = String(req.body?.userId ?? '');
    const removed = await run(
      "DELETE FROM friendships WHERE requester_id = $1 AND addressee_id = $2 AND status = 'pending'",
      [userId, req.user.id],
    );
    if (!removed) return fail(res, 404, 'That request is gone.');
    res.json({ ok: true });
  });

  router.delete('/friends/:userId', requireAuth, async (req, res) => {
    const userId = String(req.params.userId ?? '');
    const removed = await run(
      'DELETE FROM friendships WHERE (requester_id = $1 AND addressee_id = $2) OR (requester_id = $2 AND addressee_id = $1)',
      [req.user.id, userId],
    );
    if (!removed) return fail(res, 404, 'You are not friends.');
    sendToUser(userId, { type: 'friend:remove', user: req.user, peer: req.user });
    res.json({ ok: true });
  });

  router.get('/users/search', requireAuth, async (req, res) => {
    if (!rateLimit(`search:${req.user.id}`, 90, 60_000))
      return fail(res, 429, 'Slow down a moment.');
    const q = String(req.query.q ?? '').trim().slice(0, 40);
    if (q.length < 2) return res.json({ users: [] });
    const pattern = `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
    const rows = await all(
      `SELECT * FROM users
        WHERE username ILIKE $1 ESCAPE '\\' OR display_name ILIKE $1 ESCAPE '\\'
        ORDER BY username
        LIMIT 10`,
      [pattern],
    );
    const users = [];
    for (const row of rows) {
      users.push({ ...publicUser(row), relation: await relationFor(req.user.id, row.id) });
    }
    res.json({ users });
  });

  // Message search across the channels this person can read and their own DMs.
  router.get('/search/messages', requireAuth, async (req, res) => {
    if (!rateLimit(`messagesearch:${req.user.id}`, 30, 60_000))
      return fail(res, 429, 'Slow down a moment.');
    const q = String(req.query.q ?? '').trim().slice(0, 80);
    if (q.length < 2) return fail(res, 400, 'Type at least two letters.');

    const pattern = `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
    const since = Date.now() - 365 * 24 * 60 * 60 * 1000;

    const guildRows = await all(
      `SELECT m.id, m.content, m.created_at, m.channel_id,
              c.name AS channel_name, g.id AS guild_id, g.name AS guild_name,
              u.id AS author_id, u.username, u.display_name, u.avatar_color, u.avatar_media_id
         FROM messages m
         JOIN channels c ON c.id = m.channel_id
         JOIN guilds g ON g.id = c.guild_id
         JOIN guild_members gm ON gm.guild_id = g.id AND gm.user_id = $1
         JOIN users u ON u.id = m.author_id
        WHERE m.content ILIKE $2 ESCAPE '\\'
          AND m.created_at > $3
        ORDER BY m.created_at DESC
        LIMIT 30`,
      [req.user.id, pattern, since],
    );

    const dmRows = await all(
      `SELECT m.id, m.content, m.created_at, m.dm_id,
              p.username AS peer_username, p.display_name AS peer_name,
              u.id AS author_id, u.username, u.display_name, u.avatar_color, u.avatar_media_id
         FROM dm_messages m
         JOIN dms d ON d.id = m.dm_id
         JOIN users p ON p.id = CASE WHEN d.user_a = $1 THEN d.user_b ELSE d.user_a END
         JOIN users u ON u.id = m.author_id
        WHERE (d.user_a = $1 OR d.user_b = $1)
          AND m.content ILIKE $2 ESCAPE '\\'
          AND m.created_at > $3
        ORDER BY m.created_at DESC
        LIMIT 30`,
      [req.user.id, pattern, since],
    );

    const results = [
      ...guildRows.map((row) => ({
        id: row.id,
        channelId: row.channel_id,
        channelName: row.channel_name,
        guildId: row.guild_id,
        guildName: row.guild_name,
        dmId: null,
        content: row.content,
        createdAt: row.created_at,
        author: {
          id: row.author_id,
          username: row.username,
          displayName: row.display_name,
          avatarColor: row.avatar_color,
          avatarUrl: mediaUrl(row.avatar_media_id),
        },
      })),
      ...dmRows.map((row) => ({
        id: row.id,
        channelId: null,
        channelName: row.peer_name,
        guildId: null,
        guildName: null,
        dmId: row.dm_id,
        content: row.content,
        createdAt: row.created_at,
        author: {
          id: row.author_id,
          username: row.username,
          displayName: row.display_name,
          avatarColor: row.avatar_color,
          avatarUrl: mediaUrl(row.avatar_media_id),
        },
      })),
    ]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 30);

    res.json({ results });
  });

  /* ------------------------------------------------------------- direct messages */

  router.post('/dms', requireAuth, async (req, res) => {
    const peerId = String(req.body?.userId ?? '');
    if (!peerId) return fail(res, 400, 'Pick someone.');
    if (peerId === req.user.id) return fail(res, 400, 'You cannot message yourself.');
    const peer = await one('SELECT * FROM users WHERE id = $1', [peerId]);
    if (!peer) return fail(res, 404, 'No such person.');
    if (!(await areFriends(req.user.id, peerId)))
      return fail(res, 403, 'You can only message friends.');

    const dm = await openDm(req.user.id, peerId);
    const mine = await dmPayload(dm, req.user.id);
    const theirs = await dmPayload(dm, peerId);
    sendToUser(peerId, {
      type: 'dm:create',
      dmId: dm.id,
      dm: theirs.dm,
      unread: theirs.unread,
      peer: req.user,
    });
    res.status(201).json(mine);
  });

  router.get('/dms', requireAuth, async (req, res) => {
    res.json({ dms: await dmList(req.user.id) });
  });

  router.get('/dms/:dmId/messages', requireAuth, async (req, res) => {
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm) return fail(res, 404, 'Conversation not found.');
    const before = Number(req.query.before);
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
    const messages = await recentDmMessages(dm.id, before, limit);
    res.json({ messages, hasMore: messages.length === limit });
  });

  router.post('/dms/:dmId/messages', requireAuth, async (req, res) => {
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm) return fail(res, 404, 'Conversation not found.');
    if (!rateLimit(`dm:${req.user.id}`, 12, 10_000)) return fail(res, 429, 'Slow down a moment.');

    const content = String(req.body?.content ?? '').replace(/\r\n/g, '\n').trim();
    if (!content) return fail(res, 400, 'Message is empty.');
    if (content.length > MAX_MESSAGE) return fail(res, 400, 'Message is too long.');

    // The browser makes the id up before it sends, so an optimistic bubble and
    // the pushed copy are the same message.
    const requested = String(req.body?.id ?? '');
    const id = /^[a-zA-Z0-9-]{8,64}$/.test(requested) ? requested : crypto.randomUUID();
    if (await one('SELECT 1 AS sent FROM dm_messages WHERE id = $1', [id])) {
      return fail(res, 409, 'Message already sent.');
    }

    const row = {
      id,
      dm_id: dm.id,
      author_id: req.user.id,
      content,
      created_at: now(),
      edited_at: null,
    };
    await run(
      'INSERT INTO dm_messages (id, dm_id, author_id, content, created_at) VALUES ($1, $2, $3, $4, $5)',
      [row.id, dm.id, req.user.id, content, row.created_at],
    );

    const message = shapeDmMessage(row);
    const payload = { type: 'dm:create', dmId: dm.id, message, author: req.user };
    sendToUser(req.user.id, payload);
    const peerId = otherMember(dm, req.user.id);
    sendToUser(peerId, payload);
    // A closed tab or a sleeping phone still hears about a new message.
    if (!hasSockets(peerId) && content) {
      void notifyUser(peerId, {
        title: req.user.displayName || req.user.username,
        body: content.slice(0, 80),
        url: `/dm/${dm.id}`,
        tag: `dm-${dm.id}`,
      });
    }
    res.status(201).json({ message });
  });

  router.patch('/dms/:dmId/messages/:messageId', requireAuth, async (req, res) => {
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm) return fail(res, 404, 'Conversation not found.');
    const existing = await one('SELECT * FROM dm_messages WHERE id = $1 AND dm_id = $2', [
      req.params.messageId,
      dm.id,
    ]);
    if (!existing) return fail(res, 404, 'Message not found.');
    if (existing.author_id !== req.user.id)
      return fail(res, 403, 'You can only edit your own messages.');

    const content = String(req.body?.content ?? '').replace(/\r\n/g, '\n').trim();
    if (!content) return fail(res, 400, 'Message is empty.');
    if (content.length > MAX_MESSAGE) return fail(res, 400, 'Message is too long.');

    const edited = now();
    await run('UPDATE dm_messages SET content = $1, edited_at = $2 WHERE id = $3', [
      content,
      edited,
      existing.id,
    ]);
    const message = shapeDmMessage({ ...existing, content, edited_at: edited });
    const payload = { type: 'dm:update', dmId: dm.id, message };
    sendToUser(req.user.id, payload);
    sendToUser(otherMember(dm, req.user.id), payload);
    res.json({ message });
  });

  router.delete('/dms/:dmId/messages/:messageId', requireAuth, async (req, res) => {
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm) return fail(res, 404, 'Conversation not found.');
    const existing = await one('SELECT * FROM dm_messages WHERE id = $1 AND dm_id = $2', [
      req.params.messageId,
      dm.id,
    ]);
    if (!existing) return fail(res, 404, 'Message not found.');
    if (existing.author_id !== req.user.id)
      return fail(res, 403, 'You can only delete your own messages.');

    await run('DELETE FROM dm_messages WHERE id = $1', [existing.id]);
    const payload = { type: 'dm:delete', dmId: dm.id, messageId: existing.id };
    sendToUser(req.user.id, payload);
    sendToUser(otherMember(dm, req.user.id), payload);
    res.json({ ok: true });
  });

  router.post('/dms/:dmId/read', requireAuth, async (req, res) => {
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm) return fail(res, 404, 'Conversation not found.');
    const at = Number(req.body?.at) || now();
    await run(
      `INSERT INTO dm_reads (dm_id, user_id, last_read_at) VALUES ($1, $2, $3)
       ON CONFLICT (dm_id, user_id) DO UPDATE SET last_read_at = excluded.last_read_at`,
      [dm.id, req.user.id, at],
    );
    sendToUser(otherMember(dm, req.user.id), {
      type: 'dm:read',
      dmId: dm.id,
      userId: req.user.id,
      at,
    });
    res.json({ ok: true });
  });

  router.post('/dms/:dmId/typing', requireAuth, async (req, res) => {
    if (!rateLimit(`dm-typing:${req.user.id}`, 90, 60_000))
      return fail(res, 429, 'Slow down a moment.');
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm) return fail(res, 404, 'Conversation not found.');
    sendToUser(otherMember(dm, req.user.id), {
      type: 'dm:typing',
      dmId: dm.id,
      userId: req.user.id,
      displayName: req.user.displayName,
    });
    res.json({ ok: true });
  });

  /* ---------------------------------------------------------------- reports */

  router.post('/reports', requireAuth, async (req, res) => {
    if (!rateLimit(`report:user:${req.user.id}`, 5, 60 * 60_000))
      return fail(res, 429, 'You have sent enough reports for now.');
    if (!rateLimit(`report:ip:${req.clientIp ?? 'unknown'}`, 20, 60 * 60_000))
      return fail(res, 429, 'You have sent enough reports for now.');

    const reason = String(req.body?.reason ?? '').trim().toLowerCase();
    if (!REPORT_REASONS.has(reason)) return fail(res, 400, 'Pick a reason from the list.');

    const rawNote = req.body?.note;
    const note =
      typeof rawNote === 'string'
        ? rawNote
            .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
            .trim()
            .slice(0, MAX_NOTE) || null
        : null;

    const userId = String(req.body?.userId ?? '').trim();
    const messageId = String(req.body?.messageId ?? '').trim();
    const dmMessageId = String(req.body?.dmMessageId ?? '').trim();
    if (!userId && !messageId && !dmMessageId) return fail(res, 400, 'Pick what to report.');

    let targetUserId = null;
    let guildId = null;

    if (messageId) {
      const row = await one('SELECT * FROM messages WHERE id = $1', [messageId]);
      if (!row) return fail(res, 404, 'Message not found.');
      const channel = await channelFor(row.channel_id, req.user.id);
      if (!channel) return fail(res, 404, 'Message not found.');
      targetUserId = row.author_id;
      guildId = channel.guild_id;
    }

    if (dmMessageId) {
      const row = await one('SELECT * FROM dm_messages WHERE id = $1', [dmMessageId]);
      if (!row) return fail(res, 404, 'Message not found.');
      if (!(await dmForUser(row.dm_id, req.user.id))) return fail(res, 404, 'Message not found.');
      targetUserId = row.author_id;
    }

    if (userId && userId !== targetUserId) {
      const target = await one('SELECT id FROM users WHERE id = $1', [userId]);
      if (!target) return fail(res, 404, 'No such person.');
      if (!targetUserId) targetUserId = target.id;
    }

    if (!targetUserId) return fail(res, 400, 'Pick what to report.');
    if (targetUserId === req.user.id) return fail(res, 400, 'You cannot report yourself.');

    // The same report twice in ten minutes is one report, not two.
    const already = await one(
      `SELECT 1 AS sent FROM reports
        WHERE reporter_id = $1 AND reason = $2 AND created_at > $3
          AND target_user_id IS NOT DISTINCT FROM $4
          AND message_id IS NOT DISTINCT FROM $5
          AND dm_message_id IS NOT DISTINCT FROM $6`,
      [
        req.user.id,
        reason,
        now() - 10 * 60_000,
        targetUserId,
        messageId || null,
        dmMessageId || null,
      ],
    );
    if (already) return res.json({ ok: true });

    await run(
      `INSERT INTO reports
         (id, reporter_id, target_user_id, message_id, dm_message_id, guild_id, reason, note, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        crypto.randomUUID(),
        req.user.id,
        targetUserId,
        messageId || null,
        dmMessageId || null,
        guildId,
        reason,
        note,
        now(),
      ],
    );
    res.status(201).json({ ok: true });
  });

  router.get('/reports/mine', requireAuth, async (req, res) => {
    const rows = await all(
      'SELECT id, reason, created_at FROM reports WHERE reporter_id = $1 ORDER BY created_at DESC LIMIT 50',
      [req.user.id],
    );
    res.json({
      reports: rows.map((row) => ({
        id: row.id,
        reason: row.reason,
        createdAt: row.created_at,
        status: 'received',
      })),
    });
  });

  // What this account has used against the limits, for the gauges in settings.
  // The numbers come from the tables, not from the in-memory limiter, so a
  // restart does not reset them.
  router.get('/limits', requireAuth, async (req, res) => {
    const at = Date.now();
    const [reportRow, contactRow, mediaRow, messageRow] = await Promise.all([
      one('SELECT COUNT(*)::int AS n FROM reports WHERE reporter_id = $1 AND created_at > $2', [
        req.user.id,
        at - 60 * 60_000,
      ]),
      one('SELECT COUNT(*)::int AS n FROM contact_messages WHERE user_id = $1 AND created_at > $2', [
        req.user.id,
        at - 24 * 60 * 60_000,
      ]),
      one('SELECT COUNT(*)::int AS n FROM media WHERE owner_id = $1 AND created_at > $2', [
        req.user.id,
        at - 60 * 60_000,
      ]),
      one('SELECT COUNT(*)::int AS n FROM messages WHERE author_id = $1 AND created_at > $2', [
        req.user.id,
        at - 60_000,
      ]),
    ]);

    const window = (id, label, used, limit, period) => ({
      id,
      label,
      used: Math.min(Math.max(Number(used ?? 0), 0), limit),
      limit,
      period,
    });

    res.json({
      windows: [
        // The message guard is 12 in ten seconds, which is 72 a minute.
        window('messages', 'Messages sent', messageRow?.n, 72, 'minute'),
        window('reports', 'Reports sent', reportRow?.n, 5, 'hour'),
        window('media', 'Pictures uploaded', mediaRow?.n, 20, 'hour'),
        window('contact', 'Messages to the operator', contactRow?.n, 3, 'day'),
      ],
    });
  });

  /* ------------------------------------------------------------ two factor auth */

  router.post('/2fa/setup', requireAuth, async (req, res) => {
    if (!rateLimit(`2fa-setup:${req.user.id}`, 10, 15 * 60_000))
      return fail(res, 429, 'Too many attempts. Wait a while.');
    const row = await one('SELECT * FROM users WHERE id = $1', [req.user.id]);
    const password = String(req.body?.password ?? '');
    if (!row || !verifyPassword(password.slice(0, 200), row.password_hash)) {
      return fail(res, 401, 'Wrong password.');
    }
    if (row.totp_enabled) return fail(res, 409, 'Two-factor is already on.');

    const secret = generateSecret();
    const codes = recoveryCodes();
    await run('UPDATE users SET totp_secret = $1, totp_enabled = false, recovery_codes = $2 WHERE id = $3', [
      secret,
      JSON.stringify(codes.map(hashRecovery)),
      row.id,
    ]);
    res.json({
      secret,
      otpauthUrl: otpauthUrl({ secret, account: row.username }),
      recoveryCodes: codes,
    });
  });

  router.post('/2fa/enable', requireAuth, async (req, res) => {
    if (!rateLimit(`2fa-enable:${req.user.id}`, 15, 15 * 60_000))
      return fail(res, 429, 'Too many attempts. Wait a while.');
    const row = await one('SELECT * FROM users WHERE id = $1', [req.user.id]);
    if (!row?.totp_secret) return fail(res, 400, 'Start the setup again.');
    if (!verifyTotp(row.totp_secret, String(req.body?.code ?? '')))
      return fail(res, 400, 'That code is wrong.');
    await run('UPDATE users SET totp_enabled = true WHERE id = $1', [row.id]);
    res.json({ ok: true, twoFactorEnabled: true });
  });

  router.post('/2fa/disable', requireAuth, async (req, res) => {
    if (!rateLimit(`2fa-disable:${req.user.id}`, 15, 15 * 60_000))
      return fail(res, 429, 'Too many attempts. Wait a while.');
    const row = await one('SELECT * FROM users WHERE id = $1', [req.user.id]);
    if (!row) return fail(res, 401, 'You are signed out.');
    const password = String(req.body?.password ?? '');
    if (!verifyPassword(password.slice(0, 200), row.password_hash))
      return fail(res, 401, 'Wrong password.');
    if (!(await acceptSecondFactor(row, String(req.body?.code ?? ''))))
      return fail(res, 400, 'That code is wrong.');
    await run(
      'UPDATE users SET totp_enabled = false, totp_secret = NULL, recovery_codes = NULL WHERE id = $1',
      [row.id],
    );
    res.json({ ok: true, twoFactorEnabled: false });
  });

  router.use((_req, res) => fail(res, 404, 'Not found.'));

  return router;
}
