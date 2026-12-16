import { BASE, note, skip, api } from '../harness.mjs';

/** Group conversation history, live messages and typing in the browser. */
export async function checkGroupChat(ctx) {
  const { owner, third, group } = ctx;
  if (!group) {
    skip('group chat and safety checks', 'the group was not created');
    return;
  }
  await third.page.goto(`${BASE}/dm/${group.id}`, { waitUntil: 'domcontentloaded' });
  const thirdHeading = third.page
    .locator('header h1', { hasText: ctx.groupRenamedName })
    .first();
  const thirdOpen = await thirdHeading
    .waitFor({ timeout: 20000 })
    .then(() => true)
    .catch(() => false);
  note(thirdOpen, 'the added friend opens the group from its link');
  const historySeen = await third.page
    .getByText(ctx.groupGreeting)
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
  const thirdBox = third.page.getByPlaceholder(`Message ${ctx.groupRenamedName}`);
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
    } else {
      skip('typing timeout check', 'the typing label did not show again');
    }
  } else {
    skip('group typing checks', 'the group message box was not shown');
  }
}
