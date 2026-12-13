// Create or refresh the official server row for the directory.
//
//   node --env-file=.env scripts/seed-official.mjs <owner-username>
//
// The owner must be an existing account. The script makes four servers with a
// text channel and a voice room each, marks them official and listed, and
// writes an invite code. Running it again updates the text and tags instead of
// making duplicates. It prints the invite codes it made or found.

import crypto from 'node:crypto';
import { closeDb, initDb, one, run } from '../server/db.mjs';

const SERVERS = [
  {
    name: 'Cove Lounge',
    blurb: 'The official hangout. Say hello, ask a question, or test your microphone.',
    tags: ['community', 'voice', 'tech'],
    text: 'general',
    voice: 'Lounge',
  },
  {
    name: 'Game Night',
    blurb: 'Find a squad for tonight. Voice rooms for co-op, shooters and tabletop.',
    tags: ['gaming', 'voice'],
    text: 'looking-for-group',
    voice: 'Game room',
  },
  {
    name: 'Music Room',
    blurb: 'Share what you are listening to, swap playlists, and talk about gear.',
    tags: ['music', 'art'],
    text: 'now-playing',
    voice: 'Listening room',
  },
  {
    name: 'Builders',
    blurb: 'A place for developers and makers to compare notes and ship small things.',
    tags: ['tech', 'study'],
    text: 'projects',
    voice: 'Standup',
  },
];

function fail(message) {
  console.error(`error: ${message}`);
  process.exitCode = 1;
}

async function main() {
  const username = String(process.argv[2] ?? '').trim().toLowerCase();
  if (!username) return fail('give the owner username, for example: cove');

  await initDb();
  const owner = await one('SELECT id, username FROM users WHERE username = $1', [username]);
  if (!owner) return fail(`no account named “${username}”.`);

  const owned = await one('SELECT count(*)::int AS n FROM guilds WHERE owner_id = $1', [owner.id]);
  const room = 5 - Number(owned?.n ?? 0);
  if (room < SERVERS.length) {
    console.warn(
      `note: ${username} owns ${owned.n} servers. The app limit is five, so a person may own at most five; the script writes past that limit.`,
    );
  }

  for (const [index, entry] of SERVERS.entries()) {
    // The first entry is pinned above the next ones.
    const featured = SERVERS.length - index;
    const existing = await one(
      'SELECT id, name FROM guilds WHERE owner_id = $1 AND name = $2 ORDER BY created_at LIMIT 1',
      [owner.id, entry.name],
    );
    const time = Date.now();
    let id = existing?.id;
    if (id) {
      await run(
        'UPDATE guilds SET directory_blurb = $1, directory_tags = $2, directory_official = TRUE, directory_featured = $4, listed = TRUE WHERE id = $3',
        [entry.blurb, entry.tags, id, featured],
      );
    } else {
      id = crypto.randomUUID();
      await run(
        `INSERT INTO guilds
           (id, name, icon_color, owner_id, created_at, listed, directory_blurb,
            directory_tags, directory_official, directory_featured)
         VALUES ($1, $2, $3, $4, $5, TRUE, $6, $7, TRUE, $8)`,
        [id, entry.name, '#3ee0bb', owner.id, time, entry.blurb, entry.tags, featured],
      );
      await run(
        "INSERT INTO guild_members (guild_id, user_id, role, joined_at) VALUES ($1, $2, 'owner', $3)",
        [id, owner.id, time],
      );
      await run(
        "INSERT INTO channels (id, guild_id, name, type, topic, position, created_at) VALUES ($1, $2, $3, 'text', '', 0, $4)",
        [crypto.randomUUID(), id, entry.text, time],
      );
      await run(
        "INSERT INTO channels (id, guild_id, name, type, topic, position, created_at) VALUES ($1, $2, $3, 'voice', '', 1, $4)",
        [crypto.randomUUID(), id, entry.voice, time],
      );
    }

    let invite = await one('SELECT code FROM invites WHERE guild_id = $1 ORDER BY created_at LIMIT 1', [id]);
    if (!invite) {
      invite = { code: crypto.randomBytes(4).toString('hex') };
      await run('INSERT INTO invites (code, guild_id, created_by, created_at) VALUES ($1, $2, $3, $4)', [
        invite.code,
        id,
        owner.id,
        Date.now(),
      ]);
    }
    console.log(`${entry.name.padEnd(14)} /app?invite=${invite.code}  /servers/${id}`);
  }

  console.log('\nThe servers are listed. Add people, then check /servers on the live site.');
}

main()
  .then(async () => {
    await closeDb();
    process.exit(process.exitCode ?? 0);
  })
  .catch(async (error) => {
    console.error(error instanceof Error ? error.message : error);
    await closeDb().catch(() => undefined);
    process.exit(1);
  });
