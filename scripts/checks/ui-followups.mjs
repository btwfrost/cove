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

const browser = await chromium.launch({ headless: true });
let owner = null;
let member = null;
let third = null;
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
                const addButton = settingsDialog.getByRole('button', { name: 'Add UI Third' });
                const addShown = await addButton
                  .waitFor({ timeout: 10000 })
                  .then(() => true)
                  .catch(() => false);
                note(addShown, 'the removed friend is offered to add back');
                if (addShown) {
                  const added = owner.page.waitForResponse(
                    (response) =>
                      response.url().endsWith(`/api/dms/${group.id}/members`) &&
                      response.request().method() === 'POST' &&
                      response.ok(),
                    { timeout: 10000 },
                  );
                  await addButton.click();
                  note(
                    await added.then((r) => r.ok()).catch(() => false),
                    'a friend can be added back to the group',
                  );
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
            note(
              (await third.page.getByText('Hello group from the browser.').count()) > 0,
              'the added friend reads the group history',
            );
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
} finally {
  await cleanup(third);
  await cleanup(member);
  await cleanup(owner);
  await browser.close().catch(() => undefined);
}

console.log(failures === 0 ? 'ui follow-ups passed' : `ui follow-ups failed: ${failures}`);
process.exit(failures === 0 ? 0 : 1);
