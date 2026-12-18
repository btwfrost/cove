// The bot gateway: live events for bots with an open read socket.
//
// Bots authenticate on the same /ws socket as people. A bot socket gets
// `ready`, then `bot:ready`, may send heartbeats, and receives MESSAGE_* and
// INTERACTION_CREATE dispatches. Socket ownership and fan-out stay in the hub
// (`server/hub.mjs`), so dispatch and presence work across machines through
// the existing bus.
import { all } from './db.mjs';
import { sendToUser } from './hub.mjs';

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
  send(ws, {
    type: 'bot:ready',
    bot: {
      id: bot.id,
      username: bot.username,
      displayName: bot.display_name ?? bot.displayName ?? bot.username,
      isBot: true,
    },
    guilds: rows.map((row) => row.guild_id),
  });
}

/** Sends one gateway dispatch to every open socket for this bot, on any machine. */
export function sendBotEvent(botId, event, data) {
  sendToUser(botId, { type: 'dispatch', event, data });
}
