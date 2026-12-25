import { one } from '../../db.mjs';
import { pollsFor, withMessageMedia } from '../../messagePage.mjs';
import { screeningBlocked } from '../../screening.mjs';

function isNewMember(row, at) {
  return (
    row?.listed === true &&
    row?.role === 'member' &&
    at - Number(row.joined_at) < 15 * 60_000
  );
}

/** Helpers shared by the channel message route groups. */
export function createMessageHelpers(deps) {
  /** A channel the member may look at, or null. channelFor applies view access. */
  async function channelVisible(channelId, userId) {
    return deps.channelFor(channelId, userId);
  }

  /** A timeout blocks writing, reacting, typing and voice, but never reading. */
  async function memberIsTimedOut(channel, userId) {
    return (await deps.memberTimeout(channel.guild_id, userId)) > deps.now();
  }

  /**
   * Everything a channel post checks about the member and server in one read:
   * timeout, screening, new-member pause and the guild's AutoMod rules. Each
   * separate read is one more full wait before a message can be stored.
   */
  async function memberWriteState(channel, user) {
    const at = deps.now();
    const row = await one(
      `SELECT g.screening_enabled, g.listed,
              gm.role, gm.joined_at, gm.pending_review,
              EXISTS (
                SELECT 1 FROM guild_rule_acceptances a
                 WHERE a.guild_id = g.id AND a.user_id = gm.user_id
              ) AS accepted,
              (SELECT until FROM guild_timeouts t
                WHERE t.guild_id = g.id AND t.user_id = gm.user_id AND t.until > $3) AS timeout_until,
              COALESCE((
                SELECT json_agg(r ORDER BY r.created_at ASC)
                  FROM guild_automod_rules r
                 WHERE r.guild_id = g.id AND r.enabled = TRUE
              ), '[]'::json) AS automod_rules
         FROM guilds g
         JOIN guild_members gm ON gm.guild_id = g.id AND gm.user_id = $2
        WHERE g.id = $1`,
      [channel.guild_id, user.id, at],
    );
    return {
      timedOut: Number(row?.timeout_until) > at,
      screening: screeningBlocked(row),
      newMember: user.isBot !== true && isNewMember(row, at),
      automodRules: Array.isArray(row?.automod_rules) ? row.automod_rules : [],
    };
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
      isNewMember(joined, deps.now()) &&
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

  return { channelVisible, memberIsTimedOut, memberWriteState, newMemberPause, withMedia, withPolls };
}
