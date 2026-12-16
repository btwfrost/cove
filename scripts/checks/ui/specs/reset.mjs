import { BASE, PASSWORD, note, skip, visible, api, makeAccount, trackAccount } from '../harness.mjs';

export async function checkResetPage(ctx) {
  const { owner, browser } = ctx;
  // The reset page keeps its own address and title even while signed in.
  await owner.page.goto(`${BASE}/reset`, { waitUntil: 'domcontentloaded' });
  const resetHeading = owner.page.getByRole('heading', { name: 'Forgot your password?' });
  const resetShown = await visible(resetHeading, 10000);
  await owner.page.waitForTimeout(500);
  note(resetShown, 'the reset page opens while signed in');
  note(
    new URL(owner.page.url()).pathname === '/reset',
    'the reset page keeps its address',
    new URL(owner.page.url()).pathname,
  );
  note(
    (await owner.page.title()) === 'Reset password — Cove',
    'the reset page keeps its title',
    await owner.page.title(),
  );
  await owner.page.reload({ waitUntil: 'domcontentloaded' });
  const resetAfterReload = await visible(resetHeading, 10000);
  note(
    resetAfterReload && new URL(owner.page.url()).pathname === '/reset',
    'a reload stays on the reset page',
    new URL(owner.page.url()).pathname,
  );
  const guestReset = await browser.newContext();
  try {
    const guestResetPage = await guestReset.newPage();
    await guestResetPage.goto(`${BASE}/reset`, { waitUntil: 'domcontentloaded' });
    const guestResetShown = await visible(
      guestResetPage.getByRole('heading', { name: 'Forgot your password?' }),
      10000,
    );
    note(guestResetShown, 'the reset page opens while signed out');
    note(
      new URL(guestResetPage.url()).pathname === '/reset',
      'the signed-out reset page keeps its address',
      new URL(guestResetPage.url()).pathname,
    );
  } finally {
    await guestReset.close().catch(() => undefined);
  }

  // The full email reset: request a code, refuse a wrong one, save a new
  // password from the page, and sign in with it in the browser.
  const resetAccount = trackAccount(ctx, await makeAccount(browser, 'ui_reset'));
  const newPassword = 'Cove-reset-new-2026';
  // Cleanup tries both passwords, in case the server resets but the browser
  // response is lost before this check sees it.
  resetAccount.extraPasswords = [newPassword];
  const resetContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  try {
    const resetPage = await resetContext.newPage();
    await resetPage.goto(`${BASE}/reset`, { waitUntil: 'domcontentloaded' });
    const flowHeading = await visible(
      resetPage.getByRole('heading', { name: 'Forgot your password?' }),
      10000,
    );
    note(flowHeading, 'the reset flow starts on the reset page');
    if (!flowHeading) {
      skip('reset code and new password checks', 'the reset page did not open');
      return;
    }
    await resetPage.getByLabel('Username or email').fill(resetAccount.username);
    const forgotResponsePromise = resetPage
      .waitForResponse(
        (response) =>
          response.url().endsWith('/api/auth/forgot-password') &&
          response.request().method() === 'POST',
        { timeout: 10000 },
      )
      .catch(() => null);
    await resetPage.getByRole('button', { name: 'Send reset code' }).click();
    const forgotResponse = await forgotResponsePromise;
    let forgotBody = null;
    try {
      forgotBody = await forgotResponse?.json();
    } catch {
      forgotBody = null;
    }
    note(
      Boolean(forgotResponse?.ok()),
      'a reset code is requested from the browser',
      forgotResponse ? String(forgotResponse.status()) : 'no response',
    );
    const resetCode = forgotBody?.debugCode;
    const codeReady = typeof resetCode === 'string' && /^\d{6}$/.test(resetCode);
    note(codeReady, 'the test reset code is available', codeReady ? '6 digits' : 'missing');
    const formShown = await visible(resetPage.getByLabel('Reset code'), 10000);
    note(formShown, 'the reset form asks for the code and a new password');
    if (!formShown || !codeReady) {
      skip('wrong-code and new-password reset checks', 'the reset code form was not ready');
      return;
    }

    const wrongCode = resetCode === '000000' ? '111111' : '000000';
    await resetPage.getByLabel('Reset code').fill(wrongCode);
    await resetPage.getByLabel('New password').fill(newPassword);
    await resetPage.getByLabel('Type it again').fill(newPassword);
    const wrongResponsePromise = resetPage
      .waitForResponse(
        (response) =>
          response.url().endsWith('/api/auth/reset-password') &&
          response.request().method() === 'POST',
        { timeout: 10000 },
      )
      .catch(() => null);
    await resetPage.getByRole('button', { name: 'Change password' }).click();
    const wrongResponse = await wrongResponsePromise;
    const alertText = await resetPage
      .getByRole('alert')
      .first()
      .textContent({ timeout: 5000 })
      .catch(() => '');
    note(
      wrongResponse?.status() === 400 && /did not work/i.test(alertText ?? ''),
      'a wrong reset code is refused',
      `${wrongResponse?.status()} ${alertText}`,
    );

    await resetPage.getByLabel('Reset code').fill(resetCode);
    const goodResponsePromise = resetPage
      .waitForResponse(
        (response) =>
          response.url().endsWith('/api/auth/reset-password') &&
          response.request().method() === 'POST',
        { timeout: 10000 },
      )
      .catch(() => null);
    await resetPage.getByRole('button', { name: 'Change password' }).click();
    const goodResponse = await goodResponsePromise;
    const resetOk = Boolean(goodResponse?.ok());
    if (resetOk) resetAccount.password = newPassword;
    const changed = await visible(
      resetPage.getByRole('heading', { name: 'Password changed' }),
      10000,
    );
    note(resetOk && changed, 'the reset page saves the new password');
    const signedOutNotice = await resetPage
      .getByText(/Every old session was signed out/)
      .first()
      .isVisible()
      .catch(() => false);
    note(signedOutNotice, 'the reset page says old sessions were signed out');

    const oldPasswordContext = await browser.newContext();
    try {
      const oldLogin = await api(oldPasswordContext, 'POST', '/api/auth/login', {
        username: resetAccount.username,
        password: PASSWORD,
      });
      note(oldLogin.status === 401, 'the old password no longer signs in', String(oldLogin.status));
    } finally {
      await oldPasswordContext.close().catch(() => undefined);
    }

    await resetPage.goto(`${BASE}/app`, { waitUntil: 'domcontentloaded' });
    const loginFormShown = await visible(
      resetPage.getByRole('heading', { name: 'Welcome back!' }),
      10000,
    );
    note(loginFormShown, 'the sign-in form opens for the reset account');
    if (loginFormShown) {
      await resetPage.getByLabel('Username or email').fill(resetAccount.username);
      await resetPage.getByLabel('Password').fill(newPassword);
      const loginResponsePromise = resetPage
        .waitForResponse(
          (response) =>
            response.url().endsWith('/api/auth/login') &&
            response.request().method() === 'POST',
          { timeout: 10000 },
        )
        .catch(() => null);
      await resetPage.getByRole('button', { name: 'Sign in', exact: true }).click();
      const loginResponse = await loginResponsePromise;
      const signedIn = await visible(resetPage.getByTitle(/status and settings/).first(), 20000);
      note(
        Boolean(loginResponse?.ok()) && signedIn,
        'the reset account signs in with the new password',
        loginResponse ? String(loginResponse.status()) : 'no response',
      );
    } else {
      skip('signing in with the new password', 'the sign-in form did not open');
    }
  } finally {
    await resetContext.close().catch(() => undefined);
  }
}
