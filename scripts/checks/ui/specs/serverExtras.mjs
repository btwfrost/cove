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
 * Webhooks, embeds and the welcome screen through the real browser: create a
 * webhook in Server settings, rotate its token, post an embed, see the card
 * in chat, turn on the welcome screen and check it as a member.
 */
export async function checkServerExtras(ctx) {
  const { owner, member } = ctx;
  const page = owner.page;
  const memberPage = member.page;
  let labGuild = null;

  try {
    const created = await api(owner.context, 'POST', '/api/guilds', {
      name: `Extras Lab ${STAMP}`,
    });
    labGuild = created.body?.guild ?? null;
    note(
      created.status === 201 && Boolean(labGuild?.id),
      'a separate server is ready for webhook and welcome checks',
    );
    if (!labGuild?.id) {
      skip('webhook and welcome checks', 'the separate server was not made');
      return;
    }
    const general =
      labGuild.channels.find((entry) => entry.name === 'general') ??
      labGuild.channels.find((entry) => entry.type === 'text');
    if (!general?.id) {
      note(false, 'the extras server has a text channel');
      return;
    }
    await page.goto(`${BASE}/g/${labGuild.id}/${general.id}`, { waitUntil: 'domcontentloaded' });
    await visible(page.getByRole('heading', { name: general.name }).first(), 20000);

    /* ------------------------------------------ webhooks tab and embed message */

    const pane = await openSettings(page, labGuild, 'Webhooks');
    note(
      await visible(pane.getByText('New webhook', { exact: true }).first(), 6000),
      'the Webhooks tab opens',
    );
    await pane.getByLabel('Webhook name').fill('UI Hook');
    await pane.getByLabel('Webhook channel').selectOption(general.id);
    const madeWebhook = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/api/guilds/${labGuild.id}/webhooks`) &&
        response.request().method() === 'POST' &&
        response.ok(),
      { timeout: 10000 },
    );
    await pane.getByRole('button', { name: 'Create webhook', exact: true }).click();
    note(Boolean(await madeWebhook.catch(() => null)), 'the Webhooks tab creates a webhook');
    const urlInput = pane.getByLabel('Webhook URL');
    note(await visible(urlInput, 6000), 'the new webhook URL shows once');
    const firstUrl = await urlInput.inputValue().catch(() => '');
    note(/\/api\/webhooks\//.test(firstUrl), 'the webhook URL carries its token', firstUrl);

    const rotated = page.waitForResponse(
      (response) =>
        response.url().includes(`/api/guilds/${labGuild.id}/webhooks/`) &&
        response.url().endsWith('/rotate') &&
        response.request().method() === 'POST' &&
        response.ok(),
      { timeout: 10000 },
    );
    await pane.getByRole('button', { name: 'Rotate token', exact: true }).click();
    note(Boolean(await rotated.catch(() => null)), 'Rotate token answers');
    const rotatedOk = await until(async () => {
      const value = await urlInput.inputValue();
      return value.length > 0 && value !== firstUrl;
    }, 5000);
    note(rotatedOk, 'Rotate token shows a new webhook URL');
    const liveUrl = await urlInput.inputValue();
    await pane.getByRole('button', { name: 'Back to Cove' }).click();
    await hidden(pane, 6000);

    const pathname = liveUrl.startsWith(BASE) ? liveUrl.slice(BASE.length) : liveUrl;
    const posted = await api(owner.context, 'POST', pathname, {
      username: 'Release Bot',
      content: 'Version 9 is out.',
      embeds: [
        {
          title: 'Release v1',
          description: 'All checks pass.',
          color: '#3ee0bb',
          fields: [{ name: 'Branch', value: 'main', inline: true }],
        },
      ],
    });
    note(posted.status === 201, 'the webhook URL accepts an embed post', String(posted.status));
    await page.goto(`${BASE}/g/${labGuild.id}/${general.id}`, { waitUntil: 'domcontentloaded' });
    await visible(page.getByRole('heading', { name: general.name }).first(), 20000);
    note(
      await visible(page.getByText('Release Bot', { exact: true }).first(), 10000),
      'the webhook name shows on the message',
    );
    note(
      await visible(page.getByText('Release v1', { exact: true }).first(), 6000),
      'the embed title renders in chat',
    );
    note(
      await visible(page.getByText('All checks pass.', { exact: true }).first(), 6000),
      'the embed description renders in chat',
    );
    note(
      await visible(page.getByText('Branch', { exact: true }).first(), 6000),
      'the embed field renders in chat',
    );
    await shot(page, 'webhook-embed');

    /* ------------------------------------------- welcome tab and member screen */

    const welcomePane = await openSettings(page, labGuild, 'Welcome');
    note(
      await visible(welcomePane.getByText('Welcome screen', { exact: true }).first(), 6000),
      'the Welcome tab opens',
    );
    await welcomePane.getByRole('switch', { name: 'Show the welcome screen' }).click();
    await welcomePane.getByLabel('Welcome description').fill('Welcome aboard the Extras Lab.');
    const channelRow = welcomePane.locator('li', { hasText: general.name }).first();
    await channelRow.getByRole('checkbox').check();
    await welcomePane.getByLabel(`Description for ${general.name}`).fill('Start talking here');
    const savedWelcome = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/api/guilds/${labGuild.id}/welcome`) &&
        response.request().method() === 'PUT' &&
        response.ok(),
      { timeout: 10000 },
    );
    await welcomePane.getByRole('button', { name: 'Save welcome screen', exact: true }).click();
    note(Boolean(await savedWelcome.catch(() => null)), 'the Welcome tab saves the welcome screen');
    await welcomePane.getByRole('button', { name: 'Back to Cove' }).click();
    await hidden(welcomePane, 6000);

    let invite = labGuild.inviteCode;
    if (!invite) {
      const settings = await api(owner.context, 'GET', `/api/guilds/${labGuild.id}/settings`);
      invite = settings.body?.invites?.[0]?.code;
    }
    const joined = await api(member.context, 'POST', `/api/invites/${invite}`);
    note(joined.status === 200, 'the member joins the extras server', String(joined.status));
    await memberPage.goto(`${BASE}/g/${labGuild.id}/${general.id}`, {
      waitUntil: 'domcontentloaded',
    });
    const dialog = memberPage.getByRole('dialog', {
      name: `Welcome screen for ${labGuild.name}`,
    });
    note(await visible(dialog, 15000), 'a member sees the welcome screen');
    note(
      await visible(dialog.getByText('Welcome aboard the Extras Lab.', { exact: true }).first(), 6000),
      'the welcome description shows',
    );
    note(
      await visible(dialog.getByText('Start talking here', { exact: true }).first(), 6000),
      'the featured channel note shows',
    );
    await shot(memberPage, 'welcome-screen');
    await dialog.getByRole('button', { name: 'Continue to server', exact: true }).click();
    note(await hidden(dialog, 6000), 'Continue closes the welcome screen');
    await memberPage.reload({ waitUntil: 'domcontentloaded' });
    await visible(memberPage.getByRole('heading', { name: general.name }).first(), 20000);
    await new Promise((resolve) => setTimeout(resolve, 600));
    note(
      await hidden(
        memberPage.getByRole('dialog', { name: `Welcome screen for ${labGuild.name}` }),
        1500,
      ),
      'the closed welcome screen does not open again after a reload',
    );
  } finally {
    if (labGuild?.id) {
      await api(owner.context, 'DELETE', `/api/guilds/${labGuild.id}`).catch(() => undefined);
    }
  }
}
