import { pool, closeDb } from '/app/server/db.mjs';
const COUNT_SQL = "SELECT (SELECT count(*)::int FROM users WHERE username LIKE 'staging_voice_%') AS users, (SELECT count(*)::int FROM guilds WHERE name ILIKE 'staging voice%') AS guilds";
const before = await pool.query(COUNT_SQL);
const client = await pool.connect();
try {
  await client.query('BEGIN');
  const guilds = await client.query("DELETE FROM guilds WHERE name ILIKE 'staging voice%'");
  const users = await client.query("DELETE FROM users WHERE username LIKE 'staging_voice_%'");
  await client.query('COMMIT');
  const after = await pool.query(COUNT_SQL);
  console.log(JSON.stringify({ before: before.rows[0], deleted: { guilds: guilds.rowCount, users: users.rowCount }, after: after.rows[0] }));
} catch (error) {
  await client.query('ROLLBACK');
  throw error;
} finally {
  client.release();
  await closeDb();
}
