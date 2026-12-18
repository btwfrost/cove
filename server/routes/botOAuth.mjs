// OAuth2 bot install: a server manager approves a bot, then the bot's backend
// swaps a one-time code for an access token.
import crypto from 'node:crypto';
import { all, one, run, tx } from '../db.mjs';
import { requireAuth } from '../auth.mjs';
import { broadcastGuild } from '../hub.mjs';
import { mediaUrl } from '../public.mjs';
import { invalidateGuildCache } from '../rooms.mjs';
import { botScopes, hashClientSecret, newOAuthAccessToken } from '../bots.mjs';
import { mayManage, parseRedirectUris } from './bots/shared.mjs';

const INSTALL_SCOPES = ['bot', 'commands'];
const CODE_TTL_MS = 10 * 60_000;
const TOKEN_TTL_MS = 30 * 24 * 60 * 60_000;

function hashValue(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function sameText(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function parseScopes(raw) {
  let items;
  if (raw === undefined || raw === null || raw === '') items = ['bot'];
  else if (Array.isArray(raw)) items = raw.map((one) => String(one));
  else items = String(raw).split(/[\s,]+/);
  const scopes = [];
  for (const item of items) {
    const name = item.trim().toLowerCase();
    if (!name) continue;
    if (!INSTALL_SCOPES.includes(name)) {
      return { error: `Unknown scope: ${name}. Use bot and optionally commands.` };
    }
    if (!scopes.includes(name)) scopes.push(name);
  }
  if (scopes.length === 0) return { error: 'Pick a scope: bot.' };
  if (!scopes.includes('bot')) return { error: 'The bot scope is required to install a bot.' };
  return { scopes };
}

function botSummary(bot) {
  return {
    id: bot.user_id,
    username: bot.username,
    displayName: bot.display_name ?? bot.username,
    avatarUrl: mediaUrl(bot.avatar_media_id),
    bio: bot.bio ?? null,
    scopes: botScopes(bot),
  };
}

export function addBotOAuthRoutes(express, router, deps) {
  const { fail, rateLimit, now } = deps;

  async function manageGuilds(userId) {
    return all(
      `SELECT g.id, g.name FROM guilds g JOIN guild_members m ON m.guild_id = g.id
        WHERE m.user_id = $1 AND m.role IN ('owner','admin') ORDER BY g.name`,
      [userId],
    );
  }

  async function validateRequest(input, user) {
    const clientId = String(input.clientId ?? input.client_id ?? '').trim();
    if (!clientId) return { status: 400, error: 'Pick a bot with client_id.' };
    const bot = await one(
      `SELECT b.user_id, b.owner_id, b.scopes, b.client_secret_hash, b.redirect_uris,
              u.username, u.display_name, u.avatar_media_id, u.bio
         FROM bots b JOIN users u ON u.id = b.user_id AND u.is_bot = TRUE
        WHERE b.user_id = $1`,
      [clientId],
    );
    if (!bot) return { status: 404, error: 'No such bot.' };
    const responseType = String(input.responseType ?? input.response_type ?? 'code');
    if (responseType !== 'code') {
      return { status: 400, error: 'Only response_type=code is supported.' };
    }
    const parsedScopes = parseScopes(input.scopes ?? input.scope);
    if (parsedScopes.error) return { status: 400, error: parsedScopes.error };
    const redirectUri = String(input.redirectUri ?? input.redirect_uri ?? '').trim();
    if (!redirectUri) return { status: 400, error: 'Pick a redirect_uri.' };
    const registered = parseRedirectUris(bot.redirect_uris);
    if (!registered.includes(redirectUri)) {
      return { status: 400, error: 'That redirect_uri is not registered for this bot.' };
    }
    const stateRaw = input.state ?? '';
    if (typeof stateRaw !== 'string' || stateRaw.length > 300) {
      return { status: 400, error: 'state must be text up to 300 characters.' };
    }
    const guildIdRaw = input.guildId ?? input.guild_id ?? '';
    if (typeof guildIdRaw !== 'string') return { status: 400, error: 'Bad server id.' };
    const guildId = guildIdRaw.trim();
    const guilds = await manageGuilds(user.id);
    if (guildId && !guilds.some((guild) => guild.id === guildId)) {
      return { status: 403, error: 'You cannot manage that server.' };
    }
    return {
      bot,
      scopes: parsedScopes.scopes,
      redirectUri,
      state: stateRaw,
      guildId: guildId || null,
      guilds,
    };
  }

  // Lets the sign-in page show the bot, the scopes and the server picker.
  router.get('/oauth2/authorize', requireAuth, async (req, res) => {
    const checked = await validateRequest(
      {
        clientId: req.query.client_id ?? req.query.clientId,
        redirectUri: req.query.redirect_uri ?? req.query.redirectUri,
        responseType: req.query.response_type ?? req.query.responseType,
        scopes: req.query.scope ?? req.query.scopes,
        state: req.query.state,
        guildId: req.query.guild_id ?? req.query.guildId,
      },
      req.user,
    );
    if (checked.error) return fail(res, checked.status, checked.error);
    res.json({
      bot: botSummary(checked.bot),
      scopes: checked.scopes,
      redirectUri: checked.redirectUri,
      state: checked.state,
      guildId: checked.guildId,
      guilds: checked.guilds,
    });
  });

  // Adds the bot to the picked server and returns the redirect URL with a
  // one-time code. The user must manage the server (and pass its 2FA rule).
  router.post('/oauth2/authorize', requireAuth, async (req, res) => {
    if (!rateLimit(`oauth-authorize:${req.user.id}`, 30, 10 * 60_000)) {
      return fail(res, 429, 'Too many bot installs. Try again later.');
    }
    const checked = await validateRequest(
      {
        clientId: req.body?.clientId ?? req.body?.client_id,
        redirectUri: req.body?.redirectUri ?? req.body?.redirect_uri,
        responseType: req.body?.responseType ?? req.body?.response_type,
        scopes: req.body?.scopes ?? req.body?.scope,
        state: req.body?.state,
        guildId: req.body?.guildId ?? req.body?.guild_id,
      },
      req.user,
    );
    if (checked.error) return fail(res, checked.status, checked.error);
    if (!checked.guildId) return fail(res, 400, 'Pick a server to add the bot.');
    const manage = await mayManage(checked.guildId, req.user);
    if (!manage.ok) return fail(res, manage.status, manage.error);
    const botId = checked.bot.user_id;
    const existing = await one(
      'SELECT 1 AS n FROM guild_members WHERE guild_id = $1 AND user_id = $2',
      [checked.guildId, botId],
    );
    if (!existing) {
      await run(
        "INSERT INTO guild_members (guild_id, user_id, role, joined_at) VALUES ($1, $2, 'member', $3) ON CONFLICT DO NOTHING",
        [checked.guildId, botId, now()],
      );
      invalidateGuildCache(botId);
      await broadcastGuild(checked.guildId, { type: 'guild:members', guildId: checked.guildId });
    }
    const time = now();
    await run('DELETE FROM bot_oauth_codes WHERE expires_at < $1', [time]).catch(() => undefined);
    const code = `cove_oc_${crypto.randomBytes(32).toString('base64url')}`;
    await run(
      `INSERT INTO bot_oauth_codes
         (code_hash, bot_id, user_id, guild_id, redirect_uri, scopes, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        hashValue(code),
        botId,
        req.user.id,
        checked.guildId,
        checked.redirectUri,
        checked.scopes.join(' '),
        time,
        time + CODE_TTL_MS,
      ],
    );
    const url = new URL(checked.redirectUri);
    url.searchParams.set('code', code);
    if (checked.state) url.searchParams.set('state', checked.state);
    res.json({
      ok: true,
      redirectUrl: url.toString(),
      botId,
      guildId: checked.guildId,
      scopes: checked.scopes,
      alreadyInstalled: Boolean(existing),
    });
  });

  // Swaps a one-time code for a Bearer token. The bot is authenticated with
  // its client id and client secret, in the body or in Basic auth.
  router.post('/oauth2/token', express.urlencoded({ extended: false, limit: '16kb' }), async (req, res) => {
    const address = req.ip ?? req.socket?.remoteAddress ?? 'unknown';
    if (!rateLimit(`oauth-token:${address}`, 120, 60_000)) {
      return fail(res, 429, 'Too many token requests. Try again later.');
    }
    let clientId = typeof req.body?.client_id === 'string' ? req.body.client_id : '';
    let clientSecret = typeof req.body?.client_secret === 'string' ? req.body.client_secret : '';
    const header = String(req.headers.authorization ?? '');
    const basic = /^Basic\s+(\S+)$/i.exec(header);
    if ((!clientId || !clientSecret) && basic) {
      try {
        const decoded = Buffer.from(basic[1], 'base64').toString('utf8');
        const split = decoded.indexOf(':');
        if (split > 0) {
          clientId = clientId || decoded.slice(0, split);
          clientSecret = clientSecret || decoded.slice(split + 1);
        }
      } catch {
        /* bad Basic header counts as missing credentials */
      }
    }
    if (!clientId || !clientSecret) {
      return fail(res, 401, 'Bad client credentials.');
    }
    const bot = await one(
      `SELECT b.user_id, b.scopes, b.client_secret_hash
         FROM bots b JOIN users u ON u.id = b.user_id AND u.is_bot = TRUE
        WHERE b.user_id = $1`,
      [clientId],
    );
    if (
      !bot ||
      !bot.client_secret_hash ||
      !sameText(hashClientSecret(clientSecret), bot.client_secret_hash)
    ) {
      return fail(res, 401, 'Bad client credentials.');
    }
    if (String(req.body?.grant_type ?? '') !== 'authorization_code') {
      return fail(res, 400, 'Use grant_type=authorization_code.');
    }
    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
    const redirectUri = typeof req.body?.redirect_uri === 'string' ? req.body.redirect_uri.trim() : '';
    if (!code || !redirectUri) return fail(res, 400, 'Send code and redirect_uri.');
    const codeHash = hashValue(code);
    const row = await one(
      `SELECT c.*, b.scopes AS bot_scopes
         FROM bot_oauth_codes c JOIN bots b ON b.user_id = c.bot_id
        WHERE c.code_hash = $1`,
      [codeHash],
    );
    if (!row || row.bot_id !== clientId || row.redirect_uri !== redirectUri) {
      return fail(res, 400, 'That code is not valid.');
    }
    if (row.used_at) return fail(res, 400, 'That code was already used.');
    const time = now();
    if (Number(row.expires_at) <= time) return fail(res, 410, 'That code has expired.');
    const accessToken = newOAuthAccessToken();
    const apiScopes = botScopes({ scopes: row.bot_scopes });
    let used = false;
    await tx(async (client) => {
      const claimed = await client.query(
        `UPDATE bot_oauth_codes SET used_at = $1
          WHERE code_hash = $2 AND used_at IS NULL AND expires_at > $1
          RETURNING code_hash`,
        [time, codeHash],
      );
      if (claimed.rowCount === 0) return;
      used = true;
      await client.query(
        `INSERT INTO bot_oauth_tokens (token_hash, bot_id, scopes, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [hashValue(accessToken), clientId, apiScopes.join(','), time, time + TOKEN_TTL_MS],
      );
    });
    if (!used) return fail(res, 400, 'That code was already used.');
    res.json({
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: Math.floor(TOKEN_TTL_MS / 1000),
      scope: row.scopes,
    });
  });
}
