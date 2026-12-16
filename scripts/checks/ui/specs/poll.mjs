import { BASE, note, skip, visible } from '../harness.mjs';

export async function checkPoll(ctx) {
  const { owner, guild, channel } = ctx;
  // A poll can be built and voted on from the real message box.
  await owner.page.goto(`${BASE}/g/${guild.id}/${channel.id}`, {
    waitUntil: 'domcontentloaded',
  });
  await owner.page
    .getByRole('heading', { name: channel.name })
    .waitFor({ timeout: 20000 })
    .catch(() => null);
  const pollButton = owner.page.getByRole('button', { name: 'Create a poll' }).first();
  const pollButtonShown = await visible(pollButton, 15000);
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
    const chosen = owner.page.getByRole('button', { name: /Cake/ }).first();
    await chosen.click();
    const voteSaved = await voted.then(() => true).catch(() => false);
    note(voteSaved, 'a poll vote is saved');
    await owner.page
      .waitForFunction(
        () => {
          const button = [...document.querySelectorAll('button[aria-pressed]')].find((node) =>
            /Cake/.test(node.textContent ?? ''),
          );
          return button?.getAttribute('aria-pressed') === 'true';
        },
        null,
        { timeout: 5000 },
      )
      .catch(() => undefined);
    note((await chosen.getAttribute('aria-pressed')) === 'true', 'the chosen answer is marked');
  } else {
    skip('poll creation and vote checks', 'the poll button was not shown');
  }
}
