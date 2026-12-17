// Staging database helpers: stale test data cleanup, counts and identity guard.
import { readFileSync } from 'node:fs';
import { parseJsonLine } from './staging-voice-shared.mjs';
import { execNode } from './staging-voice-fly.mjs';
import { PRODUCTION_APP, STAGING_APP } from './staging-voice-constants.mjs';

const remoteScript = (name) => readFileSync(new URL(`./${name}`, import.meta.url), 'utf8');
const CLEAN_SCRIPT = remoteScript('staging-voice-remote-clean.mjs');
const COUNT_SCRIPT = remoteScript('staging-voice-remote-count.mjs');
const DB_IDENTITY_SCRIPT = remoteScript('staging-voice-remote-db-id.mjs');

export function cleanStaleData(options, app = STAGING_APP) {
  const result = execNode(options, app, CLEAN_SCRIPT, 'cove-staging-clean.mjs');
  if (result.status !== 0) throw new Error('Cannot clean stale staging test data over Fly.');
  const data = parseJsonLine(result.stdout, 'Cannot read the stale staging cleanup result.');
  if ((data.after?.users ?? 0) > 0 || (data.after?.guilds ?? 0) > 0) {
    throw new Error('Stale staging test data was not fully removed.');
  }
  return data;
}

export function countStaleData(options, app = STAGING_APP) {
  const result = execNode(options, app, COUNT_SCRIPT, 'cove-staging-count.mjs');
  if (result.status !== 0) throw new Error('Cannot verify staging test data removal over Fly.');
  return parseJsonLine(result.stdout, 'Cannot read the staging test data count.');
}

export function databaseIdentity(options, app) {
  const result = execNode(options, app, DB_IDENTITY_SCRIPT, 'cove-staging-db-id.mjs');
  const label = app === STAGING_APP ? 'staging' : 'production';
  if (result.status !== 0) throw new Error(`Cannot read the ${label} database identity over Fly.`);
  const hash = String(result.stdout).trim().split(/\r?\n/).filter(Boolean).at(-1) ?? '';
  if (!/^[a-f0-9]{64}$/.test(hash)) {
    throw new Error(`Cannot read the ${label} database identity over Fly.`);
  }
  return hash;
}

function productionOptions(options) {
  const token = options.env?.FLY_PRODUCTION_API_TOKEN;
  if (!token) return options;
  return { ...options, env: { ...options.env, FLY_API_TOKEN: token } };
}

function expectedProductionIdentity(options) {
  const raw = String(options.env?.PRODUCTION_DB_IDENTITY_HASH ?? '').trim().toLowerCase();
  if (!raw) return null;
  if (!/^[a-f0-9]{64}$/.test(raw)) {
    throw new Error('Cannot verify that staging uses a separate database from production: PRODUCTION_DB_IDENTITY_HASH must be a 64-character SHA-256 hex value.');
  }
  return raw;
}

export function assertSeparateDatabase(options) {
  const staging = databaseIdentity(options, STAGING_APP);
  const expected = expectedProductionIdentity(options);
  let production;
  if (expected) {
    production = expected;
  } else {
    try {
      production = databaseIdentity(productionOptions(options), PRODUCTION_APP);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Cannot verify that staging uses a separate database from production: ${detail}`);
    }
  }
  if (staging === production) {
    throw new Error('Staging database matches production database; refusing to run.');
  }
}
