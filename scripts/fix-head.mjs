// Vite writes the entry script before the stylesheet and the module preloads.
// The browser then finds the biggest file first and the CSS late. This script
// puts the CSS and the preloads first, which shortens the first paint.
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

fs.writeFileSync(file, html);
console.log(`fix-head: moved ${styleTags.length} stylesheet and ${preloadTags.length} preloads above the script`);
