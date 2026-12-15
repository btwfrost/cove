import crypto from 'node:crypto';

/**
 * Privacy-light product counters.
 *
 * These counters answer one question: where do new people stop? They store a
 * day, a fixed event name and a number. They never store an IP address, a
 * username, an email, a message, a server name or any other content.
 *
 * Each event is one statement, so the database load stays small and predictable
 * against the free compute allowance. `bumpOnce` adds a second statement only
 * on the day it first sees that key, so it stays cheap.
 *
 * A "only once" key is an HMAC, never a raw user id or address. Set
 * METRICS_SECRET to keep keys stable across machines and restarts.
 */

/** The only names a counter may use. An unknown name is ignored. */
export const METRIC_NAMES = [
  'visit',
  'signup',
  'active',
  'first_message',
  'join',
  'invite',
  'return',
];

const ALLOWED = new Set(METRIC_NAMES);
const MAX_BY = 10_000;
const MAX_KEY = 80;
const MAX_DAYS = 90;
const PRUNE_DAYS = 45;
const SECRET =
  String(
    process.env.METRICS_SECRET || process.env.COVE_BUS_SECRET || process.env.DATABASE_URL || '',
  ).trim() || crypto.randomBytes(32).toString('hex');
/** No raw identifier reaches Postgres. The HMAC is stable for this server. */
function privateKey(name, day, key) {
  return crypto
    .createHmac('sha256', SECRET)
    .update(`${name}:${day}:${key}`)
    .digest('hex')
    .slice(0, 40);
}
/** Keys already settled in this process, so a message does not retry forever. */
const settled = new Set();
const MAX_SETTLED = 20_000;
let lastPrune = '';

/** True for a name in the fixed list. */
export function validName(name) {
  return typeof name === 'string' && ALLOWED.has(name);
}

/** The UTC day for a time, as `YYYY-MM-DD`. */
export function dayKey(at = Date.now()) {
  const date = new Date(Number(at) || 0);
  if (Number.isNaN(date.getTime())) return dayKey(0);
  return date.toISOString().slice(0, 10);
}

/**
 * A stable key for a "only once" counter, such as one visit per browser per
 * day. `bumpOnce` hashes the result again before it is stored.
 */
export function onceKey(...parts) {
  const joined = parts
    .map((part) => String(part ?? '').trim())
    .filter(Boolean)
    .join(':');
  if (joined.length <= MAX_KEY) return joined;
  return crypto.createHash('sha256').update(joined).digest('hex');
}

/** One day back from a day string, used to build the summary range. */
function dayBefore(day) {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return dayKey(date.getTime());
}

/** The last `days` UTC days, oldest first. */
export function dayRange(days = 14) {
  const wanted = days === undefined || days === null ? 14 : Number(days);
  const count = Math.min(
    MAX_DAYS,
    Math.max(1, Math.trunc(Number.isFinite(wanted) ? wanted : 14)),
  );
  const out = [];
  let day = dayKey();
  for (let index = 0; index < count; index += 1) {
    out.unshift(day);
    day = dayBefore(day);
  }
  return out;
}

// The schema lives here so db.mjs can append it at boot. initDb is not called
// from this module: a unit test imports the helpers with no database at all.
export const METRICS_SQL = `
CREATE TABLE IF NOT EXISTS metrics_daily (
  day   TEXT NOT NULL,
  name  TEXT NOT NULL,
  count BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (day, name)
);
CREATE TABLE IF NOT EXISTS metric_once (
  day  TEXT NOT NULL,
  name TEXT NOT NULL,
  key  TEXT NOT NULL,
  PRIMARY KEY (day, name, key)
);
`;

/** The database is loaded only when a counter is written or read. */
let database = null;
async function db() {
  if (!database) database = await import('./db.mjs');
  return database;
}

function cleanBy(by) {
  const value = Math.trunc(Number(by));
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(value, MAX_BY);
}

/**
 * Adds one to a counter for today. Never throws: a failed counter must not
 * break a sign-up or a message. Returns false when nothing was written.
 */
export async function bump(name, by = 1) {
  if (!validName(name)) return false;
  const amount = cleanBy(by);
  if (!amount) return false;
  try {
    const { run } = await db();
    await run(
      `INSERT INTO metrics_daily (day, name, count)
       VALUES ($1, $2, $3)
       ON CONFLICT (day, name) DO UPDATE
         SET count = metrics_daily.count + EXCLUDED.count`,
      [dayKey(), name, amount],
    );
    return true;
  } catch (error) {
    console.error(`[metrics] ${name}: ${error instanceof Error ? error.message : 'write failed'}`);
    return false;
  }
}

/**
 * Adds one to a counter only the first time this key is seen today, such as a
 * visit from one browser. The unique row is the lock, so no transaction and no
 * second read are needed.
 */
export async function bumpOnce(name, key, { lifetime = false } = {}) {
  if (!validName(name)) return false;
  const clean = String(key ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, MAX_KEY);
  if (!clean) return false;
  const day = lifetime ? 'once' : dayKey();
  const stored = privateKey(name, day, clean);
  const cacheKey = `${day}:${stored}`;
  if (settled.has(cacheKey)) return false;
  try {
    const { run } = await db();
    const inserted = await run(
      `INSERT INTO metric_once (day, name, key)
       VALUES ($1, $2, $3)
       ON CONFLICT (day, name, key) DO NOTHING`,
      [day, name, stored],
    );
    if (settled.size >= MAX_SETTLED) settled.clear();
    settled.add(cacheKey);
    void pruneOnce(run);
    if (inserted !== 1) return false;
    await bump(name);
    return true;
  } catch (error) {
    console.error(`[metrics] ${name}: ${error instanceof Error ? error.message : 'once failed'}`);
    return false;
  }
}

/** Drop daily keys after six weeks. Lifetime keys have day = 'once'. */
async function pruneOnce(run) {
  const today = dayKey();
  if (lastPrune === today) return;
  lastPrune = today;
  try {
    const cutoff = dayKey(Date.now() - PRUNE_DAYS * 24 * 60 * 60 * 1000);
    await run("DELETE FROM metric_once WHERE day <> 'once' AND day < $1", [cutoff]);
  } catch {
    /* a failed prune must not break a counter */
  }
}

/**
 * The rates between the first-week steps. A rate is null, not zero, when the
 * step before it has no data: an empty day is not a failed conversion.
 *
 * These are event rates, not a person-by-person cohort. A rate can pass 100%
 * when people who signed up earlier act in this window, so the page explains
 * that next to the numbers.
 */
export function funnelRates(counts = {}) {
  const value = (name) => Math.max(0, Math.trunc(Number(counts?.[name]) || 0));
  const rate = (top, bottom) =>
    bottom > 0 ? Math.round((top / bottom) * 1000) / 10 : null;
  const visit = value('visit');
  const signup = value('signup');
  const firstMessage = value('first_message');
  const active = value('active');
  const invite = value('invite');
  return [
    {
      id: 'signup',
      label: 'Visit to signup',
      numerator: signup,
      denominator: visit,
      rate: rate(signup, visit),
    },
    {
      id: 'first_message',
      label: 'Signup to first message',
      numerator: firstMessage,
      denominator: signup,
      rate: rate(firstMessage, signup),
    },
    {
      id: 'invite',
      label: 'Active to invite',
      numerator: invite,
      denominator: active,
      rate: rate(invite, active),
    },
  ];
}

/**
 * The raw counter rows for the last `days` UTC days, oldest first.
 * The caller fills missing days with zeros, so this stays one query.
 */
export async function summary(days = 14) {
  const range = dayRange(days);
  const first = range[0];
  const last = range[range.length - 1];
  try {
    const { all } = await db();
    const rows = await all(
      `SELECT day, name, count FROM metrics_daily
        WHERE day >= $1 AND day <= $2
        ORDER BY day ASC, name ASC`,
      [first, last],
    );
    return {
      days: range,
      rows: rows.map((row) => ({
        day: String(row.day),
        name: String(row.name),
        count: Number(row.count) || 0,
      })),
    };
  } catch (error) {
    console.error(`[metrics] summary: ${error instanceof Error ? error.message : 'read failed'}`);
    return { days: range, rows: [] };
  }
}
