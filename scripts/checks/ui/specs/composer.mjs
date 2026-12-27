import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BASE, STAMP, note, skip, visible, hidden, untilValue, api } from '../harness.mjs';
import { GIF_URL, mockGifPicker, pickGif, uploadAttachment } from '../composerTools.mjs';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

export async function checkComposers(ctx) {
  const { owner, member, channel, guild } = ctx;
  await owner.page.goto(`${BASE}/g/${guild.id}/${channel.id}`, { waitUntil: 'domcontentloaded' });
  // Mentions, files, emoji and GIFs all use the real message box.
  const composer = owner.page.locator('textarea').first();
  await composer.waitFor({ timeout: 15000 });
  await composer.fill('@');
  const mentionMenu = owner.page.getByRole('listbox', { name: 'Mention someone' });
  const mentionOpen = await visible(mentionMenu, 5000);
  note(mentionOpen, 'typing @ opens the mention menu');
  if (mentionOpen) {
    const mentionOption = owner.page
      .getByRole('option')
      .filter({ hasText: `@${member.username}` })
      .first();
    const optionShown = await visible(mentionOption, 5000);
    note(optionShown, 'the mention menu lists the member');
    if (optionShown) {
      await mentionOption.click();
      const value = await untilValue(composer, (text) => text.includes(`@${member.username} `));
      note(value !== null, 'picking a mention adds the username to the message box', value ?? '');
      note(await hidden(mentionMenu, 3000), 'picking a mention closes the mention menu');
    } else {
      skip('picking a channel mention', 'the member was not listed in the mention menu');
    }
  } else {
    skip('channel mention checks', 'the mention menu did not open');
  }
  await composer.fill('');

  await owner.page.getByRole('button', { name: 'Emoji' }).first().click();
  const emojiDialog = owner.page.getByRole('dialog', { name: 'Choose an emoji' });
  const emojiOpen = await visible(emojiDialog, 5000);
  note(emojiOpen, 'the emoji picker opens');
  if (emojiOpen) {
    await owner.page.getByLabel('Search emoji').fill('wave');
    await emojiDialog.getByRole('button', { name: 'wave', exact: true }).click();
    const value = await untilValue(composer, (text) => text.includes('👋'));
    note(value !== null, 'picking an emoji adds it to the message box', value ?? '');
    note(await hidden(emojiDialog, 3000), 'picking an emoji closes the picker');
  } else {
    skip('channel emoji checks', 'the emoji picker did not open');
  }
  await composer.fill('');

  const channelGifPattern = `**/api/channels/${channel.id}/messages`;
  await mockGifPicker(owner.page, channelGifPattern, {
    channelId: channel.id,
    authorId: owner.user.id,
  });
  const channelGif = await pickGif(owner.page);
  note(channelGif.opened, 'the GIF picker opens');
  note(channelGif.shown, 'the GIF picker shows a result');
  note(
    channelGif.body?.gif === GIF_URL,
    'picking a GIF sends its address to the channel',
    JSON.stringify(channelGif.body),
  );
  note(channelGif.closed, 'picking a GIF closes the picker');
  await owner.page.unroute('**/api/gifs/trending').catch(() => undefined);
  await owner.page.unroute(channelGifPattern).catch(() => undefined);

  const attachName = `ui-attachment-${STAMP}.txt`;
  const attachmentFile = path.join(os.tmpdir(), attachName);
  ctx.attachmentFile = attachmentFile;
  fs.writeFileSync(attachmentFile, `attachment test ${STAMP}\n`);
  const firstUpload = await uploadAttachment(owner.page, attachmentFile, attachName);
  note(firstUpload.uploaded, 'a picked file uploads from the message box');
  note(firstUpload.chip, 'the uploaded file shows as an attachment chip');
  if (firstUpload.chip) {
    const removeChip = owner.page.getByRole('button', { name: `Remove ${attachName}` }).first();
    if ((await removeChip.count()) > 0) {
      await removeChip.click();
      note(
        await hidden(owner.page.getByText(attachName, { exact: true }), 4000),
        'an attachment chip can be removed',
      );
    } else {
      skip('attachment chip removal', 'the remove button was not shown');
    }
  } else {
    skip('attachment chip removal', 'the picked file chip was not shown');
  }
  const secondUpload = await uploadAttachment(owner.page, attachmentFile, attachName);
  note(secondUpload.uploaded && secondUpload.chip, 'a file can be attached again for a message');
  if (secondUpload.uploaded && secondUpload.chip) {
    const attachmentText = `attachment message ${STAMP}`;
    await composer.fill(attachmentText);
    const messagePosted = owner.page.waitForResponse(
      (response) =>
        response.url().endsWith(`/api/channels/${channel.id}/messages`) &&
        response.request().method() === 'POST' &&
        response.ok(),
      { timeout: 10000 },
    );
    await owner.page.getByRole('button', { name: 'Send', exact: true }).click();
    const sent = await messagePosted.catch(() => null);
    let mediaIds = [];
    try {
      mediaIds = sent?.request().postDataJSON()?.mediaIds ?? [];
    } catch {
      mediaIds = [];
    }
    note(
      Array.isArray(mediaIds) && mediaIds.length === 1,
      'a message sends with its attachment',
      JSON.stringify(mediaIds),
    );
    note(
      await visible(owner.page.getByText(attachmentText).last(), 10000),
      'the sent attachment message appears',
    );
  } else {
    skip('sending a message with a file', 'the second upload or chip was not shown');
  }

  // A picture opens in an in-app viewer that closes with Escape or its button.
  // The desktop apps load this page, so a raw window would have no way back.
  const pictureName = `ui-picture-${STAMP}.png`;
  const pictureUpload = owner.page.waitForResponse(
    (response) =>
      response.url().includes('/api/media?kind=message') &&
      response.request().method() === 'POST',
    { timeout: 10000 },
  );
  await owner.page
    .locator('input[type="file"]')
    .first()
    .setInputFiles({ name: pictureName, mimeType: 'image/png', buffer: PNG });
  const pictureResponse = await pictureUpload.catch(() => null);
  note(Boolean(pictureResponse?.ok()), 'a picked picture uploads from the message box');
  if (pictureResponse?.ok()) {
    const picturePosted = owner.page.waitForResponse(
      (response) =>
        response.url().endsWith(`/api/channels/${channel.id}/messages`) &&
        response.request().method() === 'POST' &&
        response.ok(),
      { timeout: 10000 },
    );
    await owner.page.getByRole('button', { name: 'Send', exact: true }).click();
    note(Boolean(await picturePosted.catch(() => null)), 'a picture sends in a message');
    const pictureButton = owner.page.getByTitle('Open the picture').last();
    const pictureShown = await visible(pictureButton, 10000);
    note(pictureShown, 'the sent picture appears in the channel');
    if (pictureShown) {
      await pictureButton.click();
      const viewer = owner.page.getByRole('dialog', { name: 'Picture' });
      note(await visible(viewer, 5000), 'the picture opens in a viewer inside the app');
      await owner.page.keyboard.press('Escape');
      note(await hidden(viewer, 5000), 'Escape closes the picture viewer');
      await pictureButton.click();
      const reopened = await visible(viewer, 5000);
      note(reopened, 'the picture viewer opens again');
      if (reopened) {
        const close = viewer.getByRole('button', { name: 'Close', exact: true });
        note(await visible(close, 3000), 'the picture viewer shows a close button');
        await close.click();
        note(await hidden(viewer, 5000), 'the close button closes the picture viewer');
      }
    }
  } else {
    skip('picture viewer checks', 'the picture did not upload');
  }

  // The DM composer uses the same shared parts.
  let dmForComposer = await api(owner.context, 'POST', '/api/dms', { userId: member.user.id });
  let dmIdForComposer = dmForComposer.body?.dm?.id ?? dmForComposer.body?.id;
  if (!dmIdForComposer) {
    // A standalone run has not typed an Inbox reply yet, so accept the friend
    // request made by setup before opening the direct message.
    await api(owner.context, 'POST', '/api/friends/accept', { userId: member.user.id });
    dmForComposer = await api(owner.context, 'POST', '/api/dms', { userId: member.user.id });
    dmIdForComposer = dmForComposer.body?.dm?.id ?? dmForComposer.body?.id;
  }
  note(Boolean(dmIdForComposer), 'a direct message opens for composer checks');
  if (dmIdForComposer) {
    await owner.page.goto(`${BASE}/dm/${dmIdForComposer}`, { waitUntil: 'domcontentloaded' });
    const dmComposer = owner.page.locator('textarea').first();
    await dmComposer.waitFor({ timeout: 15000 });
    await dmComposer.fill('@');
    const dmMentionOpen = await visible(
      owner.page.getByRole('listbox', { name: 'Mention someone' }),
      5000,
    );
    note(dmMentionOpen, 'the DM composer opens its mention menu');
    if (dmMentionOpen) {
      const option = owner.page
        .getByRole('option')
        .filter({ hasText: `@${member.username}` })
        .first();
      if (await visible(option, 5000)) {
        await option.click();
        const value = await untilValue(dmComposer, (text) => text.includes(`@${member.username} `));
        note(value !== null, 'picking a DM mention adds the username', value ?? '');
      } else {
        note(false, 'the DM mention menu lists the member');
      }
    } else {
      skip('DM mention checks', 'the DM mention menu did not open');
    }
    await dmComposer.fill('');

    await owner.page.getByRole('button', { name: 'Emoji' }).first().click();
    const dmEmoji = owner.page.getByRole('dialog', { name: 'Choose an emoji' });
    const dmEmojiOpen = await visible(dmEmoji, 5000);
    if (dmEmojiOpen) {
      await owner.page.getByLabel('Search emoji').fill('wave');
      await dmEmoji.getByRole('button', { name: 'wave', exact: true }).click();
      const value = await untilValue(dmComposer, (text) => text.includes('👋'));
      note(value !== null, 'picking a DM emoji adds it to the box', value ?? '');
    } else {
      note(false, 'the DM emoji picker opens');
    }
    await dmComposer.fill('');

    const dmGifPattern = `**/api/dms/${dmIdForComposer}/messages`;
    await mockGifPicker(owner.page, dmGifPattern, {
      dmId: dmIdForComposer,
      authorId: owner.user.id,
    });
    const dmGif = await pickGif(owner.page);
    note(dmGif.opened && dmGif.shown, 'the DM GIF picker shows a result');
    note(
      dmGif.body?.gif === GIF_URL,
      'picking a DM GIF sends its address',
      JSON.stringify(dmGif.body),
    );
    await owner.page.unroute('**/api/gifs/trending').catch(() => undefined);
    await owner.page.unroute(dmGifPattern).catch(() => undefined);

    const dmUpload = await uploadAttachment(owner.page, attachmentFile, attachName);
    note(dmUpload.uploaded && dmUpload.chip, 'a file attaches in the DM composer');
    if (dmUpload.uploaded && dmUpload.chip) {
      const dmText = `dm attachment ${STAMP}`;
      await dmComposer.fill(dmText);
      const dmPosted = owner.page.waitForResponse(
        (response) =>
          response.url().endsWith(`/api/dms/${dmIdForComposer}/messages`) &&
          response.request().method() === 'POST' &&
          response.ok(),
        { timeout: 10000 },
      );
      await owner.page.getByRole('button', { name: 'Send', exact: true }).click();
      const sent = await dmPosted.catch(() => null);
      let mediaIds = [];
      try {
        mediaIds = sent?.request().postDataJSON()?.mediaIds ?? [];
      } catch {
        mediaIds = [];
      }
      note(
        Array.isArray(mediaIds) && mediaIds.length === 1,
        'a DM sends with its attachment',
        JSON.stringify(mediaIds),
      );
      note(await visible(owner.page.getByText(dmText).last(), 10000), 'the sent DM attachment message appears');
    } else {
      skip('sending a DM with a file', 'the DM file chip was not shown');
    }
  } else {
    skip('DM composer checks', 'no direct message was opened for composer checks');
  }
}
