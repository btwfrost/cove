import crypto from 'node:crypto';
import { pool, closeDb } from '/app/server/db.mjs';
import { directNeonUrl } from '/app/server/dbUrl.mjs';
let identity;
try {
  const system = await pool.query('SELECT system_identifier::text AS id FROM pg_control_system()');
  const database = await pool.query('SELECT oid::text AS id FROM pg_database WHERE datname = current_database()');
  identity = `cluster:${system.rows[0].id}:${database.rows[0].id}`;
} catch {
  const raw = directNeonUrl(String(process.env.DATABASE_URL ?? '').trim(), false);
  if (!raw) throw new Error('DATABASE_URL is missing');
  const url = new URL(raw);
  identity = `url:${url.hostname}:${url.port || '5432'}/${url.pathname.replace(/^\//, '')}`;
}
console.log(crypto.createHash('sha256').update(identity).digest('hex'));
await closeDb();
