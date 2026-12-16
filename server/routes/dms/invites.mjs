import crypto from 'node:crypto';
import { all, one, run, tx } from '../../db.mjs';
import { hasSockets, sendToUser } from '../../hub.mjs';
import { notifyUser } from '../../push.mjs';
import { areFriends, isBlockedEither } from '../../friends.mjs';
import { dmById, dmForUser, dmMemberIds, dmPayload } from '../../dm.mjs';
import { publicUserFromSession } from '../../public.mjs';

/** Group notice choices and group invitations. */
export function registerInvites(router, ctx) {
  const {
    requireAuth,
    fail,
    rateLimit,
    now,
    UUID,
    GROUP_MAX,
    dmNotifyFor,
    inviteView,
    acceptGroupJoin,
    broadcastDmChange,
    lockUsers,
  } = ctx;

  router.get('/dms/:dmId/notify', requireAuth, async (req, res) => {
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm || !dm.is_group) return fail(res, 404, 'Group not found.');
    res.json(await dmNotifyFor(dm.id, req.user.id));
  });

  router.put('/dms/:dmId/notify', requireAuth, async (req, res) => {
    if (!rateLimit(`dm-notify:${req.user.id}`, 60, 60_000))
      return fail(res, 429, 'Slow down a moment.');
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm || !dm.is_group) return fail(res, 404, 'Group not found.');
    const level = String(req.body?.level ?? '');
    if (!['all', 'mentions', 'none'].includes(level))
      return fail(res, 400, 'Pick all notices, mentions only, or muted.');
    const sound = req.body?.sound !== false;
    await run(
      `INSERT INTO dm_notify_prefs (dm_id, user_id, level, sound)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (dm_id, user_id) DO UPDATE SET level = EXCLUDED.level, sound = EXCLUDED.sound`,
      [dm.id, req.user.id, level, sound],
    );
    res.json({ ok: true, level, sound });
  });

  /** Pending group invitations for the signed-in person. */
  router.get('/dm-invites', requireAuth, async (req, res) => {
    const rows = await all(
      `SELECT i.*, d.name AS group_name,
              u.id AS inviter_id, u.username AS inviter_username, u.display_name AS inviter_name,
              u.avatar_color AS inviter_color, u.avatar_media_id AS inviter_avatar
         FROM dm_group_invites i
         JOIN dms d ON d.id = i.dm_id AND d.is_group = TRUE
         JOIN users u ON u.id = i.inviter_id
        WHERE i.invitee_id = $1
        ORDER BY i.created_at DESC LIMIT 30`,
      [req.user.id],
    );
    res.json({ invites: await Promise.all(rows.map(inviteView)) });
  });

  /** A member invites a friend. The friend accepts or declines before joining. */
  router.post('/dms/:dmId/invites', requireAuth, async (req, res) => {
    if (!rateLimit(`dm-invite:${req.user.id}`, 30, 60_000))
      return fail(res, 429, 'Slow down a moment.');
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm) return fail(res, 404, 'Conversation not found.');
    if (!dm.is_group) return fail(res, 400, 'Only groups take invitations.');
    const userId = String(req.body?.userId ?? req.body?.userIds?.[0] ?? '').trim();
    if (!UUID.test(userId)) return fail(res, 400, 'Pick someone from your friend list.');
    if (userId === req.user.id) return fail(res, 400, 'You are already in the group.');
    const target = await one('SELECT id FROM users WHERE id = $1', [userId]);
    if (!target) return fail(res, 404, 'No such person.');
    const current = await dmMemberIds(dm.id);
    if (current.includes(userId)) return fail(res, 409, 'They are already in this group.');
    if (current.length >= GROUP_MAX)
      return fail(res, 400, `Group messages hold up to ${GROUP_MAX} people.`);
    if (await isBlockedEither(req.user.id, userId))
      return fail(res, 403, 'You cannot invite someone you blocked.');
    if (!(await areFriends(req.user.id, userId)))
      return fail(res, 403, 'You can only invite friends to a group.');
    for (const memberId of current) {
      if (await isBlockedEither(userId, memberId))
        return fail(res, 403, 'Someone in this group has blocked that person.');
    }
    const id = crypto.randomUUID();
    const at = now();
    await run(
      `INSERT INTO dm_group_invites (id, dm_id, inviter_id, invitee_id, created_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (dm_id, invitee_id) DO UPDATE
         SET id = EXCLUDED.id, inviter_id = EXCLUDED.inviter_id, created_at = EXCLUDED.created_at`,
      [id, dm.id, req.user.id, userId, at],
    );
    const inviter = publicUserFromSession(req.user);
    sendToUser(userId, {
      type: 'dm:invite',
      invite: {
        id,
        dmId: dm.id,
        groupName: dm.name ?? null,
        createdAt: at,
        inviter,
      },
    });
    if (!hasSockets(userId)) {
      void notifyUser(userId, {
        title: inviter.displayName || inviter.username,
        body: dm.name ? `Invited you to ${dm.name}.` : 'Invited you to a group.',
        url: '/dm',
        tag: `dm-invite-${id}`,
      });
    }
    res.status(201).json({
      ok: true,
      inviteId: id,
      invite: { id, dmId: dm.id, groupName: dm.name ?? null, createdAt: at, inviter },
    });
  });

  router.post('/dm-invites/:id/accept', requireAuth, async (req, res) => {
    const invite = await one(
      'SELECT * FROM dm_group_invites WHERE id = $1 AND invitee_id = $2',
      [req.params.id, req.user.id],
    );
    if (!invite) return fail(res, 404, 'That invitation is gone.');
    try {
      await tx(async (client) => {
        await lockUsers(client, [req.user.id, invite.inviter_id]);
        const lockedInvite = await client.query(
          'SELECT * FROM dm_group_invites WHERE id = $1 AND invitee_id = $2 FOR UPDATE',
          [req.params.id, req.user.id],
        );
        if (!lockedInvite.rows[0])
          throw Object.assign(new Error('That invitation is gone.'), { status: 404 });
        await acceptGroupJoin(invite.dm_id, req.user.id, client);
        await client.query(
          'DELETE FROM dm_group_invites WHERE dm_id = $1 AND invitee_id = $2',
          [invite.dm_id, req.user.id],
        );
      });
    } catch (error) {
      if (error?.status) return fail(res, error.status, error.message);
      throw error;
    }
    const updated = await dmById(invite.dm_id);
    if (!updated) return fail(res, 404, 'That group is gone.');
    await broadcastDmChange(updated);
    res.json(await dmPayload(updated, req.user.id));
  });

  router.post('/dm-invites/:id/decline', requireAuth, async (req, res) => {
    const removed = await one(
      'DELETE FROM dm_group_invites WHERE id = $1 AND invitee_id = $2 RETURNING dm_id',
      [req.params.id, req.user.id],
    );
    if (!removed) return fail(res, 404, 'That invitation is gone.');
    res.json({ ok: true });
  });

  router.get('/dms/:dmId/invite-link', requireAuth, async (req, res) => {
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm || !dm.is_group) return fail(res, 404, 'Group not found.');
    const row = await one(
      'SELECT code FROM dm_invite_links WHERE dm_id = $1 AND revoked_at IS NULL',
      [dm.id],
    );
    res.json({ link: row ? { code: row.code, path: `/dm-invite/${row.code}` } : null });
  });

  router.post('/dms/:dmId/invite-link', requireAuth, async (req, res) => {
    if (!rateLimit(`dm-link:${req.user.id}`, 20, 60_000))
      return fail(res, 429, 'Slow down a moment.');
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm || !dm.is_group) return fail(res, 404, 'Group not found.');
    const code = crypto.randomBytes(9).toString('base64url');
    await run(
      `INSERT INTO dm_invite_links (dm_id, code, created_by, created_at, revoked_at)
       VALUES ($1, $2, $3, $4, NULL)
       ON CONFLICT (dm_id) DO UPDATE SET code = EXCLUDED.code, created_by = EXCLUDED.created_by,
         created_at = EXCLUDED.created_at, revoked_at = NULL`,
      [dm.id, code, req.user.id, now()],
    );
    res.status(201).json({ link: { code, path: `/dm-invite/${code}` } });
  });

  router.delete('/dms/:dmId/invite-link', requireAuth, async (req, res) => {
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm || !dm.is_group) return fail(res, 404, 'Group not found.');
    await run('UPDATE dm_invite_links SET revoked_at = $1 WHERE dm_id = $2 AND revoked_at IS NULL', [
      now(),
      dm.id,
    ]);
    res.json({ ok: true });
  });

  router.post('/dm-invite-links/:code/join', requireAuth, async (req, res) => {
    if (!rateLimit(`dm-link-join:${req.user.id}`, 20, 60_000))
      return fail(res, 429, 'Slow down a moment.');
    const code = String(req.params.code ?? '').trim();
    const row = await one(
      `SELECT l.dm_id, l.created_by FROM dm_invite_links l
         JOIN dms d ON d.id = l.dm_id AND d.is_group = TRUE
        WHERE l.code = $1 AND l.revoked_at IS NULL`,
      [code],
    );
    if (!row) return fail(res, 404, 'That invite link is not active.');
    try {
      await tx(async (client) => {
        await lockUsers(client, [req.user.id, row.created_by]);
        await acceptGroupJoin(row.dm_id, req.user.id, client);
      });
    } catch (error) {
      if (error?.status) return fail(res, error.status, error.message);
      throw error;
    }
    const updated = await dmById(row.dm_id);
    if (!updated) return fail(res, 404, 'That group is gone.');
    await broadcastDmChange(updated);
    res.json(await dmPayload(updated, req.user.id));
  });
}
