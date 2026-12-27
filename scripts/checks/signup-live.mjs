// Live browser sign-up check for the hosted instance.
//
// Cloudflare Turnstile does not pass in headless Chromium, so this check opens
// a visible browser window. It needs a real email address that can receive the
// Brevo code email. A plus alias on Gmail makes the message easy to find:
//
//   COVE_SIGNUP_EMAIL=tomkurt245+signupcheck@gmail.com npm run check:signup-live
//
// The script fills the sign-up form, then waits for the 6-digit email code.
// Type the code at the prompt, or set COVE_SIGNUP_CODE_FILE to a file path and
// write the code there from another process. After verification it creates a
// server in the UI, sends a message, checks that the message shows, then
// deletes the owned servers and the account through the API with the same
// signed-in session. No test files or credentials are written to disk.
//
// Environment:
//   COVE_SIGNUP_EMAIL      required
//   COVE_LIVE_BASE         default https://covevoice.com
//   COVE_SIGNUP_USERNAME   default covechk<6 hex chars>
//   COVE_SIGNUP_PASSWORD   default generated
//   COVE_SIGNUP_CODE_FILE  optional file to poll for the code
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import readline from 'node:readline/promises';
import { chromium } from 'playwright';

const base = String(process.env.COVE_LIVE_BASE || 'https://covevoice.com').replace(/\/+$/, '');
const email = String(process.env.COVE_SIGNUP_EMAIL || '').trim();
if (!email) {
  console.error('Set COVE_SIGNUP_EMAIL to a real address (a plus alias is best).');
  process.exit(2);
}
const stamp = randomBytes(3).toString('hex');
const username = String(process.env.COVE_SIGNUP_USERNAME || `covechk${stamp}`).trim().slice(0, 20);
const password = String(process.env.COVE_SIGNUP_PASSWORD || `Cove-${stamp}-Test!23`);
const displayName = 'Signup Check';
const codeFile = String(process.env.COVE_SIGNUP_CODE_FILE || '').trim();
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clean = (value, max = 240) => String(value).replace(/\s+/g, ' ').trim().slice(0, max);

async function readCode() {
  if (codeFile) {
    console.log(`Waiting for the 6-digit code in ${codeFile} ...`);
    for (let i = 0; i < 600; i += 1) {
      try {
        const code = fs.readFileSync(codeFile, 'utf8').replace(/\D/g, '').slice(0, 6);
        if (code.length === 6) return code;
      } catch {
        /* the file is not written yet */
      }
      await wait(1000);
    }
    return null;
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question('Enter the 6-digit code from the Cove email: ')).trim();
  } finally {
    rl.close();
  }
}

let browser;
let context;
let registered = false;
let verified = false;

try {
  browser = await chromium.launch({
    headless: false,
    args: ['--disable-blink-features=AutomationControlled'],
  });
  context = await browser.newContext({ viewport: { width: 1320, height: 920 } });
  const page = await context.newPage();
  await page.goto(`${base}/app?mode=register`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.getByRole('heading', { name: 'Create an account' }).waitFor({ timeout: 30_000 });
  await page.locator('input[autocomplete="username"]').fill(username);
  await page.getByLabel('Display name').fill(displayName);
  await page.locator('input[type="email"]').fill(email);
  await page.locator('input[autocomplete="new-password"]').fill(password);
  const submit = page.locator('form button[type="submit"]');
  let ready = false;
  for (let i = 0; i < 120; i += 1) {
    if (await submit.isEnabled()) {
      ready = true;
      break;
    }
    await wait(1000);
  }
  if (!ready) {
    throw new Error('The bot check did not finish in 120 s. Use a normal visible browser window and try again.');
  }
  await submit.click();
  try {
    await page.getByRole('heading', { name: 'Check your email' }).waitFor({ timeout: 30_000 });
  } catch {
    throw new Error(`Registration did not reach the email step: ${clean(await page.locator('body').innerText(), 300)}`);
  }
  registered = true;
  console.log(`ok   registered ${username} (${email}); check the inbox for "Your Cove code"`);

  const code = await readCode();
  if (!/^\d{6}$/.test(code || '')) throw new Error('No valid 6-digit email code was entered.');
  await page.locator('input[autocomplete="one-time-code"]').fill(code);
  await page.getByRole('button', { name: 'Verify and continue' }).click();
  let signedIn = false;
  for (let i = 0; i < 60; i += 1) {
    if (await page.locator('textarea').count()) {
      signedIn = true;
      break;
    }
    await wait(500);
  }
  if (!signedIn) {
    throw new Error(`Email verification did not open the app: ${clean(await page.locator('body').innerText(), 300)}`);
  }
  verified = true;
  await wait(2000);
  console.log('ok   email code verified and the app is signed in');

  const api = async (method, path, data) => {
    const res = await context.request.fetch(`${base}${path}`, {
      method,
      data,
      headers: { origin: base },
    });
    return { status: res.status(), text: await res.text().catch(() => '') };
  };

  const serverName = `Signup ${stamp}`;
  let serverVia = 'ui';
  try {
    await page.locator('[aria-label="Create a server"]').first().click({ timeout: 5000 });
    await page.locator('input[placeholder="Night Shift"]').fill(serverName, { timeout: 5000 });
    await page.getByRole('button', { name: 'Create server', exact: true }).click();
    await page.getByText(serverName).first().waitFor({ timeout: 15_000 });
  } catch {
    serverVia = 'api';
    const made = await api('POST', '/api/guilds', { name: serverName });
    if (made.status !== 201) throw new Error(`Could not create a server (${made.status}).`);
  }
  await wait(1200);

  const marker = `Live sign-up check ${stamp}`;
  let messageVia = 'ui';
  try {
    const box = page.locator('textarea[placeholder^="Message"]').first();
    await box.fill(marker, { timeout: 8000 });
    await box.press('Enter');
    await page.getByText(marker).first().waitFor({ timeout: 15_000 });
  } catch {
    messageVia = 'api';
    const boot = await api('GET', '/api/bootstrap?messages=0');
    const data = JSON.parse(boot.text);
    const guild = data.guilds.find((item) => item.name === serverName) || data.guilds[0];
    const channel = guild?.channels?.find((item) => item.type === 'text');
    if (!channel) throw new Error('Could not find a text channel for the test message.');
    const sent = await api('POST', `/api/channels/${channel.id}/messages`, { content: marker });
    if (sent.status !== 201 && sent.status !== 200) {
      throw new Error(`Could not send the test message (${sent.status}).`);
    }
    await page.goto(`${base}/g/${guild.id}/${channel.id}`, { waitUntil: 'domcontentloaded' });
    await page.getByText(marker).first().waitFor({ timeout: 15_000 }).catch(() => {});
  }
  if ((await page.getByText(marker).count()) === 0) {
    throw new Error('The test message was not visible in the channel.');
  }
  console.log(`ok   server created via ${serverVia}; message sent via ${messageVia} and visible`);
  console.log(`ok   production sign-up path passed for ${username}`);
} catch (error) {
  console.error(`FAIL ${clean(error?.message || error, 500)}`);
  process.exitCode = 1;
} finally {
  if (registered && !verified) {
    console.error(`The unverified account ${username} (${email}) may remain; it cannot sign in without the code.`);
  }
  if (verified && context) {
    try {
      const api = async (method, path, data) => {
        const res = await context.request.fetch(`${base}${path}`, {
          method,
          data,
          headers: { origin: base },
        });
        return { status: res.status(), text: await res.text().catch(() => '') };
      };
      const boot = await api('GET', '/api/bootstrap?messages=0');
      if (boot.status !== 200) {
        throw new Error(`could not read the account (${boot.status})`);
      }
      const data = JSON.parse(boot.text);
      let cleanupOk = true;
      for (const guild of (data.guilds || []).filter((item) => item.role === 'owner')) {
        const removed = await api('DELETE', `/api/guilds/${guild.id}`);
        if (removed.status !== 200 && removed.status !== 204) {
          cleanupOk = false;
          console.error(`cleanup: could not delete server ${guild.name} (${removed.status})`);
        }
      }
      const deleted = await api('DELETE', '/api/account', { password, confirm: 'DELETE' });
      if (deleted.status !== 200) {
        cleanupOk = false;
        console.error(`cleanup: could not delete account ${username} (${deleted.status})`);
      }
      if (cleanupOk) {
        console.log(`ok   deleted the test servers and account ${username}`);
      } else {
        process.exitCode = 1;
        console.error(`Cleanup incomplete. Delete the test account ${username} (${email}) in Account settings.`);
      }
    } catch (error) {
      process.exitCode = 1;
      console.error(
        `Cleanup failed: ${clean(error?.message || error, 200)}. Delete ${username} (${email}) in Account settings.`,
      );
    }
  }
  if (browser) await browser.close().catch(() => {});
}
