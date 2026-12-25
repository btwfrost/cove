// Live R2 check: writes one small temporary object with the real R2 secrets,
// reads it back, then deletes it. Never prints keys or object contents.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { deleteObject, getObjectBytes, putObject, r2Config } from '../../server/r2.mjs';

const config = r2Config();
if (!config) {
  console.error('R2 is not configured.');
  process.exit(2);
}

const key = `live-check/${Date.now()}-${randomBytes(4).toString('hex')}.txt`;
const payload = Buffer.from(`Cove R2 live check ${new Date().toISOString()}\n`, 'utf8');
let uploaded = false;
try {
  await putObject(key, payload, { contentType: 'text/plain' });
  uploaded = true;
  const got = await getObjectBytes(key);
  assert.equal(Buffer.compare(got, payload), 0, 'R2 object bytes did not match');
  console.log(`ok   R2 put and get (${payload.length} bytes)`);
} finally {
  if (uploaded) {
    const deleted = await deleteObject(key);
    assert.equal(deleted, true, 'R2 cleanup delete failed');
    console.log('ok   R2 cleanup delete');
  }
}
console.log('live R2 check passed');
