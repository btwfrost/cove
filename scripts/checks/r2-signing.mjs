// Regression test for R2 DELETE signing. R2 requires x-amz-content-sha256 on
// DELETE; without it the request returns 400 and deleteObject returns false.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { deleteObject } from '../../server/r2.mjs';

const ENV_KEYS = [
  'R2_ACCOUNT_ID',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'R2_BUCKET',
  'R2_ENDPOINT',
];

async function withR2Server(handler, run) {
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  process.env.R2_ACCOUNT_ID = 'test-account';
  process.env.R2_ACCESS_KEY_ID = 'test-key';
  process.env.R2_SECRET_ACCESS_KEY = 'test-secret';
  process.env.R2_BUCKET = 'cove-test';
  process.env.R2_ENDPOINT = `http://127.0.0.1:${server.address().port}`;
  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await new Promise((resolve) => server.close(resolve));
    server.closeAllConnections?.();
  }
}

test('R2 DELETE sends the signed x-amz-content-sha256 header', async () => {
  const seen = [];
  await withR2Server(
    (req, res) => {
      seen.push({ method: req.method, url: req.url, headers: req.headers });
      if (req.method !== 'DELETE' || req.headers['x-amz-content-sha256'] !== 'UNSIGNED-PAYLOAD') {
        res.writeHead(400, { 'content-type': 'application/xml' });
        res.end(
          '<Error><Code>BadRequest</Code><Message>Missing x-amz-content-sha256</Message></Error>',
        );
        return;
      }
      res.writeHead(204);
      res.end();
    },
    async () => {
      const deleted = await deleteObject('live-check/regression.txt');
      assert.equal(deleted, true, 'R2 DELETE should succeed when the header is present');
      assert.equal(seen.length, 1);
      assert.equal(seen[0].method, 'DELETE');
      assert.equal(seen[0].url, '/cove-test/live-check/regression.txt');
      assert.equal(seen[0].headers['x-amz-content-sha256'], 'UNSIGNED-PAYLOAD');
      assert.match(seen[0].headers.authorization, /^AWS4-HMAC-SHA256 Credential=test-key\//);
      assert.match(
        seen[0].headers.authorization,
        /SignedHeaders=host;x-amz-content-sha256;x-amz-date,/,
      );
    },
  );
});

test('R2 DELETE reports a missing-header 400 as failure', async () => {
  await withR2Server(
    (_req, res) => {
      res.writeHead(400, { 'content-type': 'application/xml' });
      res.end(
        '<Error><Code>BadRequest</Code><Message>Missing x-amz-content-sha256</Message></Error>',
      );
    },
    async () => {
      assert.equal(await deleteObject('live-check/regression.txt'), false);
    },
  );
});
