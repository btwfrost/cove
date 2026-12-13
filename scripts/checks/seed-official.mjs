// Checks the official seed against a real Postgres.
//
//   npm run check:seed
//
// A disposable database is expected. The test makes its own owner and member,
// and removes every row it makes. It refuses a remote database unless
// COVE_SEED_TEST=1 is set, so a stray .env cannot seed production by accident.
//
// The seed is a child process, exactly as an operator runs it. A second run
// must not add rows, and --replace-legacy must remove only official servers.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const OWNER = 'seedtest_owner';
const MEMBER = 'seedtest_member';
const DB_URL = String(process.env.DATABASE_URL ?? '').trim();
const LOCAL = /@(localhost|127\.0\.0\.1|\[::1\])(:|\/)/.test(DB_URL);
const ALLOWED = Boolean(DB_URL) && (LOCAL || process.env.COVE_SEED_TEST === '1');
const SKIP = !DB_URL
  ? 'Set DATABASE_URL to a disposable test database.'
  : 'DATABASE_URL is not local. Set COVE_SEED_TEST=1 to allow this test.';
const db = ALLOWED ? await import('../../server/db.mjs') : null;

function runSeed(extra = []) {
  return spawnSync(
    process.execPath,
    ['scripts/seed-official.mjs', OWNER, ...extra],
    {
      cwd: ROOT,
      env: { ...process.env, DATABASE_URL: DB_URL },
      encoding: 'utf8',
      timeout: 120_000,
    },
  );
}

async function count(table, guildId) {
  const row = await db.one(`SELECT count(*)::int AS n FROM ${table} WHERE guild_id = $1`, [
    guildId,
  ]);
  return row?.n ?? 0;
}

async function cleanup(ownerId) {
  if (!ownerId) return;
  // The guild rows cascade to channels, messages, roles, pins and overrides.
  await db.run('DELETE FROM guilds WHERE owner_id = $1', [ownerId]);
  await db.run('DELETE FROM media WHERE owner_id = $1', [ownerId]);
  await db.run('DELETE FROM users WHERE username = ANY($1::text[])', [[OWNER, MEMBER]]);
}

test('official seed', { skip: ALLOWED ? false : SKIP }, async (t) => {
  await db.initDb();

  // A failed earlier run must not change the counts.
  const stale = await db.one(
    'SELECT id FROM users WHERE username = ANY($1::text[]) LIMIT 1',
    [[OWNER, MEMBER]],
  );
  if (stale) {
    const staleOwner = await db.one('SELECT id FROM users WHERE username = $1', [OWNER]);
    await db.run('DELETE FROM guilds WHERE owner_id = $1', [staleOwner.id]);
    await db.run('DELETE FROM media WHERE owner_id = $1', [staleOwner.id]);
    await db.run('DELETE FROM users WHERE username = ANY($1::text[])', [[OWNER, MEMBER]]);
  }

  const time = Date.now();
  const ownerId = crypto.randomUUID();
  const memberId = crypto.randomUUID();
  for (const [id, username] of [
    [ownerId, OWNER],
    [memberId, MEMBER],
  ]) {
    await db.run(
      `INSERT INTO users (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
       VALUES ($1, $2, $2, 'not-a-real-hash', '#3ee0bb', $3, 'online', $4)`,
      [id, username, username.slice(-4), time],
    );
  }
  t.after(async () => {
    await cleanup(ownerId);
    await db.closeDb();
  });

  const first = runSeed();
  assert.equal(first.status, 0, `seed failed:\n${first.stderr || first.stdout}`);

  const guild = await db.one(
    'SELECT * FROM guilds WHERE owner_id = $1 AND directory_official = TRUE',
    [ownerId],
  );
  assert.ok(guild, 'the official guild was made');
  assert.equal(guild.name, 'Cove Community');
  assert.equal(guild.listed, true);
  assert.ok(guild.icon_media_id, 'the icon came from public/icon-512.png');
  const icon = await db.one('SELECT mime FROM media WHERE id = $1', [guild.icon_media_id]);
  assert.equal(icon?.mime, 'image/png');

  const channels = await count('channels', guild.id);
  const categories = await count('channel_categories', guild.id);
  assert.equal(channels, 13);
  assert.equal(categories, 4);

  const roles = await db.all('SELECT name FROM guild_roles WHERE guild_id = $1', [guild.id]);
  const roleNames = roles.map((row) => row.name).sort();
  assert.deepEqual(roleNames, ['Moderator', 'Rules agreed', 'Staff']);

  const posts = await db.one(
    `SELECT count(*)::int AS n FROM messages
      WHERE channel_id IN (SELECT id FROM channels WHERE guild_id = $1)`,
    [guild.id],
  );
  assert.equal(posts.n, 3, 'welcome, announcement and rules posts');
  const pins = await db.one(
    `SELECT count(*)::int AS n FROM message_pins
      WHERE channel_id IN (SELECT id FROM channels WHERE guild_id = $1)`,
    [guild.id],
  );
  assert.equal(pins.n, 3);
  const overrides = await db.one(
    `SELECT count(*)::int AS n FROM channel_overrides
      WHERE channel_id IN (SELECT id FROM channels WHERE guild_id = $1)`,
    [guild.id],
  );
  assert.equal(overrides.n, 6, 'three read-only channels for member and Staff');

  // Reacting to the rules post with a check mark gives a role with no powers.
  const ruleRole = await db.one(
    `SELECT rr.emoji, r.name, r.permissions
       FROM reaction_roles rr
       JOIN guild_roles r ON r.id = rr.role_id
      WHERE rr.guild_id = $1 AND rr.message_id = $2`,
    [guild.id, 'c0de0000-0000-4000-8000-000000000013'],
  );
  assert.equal(ruleRole?.emoji, '✅');
  assert.equal(ruleRole?.name, 'Rules agreed');
  assert.equal(ruleRole?.permissions, 0);

  const member = await db.one(
    'SELECT role FROM guild_members WHERE guild_id = $1 AND user_id = $2',
    [guild.id, ownerId],
  );
  assert.equal(member?.role, 'owner');

  // A second run updates the same rows. Nothing is added.
  const second = runSeed();
  assert.equal(second.status, 0, `second seed failed:\n${second.stderr || second.stdout}`);
  const sameGuild = await db.one('SELECT id FROM guilds WHERE owner_id = $1', [ownerId]);
  assert.equal(sameGuild.id, guild.id, 'the same server is reused');
  assert.equal(await count('channels', guild.id), channels);
  assert.equal(await count('channel_categories', guild.id), categories);
  assert.equal(
    await db.one('SELECT count(*)::int AS n FROM guild_roles WHERE guild_id = $1', [guild.id]).then(
      (row) => row.n,
    ),
    3,
  );
  assert.equal(
    await db.one(
      'SELECT count(*)::int AS n FROM reaction_roles WHERE guild_id = $1',
      [guild.id],
    ).then((row) => row.n),
    1,
  );

  // A private server and an official server can share a name. The flag must
  // remove only the official one, and only when it is asked for.
  await db.run(
    `INSERT INTO guilds (id, name, icon_color, owner_id, created_at, directory_official)
     VALUES ($1, 'Builders', '#7c9cff', $2, $3, FALSE),
            ($4, 'Builders', '#7c9cff', $2, $3, TRUE)`,
    [crypto.randomUUID(), ownerId, time, crypto.randomUUID()],
  );
  const plain = runSeed();
  assert.equal(plain.status, 0, `seed without the flag failed:\n${plain.stderr || plain.stdout}`);
  assert.equal(
    await db.one(
      "SELECT count(*)::int AS n FROM guilds WHERE owner_id = $1 AND name = 'Builders'",
      [ownerId],
    ).then((row) => row.n),
    2,
    'the flag is off, so both servers stay',
  );

  const replaced = runSeed(['--replace-legacy']);
  assert.equal(replaced.status, 0, `seed with the flag failed:\n${replaced.stderr || replaced.stdout}`);
  const left = await db.all(
    "SELECT directory_official FROM guilds WHERE owner_id = $1 AND name = 'Builders'",
    [ownerId],
  );
  assert.deepEqual(
    left.map((row) => row.directory_official),
    [false],
    'only the private server with that name stays',
  );
  const kept = await db.one(
    'SELECT id FROM guilds WHERE owner_id = $1 AND directory_official = TRUE',
    [ownerId],
  );
  assert.equal(kept?.id, guild.id);
});
