// Voice admission must count every machine while one join holds the room lock.
// A cached or missing peer answer cannot safely decide the last seat.
import { pool } from '../db.mjs';
import { MAX_PARTICIPANTS, MAX_STAGE_PARTICIPANTS } from '../rooms.mjs';
import { BITS, baseBits } from '../perms.mjs';
import { suspensionActive } from '../suspension.mjs';

const peers = String(process.env.COVE_PEERS ?? '')
  .split(',')
  .map((peer) => peer.trim().replace(/\/+$/, ''))
  .filter(Boolean);
const secret = String(process.env.COVE_BUS_SECRET ?? '').trim();

/** Fresh target-room seats and this account's old remote rooms, or null if any machine is unknown. */
async function freshPeerMembers(roomId, userId) {
  if (!peers.length) return { target: [], oldSeats: [] };
  if (secret.length < 16 || peers.some((peer) => !/^https?:\/\/[^\s]+$/.test(peer))) return null;
  const answers = await Promise.all(
    peers.map(async (peer) => {
      try {
        const response = await fetch(`${peer}/internal/voice`, {
          headers: { 'x-cove-bus': secret },
          // Cold cross-region calls can exceed 1.5 s. A join waits for a real
          // answer rather than treating a slow machine as empty.
          signal: AbortSignal.timeout(4_000),
        });
        if (!response.ok) return null;
        const body = await response.json();
        if (!Array.isArray(body?.members)) return null;
        if (body.members.some((entry) =>
          !entry || typeof entry.channelId !== 'string' || typeof entry.userId !== 'string')) {
          return null;
        }
        return body.members;
      } catch {
        return null;
      }
    }),
  );
  if (answers.some((answer) => answer === null)) return null;
  const entries = answers.flat();
  const oldByRoom = new Map();
  for (const entry of entries) {
    if (entry.userId !== userId || entry.channelId === roomId) continue;
    const stamp = Number(entry.joinedAt ?? 0);
    const previous = oldByRoom.get(entry.channelId) ?? 0;
    oldByRoom.set(entry.channelId, Math.max(previous, Number.isFinite(stamp) && stamp > 0 ? stamp : 0));
  }
  return {
    target: entries.filter((entry) => entry.channelId === roomId).map((entry) => entry.userId),
    oldSeats: [...oldByRoom].map(([oldRoomId, maxJoinedAt]) => ({ roomId: oldRoomId, maxJoinedAt })),
  };
}

/** Read permissions from the database, not the per-machine caches. */
async function freshRoomAccess(client, roomId, userId) {
  // This conflicts with suspension updates and new bans or timeouts that
  // reference this user. It also prevents an account deletion during admission.
  const users = await client.query(
    'SELECT suspended_at, suspended_until FROM users WHERE id = $1 FOR UPDATE',
    [userId],
  );
  if (!users.rows[0] || suspensionActive(users.rows[0])) return null;

  if (roomId.startsWith('dm:')) {
    const id = roomId.slice(3);
    const result = await client.query(
      `SELECT d.* FROM dms d
        WHERE d.id = $1 AND (d.user_a = $2 OR d.user_b = $2 OR EXISTS
          (SELECT 1 FROM dm_members m WHERE m.dm_id = d.id AND m.user_id = $2))
        FOR SHARE OF d`,
      [id, userId],
    );
    const dm = result.rows[0];
    if (!dm) return null;
    if (!dm.is_group && dm.request_state !== 'accepted') return null;
    const memberRows = await client.query(
      'SELECT user_id FROM dm_members WHERE dm_id = $1 ORDER BY joined_at, user_id FOR SHARE',
      [id],
    );
    const memberIds = memberRows.rows.length
      ? memberRows.rows.map((row) => row.user_id)
      : [dm.user_a, dm.user_b].filter(Boolean);
    if (!dm.is_group) {
      const other = dm.user_a === userId ? dm.user_b : dm.user_a;
      if (other) {
        const blocked = await client.query(
          `SELECT 1 FROM blocks WHERE (blocker_id = $1 AND blocked_id = $2)
             OR (blocker_id = $2 AND blocked_id = $1) LIMIT 1`,
          [userId, other],
        );
        if (blocked.rowCount) return null;
      }
    }
    return { dm, memberIds, cap: dm.is_group ? Math.min(10, Math.max(2, memberIds.length)) : 2 };
  }

  if (roomId.startsWith('hangout:')) {
    const id = roomId.slice(8);
    const found = await client.query(
      'SELECT 1 FROM hangout_members WHERE hangout_id = $1 AND user_id = $2 FOR SHARE',
      [id, userId],
    );
    if (!found.rowCount) return null;
    const blocked = await client.query(
      `SELECT 1 FROM hangout_members hm JOIN blocks b
         ON (b.blocker_id = $2 AND b.blocked_id = hm.user_id)
         OR (b.blocker_id = hm.user_id AND b.blocked_id = $2)
        WHERE hm.hangout_id = $1 AND hm.user_id <> $2 LIMIT 1`,
      [id, userId],
    );
    return blocked.rowCount ? null : { cap: MAX_PARTICIPANTS };
  }

  const result = await client.query(
    `SELECT c.guild_id, c.type, m.role FROM channels c
       JOIN guild_members m ON m.guild_id = c.guild_id AND m.user_id = $2
      WHERE c.id = $1 AND c.type IN ('voice', 'stage') FOR UPDATE OF c FOR SHARE OF m`,
    [roomId, userId],
  );
  const member = result.rows[0];
  if (!member) return null;
  const stage = member.type === 'stage';
  const cap = stage ? MAX_STAGE_PARTICIPANTS : MAX_PARTICIPANTS;
  const timed = await client.query(
    'SELECT until FROM guild_timeouts WHERE guild_id = $1 AND user_id = $2 FOR SHARE',
    [member.guild_id, userId],
  );
  if (Number(timed.rows[0]?.until ?? 0) > Date.now()) return { timeout: true };
  if (member.role === 'owner' || member.role === 'admin') return { cap, stage };

  // Lock assigned roles and all current overrides. The channel's update lock
  // also blocks new override rows until this admission commits.
  await client.query(
    `SELECT mr.role_id FROM guild_member_roles mr
      WHERE mr.guild_id = $1 AND mr.user_id = $2 FOR SHARE`,
    [member.guild_id, userId],
  );
  const base = await client.query(
    'SELECT allow, deny FROM channel_overrides WHERE channel_id = $1 AND role_id = $2 FOR SHARE',
    [roomId, member.role],
  );
  const roles = await client.query(
    `SELECT o.allow, o.deny FROM guild_member_roles mr
       JOIN guild_roles r ON r.id = mr.role_id AND r.guild_id = mr.guild_id
       JOIN channel_overrides o ON o.channel_id = $3 AND o.role_id = mr.role_id
      WHERE mr.guild_id = $1 AND mr.user_id = $2
      ORDER BY r.position ASC, r.created_at ASC FOR SHARE OF r, o`,
    [member.guild_id, userId, roomId],
  );
  let bits = baseBits(member.role);
  if (base.rows[0]) bits = (bits | base.rows[0].allow) & ~base.rows[0].deny;
  for (const row of roles.rows) bits = (bits | row.allow) & ~row.deny;
  return (bits & BITS.viewChannel) ? { cap, stage } : null;
}

/**
 * Serialize joins of the same room across machines. install runs synchronously
 * before COMMIT, so the next lock holder can see the seat in /internal/voice.
 * It receives the people already in the room, so stage roles are picked under
 * the same lock. rollback removes that seat if COMMIT fails.
 */
export async function admitVoice(roomId, userId, { localMembers, install, rollback, isConnected }) {
  if (!roomId || roomId.length > 200) return { error: 'access' };
  const client = await pool.connect();
  let installed = false;
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SET LOCAL statement_timeout = '8s'");
    await client.query("SET LOCAL idle_in_transaction_session_timeout = '10s'");
    // One account cannot install seats on two machines at once. Always take
    // the user lock first, then the room lock, so joins cannot deadlock.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('cove:voice-user:' || $1, 0))", [userId]);
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('cove:voice:' || $1, 0))", [roomId]);
    const remote = await freshPeerMembers(roomId, userId);
    if (remote === null) {
      await client.query('ROLLBACK');
      return { error: 'peer' };
    }
    // These reads happen after the peer wait and cannot use stale permissions.
    const access = await freshRoomAccess(client, roomId, userId);
    if (!access || access.timeout || !isConnected()) {
      await client.query('ROLLBACK');
      return { error: access?.timeout ? 'timeout' : 'access' };
    }
    const members = [...new Set([...localMembers(), ...remote.target])];
    const existing = members.filter((id) => id !== userId).length;
    if (existing >= access.cap) {
      await client.query('ROLLBACK');
      return { error: 'full', access };
    }
    install({ others: [...new Set(members)].filter((id) => id !== userId) });
    installed = true;
    await client.query('COMMIT');
    return {
      members: [...new Set([...members, userId])],
      existing,
      access,
      remoteOldSeats: remote.oldSeats,
    };
  } catch (error) {
    if (installed) rollback();
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
