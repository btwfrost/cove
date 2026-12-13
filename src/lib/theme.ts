/**
 * App-wide appearance: a theme and an optional background picture.
 *
 * The choice is kept on this device. The picture can be uploaded through the
 * normal media route, so a link to it stays short and safe.
 */

export type ThemeId = 'midnight' | 'space' | 'aurora' | 'sunset' | 'glass';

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
}[] = [
  {
    id: 'midnight',
    label: 'Midnight',
    hint: 'The calm default. Dark, quiet and easy to read.',
    preview: 'linear-gradient(135deg, #080b11 0%, #131925 60%, #1a2230 100%)',
  },
  {
    id: 'space',
    label: 'Deep space',
    hint: 'Stars and a soft blue nebula behind the app.',
    preview:
      'radial-gradient(circle at 22% 20%, #ffffff 0 1px, transparent 1.6px), radial-gradient(circle at 74% 62%, #9ddcff 0 1px, transparent 1.7px), radial-gradient(ellipse at 70% 15%, #2946a8 0%, transparent 50%), linear-gradient(140deg, #03050c, #0b1230 62%, #16113a)',
  },
  {
    id: 'aurora',
    label: 'Aurora',
    hint: 'Green and violet light, like a cold night sky.',
    preview:
      'radial-gradient(ellipse at 18% 18%, #17d3a3 0%, transparent 55%), radial-gradient(ellipse at 82% 32%, #7b5cff 0%, transparent 52%), linear-gradient(140deg, #040b0e, #071c20 55%, #17123a)',
  },
  {
    id: 'sunset',
    label: 'Sunset',
    hint: 'Warm orange and rose, with a dark base.',
    preview:
      'radial-gradient(ellipse at 20% 15%, #ff9257 0%, transparent 52%), radial-gradient(ellipse at 82% 48%, #b24b91 0%, transparent 55%), linear-gradient(140deg, #12070c, #24101a 55%, #10101f)',
  },
  {
    id: 'glass',
    label: 'See-through',
    hint: 'Soft glass panels. Works best with your own picture.',
    preview:
      'linear-gradient(135deg, rgba(120,180,255,0.32), rgba(62,224,187,0.18) 48%, rgba(180,120,255,0.28)), linear-gradient(140deg, #0a1220, #101b2e)',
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
