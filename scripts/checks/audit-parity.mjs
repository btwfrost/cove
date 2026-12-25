// Regression checks for the audit fixes shared by Node clients and helpers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { isTrustedProxyPeer, visitorAddress } from '../../server/client-ip.mjs';
import { codeFor, generateSecret, verifyTotp, verifyTotpStep } from '../../server/totp.mjs';

test('proxy headers count only from a trusted peer on Fly or explicit opt-in', () => {
  const headers = {
    'fly-client-ip': '203.0.113.7',
    'x-forwarded-for': '198.51.100.4, 10.0.0.1',
  };
  const fly = { FLY_ALLOC_ID: 'test-alloc' };
  assert.equal(visitorAddress(headers, '8.8.8.8', fly), '8.8.8.8');
  assert.equal(visitorAddress(headers, '127.0.0.1', fly), '203.0.113.7');
  assert.equal(visitorAddress(headers, '::ffff:127.0.0.1', fly), '203.0.113.7');
  assert.equal(visitorAddress(headers, 'fd00::1', fly), '203.0.113.7');
  // A local or proxy peer on a self-hosted box cannot spoof the Fly header.
  assert.equal(visitorAddress(headers, '127.0.0.1', {}), '127.0.0.1');
  assert.equal(visitorAddress(headers, '127.0.0.1', { COVE_TRUST_FORWARDED: 'on' }), '198.51.100.4');
  assert.equal(visitorAddress(headers, '8.8.8.8', {}), '8.8.8.8');
  assert.equal(isTrustedProxyPeer('10.1.2.3'), true);
  assert.equal(isTrustedProxyPeer('169.254.1.2'), true);
  assert.equal(isTrustedProxyPeer('fec0::1'), false);
  assert.equal(isTrustedProxyPeer('garbage'), false);
});

test('Cloudflare visitor headers need a Cloudflare peer on Fly', () => {
  const cloudflareHeaders = {
    'fly-client-ip': '173.245.48.10',
    'cf-connecting-ip': '203.0.113.9',
    'x-forwarded-for': '203.0.113.9',
  };
  const fly = { FLY_MACHINE_ID: 'test-machine' };
  assert.equal(visitorAddress(cloudflareHeaders, '10.0.0.2', fly), '203.0.113.9');
  // A direct request cannot fake a Cloudflare peer by filling the headers.
  assert.equal(visitorAddress(cloudflareHeaders, '8.8.8.8', fly), '8.8.8.8');
  // Off Fly, local headers do not become a Cloudflare peer.
  assert.equal(visitorAddress(cloudflareHeaders, '10.0.0.2', {}), '10.0.0.2');
});

test('TOTP verification returns the matched step and handles the window', () => {
  const secret = generateSecret();
  const at = 1_798_113_600_000;
  const counter = Math.floor(at / 30_000);
  const code = codeFor(secret, at);
  assert.equal(verifyTotpStep(secret, code, at), counter);
  assert.equal(verifyTotp(secret, code, at), true);
  assert.equal(verifyTotpStep(secret, codeFor(secret, at - 30_000), at), counter - 1);
  assert.equal(verifyTotpStep(secret, codeFor(secret, at + 30_000), at), counter + 1);
  assert.equal(verifyTotpStep(secret, '00000x', at), null);
  assert.equal(verifyTotpStep('', code, at), null);
});
