import fs from 'node:fs';
import path from 'node:path';
import { BASE, STAMP, note, skip, visible, hidden, api, until } from '../harness.mjs';
import { escapeRegex, openSettings } from '../settingsTools.mjs';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function wavBytes() {
  // One second of 8-bit mono silence at 8000 Hz, so the server can read the
  // real clip length from the header.
  const samples = 8000;
  const data = Buffer.alloc(44 + samples);
  data.write('RIFF', 0, 'latin1');
  data.writeUInt32LE(36 + samples, 4);
  data.write('WAVE', 8, 'latin1');
  data.write('fmt ', 12, 'latin1');
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(8000, 24);
  data.writeUInt32LE(8000, 28);
  data.writeUInt16LE(1, 32);
  data.writeUInt16LE(8, 34);
  data.write('data', 36, 'latin1');
  data.writeUInt32LE(samples, 40);
  return data;
}

const FAKE_MEDIA = () => {
  const media = navigator.mediaDevices;
  if (!media) return;
  const fake = async () => {
    const AudioCtor = window.AudioContext || window.webkitAudioContext;
    const audio = new AudioCtor();
    return audio.createMediaStreamDestination().stream;
  };
  Object.defineProperty(media, 'getUserMedia', { configurable: true, value: fake });
};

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
 * Server settings UI for the new features through the real browser: the
 * Overview banner upload, the Events tab (create, RSVP, edit, delete), the
 * Stickers and Soundboard tabs, and the composer sticker picker.
 */
export async function checkServerEvents(ctx) {
  const { owner } = ctx;
  const page = owner.page;
  let labGuild = null;

  try {
    const created = await api(owner.context, 'POST', '/api/guilds', {
      name: `Events Lab ${STAMP}`,
    });
    labGuild = created.body?.guild ?? null;
    note(
      created.status === 201 && Boolean(labGuild?.id),
      'a separate server is ready for events and stickers checks',
    );
    if (!labGuild?.id) {
      skip('server events checks', 'the separate server was not made');
      return;
    }
    const general =
      labGuild.channels.find((entry) => entry.name === 'general') ??
      labGuild.channels.find((entry) => entry.type === 'text');
    if (!general?.id) {
      note(false, 'the events server has a text channel');
      return;
    }

    await page.goto(`${BASE}/g/${labGuild.id}/${general.id}`, { waitUntil: 'domcontentloaded' });
    const channelReady = await visible(
      page.getByRole('heading', { name: general.name }).first(),
      20000,
    );
    note(channelReady, 'the events server opens');
    if (!channelReady) return;

    /* ------------------------------------------------------- overview banner */

    const pane = await openSettings(page, labGuild, 'Overview');
    note(
      await visible(pane.getByText('Server banner', { exact: true }).first(), 5000),
      'Overview shows the Server banner field',
    );
    const inputs = pane.locator('input[type="file"]');
    const inputCount = await inputs.count();
    note(inputCount >= 2, 'Overview has an icon and a banner file input', `${inputCount} inputs`);
    let bannerSaved = false;
    if (inputCount >= 2) {
      const saved = page.waitForResponse(
        (response) =>
          response.url().endsWith(`/api/guilds/${labGuild.id}`) &&
          response.request().method() === 'PATCH' &&
          response.ok(),
        { timeout: 15000 },
      );
      await inputs.nth(1).setInputFiles({ name: 'banner.png', mimeType: 'image/png', buffer: PNG });
      const savedResponse = await saved.catch(() => null);
      try {
        bannerSaved = Boolean((await savedResponse?.json())?.guild?.bannerUrl);
      } catch {
        bannerSaved = false;
      }
      note(bannerSaved, 'the banner upload saves on the server');
    }
    const bannerImg = pane.locator('img[src^="/api/media/"]').first();
    const bannerShown = await until(
      async () => (await bannerImg.getAttribute('src').catch(() => ''))?.startsWith('/api/media/'),
      6000,
    );
    note(bannerShown, 'the uploaded banner shows in the settings card');
    const settingsNow = await api(owner.context, 'GET', `/api/guilds/${labGuild.id}/settings`);
    note(Boolean(settingsNow.body?.guild?.bannerUrl), 'the saved banner is on the guild payload');
    await shot(page, 'server-overview-banner');

    /* ----------------------------------------------------------- events tab */

    await openSettings(page, labGuild, 'Events');
    const titleInput = pane.getByPlaceholder('Friday game night');
    note(await visible(titleInput, 5000), 'the Events tab shows the event form');
    const eventTitle = `Game night ${STAMP}`;
    await titleInput.fill(eventTitle);
    await pane.locator('select').first().selectOption(general.id);
    await pane.getByPlaceholder('What should people bring or know?').fill('Bring snacks.');
    const madeEvent = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/api/guilds/${labGuild.id}/events`) &&
        response.request().method() === 'POST' &&
        response.ok(),
      { timeout: 10000 },
    );
    await pane.getByRole('button', { name: 'Add event', exact: true }).click();
    note(Boolean(await madeEvent.catch(() => null)), 'the Events form creates an event');
    note(
      await visible(pane.getByText(eventTitle).first(), 6000),
      'the new event appears in the list',
    );

    await pane.getByRole('button', { name: 'Going', exact: true }).click();
    const rsvpShown = await until(
      async () => (await pane.getByText(/1 going/).count()) > 0,
      5000,
    );
    note(rsvpShown, 'a Going RSVP updates the count');
    await shot(page, 'server-events-list');

    await pane.getByRole('button', { name: 'Edit', exact: true }).click();
    await titleInput.fill(`${eventTitle} edited`);
    await pane.getByRole('button', { name: 'Save changes', exact: true }).click();
    note(
      await visible(pane.getByText(`${eventTitle} edited`).first(), 6000),
      'editing an event saves',
    );

    page.once('dialog', (dialog) => void dialog.accept());
    const editedTitle = `${eventTitle} edited`;
    await pane.getByRole('button', { name: `Delete ${editedTitle}` }).click();
    note(
      await hidden(pane.getByText(editedTitle).first(), 6000),
      'deleting an event removes it from the list',
    );
    note(
      await visible(pane.getByText('No upcoming events yet.').first(), 5000),
      'the empty event list shows after the delete',
    );

    /* --------------------------------------------------------- stickers tab */

    await openSettings(page, labGuild, 'Stickers');
    const stickerName = `sticker_${STAMP}`;
    await pane.getByPlaceholder('game_night').fill(stickerName);
    await pane.getByPlaceholder('For Friday nights').fill('UI check');
    await pane
      .locator('input[type="file"]')
      .first()
      .setInputFiles({ name: 'sticker.png', mimeType: 'image/png', buffer: PNG });
    const madeSticker = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/api/guilds/${labGuild.id}/stickers`) &&
        response.request().method() === 'POST' &&
        response.ok(),
      { timeout: 10000 },
    );
    await pane.getByRole('button', { name: 'Add sticker', exact: true }).click();
    note(Boolean(await madeSticker.catch(() => null)), 'the Stickers tab uploads and saves a sticker');
    note(
      await visible(pane.getByText(stickerName).first(), 6000),
      'the new sticker appears in the list',
    );
    await shot(page, 'server-stickers-tab');

    /* -------------------------------------------------------- soundboard tab */

    await openSettings(page, labGuild, 'Soundboard');
    const soundName = `horn_${STAMP}`;
    await pane.getByPlaceholder('air horn').fill(soundName);
    await pane
      .locator('input[type="file"]')
      .first()
      .setInputFiles({ name: 'horn.wav', mimeType: 'audio/wav', buffer: wavBytes() });
    const madeSound = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/api/guilds/${labGuild.id}/sounds`) &&
        response.request().method() === 'POST' &&
        response.ok(),
      { timeout: 10000 },
    );
    await pane.getByRole('button', { name: 'Add sound', exact: true }).click();
    note(Boolean(await madeSound.catch(() => null)), 'the Soundboard tab uploads and saves a sound');
    note(
      await visible(pane.getByText(soundName).first(), 6000),
      'the new sound appears in the list',
    );
    await shot(page, 'server-soundboard-tab');

    /* ------------------------------------------------- composer sticker picker */

    await pane.getByRole('button', { name: 'Back to Cove' }).click();
    await hidden(pane, 6000);
    const stickerButton = page.getByRole('button', { name: 'Stickers', exact: true }).last();
    const pickerButtonShown = await visible(stickerButton, 8000);
    note(pickerButtonShown, 'the composer shows the sticker button after a sticker is added');
    if (pickerButtonShown) {
      await stickerButton.click();
      const picker = page.getByRole('dialog', { name: 'Sticker picker' });
      note(await visible(picker, 5000), 'the sticker picker opens');
      const sent = page.waitForResponse(
        (response) =>
          response.url().endsWith(`/api/channels/${general.id}/messages`) &&
          response.request().method() === 'POST' &&
          response.ok(),
        { timeout: 10000 },
      );
      await picker
        .getByRole('button', { name: new RegExp(`Send ${escapeRegex(stickerName)}`) })
        .click();
      note(Boolean(await sent.catch(() => null)), 'picking a sticker sends a sticker message');
      const stickerImg = page.locator('img[alt="Sticker"]').first();
      note(await visible(stickerImg, 8000), 'the sent sticker shows as a big picture in the chat');
      await shot(page, 'sticker-message');
    }

    /* -------------------------------------------- soundboard in the voice dock */

    const lounge = labGuild.channels.find((entry) => entry.type === 'voice');
    if (lounge?.id) {
      await page.evaluate(FAKE_MEDIA);
      const aside = page.locator('aside').first();
      const voiceButton = aside
        .getByRole('button', { name: new RegExp(escapeRegex(lounge.name)) })
        .first();
      if (await visible(voiceButton, 6000)) {
        await voiceButton.click();
        const joinButton = page.getByRole('button', { name: 'Join voice', exact: true }).first();
        if (await visible(joinButton, 3000)) await joinButton.click();
        const joined = await visible(
          page.getByRole('button', { name: 'Leave', exact: true }).first(),
          12000,
        );
        note(joined, 'the browser joins the voice room');
        if (joined) {
          // Open a text channel: the dock must still offer the soundboard.
          await aside
            .locator('button')
            .filter({ hasText: general.name })
            .first()
            .click()
            .catch(() => undefined);
          await visible(page.getByRole('heading', { name: general.name }).first(), 8000);
          const dock = page.getByRole('group', { name: 'Voice controls' });
          const boardButton = dock.getByRole('button', { name: 'Soundboard', exact: true });
          const boardShown = await visible(boardButton, 5000);
          note(boardShown, 'the voice dock shows the Soundboard button in a text channel');
          if (boardShown) {
            await boardButton.click();
            const item = page
              .getByRole('menuitem', { name: new RegExp(escapeRegex(soundName)) })
              .first();
            note(await visible(item, 4000), 'the soundboard menu lists the server sound');
            await item.click();
            note(
              await visible(
                page.getByText(new RegExp(`UI Owner played ${escapeRegex(soundName)}`)).first(),
                6000,
              ),
              'playing a sound shows who played it',
            );
            await shot(page, 'soundboard-dock');
          }
          await page
            .getByRole('button', { name: 'Disconnect', exact: true })
            .first()
            .click()
            .catch(() => undefined);
        }
      }
    }
  } finally {
    if (labGuild?.id) {
      await api(owner.context, 'DELETE', `/api/guilds/${labGuild.id}`).catch(() => undefined);
    }
  }
}
