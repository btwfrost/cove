import fs from 'node:fs';
import path from 'node:path';
import { WebSocket } from 'ws';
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
        data: {
          commands: [
            {
              name: 'ping',
              description: 'Replies with pong',
              options: [
                {
                  name: 'color',
                  description: 'Colour',
                  type: 'string',
                  choices: [
                    { name: 'Red', value: 'red' },
                    { name: 'Blue', value: 'blue' },
                  ],
                },
                {
                  name: 'item',
                  description: 'Item',
                  type: 'string',
                  autocomplete: true,
                },
              ],
            },
          ],
        },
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
      const choiceList = page.getByRole('listbox', { name: 'Command choices' });
      const choiceShown = await visible(choiceList, 4000);
      note(choiceShown, 'a command option shows its static choices');
      if (choiceShown) {
        const blue = choiceList.getByRole('option').filter({ hasText: 'Blue' }).first();
        note(await visible(blue, 3000), 'the choices list includes Blue');
        await blue.click();
        const filled = await until(async () => (await editor.inputValue()) === '/ping blue ', 3000);
        note(filled, 'picking a choice fills the command text');
      }
      await editor.fill('');
    }

    /* ------------------------------------------------- message components */

    let botGateway = null;
    try {
      botGateway = new WebSocket(`${BASE.replace('http', 'ws')}/ws`, {
        headers: { authorization: `Bearer ${botToken}` },
      });
      botGateway.on('error', () => undefined);
      const botReady = new Promise((resolve) => {
        botGateway.on('message', async (raw) => {
          let frame;
          try {
            frame = JSON.parse(String(raw));
          } catch {
            return;
          }
          if (frame.type === 'bot:ready') resolve(true);
          if (
            frame.type === 'dispatch' &&
            frame.event === 'INTERACTION_AUTOCOMPLETE'
          ) {
            await owner.context.request
              .fetch(`${BASE}/api/bot/interactions/${frame.data.id}/autocomplete`, {
                method: 'POST',
                headers: {
                  authorization: `Bearer ${botToken}`,
                  'content-type': 'application/json',
                },
                data: { choices: [{ name: 'Alpha item', value: 'alpha' }] },
                failOnStatusCode: false,
              })
              .catch(() => undefined);
          }
          if (
            frame.type === 'dispatch' &&
            frame.event === 'INTERACTION_CREATE' &&
            frame.data?.type === 'component'
          ) {
            const body =
              frame.data.customId === 'open_form'
                ? {
                    modal: {
                      customId: 'feedback',
                      title: 'Quick feedback',
                      components: [
                        {
                          components: [
                            {
                              type: 'text',
                              customId: 'note',
                              label: 'Note',
                              style: 'paragraph',
                              required: true,
                              maxLength: 200,
                            },
                          ],
                        },
                      ],
                    },
                  }
                : frame.data.customId === 'approve'
                  ? {
                      content: 'Approved in the browser',
                      updateMessage: true,
                      components: [
                        {
                          components: [
                            {
                              type: 'select',
                              customId: 'pick',
                              placeholder: 'Pick a colour',
                              options: [
                                { label: 'Red', value: 'red' },
                                { label: 'Blue', value: 'blue' },
                              ],
                            },
                          ],
                        },
                      ],
                    }
                  : {
                      content: `Picked ${frame.data.values.join(', ')}`,
                      updateMessage: true,
                    };
            await owner.context.request
              .fetch(`${BASE}/api/bot/interactions/${frame.data.id}/respond`, {
                method: 'POST',
                headers: {
                  authorization: `Bearer ${botToken}`,
                  'content-type': 'application/json',
                },
                data: body,
                failOnStatusCode: false,
              })
              .catch(() => undefined);
          }
          if (
            frame.type === 'dispatch' &&
            frame.event === 'INTERACTION_CREATE' &&
            frame.data?.type === 'modal_submit' &&
            frame.data?.customId === 'feedback'
          ) {
            await owner.context.request
              .fetch(`${BASE}/api/bot/interactions/${frame.data.id}/respond`, {
                method: 'POST',
                headers: {
                  authorization: `Bearer ${botToken}`,
                  'content-type': 'application/json',
                },
                data: {
                  content: `Thanks: ${frame.data.values?.note ?? ''}`,
                  updateMessage: true,
                },
                failOnStatusCode: false,
              })
              .catch(() => undefined);
          }
        });
      });
      await Promise.race([
        botReady,
        new Promise((_, reject) => setTimeout(() => reject(new Error('bot gateway timeout')), 6000)),
      ]).catch(() => false);
      const posted = await owner.context.request.post(
        `${BASE}/api/bot/channels/${general.id}/messages`,
        {
          headers: { authorization: `Bearer ${botToken}` },
          data: {
            content: `Component card ${STAMP}`,
            components: [
              {
                components: [
                  { type: 'button', style: 'success', label: 'Approve', customId: 'approve' },
                ],
              },
              {
                components: [
                  {
                    type: 'select',
                    customId: 'pick',
                    placeholder: 'Pick a colour',
                    options: [
                      { label: 'Red', value: 'red' },
                      { label: 'Blue', value: 'blue' },
                    ],
                  },
                ],
              },
            ],
          },
          failOnStatusCode: false,
        },
      );
      note(posted.status() === 201, 'a bot message with buttons and a select is posted');
      const postedModal = await owner.context.request.post(
        `${BASE}/api/bot/channels/${general.id}/messages`,
        {
          headers: { authorization: `Bearer ${botToken}` },
          data: {
            content: `Modal card ${STAMP}`,
            components: [
              {
                components: [
                  { type: 'button', style: 'primary', label: 'Open form', customId: 'open_form' },
                ],
              },
            ],
          },
          failOnStatusCode: false,
        },
      );
      note(postedModal.status() === 201, 'a bot message with a form button is posted');
      const approveButton = page.getByRole('button', { name: 'Approve', exact: true });
      note(await visible(approveButton, 8000), 'the bot message shows an action button');
      if (await visible(approveButton, 500)) {
        await approveButton.click();
        note(
          await visible(page.getByText('Approved in the browser').first(), 8000),
          'clicking a button updates the bot message',
        );
      }
      const picker = page.getByRole('combobox', { name: 'Pick a colour' });
      note(await visible(picker, 5000), 'the bot message shows a select menu');
      if (await visible(picker, 500)) {
        await picker.selectOption('blue');
        note(
          await visible(page.getByText('Picked blue').first(), 8000),
          'picking a select option updates the bot message',
        );
      }
      const formButton = page.getByRole('button', { name: 'Open form', exact: true });
      note(await visible(formButton, 5000), 'the bot message shows the form button');
      if (await visible(formButton, 500)) {
        await formButton.click();
        const formDialog = page.getByRole('dialog', { name: 'Quick feedback' });
        note(await visible(formDialog, 8000), 'clicking the form button opens the bot modal');
        if (await visible(formDialog, 500)) {
          const noteField = formDialog.getByLabel('Note', { exact: true });
          await noteField.fill('great');
          await formDialog.getByRole('button', { name: 'Submit', exact: true }).click();
          note(
            await visible(page.getByText('Thanks: great').first(), 8000),
            'submitting the modal sends its values and updates the bot message',
          );
          note(await hidden(formDialog, 5000), 'the modal closes after submit');
        }
      }
      // Live autocomplete for the second option of /ping.
      await editor.fill('/ping ');
      const firstChoices = page.getByRole('listbox', { name: 'Command choices' });
      if (await visible(firstChoices, 4000)) {
        await firstChoices.getByRole('option').filter({ hasText: 'Red' }).first().click();
        const liveList = page.getByRole('listbox', { name: 'Command choices' });
        const liveShown = await visible(
          liveList.getByRole('option').filter({ hasText: 'Alpha item' }).first(),
          8000,
        );
        note(liveShown, 'typing after the first choice shows live autocomplete suggestions');
        if (liveShown) {
          await liveList.getByRole('option').filter({ hasText: 'Alpha item' }).first().click();
          const autoFilled = await until(
            async () => (await editor.inputValue()) === '/ping red alpha ',
            3000,
          );
          note(autoFilled, 'picking an autocomplete suggestion fills the command text');
        }
      }
      await editor.fill('');
    } finally {
      botGateway?.close();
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
    /* --------------------------------------------- oauth2 install page */

    if (botId) {
      const doneUrl = `${BASE}/oauth2/done`;
      const configured = await api(owner.context, 'PATCH', `/api/bots/${botId}/oauth`, {
        redirectUris: [doneUrl],
      });
      note(configured.status === 200, 'the bot saves an OAuth redirect URI');
      const installQuery = new URLSearchParams({
        client_id: botId,
        redirect_uri: doneUrl,
        response_type: 'code',
        scope: 'bot commands',
        state: 'ui-check',
      });
      await page.goto(`${BASE}/oauth2/authorize?${installQuery}`, { waitUntil: 'domcontentloaded' });
      note(
        await visible(page.getByRole('heading', { name: 'Add Picker Bot', exact: true }), 10000),
        'the OAuth install page names the bot',
      );
      note(
        await visible(page.getByText('This bot will be able to:').first(), 3000),
        'the install page lists the bot permissions',
      );
      const serverSelect = page.getByRole('combobox');
      note(await visible(serverSelect, 4000), 'the install page shows the server picker');
      if (await visible(serverSelect, 500)) {
        const names = await serverSelect.locator('option').allTextContents();
        note(names.includes(labGuild.name), 'the server picker lists a server the account manages');
        const approved = page.waitForResponse(
          (response) =>
            response.url().endsWith('/api/oauth2/authorize') &&
            response.request().method() === 'POST',
          { timeout: 10000 },
        );
        await page.getByRole('button', { name: 'Add to server', exact: true }).click();
        const approval = await approved.catch(() => null);
        note(Boolean(approval && approval.status() === 200), 'the install page sends the approval');
        await page
          .waitForURL((url) => url.pathname === '/oauth2/done', { timeout: 8000 })
          .catch(() => undefined);
        const landed = new URL(page.url());
        note(
          landed.pathname === '/oauth2/done' && landed.searchParams.has('code'),
          'the browser returns to the redirect URI with a code',
        );
      }
      await page.goto(`${BASE}/bots`, { waitUntil: 'domcontentloaded' });
      note(
        await visible(page.getByRole('heading', { name: 'Make a bot for your server', exact: true }), 10000),
        'the bots page opens after the install',
      );
      const oauthButton = page.getByRole('button', { name: 'OAuth', exact: true }).first();
      note(await visible(oauthButton, 6000), 'the bot card has an OAuth settings button');
      if (await visible(oauthButton, 500)) {
        await oauthButton.click();
        note(
          await visible(page.getByText('OAuth2 install', { exact: true }).first(), 5000),
          'the OAuth editor opens on the bots page',
        );
        const serverChip = page.locator('article span', { hasText: labGuild.name }).first();
        note(await visible(serverChip, 3000), 'the bot card shows its server chip');
        const savedOauth = page.waitForResponse(
          (response) =>
            response.url().endsWith(`/api/bots/${botId}/intents`) &&
            response.request().method() === 'PATCH' &&
            response.ok(),
          { timeout: 10000 },
        );
        await page.getByRole('button', { name: 'Save OAuth and intents', exact: true }).click();
        note(Boolean(await savedOauth.catch(() => null)), 'the OAuth editor saves redirect URIs and intents');
        note(
          await visible(serverChip, 4000),
          'saving OAuth settings keeps the bot server chip',
        );
      }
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
