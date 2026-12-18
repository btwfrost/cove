import {
  STAMP,
  note,
  skip,
  visible,
  hidden,
  until,
  dialogFocusState,
  api,
} from '../harness.mjs';

export async function checkInteractions(ctx) {
  const { browser, owner, member, guild, channel } = ctx;

  // --- Connection loss and reconnect ---------------------------------------
  const storage = await owner.context.storageState();
  const liveContext = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    storageState: storage,
  });
  try {
    await liveContext.addInitScript(() => {
      const Native = window.WebSocket;
      window.__coveTestSockets = [];
      window.WebSocket = class extends Native {
        constructor(...args) {
          super(...args);
          window.__coveTestSockets.push(this);
        }
      };
    });
    const livePage = await liveContext.newPage();
    try {
      await livePage.goto(ctx.channelUrl, { waitUntil: 'domcontentloaded' });
      note(
        await visible(livePage.getByRole('heading', { name: channel.name }).first(), 20000),
        'the live page opens the channel for connection checks',
      );
      const socketOpen = await until(
        async () =>
          await livePage
            .evaluate(() =>
              (window.__coveTestSockets ?? []).some((socket) => socket.readyState === 1),
            )
            .catch(() => false),
        10000,
      );
      note(socketOpen, 'the page opens a live socket');
      if (socketOpen) {
        await liveContext.setOffline(true);
        await livePage.evaluate(() => {
          for (const socket of window.__coveTestSockets ?? []) {
            try {
              socket.close();
            } catch {
              /* already closed */
            }
          }
        });
        const banner = livePage.getByRole('status').filter({ hasText: /paused/i }).first();
        const bannerShown = await visible(banner, 10000);
        const bannerText = bannerShown ? await banner.innerText().catch(() => '') : '';
        note(bannerShown, 'losing the connection shows the paused live updates banner', bannerText);
        note(/offline/i.test(bannerText), 'the banner names the offline state', bannerText);

        await liveContext.setOffline(false);
        const recovered = await until(
          async () => {
            const stillShown = await banner.isVisible().catch(() => false);
            if (stillShown) return false;
            return livePage
              .evaluate(() =>
                (window.__coveTestSockets ?? []).some((socket) => socket.readyState === 1),
              )
              .catch(() => false);
          },
          15000,
          100,
        );
        note(recovered, 'going online restores the live connection');
        note(await hidden(banner, 5000), 'the paused banner clears after reconnect');

        if (recovered) {
          const content = `Reconnect check ${STAMP}`;
          const posted = await api(member.context, 'POST', `/api/channels/${channel.id}/messages`, {
            content,
          });
          const messageId = posted.body?.message?.id;
          try {
            note(
              posted.status === 201,
              'a message is sent after the reconnect',
              String(posted.status),
            );
            note(
              await visible(livePage.getByText(content, { exact: true }).last(), 10000),
              'the message arrives live after reconnect',
            );
          } finally {
            if (messageId) {
              await api(member.context, 'DELETE', `/api/messages/${messageId}`).catch(() => undefined);
            }
          }
        } else {
          skip('live message after reconnect', 'the socket did not reconnect');
        }
      } else {
        skip('offline and reconnect checks', 'no live socket was opened');
      }
    } finally {
      await livePage.close().catch(() => undefined);
    }
  } finally {
    await liveContext.close().catch(() => undefined);
  }

  // --- Keyboard, dialog and context menu -----------------------------------
  const page = owner.page;
  await page.goto(ctx.channelUrl, { waitUntil: 'domcontentloaded' });
  const channelReady = await visible(page.getByRole('heading', { name: channel.name }).first(), 20000);
  note(channelReady, 'the channel opens for keyboard and menu checks');
  if (!channelReady) {
    skip('keyboard and menu checks', 'the channel did not open');
    return;
  }

  await page.keyboard.press('Control+K');
  const paletteInput = page.locator('input[placeholder^="Jump to a channel"]').first();
  const paletteOpen = await visible(paletteInput, 5000);
  note(paletteOpen, 'Ctrl K opens the command palette');
  if (paletteOpen) {
    note(
      await paletteInput.evaluate((node) => document.activeElement === node).catch(() => false),
      'the command palette focuses its search box',
    );
    await paletteInput.fill('news');
    const expected = (ctx.newsChannel?.name ?? 'news').toLowerCase();
    const foundNews = await until(
      async () =>
        (await page
          .locator('button[data-row="0"]')
          .first()
          .innerText()
          .catch(() => ''))
          .toLowerCase()
          .includes(expected),
      5000,
    );
    note(foundNews, 'typing in the command palette filters to the news channel');
    await page.keyboard.press('Escape');
    note(await hidden(paletteInput, 5000), 'Escape closes the command palette');
  }

  const settingsButton = page.getByRole('button', { name: 'Account settings' }).first();
  const settingsButtonShown = await visible(settingsButton, 5000);
  note(settingsButtonShown, 'the account settings control is available');
  if (settingsButtonShown) {
    await settingsButton.click();
    const settingsPane = page.locator('.settings-pane');
    const paneShown = await visible(settingsPane, 8000);
    note(paneShown, 'account settings opens from the user panel');
    if (paneShown) {
      await page.keyboard.press('Escape');
      note(await hidden(settingsPane, 5000), 'Escape closes account settings');
      const settingsFocusBack = await until(
        async () =>
          await settingsButton.evaluate((node) => document.activeElement === node).catch(() => false),
        5000,
      );
      note(settingsFocusBack, 'closing account settings returns focus to its button');
    }
  }

  const channelItem = page
    .locator('aside')
    .first()
    .locator('button')
    .filter({ hasText: channel.name })
    .first();
  const channelItemShown = await visible(channelItem, 5000);
  note(channelItemShown, 'the channel list has a channel menu trigger');
  if (channelItemShown) {
    await channelItem.click({ button: 'right' });
    const channelMenu = page.getByRole('menu').first();
    const channelMenuOpen = await visible(channelMenu, 5000);
    note(channelMenuOpen, 'right-click opens the channel context menu');
    if (channelMenuOpen) {
      await channelMenu.getByRole('menuitem', { name: 'Notifications', exact: true }).click();
      const notificationsDialog = page.getByRole('dialog', { name: 'Notifications', exact: true });
      const notificationsOpen = await visible(notificationsDialog, 5000);
      note(notificationsOpen, 'the Notifications preference dialog opens');
      if (notificationsOpen) {
        const focusState = () => dialogFocusState(notificationsDialog);
        await until(
          async () =>
            await notificationsDialog
              .getByRole('button', { name: 'On', exact: true })
              .first()
              .isEnabled()
              .catch(() => false),
          8000,
        );
        const initialFocus = await focusState();
        note(
          initialFocus.inside,
          'the Notifications dialog takes focus',
          `${initialFocus.index}/${initialFocus.total} ${initialFocus.label}`,
        );
        await notificationsDialog.locator('button:not([disabled])').last().focus();
        await page.keyboard.press('Tab');
        const wrappedForward = await focusState();
        note(
          wrappedForward.inside && wrappedForward.index === 0,
          'Tab wraps from the last control to the first inside the dialog',
          `${wrappedForward.index}/${wrappedForward.total} ${wrappedForward.label}`,
        );
        await page.keyboard.press('Shift+Tab');
        const wrappedBack = await focusState();
        note(
          wrappedBack.inside && wrappedBack.index === wrappedBack.total - 1,
          'Shift+Tab wraps from the first control to the last inside the dialog',
          `${wrappedBack.index}/${wrappedBack.total} ${wrappedBack.label}`,
        );
        note(
          (await notificationsDialog.getByText('This server', { exact: true }).count()) > 0 &&
            (await notificationsDialog.getByText(`#${channel.name}`, { exact: true }).count()) > 0,
          'the Notifications dialog shows server and channel choices',
        );
        const serverOn = notificationsDialog.getByRole('button', { name: 'On', exact: true }).first();
        const serverOff = notificationsDialog.getByRole('button', { name: 'Off', exact: true }).first();
        const startedOn = (await serverOn.getAttribute('aria-pressed')) === 'true';
        note(
          startedOn || (await serverOff.getAttribute('aria-pressed')) === 'true',
          'the server notice choice shows its current state',
        );
        const targetButton = startedOn ? serverOff : serverOn;
        const restoreButton = startedOn ? serverOn : serverOff;
        const saved = page.waitForResponse(
          (response) =>
            response.url().endsWith('/api/notification-prefs') &&
            response.request().method() === 'PUT' &&
            response.ok(),
          { timeout: 10000 },
        );
        await targetButton.click();
        note(
          await saved.then((response) => response.ok()).catch(() => false),
          'changing a notice choice is saved',
        );
        note(
          await until(
            async () => (await targetButton.getAttribute('aria-pressed')) === 'true',
            5000,
          ),
          'the notice choice updates in the dialog',
        );
        const restored = page.waitForResponse(
          (response) =>
            response.url().endsWith('/api/notification-prefs') &&
            response.request().method() === 'PUT' &&
            response.ok(),
          { timeout: 10000 },
        );
        await restoreButton.click();
        await restored.catch(() => null);
        note(
          await until(
            async () => (await restoreButton.getAttribute('aria-pressed')) === 'true',
            5000,
          ),
          'the original notice choice is restored',
        );
        note(
          (await notificationsDialog
            .getByRole('button', { name: 'Mentions', exact: true })
            .count()) > 0,
          'the Notifications dialog shows the Mentions choice',
        );
        const muteButton = notificationsDialog.getByRole('button', {
          name: 'Mute 1 hour',
          exact: true,
        });
        const muteShown = await visible(muteButton, 4000);
        note(muteShown, 'the Notifications dialog offers timed mutes');
        if (muteShown) {
          const muteSaved = page.waitForResponse(
            (response) =>
              response.url().endsWith('/api/notification-prefs') &&
              response.request().method() === 'PUT' &&
              response.ok(),
            { timeout: 10000 },
          );
          await muteButton.click();
          const muteResponse = await muteSaved.catch(() => null);
          let muteBody = null;
          try {
            muteBody = muteResponse?.request().postDataJSON();
          } catch {
            muteBody = null;
          }
          note(
            Boolean(muteResponse?.ok()) &&
              muteBody?.level === 'none' &&
              muteBody?.durationMinutes === 60,
            'a timed mute saves its level and duration',
          );
          const resetButton = notificationsDialog.getByRole('button', {
            name: 'Use server default',
            exact: true,
          });
          const resetShown = await visible(resetButton, 5000);
          note(resetShown, 'a channel override offers Use server default');
          if (resetShown) {
            const resetSaved = page.waitForResponse(
              (response) =>
                response.url().includes('/api/notification-prefs?') &&
                response.request().method() === 'DELETE' &&
                response.ok(),
              { timeout: 10000 },
            );
            await resetButton.click();
            note(
              await resetSaved.then((response) => response.ok()).catch(() => false),
              'the channel override can return to the server default',
            );
          }
        }
        await page.keyboard.press('Escape');
        note(await hidden(notificationsDialog, 5000), 'Escape closes the Notifications dialog');
      }
    }
  }

  const emojiButton = page.getByRole('button', { name: 'Emoji' }).first();
  const emojiButtonShown = await visible(emojiButton, 5000);
  note(emojiButtonShown, 'the emoji button is available for popup focus checks');
  if (emojiButtonShown) {
    await emojiButton.click();
    const emojiDialog = page.getByRole('dialog', { name: 'Choose an emoji', exact: true });
    const emojiOpen = await visible(emojiDialog, 5000);
    note(emojiOpen, 'the emoji picker dialog opens');
    if (emojiOpen) {
      const emojiFocus = () => dialogFocusState(emojiDialog);
      await until(async () => (await emojiFocus()).inside, 5000);
      const initialEmojiFocus = await emojiFocus();
      note(initialEmojiFocus.inside, 'the emoji picker takes focus');
      await emojiDialog
        .locator('button:not([disabled]), input:not([disabled])')
        .last()
        .focus();
      await page.keyboard.press('Tab');
      const emojiForward = await emojiFocus();
      note(
        emojiForward.inside && emojiForward.index === 0,
        'Tab wraps inside the emoji picker',
        `${emojiForward.index}/${emojiForward.total}`,
      );
      await page.keyboard.press('Shift+Tab');
      const emojiBack = await emojiFocus();
      note(
        emojiBack.inside && emojiBack.index === emojiBack.total - 1,
        'Shift+Tab wraps inside the emoji picker',
        `${emojiBack.index}/${emojiBack.total}`,
      );
      await page.keyboard.press('Escape');
      note(await hidden(emojiDialog, 5000), 'Escape closes the emoji picker');
      const emojiFocusBack = await until(
        async () =>
          await emojiButton.evaluate((node) => document.activeElement === node).catch(() => false),
        5000,
      );
      note(emojiFocusBack, 'closing the emoji picker returns focus to its button');
    }
  }

  const voiceResult = await api(owner.context, 'POST', `/api/guilds/${guild.id}/channels`, {
    name: `Voice ${STAMP}`,
    type: 'voice',
  });
  const voiceChannel = voiceResult.body?.channel;
  note(
    voiceResult.status === 201 && Boolean(voiceChannel),
    'a voice channel exists for the camera popup check',
  );
  if (voiceChannel) {
    const callContext = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      storageState: await owner.context.storageState(),
    });
    try {
      await callContext.addInitScript(() => {
        const media = navigator.mediaDevices;
        if (!media) return;
        const fake = async () => {
          const AudioCtor = window.AudioContext || window.webkitAudioContext;
          const audio = new AudioCtor();
          window.__coveFakeAudio = audio;
          return audio.createMediaStreamDestination().stream;
        };
        Object.defineProperty(media, 'getUserMedia', { configurable: true, value: fake });
      });
      const callPage = await callContext.newPage();
      await callPage.goto(ctx.channelUrl, { waitUntil: 'domcontentloaded' });
      note(
        await visible(callPage.getByRole('heading', { name: channel.name }).first(), 20000),
        'the voice page opens for the camera popup check',
      );
      const voiceButton = callPage
        .getByRole('button', { name: voiceChannel.name, exact: true })
        .first();
      const voiceButtonShown = await visible(voiceButton, 8000);
      note(voiceButtonShown, 'the voice channel shows in the sidebar');
      if (voiceButtonShown) {
        await voiceButton.click();
        const cameraButton = callPage
          .getByRole('button', { name: 'Camera options', exact: true })
          .first();
        const cameraShown = await visible(cameraButton, 12000);
        note(cameraShown, 'joining voice shows the camera options button');
        if (cameraShown) {
          await cameraButton.click();
          const cameraDialog = callPage.getByRole('dialog', { name: 'Camera options', exact: true });
          const cameraOpen = await visible(cameraDialog, 5000);
          note(cameraOpen, 'the camera popup opens');
          if (cameraOpen) {
            await until(async () => (await dialogFocusState(cameraDialog)).inside, 5000);
            const initialCameraFocus = await dialogFocusState(cameraDialog);
            note(initialCameraFocus.inside, 'the camera popup takes focus');
            const controls = cameraDialog.locator(
              'select:not([disabled]), input:not([disabled]), button:not([disabled])',
            );
            const controlCount = await controls.count();
            if (controlCount > 0) {
              await controls.last().focus();
              await callPage.keyboard.press('Tab');
              const cameraForward = await dialogFocusState(cameraDialog);
              note(
                cameraForward.inside && cameraForward.index === 0,
                'Tab wraps inside the camera popup',
                `${cameraForward.index}/${cameraForward.total}`,
              );
              await callPage.keyboard.press('Shift+Tab');
              const cameraBack = await dialogFocusState(cameraDialog);
              note(
                cameraBack.inside && cameraBack.index === cameraBack.total - 1,
                'Shift+Tab wraps inside the camera popup',
                `${cameraBack.index}/${cameraBack.total}`,
              );
            }
            await callPage.keyboard.press('Escape');
            note(await hidden(cameraDialog, 5000), 'Escape closes the camera popup');
            const cameraFocusBack = await until(
              async () =>
                await cameraButton
                  .evaluate((node) => document.activeElement === node)
                  .catch(() => false),
              5000,
            );
            note(cameraFocusBack, 'closing the camera popup returns focus to its button');
          }
        }
      }
    } finally {
      await callContext.close().catch(() => undefined);
    }
  }

  const memberRow = page
    .locator('aside')
    .last()
    .getByRole('button', { name: new RegExp(member.displayName) })
    .first();
  const memberRowShown = await visible(memberRow, 8000);
  note(memberRowShown, 'the member list has a row for the context menu check');
  if (memberRowShown) {
    await memberRow.focus();
    await memberRow.click({ button: 'right' });
    const menu = page.getByRole('menu').first();
    const menuOpen = await visible(menu, 5000);
    note(menuOpen, 'right-click opens the member context menu');
    if (menuOpen) {
      note(
        await menu.evaluate((node) => node.contains(document.activeElement)).catch(() => false),
        'the context menu takes keyboard focus',
      );
      note(
        (await menu.getByRole('menuitem').count()) > 0,
        'the context menu has keyboard menu items',
      );
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Escape');
      note(await hidden(menu, 5000), 'Escape closes the context menu');
      const focusBack = await until(
        async () =>
          await memberRow.evaluate((node) => document.activeElement === node).catch(() => false),
        5000,
      );
      note(focusBack, 'the context menu returns focus to the member row');
    }
  }
}
