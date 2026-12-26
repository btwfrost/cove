// Guards the one-click updater handoff and the Windows release metadata.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');
const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const main = read('desktop/main.js');
assert.match(
  main,
  /autoUpdater\.quitAndInstall\(true,\s*true\)/,
  'Restart now must install silently and reopen Cove',
);

const nsis = read('desktop/build/installer.nsh');
assert.match(
  nsis,
  /!macro preInit[\s\S]*\$\{isUpdated\}[\s\S]*SetSilent silent[\s\S]*!macroend/,
  'updater launches must switch the installer to silent mode',
);
assert.match(
  nsis,
  /!macro customInstall[\s\S]*\$\{isUpdated\}[\s\S]*\$\{Silent\}[\s\S]*ExecShellAsUser[\s\S]*!macroend/,
  'a silent update from an older app must reopen Cove',
);

const pkg = JSON.parse(read('desktop/package.json'));
assert.equal(pkg.build?.nsis?.include, 'build/installer.nsh', 'the NSIS hook must be configured');
const lock = JSON.parse(read('desktop/package-lock.json'));
assert.equal(lock.version, pkg.version, 'desktop package-lock version must match package.json');
assert.equal(lock.packages?.['']?.version, pkg.version, 'desktop lock root version must match');

const manifest = read('desktop/builds/latest.yml');
const manifestVersion = /^version:\s*['"]?([^'"\s]+)/m.exec(manifest)?.[1];
assert.equal(manifestVersion, pkg.version, 'latest.yml version must match desktop/package.json');
const versionPattern = escape(pkg.version);
assert.match(
  manifest,
  new RegExp(`url:\\s*Cove-${versionPattern}-setup\\.exe`),
  'latest.yml must point at the current installer',
);

const pages = read('server/pages.mjs');
assert.match(
  pages,
  new RegExp(`Cove-${versionPattern}-setup\\.exe`),
  'the download page fallback must name the current installer',
);
assert.match(
  pages,
  new RegExp(`version:\\s*'${versionPattern}'`),
  'the download page fallback version must match',
);

const changelog = read('CHANGELOG.md');
assert.match(changelog, new RegExp(`^## ${versionPattern}\\s*$`, 'm'), 'CHANGELOG must have this release');

console.log(`updater and release manifest checks passed for ${pkg.version}`);
