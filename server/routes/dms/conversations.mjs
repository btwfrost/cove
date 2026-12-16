import { one } from '../../db.mjs';
import { sendToUser } from '../../hub.mjs';
import { areFriends, isBlockedEither } from '../../friends.mjs';
import { dmList, dmPayload, openDm } from '../../dm.mjs';
import { publicUserFromSession } from '../../public.mjs';
import { roomSnapshotAll } from '../../rooms.mjs';

/** Opening a direct message and listing conversations. */
export function registerConversations(router, ctx) {
  const { requireAuth, fail } = ctx;

  router.post('/dms', requireAuth, async (req, res) => {
    const peerId = String(req.body?.userId ?? '');
    if (!peerId) return fail(res, 400, 'Pick someone.');
    if (peerId === req.user.id) return fail(res, 400, 'You cannot message yourself.');
    const peer = await one('SELECT * FROM users WHERE id = $1', [peerId]);
    if (!peer) return fail(res, 404, 'No such person.');
    if (await isBlockedEither(req.user.id, peerId))
      return fail(res, 403, 'You cannot message this person.');
    if (!(await areFriends(req.user.id, peerId)))
      return fail(res, 403, 'You can only message friends.');

    const dm = await openDm(req.user.id, peerId);
    const mine = await dmPayload(dm, req.user.id);
    const theirs = await dmPayload(dm, peerId);
    sendToUser(peerId, {
      type: 'dm:create',
      dmId: dm.id,
      dm: theirs.dm,
      unread: theirs.unread,
      peer: publicUserFromSession(req.user),
    });
    res.status(201).json(mine);
  });

  router.get('/dms', requireAuth, async (req, res) => {
    const list = await dmList(req.user.id);
    // Active group calls live in the voice rooms. Send a snapshot with the DM
    // list so a reload, reconnect, or late open still shows the Join card and
    // the open-call state even when the tab missed socket events.
    const counts = new Map();
    for (const entry of await roomSnapshotAll()) {
      if (!String(entry.channelId).startsWith('dm:')) continue;
      counts.set(entry.channelId, (counts.get(entry.channelId) ?? 0) + 1);
    }
    res.json({
      dms: list.map((entry) =>
        entry.dm.isGroup
          ? {
              ...entry,
              activeCall: { count: counts.get(`dm:${entry.dm.id}`) ?? 0 },
            }
          : entry,
      ),
    });
  });
}
