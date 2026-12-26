// One source for release versions. Edit version.json, run
// `npm run version:sync`, build the installers, then run
// `npm run version:check`. CI runs the same check.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readVersionSource } from '../server/versionSource.mjs';

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const VERSION_FILE = path.join(repoRoot, 'version.json');

export function readVersions() {
  return readVersionSource(VERSION_FILE);
}

function readText(relative) {
  return fs.readFileSync(path.join(repoRoot, relative), 'utf8');
}

function replaceOne(source, pattern, version, label) {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  const matches = source.match(new RegExp(pattern.source, flags));
  if (!matches || matches.length !== 1) {
    throw new Error(`${label}: expected one version field, found ${matches?.length ?? 0}`);
  }
  return source.replace(pattern, (_match, before, after) => `${before}${version}${after}`);
}

function jsonVersionTarget(relative, version, ok) {
  return {
    file: relative,
    update(text) {
      const next = replaceOne(
        text,
        /^( +"version":\s*")[^"]+(")/m,
        version,
        relative,
      );
      const parsed = JSON.parse(next);
      if (!ok(parsed)) throw new Error(`${relative}: version did not update`);
      return next;
    },
  };
}

function packageLockTarget(relative, version) {
  return {
    file: relative,
    update(text) {
      let next = replaceOne(text, /^(  "version":\s*")[^"]+(")/m, version, `${relative} top-level`);
      next = replaceOne(
        next,
        /("packages":\s*\{\s*"":\s*\{\s*"name":\s*"[^"]+",\s*"version":\s*")[^"]+(")/,
        version,
        `${relative} root package`,
      );
      const parsed = JSON.parse(next);
      if (parsed.version !== version || parsed.packages?.['']?.version !== version) {
        throw new Error(`${relative}: lock version did not update`);
      }
      return next;
    },
  };
}

function versionTargets(versions) {
  return [
    jsonVersionTarget(
      'package.json',
      versions.desktop,
      (data) => data.version === versions.desktop,
    ),
    packageLockTarget('package-lock.json', versions.desktop),
    jsonVersionTarget(
      'desktop/package.json',
      versions.desktop,
      (data) => data.version === versions.desktop,
    ),
    packageLockTarget('desktop/package-lock.json', versions.desktop),
    jsonVersionTarget(
      'rust/crates/cove-desktop/tauri.conf.json',
      versions.rustDesktop,
      (data) => data.version === versions.rustDesktop,
    ),
    {
      file: 'rust/crates/cove-desktop/Cargo.toml',
      update: (text) =>
        replaceOne(
          text,
          /(^\[package\][\s\S]*?^version\s*=\s*")[^"]+(")/m,
          versions.rustDesktop,
          'rust/crates/cove-desktop/Cargo.toml',
        ),
    },
    {
      file: 'rust/Cargo.lock',
      update: (text) =>
        replaceOne(
          text,
          /(\[\[package\]\]\r?\nname = "cove-desktop"\r?\nversion = ")[^"]+(")/,
          versions.rustDesktop,
          'rust/Cargo.lock',
        ),
    },
  ];
}

function checkSources(versions) {
  const problems = [];
  const requireText = (relative, fragment, message) => {
    if (!readText(relative).includes(fragment)) problems.push(`${relative}: ${message}`);
  };
  requireText(
    'server/versionSource.mjs',
    "new URL('../version.json', import.meta.url)",
    'must read version.json',
  );
  requireText(
    'server/pages.mjs',
    "from './versionSource.mjs'",
    'must use the shared version reader',
  );
  requireText(
    'server/pages.mjs',
    'file: `Cove-${VERSIONS.desktop}-setup.exe`',
    'installer fallback must use VERSIONS.desktop',
  );
  requireText(
    'server/pages.mjs',
    'version: VERSIONS.rustDesktop',
    'RUST_PREVIEW must use VERSIONS.rustDesktop',
  );
  requireText(
    'server/http/downloads.mjs',
    '`Cove-${VERSIONS.desktop}-setup.exe`',
    'download fallback must use VERSIONS.desktop',
  );
  requireText(
    'rust/crates/cove-server/build.rs',
    'version.json',
    'must read root version.json',
  );
  requireText(
    'rust/crates/cove-server/src/config.rs',
    'env!("COVE_DESKTOP_VERSION")',
    'desktop fallback must come from version.json',
  );
  requireText(
    'rust/crates/cove-server/src/config.rs',
    'pub(crate) const DESKTOP_FALLBACK_VERSION',
    'shared desktop fallback constant is missing',
  );
  requireText(
    'rust/crates/cove-server/src/public_site.rs',
    'crate::config::DESKTOP_FALLBACK_VERSION',
    'installer fallback must use the desktop fallback constant',
  );
  requireText(
    'rust/crates/cove-server/src/public_site.rs',
    '"/../../../desktop/builds/latest.yml"',
    'must read desktop/builds/latest.yml from the repository root',
  );
  requireText(
    'rust/crates/cove-server/src/config.rs',
    'env!("COVE_RUST_DESKTOP_VERSION")',
    'Rust preview version must come from version.json',
  );
  requireText(
    'rust/crates/cove-server/src/config.rs',
    'pub(crate) const RUST_PREVIEW_VERSION',
    'Rust preview version constant is missing',
  );
  requireText(
    'rust/crates/cove-server/src/public_fragments/download.html',
    '__RUST_VERSION__',
    'download page must use the Rust preview placeholder',
  );
  requireText(
    'rust/crates/cove-server/src/public_site.rs',
    '.replace("__RUST_VERSION__", crate::config::RUST_PREVIEW_VERSION)',
    'download page must fill the Rust preview placeholder',
  );
  requireText(
    'rust/crates/cove-desktop/src/app.rs',
    'env!("CARGO_PKG_VERSION")',
    'desktop bridge fallback must use the crate version',
  );

  for (const [relative, pattern, message] of [
    [
      'server/http/downloads.mjs',
      /Cove-\d+(?:\.\d+)+-setup\.exe/,
      'must not hardcode an installer version',
    ],
    [
      'rust/crates/cove-server/src/public_site.rs',
      /Cove-\d+(?:\.\d+)+-setup\.exe/,
      'must not hardcode a fallback installer version',
    ],
    [
      'rust/crates/cove-server/tests/ui.rs',
      /releases\/download\/v\d+\.\d+\/Cove-\d+\.\d+-setup\.exe/,
      'download redirect test must read version.json',
    ],
  ]) {
    const match = pattern.exec(readText(relative));
    if (match) problems.push(`${relative}: ${message} (${match[0]})`);
  }

  const manifest = readText('desktop/builds/latest.yml');
  const manifestVersion = /^version:\s*['"]?([^'"\s]+)/m.exec(manifest)?.[1];
  if (manifestVersion !== versions.desktop) {
    problems.push(
      `desktop/builds/latest.yml version ${manifestVersion ?? '(missing)'} must match version.json desktop ${versions.desktop}`,
    );
  }
  const file = `Cove-${versions.desktop}-setup.exe`;
  if (!manifest.includes(`url: ${file}`) || !manifest.includes(`path: ${file}`)) {
    problems.push(`desktop/builds/latest.yml must point at ${file}`);
  }
  for (const name of [file, `${file}.blockmap`]) {
    if (!fs.existsSync(path.join(repoRoot, 'desktop/builds', name))) {
      problems.push(`desktop/builds/${name} is missing`);
    }
  }
  return problems;
}

export function checkVersions() {
  const versions = readVersions();
  const problems = [];
  for (const target of versionTargets(versions)) {
    const current = readText(target.file);
    let expected;
    try {
      expected = target.update(current);
    } catch (error) {
      problems.push(error.message);
      continue;
    }
    if (current !== expected) {
      problems.push(`${target.file} is out of date with version.json. Run npm run version:sync.`);
    }
  }
  problems.push(...checkSources(versions));
  if (problems.length > 0) {
    for (const problem of problems) console.error(`version check: ${problem}`);
    throw new Error(`Version check failed with ${problems.length} problem(s).`);
  }
  console.log(
    `Version sources match desktop ${versions.desktop} and rustDesktop ${versions.rustDesktop}.`,
  );
  return versions;
}

export function syncVersions() {
  const versions = readVersions();
  const changed = [];
  for (const target of versionTargets(versions)) {
    const current = readText(target.file);
    const expected = target.update(current);
    if (current !== expected) {
      fs.writeFileSync(path.join(repoRoot, target.file), expected, 'utf8');
      changed.push(target.file);
    }
  }
  console.log(
    changed.length > 0
      ? `Updated ${changed.join(', ')} from version.json.`
      : 'All version copies already match version.json.',
  );
  return { versions, changed };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2] ?? 'check';
  try {
    if (mode === 'sync') syncVersions();
    else if (mode === 'check') checkVersions();
    else {
      console.error('usage: node scripts/versions.mjs [sync|check]');
      process.exit(2);
    }
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
