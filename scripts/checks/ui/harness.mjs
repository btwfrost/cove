// Shared helpers for the UI specs.
//
// One UI run shares this state on ctx:
// browser, owner, member, third, switcher, attachmentFile,
// guild, channel, newsChannel, roleId, channelUrl, channelMarker,
// group, groupName, groupRenamedName, groupGreeting.

const BASE = String(process.env.UI_BASE || process.env.CALL_BASE || 'http://127.0.0.1:8787').replace(
  /\/$/,
  '',
);
const STAMP = Date.now().toString(36);
const PASSWORD = 'Cove-ui-test-2026';

let failures = 0;

function note(ok, label, detail = '') {
  if (!ok) failures += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
}

async function visible(locator, timeout = 10000) {
  return locator
    .first()
    .waitFor({ state: 'visible', timeout })
    .then(() => true)
    .catch(() => false);
}

async function hidden(locator, timeout = 5000) {
  return locator
    .first()
    .waitFor({ state: 'hidden', timeout })
    .then(() => true)
    .catch(() => false);
}

async function untilValue(locator, test, timeout = 5000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await locator.inputValue().catch(() => null);
    if (value !== null && test(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return null;
}

async function api(context, method, pathname, data) {
  const response = await context.request.fetch(`${BASE}${pathname}`, {
    method,
    data,
    failOnStatusCode: false,
  });
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { status: response.status(), body };
}

async function makeAccount(browser, name) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const username = `${name}_${STAMP}`;
  const displayName =
    name === 'ui_owner'
      ? 'UI Owner'
      : name === 'ui_member'
        ? 'UI Member'
        : name === 'ui_third'
          ? 'UI Third'
          : 'UI User';
  const registered = await api(context, 'POST', '/api/auth/register', {
    username,
    displayName,
    password: PASSWORD,
    email: `${username}@example.test`,
  });
  if (registered.status !== 201) {
    throw new Error(`register ${username}: ${registered.status} ${JSON.stringify(registered.body)}`);
  }
  if (registered.body?.verify) {
    if (!registered.body.debugCode) throw new Error('mail is on; turn it off for this test');
    const verified = await api(context, 'POST', '/api/auth/verify-email', {
      username,
      code: registered.body.debugCode,
    });
    if (verified.status !== 200) throw new Error(`verify ${username}: ${verified.status}`);
  }
  const me = await api(context, 'GET', '/api/me');
  if (me.status !== 200 || !me.body?.user?.id) throw new Error(`me ${username}: ${me.status}`);
  return { context, page, username, user: me.body.user, displayName: me.body.user.displayName };
}

async function cleanup(account) {
  if (!account) return;
  try {
    const boot = await api(account.context, 'GET', '/api/bootstrap');
    for (const guild of boot.body?.guilds ?? []) {
      await api(account.context, 'DELETE', `/api/guilds/${guild.id}`);
    }
    await api(account.context, 'DELETE', '/api/account', {
      password: PASSWORD,
      confirm: 'DELETE',
    });
  } catch {
    /* the database may already be gone */
  }
  await account.context.close().catch(() => undefined);
}

export { BASE, STAMP, PASSWORD, note, visible, hidden, untilValue, api, makeAccount, cleanup };

export function getFailures() {
  return failures;
}
