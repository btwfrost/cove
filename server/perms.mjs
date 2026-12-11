/**
 * Guild permissions.
 *
 * Cove keeps the three roles Discord starts everyone with. The matrix below is
 * the single place that says what each role may do, so routes stop repeating
 * `role !== 'owner' && role !== 'admin'` checks.
 *
 *   owner  everything, including roles and ownership transfer
 *   admin  server settings, channels, invites, kicking plain members
 *   member talk, invite people in, leave
 *
 * Admins cannot change roles and cannot kick another admin: those two stay with
 * the owner, so a stolen admin account cannot take the server over.
 */
import { one } from './db.mjs';

export const ROLE_OWNER = 'owner';
export const ROLE_ADMIN = 'admin';
export const ROLE_MEMBER = 'member';

export const ROLES = [ROLE_OWNER, ROLE_ADMIN, ROLE_MEMBER];

const MATRIX = {
  owner: ['manageGuild', 'manageChannels', 'manageRoles', 'kickMembers', 'createInvite', 'sendMessages'],
  admin: ['manageGuild', 'manageChannels', 'kickMembers', 'createInvite', 'sendMessages'],
  member: ['createInvite', 'sendMessages'],
};

const DENIED = {
  manageGuild: 'Only admins can change server settings.',
  manageChannels: 'Only admins can change channels.',
  manageRoles: 'Only the owner can change roles.',
  kickMembers: 'Only admins can remove members.',
  createInvite: 'You cannot create invites here.',
  sendMessages: 'You cannot post in this server.',
};

export function can(role, permission) {
  const list = MATRIX[role];
  return Array.isArray(list) && list.includes(permission);
}

/** Roles a member may be given. */
export function assignableRole(value) {
  return value === ROLE_ADMIN || value === ROLE_MEMBER ? value : null;
}

/** The highest role rank, used to compare two members. */
export function rank(role) {
  if (role === ROLE_OWNER) return 3;
  if (role === ROLE_ADMIN) return 2;
  return 1;
}

/**
 * Checks membership and the permission in one call.
 * Returns { ok: true, role } or { ok: false, status, error }.
 */
export async function guildAccess(guildId, userId, permission) {
  const row = await one('SELECT role FROM guild_members WHERE guild_id = $1 AND user_id = $2', [
    guildId,
    userId,
  ]);
  if (!row) return { ok: false, status: 404, error: 'Server not found.' };
  if (!can(row.role, permission)) {
    return { ok: false, status: 403, error: DENIED[permission] ?? 'You cannot do that.' };
  }
  return { ok: true, role: row.role };
}
