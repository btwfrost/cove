// Staging voice CLI credential and port parsing.
import { STAGING_APP, STAGING_REMOTE_PORT, STAGING_SECRET_NAMES } from './staging-voice-constants.mjs';

export function parseRemotePort(raw) {
  const value = Number(raw ?? String(STAGING_REMOTE_PORT));
  if (!Number.isInteger(value) || value <= 0 || value >= 65536) {
    throw new Error('STAGING_APP_PORT must be a valid TCP port.');
  }
  return value;
}

function sessionCookie(env, name) {
  const value = String(env[name] ?? '').trim();
  return value.includes('=') ? value : `cove_session=${value}`;
}

export function readStagingCredentials(env = process.env) {
  if (
    env.STAGING_CONFIRM !== STAGING_APP ||
    STAGING_SECRET_NAMES.some((name) => !String(env[name] ?? '').trim())
  ) {
    throw new Error(
      'Set STAGING_CONFIRM=cove-staging-voice and all STAGING_COOKIE_A, STAGING_COOKIE_B, STAGING_VOICE_CHANNEL, STAGING_BUS_SECRET values.',
    );
  }
  const secret = String(env.STAGING_BUS_SECRET).trim();
  const channel = String(env.STAGING_VOICE_CHANNEL).trim();
  const cookies = [sessionCookie(env, 'STAGING_COOKIE_A'), sessionCookie(env, 'STAGING_COOKIE_B')];
  if (secret.length < 16 || cookies[0] === cookies[1] || !/^[0-9a-f-]{36}$/i.test(channel)) {
    throw new Error('Staging needs a valid bus secret, two distinct session cookies and a voice channel UUID.');
  }
  return { secret, channel, cookies };
}
