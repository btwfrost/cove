// Shared helpers for the UI specs.
//
// One UI run shares this state on ctx:
// browser, owner, member, third, switcher, attachmentFile, extraAccounts,
// guild, channel, newsChannel, roleId, channelUrl, channelMarker,
// group, groupName, groupRenamedName, groupGreeting.
//
// The runner can point BASE at its own test server before specs run. Imported
// BASE bindings are live, so every spec uses the current address.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export let BASE = String(
  process.env.UI_BASE || process.env.CALL_BASE || 'http://127.0.0.1:8787',
).replace(/\/$/, '');
const STAMP = Date.now().toString(36);
const PASSWORD = 'Cove-ui-test-2026';

let failures = 0;
let skipped = 0;
let passed = 0;

function note(ok, label, detail = '') {
  if (!ok) failures += 1;
  else passed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
}

function skip(label, reason = '') {
  skipped += 1;
  console.log(`skip ${label}${reason ? ` — ${reason}` : ''}`);
}

function recordFailure(label, error) {
  failures += 1;
  const message =
    error instanceof Error ? error.message || String(error) : error ? String(error) : '';
  console.log(`FAIL ${label}${message ? ` — ${message}` : ''}`);
}

function setBase(value) {
  BASE = String(value ?? '').replace(/\/$/, '');
}

function getStats() {
  return { failures, skipped, passed };
}

async function visible(locator, timeout = 10000) {
  return locator
    .first()
    .waitFor({ state: 'visible', timeout })
    .then(() => true)
    .catch(() => false);
}

async function hidden(locator, timeout = 5000) {
  return locator
    .first()
    .waitFor({ state: 'hidden', timeout })
    .then(() => true)
    .catch(() => false);
}

async function untilValue(locator, test, timeout = 5000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await locator.inputValue().catch(() => null);
    if (value !== null && test(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return null;
}

/** Polls a real condition until it is true or the timeout ends. */
async function until(check, timeout = 5000, interval = 50) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try {
      if (await check()) return true;
    } catch {
      /* the page may be between renders; try again */
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  try {
    return Boolean(await check());
  } catch {
    return false;
  }
}

async function waitForAttribute(locator, name, value, timeout = 5000) {
  return until(
    async () => (await locator.first().getAttribute(name).catch(() => null)) === value,
    timeout,
  );
}

/** Waits for finite animations inside a locator to finish, then returns its box. */
async function settledBox(locator) {
  const target = locator.first();
  await target
    .evaluate((node) =>
      Promise.all(
        node
          .getAnimations({ subtree: true })
          .filter((animation) => {
            const endTime = animation.effect?.getComputedTiming?.().endTime;
            return typeof endTime === 'number' && Number.isFinite(endTime);
          })
          .map((animation) => animation.finished.catch(() => undefined)),
      ),
    )
    .catch(() => undefined);
  return target.boundingBox();
}

/** Waits for the draft save request with this scope and content to finish. */
function waitForDraftSave(page, scope, content, timeout = 10000) {
  return page.waitForResponse(
    (response) => {
      if (response.url().endsWith('/api/drafts') && response.request().method() === 'PUT') {
        try {
          const body = JSON.parse(response.request().postData() ?? '{}');
          return body.scope === scope && body.content === content;
        } catch {
          return false;
        }
      }
      return false;
    },
    { timeout },
  );
}

/** Reports where keyboard focus is inside an open dialog. */
async function dialogFocusState(dialog) {
  return dialog.evaluate((root) => {
    const items = [
      ...root.querySelectorAll(
        'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])',
      ),
    ].filter(
      (node) =>
        node.getAttribute('aria-hidden') !== 'true' &&
        !node.hasAttribute('hidden') &&
        (node.offsetWidth > 0 || node.offsetHeight > 0 || node.getClientRects().length > 0),
    );
    const active = document.activeElement;
    const label = active
      ? `${active.tagName.toLowerCase()}:${active.getAttribute('aria-label') || active.textContent.trim().slice(0, 24)}`
      : 'none';
    return {
      inside: Boolean(active && root.contains(active)),
      index: items.indexOf(active),
      total: items.length,
      label,
    };
  });
}

async function api(context, method, pathname, data) {
  const write = method !== 'GET' && method !== 'HEAD';
  const response = await context.request.fetch(`${BASE}${pathname}`, {
    method,
    data,
    ...(write ? { headers: { origin: BASE } } : {}),
    failOnStatusCode: false,
  });
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { status: response.status(), body };
}

async function makeAccount(browser, name, options = {}) {
  const viewport = options.viewport ?? { width: 1440, height: 900 };
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  const username = options.username ?? `${name}_${STAMP}`;
  const displayNames = {
    ui_owner: 'UI Owner',
    ui_member: 'UI Member',
    ui_third: 'UI Third',
    ui_reset: 'UI Reset',
    ui_auth: 'UI Auth',
  };
  const displayName = options.displayName ?? displayNames[name] ?? 'UI User';
  const password = options.password ?? PASSWORD;
  const email = options.email ?? `${username}@example.test`;
  const registered = await api(context, 'POST', '/api/auth/register', {
    username,
    displayName,
    password,
    email,
  });
  if (registered.status !== 201) {
    await context.close().catch(() => undefined);
    throw new Error(`register ${username}: ${registered.status} ${JSON.stringify(registered.body)}`);
  }
  if (registered.body?.verify) {
    if (!registered.body.debugCode) throw new Error('mail is on; turn it off for this test');
    const verified = await api(context, 'POST', '/api/auth/verify-email', {
      username,
      code: registered.body.debugCode,
    });
    if (verified.status !== 200) throw new Error(`verify ${username}: ${verified.status}`);
  }
  const me = await api(context, 'GET', '/api/me');
  if (me.status !== 200 || !me.body?.user?.id) throw new Error(`me ${username}: ${me.status}`);
  return {
    context,
    page,
    username,
    password,
    email,
    user: me.body.user,
    displayName: me.body.user.displayName,
  };
}

async function cleanup(account) {
  if (!account) return;
  const passwords = [
    ...new Set([account.password ?? PASSWORD, ...(account.extraPasswords ?? [])].filter(Boolean)),
  ];
  let password = passwords[0] ?? PASSWORD;
  try {
    let boot = await api(account.context, 'GET', '/api/bootstrap');
    if (boot.status !== 200 && account.username) {
      // A reset or a sign-out can remove this context's cookie. Sign in again
      // with the current password, and answer a two-factor challenge if the
      // account still has one. A reset check also lists its new password, so
      // cleanup still finds the account if the browser response was lost.
      for (const candidate of passwords) {
        const login = await api(account.context, 'POST', '/api/auth/login', {
          username: account.username,
          password: candidate,
        });
        let loginOk = login.status === 200;
        if (login.body?.challenge && account.totpSecret) {
          const { codeFor } = await import('../../../server/totp.mjs');
          const codes = [codeFor(account.totpSecret), ...(account.totpRecoveryCodes ?? [])];
          for (const code of codes) {
            const two = await api(account.context, 'POST', '/api/auth/2fa', {
              challenge: login.body.challenge,
              code,
            });
            if (two.status === 200) {
              loginOk = true;
              break;
            }
          }
        }
        if (loginOk) {
          password = candidate;
          boot = await api(account.context, 'GET', '/api/bootstrap');
          break;
        }
      }
    }
    for (const guild of boot.body?.guilds ?? []) {
      await api(account.context, 'DELETE', `/api/guilds/${guild.id}`);
    }
    await api(account.context, 'DELETE', '/api/account', {
      password,
      confirm: 'DELETE',
    });
  } catch {
    /* the database may already be gone */
  }
  await account.context.close().catch(() => undefined);
}

function trackAccount(ctx, account) {
  if (!ctx.extraAccounts) ctx.extraAccounts = [];
  ctx.extraAccounts.push(account);
  return account;
}

async function captureFailure(ctx, specId, error) {
  const dir = path.join(os.tmpdir(), 'cove-ui-failures');
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    return [];
  }
  const stamp = `${STAMP}-${specId}-${Date.now().toString(36)}`;
  const files = [];
  const seen = new Set();
  for (const context of ctx.browser?.contexts() ?? []) {
    for (const page of context.pages()) {
      if (seen.has(page) || page.isClosed()) continue;
      seen.add(page);
      const file = path.join(dir, `${stamp}-${seen.size}.png`);
      try {
        await page.screenshot({ path: file, fullPage: false, timeout: 5000 });
        files.push(file);
      } catch {
        /* the page may be closing or blocked */
      }
    }
  }
  const logFile = path.join(dir, `${stamp}.txt`);
  try {
    const urls = [...seen]
      .map((page) => {
        try {
          return page.url();
        } catch {
          return '(closed)';
        }
      })
      .join('\n');
    fs.writeFileSync(
      logFile,
      `${specId}\n${error instanceof Error ? error.stack ?? error.message : String(error)}\n\nPages:\n${urls}\n`,
    );
    files.push(logFile);
  } catch {
    /* the temp folder may not be writable */
  }
  return files;
}

export {
  STAMP,
  PASSWORD,
  note,
  skip,
  recordFailure,
  setBase,
  getStats,
  visible,
  hidden,
  untilValue,
  until,
  waitForAttribute,
  settledBox,
  waitForDraftSave,
  dialogFocusState,
  api,
  makeAccount,
  cleanup,
  trackAccount,
  captureFailure,
};
