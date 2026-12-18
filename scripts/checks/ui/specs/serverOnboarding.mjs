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
 * Server onboarding through the real browser: the Onboarding tab (rules, join
 * questions, screening switch) and the member rules screen that blocks posting
 * until the member accepts.
 */
export async function checkServerOnboarding(ctx) {
  const { owner, member } = ctx;
  const page = owner.page;
  let labGuild = null;

  try {
    const created = await api(owner.context, 'POST', '/api/guilds', {
      name: `Rules Lab ${STAMP}`,
    });
    labGuild = created.body?.guild ?? null;
    note(
      created.status === 201 && Boolean(labGuild?.id),
      'a separate server is ready for onboarding checks',
    );
    if (!labGuild?.id) {
      skip('server onboarding checks', 'the separate server was not made');
      return;
    }
    const general =
      labGuild.channels.find((entry) => entry.name === 'general') ??
      labGuild.channels.find((entry) => entry.type === 'text');
    if (!general?.id) {
      note(false, 'the onboarding server has a text channel');
      return;
    }
    await page.goto(`${BASE}/g/${labGuild.id}/${general.id}`, { waitUntil: 'domcontentloaded' });
    const channelReady = await visible(
      page.getByRole('heading', { name: general.name }).first(),
      20000,
    );
    note(channelReady, 'the onboarding server opens');
    if (!channelReady) return;

    /* ---------------------------------------------------- settings tab */

    const pane = await openSettings(page, labGuild, 'Onboarding');
    note(
      await visible(pane.getByRole('heading', { name: /Onboarding/ }).first(), 5000),
      'the Onboarding tab opens',
    );
    note(
      await visible(pane.getByText('Require members to accept the rules', { exact: true }).first(), 5000),
      'the screening switch has a label',
    );

    await pane.getByRole('button', { name: 'Add rule', exact: true }).click();
    await pane.getByLabel('Rule 1 title').fill('Be kind');
    await pane.getByLabel('Rule 1 details').fill('Treat everyone with respect.');
    const rulesSaved = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/api/guilds/${labGuild.id}/onboarding/rules`) &&
        response.request().method() === 'PUT' &&
        response.ok(),
      { timeout: 10000 },
    );
    await pane.getByRole('button', { name: 'Save rules', exact: true }).click();
    note(Boolean(await rulesSaved.catch(() => null)), 'the Onboarding tab saves a server rule');

    await pane.getByRole('button', { name: 'Add question', exact: true }).click();
    await pane.getByLabel('Question 1 prompt').fill('What brings you here?');
    await pane.getByLabel('Question 1 answers').fill('Friends\nLearning');
    const questionsSaved = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/api/guilds/${labGuild.id}/onboarding/questions`) &&
        response.request().method() === 'PUT' &&
        response.ok(),
      { timeout: 10000 },
    );
    await pane.getByRole('button', { name: 'Save questions', exact: true }).click();
    note(Boolean(await questionsSaved.catch(() => null)), 'the Onboarding tab saves a join question');

    const switched = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/api/guilds/${labGuild.id}/onboarding`) &&
        response.request().method() === 'PATCH' &&
        response.ok(),
      { timeout: 10000 },
    );
    const toggle = pane.getByRole('switch', { name: 'Require members to accept the rules' });
    await toggle.click();
    note(Boolean(await switched.catch(() => null)), 'the screening switch turns membership screening on');
    note(
      await until(async () => (await toggle.getAttribute('aria-checked')) === 'true', 5000),
      'the switch shows screening is on',
    );
    await shot(page, 'server-onboarding-tab');
    await pane.getByRole('button', { name: 'Back to Cove' }).click();
    await hidden(pane, 6000);

    /* ---------------------------------------------------- member screen */

    let invite = labGuild.inviteCode;
    if (!invite) {
      const settings = await api(owner.context, 'GET', `/api/guilds/${labGuild.id}/settings`);
      invite = settings.body?.invites?.[0]?.code;
    }
    const joined = await api(member.context, 'POST', `/api/invites/${invite}`);
    note(joined.status === 200, 'the second account joins the screened server', String(joined.status));

    const blocked = await api(member.context, 'POST', `/api/channels/${general.id}/messages`, {
      content: 'Post before the rules',
    });
    note(
      blocked.status === 403 && /Accept the server rules/.test(String(blocked.body?.error ?? '')),
      'the server refuses a post before the rules are accepted',
      String(blocked.status),
    );

    const memberPage = member.page;
    await memberPage.goto(`${BASE}/g/${labGuild.id}/${general.id}`, {
      waitUntil: 'domcontentloaded',
    });
    const dialog = memberPage.getByRole('dialog', { name: `Welcome to ${labGuild.name}` });
    const opened = await visible(dialog, 15000);
    note(opened, 'the rules screen opens when a member enters the screened server');
    if (opened) {
      note(
        await visible(dialog.getByText('Be kind', { exact: false }).first(), 5000),
        'the rules screen shows the server rule',
      );
      note(
        await visible(dialog.getByText('What brings you here?', { exact: true }), 5000),
        'the rules screen shows the join question',
      );
      const accept = dialog.getByRole('button', { name: 'Accept rules', exact: true });
      note(await accept.isDisabled(), 'Accept rules waits for the join question answer');
      await dialog.getByRole('radio').nth(1).check();
      note(!(await accept.isDisabled()), 'Accept rules turns on after an answer is picked');
      const accepted = memberPage.waitForResponse(
        (response) =>
          response.url().endsWith(`/api/guilds/${labGuild.id}/onboarding/accept`) &&
          response.request().method() === 'POST' &&
          response.ok(),
        { timeout: 10000 },
      );
      await accept.click();
      note(Boolean(await accepted.catch(() => null)), 'the member accepts the rules');
      note(await hidden(dialog, 6000), 'the rules screen closes after acceptance');
      await shot(memberPage, 'onboarding-accepted');

      const editor = memberPage.getByPlaceholder(`Message #${general.name}`);
      const composerShown = await visible(editor, 6000);
      note(composerShown, 'the composer appears after the rules are accepted');
      if (composerShown) {
        note(
          (await memberPage.getByText('Accept the server rules to post in this server.').count()) === 0,
          'the posting banner is gone after acceptance',
        );
        const sent = memberPage.waitForResponse(
          (response) =>
            response.url().endsWith(`/api/channels/${general.id}/messages`) &&
            response.request().method() === 'POST' &&
            response.ok(),
          { timeout: 10000 },
        );
        await editor.fill(`Hello after rules ${STAMP}`);
        await editor.press('Enter');
        note(Boolean(await sent.catch(() => null)), 'the member posts after accepting the rules');
        note(
          await visible(memberPage.getByText(`Hello after rules ${STAMP}`).first(), 8000),
          'the new message shows in the chat',
        );
      }
    }
  } finally {
    if (labGuild?.id) {
      await api(owner.context, 'DELETE', `/api/guilds/${labGuild.id}`).catch(() => undefined);
    }
  }
}
