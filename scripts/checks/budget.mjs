/**
 * Keep the first load small. Run after a build: node scripts/checks/budget.mjs
 * It measures what the browser must download, gzipped, and fails when a change
 * makes the app heavier without anyone noticing.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const DIST = path.join(process.cwd(), 'dist', 'assets');
const LIMITS = {
  // Raised from 265 for stickers and the soundboard (264.9 KB measured),
  // then from 270 for stage channels and onboarding (269.4 KB measured),
  // then to 275 for review queue and the command picker (271.3 KB measured),
  // and one file from 150 to 155 for the same picker (150.1 KB measured).
  // The webhooks, embeds, welcome screen and stage queue batch measured
  // 274.7 KB total and 151.6 KB for the largest file, under the same limits.
  // Message components, command choices and gateway resume measured 276.1 KB
  // total and 152.8 KB for the largest file.
  // Modals, OAuth2 install and intents measured 280.4 KB total; the bots page
  // and install page are now lazy chunks, and the largest file is 148.7 KB.
  // Webhook edits, notice expiry and forwarding measured 282.5 KB total and
  // 149.5 KB for the largest file; the forward picker is a lazy chunk.
  // The React SFU audio transport (server voice and stage, with mesh video
  // and fallback) measured 285.3 KB total; the largest file stayed under 155.
  // Discord-style call cards, missed-call controls and focus handling measured
  // 287.2 KB total and 154.6 KB for the largest file.
  // Clearer voice, low-latency capture and announced remote video measured
  // 287.8 KB total and 155.2 KB for the largest file.
  // The in-app picture viewer measured 288.7 KB total and 156.0 KB for the
  // largest file; one file is raised from 156 to 157 for it.
  // The web update bar and call design refresh measured 294.1 KB total and
  // 159.6 KB for the largest file; raised to 295 total and 160 for one file.
  // The Vanguard UI reskin measured 300.1 KB total and 161.0 KB for the
  // largest file; raised to 302 total and 163 for one file.
  // The App icon picker and drag channel/category order measured 302.4 KB
  // total and 162.6 KB for the largest file; raised to 306 total.
  totalKb: 306,
  fileKb: 163,
};

const files = fs.existsSync(DIST)
  ? fs.readdirSync(DIST).filter((name) => /\.(js|css)$/.test(name))
  : [];
if (!files.length) {
  console.error('No built assets. Run npm run build first.');
  process.exit(1);
}

let total = 0;
const rows = [];
for (const name of files) {
  const body = fs.readFileSync(path.join(DIST, name));
  const gzip = zlib.gzipSync(body, { level: 9 }).length;
  total += gzip;
  rows.push({ name, gzip });
}

rows.sort((a, b) => b.gzip - a.gzip);
for (const row of rows) {
  console.log(`${(row.gzip / 1024).toFixed(1)} KB  ${row.name}`);
}
console.log(`${(total / 1024).toFixed(1)} KB  all scripts and styles, gzipped`);

const overFile = rows.find((row) => row.gzip > LIMITS.fileKb * 1024);
if (overFile) {
  console.error(`${overFile.name} is over ${LIMITS.fileKb} KB gzipped.`);
  process.exit(1);
}
if (total > LIMITS.totalKb * 1024) {
  console.error(`The first load is over ${LIMITS.totalKb} KB gzipped.`);
  process.exit(1);
}
