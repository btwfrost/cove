// Discord-style embeds for webhook and bot messages. Keep every field small,
// plain text and safe: only http(s) links are kept.

const MAX_EMBEDS = 10;
const MAX_FIELDS = 25;
const MAX_TOTAL_TEXT = 6000;

function cleanLine(value, max) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function cleanBlock(value, max) {
  return String(value ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, max);
}

/** An http(s) URL, or null when the value is unsafe or malformed. */
export function cleanUrl(value, max = 2048) {
  const raw = String(value ?? '').trim();
  if (!raw || raw.length > max) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/** Normalises #rrggbb, rrggbb or a 24-bit number to #rrggbb, or null. */
export function cleanColor(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffffff) {
    return `#${value.toString(16).padStart(6, '0')}`;
  }
  const raw = String(value ?? '').trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{6}$/.test(raw)) return `#${raw.toLowerCase()}`;
  return null;
}

function cleanIcon(value) {
  return cleanUrl(value, 512);
}

/**
 * Validates an embed list from a webhook or bot. Returns { wether } with the
 * cleaned list, or { error }. Unknown keys are dropped.
 */
export function sanitizeEmbeds(input) {
  if (input === undefined || input === null) return { embeds: [] };
  if (!Array.isArray(input)) return { error: 'Embeds must be a list.' };
  if (input.length > MAX_EMBEDS) return { error: `A message can have up to ${MAX_EMBEDS} embeds.` };
  const embeds = [];
  let totalText = 0;
  for (const raw of input) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { error: 'Each embed must be an object.' };
    }
    const embed = {};
    const title = cleanLine(raw.title, 256);
    if (title) {
      embed.title = title;
      totalText += title.length;
    }
    const description = cleanBlock(raw.description, 4096);
    if (description) {
      embed.description = description;
      totalText += description.length;
    }
    const url = cleanUrl(raw.url, 2048);
    if (url) embed.url = url;
    const color = cleanColor(raw.color);
    if (color) embed.color = color;
    if (raw.author && typeof raw.author === 'object') {
      const authorName = cleanLine(raw.author.name, 256);
      if (authorName) {
        const author = { name: authorName };
        const authorUrl = cleanUrl(raw.author.url, 2048);
        if (authorUrl) author.url = authorUrl;
        const icon = cleanIcon(raw.author.icon_url ?? raw.author.iconUrl);
        if (icon) author.iconUrl = icon;
        embed.author = author;
        totalText += authorName.length;
      }
    }
    if (raw.footer && typeof raw.footer === 'object') {
      const footerText = cleanLine(raw.footer.text, 2048);
      if (footerText) {
        const footer = { text: footerText };
        const icon = cleanIcon(raw.footer.icon_url ?? raw.footer.iconUrl);
        if (icon) footer.iconUrl = icon;
        embed.footer = footer;
        totalText += footerText.length;
      }
    }
    const image = cleanUrl(raw.image?.url ?? raw.image, 2048);
    if (image) embed.image = image;
    const thumbnail = cleanUrl(raw.thumbnail?.url ?? raw.thumbnail, 2048);
    if (thumbnail) embed.thumbnail = thumbnail;
    if (Array.isArray(raw.fields)) {
      if (raw.fields.length > MAX_FIELDS) {
        return { error: `An embed can have up to ${MAX_FIELDS} fields.` };
      }
      const fields = [];
      for (const field of raw.fields) {
        if (!field || typeof field !== 'object') continue;
        const name = cleanLine(field.name, 256);
        const value = cleanBlock(field.value, 1024);
        if (!name || !value) continue;
        fields.push({ name, value, inline: Boolean(field.inline) });
        totalText += name.length + value.length;
      }
      if (fields.length) embed.fields = fields;
    }
    if (typeof raw.timestamp === 'string' && !Number.isNaN(Date.parse(raw.timestamp))) {
      embed.timestamp = new Date(raw.timestamp).toISOString();
    }
    if (
      embed.title ||
      embed.description ||
      embed.fields?.length ||
      embed.image ||
      embed.author ||
      embed.footer
    ) {
      embeds.push(embed);
    }
    if (totalText > MAX_TOTAL_TEXT) {
      return { error: 'The embed text is too long. Keep it under 6000 characters.' };
    }
  }
  return { embeds };
}

/** Reads the stored JSONB embed column into a clean array. */
export function embedsFromRow(row) {
  const raw = row?.embeds;
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}
