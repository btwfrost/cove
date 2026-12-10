/**
 * Adds two demo accounts to the database so you can try Cove alone:
 *   npm run seed
 *
 * demo1 / cove-demo-123  and  demo2 / cove-demo-123, both members of "Cove Demo".
 * The script does nothing if the accounts already exist.
 */
import crypto from 'node:crypto';
import { closeDb, initDb, one, pickColor, run } from '../server/db.mjs';
import { hashPassword } from '../server/auth.mjs';

const PASSWORD = 'cove-demo-123';

async function ensureUser(username, displayName) {
  const existing = await one('SELECT * FROM users WHERE username = $1', [username]);
  if (existing) return { id: existing.id, created: false };
  const id = crypto.randomUUID();
  await run(
    `INSERT INTO users (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'online', $7)`,
    [id, username, displayName, hashPassword(PASSWORD), pickColor(username), '1000', Date.now()],
  );
  return { id, created: true };
}

async function ensureGuild(name, ownerId) {
  const existing = await one('SELECT * FROM guilds WHERE name = $1', [name]);
  if (existing) return { id: existing.id, created: false };
  const id = crypto.randomUUID();
  const time = Date.now();
  await run('INSERT INTO guilds (id, name, icon_color, owner_id, created_at) VALUES ($1, $2, $3, $4, $5)', [
    id,
    name,
    '#3ee0bb',
    ownerId,
    time,
  ]);
  await run(
    "INSERT INTO guild_members (guild_id, user_id, role, joined_at) VALUES ($1, $2, 'owner', $3)",
    [id, ownerId, time],
  );
  for (const [index, [channelName, type]] of [
    ['general', 'text'],
    ['voice-lab', 'text'],
    ['Lounge', 'voice'],
    ['Focus', 'voice'],
  ].entries()) {
    await run(
      'INSERT INTO channels (id, guild_id, name, type, topic, position, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [
        crypto.randomUUID(),
        id,
        channelName,
        type,
        type === 'text' && channelName === 'general' ? 'Say hello and try a voice room.' : '',
        index,
        time,
      ],
    );
  }
  await run('INSERT INTO invites (code, guild_id, created_by, created_at) VALUES ($1, $2, $3, $4)', [
    'covedemo',
    id,
    ownerId,
    time,
  ]);
  return { id, created: true };
}

async function main() {
  await initDb();

  const one_ = await ensureUser('demo1', 'Riley');
  const two = await ensureUser('demo2', 'Sam');
  const guild = await ensureGuild('Cove Demo', one_.id);

  await run(
    `INSERT INTO guild_members (guild_id, user_id, role, joined_at) VALUES ($1, $2, 'admin', $3)
     ON CONFLICT (guild_id, user_id) DO NOTHING`,
    [guild.id, two.id, Date.now()],
  );

  const general = await one("SELECT id FROM channels WHERE guild_id = $1 AND name = 'general'", [
    guild.id,
  ]);

  const count = await one('SELECT COUNT(*) AS n FROM messages WHERE channel_id = $1', [general.id]);
  if (count.n === 0) {
    const lines = [
      [one_.id, 'Welcome to Cove. Try a voice room in the sidebar — it opens in one click.'],
      [two.id, 'Mic check. **Latency feels good** from here.'],
      [one_.id, 'Type `Ctrl K` to jump to any channel or person.'],
    ];
    let stamp = Date.now() - 60_000 * 5;
    for (const [authorId, content] of lines) {
      await run(
        'INSERT INTO messages (id, channel_id, author_id, content, created_at) VALUES ($1, $2, $3, $4, $5)',
        [crypto.randomUUID(), general.id, authorId, content, stamp],
      );
      stamp += 45_000;
    }
  }

  console.log('Demo ready. Sign in as demo1 or demo2 with password:', PASSWORD);
}

main()
  .catch((error) => {
    console.error('Seed failed:', error.message);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
