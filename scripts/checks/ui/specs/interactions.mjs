import { STAMP, note, skip, visible, hidden, until, api } from '../harness.mjs';

export async function checkInteractions(ctx) {
  const { browser, owner, member, channel } = ctx;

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
        const focusState = () =>
          notificationsDialog.evaluate((dialog) => {
            const items = [
              ...dialog.querySelectorAll(
                'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])',
              ),
            ].filter(
              (node) =>
                node.getAttribute('aria-hidden') !== 'true' &&
                !node.hasAttribute('hidden') &&
                (node.offsetWidth > 0 || node.offsetHeight > 0 || node.getClientRects().length > 0),
            );
            const active = document.activeElement;
            const label = active
              ? `${active.tagName.toLowerCase()}:${active.getAttribute('aria-label') || active.textContent.trim().slice(0, 24)}`
              : 'none';
            return {
              inside: Boolean(active && dialog.contains(active)),
              index: items.indexOf(active),
              total: items.length,
              label,
            };
          });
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
        await page.keyboard.press('Escape');
        note(await hidden(notificationsDialog, 5000), 'Escape closes the Notifications dialog');
      }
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
