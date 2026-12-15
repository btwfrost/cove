import crypto from 'node:crypto';
import { all, one, run, tx } from '../db.mjs';
import { cleanGuildName } from '../names.mjs';
import { publicUser, publicUserFromSession } from '../public.mjs';

/**
 * Hangouts: a small group conversation with friends. Voice uses the same call
 * room engine, with the room id `hangout:<id>`.
 */
export function addHangoutRoutes(router, deps) {
  const { requireAuth, fail, rateLimit, now, sendToUser, UUID } = deps;

  async function memberOf(hangoutId, userId) {
    return one('SELECT 1 AS ok FROM hangout_members WHERE hangout_id = $1 AND user_id = $2', [
      hangoutId,
      userId,
    ]);
  }

  /** True when this person has blocked, or been blocked by, another member. */
  async function blockedWithAny(hangoutId, userId) {
    const row = await one(
      `SELECT 1 AS ok
         FROM hangout_members hm
         JOIN blocks b
           ON (b.blocker_id = $2 AND b.blocked_id = hm.user_id)
           OR (b.blocker_id = hm.user_id AND b.blocked_id = $2)
        WHERE hm.hangout_id = $1 AND hm.user_id <> $2
        LIMIT 1`,
      [hangoutId, userId],
    );
    return Boolean(row);
  }

  async function membersFor(ids) {
    if (!ids.length) return new Map();
    const rows = await all(
      `SELECT hm.hangout_id, u.* FROM users u JOIN hangout_members hm ON hm.user_id = u.id
        WHERE hm.hangout_id = ANY($1::text[])
        ORDER BY hm.joined_at, u.display_name`,
      [ids],
    );
    const map = new Map(ids.map((id) => [id, []]));
    for (const row of rows) map.get(row.hangout_id)?.push(publicUser(row));
    return map;
  }

  router.get('/hangouts', requireAuth, async (req, res) => {
    const rows = await all(
      `SELECT h.id, h.name, h.owner_id, h.created_at
         FROM hangouts h
         JOIN hangout_members hm ON hm.hangout_id = h.id
        WHERE hm.user_id = $1
        ORDER BY h.created_at DESC
        LIMIT 50`,
      [req.user.id],
    );
    const ids = rows.map((row) => row.id);
    const members = await membersFor(ids);
    res.json({
      hangouts: rows.map((row) => ({
        id: row.id,
        name: row.name,
        ownerId: row.owner_id,
        createdAt: row.created_at,
        members: members.get(row.id) ?? [],
      })),
    });
  });

  router.post('/hangouts', requireAuth, async (req, res) => {
    if (!rateLimit(`hangout-create:${req.user.id}`, 5, 60_000)) {
      return fail(res, 429, 'Too many hangouts. Wait a minute.');
    }
    const checked = cleanGuildName(String(req.body?.name ?? ''));
    if (!checked.ok) return fail(res, 400, checked.error);
    const wanted = Array.isArray(req.body?.memberIds)
      ? [...new Set(req.body.memberIds.map(String))]
      : [];
    if (wanted.includes(req.user.id)) {
      return fail(res, 400, 'You are already in your hangout.');
    }
    if (!wanted.length || wanted.length > 9) {
      return fail(res, 400, 'Pick 1 to 9 friends.');
    }
    // Nobody may be added to a hangout with a person who blocked them.
    const everyone = [req.user.id, ...wanted];
    const pairBlocked = await one(
      `SELECT 1 AS ok FROM blocks
        WHERE blocker_id = ANY($1::text[]) AND blocked_id = ANY($1::text[])
        LIMIT 1`,
      [everyone],
    );
    if (pairBlocked) return fail(res, 400, 'One of those people cannot join this hangout.');
    for (const id of wanted) {
      if (!UUID.test(id)) return fail(res, 400, 'One of those people is not valid.');
      if (!(await memberOfPlaceholder(id))) return fail(res, 400, 'One of those people is not a member of Cove.');
      const friend = await one(
        `SELECT 1 AS ok FROM friendships
          WHERE status = 'accepted'
            AND ((requester_id = $1 AND addressee_id = $2)
              OR (requester_id = $2 AND addressee_id = $1))`,
        [req.user.id, id],
      );
      if (!friend) return fail(res, 400, 'You can only add friends to a hangout.');
      const blocked = await one(
        `SELECT 1 AS ok FROM blocks
          WHERE (blocker_id = $1 AND blocked_id = $2)
             OR (blocker_id = $2 AND blocked_id = $1)`,
        [req.user.id, id],
      );
      if (blocked) return fail(res, 400, 'One of those people cannot join this hangout.');
    }

    async function memberOfPlaceholder(id) {
      return one('SELECT 1 AS ok FROM users WHERE id = $1', [id]);
    }

    const id = crypto.randomUUID();
    const createdAt = now();
    await tx(async (client) => {
      await client.query(
        'INSERT INTO hangouts (id, name, owner_id, created_at) VALUES ($1, $2, $3, $4)',
        [id, checked.value, req.user.id, createdAt],
      );
      for (const userId of [req.user.id, ...wanted]) {
        await client.query(
          'INSERT INTO hangout_members (hangout_id, user_id, joined_at) VALUES ($1, $2, $3)',
          [id, userId, createdAt],
        );
      }
    });
    const members = await membersFor([id]);
    res.status(201).json({
      hangout: {
        id,
        name: checked.value,
        ownerId: req.user.id,
        createdAt,
        members: members.get(id) ?? [],
      },
    });
  });

  router.get('/hangouts/:id/messages', requireAuth, async (req, res) => {
    if (!(await memberOf(req.params.id, req.user.id)) || (await blockedWithAny(req.params.id, req.user.id))) {
      return fail(res, 404, 'That hangout is not open.');
    }
    const rows = await all(
      `SELECT m.id AS message_id, m.hangout_id, m.content, m.created_at, u.*
         FROM hangout_messages m
         JOIN users u ON u.id = m.author_id
        WHERE m.hangout_id = $1
        ORDER BY m.created_at DESC
        LIMIT 100`,
      [req.params.id],
    );
    res.json({
      messages: rows.reverse().map((row) => ({
        id: row.message_id,
        hangoutId: row.hangout_id,
        author: publicUser(row),
        content: row.content,
        createdAt: row.created_at,
      })),
    });
  });

  router.post('/hangouts/:id/messages', requireAuth, async (req, res) => {
    const hangoutId = req.params.id;
    if (!(await memberOf(hangoutId, req.user.id)) || (await blockedWithAny(hangoutId, req.user.id))) {
      return fail(res, 404, 'That hangout is not open.');
    }
    if (!rateLimit(`hangout-send:${req.user.id}:${hangoutId}`, 30, 10_000)) {
      return fail(res, 429, 'Slow down a little.');
    }
    const content = String(req.body?.content ?? '').trim().slice(0, 4000);
    if (!content) return fail(res, 400, 'Write a message first.');
    const id = crypto.randomUUID();
    const createdAt = now();
    await run(
      `INSERT INTO hangout_messages (id, hangout_id, author_id, content, created_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [id, hangoutId, req.user.id, content, createdAt],
    );
    const message = {
      id,
      hangoutId,
      author: publicUserFromSession(req.user),
      content,
      createdAt,
    };
    // A blocked person must not receive this message, even through an old
    // hangout that was made before the block.
    const people = await all(
      `SELECT hm.user_id FROM hangout_members hm
        WHERE hm.hangout_id = $1
          AND (hm.user_id = $2 OR NOT EXISTS (
            SELECT 1 FROM blocks b
             WHERE (b.blocker_id = $2 AND b.blocked_id = hm.user_id)
                OR (b.blocker_id = hm.user_id AND b.blocked_id = $2)
          ))`,
      [hangoutId, req.user.id],
    );
    for (const person of people) {
      sendToUser(person.user_id, { type: 'hangout:message', hangoutId, message });
    }
    res.status(201).json({ message });
  });
}
