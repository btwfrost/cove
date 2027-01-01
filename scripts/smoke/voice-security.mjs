/**
 * Smoke checks for voice rooms, WebRTC relay config, Turnstile embeds,
 * security headers, cookie rules and the remaining realtime basics.
 */
import { buildIceServers } from '../../server/rtc.mjs';
import { verifyTurnstile } from '../../server/turnstile.mjs';

export async function runVoiceAndSecurity(ctx) {
  const {
    base,
    check,
    waitForEvent,
    alice,
    bob,
    aliceWs,
    bobWs,
    reg,
    regBob,
    guild,
    textChannel,
    voiceChannel,
  } = ctx;

  aliceWs.send(JSON.stringify({ type: 'voice:join', channelId: voiceChannel.id }));
  const voiceJoined = await alice.wait('voice:joined');
  check('voice join confirms with a peer list', Array.isArray(voiceJoined?.peers));

  bobWs.send(JSON.stringify({ type: 'voice:join', channelId: voiceChannel.id }));
  const bobJoined = await bob.wait('voice:joined');
  check('second peer sees the first in the room', bobJoined?.peers?.includes(reg.data.user.id));
  const aliceSawBob = await alice.wait('voice:join');
  check('room membership is broadcast', aliceSawBob?.userId === regBob.data.user.id);

  bobWs.send(
    JSON.stringify({
      type: 'rtc',
      to: reg.data.user.id,
      channelId: voiceChannel.id,
      data: { kind: 'offer', sdp: { type: 'offer', sdp: 'v=0' } },
    }),
  );
  const relayed = await alice.wait('rtc');
  check('webrtc offers are relayed', relayed?.from === regBob.data.user.id, JSON.stringify(relayed));

  // Switching rooms: the old room must be announced before the new join.
  const secondVoice = await alice.request('POST', `/guilds/${guild.id}/channels`, {
    name: 'Breakout',
    type: 'voice',
  });
  check('a second voice room can be created', secondVoice.status === 201);
  await bob.wait('channel:create'); // drain the broadcast so later checks see their own event

  bobWs.send(JSON.stringify({ type: 'voice:join', channelId: secondVoice.data.channel.id }));
  const switchOrder = await alice.waitOrdered('voice:leave', 'voice:join');
  check('switching rooms announces the leave first', Boolean(switchOrder), JSON.stringify(switchOrder));
  check(
    'the leave names the old room',
    switchOrder?.[0]?.channelId === voiceChannel.id && switchOrder?.[0]?.userId === regBob.data.user.id,
  );
  check('the join names the new room', switchOrder?.[1]?.channelId === secondVoice.data.channel.id);

  const switched = await bob.wait('voice:joined');
  check('the switching client gets a fresh peer list', Array.isArray(switched?.peers));

  const rtcConfig = await alice.request('GET', '/rtc-config');
  check(
    'rtc config returns STUN and a relay',
    rtcConfig.status === 200 && rtcConfig.data.iceServers?.length === 2,
    JSON.stringify(rtcConfig.data),
  );
  check(
    'cloudflare turn credentials reach the client',
    rtcConfig.data.provider === 'cloudflare' &&
      JSON.stringify(rtcConfig.data.iceServers).includes('turn:turn.cloudflare.com') &&
      rtcConfig.data.iceServers.some((server) => server.username === 'cf-user'),
    JSON.stringify(rtcConfig.data),
  );

  const fallback = await buildIceServers({
    env: {
      STUN_URLS: '',
      TURN_URLS: 'turn:127.0.0.1:3478',
      TURN_USERNAME: 'fallback-user',
      TURN_PASSWORD: 'fallback-pass',
      CF_TURN_KEY_ID: 'test-key',
      CF_TURN_KEY_API_TOKEN: 'test-token',
      CF_TURN_API_BASE: 'http://127.0.0.1:1',
    },
    fetchImpl: async () => {
      throw new Error('cloudflare down');
    },
    onError: () => undefined,
  });
  check(
    'a cloudflare outage falls back to coturn',
    fallback.provider === 'turn' &&
      fallback.iceServers.some((server) => server.username === 'fallback-user'),
    JSON.stringify(fallback),
  );

  check(
    'turnstile refuses an empty token',
    (await verifyTurnstile('', '127.0.0.1', { TURNSTILE_SECRET_KEY: 'x', NODE_ENV: 'test' })).ok === false,
  );
  check(
    'turnstile is off when no secret is set',
    (await verifyTurnstile('', '127.0.0.1', {})).skipped === true,
  );

  const turnstileFrame = await fetch(`${base}/turnstile-embed`);
  const turnstileHtml = await turnstileFrame.text();
  check(
    'desktop turnstile frame can load in the sign-in window',
    turnstileFrame.status === 200 &&
      turnstileFrame.headers.get('x-frame-options') === null &&
      (turnstileFrame.headers.get('content-security-policy') ?? '').includes(
        "frame-ancestors 'self' file: http://tauri.localhost https://tauri.localhost tauri://localhost",
      ) &&
      turnstileHtml.includes('test-site-key'),
  );
  const turnstileScript = await fetch(`${base}/turnstile-embed.js`);
  check(
    'desktop turnstile script is served',
    turnstileScript.status === 200 &&
      (turnstileScript.headers.get('content-type') ?? '').includes('javascript') &&
      turnstileScript.headers.get('x-frame-options') === null &&
      turnstileScript.headers.get('cross-origin-resource-policy') === 'cross-origin' &&
      turnstileScript.headers.get('cache-control') === 'no-store',
  );
  await turnstileScript.text();

  const anonRtc = await fetch(`${base}/api/rtc-config`);
  check('rtc config needs a session', anonRtc.status === 401);
  await anonRtc.text();

  const csrf = await fetch(`${base}/api/channels/${textChannel.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://evil.example', cookie: alice.cookie },
    body: JSON.stringify({ content: 'cross site write' }),
  });
  check('a cross-site write is blocked', csrf.status === 403);
  await csrf.text();

  const health = await fetch(`${base}/api/health`, { headers: { 'x-forwarded-proto': 'https' } });
  check(
    'security headers are set',
    health.headers.get('x-frame-options') === 'DENY' &&
      (health.headers.get('content-security-policy') ?? '').includes("default-src 'self'") &&
      health.headers.get('x-content-type-options') === 'nosniff' &&
      health.headers.get('x-permitted-cross-domain-policies') === 'none' &&
      health.headers.get('origin-agent-cluster') === '?1',
  );
  check(
    'hsts is sent behind a proxy with preload',
    (health.headers.get('strict-transport-security') ?? '').includes('includeSubDomains') &&
      (health.headers.get('strict-transport-security') ?? '').includes('preload'),
  );
  check(
    'tls responses ask for secure subresources',
    (health.headers.get('content-security-policy') ?? '').includes('upgrade-insecure-requests'),
  );
  await health.text();

  const plainHealth = await fetch(`${base}/api/health`);
  check(
    'plain http gets no hsts and no upgrade directive',
    plainHealth.headers.get('strict-transport-security') === null &&
      !(plainHealth.headers.get('content-security-policy') ?? '').includes('upgrade-insecure-requests'),
  );
  await plainHealth.text();

  const noOriginLogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ username: 'alice', password: 'cove-test-123' }),
  });
  check('sign-in requires an Origin header', noOriginLogin.status === 403);
  await noOriginLogin.text();

  const wrongOriginLogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      origin: 'https://learnmath.top',
    },
    body: JSON.stringify({ username: 'alice', password: 'cove-test-123' }),
  });
  check('sign-in from another origin is blocked', wrongOriginLogin.status === 403);
  await wrongOriginLogin.text();

  const noBotLogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ username: 'alice', password: 'cove-test-123' }),
  });
  check('sign-in refuses a missing bot token', noBotLogin.status === 400);
  await noBotLogin.text();

  const badBotLogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({
      username: 'alice',
      password: 'cove-test-123',
      turnstileToken: 'bad-token',
    }),
  });
  check('sign-in refuses a bad bot token', badBotLogin.status === 400);
  await badBotLogin.text();

  const secureLogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'https', origin: base },
    body: JSON.stringify({
      username: 'alice',
      password: 'cove-test-123',
      turnstileToken: 'good-token',
    }),
  });
  check(
    'session cookie is Secure behind tls',
    (secureLogin.headers.get('set-cookie') ?? '').includes('Secure'),
  );
  await secureLogin.text();

  const plainLogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({
      username: 'alice',
      password: 'cove-test-123',
      turnstileToken: 'good-token',
    }),
  });
  check(
    'session cookie stays usable on plain http',
    !(plainLogin.headers.get('set-cookie') ?? '').includes('Secure'),
  );
  await plainLogin.text();

  const badJson = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: alice.cookie, origin: base },
    body: '{not json',
  });
  check('malformed JSON is rejected', badJson.status === 400);
  await badJson.text();

  const wrongPassword = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({
      username: 'alice',
      password: 'wrong-password',
      turnstileToken: 'good-token',
    }),
  });
  check('a wrong password is refused', wrongPassword.status === 401);
  await wrongPassword.text();

  const unknownUser = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({
      username: 'nobody-here',
      password: 'wrong-password',
      turnstileToken: 'good-token',
    }),
  });
  check('an unknown username gives the same 401', unknownUser.status === 401);
  await unknownUser.text();

  aliceWs.send(JSON.stringify({ type: 'typing', channelId: textChannel.id }));
  const typing = await bob.wait('typing');
  check('typing indicator is relayed', typing?.userId === reg.data.user.id);

  aliceWs.send(JSON.stringify({ type: 'ping' }));
  const pong = await alice.wait('pong');
  check('ping answered with pong', Boolean(pong));

  const channel = await alice.request('POST', `/guilds/${guild.id}/channels`, {
    name: 'late night',
    type: 'text',
  });
  check('channel creation normalises the name', channel.data.channel?.name === 'late-night');
  const channelEvent = await bob.wait('channel:create');
  check('channel creation is pushed', channelEvent?.channel?.id === channel.data.channel.id);

  const deleted = await alice.request('DELETE', `/messages/smoke-message-1`);
  check('author can delete a message', deleted.status === 200);
  const deletedEvent = await waitForEvent(
    bob,
    'message:delete',
    (event) => event.messageId === 'smoke-message-1',
  );
  check('delete is pushed', deletedEvent?.messageId === 'smoke-message-1');

  ctx.secondVoice = secondVoice;
}
