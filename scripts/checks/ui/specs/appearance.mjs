import { BASE, PASSWORD, note, api, makeAccount } from '../harness.mjs';

export async function checkAppearance(ctx) {
  const { browser, owner, channelUrl } = ctx;
  // The theme is saved to the account, so a second signed-in device paints it.
  const savedTheme = await api(owner.context, 'PUT', '/api/account/appearance', {
    appearance: { theme: 'aurora', customUrl: '', dim: 42 },
  });
  note(savedTheme.status === 200, 'a theme is saved to the account', String(savedTheme.status));
  const deviceContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const deviceLogin = await api(deviceContext, 'POST', '/api/auth/login', {
      username: owner.username,
      password: PASSWORD,
    });
    note(deviceLogin.status === 200, 'a second device signs in', String(deviceLogin.status));
    const devicePage = await deviceContext.newPage();
    await devicePage.goto(channelUrl, { waitUntil: 'domcontentloaded' });
    const themeApplied = await devicePage
      .waitForFunction(() => document.body.dataset.coveTheme === 'aurora', { timeout: 20000 })
      .then(() => true)
      .catch(() => false);
    const dimApplied = await devicePage
      .evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--cove-bg-dim').trim())
      .catch(() => '');
    note(themeApplied && dimApplied === '0.42', 'the second device shows the saved theme and dim level', `${themeApplied} ${dimApplied}`);
  } finally {
    await deviceContext.close().catch(() => undefined);
  }

  // A shared browser must not keep one account's theme or background when the
  // next account signs in.
  const ownerWithBackground = await api(owner.context, 'PUT', '/api/account/appearance', {
    appearance: { theme: 'aurora', customUrl: 'https://example.com/shared-bg.jpg', dim: 42 },
  });
  note(ownerWithBackground.status === 200, 'the first account saves a background for the switch check');
  const switchAccount = await makeAccount(browser, 'ui_switch');
  ctx.switcher = switchAccount;
  const switchBoot = await api(switchAccount.context, 'GET', '/api/bootstrap');
  note(switchBoot.body?.appearance === null, 'the second account has no saved appearance yet');
  const sharedContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const firstLogin = await api(sharedContext, 'POST', '/api/auth/login', {
      username: owner.username,
      password: PASSWORD,
    });
    note(firstLogin.status === 200, 'a shared browser signs in as the first account');
    const sharedPage = await sharedContext.newPage();
    await sharedPage.goto(channelUrl, { waitUntil: 'domcontentloaded' });
    const firstLook = await sharedPage
      .waitForFunction(
        () => document.body.dataset.coveTheme === 'aurora' && document.body.dataset.coveBg === 'custom',
        { timeout: 20000 },
      )
      .then(() => true)
      .catch(() => false);
    note(firstLook, 'the first account paints its theme and background on the shared browser');
    const firstLogout = await api(sharedContext, 'POST', '/api/auth/logout');
    note(firstLogout.status === 200, 'the shared browser signs the first account out');
    const secondLogin = await api(sharedContext, 'POST', '/api/auth/login', {
      username: switchAccount.username,
      password: PASSWORD,
    });
    note(secondLogin.status === 200, 'the same browser signs in as the second account');
    await sharedPage.goto(`${BASE}/app`, { waitUntil: 'domcontentloaded' });
    const resetLook = await sharedPage
      .waitForFunction(
        () => document.body.dataset.coveTheme === 'midnight' && !document.body.dataset.coveBg,
        { timeout: 20000 },
      )
      .then(() => true)
      .catch(() => false);
    const reset = await sharedPage
      .evaluate(() => {
        const raw = localStorage.getItem('cove-appearance-v1');
        const stored = raw ? JSON.parse(raw) : {};
        return {
          theme: stored.theme,
          customUrl: stored.customUrl,
          dim: stored.dim,
          bgDim: getComputedStyle(document.documentElement).getPropertyValue('--cove-bg-dim').trim(),
        };
      })
      .catch(() => null);
    note(
      resetLook &&
        reset?.theme === 'midnight' &&
        reset?.customUrl === '' &&
        reset?.dim === 38 &&
        reset?.bgDim === '0.38',
      'the second account starts with the default look, not the first account look',
      JSON.stringify(reset),
    );
    const backLogout = await api(sharedContext, 'POST', '/api/auth/logout');
    note(backLogout.status === 200, 'the shared browser signs the second account out');
    const backLogin = await api(sharedContext, 'POST', '/api/auth/login', {
      username: owner.username,
      password: PASSWORD,
    });
    note(backLogin.status === 200, 'the shared browser signs the first account back in');
    await sharedPage.goto(channelUrl, { waitUntil: 'domcontentloaded' });
    const backLook = await sharedPage
      .waitForFunction(
        () => document.body.dataset.coveTheme === 'aurora' && document.body.dataset.coveBg === 'custom',
        { timeout: 20000 },
      )
      .then(() => true)
      .catch(() => false);
    note(backLook, 'switching back brings the first account look back');
  } finally {
    await sharedContext.close().catch(() => undefined);
    const restored = await api(owner.context, 'PUT', '/api/account/appearance', {
      appearance: { theme: 'aurora', customUrl: '', dim: 42 },
    });
    note(restored.status === 200, 'the first account appearance is restored after the switch check');
  }
}
