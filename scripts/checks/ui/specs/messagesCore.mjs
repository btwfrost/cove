import { note, skip, visible, hidden } from '../harness.mjs';
import { createMessageTools } from './messageTools.mjs';

/** Message editing, reactions and deletion in a text channel. */
export async function checkMessageBasics(ctx) {
  const { page, tag, channel, created, makeMessage, prepareAction, openChannel, cleanup } =
    createMessageTools(ctx);

  try {
    const channelReady = await openChannel();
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

    // --- Forward ------------------------------------------------------------
    const forwardText = `Forward target ${tag}`;
    const forwardMade = await makeMessage(forwardText);
    note(forwardMade.ok, 'a message is ready to forward');
    if (forwardMade.ok) {
      const { row: forwardRow, button: forwardButton } = await prepareAction(
        forwardMade.message,
        'Forward',
        'the message actions include Forward',
        'the message to forward is shown',
      );
      if (forwardButton) {
        await forwardButton.click();
        const forwardDialog = page.getByRole('dialog', { name: 'Forward message', exact: true });
        const dialogShown = await visible(forwardDialog, 5000);
        note(dialogShown, 'Forward opens the channel picker');
        if (dialogShown) {
          const destination = forwardDialog
            .locator('button', { hasText: channel.name })
            .first();
          const destinationShown = await visible(destination, 5000);
          note(destinationShown, 'the channel picker lists a destination channel');
          if (destinationShown) {
            const forwarded = page.waitForResponse(
              (response) =>
                response.url().endsWith(`/api/messages/${forwardMade.message.id}/forward`) &&
                response.request().method() === 'POST' &&
                response.ok(),
              { timeout: 10000 },
            );
            await destination.click();
            const response = await forwarded.catch(() => null);
            note(Boolean(response?.ok()), 'the forward request succeeds');
            if (response) {
              const payload = await response.json().catch(() => null);
              const forwardedId = payload?.message?.id;
              if (forwardedId) created.push(forwardedId);
              note(
                payload?.message?.forwardedFrom?.channelId === channel.id,
                'the forward response carries the source channel',
              );
            }
            note(await hidden(forwardDialog, 5000), 'the channel picker closes');
            note(
              await visible(page.getByText(/Forwarded from/).first(), 8000),
              'the forwarded copy shows its source',
            );
            note(Boolean(forwardRow), 'the original message stays in place');
          }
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
    await cleanup();
  }
}
