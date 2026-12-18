// Voice access checks must not use a cached permission after a safety change.
import { all, one } from '../db.mjs';
import { BITS, ROLE_ADMIN, ROLE_OWNER, baseBits } from '../perms.mjs';
import { suspensionActive } from '../suspension.mjs';

/** The current channel membership and view overrides, read in one query. */
export async function freshVoiceChannelAccess(channelId, userId) {
  const row = await one(
    `SELECT c.guild_id, c.type AS channel_type, m.role, base.allow AS base_allow, base.deny AS base_deny,
            COALESCE((
              SELECT json_agg(json_build_object('allow', o.allow, 'deny', o.deny)
                              ORDER BY r.position ASC, r.created_at ASC)
                FROM guild_member_roles mr
                JOIN guild_roles r ON r.id = mr.role_id AND r.guild_id = mr.guild_id
                JOIN channel_overrides o ON o.channel_id = c.id AND o.role_id = mr.role_id
               WHERE mr.guild_id = c.guild_id AND mr.user_id = m.user_id
            ), '[]'::json) AS overrides
       FROM channels c
       JOIN guild_members m ON m.guild_id = c.guild_id AND m.user_id = $2
       JOIN users u ON u.id = m.user_id
       LEFT JOIN channel_overrides base ON base.channel_id = c.id AND base.role_id = m.role
      WHERE c.id = $1 AND c.type IN ('voice', 'stage')
        AND (u.suspended_at IS NULL OR u.suspended_at = 0
             OR (u.suspended_until IS NOT NULL AND u.suspended_until <= $3))`,
    [channelId, userId, Date.now()],
  );
  if (!row) return null;
  if (row.role === ROLE_OWNER || row.role === ROLE_ADMIN) {
    return { guildId: row.guild_id, channelType: row.channel_type };
  }
  let view = BITS.viewChannel;
  view = (view | Number(row.base_allow ?? 0)) & ~Number(row.base_deny ?? 0);
  const overrides = Array.isArray(row.overrides) ? row.overrides : JSON.parse(String(row.overrides ?? '[]'));
  for (const override of overrides) {
    view = (view | Number(override.allow ?? 0)) & ~Number(override.deny ?? 0);
  }
  return (view & BITS.viewChannel) !== 0
    ? { guildId: row.guild_id, channelType: row.channel_type }
    : null;
}

/** All current viewers of one voice channel, read with one SQL query. */
export async function freshVoiceAudience(guildId, channelId) {
  const rows = await all(
    `SELECT m.user_id, m.role, u.suspended_at, u.suspended_until,
            base.allow AS base_allow, base.deny AS base_deny,
            COALESCE((
              SELECT json_agg(json_build_object('allow', o.allow, 'deny', o.deny)
                              ORDER BY r.position ASC, r.created_at ASC)
                FROM guild_member_roles mr
                JOIN guild_roles r ON r.id = mr.role_id AND r.guild_id = mr.guild_id
                JOIN channel_overrides o ON o.channel_id = c.id AND o.role_id = mr.role_id
               WHERE mr.guild_id = m.guild_id AND mr.user_id = m.user_id
            ), '[]'::json) AS overrides
       FROM channels c
       JOIN guild_members m ON m.guild_id = c.guild_id
       JOIN users u ON u.id = m.user_id
       LEFT JOIN channel_overrides base ON base.channel_id = c.id AND base.role_id = m.role
      WHERE c.id = $2 AND c.guild_id = $1 AND c.type IN ('voice', 'stage')`,
    [guildId, channelId],
  );
  const allowed = [];
  for (const row of rows) {
    if (suspensionActive(row)) continue;
    if (row.role === ROLE_OWNER || row.role === ROLE_ADMIN) {
      allowed.push(row.user_id);
      continue;
    }
    let view = baseBits(row.role);
    view = (view | Number(row.base_allow ?? 0)) & ~Number(row.base_deny ?? 0);
    const overrides = Array.isArray(row.overrides)
      ? row.overrides
      : JSON.parse(String(row.overrides ?? '[]'));
    for (const override of overrides) {
      view = (view | Number(override.allow ?? 0)) & ~Number(override.deny ?? 0);
    }
    if ((view & BITS.viewChannel) !== 0) allowed.push(row.user_id);
  }
  return allowed;
}
