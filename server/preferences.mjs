import crypto from 'node:crypto';
import COVE_CONFIG from '../shared/coveConfig.json' with { type: 'json' };

/**
 * Account preferences that travel with a person between the web app, the
 * Windows app and a phone. Each value is rebuilt from a short list of allowed
 * shapes, so old or hand-made rows can never reach the screen as raw HTML.
 */

const THEMES = new Set(Object.keys(COVE_CONFIG.themeDetails));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MEDIA_URL = /^\/api\/media\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_COLOR = /^#[0-9a-f]{6}$/i;
const DEFAULT_FOLDER_COLOR = COVE_CONFIG.defaultFolderColor;

export function cleanBackgroundUrl(value) {
  const clean = String(value ?? '').trim();
  if (!clean || clean.length > COVE_CONFIG.maxBackgroundUrl) return '';
  if (MEDIA_URL.test(clean)) return clean;
  try {
    const url = new URL(clean);
    if (url.protocol !== 'https:') return '';
    if (/["'()\\\s]/.test(url.href)) return '';
    return url.href;
  } catch {
    return '';
  }
}

function parseRow(value) {
  if (typeof value === 'string') {
    if (!value) return null;
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
  return value ?? null;
}

export function cleanAppearance(value) {
  const raw = parseRow(value);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const dim = Number(raw.dim);
  return {
    theme: THEMES.has(raw.theme) ? raw.theme : COVE_CONFIG.defaultTheme,
    icon: THEMES.has(raw.icon) ? raw.icon : null,
    customUrl: cleanBackgroundUrl(raw.customUrl),
    dim: Number.isFinite(dim)
      ? Math.max(0, Math.min(COVE_CONFIG.maxDim, Math.round(dim)))
      : COVE_CONFIG.defaultDim,
  };
}

export function parseAppearance(value) {
  return cleanAppearance(parseRow(value));
}

function cleanFolderName(value) {
  return (
    String(value ?? '')
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, COVE_CONFIG.maxFolderName) || 'Folder'
  );
}

/**
 * A rail layout is a short ordered list of servers and server folders. The
 * caller passes the servers this person still belongs to, so a stale id is
 * dropped instead of being saved forever.
 */
export function cleanServerLayout(value, { guildIds = null } = {}) {
  const raw = parseRow(value);
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.items)) return null;
  const allowed = guildIds instanceof Set ? guildIds : null;
  const seenGuilds = new Set();
  const seenFolders = new Set();
  const items = [];
  let folders = 0;

  for (const entry of raw.items.slice(0, COVE_CONFIG.maxLayoutEntries)) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.type === 'guild') {
      const id = String(entry.id ?? '');
      if (!UUID.test(id) || seenGuilds.has(id)) continue;
      if (allowed && !allowed.has(id)) continue;
      seenGuilds.add(id);
      items.push({ type: 'guild', id });
      continue;
    }
    if (entry.type === 'folder') {
      if (folders >= COVE_CONFIG.maxFolders) continue;
      let id = String(entry.id ?? '');
      if (!UUID.test(id) || seenFolders.has(id)) id = crypto.randomUUID();
      seenFolders.add(id);
      const guildIdsInFolder = [];
      for (const value of Array.isArray(entry.guildIds) ? entry.guildIds.slice(0, COVE_CONFIG.maxFolderMembers) : []) {
        const guildId = String(value ?? '');
        if (!UUID.test(guildId) || seenGuilds.has(guildId)) continue;
        if (allowed && !allowed.has(guildId)) continue;
        seenGuilds.add(guildId);
        guildIdsInFolder.push(guildId);
      }
      if (guildIdsInFolder.length === 0) continue;
      folders += 1;
      items.push({
        type: 'folder',
        id,
        name: cleanFolderName(entry.name),
        color: HEX_COLOR.test(String(entry.color ?? ''))
          ? String(entry.color).toLowerCase()
          : DEFAULT_FOLDER_COLOR,
        guildIds: guildIdsInFolder,
      });
    }
  }
  return { items };
}

export function parseServerLayout(value, options = {}) {
  return cleanServerLayout(parseRow(value), options);
}
