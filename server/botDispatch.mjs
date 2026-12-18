// Durable gateway sessions and replay for bots.
// Pure database helpers; the hub and the gateway use them to give each
// dispatch a sequence number and keep it for a short resume window.
import crypto from 'node:crypto';
import { all, one, run } from './db.mjs';
import { DEFAULT_BOT_INTENTS, allowsEvent, normalizeIntents } from './botIntents.mjs';

export const GATEWAY_SESSION_TTL_MS = 15 * 60_000;
export const MAX_REPLAY_EVENTS = 500;
const EVENT_RETENTION_MS = 60 * 60_000;

/** Removes expired sessions and old events. Failures are not fatal. */
export async function pruneBotGateway(now) {
  await run('DELETE FROM bot_gateway_sessions WHERE expires_at < $1', [now]).catch(
    () => undefined,
  );
  await run('DELETE FROM bot_gateway_events WHERE created_at < $1', [now - EVENT_RETENTION_MS]).catch(
    () => undefined,
  );
}

/** Creates a fresh resume session for a bot socket. */
export async function createBotSession(botId, now) {
  const id = crypto.randomUUID();
  await run(
    'INSERT INTO bot_gateway_sessions (id, bot_id, created_at, expires_at) VALUES ($1, $2, $3, $4)',
    [id, botId, now, now + GATEWAY_SESSION_TTL_MS],
  );
  void pruneBotGateway(now);
  return id;
}

/** Keeps a live session open while the bot is connected and active. */
export async function touchBotSession(sessionId, now) {
  if (!sessionId) return;
  await run(
    'UPDATE bot_gateway_sessions SET expires_at = $1 WHERE id = $2 AND expires_at > $3',
    [now + GATEWAY_SESSION_TTL_MS, sessionId, now],
  );
}

let dispatchQueue = Promise.resolve();

/**
 * Stores a dispatch for every bot with an active session, adds its sequence
 * number to the frame, and returns the frames to send. A bot without a
 * session still gets the frame, just without persistence. Calls are queued so
 * concurrent events keep their sequence order on the wire.
 */
export function recordBotDispatch(botIds, event, data, dedupeKey = null) {
  const next = dispatchQueue.then(() => recordBotDispatchNow(botIds, event, data, dedupeKey));
  dispatchQueue = next.catch(() => undefined);
  return next;
}

async function recordBotDispatchNow(botIds, event, data, dedupeKey) {
  if (!botIds || botIds.length === 0) return [];
  const requested = [...new Set(botIds)];
  // Drop bots that turned off the intent family this event belongs to.
  const botRows = await all(
    'SELECT user_id, intents FROM bots WHERE user_id = ANY($1::text[])',
    [requested],
  );
  const intentsById = new Map(botRows.map((row) => [row.user_id, normalizeIntents(row.intents)]));
  const ids = requested.filter((botId) =>
    allowsEvent(intentsById.get(botId) ?? DEFAULT_BOT_INTENTS, event),
  );
  if (ids.length === 0) return [];
  const now = Date.now();
  const sessions = await all(
    `SELECT DISTINCT bot_id FROM bot_gateway_sessions
      WHERE bot_id = ANY($1::text[]) AND expires_at > $2`,
    [ids, now],
  );
  const active = new Set(sessions.map((row) => row.bot_id));
  if (active.size > 0) {
    await run(
      `UPDATE bot_gateway_sessions SET expires_at = $1
        WHERE bot_id = ANY($2::text[]) AND expires_at > $3`,
      [now + GATEWAY_SESSION_TTL_MS, [...active], now],
    ).catch(() => undefined);
  }
  const out = [];
  for (const botId of ids) {
    const base = { type: 'dispatch', event, data };
    if (!active.has(botId)) {
      out.push({ botId, frame: base });
      continue;
    }
    const key = dedupeKey ? String(dedupeKey).slice(0, 200) : null;
    // One statement builds the complete frame with its sequence number, so a
    // concurrent resume can never see a half-written event.
    const inserted = await one(
      `WITH next AS (
         SELECT nextval(pg_get_serial_sequence('bot_gateway_events', 'seq')) AS seq
       )
       INSERT INTO bot_gateway_events (seq, bot_id, dedupe_key, frame, created_at)
       SELECT next.seq, $1, $2,
              jsonb_build_object(
                'type', 'dispatch',
                'event', $3::text,
                'data', $4::jsonb,
                'seq', next.seq
              ),
              $5
         FROM next
       ON CONFLICT (bot_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
       RETURNING seq, frame`,
      [botId, key, event, JSON.stringify(data ?? {}), now],
    );
    if (!inserted) continue;
    const frame =
      typeof inserted.frame === 'string' ? JSON.parse(inserted.frame) : inserted.frame;
    out.push({ botId, frame: { ...frame, seq: Number(inserted.seq) } });
  }
  return out;
}

/** Replays missed dispatches for a resume request. */
export async function resumeBotSession(botId, sessionId, afterSeq) {
  const now = Date.now();
  const session = await one(
    'SELECT * FROM bot_gateway_sessions WHERE id = $1 AND bot_id = $2',
    [String(sessionId ?? ''), botId],
  );
  if (!session || Number(session.expires_at) <= now) {
    return { ok: false, reason: 'Invalid session' };
  }
  const botRow = await one('SELECT intents FROM bots WHERE user_id = $1', [botId]);
  const intents = normalizeIntents(botRow?.intents);
  const rows = await all(
    `SELECT frame FROM bot_gateway_events
      WHERE bot_id = $1 AND seq > $2 AND created_at >= $3
      ORDER BY seq ASC LIMIT $4`,
    [
      botId,
      Number.isInteger(afterSeq) && afterSeq > 0 ? afterSeq : 0,
      session.created_at,
      MAX_REPLAY_EVENTS + 1,
    ],
  );
  if (rows.length > MAX_REPLAY_EVENTS) {
    return { ok: false, reason: 'Too many missed events' };
  }
  await run('UPDATE bot_gateway_sessions SET expires_at = $1 WHERE id = $2', [
    now + GATEWAY_SESSION_TTL_MS,
    session.id,
  ]);
  const frames = [];
  for (const row of rows) {
    let frame = row.frame;
    if (typeof frame === 'string') {
      try {
        frame = JSON.parse(frame);
      } catch {
        continue;
      }
    }
    if (frame && allowsEvent(intents, frame.event)) frames.push(frame);
  }
  return { ok: true, sessionId: session.id, frames };
}
