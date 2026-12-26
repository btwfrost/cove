// Prepares the Tauri NSIS build for the GitHub release and the site download:
// renames "Cove Rust Preview_<version>_x64-setup.exe" to
// Cove-Rust-Preview-<version>-setup.exe, renames its Tauri updater .sig when
// present, and writes latest.yml with the base64 SHA-512 and byte size that the
// Rust updater reads. With --rolling it also writes the rolling update feed
// (stable Cove-Rust-Preview-setup.exe name) for the rust-latest pre-release.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readVersions } from './versions.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function argValue(name, fallback) {
  const exact = process.argv.indexOf(name);
  if (exact >= 0 && process.argv[exact + 1]) return process.argv[exact + 1];
  const prefixed = process.argv.find((value) => value.startsWith(`${name}=`));
  if (prefixed) return prefixed.slice(name.length + 1);
  return fallback;
}

const desktopDir = path.join(repoRoot, 'rust/crates/cove-desktop');
const tauri = JSON.parse(fs.readFileSync(path.join(desktopDir, 'tauri.conf.json'), 'utf8'));
const cargo = fs.readFileSync(path.join(desktopDir, 'Cargo.toml'), 'utf8');
const cargoVersion = cargo.match(/^\s*version\s*=\s*"([^"]+)"/m)?.[1];
const versions = readVersions();
const version = argValue('--version', versions.rustDesktop);
if (!version || typeof version !== 'string') {
  throw new Error('Could not read the Rust preview version from version.json');
}
if (tauri.version !== version) {
  throw new Error(
    `Version mismatch: tauri.conf.json has ${tauri.version}, version.json has ${versions.rustDesktop}. Run npm run version:sync.`,
  );
}
if (!cargoVersion || cargoVersion !== version) {
  throw new Error(
    `Version mismatch: Cargo.toml has ${cargoVersion ?? '(missing)'}, version.json has ${version}. Run npm run version:sync.`,
  );
}

const requireSignature = process.argv.includes('--require-signature');
const rollingOnly = process.argv.includes('--rolling');
const defaultOut = path.join(repoRoot, 'rust/target/release/bundle/nsis');
const outDir = path.resolve(repoRoot, argValue('--out', defaultOut));
const installerArg = argValue('--installer', '');

const name = `Cove-Rust-Preview-${version}-setup.exe`;
const target = installerArg ? path.resolve(repoRoot, installerArg) : path.join(outDir, name);
const targetSig = `${target}.sig`;
const rollingName = 'Cove-Rust-Preview-setup.exe';

function writeFeed(feedPath, fileName) {
  const bytes = fs.readFileSync(target);
  if (bytes.length === 0 || bytes[0] !== 0x4d || bytes[1] !== 0x5a) {
    throw new Error(`Installer is not a Windows executable: ${target}`);
  }
  const sha512 = createHash('sha512').update(bytes).digest('base64');
  const size = bytes.length;
  const releaseDate = new Date().toISOString();
  const latest = [
    `version: ${version}`,
    'files:',
    `  - url: ${fileName}`,
    `    sha512: ${sha512}`,
    `    size: ${size}`,
    `path: ${fileName}`,
    `sha512: ${sha512}`,
    `releaseDate: '${releaseDate}'`,
    '',
  ].join('\n');
  fs.writeFileSync(feedPath, latest, 'utf8');
  return { size };
}

fs.mkdirSync(outDir, { recursive: true });

if (rollingOnly) {
  if (!fs.existsSync(target)) {
    throw new Error(`Prepared installer not found: ${target}. Run prepare-rust-desktop-release.mjs first.`);
  }
  const rollingDir = path.join(outDir, 'rolling');
  fs.mkdirSync(rollingDir, { recursive: true });
  fs.copyFileSync(target, path.join(rollingDir, rollingName));
  const feed = path.join(rollingDir, 'latest.yml');
  const { size } = writeFeed(feed, rollingName);
  console.log(`prepared rolling ${path.join(rollingDir, rollingName)}`);
  console.log(`wrote ${feed} (${version}, ${size} bytes)`);
  process.exit(0);
}

const source = installerArg
  ? target
  : path.join(
      outDir,
      [
        `Cove Rust Preview_${version}_x64-setup.exe`,
        `Cove_${version}_x64-setup.exe`,
      ].find((candidate) => fs.existsSync(path.join(outDir, candidate))) ??
        `Cove Rust Preview_${version}_x64-setup.exe`,
    );
const sourceSig = `${source}.sig`;

if (source !== target) {
  if (!fs.existsSync(source)) {
    throw new Error(`Tauri NSIS installer not found: ${source}`);
  }
  if (fs.existsSync(target)) fs.rmSync(target, { force: true });
  fs.renameSync(source, target);
  if (fs.existsSync(sourceSig)) {
    if (fs.existsSync(targetSig)) fs.rmSync(targetSig, { force: true });
    fs.renameSync(sourceSig, targetSig);
  }
}
const hasSignature = fs.existsSync(targetSig) && fs.statSync(targetSig).size > 0;
if (requireSignature && !hasSignature) {
  throw new Error(`Tauri updater signature not found or empty: ${targetSig}`);
}

const feed = path.join(outDir, 'latest.yml');
const { size } = writeFeed(feed, name);
console.log(`prepared ${target}`);
if (hasSignature) console.log(`prepared ${targetSig}`);
console.log(`wrote ${feed} (${version}, ${size} bytes)`);
