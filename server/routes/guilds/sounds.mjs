import crypto from 'node:crypto';
import { all, one, run } from '../../db.mjs';
import { broadcastGuild } from '../../hub.mjs';
import { guildAccess } from '../../perms.mjs';
import { releaseMedia } from '../../mediaRefs.mjs';
import { adminNeedsTwoFactor } from './shared.mjs';

const SOUND_NAME = /^[a-z0-9][a-z0-9 _-]{1,30}$/;
const MAX_SOUNDS = 20;

function cleanSoundName(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function soundView(row) {
  return {
    id: row.id,
    name: row.name,
    url: `/api/media/${row.media_id}`,
    uses: Number(row.uses) || 0,
    position: Number(row.position) || 0,
    createdAt: Number(row.created_at) || null,
  };
}

/** Soundboard sounds: short audio clips a server can play into its voice rooms. */
export function addGuildSoundRoutes(router, deps) {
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

  router.get('/guilds/:guildId/sounds', requireAuth, async (req, res) => {
    const mine = await membership(req.params.guildId, req.user.id);
    if (!mine) return fail(res, 404, 'Server not found.');
    const rows = await all(
      `SELECT id, name, media_id, uses, position, created_at
         FROM guild_sounds WHERE guild_id = $1
        ORDER BY position, name LIMIT $2`,
      [req.params.guildId, MAX_SOUNDS],
    );
    res.json({ sounds: rows.map(soundView) });
  });

  router.post('/guilds/:guildId/sounds', requireAuth, async (req, res) => {
    if (!rateLimit(`sound:${req.user.id}`, 20, 60 * 60_000)) {
      return fail(res, 429, 'Too many changes. Try again later.');
    }
    const access = await manager(req.params.guildId, req.user, res);
    if (!access) return;
    const name = cleanSoundName(req.body?.name);
    if (!SOUND_NAME.test(name)) {
      return fail(res, 400, 'Use 2 to 31 letters, numbers, spaces, dashes or underscores.');
    }
    const mediaId = String(req.body?.mediaId ?? '');
    if (!UUID.test(mediaId)) {
      return fail(res, 400, 'Upload the sound first.');
    }
    const file = await one('SELECT owner_id, kind, mime FROM media WHERE id = $1', [mediaId]);
    if (!file || file.owner_id !== req.user.id || file.kind !== 'sound') {
      return fail(res, 400, 'That upload is not a sound.');
    }
    if (!String(file.mime).startsWith('audio/')) {
      return fail(res, 400, 'A soundboard file must be audio.');
    }
    const count = await one('SELECT count(*)::int AS n FROM guild_sounds WHERE guild_id = $1', [
      req.params.guildId,
    ]);
    if ((count?.n ?? 0) >= MAX_SOUNDS) {
      return fail(res, 400, `A server can hold ${MAX_SOUNDS} sounds. Remove one first.`);
    }
    const last = await one(
      'SELECT COALESCE(MAX(position), 0) AS top FROM guild_sounds WHERE guild_id = $1',
      [req.params.guildId],
    );
    const id = crypto.randomUUID();
    const stamp = now();
    try {
      await run(
        `INSERT INTO guild_sounds (id, guild_id, name, media_id, created_by, created_at, position)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [id, req.params.guildId, name, mediaId, req.user.id, stamp, (last?.top ?? 0) + 1],
      );
    } catch {
      return fail(res, 409, 'That sound name is already taken in this server.');
    }
    await auditLog(req.params.guildId, req.user.id, 'sound_create', id, name);
    await broadcastGuild(req.params.guildId, { type: 'guild:sounds', guildId: req.params.guildId });
    res.status(201).json({
      sound: { id, name, url: `/api/media/${mediaId}`, uses: 0, position: (last?.top ?? 0) + 1, createdAt: stamp },
    });
  });

  router.patch('/guilds/:guildId/sounds/:soundId', requireAuth, async (req, res) => {
    const access = await manager(req.params.guildId, req.user, res);
    if (!access) return;
    const existing = await one(
      'SELECT id, name, media_id, uses, position, created_at FROM guild_sounds WHERE id = $1 AND guild_id = $2',
      [req.params.soundId, req.params.guildId],
    );
    if (!existing) return fail(res, 404, 'That sound is gone.');
    const name = req.body?.name === undefined ? existing.name : cleanSoundName(req.body.name);
    if (!SOUND_NAME.test(name)) {
      return fail(res, 400, 'Use 2 to 31 letters, numbers, spaces, dashes or underscores.');
    }
    try {
      await run('UPDATE guild_sounds SET name = $1 WHERE id = $2', [name, existing.id]);
    } catch {
      return fail(res, 409, 'That sound name is already taken in this server.');
    }
    await auditLog(req.params.guildId, req.user.id, 'sound_update', existing.id, name);
    await broadcastGuild(req.params.guildId, { type: 'guild:sounds', guildId: req.params.guildId });
    res.json({ sound: soundView({ ...existing, name }) });
  });

  router.delete('/guilds/:guildId/sounds/:soundId', requireAuth, async (req, res) => {
    const access = await manager(req.params.guildId, req.user, res);
    if (!access) return;
    const row = await one(
      'SELECT id, name, media_id FROM guild_sounds WHERE id = $1 AND guild_id = $2',
      [req.params.soundId, req.params.guildId],
    );
    if (!row) return fail(res, 404, 'That sound is already gone.');
    await run('DELETE FROM guild_sounds WHERE id = $1 AND guild_id = $2', [
      row.id,
      req.params.guildId,
    ]);
    await releaseMedia(row.media_id);
    await auditLog(req.params.guildId, req.user.id, 'sound_delete', row.id, row.name);
    await broadcastGuild(req.params.guildId, { type: 'guild:sounds', guildId: req.params.guildId });
    res.json({ ok: true });
  });
}
