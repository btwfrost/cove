// Reads and validates the root version.json, the one release version source
// used by the Node server, the version scripts and the download routes.
import fs from 'node:fs';

const VERSION_KEYS = ['desktop', 'rustDesktop'];
const VERSION_PATTERN = /^\d+(?:\.\d+){1,3}$/;

export const VERSION_FILE_URL = new URL('../version.json', import.meta.url);

export function readVersionSource(file = VERSION_FILE_URL) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`Read version.json: ${error.message}`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('version.json must be a JSON object');
  }
  const keys = Object.keys(data).sort().join(',');
  if (keys !== VERSION_KEYS.slice().sort().join(',')) {
    throw new Error('version.json must have exactly "desktop" and "rustDesktop"');
  }
  for (const key of VERSION_KEYS) {
    if (typeof data[key] !== 'string' || !VERSION_PATTERN.test(data[key])) {
      throw new Error(`version.json ${key} must be a dotted version`);
    }
  }
  return { desktop: data.desktop, rustDesktop: data.rustDesktop };
}
