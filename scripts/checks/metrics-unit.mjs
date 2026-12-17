import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import {
  bump,
  dayKey,
  dayRange,
  funnelRates,
  METRIC_NAMES,
  onceKey,
  validName,
} from '../../server/metrics.mjs';

test('dayKey uses the UTC day, not the local day', () => {
  assert.equal(dayKey(Date.UTC(2026, 11, 13, 23, 30)), '2026-12-13');
  assert.equal(dayKey(Date.UTC(2026, 11, 13, 0, 0)), '2026-12-13');
  // 00:30 UTC is still the day before in the Americas but the same UTC day.
  assert.equal(dayKey(Date.UTC(2026, 0, 1, 0, 30)), '2026-01-01');
  assert.equal(dayKey('not a time'), dayKey(0));
});

test('dayRange returns the last days oldest first', () => {
  const range = dayRange(3);
  assert.equal(range.length, 3);
  assert.equal(new Set(range).size, 3);
  assert.ok(range[0] < range[1]);
  assert.ok(range[1] < range[2]);
  assert.equal(range[2], dayKey());
  assert.equal(dayRange(0).length, 1);
  assert.equal(dayRange(1000).length, 90);
});

test('onceKey is stable and never over 80 characters', () => {
  assert.equal(onceKey('visit', 'abc'), 'visit:abc');
  assert.equal(onceKey('visit', 'abc'), onceKey('visit', 'abc'));
  assert.notEqual(onceKey('a'), onceKey('b'));
  assert.ok(onceKey('user', 'x'.repeat(200)).length <= 80);
  assert.equal(onceKey('user', 'x'.repeat(200)), onceKey('user', 'x'.repeat(200)));
  assert.equal(onceKey('', null, undefined), '');
});

test('only the fixed counter names are allowed', () => {
  for (const name of METRIC_NAMES) assert.equal(validName(name), true, name);
  assert.equal(validName('first-message'), false);
  assert.equal(validName('DROP TABLE users'), false);
  assert.equal(validName(''), false);
  assert.equal(validName(null), false);
});

test('a bad name is refused without touching the database', async () => {
  assert.equal(await bump('nope'), false);
  assert.equal(await bump('visit', 0), false);
  assert.equal(await bump('visit', -2), false);
});

test('funnel rates use the step before, and null when it is empty', () => {
  const rates = funnelRates({
    visit: 200,
    signup: 25,
    first_message: 10,
    active: 50,
    invite: 5,
  });
  assert.deepEqual(
    rates.map((step) => [step.id, step.rate]),
    [
      ['signup', 12.5],
      ['first_message', 40],
      ['invite', 10],
    ],
  );
  assert.equal(rates[0].numerator, 25);
  assert.equal(rates[0].denominator, 200);
  // A visit with no signup is a real 0%. With no visits there is no rate.
  assert.equal(funnelRates({ visit: 9 })[0].rate, 0);
  assert.equal(funnelRates({ signup: 3, visit: 0 })[0].rate, null);
  assert.equal(funnelRates().every((step) => step.rate === null), true);
  // A later action can pass 100% of the earlier counter; the page explains it.
  assert.equal(funnelRates({ active: 2, invite: 5 })[2].rate, 250);
});

const migrations = new URL('../../server/migrations/', import.meta.url);
const SCHEMA = readdirSync(migrations)
  .filter((name) => name.endsWith('.sql'))
  .sort()
  .map((name) => readFileSync(new URL(name, migrations), 'utf8'))
  .join('\n');
const METRICS_SQL = SCHEMA.slice(
  SCHEMA.indexOf('CREATE TABLE IF NOT EXISTS metrics_daily'),
  SCHEMA.indexOf('-- One notification level per server'),
);

test('the schema has both tables and their composite keys', () => {
  assert.match(METRICS_SQL, /CREATE TABLE IF NOT EXISTS metrics_daily/);
  assert.match(METRICS_SQL, /CREATE TABLE IF NOT EXISTS metric_once/);
  assert.match(METRICS_SQL, /PRIMARY KEY \(day, name\)/);
  assert.match(METRICS_SQL, /PRIMARY KEY \(day, name, key\)/);
  assert.doesNotMatch(METRICS_SQL, /ip|username|email|content/i);
});
