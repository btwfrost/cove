import crypto from 'node:crypto';
import { all, one, run } from '../../db.mjs';
import { broadcastGuild } from '../../hub.mjs';
import { guildAccess } from '../../perms.mjs';
import { releaseMedia } from '../../mediaRefs.mjs';
import { adminNeedsTwoFactor } from './shared.mjs';

const STICKER_NAME = /^[a-z0-9_]{2,24}$/;
const MAX_STICKERS = 30;
const MAX_DESCRIPTION = 100;

function cleanDescription(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_DESCRIPTION);
}

function stickerView(row) {
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? '',
    url: `/api/media/${row.media_id}`,
    uses: Number(row.uses) || 0,
    position: Number(row.position) || 0,
    createdAt: Number(row.created_at) || null,
  };
}

/** Server stickers: static or animated pictures that send as sticker messages. */
export function addGuildStickerRoutes(router, deps) {
  const { requireAuth, fail, rateLimit, now, membership, auditLog, UUID } = deps;

  async function manager(guildId, user, res) {
    const access = await guildAccess(guildId, user.id, 'manageGuild');
    if (!access.ok) {
      fail(res, access.status, access.error);
      return null;
    }
    const blocked = await adminNeedsTwoFactor(guildId, access, user);
    if (blocked) {
      fail(res, 403, blocked);
      return null;
    }
    return access;
  }

  router.get('/guilds/:guildId/stickers', requireAuth, async (req, res) => {
    const mine = await membership(req.params.guildId, req.user.id);
    if (!mine) return fail(res, 404, 'Server not found.');
    const rows = await all(
      `SELECT id, name, description, media_id, uses, position, created_at
         FROM guild_stickers WHERE guild_id = $1
        ORDER BY position, name LIMIT $2`,
      [req.params.guildId, MAX_STICKERS],
    );
    res.json({ stickers: rows.map(stickerView) });
  });

  router.post('/guilds/:guildId/stickers', requireAuth, async (req, res) => {
    if (!rateLimit(`sticker:${req.user.id}`, 20, 60 * 60_000)) {
      return fail(res, 429, 'Too many changes. Try again later.');
    }
    const access = await manager(req.params.guildId, req.user, res);
    if (!access) return;
    const name = String(req.body?.name ?? '').trim().toLowerCase();
    if (!STICKER_NAME.test(name)) {
      return fail(res, 400, 'Use 2 to 24 letters, numbers or underscores, like game_night.');
    }
    const description = cleanDescription(req.body?.description);
    const mediaId = String(req.body?.mediaId ?? '');
    if (!UUID.test(mediaId)) {
      return fail(res, 400, 'Upload the sticker picture first.');
    }
    const picture = await one('SELECT owner_id, kind, mime FROM media WHERE id = $1', [mediaId]);
    if (!picture || picture.owner_id !== req.user.id || picture.kind !== 'sticker') {
      return fail(res, 400, 'That upload is not a sticker picture.');
    }
    if (!String(picture.mime).startsWith('image/')) {
      return fail(res, 400, 'A sticker must be a picture.');
    }
    const count = await one('SELECT count(*)::int AS n FROM guild_stickers WHERE guild_id = $1', [
      req.params.guildId,
    ]);
    if ((count?.n ?? 0) >= MAX_STICKERS) {
      return fail(res, 400, `A server can hold ${MAX_STICKERS} stickers. Remove one first.`);
    }
    const last = await one(
      'SELECT COALESCE(MAX(position), 0) AS top FROM guild_stickers WHERE guild_id = $1',
      [req.params.guildId],
    );
    const id = crypto.randomUUID();
    const stamp = now();
    try {
      await run(
        `INSERT INTO guild_stickers
           (id, guild_id, name, description, media_id, created_by, created_at, position)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [id, req.params.guildId, name, description, mediaId, req.user.id, stamp, (last?.top ?? 0) + 1],
      );
    } catch {
      return fail(res, 409, 'That sticker name is already taken in this server.');
    }
    await auditLog(req.params.guildId, req.user.id, 'sticker_create', id, name);
    await broadcastGuild(req.params.guildId, { type: 'guild:stickers', guildId: req.params.guildId });
    res.status(201).json({
      sticker: { id, name, description, url: `/api/media/${mediaId}`, uses: 0, position: (last?.top ?? 0) + 1, createdAt: stamp },
    });
  });

  router.patch('/guilds/:guildId/stickers/:stickerId', requireAuth, async (req, res) => {
    const access = await manager(req.params.guildId, req.user, res);
    if (!access) return;
    const existing = await one(
      'SELECT id, name, description, media_id, uses, position, created_at FROM guild_stickers WHERE id = $1 AND guild_id = $2',
      [req.params.stickerId, req.params.guildId],
    );
    if (!existing) return fail(res, 404, 'That sticker is gone.');
    const name =
      req.body?.name === undefined
        ? existing.name
        : String(req.body.name).trim().toLowerCase();
    if (!STICKER_NAME.test(name)) {
      return fail(res, 400, 'Use 2 to 24 letters, numbers or underscores, like game_night.');
    }
    const description =
      req.body?.description === undefined
        ? existing.description ?? ''
        : cleanDescription(req.body.description);
    try {
      await run('UPDATE guild_stickers SET name = $1, description = $2 WHERE id = $3', [
        name,
        description,
        existing.id,
      ]);
    } catch {
      return fail(res, 409, 'That sticker name is already taken in this server.');
    }
    await auditLog(req.params.guildId, req.user.id, 'sticker_update', existing.id, name);
    await broadcastGuild(req.params.guildId, { type: 'guild:stickers', guildId: req.params.guildId });
    res.json({ sticker: stickerView({ ...existing, name, description }) });
  });

  router.delete('/guilds/:guildId/stickers/:stickerId', requireAuth, async (req, res) => {
    const access = await manager(req.params.guildId, req.user, res);
    if (!access) return;
    const row = await one(
      'SELECT id, name, media_id FROM guild_stickers WHERE id = $1 AND guild_id = $2',
      [req.params.stickerId, req.params.guildId],
    );
    if (!row) return fail(res, 404, 'That sticker is already gone.');
    await run('DELETE FROM guild_stickers WHERE id = $1 AND guild_id = $2', [
      row.id,
      req.params.guildId,
    ]);
    await releaseMedia(row.media_id);
    await auditLog(req.params.guildId, req.user.id, 'sticker_delete', row.id, row.name);
    await broadcastGuild(req.params.guildId, { type: 'guild:stickers', guildId: req.params.guildId });
    res.json({ ok: true });
  });
}
