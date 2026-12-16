import { BASE, STAMP, note, skip, visible, hidden, api } from '../harness.mjs';

/**
 * Message actions in a text channel: edit, delete, reactions, replies and
 * threads, pins, search and the saved list. Every target message is made for
 * this run and removed afterwards, so later specs see the channel as before.
 */
export async function checkMessageActions(ctx) {
  const { owner, member, guild, channel } = ctx;
  const page = owner.page;
  const tag = `msg-${STAMP}`;
  const created = [];
  const composer = page.getByPlaceholder(`Message #${channel.name}`);

  async function makeMessage(content, replyTo, context = owner.context) {
    const result = await api(context, 'POST', `/api/channels/${channel.id}/messages`, {
      content,
      ...(replyTo ? { replyTo } : {}),
    });
    const message = result.body?.message;
    if (result.status === 201 && message?.id) created.push(message.id);
    return { ok: result.status === 201 && Boolean(message?.id), message };
  }

  async function rowFor(id, timeout = 9000) {
    const row = page.locator(`[data-message-id="${id}"]`);
    if (await visible(row, timeout)) return row;
    // A live update can be missed if the socket was still connecting. One
    // reload proves the same message from history without hiding an error.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await visible(page.getByRole('heading', { name: channel.name }).first(), 20000);
    return (await visible(row, 15000)) ? row : null;
  }

  async function prepareAction(message, title, buttonLabel, missingRowLabel) {
    const row = await rowFor(message.id);
    if (!row) {
      note(false, missingRowLabel);
      return { row: null, button: null };
    }
    await row.scrollIntoViewIfNeeded();
    await row.hover();
    const button = row.getByTitle(title, { exact: true });
    const shown = await visible(button, 4000);
    note(shown, buttonLabel);
    return { row, button: shown ? button : null };
  }

  try {
    await page.goto(`${BASE}/g/${guild.id}/${channel.id}`, { waitUntil: 'domcontentloaded' });
    const channelReady =
      (await visible(page.getByRole('heading', { name: channel.name }).first(), 20000)) &&
      (await visible(composer, 15000));
    note(channelReady, 'the channel opens for message action checks');
    if (!channelReady) {
      skip('message action checks', 'the channel did not open');
      return;
    }

    // --- Edit ---------------------------------------------------------------
    const editBefore = `Edit seed ${tag}`;
    const editAfter = `Edit saved ${tag}`;
    const editMade = await makeMessage(editBefore);
    note(editMade.ok, 'a message is ready for edit');
    if (editMade.ok) {
      const { row, button: editButton } = await prepareAction(
        editMade.message,
        'Edit',
        'the message actions include Edit',
        'the message to edit is shown',
      );
      if (editButton) {
        await editButton.click();
          const editor = row.locator('textarea');
          const editorShown = await visible(editor, 5000);
          note(editorShown, 'the edit box opens on the message');
          if (editorShown) {
            await editor.fill(editAfter);
            const saved = page.waitForResponse(
              (response) =>
                response.url().endsWith(`/api/messages/${editMade.message.id}`) &&
                response.request().method() === 'PATCH' &&
                response.ok(),
              { timeout: 10000 },
            );
            await row.getByRole('button', { name: 'Save', exact: true }).click();
            note(await saved.then((r) => r.ok()).catch(() => false), 'the edit is saved');
            note(
              await visible(row.getByText(editAfter, { exact: true }), 6000),
              'the edited text shows in the channel',
            );
            note(
              (await row.getByText('(edited)', { exact: true }).count()) > 0,
              'the edited message shows the edited mark',
            );
            note(
              (await row.getByText(editBefore, { exact: true }).count()) === 0,
              'the old text is replaced',
            );
        } else {
          skip('edit save checks', 'the edit box did not open');
        }
      }
    }

    // --- Reactions ----------------------------------------------------------
    const reactText = `Reaction target ${tag}`;
    const reactMade = await makeMessage(reactText);
    note(reactMade.ok, 'a message is ready for a reaction');
    if (reactMade.ok) {
      const { row, button: addReaction } = await prepareAction(
        reactMade.message,
        'Add a reaction',
        'the message actions include Add a reaction',
        'the message for a reaction is shown',
      );
      if (addReaction) {
        await addReaction.click();
          const emojiButton = row.getByRole('button', { name: '👍', exact: true });
          const pickerShown = await visible(emojiButton, 4000);
          note(pickerShown, 'the reaction picker opens');
          if (pickerShown) {
            const added = page.waitForResponse(
              (response) =>
                response.url().endsWith(`/api/messages/${reactMade.message.id}/reactions`) &&
                response.request().method() === 'POST' &&
                response.ok(),
              { timeout: 10000 },
            );
            await emojiButton.click();
            note(await added.then((r) => r.ok()).catch(() => false), 'the reaction is saved');
            const reaction = row.getByTitle('1 reaction', { exact: true });
            note(
              await visible(reaction, 6000),
              'the reaction shows with its count on the message',
            );
            if (await visible(reaction, 1000)) {
              const removed = page.waitForResponse(
                (response) =>
                  response.url().endsWith(`/api/messages/${reactMade.message.id}/reactions`) &&
                  response.request().method() === 'POST' &&
                  response.ok(),
                { timeout: 10000 },
              );
              await reaction.click();
              note(
                await removed.then((r) => r.ok()).catch(() => false),
                'clicking the reaction again removes it',
              );
              note(
                await hidden(row.getByTitle('1 reaction', { exact: true }), 5000),
                'the reaction count goes away',
              );
            }
        } else {
          skip('reaction toggle checks', 'the reaction picker did not open');
        }
      }
    }

    // --- Reply and thread ---------------------------------------------------
    const parentText = `Thread parent ${tag}`;
    const channelReplyText = `Channel reply ${tag}`;
    const threadReplyText = `Thread answer ${tag}`;
    const parentMade = await makeMessage(parentText);
    note(parentMade.ok, 'a message is ready for a reply');
    if (parentMade.ok) {
      const { row: parentRow, button: replyButton } = await prepareAction(
        parentMade.message,
        'Reply',
        'the message actions include Reply',
        'the parent message is shown',
      );
      if (replyButton) {
        await replyButton.click();
          const replyBanner = page.getByText(`Replying to ${owner.displayName}`, { exact: true });
          const bannerShown = await visible(replyBanner, 5000);
          note(bannerShown, 'Reply puts the reply target above the message box');
          note(
            await visible(page.getByRole('button', { name: 'Cancel reply' }).first(), 3000),
            'the reply target can be cancelled',
          );
          if (bannerShown) {
            const channelPosted = page.waitForResponse(
              (response) =>
                response.url().endsWith(`/api/channels/${channel.id}/messages`) &&
                response.request().method() === 'POST' &&
                response.ok(),
              { timeout: 10000 },
            );
            await composer.fill(channelReplyText);
            await composer.press('Enter');
            const channelResponse = await channelPosted.catch(() => null);
            let channelReply = null;
            try {
              channelReply = (await channelResponse?.json())?.message ?? null;
            } catch {
              channelReply = null;
            }
            if (channelReply?.id) created.push(channelReply.id);
            note(Boolean(channelReply?.id), 'a reply is sent from the channel message box');
            note(
              await visible(page.getByText(channelReplyText, { exact: true }).last(), 8000),
              'the reply shows in the channel',
            );
            const replyCount = parentRow.getByRole('button', { name: /^1 reply$/ });
            const countShown = await visible(replyCount, 8000);
            note(countShown, 'the parent message shows its reply count');
            if (countShown) {
              await replyCount.click();
              const threadPanel = page.locator('[data-thread-panel]');
              const threadShown = await visible(threadPanel, 8000);
              note(threadShown, 'the thread panel opens from the reply count');
              if (threadShown) {
                note(
                  await visible(threadPanel.getByText(parentText, { exact: true }).first(), 5000),
                  'the thread panel shows the parent message',
                );
                note(
                  await visible(
                    threadPanel.getByText(channelReplyText, { exact: true }).first(),
                    5000,
                  ),
                  'the thread panel shows the channel reply',
                );
                const threadBox = threadPanel.getByPlaceholder('Reply in thread');
                const threadBoxShown = await visible(threadBox, 5000);
                note(threadBoxShown, 'the thread panel has its own reply box');
                if (threadBoxShown) {
                  const threadPosted = page.waitForResponse(
                    (response) =>
                      response.url().endsWith(`/api/channels/${channel.id}/messages`) &&
                      response.request().method() === 'POST' &&
                      response.ok(),
                    { timeout: 10000 },
                  );
                  await threadBox.fill(threadReplyText);
                  const sendReply = threadPanel.getByTitle('Send reply', { exact: true });
                  await visible(sendReply, 3000);
                  await sendReply.click();
                  const threadResponse = await threadPosted.catch(() => null);
                  let threadReply = null;
                  try {
                    threadReply = (await threadResponse?.json())?.message ?? null;
                  } catch {
                    threadReply = null;
                  }
                  if (threadReply?.id) created.push(threadReply.id);
                  note(Boolean(threadReply?.id), 'a message is sent inside the thread');
                  note(
                    await visible(
                      threadPanel.getByText(threadReplyText, { exact: true }).first(),
                      8000,
                    ),
                    'the new thread message shows in the thread',
                  );
                  note(
                    await visible(threadPanel.getByText('2 replies', { exact: true }).first(), 5000),
                    'the thread count includes the new reply',
                  );
                } else {
                  skip('thread send checks', 'the thread reply box did not open');
                }
                const closeThread = threadPanel.getByLabel('Close thread');
                if (await visible(closeThread, 2000)) await closeThread.click();
                note(await hidden(threadPanel, 5000), 'the thread panel closes');
              } else {
                skip('thread panel checks', 'the thread panel did not open');
              }
            }
          } else {
            skip('reply send checks', 'the reply target banner did not open');
          }
      }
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

    // --- Delete -------------------------------------------------------------
    const deleteText = `Delete target ${tag}`;
    const deleteMade = await makeMessage(deleteText);
    note(deleteMade.ok, 'a message is ready to delete');
    if (deleteMade.ok) {
      const { row, button: deleteButton } = await prepareAction(
        deleteMade.message,
        'Delete message',
        'the message actions include Delete message',
        'the message to delete is shown',
      );
      if (deleteButton) {
        await deleteButton.click();
          const confirmButton = row.getByTitle('Click again to delete this message', {
            exact: true,
          });
          const confirmShown = await visible(confirmButton, 3000);
          note(confirmShown, 'delete asks for a second click');
          if (confirmShown) {
            const deleted = page.waitForResponse(
              (response) =>
                response.url().endsWith(`/api/messages/${deleteMade.message.id}`) &&
                response.request().method() === 'DELETE' &&
                response.ok(),
              { timeout: 10000 },
            );
            await confirmButton.click();
            note(await deleted.then((r) => r.ok()).catch(() => false), 'the delete request succeeds');
            note(await hidden(row, 6000), 'the deleted message leaves the channel');
          } else {
            skip('delete confirm check', 'the delete confirmation was not shown');
          }
      }
    }
  } finally {
    // Remove test messages in reverse order, so replies go before parents.
    for (const id of created.reverse()) {
      await api(owner.context, 'DELETE', `/api/messages/${id}`).catch(() => undefined);
    }
  }
}
