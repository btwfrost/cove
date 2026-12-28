import type { Appearance } from './theme';
import { CHANNEL_PERMISSIONS, PERMISSIONS } from '../../shared/permissions.js';

export type PresenceStatus = 'online' | 'idle' | 'dnd' | 'invisible' | 'offline';

export type User = {
  id: string;
  username: string;
  displayName: string;
  avatarColor: string;
  status: PresenceStatus;
  tag: string;
  accent?: string;
  bio?: string;
  /** Discord-style custom status shown under the name. */
  customStatus?: { text: string; emoji?: string | null } | null;
  twoFactorEnabled?: boolean;
  /** Profile picture URL, served from /api/media. Null or missing means initials. */
  avatarUrl?: string | null;
  /** Wide banner URL for the profile card. */
  bannerUrl?: string | null;
  /** Saved app background picture, if this account uploaded one. */
  backgroundUrl?: string | null;
  /** Private account email and whether the code in it was typed. */
  email?: string | null;
  emailVerified?: boolean;
  pendingEmail?: string | null;
  /** When the account was made, in ms. Used to greet new people. */
  joinedAt?: number | null;
  /** True when this account has sent a channel or direct message. */
  hasSentMessage?: boolean;
  /** True when this account has copied or shared an invite link. */
  hasInvited?: boolean;
  /** True only for the operator account that reads reports and contact mail. */
  isOperator?: boolean;
  /** A bot account: it acts with a token and never signs in. */
  isBot?: boolean;
  /** Paid plan saved from Stripe. */
  plan?: 'free' | 'plus' | 'pro';
  planRenewsAt?: number | null;
  /** The Get started checklist was hidden and stays hidden. */
  onboardingDismissed?: boolean;
};

export type Role = 'owner' | 'admin' | 'member';

export type GuildRole = {
  id: string;
  name: string;
  color: string;
  permissions: string[];
  position: number;
  /** True when this role gets its own group in the member list. */
  hoist?: boolean;
  memberCount: number;
};

export type PermissionName = (typeof PERMISSIONS)[number]['key'];

export type ChannelCategory = {
  id: string;
  name: string;
  position: number;
};

export type Channel = {
  id: string;
  name: string;
  type: 'text' | 'voice' | 'stage' | 'forum';
  topic: string;
  /** Sort number inside its category and type group. */
  position?: number;
  /** The category this channel sits in, or null for the top of the list. */
  categoryId?: string | null;
  /** Tag choices for forum posts. Empty lets authors add free tags. */
  forumTags?: string[];
};

export type GuildMember = User & {
  role: Role;
  roleIds?: string[];
  permissions?: PermissionName[];
  /** A name chosen for this server, or null for the account display name. */
  nickname?: string | null;
  /** Saved when the server last saw this member online. */
  lastSeenAt?: number | null;
  /** End of a server timeout, or null when the member can speak freely. */
  timeoutUntil?: number | null;
};

export type GuildBan = {
  userId: string;
  username: string;
  displayName: string;
  avatarColor: string;
  avatarUrl?: string | null;
  reason: string | null;
  bannedBy: string | null;
  createdAt: number;
};

export type AuditEntry = {
  id: string;
  action: string;
  actor: { id: string | null; name: string };
  target: { id: string | null; name: string } | null;
  note: string | null;
  createdAt: number;
};

/** One picture a server lets people type as :name: in a message. */
export type GuildEmoji = {
  id: string;
  name: string;
  url: string;
  /** Listed only by the emoji manager, not by the guild payload. */
  uses?: number;
  position?: number;
};

/** One server sticker: a picture sent on its own as a message. */
export type GuildSticker = {
  id: string;
  name: string;
  description?: string;
  url: string;
  /** Listed only by the sticker manager, not by the guild payload. */
  uses?: number;
  position?: number;
};

/** One soundboard clip a server can play into its voice rooms. */
export type GuildSound = {
  id: string;
  name: string;
  url: string;
  uses?: number;
};

/** One rule a server asks new members to read and accept. */
export type GuildRule = {
  id: string;
  title: string;
  description: string;
};

/** One join question with a short list of answers to pick from. */
export type GuildOnboardingQuestion = {
  id: string;
  prompt: string;
  options: string[];
};

/** What this member sees on the server rules screen, plus their old answers. */
export type GuildOnboarding = {
  screeningEnabled: boolean;
  reviewEnabled: boolean;
  rules: GuildRule[];
  questions: GuildOnboardingQuestion[];
  accepted: boolean;
  pending: boolean;
  answers: Record<string, number>;
};

/** One join request waiting in the server review queue. */
export type GuildReviewRequest = {
  userId: string;
  username: string;
  displayName: string;
  avatarColor: string;
  avatarUrl: string | null;
  createdAt: number;
  answers: { prompt: string; answer: string }[];
};

/** What a member sees on the welcome screen of a server. */
export type GuildWelcome = {
  enabled: boolean;
  description: string;
  channels: { id: string; name: string; type: Channel['type']; description: string }[];
  canEdit?: boolean;
};

/** One incoming webhook in a server. The token is never listed. */
export type Webhook = {
  id: string;
  name: string;
  channelId: string;
  channelName: string | null;
  createdAt: number;
};

/** A slash command registered by a bot in this server. */
export type BotCommandChoice = {
  name: string;
  value: string | number;
};

export type BotCommandOption = {
  name: string;
  description: string;
  type: 'string' | 'integer' | 'boolean';
  required: boolean;
  choices?: { name: string; value: string | number }[];
  autocomplete?: boolean;
};

export type BotCommand = {
  name: string;
  description: string;
  options?: BotCommandOption[];
  botId: string;
  botUsername: string;
  botDisplayName: string;
};

/** One message a person kept for later. */
export type SavedMessage = {
  id: string;
  /** Null in a direct message, where there is no channel or server. */
  channelId: string | null;
  channelName: string | null;
  guildId: string | null;
  guildName: string | null;
  dmId?: string | null;
  dmName?: string | null;
  authorId: string;
  authorName: string;
  authorColor: string;
  authorAvatarUrl?: string | null;
  content: string;
  /** Pictures, clips and files on the message. */
  attachments?: Attachment[];
  createdAt: number;
  savedAt: number;
};

export type Guild = {
  id: string;
  name: string;
  iconColor: string;
  iconUrl?: string | null;
  bannerUrl?: string | null;
  ownerId: string;
  role: Role;
  /** True when this member must accept the server rules before posting. */
  screeningRequired?: boolean;
  /** True while a moderator still has to approve this member's join request. */
  reviewPending?: boolean;
  channels: Channel[];
  /** Pictures this server lets people type as :name:. */
  emojis?: GuildEmoji[];
  /** Stickers members can send on their own. */
  stickers?: GuildSticker[];
  /** Soundboard clips members can play into a voice room. */
  sounds?: GuildSound[];
  /** Folders above the channels, in order. */
  categories?: ChannelCategory[];
  members: GuildMember[];
  inviteCode: string | null;
  roles?: GuildRole[];
  /** True when the owner put this server in the public directory. */
  listed?: boolean;
  /** True when the operator blocked this server from the public directory. */
  directoryBlocked?: boolean;
  /** The short line under the name in the public directory. */
  directoryBlurb?: string;
  /** Tags the owner chose for the public directory. */
  directoryTags?: string[];
  /** True for a server the operator runs. */
  directoryOfficial?: boolean;
  /** Text channel that gets the join message, or null for the old fallback. */
  welcomeChannelId?: string | null;
  /** Custom join message; empty uses the default. */
  welcomeMessage?: string;
};

/** One folder of servers in the left rail, like a Discord folder. */
export type ServerFolder = {
  type: 'folder';
  id: string;
  name: string;
  color: string;
  guildIds: string[];
};

/** A single server or a folder, in the order shown in the rail. */
export type ServerLayoutItem = { type: 'guild'; id: string } | ServerFolder;

/** Saved per account so the rail order and folders follow every device. */
export type ServerLayout = { items: ServerLayoutItem[] };

/** One row of the public server directory. */
export type DirectoryServer = {
  id: string;
  name: string;
  iconColor: string;
  iconUrl: string | null;
  blurb: string;
  memberCount: number;
  /** True when the signed-in person is already in this server. */
  joined: boolean;
  /** Tags the owner chose. */
  tags: string[];
  /** True for a server the operator runs. */
  official: boolean;
};

/** One invitation that was sent by email. */
export type EmailInvite = {
  id: string;
  email: string;
  createdAt: number;
  acceptedAt: number | null;
};

/** One row of the public bot directory. */
export type BotListing = {
  id: string;
  username: string;
  displayName: string;
  description: string;
  avatarUrl: string | null;
  listed: boolean;
};

/** One file on a message, as the server stores it. */
export type Attachment = {
  url: string;
  type: 'image' | 'video' | 'file';
  name?: string | null;
  size?: number | null;
};

export type Poll = {
  question: string;
  options: { text: string; votes: number }[];
  totalVotes: number;
  /** Omitted in some realtime events so another voter's choice stays private. */
  myVote?: number | null;
  expiresAt: number | null;
  closed: boolean;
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
  /** Set when the message belongs to a direct message thread. */
  dmId?: string;
  /** Who wrote a direct message, kept so former group members still show. */
  author?: User | null;
  /** The message this one answers, for the quoted line above the text. */
  replyTo?: { id: string; authorName: string; content: string } | null;
  /** How many replies hang under this message. */
  replyCount?: number;
  /** True when this message is in the channel's pinned list. */
  pinned?: boolean;
  /** Set when the message is one server sticker. */
  stickerId?: string | null;
  /** A picture, a clip or a file sent with this message, served from /api/media. */
  mediaUrl?: string | null;
  /** Which element to draw for `mediaUrl`. */
  mediaType?: 'image' | 'video' | 'file' | null;
  /** Original name of a file attachment. */
  mediaName?: string | null;
  /** Size in bytes of a file attachment. */
  mediaSize?: number | null;
  /** Every file on the message. Empty for a message with only words. */
  attachments?: Attachment[];
  /** A poll attached to this message, when the message is a poll. */
  poll?: Poll | null;
  /** Forum post heading, tags, lock and pin (root posts only). */
  forumTitle?: string | null;
  forumTags?: string[];
  forumLocked?: boolean;
  forumPinnedAt?: number | null;
  /** Newest reply time, used to sort active forum posts. */
  lastActivityAt?: number | null;
  /** Cards attached to a webhook or bot message. */
  embeds?: MessageEmbed[];
  /** Buttons and select menus attached to a bot message. */
  components?: MessageComponentRow[];
  /** Set when a webhook wrote this message. */
  webhook?: { name: string; avatarUrl: string | null } | null;
  /** Source details when this message is a forward of another message. */
  forwardedFrom?: {
    messageId: string;
    channelId: string;
    channelName: string;
    guildId: string | null;
    guildName: string | null;
    authorId: string;
    authorName: string;
    createdAt: number;
  } | null;
};

export type MessageButton = {
  type: 'button';
  style: 'primary' | 'secondary' | 'success' | 'danger' | 'link';
  label: string;
  customId?: string;
  url?: string;
  disabled?: boolean;
};

export type MessageSelectOption = {
  label: string;
  value: string;
  description?: string;
  default?: boolean;
};

export type MessageSelect = {
  type: 'select';
  customId: string;
  placeholder?: string;
  options: MessageSelectOption[];
  minValues: number;
  maxValues: number;
  disabled?: boolean;
};

export type MessageComponentRow = {
  components: (MessageButton | MessageSelect)[];
};

/** One card on a webhook or bot message. */
export type MessageEmbed = {
  title?: string;
  description?: string;
  url?: string;
  color?: string;
  author?: { name: string; url?: string; iconUrl?: string };
  footer?: { text: string; iconUrl?: string };
  image?: string;
  thumbnail?: string;
  fields?: { name: string; value: string; inline?: boolean }[];
  timestamp?: string;
};

export type ForumAuthor = {
  id: string;
  username: string;
  displayName: string;
  avatarColor: string;
  avatarUrl?: string | null;
  isBot?: boolean;
};

export type ForumPost = Message & {
  forumTitle: string | null;
  forumTags: string[];
  forumLocked: boolean;
  forumPinnedAt: number | null;
  lastActivityAt?: number | null;
  author?: ForumAuthor | null;
  replyCount: number;
};

export type ForumSort = 'active' | 'new';

export type AutoModKind = 'keyword' | 'invite' | 'mentions' | 'link';
export type AutoModAction = 'alert' | 'block' | 'timeout';
export type AutoModRule = {
  id: string;
  name: string;
  kind: AutoModKind;
  words: string[];
  threshold: number;
  action: AutoModAction;
  timeoutMinutes: number | null;
  enabled: boolean;
  createdAt: number | null;
};

export type GuildEventRsvp = 'interested' | 'going';

export type GuildEvent = {
  id: string;
  guildId: string;
  title: string;
  description: string;
  location: string;
  channelId: string | null;
  channelName: string | null;
  startsAt: number;
  endsAt: number;
  createdBy: string | null;
  creatorName: string | null;
  createdAt: number | null;
  updatedAt: number | null;
  interestedCount: number;
  goingCount: number;
  myRsvp: GuildEventRsvp | null;
  status: 'upcoming' | 'active' | 'ended';
};

export type LinkPreview = {
  title: string | null;
  description: string | null;
  siteName: string | null;
  imageUrl: string | null;
};

export type ReactionRole = {
  messageId: string;
  emoji: string;
  roleId: string;
  roleName: string;
  roleColor: string;
};

export type PinnedMessage = {
  id: string;
  channelId: string;
  authorId: string;
  authorName: string;
  authorColor: string;
  authorAvatarUrl?: string | null;
  content: string;
  createdAt: number;
  pinnedAt: number;
  mediaUrl?: string | null;
  mediaType?: 'image' | 'video' | 'file' | null;
  mediaName?: string | null;
  mediaSize?: number | null;
  attachments?: Attachment[];
};

export type ChannelAccess = {
  canSend: boolean;
  canCreatePolls: boolean;
  canPin: boolean;
  canManageMessages: boolean;
};

export type Bootstrap = {
  user: User;
  guilds: Guild[];
  readState: Record<string, number>;
  channelMeta: Record<string, number>;
  /** First page of the channel the app opens, so the first screen has its words. */
  initialMessages?: ({
    channelId: string;
    messages: Message[];
    hasMore: boolean;
  } & ChannelAccess) | null;
  /** Server and channel notice choices, as saved by this account. */
  notificationPrefs?: {
    guilds: Record<string, string>;
    channels: Record<string, string>;
    expires?: Record<string, number>;
  };
  /** Messages this account saved, so a bookmark reads the right state at once. */
  savedIds?: string[];
  /** Theme, background and dim level saved to this account. */
  appearance?: Appearance | null;
  /** Server folders and order saved to this account. */
  serverLayout?: ServerLayout | null;
  siteOrigin?: string | null;
};

export type VoicePeer = {
  userId: string;
  muted: boolean;
  deafened: boolean;
  /** Stage seats only: a speaker talks, a listener watches and listens. */
  stageRole?: 'speaker' | 'listener' | null;
  /** Stage listeners raise a hand to ask for a speaker spot. */
  handRaised?: boolean;
  /** When the hand went up, so the queue keeps its order. */
  handRaisedAt?: number | null;
};

export type Toast = {
  id: string;
  text: string;
  tone: 'info' | 'error' | 'success';
};

/** How much a server or channel is allowed to ring the phone. */
export type NotificationLevel = 'all' | 'mentions' | 'none';

/** One message that named the signed-in person. */
export type MentionItem = {
  id: string;
  messageId: string;
  channelId: string;
  guildId: string;
  guildName: string;
  channelName: string;
  content: string;
  createdAt: number;
  readAt: number | null;
  author: {
    id: string;
    username: string;
    displayName: string;
    avatarColor: string;
    avatarUrl?: string | null;
  };
};

/** One direct reply to a message this account wrote. */
export type ReplyItem = {
  id: string;
  messageId: string;
  parentId: string;
  channelId: string;
  guildId: string;
  guildName: string;
  channelName: string;
  content: string;
  parentContent: string;
  createdAt: number;
  readAt: number | null;
  author: {
    id: string;
    username: string;
    displayName: string;
    avatarColor: string;
    avatarUrl?: string | null;
  };
};

/* ------------------------------------------------------------------ friends */

export type FriendLink = { user: User; at: number };
export type BlockedPerson = { user: User; at: number };

export type Friends = {
  friends: User[];
  incoming: FriendLink[];
  outgoing: FriendLink[];
};

export type Relation = 'self' | 'friend' | 'incoming' | 'outgoing' | 'none';

export type SearchUser = User & { relation: Relation };

/* ---------------------------------------------------------------------- dms */

export type DirectMessage = {
  id: string;
  isGroup?: boolean;
  name?: string | null;
  peer: User | null;
  /** Present on group messages; one to one threads use peer. */
  members?: User[];
  /** Pending one-to-one requests wait for the recipient to accept. */
  requestState?: 'pending' | 'accepted';
  requestedBy?: string | null;
  requestedAt?: number | null;
};

export type DmSummary = {
  dm: DirectMessage;
  unread: number;
  /** The server's current open-call snapshot; ringing marks a one to one call waiting for you. */
  activeCall?: { count: number; ringing?: boolean } | null;
};

export type DmNotifyPref = { level: 'all' | 'mentions' | 'none'; sound: boolean };

export type DmInvite = {
  id: string;
  dmId: string;
  groupName: string | null;
  createdAt: number;
  inviter: User | null;
};

export type DmInviteLink = { code: string; path: string };

export type MissedCall = {
  id: string;
  dmId: string;
  createdAt: number;
  caller: User;
};

export type MessageDraft = { scope: string; content: string; updatedAt: number };

export type ScheduledMessage = {
  id: string;
  scope: 'channel' | 'dm';
  targetId: string;
  content: string;
  sendAt: number;
  createdAt: number;
  channelName: string | null;
  guildName: string | null;
  dmName: string | null;
};

export type AccountSession = {
  id: string;
  device: string;
  createdAt: number;
  lastSeenAt: number;
  current: boolean;
};

export type LoginEvent = { id: string; device: string; at: number };

export type ReportContextLine = {
  id?: string;
  author: string;
  content: string;
  createdAt: number;
};

export type ReportContext = {
  kind: 'channel' | 'group' | 'direct';
  guildName?: string | null;
  channelName?: string | null;
  dmName?: string | null;
  message?: { author: string; content: string; createdAt: number };
  nearby?: ReportContextLine[];
  members?: string[];
};

export type Hangout = {
  id: string;
  name: string;
  ownerId: string;
  createdAt: number;
  members: User[];
};

export type HangoutMessage = {
  id: string;
  hangoutId: string;
  author: User;
  content: string;
  createdAt: number;
};

/** The channel powers an override can allow or deny. */
export type ChannelPermissionName = (typeof CHANNEL_PERMISSIONS)[number]['key'];

/** One role's allow and deny lists for one channel. */
export type ChannelOverride = {
  roleId: string;
  allow: string[];
  deny: string[];
};

export type BotModalInput = {
  type: 'text';
  customId: string;
  label: string;
  style: 'short' | 'paragraph';
  placeholder: string;
  value: string;
  required: boolean;
  minLength: number;
  maxLength: number;
};

export type BotModalRow = { components: BotModalInput[] };

export type BotModal = {
  customId: string;
  title: string;
  components: BotModalRow[];
};

export type ModalState =
  | { kind: 'none' }
  | {
      kind: 'bot-modal';
      interactionId: string;
      customId: string;
      title: string;
      components: BotModalRow[];
      channelId?: string;
      guildId?: string;
      messageId?: string | null;
    }
  | { kind: 'create-guild' }
  | { kind: 'invite' }
  | { kind: 'guild-settings'; tab?: string }
  | { kind: 'create-channel'; type: 'text' | 'voice' | 'stage' | 'forum' }
  | { kind: 'category-name'; guildId: string; categoryId?: string; initial?: string }
  | { kind: 'category-delete'; guildId: string; categoryId: string; name: string }
  | { kind: 'channel-in-category'; guildId: string; categoryId: string; type: 'text' | 'voice' | 'stage' | 'forum' }
  | { kind: 'channel-settings'; channelId: string }
  | { kind: 'channel-permissions'; channelId: string }
  | { kind: 'reaction-role'; messageId: string; channelId: string }
  | { kind: 'user-settings'; tab?: string }
  | { kind: 'custom-status' }
  | { kind: 'user-profile'; userId: string; guildId?: string; snapshot?: User }
  | { kind: 'join-invite'; code?: string }
  | { kind: 'new-dm' }
  | { kind: 'group-dm'; dmId?: string }
  | { kind: 'group-safety'; dmId: string }
  | { kind: 'schedule'; scope: 'channel' | 'dm'; targetId: string; initial: string }
  | { kind: 'hangouts' }
  | { kind: 'notifications'; guildId: string; channelId?: string; label: string }
  | { kind: 'forward'; messageId: string }
  | { kind: 'inbox' }
  | {
      kind: 'report';
      target: {
        userId?: string;
        messageId?: string;
        dmMessageId?: string;
        dmId?: string;
        label: string;
      };
    };
