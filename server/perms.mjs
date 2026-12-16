/**
 * Guild permissions.
 *
 * Cove keeps the three base roles Discord starts everyone with, and lets the
 * owner make extra roles with a subset of powers. This file is the one place
 * that says what a member may do.
 *
 *   owner  everything, including roles and ownership transfer
 *   admin  server settings, channels, invites, kicking plain members
 *   member talk, react, invite people in, leave
 *
 * Made roles may add bits on top of the base role. They can never carry
 * manageGuild or kickMembers, and changing roles stays with the owner, so a
 * made role cannot be used to take a server over.
 */
import { all, one } from './db.mjs';

export const ROLE_OWNER = 'owner';
export const ROLE_ADMIN = 'admin';
export const ROLE_MEMBER = 'member';

export const ROLES = [ROLE_OWNER, ROLE_ADMIN, ROLE_MEMBER];

/** Bit per permission. Stored as an integer on each made role. */
export const BITS = {
  sendMessages: 1,
  addReactions: 2,
  createInvites: 4,
  manageChannels: 8,
  manageGuild: 16,
  kickMembers: 32,
  mentionEveryone: 64,
  viewChannel: 128,
  timeoutMembers: 256,
  banMembers: 512,
};

export const PERMISSION_NAMES = Object.keys(BITS);

/** What a made role may hold. Everything else belongs to the base roles. */
export const CUSTOM_PERMISSIONS = [
  'sendMessages',
  'addReactions',
  'createInvites',
  'manageChannels',
  'mentionEveryone',
  'timeoutMembers',
  'banMembers',
];

const BASE_BITS = {
  owner: PERMISSION_NAMES.reduce((total, name) => total | BITS[name], 0),
  admin:
    BITS.sendMessages |
    BITS.addReactions |
    BITS.createInvites |
    BITS.manageChannels |
    BITS.manageGuild |
    BITS.kickMembers |
    BITS.mentionEveryone |
    BITS.timeoutMembers |
    BITS.banMembers,
  member: BITS.sendMessages | BITS.addReactions | BITS.createInvites | BITS.viewChannel,
};

// An admin may also see a channel that someone tried to hide: a channel lock
// must never lock an admin out of their own server.
BASE_BITS.admin |= BITS.viewChannel;

const MATRIX = {
  owner: [
    'manageGuild',
    'manageChannels',
    'manageRoles',
    'kickMembers',
    'timeoutMembers',
    'banMembers',
    'createInvite',
    'sendMessages',
    'mentionEveryone',
    'addReactions',
  ],
  admin: [
    'manageGuild',
    'manageChannels',
    'kickMembers',
    'timeoutMembers',
    'banMembers',
    'createInvite',
    'sendMessages',
    'mentionEveryone',
    'addReactions',
  ],
  member: ['createInvite', 'sendMessages', 'addReactions'],
};

/** Old permission names still used by routes, and the bit each one needs. */
const LEGACY_BITS = {
  manageGuild: BITS.manageGuild,
  manageChannels: BITS.manageChannels,
  kickMembers: BITS.kickMembers,
  timeoutMembers: BITS.timeoutMembers,
  banMembers: BITS.banMembers,
  createInvite: BITS.createInvites,
  sendMessages: BITS.sendMessages,
  mentionEveryone: BITS.mentionEveryone,
  addReactions: BITS.addReactions,
  viewChannel: BITS.viewChannel,
};

const DENIED = {
  manageGuild: 'Only admins can change server settings.',
  manageChannels: 'Only admins can change channels.',
  manageRoles: 'Only the owner can change roles.',
  kickMembers: 'Only admins can remove members.',
  timeoutMembers: 'You cannot time people out here.',
  banMembers: 'You cannot ban people here.',
  createInvite: 'You cannot create invites here.',
  sendMessages: 'You cannot post in this server.',
  mentionEveryone: 'You cannot ping everyone here.',
  addReactions: 'You cannot react in this server.',
  viewChannel: 'You cannot see this channel.',
};

export function can(role, permission) {
  const list = MATRIX[role];
  return Array.isArray(list) && list.includes(permission);
}

/** Turns ['sendMessages'] into a bitmask, ignoring names it does not know. */
export function bitsFromNames(names) {
  let bits = 0;
  for (const name of names ?? []) if (BITS[name]) bits |= BITS[name];
  return bits;
}

/** Turns a bitmask into ['sendMessages', ...]. */
export function namesFromBits(bits) {
  return PERMISSION_NAMES.filter((name) => (bits & BITS[name]) !== 0);
}

/** The bits a base role has on its own. */
export function baseBits(role) {
  return BASE_BITS[role] ?? BASE_BITS.member;
}

/** Roles a member may be given as their base role. */
export function assignableRole(value) {
  return value === ROLE_ADMIN || value === ROLE_MEMBER ? value : null;
}

/** The highest role rank, used to compare two members. */
export function rank(role) {
  if (role === ROLE_OWNER) return 3;
  if (role === ROLE_ADMIN) return 2;
  return 1;
}

/*
 * A busy channel asks the same permission question once per message per
 * member. These answers live for a few seconds, and every change to roles,
 * channels or members clears them, so a new deny is never far behind.
 * COVE_PERM_CACHE_MS=0 turns the cache off, which the perf script uses.
 */
import { forwardForget } from './bus.mjs';

const CACHE_MS = Number(process.env.COVE_PERM_CACHE_MS ?? 15_000);
const CACHE_MAX = 20_000;
const cache = new Map();
// Two requests for the same member often arrive together (a channel open asks
// for view and send access). Share the read that is already in the air.
const inflight = new Map();
// Bumped on every change. A load that started before a change must not store
// its old answer after it, or a deny would wait for the whole TTL.
let epoch = 0;

export function forgetPermissions() {
  forgetLocalPermissions();
  // Another machine may hold an old answer for this member too.
  forwardForget();
}

/** Same, on this machine only. A forwarded forget uses this one. */
export function forgetLocalPermissions() {
  epoch += 1;
  cache.clear();
  inflight.clear();
}

async function cached(key, load) {
  if (!(CACHE_MS > 0)) return load();
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const running = inflight.get(key);
  if (running) return running;
  const startedAt = epoch;
  let promise;
  promise = load()
    .then((value) => {
      if (value === null || value === undefined) return value;
      if (startedAt !== epoch) return value;
      if (cache.size >= CACHE_MAX) cache.clear();
      cache.set(key, { at: Date.now(), value });
      return value;
    })
    .finally(() => {
      if (inflight.get(key) === promise) inflight.delete(key);
    });
  inflight.set(key, promise);
  return promise;
}

/**
 * Base role plus every made role, for one person in one server.
 * Returns null when the person is not a member.
 */
export async function permissionsFor(guildId, userId) {
  return cached(`p:${guildId}:${userId}`, () => loadPermissions(guildId, userId));
}

async function loadPermissions(guildId, userId) {
  // One read for the base role and every made role. Two reads in a row cost
  // a full network wait each when the database is in another region.
  const member = await one(
    `SELECT gm.role,
            COALESCE((
              SELECT SUM(r.permissions)::int
                FROM guild_member_roles mr
                JOIN guild_roles r ON r.id = mr.role_id AND r.guild_id = mr.guild_id
               WHERE mr.guild_id = gm.guild_id AND mr.user_id = gm.user_id
            ), 0) AS extra
       FROM guild_members gm
      WHERE gm.guild_id = $1 AND gm.user_id = $2`,
    [guildId, userId],
  );
  if (!member) return null;

  const bits = baseBits(member.role) | (member.extra ?? 0);
  return { role: member.role, bits, permissions: namesFromBits(bits) };
}

/**
 * Checks membership and a permission in one call.
 * Returns { ok: true, role, bits } or { ok: false, status, error }.
 */
export async function guildAccess(guildId, userId, permission) {
  const mine = await permissionsFor(guildId, userId);
  if (!mine) return { ok: false, status: 404, error: 'Server not found.' };

  if (permission === 'manageRoles') {
    if (mine.role !== ROLE_OWNER) {
      return { ok: false, status: 403, error: DENIED.manageRoles };
    }
    return { ok: true, role: mine.role, bits: mine.bits };
  }

  const bit = LEGACY_BITS[permission];
  if (bit && (mine.bits & bit) === 0) {
    return { ok: false, status: 403, error: DENIED[permission] ?? 'You cannot do that.' };
  }

  // Names that are not bits (manageRoles above) fall through to the base matrix.
  if (!bit && !can(mine.role, permission)) {
    return { ok: false, status: 403, error: DENIED[permission] ?? 'You cannot do that.' };
  }

  return { ok: true, role: mine.role, bits: mine.bits };
}

const TWO_FACTOR_BITS =
  BITS.manageGuild | BITS.manageChannels | BITS.kickMembers | BITS.timeoutMembers | BITS.banMembers;

/**
 * When an owner turns on "Require two-factor for admins", admins and holders
 * of made roles with moderation or management bits need two-factor sign-in.
 * The owner is never blocked. Returns null when allowed.
 */
export async function needsAdminTwoFactor(guildId, access, user) {
  if (!user || user.twoFactorEnabled) return null;
  if (access.role === ROLE_OWNER) return null;
  const elevated =
    access.role === ROLE_ADMIN || ((Number(access.bits) || 0) & TWO_FACTOR_BITS) !== 0;
  if (!elevated) return null;
  const row = await one('SELECT require_admin_2fa FROM guilds WHERE id = $1', [guildId]);
  if (!row?.require_admin_2fa) return null;
  return 'This server asks admins to turn on two-factor sign-in first. Account, then Security.';
}

/** Permission bits a member holds in one channel, after the channel overrides. */
export async function channelBits(channelId, guildId, userId) {
  return cached(`c:${channelId}:${userId}`, () => loadChannelBits(channelId, guildId, userId));
}

async function loadChannelBits(channelId, guildId, userId) {
  const mine = await permissionsFor(guildId, userId);
  if (!mine) return null;

  // The owner and admins keep every right on every channel. A deny is for
  // plain members and made roles, never a way to trap the people in charge.
  const untouchable = mine.role === ROLE_OWNER || mine.role === ROLE_ADMIN;
  let bits = mine.bits;
  if (untouchable) return { role: mine.role, bits, permissions: namesFromBits(bits) };

  // The base role first, then each made role from low to high. A role may
  // allow what @everyone denies, and a deny on a role beats an allow on it.
  // The two reads do not need each other, so they share one wait.
  const [baseRow, roleRows] = await Promise.all([
    one('SELECT allow, deny FROM channel_overrides WHERE channel_id = $1 AND role_id = $2', [
      channelId,
      mine.role,
    ]),
    all(
      `SELECT o.allow, o.deny
         FROM guild_member_roles mr
         JOIN guild_roles r ON r.id = mr.role_id AND r.guild_id = mr.guild_id
         JOIN channel_overrides o ON o.channel_id = $3 AND o.role_id = mr.role_id
        WHERE mr.guild_id = $1 AND mr.user_id = $2
        ORDER BY r.position ASC, r.created_at ASC`,
      [guildId, userId, channelId],
    ),
  ]);
  if (baseRow) bits = (bits | baseRow.allow) & ~baseRow.deny;
  for (const row of roleRows) bits = (bits | row.allow) & ~row.deny;

  return { role: mine.role, bits, permissions: namesFromBits(bits) };
}

/**
 * The channels this member can see, in one pass. `channelAccess` asks the
 * database for every channel; a guild with 20 channels made 40 queries before
 * the first screen. This loads the same rules as one override query.
 */
export async function viewableChannelIds(channelIds, guildId, userId, known = null) {
  const ids = [...new Set(channelIds.filter(Boolean))];
  if (ids.length === 0) return new Set();
  const mine = known ?? (await permissionsFor(guildId, userId));
  if (!mine) return new Set();
  if (mine.role === ROLE_OWNER || mine.role === ROLE_ADMIN) return new Set(ids);

  const rows = await all(
    `SELECT o.channel_id, o.role_id, o.allow, o.deny
       FROM channel_overrides o
       LEFT JOIN guild_roles r ON r.id = o.role_id AND r.guild_id = $3
      WHERE o.channel_id = ANY($1::text[])
        AND (o.role_id = $2
          OR o.role_id IN (
            SELECT role_id FROM guild_member_roles WHERE guild_id = $3 AND user_id = $4
          ))
      ORDER BY o.channel_id,
        CASE WHEN o.role_id = $2 THEN 0 ELSE 1 END,
        r.position ASC, r.created_at ASC`,
    [ids, mine.role, guildId, userId],
  );

  const started = new Map(ids.map((id) => [id, mine.bits]));
  for (const row of rows) {
    const bits = started.get(row.channel_id);
    if (bits === undefined) continue;
    started.set(row.channel_id, (bits | row.allow) & ~row.deny);
  }
  const visible = new Set();
  for (const [id, bits] of started) {
    if ((bits & BITS.viewChannel) !== 0) visible.add(id);
  }
  return visible;
}

/**
 * Checks one channel permission. Same shape as guildAccess, so routes can use
 * either one without extra care.
 */
export async function channelAccess(channelId, guildId, userId, permission) {
  const mine = await channelBits(channelId, guildId, userId);
  if (!mine) return { ok: false, status: 404, error: 'Channel not found.' };

  if (permission === 'manageRoles') {
    if (mine.role !== ROLE_OWNER) {
      return { ok: false, status: 403, error: DENIED.manageRoles };
    }
    return { ok: true, role: mine.role, bits: mine.bits };
  }

  const bit = LEGACY_BITS[permission];
  if (bit && (mine.bits & bit) === 0) {
    return {
      ok: false,
      status: 403,
      error: DENIED[permission] ?? 'You cannot do that here.',
    };
  }

  if (!bit && !can(mine.role, permission)) {
    return {
      ok: false,
      status: 403,
      error: DENIED[permission] ?? 'You cannot do that here.',
    };
  }

  return { ok: true, role: mine.role, bits: mine.bits };
}
