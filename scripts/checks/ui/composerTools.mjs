// Helpers for the composer specs.
import { hidden, visible } from './harness.mjs';

const GIF_URL = 'https://media.giphy.com/media/uiTestGif/giphy.gif';
const GIF_PREVIEW =
  'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%22120%22 height=%2264%22%3E%3Crect width=%22120%22 height=%2264%22 fill=%22%235865f2%22/%3E%3C/svg%3E';

async function mockGifPicker(page, messagePattern, recipient) {
  await page.route('**/api/gifs/trending', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        results: [{ id: 'ui-gif', title: 'Party Parrot', url: GIF_URL, preview: GIF_PREVIEW }],
      }),
    }),
  );
  await page.route(messagePattern, async (route) => {
    const request = route.request();
    if (request.method() !== 'POST') return route.continue();
    let body = {};
    try {
      body = request.postDataJSON() ?? {};
    } catch {
      body = {};
    }
    if (!body?.gif) return route.continue();
    await route.fulfill({
      status: 201,
      contentType: 'application/json',
      body: JSON.stringify({
        message: {
          id: body.id,
          ...recipient,
          content: '',
          createdAt: Date.now(),
          editedAt: null,
          reactions: {},
          mediaUrl: body.gif,
          mediaType: 'image',
          mediaName: null,
          mediaSize: null,
          pending: false,
        },
      }),
    });
  });
}

async function pickGif(page) {
  await page.getByRole('button', { name: 'Search for a GIF' }).first().click();
  const input = page.getByPlaceholder('Search GIFs');
  const opened = await visible(input, 5000);
  if (!opened) return { opened: false, shown: false, body: null, closed: false };
  const result = page.getByRole('button', { name: 'Party Parrot' });
  const shown = await visible(result, 5000);
  if (!shown) return { opened, shown: false, body: null, closed: false };
  const responsePromise = page
    .waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        (response.request().postData() ?? '').includes('"gif"') &&
        response.ok(),
      { timeout: 8000 },
    )
    .catch(() => null);
  await result.click();
  const response = await responsePromise;
  let body = null;
  try {
    body = response?.request().postDataJSON() ?? null;
  } catch {
    body = null;
  }
  const closed = await hidden(input, 5000);
  return { opened, shown, body, closed };
}

async function uploadAttachment(page, filePath, name) {
  const responsePromise = page
    .waitForResponse(
      (response) =>
        response.url().includes('/api/media?kind=file') &&
        response.request().method() === 'POST',
      { timeout: 10000 },
    )
    .catch(() => null);
  await page.locator('input[type="file"]').first().setInputFiles(filePath);
  const response = await responsePromise;
  const uploaded = Boolean(response?.ok());
  const chip = uploaded && (await visible(page.getByText(name, { exact: true }), 10000));
  return { uploaded, chip };
}

export { GIF_URL, mockGifPicker, pickGif, uploadAttachment };
