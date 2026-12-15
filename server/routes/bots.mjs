// Developer routes for bots, and the small API a bot uses with its token.
import crypto from 'node:crypto';
import { all, one, run } from '../db.mjs';
import { requireAuth } from '../auth.mjs';
import { broadcastChannel, broadcastGuild, sendToUser } from '../hub.mjs';
import { publicUser } from '../public.mjs';
import {
  BITS,
  guildAccess,
  needsAdminTwoFactor,
  channelAccess,
  viewableChannelIds,
} from '../perms.mjs';
import { cleanDisplayName } from '../names.mjs';
import { forgetMediaObject, saveMedia } from '../mediaStore.mjs';
import { invalidateGuildCache } from '../rooms.mjs';
import { botFromRequest, botPayload, botScopes, hashBotToken, newBotToken } from '../bots.mjs';

const USERNAME = /^[a-z0-9][a-z0-9._-]{2,23}$/;
// Names that look official. A bot must not pretend to be Cove or a moderator.
const RESERVED = new Set([
  'admin',
  'administrator',
  'cove',
  'support',
  'mod',
  'moderator',
  'system',
  'hunter',
  'grant',
  'owner',
  'staff',
  'team',
  'official',
  'covevoice',
  'operator',
  'staff',
]);
const MAX_CONTENT = 4000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A bot updates `last_used_at` on every call. A busy bot would turn that into
// two database writes a request, so the touch is shared by a whole minute.
const BOT_ACTIVITY_MS = 60_000;
const botActivity = new Map();

const BOT_COLUMNS = `u.id, b.user_id, b.owner_id, b.created_at, b.scopes,
  u.username, u.display_name, u.avatar_color, u.tag, u.status, u.bio,
  u.avatar_media_id, u.banner_media_id`;

function text(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);
}

// A name that reads as staff or as Cove itself is refused, in username or
// display name, however it is spaced or punctuated.
function looksOfficial(value) {
  const words = value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  if (!words) return false;
  if (words.startsWith('cove')) return true;
  return words.split(/ +/).some((word) => RESERVED.has(word));
}

function botView(row) {
  return {
    ...botPayload({ ...row, id: row.user_id ?? row.id }),
    ownerId: row.owner_id,
    createdAt: row.created_at,
    servers: [],
  };
}

/** Keeps only the two scopes the API knows, in a stable order. */
function cleanScopes(value) {
  // No value means an older client: keep the old behaviour, both scopes.
  if (value === undefined || value === null) return ['read', 'write'];
  const wanted = Array.isArray(value) ? value : String(value).split(',');
  const set = new Set(wanted.map((one) => String(one).trim()));
  return ['read', 'write'].filter((one) => set.has(one));
}

async function serversFor(botId) {
  return all(
    `SELECT g.id, g.name FROM guild_members m JOIN guilds g ON g.id = m.guild_id
      WHERE m.user_id = $1 ORDER BY g.name`,
    [botId],
  );
}

/** A caller may add a bot only where they manage the server and pass its 2FA rule. */
async function mayManage(guildId, user) {
  const access = await guildAccess(guildId, user.id, 'manageGuild');
  if (!access.ok) return { ok: false, status: access.status, error: access.error };
  const needsTwoFactor = await needsAdminTwoFactor(guildId, access, user);
  if (needsTwoFactor) return { ok: false, status: 403, error: needsTwoFactor };
  return { ok: true };
}

async function ownBot(botId, ownerId) {
  return one(
    `SELECT ${BOT_COLUMNS}
       FROM bots b JOIN users u ON u.id = b.user_id
      WHERE b.user_id = $1 AND b.owner_id = $2`,
    [botId, ownerId],
  );
}

async function botById(botId) {
  return one(
    `SELECT ${BOT_COLUMNS}
       FROM bots b JOIN users u ON u.id = b.user_id
      WHERE b.user_id = $1`,
    [botId],
  );
}

/** One profile edit, used by the owner route and the bot-token route. */
async function editBotProfile(bot, body, owners) {
  const sets = [];
  const params = [];
  const set = (column, value) => {
    params.push(value);
    sets.push(`${column} = $${params.length}`);
  };

  if (body?.displayName !== undefined) {
    const checked = cleanDisplayName(body.displayName);
    if (!checked.ok) return { status: 400, error: checked.error };
    if (looksOfficial(checked.value)) {
      return { status: 400, error: 'That name looks official. Pick another.' };
    }
    set('display_name', checked.value);
  }
  if (typeof body?.bio === 'string') set('bio', text(body.bio, 190) || null);

  const media = [];
  for (const [field, column, kind, allowed] of [
    ['avatarMediaId', 'avatar_media_id', 'avatar', ['avatar', 'bot-avatar']],
    ['bannerMediaId', 'banner_media_id', 'banner', ['banner', 'bot-banner']],
  ]) {
    if (!body || !(field in body)) continue;
    const value = body[field];
    if (value === null || value === '') {
      set(column, null);
      continue;
    }
    if (typeof value !== 'string' || !UUID.test(value)) {
      return { status: 400, error: 'That image is not valid.' };
    }
    set(column, value);
    media.push({ id: value, kind, allowed });
  }

  if (sets.length === 0) return { status: 400, error: 'Change something first.' };

  // One ownership check covers the avatar and the banner. A bot may point at a
  // picture its owner uploaded, which is how the owner sets it in the app;
  // the token route may also use a picture the bot uploaded itself.
  if (media.length > 0) {
    const rows = await all(
      'SELECT id, kind FROM media WHERE id = ANY($1::text[]) AND owner_id = ANY($2::text[])',
      [media.map((entry) => entry.id), owners],
    );
    const owned = new Map(rows.map((row) => [row.id, row.kind]));
    for (const entry of media) {
      const found = owned.get(entry.id);
      if (!found) return { status: 400, error: 'That image is not yours.' };
      if (!entry.allowed.includes(found)) {
        return { status: 400, error: `That image is not a bot ${entry.kind}.` };
      }
    }
  }

  const botId = bot.user_id ?? bot.id;
  params.push(botId);
  await run(
    `UPDATE users SET ${sets.join(', ')} WHERE id = $${params.length} AND is_bot = TRUE`,
    params,
  );
  return { bot: await botById(botId) };
}

/** Tell the servers that hold the bot about its new name, picture and bio. */
async function announceBotProfile(row) {
  if (!row) return;
  const guilds = await all('SELECT guild_id FROM guild_members WHERE user_id = $1', [row.user_id]);
  const user = publicUser(row);
  for (const entry of guilds) {
    await broadcastGuild(entry.guild_id, { type: 'user:update', user });
  }
  sendToUser(row.user_id, { type: 'user:update', user });
}

export function addBotRoutes(express, router, deps) {
  const { fail, rateLimit, now, shapeMessage, imageMime, MAX_IMAGE } = deps;

  /* ------------------------------------------------------------ developer */

  router.get('/bots', requireAuth, async (req, res) => {
    const rows = await all(
      `SELECT ${BOT_COLUMNS}
         FROM bots b JOIN users u ON u.id = b.user_id
        WHERE b.owner_id = $1 ORDER BY b.created_at`,
      [req.user.id],
    );
    // One query for every bot's servers, not one query per bot. The old loop
    // made a page of 20 bots send 20 extra statements before it could answer.
    const ids = rows.map((row) => row.user_id);
    const serverRows = ids.length
      ? await all(
          `SELECT m.user_id, g.id, g.name
             FROM guild_members m JOIN guilds g ON g.id = m.guild_id
            WHERE m.user_id = ANY($1::text[]) ORDER BY g.name`,
          [ids],
        )
      : [];
    const byBot = new Map();
    for (const entry of serverRows) {
      const list = byBot.get(entry.user_id) ?? [];
      list.push({ id: entry.id, name: entry.name });
      byBot.set(entry.user_id, list);
    }
    const bots = rows.map((row) => ({
      ...botView(row),
      servers: byBot.get(row.user_id) ?? [],
    }));
    res.json({
      bots,
      servers: await all(
        `SELECT g.id, g.name FROM guilds g JOIN guild_members m ON m.guild_id = g.id
          WHERE m.user_id = $1 AND m.role IN ('owner','admin') ORDER BY g.name`,
        [req.user.id],
      ),
    });
  });

  router.post('/bots', requireAuth, async (req, res) => {
    const name = text(req.body?.name, 40);
    const username = text(req.body?.username, 24).toLowerCase();
    if (name.length < 1) return fail(res, 400, 'Give the bot a name.');
    if (!USERNAME.test(username)) {
      return fail(res, 400, 'Use 3 to 24 letters, numbers, dots, dashes or underscores.');
    }
    if (looksOfficial(username)) return fail(res, 400, 'That username is reserved.');
    if (looksOfficial(name)) return fail(res, 400, 'That name looks official. Pick another.');
    if (!rateLimit(`bot-create:${req.user.id}`, 10, 60 * 60_000)) {
      return fail(res, 429, 'Too many bots. Try again later.');
    }
    const taken = await one('SELECT 1 AS n FROM users WHERE lower(username) = $1', [username]);
    if (taken) return fail(res, 409, 'That username is taken.');
    if (String(req.body?.password ?? '') !== '') return fail(res, 400, 'Bad request.');

    const id = crypto.randomUUID();
    const token = newBotToken();
    const scopes = cleanScopes(req.body?.scopes);
    if (scopes.length === 0) return fail(res, 400, 'Pick at least one scope: read or write.');
    const time = now();
    await run(
      `INSERT INTO users (id, username, display_name, password_hash, avatar_color, tag, status, created_at, is_bot)
       VALUES ($1, $2, $3, $4, '#7c9cff', $5, 'online', $6, TRUE)`,
      [id, username, name, `bot:${crypto.randomBytes(24).toString('hex')}`, String(Math.floor(1000 + Math.random() * 9000)), time],
    );
    await run(
      'INSERT INTO bots (user_id, owner_id, token_hash, created_at, scopes) VALUES ($1, $2, $3, $4, $5)',
      [id, req.user.id, hashBotToken(token), time, scopes.join(',')],
    );
    const row = await ownBot(id, req.user.id);
    res.status(201).json({ bot: botView(row), token });
  });

  router.patch('/bots/:id', requireAuth, async (req, res) => {
    const bot = await ownBot(req.params.id, req.user.id);
    if (!bot) return fail(res, 404, 'No such bot.');
    if (!rateLimit(`bot-profile:${bot.user_id}`, 30, 60_000)) {
      return fail(res, 429, 'Too many profile changes. Try again in a minute.');
    }
    try {
      const result = await editBotProfile(bot, req.body, [req.user.id]);
      if (result.error) return fail(res, result.status, result.error);
      await announceBotProfile(result.bot);
      res.json({
        bot: { ...botView(result.bot), servers: await serversFor(bot.user_id) },
      });
    } catch (error) {
      console.error('[bots] profile', error.message);
      fail(res, 500, 'Could not save the bot profile.');
    }
  });

  router.post('/bots/:id/token', requireAuth, async (req, res) => {
    const bot = await ownBot(req.params.id, req.user.id);
    if (!bot) return fail(res, 404, 'No such bot.');
    const token = newBotToken();
    await run('UPDATE bots SET token_hash = $1 WHERE user_id = $2', [
      hashBotToken(token),
      bot.user_id,
    ]);
    res.json({ token });
  });

  router.delete('/bots/:id', requireAuth, async (req, res) => {
    const bot = await ownBot(req.params.id, req.user.id);
    if (!bot) return fail(res, 404, 'No such bot.');
    try {
      const guilds = await all('SELECT guild_id FROM guild_members WHERE user_id = $1', [
        bot.user_id,
      ]);
      // A bot's messages must stay readable. Deleting the user row would
      // cascade them away, so revoke the bot row and turn the account into a
      // name on old messages: no token, no servers, no bio and no pictures.
      await run('DELETE FROM bots WHERE user_id = $1', [bot.user_id]);
      const retiredName = `dbot_${bot.user_id.replace(/-/g, '').slice(0, 12)}`;
      await run(
        `UPDATE users
            SET username = $2, bio = NULL, avatar_media_id = NULL,
                banner_media_id = NULL, status = 'offline'
          WHERE id = $1`,
        [bot.user_id, retiredName],
      );
      await run('DELETE FROM guild_member_roles WHERE user_id = $1', [bot.user_id]);
      await run('DELETE FROM guild_members WHERE user_id = $1', [bot.user_id]);

      // Remove this bot's uploads and any unreferenced bot pictures its owner
      // uploaded. A picture still used by another bot is kept. The bucket
      // object goes before the row, and a failed delete leaves the row for
      // the daily prune instead of losing the only pointer to the object.
      const uploads = await all(
        `SELECT id, url FROM media
          WHERE owner_id = ANY($1::text[])
            AND kind IN ('bot-avatar', 'bot-banner')
            AND NOT EXISTS (
              SELECT 1 FROM users
               WHERE avatar_media_id = media.id OR banner_media_id = media.id
            )`,
        [[bot.user_id, bot.owner_id]],
      );
      for (const upload of uploads) {
        try {
          await forgetMediaObject(upload);
          await run('DELETE FROM media WHERE id = $1', [upload.id]);
        } catch {
          /* the daily prune retries */
        }
      }

      invalidateGuildCache(bot.user_id);
      for (const entry of guilds) {
        await broadcastGuild(entry.guild_id, { type: 'guild:members', guildId: entry.guild_id });
      }
      res.status(204).end();
    } catch (error) {
      console.error('[bots] delete', error.message);
      fail(res, 500, 'Could not delete the bot.');
    }
  });

  router.post('/bots/:id/servers', requireAuth, async (req, res) => {
    const bot = await ownBot(req.params.id, req.user.id);
    if (!bot) return fail(res, 404, 'No such bot.');
    const guildId = String(req.body?.guildId ?? '');
    const manage = await mayManage(guildId, req.user);
    if (!manage.ok) return fail(res, manage.status, manage.error);
    await run(
      "INSERT INTO guild_members (guild_id, user_id, role, joined_at) VALUES ($1, $2, 'member', $3) ON CONFLICT DO NOTHING",
      [guildId, bot.user_id, now()],
    );
    invalidateGuildCache(bot.user_id);
    await broadcastGuild(guildId, { type: 'guild:members', guildId });
    res.json({ servers: await serversFor(bot.user_id) });
  });

  router.delete('/bots/:id/servers/:guildId', requireAuth, async (req, res) => {
    const bot = await ownBot(req.params.id, req.user.id);
    if (!bot) return fail(res, 404, 'No such bot.');
    const manage = await mayManage(req.params.guildId, req.user);
    if (!manage.ok) return fail(res, manage.status, manage.error);
    await run('DELETE FROM guild_members WHERE guild_id = $1 AND user_id = $2', [
      req.params.guildId,
      bot.user_id,
    ]);
    invalidateGuildCache(bot.user_id);
    await broadcastGuild(req.params.guildId, {
      type: 'guild:members',
      guildId: req.params.guildId,
    });
    res.json({ servers: await serversFor(bot.user_id) });
  });

  /* ----------------------------------------------------------------- token */

  async function withBot(req, res, next) {
    const bot = await botFromRequest(req).catch(() => null);
    if (!bot) return fail(res, 401, 'Bad bot token.');
    req.bot = bot;
    const time = now();
    // A polling bot calls this route many times a minute. The owner UI only
    // needs a recent time, so one statement a minute is enough. A CTE keeps
    // both timestamps in that one statement instead of two.
    const last = botActivity.get(bot.id) ?? 0;
    if (time - last >= BOT_ACTIVITY_MS) {
      if (botActivity.size > 10_000) botActivity.clear();
      botActivity.set(bot.id, time);
      void run(
        `WITH touched AS (
           UPDATE bots SET last_used_at = $1 WHERE user_id = $2 RETURNING user_id
         )
         UPDATE users SET last_seen = $1 WHERE id = $2`,
        [time, bot.id],
      ).catch(() => undefined);
    }
    next();
  }

  router.use('/bot', withBot);

  /** A token can be read-only or write-only; the route says which it needs. */
  function needs(scope) {
    return (req, res, next) => {
      if (!botScopes(req.bot).includes(scope)) {
        return fail(res, 403, `This bot token does not have the ${scope} scope.`);
      }
      next();
    };
  }

  router.get('/bot/me', needs('read'), async (req, res) => {
    res.json({ bot: botPayload(req.bot), guilds: await serversFor(req.bot.id) });
  });

  // A bot token can update the same profile fields as its owner. Display name,
  // bio and pictures are public; scopes, ownership and username stay fixed.
  router.patch('/bot/me', needs('write'), async (req, res) => {
    if (!rateLimit(`bot-self-profile:${req.bot.id}`, 30, 60_000)) {
      return fail(res, 429, 'Too many profile changes. Try again in a minute.');
    }
    try {
      const result = await editBotProfile(req.bot, req.body, [req.bot.owner_id, req.bot.id]);
      if (result.error) return fail(res, result.status, result.error);
      await announceBotProfile(result.bot);
      res.json({ bot: botPayload(result.bot) });
    } catch (error) {
      console.error('[bots] self profile', error.message);
      fail(res, 500, 'Could not save the bot profile.');
    }
  });

  // A token can upload its own picture or banner, then point the profile at
  // the returned id. This is the missing half of Discord-style bot profiles:
  // the bot can change its appearance without its owner's browser session.
  router.post(
    '/bot/media',
    needs('write'),
    // Rate limit, kind and size cap run before the image bytes are buffered.
    (req, res, next) => {
      if (!rateLimit(`bot-media:${req.bot.id}`, 20, 60 * 60_000)) {
        return fail(res, 429, 'Too many uploads. Try again later.');
      }
      const kind = String(req.query.kind ?? '');
      if (kind !== 'bot-avatar' && kind !== 'bot-banner') {
        return fail(res, 400, 'Pick bot-avatar or bot-banner.');
      }
      const stated = Number(req.headers['content-length'] ?? 0);
      if (Number.isFinite(stated) && stated > MAX_IMAGE) {
        return fail(res, 413, 'That image is too large. Keep it under 10 MB.');
      }
      return express.raw({
        type: ['image/*', 'application/octet-stream'],
        limit: MAX_IMAGE,
      })(req, res, (error) => {
        if (!error) return next();
        if (error?.type === 'entity.too.large' || error?.status === 413) {
          return fail(res, 413, 'That image is too large. Keep it under 10 MB.');
        }
        return next(error);
      });
    },
    async (req, res) => {
      const kind = String(req.query.kind ?? '');
      const body = Buffer.isBuffer(req.body) ? req.body : null;
      if (!body || body.length === 0) return fail(res, 400, 'Send a file.');
      if (body.length > MAX_IMAGE) {
        return fail(res, 413, 'That image is too large. Keep it under 10 MB.');
      }
      const mime = imageMime(body);
      if (!mime) return fail(res, 415, 'Use a PNG, JPEG, WebP or GIF image.');
      const id = crypto.randomUUID();
      await saveMedia({
        id,
        ownerId: req.bot.id,
        kind,
        mime,
        bytes: body,
        createdAt: now(),
      });
      res.status(201).json({ media: { id, url: `/api/media/${id}`, mime } });
    },
  );

  router.get('/bot/guilds', needs('read'), async (req, res) => {
    res.json({ guilds: await serversFor(req.bot.id) });
  });

  router.get('/bot/guilds/:guildId/channels', needs('read'), async (req, res) => {
    if (!(await mayViewGuild(req.params.guildId, req.bot.id))) return fail(res, 404, 'No such server.');
    const rows = await all(
      "SELECT id, name, type, topic FROM channels WHERE guild_id = $1 AND type = 'text' ORDER BY position, created_at",
      [req.params.guildId],
    );
    const visible = await viewableChannelIds(
      rows.map((row) => row.id),
      req.params.guildId,
      req.bot.id,
    );
    const channels = rows
      .filter((row) => visible.has(row.id))
      .map((row) => ({ id: row.id, name: row.name, topic: row.topic ?? '' }));
    res.json({ channels });
  });

  router.get('/bot/channels/:channelId/messages', needs('read'), async (req, res) => {
    const channel = await one('SELECT * FROM channels WHERE id = $1', [req.params.channelId]);
    if (!channel || channel.type !== 'text' || !(await mayViewGuild(channel.guild_id, req.bot.id))) {
      return fail(res, 404, 'No such channel.');
    }
    const view = await channelAccess(channel.id, channel.guild_id, req.bot.id, 'viewChannel');
    if (!view.ok) return fail(res, 403, 'The bot cannot read that channel.');
    const after = Number(req.query.after) || 0;
    const rows = await all(
      `SELECT m.*, u.display_name FROM messages m JOIN users u ON u.id = m.author_id
        WHERE m.channel_id = $1 AND m.created_at > $2 ORDER BY m.created_at ASC LIMIT 50`,
      [channel.id, after],
    );
    res.json({
      messages: rows.map((row) => ({
        id: row.id,
        channelId: row.channel_id,
        authorId: row.author_id,
        authorName: row.display_name,
        content: row.content,
        createdAt: row.created_at,
      })),
    });
  });

  router.post('/bot/channels/:channelId/messages', needs('write'), async (req, res) => {
    const content = text(req.body?.content, MAX_CONTENT);
    if (!content) return fail(res, 400, 'Write a message.');
    if (!rateLimit(`bot-send:${req.bot.id}`, 30, 10_000)) {
      return fail(res, 429, 'Slow down.');
    }
    const channel = await one('SELECT * FROM channels WHERE id = $1', [req.params.channelId]);
    if (!channel || channel.type !== 'text' || !(await mayViewGuild(channel.guild_id, req.bot.id))) {
      return fail(res, 404, 'No such channel.');
    }
    const access = await channelAccess(channel.id, channel.guild_id, req.bot.id, 'sendMessages');
    if (!access.ok) return fail(res, 403, 'The bot cannot write in that channel.');
    if (/@(everyone|here)\b/i.test(content) && (access.bits & BITS.mentionEveryone) === 0) {
      return fail(res, 403, 'This bot cannot ping everyone in this server.');
    }
    // A timeout covers the bot's own account and the person who runs it. A
    // bot must not become a side door around a moderator's decision.
    const timedOut = await one(
      `SELECT 1 AS n FROM guild_timeouts
        WHERE guild_id = $1 AND user_id IN ($2, $3) AND until > $4 LIMIT 1`,
      [channel.guild_id, req.bot.id, req.bot.owner_id, now()],
    );
    if (timedOut) return fail(res, 403, 'This bot is timed out in that server.');
    const id = crypto.randomUUID();
    const createdAt = now();
    await run(
      'INSERT INTO messages (id, channel_id, author_id, content, created_at) VALUES ($1, $2, $3, $4, $5)',
      [id, channel.id, req.bot.id, content, createdAt],
    );
    const message = shapeMessage(
      { id, channel_id: channel.id, author_id: req.bot.id, content, created_at: createdAt },
      [],
      {},
    );
    await broadcastChannel(channel.id, channel.guild_id, {
      type: 'message:create',
      message,
      author: publicUser(req.bot),
    });
    res.status(201).json({ message });
  });

  async function mayViewGuild(guildId, userId) {
    const row = await one('SELECT 1 AS n FROM guild_members WHERE guild_id = $1 AND user_id = $2', [
      guildId,
      userId,
    ]);
    return Boolean(row);
  }
}
