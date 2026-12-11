import type { Guild, GuildMember } from './types';

/**
 * The colour of the highest made role a member holds, or null when they have
 * none. Base roles keep the theme colour, so the list stays calm.
 */
export function memberRoleColor(
  guild: Pick<Guild, 'roles'> | null | undefined,
  member: Pick<GuildMember, 'roleIds'> | null | undefined,
): string | null {
  if (!guild?.roles || !member?.roleIds?.length) return null;
  const owned = new Set(member.roleIds);
  const match = guild.roles
    .filter((role) => owned.has(role.id) && /^#[0-9a-f]{6}$/i.test(role.color))
    .sort((a, b) => b.position - a.position)[0];
  return match?.color ?? null;
}

/** All made roles a member holds, highest first. */
export function memberRoles(
  guild: Pick<Guild, 'roles'> | null | undefined,
  member: Pick<GuildMember, 'roleIds'> | null | undefined,
) {
  if (!guild?.roles || !member?.roleIds?.length) return [];
  const owned = new Set(member.roleIds);
  return guild.roles.filter((role) => owned.has(role.id)).sort((a, b) => b.position - a.position);
}
