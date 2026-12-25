// Dry-runs the Tauri updater signing and verification path with a temporary
// keypair and a copy of the built NSIS installer. No key is written to the repo.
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
  `Cove-${version}-setup.exe`,
);
const installer = path.resolve(repoRoot, argValue('--installer') || defaultInstaller);
if (!fs.existsSync(installer)) {
  throw new Error(`Prepared installer not found: ${installer}. Run prepare-rust-desktop-release.mjs first.`);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd || repoRoot,
    encoding: 'utf8',
    env: { ...process.env, ...options.env },
    shell: process.platform === 'win32',
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    status: result.status ?? 1,
    signal: result.signal,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    error: result.error,
  };
}

function output(result) {
  return [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n');
}

function mustPass(label, command, args, options) {
  const result = run(command, args, options);
  if (result.error || result.status !== 0) {
    throw new Error(`${label} failed\n${result.error ? `${result.error.message}\n` : ''}${output(result)}`);
  }
  return result;
}

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cove-signing-dry-run-'));
try {
  const keyPath = path.join(tempDir, 'dry-run.key');
  const otherKeyPath = path.join(tempDir, 'other.key');
  const signedInstaller = path.join(tempDir, `Cove-${version}-setup.exe`);
  const signaturePath = `${signedInstaller}.sig`;
  const tamperedInstaller = path.join(tempDir, `tampered-Cove-${version}-setup.exe`);

  mustPass(
    'Tauri key generation',
    'npx',
    ['--yes', '@tauri-apps/cli@2', 'signer', 'generate', '-w', keyPath, '--password=', '--ci'],
    { cwd: desktopDir, env: { CI: '1' } },
  );
  mustPass(
    'second Tauri key generation',
    'npx',
    ['--yes', '@tauri-apps/cli@2', 'signer', 'generate', '-w', otherKeyPath, '--password=', '--ci'],
    { cwd: desktopDir, env: { CI: '1' } },
  );
  const publicKeyPath = `${keyPath}.pub`;
  const otherPublicKeyPath = `${otherKeyPath}.pub`;
  const privateKey = fs.readFileSync(keyPath, 'utf8');
  const publicKey = fs.readFileSync(publicKeyPath, 'utf8');
  const otherPublicKey = fs.readFileSync(otherPublicKeyPath, 'utf8');
  console.log('ok   generated temporary Tauri key pairs');

  fs.copyFileSync(installer, signedInstaller);
  mustPass(
    'Tauri signer sign',
    'npx',
    ['--yes', '@tauri-apps/cli@2', 'signer', 'sign', '--app-version', version, signedInstaller],
    {
      cwd: desktopDir,
      env: {
        TAURI_SIGNING_PRIVATE_KEY: privateKey,
        TAURI_SIGNING_PRIVATE_KEY_PASSWORD: '',
      },
    },
  );
  if (!fs.existsSync(signaturePath) || fs.statSync(signaturePath).size === 0) {
    throw new Error('Tauri signer sign did not write a non-empty .sig file');
  }
  console.log('ok   signed a copy of the built installer with a temporary Tauri key');

  const verifyBaseArgs = [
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
    signedInstaller,
    '--signature',
    signaturePath,
  ];
  const verify = (extraArgs, extraEnv) =>
    run('cargo', [...verifyBaseArgs, ...extraArgs], {
      env: { TAURI_SIGNING_PUBLIC_KEY: publicKey, ...extraEnv },
    });
  const good = verify(['--version', version], {});
  if (good.error || good.status !== 0) {
    throw new Error(`valid Tauri signature was rejected\n${good.error?.message || output(good)}`);
  }
  if (!good.stdout.includes(`Tauri signature is valid for Cove-${version}-setup.exe`)) {
    throw new Error(`unexpected verifier output\n${output(good)}`);
  }
  console.log('ok   verifier accepted the Tauri signature, file name and version');

  const wrongVersion = verify(['--version', '9.9.9'], {});
  if (!wrongVersion.error && wrongVersion.status === 0) {
    throw new Error('verifier accepted the wrong app version');
  }
  if (wrongVersion.error || !output(wrongVersion).includes('does not match expected 9.9.9')) {
    throw new Error(`wrong-version check failed\n${wrongVersion.error?.message || output(wrongVersion)}`);
  }

  const wrongKey = verify(['--version', version], { TAURI_SIGNING_PUBLIC_KEY: otherPublicKey });
  if (!wrongKey.error && wrongKey.status === 0) {
    throw new Error('verifier accepted a different public key');
  }
  if (wrongKey.error || !output(wrongKey).includes('Tauri signature verification failed')) {
    throw new Error(`wrong-key check failed\n${wrongKey.error?.message || output(wrongKey)}`);
  }

  const tamperedBytes = fs.readFileSync(signedInstaller);
  tamperedBytes[Math.floor(tamperedBytes.length / 2)] ^= 0xff;
  fs.writeFileSync(tamperedInstaller, tamperedBytes);
  const tampered = run(
    'cargo',
    [
      ...verifyBaseArgs.map((value) => (value === signedInstaller ? tamperedInstaller : value)),
      '--version',
      version,
    ],
    { env: { TAURI_SIGNING_PUBLIC_KEY: publicKey } },
  );
  if (!tampered.error && tampered.status === 0) {
    throw new Error('verifier accepted a tampered installer');
  }
  if (tampered.error || !output(tampered).includes('Tauri signature verification failed')) {
    throw new Error(`tampered-file check failed\n${tampered.error?.message || output(tampered)}`);
  }
  console.log('ok   verifier rejected the wrong version, wrong key and tampered installer');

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
