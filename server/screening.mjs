// Membership screening: does this member still need to accept the server rules?
import { one } from './db.mjs';

/** The screening test for a member row that already carries these fields. */
export function screeningBlocked(row) {
  return Boolean(
    row &&
      row.role === 'member' &&
      (row.pending_review || (row.screening_enabled && !row.accepted)),
  );
}

/**
 * True when the server has screening on and this plain member has not accepted
 * the current rules, or when their join request is waiting for review. Owners
 * and admins never wait on their own rules.
 */
export async function needsScreening(guildId, userId) {
  if (!guildId || !userId) return false;
  const row = await one(
    `SELECT g.screening_enabled, m.role, m.pending_review,
            EXISTS (
              SELECT 1 FROM guild_rule_acceptances a
               WHERE a.guild_id = g.id AND a.user_id = m.user_id
            ) AS accepted
       FROM guilds g
       JOIN guild_members m ON m.guild_id = g.id AND m.user_id = $2
      WHERE g.id = $1`,
    [guildId, userId],
  );
  return screeningBlocked(row);
}
