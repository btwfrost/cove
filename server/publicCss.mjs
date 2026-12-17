// One version string for public-pages.css, taken from the file contents.
// Every public page links /public-pages.css?v=<version>. The server only marks
// that exact version immutable; a bare /public-pages.css URL revalidates.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const candidates =
  process.env.NODE_ENV === 'production'
    ? [path.join(root, 'dist', 'public-pages.css'), path.join(root, 'public', 'public-pages.css')]
    : [path.join(root, 'public', 'public-pages.css'), path.join(root, 'dist', 'public-pages.css')];

let file = null;
let version = '1';
for (const candidate of candidates) {
  try {
    const body = fs.readFileSync(candidate);
    file = candidate;
    version = crypto.createHash('sha1').update(body).digest('hex').slice(0, 10);
    break;
  } catch {
    /* try the next copy */
  }
}

export const PUBLIC_CSS_FILE = file;
export const PUBLIC_CSS_VERSION = version;
export const PUBLIC_CSS_HREF = `/public-pages.css?v=${version}`;
