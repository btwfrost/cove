// Channel lookup with the caller's view permission applied.
import { one } from '../db.mjs';
import { channelAccess } from '../perms.mjs';

export async function channelFor(channelId, userId) {
  const row = await one(
    `SELECT c.* FROM channels c
       JOIN guild_members m ON m.guild_id = c.guild_id
      WHERE c.id = $1 AND m.user_id = $2`,
    [channelId, userId],
  );
  if (!row) return null;
  // A channel can be hidden from a role; a hidden channel answers as missing.
  const access = await channelAccess(row.id, row.guild_id, userId, 'viewChannel');
  return access.ok ? row : null;
}
