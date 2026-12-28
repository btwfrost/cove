/**
 * Renders the brand SVGs into the PNG sizes browsers want.
 * Run with: npm run icons
 */
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

const root = path.resolve(import.meta.dirname, '..');
const brand = path.join(root, 'brand');
const out = path.join(root, 'public');

// public/og.png is the landing-page social card and is kept as a curated
// screenshot, so it is not rendered here. brand/cove-og.svg is the vector
// source for that card if a plain card is needed. This script also writes the
// theme favicons under public/icon-themes/ from shared/coveConfig.json.
const jobs = [
  { from: 'cove-icon.svg', to: 'icon-192.png', size: 192 },
  { from: 'cove-icon.svg', to: 'icon-512.png', size: 512 },
  { from: 'cove-icon.svg', to: 'icon-maskable-512.png', size: 512 },
  { from: 'cove-icon.svg', to: 'apple-touch-icon.png', size: 180 },
];

for (const job of jobs) {
  const source = fs.readFileSync(path.join(brand, job.from));
  const image = sharp(source, { density: 384 });
  const meta = await image.metadata();
  const width = job.size;
  const height = job.size;
  await sharp(source, { density: 384 })
    .resize(width, height, { fit: 'fill' })
    .png({ compressionLevel: 9 })
    .toFile(path.join(out, job.to));
  console.log(`wrote public/${job.to} (${width}x${height}) from ${job.from} ${meta.width}x${meta.height}`);
}

// Theme favicons: the same Cove mark with the icon palette picked in Appearance.
const config = JSON.parse(fs.readFileSync(path.join(root, 'shared/coveConfig.json'), 'utf8'));
const themeOut = path.join(out, 'icon-themes');
fs.mkdirSync(themeOut, { recursive: true });
for (const [id, theme] of Object.entries(config.themeDetails)) {
  const c = theme.icon;
  if (!c) throw new Error(`theme ${id} has no icon palette`);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64" role="img" aria-label="Cove">
  <defs>
    <linearGradient id="g" x1="2" y1="2" x2="62" y2="62" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="${c.from}"/>
      <stop offset="0.5" stop-color="${c.mid}"/>
      <stop offset="1" stop-color="${c.to}"/>
    </linearGradient>
  </defs>
  <rect x="2" y="2" width="60" height="60" rx="13" fill="url(#g)"/>
  <path d="M14 3 H52 L22 61 H13 Q3 61 3 51 V13 Q3 3 13 3 Z" fill="#ffffff" fill-opacity="0.18"/>
  <rect x="2" y="2" width="60" height="60" rx="13" fill="none" stroke="${c.ink}" stroke-opacity="0.55" stroke-width="1.5"/>
  <path d="M8.5 49.5 L49.5 8.5" stroke="#ffffff" stroke-opacity="0.16" stroke-width="1.5"/>
  <g fill="${c.ink}" transform="translate(32 32) scale(0.072) translate(-256 -256)">
    <rect x="84" y="171" width="56" height="170" rx="18"/>
    <rect x="180" y="131" width="56" height="250" rx="18"/>
    <rect x="276" y="106" width="56" height="300" rx="18"/>
    <rect x="372" y="151" width="56" height="210" rx="18"/>
  </g>
  <path d="M12 12 H24" stroke="${c.tick}" stroke-width="2.5"/>
</svg>
`;
  fs.writeFileSync(path.join(themeOut, `${id}.svg`), svg, 'utf8');
}
console.log(`wrote ${Object.keys(config.themeDetails).length} public/icon-themes/*.svg files`);

// Tray icons: the same mark as a 32 px PNG for the Windows notification area.
// Electron reads them from resources/tray; Rust Preview embeds them at compile
// time so the tray icon follows the App icon choice in Settings.
const trayDirs = [
  path.join(root, 'desktop', 'build', 'tray'),
  path.join(root, 'rust', 'crates', 'cove-desktop', 'icons', 'tray'),
];
for (const dir of trayDirs) fs.mkdirSync(dir, { recursive: true });
for (const [id, theme] of Object.entries(config.themeDetails)) {
  const c = theme.icon;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <defs>
    <linearGradient id="g" x1="8" y1="4" x2="56" y2="60" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="${c.from}"/>
      <stop offset="0.5" stop-color="${c.mid}"/>
      <stop offset="1" stop-color="${c.to}"/>
    </linearGradient>
  </defs>
  <rect x="2" y="2" width="60" height="60" rx="13" fill="url(#g)"/>
  <rect x="2" y="2" width="60" height="60" rx="13" fill="none" stroke="${c.ink}" stroke-opacity="0.55" stroke-width="1.5"/>
  <path d="M8.5 49.5 L49.5 8.5" stroke="#ffffff" stroke-opacity="0.16" stroke-width="1.5"/>
  <g fill="${c.ink}" transform="translate(32 32) scale(0.072) translate(-256 -256)">
    <rect x="84" y="171" width="56" height="170" rx="18"/>
    <rect x="180" y="131" width="56" height="250" rx="18"/>
    <rect x="276" y="106" width="56" height="300" rx="18"/>
    <rect x="372" y="151" width="56" height="210" rx="18"/>
  </g>
  <path d="M12 12 H24" stroke="${c.tick}" stroke-width="2.5"/>
</svg>
`;
  const png = await sharp(Buffer.from(svg), { density: 384 })
    .resize(32, 32, { fit: 'fill' })
    .png({ compressionLevel: 9 })
    .toBuffer();
  for (const dir of trayDirs) fs.writeFileSync(path.join(dir, `${id}.png`), png);
}
console.log(
  `wrote ${Object.keys(config.themeDetails).length} tray icons for Electron and Rust Preview`,
);
