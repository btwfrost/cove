// Direct checks for the shared status view model used by the server page,
// the browser helper and the React fallback.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  countsText,
  emailAlertBody,
  regionSummaryText,
  regionView,
  serviceRows,
  statusSummary,
  uptimeSentence,
} from '../../shared/statusView.js';

function snapshot(overrides = {}) {
  return {
    ok: true,
    version: '1.2.3',
    region: 'lhr',
    regionName: 'London',
    servers: [
      { code: 'lhr', name: 'London', blurb: 'Near you', here: true, state: 'up', rttMs: 0 },
      { code: 'fra', name: 'Frankfurt', blurb: 'Far', here: false, state: 'up', rttMs: 42 },
    ],
    checkedServers: 2,
    totalServers: 2,
    uptimeSeconds: 125,
    database: 'up',
    data: { users: 3, guilds: 2, messages: 10 },
    countsAt: 1700000000000,
    socket: { connections: 4 },
    voiceRooms: 1,
    email: { state: 'ok', lastSend: null, checkedAt: 1700000000000 },
    checkedAt: 1700000000000,
    ...overrides,
  };
}

test('status summary covers loading, healthy, partial and failed states', () => {
  const loading = statusSummary(null);
  assert.equal(loading.state, 'loading');
  assert.equal(loading.title, 'Checking…');
  assert.equal(loading.detail, 'One moment.');
  assert.equal(loading.email.value, 'Checking…');

  const healthy = statusSummary(snapshot());
  assert.equal(healthy.state, 'up');
  assert.equal(healthy.title, 'All systems operational');
  assert.equal(healthy.regionsDown, 0);
  assert.equal(healthy.allChecked, true);
  assert.match(healthy.detail, /^Version 1\.2\.3 · checked /);

  const regionDown = statusSummary(
    snapshot({
      servers: [
        { code: 'lhr', name: 'London', here: true, state: 'up', rttMs: 0 },
        { code: 'fra', name: 'Frankfurt', here: false, state: 'down', rttMs: null },
      ],
    }),
  );
  assert.equal(regionDown.state, 'partial');
  assert.equal(regionDown.title, 'A region needs attention');
  assert.equal(regionDown.regionsDown, 1);
  assert.match(regionDown.detail, /2\/2 regions checked/);

  const missingOne = statusSummary(snapshot({ checkedServers: 1, totalServers: 2 }));
  assert.equal(missingOne.state, 'partial');
  assert.equal(missingOne.title, '1 region not checked');
  assert.equal(missingOne.allChecked, false);

  const missingMany = statusSummary(snapshot({ checkedServers: 1, totalServers: 3 }));
  assert.equal(missingMany.title, '2 regions not checked');

  const failed = statusSummary(snapshot(), true);
  assert.equal(failed.state, 'unknown');
  assert.equal(failed.title, 'Cannot reach the status API');
  assert.match(failed.detail, /^Version 1\.2\.3/);
  assert.equal(failed.regionsDown, 0);
  assert.equal(failed.allChecked, true);

  const failedCold = statusSummary(null, true);
  assert.equal(failedCold.state, 'unknown');
  assert.equal(failedCold.title, 'Cannot reach the status API');
  assert.equal(failedCold.detail, 'Trying again in a minute.');
});

test('status summary turns database, overall and email faults into attention', () => {
  const dbDown = statusSummary(snapshot({ database: 'down' }));
  assert.equal(dbDown.state, 'down');
  assert.equal(dbDown.title, 'Some systems need attention');

  const notOk = statusSummary(snapshot({ ok: false }));
  assert.equal(notOk.state, 'down');

  const emails = [
    ['inactive', 'Sender inactive', 'Email codes are not being sent'],
    ['failed', 'Last send failed', 'Email codes may not be sent'],
    ['error', 'Check failed', 'Cannot check sign-in email'],
  ];
  for (const [state, value, title] of emails) {
    const summary = statusSummary(snapshot({ email: { state } }));
    assert.equal(summary.state, 'down', state);
    assert.equal(summary.email.value, value, state);
    assert.equal(summary.email.good, false, state);
    assert.equal(summary.email.title, title, state);
  }
  const off = statusSummary(snapshot({ email: { state: 'off' } }));
  assert.equal(off.state, 'up');
  assert.equal(off.email.value, 'Not set up');
  assert.equal(off.email.good, true);
});

test('service rows keep the last snapshot on a failed refresh', () => {
  const status = snapshot();
  const rows = serviceRows(status);
  assert.deepEqual(
    rows.map((row) => row.id),
    [
      'svc-app',
      'svc-db',
      'svc-users',
      'svc-guilds',
      'svc-messages',
      'svc-connections',
      'svc-voice',
      'svc-email',
    ],
  );
  assert.deepEqual(
    rows.map((row) => row.value),
    ['Operational', 'Operational', '3', '2', '10', '4', '1', 'Working'],
  );
  assert.equal(rows[0].tone, 'good');
  assert.equal(rows[7].tone, 'good');

  const failedRows = serviceRows(status, true);
  assert.equal(failedRows[0].value, 'Unreachable');
  assert.equal(failedRows[0].tone, 'bad');
  assert.equal(failedRows[1].value, 'Operational');
  assert.equal(failedRows[2].value, '3');

  const coldRows = serviceRows(null, true);
  assert.equal(coldRows[0].value, 'Unreachable');
  assert.equal(coldRows[1].value, 'Checking…');
  assert.equal(coldRows[2].value, '—');
});

test('region labels, colours and wording come from one place', () => {
  assert.deepEqual(regionView({ state: 'up', here: true }), {
    label: 'You are here',
    color: '#57f287',
    dot: '#23a55a',
  });
  assert.equal(regionView({ state: 'up', here: false }).label, 'Operational');
  assert.equal(regionView({ state: 'down', here: false }).label, 'Outage');
  assert.equal(regionView({ state: 'unknown', here: false }).label, 'Not checked');
  assert.equal(regionView({ state: 'unknown', here: false }).color, '#949ba4');

  assert.match(
    regionSummaryText(snapshot()),
    /^The nearest machine answers you; this one was London\. Checked 2 of 2 places\.$/,
  );
  assert.equal(
    regionSummaryText(snapshot({ regionName: '' })),
    'The nearest machine answers each visitor. Checked 2 of 2 places.',
  );
  assert.equal(regionSummaryText(null), '');
});

test('uptime, counts and email alert wording are shared', () => {
  assert.equal(uptimeSentence(snapshot({ uptimeSeconds: 1 })), 'The app has been running for 1 second.');
  assert.equal(uptimeSentence(snapshot({ uptimeSeconds: 30 })), 'The app has been running for 30 seconds.');
  assert.equal(uptimeSentence(snapshot({ uptimeSeconds: 60 })), 'The app has been running for 1 minute.');
  assert.equal(uptimeSentence(snapshot({ uptimeSeconds: 3600 })), 'The app has been running for 1 hour.');
  assert.equal(uptimeSentence(snapshot({ uptimeSeconds: 7200 })), 'The app has been running for 2 hours.');
  assert.equal(uptimeSentence(snapshot({ uptimeSeconds: 86400 })), 'The app has been running for 1 day.');
  assert.equal(uptimeSentence(snapshot({ uptimeSeconds: 259200 })), 'The app has been running for 3 days.');
  assert.equal(uptimeSentence(null), '');

  assert.match(countsText(1700000000000), /^Counts last updated /);
  assert.equal(countsText(null), '');
  assert.equal(countsText(0), '');

  const email = { state: 'failed', body: 'The last attempt failed.', title: 'Title' };
  assert.equal(
    emailAlertBody(snapshot({ email: { state: 'failed', lastSend: { at: 1700000000000 } } }), email),
    `${email.body} Last try: ${new Date(1700000000000).toLocaleString()}.`,
  );
  assert.equal(emailAlertBody(snapshot(), { state: 'ok', body: '' }), '');
});
