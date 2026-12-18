// Scheduled server events: validation and the shape sent to clients.
import { UUID } from './api/constants.mjs';

export const MAX_EVENT_TITLE = 80;
export const MAX_EVENT_DESCRIPTION = 500;
export const MAX_EVENT_LOCATION = 120;
export const MAX_EVENTS = 100;
export const MAX_EVENT_MS = 30 * 24 * 60 * 60_000;
export const MAX_AHEAD_MS = 366 * 24 * 60 * 60_000;

function cleanLine(value, max) {
  return typeof value === 'string'
    ? value
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, max)
    : '';
}

function cleanDescription(value) {
  return typeof value === 'string'
    ? value
        .replace(/\r\n?/g, '\n')
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
        .trim()
        .slice(0, MAX_EVENT_DESCRIPTION)
    : '';
}

/** Checks an event body or a partial edit. Existing values fill missing fields. */
export function parseEventInput(body, { existing = null, now = Date.now() } = {}) {
  const input = body && typeof body === 'object' ? body : {};
  const has = (key) => Object.prototype.hasOwnProperty.call(input, key);

  const title = cleanLine(
    has('title') ? input.title : existing?.title,
    MAX_EVENT_TITLE,
  );
  if (title.length < 2) {
    return { ok: false, error: 'Give the event a title of 2 to 80 characters.' };
  }
  const description = cleanDescription(
    has('description') ? input.description : existing?.description,
  );
  const location = cleanLine(
    has('location') ? input.location : existing?.location,
    MAX_EVENT_LOCATION,
  );

  let channelId = null;
  const rawChannel = has('channelId') ? input.channelId : existing?.channel_id;
  if (rawChannel !== null && rawChannel !== undefined && String(rawChannel).trim() !== '') {
    channelId = String(rawChannel).trim();
    if (!UUID.test(channelId)) {
      return { ok: false, error: 'Pick a channel in this server, or give a place.' };
    }
  }
  if (!channelId && !location) {
    return { ok: false, error: 'Pick a channel, or give a place for the event.' };
  }

  const startsAt = Number(has('startsAt') ? input.startsAt : existing?.starts_at);
  const endsAt = Number(has('endsAt') ? input.endsAt : existing?.ends_at);
  if (!Number.isFinite(startsAt) || !Number.isFinite(endsAt)) {
    return { ok: false, error: 'Pick a start and end time for the event.' };
  }
  const start = Math.trunc(startsAt);
  const end = Math.trunc(endsAt);
  if (start < 1 || end < 1) {
    return { ok: false, error: 'Pick a start and end time for the event.' };
  }
  const startChanged = !existing || start !== Number(existing.starts_at);
  if (startChanged && start < now - 60_000) {
    return { ok: false, error: 'The event must start in the future.' };
  }
  if (end <= start) {
    return { ok: false, error: 'The event must end after it starts.' };
  }
  if (end - start > MAX_EVENT_MS) {
    return { ok: false, error: 'An event can last up to 30 days.' };
  }
  if (startChanged && start > now + MAX_AHEAD_MS) {
    return { ok: false, error: 'The event must start within the next year.' };
  }
  return {
    ok: true,
    value: { title, description, location, channelId, startsAt: start, endsAt: end },
  };
}

/** One event row in the API shape. */
export function eventView(
  row,
  {
    channelName = null,
    creatorName = null,
    interestedCount = 0,
    goingCount = 0,
    myRsvp = null,
    now = Date.now(),
  } = {},
) {
  const startsAt = Number(row.starts_at);
  const endsAt = Number(row.ends_at);
  return {
    id: row.id,
    guildId: row.guild_id,
    title: row.title,
    description: row.description ?? '',
    location: row.location ?? '',
    channelId: row.channel_id ?? null,
    channelName,
    startsAt,
    endsAt,
    createdBy: row.created_by ?? null,
    creatorName,
    createdAt: Number(row.created_at) || null,
    updatedAt: Number(row.updated_at) || null,
    interestedCount: Number(interestedCount) || 0,
    goingCount: Number(goingCount) || 0,
    myRsvp: myRsvp ?? null,
    status: startsAt <= now ? (endsAt > now ? 'active' : 'ended') : 'upcoming',
  };
}
