// Feature checks for operator-only first-week numbers.
import assert from 'node:assert/strict';
import { apiFetch } from '../helpers.mjs';

export async function runFirstWeekMetricChecks(ctx) {
  const { base, owner, member } = ctx;

  /* ---------------------------------------------------- first-week numbers */

  await fetch(`${base}/`);
  const ownerNumbers = await apiFetch(base, '/api/admin/metrics?days=1', { cookie: owner });
  assert.equal(ownerNumbers.status, 200, `metrics: ${JSON.stringify(ownerNumbers.data)}`);
  const counts = new Map(ownerNumbers.data.rows.map((row) => [row.name, row.count]));
  assert.ok((counts.get('active') ?? 0) > 0, 'active accounts are counted');
  assert.ok((counts.get('join') ?? 0) > 0, 'a join is counted');
  assert.ok((counts.get('first_message') ?? 0) > 0, 'a first message is counted');
  assert.ok((counts.get('invite') ?? 0) > 0, 'a made invite is counted');
  assert.ok((counts.get('visit') ?? 0) > 0, 'a home page visit is counted');
  assert.equal(ownerNumbers.data.rates?.length, 3, 'the first-week funnel has three rates');
  assert.ok(
    ownerNumbers.data.rates.every((step) => step.rate === null || Number.isFinite(step.rate)),
    'each funnel rate is a number or has no data',
  );
  const memberNumbers = await apiFetch(base, '/api/admin/metrics', { cookie: member });
  assert.equal(memberNumbers.status, 403, 'only the operator reads the numbers');
}
