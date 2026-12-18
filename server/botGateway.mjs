// The bot gateway: live events for bots with an open read socket.
//
// Bots authenticate on the same /ws socket as people. A bot socket gets
// `ready`, then `bot:ready`, may send heartbeats, and receives MESSAGE_* and
// INTERACTION_CREATE dispatches. Socket ownership and fan-out stay in the hub
// (`server/hub.mjs`), so dispatch and presence work across machines through
// the existing bus.
import { all, one } from './db.mjs';
import { sendToUser } from './hub.mjs';
import { channelAccess } from './perms.mjs';
import { createBotSession, recordBotDispatch, resumeBotSession } from './botDispatch.mjs';
import { normalizeIntents } from './botIntents.mjs';

function send(ws, payload) {
  if (ws.readyState !== 1) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    /* the close handler cleans up */
  }
}

/** Tells a newly connected bot who it is and which servers it is in. */
export async function sendBotReady(ws, bot) {
  const rows = await all('SELECT guild_id FROM guild_members WHERE user_id = $1', [bot.id]);
  const botRow = await one('SELECT intents FROM bots WHERE user_id = $1', [bot.id]);
  const sessionId = await createBotSession(bot.id, Date.now()).catch(() => null);
  if (sessionId) ws.coveBotSessionId = sessionId;
  send(ws, {
    sessionId,
    type: 'bot:ready',
    bot: {
      id: bot.id,
      username: bot.username,
      displayName: bot.display_name ?? bot.displayName ?? bot.username,
      isBot: true,
    },
    intents: normalizeIntents(botRow?.intents),
    guilds: rows.map((row) => row.guild_id),
  });
}

/** Sends one gateway dispatch to every open socket for this bot, on any machine.
 *  When the bot has a resume session, the dispatch gets a sequence number and
 *  is kept for replay. */
export async function sendBotEvent(botId, event, data, dedupeKey = null) {
  const frames = await recordBotDispatch([botId], event, data, dedupeKey).catch(() => []);
  for (const entry of frames) sendToUser(entry.botId, entry.frame);
}

/** Resumes a bot gateway session and replays missed dispatches. */
export async function resumeBotGateway(ws, botId, msg) {
  const result = await resumeBotSession(botId, msg.sessionId, Number(msg.seq)).catch(() => ({
    ok: false,
    reason: 'Resume failed',
  }));
  if (!result.ok) {
    send(ws, { type: 'resume-failed', reason: result.reason ?? 'Invalid session' });
    try {
      ws.close(4009, 'Invalid session');
    } catch {
      /* already closed */
    }
    return;
  }
  // Do not replay events the bot can no longer see (removed from the server
  // or channel permissions changed while it was away).
  const accessByChannel = new Map();
  for (const frame of result.frames) {
    const channelId = frame?.data?.channelId;
    if (!channelId) {
      send(ws, frame);
      continue;
    }
    let allowed = accessByChannel.get(channelId);
    if (allowed === undefined) {
      let guildId = frame.data.guildId;
      if (!guildId) {
        const channel = await one('SELECT guild_id FROM channels WHERE id = $1', [channelId]);
        guildId = channel?.guild_id;
      }
      allowed = guildId
        ? (await channelAccess(channelId, guildId, botId, 'viewChannel').catch(() => ({ ok: false }))).ok === true
        : false;
      accessByChannel.set(channelId, allowed);
    }
    if (allowed) send(ws, frame);
  }
  send(ws, { type: 'resumed', sessionId: result.sessionId });
}
