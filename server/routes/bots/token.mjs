// Bot token API: profile, media upload and channel reads/writes.
import crypto from 'node:crypto';
import { all, one, run, tx } from '../../db.mjs';
import { broadcastChannel } from '../../hub.mjs';
import { publicUser } from '../../public.mjs';
import { BITS, channelAccess, viewableChannelIds } from '../../perms.mjs';
import { saveMedia } from '../../mediaStore.mjs';
import { sanitizeEmbeds, embedsFromRow } from '../../embeds.mjs';
import { botFromRequest, botPayload, botScopes } from '../../bots.mjs';
import { intentNames, sanitizeIntents } from '../../botIntents.mjs';
import { componentsFromRow, sanitizeComponents } from '../../components.mjs';
import {
  COMMAND_NAME,
  MAX_BOT_COMMANDS,
  respondToInteraction,
  sanitizeCommandOptions,
  submitAutocomplete,
} from '../../botCommands.mjs';
import {
  BOT_ACTIVITY_MS,
  MAX_CONTENT,
  announceBotProfile,
  botActivity,
  editBotProfile,
  serversFor,
  text,
} from './shared.mjs';

async function mayViewGuild(guildId, userId) {
  const row = await one('SELECT 1 AS n FROM guild_members WHERE guild_id = $1 AND user_id = $2', [
    guildId,
    userId,
  ]);
  return Boolean(row);
}

function parseOptions(raw) {
  if (!raw) return [];
  let list = raw;
  if (typeof raw === 'string') {
    try {
      list = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  return Array.isArray(list) ? list : [];
}

export function registerTokenRoutes(express, router, deps) {
  const { fail, rateLimit, now, shapeMessage, imageMime, MAX_IMAGE } = deps;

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

  // Gateway slash commands the bot registers for every server it is in.
  router.get('/bot/commands', needs('read'), async (req, res) => {
    const rows = await all(
      'SELECT name, description, options FROM bot_commands WHERE bot_id = $1 ORDER BY name ASC',
      [req.bot.id],
    );
    res.json({
      commands: rows.map((row) => ({
        name: row.name,
        description: row.description,
        options: parseOptions(row.options),
      })),
    });
  });

  router.put('/bot/commands', needs('write'), async (req, res) => {
    if (!rateLimit(`bot-commands:${req.bot.id}`, 20, 60_000)) {
      return fail(res, 429, 'Too many command changes. Try again in a minute.');
    }
    const input = Array.isArray(req.body?.commands) ? req.body.commands : null;
    if (!input || input.length > MAX_BOT_COMMANDS) {
      return fail(res, 400, `List up to ${MAX_BOT_COMMANDS} commands.`);
    }
    const commands = [];
    const names = new Set();
    for (const item of input) {
      const name = String(item?.name ?? '').trim().toLowerCase();
      if (!COMMAND_NAME.test(name)) {
        return fail(res, 400, 'Command names use 1 to 32 lowercase letters, numbers, dashes or underscores.');
      }
      if (names.has(name)) return fail(res, 400, `The command /${name} is listed twice.`);
      const description = text(item?.description, 100);
      if (!description) return fail(res, 400, `Give /${name} a short description.`);
      const parsedOptions = sanitizeCommandOptions(item?.options);
      if (parsedOptions.error) return fail(res, 400, parsedOptions.error);
      names.add(name);
      commands.push({ name, description, options: parsedOptions.options });
    }
    const stamp = now();
    await tx(async (client) => {
      await client.query('DELETE FROM bot_commands WHERE bot_id = $1', [req.bot.id]);
      for (const command of commands) {
        await client.query(
          'INSERT INTO bot_commands (id, bot_id, name, description, options, created_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6)',
          [
            crypto.randomUUID(),
            req.bot.id,
            command.name,
            command.description,
            JSON.stringify(command.options),
            stamp,
          ],
        );
      }
    });
    res.json({ commands });
  });

  // The bot answers an interaction from the gateway with one channel message.
  router.post('/bot/interactions/:id/respond', needs('write'), async (req, res) => {
    const result = await respondToInteraction({
      bot: req.bot,
      interactionId: req.params.id,
      content: req.body?.content,
      embeds: req.body?.embeds,
      components: req.body?.components,
      modal: req.body?.modal,
      updateMessage: req.body?.updateMessage === true,
      deps: { now, shapeMessage, rateLimit, MAX_CONTENT },
    });
    if (result.error) return fail(res, result.status, result.error);
    if (result.modal) return res.status(result.status).json({ modal: result.modal });
    res.status(result.status).json({ message: result.message });
  });

  // A bot chooses which gateway event families it gets. Control frames such as
  // hello, ready and resume always arrive.
  router.put('/bot/intents', needs('write'), async (req, res) => {
    if (!rateLimit(`bot-intents:${req.bot.id}`, 20, 60_000)) {
      return fail(res, 429, 'Too many intent changes. Try again in a minute.');
    }
    const parsed = sanitizeIntents(req.body?.intents);
    if (parsed.error) return fail(res, 400, parsed.error);
    await run('UPDATE bots SET intents = $1 WHERE user_id = $2', [parsed.intents, req.bot.id]);
    res.json({ intents: parsed.intents, names: intentNames(parsed.intents) });
  });

  // A bot sends autocomplete choices for an open autocomplete interaction.
  router.post('/bot/interactions/:id/autocomplete', needs('write'), async (req, res) => {
    const result = await submitAutocomplete({
      bot: req.bot,
      interactionId: req.params.id,
      choices: req.body?.choices,
      now,
    });
    if (result.error) return fail(res, result.status, result.error);
    res.json({ choices: result.choices });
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
        embeds: embedsFromRow(row),
        components: componentsFromRow(row),
        createdAt: row.created_at,
      })),
    });
  });

  router.post('/bot/channels/:channelId/messages', needs('write'), async (req, res) => {
    const content = text(req.body?.content, MAX_CONTENT);
    const parsed = sanitizeEmbeds(req.body?.embeds);
    if (parsed.error) return fail(res, 400, parsed.error);
    const embeds = parsed.embeds;
    const parsedComponents = sanitizeComponents(req.body?.components);
    if (parsedComponents.error) return fail(res, 400, parsedComponents.error);
    const components = parsedComponents.components;
    if (!content && embeds.length === 0 && components.length === 0) {
      return fail(res, 400, 'Write a message, add an embed or add components.');
    }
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
      'INSERT INTO messages (id, channel_id, author_id, content, created_at, embeds, components) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)',
      [
        id,
        channel.id,
        req.bot.id,
        content,
        createdAt,
        JSON.stringify(embeds),
        JSON.stringify(components),
      ],
    );
    const message = shapeMessage(
      {
        id,
        channel_id: channel.id,
        author_id: req.bot.id,
        content,
        created_at: createdAt,
        embeds,
        components,
      },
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
}
