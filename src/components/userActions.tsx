import {
  AtSign,
  Ban,
  Check,
  Clock,
  Copy,
  Crown,
  Flag,
  Gavel,
  Shield,
  MessageSquare,
  Plus,
  UserMinus,
  UserPlus,
  UserRound,
  X,
} from 'lucide-react';
import { api } from '../lib/api';
import { openModal, refreshFriends, store, toast } from '../lib/store';
import type { Guild, GuildMember, GuildRole, User } from '../lib/types';
import type { MenuEntry } from './contextMenu';
import { refreshGuild, TIMEOUT_CHOICES } from './guildSettings/shared';
import { blockPerson, copyText, openDmWith } from './layout/actions';

export type Person = GuildMember | User;

export type ModerationRights = {
  target: GuildMember | null;
  canTimeout: boolean;
  canKick: boolean;
  canBan: boolean;
  canManageRole: boolean;
  canGiveServer: boolean;
};

/** One permission rule for every menu and profile card. */
export function moderationRights(
  guild: Guild | null,
  personId: string,
  currentUserId: string | null,
): ModerationRights {
  const empty: ModerationRights = {
    target: null,
    canTimeout: false,
    canKick: false,
    canBan: false,
    canManageRole: false,
    canGiveServer: false,
  };
  if (!guild || !currentUserId || currentUserId === personId) return empty;
  const target = guild.members.find((member) => member.id === personId) ?? null;
  if (!target || target.role === 'owner') return empty;

  const me = guild.members.find((member) => member.id === currentUserId);
  const permissions = me?.permissions ?? [];
  const owner = guild.role === 'owner';
  const admin = guild.role === 'admin';
  // A made role can give a plain member timeout or ban power. It still may
  // not act on an admin, and it never gets role or ownership control.
  const above = owner || (target.role === 'member' && (admin || me?.role === 'member'));

  return {
    target,
    canTimeout:
      above && (owner || admin || permissions.includes('timeoutMembers')),
    canKick: above && (owner || admin || permissions.includes('kickMembers')),
    canBan: above && (owner || admin || permissions.includes('banMembers')),
    canManageRole: owner && !target.isBot,
    canGiveServer: owner && !target.isBot,
  };
}

export function friendRelation(personId: string) {
  const friends = store.get().friends;
  if (friends?.friends.some((user) => user.id === personId)) return 'friend' as const;
  if (friends?.incoming.some((link) => link.user.id === personId)) return 'incoming' as const;
  if (friends?.outgoing.some((link) => link.user.id === personId)) return 'outgoing' as const;
  return 'none' as const;
}

export async function sendFriendRequest(person: Person) {
  try {
    await api.requestFriend(person.username);
    await refreshFriends();
    toast(`Friend request sent to ${person.displayName}.`, 'success');
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Could not send that request.', 'error');
  }
}

export async function acceptFriendRequest(person: Person) {
  try {
    await api.acceptFriend(person.id);
    await refreshFriends();
    toast(`You and ${person.displayName} are friends.`, 'success');
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Could not accept that request.', 'error');
  }
}

export async function removeFriendLink(person: Person) {
  const pending = friendRelation(person.id) === 'outgoing';
  try {
    await api.removeFriend(person.id);
    await refreshFriends();
    toast(
      pending
        ? `Friend request to ${person.displayName} cancelled.`
        : `${person.displayName} is no longer a friend.`,
      'success',
    );
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Could not remove that friend.', 'error');
  }
}

export async function timeoutPerson(guild: Guild, person: GuildMember, minutes: number) {
  try {
    await api.timeoutMember(guild.id, person.id, minutes, 'From the user menu');
    toast(
      minutes === 0
        ? `${person.displayName} can speak again.`
        : `${person.displayName} is timed out.`,
      'success',
    );
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Could not time them out.', 'error');
  }
}

export async function kickPerson(guild: Guild, person: GuildMember) {
  if (!window.confirm(`Remove ${person.displayName} from ${guild.name}?`)) return;
  try {
    await api.kickMember(guild.id, person.id);
    toast(`${person.displayName} was removed from the server.`, 'success');
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Could not remove that member.', 'error');
  }
}

export async function banPerson(guild: Guild, person: GuildMember) {
  if (!window.confirm(`Ban ${person.displayName} from ${guild.name}? They cannot join again.`)) {
    return;
  }
  const reason = window.prompt('Why? This is optional and goes in the ban list.', '');
  if (reason === null) return;
  try {
    await api.banMember(guild.id, person.id, reason);
    toast(`${person.displayName} is banned.`, 'success');
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Could not ban them.', 'error');
  }
}

export async function togglePersonRole(guild: Guild, person: GuildMember, role: GuildRole) {
  const current = person.roleIds ?? [];
  const next = current.includes(role.id)
    ? current.filter((id) => id !== role.id)
    : [...current, role.id];
  try {
    await api.setMemberRoles(guild.id, person.id, next);
    await refreshGuild(guild.id);
    toast(
      next.includes(role.id)
        ? `${person.displayName} has the ${role.name} role.`
        : `${role.name} was taken away from ${person.displayName}.`,
      'success',
    );
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Could not change that role.', 'error');
  }
}

export async function setPersonRole(
  guild: Guild,
  person: GuildMember,
  role: 'admin' | 'member',
) {
  try {
    await api.setMemberRole(guild.id, person.id, role);
    toast(
      role === 'admin'
        ? `${person.displayName} is now an admin.`
        : `${person.displayName} is now a member.`,
      'success',
    );
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Could not change the role.', 'error');
  }
}

export async function giveServerTo(guild: Guild, person: GuildMember) {
  if (!window.confirm(`Make ${person.displayName} the owner of ${guild.name}?`)) return;
  try {
    await api.transferOwnership(guild.id, person.id);
    toast(`${person.displayName} now owns ${guild.name}.`, 'success');
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Could not hand over the server.', 'error');
  }
}

export function openProfile(person: Person, guild?: Guild | null) {
  openModal({
    kind: 'user-profile',
    userId: person.id,
    ...(guild ? { guildId: guild.id } : {}),
    // Keeps former group members viewable after they leave the conversation.
    snapshot: person,
  });
}

/**
 * The same actions in the chat, the member list and the profile card.
 * `messageText` adds a copy action for a message right-click.
 */
export function userMenuEntries({
  person,
  guild,
  currentUserId,
  messageText,
}: {
  person: Person;
  guild: Guild | null;
  currentUserId: string | null;
  messageText?: string;
}): MenuEntry[] {
  const self = person.id === currentUserId;
  const relation = friendRelation(person.id);
  const rights = moderationRights(guild, person.id, currentUserId);
  const entries: MenuEntry[] = [];

  if (messageText?.trim()) {
    entries.push({
      kind: 'item',
      label: 'Copy message text',
      icon: <Copy size={14} />,
      run: () => void copyText(messageText, 'Message copied.'),
    });
  }

  entries.push({
    kind: 'item',
    label: self ? 'Your profile' : 'View profile',
    icon: <UserRound size={14} />,
    run: () => openProfile(person, guild),
  });

  if (!self) {
    const inSharedServer = store
      .get()
      .guilds.some(
        (entry) =>
          entry.members.some((member) => member.id === currentUserId) &&
          entry.members.some((member) => member.id === person.id),
      );
    const canMessage =
      !person.isBot &&
      (relation === 'friend' ||
        inSharedServer ||
        store.get().dms.some((entry) => entry.dm.peer?.id === person.id));
    if (canMessage) {
      entries.push({
        kind: 'item',
        label: 'Message',
        icon: <MessageSquare size={14} />,
        run: () => void openDmWith(person.id),
      });
    }
    if (guild) {
      entries.push({
        kind: 'item',
        label: 'Mention',
        icon: <AtSign size={14} />,
        run: () => {
          window.dispatchEvent(
            new CustomEvent('cove:mention', { detail: { name: person.username } }),
          );
          toast('Mention added.', 'success');
        },
      });
    }
  }

  if (!self && !person.isBot) {
    if (relation === 'none') {
      entries.push({
        kind: 'item',
        label: 'Add friend',
        icon: <UserPlus size={14} />,
        run: () => void sendFriendRequest(person),
      });
    } else if (relation === 'incoming') {
      entries.push({
        kind: 'item',
        label: 'Accept friend request',
        icon: <Check size={14} />,
        run: () => void acceptFriendRequest(person),
      });
    } else if (relation === 'outgoing') {
      entries.push({
        kind: 'item',
        label: 'Cancel friend request',
        icon: <X size={14} />,
        run: () => void removeFriendLink(person),
      });
    } else {
      entries.push({
        kind: 'item',
        label: 'Remove friend',
        icon: <UserMinus size={14} />,
        run: () => void removeFriendLink(person),
      });
    }
  }

  if (rights.canTimeout && guild && rights.target) {
    const timedOut = (rights.target.timeoutUntil ?? 0) > Date.now();
    entries.push({ kind: 'separator' });
    entries.push({
      kind: 'submenu',
      label: timedOut ? 'Change timeout' : 'Timeout',
      icon: <Clock size={14} />,
      entries: [
        ...TIMEOUT_CHOICES.map((choice) => ({
          kind: 'item' as const,
          label: choice.label,
          run: () => void timeoutPerson(guild, rights.target!, choice.minutes),
        })),
        ...(timedOut
          ? [
              {
                kind: 'item' as const,
                label: 'Clear timeout',
                run: () => void timeoutPerson(guild, rights.target!, 0),
              },
            ]
          : []),
      ],
    });
  }
  if (rights.canManageRole && guild && rights.target) {
    const target = rights.target;
    const roleEntries: MenuEntry[] = [];
    if (target.role === 'member') {
      roleEntries.push({
        kind: 'item',
        label: 'Make admin',
        icon: <Shield size={14} />,
        run: () => void setPersonRole(guild, target, 'admin'),
      });
    }
    if (target.role === 'admin') {
      roleEntries.push({
        kind: 'item',
        label: 'Make member',
        icon: <Shield size={14} />,
        run: () => void setPersonRole(guild, target, 'member'),
      });
    }
    if (rights.canGiveServer) {
      roleEntries.push({
        kind: 'item',
        label: 'Hand over the server',
        icon: <Crown size={14} />,
        run: () => void giveServerTo(guild, target),
      });
    }
    if (roleEntries.length > 0) {
      entries.push({ kind: 'submenu', label: 'Server role', icon: <Shield size={14} />, entries: roleEntries });
    }

    const madeRoles = (guild.roles ?? [])
      .filter((role) => !['owner', 'admin', 'member'].includes(role.id))
      .sort((a, b) => b.position - a.position);
    if (madeRoles.length > 0) {
      entries.push({
        kind: 'submenu',
        label: 'Add a role',
        icon: <Shield size={14} />,
        entries: madeRoles.map((role) => {
          const has = (target.roleIds ?? []).includes(role.id);
          return {
            kind: 'item' as const,
            label: `${has ? 'Take away' : 'Give'} ${role.name}`,
            icon: has ? <Check size={14} /> : <Shield size={14} />,
            run: () => void togglePersonRole(guild, target, role),
          };
        }),
      });
    }
    entries.push({
      kind: 'item',
      label: 'New role…',
      icon: <Plus size={14} />,
      run: () => openModal({ kind: 'guild-settings', tab: 'roles' }),
    });
  }
  if (rights.canKick && guild && rights.target) {
    entries.push({
      kind: 'item',
      label: 'Kick from server',
      icon: <Gavel size={14} />,
      danger: true,
      run: () => void kickPerson(guild, rights.target!),
    });
  }
  if (rights.canBan && guild && rights.target) {
    entries.push({
      kind: 'item',
      label: 'Ban from server',
      icon: <Gavel size={14} />,
      danger: true,
      run: () => void banPerson(guild, rights.target!),
    });
  }

  if (!self) {
    entries.push({ kind: 'separator' });
    entries.push({
      kind: 'item',
      label: 'Report',
      icon: <Flag size={14} />,
      danger: true,
      run: () =>
        openModal({
          kind: 'report',
          target: { userId: person.id, label: `@${person.username}` },
        }),
    });
    entries.push({
      kind: 'item',
      label: 'Block',
      icon: <Ban size={14} />,
      danger: true,
      run: () => void blockPerson(person.id, person.displayName),
    });
  }

  entries.push({
    kind: 'item',
    label: 'Copy username',
    icon: <Copy size={14} />,
    run: () => void copyText(person.username, 'Username copied.'),
  });
  return entries;
}
