import type {
  DmSummary,
  Friends,
  Guild,
  Message,
  ModalState,
  PresenceStatus,
  ReactionRole,
  ServerLayout,
  Toast,
  User,
  VoicePeer,
} from '../types';

export type View = 'guild' | 'dms' | 'friends';

export type State = {
  phase: 'loading' | 'anon' | 'ready' | 'offline';
  user: User | null;
  guilds: Guild[];
  /** Server folders and order saved to the account; null uses server order. */
  serverLayout: ServerLayout | null;
  readState: Record<string, number>;
  channelMeta: Record<string, number>;
  siteOrigin: string | null;
  supportEmail: string;
  operatorName: string;
  turnstileSiteKey: string;
  /** True when the server can send email codes. */
  emailSignup: boolean;
  /** Newest Windows build the server offers, and the oldest it will sign in. */
  desktopVersion: string;
  desktopMinimum: string;
  downloadUrl: string;
  /** Newest Cove Rust Preview build and its download page, for the Rust shell. */
  rustDesktopVersion: string;
  rustDownloadUrl: string;
  /** The server saw an old desktop agent, even if the shell cannot name it. */
  desktopOutdated: boolean;
  activeGuildId: string | null;
  activeChannelId: string | null;
  messages: Record<string, Message[]>;
  /** Channels whose first page is on its way, so the list can show a loading state. */
  messagesLoading: Record<string, boolean>;
  /** A failed open read, kept until a retry succeeds. */
  messagesError: Record<string, string>;
  hasMore: Record<string, boolean>;
  /** Whether the open member may write in each channel. Missing means yes. */
  canSend: Record<string, boolean>;
  /** Whether the open member may start polls in each channel. */
  canCreatePolls: Record<string, boolean>;
  /** Whether the open member may pin messages in each channel. */
  canPin: Record<string, boolean>;
  /** Whether the open member may delete other people's messages in each channel. */
  canManageMessages: Record<string, boolean>;
  /** Notice choices: channel wins over server; missing means all. */
  notificationPrefs: {
    guilds: Record<string, string>;
    channels: Record<string, string>;
    expires?: Record<string, number>;
  };
  /** Channels whose write access changed and must be read again. */
  canSendStale: Record<string, boolean>;
  /** Reaction roles in each channel, by the message they hang on. */
  reactionRoles: Record<string, ReactionRole[]>;
  /** Messages this account saved, for the bookmark on each row. */
  savedIds: Record<string, true>;
  presence: Record<string, PresenceStatus>;
  /** When each presence was true. An older answer never overwrites a newer one. */
  presenceAt: Record<string, number>;
  /** When each person was last known to be online, from a server answer. */
  lastSeenAt: Record<string, number>;
  /** Presence that comes from a kept peer answer, so the dot shows "last seen". */
  presenceStale: Record<string, boolean>;
  /** Server time minus browser time, for honest last-seen labels. */
  serverOffset: number;
  voiceRooms: Record<string, VoicePeer[]>;
  typing: Record<string, { userId: string; displayName: string; until: number }[]>;
  view: View;
  friends: Friends | null;
  dms: DmSummary[];
  activeDmId: string | null;
  dmMessages: Record<string, Message[]>;
  /** Conversations whose first page is on its way. */
  dmMessagesLoading: Record<string, boolean>;
  /** A failed conversation read, kept until a retry succeeds. */
  dmMessagesError: Record<string, string>;
  dmRead: Record<string, number>;
  /** Live one to one calls: dm id to the person calling. */
  dmCalls: Record<
    string,
    { userId: string; displayName: string; avatarUrl?: string | null; avatarColor: string; at: number }
  >;
  /** Group calls that have at least one person in the room. */
  dmActiveCalls: Record<string, { count: number; at: number }>;
  /** Bumped when this person's missed-call list changes. */
  missedVersion: number;
  /** Bumped when a group invitation arrives. */
  invitesVersion: number;
  voice: {
    channelId: string | null;
    connecting: boolean;
    /** The direct call this person started and is still waiting to be answered. */
    dialingDmId: string | null;
    muted: boolean;
    deafened: boolean;
    peers: VoicePeer[];
    speaking: Record<string, boolean>;
    error: string | null;
    /** When the server put this client in the room, for the call timer. */
    connectedAt: number | null;
    /** Voice transport: mesh peer connections or the LiveKit SFU. */
    sfu: 'mesh' | 'checking' | 'connected';
  };
  toasts: Toast[];
  modal: ModalState;
  socketState: 'connecting' | 'open' | 'closed';
  ping: number | null;
  mobile: 'channels' | 'chat' | 'members';
};

export const initialState: State = {
  phase: 'loading',
  user: null,
  guilds: [],
  serverLayout: null,
  readState: {},
  channelMeta: {},
  siteOrigin: null,
  supportEmail: 'support@covevoice.com',
  operatorName: 'the operator',
  turnstileSiteKey: '',
  emailSignup: false,
  desktopVersion: '',
  desktopMinimum: '1.0.11',
  downloadUrl: '/download/windows',
  rustDesktopVersion: '',
  rustDownloadUrl: '/download/rust',
  desktopOutdated: false,
  activeGuildId: null,
  activeChannelId: null,
  messages: {},
  messagesLoading: {},
  messagesError: {},
  hasMore: {},
  canSend: {},
  canCreatePolls: {},
  canPin: {},
  canManageMessages: {},
  canSendStale: {},
  notificationPrefs: { guilds: {}, channels: {}, expires: {} },
  reactionRoles: {},
  savedIds: {},
  presence: {},
  presenceAt: {},
  lastSeenAt: {},
  presenceStale: {},
  serverOffset: 0,
  voiceRooms: {},
  typing: {},
  view: 'guild',
  friends: null,
  dms: [],
  activeDmId: null,
  dmMessages: {},
  dmMessagesLoading: {},
  dmMessagesError: {},
  dmRead: {},
  dmCalls: {},
  dmActiveCalls: {},
  missedVersion: 0,
  invitesVersion: 0,
  voice: {
    channelId: null,
    connecting: false,
    dialingDmId: null,
    muted: false,
    deafened: false,
    peers: [],
    speaking: {},
    error: null,
    connectedAt: null,
    sfu: 'mesh',
  },
  toasts: [],
  modal: { kind: 'none' },
  socketState: 'connecting',
  ping: null,
  mobile: 'channels',
};
