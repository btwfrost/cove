import type { ModalState } from './types';

const INVITE_PATH = /^\/invite\/([a-zA-Z0-9]+)\/?$/;
export const GUILD_PATH = /^\/g\/([0-9a-fA-F-]{36})\/([0-9a-fA-F-]{36})\/?$/;
export const DM_PATH = /^\/dm\/([0-9a-fA-F-]{36})\/?$/;
const DM_INVITE_PATH = /^\/dm-invite\/([A-Za-z0-9_-]{4,64})\/?$/;
const MODAL_PATH = /^\/(?:settings|invite|dm-invite)(?:\/|$)/;
const OAUTH_PATH = /^\/oauth2\/authorize$/;

/** Lower-case path with no trailing slash, except the root. */
export function normalizePath(rawPath: string) {
  return rawPath.toLowerCase().replace(/\/+$/, '') || '/';
}

/** The page a refresh should keep, from a normalized path. */
export function viewForPath(path: string): {
  view: 'guild' | 'dms' | 'friends';
  dmId: string | null;
} {
  const dm = DM_PATH.exec(path);
  if (dm) return { view: 'dms', dmId: dm[1] };
  if (path === '/friends') return { view: 'friends', dmId: null };
  if (path === '/dms') return { view: 'dms', dmId: null };
  return { view: 'guild', dmId: null };
}

/** True for the bot install approval page. */
export function isOAuthPath(pathname: string) {
  return OAUTH_PATH.test(normalizePath(pathname));
}

/** True when the signed-in shell must not rewrite the address bar for this path. */
export function isStandalonePath(pathname: string) {
  return (
    publicPageForPath(pathname) !== null ||
    MODAL_PATH.test(normalizePath(pathname)) ||
    isOAuthPath(pathname)
  );
}

/** A modal that a direct link should open after the app is ready. */
export function modalForPath(pathname: string): ModalState | null {
  const invite = INVITE_PATH.exec(pathname);
  if (invite) return { kind: 'join-invite', code: invite[1] };
  const path = normalizePath(pathname);
  if (path.startsWith('/settings/server')) return { kind: 'guild-settings' };
  if (path.startsWith('/settings')) return { kind: 'user-settings' };
  return null;
}

export type PublicPage =
  | 'terms'
  | 'privacy'
  | 'rules'
  | 'contact'
  | 'status'
  | 'donate'
  | 'plans'
  | 'support'
  | 'reset'
  | 'admin'
  | 'bots'
  | null;

/** The public page that does not need the signed-in shell, if any. */
export function publicPageForPath(pathname: string): PublicPage {
  const path = normalizePath(pathname);
  if (path === '/terms' || path === '/privacy' || path === '/rules') {
    return path.slice(1) as PublicPage;
  }
  if (path === '/contact' || path === '/status' || path === '/donate' || path === '/reset') {
    return path.slice(1) as PublicPage;
  }
  if (path === '/plans' || path === '/pricing') return 'plans';
  if (path === '/support' || path === '/admin' || path === '/bots') return path.slice(1) as PublicPage;
  return null;
}

/** The invite code from a `/dm-invite/<code>` link, or null. */
export function dmInviteCodeForPath(pathname: string): string | null {
  return DM_INVITE_PATH.exec(pathname)?.[1] ?? null;
}
