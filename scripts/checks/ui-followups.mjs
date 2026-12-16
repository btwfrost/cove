// The role-grouped member list, the Inbox and the Get started X.
//
// It starts nothing itself. Point UI_BASE at a running server with sign-up on
// and mail off (the CI call job does this).
import { chromium } from 'playwright';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BASE = String(process.env.UI_BASE || process.env.CALL_BASE || 'http://127.0.0.1:8787').replace(
  /\/$/,
  '',
);
const STAMP = Date.now().toString(36);
const PASSWORD = 'Cove-ui-test-2026';
const GIF_URL = 'https://media.giphy.com/media/uiTestGif/giphy.gif';
const GIF_PREVIEW =
  'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%22120%22 height=%2264%22%3E%3Crect width=%22120%22 height=%2264%22 fill=%22%235865f2%22/%3E%3C/svg%3E';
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

async function mockGifPicker(page, messagePattern, recipient) {
  await page.route('**/api/gifs/trending', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        results: [{ id: 'ui-gif', title: 'Party Parrot', url: GIF_URL, preview: GIF_PREVIEW }],
      }),
    }),
  );
  await page.route(messagePattern, async (route) => {
    const request = route.request();
    if (request.method() !== 'POST') return route.continue();
    let body = {};
    try {
      body = request.postDataJSON() ?? {};
    } catch {
      body = {};
    }
    if (!body?.gif) return route.continue();
    await route.fulfill({
      status: 201,
      contentType: 'application/json',
      body: JSON.stringify({
        message: {
          id: body.id,
          ...recipient,
          content: '',
          createdAt: Date.now(),
          editedAt: null,
          reactions: {},
          mediaUrl: body.gif,
          mediaType: 'image',
          mediaName: null,
          mediaSize: null,
          pending: false,
        },
      }),
    });
  });
}

async function pickGif(page) {
  await page.getByRole('button', { name: 'Search for a GIF' }).first().click();
  const input = page.getByPlaceholder('Search GIFs');
  const opened = await visible(input, 5000);
  if (!opened) return { opened: false, shown: false, body: null, closed: false };
  const result = page.getByRole('button', { name: 'Party Parrot' });
  const shown = await visible(result, 5000);
  if (!shown) return { opened, shown: false, body: null, closed: false };
  const responsePromise = page
    .waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        (response.request().postData() ?? '').includes('"gif"') &&
        response.ok(),
      { timeout: 8000 },
    )
    .catch(() => null);
  await result.click();
  const response = await responsePromise;
  let body = null;
  try {
    body = response?.request().postDataJSON() ?? null;
  } catch {
    body = null;
  }
  const closed = await hidden(input, 5000);
  return { opened, shown, body, closed };
}

async function uploadAttachment(page, filePath, name) {
  const responsePromise = page
    .waitForResponse(
      (response) =>
        response.url().includes('/api/media?kind=file') &&
        response.request().method() === 'POST',
      { timeout: 10000 },
    )
    .catch(() => null);
  await page.locator('input[type="file"]').first().setInputFiles(filePath);
  const response = await responsePromise;
  const uploaded = Boolean(response?.ok());
  const chip = uploaded && (await visible(page.getByText(name, { exact: true }), 10000));
  return { uploaded, chip };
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

async function seedLongMessages(account, pathname, marker) {
  for (let index = 1; index <= 6; index += 1) {
    const content = `${index === 6 ? marker : `Height ${index} ${marker}`}\n${'line of text for chat height\n'.repeat(45)}`;
    let sent = await api(account.context, 'POST', pathname, { content });
    if (sent.status === 429) {
      await new Promise((resolve) => setTimeout(resolve, 11000));
      sent = await api(account.context, 'POST', pathname, { content });
    }
    if (sent.status !== 201 && sent.status !== 200) {
      throw new Error(`seed messages: ${sent.status} ${JSON.stringify(sent.body)}`);
    }
  }
}

async function scrollSnapshot(page, marker) {
  const list = page.locator('.overflow-y-auto').filter({ hasText: marker }).last();
  await list.waitFor({ timeout: 15000 });
  const state = () =>
    list.evaluate((node) => ({
      top: node.scrollTop,
      max: node.scrollHeight - node.clientHeight,
      bottom: node.scrollHeight - node.scrollTop - node.clientHeight,
    }));
  const anchor = () =>
    list.evaluate((node) => {
      const box = node.getBoundingClientRect();
      const rows = [...node.querySelectorAll('[data-message-id]')];
      const row = rows.find((entry) => entry.getBoundingClientRect().bottom > box.top + 1);
      return {
        id: row?.dataset.messageId ?? null,
        offset: row ? Math.round(row.getBoundingClientRect().top - box.top) : null,
      };
    });
  return { list, state, anchor };
}

const SLOW_PICTURE = '**/__late-layout.svg*';

/** A real picture that finishes loading well after the first paint. */
async function serveSlowPicture(page) {
  await page.route(SLOW_PICTURE, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 650));
    await route.fulfill({
      status: 200,
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="420"><rect width="400" height="420" fill="#5865f2"/></svg>',
    });
  });
}

/** Adds that picture above the reader, inside the first row or as a new row. */
async function addLatePicture(list, placement) {
  await list.evaluate((node, where) => {
    const picture = document.createElement('img');
    picture.dataset.lateLayout = 'true';
    picture.alt = '';
    picture.style.display = 'block';
    picture.style.width = '400px';
    picture.style.height = 'auto';
    picture.src = `${location.origin}/__late-layout.svg?${Date.now()}`;
    if (where === 'row') {
      node.querySelector('[data-message-id]')?.appendChild(picture);
    } else {
      node.prepend(picture);
    }
  }, placement);
}

async function railDrag(page, source, target, payload) {
  await source.evaluate((element, data) => {
    const transfer = new DataTransfer();
    transfer.setData('application/x-cove-rail', JSON.stringify(data));
    transfer.setData('text/plain', data.id);
    element.dispatchEvent(
      new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: transfer }),
    );
  }, payload);
  const targetLocator = typeof target === 'string' ? page.locator(target) : target;
  await targetLocator.waitFor({ state: 'visible', timeout: 5000 });
  await targetLocator.evaluate((element, data) => {
    const transfer = new DataTransfer();
    transfer.setData('application/x-cove-rail', JSON.stringify(data));
    transfer.setData('text/plain', data.id);
    element.dispatchEvent(
      new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: transfer }),
    );
    element.dispatchEvent(
      new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }),
    );
  }, payload);
  await source
    .evaluate((element) => {
      element.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true }));
    })
    .catch(() => undefined);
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
let third = null;
let switcher = null;
let attachmentFile = null;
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
  await owner.page
    .locator('aside')
    .getByRole('button', { name: new RegExp(guild.name) })
    .first()
    .click();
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

  // Mentions, files, emoji and GIFs all use the real message box.
  const composer = owner.page.locator('textarea').first();
  await composer.waitFor({ timeout: 15000 });
  await composer.fill('@');
  const mentionMenu = owner.page.getByRole('listbox', { name: 'Mention someone' });
  const mentionOpen = await visible(mentionMenu, 5000);
  note(mentionOpen, 'typing @ opens the mention menu');
  if (mentionOpen) {
    const mentionOption = owner.page
      .getByRole('option')
      .filter({ hasText: `@${member.username}` })
      .first();
    const optionShown = await visible(mentionOption, 5000);
    note(optionShown, 'the mention menu lists the member');
    if (optionShown) {
      await mentionOption.click();
      const value = await untilValue(composer, (text) => text.includes(`@${member.username} `));
      note(value !== null, 'picking a mention adds the username to the message box', value ?? '');
      note(await hidden(mentionMenu, 3000), 'picking a mention closes the mention menu');
    }
  }
  await composer.fill('');

  await owner.page.getByRole('button', { name: 'Emoji' }).first().click();
  const emojiDialog = owner.page.getByRole('dialog', { name: 'Choose an emoji' });
  const emojiOpen = await visible(emojiDialog, 5000);
  note(emojiOpen, 'the emoji picker opens');
  if (emojiOpen) {
    await owner.page.getByLabel('Search emoji').fill('wave');
    await emojiDialog.getByRole('button', { name: 'wave', exact: true }).click();
    const value = await untilValue(composer, (text) => text.includes('👋'));
    note(value !== null, 'picking an emoji adds it to the message box', value ?? '');
    note(await hidden(emojiDialog, 3000), 'picking an emoji closes the picker');
  }
  await composer.fill('');

  const channelGifPattern = `**/api/channels/${channel.id}/messages`;
  await mockGifPicker(owner.page, channelGifPattern, {
    channelId: channel.id,
    authorId: owner.user.id,
  });
  const channelGif = await pickGif(owner.page);
  note(channelGif.opened, 'the GIF picker opens');
  note(channelGif.shown, 'the GIF picker shows a result');
  note(
    channelGif.body?.gif === GIF_URL,
    'picking a GIF sends its address to the channel',
    JSON.stringify(channelGif.body),
  );
  note(channelGif.closed, 'picking a GIF closes the picker');
  await owner.page.unroute('**/api/gifs/trending').catch(() => undefined);
  await owner.page.unroute(channelGifPattern).catch(() => undefined);

  const attachName = `ui-attachment-${STAMP}.txt`;
  attachmentFile = path.join(os.tmpdir(), attachName);
  fs.writeFileSync(attachmentFile, `attachment test ${STAMP}\n`);
  const firstUpload = await uploadAttachment(owner.page, attachmentFile, attachName);
  note(firstUpload.uploaded, 'a picked file uploads from the message box');
  note(firstUpload.chip, 'the uploaded file shows as an attachment chip');
  if (firstUpload.chip) {
    const removeChip = owner.page.getByRole('button', { name: `Remove ${attachName}` }).first();
    if ((await removeChip.count()) > 0) await removeChip.click();
    note(
      await hidden(owner.page.getByText(attachName, { exact: true }), 4000),
      'an attachment chip can be removed',
    );
  }
  const secondUpload = await uploadAttachment(owner.page, attachmentFile, attachName);
  note(secondUpload.uploaded && secondUpload.chip, 'a file can be attached again for a message');
  if (secondUpload.uploaded && secondUpload.chip) {
    const attachmentText = `attachment message ${STAMP}`;
    await composer.fill(attachmentText);
    const messagePosted = owner.page.waitForResponse(
      (response) =>
        response.url().endsWith(`/api/channels/${channel.id}/messages`) &&
        response.request().method() === 'POST' &&
        response.ok(),
      { timeout: 10000 },
    );
    await owner.page.getByRole('button', { name: 'Send', exact: true }).click();
    const sent = await messagePosted.catch(() => null);
    let mediaIds = [];
    try {
      mediaIds = sent?.request().postDataJSON()?.mediaIds ?? [];
    } catch {
      mediaIds = [];
    }
    note(
      Array.isArray(mediaIds) && mediaIds.length === 1,
      'a message sends with its attachment',
      JSON.stringify(mediaIds),
    );
    note(
      await visible(owner.page.getByText(attachmentText).last(), 10000),
      'the sent attachment message appears',
    );
  }

  // The DM composer uses the same shared parts.
  const dmForComposer = await api(owner.context, 'POST', '/api/dms', { userId: member.user.id });
  const dmIdForComposer = dmForComposer.body?.dm?.id ?? dmForComposer.body?.id;
  note(Boolean(dmIdForComposer), 'a direct message opens for composer checks');
  if (dmIdForComposer) {
    await owner.page.goto(`${BASE}/dm/${dmIdForComposer}`, { waitUntil: 'domcontentloaded' });
    const dmComposer = owner.page.locator('textarea').first();
    await dmComposer.waitFor({ timeout: 15000 });
    await dmComposer.fill('@');
    const dmMentionOpen = await visible(
      owner.page.getByRole('listbox', { name: 'Mention someone' }),
      5000,
    );
    note(dmMentionOpen, 'the DM composer opens its mention menu');
    if (dmMentionOpen) {
      const option = owner.page
        .getByRole('option')
        .filter({ hasText: `@${member.username}` })
        .first();
      if (await visible(option, 5000)) {
        await option.click();
        const value = await untilValue(dmComposer, (text) => text.includes(`@${member.username} `));
        note(value !== null, 'picking a DM mention adds the username', value ?? '');
      } else {
        note(false, 'the DM mention menu lists the member');
      }
    }
    await dmComposer.fill('');

    await owner.page.getByRole('button', { name: 'Emoji' }).first().click();
    const dmEmoji = owner.page.getByRole('dialog', { name: 'Choose an emoji' });
    const dmEmojiOpen = await visible(dmEmoji, 5000);
    if (dmEmojiOpen) {
      await owner.page.getByLabel('Search emoji').fill('wave');
      await dmEmoji.getByRole('button', { name: 'wave', exact: true }).click();
      const value = await untilValue(dmComposer, (text) => text.includes('👋'));
      note(value !== null, 'picking a DM emoji adds it to the box', value ?? '');
    } else {
      note(false, 'the DM emoji picker opens');
    }
    await dmComposer.fill('');

    const dmGifPattern = `**/api/dms/${dmIdForComposer}/messages`;
    await mockGifPicker(owner.page, dmGifPattern, {
      dmId: dmIdForComposer,
      authorId: owner.user.id,
    });
    const dmGif = await pickGif(owner.page);
    note(dmGif.opened && dmGif.shown, 'the DM GIF picker shows a result');
    note(
      dmGif.body?.gif === GIF_URL,
      'picking a DM GIF sends its address',
      JSON.stringify(dmGif.body),
    );
    await owner.page.unroute('**/api/gifs/trending').catch(() => undefined);
    await owner.page.unroute(dmGifPattern).catch(() => undefined);

    const dmUpload = await uploadAttachment(owner.page, attachmentFile, attachName);
    note(dmUpload.uploaded && dmUpload.chip, 'a file attaches in the DM composer');
    if (dmUpload.uploaded && dmUpload.chip) {
      const dmText = `dm attachment ${STAMP}`;
      await dmComposer.fill(dmText);
      const dmPosted = owner.page.waitForResponse(
        (response) =>
          response.url().endsWith(`/api/dms/${dmIdForComposer}/messages`) &&
          response.request().method() === 'POST' &&
          response.ok(),
        { timeout: 10000 },
      );
      await owner.page.getByRole('button', { name: 'Send', exact: true }).click();
      const sent = await dmPosted.catch(() => null);
      let mediaIds = [];
      try {
        mediaIds = sent?.request().postDataJSON()?.mediaIds ?? [];
      } catch {
        mediaIds = [];
      }
      note(
        Array.isArray(mediaIds) && mediaIds.length === 1,
        'a DM sends with its attachment',
        JSON.stringify(mediaIds),
      );
      note(await visible(owner.page.getByText(dmText).last(), 10000), 'the sent DM attachment message appears');
    }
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

  const noiseButton = owner.page.getByRole('button', { name: /Browser noise suppression/ }).first();
  const noiseShown = await noiseButton
    .waitFor({ timeout: 10000 })
    .then(() => true)
    .catch(() => false);
  note(noiseShown, 'voice settings show browser noise suppression');
  if (noiseShown) {
    const before = await noiseButton.getAttribute('aria-pressed');
    await noiseButton.click();
    const after = await noiseButton.getAttribute('aria-pressed');
    const savedNoise = await owner.page.evaluate(() => localStorage.getItem('cove.noisesuppress'));
    note(
      before !== after && (savedNoise === 'off' || savedNoise === 'on'),
      'noise suppression toggles and saves on this device',
    );
    await noiseButton.click();
  }
  const pttButton = owner.page.getByRole('button', { name: /Hold-to-talk/ }).first();
  const pttShown = await pttButton
    .waitFor({ timeout: 10000 })
    .then(() => true)
    .catch(() => false);
  note(pttShown, 'voice settings show hold-to-talk');
  if (pttShown) {
    const before = await pttButton.getAttribute('aria-pressed');
    await pttButton.click();
    const after = await pttButton.getAttribute('aria-pressed');
    const savedPtt = await owner.page.evaluate(() => localStorage.getItem('cove.holdtotalk'));
    note(
      before !== after && (savedPtt === 'on' || savedPtt === 'off'),
      'hold-to-talk toggles and saves on this device',
    );
    await pttButton.click();
  }
  const privacyTab = owner.page.getByRole('button', { name: 'Privacy and safety' }).first();
  if ((await privacyTab.count()) > 0) {
    const secondContext = await browser.newContext();
    const secondLogin = await api(secondContext, 'POST', '/api/auth/login', {
      username: owner.username,
      password: PASSWORD,
    });
    note(secondLogin.status === 200, 'a second sign-in is recorded');
    await secondContext.close().catch(() => undefined);
    await privacyTab.click();
    const devicesHeading = owner.page.getByText('Signed-in devices').first();
    const devicesShown = await devicesHeading
      .waitFor({ timeout: 10000 })
      .then(() => true)
      .catch(() => false);
    note(devicesShown, 'privacy settings show signed-in devices');
    if (devicesShown) {
      const thisDevice = await owner.page
        .getByText('This device')
        .first()
        .waitFor({ timeout: 10000 })
        .then(() => true)
        .catch(() => false);
      note(thisDevice, 'the signed-in devices list marks this device');
      const recentSignIns = await owner.page
        .getByText('Recent sign-ins')
        .first()
        .waitFor({ timeout: 10000 })
        .then(() => true)
        .catch(() => false);
      note(recentSignIns, 'the signed-in devices panel lists recent sign-ins');
      note(
        (await owner.page.getByRole('button', { name: 'Sign out all other devices' }).count()) > 0,
        'the signed-in devices panel offers signing out other devices',
      );
    }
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

  // The reset page keeps its own address and title even while signed in.
  await owner.page.goto(`${BASE}/reset`, { waitUntil: 'domcontentloaded' });
  const resetHeading = owner.page.getByRole('heading', { name: 'Forgot your password?' });
  const resetShown = await resetHeading
    .waitFor({ timeout: 10000 })
    .then(() => true)
    .catch(() => false);
  await owner.page.waitForTimeout(500);
  note(resetShown, 'the reset page opens while signed in');
  note(
    new URL(owner.page.url()).pathname === '/reset',
    'the reset page keeps its address',
    new URL(owner.page.url()).pathname,
  );
  note(
    (await owner.page.title()) === 'Reset password — Cove',
    'the reset page keeps its title',
    await owner.page.title(),
  );
  await owner.page.reload({ waitUntil: 'domcontentloaded' });
  const resetAfterReload = await resetHeading
    .waitFor({ timeout: 10000 })
    .then(() => true)
    .catch(() => false);
  note(
    resetAfterReload && new URL(owner.page.url()).pathname === '/reset',
    'a reload stays on the reset page',
    new URL(owner.page.url()).pathname,
  );
  const guestReset = await browser.newContext();
  const guestResetPage = await guestReset.newPage();
  await guestResetPage.goto(`${BASE}/reset`, { waitUntil: 'domcontentloaded' });
  const guestResetShown = await visible(
    guestResetPage.getByRole('heading', { name: 'Forgot your password?' }),
    10000,
  );
  note(guestResetShown, 'the reset page opens while signed out');
  note(
    new URL(guestResetPage.url()).pathname === '/reset',
    'the signed-out reset page keeps its address',
    new URL(guestResetPage.url()).pathname,
  );
  await guestReset.close().catch(() => undefined);

  /* ------------------------------------------------------------ group dms */

  third = await makeAccount(browser, 'ui_third');
  note(true, 'a third account was made');
  const thirdFriend = await api(owner.context, 'POST', '/api/friends/request', {
    username: third.username,
  });
  const thirdAccept = await api(third.context, 'POST', '/api/friends/accept', {
    userId: owner.user.id,
  });
  note(
    thirdFriend.status === 201 && thirdAccept.status === 200,
    'the owner and third account are friends',
    `${thirdFriend.status}/${thirdAccept.status}`,
  );

  await owner.page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
  const homeButton = owner.page.getByRole('button', { name: 'Direct messages' }).first();
  const homeShown = await homeButton.waitFor({ timeout: 20000 }).then(() => true).catch(() => false);
  if (homeShown) await homeButton.click();
  const newMessage = owner.page.getByRole('button', { name: 'New message' }).first();
  const newMessageShown = await newMessage
    .waitFor({ timeout: 15000 })
    .then(() => true)
    .catch(() => false);
  note(newMessageShown, 'direct messages open with a new message button');
  if (newMessageShown) {
    await newMessage.click();
    const newDialog = owner.page.getByRole('dialog');
    const newDialogShown = await newDialog
      .waitFor({ timeout: 10000 })
      .then(() => true)
      .catch(() => false);
    note(newDialogShown, 'the new message dialog opens');
    if (newDialogShown) {
      const groupButton = newDialog.getByRole('button', { name: /New group message/ });
      note((await groupButton.count()) > 0, 'the new message dialog offers a group message');
      await groupButton.first().click();
      const groupDialog = owner.page.getByRole('dialog');
      const groupDialogShown = await groupDialog
        .getByRole('heading', { name: 'New group message' })
        .waitFor({ timeout: 10000 })
        .then(() => true)
        .catch(() => false);
      note(groupDialogShown, 'the new group dialog opens');
      if (groupDialogShown) {
        const groupName = `Launch Crew ${STAMP}`;
        await groupDialog.getByLabel('Group name').fill(groupName);
        await groupDialog.getByRole('button', { name: /UI Member/ }).first().click();
        await groupDialog.getByRole('button', { name: /UI Third/ }).first().click();
        const groupCreated = owner.page.waitForResponse(
          (response) =>
            response.url().includes('/api/dms/group') &&
            response.request().method() === 'POST' &&
            response.ok(),
          { timeout: 10000 },
        );
        await groupDialog.getByRole('button', { name: 'Create group' }).click();
        const groupCreatedOk = await groupCreated.then((r) => r.ok()).catch(() => false);
        note(groupCreatedOk, 'the group is created from the browser');
        const groupHeading = owner.page.locator('header h1', { hasText: groupName }).first();
        const groupOpen = await groupHeading
          .waitFor({ timeout: 15000 })
          .then(() => true)
          .catch(() => false);
        note(groupOpen, 'the new group conversation opens');
        if (groupOpen) {
          const ownerDms = await api(owner.context, 'GET', '/api/dms');
          const group = ownerDms.body?.dms?.find(
            (entry) => entry.dm.name === groupName && entry.dm.isGroup,
          )?.dm;
          note(
            Boolean(group) && group.members?.length === 3,
            'the group holds the owner and two friends',
          );
          if (group) {
            const box = owner.page.getByPlaceholder(`Message ${groupName}`);
            const boxShown = await box.waitFor({ timeout: 10000 }).then(() => true).catch(() => false);
            note(boxShown, 'the group has its own message box');
            if (boxShown) {
              const draftText = 'Saved draft from the browser.';
              await box.fill(draftText);
              await owner.page.waitForTimeout(750);
              const draftSaved = await api(owner.context, 'GET', '/api/drafts');
              note(
                draftSaved.body?.drafts?.some(
                  (row) => row.scope === `dm:${group.id}` && row.content === draftText,
                ),
                'a typed group message is saved as a draft',
              );
              const clockButton = owner.page
                .getByRole('button', { name: 'Schedule message' })
                .first();
              const clockShown = await clockButton.isEnabled().catch(() => false);
              note(clockShown, 'the group message box offers a schedule button');
              if (clockShown) {
                await clockButton.click();
                const scheduleDialog = owner.page.getByRole('dialog');
                const scheduleOpen = await scheduleDialog
                  .getByRole('heading', { name: 'Schedule a message' })
                  .waitFor({ timeout: 10000 })
                  .then(() => true)
                  .catch(() => false);
                note(scheduleOpen, 'the schedule dialog opens');
                if (scheduleOpen) {
                  const when = new Date(Date.now() + 24 * 60 * 60_000);
                  const pad = (value) => String(value).padStart(2, '0');
                  const whenValue = `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(
                    when.getDate(),
                  )}T${pad(when.getHours())}:${pad(when.getMinutes())}`;
                  await scheduleDialog.locator('#schedule-when').fill(whenValue);
                  const scheduled = owner.page.waitForResponse(
                    (response) =>
                      response.url().endsWith('/api/scheduled') &&
                      response.request().method() === 'POST' &&
                      response.ok(),
                    { timeout: 10000 },
                  );
                  await scheduleDialog
                    .getByRole('button', { name: 'Schedule', exact: true })
                    .click();
                  const scheduledResponse = await scheduled.catch(() => null);
                  let scheduledId = null;
                  if (scheduledResponse) {
                    const scheduledBody = await scheduledResponse.json().catch(() => null);
                    scheduledId = scheduledBody?.scheduled?.id ?? null;
                  }
                  note(Boolean(scheduledId), 'a group message is scheduled from the browser');
                  await scheduleDialog
                    .waitFor({ state: 'detached', timeout: 5000 })
                    .catch(() => undefined);
                  note(
                    (await box.inputValue().catch(() => null)) === '',
                    'scheduling clears the group message box',
                  );
                  if (scheduledId) {
                    await box.fill('x');
                    await clockButton.click();
                    const reopen = owner.page.getByRole('dialog');
                    const reopenOpen = await reopen
                      .getByRole('heading', { name: 'Schedule a message' })
                      .waitFor({ timeout: 10000 })
                      .then(() => true)
                      .catch(() => false);
                    const cancelButton = reopen.getByRole('button', {
                      name: 'Cancel scheduled message',
                    });
                    const cancelShown =
                      reopenOpen &&
                      (await cancelButton
                        .first()
                        .waitFor({ timeout: 10000 })
                        .then(() => true)
                        .catch(() => false));
                    note(cancelShown, 'the schedule dialog lists the queued message');
                    if (cancelShown) {
                      const canceled = owner.page.waitForResponse(
                        (response) =>
                          response.url().endsWith(`/api/scheduled/${scheduledId}`) &&
                          response.request().method() === 'DELETE' &&
                          response.ok(),
                        { timeout: 10000 },
                      );
                      await cancelButton.first().click();
                      note(
                        await canceled.then((r) => r.ok()).catch(() => false),
                        'a scheduled group message is canceled from the browser',
                      );
                    }
                    await reopen
                      .getByRole('button', { name: 'Cancel', exact: true })
                      .first()
                      .click();
                  }
                  await box.fill('');
                  await owner.page.waitForTimeout(650);
                }
              }
              const groupMessage = 'Hello group from the browser.';
              const posted = owner.page.waitForResponse(
                (response) =>
                  response.url().includes(`/api/dms/${group.id}/messages`) &&
                  response.request().method() === 'POST' &&
                  response.ok(),
                { timeout: 10000 },
              );
              await box.fill(groupMessage);
              await box.press('Enter');
              note(
                await posted.then((r) => r.ok()).catch(() => false),
                'a group message is sent from the browser',
              );
              const messageShown = await owner.page
                .getByText(groupMessage)
                .first()
                .waitFor({ timeout: 10000 })
                .then(() => true)
                .catch(() => false);
              note(messageShown, 'the group message shows in the thread');
            }

            const settingsButton = owner.page.getByRole('button', { name: 'Group settings' }).first();
            note((await settingsButton.count()) > 0, 'the group header has a settings button');
            await settingsButton.click();
            const settingsDialog = owner.page.getByRole('dialog');
            const settingsOpen = await settingsDialog
              .getByRole('heading', { name: 'Group settings' })
              .waitFor({ timeout: 10000 })
              .then(() => true)
              .catch(() => false);
            note(settingsOpen, 'group settings open');
            if (settingsOpen) {
              note(
                (await settingsDialog.getByText('UI Member').count()) > 0 &&
                  (await settingsDialog.getByText('UI Third').count()) > 0,
                'group settings list the members',
              );
              const renamedName = `Renamed Crew ${STAMP}`;
              await settingsDialog.getByLabel('Group name').fill(renamedName);
              const renamed = owner.page.waitForResponse(
                (response) =>
                  response.url().endsWith(`/api/dms/${group.id}`) &&
                  response.request().method() === 'PATCH' &&
                  response.ok(),
                { timeout: 10000 },
              );
              await settingsDialog.getByRole('button', { name: 'Save name' }).click();
              note(
                await renamed.then((r) => r.ok()).catch(() => false),
                'the group name is saved',
              );
              const afterRename = await api(owner.context, 'GET', '/api/dms');
              note(
                afterRename.body?.dms?.find((entry) => entry.dm.id === group.id)?.dm?.name ===
                  renamedName,
                'the renamed group keeps its new name',
              );

              const mentionsOnly = settingsDialog.getByRole('button', { name: 'Mentions only' });
              const noticeChoices = await mentionsOnly
                .waitFor({ timeout: 10000 })
                .then(() => true)
                .catch(() => false);
              note(noticeChoices, 'group settings offer notice choices');
              if (noticeChoices) {
                const notifySaved = owner.page.waitForResponse(
                  (response) =>
                    response.url().endsWith(`/api/dms/${group.id}/notify`) &&
                    response.request().method() === 'PUT' &&
                    response.ok(),
                  { timeout: 10000 },
                );
                await mentionsOnly.click();
                note(
                  await notifySaved.then((r) => r.ok()).catch(() => false),
                  'a group notice choice is saved',
                );
                const notifyState = await api(
                  owner.context,
                  'GET',
                  `/api/dms/${group.id}/notify`,
                );
                note(
                  notifyState.body?.level === 'mentions',
                  'the notice choice reaches the server',
                );
                await settingsDialog.getByRole('button', { name: 'All messages' }).click();
                await owner.page.waitForTimeout(250);
              }

              const createLink = settingsDialog.getByRole('button', {
                name: 'Create invite link',
              });
              const linkOffered = await createLink
                .waitFor({ timeout: 10000 })
                .then(() => true)
                .catch(() => false);
              note(linkOffered, 'group settings offer an invite link');
              if (linkOffered) {
                const linkMade = owner.page.waitForResponse(
                  (response) =>
                    response.url().endsWith(`/api/dms/${group.id}/invite-link`) &&
                    response.request().method() === 'POST' &&
                    response.ok(),
                  { timeout: 10000 },
                );
                await createLink.click();
                note(
                  await linkMade.then((r) => r.ok()).catch(() => false),
                  'an invite link is made',
                );
                const linkInput = settingsDialog.getByLabel('Group invite link');
                const linkShown = await linkInput
                  .waitFor({ timeout: 10000 })
                  .then(() => true)
                  .catch(() => false);
                note(
                  linkShown && (await linkInput.inputValue()).includes('/dm-invite/'),
                  'the invite link is shown',
                );
                if (linkShown) {
                  const linkUrl = await linkInput.inputValue();
                  await third.page.goto(linkUrl, { waitUntil: 'domcontentloaded' });
                  const landed = await third.page
                    .waitForURL((url) => url.pathname === `/dm/${group.id}`, { timeout: 15000 })
                    .then(() => true)
                    .catch(() => false);
                  note(landed, 'an invite link opens the group for a signed-in member');
                  if (landed) {
                    const landedHeading = await third.page
                      .locator('header h1', { hasText: renamedName })
                      .first()
                      .waitFor({ timeout: 10000 })
                      .then(() => true)
                      .catch(() => false);
                    note(landedHeading, 'the invite landing page opens the group thread');
                  }
                }
                const linkRevoked = owner.page.waitForResponse(
                  (response) =>
                    response.url().endsWith(`/api/dms/${group.id}/invite-link`) &&
                    response.request().method() === 'DELETE' &&
                    response.ok(),
                  { timeout: 10000 },
                );
                await settingsDialog.getByRole('button', { name: 'Revoke link' }).click();
                note(
                  await linkRevoked.then((r) => r.ok()).catch(() => false),
                  'the invite link is revoked',
                );
              }

              const removeButton = settingsDialog.getByRole('button', {
                name: 'Remove UI Third',
              });
              const removeShown = await removeButton
                .waitFor({ timeout: 10000 })
                .then(() => true)
                .catch(() => false);
              note(removeShown, 'a friend can be removed from the group');
              if (removeShown) {
                owner.page.once('dialog', (dialog) => void dialog.accept());
                const removed = owner.page.waitForResponse(
                  (response) =>
                    response.url().includes(`/api/dms/${group.id}/members/`) &&
                    response.request().method() === 'DELETE' &&
                    response.ok(),
                  { timeout: 10000 },
                );
                await removeButton.click();
                note(
                  await removed.then((r) => r.ok()).catch(() => false),
                  'the remove member request succeeds',
                );
                const afterRemove = await api(owner.context, 'GET', '/api/dms');
                const afterRemoveGroup = afterRemove.body?.dms?.find(
                  (entry) => entry.dm.id === group.id,
                )?.dm;
                note(
                  afterRemoveGroup?.members?.length === 2,
                  'the group drops the removed person',
                );
                const thirdDms = await api(third.context, 'GET', '/api/dms');
                note(
                  !thirdDms.body?.dms?.some((entry) => entry.dm.id === group.id),
                  'the removed person loses the group',
                );
                const inviteButton = settingsDialog.getByRole('button', { name: 'Invite UI Third' });
                const inviteShown = await inviteButton
                  .waitFor({ timeout: 10000 })
                  .then(() => true)
                  .catch(() => false);
                note(inviteShown, 'the removed friend is offered an invitation back');
                if (inviteShown) {
                  const invited = owner.page.waitForResponse(
                    (response) =>
                      response.url().endsWith(`/api/dms/${group.id}/invites`) &&
                      response.request().method() === 'POST' &&
                      response.ok(),
                    { timeout: 10000 },
                  );
                  await inviteButton.click();
                  const inviteBody = await invited
                    .then((response) => response.json())
                    .catch(() => null);
                  note(Boolean(inviteBody?.inviteId), 'a friend can be invited to the group');
                  if (inviteBody?.inviteId) {
                    const accepted = await api(
                      third.context,
                      'POST',
                      `/api/dm-invites/${inviteBody.inviteId}/accept`,
                    );
                    note(accepted.status === 200, 'the invited friend accepts the invitation');
                  }
                  const afterAdd = await api(owner.context, 'GET', '/api/dms');
                  note(
                    afterAdd.body?.dms?.find((entry) => entry.dm.id === group.id)?.dm?.members
                      ?.length === 3,
                    'the group holds three people again',
                  );
                }
              }
              await owner.page.keyboard.press('Escape');
              const renamedHeading = owner.page.locator('header h1', { hasText: renamedName }).first();
              note(
                await renamedHeading.waitFor({ timeout: 10000 }).then(() => true).catch(() => false),
                'the renamed group shows in the open thread',
              );
            }

            await third.page.goto(`${BASE}/dm/${group.id}`, { waitUntil: 'domcontentloaded' });
            const thirdHeading = third.page
              .locator('header h1', { hasText: `Renamed Crew ${STAMP}` })
              .first();
            const thirdOpen = await thirdHeading
              .waitFor({ timeout: 20000 })
              .then(() => true)
              .catch(() => false);
            note(thirdOpen, 'the added friend opens the group from its link');
            const historySeen = await third.page
              .getByText('Hello group from the browser.')
              .first()
              .waitFor({ timeout: 10000 })
              .then(() => true)
              .catch(() => false);
            note(historySeen, 'the added friend reads the group history');
            note(
              (await third.page.getByText(/3 members/).count()) > 0,
              'the group header shows the member count',
            );

            // Small one to one touches work in a group too: typing, profiles
            // for people who are not friends, reporting and blocking.
            const thirdBox = third.page.getByPlaceholder(`Message Renamed Crew ${STAMP}`);
            const thirdBoxShown = await thirdBox
              .waitFor({ timeout: 10000 })
              .then(() => true)
              .catch(() => false);
            note(thirdBoxShown, 'the added friend has a group message box');
            if (thirdBoxShown) {
              await thirdBox.fill('Typing check');
              const typingSeen = await owner.page
                .getByText('UI Third is typing…')
                .first()
                .waitFor({ timeout: 8000 })
                .then(() => true)
                .catch(() => false);
              note(typingSeen, 'a group member typing shows for other members');
              const typedMessage = 'Third member says hello.';
              const postedByThird = third.page.waitForResponse(
                (response) =>
                  response.url().includes(`/api/dms/${group.id}/messages`) &&
                  response.request().method() === 'POST' &&
                  response.ok(),
                { timeout: 10000 },
              );
              await thirdBox.fill(typedMessage);
              await thirdBox.press('Enter');
              note(
                await postedByThird.then((r) => r.ok()).catch(() => false),
                'the added friend sends a group message',
              );
              const thirdMessageShown = await owner.page
                .getByText(typedMessage)
                .first()
                .waitFor({ timeout: 10000 })
                .then(() => true)
                .catch(() => false);
              note(thirdMessageShown, 'the group message from another member shows live');
              const typingCleared = await owner.page
                .getByText('UI Third is typing…')
                .first()
                .waitFor({ state: 'detached', timeout: 8000 })
                .then(() => true)
                .catch(
                  async () => (await owner.page.getByText('UI Third is typing…').count()) === 0,
                );
              note(typingCleared, 'the typing label clears after the message arrives');
              const typingAgainRequest = await api(
                third.context,
                'POST',
                `/api/dms/${group.id}/typing`,
              );
              const typingAgain = await owner.page
                .getByText('UI Third is typing…')
                .first()
                .waitFor({ timeout: 8000 })
                .then(() => true)
                .catch(() => false);
              note(
                typingAgainRequest.status === 200 && typingAgain,
                'the typing label shows again for a timeout check',
              );
              if (typingAgainRequest.status === 200 && typingAgain) {
                const typingExpired = await owner.page
                  .getByText('UI Third is typing…')
                  .first()
                  .waitFor({ state: 'detached', timeout: 12000 })
                  .then(() => true)
                  .catch(
                    async () => (await owner.page.getByText('UI Third is typing…').count()) === 0,
                  );
                note(typingExpired, 'the typing label clears after a timeout');
              }
            }

            const thirdSafetyButton = third.page.getByRole('button', { name: 'Group safety' }).first();
            const thirdSafetyShown = await thirdSafetyButton
              .waitFor({ timeout: 10000 })
              .then(() => true)
              .catch(() => false);
            note(thirdSafetyShown, 'the group header has a safety button');
            if (thirdSafetyShown) {
              await thirdSafetyButton.click();
              const thirdSafetyDialog = third.page.getByRole('dialog');
              const thirdSafetyOpen = await thirdSafetyDialog
                .getByRole('heading', { name: 'Group safety' })
                .waitFor({ timeout: 10000 })
                .then(() => true)
                .catch(() => false);
              note(thirdSafetyOpen, 'group safety controls open');
              if (thirdSafetyOpen) {
                note(
                  (await thirdSafetyDialog
                    .getByRole('button', { name: 'Report this group' })
                    .count()) > 0,
                  'the safety dialog offers a group report',
                );
                const memberProfileButton = thirdSafetyDialog.getByRole('button', {
                  name: 'Profile for UI Member',
                });
                const profileShown = await memberProfileButton
                  .waitFor({ timeout: 10000 })
                  .then(() => true)
                  .catch(() => false);
                if (profileShown) {
                  await memberProfileButton.click();
                  const profileOpen = await third.page
                    .getByRole('dialog', { name: "UI Member's profile" })
                    .waitFor({ timeout: 10000 })
                    .then(() => true)
                    .catch(() => false);
                  note(profileOpen, 'a group member profile opens from the safety list');
                  if (profileOpen) await third.page.keyboard.press('Escape');
                }
              }
            }

            const safetyButton = owner.page.getByRole('button', { name: 'Group safety' }).first();
            const safetyShown = await safetyButton
              .waitFor({ timeout: 10000 })
              .then(() => true)
              .catch(() => false);
            note(safetyShown, 'the group thread has a safety button');
            if (safetyShown) {
              await safetyButton.click();
              const safetyDialog = owner.page.getByRole('dialog');
              const safetyOpen = await safetyDialog
                .getByRole('heading', { name: 'Group safety' })
                .waitFor({ timeout: 10000 })
                .then(() => true)
                .catch(() => false);
              note(safetyOpen, 'the group safety dialog opens');
              if (safetyOpen) {
                note(
                  (await safetyDialog.getByText('UI Member').count()) > 0 &&
                    (await safetyDialog.getByText('UI Third').count()) > 0,
                  'the safety dialog lists the other members',
                );
                note(
                  (await safetyDialog.getByRole('button', { name: 'Report UI Member' }).count()) > 0 &&
                    (await safetyDialog.getByRole('button', { name: 'Profile for UI Member' }).count()) >
                      0 &&
                    (await safetyDialog.getByRole('button', { name: 'Block UI Member' }).count()) > 0 &&
                    (await safetyDialog.getByRole('button', { name: 'Remove UI Member from group' })
                      .count()) > 0,
                  'each member has profile, report, block and remove controls',
                );
                const reportGroupButton = safetyDialog.getByRole('button', {
                  name: 'Report this group',
                });
                await reportGroupButton.click();
                const reportDialog = owner.page.getByRole('dialog');
                const reportOpen = await reportDialog
                  .getByRole('heading', { name: 'Report' })
                  .waitFor({ timeout: 10000 })
                  .then(() => true)
                  .catch(() => false);
                note(reportOpen, 'the group report form opens');
                if (reportOpen) {
                  const reported = owner.page.waitForResponse(
                    (response) =>
                      response.url().endsWith('/api/reports') &&
                      response.request().method() === 'POST' &&
                      response.ok(),
                    { timeout: 10000 },
                  );
                  await reportDialog.getByRole('button', { name: 'Send report' }).click();
                  const reportResponse = await reported.catch(() => null);
                  note(Boolean(reportResponse?.ok()), 'the group report is sent');
                  const reportBody = reportResponse?.request().postDataJSON?.();
                  note(reportBody?.dmId === group.id, 'the report names the group');
                  await reportDialog
                    .waitFor({ state: 'detached', timeout: 5000 })
                    .catch(() => undefined);
                }
                await safetyButton.click();
                const safetyAgain = await owner.page
                  .getByRole('dialog')
                  .getByRole('heading', { name: 'Group safety' })
                  .waitFor({ timeout: 10000 })
                  .then(() => true)
                  .catch(() => false);
                note(safetyAgain, 'group safety opens again');
                if (safetyAgain) {
                  const memberReportButton = owner.page
                    .getByRole('dialog')
                    .getByRole('button', { name: 'Report UI Member' });
                  await memberReportButton.click();
                  const memberReportDialog = owner.page.getByRole('dialog');
                  const memberReportOpen = await memberReportDialog
                    .getByRole('heading', { name: 'Report' })
                    .waitFor({ timeout: 10000 })
                    .then(() => true)
                    .catch(() => false);
                  note(memberReportOpen, 'the member report form opens');
                  if (memberReportOpen) {
                    const memberReported = owner.page.waitForResponse(
                      (response) =>
                        response.url().endsWith('/api/reports') &&
                        response.request().method() === 'POST' &&
                        response.ok(),
                      { timeout: 10000 },
                    );
                    await memberReportDialog.getByRole('button', { name: 'Send report' }).click();
                    const memberReportResponse = await memberReported.catch(() => null);
                    note(Boolean(memberReportResponse?.ok()), 'the member report is sent');
                    const memberReportBody = memberReportResponse?.request().postDataJSON?.();
                    note(
                      memberReportBody?.userId === member.user.id &&
                        memberReportBody?.dmId === group.id,
                      'the member report names the member and the group',
                    );
                    await memberReportDialog
                      .waitFor({ state: 'detached', timeout: 5000 })
                      .catch(() => undefined);
                  }
                }
                await safetyButton.click();
                const safetyForBlock = await owner.page
                  .getByRole('dialog')
                  .getByRole('heading', { name: 'Group safety' })
                  .waitFor({ timeout: 10000 })
                  .then(() => true)
                  .catch(() => false);
                note(safetyForBlock, 'group safety opens for blocking');
                if (safetyForBlock) {
                  const blockButton = owner.page
                    .getByRole('dialog')
                    .getByRole('button', { name: 'Block UI Third' });
                  const blockShown = await blockButton
                    .waitFor({ timeout: 10000 })
                    .then(() => true)
                    .catch(() => false);
                  note(blockShown, 'a member can be blocked from group safety');
                  if (blockShown) {
                    owner.page.once('dialog', (dialog) => void dialog.accept());
                    const blocked = owner.page.waitForResponse(
                      (response) =>
                        response.url().endsWith(`/api/blocks/${third.user.id}`) &&
                        response.request().method() === 'POST' &&
                        response.ok(),
                      { timeout: 10000 },
                    );
                    await blockButton.click();
                    note(
                      await blocked.then((r) => r.ok()).catch(() => false),
                      'the block request succeeds',
                    );
                    const blockGone = await blockButton
                      .waitFor({ state: 'detached', timeout: 10000 })
                      .then(() => true)
                      .catch(() => false);
                    note(blockGone, 'the blocked member leaves the safety list');
                    const ownerBlockedDms = await api(owner.context, 'GET', '/api/dms');
                    note(
                      ownerBlockedDms.body?.dms?.find((entry) => entry.dm.id === group.id)?.dm
                        ?.members?.length === 2,
                      'the blocked member is removed from the shared group',
                    );
                    const thirdAfterBlock = await api(third.context, 'GET', '/api/dms');
                    note(
                      !thirdAfterBlock.body?.dms?.some((entry) => entry.dm.id === group.id),
                      'the blocked member loses the group',
                    );
                    const removeMemberButton = owner.page
                      .getByRole('dialog')
                      .getByRole('button', { name: 'Remove UI Member from group' });
                    const removeMemberShown = await removeMemberButton
                      .waitFor({ timeout: 10000 })
                      .then(() => true)
                      .catch(() => false);
                    note(removeMemberShown, 'a member can be removed from group safety');
                    if (removeMemberShown) {
                      owner.page.once('dialog', (dialog) => void dialog.accept());
                      const removedDirectly = owner.page.waitForResponse(
                        (response) =>
                          response.url().includes(`/api/dms/${group.id}/members/${member.user.id}`) &&
                          response.request().method() === 'DELETE' &&
                          response.ok(),
                        { timeout: 10000 },
                      );
                      await removeMemberButton.click();
                      note(
                        await removedDirectly.then((r) => r.ok()).catch(() => false),
                        'the safety remove request succeeds',
                      );
                      const afterSafetyRemove = await api(owner.context, 'GET', '/api/dms');
                      note(
                        !afterSafetyRemove.body?.dms?.some((entry) => entry.dm.id === group.id),
                        'the group closes when only one person is left',
                      );
                      const memberAfterSafetyRemove = await api(member.context, 'GET', '/api/dms');
                      note(
                        !memberAfterSafetyRemove.body?.dms?.some((entry) => entry.dm.id === group.id),
                        'the removed member loses the group',
                      );
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  /* ------------------------------------ refresh scroll, theme, server folders */

  await serveSlowPicture(owner.page);
  const channelUrl = `${BASE}/g/${guild.id}/${channel.id}`;
  const channelMarker = `Channel scroll marker ${STAMP}`;
  await seedLongMessages(member, `/api/channels/${channel.id}/messages`, channelMarker);
  await owner.page.setViewportSize({ width: 1440, height: 900 });
  await owner.page.goto(channelUrl, { waitUntil: 'domcontentloaded' });
  await owner.page.getByText(channelMarker).first().waitFor({ timeout: 20000 });
  await owner.page.waitForTimeout(500);
  const channelScroll = await scrollSnapshot(owner.page, channelMarker);
  const channelStart = await channelScroll.state();
  note(
    channelStart.max > 100 && channelStart.bottom <= 4,
    'the channel opens at the newest message',
    JSON.stringify(channelStart),
  );
  await owner.page.reload({ waitUntil: 'domcontentloaded' });
  await owner.page.getByText(channelMarker).first().waitFor({ timeout: 20000 });
  await owner.page.waitForTimeout(600);
  const channelReloaded = await channelScroll.state();
  note(
    channelReloaded.bottom <= 4 && channelReloaded.top > 0,
    'a channel refresh stays at the newest message',
    JSON.stringify(channelReloaded),
  );
  // A slow picture can arrive well after the first paint. The list must still
  // hold the newest message in view, and keep it after the next refresh.
  await owner.page.waitForTimeout(1900);
  const channelBeforeLate = await channelScroll.state();
  await addLatePicture(channelScroll.list, 'row');
  await owner.page.waitForTimeout(1100);
  const channelLate = await channelScroll.state();
  note(
    channelLate.bottom <= 4 && channelLate.max >= channelBeforeLate.max + 300,
    'a late picture above the newest message keeps the channel at the bottom',
    JSON.stringify({ before: channelBeforeLate.max, after: channelLate }),
  );
  await owner.page.reload({ waitUntil: 'domcontentloaded' });
  await owner.page.getByText(channelMarker).first().waitFor({ timeout: 20000 });
  await owner.page.waitForTimeout(600);
  const channelAgain = await channelScroll.state();
  note(
    channelAgain.bottom <= 4 && channelAgain.top > 0,
    'the channel stays at the newest message after the next refresh',
    JSON.stringify(channelAgain),
  );

  // A wheel scroll belongs to the reader: release the hold and remember it.
  const channelBox = await channelScroll.list.boundingBox();
  if (channelBox) {
    await owner.page.mouse.move(channelBox.x + channelBox.width / 2, channelBox.y + channelBox.height / 2);
    await owner.page.mouse.wheel(0, -360);
  }
  await owner.page.waitForTimeout(500);
  const wheeled = await channelScroll.state();
  const wheeledAnchor = await channelScroll.anchor();
  note(
    wheeled.bottom > 100 && wheeled.bottom < wheeled.max,
    'a wheel scroll is not pulled back to the bottom',
    JSON.stringify(wheeled),
  );
  await owner.page.reload({ waitUntil: 'domcontentloaded' });
  await owner.page.getByText(channelMarker).first().waitFor({ timeout: 20000 });
  await owner.page.waitForTimeout(700);
  const wheeledAfter = await channelScroll.anchor();
  note(
    Boolean(wheeledAnchor.id) &&
      wheeledAfter.id === wheeledAnchor.id &&
      Math.abs((wheeledAfter.offset ?? 0) - (wheeledAnchor.offset ?? 0)) <= 2,
    'the wheel scroll place survives a refresh',
    `${JSON.stringify(wheeledAnchor)} -> ${JSON.stringify(wheeledAfter)}`,
  );

  await channelScroll.list.evaluate((node) => {
    node.scrollTop = Math.min(240, Math.max(0, node.scrollHeight - node.clientHeight - 40));
  });
  await owner.page.waitForTimeout(500);
  const channelAnchorBefore = await channelScroll.anchor();
  await owner.page.reload({ waitUntil: 'domcontentloaded' });
  await owner.page.getByText(channelMarker).first().waitFor({ timeout: 20000 });
  await owner.page.waitForTimeout(700);
  const channelAnchorAfter = await channelScroll.anchor();
  note(
    Boolean(channelAnchorBefore.id) &&
      channelAnchorAfter.id === channelAnchorBefore.id &&
      Math.abs((channelAnchorAfter.offset ?? 0) - (channelAnchorBefore.offset ?? 0)) <= 2,
    'a channel refresh restores an older scroll place',
    `${JSON.stringify(channelAnchorBefore)} -> ${JSON.stringify(channelAnchorAfter)}`,
  );
  await owner.page.waitForTimeout(1900);
  const channelBeforeAnchorLate = await channelScroll.state();
  await addLatePicture(channelScroll.list, 'top');
  await owner.page.waitForTimeout(1100);
  const channelAnchorLate = await channelScroll.anchor();
  const channelAnchorLateState = await channelScroll.state();
  note(
    channelAnchorLate.id === channelAnchorBefore.id &&
      Math.abs((channelAnchorLate.offset ?? 0) - (channelAnchorBefore.offset ?? 0)) <= 2 &&
      channelAnchorLateState.max >= channelBeforeAnchorLate.max + 300,
    'a late picture keeps the restored channel place',
    `${JSON.stringify(channelAnchorBefore)} -> ${JSON.stringify(channelAnchorLate)}`,
  );

  // A restored position near the top must not fetch an older page while the
  // hold is active. A prepend and the hold correction would move the view twice.
  await channelScroll.list.evaluate((node) => {
    node.querySelector('[data-late-layout]')?.remove();
  });
  await owner.page.waitForTimeout(150);
  await channelScroll.list.evaluate((node) => {
    node.scrollTop = 20;
  });
  await owner.page.waitForTimeout(600);
  const nearTopExpected = await channelScroll.anchor();
  let initialMessages = null;
  let olderRequests = 0;
  const messagesPattern = `**/api/channels/${channel.id}/messages**`;
  await owner.page.route(messagesPattern, async (route) => {
    const requestUrl = new URL(route.request().url());
    if (requestUrl.searchParams.has('before')) {
      olderRequests += 1;
      const first = initialMessages?.[0];
      const older = first
        ? [0, 1, 2].map((index) => ({
            ...first,
            id: `older-${STAMP}-${index}`,
            content: `Older ${index} ${STAMP}\n${'older line\n'.repeat(35)}`,
            createdAt: Number(first.createdAt) - (index + 1) * 60_000,
          }))
        : [];
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ messages: older, hasMore: false }),
      });
    } else {
      const response = await route.fetch();
      const data = await response.json();
      initialMessages = data.messages;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ...data, hasMore: true }),
      });
    }
  });
  await owner.page.reload({ waitUntil: 'domcontentloaded' });
  await owner.page.getByText(channelMarker).first().waitFor({ timeout: 20000 });
  await owner.page.waitForTimeout(900);
  const nearTop = await channelScroll.state();
  const nearTopAnchor = await channelScroll.anchor();
  note(
    olderRequests === 0 &&
      nearTop.top >= 10 &&
      nearTop.top <= 40 &&
      nearTopAnchor.id === nearTopExpected.id &&
      nearTopAnchor.offset === nearTopExpected.offset,
    'a restored near-top place does not load an older page or shift the list',
    JSON.stringify({ olderRequests, nearTopAnchor, expected: nearTopExpected, state: nearTop }),
  );
  await owner.page.unroute(messagesPattern);

  await owner.page.setViewportSize({ width: 390, height: 844 });
  await owner.page.reload({ waitUntil: 'domcontentloaded' });
  await owner.page.getByText(channelMarker).first().waitFor({ timeout: 20000 });
  await owner.page.waitForTimeout(500);
  const channelDrawer = await owner.page.getByRole('navigation', { name: 'Servers' }).boundingBox();
  note(
    !channelDrawer || channelDrawer.x + channelDrawer.width <= 1,
    'a phone refresh stays in the channel chat',
    JSON.stringify(channelDrawer),
  );
  await owner.page.setViewportSize({ width: 1440, height: 900 });

  const openDmResult = await api(owner.context, 'POST', '/api/dms', {
    userId: member.user.id,
  });
  const dmId = openDmResult.body?.dm?.id;
  note(Boolean(dmId), 'a direct message is open for the refresh check', String(openDmResult.status));
  if (dmId) {
    const dmMarker = `DM scroll marker ${STAMP}`;
    await seedLongMessages(member, `/api/dms/${dmId}/messages`, dmMarker);
    await owner.page.goto(`${BASE}/dm/${dmId}`, { waitUntil: 'domcontentloaded' });
    await owner.page.getByText(dmMarker).first().waitFor({ timeout: 20000 });
    await owner.page.waitForTimeout(500);
    const dmScroll = await scrollSnapshot(owner.page, dmMarker);
    const dmStart = await dmScroll.state();
    await owner.page.reload({ waitUntil: 'domcontentloaded' });
    await owner.page.getByText(dmMarker).first().waitFor({ timeout: 20000 });
    await owner.page.waitForTimeout(600);
    const dmReloaded = await dmScroll.state();
    note(
      dmStart.max > 100 && dmReloaded.bottom <= 4 && dmReloaded.top > 0,
      'a direct message refresh stays at the newest message',
      JSON.stringify(dmReloaded),
    );
    await owner.page.waitForTimeout(1900);
    const dmBeforeLate = await dmScroll.state();
    await addLatePicture(dmScroll.list, 'row');
    await owner.page.waitForTimeout(1100);
    const dmLate = await dmScroll.state();
    note(
      dmLate.bottom <= 4 && dmLate.max >= dmBeforeLate.max + 300,
      'a late picture above the newest direct message keeps the bottom',
      JSON.stringify({ before: dmBeforeLate.max, after: dmLate }),
    );
    await owner.page.reload({ waitUntil: 'domcontentloaded' });
    await owner.page.getByText(dmMarker).first().waitFor({ timeout: 20000 });
    await owner.page.waitForTimeout(600);
    const dmAgain = await dmScroll.state();
    note(
      dmAgain.bottom <= 4 && dmAgain.top > 0,
      'the direct message stays at the newest message after the next refresh',
      JSON.stringify(dmAgain),
    );
    await dmScroll.list.evaluate((node) => {
      node.scrollTop = Math.min(220, Math.max(0, node.scrollHeight - node.clientHeight - 40));
    });
    await owner.page.waitForTimeout(500);
    const dmAnchorBefore = await dmScroll.anchor();
    await owner.page.reload({ waitUntil: 'domcontentloaded' });
    await owner.page.getByText(dmMarker).first().waitFor({ timeout: 20000 });
    await owner.page.waitForTimeout(700);
    const dmAnchorAfter = await dmScroll.anchor();
    note(
      Boolean(dmAnchorBefore.id) &&
        dmAnchorAfter.id === dmAnchorBefore.id &&
        Math.abs((dmAnchorAfter.offset ?? 0) - (dmAnchorBefore.offset ?? 0)) <= 2,
      'a direct message refresh restores an older scroll place',
      `${JSON.stringify(dmAnchorBefore)} -> ${JSON.stringify(dmAnchorAfter)}`,
    );
    await owner.page.waitForTimeout(1900);
    const dmBeforeAnchorLate = await dmScroll.state();
    await addLatePicture(dmScroll.list, 'top');
    await owner.page.waitForTimeout(1100);
    const dmAnchorLate = await dmScroll.anchor();
    const dmAnchorLateState = await dmScroll.state();
    note(
      dmAnchorLate.id === dmAnchorBefore.id &&
        Math.abs((dmAnchorLate.offset ?? 0) - (dmAnchorBefore.offset ?? 0)) <= 2 &&
        dmAnchorLateState.max >= dmBeforeAnchorLate.max + 300,
      'a late picture keeps the restored direct message place',
      `${JSON.stringify(dmAnchorBefore)} -> ${JSON.stringify(dmAnchorLate)}`,
    );
    await owner.page.setViewportSize({ width: 390, height: 844 });
    await owner.page.reload({ waitUntil: 'domcontentloaded' });
    await owner.page.getByText(dmMarker).first().waitFor({ timeout: 20000 });
    await owner.page.waitForTimeout(500);
    const dmDrawer = await owner.page.getByRole('navigation', { name: 'Servers' }).boundingBox();
    note(
      !dmDrawer || dmDrawer.x + dmDrawer.width <= 1,
      'a phone refresh stays in the direct message chat',
      JSON.stringify(dmDrawer),
    );
    await owner.page.setViewportSize({ width: 1440, height: 900 });
  }
  await owner.page.unroute(SLOW_PICTURE);

  // The theme is saved to the account, so a second signed-in device paints it.
  const savedTheme = await api(owner.context, 'PUT', '/api/account/appearance', {
    appearance: { theme: 'aurora', customUrl: '', dim: 42 },
  });
  note(savedTheme.status === 200, 'a theme is saved to the account', String(savedTheme.status));
  const deviceContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const deviceLogin = await api(deviceContext, 'POST', '/api/auth/login', {
      username: owner.username,
      password: PASSWORD,
    });
    note(deviceLogin.status === 200, 'a second device signs in', String(deviceLogin.status));
    const devicePage = await deviceContext.newPage();
    await devicePage.goto(channelUrl, { waitUntil: 'domcontentloaded' });
    const themeApplied = await devicePage
      .waitForFunction(() => document.body.dataset.coveTheme === 'aurora', { timeout: 20000 })
      .then(() => true)
      .catch(() => false);
    const dimApplied = await devicePage
      .evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--cove-bg-dim').trim())
      .catch(() => '');
    note(themeApplied && dimApplied === '0.42', 'the second device shows the saved theme and dim level', `${themeApplied} ${dimApplied}`);
  } finally {
    await deviceContext.close().catch(() => undefined);
  }

  // A shared browser must not keep one account's theme or background when the
  // next account signs in.
  const ownerWithBackground = await api(owner.context, 'PUT', '/api/account/appearance', {
    appearance: { theme: 'aurora', customUrl: 'https://example.com/shared-bg.jpg', dim: 42 },
  });
  note(ownerWithBackground.status === 200, 'the first account saves a background for the switch check');
  const switchAccount = await makeAccount(browser, 'ui_switch');
  switcher = switchAccount;
  const switchBoot = await api(switchAccount.context, 'GET', '/api/bootstrap');
  note(switchBoot.body?.appearance === null, 'the second account has no saved appearance yet');
  const sharedContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const firstLogin = await api(sharedContext, 'POST', '/api/auth/login', {
      username: owner.username,
      password: PASSWORD,
    });
    note(firstLogin.status === 200, 'a shared browser signs in as the first account');
    const sharedPage = await sharedContext.newPage();
    await sharedPage.goto(channelUrl, { waitUntil: 'domcontentloaded' });
    const firstLook = await sharedPage
      .waitForFunction(
        () => document.body.dataset.coveTheme === 'aurora' && document.body.dataset.coveBg === 'custom',
        { timeout: 20000 },
      )
      .then(() => true)
      .catch(() => false);
    note(firstLook, 'the first account paints its theme and background on the shared browser');
    const firstLogout = await api(sharedContext, 'POST', '/api/auth/logout');
    note(firstLogout.status === 200, 'the shared browser signs the first account out');
    const secondLogin = await api(sharedContext, 'POST', '/api/auth/login', {
      username: switchAccount.username,
      password: PASSWORD,
    });
    note(secondLogin.status === 200, 'the same browser signs in as the second account');
    await sharedPage.goto(`${BASE}/app`, { waitUntil: 'domcontentloaded' });
    const resetLook = await sharedPage
      .waitForFunction(
        () => document.body.dataset.coveTheme === 'midnight' && !document.body.dataset.coveBg,
        { timeout: 20000 },
      )
      .then(() => true)
      .catch(() => false);
    const reset = await sharedPage
      .evaluate(() => {
        const raw = localStorage.getItem('cove-appearance-v1');
        const stored = raw ? JSON.parse(raw) : {};
        return {
          theme: stored.theme,
          customUrl: stored.customUrl,
          dim: stored.dim,
          bgDim: getComputedStyle(document.documentElement).getPropertyValue('--cove-bg-dim').trim(),
        };
      })
      .catch(() => null);
    note(
      resetLook &&
        reset?.theme === 'midnight' &&
        reset?.customUrl === '' &&
        reset?.dim === 38 &&
        reset?.bgDim === '0.38',
      'the second account starts with the default look, not the first account look',
      JSON.stringify(reset),
    );
    const backLogout = await api(sharedContext, 'POST', '/api/auth/logout');
    note(backLogout.status === 200, 'the shared browser signs the second account out');
    const backLogin = await api(sharedContext, 'POST', '/api/auth/login', {
      username: owner.username,
      password: PASSWORD,
    });
    note(backLogin.status === 200, 'the shared browser signs the first account back in');
    await sharedPage.goto(channelUrl, { waitUntil: 'domcontentloaded' });
    const backLook = await sharedPage
      .waitForFunction(
        () => document.body.dataset.coveTheme === 'aurora' && document.body.dataset.coveBg === 'custom',
        { timeout: 20000 },
      )
      .then(() => true)
      .catch(() => false);
    note(backLook, 'switching back brings the first account look back');
  } finally {
    await sharedContext.close().catch(() => undefined);
    const restored = await api(owner.context, 'PUT', '/api/account/appearance', {
      appearance: { theme: 'aurora', customUrl: '', dim: 42 },
    });
    note(restored.status === 200, 'the first account appearance is restored after the switch check');
  }

  // A Discord-style folder from a drag, renamed in the folder panel, then the
  // folder is removed and the servers reordered from the menu.
  const secondGuildResult = await api(owner.context, 'POST', '/api/guilds', {
    name: `Rail Two ${STAMP}`,
  });
  const secondGuild = secondGuildResult.body?.guild;
  note(secondGuildResult.status === 201 && Boolean(secondGuild), 'a second server exists for the rail');
  const railThirdResult = await api(owner.context, 'POST', '/api/guilds', {
    name: `Rail Three ${STAMP}`,
  });
  const railThird = railThirdResult.body?.guild;
  note(railThirdResult.status === 201 && Boolean(railThird), 'a third server exists for the rail');
  if (secondGuild && railThird) {
    await owner.page.goto(channelUrl, { waitUntil: 'domcontentloaded' });
    await owner.page.getByText(channelMarker).first().waitFor({ timeout: 20000 });
    const firstButton = owner.page.locator(`[data-guild-id="${guild.id}"]`);
    const secondButton = owner.page.locator(`[data-guild-id="${secondGuild.id}"]`);
    const thirdButton = owner.page.locator(`[data-guild-id="${railThird.id}"]`);
    await secondButton.waitFor({ timeout: 15000 });
    await thirdButton.waitFor({ timeout: 15000 });
    const folderPut = owner.page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/account/server-layout') &&
        response.request().method() === 'PUT' &&
        response.ok(),
      { timeout: 15000 },
    );
    await secondButton.dragTo(firstButton);
    const folderSaved = await folderPut.catch(() => null);
    note(Boolean(folderSaved?.ok()), 'dragging one server onto another makes a folder');
    const newFolderButton = owner.page.getByRole('button', { name: 'New folder folder' });
    const folderShown = await newFolderButton
      .waitFor({ timeout: 10000 })
      .then(() => true)
      .catch(() => false);
    note(folderShown, 'the new folder shows in the rail');
    if (folderShown) {
      await newFolderButton.click();
      const folderDialog = owner.page.getByRole('dialog');
      await folderDialog.waitFor({ timeout: 10000 });
      const folderName = `Friends ${STAMP}`;
      const renamePut = owner.page.waitForResponse(
        (response) =>
          response.url().endsWith('/api/account/server-layout') &&
          response.request().method() === 'PUT' &&
          response.ok(),
        { timeout: 10000 },
      );
      await folderDialog.getByLabel('Folder name').fill(folderName);
      await folderDialog.getByLabel('Folder name').press('Enter');
      note(Boolean((await renamePut.catch(() => null))?.ok()), 'the folder name is saved', folderName);
      await owner.page.reload({ waitUntil: 'domcontentloaded' });
      await owner.page.getByText(channelMarker).first().waitFor({ timeout: 20000 });
      const renamedFolder = owner.page.getByRole('button', { name: `${folderName} folder` });
      const renamedShown = await renamedFolder
        .waitFor({ timeout: 10000 })
        .then(() => true)
        .catch(() => false);
      note(renamedShown, 'the folder and its name survive a refresh');
      if (renamedShown) {
        const folderId = await renamedFolder.getAttribute('data-folder-trigger');
        // A folder can be dragged to a rail slot too.
        const folderSlotPut = owner.page.waitForResponse(
          (response) =>
            response.url().endsWith('/api/account/server-layout') &&
            response.request().method() === 'PUT' &&
            response.ok(),
          { timeout: 10000 },
        );
        await railDrag(owner.page, renamedFolder, '[data-rail-slot="2"]', {
          kind: 'folder',
          id: folderId,
        });
        note(
          Boolean((await folderSlotPut.catch(() => null))?.ok()),
          'dragging a folder to a rail slot moves it',
        );
        const afterFolderSlot = await api(owner.context, 'GET', '/api/bootstrap');
        const folderSlotItems = afterFolderSlot.body?.serverLayout?.items ?? [];
        note(
          folderSlotItems[0]?.type === 'guild' &&
            folderSlotItems[0]?.id === railThird.id &&
            folderSlotItems[1]?.id === folderId,
          'the folder slot order is saved on the account',
          JSON.stringify(folderSlotItems),
        );

        // A server can be dragged to a rail slot.
        const guildSlotPut = owner.page.waitForResponse(
          (response) =>
            response.url().endsWith('/api/account/server-layout') &&
            response.request().method() === 'PUT' &&
            response.ok(),
          { timeout: 10000 },
        );
        await railDrag(owner.page, thirdButton, '[data-rail-slot="2"]', {
          kind: 'guild',
          id: railThird.id,
        });
        note(
          Boolean((await guildSlotPut.catch(() => null))?.ok()),
          'dragging a server to a rail slot moves it',
        );
        const afterSlot = await api(owner.context, 'GET', '/api/bootstrap');
        const slotItems = afterSlot.body?.serverLayout?.items ?? [];
        note(
          slotItems[0]?.type === 'folder' &&
            slotItems[0]?.id === folderId &&
            slotItems[1]?.id === railThird.id,
          'the rail slot order is saved on the account',
          JSON.stringify(slotItems),
        );

        // Drag a loose server onto the existing folder.
        const folderDropPut = owner.page.waitForResponse(
          (response) =>
            response.url().endsWith('/api/account/server-layout') &&
            response.request().method() === 'PUT' &&
            response.ok(),
          { timeout: 10000 },
        );
        await thirdButton.dragTo(renamedFolder);
        note(
          Boolean((await folderDropPut.catch(() => null))?.ok()),
          'dragging a server onto a folder adds it',
        );
        const afterFolderDrop = await api(owner.context, 'GET', '/api/bootstrap');
        const droppedFolder = (afterFolderDrop.body?.serverLayout?.items ?? []).find(
          (item) => item.type === 'folder' && item.id === folderId,
        );
        note(
          droppedFolder?.guildIds?.length === 3 && droppedFolder.guildIds.includes(railThird.id),
          'the folder holds all three servers',
          JSON.stringify(droppedFolder?.guildIds),
        );

        await renamedFolder.click();
        const reopened = owner.page.getByRole('dialog');
        await reopened.waitFor({ timeout: 10000 });
        note(
          (await reopened.locator('[data-popup-guild-id]').count()) === 3,
          'all three servers are inside the folder',
        );

        // Reorder two servers inside the folder popup.
        const reorderPut = owner.page.waitForResponse(
          (response) =>
            response.url().endsWith('/api/account/server-layout') &&
            response.request().method() === 'PUT' &&
            response.ok(),
          { timeout: 10000 },
        );
        await reopened
          .locator(`[data-popup-guild-id="${railThird.id}"]`)
          .dragTo(reopened.locator(`[data-popup-guild-id="${guild.id}"]`));
        note(
          Boolean((await reorderPut.catch(() => null))?.ok()),
          'dragging one folder server onto another changes its order',
        );
        const afterReorder = await api(owner.context, 'GET', '/api/bootstrap');
        const reorderedFolder = (afterReorder.body?.serverLayout?.items ?? []).find(
          (item) => item.type === 'folder' && item.id === folderId,
        );
        note(
          JSON.stringify(reorderedFolder?.guildIds) ===
            JSON.stringify([guild.id, railThird.id, secondGuild.id]),
          'the folder server order is saved on the account',
          JSON.stringify(reorderedFolder?.guildIds),
        );

        const colourPut = owner.page.waitForResponse(
          (response) =>
            response.url().endsWith('/api/account/server-layout') &&
            response.request().method() === 'PUT' &&
            response.ok(),
          { timeout: 10000 },
        );
        await reopened.getByRole('button', { name: 'Folder colour 2' }).click();
        note(Boolean((await colourPut.catch(() => null))?.ok()), 'a folder colour is saved');
        await reopened.getByLabel('Folder name').fill('Wrong folder name');
        await reopened.getByLabel('Folder name').press('Escape');
        await reopened.waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});
        note(
          (await owner.page.getByRole('button', { name: `${folderName} folder` }).count()) === 1,
          'Escape cancels a folder rename',
        );

        // The same account and folder on a phone: touch long-press and panel fit.
        const phoneContext = await browser.newContext({
          viewport: { width: 390, height: 844 },
          hasTouch: true,
          isMobile: true,
        });
        try {
          const phoneLogin = await api(phoneContext, 'POST', '/api/auth/login', {
            username: owner.username,
            password: PASSWORD,
          });
          note(phoneLogin.status === 200, 'a phone signs in to the same account');
          const phonePage = await phoneContext.newPage();
          await phonePage.goto(`${BASE}/app`, { waitUntil: 'domcontentloaded' });
          const phoneFolder = phonePage.getByRole('button', { name: `${folderName} folder` });
          const phoneFolderShown = await phoneFolder
            .waitFor({ timeout: 20000 })
            .then(() => true)
            .catch(() => false);
          note(phoneFolderShown, 'the saved folder follows the account to a phone');
          if (phoneFolderShown) {
            await phoneFolder.scrollIntoViewIfNeeded();
            const box = await phoneFolder.boundingBox();
            if (box) {
              const touch = {
                pointerType: 'touch',
                pointerId: 1,
                isPrimary: true,
                bubbles: true,
                clientX: box.x + box.width / 2,
                clientY: box.y + box.height / 2,
              };
              await phoneFolder.dispatchEvent('pointerdown', touch);
              await phonePage.waitForTimeout(700);
              const phoneMenu = phonePage.getByRole('menu', { name: `${folderName} options` });
              const phoneMenuShown = await phoneMenu
                .waitFor({ timeout: 3000 })
                .then(() => true)
                .catch(() => false);
              note(phoneMenuShown, 'touch long-press opens the folder menu');
              await phoneFolder.dispatchEvent('pointerup', touch).catch(() => undefined);
              await phonePage.keyboard.press('Escape');
              await phonePage.waitForTimeout(850);
            }
            await phoneFolder.click();
            const phonePopup = phonePage.getByRole('dialog');
            const phonePopupShown = await phonePopup
              .waitFor({ timeout: 10000 })
              .then(() => true)
              .catch(() => false);
            const phoneBox = phonePopupShown ? await phonePopup.boundingBox() : null;
            note(
              Boolean(phoneBox) &&
                phoneBox.x >= 0 &&
                phoneBox.y >= 0 &&
                phoneBox.x + phoneBox.width <= 390 &&
                phoneBox.y + phoneBox.height <= 844,
              'the folder panel fits inside a phone screen',
              JSON.stringify(phoneBox),
            );
          }
        } finally {
          await phoneContext.close().catch(() => undefined);
        }

        await owner.page.getByRole('button', { name: `${folderName} folder` }).click();
        const reopenedForDelete = owner.page.getByRole('dialog');
        await reopenedForDelete.waitFor({ timeout: 10000 });
        const deletePut = owner.page.waitForResponse(
          (response) =>
            response.url().endsWith('/api/account/server-layout') &&
            response.request().method() === 'PUT' &&
            response.ok(),
          { timeout: 10000 },
        );
        await reopenedForDelete.getByRole('button', { name: 'Delete folder' }).click();
        note(Boolean((await deletePut.catch(() => null))?.ok()), 'a folder can be removed');
        await firstButton.waitFor({ timeout: 10000 });
        await secondButton.waitFor({ timeout: 10000 });
        await thirdButton.waitFor({ timeout: 10000 });
        const orderPut = owner.page.waitForResponse(
          (response) =>
            response.url().endsWith('/api/account/server-layout') &&
            response.request().method() === 'PUT' &&
            response.ok(),
          { timeout: 10000 },
        );
        await secondButton.click({ button: 'right' });
        const moveUp = owner.page.getByRole('menuitem', { name: 'Move up' });
        if (await moveUp.isEnabled()) {
          await moveUp.click();
        } else {
          await owner.page.getByRole('menuitem', { name: 'Move down' }).click();
        }
        note(Boolean((await orderPut.catch(() => null))?.ok()), 'a server can be moved in the rail order');
        const layoutAfterOrder = await api(owner.context, 'GET', '/api/bootstrap');
        const order = layoutAfterOrder.body?.serverLayout?.items ?? [];
        note(
          order.length === 3 && order.every((item) => item.type === 'guild'),
          'the rail order is saved on the account',
          JSON.stringify(order),
        );
      }
    }
  }
} finally {
  if (attachmentFile) fs.rmSync(attachmentFile, { force: true });
  await cleanup(switcher);
  await cleanup(third);
  await cleanup(member);
  await cleanup(owner);
  await browser.close().catch(() => undefined);
}

console.log(failures === 0 ? 'ui follow-ups passed' : `ui follow-ups failed: ${failures}`);
process.exit(failures === 0 ? 0 : 1);
