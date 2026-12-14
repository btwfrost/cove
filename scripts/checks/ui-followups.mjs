// The role-grouped member list, the Inbox and the Get started X.
//
// It starts nothing itself. Point UI_BASE at a running server with sign-up on
// and mail off (the CI call job does this).
import { chromium } from 'playwright';
import os from 'node:os';
import path from 'node:path';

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
  const registered = await api(context, 'POST', '/api/auth/register', {
    username,
    displayName: name === 'ui_owner' ? 'UI Owner' : 'UI Member',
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

const browser = await chromium.launch({ headless: true });
let owner = null;
let member = null;
try {
  const config = await fetch(`${BASE}/api/config`);
  note(config.ok, 'the server answers', BASE);
  if (!config.ok) throw new Error('server is not running');

  owner = await makeAccount(browser, 'ui_owner');
  member = await makeAccount(browser, 'ui_member');
  note(true, 'two accounts made');

  const created = await api(owner.context, 'POST', '/api/guilds', { name: `Role group ${STAMP}` });
  const guild = created.body?.guild;
  note(created.status === 201 && Boolean(guild), 'a server was made', String(created.status));
  if (!guild) throw new Error('no guild');
  const channel = guild.channels.find((entry) => entry.name === 'general') ?? guild.channels[0];

  const role = await api(owner.context, 'POST', `/api/guilds/${guild.id}/roles`, {
    name: 'Pink Team',
    color: '#ff7a8a',
    permissions: ['manageChannels'],
  });
  note(role.status === 201, 'a made role exists', `${role.status} ${JSON.stringify(role.body)}`);
  const roleId = role.body?.role?.id;

  let invite = guild.inviteCode;
  if (!invite) {
    const settings = await api(owner.context, 'GET', `/api/guilds/${guild.id}/settings`);
    invite = settings.body?.invites?.[0]?.code;
  }
  const joined = await api(member.context, 'POST', `/api/invites/${invite}`);
  note(joined.status === 200, 'the member joined', String(joined.status));

  const assigned = await api(
    owner.context,
    'PUT',
    `/api/guilds/${guild.id}/members/${member.user.id}/roles`,
    { roleIds: [roleId] },
  );
  note(assigned.status === 200, 'the member has the role', String(assigned.status));

  const mentioned = await api(member.context, 'POST', `/api/channels/${channel.id}/messages`, {
    content: `@${owner.username} hello from the inbox test`,
  });
  note(mentioned.status === 201, 'the mention was sent', String(mentioned.status));
  const asked = await api(member.context, 'POST', '/api/friends/request', {
    username: owner.username,
  });
  note(asked.status === 201, 'the member asked to be friends', String(asked.status));

  await owner.page.goto(`${BASE}/g/${guild.id}/${channel.id}`, { waitUntil: 'domcontentloaded' });
  const group = owner.page.getByText(/Pink Team — 1/).first();
  const grouped = await group.waitFor({ timeout: 20000 }).then(() => true).catch(() => false);
  note(grouped, 'the member list groups people by role');
  note(
    await owner.page.locator('[title="Hide the checklist"]').count() === 1,
    'Get started is visible for a new account',
  );

  const dismissed = owner.page.waitForResponse(
    (response) => response.url().includes('/api/me/onboarding/dismiss') && response.ok(),
    { timeout: 10000 },
  );
  await owner.page.locator('[title="Hide the checklist"]').click();
  await dismissed.catch(() => null);
  await owner.page.reload({ waitUntil: 'domcontentloaded' });
  await owner.page.getByText(/Pink Team — 1/).first().waitFor({ timeout: 20000 });
  note(
    (await owner.page.getByText('Get started').count()) === 0,
    'Get started stays away after X and a reload',
  );

  await owner.page.locator('[title="Inbox"]').first().click();
  const inbox = await owner.page
    .getByText('Mentions, friend requests and unread conversations in one place.')
    .waitFor({ timeout: 10000 })
    .then(() => true)
    .catch(() => false);
  note(inbox, 'the Inbox opens');
  note(
    (await owner.page.getByRole('button', { name: 'Requests' }).count()) === 1 &&
      (await owner.page.getByRole('button', { name: 'Unread' }).count()) === 1,
    'the Inbox has mentions, requests and unread tabs',
  );
  note(
    (await owner.page.getByText('hello from the inbox test').count()) > 0,
    'the mention is in the Inbox',
  );
  await owner.page.getByRole('button', { name: /Requests/ }).click();
  const requestShown = await owner.page
    .getByText(member.displayName)
    .first()
    .waitFor({ timeout: 10000 })
    .then(() => true)
    .catch(() => false);
  note(requestShown, 'the friend request is in the Inbox');
  await owner.page.getByRole('button', { name: 'Accept' }).click();
  const accepted = await owner.page
    .getByText('No friend requests')
    .waitFor({ timeout: 10000 })
    .then(() => true)
    .catch(() => false);
  note(accepted, 'the friend request can be accepted from the Inbox');
  await owner.page.getByRole('button', { name: /Unread/ }).click();
  note(
    (await owner.page.getByText('No unread messages').count()) === 1,
    'the Unread tab has an empty state',
  );
  const shot = path.join(os.tmpdir(), 'cove-ui-followups.png');
  await owner.page.screenshot({ path: shot, fullPage: false });
  console.log(`screenshot ${shot}`);

  await owner.page.keyboard.press('Escape');
  const memberRow = owner.page
    .locator('aside')
    .last()
    .getByRole('button', { name: new RegExp(member.displayName) })
    .first();
  if ((await memberRow.count()) > 0) {
    await memberRow.click({ button: 'right' });
    await owner.page.getByRole('menuitem', { name: /Custom roles/ }).click();
    await owner.page.getByRole('menuitem', { name: 'Take away Pink Team' }).click();
    const removed = await owner.page
      .getByText(/Members — 1/)
      .first()
      .waitFor({ timeout: 10000 })
      .then(() => true)
      .catch(() => false);
    note(removed, 'a role can be taken away from the member menu');
    await memberRow.click({ button: 'right' });
    await owner.page.getByRole('menuitem', { name: /Custom roles/ }).click();
    await owner.page.getByRole('menuitem', { name: 'Give Pink Team' }).click();
    const restored = await owner.page
      .getByText(/Pink Team — 1/)
      .first()
      .waitFor({ timeout: 10000 })
      .then(() => true)
      .catch(() => false);
    note(restored, 'a role can be given from the member menu');
  } else {
    note(false, 'the member row was found for the role menu');
  }

  await owner.page.goto(`${BASE}/terms`, { waitUntil: 'domcontentloaded' });
  const refundLine = await owner.page
    .getByText(/Payments are final and are not refunded/)
    .first()
    .waitFor({ timeout: 10000 })
    .then(() => true)
    .catch(() => false);
  note(refundLine, 'the terms say payments are final');
  await owner.page.goto(`${BASE}/privacy`, { waitUntil: 'domcontentloaded' });
  const cardLine = await owner.page
    .getByText(/Stripe takes the payment/)
    .first()
    .waitFor({ timeout: 10000 })
    .then(() => true)
    .catch(() => false);
  note(cardLine, 'the privacy page names Stripe and the card handling');
} finally {
  await cleanup(member);
  await cleanup(owner);
  await browser.close().catch(() => undefined);
}

console.log(failures === 0 ? 'ui follow-ups passed' : `ui follow-ups failed: ${failures}`);
process.exit(failures === 0 ? 0 : 1);
