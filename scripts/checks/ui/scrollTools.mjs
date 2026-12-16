// Helpers for the scroll refresh spec.
import { api } from './harness.mjs';

async function seedLongMessages(account, pathname, marker) {
  for (let index = 1; index <= 6; index += 1) {
    const content = `${index === 6 ? marker : `Height ${index} ${marker}`}\n${'line of text for chat height\n'.repeat(45)}`;
    let sent = await api(account.context, 'POST', pathname, { content });
    if (sent.status === 429) {
      await new Promise((resolve) => setTimeout(resolve, 11000));
      sent = await api(account.context, 'POST', pathname, { content });
    }
    if (sent.status !== 201 && sent.status !== 200) {
      throw new Error(`seed messages: ${sent.status} ${JSON.stringify(sent.body)}`);
    }
  }
}

async function scrollSnapshot(page, marker) {
  const list = page.locator('.overflow-y-auto').filter({ hasText: marker }).last();
  await list.waitFor({ timeout: 15000 });
  const state = () =>
    list.evaluate((node) => ({
      top: node.scrollTop,
      max: node.scrollHeight - node.clientHeight,
      bottom: node.scrollHeight - node.scrollTop - node.clientHeight,
    }));
  const anchor = () =>
    list.evaluate((node) => {
      const box = node.getBoundingClientRect();
      const rows = [...node.querySelectorAll('[data-message-id]')];
      const row = rows.find((entry) => entry.getBoundingClientRect().bottom > box.top + 1);
      return {
        id: row?.dataset.messageId ?? null,
        offset: row ? Math.round(row.getBoundingClientRect().top - box.top) : null,
      };
    });
  return { list, state, anchor };
}

const SLOW_PICTURE = '**/__late-layout.svg*';

/** A real picture that finishes loading well after the first paint. */
async function serveSlowPicture(page) {
  await page.route(SLOW_PICTURE, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 650));
    await route.fulfill({
      status: 200,
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="420"><rect width="400" height="420" fill="#5865f2"/></svg>',
    });
  });
}

/** Adds that picture above the reader, inside the first row or as a new row. */
async function addLatePicture(list, placement) {
  await list.evaluate((node, where) => {
    const picture = document.createElement('img');
    picture.dataset.lateLayout = 'true';
    picture.alt = '';
    picture.style.display = 'block';
    picture.style.width = '400px';
    picture.style.height = 'auto';
    picture.src = `${location.origin}/__late-layout.svg?${Date.now()}`;
    if (where === 'row') {
      node.querySelector('[data-message-id]')?.appendChild(picture);
    } else {
      node.prepend(picture);
    }
  }, placement);
}

export { seedLongMessages, scrollSnapshot, SLOW_PICTURE, serveSlowPicture, addLatePicture };
