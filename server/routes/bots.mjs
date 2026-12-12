// Developer routes for bots, and the small API a bot uses with its token.
import crypto from 'node:crypto';
import { all, one, run } from '../db.mjs';
import { requireAuth } from '../auth.mjs';
import { broadcastChannel, broadcastGuild } from '../hub.mjs';
import { publicUser } from '../public.mjs';
import { channelAccess, ROLE_ADMIN, ROLE_OWNER } from '../perms.mjs';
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

function text(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);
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

/** A caller may add a bot only where they run the server. */
async function mayManage(guildId, userId) {
  const row = await one('SELECT role FROM guild_members WHERE guild_id = $1 AND user_id = $2', [
    guildId,
    userId,
  ]);
  return row && (row.role === ROLE_OWNER || row.role === ROLE_ADMIN);
}

async function ownBot(botId, ownerId) {
  return one(
    `SELECT b.user_id, b.owner_id, b.created_at, b.scopes, u.username, u.display_name, u.avatar_color, u.tag
       FROM bots b JOIN users u ON u.id = b.user_id
      WHERE b.user_id = $1 AND b.owner_id = $2`,
    [botId, ownerId],
  );
}

export function addBotRoutes(router, deps) {
  const { fail, rateLimit, now, shapeMessage } = deps;

  /* ------------------------------------------------------------ developer */

  router.get('/bots', requireAuth, async (req, res) => {
    const rows = await all(
      `SELECT b.user_id, b.owner_id, b.created_at, b.scopes, u.username, u.display_name, u.avatar_color, u.tag
         FROM bots b JOIN users u ON u.id = b.user_id
        WHERE b.owner_id = $1 ORDER BY b.created_at`,
      [req.user.id],
    );
    const bots = [];
    for (const row of rows) bots.push({ ...botView(row), servers: await serversFor(row.user_id) });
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
    const guilds = await all('SELECT guild_id FROM guild_members WHERE user_id = $1', [bot.user_id]);
    await run('DELETE FROM users WHERE id = $1', [bot.user_id]);
    invalidateGuildCache(bot.user_id);
    for (const entry of guilds) {
      await broadcastGuild(entry.guild_id, { type: 'guild:members', guildId: entry.guild_id });
    }
    res.status(204).end();
  });

  router.post('/bots/:id/servers', requireAuth, async (req, res) => {
    const bot = await ownBot(req.params.id, req.user.id);
    if (!bot) return fail(res, 404, 'No such bot.');
    const guildId = String(req.body?.guildId ?? '');
    if (!(await mayManage(guildId, req.user.id))) {
      return fail(res, 403, 'Only the owner or an admin of that server can add bots.');
    }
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
    if (!(await mayManage(req.params.guildId, req.user.id))) {
      return fail(res, 403, 'Only the owner or an admin of that server can remove bots.');
    }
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
    void run('UPDATE bots SET last_used_at = $1 WHERE user_id = $2', [time, bot.id]).catch(
      () => undefined,
    );
    void run('UPDATE users SET last_seen = $1 WHERE id = $2', [time, bot.id]).catch(
      () => undefined,
    );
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

  router.get('/bot/guilds', needs('read'), async (req, res) => {
    res.json({ guilds: await serversFor(req.bot.id) });
  });

  router.get('/bot/guilds/:guildId/channels', needs('read'), async (req, res) => {
    if (!(await mayViewGuild(req.params.guildId, req.bot.id))) return fail(res, 404, 'No such server.');
    const rows = await all(
      "SELECT id, name, type, topic FROM channels WHERE guild_id = $1 AND type = 'text' ORDER BY position, created_at",
      [req.params.guildId],
    );
    const channels = [];
    for (const row of rows) {
      const access = await channelAccess(row.id, req.params.guildId, req.bot.id, 'viewChannel');
      if (access.ok) channels.push({ id: row.id, name: row.name, topic: row.topic ?? '' });
    }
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

  // A name that reads as staff or as Cove itself is refused, in username or
  // display name, however it is spaced or punctuated.
  function looksOfficial(value) {
    const words = value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    if (!words) return false;
    if (words.startsWith('cove')) return true;
    return words.split(/ +/).some((word) => RESERVED.has(word));
  }

  async function mayViewGuild(guildId, userId) {
    const row = await one('SELECT 1 AS n FROM guild_members WHERE guild_id = $1 AND user_id = $2', [
      guildId,
      userId,
    ]);
    return Boolean(row);
  }
}
