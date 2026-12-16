import { BASE, STAMP, note, visible, api } from '../harness.mjs';

/** Shared message-action helpers for the split message check steps. */
export function createMessageTools(ctx) {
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

  async function openChannel() {
    await page.goto(`${BASE}/g/${guild.id}/${channel.id}`, { waitUntil: 'domcontentloaded' });
    return (
      (await visible(page.getByRole('heading', { name: channel.name }).first(), 20000)) &&
      (await visible(composer, 15000))
    );
  }

  async function cleanup() {
    // Remove test messages in reverse order, so replies go before parents.
    for (const id of created.reverse()) {
      await api(owner.context, 'DELETE', `/api/messages/${id}`).catch(() => undefined);
    }
  }

  return {
    owner,
    member,
    guild,
    channel,
    page,
    tag,
    created,
    composer,
    makeMessage,
    rowFor,
    prepareAction,
    openChannel,
    cleanup,
  };
}
