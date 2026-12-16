import { STAMP, note, skip, visible, hidden, api } from '../harness.mjs';
import { escapeRegex, openSettings } from '../settingsTools.mjs';

/**
 * Channels, categories and invites for the temporary server used by the server
 * settings checks. Returns the fresh invite code for the checks that follow.
 */
export async function checkServerChannels(ctx, fixture) {
  const { owner } = ctx;
  const { page, labGuild } = fixture;
  let inviteCode = null;

  // --- Channel create and rename -----------------------------------------
  const addText = page.getByTitle('Add a text channel').first();
  const addTextShown = await visible(addText, 5000);
  note(addTextShown, 'the channel list offers a new text channel button');
  let createdChannel = null;
  if (addTextShown) {
    await addText.click();
    const dialog = page.getByRole('dialog', { name: 'New text channel' });
    const dialogShown = await visible(dialog, 6000);
    note(dialogShown, 'the new text channel dialog opens');
    if (dialogShown) {
      const requestedName = `notes-${STAMP}`.slice(0, 24);
      await dialog.getByLabel('Channel name').fill(requestedName);
      const made = page.waitForResponse(
        (response) =>
          response.url().endsWith(`/api/guilds/${labGuild.id}/channels`) &&
          response.request().method() === 'POST' &&
          response.ok(),
        { timeout: 10000 },
      );
      await dialog.getByRole('button', { name: 'Create channel', exact: true }).click();
      const madeResponse = await made.catch(() => null);
      try {
        createdChannel = (await madeResponse?.json())?.channel ?? null;
      } catch {
        createdChannel = null;
      }
      note(Boolean(createdChannel?.id), 'a text channel is created from the sidebar');
      if (createdChannel) {
        const shown = await visible(
          page.getByRole('button', { name: createdChannel.name, exact: true }).first(),
          8000,
        );
        note(shown, 'the new channel appears in the channel list');
      }
    } else {
      skip('new channel checks', 'the new text channel dialog did not open');
    }
  }

  if (createdChannel) {
    const channelButton = page
      .getByRole('button', { name: createdChannel.name, exact: true })
      .first();
    await visible(channelButton, 6000);
    await channelButton.click({ button: 'right' });
    const renameItem = page.getByRole('menuitem', { name: 'Rename', exact: true });
    const renameShown = await visible(renameItem, 4000);
    note(renameShown, 'the channel menu offers Rename');
    if (renameShown) {
      await renameItem.click();
      const form = page.locator('form').filter({ hasText: 'Rename channel' }).first();
      const formShown = await visible(form, 5000);
      note(formShown, 'the rename channel box opens');
      if (formShown) {
        const renamed = `${createdChannel.name.slice(0, 12)}-renamed`.slice(0, 24);
        await form.locator('input').fill(renamed);
        const renamedResponse = page.waitForResponse(
          (response) =>
            response.url().endsWith(`/api/channels/${createdChannel.id}`) &&
            response.request().method() === 'PATCH' &&
            response.ok(),
          { timeout: 10000 },
        );
        await form.getByRole('button', { name: 'Rename', exact: true }).click();
        note(
          await renamedResponse.then((r) => r.ok()).catch(() => false),
          'the channel rename is saved',
        );
        note(
          await visible(
            page.getByRole('button', { name: renamed, exact: true }).first(),
            8000,
          ),
          'the renamed channel appears in the channel list',
        );
      }
    }
  }

  // --- Category create, rename and delete --------------------------------
  const categoryButton = page.getByRole('button', { name: 'Category', exact: true }).first();
  const categoryButtonShown = await visible(categoryButton, 5000);
  note(categoryButtonShown, 'the channel list offers a new category button');
  if (categoryButtonShown) {
    const categoryName = `Folder ${STAMP}`.slice(0, 40);
    const renamedCategory = `Renamed ${STAMP}`.slice(0, 40);
    await categoryButton.click();
    const newDialog = page.getByRole('dialog', { name: 'New category' });
    const newShown = await visible(newDialog, 6000);
    note(newShown, 'the new category dialog opens');
    let categoryMade = false;
    if (newShown) {
      await newDialog.getByLabel('Category name').fill(categoryName);
      const made = page.waitForResponse(
        (response) =>
          response.url().endsWith(`/api/guilds/${labGuild.id}/categories`) &&
          response.request().method() === 'POST' &&
          response.ok(),
        { timeout: 10000 },
      );
      await newDialog.getByRole('button', { name: 'Create category', exact: true }).click();
      categoryMade = await made.then((r) => r.ok()).catch(() => false);
      note(categoryMade, 'a category is created from the sidebar');
    }
    if (categoryMade) {
      const header = page
        .getByRole('button', { name: new RegExp(escapeRegex(categoryName)) })
        .first();
      const headerShown = await visible(header, 8000);
      note(headerShown, 'the new category shows in the channel list');
      if (headerShown) {
        await header.click({ button: 'right' });
        const renameCategory = page.getByRole('menuitem', {
          name: 'Rename category',
          exact: true,
        });
        if (await visible(renameCategory, 4000)) {
          await renameCategory.click();
          const renameDialog = page.getByRole('dialog', { name: 'Rename category' });
          const renameDialogShown = await visible(renameDialog, 6000);
          note(renameDialogShown, 'the rename category dialog opens');
          if (renameDialogShown) {
            await renameDialog.getByLabel('Category name').fill(renamedCategory);
            const renamed = page.waitForResponse(
              (response) =>
                response.url().includes('/api/categories/') &&
                response.request().method() === 'PATCH' &&
                response.ok(),
              { timeout: 10000 },
            );
            await renameDialog.getByRole('button', { name: 'Save name', exact: true }).click();
            note(
              await renamed.then((r) => r.ok()).catch(() => false),
              'the category rename is saved',
            );
            const renamedHeader = page
              .getByRole('button', { name: new RegExp(escapeRegex(renamedCategory)) })
              .first();
            note(
              await visible(renamedHeader, 8000),
              'the renamed category shows in the channel list',
            );
            if (await visible(renamedHeader, 2000)) {
              await renamedHeader.click({ button: 'right' });
              const deleteItem = page.getByRole('menuitem', {
                name: 'Delete category',
                exact: true,
              });
              if (await visible(deleteItem, 4000)) {
                await deleteItem.click();
                const deleteDialog = page.getByRole('dialog', { name: 'Delete category' });
                const deleteShown = await visible(deleteDialog, 6000);
                note(deleteShown, 'the delete category dialog opens');
                if (deleteShown) {
                  const deleted = page.waitForResponse(
                    (response) =>
                      response.url().includes('/api/categories/') &&
                      response.request().method() === 'DELETE' &&
                      response.ok(),
                    { timeout: 10000 },
                  );
                  await deleteDialog
                    .getByRole('button', { name: 'Delete category', exact: true })
                    .click();
                  note(
                    await deleted.then((r) => r.ok()).catch(() => false),
                    'the category delete is saved',
                  );
                  note(
                    await hidden(
                      page
                        .getByRole('button', { name: new RegExp(escapeRegex(renamedCategory)) })
                        .first(),
                      6000,
                    ),
                    'the deleted category leaves the channel list',
                  );
                }
              } else {
                skip('delete category checks', 'the delete category menu item was not shown');
              }
            }
          }
        } else {
          skip('rename category checks', 'the rename category menu item was not shown');
        }
      }
    }
  }

  // --- Invites: revoke the old code, make a fresh one --------------------
  const pane = await openSettings(page, labGuild, 'Invites');
  note(await visible(pane, 3000), 'server settings open from the server menu');
  const settingsInfo = await api(owner.context, 'GET', `/api/guilds/${labGuild.id}/settings`);
  const oldCode = settingsInfo.body?.invites?.[0]?.code ?? null;
  if (oldCode) {
    const codeShown = await visible(pane.getByText(oldCode, { exact: true }), 8000);
    note(codeShown, 'the invite tab lists the current invite code');
    const revoke = pane.getByRole('button', { name: 'Revoke', exact: true }).first();
    if (codeShown && (await visible(revoke, 4000))) {
      page.once('dialog', (dialog) => void dialog.accept());
      const revoked = page.waitForResponse(
        (response) =>
          response.url().endsWith(`/api/guilds/${labGuild.id}/invites/${oldCode}`) &&
          response.request().method() === 'DELETE' &&
          response.ok(),
        { timeout: 10000 },
      );
      await revoke.click();
      note(await revoked.then((r) => r.ok()).catch(() => false), 'the old invite is revoked');
      note(
        await visible(pane.getByText('There is no live invite code.'), 6000),
        'the revoked invite leaves the list',
      );
    } else if (!codeShown) {
      skip('invite revoke checks', 'the current invite code was not shown');
    }
  } else {
    skip('invite revoke checks', 'the server had no starting invite code');
  }

  const makeInvite = pane
    .getByRole('button', { name: /^(Make an invite code|Make new code)$/ })
    .first();
  if (await visible(makeInvite, 4000)) {
    page.once('dialog', (dialog) => void dialog.accept());
    const madeInvite = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/api/guilds/${labGuild.id}/invite`) &&
        response.request().method() === 'POST' &&
        response.ok(),
      { timeout: 10000 },
    );
    await makeInvite.click();
    const inviteResponse = await madeInvite.catch(() => null);
    try {
      inviteCode = (await inviteResponse?.json())?.code ?? null;
    } catch {
      inviteCode = null;
    }
    note(Boolean(inviteCode), 'a fresh invite code is created from the invites tab');
    if (inviteCode) {
      note(
        await visible(pane.getByText(inviteCode, { exact: true }), 6000),
        'the fresh invite code shows in the invites tab',
      );
    }
  } else {
    skip('new invite checks', 'the make invite button was not shown');
  }
  if (!inviteCode) {
    const infoAfter = await api(owner.context, 'GET', `/api/guilds/${labGuild.id}/settings`);
    inviteCode = infoAfter.body?.invites?.[0]?.code ?? null;
  }

  return { inviteCode };
}
