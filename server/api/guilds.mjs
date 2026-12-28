// Guild payload building, invites, joins and guild creation helpers.
import crypto from 'node:crypto';
import { all, one, run, tx } from '../db.mjs';
import { broadcastChannel } from '../hub.mjs';
import { bump } from '../metrics.mjs';
import {
  ROLE_ADMIN,
  ROLE_MEMBER,
  ROLE_OWNER,
  baseBits,
  namesFromBits,
  permissionsFor,
  viewableChannelIds,
} from '../perms.mjs';
import { invalidateGuildCache } from '../rooms.mjs';
import { now } from './constants.mjs';
import { memberPayload, membership } from './members.mjs';

export async function guildPayload(guildId, userId) {
  // The server row and the membership row are the only two reads that must
  // happen before the rest. Everything else can travel together, so a first
  // load waits for three network trips instead of one per table.
  const [guild, mine] = await Promise.all([
    one('SELECT * FROM guilds WHERE id = $1', [guildId]),
    membership(guildId, userId),
  ]);
  if (!guild || !mine) return null;

  const [
    channelRows,
    categoryRows,
    roleRows,
    assignments,
    memberRows,
    invite,
    emojiRows,
    stickerRows,
    soundRows,
    permissions,
    acceptedRules,
  ] = await Promise.all([
      all('SELECT * FROM channels WHERE guild_id = $1 ORDER BY position, created_at', [guildId]),
      all(
        'SELECT * FROM channel_categories WHERE guild_id = $1 ORDER BY position, created_at',
        [guildId],
      ),
      all(
        'SELECT * FROM guild_roles WHERE guild_id = $1 ORDER BY position DESC, created_at',
        [guildId],
      ),
      all('SELECT user_id, role_id FROM guild_member_roles WHERE guild_id = $1', [guildId]),
      all(
        `SELECT u.*, m.role, m.nickname, t.until AS timeout_until
           FROM guild_members m
           JOIN users u ON u.id = m.user_id
           LEFT JOIN guild_timeouts t
             ON t.guild_id = m.guild_id AND t.user_id = m.user_id AND t.until > $2
          WHERE m.guild_id = $1 ORDER BY m.joined_at`,
        [guildId, now()],
      ),
      one('SELECT code FROM invites WHERE guild_id = $1 ORDER BY created_at LIMIT 1', [guildId]),
      all(
        'SELECT id, name, media_id FROM guild_emojis WHERE guild_id = $1 ORDER BY position, name LIMIT 100',
        [guildId],
      ),
      all(
        'SELECT id, name, description, media_id FROM guild_stickers WHERE guild_id = $1 ORDER BY position, name LIMIT 30',
        [guildId],
      ),
      all(
        'SELECT id, name, media_id FROM guild_sounds WHERE guild_id = $1 ORDER BY position, name LIMIT 20',
        [guildId],
      ),
      // Load permissions with the other reads. The channel visibility check
      // below reuses this answer instead of asking again.
      permissionsFor(guildId, userId),
      one('SELECT 1 AS ok FROM guild_rule_acceptances WHERE guild_id = $1 AND user_id = $2', [
        guildId,
        userId,
      ]),
    ]);

  const visible = await viewableChannelIds(
    channelRows.map((c) => c.id),
    guildId,
    userId,
    permissions,
  );
  const channels = channelRows
    .filter((c) => visible.has(c.id))
    .map((c) => ({
      id: c.id,
      name: c.name,
      type: c.type,
      topic: c.topic ?? '',
      position: c.position ?? 0,
      categoryId: c.category_id ?? null,
      forumTags: Array.isArray(c.forum_tags) ? c.forum_tags : [],
    }));
  const categories = categoryRows.map((row) => ({
    id: row.id,
    name: row.name,
    position: row.position,
  }));
  const extraBits = new Map(roleRows.map((role) => [role.id, role.permissions]));
  const rolesByUser = new Map();
  for (const entry of assignments) {
    const list = rolesByUser.get(entry.user_id) ?? [];
    list.push(entry.role_id);
    rolesByUser.set(entry.user_id, list);
  }

  const members = memberRows.map((row) => {
    const roleIds = rolesByUser.get(row.id) ?? [];
    const extra = roleIds.reduce((total, id) => total | (extraBits.get(id) ?? 0), 0);
    return memberPayload(row, roleIds, baseBits(row.role) | extra);
  });

  const baseRole = (id, name, color, position) => ({
    id,
    name,
    color,
    permissions: namesFromBits(baseBits(id)),
    position,
    hoist: false,
    memberCount: members.filter((member) => member.role === id).length,
  });
  const roles = [
    baseRole(ROLE_OWNER, 'Owner', '#ffc978', 300),
    baseRole(ROLE_ADMIN, 'Admin', '#5865f2', 200),
    baseRole(ROLE_MEMBER, 'Member', '#9aa4b2', 100),
    ...roleRows.map((role) => ({
      id: role.id,
      name: role.name,
      color: role.color,
      permissions: namesFromBits(role.permissions),
      position: role.position,
      hoist: Boolean(role.hoist),
      memberCount: assignments.filter((entry) => entry.role_id === role.id).length,
    })),
  ];
  return {
    id: guild.id,
    name: guild.name,
    iconColor: guild.icon_color,
    iconUrl: guild.icon_media_id ? `/api/media/${guild.icon_media_id}` : null,
    bannerUrl: guild.banner_media_id ? `/api/media/${guild.banner_media_id}` : null,
    ownerId: guild.owner_id,
    role: mine.role,
    // True when this member must accept the server rules before posting or
    // joining voice. Owners and admins never wait on their own rules.
    screeningRequired: Boolean(
      mine.role === ROLE_MEMBER &&
        (mine.pending_review || (guild.screening_enabled && !acceptedRules)),
    ),
    // True while a moderator still has to approve this member's join request.
    reviewPending: Boolean(mine.pending_review),
    channels,
    categories,
    members,
    roles,
    emojis: emojiRows.map((row) => ({
      id: row.id,
      name: row.name,
      url: `/api/media/${row.media_id}`,
    })),
    stickers: stickerRows.map((row) => ({
      id: row.id,
      name: row.name,
      description: row.description ?? '',
      url: `/api/media/${row.media_id}`,
    })),
    sounds: soundRows.map((row) => ({
      id: row.id,
      name: row.name,
      url: `/api/media/${row.media_id}`,
    })),
    inviteCode: invite ? invite.code : null,
    welcomeChannelId: guild.welcome_channel_id ?? null,
    welcomeMessage: guild.welcome_message ?? '',
    listed: Boolean(guild.listed),
    directoryBlocked: Boolean(guild.directory_blocked),
    directoryBlurb: guild.directory_blurb ?? '',
    directoryTags: guild.directory_tags ?? [],
    directoryOfficial: Boolean(guild.directory_official),
  };
}

export async function newInvite(guildId, userId, options = {}) {
  const code = crypto.randomBytes(8).toString('hex');
  const maxUses = Number.isInteger(options.maxUses) && options.maxUses > 0 ? options.maxUses : null;
  const expiresAt = Number.isFinite(options.expiresAt) ? Number(options.expiresAt) : null;
  await run(
    'INSERT INTO invites (code, guild_id, created_by, created_at, max_uses, expires_at) VALUES ($1, $2, $3, $4, $5, $6)',
    [code, guildId, userId, now(), maxUses, expiresAt],
  );
  void bump('invite');
  return code;
}

/**
 * Says hello when someone joins. The joining person is the author, so the row
 * reads "Name joined the server" with their own face. #welcome is used when it
 * exists; older servers without one get #general or their first text channel.
 * A failure here must never stop the join itself.
 */
export async function announceJoin(guildId, userId) {
  try {
    const guild = await one(
      'SELECT welcome_channel_id, welcome_message FROM guilds WHERE id = $1',
      [guildId],
    );
    let channel = guild?.welcome_channel_id
      ? await one(
          "SELECT id FROM channels WHERE id = $1 AND guild_id = $2 AND type = 'text'",
          [guild.welcome_channel_id, guildId],
        )
      : null;
    if (!channel) {
      channel = await one(
        `SELECT id FROM channels
          WHERE guild_id = $1 AND type = 'text'
          ORDER BY (lower(name) = 'welcome') DESC, (lower(name) = 'general') DESC, position ASC
          LIMIT 1`,
        [guildId],
      );
    }
    if (!channel) return;
    const user = await one(
      'SELECT username, display_name, avatar_color FROM users WHERE id = $1',
      [userId],
    );
    if (!user) return;
    const id = crypto.randomUUID();
    const time = now();
    const content = String(guild?.welcome_message ?? '').trim().slice(0, 200) ||
      'joined the server. Say hello!';
    await run(
      'INSERT INTO messages (id, channel_id, author_id, content, created_at) VALUES ($1, $2, $3, $4, $5)',
      [id, channel.id, userId, content, time],
    );
    await broadcastChannel(channel.id, guildId, {
      type: 'message:create',
      message: {
        id,
        channelId: channel.id,
        authorId: userId,
        content,
        createdAt: time,
        editedAt: null,
        reactions: {},
        replyTo: null,
        replyCount: 0,
        pinned: false,
        attachments: [],
        mediaUrl: null,
        mediaType: null,
        mediaName: null,
        mediaSize: null,
      },
      author: {
        id: userId,
        username: user.username,
        displayName: user.display_name,
        avatarColor: user.avatar_color,
      },
    });
  } catch (error) {
    console.error('[join] could not post the welcome message', error?.message ?? error);
  }
}

export async function createGuildFor(userId, name, iconColor) {
  const id = crypto.randomUUID();
  const time = now();
  await tx(async (client) => {
    await client.query(
      'INSERT INTO guilds (id, name, icon_color, owner_id, created_at) VALUES ($1, $2, $3, $4, $5)',
      [id, name, iconColor, userId, time],
    );
    await client.query(
      "INSERT INTO guild_members (guild_id, user_id, role, joined_at) VALUES ($1, $2, 'owner', $3)",
      [id, userId, time],
    );
    const welcomeId = crypto.randomUUID();
    await client.query(
      "INSERT INTO channels (id, guild_id, name, type, topic, position, created_at) VALUES ($1, $2, 'welcome', 'text', 'New members appear here. Say hello.', 0, $3)",
      [welcomeId, id, time],
    );
    await client.query('UPDATE guilds SET welcome_channel_id = $1 WHERE id = $2', [welcomeId, id]);
    await client.query(
      "INSERT INTO channels (id, guild_id, name, type, topic, position, created_at) VALUES ($1, $2, 'general', 'text', '', 1, $3)",
      [crypto.randomUUID(), id, time],
    );
    await client.query(
      "INSERT INTO channels (id, guild_id, name, type, topic, position, created_at) VALUES ($1, $2, 'Lounge', 'voice', '', 2, $3)",
      [crypto.randomUUID(), id, time],
    );
    await client.query(
      'INSERT INTO invites (code, guild_id, created_by, created_at) VALUES ($1, $2, $3, $4)',
      [crypto.randomBytes(8).toString('hex'), id, userId, time],
    );
  });
  invalidateGuildCache(userId);
  return id;
}
