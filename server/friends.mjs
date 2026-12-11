/** Friendships: who asked whom, and who said yes. */
import { all, one } from './db.mjs';
import { publicUser } from './public.mjs';

export async function friendshipBetween(a, b) {
  return one(
    `SELECT * FROM friendships
      WHERE (requester_id = $1 AND addressee_id = $2)
         OR (requester_id = $2 AND addressee_id = $1)`,
    [a, b],
  );
}

export async function areFriends(a, b) {
  if (a === b) return false;
  const row = await friendshipBetween(a, b);
  return Boolean(row && row.status === 'accepted');
}

export async function relationFor(viewerId, otherId) {
  if (viewerId === otherId) return 'self';
  const row = await friendshipBetween(viewerId, otherId);
  if (!row) return 'none';
  if (row.status === 'accepted') return 'friend';
  return row.requester_id === viewerId ? 'outgoing' : 'incoming';
}

export async function friendIds(userId) {
  const rows = await all(
    `SELECT CASE WHEN requester_id = $1 THEN addressee_id ELSE requester_id END AS id
       FROM friendships
      WHERE status = 'accepted' AND (requester_id = $1 OR addressee_id = $1)`,
    [userId],
  );
  return rows.map((row) => row.id);
}

export async function friendList(userId) {
  const ids = await friendIds(userId);
  if (ids.length === 0) return [];
  const rows = await all(
    'SELECT * FROM users WHERE id = ANY($1::text[]) ORDER BY display_name',
    [ids],
  );
  return rows.map(publicUser);
}

export async function requestsFor(userId) {
  const incoming = await all(
    `SELECT f.created_at AS requested_at, u.*
       FROM friendships f JOIN users u ON u.id = f.requester_id
      WHERE f.addressee_id = $1 AND f.status = 'pending'
      ORDER BY f.created_at DESC`,
    [userId],
  );
  const outgoing = await all(
    `SELECT f.created_at AS requested_at, u.*
       FROM friendships f JOIN users u ON u.id = f.addressee_id
      WHERE f.requester_id = $1 AND f.status = 'pending'
      ORDER BY f.created_at DESC`,
    [userId],
  );
  return {
    incoming: incoming.map((row) => ({ user: publicUser(row), at: row.requested_at })),
    outgoing: outgoing.map((row) => ({ user: publicUser(row), at: row.requested_at })),
  };
}
