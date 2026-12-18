import crypto from 'node:crypto';
import { all, one, run, tx } from '../../db.mjs';
import { broadcastGuild } from '../../hub.mjs';
import { forgetMediaObject } from '../../mediaStore.mjs';
import { guildAccess } from '../../perms.mjs';
import { adminNeedsTwoFactor } from './shared.mjs';

export function addGuildEmojiRoutes(router, deps) {
  const {
    requireAuth,
    fail,
    rateLimit,
    now,
    membership,
    UUID,
  } = deps;

  // One picture per name. The name is what a message types between two
  // colons, so it stays short, lowercase and free of spaces.
  const EMOJI_NAME = /^[a-z0-9_]{2,24}$/;
  const MAX_EMOJIS = 50;

  router.get('/guilds/:guildId/emojis', requireAuth, async (req, res) => {
    const mine = await membership(req.params.guildId, req.user.id);
    if (!mine) return fail(res, 404, 'Server not found.');
    const rows = await all(
      `SELECT id, name, media_id, uses, position, created_at
         FROM guild_emojis WHERE guild_id = $1
        ORDER BY position, name LIMIT $2`,
      [req.params.guildId, MAX_EMOJIS],
    );
    res.json({
      emojis: rows.map((row) => ({
        id: row.id,
        name: row.name,
        url: `/api/media/${row.media_id}`,
        uses: row.uses,
        position: row.position,
        createdAt: row.created_at,
      })),
    });
  });

  router.post('/guilds/:guildId/emojis', requireAuth, async (req, res) => {
    if (!rateLimit(`emoji:${req.user.id}`, 20, 60 * 60_000)) {
      return fail(res, 429, 'Too many changes. Try again later.');
    }
    const access = await guildAccess(req.params.guildId, req.user.id, 'manageGuild');
    if (!access.ok) return fail(res, access.status, access.error);
    const blocked = await adminNeedsTwoFactor(req.params.guildId, access, req.user);
    if (blocked) return fail(res, 403, blocked);

    const name = String(req.body?.name ?? '').trim().toLowerCase();
    if (!EMOJI_NAME.test(name)) {
      return fail(res, 400, 'Use 2 to 24 letters, numbers or underscores, like party_parrot.');
    }
    const mediaId = String(req.body?.mediaId ?? '');
    if (!UUID.test(mediaId)) return fail(res, 400, 'Upload the emoji picture first.');

    const picture = await one('SELECT owner_id, kind, mime FROM media WHERE id = $1', [mediaId]);
    if (!picture || picture.owner_id !== req.user.id || picture.kind !== 'emoji') {
      return fail(res, 400, 'That upload is not an emoji picture.');
    }
    if (!String(picture.mime).startsWith('image/')) {
      return fail(res, 400, 'A custom emoji must be a picture.');
    }

    const count = await one('SELECT count(*)::int AS n FROM guild_emojis WHERE guild_id = $1', [
      req.params.guildId,
    ]);
    if ((count?.n ?? 0) >= MAX_EMOJIS) {
      return fail(res, 400, `A server can hold ${MAX_EMOJIS} custom emoji. Remove one first.`);
    }

    const id = crypto.randomUUID();
    const last = await one(
      'SELECT COALESCE(MAX(position), 0) AS top FROM guild_emojis WHERE guild_id = $1',
      [req.params.guildId],
    );
    try {
      await run(
        `INSERT INTO guild_emojis (id, guild_id, name, media_id, created_by, created_at, position)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [id, req.params.guildId, name, mediaId, req.user.id, now(), (last?.top ?? 0) + 1],
      );
    } catch {
      return fail(res, 409, 'That name is already taken in this server.');
    }

    await broadcastGuild(req.params.guildId, { type: 'guild:emojis', guildId: req.params.guildId });
    res.status(201).json({ emoji: { id, name, url: `/api/media/${mediaId}` } });
  });

  router.patch('/guilds/:guildId/emojis/:emojiId', requireAuth, async (req, res) => {
    const access = await guildAccess(req.params.guildId, req.user.id, 'manageGuild');
    if (!access.ok) return fail(res, access.status, access.error);
    const blocked = await adminNeedsTwoFactor(req.params.guildId, access, req.user);
    if (blocked) return fail(res, 403, blocked);
    const name = String(req.body?.name ?? '').trim().toLowerCase();
    if (!EMOJI_NAME.test(name)) {
      return fail(res, 400, 'Use 2 to 24 letters, numbers or underscores, like party_parrot.');
    }
    const row = await one('SELECT id FROM guild_emojis WHERE id = $1 AND guild_id = $2', [
      req.params.emojiId,
      req.params.guildId,
    ]);
    if (!row) return fail(res, 404, 'That emoji is gone.');
    try {
      await run('UPDATE guild_emojis SET name = $1 WHERE id = $2', [name, row.id]);
    } catch {
      return fail(res, 409, 'That name is already taken in this server.');
    }
    await broadcastGuild(req.params.guildId, { type: 'guild:emojis', guildId: req.params.guildId });
    res.json({ ok: true, name });
  });

  // The emoji panel sends the whole order after a move. Every id must belong
  // to this server, so a stranger's id cannot be given a position here.
  router.put('/guilds/:guildId/emojis/order', requireAuth, async (req, res) => {
    const access = await guildAccess(req.params.guildId, req.user.id, 'manageGuild');
    if (!access.ok) return fail(res, access.status, access.error);
    const blocked = await adminNeedsTwoFactor(req.params.guildId, access, req.user);
    if (blocked) return fail(res, 403, blocked);
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
    if (!ids.length) return fail(res, 400, 'Send the emoji order.');
    const rows = await all('SELECT id FROM guild_emojis WHERE guild_id = $1', [
      req.params.guildId,
    ]);
    const owned = new Set(rows.map((row) => row.id));
    if (
      new Set(ids).size !== ids.length ||
      ids.some((id) => !owned.has(id)) ||
      ids.length !== owned.size
    ) {
      return fail(res, 400, 'That order does not match this server.');
    }
    await tx(async (client) => {
      for (const [index, id] of ids.entries()) {
        await client.query('UPDATE guild_emojis SET position = $1 WHERE id = $2', [index + 1, id]);
      }
    });
    await broadcastGuild(req.params.guildId, { type: 'guild:emojis', guildId: req.params.guildId });
    res.json({ ok: true });
  });

  router.delete('/guilds/:guildId/emojis/:emojiId', requireAuth, async (req, res) => {
    const access = await guildAccess(req.params.guildId, req.user.id, 'manageGuild');
    if (!access.ok) return fail(res, access.status, access.error);
    const blocked = await adminNeedsTwoFactor(req.params.guildId, access, req.user);
    if (blocked) return fail(res, 403, blocked);
    const row = await one(
      'SELECT media_id FROM guild_emojis WHERE id = $1 AND guild_id = $2',
      [req.params.emojiId, req.params.guildId],
    );
    if (!row) return fail(res, 404, 'That emoji is already gone.');
    await run('DELETE FROM guild_emojis WHERE id = $1 AND guild_id = $2', [
      req.params.emojiId,
      req.params.guildId,
    ]);
    // The same picture can be used by two servers if its owner added it to
    // both. Only remove the upload when no other emoji points at it.
    const still = await one(
      `SELECT 1 AS ok WHERE
         EXISTS (SELECT 1 FROM guild_emojis WHERE media_id = $1)
         OR EXISTS (SELECT 1 FROM guilds WHERE icon_media_id = $1 OR banner_media_id = $1)
         OR EXISTS (SELECT 1 FROM users WHERE avatar_media_id = $1 OR banner_media_id = $1 OR background_media_id = $1)`,
      [row.media_id],
    );
    if (!still) {
      const picture = await one('SELECT id, url FROM media WHERE id = $1', [row.media_id]);
      if (picture) {
        try {
          // The bucket object goes first. If the store refuses, the row stays
          // so the daily prune can try again; deleting it now would leave an
          // object that nothing ever points at.
          await forgetMediaObject(picture);
          await run('DELETE FROM media WHERE id = $1', [picture.id]);
        } catch {
          /* the prune retries tomorrow */
        }
      }
    }
    await broadcastGuild(req.params.guildId, { type: 'guild:emojis', guildId: req.params.guildId });
    res.json({ ok: true });
  });
}
