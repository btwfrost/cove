// Parse Discord-style message search filters from one query string.
// Supported: from:name, has:image|video|file|link, before:YYYY-MM-DD,
// after:YYYY-MM-DD and in:#channel. The remaining words are the text search.

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const HAS_VALUES = new Set(['image', 'video', 'file', 'link']);

function parseDate(value) {
  const match = DATE.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const ms = Date.UTC(year, month - 1, day);
  const date = new Date(ms);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return ms;
}

export function parseSearchQuery(raw) {
  const tokens = String(raw ?? '').trim().split(/\s+/).filter(Boolean);
  const text = [];
  const filters = {
    text: '',
    from: null,
    has: null,
    before: null,
    after: null,
    in: null,
  };

  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (lower.startsWith('from:')) {
      const value = token.slice(5).replace(/^@/, '').trim();
      if (!value) return { error: 'Type a name after from:.' };
      filters.from = value;
      continue;
    }
    if (lower.startsWith('has:')) {
      const value = lower.slice(4);
      if (!HAS_VALUES.has(value)) {
        return { error: 'Use has:image, has:video, has:file or has:link.' };
      }
      filters.has = value;
      continue;
    }
    if (lower.startsWith('before:') || lower.startsWith('after:')) {
      const key = lower.startsWith('before:') ? 'before' : 'after';
      const value = token.slice(key.length + 1);
      const ms = parseDate(value);
      if (ms === null) return { error: 'Use dates like 2026-01-31.' };
      filters[key] = ms;
      continue;
    }
    if (lower.startsWith('in:')) {
      const value = token.slice(3).replace(/^#/, '').trim();
      if (!value) return { error: 'Type a channel name after in:.' };
      filters.in = value;
      continue;
    }
    text.push(token);
  }

  if (filters.before !== null && filters.after !== null && filters.after >= filters.before) {
    return { error: 'The after date must be before the before date.' };
  }
  filters.text = text.join(' ');
  return filters;
}
