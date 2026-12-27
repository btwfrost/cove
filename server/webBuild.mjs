// The current web build id from the app shell. Vite names the entry file after
// its content hash, and scripts/fix-head.mjs writes that id into index.html and
// the service worker. Open apps compare it with the build they loaded.
import fs from 'node:fs';
import path from 'node:path';

export function readWebBuild(dist = path.join(process.cwd(), 'dist')) {
  try {
    const html = fs.readFileSync(path.join(dist, 'index.html'), 'utf8');
    return /<meta\s+name=["']cove-build["']\s+content=["']([^"']+)["']/i.exec(html)?.[1] ?? null;
  } catch {
    return null;
  }
}
