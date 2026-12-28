import { BASE, PASSWORD, note, api, makeAccount } from '../harness.mjs';

export async function checkAppearance(ctx) {
  const { browser, owner, channelUrl } = ctx;
  const before = await api(owner.context, 'GET', '/api/bootstrap');
  const baseTheme = before.body?.appearance?.theme ?? 'midnight';

  // The App icon picker repaints the Cove mark and the browser tab icon, and
  // the choice is saved with the rest of the appearance.
  await owner.page.goto(`${BASE}/settings/appearance`, { waitUntil: 'domcontentloaded' });
  const oceanIcon = owner.page.locator('[data-icon-theme="ocean"]');
  const pickerShown = await oceanIcon
    .waitFor({ timeout: 20000 })
    .then(() => true)
    .catch(() => false);
  note(pickerShown, 'the App icon picker is shown in Appearance');
  if (pickerShown) {
    const iconPut = owner.page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/account/appearance') &&
        response.request().method() === 'PUT' &&
        response.ok(),
      { timeout: 10000 },
    );
    await oceanIcon.click();
    const iconSaved = await iconPut.catch(() => null);
    const iconPainted = await owner.page
      .waitForFunction(() => document.body.dataset.coveIcon === 'ocean', { timeout: 10000 })
      .then(() => true)
      .catch(() => false);
    const iconLook = await owner.page.evaluate(() => ({
      mid: getComputedStyle(document.documentElement).getPropertyValue('--cove-icon-mid').trim(),
      favicon: document.querySelector('link[rel="icon"][type="image/svg+xml"]')?.getAttribute('href') ?? '',
    }));
    const iconBoot = await api(owner.context, 'GET', '/api/bootstrap');
    note(
      Boolean(iconSaved?.ok()) &&
        iconPainted &&
        iconLook.mid === '#38d9ff' &&
        iconLook.favicon.includes('/icon-themes/ocean.svg') &&
        iconBoot.body?.appearance?.icon === 'ocean',
      'picking an app icon changes the mark and favicon and saves to the account',
      JSON.stringify({ look: iconLook, saved: iconBoot.body?.appearance?.icon }),
    );
    await owner.page.reload({ waitUntil: 'domcontentloaded' });
    const iconReloaded = await owner.page
      .waitForFunction(() => document.body.dataset.coveIcon === 'ocean', { timeout: 20000 })
      .then(() => true)
      .catch(() => false);
    const pressed = await owner.page
      .locator('[data-icon-theme="ocean"]')
      .getAttribute('aria-pressed')
      .catch(() => null);
    note(
      iconReloaded && pressed === 'true',
      'the picked app icon stays after a refresh',
      `${iconReloaded} ${pressed}`,
    );
    const autoPut = owner.page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/account/appearance') &&
        response.request().method() === 'PUT' &&
        response.ok(),
      { timeout: 10000 },
    );
    await owner.page.locator('[data-icon-theme="auto"]').click();
    await autoPut.catch(() => null);
    const autoPainted = await owner.page
      .waitForFunction((theme) => document.body.dataset.coveIcon === theme, baseTheme, {
        timeout: 10000,
      })
      .then(() => true)
      .catch(() => false);
    const autoBoot = await api(owner.context, 'GET', '/api/bootstrap');
    note(
      autoPainted && autoBoot.body?.appearance?.icon === null,
      'Match theme clears the icon pick and follows the theme again',
      JSON.stringify(autoBoot.body?.appearance),
    );
  }

  // The theme is saved to the account, so a second signed-in device paints it.
  const savedTheme = await api(owner.context, 'PUT', '/api/account/appearance', {
    appearance: { theme: 'aurora', icon: 'ocean', customUrl: '', dim: 42 },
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
      .waitForFunction(
        () => document.body.dataset.coveTheme === 'aurora' && document.body.dataset.coveIcon === 'ocean',
        { timeout: 20000 },
      )
      .then(() => true)
      .catch(() => false);
    const dimApplied = await devicePage
      .evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--cove-bg-dim').trim())
      .catch(() => '');
    note(
      themeApplied && dimApplied === '0.42',
      'the second device shows the saved theme, icon and dim level',
      `${themeApplied} ${dimApplied}`,
    );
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
          icon: stored.icon,
          customUrl: stored.customUrl,
          dim: stored.dim,
          bgDim: getComputedStyle(document.documentElement).getPropertyValue('--cove-bg-dim').trim(),
          iconAttr: document.body.dataset.coveIcon,
        };
      })
      .catch(() => null);
    note(
      resetLook &&
        reset?.theme === 'midnight' &&
        reset?.icon === null &&
        reset?.customUrl === '' &&
        reset?.dim === 38 &&
        reset?.bgDim === '0.38' &&
        reset?.iconAttr === 'midnight',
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
