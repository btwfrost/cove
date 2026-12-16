// Made-role validation and shaping helpers.
import { CUSTOM_PERMISSIONS, namesFromBits } from '../perms.mjs';

const HEX_COLOR = /^#[0-9a-f]{6}$/i;

/** Role colours fall back to a soft grey, never to an arbitrary string. */
export function roleColor(value) {
  return HEX_COLOR.test(String(value ?? '')) ? String(value).toLowerCase() : '#9aa4b2';
}

/** Made roles may only hold the bits meant for them. */
export function parsePermissions(value) {
  if (value === undefined || value === null) return { ok: true, names: [] };
  if (!Array.isArray(value)) return { ok: false, bad: 'that value' };
  const names = [...new Set(value.map((entry) => String(entry)))];
  for (const name of names) {
    if (!CUSTOM_PERMISSIONS.includes(name)) return { ok: false, bad: `“${name}”` };
  }
  return { ok: true, names };
}

export function shapeRole(row, memberCount) {
  return {
    id: row.id,
    name: row.name,
    color: row.color,
    permissions: namesFromBits(row.permissions),
    position: row.position,
    hoist: Boolean(row.hoist),
    memberCount,
  };
}
