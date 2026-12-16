// Screenshots the main Cove screens with the local Chrome.
// Usage: node scripts/visual-shots.mjs <sessionToken> <outDir>
import { chromium } from 'playwright-core';

const TOKEN = process.argv[2];
const OUT = process.argv[3] ?? 'docs';
const BASE = (process.env.COVE_LIVE_BASE || 'https://covevoice.com').replace(/\/+$/, '');
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const problems = [];

async function open(withSession) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  if (withSession) {
    await context.addCookies([
      { name: 'cove_session', value: TOKEN, url: BASE, httpOnly: true, sameSite: 'Lax' },
    ]);
  }
  const page = await context.newPage();
  page.on('console', (msg) => {
    if (msg.type() === 'error') console.log('console:', msg.text().slice(0, 110));
  });
  await page.goto(BASE + '/', { waitUntil: 'networkidle', timeout: 60_000 });
  await page.waitForTimeout(1600);
  return { page, context };
}

const domClick = (page, selector) =>
  page.evaluate((sel) => {
    const node = document.querySelector(sel);
    if (!node) return false;
    node.click();
    return true;
  }, selector);

/* 1. signed out */
{
  const { page, context } = await open(false);
  await page.screenshot({ path: `${OUT}/shot-auth.png` });
  const links = await page.locator('a[href="/terms"], a[href="/rules"], a[href="/privacy"]').count();
  if (links < 3) problems.push(`legal links on sign-in: ${links}`);
  for (const [path, name] of [['/rules', 'rules'], ['/terms', 'terms'], ['/privacy', 'privacy']]) {
    await page.goto(BASE + path, { waitUntil: 'networkidle' });
    await page.screenshot({ path: `${OUT}/shot-${name}.png`, fullPage: true });
    console.log(name, 'title:', await page.title());
  }
  await context.close();
}

/* 2. signed in */
{
  const { page, context } = await open(true);

  // A server with messages, for the chat view.
  const guildClicked = await domClick(page, '.rail [aria-label="Tide Pool"], [aria-label="Tide Pool"]');
  if (guildClicked) {
    await page.waitForTimeout(1200);
  } else {
    problems.push('Tide Pool server button not found');
  }
  await page.screenshot({ path: `${OUT}/shot-chat.png` });

  const dmClicked = await domClick(page, '[title="Direct messages"]');
  if (!dmClicked) problems.push('no Direct messages button in the rail');
  await page.waitForTimeout(1300);
  await page.screenshot({ path: `${OUT}/shot-dms.png` });

  const friendsClicked = await page.evaluate(() => {
    const node = [...document.querySelectorAll('button')].find(
      (one) => (one.textContent ?? '').trim() === 'Friends',
    );
    if (!node) return false;
    node.click();
    return true;
  });
  if (!friendsClicked) problems.push('no Friends button');
  await page.waitForTimeout(1100);
  await page.screenshot({ path: `${OUT}/shot-friends.png` });

  const addFriend = await page.evaluate(() => {
    const node = [...document.querySelectorAll('button')].find((one) =>
      /add friend/i.test(one.textContent ?? ''),
    );
    if (!node) return false;
    node.click();
    return true;
  });
  if (addFriend) {
    await page.waitForTimeout(800);
    await page.screenshot({ path: `${OUT}/shot-add-friend.png` });
  } else {
    problems.push('no Add friend tab');
  }

  const threadClicked = await page.evaluate(() => {
    const node = [...document.querySelectorAll('button')].find((one) =>
      (one.textContent ?? '').includes('Ben Reef'),
    );
    if (!node) return false;
    node.click();
    return true;
  });
  if (!threadClicked) problems.push('no DM thread entry');
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${OUT}/shot-dm-thread.png` });

  const line = page.getByText('hey, can you hear me on voice tonight?').first();
  if (await line.count()) {
    await line.hover();
    await page.waitForTimeout(500);
    const report = await page.evaluate(() => {
      const node = [...document.querySelectorAll('button[title="Report"]')].find(
        (one) => one.offsetParent !== null,
      );
      if (!node) return null;
      node.click();
      return true;
    });
    if (report) {
      await page.waitForTimeout(900);
      await page.screenshot({ path: `${OUT}/shot-report.png` });
      if (!(await page.getByText('Send report').count())) problems.push('report dialog did not open');
    } else {
      problems.push('no Report button on a message');
    }
  } else {
    problems.push('seed DM message not found');
  }
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);

  const settingsClicked = await domClick(page, '[title="Account settings"]');
  if (!settingsClicked) problems.push('no Account settings button');
  await page.waitForTimeout(1100);
  await page.screenshot({ path: `${OUT}/shot-settings.png`, fullPage: true });
  if (!(await page.getByText('Two-factor', { exact: false }).count())) problems.push('2FA panel missing');
  await page.locator('text=Community rules').first().scrollIntoViewIfNeeded().catch(() => undefined);
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}/shot-settings-bottom.png` });

  await context.close();
}

await browser.close();
console.log(problems.length ? `problems: ${problems.join(' | ')}` : 'all screens captured');
