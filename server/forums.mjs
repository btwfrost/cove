// Forum helpers: posts live in the messages table as root rows. Their title,
// tags, lock and pin sit in dedicated columns; replies use parent_id.
export const FORUM_TAG_MAX = 24;
export const FORUM_CHANNEL_TAGS_MAX = 10;
export const FORUM_POST_TAGS_MAX = 5;
export const FORUM_FREE_TAGS_MAX = 3;

/** One tag: a short plain label with no markup characters. */
export function cleanForumTag(value) {
  const text = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return { ok: false, error: 'A tag needs a name.' };
  if (text.length > FORUM_TAG_MAX) {
    return { ok: false, error: `Tags must be ${FORUM_TAG_MAX} characters or fewer.` };
  }
  if (/[<>`]/.test(text)) {
    return { ok: false, error: 'Tags cannot use <, > or backticks.' };
  }
  return { ok: true, value: text };
}

/** Channel tag list: de-duplicated by lower case, at most ten. */
export function cleanChannelTags(value) {
  if (value === undefined || value === null) return { ok: true, value: [] };
  if (!Array.isArray(value)) return { ok: false, error: 'Send a list of tags.' };
  if (value.length > FORUM_CHANNEL_TAGS_MAX) {
    return { ok: false, error: `A forum can hold ${FORUM_CHANNEL_TAGS_MAX} tags.` };
  }
  const seen = new Set();
  const tags = [];
  for (const item of value) {
    const checked = cleanForumTag(item);
    if (!checked.ok) return checked;
    const key = checked.value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(checked.value);
  }
  return { ok: true, value: tags };
}

/**
 * Post tags. When the channel defines tags, posts must pick from that list.
 * A channel with no tags lets people add up to three free tags.
 */
export function cleanPostTags(value, channelTags = []) {
  if (value === undefined || value === null) return { ok: true, value: [] };
  if (!Array.isArray(value)) return { ok: false, error: 'Send a list of tags.' };
  const allowed = Array.isArray(channelTags) ? channelTags : [];
  const canonical = new Map(allowed.map((tag) => [String(tag).toLowerCase(), String(tag)]));
  const seen = new Set();
  const tags = [];
  for (const item of value) {
    const checked = cleanForumTag(item);
    if (!checked.ok) return checked;
    let tag = checked.value;
    if (canonical.size > 0) {
      const found = canonical.get(tag.toLowerCase());
      if (!found) return { ok: false, error: `“${tag}” is not a tag in this forum.` };
      tag = found;
    }
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
    if (tags.length > FORUM_POST_TAGS_MAX) {
      return { ok: false, error: `Pick up to ${FORUM_POST_TAGS_MAX} tags.` };
    }
  }
  if (canonical.size === 0 && tags.length > FORUM_FREE_TAGS_MAX) {
    return { ok: false, error: `Pick up to ${FORUM_FREE_TAGS_MAX} tags.` };
  }
  return { ok: true, value: tags };
}

export function storedTags(value) {
  return Array.isArray(value) ? value.filter((tag) => typeof tag === 'string') : [];
}
