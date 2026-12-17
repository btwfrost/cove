// The security harness must clean up a temporary database and child server
// even when boot fails.
import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { startHarness } from './security-harness.mjs';

test(
  'a failed boot still removes the server and temporary database',
  { skip: !process.env.DATABASE_URL },
  async () => {
    const suffix = `${Date.now().toString(36).slice(-4)}${process.pid.toString(36).slice(-3)}`;
    const dbName = `cove_harness_fail_${suffix}`;
    const url = new URL(String(process.env.DATABASE_URL));
    url.pathname = `/${dbName}`;
    const blocker = http.createServer((_req, res) => {
      res.writeHead(503);
      res.end();
    });
    await new Promise((resolve, reject) => {
      blocker.once('error', reject);
      blocker.listen(0, '127.0.0.1', resolve);
    });
    const address = blocker.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    try {
      await assert.rejects(
        () =>
          startHarness({
            port,
            dbName,
            testUrl: url.toString(),
            operatorName: `operator_${suffix}`,
            healthAttempts: 1,
          }),
        /server did not boot/,
      );
    } finally {
      await new Promise((resolve) => blocker.close(() => resolve()));
    }

    const { default: pg } = await import('pg');
    const local = /127\.0\.0\.1|localhost/.test(String(process.env.DATABASE_URL));
    const ssl = local ? false : { rejectUnauthorized: false };
    const admin = new pg.Client({ connectionString: process.env.DATABASE_URL, ssl });
    await admin.connect();
    const found = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
    await admin.end();
    assert.equal(found.rowCount, 0);
  },
);
