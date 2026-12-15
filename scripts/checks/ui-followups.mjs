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
  const newsResult = await api(owner.context, 'POST', `/api/guilds/${guild.id}/channels`, {
    name: 'news',
    type: 'text',
  });
  const newsChannel = newsResult.body?.channel;
  note(
    newsResult.status === 201 && Boolean(newsChannel),
    'a second channel was made',
    String(newsResult.status),
  );

  // A new account gets a small personal server. Remove it, so the settings
  // page and the member list show the server this test made.
  const bootAfterCreate = await api(owner.context, 'GET', '/api/bootstrap');
  for (const other of bootAfterCreate.body?.guilds ?? []) {
    if (other.id !== guild.id) await api(owner.context, 'DELETE', `/api/guilds/${other.id}`);
  }
  note(true, 'the personal server was removed');

  const role = await api(owner.context, 'POST', `/api/guilds/${guild.id}/roles`, {
    name: 'Pink Team',
    color: '#ff7a8a',
    permissions: ['manageChannels'],
    hoist: true,
  });
  note(role.status === 201, 'a made role exists', `${role.status} ${JSON.stringify(role.body)}`);
  const roleId = role.body?.role?.id;

  // A second role has no switch. The owner holds it, so the owner must stay
  // in the base group instead of getting a group of their own.
  const quiet = await api(owner.context, 'POST', `/api/guilds/${guild.id}/roles`, {
    name: 'Quiet Team',
    color: '#8cd9ff',
    permissions: [],
  });
  const quietId = quiet.body?.role?.id;
  note(quiet.status === 201 && Boolean(quietId), 'a role without the switch exists');
  const quietAssigned = await api(
    owner.context,
    'PUT',
    `/api/guilds/${guild.id}/members/${owner.user.id}/roles`,
    { roleIds: [quietId] },
  );
  note(quietAssigned.status === 200, 'the owner has the quiet role', String(quietAssigned.status));

  let invite = guild.inviteCode;
  if (!invite) {
    const settings = await api(owner.context, 'GET', `/api/guilds/${guild.id}/settings`);
    invite = settings.body?.invites?.[0]?.code;
  }
  const joined = await api(member.context, 'POST', `/api/invites/${invite}`);
  note(joined.status === 200, 'the member joined', String(joined.status));

  // The member list puts people in a role group only while they are online.
  await member.page.goto(`${BASE}/g/${guild.id}/${channel.id}`, { waitUntil: 'domcontentloaded' });
  await member.page
    .getByRole('heading', { name: channel.name })
    .waitFor({ timeout: 20000 })
    .catch(() => null);
  await member.page.waitForTimeout(1200);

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

  const parentPost = await api(owner.context, 'POST', `/api/channels/${channel.id}/messages`, {
    content: 'Please reply to this message.',
  });
  const replyPost = await api(member.context, 'POST', `/api/channels/${channel.id}/messages`, {
    content: 'This is the reply alert.',
    replyTo: parentPost.body?.message?.id,
  });
  note(
    parentPost.status === 201 && replyPost.status === 201,
    'a member replied to the owner',
    `${parentPost.status}/${replyPost.status}`,
  );

  await owner.page.goto(`${BASE}/g/${guild.id}/${channel.id}`, { waitUntil: 'domcontentloaded' });
  const group = owner.page.getByText(/Pink Team — 1/).first();
  const grouped = await group.waitFor({ timeout: 20000 }).then(() => true).catch(() => false);
  note(grouped, 'the member list groups people by role');
  note(
    (await owner.page.getByText(/Quiet Team/).count()) === 0,
    'a role without the switch makes no group',
  );
  note(
    (await owner.page.getByText(/Owner — 1/).count()) === 1,
    'a person without a shown role stays in the base group',
  );

  const memberAside = owner.page.locator('aside').last();
  const groupHeader = owner.page.getByRole('button', { name: /Pink Team — 1/ }).first();
  await groupHeader.click();
  note(
    (await memberAside
      .getByRole('button', { name: new RegExp(member.displayName) })
      .count()) === 0,
    'a role group folds with a click',
  );
  await groupHeader.click();
  note(
    (await memberAside
      .getByRole('button', { name: new RegExp(member.displayName) })
      .count()) > 0,
    'the role group opens again',
  );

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
    (await owner.page.getByRole('button', { name: /Replies/ }).count()) === 1 &&
      (await owner.page.getByRole('button', { name: 'Requests' }).count()) === 1 &&
      (await owner.page.getByRole('button', { name: 'Unread' }).count()) === 1,
    'the Inbox has mentions, replies, requests and unread tabs',
  );
  note(
    (await owner.page.getByText('hello from the inbox test').count()) > 0,
    'the mention is in the Inbox',
  );
  await owner.page.getByRole('button', { name: /Replies/ }).click();
  const replyShown = await owner.page
    .getByText('This is the reply alert.')
    .first()
    .waitFor({ timeout: 10000 })
    .then(() => true)
    .catch(() => false);
  note(replyShown, 'a reply to my message is in the Inbox');
  note(
    (await owner.page.getByText(/Replying to: Please reply to this message/).count()) === 1,
    'the reply quotes the parent message',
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
  const welcomeUnread = await owner.page
    .getByText('#welcome')
    .first()
    .waitFor({ timeout: 10000 })
    .then(() => true)
    .catch(() => false);
  note(welcomeUnread, 'the Unread tab lists the welcome channel');

  // A message in a channel the owner did not open waits in the Unread tab.
  const newsMessage = await api(
    member.context,
    'POST',
    `/api/channels/${newsChannel.id}/messages`,
    { content: 'news for the unread tab' },
  );
  note(newsMessage.status === 201, 'a message waits in another channel');
  const unreadChannel = await owner.page
    .getByText('#news')
    .first()
    .waitFor({ timeout: 10000 })
    .then(() => true)
    .catch(() => false);
  note(unreadChannel, 'the Unread tab lists a channel, not only a DM');
  note(
    (await owner.page.getByRole('button', { name: /Unread/ }).getAttribute('aria-pressed')) ===
      'true',
    'the Unread tab shows as selected',
  );
  const shot = path.join(os.tmpdir(), 'cove-ui-followups.png');
  await owner.page.screenshot({ path: shot, fullPage: false });
  console.log(`screenshot ${shot}`);

  await owner.page.getByRole('button', { name: 'Mark all read' }).click();
  const cleared = await owner.page
    .getByText('No unread messages')
    .waitFor({ timeout: 10000 })
    .then(() => true)
    .catch(() => false);
  note(cleared, 'Mark all read clears the Unread tab');

  await owner.page.keyboard.press('Escape');
  const memberRow = owner.page
    .locator('aside')
    .last()
    .getByRole('button', { name: new RegExp(member.displayName) })
    .first();
  if ((await memberRow.count()) > 0) {
    await memberRow.click({ button: 'right' });
    await owner.page.getByRole('menuitem', { name: /Add a role/ }).click();
    await owner.page.getByRole('menuitem', { name: 'Take away Pink Team' }).click();
    const removed = await owner.page
      .getByText(/Members — 1/)
      .first()
      .waitFor({ timeout: 10000 })
      .then(() => true)
      .catch(() => false);
    note(removed, 'a role can be taken away from the member menu');
    await memberRow.click({ button: 'right' });
    await owner.page.getByRole('menuitem', { name: /Add a role/ }).click();
    await owner.page.getByRole('menuitem', { name: 'Give Pink Team' }).click();
    const restored = await owner.page
      .getByText(/Pink Team — 1/)
      .first()
      .waitFor({ timeout: 10000 })
      .then(() => true)
      .catch(() => false);
    note(restored, 'a role can be given from the member menu');

    // The same list sits on the profile card that opens from the chat.
    await memberRow.click({ button: 'right' });
    await owner.page.getByRole('menuitem', { name: 'View profile' }).click();
    const profileRoles = await owner.page
      .getByText('Add a role', { exact: true })
      .first()
      .waitFor({ timeout: 10000 })
      .then(() => true)
      .catch(() => false);
    note(profileRoles, 'the profile card has an add a role list');
    await owner.page.screenshot({ path: path.join(os.tmpdir(), 'cove-profile-roles.png') });
    await owner.page.keyboard.press('Escape');
  } else {
    note(false, 'the member row was found for the role menu');
  }

  // The switch itself, from Server settings to the member list.
  await owner.page.goto(`${BASE}/g/${guild.id}/${channel.id}`, { waitUntil: 'domcontentloaded' });
  await owner.page.getByRole('button', { name: new RegExp(guild.name) }).first().click();
  const menuRoles = await owner.page
    .getByRole('button', { name: 'Roles', exact: true })
    .waitFor({ timeout: 5000 })
    .then(() => true)
    .catch(() => false);
  note(menuRoles, 'the server menu has a Roles item');
  if (menuRoles) {
    await owner.page.getByRole('button', { name: 'Roles', exact: true }).click();
  }
  const rolesReady = await owner.page
    .getByText('Made roles')
    .first()
    .waitFor({ timeout: 20000 })
    .then(() => true)
    .catch(() => false);
  note(rolesReady, 'the Roles item opens the roles page');
  const rolesPath = new URL(owner.page.url()).pathname;
  note(rolesPath === '/settings/server/roles', 'the Roles item sets the roles address', rolesPath);
  await owner.page.reload({ waitUntil: 'domcontentloaded' });
  const rolesAfterReload = await owner.page
    .getByText('Made roles')
    .first()
    .waitFor({ timeout: 20000 })
    .then(() => true)
    .catch(() => false);
  note(rolesAfterReload, 'a reload stays on the roles page');
  if (!rolesReady) {
    console.log((await owner.page.locator('body').innerText()).slice(0, 1200));
    await owner.page.screenshot({ path: path.join(os.tmpdir(), 'cove-roles-settings.png') });
  }
  const pinkRow = owner.page.locator('li').filter({ hasText: 'Pink Team' }).first();
  const showSwitch = pinkRow.locator('input[type="checkbox"]').first();
  const switchShown = await showSwitch
    .waitFor({ timeout: 20000 })
    .then(() => true)
    .catch(() => false);
  note(switchShown, 'a made role has a show separately switch');
  if (switchShown) {
    note(await showSwitch.isChecked(), 'the switch shows the current choice');
    const saved = owner.page.waitForResponse(
      (response) =>
        response.url().includes(`/api/guilds/${guild.id}/roles/${roleId}`) &&
        response.request().method() === 'PATCH' &&
        response.ok(),
      { timeout: 10000 },
    );
    await showSwitch.uncheck();
    await saved.catch(() => null);
    await owner.page.goto(`${BASE}/g/${guild.id}/${channel.id}`, {
      waitUntil: 'domcontentloaded',
    });
    await owner.page.getByText(/Owner — 1/).first().waitFor({ timeout: 20000 }).catch(() => null);
    note(
      (await owner.page.getByText(/Pink Team — 1/).count()) === 0,
      'turning the switch off hides the group',
    );
    note(
      (await owner.page.getByText(/Members — 1/).count()) === 1,
      'the member falls back to the base group',
    );
  }

  // A poll can be built and voted on from the real message box.
  await owner.page.goto(`${BASE}/g/${guild.id}/${channel.id}`, {
    waitUntil: 'domcontentloaded',
  });
  await owner.page
    .getByRole('heading', { name: channel.name })
    .waitFor({ timeout: 20000 })
    .catch(() => null);
  const pollButton = owner.page.getByRole('button', { name: 'Create a poll' }).first();
  const pollButtonShown = await pollButton
    .waitFor({ timeout: 15000 })
    .then(() => true)
    .catch(() => false);
  note(pollButtonShown, 'the message box has a poll button');
  if (pollButtonShown) {
    await pollButton.click();
    await owner.page.getByLabel('Poll question').fill('Best snack?');
    await owner.page.getByLabel('Answer 1', { exact: true }).fill('Fruit');
    await owner.page.getByLabel('Answer 2', { exact: true }).fill('Cake');
    const posted = owner.page.waitForResponse(
      (response) =>
        response.url().includes(`/api/channels/${channel.id}/polls`) &&
        response.request().method() === 'POST' &&
        response.ok(),
      { timeout: 10000 },
    );
    await owner.page.getByRole('button', { name: 'Post poll' }).click();
    const pollPosted = await posted.then(() => true).catch(() => false);
    note(pollPosted, 'the poll is posted');
    const cardShown = await owner.page
      .getByText('Best snack?')
      .last()
      .waitFor({ timeout: 10000 })
      .then(() => true)
      .catch(() => false);
    note(cardShown, 'the poll card shows the question');
    note(
      (await owner.page.getByText('Best snack?').count()) >= 1 &&
        (await owner.page.getByRole('button', { name: /Cake/ }).count()) === 1,
      'the poll card shows its answers',
    );
    const voted = owner.page.waitForResponse(
      (response) =>
        response.url().includes('/poll/vote') &&
        response.request().method() === 'POST' &&
        response.ok(),
      { timeout: 10000 },
    );
    await owner.page.getByRole('button', { name: /Cake/ }).first().click();
    const voteSaved = await voted.then(() => true).catch(() => false);
    note(voteSaved, 'a poll vote is saved');
    await owner.page.waitForTimeout(300);
    note(
      (await owner.page
        .getByRole('button', { name: /Cake/ })
        .first()
        .getAttribute('aria-pressed')) === 'true',
      'the chosen answer is marked',
    );
  }

  await owner.page.goto(`${BASE}/settings/account`, { waitUntil: 'domcontentloaded' });
  const plusButton = owner.page.getByRole('button', { name: /Choose Cove Plus/ }).first();
  const planShown = await plusButton
    .waitFor({ timeout: 20000 })
    .then(() => true)
    .catch(() => false);
  note(planShown, 'the plan list opens');
  if (planShown) {
    note(await plusButton.isDisabled(), 'a paid plan stays locked before the terms tick');
    await owner.page.getByRole('checkbox', { name: /renews every month/ }).check();
    note(await plusButton.isEnabled(), 'the terms tick unlocks the paid plan');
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
