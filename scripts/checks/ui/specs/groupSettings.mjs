import { note, skip, api } from '../harness.mjs';

export async function checkGroupSettings(ctx) {
  const { owner, third, group } = ctx;
  if (!group) {
    skip('group settings checks', 'the group was not created');
    return;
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
    const renamedName = ctx.groupRenamedName;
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
      const notifyRestored = owner.page.waitForResponse(
        (response) =>
          response.url().endsWith(`/api/dms/${group.id}/notify`) &&
          response.request().method() === 'PUT' &&
          response.ok(),
        { timeout: 10000 },
      );
      await settingsDialog.getByRole('button', { name: 'All messages' }).click();
      await notifyRestored.catch(() => undefined);
    } else {
      skip('group notice choice checks', 'the notice choices were not shown');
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
        } else {
          skip('invite landing page heading', 'the invite link did not open the group');
        }
      } else {
        skip('opening the group invite link', 'the invite link was not shown');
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
    } else {
      skip('group invite link checks', 'the invite link control was not shown');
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
        } else {
          skip('accepting the group invitation', 'no invite id was returned');
        }
        const afterAdd = await api(owner.context, 'GET', '/api/dms');
        note(
          afterAdd.body?.dms?.find((entry) => entry.dm.id === group.id)?.dm?.members
            ?.length === 3,
          'the group holds three people again',
        );
      } else {
        skip('inviting the removed friend', 'the invite control was not shown');
      }
    } else {
      skip('removing and inviting a group member', 'the remove control was not shown');
    }
    await owner.page.keyboard.press('Escape');
    const renamedHeading = owner.page.locator('header h1', { hasText: renamedName }).first();
    note(
      await renamedHeading.waitFor({ timeout: 10000 }).then(() => true).catch(() => false),
      'the renamed group shows in the open thread',
    );
  } else {
    skip('group settings checks', 'the settings dialog did not open');
  }
}
