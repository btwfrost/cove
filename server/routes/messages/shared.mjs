import { one } from '../../db.mjs';
import { channelAccess } from '../../perms.mjs';
import { pollsFor, withMessageMedia } from '../../messagePage.mjs';

/** Helpers shared by the channel message route groups. */
export function createMessageHelpers(deps) {
  /** A channel the member may look at, or null. Channel overrides decide this. */
  async function channelVisible(channelId, userId) {
    const channel = await deps.channelFor(channelId, userId);
    if (!channel) return null;
    const seen = await channelAccess(channel.id, channel.guild_id, userId, 'viewChannel');
    return seen.ok ? channel : null;
  }

  /** A timeout blocks writing, reacting, typing and voice, but never reading. */
  async function memberIsTimedOut(channel, userId) {
    return (await deps.memberTimeout(channel.guild_id, userId)) > deps.now();
  }

  /** New members of a public server wait five seconds between messages. */
  async function newMemberPause(channel, user) {
    if (user.isBot === true) return false;
    const joined = await one(
      `SELECT gm.joined_at, gm.role, g.listed
         FROM guild_members gm JOIN guilds g ON g.id = gm.guild_id
        WHERE gm.guild_id = $1 AND gm.user_id = $2`,
      [channel.guild_id, user.id],
    );
    return (
      joined?.listed === true &&
      joined.role === 'member' &&
      deps.now() - Number(joined.joined_at) < 15 * 60_000 &&
      !deps.rateLimit(`new-member:${user.id}:${channel.guild_id}`, 1, 5000)
    );
  }

  const withMedia = (rows) => withMessageMedia(rows, deps.mediaTypes);

  /** Adds poll results to already-shaped messages that have a poll. */
  async function withPolls(messages, viewerId) {
    const polls = await pollsFor(
      messages.map((message) => message.id),
      viewerId,
    );
    for (const message of messages) {
      const poll = polls.get(message.id);
      if (poll) message.poll = poll;
    }
    return messages;
  }

  return { channelVisible, memberIsTimedOut, newMemberPause, withMedia, withPolls };
}
