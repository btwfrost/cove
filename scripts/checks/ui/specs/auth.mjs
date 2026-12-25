import { BASE, STAMP, note, skip, visible, api, trackAccount } from '../harness.mjs';
import { codeFor } from '../../../../server/totp.mjs';

const AUTH_PASSWORD = 'Cove-auth-test-2026';

async function waitSignedIn(page) {
  return visible(page.getByTitle(/status and settings/).first(), 20000);
}

async function signOutThroughMenu(page) {
  await page.goto(`${BASE}/app`, { waitUntil: 'domcontentloaded' });
  const trigger = page.getByTitle(/status and settings/).first();
  if (!(await visible(trigger, 15000))) return false;
  await trigger.click();
  const signOutButton = page.getByRole('button', { name: 'Sign out', exact: true }).first();
  if (!(await visible(signOutButton, 5000))) return false;
  const logoutResponse = page
    .waitForResponse(
      (response) =>
        response.url().endsWith('/api/auth/logout') &&
        response.request().method() === 'POST',
      { timeout: 10000 },
    )
    .catch(() => null);
  await signOutButton.click();
  await logoutResponse;
  return visible(page.getByRole('heading', { name: 'Welcome back!' }), 15000);
}

async function startPasswordLogin(page, username, password) {
  await page.goto(`${BASE}/app`, { waitUntil: 'domcontentloaded' });
  const formShown = await visible(page.getByRole('heading', { name: 'Welcome back!' }), 15000);
  if (!formShown) return { formShown: false, response: null, body: null };
  await page.getByLabel('Username or email').fill(username);
  await page.getByLabel('Password').fill(password);
  const loginResponsePromise = page
    .waitForResponse(
      (response) =>
        response.url().endsWith('/api/auth/login') && response.request().method() === 'POST',
      { timeout: 10000 },
    )
    .catch(() => null);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const response = await loginResponsePromise;
  let body = null;
  try {
    body = await response?.json();
  } catch {
    body = null;
  }
  return { formShown: true, response, body };
}

export async function checkAuthFlows(ctx) {
  const { browser } = ctx;
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const username = `ui_auth_${STAMP}`;
  const email = `${username}@example.test`;
  const displayName = 'UI Auth';
  const account = {
    context,
    page,
    username,
    password: AUTH_PASSWORD,
    email,
    displayName,
    user: null,
  };
  trackAccount(ctx, account);

  await page.goto(`${BASE}/app`, { waitUntil: 'domcontentloaded' });
  const loginHeading = await visible(page.getByRole('heading', { name: 'Welcome back!' }), 15000);
  note(loginHeading, 'the signed-out app shows the sign-in form');
  if (!loginHeading) {
    skip('sign-up checks', 'the sign-in form did not open');
    return;
  }

  await page.getByRole('button', { name: 'Register', exact: true }).click();
  const registerHeading = await visible(
    page.getByRole('heading', { name: 'Create an account' }),
    10000,
  );
  note(registerHeading, 'the register form opens');
  if (!registerHeading) {
    skip('sign-up checks', 'the register form did not open');
    return;
  }
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Display name').fill(displayName);
  const emailField = page.getByLabel('Email');
  if ((await emailField.count()) > 0) await emailField.first().fill(email);
  await page.getByLabel('Password').fill(AUTH_PASSWORD);
  const registerResponsePromise = page
    .waitForResponse(
      (response) =>
        response.url().endsWith('/api/auth/register') && response.request().method() === 'POST',
      { timeout: 10000 },
    )
    .catch(() => null);
  await page.getByRole('button', { name: 'Create my account' }).click();
  const registerResponse = await registerResponsePromise;
  let registerBody = null;
  try {
    registerBody = await registerResponse?.json();
  } catch {
    registerBody = null;
  }
  note(
    registerResponse?.status() === 201,
    'sign-up creates an account from the browser',
    registerResponse ? String(registerResponse.status()) : 'no response',
  );
  if (!registerResponse?.ok()) {
    skip('email verification and sign-in checks', 'sign-up did not succeed');
    return;
  }

  if (registerBody?.verify) {
    const verifyHeading = await visible(
      page.getByRole('heading', { name: 'Check your email' }),
      10000,
    );
    note(verifyHeading, 'sign-up asks for the email code');
    const debugCode = registerBody.debugCode;
    const codeReady = typeof debugCode === 'string' && /^\d{6}$/.test(debugCode);
    note(codeReady, 'the sign-up email code is available in test mode', codeReady ? '6 digits' : 'missing');
    if (verifyHeading && codeReady) {
      await page.getByLabel('Email code').fill(debugCode);
      const verifyResponsePromise = page
        .waitForResponse(
          (response) =>
            response.url().endsWith('/api/auth/verify-email') &&
            response.request().method() === 'POST',
          { timeout: 10000 },
        )
        .catch(() => null);
      await page.getByRole('button', { name: 'Verify and continue' }).click();
      const verifyResponse = await verifyResponsePromise;
      note(
        verifyResponse?.status() === 200,
        'the email code verifies the new account',
        verifyResponse ? String(verifyResponse.status()) : 'no response',
      );
    } else {
      skip('email verification', 'the verification form or test code was not ready');
    }
  }

  const signedUp = await waitSignedIn(page);
  note(signedUp, 'the new account opens the app after sign-up');
  if (!signedUp) {
    skip('login, logout and two-factor checks', 'the new account did not reach the app');
    return;
  }
  const me = await api(context, 'GET', '/api/me');
  account.user = me.body?.user ?? null;

  const loggedOut = await signOutThroughMenu(page);
  note(loggedOut, 'the account signs out from the browser menu');
  if (!loggedOut) {
    skip('password sign-in checks', 'the browser did not return to the sign-in form');
    return;
  }

  const login = await startPasswordLogin(page, username, AUTH_PASSWORD);
  if (!login.formShown) {
    skip('password sign-in checks', 'the sign-in form did not open');
    return;
  }
  note(
    login.response?.status() === 200 && !login.body?.twoFactor,
    'password sign-in works from the browser',
    login.response ? String(login.response.status()) : 'no response',
  );
  const loggedIn = await waitSignedIn(page);
  note(loggedIn, 'the app opens after password sign-in');
  if (!loggedIn) {
    skip('two-factor checks', 'password sign-in did not reach the app');
    return;
  }

  await page.goto(`${BASE}/settings/privacy`, { waitUntil: 'domcontentloaded' });
  const panelShown = await visible(page.getByText('Two-factor authentication').first(), 15000);
  note(panelShown, 'account privacy settings show two-factor controls');
  if (!panelShown) {
    skip('two-factor checks', 'the two-factor panel was not shown');
    return;
  }
  const setupButton = page.getByRole('button', { name: 'Set up', exact: true }).first();
  note(await visible(setupButton, 10000), 'two-factor setup can start');
  await setupButton.click();
  await page.getByLabel('Your password').fill(AUTH_PASSWORD);
  const setupResponsePromise = page
    .waitForResponse(
      (response) =>
        response.url().endsWith('/api/2fa/setup') && response.request().method() === 'POST',
      { timeout: 10000 },
    )
    .catch(() => null);
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  const setupResponse = await setupResponsePromise;
  let setupBody = null;
  try {
    setupBody = await setupResponse?.json();
  } catch {
    setupBody = null;
  }
  note(
    setupResponse?.status() === 200 && typeof setupBody?.secret === 'string',
    'two-factor setup returns a secret',
    setupResponse ? String(setupResponse.status()) : 'no response',
  );
  if (typeof setupBody?.secret !== 'string') {
    skip('two-factor enable and sign-in checks', 'the two-factor secret was not returned');
    return;
  }
  account.totpSecret = setupBody.secret;
  const secretShown = await visible(page.getByText(setupBody.secret, { exact: true }), 10000);
  note(secretShown, 'two-factor setup shows the secret');
  const recoveryCode = Array.isArray(setupBody.recoveryCodes)
    ? setupBody.recoveryCodes[0]
    : null;
  const recoveryShown =
    typeof recoveryCode === 'string' &&
    setupBody.recoveryCodes.length === 8 &&
    (await visible(page.getByText(recoveryCode, { exact: true }), 10000));
  note(recoveryShown, 'two-factor setup shows recovery codes');

  const totpAt = Date.now();
  account.totpRecoveryCodes = Array.isArray(setupBody.recoveryCodes)
    ? setupBody.recoveryCodes.slice(1)
    : [];
  await page.getByLabel('3. Type the 6-digit code from the app').fill(codeFor(setupBody.secret, totpAt));
  const enableResponsePromise = page
    .waitForResponse(
      (response) =>
        response.url().endsWith('/api/2fa/enable') && response.request().method() === 'POST',
      { timeout: 10000 },
    )
    .catch(() => null);
  await page.getByRole('button', { name: 'Turn on two-factor' }).click();
  const enableResponse = await enableResponsePromise;
  const enabledShown = await visible(
    page.getByText('On. Your sign-in asks for a 6-digit code from your app.', { exact: true }),
    10000,
  );
  note(
    enableResponse?.status() === 200 && enabledShown,
    'two-factor turns on in settings',
    enableResponse ? String(enableResponse.status()) : 'no response',
  );
  const meEnabled = await api(context, 'GET', '/api/me');
  note(
    meEnabled.body?.user?.twoFactorEnabled === true,
    'the server reports two-factor on',
  );

  const outAgain = await signOutThroughMenu(page);
  note(outAgain, 'the account with two-factor signs out from the menu');
  if (!outAgain) {
    skip('two-factor sign-in checks', 'the browser did not return to the sign-in form');
    return;
  }
  const twoLogin = await startPasswordLogin(page, username, AUTH_PASSWORD);
  if (!twoLogin.formShown) {
    skip('two-factor sign-in checks', 'the sign-in form did not open');
    return;
  }
  const challengeShown = await visible(
    page.getByRole('heading', { name: 'Two-factor sign in' }),
    10000,
  );
  note(
    twoLogin.body?.twoFactor === true && challengeShown,
    'password sign-in asks for the two-factor code',
  );
  if (!challengeShown) {
    skip('two-factor code sign-in', 'the two-factor challenge did not open');
    return;
  }
  await page.getByLabel('Authentication code').fill(codeFor(setupBody.secret, totpAt + 30_000));
  const twoResponsePromise = page
    .waitForResponse(
      (response) =>
        response.url().endsWith('/api/auth/2fa') && response.request().method() === 'POST',
      { timeout: 10000 },
    )
    .catch(() => null);
  await page.getByRole('button', { name: 'Log In' }).click();
  const twoResponse = await twoResponsePromise;
  const signedInTwo = await waitSignedIn(page);
  note(
    twoResponse?.status() === 200 && signedInTwo,
    'the two-factor code signs in and opens the app',
    twoResponse ? String(twoResponse.status()) : 'no response',
  );
  if (!signedInTwo) {
    skip('turning two-factor off', 'two-factor sign-in did not reach the app');
    return;
  }

  await page.goto(`${BASE}/settings/privacy`, { waitUntil: 'domcontentloaded' });
  const offPanel = await visible(page.getByText('Two-factor authentication').first(), 15000);
  if (offPanel) {
    const offButton = page.getByRole('button', { name: 'Turn off', exact: true }).first();
    const offShown = await visible(offButton, 10000);
    note(offShown, 'two-factor can be turned off from settings');
    if (offShown) {
      await offButton.click();
      await page.getByLabel('Your password').fill(AUTH_PASSWORD);
      await page
        .getByLabel('6-digit code or recovery code')
        .fill(account.totpRecoveryCodes[0] ?? codeFor(setupBody.secret));
      const disableResponsePromise = page
        .waitForResponse(
          (response) =>
            response.url().endsWith('/api/2fa/disable') && response.request().method() === 'POST',
          { timeout: 10000 },
        )
        .catch(() => null);
      await page.getByRole('button', { name: 'Turn off', exact: true }).last().click();
      const disableResponse = await disableResponsePromise;
      const offShownUi = await visible(
        page.getByText('Add a second step at sign-in with any authenticator app.', { exact: true }),
        10000,
      );
      note(
        disableResponse?.status() === 200 && offShownUi,
        'two-factor turns off again',
        disableResponse ? String(disableResponse.status()) : 'no response',
      );
    } else {
      skip('turning two-factor off', 'the turn-off button was not shown');
    }
  } else {
    skip('turning two-factor off', 'the two-factor panel was not shown');
  }
}
