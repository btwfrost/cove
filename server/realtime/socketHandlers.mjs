// Per-socket message parsing, rate limits and event routing.

import { run } from '../db.mjs';
import { broadcastChannel, sendToPeers, setPresence } from '../hub.mjs';
import { channelAccess } from '../perms.mjs';
import { needsScreening } from '../screening.mjs';
import { guildIdForChannel, guildIdsForUser } from '../rooms.mjs';
import { memberTimedOut } from './roomAccess.mjs';
import { MAX_MESSAGES_PER_WINDOW, MESSAGE_WINDOW_MS, noteSlowDownClose } from './state.mjs';
import { createVoiceHandlers } from './voiceHandlers.mjs';
import { resumeBotGateway } from '../botGateway.mjs';
import { touchBotSession } from '../botDispatch.mjs';

export function createSocketHandler({ ws, user, userId, isBot }) {
  let windowStartedAt = Date.now();
  let messagesInWindow = 0;
  // Call setup is a burst of ICE and negotiation frames, often well over the
  // chat budget. It gets its own roomier cap; extra frames are dropped, not
  // closed, because closing the socket would end a healthy call.
  const MAX_RTC_PER_WINDOW = 320;
  let rtcWindowAt = Date.now();
  let rtcInWindow = 0;
  const voice = createVoiceHandlers({ user, userId });

  async function handle(msg) {
    try {
      switch (msg.type) {
        case 'heartbeat': {
          if (isBot) {
            await touchBotSession(ws.coveBotSessionId, Date.now()).catch(() => undefined);
          }
          if (ws.readyState === 1) {
            ws.send(JSON.stringify({ type: 'heartbeat:ack', now: Date.now() }));
          }
          return;
        }

        case 'resume': {
          if (!isBot) return;
          await resumeBotGateway(ws, userId, msg);
          return;
        }

        case 'status': {
          if (typeof msg.status !== 'string') return;
          if (!['online', 'idle', 'dnd', 'invisible'].includes(msg.status)) return;
          setPresence(userId, msg.status);
          await run('UPDATE users SET status = $1 WHERE id = $2', [msg.status, userId]);
          await sendToPeers(userId, { type: 'presence', userId, status: msg.status, at: Date.now() });
          return;
        }

        case 'typing': {
          const channelId = String(msg.channelId ?? '');
          const guildId = await guildIdForChannel(channelId);
          if (!guildId) return;
          if (!(await guildIdsForUser(userId)).includes(guildId)) return;
          // The HTTP typing route blocks this too; the socket must not be a
          // second, quieter way around a timeout or a hidden channel.
          if (await memberTimedOut(guildId, userId)) return;
          if (!(await channelAccess(channelId, guildId, userId, 'viewChannel')).ok) return;
          if (await needsScreening(guildId, userId)) return;
          await broadcastChannel(
            channelId,
            guildId,
            { type: 'typing', channelId, userId, displayName: user.displayName },
            userId,
          );
          return;
        }

        case 'voice:join': {
          await voice.join(msg);
          return;
        }

        case 'voice:leave': {
          await voice.leave(msg);
          return;
        }

        case 'voice:state': {
          await voice.state(msg);
          return;
        }

        case 'voice:soundboard': {
          await voice.soundboard(msg);
          return;
        }

        case 'voice:stage': {
          await voice.stage(msg);
          return;
        }

        case 'rtc': {
          await voice.rtc(msg);
          return;
        }

        case 'ping': {
          ws.send(JSON.stringify({ type: 'pong', at: Date.now() }));
          return;
        }

        default:
          return;
      }
    } catch (error) {
      const label =
        typeof msg?.type === 'string' && /^[a-z:-]{1,24}$/.test(msg.type) ? msg.type : 'event';
      console.error('[ws]', label, error?.message ?? 'failed');
    }
  }

  return function onMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;
    // Bots listen. They act through the HTTPS API, which checks scopes; the
    // only frames a bot may send are a gateway heartbeat and session resume.
    if (isBot && msg.type !== 'heartbeat' && msg.type !== 'resume') return;

    const now = Date.now();
    if (msg.type === 'rtc') {
      if (now - rtcWindowAt >= MESSAGE_WINDOW_MS) {
        rtcWindowAt = now;
        rtcInWindow = 0;
      }
      rtcInWindow += 1;
      if (rtcInWindow > MAX_RTC_PER_WINDOW) return;
    } else {
      if (now - windowStartedAt >= MESSAGE_WINDOW_MS) {
        windowStartedAt = now;
        messagesInWindow = 0;
      }
      messagesInWindow += 1;
      if (messagesInWindow > MAX_MESSAGES_PER_WINDOW) {
        noteSlowDownClose();
        console.warn('[ws] slow down close', userId);
        ws.close(1008, 'Slow down');
        return;
      }
    }
    void handle(msg);
  };
}
