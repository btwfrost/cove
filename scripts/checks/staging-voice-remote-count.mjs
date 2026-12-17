import { pool, closeDb } from '/app/server/db.mjs';
const result = await pool.query("SELECT (SELECT count(*)::int FROM users WHERE username LIKE 'staging_voice_%') AS users, (SELECT count(*)::int FROM guilds WHERE name ILIKE 'staging voice%') AS guilds");
console.log(JSON.stringify(result.rows[0]));
await closeDb();
