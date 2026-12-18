// Feature checks for scheduled server events, RSVPs and server banners.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { apiFetch, login } from '../helpers.mjs';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

async function uploadKind(base, cookie, kind, bytes) {
  const response = await fetch(`${base}/api/media?kind=${kind}`, {
    method: 'POST',
    headers: { 'content-type': 'image/png', cookie },
    body: bytes,
  });
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  return { status: response.status, data };
}

export async function runEventAndBannerChecks(ctx) {
  const { base, db, password, hashPassword } = ctx;
  const people = [
    ['feature_events', 'Event Owner', '#5865f2'],
    ['feature_event_member', 'Event Member', '#3ee0bb'],
  ];
  for (const [username, displayName, color] of people) {
    await db.run(
      `INSERT INTO users (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
       VALUES ($1, $2, $3, $4, $5, '1000', 'online', $6)`,
      [crypto.randomUUID(), username, displayName, hashPassword(password), color, Date.now()],
    );
  }
  const owner = await login(base, 'feature_events', password);
  const member = await login(base, 'feature_event_member', password);
  // Load after setup points DATABASE_URL at the throwaway database.
  const { pruneMediaOnce } = await import('../../../../server/mediaPrune.mjs');
  const created = await apiFetch(base, '/api/guilds', {
    method: 'POST',
    cookie: owner,
    body: { name: 'Event Hall', iconColor: '#5865f2' },
  });
  assert.equal(created.status, 201, `create event guild: ${JSON.stringify(created.data)}`);
  const guild = created.data.guild;
  const general = guild.channels.find((channel) => channel.name === 'general');
  assert.ok(general, 'the event server has #general');
  let invite = guild.inviteCode;
  if (!invite) {
    const made = await apiFetch(base, `/api/guilds/${guild.id}/invites`, {
      method: 'POST',
      cookie: owner,
      body: { maxUses: 10 },
    });
    assert.equal(made.status, 201, `invite: ${JSON.stringify(made.data)}`);
    invite = made.data.invite.code;
  }
  const joined = await apiFetch(base, `/api/invites/${invite}`, {
    method: 'POST',
    cookie: member,
  });
  assert.equal(joined.status, 200, `member joins event server: ${JSON.stringify(joined.data)}`);

  /* ----------------------------------------------------------- server events */

  const eventsUrl = `/api/guilds/${guild.id}/events`;
  const empty = await apiFetch(base, eventsUrl, { cookie: member });
  assert.equal(empty.status, 200, `list events: ${JSON.stringify(empty.data)}`);
  assert.deepEqual(empty.data.events, [], 'a new server has no events');

  const startsAt = Date.now() + 48 * 60 * 60_000;
  const endsAt = startsAt + 2 * 60 * 60_000;
  const memberCreate = await apiFetch(base, eventsUrl, {
    method: 'POST',
    cookie: member,
    body: { title: 'Not allowed', startsAt, endsAt, channelId: general.id },
  });
  assert.equal(memberCreate.status, 403, 'plain members cannot create events');

  const noPlace = await apiFetch(base, eventsUrl, {
    method: 'POST',
    cookie: owner,
    body: { title: 'Nowhere', startsAt, endsAt },
  });
  assert.equal(noPlace.status, 400, 'an event needs a channel or a place');
  const badTitle = await apiFetch(base, eventsUrl, {
    method: 'POST',
    cookie: owner,
    body: { title: 'x', startsAt, endsAt, location: 'Room' },
  });
  assert.equal(badTitle.status, 400, 'an event title has a minimum length');
  const badOrder = await apiFetch(base, eventsUrl, {
    method: 'POST',
    cookie: owner,
    body: { title: 'Backwards', startsAt: endsAt, endsAt: startsAt, location: 'Room' },
  });
  assert.equal(badOrder.status, 400, 'an event must end after it starts');
  const past = await apiFetch(base, eventsUrl, {
    method: 'POST',
    cookie: owner,
    body: {
      title: 'Too late',
      startsAt: Date.now() - 120_000,
      endsAt: Date.now() + 3_600_000,
      location: 'Room',
    },
  });
  assert.equal(past.status, 400, 'a new event cannot start in the past');
  const tooLong = await apiFetch(base, eventsUrl, {
    method: 'POST',
    cookie: owner,
    body: {
      title: 'Too long',
      startsAt,
      endsAt: startsAt + 31 * 24 * 60 * 60_000,
      location: 'Room',
    },
  });
  assert.equal(tooLong.status, 400, 'an event cannot last more than 30 days');
  const badChannel = await apiFetch(base, eventsUrl, {
    method: 'POST',
    cookie: owner,
    body: { title: 'Wrong channel', startsAt, endsAt, channelId: crypto.randomUUID() },
  });
  assert.equal(badChannel.status, 400, 'the event channel must be in this server');

  const first = await apiFetch(base, eventsUrl, {
    method: 'POST',
    cookie: owner,
    body: {
      title: '  Friday game night  ',
      description: 'Bring snacks.\nSee you there.',
      channelId: general.id,
      startsAt,
      endsAt,
    },
  });
  assert.equal(first.status, 201, `create channel event: ${JSON.stringify(first.data)}`);
  const eventA = first.data.event;
  assert.equal(eventA.title, 'Friday game night');
  assert.equal(eventA.channelId, general.id);
  assert.equal(eventA.channelName, general.name);
  assert.equal(eventA.status, 'upcoming');
  assert.equal(eventA.location, '');
  assert.equal(eventA.interestedCount, 0);
  assert.equal(eventA.goingCount, 0);
  assert.equal(eventA.myRsvp, null);

  const secondStart = startsAt + 24 * 60 * 60_000;
  const second = await apiFetch(base, eventsUrl, {
    method: 'POST',
    cookie: owner,
    body: {
      title: 'Watch party',
      location: '  Movie room  ',
      startsAt: secondStart,
      endsAt: secondStart + 60 * 60_000,
    },
  });
  assert.equal(second.status, 201, `create external event: ${JSON.stringify(second.data)}`);
  const eventB = second.data.event;
  assert.equal(eventB.channelId, null);
  assert.equal(eventB.location, 'Movie room');

  const listed = await apiFetch(base, eventsUrl, { cookie: member });
  assert.equal(listed.status, 200, `member lists events: ${JSON.stringify(listed.data)}`);
  assert.deepEqual(
    listed.data.events.map((event) => event.id),
    [eventA.id, eventB.id],
    'events come in start order',
  );

  const memberPatch = await apiFetch(base, `${eventsUrl}/${eventA.id}`, {
    method: 'PATCH',
    cookie: member,
    body: { title: 'Hijacked' },
  });
  assert.equal(memberPatch.status, 403, 'plain members cannot edit events');
  const memberDelete = await apiFetch(base, `${eventsUrl}/${eventA.id}`, {
    method: 'DELETE',
    cookie: member,
  });
  assert.equal(memberDelete.status, 403, 'plain members cannot delete events');

  const badRsvp = await apiFetch(base, `${eventsUrl}/${eventA.id}/rsvp`, {
    method: 'PUT',
    cookie: member,
    body: { status: 'maybe' },
  });
  assert.equal(badRsvp.status, 400, 'an RSVP is interested or going');

  const interested = await apiFetch(base, `${eventsUrl}/${eventA.id}/rsvp`, {
    method: 'PUT',
    cookie: member,
    body: { status: 'interested' },
  });
  assert.equal(interested.status, 200, `interested RSVP: ${JSON.stringify(interested.data)}`);
  assert.equal(interested.data.event.myRsvp, 'interested');
  assert.equal(interested.data.event.interestedCount, 1);

  const going = await apiFetch(base, `${eventsUrl}/${eventA.id}/rsvp`, {
    method: 'PUT',
    cookie: owner,
    body: { status: 'going' },
  });
  assert.equal(going.status, 200, `going RSVP: ${JSON.stringify(going.data)}`);
  assert.equal(going.data.event.myRsvp, 'going');
  assert.equal(going.data.event.goingCount, 1);
  assert.equal(going.data.event.interestedCount, 1);

  const switched = await apiFetch(base, `${eventsUrl}/${eventA.id}/rsvp`, {
    method: 'PUT',
    cookie: member,
    body: { status: 'going' },
  });
  assert.equal(switched.status, 200, `switch RSVP: ${JSON.stringify(switched.data)}`);
  assert.equal(switched.data.event.myRsvp, 'going');
  assert.equal(switched.data.event.goingCount, 2);
  assert.equal(switched.data.event.interestedCount, 0);

  const cleared = await apiFetch(base, `${eventsUrl}/${eventA.id}/rsvp`, {
    method: 'DELETE',
    cookie: member,
  });
  assert.equal(cleared.status, 200, `clear RSVP: ${JSON.stringify(cleared.data)}`);
  assert.equal(cleared.data.event.myRsvp, null);
  assert.equal(cleared.data.event.goingCount, 1);

  const patched = await apiFetch(base, `${eventsUrl}/${eventA.id}`, {
    method: 'PATCH',
    cookie: owner,
    body: { title: 'Saturday game night', location: 'Game room', channelId: null },
  });
  assert.equal(patched.status, 200, `edit event: ${JSON.stringify(patched.data)}`);
  assert.equal(patched.data.event.title, 'Saturday game night');
  assert.equal(patched.data.event.channelId, null);
  assert.equal(patched.data.event.location, 'Game room');

  const badEditChannel = await apiFetch(base, `${eventsUrl}/${eventA.id}`, {
    method: 'PATCH',
    cookie: owner,
    body: { channelId: crypto.randomUUID() },
  });
  assert.equal(badEditChannel.status, 400, 'an edited event channel must be in this server');

  const audit = await apiFetch(base, `/api/guilds/${guild.id}/audit`, { cookie: owner });
  assert.equal(audit.status, 200, `event audit: ${JSON.stringify(audit.data)}`);
  assert.ok(
    audit.data.entries.some((entry) => entry.action === 'event_create'),
    'event creation is audited',
  );
  assert.ok(
    audit.data.entries.some((entry) => entry.action === 'event_update'),
    'event edits are audited',
  );

  const removed = await apiFetch(base, `${eventsUrl}/${eventA.id}`, {
    method: 'DELETE',
    cookie: owner,
  });
  assert.equal(removed.status, 200, `delete event: ${JSON.stringify(removed.data)}`);
  const remaining = await apiFetch(base, eventsUrl, { cookie: member });
  assert.deepEqual(
    remaining.data.events.map((event) => event.id),
    [eventB.id],
    'the deleted event is gone',
  );

  /* ----------------------------------------------------------- server banner */

  const upload = await uploadKind(base, owner, 'server-banner', PNG);
  assert.equal(upload.status, 201, `upload server banner: ${JSON.stringify(upload.data)}`);
  const bannerId = upload.data.media.id;

  const wrongKind = await apiFetch(base, `/api/guilds/${guild.id}`, {
    method: 'PATCH',
    cookie: owner,
    body: { iconMediaId: bannerId },
  });
  assert.equal(wrongKind.status, 400, 'a server banner is not accepted as the icon');

  const memberBanner = await apiFetch(base, `/api/guilds/${guild.id}`, {
    method: 'PATCH',
    cookie: member,
    body: { bannerMediaId: bannerId },
  });
  assert.equal(memberBanner.status, 403, 'plain members cannot set the server banner');

  const savedBanner = await apiFetch(base, `/api/guilds/${guild.id}`, {
    method: 'PATCH',
    cookie: owner,
    body: { bannerMediaId: bannerId },
  });
  assert.equal(savedBanner.status, 200, `save server banner: ${JSON.stringify(savedBanner.data)}`);
  assert.equal(savedBanner.data.guild.bannerUrl, `/api/media/${bannerId}`);

  const oldMedia = Date.now() - 8 * 24 * 60 * 60_000;
  await db.run('UPDATE media SET created_at = $1 WHERE id = $2', [oldMedia, bannerId]);
  await pruneMediaOnce(Date.now());
  assert.ok(
    await db.one('SELECT id FROM media WHERE id = $1', [bannerId]),
    'an active server banner survives the media prune',
  );

  const clearedBanner = await apiFetch(base, `/api/guilds/${guild.id}`, {
    method: 'PATCH',
    cookie: owner,
    body: { bannerMediaId: null },
  });
  assert.equal(clearedBanner.status, 200, `clear server banner: ${JSON.stringify(clearedBanner.data)}`);
  assert.equal(clearedBanner.data.guild.bannerUrl, null);

  await db.run('UPDATE media SET created_at = $1 WHERE id = $2', [oldMedia, bannerId]);
  await pruneMediaOnce(Date.now());
  assert.equal(
    await db.one('SELECT id FROM media WHERE id = $1', [bannerId]),
    null,
    'an unused old server banner is removed by the media prune',
  );

  const badBanner = await apiFetch(base, `/api/guilds/${guild.id}`, {
    method: 'PATCH',
    cookie: owner,
    body: { bannerMediaId: crypto.randomUUID() },
  });
  assert.equal(badBanner.status, 400, 'an unknown banner picture is refused');

  await apiFetch(base, `/api/guilds/${guild.id}`, { method: 'DELETE', cookie: owner });
}
