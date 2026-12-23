import test from 'node:test';
import assert from 'node:assert/strict';
import {
  brevoApiKey,
  brevoErrorText,
  brevoSenderReady,
  senderReadyFromLists,
  sendBrevoEmail,
} from '../../server/brevo.mjs';

const FROM = 'no-reply@covevoice.com';

function withFetch(handler, run) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  return run().finally(() => {
    globalThis.fetch = original;
  });
}

test('only BREVO_API_KEY configures Brevo', () => {
  assert.equal(brevoApiKey({ BREVO_API_KEY: '  key  ' }), 'key');
  assert.equal(
    brevoApiKey({ MAILJET_API_KEY: 'a', MAIL_API_KEY: 'b', MAIL_SECRET_API: 'c' }),
    '',
  );
  assert.equal(brevoApiKey({ BREVO_API: 'old-name' }), '');
});

test('a Brevo send posts the expected headers and payload', async () => {
  let seen = null;
  await withFetch(
    async (url, init) => {
      seen = { url, init };
      return new Response(JSON.stringify({ messageId: '<abc@brevo>' }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    },
    async () => {
      const result = await sendBrevoEmail('secret-key', {
        from: FROM,
        fromName: 'Cove',
        to: 'user@example.org',
        subject: 'Hello',
        html: '<p>Hello</p>',
        text: 'Hello',
      });
      assert.equal(result.ok, true);
      assert.equal(result.body.messageId, '<abc@brevo>');
    },
  );
  assert.equal(seen.url, 'https://api.brevo.com/v3/smtp/email');
  assert.equal(seen.init.method, 'POST');
  assert.equal(seen.init.headers['api-key'], 'secret-key');
  assert.equal(seen.init.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(seen.init.body), {
    sender: { email: FROM, name: 'Cove' },
    to: [{ email: 'user@example.org' }],
    subject: 'Hello',
    htmlContent: '<p>Hello</p>',
    textContent: 'Hello',
  });
});

test('a refused Brevo send reports an error without the key', async () => {
  await withFetch(
    async () =>
      new Response(JSON.stringify({ code: 'unauthorized', message: 'Key not found' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      }),
    async () => {
      const result = await sendBrevoEmail('secret-key', {
        from: FROM,
        fromName: 'Cove',
        to: 'user@example.org',
        subject: 'Hello',
        html: '<p>Hello</p>',
        text: 'Hello',
      });
      assert.equal(result.ok, false);
      assert.equal(result.error.status, 401);
      const text = brevoErrorText(result.error);
      assert.match(text, /HTTP 401/);
      assert.match(text, /unauthorized/);
      assert.doesNotMatch(text, /secret-key/);
    },
  );
});

test('a network error is a failed send, not a crash', async () => {
  await withFetch(
    async () => {
      throw new TypeError('fetch failed');
    },
    async () => {
      const result = await brevoSenderReady('secret-key', FROM);
      assert.equal(result, null);
    },
  );
});

test('an active exact sender passes without domain data', () => {
  assert.equal(senderReadyFromLists(FROM, [{ email: FROM, active: true }], null), true);
  assert.equal(senderReadyFromLists(FROM, [{ email: FROM, active: false }], []), false);
  assert.equal(senderReadyFromLists(FROM, [{ email: FROM, active: false }], null), null);
});

test('an authenticated and verified domain passes', () => {
  assert.equal(
    senderReadyFromLists(
      FROM,
      [],
      [{ domain_name: 'covevoice.com', authenticated: true, verified: true }],
    ),
    true,
  );
  assert.equal(
    senderReadyFromLists(
      FROM,
      [],
      [{ domain_name: 'covevoice.com', authenticated: true, verified: false }],
    ),
    false,
  );
});

test('missing sender lists are unknown, not inactive', () => {
  assert.equal(senderReadyFromLists(FROM, null, []), null);
  assert.equal(senderReadyFromLists(FROM, [{ email: 'other@example.org', active: true }], null), null);
});

test('brevoSenderReady reads senders and domains', async () => {
  const requested = [];
  await withFetch(
    async (url) => {
      requested.push(new URL(url).pathname);
      if (url.endsWith('/senders')) {
        return new Response(JSON.stringify({ senders: [{ email: FROM, active: true }] }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ domains: [] }), { status: 200 });
    },
    async () => {
      assert.equal(await brevoSenderReady('secret-key', FROM), true);
    },
  );
  assert.deepEqual(requested.sort(), ['/v3/senders', '/v3/senders/domains']);
});
