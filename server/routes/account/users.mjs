import { AVATAR_COLORS, all, one, run } from '../../db.mjs';
import { cleanCustomStatus } from '../../customStatus.mjs';
import { forgetMediaObject } from '../../mediaStore.mjs';
import { sendToPeers, sendToUser } from '../../hub.mjs';
import { cleanAppearance, cleanServerLayout } from '../../preferences.mjs';
import { cleanDisplayName } from '../../names.mjs';
import { publicUser } from '../../public.mjs';

/** Profile edits, account appearance/layout, onboarding action and usage limits. */
export function registerUserRoutes(router, deps) {
  const { requireAuth, fail, rateLimit, ownsMedia, clean, UUID } = deps;

  // A copied or shared link is the action the checklist means. Opening the
  // dialog alone is not enough, and the automatic invite of a new server does
  // not count.
  router.post('/invites/shared', requireAuth, async (req, res) => {
    const at = Date.now();
    await run('UPDATE users SET invite_shared_at = COALESCE(invite_shared_at, $1) WHERE id = $2', [
      at,
      req.user.id,
    ]);
    res.json({ ok: true, at });
  });

  // Appearance and server folders are account settings, not device settings.
  // They travel to the Windows app, the web app and a phone on the next load.
  router.put('/account/appearance', requireAuth, async (req, res) => {
    if (!rateLimit(`appearance:${req.user.id}`, 120, 60_000))
      return fail(res, 429, 'Slow down a moment.');
    const appearance = cleanAppearance(req.body?.appearance);
    if (!appearance) return fail(res, 400, 'That theme is not valid.');
    await run('UPDATE users SET appearance = $1 WHERE id = $2', [
      JSON.stringify(appearance),
      req.user.id,
    ]);
    res.json({ appearance });
  });

  router.put('/account/server-layout', requireAuth, async (req, res) => {
    if (!rateLimit(`server-layout:${req.user.id}`, 120, 60_000))
      return fail(res, 429, 'Slow down a moment.');
    if (!req.body?.serverLayout || typeof req.body.serverLayout !== 'object')
      return fail(res, 400, 'That server layout is not valid.');
    const rows = await all('SELECT guild_id FROM guild_members WHERE user_id = $1', [req.user.id]);
    const serverLayout = cleanServerLayout(req.body.serverLayout, {
      guildIds: new Set(rows.map((row) => row.guild_id)),
    });
    if (!serverLayout) return fail(res, 400, 'That server layout is not valid.');
    await run('UPDATE users SET server_layout = $1 WHERE id = $2', [
      JSON.stringify(serverLayout),
      req.user.id,
    ]);
    res.json({ serverLayout });
  });

  router.patch('/me', requireAuth, async (req, res) => {
    const status = String(req.body?.status ?? '');
    if (String(req.body?.displayName ?? '').trim() !== '') {
      const checked = cleanDisplayName(req.body.displayName);
      if (!checked.ok) return fail(res, 400, checked.error);
      await run('UPDATE users SET display_name = $1 WHERE id = $2', [checked.value, req.user.id]);
    }
    if (['online', 'idle', 'dnd', 'invisible'].includes(status)) {
      await run('UPDATE users SET status = $1 WHERE id = $2', [status, req.user.id]);
    }
    const accent = String(req.body?.accent ?? '');
    if (AVATAR_COLORS.includes(accent)) {
      await run('UPDATE users SET accent = $1 WHERE id = $2', [accent, req.user.id]);
    }
    if (typeof req.body?.bio === 'string') {
      await run('UPDATE users SET bio = $1 WHERE id = $2', [clean(req.body.bio, 190) || null, req.user.id]);
    }
    if ('customStatusText' in (req.body ?? {}) || 'customStatusEmoji' in (req.body ?? {})) {
      const beforeStatus = await one(
        'SELECT custom_status_text, custom_status_emoji FROM users WHERE id = $1',
        [req.user.id],
      );
      const cleanStatus = cleanCustomStatus(
        'customStatusText' in req.body ? req.body.customStatusText : beforeStatus?.custom_status_text,
        'customStatusEmoji' in req.body ? req.body.customStatusEmoji : beforeStatus?.custom_status_emoji,
      );
      await run(
        'UPDATE users SET custom_status_text = $1, custom_status_emoji = $2 WHERE id = $3',
        [cleanStatus.text || null, cleanStatus.emoji || null, req.user.id],
      );
    }
    for (const [field, column] of [
      ['avatarMediaId', 'avatar_media_id'],
      ['bannerMediaId', 'banner_media_id'],
      ['backgroundMediaId', 'background_media_id'],
    ]) {
      if (!req.body || !(field in req.body)) continue;
      const value = req.body[field];
      const before = await one(`SELECT ${column} AS id FROM users WHERE id = $1`, [req.user.id]);
      if (value === null || value === '') {
        await run(`UPDATE users SET ${column} = NULL WHERE id = $1`, [req.user.id]);
      } else {
        if (typeof value !== 'string' || !UUID.test(value)) {
          return fail(res, 400, 'That image is not valid.');
        }
        if (!(await ownsMedia(value, req.user.id))) return fail(res, 400, 'That image is not yours.');
        // The kind keeps an emoji or a chat picture out of a face or banner:
        // those uploads read only for members of a server, so the face would
        // break for everyone else.
        const wanted =
          field === 'avatarMediaId' ? 'avatar' : field === 'bannerMediaId' ? 'banner' : 'background';
        const image = await one('SELECT kind FROM media WHERE id = $1 AND owner_id = $2', [
          value,
          req.user.id,
        ]);
        if (image?.kind !== wanted) return fail(res, 400, 'That picture is not for this spot.');
        await run(`UPDATE users SET ${column} = $1 WHERE id = $2`, [value, req.user.id]);
      }

      // A replaced or removed background leaves the account. Delete both the
      // row and the stored object now; if the bucket refuses, the daily prune
      // still sees the row because nothing points at it any more.
      if (field === 'backgroundMediaId' && before?.id && before.id !== value) {
        const old = await one(
          "SELECT id, url FROM media WHERE id = $1 AND owner_id = $2 AND kind = 'background'",
          [before.id, req.user.id],
        );
        if (old) {
          try {
            await forgetMediaObject(old);
            await run('DELETE FROM media WHERE id = $1', [old.id]);
          } catch {
            // The prune gets it next run; the account already points away.
          }
        }
      }
    }
    const row = await one('SELECT * FROM users WHERE id = $1', [req.user.id]);
    const user = publicUser(row);
    await sendToPeers(req.user.id, { type: 'user:update', user });
    sendToUser(req.user.id, { type: 'user:update', user });
    res.json({ user });
  });

  // The numbers come from the tables, not from the in-memory limiter, so a
  // restart does not reset them.
  router.get('/limits', requireAuth, async (req, res) => {
    const at = Date.now();
    const [reportRow, contactRow, mediaRow, messageRow] = await Promise.all([
      one('SELECT COUNT(*)::int AS n FROM reports WHERE reporter_id = $1 AND created_at > $2', [
        req.user.id,
        at - 60 * 60_000,
      ]),
      one('SELECT COUNT(*)::int AS n FROM contact_messages WHERE user_id = $1 AND created_at > $2', [
        req.user.id,
        at - 24 * 60 * 60_000,
      ]),
      one('SELECT COUNT(*)::int AS n FROM media WHERE owner_id = $1 AND created_at > $2', [
        req.user.id,
        at - 60 * 60_000,
      ]),
      one('SELECT COUNT(*)::int AS n FROM messages WHERE author_id = $1 AND created_at > $2', [
        req.user.id,
        at - 60_000,
      ]),
    ]);

    const window = (id, label, used, limit, period) => ({
      id,
      label,
      used: Math.min(Math.max(Number(used ?? 0), 0), limit),
      limit,
      period,
    });

    res.json({
      windows: [
        // The message guard is 12 in ten seconds, which is 72 a minute.
        window('messages', 'Messages sent', messageRow?.n, 72, 'minute'),
        window('reports', 'Reports sent', reportRow?.n, 5, 'hour'),
        window('media', 'Pictures and files uploaded', mediaRow?.n, 20, 'hour'),
        window('contact', 'Messages to the operator', contactRow?.n, 3, 'day'),
      ],
    });
  });
}
