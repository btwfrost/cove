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
// screenshot, so only the app icons are rendered here. brand/cove-og.svg is
// the vector source for that card if a plain card is needed.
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
