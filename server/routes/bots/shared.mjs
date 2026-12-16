// Shared helpers and constants for the bot routes.
import { all, one, run } from '../../db.mjs';
import { broadcastGuild, sendToUser } from '../../hub.mjs';
import { publicUser } from '../../public.mjs';
import { guildAccess, needsAdminTwoFactor } from '../../perms.mjs';
import { cleanDisplayName } from '../../names.mjs';
import { botPayload } from '../../bots.mjs';

export const USERNAME = /^[a-z0-9][a-z0-9._-]{2,23}$/;
// Names that look official. A bot must not pretend to be Cove or a moderator.
const RESERVED = new Set([
  'admin',
  'administrator',
  'cove',
  'support',
  'mod',
  'moderator',
  'system',
  'hunter',
  'grant',
  'owner',
  'staff',
  'team',
  'official',
  'covevoice',
  'operator',
  'staff',
]);
export const MAX_CONTENT = 4000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A bot updates `last_used_at` on every call. A busy bot would turn that into
// two database writes a request, so the touch is shared by a whole minute.
export const BOT_ACTIVITY_MS = 60_000;
export const botActivity = new Map();

export const BOT_COLUMNS = `u.id, b.user_id, b.owner_id, b.created_at, b.scopes,
  u.username, u.display_name, u.avatar_color, u.tag, u.status, u.bio,
  u.avatar_media_id, u.banner_media_id`;

export function text(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);
}

// A name that reads as staff or as Cove itself is refused, in username or
// display name, however it is spaced or punctuated.
export function looksOfficial(value) {
  const words = value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  if (!words) return false;
  if (words.startsWith('cove')) return true;
  return words.split(/ +/).some((word) => RESERVED.has(word));
}

export function botView(row) {
  return {
    ...botPayload({ ...row, id: row.user_id ?? row.id }),
    ownerId: row.owner_id,
    createdAt: row.created_at,
    servers: [],
  };
}

/** Keeps only the two scopes the API knows, in a stable order. */
export function cleanScopes(value) {
  // No value means an older client: keep the old behaviour, both scopes.
  if (value === undefined || value === null) return ['read', 'write'];
  const wanted = Array.isArray(value) ? value : String(value).split(',');
  const set = new Set(wanted.map((one) => String(one).trim()));
  return ['read', 'write'].filter((one) => set.has(one));
}

export async function serversFor(botId) {
  return all(
    `SELECT g.id, g.name FROM guild_members m JOIN guilds g ON g.id = m.guild_id
      WHERE m.user_id = $1 ORDER BY g.name`,
    [botId],
  );
}

/** A caller may add a bot only where they manage the server and pass its 2FA rule. */
export async function mayManage(guildId, user) {
  const access = await guildAccess(guildId, user.id, 'manageGuild');
  if (!access.ok) return { ok: false, status: access.status, error: access.error };
  const needsTwoFactor = await needsAdminTwoFactor(guildId, access, user);
  if (needsTwoFactor) return { ok: false, status: 403, error: needsTwoFactor };
  return { ok: true };
}

export async function ownBot(botId, ownerId) {
  return one(
    `SELECT ${BOT_COLUMNS}
       FROM bots b JOIN users u ON u.id = b.user_id
      WHERE b.user_id = $1 AND b.owner_id = $2`,
    [botId, ownerId],
  );
}

export async function botById(botId) {
  return one(
    `SELECT ${BOT_COLUMNS}
       FROM bots b JOIN users u ON u.id = b.user_id
      WHERE b.user_id = $1`,
    [botId],
  );
}

/** One profile edit, used by the owner route and the bot-token route. */
export async function editBotProfile(bot, body, owners) {
  const sets = [];
  const params = [];
  const set = (column, value) => {
    params.push(value);
    sets.push(`${column} = $${params.length}`);
  };

  if (body?.displayName !== undefined) {
    const checked = cleanDisplayName(body.displayName);
    if (!checked.ok) return { status: 400, error: checked.error };
    if (looksOfficial(checked.value)) {
      return { status: 400, error: 'That name looks official. Pick another.' };
    }
    set('display_name', checked.value);
  }
  if (typeof body?.bio === 'string') set('bio', text(body.bio, 190) || null);

  const media = [];
  for (const [field, column, kind, allowed] of [
    ['avatarMediaId', 'avatar_media_id', 'avatar', ['avatar', 'bot-avatar']],
    ['bannerMediaId', 'banner_media_id', 'banner', ['banner', 'bot-banner']],
  ]) {
    if (!body || !(field in body)) continue;
    const value = body[field];
    if (value === null || value === '') {
      set(column, null);
      continue;
    }
    if (typeof value !== 'string' || !UUID.test(value)) {
      return { status: 400, error: 'That image is not valid.' };
    }
    set(column, value);
    media.push({ id: value, kind, allowed });
  }

  if (sets.length === 0) return { status: 400, error: 'Change something first.' };

  // One ownership check covers the avatar and the banner. A bot may point at a
  // picture its owner uploaded, which is how the owner sets it in the app;
  // the token route may also use a picture the bot uploaded itself.
  if (media.length > 0) {
    const rows = await all(
      'SELECT id, kind FROM media WHERE id = ANY($1::text[]) AND owner_id = ANY($2::text[])',
      [media.map((entry) => entry.id), owners],
    );
    const owned = new Map(rows.map((row) => [row.id, row.kind]));
    for (const entry of media) {
      const found = owned.get(entry.id);
      if (!found) return { status: 400, error: 'That image is not yours.' };
      if (!entry.allowed.includes(found)) {
        return { status: 400, error: `That image is not a bot ${entry.kind}.` };
      }
    }
  }

  const botId = bot.user_id ?? bot.id;
  params.push(botId);
  await run(
    `UPDATE users SET ${sets.join(', ')} WHERE id = $${params.length} AND is_bot = TRUE`,
    params,
  );
  return { bot: await botById(botId) };
}

/** Tell the servers that hold the bot about its new name, picture and bio. */
export async function announceBotProfile(row) {
  if (!row) return;
  const guilds = await all('SELECT guild_id FROM guild_members WHERE user_id = $1', [row.user_id]);
  const user = publicUser(row);
  for (const entry of guilds) {
    await broadcastGuild(entry.guild_id, { type: 'user:update', user });
  }
  sendToUser(row.user_id, { type: 'user:update', user });
}
