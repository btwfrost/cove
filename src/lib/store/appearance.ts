/** Mix two colours, channel by channel, for the accent's light and dark shades. */
function mixColor(from: number[], to: number[], amount: number): string {
  return from
    .map((value, index) => Math.round(value + (to[index] - value) * amount))
    .join(' ');
}

function accentShades(accent: string): Record<string, string> {
  const rgb = [1, 3, 5].map((at) => parseInt(accent.slice(at, at + 2), 16));
  const white = [255, 255, 255];
  const black = [0, 0, 0];
  return {
    '--tide-100': mixColor(rgb, white, 0.72),
    '--tide-200': mixColor(rgb, white, 0.5),
    '--tide-300': mixColor(rgb, white, 0.25),
    '--tide-400': rgb.join(' '),
    '--tide-500': mixColor(rgb, black, 0.14),
    '--tide-600': mixColor(rgb, black, 0.3),
  };
}

const TIDE_SHADES = ['--tide-100', '--tide-200', '--tide-300', '--tide-400', '--tide-500', '--tide-600'];

/** Relative luminance of a #rrggbb colour, for a readable label on it. */
function luminance(hex: string): number {
  const channels = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255);
  const linear = channels.map((value) =>
    value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

/** Pick dark ink or white, whichever reads better on the chosen accent. */
function accentInk(accent: string): string {
  const surface = luminance(accent);
  const ink = '#08111b';
  const dark = (surface + 0.05) / (luminance(ink) + 0.05);
  const light = 1.05 / (surface + 0.05);
  return dark >= light ? ink : '#ffffff';
}

/** Paints the chosen accent as a CSS variable; without one, the theme sets it. */
export function applyAccent(accent?: string | null) {
  const root = document.documentElement;
  const body = document.body;
  if (accent && /^#[0-9a-f]{6}$/i.test(accent)) {
    root.style.setProperty('--accent', accent);
    root.style.setProperty('--accent-ink', accentInk(accent));
    for (const [name, value] of Object.entries(accentShades(accent))) {
      root.style.setProperty(name, value);
    }
    if (body) body.dataset.coveAccent = 'custom';
  } else {
    root.style.removeProperty('--accent');
    root.style.removeProperty('--accent-ink');
    for (const name of TIDE_SHADES) root.style.removeProperty(name);
    if (body) delete body.dataset.coveAccent;
  }
}

export const ACCENTS = [
  '#5865f2',
  '#7c9cff',
  '#f7a3ff',
  '#ffb86b',
  '#ff7a8a',
  '#9fe870',
  '#8cd9ff',
  '#c6a4ff',
  '#8fc8ff',
  '#62ffd0',
  '#ffb27d',
  '#38d9ff',
  '#ff9a5c',
  '#8ee06a',
  '#ff77d1',
  '#cbd5e1',
  '#9ed8ff',
];
