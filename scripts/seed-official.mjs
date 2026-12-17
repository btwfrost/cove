// Create or refresh the one official Cove Community server.
//
//   node --env-file=.env scripts/seed-official.mjs <owner-username>
//
// The owner must be an existing account. The script makes one listed server
// with a clean set of categories, channels, roles and channel permissions, and
// writes a welcome note, an announcement and the rules. Running it again
// updates the same rows instead of making duplicates.
//
// The first directory seed made four small official servers. Pass
// --replace-legacy to remove those four when the same owner still has them, so
// the directory has one clear front door. Without the flag the script only
// creates or updates, and it never removes a server that is not official.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { all, closeDb, initDb, one, run } from '../server/db.mjs';
import { PUBLIC_ORIGIN } from '../server/instance.mjs';
import { BITS, bitsFromNames } from '../server/perms.mjs';

const GUILD_NAME = 'Cove Community';
const GUILD_COLOR = '#3ee0bb';
const GUILD_BLURB =
  'The official Cove home. Say hello, get help, share what you build, and hear what is new.';
const GUILD_TAGS = ['community', 'voice', 'tech'];
const GUILD_FEATURED = 10;
const INVITE_CODE = 'covecommunity';
// Fixed ids keep a second run from making a second post.
const POST_IDS = {
  welcome: 'c0de0000-0000-4000-8000-000000000011',
  announcements: 'c0de0000-0000-4000-8000-000000000012',
  rules: 'c0de0000-0000-4000-8000-000000000013',
};
const LEGACY = ['Cove Lounge', 'Game Night', 'Music Room', 'Builders'];
// The first version of this script used one fixed id for the icon. A new
// content-based id replaces it, and this row is removed after the switch.
const LEGACY_ICON_ID = 'c0de0000-0000-4000-8000-000000000001';

const LAYOUT = [
  {
    category: 'Start here',
    channels: [
      {
        name: 'welcome',
        type: 'text',
        topic: 'A short tour. Start here, then say hello in #introductions.',
      },
      {
        name: 'announcements',
        type: 'text',
        topic: 'News and updates from the Cove team.',
      },
      {
        name: 'rules',
        type: 'text',
        topic: 'The short rules. React with the check mark when you agree.',
      },
    ],
  },
  {
    category: 'Community',
    channels: [
      { name: 'general', type: 'text', topic: 'Talk about anything. Keep it kind.' },
      {
        name: 'introductions',
        type: 'text',
        topic: 'New here? Tell us a little about you.',
      },
      {
        name: 'showcase',
        type: 'text',
        topic: 'Share what you make, play or write.',
      },
      { name: 'off-topic', type: 'text', topic: 'The side room. Memes welcome.' },
    ],
  },
  {
    category: 'Help',
    channels: [
      { name: 'help', type: 'text', topic: 'Ask about Cove. Someone will answer.' },
      {
        name: 'bug-reports',
        type: 'text',
        topic: 'Something broken? Say what happened and what you expected.',
      },
      {
        name: 'feedback',
        type: 'text',
        topic: 'Small ideas that make Cove better.',
      },
    ],
  },
  {
    category: 'Voice',
    channels: [
      { name: 'Lounge', type: 'voice', topic: '' },
      { name: 'Focus room', type: 'voice', topic: '' },
      { name: 'Help desk', type: 'voice', topic: '' },
    ],
  },
];

// Staff can shape the server. Moderators keep the room calm. Both are made
// roles: they add to the base member role and never carry manageGuild.
const ROLES = [
  {
    name: 'Staff',
    color: '#3ee0bb',
    position: 210,
    permissions: [
      'sendMessages',
      'addReactions',
      'createInvites',
      'manageChannels',
      'mentionEveryone',
      'timeoutMembers',
      'banMembers',
      'manageMessages',
      'pinMessages',
    ],
  },
  {
    name: 'Rules agreed',
    color: '#94a3b8',
    position: 10,
    permissions: [],
  },
  {
    name: 'Moderator',
    color: '#7dd3c7',
    position: 200,
    permissions: [
      'sendMessages',
      'addReactions',
      'createInvites',
      'mentionEveryone',
      'timeoutMembers',
      'banMembers',
      'manageMessages',
      'pinMessages',
    ],
  },
];

// Members read these channels; only staff write in them.
const READ_ONLY = ['welcome', 'announcements', 'rules'];

/** A valid v4-style UUID from the icon bytes, so a new picture gets a new URL. */
function iconIdFor(bytes) {
  const hex = crypto.createHash('sha256').update(bytes).digest('hex');
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(
    17,
    20,
  )}-${hex.slice(20, 32)}`;
}

const POSTS = {
  welcome: {
    channel: 'welcome',
    emoji: ['👋'],
    content: `**Welcome to Cove Community 👋**

This is the official home of Cove. Meet people, get help, share what you make, and hear what is new.

- Start in #introductions and say hello.
- Need a hand? Ask in #help.
- Voice rooms sit in the sidebar under **Voice**.

Be kind, and enjoy your stay.`,
  },
  announcements: {
    channel: 'announcements',
    emoji: ['🎉'],
    content: `**Cove Community is open**

We made one calm home for everyone. The old test rooms are gone: this is the place.

- #welcome for a short tour
- #rules for the house rules
- #help for support
- #feedback for ideas

Say hello in #general. We are glad you are here.`,
  },
  rules: {
    channel: 'rules',
    emoji: ['✅', '📜'],
    content: `**Cove Community rules**

1. **Be kind.** No harassment, hate or personal attacks.
2. **Keep it clean.** No spam, scams or illegal content.
3. **Stay on topic.** Use #help for support and #bug-reports for bugs.
4. **Respect privacy.** Do not share another person's messages or details.
5. **Follow the Cove rules.** Read them at ${PUBLIC_ORIGIN}/rules

React with ✅ when you agree. Staff may remove anyone who breaks these rules.`,
  },
};

function fail(message) {
  console.error(`error: ${message}`);
  process.exitCode = 1;
}

async function ensureGuild(owner) {
  // Only an official row is reused. A private server that happens to have the
  // name must not be published or filled with official content.
  const existing = await one(
    'SELECT * FROM guilds WHERE owner_id = $1 AND name = $2 AND directory_official = TRUE ORDER BY created_at LIMIT 1',
    [owner.id, GUILD_NAME],
  );
  if (existing) {
    await run(
      `UPDATE guilds SET name = $1, icon_color = $2, owner_id = $3, listed = TRUE,
              directory_blurb = $4, directory_tags = $5, directory_official = TRUE,
              directory_featured = $6, directory_blocked = FALSE
        WHERE id = $7`,
      [GUILD_NAME, GUILD_COLOR, owner.id, GUILD_BLURB, GUILD_TAGS, GUILD_FEATURED, existing.id],
    );
    return existing.id;
  }

  const id = crypto.randomUUID();
  await run(
    `INSERT INTO guilds
       (id, name, icon_color, owner_id, created_at, listed, directory_blurb,
        directory_tags, directory_official, directory_featured)
     VALUES ($1, $2, $3, $4, $5, TRUE, $6, $7, TRUE, $8)`,
    [id, GUILD_NAME, GUILD_COLOR, owner.id, Date.now(), GUILD_BLURB, GUILD_TAGS, GUILD_FEATURED],
  );
  return id;
}

async function ensureIcon(guildId, ownerId) {
  const file = ['public/icon-512.png', 'dist/icon-512.png']
    .map((name) => path.join(process.cwd(), name))
    .find((candidate) => fs.existsSync(candidate));
  if (!file) {
    console.warn('note: no icon-512.png found, so the server keeps its letter icon.');
    return;
  }
  const bytes = fs.readFileSync(file);
  const id = iconIdFor(bytes);
  await run(
    `INSERT INTO media (id, owner_id, kind, mime, bytes, url, size, created_at, name)
     VALUES ($1, $2, 'icon', 'image/png', $3, NULL, $4, $5, 'Cove Community icon')
     ON CONFLICT (id) DO UPDATE SET owner_id = EXCLUDED.owner_id, bytes = EXCLUDED.bytes,
       mime = EXCLUDED.mime, size = EXCLUDED.size, name = EXCLUDED.name`,
    [id, ownerId, bytes, bytes.length, Date.now()],
  );
  await run('UPDATE guilds SET icon_media_id = $1 WHERE id = $2', [id, guildId]);
  // The old fixed id was cached for a year. Drop it so nothing points at it.
  if (id !== LEGACY_ICON_ID) {
    await run('DELETE FROM media WHERE id = $1', [LEGACY_ICON_ID]);
  }
}

async function ensureMember(guildId, user) {
  await run(
    `INSERT INTO guild_members (guild_id, user_id, role, joined_at)
     VALUES ($1, $2, 'owner', $3)
     ON CONFLICT (guild_id, user_id) DO UPDATE SET role = 'owner'`,
    [guildId, user.id, Date.now()],
  );
}

async function ensureLayout(guildId) {
  const channelIds = new Map();
  for (const [index, group] of LAYOUT.entries()) {
    let category = await one(
      'SELECT id FROM channel_categories WHERE guild_id = $1 AND name = $2 ORDER BY created_at LIMIT 1',
      [guildId, group.category],
    );
    if (category) {
      await run('UPDATE channel_categories SET position = $1 WHERE id = $2', [
        index,
        category.id,
      ]);
    } else {
      category = { id: crypto.randomUUID() };
      await run(
        'INSERT INTO channel_categories (id, guild_id, name, position, created_at) VALUES ($1, $2, $3, $4, $5)',
        [category.id, guildId, group.category, index, Date.now()],
      );
    }

    for (const [position, entry] of group.channels.entries()) {
      const existing = await one(
        'SELECT id FROM channels WHERE guild_id = $1 AND lower(name) = lower($2) ORDER BY created_at LIMIT 1',
        [guildId, entry.name],
      );
      if (existing) {
        await run(
          'UPDATE channels SET name = $1, type = $2, topic = $3, position = $4, category_id = $5 WHERE id = $6',
          [entry.name, entry.type, entry.topic ?? '', position, category.id, existing.id],
        );
        channelIds.set(entry.name, existing.id);
      } else {
        const id = crypto.randomUUID();
        await run(
          'INSERT INTO channels (id, guild_id, name, type, topic, position, category_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
          [id, guildId, entry.name, entry.type, entry.topic ?? '', position, category.id, Date.now()],
        );
        channelIds.set(entry.name, id);
      }
    }
  }
  return channelIds;
}

async function ensureRoles(guildId) {
  for (const role of ROLES) {
    const permissions = bitsFromNames(role.permissions);
    const existing = await one(
      'SELECT id FROM guild_roles WHERE guild_id = $1 AND name = $2 ORDER BY created_at LIMIT 1',
      [guildId, role.name],
    );
    if (existing) {
      await run('UPDATE guild_roles SET color = $1, permissions = $2, position = $3 WHERE id = $4', [
        role.color,
        permissions,
        role.position,
        existing.id,
      ]);
    } else {
      await run(
        'INSERT INTO guild_roles (id, guild_id, name, color, permissions, position, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        [crypto.randomUUID(), guildId, role.name, role.color, permissions, role.position, Date.now()],
      );
    }
  }
}

async function ensureReadOnly(guildId, channelIds) {
  const staff = await one(
    'SELECT id FROM guild_roles WHERE guild_id = $1 AND name = $2 ORDER BY created_at LIMIT 1',
    [guildId, 'Staff'],
  );
  for (const name of READ_ONLY) {
    const channelId = channelIds.get(name);
    if (!channelId) continue;
    // Plain members read only. The make-role allow below gives Staff the
    // right back, because a made role is applied after the base deny.
    await run(
      `INSERT INTO channel_overrides (channel_id, role_id, allow, deny)
       VALUES ($1, 'member', 0, $2)
       ON CONFLICT (channel_id, role_id) DO UPDATE SET allow = 0, deny = $2`,
      [channelId, BITS.sendMessages],
    );
    if (staff) {
      await run(
        `INSERT INTO channel_overrides (channel_id, role_id, allow, deny)
         VALUES ($1, $2, $3, 0)
         ON CONFLICT (channel_id, role_id) DO UPDATE SET allow = $3, deny = 0`,
        [channelId, staff.id, BITS.sendMessages],
      );
    }
  }
}

async function ensurePosts(guildId, ownerId, channelIds) {
  const stamp = Date.now() - 6 * 60_000;
  let step = 0;
  for (const [key, post] of Object.entries(POSTS)) {
    const channelId = channelIds.get(post.channel);
    if (!channelId) continue;
    const id = POST_IDS[key];
    const createdAt = stamp + step * 2 * 60_000;
    step += 1;
    const existing = await one('SELECT id FROM messages WHERE id = $1', [id]);
    if (existing) {
      await run('UPDATE messages SET channel_id = $1, content = $2 WHERE id = $3', [
        channelId,
        post.content,
        id,
      ]);
    } else {
      await run(
        'INSERT INTO messages (id, channel_id, author_id, content, created_at) VALUES ($1, $2, $3, $4, $5)',
        [id, channelId, ownerId, post.content, createdAt],
      );
    }
    await run(
      'INSERT INTO message_pins (message_id, channel_id, pinned_by, pinned_at) VALUES ($1, $2, $3, $4) ON CONFLICT (message_id) DO NOTHING',
      [id, channelId, ownerId, Date.now()],
    );
    for (const emoji of post.emoji) {
      await run(
        'INSERT INTO reactions (message_id, user_id, emoji, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING',
        [id, ownerId, emoji, Date.now()],
      );
    }
  }
}

async function ensureReactionRoles(guildId) {
  const role = await one(
    'SELECT id FROM guild_roles WHERE guild_id = $1 AND name = $2 ORDER BY created_at LIMIT 1',
    [guildId, 'Rules agreed'],
  );
  if (!role) return;
  // The check mark on the rules post gives this quiet role. It carries no
  // powers, so agreeing to the rules cannot unlock a channel.
  await run(
    `INSERT INTO reaction_roles (message_id, guild_id, emoji, role_id, created_at)
     VALUES ($1, $2, '✅', $3, $4)
     ON CONFLICT (message_id, emoji)
     DO UPDATE SET guild_id = EXCLUDED.guild_id, role_id = EXCLUDED.role_id`,
    [POST_IDS.rules, guildId, role.id, Date.now()],
  );
}

async function ensureInvite(guildId, ownerId) {
  const existing = await one(
    'SELECT code FROM invites WHERE guild_id = $1 ORDER BY created_at LIMIT 1',
    [guildId],
  );
  if (existing) return existing.code;
  const taken = await one('SELECT 1 AS taken FROM invites WHERE code = $1', [INVITE_CODE]);
  const code = taken ? crypto.randomBytes(8).toString('hex') : INVITE_CODE;
  await run('INSERT INTO invites (code, guild_id, created_by, created_at) VALUES ($1, $2, $3, $4)', [
    code,
    guildId,
    ownerId,
    Date.now(),
  ]);
  return code;
}

async function removeLegacy(ownerId, keepId) {
  const removed = [];
  for (const name of LEGACY) {
    // Only the four rows the first seed marked official. A real server that
    // happens to have one of these names is left alone.
    const rows = await all(
      'SELECT id FROM guilds WHERE owner_id = $1 AND name = $2 AND directory_official = TRUE',
      [ownerId, name],
    );
    for (const row of rows) {
      if (row.id === keepId) continue;
      await run('DELETE FROM guilds WHERE id = $1', [row.id]);
      removed.push(name);
    }
  }
  return removed;
}

async function main() {
  const username = String(process.argv[2] ?? '').trim().toLowerCase();
  if (!username) return fail('give the owner username, for example: hunter');

  await initDb();
  const owner = await one('SELECT id, username FROM users WHERE username = $1', [username]);
  if (!owner) return fail(`no account named "${username}".`);

  const guildId = await ensureGuild(owner);
  await ensureIcon(guildId, owner.id);
  await ensureMember(guildId, owner);
  const channelIds = await ensureLayout(guildId);
  await ensureRoles(guildId);
  await ensureReadOnly(guildId, channelIds);
  await ensurePosts(guildId, owner.id, channelIds);
  await ensureReactionRoles(guildId);
  const invite = await ensureInvite(guildId, owner.id);
  const replaceLegacy = process.argv.includes('--replace-legacy');
  const removed = replaceLegacy ? await removeLegacy(owner.id, guildId) : [];

  if (removed.length) console.log(`removed the old official servers: ${removed.join(', ')}`);
  console.log(`${GUILD_NAME} is ready.`);
  console.log(`  join     /app?join=${guildId}`);
  console.log(`  invite   ${invite} (Join with an invite, in the app)`);
  console.log(`  page     /servers/${guildId}`);
  console.log(`  channels ${channelIds.size}`);
  console.log('The server is listed. Check /servers on the live site.');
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
