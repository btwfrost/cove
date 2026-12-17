import pg from 'pg';
import { directNeonUrl } from './dbUrl.mjs';
import { applyMigrations } from './migrations.mjs';

// int8/bigint as a number: timestamps are milliseconds and stay well under 2^53.
pg.types.setTypeParser(20, (value) => (value === null ? null : Number(value)));

const configuredUrl = String(process.env.DATABASE_URL ?? '').trim();

if (!configuredUrl) {
  throw new Error(
    'DATABASE_URL is not set. Copy .env.example to .env and paste the Postgres connection string.',
  );
}

// Neon's pooler keeps an idle backend open after the app has released its
// client. That idle backend wakes the Neon compute and defeats scale-to-zero.
// A small app has few machines, so connect directly by default. Set
// DB_POOLER=1 only when many serverless clients need the pooler.
const connectionString = directNeonUrl(configuredUrl, process.env.DB_POOLER === '1');

// A private CA can be supplied for a self-hosted database. Hosted Postgres and
// other public hosts chain to a normal system root, so the certificate is
// verified by default; turning verification off would let a network attacker
// read or change every message.
const databaseCa = String(process.env.DATABASE_CA_CERT ?? '').replace(/\\n/g, '\n');

export const pool = new pg.Pool({
  connectionString,
  max: Number(process.env.DB_POOL) || 6,
  // Hosted Postgres needs TLS. A local Postgres usually does not.
  ssl: /sslmode=(require|verify-ca|verify-full)|neon\.tech|prisma\.io/.test(connectionString)
    ? { rejectUnauthorized: true, ...(databaseCa ? { ca: databaseCa } : {}) }
    : undefined,
});

pool.on('error', (error) => {
  console.error('[db] idle client error', error.message);
});

/** Applies every pending database migration. Safe to run on every boot. */
export async function initDb() {
  const client = await pool.connect();
  try {
    const applied = await applyMigrations(client);
    if (applied > 0) console.log(`[db] applied ${applied} migration(s)`);
  } finally {
    client.release();
  }
}

/** Every row of a query. */
export async function all(text, params = []) {
  const result = await pool.query(text, params);
  return result.rows;
}

/** The first row, or null. */
export async function one(text, params = []) {
  const result = await pool.query(text, params);
  return result.rows[0] ?? null;
}

/** Runs a statement and returns the affected row count. */
export async function run(text, params = []) {
  const result = await pool.query(text, params);
  return result.rowCount ?? 0;
}

/** One transaction on one connection. */
export async function tx(work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await work(client);
    await client.query('COMMIT');
    return out;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function closeDb() {
  await pool.end();
}

export const AVATAR_COLORS = [
  '#5865f2',
  '#7c9cff',
  '#f7a3ff',
  '#ffb86b',
  '#ff7a8a',
  '#9fe870',
  '#8cd9ff',
  '#c6a4ff',
  '#8fc8ff',
  '#62ffd0',
  '#ffb27d',
  '#38d9ff',
  '#ff9a5c',
  '#8ee06a',
  '#ff77d1',
  '#cbd5e1',
  '#9ed8ff',
];

export function pickColor(seed) {
  let sum = 0;
  for (const ch of seed) sum += ch.charCodeAt(0);
  return AVATAR_COLORS[sum % AVATAR_COLORS.length];
}
