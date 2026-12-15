/**
 * App-wide appearance definitions: themes, defaults and safe background URLs.
 *
 * Account persistence and local storage are owned by appearanceSync.ts, so the
 * web app, the Windows app and a phone share one write path.
 */
import COVE_CONFIG from '../../shared/coveConfig.json';

export type ThemeId = keyof typeof COVE_CONFIG.themeDetails;

export interface Appearance {
  theme: ThemeId;
  customUrl: string;
  dim: number;
}

const THEME_IDS = Object.keys(COVE_CONFIG.themeDetails) as ThemeId[];

export const THEMES: {
  id: ThemeId;
  label: string;
  hint: string;
  preview: string;
  accent: string;
}[] = THEME_IDS.map((id) => ({ id, ...COVE_CONFIG.themeDetails[id] }));

export const DEFAULT_APPEARANCE: Appearance = {
  theme: COVE_CONFIG.defaultTheme as ThemeId,
  customUrl: '',
  dim: COVE_CONFIG.defaultDim,
};

export function allowedTheme(value: unknown): ThemeId {
  return typeof value === 'string' && (THEME_IDS as string[]).includes(value)
    ? (value as ThemeId)
    : (COVE_CONFIG.defaultTheme as ThemeId);
}

export function clampDim(value: unknown, fallback = COVE_CONFIG.defaultDim): number {
  const dim = Number(value);
  return Number.isFinite(dim)
    ? Math.max(0, Math.min(COVE_CONFIG.maxDim, Math.round(dim)))
    : fallback;
}

/** A picture address that cannot inject CSS. */
export function safeBackgroundUrl(value: string): string | null {
  const clean = String(value ?? '').trim();
  if (!clean) return null;
  if (/^\/api\/media\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clean)) {
    return clean;
  }
  try {
    const url = new URL(clean);
    if (url.protocol !== 'https:') return null;
    if (/["'()\\\s]/.test(url.href)) return null;
    if (url.href.length > COVE_CONFIG.maxBackgroundUrl) return null;
    return url.href;
  } catch {
    return null;
  }
}
