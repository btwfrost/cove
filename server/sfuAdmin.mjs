// LiveKit server API calls (Twirp over HTTP) for room enforcement.
//
// Join tokens alone let a stage listener ask for a publishing token again, and
// a removed member could stay in the SFU until its token expires. The server
// calls these endpoints after a stage role change, a voice eviction, or a room
// delete so the SFU applies the same rule immediately. Every call is best
// effort: a down SFU never blocks a Cove HTTP or socket action.
import { sfuAdminToken, sfuConfigs } from './sfu.mjs';

const ADMIN_TIMEOUT_MS = 2500;

function apiBase(url) {
  try {
    const parsed = new URL(String(url ?? ''));
    if (parsed.protocol === 'ws:') parsed.protocol = 'http:';
    else if (parsed.protocol === 'wss:') parsed.protocol = 'https:';
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return '';
  }
}

/** `SFU_SERVER_API=off` turns the server API calls off (tests, read-only setups). */
export function sfuServerApiEnabled(env = process.env) {
  const raw = String(env.SFU_SERVER_API ?? '')
    .trim()
    .toLowerCase();
  return raw !== 'off' && raw !== '0' && raw !== 'false';
}

function grantFor(method, room) {
  return method === 'DeleteRoom' ? { roomCreate: true } : { roomAdmin: true, room };
}

/** Voice seats use a bare channel id; LiveKit room names carry a kind prefix. */
export function sfuRoomName(room) {
  const value = String(room ?? '');
  if (!value) return '';
  if (value.startsWith('channel:') || value.startsWith('dm:') || value.startsWith('hangout:')) {
    return value;
  }
  return `channel:${value}`;
}

/** One Twirp call. Never rejects; `ok` means the SFU accepted it or had nothing to do. */
export async function sfuRpc(
  config,
  method,
  body,
  { now = Date.now(), fetchImpl = fetch, env = process.env } = {},
) {
  if (!config?.enabled || !sfuServerApiEnabled(env)) {
    return { ok: false, skipped: true, status: 0 };
  }
  const base = apiBase(config.url);
  if (!base) return { ok: false, status: 0 };
  const room = String(body?.room ?? '');
  const token = sfuAdminToken(config, grantFor(method, room), now);
  try {
    const response = await fetchImpl(`${base}/twirp/livekit.RoomService/${method}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(ADMIN_TIMEOUT_MS),
    });
    // A 404 means the participant or room is already gone, which is done.
    const missing = response.status === 404;
    const ok = response.ok || missing;
    if (!ok && env.NODE_ENV !== 'test') {
      console.warn(`[sfu] ${method} failed with HTTP ${response.status}`);
    }
    return { ok, status: response.status };
  } catch (error) {
    if (env.NODE_ENV !== 'test') {
      console.warn(`[sfu] ${method} failed: ${error?.message ?? error}`);
    }
    return { ok: false, status: 0 };
  }
}

async function forEachConfig(method, body) {
  const results = [];
  for (const config of sfuConfigs()) {
    results.push(await sfuRpc(config, method, body));
  }
  return results;
}

/** Updates a participant's publish permission in every configured SFU region. */
export async function updateSfuParticipant(room, identity, canPublish) {
  if (!room || !identity) return [];
  return forEachConfig('UpdateParticipant', {
    room: sfuRoomName(room),
    identity: String(identity),
    permission: {
      canSubscribe: true,
      canPublish: Boolean(canPublish),
      canPublishData: false,
    },
  });
}

/** Removes a participant from the room; an already-gone participant is fine. */
export async function removeSfuParticipant(room, identity) {
  if (!room || !identity) return [];
  return forEachConfig('RemoveParticipant', {
    room: sfuRoomName(room),
    identity: String(identity),
  });
}

/** Closes the LiveKit room and disconnects everyone in it. */
export async function deleteSfuRoom(room) {
  if (!room) return [];
  return forEachConfig('DeleteRoom', { room: sfuRoomName(room) });
}
