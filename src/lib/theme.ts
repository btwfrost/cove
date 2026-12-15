/**
 * App-wide appearance: a theme and an optional background picture.
 *
 * The choice is saved to the account with /api/account/appearance, so it
 * follows the person to the web app, the Windows app and a phone. A local copy
 * paints the right theme before the first network answer; the picture can be
 * uploaded through the normal media route, so a link to it stays short and safe.
 */

export type ThemeId =
  | 'midnight'
  | 'space'
  | 'aurora'
  | 'sunset'
  | 'ocean'
  | 'ember'
  | 'forest'
  | 'candy'
  | 'mono'
  | 'glass';

export interface Appearance {
  theme: ThemeId;
  customUrl: string;
  dim: number;
}

export const THEMES: {
  id: ThemeId;
  label: string;
  hint: string;
  preview: string;
  accent: string;
}[] = [
  {
    id: 'midnight',
    label: 'Discord Dark',
    hint: 'Flat grey surfaces and blurple accents. The default.',
    preview:
      'linear-gradient(90deg, #1e1f22 0 22%, #2b2d31 22% 42%, #313338 42% 100%)',
    accent: '#5865f2',
  },
  {
    id: 'space',
    label: 'Deep space',
    hint: 'Stars and a bright blue nebula behind the app.',
    preview:
      'radial-gradient(circle at 22% 20%, #ffffff 0 1.4px, transparent 2px), radial-gradient(circle at 74% 62%, #9ddcff 0 1.4px, transparent 2px), radial-gradient(circle at 48% 26%, #ffffff 0 1px, transparent 1.6px), radial-gradient(ellipse at 70% 15%, #3556d4 0%, transparent 55%), radial-gradient(ellipse at 22% 78%, #6d3fd1 0%, transparent 55%), linear-gradient(140deg, #03050c, #0a1238 62%, #1b1248)',
    accent: '#8fc8ff',
  },
  {
    id: 'aurora',
    label: 'Aurora',
    hint: 'Green and violet ribbons, like a cold night sky.',
    preview:
      'radial-gradient(ellipse at 18% 10%, #21e6b0 0%, transparent 58%), radial-gradient(ellipse at 84% 26%, #8b5cff 0%, transparent 58%), radial-gradient(ellipse at 48% 96%, #0e7490 0%, transparent 62%), linear-gradient(140deg, #040b0e, #062326 55%, #1b1245)',
    accent: '#62ffd0',
  },
  {
    id: 'sunset',
    label: 'Sunset',
    hint: 'Warm orange and rose, with a deep plum base.',
    preview:
      'radial-gradient(ellipse at 18% 10%, #ff9a5c 0%, transparent 58%), radial-gradient(ellipse at 86% 44%, #d14b9b 0%, transparent 58%), radial-gradient(ellipse at 52% 100%, #7c2d12 0%, transparent 62%), linear-gradient(140deg, #12070c, #2a101e 55%, #12101f)',
    accent: '#ffb27d',
  },
  {
    id: 'ocean',
    label: 'Ocean',
    hint: 'Deep water, cyan light and a cool blue glass.',
    preview:
      'radial-gradient(ellipse at 18% 8%, #22d3ee 0%, transparent 58%), radial-gradient(ellipse at 84% 58%, #0e7490 0%, transparent 60%), radial-gradient(ellipse at 48% 100%, #1d4ed8 0%, transparent 62%), linear-gradient(140deg, #021018, #042a3a 56%, #071c34)',
    accent: '#38d9ff',
  },
  {
    id: 'ember',
    label: 'Ember',
    hint: 'Copper fire and glowing embers behind dark glass.',
    preview:
      'radial-gradient(ellipse at 18% 8%, #fb923c 0%, transparent 58%), radial-gradient(ellipse at 84% 48%, #b91c1c 0%, transparent 58%), radial-gradient(ellipse at 48% 100%, #9a3412 0%, transparent 60%), linear-gradient(140deg, #160705, #2a0b06 56%, #1a0a12)',
    accent: '#ff9a5c',
  },
  {
    id: 'forest',
    label: 'Forest',
    hint: 'Moss, fern and soft gold in a quiet wood.',
    preview:
      'radial-gradient(ellipse at 18% 10%, #4ade80 0%, transparent 58%), radial-gradient(ellipse at 84% 52%, #d4a373 0%, transparent 56%), radial-gradient(ellipse at 48% 100%, #14532d 0%, transparent 62%), linear-gradient(140deg, #05100a, #0a2114 56%, #11180c)',
    accent: '#8ee06a',
  },
  {
    id: 'candy',
    label: 'Candy',
    hint: 'Pink and violet neon with a bright glass shine.',
    preview:
      'radial-gradient(ellipse at 18% 8%, #ff6ec7 0%, transparent 58%), radial-gradient(ellipse at 84% 44%, #a855f7 0%, transparent 58%), radial-gradient(ellipse at 48% 100%, #7e22ce 0%, transparent 62%), linear-gradient(140deg, #1a0717, #2b0a2a 56%, #160b2e)',
    accent: '#ff77d1',
  },
  {
    id: 'mono',
    label: 'Noir',
    hint: 'Black, silver and a fine grid for a sharp look.',
    preview:
      'repeating-linear-gradient(0deg, rgb(255 255 255 / 0.07) 0 1px, transparent 1px 18px), repeating-linear-gradient(90deg, rgb(255 255 255 / 0.07) 0 1px, transparent 1px 18px), radial-gradient(ellipse at 30% 12%, #475569 0%, transparent 60%), linear-gradient(140deg, #08090b, #14161a 56%, #1b1f25)',
    accent: '#cbd5e1',
  },
  {
    id: 'glass',
    label: 'See-through',
    hint: 'Soft glass panels. Works best with your own picture.',
    preview:
      'linear-gradient(135deg, rgba(120,180,255,0.5), rgba(88,101,242,0.34) 48%, rgba(180,120,255,0.44)), linear-gradient(140deg, #0a1220, #101b2e)',
    accent: '#9ed8ff',
  },
];

const STORAGE_KEY = 'cove-appearance-v1';

export const DEFAULT_APPEARANCE: Appearance = {
  theme: 'midnight',
  customUrl: '',
  dim: 38,
};

function allowedTheme(value: unknown): ThemeId {
  return THEMES.some((theme) => theme.id === value) ? (value as ThemeId) : 'midnight';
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
    return url.href;
  } catch {
    return null;
  }
}

export function readAppearance(): Appearance {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_APPEARANCE };
    const parsed = JSON.parse(raw) as Partial<Appearance>;
    const dim = Number(parsed.dim);
    return {
      theme: allowedTheme(parsed.theme),
      customUrl: safeBackgroundUrl(String(parsed.customUrl ?? '')) ?? '',
      dim: Number.isFinite(dim) ? Math.max(0, Math.min(80, Math.round(dim))) : DEFAULT_APPEARANCE.dim,
    };
  } catch {
    return { ...DEFAULT_APPEARANCE };
  }
}

/** Paint the choice. Called before React starts and after every change. */
export function applyAppearance(value: Appearance = readAppearance()) {
  if (typeof document === 'undefined') return;
  const body = document.body;
  const root = document.documentElement;
  if (!body || !root) return;

  body.dataset.coveTheme = value.theme;
  const picture = safeBackgroundUrl(value.customUrl);
  if (picture) {
    root.style.setProperty('--cove-custom-bg', `url("${picture}")`);
    body.dataset.coveBg = 'custom';
  } else {
    root.style.removeProperty('--cove-custom-bg');
    delete body.dataset.coveBg;
  }
  root.style.setProperty('--cove-bg-dim', String(Math.max(0, Math.min(80, value.dim)) / 100));
}

export function saveAppearance(value: Appearance) {
  applyAppearance(value);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
  } catch {
    // A full or blocked storage must not stop the theme from changing.
  }
}

export function clearAppearance() {
  saveAppearance({ ...DEFAULT_APPEARANCE });
}
