import { note, skip, visible, hidden } from '../harness.mjs';
import { createMessageTools } from './messageTools.mjs';

/** Replies and threads in a text channel. */
export async function checkMessageThreads(ctx) {
  const {
    owner,
    guild,
    channel,
    page,
    tag,
    created,
    composer,
    makeMessage,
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
  } finally {
    await cleanup();
  }
}
