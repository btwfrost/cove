import { note, skip, visible, hidden } from '../harness.mjs';
import { createMessageTools } from './messageTools.mjs';

/** Pins, search and the saved list in a text channel. */
export async function checkMessageLibrary(ctx) {
  const {
    member,
    channel,
    page,
    tag,
    makeMessage,
    rowFor,
    prepareAction,
    openChannel,
    cleanup,
  } = createMessageTools(ctx);

  try {
    const channelReady = await openChannel();
    if (!channelReady) {
      note(false, 'the channel opens for message action checks');
      skip('message action checks', 'the channel did not open');
      return;
    }

    // --- Pins ---------------------------------------------------------------
    const pinText = `Pinned note ${tag}`;
    // A message from another member starts its own row, so the header marks
    // (pinned and saved) are drawn and can be checked.
    const pinMade = await makeMessage(pinText, null, member.context);
    note(pinMade.ok, 'a message is ready to pin');
    if (pinMade.ok) {
      const { row, button: pinButton } = await prepareAction(
        pinMade.message,
        'Pin message',
        'the message actions include Pin message',
        'the message to pin is shown',
      );
      if (pinButton) {
        const pinned = page.waitForResponse(
          (response) =>
            response.url().endsWith(`/api/messages/${pinMade.message.id}/pin`) &&
            response.request().method() === 'PUT' &&
            response.ok(),
          { timeout: 10000 },
        );
        await pinButton.click();
        note(await pinned.then((r) => r.ok()).catch(() => false), 'the pin is saved');
        note(
          await visible(row.getByTitle('Pinned message', { exact: true }), 6000),
          'the message shows a pinned mark',
        );
        await page.getByRole('button', { name: 'Pinned messages' }).first().click();
        const panel = page.getByRole('dialog', { name: 'Pinned messages' });
        const panelShown = await visible(panel, 8000);
        note(panelShown, 'the pinned messages panel opens');
        if (panelShown) {
          const item = panel.locator('li', { hasText: pinText }).first();
          note(
            await visible(item, 6000),
            'the pinned message appears in the pinned panel',
          );
          const unpin = panel.getByRole('button', { name: 'Unpin message' }).first();
          if (await visible(unpin, 3000)) {
            const unpinned = page.waitForResponse(
              (response) =>
                response.url().endsWith(`/api/messages/${pinMade.message.id}/pin`) &&
                response.request().method() === 'DELETE' &&
                response.ok(),
              { timeout: 10000 },
            );
            await unpin.click();
            note(
              await unpinned.then((r) => r.ok()).catch(() => false),
              'the message can be unpinned from the panel',
            );
            note(await hidden(item, 5000), 'the unpinned message leaves the panel');
          } else {
            skip('unpin check', 'the unpin control was not shown');
          }
          const closePanel = panel.getByLabel('Close pinned messages');
          if (await visible(closePanel, 2000)) await closePanel.click();
          note(await hidden(panel, 5000), 'the pinned messages panel closes');
        } else {
          skip('pinned panel checks', 'the pinned messages panel did not open');
        }
      }
    }

    // --- Search -------------------------------------------------------------
    const searchText = `Findable ${tag}`;
    const searchMade = await makeMessage(searchText);
    note(searchMade.ok, 'a message is ready for search');
    if (searchMade.ok) {
      if (!(await rowFor(searchMade.message.id))) {
        note(false, 'the message to search for is shown');
      } else {
        const searchButton = page.getByRole('button', {
          name: `Search in #${channel.name}`,
        });
        const searchButtonShown = await visible(searchButton, 5000);
        note(searchButtonShown, 'the channel header has a channel search button');
        if (searchButtonShown) {
          await searchButton.click();
          const searchInput = page.getByPlaceholder(`Search in #${channel.name}…`);
          const inputShown = await visible(searchInput, 5000);
          note(inputShown, 'the channel search box opens');
          if (inputShown) {
            const searched = page.waitForResponse(
              (response) =>
                response.url().includes('/api/search/messages') &&
                response.url().includes(encodeURIComponent(searchText)) &&
                response.request().method() === 'GET',
              { timeout: 10000 },
            );
            await searchInput.fill(searchText);
            const searchResponse = await searched.catch(() => null);
            let found = null;
            try {
              found = (await searchResponse?.json())?.results ?? null;
            } catch {
              found = null;
            }
            note(
              searchResponse?.ok() && Array.isArray(found) && found.some((hit) => hit.content === searchText),
              'the message search request finds the message',
            );
            const hit = page
              .locator('button[data-row]')
              .filter({ hasText: searchText })
              .first();
            note(
              await visible(hit, 6000),
              'the matching message appears in the search results',
            );
            if (await visible(hit, 1000)) {
              await hit.click();
              note(await hidden(searchInput, 5000), 'picking a search result closes the search');
            }
          } else {
            skip('search query checks', 'the channel search box did not open');
          }
        }
      }
    }

    // --- Saved messages -----------------------------------------------------
    const savedText = `Saved note ${tag}`;
    const savedMade = await makeMessage(savedText, null, member.context);
    note(savedMade.ok, 'a message is ready to save');
    if (savedMade.ok) {
      const { row, button: saveButton } = await prepareAction(
        savedMade.message,
        'Save message',
        'the message actions include Save message',
        'the message to save is shown',
      );
      if (saveButton) {
        const saved = page.waitForResponse(
          (response) =>
            response.url().endsWith(`/api/messages/${savedMade.message.id}/save`) &&
            response.request().method() === 'PUT' &&
            response.ok(),
          { timeout: 10000 },
        );
        await saveButton.click();
        note(await saved.then((r) => r.ok()).catch(() => false), 'the message is saved');
        note(
          await visible(row.getByTitle('Saved message', { exact: true }), 6000),
          'the saved message shows a bookmark mark',
        );
        await page.getByRole('button', { name: 'Saved messages' }).first().click();
        const panel = page.getByRole('dialog', { name: 'Saved messages' });
        const panelShown = await visible(panel, 8000);
        note(panelShown, 'the saved messages panel opens');
        if (panelShown) {
          const item = panel.locator('li', { hasText: savedText }).first();
          note(
            await visible(item, 6000),
            'the saved message appears in the saved panel',
          );
          const savedSearch = panel.getByLabel('Search saved messages');
          if (await visible(savedSearch, 3000)) {
            await savedSearch.fill(tag);
            note(
              await visible(item, 4000),
              'the saved message can be found in the saved search',
            );
            await savedSearch.fill('');
          }
          const remove = panel.getByRole('button', { name: 'Remove from saved' }).first();
          if (await visible(remove, 3000)) {
            const unsaved = page.waitForResponse(
              (response) =>
                response.url().endsWith(`/api/messages/${savedMade.message.id}/save`) &&
                response.request().method() === 'DELETE' &&
                response.ok(),
              { timeout: 10000 },
            );
            await remove.click();
            note(
              await unsaved.then((r) => r.ok()).catch(() => false),
              'the message can be removed from saved',
            );
            note(await hidden(item, 5000), 'the removed message leaves the saved panel');
          } else {
            skip('remove saved check', 'the remove from saved control was not shown');
          }
          const closePanel = panel.getByLabel('Close saved messages');
          if (await visible(closePanel, 2000)) await closePanel.click();
          note(await hidden(panel, 5000), 'the saved messages panel closes');
        } else {
          skip('saved panel checks', 'the saved messages panel did not open');
        }
      }
    }
  } finally {
    await cleanup();
  }
}
