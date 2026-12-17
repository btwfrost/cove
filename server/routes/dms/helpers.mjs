import { one, tx } from '../../db.mjs';
import { sendToUser } from '../../hub.mjs';
import { forgetRemoteVoice, postEveryPeer } from '../../bus.mjs';
import { leaveRoom, roomMembersAll } from '../../rooms.mjs';
import { plainText } from '../../text.mjs';
import { dmById, dmMemberIds, dmPayload } from '../../dm.mjs';
import { mediaUrl } from '../../public.mjs';

/** Helpers shared by the direct message and friend route groups. */
export function createDmHelpers(deps) {
  const now = deps.now;
  const GROUP_MAX = 10;
  const groupName = (value) => plainText(value, 100) || null;

  /** Sends each member their own view of a renamed or reshaped group. */
  async function broadcastDmChange(dm) {
    for (const memberId of await dmMemberIds(dm.id)) {
      const view = await dmPayload(dm, memberId);
      sendToUser(memberId, { type: 'dm:change', dmId: dm.id, dm: view.dm, unread: view.unread });
    }
  }

  /** Clears named seats on all machines, even when the DM row is gone. */
  async function clearDmVoice(dmId, userIds) {
    const roomId = `dm:${dmId}`;
    const ids = [...new Set(userIds)];
    for (const id of ids) leaveRoom(roomId, id);
    await postEveryPeer('/internal/evict-dm-voice', { roomId, userIds: ids });
    forgetRemoteVoice();
  }

  /** Takes a removed person out of any call the conversation still holds. */
  async function removeFromDmCall(dmId, targetId, remainingIds, gone = false) {
    const roomId = `dm:${dmId}`;
    forgetRemoteVoice();
    const before = await roomMembersAll(roomId);
    const removed = gone ? [targetId, ...remainingIds] : [targetId];
    await clearDmVoice(dmId, removed);
    // A membership change with no active seat is not a call ending.
    if (!before.some((id) => removed.includes(id))) return;
    const audience = [...new Set([targetId, ...remainingIds])];
    for (const userId of removed) {
      if (!before.includes(userId)) continue;
      for (const id of audience) {
        sendToUser(id, { type: 'voice:leave', channelId: roomId, userId });
      }
    }
    // A peer can be briefly unreachable. Do not count a seat we just evicted
    // from its retained last-good snapshot.
    const count = gone ? 0 : (await roomMembersAll(roomId)).filter((id) => !removed.includes(id)).length;
    if (count === 0) {
      for (const id of audience) sendToUser(id, { type: 'dm:call-end', dmId });
    } else {
      for (const id of remainingIds) {
        sendToUser(id, { type: 'dm:call-active', dmId, channelId: roomId, active: true, count });
      }
    }
  }

  /** Locks people in a fixed order, so a block and a group change cannot pass each other. */
  async function lockUsers(client, ids) {
    const unique = [...new Set(ids.filter(Boolean))].sort();
    if (!unique.length) return;
    await client.query(
      'SELECT id FROM users WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE',
      [unique],
    );
  }

  /**
   * Takes one person out of a group inside a caller-owned transaction. The
   * group closes when fewer than two people would remain. Leaving, removing
   * and blocking share this so access, calls and events stay the same.
   */
  async function removeGroupMemberInTx(
    client,
    dmId,
    targetId,
    requireUserId = null,
    ignoreMissing = false,
  ) {
    const locked = await client.query('SELECT * FROM dms WHERE id = $1 FOR UPDATE', [dmId]);
    const row = locked.rows[0];
    if (!row || !row.is_group) {
      if (ignoreMissing) return null;
      throw Object.assign(new Error('Conversation not found.'), { status: 404 });
    }
    const rows = await client.query(
      'SELECT user_id FROM dm_members WHERE dm_id = $1 ORDER BY joined_at, user_id',
      [dmId],
    );
    const ids = rows.rows.map((item) => item.user_id);
    if (requireUserId && !ids.includes(requireUserId)) {
      throw Object.assign(new Error('Conversation not found.'), { status: 404 });
    }
    if (!ids.includes(targetId)) {
      if (ignoreMissing) return null;
      throw Object.assign(new Error('They are not in this group.'), { status: 404 });
    }
    const remaining = ids.filter((id) => id !== targetId);
    await client.query('DELETE FROM dm_members WHERE dm_id = $1 AND user_id = $2', [
      dmId,
      targetId,
    ]);
    await client.query('DELETE FROM dm_reads WHERE dm_id = $1 AND user_id = $2', [
      dmId,
      targetId,
    ]);
    const gone = remaining.length < 2;
    if (gone) await client.query('DELETE FROM dms WHERE id = $1', [dmId]);
    return { remaining, gone };
  }

  /** Sends the socket events for a membership change after it is committed. */
  async function publishGroupRemoval(dmId, targetId, outcome) {
    sendToUser(targetId, { type: 'dm:removed', dmId });
    await removeFromDmCall(dmId, targetId, outcome.remaining, outcome.gone);
    if (outcome.gone) {
      for (const id of outcome.remaining) sendToUser(id, { type: 'dm:removed', dmId });
      return { ...outcome, updated: null };
    }
    const updated = await dmById(dmId);
    if (updated) await broadcastDmChange(updated);
    return { ...outcome, updated };
  }

  async function removeGroupMember(dmId, targetId, requireUserId = null) {
    const outcome = await tx((client) =>
      removeGroupMemberInTx(client, dmId, targetId, requireUserId),
    );
    return publishGroupRemoval(dmId, targetId, outcome);
  }

  /** Notice choice for one person in one conversation. Missing rows mean all. */
  async function dmNotifyFor(dmId, userId) {
    const row = await one(
      'SELECT level, sound FROM dm_notify_prefs WHERE dm_id = $1 AND user_id = $2',
      [dmId, userId],
    );
    return {
      level: row?.level ?? 'all',
      sound: row ? Boolean(row.sound) : true,
    };
  }

  async function inviteView(row) {
    return {
      id: row.id,
      dmId: row.dm_id,
      groupName: row.group_name ?? null,
      createdAt: row.created_at,
      inviter: row.inviter_id
        ? {
            id: row.inviter_id,
            username: row.inviter_username,
            displayName: row.inviter_name,
            avatarColor: row.inviter_color,
            avatarUrl: mediaUrl(row.inviter_avatar),
          }
        : null,
    };
  }

  /** Adds the invitee under the same locks and limits as any other join. */
  async function acceptGroupJoin(dmId, userId, client) {
    const locked = await client.query('SELECT * FROM dms WHERE id = $1 FOR UPDATE', [dmId]);
    const row = locked.rows[0];
    if (!row || !row.is_group)
      throw Object.assign(new Error('That group is gone.'), { status: 404 });
    const memberRows = await client.query(
      'SELECT user_id FROM dm_members WHERE dm_id = $1 ORDER BY joined_at, user_id',
      [dmId],
    );
    const ids = memberRows.rows.map((item) => item.user_id);
    // Joining by an invite link (or accepting an invite after already joining)
    // clears any pending invitation rows for this person.
    await client.query('DELETE FROM dm_group_invites WHERE dm_id = $1 AND invitee_id = $2', [
      dmId,
      userId,
    ]);
    if (ids.includes(userId)) return { added: false };
    if (ids.length >= GROUP_MAX)
      throw Object.assign(new Error('That group is full.'), { status: 409 });
    if (ids.length) {
      const blocked = await client.query(
        `SELECT 1 AS ok FROM blocks
          WHERE (blocker_id = $1 AND blocked_id = ANY($2::text[]))
             OR (blocked_id = $1 AND blocker_id = ANY($2::text[]))
          LIMIT 1`,
        [userId, ids],
      );
      if (blocked.rows.length)
        throw Object.assign(new Error('You cannot join this group.'), { status: 403 });
    }
    const at = now();
    await client.query(
      'INSERT INTO dm_members (dm_id, user_id, joined_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [dmId, userId, at],
    );
    await client.query(
      `INSERT INTO dm_reads (dm_id, user_id, last_read_at) VALUES ($1, $2, $3)
       ON CONFLICT (dm_id, user_id) DO NOTHING`,
      [dmId, userId, at],
    );
    return { added: true };
  }

  async function missedView(row) {
    return {
      id: row.id,
      dmId: row.dm_id,
      createdAt: row.created_at,
      caller: {
        id: row.caller_id,
        username: row.username,
        displayName: row.display_name ?? 'Someone',
        avatarColor: row.avatar_color ?? '#5865f2',
        avatarUrl: mediaUrl(row.avatar_media),
      },
    };
  }

  return {
    GROUP_MAX,
    groupName,
    broadcastDmChange,
    removeFromDmCall,
    clearDmVoice,
    lockUsers,
    removeGroupMemberInTx,
    publishGroupRemoval,
    removeGroupMember,
    dmNotifyFor,
    inviteView,
    acceptGroupJoin,
    missedView,
  };
}
