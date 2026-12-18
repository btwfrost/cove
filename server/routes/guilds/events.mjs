import crypto from 'node:crypto';
import { all, one, run } from '../../db.mjs';
import { guildAccess, permissionsFor, viewableChannelIds } from '../../perms.mjs';
import { broadcastGuild } from '../../hub.mjs';
import { adminNeedsTwoFactor } from './shared.mjs';
import { MAX_EVENTS, eventView, parseEventInput } from '../../events.mjs';

const EVENT_SELECT = `
  SELECT e.*, c.name AS channel_name, u.display_name AS creator_name
    FROM guild_events e
    LEFT JOIN channels c ON c.id = e.channel_id
    LEFT JOIN users u ON u.id = e.created_by`;

/** Scheduled server events and interested/going RSVPs. */
export function addGuildEventRoutes(router, deps) {
  const { requireAuth, fail, rateLimit, now, membership, auditLog } = deps;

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

  async function channelBelongs(guildId, channelId) {
    if (!channelId) return true;
    const row = await one('SELECT id FROM channels WHERE id = $1 AND guild_id = $2', [
      channelId,
      guildId,
    ]);
    return Boolean(row);
  }

  async function decorate(guildId, userId, rows) {
    if (!rows.length) return [];
    const [channelRows, permissions] = await Promise.all([
      all('SELECT id FROM channels WHERE guild_id = $1', [guildId]),
      permissionsFor(guildId, userId),
    ]);
    const visible = await viewableChannelIds(
      channelRows.map((channel) => channel.id),
      guildId,
      userId,
      permissions,
    );
    const shown = rows.filter((row) => !row.channel_id || visible.has(row.channel_id));
    if (!shown.length) return [];
    const votes = await all(
      'SELECT event_id, user_id, status FROM guild_event_rsvps WHERE event_id = ANY($1::text[])',
      [shown.map((row) => row.id)],
    );
    const counts = new Map();
    for (const vote of votes) {
      const entry = counts.get(vote.event_id) ?? { interested: 0, going: 0, mine: null };
      if (vote.status === 'going') entry.going += 1;
      else entry.interested += 1;
      if (vote.user_id === userId) entry.mine = vote.status;
      counts.set(vote.event_id, entry);
    }
    return shown.map((row) => {
      const entry = counts.get(row.id) ?? { interested: 0, going: 0, mine: null };
      return eventView(row, {
        channelName: row.channel_name ?? null,
        creatorName: row.creator_name ?? null,
        interestedCount: entry.interested,
        goingCount: entry.going,
        myRsvp: entry.mine,
        now: now(),
      });
    });
  }

  async function listEvents(guildId, userId) {
    const rows = await all(
      `${EVENT_SELECT}
        WHERE e.guild_id = $1 AND e.ends_at >= $2
        ORDER BY e.starts_at ASC
        LIMIT $3`,
      [guildId, now(), MAX_EVENTS],
    );
    return decorate(guildId, userId, rows);
  }

  async function singleEvent(guildId, userId, eventId) {
    const row = await one(`${EVENT_SELECT} WHERE e.id = $1 AND e.guild_id = $2`, [
      eventId,
      guildId,
    ]);
    if (!row) return null;
    const [event] = await decorate(guildId, userId, [row]);
    return event ?? null;
  }

  router.get('/guilds/:guildId/events', requireAuth, async (req, res) => {
    const mine = await membership(req.params.guildId, req.user.id);
    if (!mine) return fail(res, 404, 'Server not found.');
    res.json({ events: await listEvents(req.params.guildId, req.user.id) });
  });

  router.post('/guilds/:guildId/events', requireAuth, async (req, res) => {
    if (!rateLimit(`event:${req.user.id}`, 30, 60_000)) {
      return fail(res, 429, 'Too many event changes. Try again later.');
    }
    const access = await manager(req.params.guildId, req.user, res);
    if (!access) return;
    const parsed = parseEventInput(req.body, { now: now() });
    if (!parsed.ok) return fail(res, 400, parsed.error);
    if (!(await channelBelongs(req.params.guildId, parsed.value.channelId))) {
      return fail(res, 400, 'Pick a channel in this server, or give a place.');
    }
    const count = await one(
      'SELECT count(*)::int AS n FROM guild_events WHERE guild_id = $1 AND ends_at >= $2',
      [req.params.guildId, now()],
    );
    if ((count?.n ?? 0) >= MAX_EVENTS) {
      return fail(res, 400, `A server can hold up to ${MAX_EVENTS} upcoming events.`);
    }
    const id = crypto.randomUUID();
    const stamp = now();
    await run(
      `INSERT INTO guild_events
         (id, guild_id, channel_id, created_by, title, description, location, starts_at, ends_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)`,
      [
        id,
        req.params.guildId,
        parsed.value.channelId,
        req.user.id,
        parsed.value.title,
        parsed.value.description,
        parsed.value.location,
        parsed.value.startsAt,
        parsed.value.endsAt,
        stamp,
      ],
    );
    await auditLog(req.params.guildId, req.user.id, 'event_create', id, parsed.value.title);
    await broadcastGuild(req.params.guildId, {
      type: 'guild:events',
      guildId: req.params.guildId,
    });
    const event = await singleEvent(req.params.guildId, req.user.id, id);
    res.status(201).json({ event });
  });

  router.patch('/guilds/:guildId/events/:eventId', requireAuth, async (req, res) => {
    const access = await manager(req.params.guildId, req.user, res);
    if (!access) return;
    const existing = await one(
      'SELECT * FROM guild_events WHERE id = $1 AND guild_id = $2',
      [req.params.eventId, req.params.guildId],
    );
    if (!existing) return fail(res, 404, 'Event not found.');
    const parsed = parseEventInput(req.body, { existing, now: now() });
    if (!parsed.ok) return fail(res, 400, parsed.error);
    if (!(await channelBelongs(req.params.guildId, parsed.value.channelId))) {
      return fail(res, 400, 'Pick a channel in this server, or give a place.');
    }
    await run(
      `UPDATE guild_events
          SET title = $1, description = $2, location = $3, channel_id = $4,
              starts_at = $5, ends_at = $6, updated_at = $7
        WHERE id = $8 AND guild_id = $9`,
      [
        parsed.value.title,
        parsed.value.description,
        parsed.value.location,
        parsed.value.channelId,
        parsed.value.startsAt,
        parsed.value.endsAt,
        now(),
        existing.id,
        req.params.guildId,
      ],
    );
    await auditLog(
      req.params.guildId,
      req.user.id,
      'event_update',
      existing.id,
      parsed.value.title,
    );
    await broadcastGuild(req.params.guildId, {
      type: 'guild:events',
      guildId: req.params.guildId,
    });
    const event = await singleEvent(req.params.guildId, req.user.id, existing.id);
    res.json({ event });
  });

  router.delete('/guilds/:guildId/events/:eventId', requireAuth, async (req, res) => {
    const access = await manager(req.params.guildId, req.user, res);
    if (!access) return;
    const existing = await one(
      'SELECT id, title FROM guild_events WHERE id = $1 AND guild_id = $2',
      [req.params.eventId, req.params.guildId],
    );
    if (!existing) return fail(res, 404, 'Event not found.');
    await run('DELETE FROM guild_events WHERE id = $1 AND guild_id = $2', [
      existing.id,
      req.params.guildId,
    ]);
    await auditLog(req.params.guildId, req.user.id, 'event_delete', existing.id, existing.title);
    await broadcastGuild(req.params.guildId, {
      type: 'guild:events',
      guildId: req.params.guildId,
    });
    res.json({ ok: true });
  });

  router.put('/guilds/:guildId/events/:eventId/rsvp', requireAuth, async (req, res) => {
    if (!rateLimit(`event-rsvp:${req.user.id}`, 60, 60_000)) {
      return fail(res, 429, 'Slow down a moment.');
    }
    const mine = await membership(req.params.guildId, req.user.id);
    if (!mine) return fail(res, 404, 'Server not found.');
    const status = String(req.body?.status ?? '');
    if (status !== 'interested' && status !== 'going') {
      return fail(res, 400, 'Pick interested or going.');
    }
    const existing = await one(
      'SELECT id, ends_at FROM guild_events WHERE id = $1 AND guild_id = $2',
      [req.params.eventId, req.params.guildId],
    );
    if (!existing) return fail(res, 404, 'Event not found.');
    if (Number(existing.ends_at) <= now()) return fail(res, 400, 'That event has ended.');
    const visible = await singleEvent(req.params.guildId, req.user.id, existing.id);
    if (!visible) return fail(res, 404, 'Event not found.');
    await run(
      `INSERT INTO guild_event_rsvps (event_id, user_id, status, created_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (event_id, user_id) DO UPDATE SET status = EXCLUDED.status`,
      [existing.id, req.user.id, status, now()],
    );
    await broadcastGuild(req.params.guildId, {
      type: 'guild:events',
      guildId: req.params.guildId,
    });
    const event = await singleEvent(req.params.guildId, req.user.id, existing.id);
    res.json({ event });
  });

  router.delete('/guilds/:guildId/events/:eventId/rsvp', requireAuth, async (req, res) => {
    const mine = await membership(req.params.guildId, req.user.id);
    if (!mine) return fail(res, 404, 'Server not found.');
    const existing = await one(
      'SELECT id FROM guild_events WHERE id = $1 AND guild_id = $2',
      [req.params.eventId, req.params.guildId],
    );
    if (!existing) return fail(res, 404, 'Event not found.');
    const visible = await singleEvent(req.params.guildId, req.user.id, existing.id);
    if (!visible) return fail(res, 404, 'Event not found.');
    await run('DELETE FROM guild_event_rsvps WHERE event_id = $1 AND user_id = $2', [
      existing.id,
      req.user.id,
    ]);
    await broadcastGuild(req.params.guildId, {
      type: 'guild:events',
      guildId: req.params.guildId,
    });
    const event = await singleEvent(req.params.guildId, req.user.id, existing.id);
    res.json({ event });
  });
}
