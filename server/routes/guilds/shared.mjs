import { one } from '../../db.mjs';
import { ROLE_MEMBER, ROLE_OWNER, guildAccess, needsAdminTwoFactor } from '../../perms.mjs';

/**
 * When the owner has turned the rule on, an admin without two-factor may not
 * kick people or delete channels. The owner is never blocked, and a plain
 * member's own permission error stays exactly as it was.
 */
export async function adminNeedsTwoFactor(guildId, access, user) {
  return needsAdminTwoFactor(guildId, access, user);
}

/**
 * The person a moderator may act on, with the same limits as a kick: not
 * themselves, not the owner, and an admin or made-role moderator may only
 * act on plain members.
 */
export async function moderationTarget(guildId, actorId, targetId, permission, actor) {
  const access = await guildAccess(guildId, actorId, permission);
  if (!access.ok) return { error: { status: access.status, message: access.error } };
  const blocked = await adminNeedsTwoFactor(guildId, access, actor);
  if (blocked) return { error: { status: 403, message: blocked } };
  if (targetId === actorId) return { error: { status: 400, message: 'You cannot moderate yourself.' } };

  const target = await one(
    `SELECT m.role, u.display_name, u.username
       FROM guild_members m JOIN users u ON u.id = m.user_id
      WHERE m.guild_id = $1 AND m.user_id = $2`,
    [guildId, targetId],
  );
  if (!target) return { error: { status: 404, message: 'That person is not in this server.' } };
  if (target.role === ROLE_OWNER) {
    return { error: { status: 400, message: 'The owner cannot be moderated.' } };
  }
  if (access.role !== ROLE_OWNER && target.role !== ROLE_MEMBER) {
    return { error: { status: 403, message: 'Only the owner can moderate another admin.' } };
  }
  return { access, target };
}
