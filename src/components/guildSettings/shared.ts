import { api } from '../../lib/api';
import { store } from '../../lib/store';
import type { PermissionName } from '../../lib/types';

export const COLORS = [
  '#3ee0bb',
  '#7c9cff',
  '#f7a3ff',
  '#ffb86b',
  '#ff7a8a',
  '#9fe870',
  '#8cd6ff',
  '#c6a4ff',
];

export const BASE_ROLE_IDS = ['owner', 'admin', 'member'];

/** The timeout lengths the server accepts. 0 clears an active timeout. */
export const TIMEOUT_CHOICES = [
  { minutes: 60, label: '1 hour' },
  { minutes: 300, label: '5 hours' },
  { minutes: 1440, label: '1 day' },
  { minutes: 10080, label: '1 week' },
  { minutes: 40320, label: '4 weeks' },
];

/** The bits a made role may hold. Matches what the server accepts. */
export const MADE_ROLE_PERMISSIONS: { id: PermissionName; label: string; hint: string }[] = [
  { id: 'sendMessages', label: 'Send messages', hint: 'Talk in text channels' },
  { id: 'addReactions', label: 'Add reactions', hint: 'React to messages' },
  { id: 'createInvites', label: 'Create invites', hint: 'Make invite links' },
  { id: 'manageChannels', label: 'Manage channels', hint: 'Create, rename, delete channels' },
  { id: 'mentionEveryone', label: 'Mention everyone', hint: 'Use @everyone and @here' },
  { id: 'timeoutMembers', label: 'Time people out', hint: 'Stop a member from posting for a while' },
  { id: 'banMembers', label: 'Ban people', hint: 'Remove a member and block their return' },
];

export const PERMISSION_LABEL: Record<string, string> = Object.fromEntries(
  MADE_ROLE_PERMISSIONS.map((entry) => [entry.id, entry.label]),
);

/** Reloads one guild from the server, so roles and counts stay true. */
export async function refreshGuild(guildId: string) {
  try {
    const data = await api.bootstrap();
    const fresh = data.guilds.find((entry) => entry.id === guildId);
    if (!fresh) return;
    store.set((state) => ({
      guilds: state.guilds.map((entry) =>
        entry.id === guildId ? { ...fresh, role: entry.role } : entry,
      ),
    }));
  } catch {
    /* keep the list we have */
  }
}

export const ROLE_ROWS: { label: string; owner: string; admin: string; member: string }[] = [
  { label: 'Change the server name, colour and icon', owner: 'Yes', admin: 'Yes', member: 'No' },
  { label: 'Create, rename and delete channels', owner: 'Yes', admin: 'Yes', member: 'No' },
  { label: 'Make admins and take admin away', owner: 'Yes', admin: 'No', member: 'No' },
  { label: 'Remove members', owner: 'Everyone', admin: 'Members', member: 'No' },
  { label: 'Remove another admin', owner: 'Yes', admin: 'No', member: 'No' },
  { label: 'Time people out', owner: 'Everyone', admin: 'Members', member: 'No' },
  { label: 'Ban people', owner: 'Everyone', admin: 'Members', member: 'No' },
  { label: 'Create invite codes', owner: 'Yes', admin: 'Yes', member: 'Yes' },
  { label: 'Hand over the server', owner: 'Yes', admin: 'No', member: 'No' },
  { label: 'Delete the server', owner: 'Yes', admin: 'No', member: 'No' },
];
