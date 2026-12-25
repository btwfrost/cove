// Dry-runs the Tauri updater signing and verification path with temporary
// keypairs and a copy of the built NSIS installer. No key is written to the repo.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const desktopDir = path.join(repoRoot, 'rust/crates/cove-desktop');
const tauri = JSON.parse(fs.readFileSync(path.join(desktopDir, 'tauri.conf.json'), 'utf8'));
const version = String(tauri.version || '');
if (!version) throw new Error('Could not read the desktop version from tauri.conf.json');

function argValue(name) {
  const exact = process.argv.indexOf(name);
  if (exact >= 0 && process.argv[exact + 1]) return process.argv[exact + 1];
  const prefixed = process.argv.find((value) => value.startsWith(`${name}=`));
  return prefixed ? prefixed.slice(name.length + 1) : '';
}

const defaultInstaller = path.join(
  repoRoot,
  'rust/target/release/bundle/nsis',
  `Cove-Rust-Preview-${version}-setup.exe`,
);
const installer = path.resolve(repoRoot, argValue('--installer') || defaultInstaller);
if (!fs.existsSync(installer)) {
  throw new Error(`Prepared installer not found: ${installer}. Run prepare-rust-desktop-release.mjs first.`);
}

function findNpxCli() {
  const nodeDir = path.dirname(process.execPath);
  const candidates = [
    path.join(nodeDir, 'node_modules/npm/bin/npx-cli.js'),
    path.join(nodeDir, '../lib/node_modules/npm/bin/npx-cli.js'),
    process.env.npm_execpath ? path.join(path.dirname(process.env.npm_execpath), 'npx-cli.js') : '',
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate));
}

function npxInvocation(args) {
  const npxCli = findNpxCli();
  if (npxCli) return { command: process.execPath, args: [npxCli, ...args] };
  if (process.platform !== 'win32') return { command: 'npx', args };
  throw new Error('Could not find npx-cli.js next to Node. Install npm with Node and run again.');
}

function cargoCommand() {
  if (process.env.CARGO) return process.env.CARGO;
  if (process.platform === 'win32') {
    const homeCargo = path.join(os.homedir(), '.cargo', 'bin', 'cargo.exe');
    if (fs.existsSync(homeCargo)) return homeCargo;
  }
  return 'cargo';
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd || repoRoot,
    encoding: 'utf8',
    env: { ...process.env, ...options.env },
    shell: false,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) {
    return { status: 1, stdout: '', stderr: result.error.message };
  }
  return { status: result.status ?? 1, stdout: result.stdout || '', stderr: result.stderr || '' };
}

function output(result) {
  return [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n');
}

function mustPass(label, command, args, options) {
  const result = run(command, args, options);
  if (result.status !== 0) {
    throw new Error(`${label} failed\n${output(result)}`);
  }
  return result;
}

function verifyArgs(filePath, signaturePath) {
  return [
    'run',
    '--quiet',
    '--manifest-path',
    path.join(repoRoot, 'rust/Cargo.toml'),
    '-p',
    'cove-desktop',
    '--example',
    'verify-tauri-signature',
    '--',
    '--file',
    filePath,
    '--signature',
    signaturePath,
  ];
}

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cove-signing-dry-run-'));
try {
  const keyPath = path.join(tempDir, 'dry-run.key');
  const otherKeyPath = path.join(tempDir, 'other.key');
  const signedInstaller = path.join(tempDir, `Cove-Rust-Preview-${version}-setup.exe`);
  const signaturePath = `${signedInstaller}.sig`;
  const tamperedInstaller = path.join(tempDir, `tampered-Cove-Rust-Preview-${version}-setup.exe`);
  const renamedInstaller = path.join(tempDir, `renamed-Cove-Rust-Preview-${version}-setup.exe`);

  for (const targetKeyPath of [keyPath, otherKeyPath]) {
    const generate = npxInvocation([
      '--yes',
      '@tauri-apps/cli@2',
      'signer',
      'generate',
      '-w',
      targetKeyPath,
      '--password=',
      '--ci',
    ]);
    mustPass('Tauri key generation', generate.command, generate.args, {
      cwd: desktopDir,
      env: { CI: '1' },
    });
  }
  const privateKey = fs.readFileSync(keyPath, 'utf8');
  const publicKey = fs.readFileSync(`${keyPath}.pub`, 'utf8');
  const otherPublicKey = fs.readFileSync(`${otherKeyPath}.pub`, 'utf8');
  console.log('ok   generated temporary Tauri key pairs');

  fs.copyFileSync(installer, signedInstaller);
  const sign = npxInvocation([
    '--yes',
    '@tauri-apps/cli@2',
    'signer',
    'sign',
    '--app-version',
    version,
    signedInstaller,
  ]);
  mustPass('Tauri signer sign', sign.command, sign.args, {
    cwd: desktopDir,
    env: {
      TAURI_SIGNING_PRIVATE_KEY: privateKey,
      TAURI_SIGNING_PRIVATE_KEY_PASSWORD: '',
    },
  });
  if (!fs.existsSync(signaturePath) || fs.statSync(signaturePath).size === 0) {
    throw new Error('Tauri signer sign did not write a non-empty .sig file');
  }
  console.log('ok   signed a copy of the built installer with a temporary Tauri key');

  function verify(filePath, expectedVersion, publicKeyValue = publicKey) {
    return run(cargoCommand(), [...verifyArgs(filePath, signaturePath), '--version', expectedVersion], {
      env: { TAURI_SIGNING_PUBLIC_KEY: publicKeyValue },
    });
  }

  const good = verify(signedInstaller, version);
  if (good.status !== 0) {
    throw new Error(`valid Tauri signature was rejected\n${output(good)}`);
  }
  if (!good.stdout.includes(`Tauri signature is valid for Cove-Rust-Preview-${version}-setup.exe`)) {
    throw new Error(`unexpected verifier output\n${output(good)}`);
  }
  console.log('ok   verifier accepted the Tauri signature, file name and version');

  const wrongVersion = verify(signedInstaller, '9.9.9');
  if (wrongVersion.status === 0 || !output(wrongVersion).includes('does not match expected 9.9.9')) {
    throw new Error(`wrong-version check failed\n${output(wrongVersion)}`);
  }

  const wrongKey = verify(signedInstaller, version, otherPublicKey);
  if (wrongKey.status === 0 || !output(wrongKey).includes('Tauri signature verification failed')) {
    throw new Error(`wrong-key check failed\n${output(wrongKey)}`);
  }

  const tamperedBytes = fs.readFileSync(signedInstaller);
  tamperedBytes[Math.floor(tamperedBytes.length / 2)] ^= 0xff;
  fs.writeFileSync(tamperedInstaller, tamperedBytes);
  const tampered = verify(tamperedInstaller, version);
  if (tampered.status === 0 || !output(tampered).includes('Tauri signature verification failed')) {
    throw new Error(`tampered-file check failed\n${output(tampered)}`);
  }

  fs.copyFileSync(signedInstaller, renamedInstaller);
  const renamed = verify(renamedInstaller, version);
  if (renamed.status === 0 || !output(renamed).includes(`signature is for Cove-Rust-Preview-${version}-setup.exe`)) {
    throw new Error(`renamed-file check failed\n${output(renamed)}`);
  }
  console.log('ok   verifier rejected the wrong version, wrong key, tampered bytes and renamed file');

  const feedPath = path.join(path.dirname(installer), 'latest.yml');
  if (fs.existsSync(feedPath)) {
    const feed = fs.readFileSync(feedPath, 'utf8');
    const matches = [...feed.matchAll(/^sha512: (.+)$/gm)];
    if (!matches.length) throw new Error(`latest.yml has no checksum: ${feedPath}`);
    const expected = matches[matches.length - 1][1].trim();
    const actual = createHash('sha512').update(fs.readFileSync(installer)).digest('base64');
    if (expected !== actual) throw new Error('latest.yml SHA-512 does not match the built installer');
    console.log('ok   latest.yml SHA-512 matches the built installer');
  }
  console.log('Rust desktop signing dry-run passed');
} finally {
  try {
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error) {
    console.error(`warning: temporary signing folder was not removed: ${tempDir} (${error.message})`);
  }
}
