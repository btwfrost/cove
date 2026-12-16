import os from 'node:os';
import path from 'node:path';
import { BASE, note, skip, api, visible } from '../harness.mjs';

export async function checkRoleGroupsAndInbox(ctx) {
  const { owner, member, guild, channel, newsChannel, roleId } = ctx;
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
  } else {
    skip('opening the Roles page from the server menu', 'the Roles item was not shown');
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
  } else {
    skip('changing the role show-separately switch', 'the switch was not shown');
  }
}
