// Prepares the Tauri NSIS build for the GitHub release and the site download:
// renames Cove_<version>_x64-setup.exe to Cove-<version>-setup.exe, renames its
// Tauri updater .sig when present, and writes latest.yml with the base64
// SHA-512 and byte size that the Rust updater reads.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
const version = argValue('--version', tauri.version);
if (!version || typeof version !== 'string') {
  throw new Error('Could not read the desktop version from tauri.conf.json');
}
if (cargoVersion && cargoVersion !== version) {
  throw new Error(`Version mismatch: Cargo.toml has ${cargoVersion}, tauri.conf.json has ${version}`);
}

const requireSignature = process.argv.includes('--require-signature');
const defaultOut = path.join(repoRoot, 'rust/target/release/bundle/nsis');
const outDir = path.resolve(repoRoot, argValue('--out', defaultOut));
const installerArg = argValue('--installer', '');
const source = installerArg
  ? path.resolve(repoRoot, installerArg)
  : path.join(outDir, `Cove_${version}_x64-setup.exe`);
const name = `Cove-${version}-setup.exe`;
const target = path.join(outDir, name);
const sourceSig = `${source}.sig`;
const targetSig = `${target}.sig`;

fs.mkdirSync(outDir, { recursive: true });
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
  `  - url: ${name}`,
  `    sha512: ${sha512}`,
  `    size: ${size}`,
  `path: ${name}`,
  `sha512: ${sha512}`,
  `releaseDate: '${releaseDate}'`,
  '',
].join('\n');
const feed = path.join(outDir, 'latest.yml');
fs.writeFileSync(feed, latest, 'utf8');

console.log(`prepared ${target}`);
if (hasSignature) console.log(`prepared ${targetSig}`);
console.log(`wrote ${feed} (${version}, ${size} bytes)`);
