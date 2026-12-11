// Lists the buttons on the signed-in screen so the screenshot script can find them.
import { chromium } from 'playwright-core';

const TOKEN = process.argv[2];
const browser = await chromium.launch({
  executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  headless: true,
});
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
await context.addCookies([
  { name: 'cove_session', value: TOKEN, domain: 'covevoice.com', path: '/', httpOnly: true, secure: true, sameSite: 'Lax' },
]);
const page = await context.newPage();
await page.goto('https://covevoice.com/', { waitUntil: 'networkidle' });
await page.waitForTimeout(1500);

const info = await page.evaluate(() =>
  Array.from(document.querySelectorAll('button, a')).map((node, index) => ({
    index,
    tag: node.tagName.toLowerCase(),
    label: node.getAttribute('aria-label') ?? '',
    title: node.getAttribute('title') ?? '',
    text: (node.textContent ?? '').trim().slice(0, 40),
    cls: (node.className ?? '').toString().slice(0, 40),
  })),
);
console.log(JSON.stringify(info, null, 0));
await browser.close();
