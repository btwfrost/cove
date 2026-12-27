// Vite writes the entry script before the stylesheet and the module preloads.
// The browser then finds the biggest file first and the CSS late. This script
// puts the CSS and the preloads first, which shortens the first paint.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const file = path.join(process.cwd(), 'dist', 'index.html');
let html = fs.readFileSync(file, 'utf8');

const scriptTag = html.match(/\n\s*<script type="module"[^>]*><\/script>/);
if (!scriptTag) {
  console.log('fix-head: no module script found, nothing to do');
  process.exit(0);
}

const styleTags = [...html.matchAll(/\n\s*<link rel="stylesheet"[^>]*>/g)].map((one) => one[0]);
const preloadTags = [...html.matchAll(/\n\s*<link rel="modulepreload"[^>]*>/g)].map((one) => one[0]);
if (styleTags.length === 0) {
  console.log('fix-head: no stylesheet found');
  process.exit(0);
}

html = html
  .replace(/\n\s*<link rel="stylesheet"[^>]*>/g, '')
  .replace(/\n\s*<link rel="modulepreload"[^>]*>/g, '')
  .replace(scriptTag[0], `\n${[...preloadTags, ...styleTags, scriptTag[0]].join('')}`);

// Hash every script and stylesheet named in the shell. A CSS-only change then
// also gets a new build id, so open apps learn about the update too.
const shellAssets = [...html.matchAll(/(?:src|href)="\/assets\/([A-Za-z0-9_.-]+)"/g)]
  .map((match) => match[1])
  .sort();
const buildId = shellAssets.length
  ? crypto.createHash('sha256').update(shellAssets.join('|')).digest('hex').slice(0, 10)
  : 'dev';
if (!html.includes('name="cove-build"')) {
  html = html.replace('</head>', `    <meta name="cove-build" content="${buildId}" />\n  </head>`);
}

const swFile = path.join(process.cwd(), 'dist', 'sw.js');
if (fs.existsSync(swFile)) {
  const sw = fs.readFileSync(swFile, 'utf8').replace(/__COVE_BUILD__/g, buildId);
  fs.writeFileSync(swFile, sw);
}

fs.writeFileSync(file, html);
console.log(
  `fix-head: moved ${styleTags.length} stylesheet and ${preloadTags.length} preloads above the script, build ${buildId}`,
);
