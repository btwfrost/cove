export type PresenceStatus = 'online' | 'idle' | 'dnd' | 'invisible' | 'offline';

export type User = {
  id: string;
  username: string;
  displayName: string;
  avatarColor: string;
  status: PresenceStatus;
  tag: string;
};

export type Role = 'owner' | 'admin' | 'member';

export type Channel = {
  id: string;
  name: string;
  type: 'text' | 'voice';
  topic: string;
};

export type GuildMember = User & { role: Role };

export type Guild = {
  id: string;
  name: string;
  iconColor: string;
  ownerId: string;
  role: Role;
  channels: Channel[];
  members: GuildMember[];
  inviteCode: string | null;
};

export type Message = {
  id: string;
  channelId: string;
  authorId: string;
  content: string;
  createdAt: number;
  editedAt: number | null;
  reactions: Record<string, string[]>;
  pending?: boolean;
};

export type Bootstrap = {
  user: User;
  guilds: Guild[];
  readState: Record<string, number>;
  channelMeta: Record<string, number>;
  siteOrigin?: string | null;
};

export type VoicePeer = {
  userId: string;
  muted: boolean;
  deafened: boolean;
};

export type Toast = {
  id: string;
  text: string;
  tone: 'info' | 'error' | 'success';
};

export type ModalState =
  | { kind: 'none' }
  | { kind: 'create-guild' }
  | { kind: 'invite' }
  | { kind: 'guild-settings' }
  | { kind: 'create-channel'; type: 'text' | 'voice' }
  | { kind: 'channel-settings'; channelId: string }
  | { kind: 'user-settings' }
  | { kind: 'join-invite'; code?: string };
