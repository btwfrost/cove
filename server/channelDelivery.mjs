// Shared channel mention delivery for live and scheduled messages.
//
// The inbox row is written once per mentioned person, and a phone push goes
// only to people who can see the channel, have not muted it, and have no open
// tab. Keeping this in one helper stops the scheduled path from drifting away
// from the live path.
import crypto from 'node:crypto';
import { all, run } from './db.mjs';
import { BITS, channelAccess } from './perms.mjs';
import { hasSockets } from './hub.mjs';
import { notifyUser } from './push.mjs';
import { notificationLevel } from './notifyPrefs.mjs';

export function canPingEveryone(bits) {
  return (bits & BITS.mentionEveryone) !== 0;
}

async function mentionPeople(channel, content, authorId) {
  const handles = [
    ...new Set(
      [...String(content ?? '').matchAll(/@([a-zA-Z0-9_.-]{2,32})/g)]
        .map((match) => match[1].toLowerCase())
        .filter((name) => name !== 'everyone' && name !== 'here'),
    ),
  ];
  if (handles.length === 0) return [];
  const candidates = await all(
    `SELECT u.id
       FROM guild_members gm
       JOIN users u ON u.id = gm.user_id
      WHERE gm.guild_id = $1
        AND (lower(u.username) = ANY($2)
          OR lower(COALESCE(gm.nickname, '')) = ANY($2)
          OR lower(u.display_name) = ANY($2))
        AND u.id <> $3
        -- A blocked person must not ring the phone of the person who blocked
        -- them, even in a shared server.
        AND NOT EXISTS (
          SELECT 1 FROM blocks b
           WHERE (b.blocker_id = u.id AND b.blocked_id = $3)
              OR (b.blocker_id = $3 AND b.blocked_id = u.id)
        )`,
    [channel.guild_id, handles, authorId],
  );
  // A name in a hidden channel is not a mention for someone who cannot see
  // that channel. Filter before the row and before any push, or the push
  // text would carry private-channel content out of the room.
  const views = await Promise.all(
    candidates.map((person) =>
      channelAccess(channel.id, channel.guild_id, person.id, 'viewChannel'),
    ),
  );
  return candidates.filter((_, index) => views[index].ok);
}

/**
 * Writes inbox mention rows and sends mention pushes for one stored channel
 * message. `author` needs id, username and displayName.
 */
export async function deliverChannelMentions({ channel, author, messageId, content, at }) {
  const people = await mentionPeople(channel, content, author.id);
  if (people.length > 0) {
    await run(
      `INSERT INTO mentions (id, user_id, message_id, channel_id, guild_id, author_id, created_at)
       SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::bigint[])
       ON CONFLICT (id) DO NOTHING`,
      [
        people.map(() => crypto.randomUUID()),
        people.map((person) => person.id),
        people.map(() => messageId),
        people.map(() => channel.id),
        people.map(() => channel.guild_id),
        people.map(() => author.id),
        people.map(() => at),
      ],
    ).catch((error) => console.error('[mention] row', error.message));
  }
  const authorName = author.displayName || author.username;
  const pushBody = content ? String(content).slice(0, 80) : 'Sent a file.';
  await Promise.all(
    people.map(async (person) => {
      // A server or channel set to "none" sends no phone notice. The mention
      // still appears in the inbox, so the person can read it later.
      if ((await notificationLevel(person.id, channel.guild_id, channel.id)) === 'none') {
        return;
      }
      if (hasSockets(person.id)) return;
      // One line per mention, so an operator can see the push was tried.
      void notifyUser(person.id, {
        title: authorName,
        body: pushBody,
        url: `/g/${channel.guild_id}/${channel.id}`,
        tag: `mention-${messageId}`,
      }).then((sent) => console.log(`[mention] ${person.id} push sent to ${sent}`));
    }),
  );
}
