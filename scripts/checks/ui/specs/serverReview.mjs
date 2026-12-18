import fs from 'node:fs';
import path from 'node:path';
import { BASE, STAMP, note, skip, visible, hidden, until, api } from '../harness.mjs';
import { openSettings } from '../settingsTools.mjs';

async function shot(page, name) {
  const dir = process.env.UI_SCREENSHOT_DIR;
  if (!dir) return;
  try {
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: false, timeout: 5000 });
  } catch {
    /* a screenshot must never fail the check */
  }
}

/**
 * Membership review through the real browser: the review switch, the join
 * request queue with answers, approval, the member waiting screen and the
 * slash command picker in the composer.
 */
export async function checkServerReview(ctx) {
  const { owner, member } = ctx;
  const page = owner.page;
  const memberPage = member.page;
  let labGuild = null;
  let botId = null;

  try {
    const created = await api(owner.context, 'POST', '/api/guilds', {
      name: `Review Lab ${STAMP}`,
    });
    labGuild = created.body?.guild ?? null;
    note(
      created.status === 201 && Boolean(labGuild?.id),
      'a separate server is ready for review checks',
    );
    if (!labGuild?.id) {
      skip('server review checks', 'the separate server was not made');
      return;
    }
    const general =
      labGuild.channels.find((entry) => entry.name === 'general') ??
      labGuild.channels.find((entry) => entry.type === 'text');
    if (!general?.id) {
      note(false, 'the review server has a text channel');
      return;
    }
    const url = `/api/guilds/${labGuild.id}/onboarding`;
    const savedRules = await api(owner.context, 'PUT', `${url}/rules`, {
      rules: [{ title: 'Be kind', description: 'Treat people well.' }],
    });
    note(savedRules.status === 200, 'the review server has a rule');
    const savedQuestions = await api(owner.context, 'PUT', `${url}/questions`, {
      questions: [{ prompt: 'Why join?', options: ['Friends', 'Learning'] }],
    });
    note(savedQuestions.status === 200, 'the review server has a join question');

    // A small bot with a slash command, used for the composer picker.
    const botName = `pickerbot_${STAMP}`.slice(0, 24);
    const madeBot = await api(owner.context, 'POST', '/api/bots', {
      name: 'Picker Bot',
      username: botName,
      scopes: ['read', 'write'],
    });
    const bot = madeBot.body?.bot ?? null;
    const botToken = madeBot.body?.token ?? '';
    note(madeBot.status === 201 && Boolean(bot?.id), 'a bot is ready for the command picker');
    if (bot?.id) {
      botId = bot.id;
      await api(owner.context, 'POST', `/api/bots/${bot.id}/servers`, {
        guildId: labGuild.id,
      });
      const registered = await owner.context.request.fetch(`${BASE}/api/bot/commands`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${botToken}`, 'content-type': 'application/json' },
        data: { commands: [{ name: 'ping', description: 'Replies with pong' }] },
        failOnStatusCode: false,
      });
      note(registered.status() === 200, 'the bot registers a slash command');
    }

    await page.goto(`${BASE}/g/${labGuild.id}/${general.id}`, { waitUntil: 'domcontentloaded' });
    const channelReady = await visible(
      page.getByRole('heading', { name: general.name }).first(),
      20000,
    );
    note(channelReady, 'the review server opens');
    if (!channelReady) return;

    /* ----------------------------------------------- onboarding review tab */

    const pane = await openSettings(page, labGuild, 'Onboarding');
    const reviewSwitch = pane.getByRole('switch', {
      name: 'Review new members before they can post',
    });
    note(
      await visible(reviewSwitch, 5000),
      'the Onboarding tab shows the review switch',
    );
    note(
      await reviewSwitch.isDisabled(),
      'the review switch waits for membership screening',
    );

    const screeningDone = page.waitForResponse(
      (response) =>
        response.url().endsWith(url) &&
        response.request().method() === 'PATCH' &&
        response.ok(),
      { timeout: 10000 },
    );
    await pane.getByRole('switch', { name: 'Require members to accept the rules' }).click();
    note(Boolean(await screeningDone.catch(() => null)), 'membership screening turns on');
    note(
      await until(async () => !(await reviewSwitch.isDisabled()), 5000),
      'the review switch turns on after screening',
    );

    const reviewDone = page.waitForResponse(
      (response) =>
        response.url().endsWith(url) &&
        response.request().method() === 'PATCH' &&
        response.ok(),
      { timeout: 10000 },
    );
    await reviewSwitch.click();
    note(Boolean(await reviewDone.catch(() => null)), 'the review switch turns review on');
    note(
      await until(async () => (await reviewSwitch.getAttribute('aria-checked')) === 'true', 5000),
      'the switch shows review is on',
    );
    await shot(page, 'server-review-tab');

    /* ---------------------------------------------------- command picker */

    await pane.getByRole('button', { name: 'Back to Cove' }).click();
    await hidden(pane, 6000);
    const editor = page.getByPlaceholder(`Message #${general.name}`);
    await visible(editor, 8000);
    await editor.fill('/');
    const commandList = page.getByRole('listbox', { name: 'Bot commands' });
    const commandShown = await visible(commandList, 5000);
    note(commandShown, 'typing a slash shows the bot command picker');
    if (commandShown) {
      const option = commandList.getByRole('option').filter({ hasText: '/ping' }).first();
      note(await visible(option, 3000), 'the picker lists the bot slash command');
      await option.click();
      const picked = await until(async () => (await editor.inputValue()) === '/ping ', 3000);
      note(picked, 'picking a command fills the composer');
      await editor.fill('');
    }

    /* ------------------------------------------------------ member joins */

    let invite = labGuild.inviteCode;
    if (!invite) {
      const settings = await api(owner.context, 'GET', `/api/guilds/${labGuild.id}/settings`);
      invite = settings.body?.invites?.[0]?.code;
    }
    const joined = await api(member.context, 'POST', `/api/invites/${invite}`);
    note(joined.status === 200, 'the second account joins the review server', String(joined.status));

    await memberPage.goto(`${BASE}/g/${labGuild.id}/${general.id}`, {
      waitUntil: 'domcontentloaded',
    });
    const dialog = memberPage.getByRole('dialog', { name: `Welcome to ${labGuild.name}` });
    const opened = await visible(dialog, 15000);
    note(opened, 'the rules screen opens for the new member');
    if (opened) {
      await dialog.getByRole('radio').nth(1).check();
      const accepted = memberPage.waitForResponse(
        (response) =>
          response.url().endsWith(`${url}/accept`) &&
          response.request().method() === 'POST' &&
          response.ok(),
        { timeout: 10000 },
      );
      await dialog.getByRole('button', { name: 'Accept rules', exact: true }).click();
      note(Boolean(await accepted.catch(() => null)), 'the member sends the join request');
      note(
        await visible(dialog.getByText('Waiting for approval', { exact: true }).first(), 6000),
        'the rules screen shows the waiting state',
      );
      await shot(memberPage, 'server-review-pending');
      await dialog.getByRole('button', { name: 'Close', exact: true }).click();
      note(await hidden(dialog, 6000), 'the member can close the waiting screen');
      note(
        await visible(
          memberPage.getByText('Your join request is waiting for approval.').first(),
          5000,
        ),
        'the chat shows the waiting banner',
      );
      note(
        (await memberPage.getByPlaceholder(`Message #${general.name}`).count()) === 0,
        'the composer stays hidden while review is pending',
      );
    }

    /* ----------------------------------------------------- owner approves */

    const ownerPane = await openSettings(page, labGuild, 'Onboarding');
    const row = ownerPane.locator('li', { hasText: 'UI Member' }).first();
    note(await visible(row, 8000), 'the join request shows in the review queue');
    note(
      await visible(row.getByText('Why join?', { exact: true }).first(), 3000),
      'the queue shows the join question',
    );
    note(
      await visible(row.getByText('Learning', { exact: true }).first(), 3000),
      'the queue shows the member answer',
    );
    await shot(page, 'server-review-queue');
    const approved = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/review/${member.user.id}/approve`) &&
        response.request().method() === 'POST' &&
        response.ok(),
      { timeout: 10000 },
    );
    await row.getByRole('button', { name: /^Approve/ }).click();
    note(Boolean(await approved.catch(() => null)), 'the owner approves the join request');
    note(
      await visible(ownerPane.getByText('No requests are waiting.').first(), 6000),
      'the approved request leaves the queue',
    );
    await shot(page, 'server-review-approved');

    /* ------------------------------------------------ member can now post */

    const editorAfter = memberPage.getByPlaceholder(`Message #${general.name}`);
    const composerBack = await visible(editorAfter, 8000);
    note(composerBack, 'approval opens the composer for the member');
    if (composerBack) {
      note(
        (await memberPage.getByText('Your join request is waiting for approval.').count()) === 0,
        'the waiting banner is gone after approval',
      );
      const sent = memberPage.waitForResponse(
        (response) =>
          response.url().endsWith(`/api/channels/${general.id}/messages`) &&
          response.request().method() === 'POST' &&
          response.ok(),
        { timeout: 10000 },
      );
      await editorAfter.fill(`Approved and talking ${STAMP}`);
      await editorAfter.press('Enter');
      note(Boolean(await sent.catch(() => null)), 'the approved member posts a message');
      note(
        await visible(memberPage.getByText(`Approved and talking ${STAMP}`).first(), 8000),
        'the approved message shows in the chat',
      );
    }
  } finally {
    if (botId) {
      await api(owner.context, 'DELETE', `/api/bots/${botId}`).catch(() => undefined);
    }
    if (labGuild?.id) {
      await api(owner.context, 'DELETE', `/api/guilds/${labGuild.id}`).catch(() => undefined);
    }
  }
}
