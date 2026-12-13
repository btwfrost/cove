import type { GuildMember, GuildRole, User } from './types';

type Named = Pick<User, 'displayName' | 'username'>;

/**
 * The names that may light up in message text. Building this once per channel
 * is much cheaper than building it again for every message row.
 */
export function buildMentionSet(
  roles: Pick<GuildRole, 'name'>[] | null | undefined,
  members: Pick<GuildMember, 'displayName' | 'username'>[] | null | undefined,
  peer?: Named | null,
): Set<string> {
  const names = new Set<string>();
  for (const role of roles ?? []) names.add(role.name.toLowerCase());
  for (const person of members ?? []) {
    names.add(person.displayName.toLowerCase());
    if (person.username) names.add(person.username.toLowerCase());
  }
  if (peer) {
    names.add(peer.displayName.toLowerCase());
    if (peer.username) names.add(peer.username.toLowerCase());
  }
  return names;
}
