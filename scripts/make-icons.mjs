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

const jobs = [
  { from: 'cove-icon.svg', to: 'icon-192.png', size: 192 },
  { from: 'cove-icon.svg', to: 'icon-512.png', size: 512 },
  { from: 'cove-icon.svg', to: 'icon-maskable-512.png', size: 512 },
  { from: 'cove-icon.svg', to: 'apple-touch-icon.png', size: 180 },
  { from: 'cove-og.svg', to: 'og.png', size: 1200 },
];

for (const job of jobs) {
  const source = fs.readFileSync(path.join(brand, job.from));
  const image = sharp(source, { density: 384 });
  const meta = await image.metadata();
  const width = job.to === 'og.png' ? 1200 : job.size;
  const height = job.to === 'og.png' ? 630 : job.size;
  await sharp(source, { density: 384 })
    .resize(width, height, { fit: 'fill' })
    .png({ compressionLevel: 9 })
    .toFile(path.join(out, job.to));
  console.log(`wrote public/${job.to} (${width}x${height}) from ${job.from} ${meta.width}x${meta.height}`);
}
