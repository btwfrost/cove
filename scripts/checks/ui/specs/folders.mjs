import {
  BASE,
  STAMP,
  PASSWORD,
  note,
  skip,
  visible,
  until,
  dialogFocusState,
  api,
} from '../harness.mjs';

async function railDrag(page, source, target, payload) {
  await source.evaluate((element, data) => {
    const transfer = new DataTransfer();
    transfer.setData('application/x-cove-rail', JSON.stringify(data));
    transfer.setData('text/plain', data.id);
    element.dispatchEvent(
      new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: transfer }),
    );
  }, payload);
  const targetLocator = typeof target === 'string' ? page.locator(target) : target;
  await targetLocator.waitFor({ state: 'visible', timeout: 5000 });
  await targetLocator.evaluate((element, data) => {
    const transfer = new DataTransfer();
    transfer.setData('application/x-cove-rail', JSON.stringify(data));
    transfer.setData('text/plain', data.id);
    element.dispatchEvent(
      new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: transfer }),
    );
    element.dispatchEvent(
      new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }),
    );
  }, payload);
  await source
    .evaluate((element) => {
      element.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true }));
    })
    .catch(() => undefined);
}

export async function checkRailFolders(ctx) {
  const { browser, owner, guild, channelUrl } = ctx;
  // A Discord-style folder from a drag, renamed in the folder panel, then the
  // folder is removed and the servers reordered from the menu.
  const secondGuildResult = await api(owner.context, 'POST', '/api/guilds', {
    name: `Rail Two ${STAMP}`,
  });
  const secondGuild = secondGuildResult.body?.guild;
  note(secondGuildResult.status === 201 && Boolean(secondGuild), 'a second server exists for the rail');
  const railThirdResult = await api(owner.context, 'POST', '/api/guilds', {
    name: `Rail Three ${STAMP}`,
  });
  const railThird = railThirdResult.body?.guild;
  note(railThirdResult.status === 201 && Boolean(railThird), 'a third server exists for the rail');
  if (secondGuild && railThird) {
    await owner.page.goto(channelUrl, { waitUntil: 'domcontentloaded' });
    await owner.page.getByRole('heading', { name: 'general' }).first().waitFor({ timeout: 20000 });
    const firstButton = owner.page.locator(`[data-guild-id="${guild.id}"]`);
    const secondButton = owner.page.locator(`[data-guild-id="${secondGuild.id}"]`);
    const thirdButton = owner.page.locator(`[data-guild-id="${railThird.id}"]`);
    await secondButton.waitFor({ timeout: 15000 });
    await thirdButton.waitFor({ timeout: 15000 });
    const folderPut = owner.page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/account/server-layout') &&
        response.request().method() === 'PUT' &&
        response.ok(),
      { timeout: 15000 },
    );
    await secondButton.dragTo(firstButton);
    const folderSaved = await folderPut.catch(() => null);
    note(Boolean(folderSaved?.ok()), 'dragging one server onto another makes a folder');
    const newFolderButton = owner.page.getByRole('button', { name: 'New folder folder' });
    const folderShown = await newFolderButton
      .waitFor({ timeout: 10000 })
      .then(() => true)
      .catch(() => false);
    note(folderShown, 'the new folder shows in the rail');
    if (folderShown) {
      await newFolderButton.click();
      const folderDialog = owner.page.getByRole('dialog');
      await folderDialog.waitFor({ timeout: 10000 });
      const folderFocus = () => dialogFocusState(folderDialog);
      await until(async () => (await folderFocus()).inside, 5000);
      const initialFolderFocus = await folderFocus();
      note(initialFolderFocus.inside, 'the folder dialog takes focus');
      await folderDialog
        .locator('button:not([disabled]), input:not([disabled])')
        .last()
        .focus();
      await owner.page.keyboard.press('Tab');
      const folderForward = await folderFocus();
      note(
        folderForward.inside && folderForward.index === 0,
        'Tab wraps inside the folder dialog',
        `${folderForward.index}/${folderForward.total}`,
      );
      await owner.page.keyboard.press('Shift+Tab');
      const folderBack = await folderFocus();
      note(
        folderBack.inside && folderBack.index === folderBack.total - 1,
        'Shift+Tab wraps inside the folder dialog',
        `${folderBack.index}/${folderBack.total}`,
      );
      const folderName = `Friends ${STAMP}`;
      const renamePut = owner.page.waitForResponse(
        (response) =>
          response.url().endsWith('/api/account/server-layout') &&
          response.request().method() === 'PUT' &&
          response.ok(),
        { timeout: 10000 },
      );
      await folderDialog.getByLabel('Folder name').fill(folderName);
      await folderDialog.getByLabel('Folder name').press('Enter');
      note(Boolean((await renamePut.catch(() => null))?.ok()), 'the folder name is saved', folderName);
      await owner.page.reload({ waitUntil: 'domcontentloaded' });
      await owner.page.getByRole('heading', { name: 'general' }).first().waitFor({ timeout: 20000 });
      const renamedFolder = owner.page.getByRole('button', { name: `${folderName} folder` });
      const renamedShown = await renamedFolder
        .waitFor({ timeout: 10000 })
        .then(() => true)
        .catch(() => false);
      note(renamedShown, 'the folder and its name survive a refresh');
      if (renamedShown) {
        const folderId = await renamedFolder.getAttribute('data-folder-trigger');
        // A folder can be dragged to a rail slot too.
        const folderSlotPut = owner.page.waitForResponse(
          (response) =>
            response.url().endsWith('/api/account/server-layout') &&
            response.request().method() === 'PUT' &&
            response.ok(),
          { timeout: 10000 },
        );
        await railDrag(owner.page, renamedFolder, '[data-rail-slot="2"]', {
          kind: 'folder',
          id: folderId,
        });
        note(
          Boolean((await folderSlotPut.catch(() => null))?.ok()),
          'dragging a folder to a rail slot moves it',
        );
        const afterFolderSlot = await api(owner.context, 'GET', '/api/bootstrap');
        const folderSlotItems = afterFolderSlot.body?.serverLayout?.items ?? [];
        note(
          folderSlotItems[0]?.type === 'guild' &&
            folderSlotItems[0]?.id === railThird.id &&
            folderSlotItems[1]?.id === folderId,
          'the folder slot order is saved on the account',
          JSON.stringify(folderSlotItems),
        );

        // A server can be dragged to a rail slot.
        const guildSlotPut = owner.page.waitForResponse(
          (response) =>
            response.url().endsWith('/api/account/server-layout') &&
            response.request().method() === 'PUT' &&
            response.ok(),
          { timeout: 10000 },
        );
        await railDrag(owner.page, thirdButton, '[data-rail-slot="2"]', {
          kind: 'guild',
          id: railThird.id,
        });
        note(
          Boolean((await guildSlotPut.catch(() => null))?.ok()),
          'dragging a server to a rail slot moves it',
        );
        const afterSlot = await api(owner.context, 'GET', '/api/bootstrap');
        const slotItems = afterSlot.body?.serverLayout?.items ?? [];
        note(
          slotItems[0]?.type === 'folder' &&
            slotItems[0]?.id === folderId &&
            slotItems[1]?.id === railThird.id,
          'the rail slot order is saved on the account',
          JSON.stringify(slotItems),
        );

        // Drag a loose server onto the existing folder.
        const folderDropPut = owner.page.waitForResponse(
          (response) =>
            response.url().endsWith('/api/account/server-layout') &&
            response.request().method() === 'PUT' &&
            response.ok(),
          { timeout: 10000 },
        );
        await thirdButton.dragTo(renamedFolder);
        note(
          Boolean((await folderDropPut.catch(() => null))?.ok()),
          'dragging a server onto a folder adds it',
        );
        const afterFolderDrop = await api(owner.context, 'GET', '/api/bootstrap');
        const droppedFolder = (afterFolderDrop.body?.serverLayout?.items ?? []).find(
          (item) => item.type === 'folder' && item.id === folderId,
        );
        note(
          droppedFolder?.guildIds?.length === 3 && droppedFolder.guildIds.includes(railThird.id),
          'the folder holds all three servers',
          JSON.stringify(droppedFolder?.guildIds),
        );

        await renamedFolder.click();
        const reopened = owner.page.getByRole('dialog');
        await reopened.waitFor({ timeout: 10000 });
        note(
          (await reopened.locator('[data-popup-guild-id]').count()) === 3,
          'all three servers are inside the folder',
        );

        // Reorder two servers inside the folder popup.
        const reorderPut = owner.page.waitForResponse(
          (response) =>
            response.url().endsWith('/api/account/server-layout') &&
            response.request().method() === 'PUT' &&
            response.ok(),
          { timeout: 10000 },
        );
        await reopened
          .locator(`[data-popup-guild-id="${railThird.id}"]`)
          .dragTo(reopened.locator(`[data-popup-guild-id="${guild.id}"]`));
        note(
          Boolean((await reorderPut.catch(() => null))?.ok()),
          'dragging one folder server onto another changes its order',
        );
        const afterReorder = await api(owner.context, 'GET', '/api/bootstrap');
        const reorderedFolder = (afterReorder.body?.serverLayout?.items ?? []).find(
          (item) => item.type === 'folder' && item.id === folderId,
        );
        note(
          JSON.stringify(reorderedFolder?.guildIds) ===
            JSON.stringify([guild.id, railThird.id, secondGuild.id]),
          'the folder server order is saved on the account',
          JSON.stringify(reorderedFolder?.guildIds),
        );

        const colourPut = owner.page.waitForResponse(
          (response) =>
            response.url().endsWith('/api/account/server-layout') &&
            response.request().method() === 'PUT' &&
            response.ok(),
          { timeout: 10000 },
        );
        await reopened.getByRole('button', { name: 'Folder colour 2' }).click();
        note(Boolean((await colourPut.catch(() => null))?.ok()), 'a folder colour is saved');
        await reopened.getByLabel('Folder name').fill('Wrong folder name');
        await reopened.getByLabel('Folder name').press('Escape');
        await reopened.waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});
        const folderTrigger = owner.page.getByRole('button', { name: `${folderName} folder` });
        note(
          (await folderTrigger.count()) === 1,
          'Escape cancels a folder rename',
        );
        note(
          await until(
            async () =>
              await folderTrigger
                .evaluate((node) => document.activeElement === node)
                .catch(() => false),
            5000,
          ),
          'closing the folder dialog returns focus to its folder',
        );
        await folderTrigger.click({ button: 'right' });
        const folderMenu = owner.page.getByRole('menu', { name: `${folderName} options` });
        if (await visible(folderMenu, 5000)) {
          await folderMenu.getByRole('menuitem', { name: /Rename or edit folder/ }).click();
          const editDialog = owner.page.getByRole('dialog');
          const editOpen = await visible(editDialog, 5000);
          note(editOpen, 'the folder menu opens the edit dialog');
          if (editOpen) {
            await owner.page.keyboard.press('Escape');
            await editDialog.waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});
            note(
              await until(
                async () =>
                  await folderTrigger
                    .evaluate((node) => document.activeElement === node)
                    .catch(() => false),
                5000,
              ),
              'closing a folder opened from its menu returns focus to the folder',
            );
          }
        } else {
          skip('folder menu focus return', 'the folder context menu did not open');
        }

        // The same account and folder on a phone: touch long-press and panel fit.
        const phoneContext = await browser.newContext({
          viewport: { width: 390, height: 844 },
          hasTouch: true,
          isMobile: true,
        });
        try {
          const phoneLogin = await api(phoneContext, 'POST', '/api/auth/login', {
            username: owner.username,
            password: PASSWORD,
          });
          note(phoneLogin.status === 200, 'a phone signs in to the same account');
          const phonePage = await phoneContext.newPage();
          await phonePage.goto(`${BASE}/app`, { waitUntil: 'domcontentloaded' });
          const phoneFolder = phonePage.getByRole('button', { name: `${folderName} folder` });
          const phoneFolderShown = await phoneFolder
            .waitFor({ timeout: 20000 })
            .then(() => true)
            .catch(() => false);
          note(phoneFolderShown, 'the saved folder follows the account to a phone');
          if (phoneFolderShown) {
            await phoneFolder.scrollIntoViewIfNeeded();
            const box = await phoneFolder.boundingBox();
            if (box) {
              const touch = {
                pointerType: 'touch',
                pointerId: 1,
                isPrimary: true,
                bubbles: true,
                clientX: box.x + box.width / 2,
                clientY: box.y + box.height / 2,
              };
              await phoneFolder.dispatchEvent('pointerdown', touch);
              const phoneMenu = phonePage.getByRole('menu', { name: `${folderName} options` });
              const phoneMenuShown = await phoneMenu
                .waitFor({ timeout: 3000 })
                .then(() => true)
                .catch(() => false);
              note(phoneMenuShown, 'touch long-press opens the folder menu');
              await phoneFolder.dispatchEvent('pointerup', touch).catch(() => undefined);
              await phonePage.keyboard.press('Escape');
              // The app ignores folder clicks for 800ms after a long press.
              await phonePage.waitForTimeout(1000);
            } else {
              skip('touch long-press folder menu', 'the folder button had no box');
            }
            await phoneFolder.click();
            const phonePopup = phonePage.getByRole('dialog');
            const phonePopupShown = await phonePopup
              .waitFor({ timeout: 10000 })
              .then(() => true)
              .catch(() => false);
            const phoneBox = phonePopupShown ? await phonePopup.boundingBox() : null;
            note(
              Boolean(phoneBox) &&
                phoneBox.x >= 0 &&
                phoneBox.y >= 0 &&
                phoneBox.x + phoneBox.width <= 390 &&
                phoneBox.y + phoneBox.height <= 844,
              'the folder panel fits inside a phone screen',
              JSON.stringify(phoneBox),
            );
            if (phonePopupShown) {
              const phoneFocus = await dialogFocusState(phonePopup);
              const activeTag = await phonePage
                .evaluate(() => document.activeElement?.tagName?.toLowerCase() ?? '')
                .catch(() => '');
              note(
                phoneFocus.inside && activeTag !== 'input',
                'opening the folder on a phone does not focus the name field',
                activeTag,
              );
              await phonePage.keyboard.press('Escape');
              await phonePopup.waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});
              const editBox = await phoneFolder.boundingBox();
              if (editBox) {
                const editTouch = {
                  pointerType: 'touch',
                  pointerId: 2,
                  isPrimary: true,
                  bubbles: true,
                  clientX: editBox.x + editBox.width / 2,
                  clientY: editBox.y + editBox.height / 2,
                };
                await phoneFolder.dispatchEvent('pointerdown', editTouch);
                const editMenu = phonePage.getByRole('menu', { name: `${folderName} options` });
                const editMenuShown = await visible(editMenu, 3000);
                await phoneFolder.dispatchEvent('pointerup', editTouch).catch(() => undefined);
                if (editMenuShown) {
                  await editMenu.getByRole('menuitem', { name: /Rename or edit folder/ }).click();
                  const editPopup = phonePage.getByRole('dialog');
                  const editPopupShown = await visible(editPopup, 5000);
                  note(editPopupShown, 'the phone folder menu opens the edit dialog');
                  if (editPopupShown) {
                    const editFocus = await dialogFocusState(editPopup);
                    const editActiveTag = await phonePage
                      .evaluate(() => document.activeElement?.tagName?.toLowerCase() ?? '')
                      .catch(() => '');
                    note(
                      editFocus.inside && editActiveTag !== 'input',
                      'opening the folder edit from the phone menu does not focus the name field',
                      editActiveTag,
                    );
                  }
                } else {
                  skip('phone folder menu edit', 'the touch menu did not open a second time');
                }
              }
            }
          } else {
            skip('phone folder checks', 'the folder was not shown on the phone');
          }
        } finally {
          await phoneContext.close().catch(() => undefined);
        }

        await owner.page.getByRole('button', { name: `${folderName} folder` }).click();
        const reopenedForDelete = owner.page.getByRole('dialog');
        await reopenedForDelete.waitFor({ timeout: 10000 });
        const deletePut = owner.page.waitForResponse(
          (response) =>
            response.url().endsWith('/api/account/server-layout') &&
            response.request().method() === 'PUT' &&
            response.ok(),
          { timeout: 10000 },
        );
        await reopenedForDelete.getByRole('button', { name: 'Delete folder' }).click();
        note(Boolean((await deletePut.catch(() => null))?.ok()), 'a folder can be removed');
        await firstButton.waitFor({ timeout: 10000 });
        await secondButton.waitFor({ timeout: 10000 });
        await thirdButton.waitFor({ timeout: 10000 });
        const orderPut = owner.page.waitForResponse(
          (response) =>
            response.url().endsWith('/api/account/server-layout') &&
            response.request().method() === 'PUT' &&
            response.ok(),
          { timeout: 10000 },
        );
        await secondButton.click({ button: 'right' });
        const moveUp = owner.page.getByRole('menuitem', { name: 'Move up' });
        if (await moveUp.isEnabled()) {
          await moveUp.click();
        } else {
          await owner.page.getByRole('menuitem', { name: 'Move down' }).click();
        }
        note(Boolean((await orderPut.catch(() => null))?.ok()), 'a server can be moved in the rail order');
        const layoutAfterOrder = await api(owner.context, 'GET', '/api/bootstrap');
        const order = layoutAfterOrder.body?.serverLayout?.items ?? [];
        note(
          order.length === 3 && order.every((item) => item.type === 'guild'),
          'the rail order is saved on the account',
          JSON.stringify(order),
        );
      } else {
        skip('folder persistence checks', 'the renamed folder was not shown after refresh');
      }
    } else {
      skip('folder rename and folder checks', 'the new folder did not show');
    }
  } else {
    skip('rail folder checks', 'the extra servers were not made');
  }

  // Drag channels inside a category, then drag the categories themselves.
  const categoryA = await api(owner.context, 'POST', `/api/guilds/${guild.id}/categories`, {
    name: `Drag A ${STAMP}`,
  });
  const categoryB = await api(owner.context, 'POST', `/api/guilds/${guild.id}/categories`, {
    name: `Drag B ${STAMP}`,
  });
  const catA = categoryA.body?.category;
  const catB = categoryB.body?.category;
  const alpha = await api(owner.context, 'POST', `/api/guilds/${guild.id}/channels`, {
    name: `drag-alpha-${STAMP}`,
    type: 'text',
    categoryId: catA?.id,
  });
  const beta = await api(owner.context, 'POST', `/api/guilds/${guild.id}/channels`, {
    name: `drag-beta-${STAMP}`,
    type: 'text',
    categoryId: catA?.id,
  });
  const gamma = await api(owner.context, 'POST', `/api/guilds/${guild.id}/channels`, {
    name: `drag-gamma-${STAMP}`,
    type: 'text',
    categoryId: catB?.id,
  });
  const forum = await api(owner.context, 'POST', `/api/guilds/${guild.id}/channels`, {
    name: `drag-forum-${STAMP}`,
    type: 'forum',
    categoryId: catA?.id,
  });
  const alphaChannel = alpha.body?.channel;
  const betaChannel = beta.body?.channel;
  const gammaChannel = gamma.body?.channel;
  const forumChannel = forum.body?.channel;
  note(
    categoryA.status === 201 &&
      categoryB.status === 201 &&
      alpha.status === 201 &&
      beta.status === 201 &&
      gamma.status === 201 &&
      forum.status === 201,
    'two categories and four channels exist for drag sorting',
    `${categoryA.status} ${categoryB.status} ${alpha.status} ${beta.status} ${gamma.status} ${forum.status}`,
  );
  if (catA && catB && alphaChannel && betaChannel && gammaChannel && forumChannel) {
    await owner.page.goto(channelUrl, { waitUntil: 'domcontentloaded' });
    await owner.page.getByRole('heading', { name: 'general' }).first().waitFor({ timeout: 20000 });
    const betaItem = owner.page.locator(`[data-channel-id="${betaChannel.id}"]`);
    const alphaItem = owner.page.locator(`[data-channel-id="${alphaChannel.id}"]`);
    const itemsShown = await betaItem
      .waitFor({ timeout: 15000 })
      .then(() => true)
      .catch(() => false);
    note(itemsShown, 'the category channels show in the sidebar');
    if (itemsShown) {
      await betaItem.dragTo(alphaItem, { targetPosition: { x: 30, y: 2 } });
      const channelOrder = await until(async () => {
        const boot = await api(owner.context, 'GET', '/api/bootstrap');
        const sorted = boot.body?.guilds
          ?.find((entry) => entry.id === guild.id)
          ?.channels?.filter((entry) => entry.categoryId === catA.id && entry.type === 'text')
          ?.sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
        return sorted?.length === 2 && sorted[0]?.id === betaChannel.id && sorted[1]?.id === alphaChannel.id;
      }, 6000);
      note(channelOrder, 'dragging a channel above another saves the new channel order');
      const betaBox = await betaItem.boundingBox();
      const alphaBox = await alphaItem.boundingBox();
      note(
        Boolean(betaBox && alphaBox && betaBox.y < alphaBox.y),
        'the dragged channel shows above its neighbour',
        JSON.stringify({ betaBox, alphaBox }),
      );

      // Drag a channel into another category and drop it before that
      // category's channel.
      const gammaItem = owner.page.locator(`[data-channel-id="${gammaChannel.id}"]`);
      await gammaItem.waitFor({ timeout: 10000 });
      await betaItem.dragTo(gammaItem, { targetPosition: { x: 30, y: 2 } });
      const crossCategory = await until(async () => {
        const boot = await api(owner.context, 'GET', '/api/bootstrap');
        const channels = boot.body?.guilds?.find((entry) => entry.id === guild.id)?.channels ?? [];
        const moved = channels.find((entry) => entry.id === betaChannel.id);
        const sorted = channels
          .filter((entry) => entry.categoryId === catB.id && entry.type === 'text')
          .sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
        return (
          moved?.categoryId === catB.id &&
          sorted.length === 2 &&
          sorted[0]?.id === betaChannel.id &&
          sorted[1]?.id === gammaChannel.id
        );
      }, 6000);
      note(crossCategory, 'dragging a channel into another category moves and sorts it there');
      const betaMovedBox = await betaItem.boundingBox();
      const gammaBox = await gammaItem.boundingBox();
      note(
        Boolean(betaMovedBox && gammaBox && betaMovedBox.y < gammaBox.y),
        'the channel moved into the other category above its neighbour',
        JSON.stringify({ betaMovedBox, gammaBox }),
      );

      // A channel of another type drops through to the category block and
      // lands at the end of its own type group.
      const forumItem = owner.page.locator(`[data-channel-id="${forumChannel.id}"]`);
      await forumItem.waitFor({ timeout: 10000 });
      await forumItem.dragTo(gammaItem, { targetPosition: { x: 30, y: 2 } });
      const mixedCategory = await until(async () => {
        const boot = await api(owner.context, 'GET', '/api/bootstrap');
        const moved = boot.body?.guilds
          ?.find((entry) => entry.id === guild.id)
          ?.channels?.find((entry) => entry.id === forumChannel.id);
        return moved?.categoryId === catB.id;
      }, 6000);
      note(
        mixedCategory,
        'dropping a channel of another type on a category channel moves it into that category',
      );
    }

    const headerA = owner.page.locator(`[data-category-id="${catA.id}"]`);
    const headerB = owner.page.locator(`[data-category-id="${catB.id}"]`);
    const headersShown = await headerA
      .waitFor({ timeout: 10000 })
      .then(() => true)
      .catch(() => false);
    note(headersShown, 'the category headers show for dragging');
    if (headersShown) {
      await headerB.dragTo(headerA, { targetPosition: { x: 24, y: 2 } });
      const categoryOrder = await until(async () => {
        const boot = await api(owner.context, 'GET', '/api/bootstrap');
        const list = boot.body?.guilds
          ?.find((entry) => entry.id === guild.id)
          ?.categories?.slice()
          .sort((a, b) => a.position - b.position);
        const ids = (list ?? []).map((entry) => entry.id);
        return ids.indexOf(catB.id) >= 0 && ids.indexOf(catB.id) < ids.indexOf(catA.id);
      }, 6000);
      note(categoryOrder, 'dragging a category above another saves the new category order');
      const bBox = await headerB.boundingBox();
      const aBox = await headerA.boundingBox();
      note(
        Boolean(bBox && aBox && bBox.y < aBox.y),
        'the dragged category shows above its neighbour',
        JSON.stringify({ bBox, aBox }),
      );
    }
  }
}
