// One permission table for the server and the browser.
//
// `bit` is stored on made roles and channel overrides. `custom` says whether a
// made role may hold it. `channel` says whether a channel override may allow or
// deny it. `base` says which base roles have it on their own. `twoFactor` marks
// powers that need two-factor when the server requires it for admins.
//
// Labels and hints are shared so the server, the role editor and the channel
// override editor cannot drift apart.

/**
 * @typedef {'owner' | 'admin' | 'member'} BaseRole
 * @typedef {'sendMessages' | 'addReactions' | 'createInvites' | 'manageChannels' | 'manageGuild' | 'kickMembers' | 'mentionEveryone' | 'viewChannel' | 'timeoutMembers' | 'banMembers' | 'createPolls' | 'manageMessages' | 'pinMessages'} PermissionKey
 * @typedef {'viewChannel' | 'sendMessages' | 'addReactions' | 'mentionEveryone' | 'createPolls' | 'manageMessages' | 'pinMessages'} ChannelPermissionKey
 * @typedef {Object} PermissionDefinition
 * @property {PermissionKey} key
 * @property {number} bit
 * @property {string} label
 * @property {string} [hint]
 * @property {boolean} custom
 * @property {boolean} channel
 * @property {Record<BaseRole, boolean>} base
 * @property {boolean} [twoFactor]
 * @property {string} denied
 * @property {number} [madeOrder]
 * @property {number} [channelOrder]
 * @property {string} [legacyKey]
 */

/** @type {readonly PermissionDefinition[]} */
export const PERMISSIONS = [
  {
    key: 'sendMessages',
    bit: 1,
    label: 'Send messages',
    hint: 'Talk in text channels',
    custom: true,
    channel: true,
    channelOrder: 2,
    madeOrder: 1,
    base: { owner: true, admin: true, member: true },
    denied: 'You cannot post in this server.',
  },
  {
    key: 'addReactions',
    bit: 2,
    label: 'Add reactions',
    hint: 'React to messages',
    custom: true,
    channel: true,
    channelOrder: 3,
    madeOrder: 2,
    base: { owner: true, admin: true, member: true },
    denied: 'You cannot react in this server.',
  },
  {
    key: 'createInvites',
    bit: 4,
    label: 'Create invites',
    hint: 'Make invite links',
    custom: true,
    channel: false,
    madeOrder: 6,
    legacyKey: 'createInvite',
    base: { owner: true, admin: true, member: true },
    denied: 'You cannot create invites here.',
  },
  {
    key: 'manageChannels',
    bit: 8,
    label: 'Manage channels',
    hint: 'Create, rename, delete channels',
    custom: true,
    channel: false,
    madeOrder: 7,
    twoFactor: true,
    base: { owner: true, admin: true, member: false },
    denied: 'Only admins can change channels.',
  },
  {
    key: 'manageGuild',
    bit: 16,
    label: 'Manage server',
    hint: 'Change server settings',
    custom: false,
    channel: false,
    twoFactor: true,
    base: { owner: true, admin: true, member: false },
    denied: 'Only admins can change server settings.',
  },
  {
    key: 'kickMembers',
    bit: 32,
    label: 'Remove members',
    hint: 'Kick a member from the server',
    custom: false,
    channel: false,
    twoFactor: true,
    base: { owner: true, admin: true, member: false },
    denied: 'Only admins can remove members.',
  },
  {
    key: 'mentionEveryone',
    bit: 64,
    label: 'Mention everyone',
    hint: 'Use @everyone and @here',
    custom: true,
    channel: true,
    channelOrder: 4,
    madeOrder: 8,
    base: { owner: true, admin: true, member: false },
    denied: 'You cannot ping everyone here.',
  },
  {
    key: 'viewChannel',
    bit: 128,
    label: 'View channel',
    custom: false,
    channel: true,
    channelOrder: 1,
    base: { owner: true, admin: true, member: true },
    denied: 'You cannot see this channel.',
  },
  {
    key: 'timeoutMembers',
    bit: 256,
    label: 'Time people out',
    hint: 'Stop a member from posting for a while',
    custom: true,
    channel: false,
    madeOrder: 9,
    twoFactor: true,
    base: { owner: true, admin: true, member: false },
    denied: 'You cannot time people out here.',
  },
  {
    key: 'banMembers',
    bit: 512,
    label: 'Ban people',
    hint: 'Remove a member and block their return',
    custom: true,
    channel: false,
    madeOrder: 10,
    twoFactor: true,
    base: { owner: true, admin: true, member: false },
    denied: 'You cannot ban people here.',
  },
  {
    key: 'createPolls',
    bit: 1024,
    label: 'Create polls',
    hint: 'Start polls in text channels',
    custom: true,
    channel: true,
    channelOrder: 5,
    madeOrder: 3,
    base: { owner: true, admin: true, member: true },
    denied: 'You cannot create polls here.',
  },
  {
    key: 'manageMessages',
    bit: 2048,
    label: 'Manage messages',
    hint: 'Delete other people’s messages',
    custom: true,
    channel: true,
    channelOrder: 6,
    madeOrder: 4,
    twoFactor: true,
    base: { owner: true, admin: true, member: false },
    denied: 'You cannot manage messages here.',
  },
  {
    key: 'pinMessages',
    bit: 4096,
    label: 'Pin messages',
    hint: 'Pin and unpin messages in a channel',
    custom: true,
    channel: true,
    channelOrder: 7,
    madeOrder: 5,
    base: { owner: true, admin: true, member: false },
    denied: 'You cannot pin messages here.',
  },
];

/**
 * Powers that are not stored as bits because only one base role can hold them.
 * `manageRoles` stays with the owner and no made role can carry it.
 */
export const SPECIAL_PERMISSIONS = {
  manageRoles: {
    label: 'Manage roles',
    base: { owner: true, admin: false, member: false },
    denied: 'Only the owner can change roles.',
  },
};

/** @type {Record<PermissionKey, number>} */
export const PERMISSION_BITS = Object.freeze(
  Object.fromEntries(PERMISSIONS.map((permission) => [permission.key, permission.bit])),
);

/** @type {readonly PermissionKey[]} */
export const PERMISSION_NAMES = Object.freeze(PERMISSIONS.map((permission) => permission.key));

/** Made roles may only hold these bits. */
export const CUSTOM_PERMISSIONS = Object.freeze(
  PERMISSIONS.filter((permission) => permission.custom).map((permission) => permission.key),
);

/** Route names that differ from the stored bit name. */
export const PERMISSION_ALIASES = Object.freeze({
  createInvite: 'createInvites',
});

/** Resolves a route permission name to its canonical bit name. */
export function canonicalPermission(permission) {
  return PERMISSION_ALIASES[permission] ?? permission;
}

const PERMISSION_BY_KEY = new Map(PERMISSIONS.map((permission) => [permission.key, permission]));

/** True when a base role holds one permission on its own. */
export function roleHasPermission(role, permission) {
  const key = canonicalPermission(permission);
  const special = SPECIAL_PERMISSIONS[key];
  if (special) return Boolean(special.base?.[role]);
  return Boolean(PERMISSION_BY_KEY.get(key)?.base?.[role]);
}

/** Base-role bitmasks. The owner has every bit. */
function bitsFor(role) {
  return PERMISSIONS.reduce(
    (total, permission) => total | (permission.base[role] ? permission.bit : 0),
    0,
  );
}

export const BASE_BITS = Object.freeze({
  owner: bitsFor('owner'),
  admin: bitsFor('admin'),
  member: bitsFor('member'),
});

/** Bits that need two-factor sign-in when the server requires it for admins. */
export const TWO_FACTOR_BITS = PERMISSIONS.reduce(
  (total, permission) => total | (permission.twoFactor ? permission.bit : 0),
  0,
);

/** Route names used by `guildAccess` / `channelAccess`, with old aliases. */
export const LEGACY_BITS = Object.freeze({
  ...Object.fromEntries(PERMISSIONS.map((permission) => [permission.key, permission.bit])),
  ...Object.fromEntries(
    Object.entries(PERMISSION_ALIASES).map(([alias, key]) => [alias, PERMISSION_BITS[key]]),
  ),
});

const DENIED_BASE = {
  ...Object.fromEntries(PERMISSIONS.map((permission) => [permission.key, permission.denied])),
  ...Object.fromEntries(
    Object.entries(SPECIAL_PERMISSIONS).map(([key, permission]) => [key, permission.denied]),
  ),
};

export const PERMISSION_DENIED = Object.freeze({
  ...DENIED_BASE,
  ...Object.fromEntries(
    Object.entries(PERMISSION_ALIASES).map(([alias, key]) => [alias, DENIED_BASE[key]]),
  ),
});

/** @type {readonly ChannelPermissionKey[]} */
export const CHANNEL_PERMISSION_KEYS = Object.freeze(
  [...PERMISSIONS]
    .filter((permission) => permission.channel)
    .sort((left, right) => (left.channelOrder ?? 0) - (right.channelOrder ?? 0))
    .map((permission) => /** @type {ChannelPermissionKey} */ (permission.key)),
);

/** The checkbox list for made roles, in the order the role editor shows it. */
export const MADE_ROLE_PERMISSIONS = Object.freeze(
  [...PERMISSIONS]
    .filter((permission) => permission.custom)
    .sort((left, right) => (left.madeOrder ?? 0) - (right.madeOrder ?? 0))
    .map((permission) => ({
      id: permission.key,
      label: permission.label,
      hint: permission.hint,
    })),
);

/** The toggle list for channel overrides, in the order the channel editor shows it. */
export const CHANNEL_PERMISSIONS = Object.freeze(
  [...PERMISSIONS]
    .filter((permission) => permission.channel)
    .sort((left, right) => (left.channelOrder ?? 0) - (right.channelOrder ?? 0))
    .map((permission) => ({
      key: /** @type {ChannelPermissionKey} */ (permission.key),
      label: permission.label,
    })),
);
