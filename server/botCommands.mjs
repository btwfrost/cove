// Slash commands registered by bots, invoked by people in server channels.
import crypto from 'node:crypto';
import { all, one, run, tx } from './db.mjs';
import { broadcastChannel, isOnline } from './hub.mjs';
import { BUS_ON, remoteOnlineIds } from './bus.mjs';
import { BITS, channelAccess } from './perms.mjs';
import { publicUser } from './public.mjs';
import { sendBotEvent } from './botGateway.mjs';
import { sanitizeEmbeds } from './embeds.mjs';

export const MAX_BOT_COMMANDS = 25;
export const COMMAND_NAME = /^[a-z0-9_-]{1,32}$/;
export const INTERACTION_TTL_MS = 15 * 60_000;

function commandView(row) {
  return {
    name: row.name,
    description: row.description ?? '',
    botId: row.bot_id,
    botUsername: row.username,
    botDisplayName: row.display_name ?? row.username ?? 'Bot',
  };
}

/** True when the bot has an open read socket here or on another machine. */
async function botIsOnline(botId) {
  if (isOnline(botId)) return true;
  if (!BUS_ON) return false;
  const remote = await remoteOnlineIds().catch(() => new Map());
  return remote.has(botId);
}

/** Commands installed in this channel's server, ordered by name. */
export async function listCommandsForChannel(channel) {
  if (!channel?.guild_id) return [];
  const rows = await all(
    `SELECT c.name, c.description, c.bot_id, u.username, u.display_name
       FROM bot_commands c
       JOIN guild_members m ON m.guild_id = $1 AND m.user_id = c.bot_id
       JOIN users u ON u.id = c.bot_id AND u.is_bot = TRUE
      ORDER BY c.name ASC, u.username ASC`,
    [channel.guild_id],
  );
  return rows.map(commandView);
}

/**
 * If content names a bot command in this server, create an interaction and
 * tell the bot over its gateway socket. Returns null when the name is not a
 * command, so normal chat can keep the text as a message.
 */
export async function invokeBotCommand({ channel, user, name, options, now, rateLimit }) {
  if (!channel?.guild_id) return null;
  const command = await one(
    `SELECT c.name, c.bot_id, u.username, u.display_name, b.owner_id
       FROM bot_commands c
       JOIN guild_members m ON m.guild_id = $1 AND m.user_id = c.bot_id
       JOIN users u ON u.id = c.bot_id AND u.is_bot = TRUE
       JOIN bots b ON b.user_id = c.bot_id
      WHERE c.name = $2
      ORDER BY c.created_at ASC
      LIMIT 1`,
    [channel.guild_id, String(name).toLowerCase()],
  );
  if (!command) return null;
  if (rateLimit && !rateLimit(`interaction:${user.id}`, 20, 10_000)) {
    return { ok: false, status: 429, error: 'Slow down a moment.' };
  }
  if (!(await botIsOnline(command.bot_id))) {
    return { ok: false, status: 409, error: 'That bot is offline right now.' };
  }
  const text = String(options ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, 500);
  const id = crypto.randomUUID();
  const time = typeof now === 'function' ? now() : Date.now();
  await run(
    `INSERT INTO bot_interactions (id, bot_id, command_name, guild_id, channel_id, user_id, options, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [id, command.bot_id, command.name, channel.guild_id, channel.id, user.id, text, time],
  );
  sendBotEvent(command.bot_id, 'INTERACTION_CREATE', {
    id,
    commandName: command.name,
    options: text,
    guildId: channel.guild_id,
    channelId: channel.id,
    channel: { id: channel.id, name: channel.name },
    user: {
      id: user.id,
      username: user.username,
      displayName: user.displayName ?? user.display_name ?? user.username,
    },
    createdAt: time,
  });
  return { ok: true, interaction: { id, commandName: command.name } };
}

/** A bot answers one interaction by posting a message in its channel. */
export async function respondToInteraction({ bot, interactionId, content, embeds, deps }) {
  const { now, shapeMessage, rateLimit, MAX_CONTENT } = deps;
  const body = String(content ?? '').trim().slice(0, MAX_CONTENT);
  const parsed = sanitizeEmbeds(embeds);
  if (parsed.error) return { status: 400, error: parsed.error };
  const cleanEmbeds = parsed.embeds;
  if (!body && cleanEmbeds.length === 0) return { status: 400, error: 'Write a message or add an embed.' };
  if (!rateLimit(`bot-respond:${bot.id}`, 30, 10_000)) {
    return { status: 429, error: 'Slow down.' };
  }
  const row = await one(
    'SELECT * FROM bot_interactions WHERE id = $1 AND bot_id = $2',
    [interactionId, bot.id],
  );
  if (!row) return { status: 404, error: 'No such interaction.' };
  if (row.responded_at) return { status: 409, error: 'This interaction already got a response.' };
  const time = now();
  if (time - Number(row.created_at) > INTERACTION_TTL_MS) {
    return { status: 410, error: 'This interaction has expired.' };
  }
  const channel = await one('SELECT * FROM channels WHERE id = $1', [row.channel_id]);
  if (!channel || channel.type !== 'text') return { status: 404, error: 'No such channel.' };
  const member = await one(
    'SELECT 1 AS ok FROM guild_members WHERE guild_id = $1 AND user_id = $2',
    [channel.guild_id, bot.id],
  );
  if (!member) return { status: 404, error: 'No such channel.' };
  const access = await channelAccess(channel.id, channel.guild_id, bot.id, 'sendMessages');
  if (!access.ok) return { status: 403, error: 'The bot cannot write in that channel.' };
  if (/@(everyone|here)\b/i.test(body) && (access.bits & BITS.mentionEveryone) === 0) {
    return { status: 403, error: 'This bot cannot ping everyone in this server.' };
  }
  const timedOut = await one(
    `SELECT 1 AS n FROM guild_timeouts
      WHERE guild_id = $1 AND user_id IN ($2, $3) AND until > $4 LIMIT 1`,
    [channel.guild_id, bot.id, bot.owner_id, time],
  );
  if (timedOut) return { status: 403, error: 'This bot is timed out in that server.' };

  const id = crypto.randomUUID();
  let duplicate = false;
  await tx(async (client) => {
    // Claim the interaction and write the reply together, so a failed insert
    // never leaves an answered interaction without its message.
    const claimed = await client.query(
      `UPDATE bot_interactions
          SET response = $1, responded_at = $2
        WHERE id = $3 AND responded_at IS NULL
        RETURNING id`,
      [body, time, row.id],
    );
    if (claimed.rowCount === 0) {
      duplicate = true;
      return;
    }
    await client.query(
      'INSERT INTO messages (id, channel_id, author_id, content, created_at, embeds) VALUES ($1, $2, $3, $4, $5, $6::jsonb)',
      [id, channel.id, bot.id, body, time, JSON.stringify(cleanEmbeds)],
    );
  });
  if (duplicate) return { status: 409, error: 'This interaction already got a response.' };
  const message = shapeMessage(
    { id, channel_id: channel.id, author_id: bot.id, content: body, created_at: time, embeds: cleanEmbeds },
    [],
    {},
  );
  await broadcastChannel(channel.id, channel.guild_id, {
    type: 'message:create',
    message,
    author: publicUser(bot),
  });
  return { status: 201, message };
}
