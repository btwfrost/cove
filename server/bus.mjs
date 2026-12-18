// A tiny bus between machines, with no extra service.
//
// One Fly app can run the same image in several regions. Each machine holds
// only its own sockets, so an event must also reach the other machines. This
// module posts the event to each peer over the private network (6PN), and the
// peer hands it to its own sockets. With COVE_PEERS empty the bus is off and
// every call here returns at once, so one machine pays nothing.
//
// Rules that keep it safe:
//   - A forwarded event is never forwarded again (the receiver only delivers).
//   - The request never waits for a peer: jobs go on a small queue with a
//     short timeout, and a full queue drops events with one log line.
//   - A peer that is down costs at most a timeout, and never an error path.
import { randomUUID, timingSafeEqual } from 'node:crypto';

const SECRET = String(process.env.COVE_BUS_SECRET ?? '').trim();

/**
 * Fly gives every machine an id. A post that comes back here is dropped.
 * A local run has no id, so it gets a random one per process: two local
 * servers must not think they are each other.
 */
export const MACHINE_ID =
  String(process.env.FLY_MACHINE_ID ?? '').trim() || `local-${randomUUID()}`;

/** Peer base URLs, for example http://cove-process.flycast:8787. */
const PEERS = String(process.env.COVE_PEERS ?? '')
  .split(',')
  .map((one) => one.trim().replace(/\/+$/, ''))
  .filter((one) => /^https?:\/\/[^\s]+$/.test(one));

export const BUS_ON = SECRET.length >= 16 && PEERS.length > 0;

/**
 * A failed peer call is not an error for the user, but it must leave a trace.
 * One line per peer and call type per minute keeps a dead region from filling
 * the log with the same sentence.
 */
const peerWarnedAt = new Map();
let peerFailureCount = 0;
let duplicateEvents = 0;
let voiceEvictions = 0;

/** Called by the private event receiver when a retried event id was seen. */
export function noteDuplicateEvent() {
  duplicateEvents += 1;
}

/** Called after removing local voice seats for a safety action. */
export function noteVoiceEvictions(count = 1) {
  const amount = Number(count);
  if (Number.isSafeInteger(amount) && amount > 0) voiceEvictions += amount;
}

function notePeerFailure(call, peer, reason) {
  peerFailureCount += 1;
  const key = `${call} ${peer}`;
  const now = Date.now();
  if (now - (peerWarnedAt.get(key) ?? 0) < 60_000) return;
  peerWarnedAt.set(key, now);
  console.warn(`[bus] ${call} from ${peer} failed: ${reason}`);
}

function failureReason(err) {
  return err?.name === 'TimeoutError' ? 'no answer in time' : String(err?.message ?? 'failed');
}

const EVENT_CHUNK = 1_000;
// Must stay under the 96 KB request body limit of the app.
const MAX_BODY = 90_000;
const MAX_QUEUE = 400;
// The queue and the waiting retries share one cap. A peer can be away for ten
// minutes, and without this bound a busy server would keep every event in
// memory for that whole time.
const MAX_PENDING = 500;
const MAX_INFLIGHT = 4;
// First try plus ten more, spread over about ten minutes. A region that
// pauses, or a machine that restarts, still gets the event, so an open tab
// does not miss a message. The receiver drops a copy it already saw by event
// id, and a late message is placed by its time. An event older than the cap
// is given up, with one log line.
const RETRY_MS = [500, 1_500, 3_000, 5_000, 8_000, 15_000, 30_000, 60_000, 120_000, 300_000];
const MAX_TRIES = RETRY_MS.length + 1;
const MAX_AGE_MS = 10 * 60_000;

/** @type {{ peer: string, url: string, body: string, tries: number, firstAt: number }[]} */
const queue = [];
/** Jobs that wait for their peer, so a real answer can wake them at once. */
const waitingByPeer = new Map();
let waitingJobs = 0;

function forgetWaiting(entry) {
  if (!entry.waiting) return false;
  entry.waiting = false;
  waitingJobs -= 1;
  return true;
}
let inflight = 0;
let dropped = 0;
let sent = 0;
let failed = 0;
let retried = 0;

function scheduleRetry(job, tries) {
  if (queue.length + waitingJobs >= MAX_PENDING) {
    dropped += 1;
    if (dropped % 100 === 1) console.warn('[bus] too many pending events, dropped a retry');
    return;
  }
  retried += 1;
  const delay = RETRY_MS[Math.min(tries - 1, RETRY_MS.length - 1)];
  const entry = { job: { ...job, tries }, timer: null, waiting: true };
  const drop = () => {
    const set = waitingByPeer.get(job.peer);
    set?.delete(entry);
    if (set?.size === 0) waitingByPeer.delete(job.peer);
  };
  entry.timer = setTimeout(() => {
    if (!forgetWaiting(entry)) return;
    drop();
    if (Date.now() - job.firstAt > MAX_AGE_MS) {
      failed += 1;
      notePeerFailure('event', job.url, 'older than ten minutes, dropped');
      return;
    }
    if (queue.length >= MAX_QUEUE) {
      dropped += 1;
      if (dropped % 100 === 1) console.warn('[bus] queue full, dropped a retry');
      return;
    }
    queue.push(entry.job);
    pump();
  }, delay);
  // A pending retry must not keep the process alive on shutdown.
  entry.timer.unref?.();
  let set = waitingByPeer.get(job.peer);
  if (!set) {
    set = new Set();
    waitingByPeer.set(job.peer, set);
  }
  set.add(entry);
  waitingJobs += 1;
}

/**
 * A peer answered a real call again, so its waiting events need not wait for
 * the next timer. This is what turns a long outage into a short one: the
 * online check runs every few seconds, and its first good answer wakes the
 * queue.
 */
function wakePeer(peer) {
  const set = waitingByPeer.get(peer);
  if (!set || set.size === 0) return;
  waitingByPeer.delete(peer);
  let moved = 0;
  for (const entry of set) {
    clearTimeout(entry.timer);
    forgetWaiting(entry);
    if (Date.now() - entry.job.firstAt > MAX_AGE_MS) {
      failed += 1;
      continue;
    }
    if (queue.length >= MAX_QUEUE) {
      dropped += 1;
      continue;
    }
    queue.push(entry.job);
    moved += 1;
  }
  if (moved > 0) pump();
}

function pump() {
  while (inflight < MAX_INFLIGHT && queue.length > 0) {
    const job = queue.shift();
    inflight += 1;
    fetch(job.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cove-bus': SECRET },
      body: job.body,
      // A peer must never hold a chat message hostage. A warm round trip to
      // Singapore is about 240 ms, but a cold one measured 1.2 s, so anything
      // shorter loses the event.
      signal: AbortSignal.timeout(1_500),
    })
      .then((res) => {
        const ok = res.ok;
        res.body?.cancel();
        return ok;
      })
      .catch(() => false)
      .then((ok) => {
        if (ok) {
          sent += 1;
          wakePeer(job.peer);
          return;
        }
        peerFailureCount += 1;
        if (job.tries + 1 < MAX_TRIES) {
          scheduleRetry(job, job.tries + 1);
          return;
        }
        failed += 1;
        notePeerFailure('event', job.url, `gave up after ${MAX_TRIES} tries`);
      })
      .finally(() => {
        inflight -= 1;
        pump();
      });
  }
}

function post(path, body) {
  if (!BUS_ON) return;
  const text = JSON.stringify(body);
  if (text.length > MAX_BODY) {
    dropped += 1;
    if (dropped % 100 === 1) console.warn('[bus] event too large, dropped');
    return;
  }
  if (queue.length + PEERS.length > MAX_QUEUE) {
    dropped += 1;
    if (dropped % 100 === 1) console.warn('[bus] queue full, dropped an event');
    return;
  }
  const firstAt = Date.now();
  for (const peer of PEERS) queue.push({ peer, url: `${peer}${path}`, body: text, tries: 0, firstAt });
  pump();
}

/** Sends one event to the given users on every other machine. */
export function forwardEvent(userIds, payload) {
  if (!BUS_ON) return;
  const ids = Array.from(new Set(userIds)).filter((id) => typeof id === 'string' && id.length > 0);
  if (ids.length === 0) return;
  // A big server would put every id in one body and cross the size limit, so
  // its members would silently stop getting events. Send the audience in
  // chunks instead: 1,000 ids stay near 40 KB with the payload.
  for (let start = 0; start < ids.length; start += EVENT_CHUNK) {
    // An id per event lets a receiver drop an event it already saw. The peer
    // address can be a shared name that also resolves to this machine, so the
    // same post may come back here; without the id, every message would show
    // twice.
    post('/internal/bus', {
      eventId: randomUUID(),
      from: MACHINE_ID,
      userIds: ids.slice(start, start + EVENT_CHUNK),
      payload,
    });
  }
}

/** Tells every other machine that cached permissions are stale. */
let lastForget = 0;
export function forwardForget() {
  const now = Date.now();
  // One change can finish two response events; one post is enough.
  if (now - lastForget < 50) return;
  lastForget = now;
  post('/internal/forget', { at: now });
}

/**
 * How long a peer's last good list survives a failed answer. A slow answer
 * must not hide people; a machine that stays away longer must not leave
 * ghosts in the member list or in a room.
 */
const KEEP_GOOD_MS = 30_000;

/** Ids that hold a socket on another machine, cached for five seconds. */
let onlineCache = { at: 0, ids: new Map() };
const ONLINE_MS = 5_000;
/** The last good answer from each machine, so a slow one hides no one. */
const lastGoodOnline = new Map();

/**
 * Each id with the time its answer was true, and whether it comes from a kept
 * answer. A client must not show an older answer as if it were new: a presence
 * event that took a retry can arrive after the person already left, and a kept
 * answer is shown as "last seen", not as a fresh green dot.
 * @returns {Promise<Map<string, { at: number, stale: boolean }>>}
 */
export async function remoteOnlineIds() {
  if (!BUS_ON) return new Map();
  const now = Date.now();
  if (now - onlineCache.at < ONLINE_MS) return onlineCache.ids;
  const answers = await Promise.all(
    PEERS.map(async (peer) => {
      try {
        const res = await fetch(`${peer}/internal/online`, {
          headers: { 'x-cove-bus': SECRET },
          // Cold calls to a far machine measured 1.2 s; a short limit hid its
          // people from every new socket until the route warmed up.
          signal: AbortSignal.timeout(1_500),
        });
        if (!res.ok) {
          notePeerFailure('online', peer, `status ${res.status}`);
          return null;
        }
        const data = await res.json();
        const list = (data?.userIds ?? []).filter((id) => typeof id === 'string');
        lastGoodOnline.set(peer, { at: now, ids: list });
        wakePeer(peer);
        return list;
      } catch (err) {
        // A sleeping or broken peer contributes no fresh ids, never an error.
        notePeerFailure('online', peer, failureReason(err));
        return null;
      }
    }),
  );
  const ids = new Map();
  PEERS.forEach((peer, index) => {
    const fresh = answers[index];
    if (fresh) {
      for (const id of fresh) ids.set(id, { at: now, stale: false });
      return;
    }
    const good = lastGoodOnline.get(peer);
    if (good && now - good.at <= KEEP_GOOD_MS) {
      for (const id of good.ids) ids.set(id, { at: good.at, stale: true });
    }
  });
  // A total miss is cached only for a second, so the next ask retries and a
  // peer that comes back wakes its waiting events quickly. A partial answer
  // still keeps the usual five seconds.
  const missed = answers.every((answer) => answer === null);
  onlineCache = { at: missed ? now - ONLINE_MS + 1_000 : now, ids };
  return ids;
}

/** Drops the cached peer presence, for tests and for a fast reconnect. */
export function forgetRemoteOnline() {
  onlineCache = { at: 0, ids: new Map() };
}

/**
 * Voice membership on the other machines. A call is one room even when the
 * callers are in different places, so the seat count and the list of people to
 * call must include them. Short cache: a join or a leave should land quickly,
 * and a busy room would otherwise ask on every event.
 */
let voiceCache = { at: 0, members: [] };
const VOICE_MS = 700;

/**
 * The last good answer from each machine. A slow answer must not hide the
 * people who sit in that region, which is what happened when Singapore's
 * answer once took longer than the limit.
 */
const lastGoodVoice = new Map();

export async function remoteVoiceMembers() {
  if (!BUS_ON) return [];
  const now = Date.now();
  if (now - voiceCache.at < VOICE_MS) return voiceCache.members;
  const answers = await Promise.all(
    PEERS.map(async (peer) => {
      try {
        const res = await fetch(`${peer}/internal/voice`, {
          headers: { 'x-cove-bus': SECRET },
          // A live London call took longer than 400 ms once and the room
          // looked empty to a new socket. One slow region must not hide its
          // people, so this waits as long as the other bus calls.
          signal: AbortSignal.timeout(1_500),
        });
        if (!res.ok) {
          notePeerFailure('voice', peer, `status ${res.status}`);
          return null;
        }
        const data = await res.json();
        const list = (data?.members ?? []).filter(
          (entry) => entry && typeof entry.channelId === 'string' && typeof entry.userId === 'string',
        );
        lastGoodVoice.set(peer, { at: now, members: list });
        wakePeer(peer);
        return list;
      } catch (err) {
        // A peer that is down contributes no fresh members, never an error.
        notePeerFailure('voice', peer, failureReason(err));
        return null;
      }
    }),
  );
  const members = [];
  PEERS.forEach((peer, index) => {
    const fresh = answers[index];
    if (fresh) {
      members.push(...fresh);
      return;
    }
    const good = lastGoodVoice.get(peer);
    if (good && now - good.at <= KEEP_GOOD_MS) members.push(...good.members);
  });
  voiceCache = { at: now, members };
  return members;
}

/** Makes the next room question ask the peers again. */
export function forgetRemoteVoice() {
  voiceCache = { at: 0, members: [] };
}

/**
 * Asks each peer whether it is up, and which place it runs in. Used by the
 * status page so it never paints a region green without a real answer.
 *
 * A machine on the other side of the world can take a second to answer the
 * first time (a cold socket and a cold route), so the limit is generous and
 * the answer is kept for a few seconds. Without the cache, every status view
 * would repeat the slow probe, and a 437 ms answer was racing a 450 ms limit.
 *
 * No kept answer here: the status page must never show a region up from
 * memory. A miss says "not checked", which is the truth.
 */
let healthCache = { at: 0, value: [] };
const HEALTH_MS = 5_000;

export async function peerHealth() {
  if (!BUS_ON) return [];
  if (Date.now() - healthCache.at < HEALTH_MS) return healthCache.value;
  const value = await Promise.all(
    PEERS.map(async (peer) => {
      const started = Date.now();
      try {
        const res = await fetch(`${peer}/internal/health`, {
          headers: { 'x-cove-bus': SECRET },
          signal: AbortSignal.timeout(1_500),
        });
        if (!res.ok) {
          notePeerFailure('health', peer, `status ${res.status}`);
          return { ok: false, region: '', machineId: '', ms: Date.now() - started };
        }
        const data = await res.json();
        wakePeer(peer);
        return {
          ok: true,
          region: String(data?.region ?? ''),
          machineId: String(data?.machineId ?? ''),
          ms: Date.now() - started,
        };
      } catch (err) {
        notePeerFailure('health', peer, failureReason(err));
        return { ok: false, region: '', machineId: '', ms: Date.now() - started };
      }
    }),
  );
  healthCache = { at: Date.now(), value };
  return value;
}

/**
 * Calls an internal route on every machine and waits for the answers. A
 * recovery must know that each machine closed the account's live sockets
 * before it reports success, so this bypasses the background event queue.
 * The secret is sent only on the private network and is never returned.
 */
export async function postEveryPeer(path, body, { timeout = 2_500, tries = 2 } = {}) {
  if (!BUS_ON) return { on: false, results: [] };
  const payload = JSON.stringify(body);
  const results = await Promise.all(
    PEERS.map(async (peer) => {
      let last = 'no answer';
      for (let attempt = 1; attempt <= tries; attempt += 1) {
        try {
          const res = await fetch(`${peer}${path}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-cove-bus': SECRET },
            body: payload,
            signal: AbortSignal.timeout(timeout),
          });
          const data = await res.json().catch(() => ({}));
          if (res.ok) {
            return {
              peer,
              ok: true,
              data,
              closed: Number(data?.closed ?? 0) || 0,
              left: Number(data?.left ?? 0) || 0,
              removed: Array.isArray(data?.removed)
                ? data.removed.filter((id) => typeof id === 'string')
                : [],
            };
          }
          last = `status ${res.status}`;
        } catch (err) {
          last = failureReason(err);
        }
        if (attempt < tries) await new Promise((resolve) => setTimeout(resolve, 250));
      }
      notePeerFailure('revoke', peer, last);
      return { peer, ok: false, error: last };
    }),
  );
  return { on: true, results };
}

/** Compares the shared secret without leaking its length or timing. */
export function busSecretMatches(value) {
  const given = Buffer.from(String(value ?? ''), 'utf8');
  const want = Buffer.from(SECRET, 'utf8');
  if (given.length !== want.length || want.length === 0) return false;
  return timingSafeEqual(given, want);
}

export function busStats() {
  return {
    on: BUS_ON,
    peers: PEERS.length,
    queued: queue.length,
    sent,
    failed,
    dropped,
    retried,
    peerFailures: peerFailureCount,
    duplicateEvents,
    voiceEvictions,
  };
}

/**
 * Ask each peer for its own seats and open sockets in one private response.
 * A missing or malformed response is unknown, never an empty machine.
 * Machine ids let the caller detect a shared address that answered twice.
 */
export async function peerVoiceHealth() {
  if (!BUS_ON) return { expected: 0, snapshots: [] };
  const snapshots = await Promise.all(
    PEERS.map(async (peer) => {
      try {
        const response = await fetch(`${peer}/internal/voice-health`, {
          headers: { 'x-cove-bus': SECRET },
          // A cold cross-region call can take more than 1.5 s. This probe runs
          // in the background every minute, so a longer limit is safe.
          signal: AbortSignal.timeout(5_000),
        });
        if (!response.ok) {
          notePeerFailure('voice-health', peer, `status ${response.status}`);
          return null;
        }
        const data = await response.json();
        if (
          typeof data?.machineId !== 'string' ||
          !data.machineId ||
          !Array.isArray(data.members) ||
          !Array.isArray(data.onlineIds) ||
          !data.members.every(
            (entry) =>
              entry && typeof entry.channelId === 'string' && typeof entry.userId === 'string',
          ) ||
          !data.onlineIds.every((id) => typeof id === 'string')
        ) {
          notePeerFailure('voice-health', peer, 'invalid snapshot');
          return null;
        }
        wakePeer(peer);
        return { machineId: data.machineId, members: data.members, onlineIds: data.onlineIds };
      } catch (error) {
        notePeerFailure('voice-health', peer, failureReason(error));
        return null;
      }
    }),
  );
  // COVE_PEERS lists every machine, so it can include this machine's own
  // private address. A snapshot with our own machine id is this machine, not
  // a peer; drop it and lower the expected count so drift can become clear.
  const own = snapshots.filter((snapshot) => snapshot?.machineId === MACHINE_ID).length;
  const peers = snapshots.filter((snapshot) => snapshot?.machineId !== MACHINE_ID);
  return { expected: Math.max(0, PEERS.length - own), snapshots: peers };
}
