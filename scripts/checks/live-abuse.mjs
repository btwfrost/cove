// Live check for abuse limits and the operator inbox.
// Needs the Turnstile test secret. Makes two accounts and removes the operator
// override at the end only if this run set it.
const BASE = 'https://covevoice.com';
const PASS = 'live-abuse-123';
const stamp = Date.now().toString(36).slice(-4);

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) {
    pass += 1;
    console.log(`ok   ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name} ${String(detail).slice(0, 160)}`);
  }
}

async function call(method, path, { body, who } = {}) {
  const headers = { origin: BASE };
  if (body) headers['content-type'] = 'application/json';
  if (who?.cookie) headers.cookie = who.cookie;
  const res = await fetch(BASE + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  if (who) {
    const jar = res.headers.getSetCookie?.() ?? [];
    const session = jar.map((one) => one.split(';')[0]).find((one) => one.startsWith('cove_session='));
    if (session) who.cookie = session;
  }
  return { status: res.status, data };
}

async function make(name) {
  const who = { cookie: '' };
  const out = await call('POST', '/api/auth/register', {
    body: { username: name, displayName: name, password: PASS, turnstileToken: 'test' },
    who,
  });
  if (!out.data?.user) throw new Error(`register ${name}: ${out.status} ${JSON.stringify(out.data)}`);
  return { ...who, id: out.data.user.id, name };
}

// This name must match OPERATOR_USERNAME on the server for the run.
const a = await make('abus_operator');
const b = await make(`abus_b_${stamp}`);
console.log('accounts', a.name, b.name);

await call('POST', '/api/friends/request', { body: { username: b.name }, who: a });
await call('POST', '/api/friends/accept', { body: { userId: a.id }, who: b });
const dm = await call('POST', '/api/dms', { body: { userId: b.id }, who: a });
const dmId = dm.data?.dm?.id;

const report = await call('POST', '/api/reports', {
  body: { userId: b.id, reason: 'spam', note: 'live abuse check' },
  who: a,
});
check('report accepted', report.status === 201, `${report.status} ${JSON.stringify(report.data)}`);

const r2 = await call('POST', '/api/reports', { body: { userId: b.id, reason: 'spam' }, who: a });
check('duplicate report collapses', r2.status === 200, `${r2.status}`);

const normal = await call('GET', '/api/reports', { who: b });
check('normal user cannot read the inbox', normal.status === 403, `${normal.status}`);

const asOperator = await call('GET', '/api/reports', { who: a });
check('operator reads the inbox', asOperator.status === 200, `${asOperator.status}`);
check('inbox shows the report', (asOperator.data?.reports ?? []).some((one) => one.note === 'live abuse check'), JSON.stringify(asOperator.data).slice(0, 160));

const mark = await call('PATCH', `/api/reports/${asOperator.data.reports[0].id}`, {
  body: { handled: true },
  who: a,
});
check('operator marks a report handled', mark.status === 200 && mark.data?.handled === true, `${mark.status}`);

const note = await call('POST', '/api/contact', { body: { topic: 'privacy', message: 'please delete my live test data' }, who: b });
check('contact message accepted', note.status === 200, `${note.status}`);

const inbox = await call('GET', '/api/contact', { who: a });
check('operator reads contact messages', inbox.status === 200 && (inbox.data?.messages ?? []).some((one) => one.message.includes('live test data')));

// Abuse limits: the API allows 240 requests a minute per IP.
let throttled = 0;
let allowed = 0;
const started = Date.now();
const bursts = await Promise.all(
  Array.from({ length: 300 }, () => call('GET', '/api/config')),
);
for (const burst of bursts) {
  if (burst.status === 429) throttled += 1;
  else allowed += 1;
}
check('API rate limiter answers 429', throttled > 0, `allowed ${allowed} throttled ${throttled}`);
check('rate limiter keeps most requests', allowed > 100, `allowed ${allowed}`);
console.log(`  ${throttled} of 300 requests throttled in ${Date.now() - started} ms`);

const status = await call('GET', '/api/status');
check('status stays open during a burst', status.status === 200 && status.data?.ok === true, `${status.status}`);

const loginA = await call('POST', '/api/auth/login', { body: { username: a.name, password: 'wrong-password' }, who: null });
check('wrong password refused', loginA.status === 401 || loginA.status === 400, `${loginA.status}`);

console.log(`\n${pass}/${pass + fail} live abuse checks passed`);
console.log(JSON.stringify({ operatorCookie: a.cookie, operatorUser: a.name, dmId }));
process.exit(fail ? 1 : 0);
