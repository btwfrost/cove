// Developer routes for bots: create, edit, token, delete and server access.
import crypto from 'node:crypto';
import { all, one, run } from '../../db.mjs';
import { requireAuth } from '../../auth.mjs';
import { broadcastGuild, closeUserSockets } from '../../hub.mjs';
import { postEveryPeer } from '../../bus.mjs';
import { forgetMediaObject } from '../../mediaStore.mjs';
import { invalidateGuildCache } from '../../rooms.mjs';
import { hashBotToken, hashClientSecret, newBotToken, newClientSecret } from '../../bots.mjs';
import { intentNames, sanitizeIntents } from '../../botIntents.mjs';
import {
  BOT_COLUMNS,
  USERNAME,
  announceBotProfile,
  botView,
  cleanRedirectUris,
  cleanScopes,
  editBotProfile,
  looksOfficial,
  mayManage,
  ownBot,
  serversFor,
  text,
} from './shared.mjs';

export function registerDeveloperRoutes(router, deps) {
  const { fail, rateLimit, now } = deps;

  async function revokeBotGateway(botId, reason) {
    await run('DELETE FROM bot_gateway_events WHERE bot_id = $1', [botId]);
    await run('DELETE FROM bot_gateway_sessions WHERE bot_id = $1', [botId]);
    closeUserSockets(botId, reason);
    await postEveryPeer('/internal/revoke-user', { userId: botId }, { timeout: 2000, tries: 1 }).catch(
      () => undefined,
    );
  }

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
    const clientSecret = newClientSecret();
    const scopes = cleanScopes(req.body?.scopes);
    if (scopes.length === 0) return fail(res, 400, 'Pick at least one scope: read or write.');
    const parsedIntents = req.body?.intents === undefined
      ? { intents: 3 }
      : sanitizeIntents(req.body.intents);
    if (parsedIntents.error) return fail(res, 400, parsedIntents.error);
    const time = now();
    await run(
      `INSERT INTO users (id, username, display_name, password_hash, avatar_color, tag, status, created_at, is_bot)
       VALUES ($1, $2, $3, $4, '#7c9cff', $5, 'online', $6, TRUE)`,
      [id, username, name, `bot:${crypto.randomBytes(24).toString('hex')}`, String(Math.floor(1000 + Math.random() * 9000)), time],
    );
    await run(
      `INSERT INTO bots (user_id, owner_id, token_hash, created_at, scopes, intents, client_secret_hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        id,
        req.user.id,
        hashBotToken(token),
        time,
        scopes.join(','),
        parsedIntents.intents,
        hashClientSecret(clientSecret),
      ],
    );
    const row = await ownBot(id, req.user.id);
    res.status(201).json({ bot: botView(row), token, clientSecret });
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
    await revokeBotGateway(bot.user_id, 'bot token rotated');
    res.json({ token });
  });

  // OAuth2 install settings: the bot id is the client id. Redirect URIs must
  // be exact matches, and the secret is shown once at birth and on rotation.
  router.patch('/bots/:id/oauth', requireAuth, async (req, res) => {
    const bot = await ownBot(req.params.id, req.user.id);
    if (!bot) return fail(res, 404, 'No such bot.');
    if (!rateLimit(`bot-oauth:${bot.user_id}`, 30, 60_000)) {
      return fail(res, 429, 'Too many OAuth changes. Try again in a minute.');
    }
    const parsed = cleanRedirectUris(req.body?.redirectUris);
    if (parsed.error) return fail(res, 400, parsed.error);
    await run('UPDATE bots SET redirect_uris = $1::jsonb WHERE user_id = $2', [
      JSON.stringify(parsed.uris),
      bot.user_id,
    ]);
    const row = await ownBot(bot.user_id, req.user.id);
    res.json({ bot: { ...botView(row), servers: await serversFor(bot.user_id) } });
  });

  router.post('/bots/:id/secret', requireAuth, async (req, res) => {
    const bot = await ownBot(req.params.id, req.user.id);
    if (!bot) return fail(res, 404, 'No such bot.');
    if (!rateLimit(`bot-secret:${bot.user_id}`, 10, 60_000)) {
      return fail(res, 429, 'Too many secret changes. Try again in a minute.');
    }
    const clientSecret = newClientSecret();
    // A new secret also retires unused codes and older OAuth access tokens.
    await run('DELETE FROM bot_oauth_codes WHERE bot_id = $1 AND used_at IS NULL', [bot.user_id]);
    await run('DELETE FROM bot_oauth_tokens WHERE bot_id = $1', [bot.user_id]);
    await run('UPDATE bots SET client_secret_hash = $1 WHERE user_id = $2', [
      hashClientSecret(clientSecret),
      bot.user_id,
    ]);
    await revokeBotGateway(bot.user_id, 'bot secret rotated');
    res.json({ clientSecret });
  });

  router.patch('/bots/:id/intents', requireAuth, async (req, res) => {
    const bot = await ownBot(req.params.id, req.user.id);
    if (!bot) return fail(res, 404, 'No such bot.');
    const parsed = sanitizeIntents(req.body?.intents);
    if (parsed.error) return fail(res, 400, parsed.error);
    await run('UPDATE bots SET intents = $1 WHERE user_id = $2', [parsed.intents, bot.user_id]);
    const row = await ownBot(bot.user_id, req.user.id);
    res.json({
      bot: { ...botView(row), servers: await serversFor(bot.user_id) },
      intents: parsed.intents,
      names: intentNames(parsed.intents),
    });
  });

  router.delete('/bots/:id', requireAuth, async (req, res) => {
    const bot = await ownBot(req.params.id, req.user.id);
    if (!bot) return fail(res, 404, 'No such bot.');
    try {
      const guilds = await all('SELECT guild_id FROM guild_members WHERE user_id = $1', [
        bot.user_id,
      ]);
      await revokeBotGateway(bot.user_id, 'bot deleted');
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
}
