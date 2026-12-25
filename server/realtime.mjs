// Live WebSocket entry: attaches the socket server and keeps sessions fresh.

import { WebSocketServer } from 'ws';
import { userByToken } from './auth.mjs';
import { botCredentialValid } from './bots.mjs';
import { handleConnection } from './realtime/connection.mjs';
import { connectionCount, slowDownCloseCount } from './realtime/state.mjs';

export { connectionCount, slowDownCloseCount };

export function attachRealtime(server) {
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });

  wss.on('connection', handleConnection);

  let heartbeatTick = 0;
  const heartbeat = setInterval(() => {
    heartbeatTick += 1;
    for (const ws of wss.clients) {
      if (ws.readyState === 1) ws.ping();
    }
    // A logged-out or expired session must not keep receiving events on an
    // open socket. Logging out closes local sockets at once; this sweep also
    // covers session expiry and other regions within a few minutes.
    if (heartbeatTick % 6 === 0) {
      void (async () => {
        for (const ws of wss.clients) {
          if (ws.readyState !== 1) continue;
          if (ws.coveIsBot) {
            const valid = ws.coveBotTokenHash
              ? await botCredentialValid(ws.coveBotTokenHash).catch(() => false)
              : false;
            if (!valid) {
              try {
                ws.close(4401, 'signed out');
                const timer = setTimeout(() => {
                  try {
                    ws.terminate();
                  } catch {
                    /* already gone */
                  }
                }, 2_000);
                timer.unref?.();
              } catch {
                /* the next sweep closes it */
              }
            }
            continue;
          }
          if (!ws.sessionToken) continue;
          const valid = await userByToken(ws.sessionToken).catch(() => null);
          if (valid) continue;
          try {
            ws.close(4401, 'signed out');
            const timer = setTimeout(() => {
              try {
                ws.terminate();
              } catch {
                /* already gone */
              }
            }, 2_000);
            timer.unref?.();
          } catch {
            /* the next sweep or the close handler retries */
          }
        }
      })().catch(() => undefined);
    }
  }, 25_000);
  heartbeat.unref();

  wss.on('close', () => clearInterval(heartbeat));

  return wss;
}
