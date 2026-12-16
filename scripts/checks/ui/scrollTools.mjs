// Helpers for the scroll refresh spec.
import { api, until } from './harness.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

/** Polls the live scroll box until the measured state matches the test. */
async function waitForScroll(scroll, test, timeout = 6000) {
  const end = Date.now() + timeout;
  let state = null;
  let anchor = null;
  while (Date.now() < end) {
    try {
      state = await scroll.state();
      anchor = await scroll.anchor();
      if (test(state, anchor)) return { ok: true, state, anchor };
    } catch {
      /* the list may be between renders */
    }
    await sleep(50);
  }
  try {
    state = await scroll.state();
    anchor = await scroll.anchor();
    return { ok: Boolean(test(state, anchor)), state, anchor };
  } catch {
    return { ok: false, state, anchor };
  }
}

/** Waits until the scroll position and its visible anchor stop changing. */
async function waitForStableScroll(scroll, timeout = 5000, quietMs = 150) {
  const end = Date.now() + timeout;
  let last = '';
  let since = 0;
  let state = null;
  let anchor = null;
  while (Date.now() < end) {
    try {
      state = await scroll.state();
      anchor = await scroll.anchor();
      const key = JSON.stringify({ state, anchor });
      if (key !== last) {
        last = key;
        since = Date.now();
      } else if (Date.now() - since >= quietMs) {
        return { state, anchor };
      }
    } catch {
      /* the list may be between renders */
    }
    await sleep(50);
  }
  try {
    state = await scroll.state();
    anchor = await scroll.anchor();
  } catch {
    /* keep the last measurement */
  }
  return { state, anchor };
}

/** Waits for the scroll memory stored for this conversation to match. */
async function waitForStoredScroll(page, conversation, test, timeout = 5000) {
  const key = `cove:scroll:${conversation}`;
  return until(async () => {
    const saved = await page.evaluate((storageKey) => {
      for (const name of ['localStorage', 'sessionStorage']) {
        try {
          const raw = window[name].getItem(storageKey);
          if (raw) return JSON.parse(raw);
        } catch {
          /* storage can be blocked or hold junk */
        }
      }
      return null;
    }, key);
    return Boolean(saved && test(saved));
  }, timeout);
}

/** Waits for the late picture to finish loading before checking the scroll. */
async function waitForImageLoad(list, timeout = 5000) {
  const image = list.locator('img[data-late-layout]').last();
  await image.waitFor({ state: 'attached', timeout }).catch(() => undefined);
  await image
    .evaluate((node) => {
      if (node.complete && node.naturalWidth > 0) return;
      return new Promise((resolve) => {
        const done = () => {
          node.removeEventListener('load', done);
          node.removeEventListener('error', done);
          resolve();
        };
        node.addEventListener('load', done);
        node.addEventListener('error', done);
        setTimeout(done, 4000);
      });
    })
    .catch(() => undefined);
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

export {
  seedLongMessages,
  scrollSnapshot,
  SLOW_PICTURE,
  serveSlowPicture,
  addLatePicture,
  waitForScroll,
  waitForStableScroll,
  waitForStoredScroll,
  waitForImageLoad,
};
