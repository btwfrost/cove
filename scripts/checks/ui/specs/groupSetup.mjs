import { BASE, STAMP, note, skip, api, makeAccount } from '../harness.mjs';

function waitForDraftSave(page, scope, content) {
  return page.waitForResponse(
    (response) => {
      if (response.url().endsWith('/api/drafts') && response.request().method() === 'PUT') {
        try {
          const body = JSON.parse(response.request().postData() ?? '{}');
          return body.scope === scope && body.content === content;
        } catch {
          return false;
        }
      }
      return false;
    },
    { timeout: 10000 },
  );
}

export async function setupGroupDm(ctx) {
  const { browser, owner, member } = ctx;
  const third = await makeAccount(browser, 'ui_third');
  ctx.third = third;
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
  // A standalone group run has not accepted the member's friend request yet.
  await api(owner.context, 'POST', '/api/friends/accept', { userId: member.user.id });

  await owner.page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
  const homeButton = owner.page.getByRole('button', { name: 'Direct messages' }).first();
  const homeShown = await homeButton.waitFor({ timeout: 20000 }).then(() => true).catch(() => false);
  if (homeShown) await homeButton.click();
  else skip('opening direct messages', 'the direct messages button was not shown');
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
        ctx.groupName = groupName;
        ctx.groupRenamedName = `Renamed Crew ${STAMP}`;
        ctx.groupGreeting = 'Hello group from the browser.';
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
            ctx.group = group;
            const box = owner.page.getByPlaceholder(`Message ${groupName}`);
            const boxShown = await box.waitFor({ timeout: 10000 }).then(() => true).catch(() => false);
            note(boxShown, 'the group has its own message box');
            if (boxShown) {
              const draftText = 'Saved draft from the browser.';
              const draftScope = `dm:${group.id}`;
              const draftSave = waitForDraftSave(owner.page, draftScope, draftText);
              await box.fill(draftText);
              const draftResponse = await draftSave.catch(() => null);
              const draftSaved = await api(owner.context, 'GET', '/api/drafts');
              note(
                Boolean(draftResponse?.ok()) &&
                  draftSaved.body?.drafts?.some(
                    (row) => row.scope === draftScope && row.content === draftText,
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
                    } else {
                      skip('canceling the scheduled message request', 'the queued message was not listed');
                    }
                    await reopen
                      .getByRole('button', { name: 'Cancel', exact: true })
                      .first()
                      .click();
                  } else {
                    skip('canceling a scheduled message', 'no scheduled message id was returned');
                  }
                  const hadDraft = (await box.inputValue().catch(() => '')) !== '';
                  const clearSave = hadDraft
                    ? waitForDraftSave(owner.page, `dm:${group.id}`, '')
                    : null;
                  await box.fill('');
                  if (clearSave) await clearSave.catch(() => null);
                } else {
                  skip('scheduling a group message', 'the schedule dialog did not open');
                }
              } else {
                skip('group schedule checks', 'the schedule button was not enabled');
              }
              const groupMessage = ctx.groupGreeting;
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
            } else {
              skip('group composer checks', 'the group message box was not shown');
            }
          } else {
            skip('group creation checks', 'the created group was not in the DM list');
          }
        } else {
          skip('group chat checks', 'the group conversation did not open');
        }
      } else {
        skip('creating a group', 'the new group dialog did not open');
      }
    } else {
      skip('group dialog checks', 'the new message dialog did not open');
    }
  } else {
    skip('new message dialog checks', 'the new message button was not shown');
  }
}
