import { BASE, note, visible, until } from '../harness.mjs';

async function openPage(page, path, timeout = 20000) {
  await page.goto(`${BASE}${path}`, { waitUntil: 'domcontentloaded' });
  await page
    .getByRole('heading', { level: 1 })
    .first()
    .waitFor({ timeout })
    .catch(() => null);
}

async function hasTitle(page, expected) {
  return until(async () => (await page.title()) === expected, 5000);
}

async function checkStructure(page, path, prefix = '') {
  const info = await page.evaluate(() => {
    const headings = [...document.querySelectorAll('h1,h2,h3,h4,h5,h6')]
      .filter((element) => {
        if (element.closest('[hidden]')) return false;
        const style = getComputedStyle(element);
        return (
          style.display !== 'none' &&
          style.visibility !== 'hidden' &&
          element.getClientRects().length > 0
        );
      })
      .map((element) => ({
        level: Number(element.tagName.slice(1)),
        text: (element.textContent || '').trim(),
      }));
    const skip = document.querySelector('a.skip-link, a.public-skip-link');
    const main = document.querySelector('main#main');
    return {
      headings,
      skipText: skip?.textContent?.trim() || '',
      skipHref: skip?.getAttribute('href') || '',
      hasMain: Boolean(main),
    };
  });
  const h1Count = info.headings.filter((heading) => heading.level === 1).length;
  let ordered = info.headings.length > 0 && info.headings[0].level === 1;
  for (let index = 1; index < info.headings.length; index += 1) {
    if (info.headings[index].level > info.headings[index - 1].level + 1) ordered = false;
  }
  note(
    h1Count === 1 && ordered,
    `${prefix}${path} has one h1 and ordered headings`,
    info.headings.map((heading) => heading.level).join(','),
  );
  note(
    info.skipText === 'Skip to content' && info.skipHref === '#main' && info.hasMain,
    `${prefix}${path} has a skip link and main target`,
  );
}

export async function checkPublicPages(ctx) {
  const { browser, owner } = ctx;
  const guest = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await guest.newPage();
  try {
    await openPage(page, '/plans');
    note(
      await visible(
        page.getByRole('heading', { name: 'More room, when your group grows.', exact: true }),
        15000,
      ),
      'the plans page shows its heading',
    );
    note(await hasTitle(page, 'Cove plans'), 'the plans page sets its title', await page.title());
    note(
      (await page.getByRole('heading', { name: /^Cove (Free|Plus|Pro)$/ }).count()) === 3,
      'the plans page lists the free, plus and pro plans',
    );
    for (const href of ['/plans', '/donate', '/support']) {
      note(
        (await page.locator(`nav[aria-label="Cove pages"] a[href="${href}"]`).count()) === 1,
        `the plans page links to ${href}`,
      );
    }
    const planCta = page.getByRole('link', { name: /Create a free account/ }).first();
    note(
      (await planCta.getAttribute('href')) === '/app?mode=register',
      'the plans page points sign-up at the register form',
    );

    await openPage(page, '/pricing');
    note(
      await visible(
        page.getByRole('heading', { name: 'More room, when your group grows.', exact: true }),
        10000,
      ),
      'the pricing address shows the plans page',
    );

    await openPage(page, '/support');
    note(
      await visible(page.getByRole('heading', { name: 'How can we help?', exact: true }), 15000),
      'the support page shows its heading',
    );
    note(await hasTitle(page, 'Support — Cove'), 'the support page sets its title', await page.title());
    for (const href of ['/faq', '/plans', '/import', '/download', '/contact', '/status', '/donate']) {
      note(
        (await page.locator(`a[href="${href}"]`).count()) > 0,
        `the support page links to ${href}`,
      );
    }

    await openPage(page, '/donate');
    note(
      await visible(
        page.getByRole('heading', { name: 'Give once. Keep Cove small.', exact: true }),
        15000,
      ),
      'the donate page shows its heading',
    );
    note(await hasTitle(page, 'Donate to Cove'), 'the donate page sets its title', await page.title());
    note(
      await visible(page.getByRole('heading', { name: 'Pick an amount', exact: true }), 5000),
      'the donate page shows the amount section',
    );
    note(
      (await page.getByRole('button', { name: /^\$\d+$/ }).count()) >= 4,
      'the donate page shows the gift amount buttons',
    );
    for (const href of ['/faq', '/contact', '/plans', '/support']) {
      note(
        (await page.locator(`a[href="${href}"]`).count()) > 0,
        `the donate page links to ${href}`,
      );
    }
    await openPage(page, '/donate?donation=thanks');
    note(
      await visible(
        page.getByRole('status').filter({ hasText: 'Thank you. Your gift helps keep Cove online.' }).first(),
        5000,
      ),
      'the donate return page shows the thank-you notice',
    );

    // The donate buttons call the API, show an error, then follow Stripe.
    let donateMode = 'error';
    let donateBody = null;
    await page.route('**/api/billing/donate', async (route) => {
      donateBody = route.request().postDataJSON();
      if (donateMode === 'error') {
        await route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Could not start the donation.' }),
        });
      } else {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ url: 'https://checkout.stripe.com/c/pay/cs_test' }),
        });
      }
    });
    await page.route('https://checkout.stripe.com/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: '<!doctype html><html><head><title>Stripe test</title></head><body><h1>Stripe test</h1></body></html>',
      }),
    );
    try {
      await openPage(page, '/donate');
      await page.getByRole('button', { name: '$3', exact: true }).click();
      note(
        (await visible(
          page.locator('#donate-notice').filter({ hasText: 'Could not start the donation.' }),
          5000,
        )) && donateBody?.amountCents === 300,
        'the donate button sends the chosen amount and shows an error',
      );
      note(
        await until(
          () => page.getByRole('button', { name: '$3', exact: true }).isEnabled().catch(() => false),
          3000,
        ),
        'the donate buttons re-enable after an error',
      );
      donateMode = 'success';
      await page.getByRole('button', { name: '$5', exact: true }).click();
      const redirected = await until(
        () => page.url() === 'https://checkout.stripe.com/c/pay/cs_test',
        5000,
      );
      note(
        redirected && donateBody?.amountCents === 500,
        'the donate button redirects to Stripe with the chosen amount',
      );
    } finally {
      await page.unroute('**/api/billing/donate');
      await page.unroute('https://checkout.stripe.com/**');
    }

    let failedConfirmCalled = false;
    await page.route('**/api/billing/donation/confirm', async (route) => {
      failedConfirmCalled = true;
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Could not confirm the donation yet.' }),
      });
    });
    try {
      await openPage(page, '/donate?donation=thanks&session_id=cs_fail');
      const tried = await until(() => failedConfirmCalled, 5000);
      await page.waitForTimeout(150);
      note(
        tried && page.url().includes('session_id=cs_fail'),
        'a failed donation confirm keeps the session token in the URL',
      );
    } finally {
      await page.unroute('**/api/billing/donation/confirm');
    }

    let confirmBody = null;
    await page.route('**/api/billing/donation/confirm', async (route) => {
      confirmBody = route.request().postDataJSON();
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });
    try {
      await openPage(page, '/donate?donation=thanks&session_id=cs_test');
      const cleaned = await until(() => !page.url().includes('session_id'), 5000);
      note(
        cleaned && confirmBody?.sessionId === 'cs_test',
        'the donation return confirms and removes the session token from the URL',
      );
    } finally {
      await page.unroute('**/api/billing/donation/confirm');
    }

    await openPage(page, '/status');
    note(
      await visible(page.getByRole('heading', { name: 'Cove Status', exact: true }), 15000),
      'the status page shows its heading',
    );
    note(await hasTitle(page, 'Status — Cove'), 'the status page sets its title', await page.title());
    const statusCard = page.getByRole('status').first();
    const healthPattern =
      /All systems operational|Some systems need attention|A region needs attention|\d+ regions? not checked/;
    const statusReady = await until(async () => {
      const text = await statusCard.innerText().catch(() => '');
      return healthPattern.test(text);
    }, 15000);
    const statusText = (await statusCard.innerText().catch(() => '')).replace(/\s+/g, ' ');
    note(
      statusReady && healthPattern.test(statusText),
      'the status page shows live service health',
      statusText.slice(0, 140),
    );
    note(
      await visible(page.getByText('App and API', { exact: true }), 5000),
      'the status page lists the app and API row',
    );
    note(
      await visible(page.getByRole('heading', { name: 'Peer health', exact: true }), 5000),
      'the status page shows peer health',
    );
    note(
      await visible(page.getByText('Single machine', { exact: true }), 5000),
      'the status page shows the single-machine peer state',
    );
    note(
      (await page.locator('a[href="/app"]').count()) > 0,
      'the status page links to the app',
    );
    note(
      (await page.locator('a[href="/rules"], a[href="/terms"], a[href="/privacy"], a[href="/contact"]').count()) >= 4,
      'the status page links to the legal and contact pages',
    );

    // A failed refresh keeps the last snapshot, and a later refresh recovers.
    const clockGuest = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const clockPage = await clockGuest.newPage();
    try {
      let statusShouldFail = true;
      await clockPage.route('**/api/status', async (route) => {
        if (statusShouldFail) await route.abort();
        else await route.continue();
      });
      await clockPage.clock.install();
      await openPage(clockPage, '/status');
      const initialReady = await until(
        async () =>
          healthPattern.test(
            await clockPage.getByRole('status').first().innerText().catch(() => ''),
          ),
        10000,
      );
      note(initialReady, 'the clocked status page loads its first snapshot');
      const regionsBefore = await clockPage.locator('.p-region').count();
      await clockPage.clock.fastForward(60000);
      note(
        await visible(clockPage.getByText('Cannot reach the status API', { exact: true }), 5000),
        'a failed status refresh shows the unreachable warning',
      );
      const detailText = await clockPage.locator('#status-detail').innerText().catch(() => '');
      note(
        (await clockPage.locator('.p-region').count()) === regionsBefore &&
          regionsBefore > 0 &&
          detailText.includes('Version'),
        'a failed status refresh keeps the last snapshot on screen',
      );
      statusShouldFail = false;
      await clockPage.clock.fastForward(60000);
      note(
        await until(async () => {
          const text = await clockPage.getByRole('status').first().innerText().catch(() => '');
          return healthPattern.test(text) && !text.includes('Cannot reach');
        }, 10000),
        'the status page recovers on the next refresh',
      );
    } finally {
      await clockGuest.close().catch(() => undefined);
    }

    await openPage(page, '/contact');
    note(
      await visible(
        page.getByRole('heading', { name: 'Contact the operator', exact: true }),
        15000,
      ),
      'the contact page shows its heading',
    );
    note(
      await hasTitle(page, 'Contact the operator — Cove'),
      'the contact page sets its title',
      await page.title(),
    );
    note(
      (await page.locator('a[href^="mailto:"]').count()) > 0,
      'the contact page shows the operator email link',
    );
    note(
      (await page.getByRole('button', { name: /Privacy:|Rules:|Terms:|Security:|Something else/ }).count()) ===
        5,
      'the contact page shows all five topics',
    );
    note(
      await visible(
        page.getByPlaceholder('Say what happened, with dates and usernames if they matter.'),
        5000,
      ),
      'the contact page shows the message box',
    );
    note(
      await page.getByRole('button', { name: /Send privately/ }).first().isDisabled().catch(() => false),
      'the contact send button starts disabled',
    );
    for (const href of ['/rules', '/terms', '/privacy']) {
      note(
        (await page.locator(`a[href="${href}"]`).count()) > 0,
        `the contact page links to ${href}`,
      );
    }
    await page
      .getByPlaceholder('Say what happened, with dates and usernames if they matter.')
      .fill('This is a signed-out test message.');
    const guestSend = page.getByRole('button', { name: /Send privately/ }).first();
    note(
      await until(() => guestSend.isEnabled().catch(() => false), 3000),
      'the signed-out contact button enables when a message is typed',
    );
    await guestSend.click();
    note(
      await visible(
        page.getByRole('status').filter({ hasText: 'Sign in first, then send the message.' }).first(),
        5000,
      ),
      'the signed-out contact form asks for sign-in',
    );

    for (const [path, title] of [
      ['/terms', 'Terms of service'],
      ['/privacy', 'Privacy notice'],
      ['/rules', 'Community rules'],
    ]) {
      await openPage(page, path);
      const headingShown = await visible(
        page.getByRole('heading', { level: 1, name: title, exact: true }),
        15000,
      );
      const titleOk = await hasTitle(page, `${title} — Cove`);
      const sections = await page.getByRole('heading', { level: 2 }).count();
      const backLinks = await page.locator('a[href="/"]').count();
      note(
        headingShown && titleOk && sections > 0 && backLinks > 0,
        `the ${path} legal page shows its content and links`,
      );
    }

    for (const path of [
      '/plans',
      '/support',
      '/donate',
      '/status',
      '/contact',
      '/terms',
      '/rules',
      '/privacy',
    ]) {
      await openPage(page, path);
      await checkStructure(page, path);
    }
    await openPage(page, '/plans');
    await page.keyboard.press('Tab');
    const focus = await page.evaluate(() => {
      const element = document.activeElement;
      const rect = element?.getBoundingClientRect();
      return {
        className: typeof element?.className === 'string' ? element.className : '',
        text: (element?.textContent || '').trim(),
        top: rect?.top ?? -1,
      };
    });
    note(
      focus.className.includes('skip-link') && focus.text === 'Skip to content' && focus.top >= 0,
      'keyboard focus reaches the skip link first',
      JSON.stringify(focus),
    );
    await page.keyboard.press('Enter');
    note(
      await until(() => page.evaluate(() => document.activeElement?.id === 'main'), 3000),
      'the skip link moves focus to the main content',
    );

    const ownerPage = owner.page;
    try {
      await ownerPage.goto(`${BASE}/bots`, { waitUntil: 'domcontentloaded' });
      note(
        await visible(
          ownerPage.getByRole('heading', { name: 'Make a bot for your server', exact: true }),
          20000,
        ),
        'the bots page opens for the signed-in owner',
      );
      note(
        await visible(ownerPage.getByRole('heading', { name: 'New bot', exact: true }), 5000),
        'the bots page shows the new bot form',
      );
      note(
        (await ownerPage.getByPlaceholder('Cove Helper').count()) === 1 &&
          (await ownerPage.getByPlaceholder('cove_helper').count()) === 1,
        'the bot form has name and username fields',
      );
      note(
        await ownerPage.getByRole('button', { name: 'Create bot', exact: true }).isDisabled().catch(() => false),
        'the create bot button starts disabled',
      );
      note(
        (await ownerPage.getByLabel('Read messages').count()) === 1 &&
          (await ownerPage.getByLabel('Send messages').count()) === 1,
        'the bot form has read and write scope boxes',
      );
      const botsText = await ownerPage.locator('body').innerText().catch(() => '');
      note(
        botsText.includes(`@${owner.username}`),
        'the bots page names the signed-in account',
      );
      note(
        await visible(ownerPage.getByRole('heading', { name: 'Your bots', exact: true }), 5000),
        'the bots page shows the Your bots section',
      );
    } finally {
      if (ctx.channelUrl) {
        await ownerPage.goto(ctx.channelUrl, { waitUntil: 'domcontentloaded' }).catch(() => undefined);
      }
    }

    // Signed-in visitors get account actions, and the helpers still work with
    // a real session cookie.
    try {
      await ownerPage.goto(`${BASE}/plans`, { waitUntil: 'domcontentloaded' });
      note(
        await visible(
          ownerPage.getByRole('heading', {
            name: 'More room, when your group grows.',
            exact: true,
          }),
          15000,
        ),
        'the signed-in plans page shows its heading',
      );
      note(
        await visible(ownerPage.getByText('You are on Cove Free.', { exact: true }), 5000),
        'the signed-in plans page names the real current plan',
      );
      note(
        (await ownerPage.getByRole('link', { name: /Choose Cove Plus/ }).first().getAttribute('href')) ===
          '/settings/account',
        'the signed-in plans page offers the Plus upgrade in account settings',
      );
      const managePlan = ownerPage.getByRole('link', { name: /Manage your plan/ }).first();
      note(
        (await managePlan.getAttribute('href')) === '/settings/account',
        'the signed-in plans page points at account settings',
      );
      note(
        (await ownerPage.locator('a[href="/app?mode=register"]').count()) === 0,
        'the signed-in plans page hides the sign-up link',
      );
      await managePlan.click();
      note(
        (await until(() => ownerPage.url().endsWith('/settings/account'), 5000)) &&
          (await visible(
            ownerPage.getByRole('button', { name: /Choose Cove Plus/ }).first(),
            15000,
          )),
        'the signed-in manage plan link opens account settings',
      );
      for (const [path, heading] of [
        ['/pricing', 'More room, when your group grows.'],
        ['/support', 'How can we help?'],
        ['/donate', 'Give once. Keep Cove small.'],
        ['/status', 'Cove Status'],
        ['/contact', 'Contact the operator'],
        ['/terms', 'Terms of service'],
        ['/rules', 'Community rules'],
        ['/privacy', 'Privacy notice'],
      ]) {
        await ownerPage.goto(`${BASE}${path}`, { waitUntil: 'domcontentloaded' });
        note(
          await visible(ownerPage.getByRole('heading', { name: heading, exact: true }), 10000),
          `the signed-in ${path} page opens`,
        );
      }
      await ownerPage.goto(`${BASE}/contact`, { waitUntil: 'domcontentloaded' });
      const signedMessage = ownerPage.getByPlaceholder(
        'Say what happened, with dates and usernames if they matter.',
      );
      await signedMessage.fill('This is a signed-in test message for the operator.');
      const signedSend = ownerPage.getByRole('button', { name: /Send privately/ }).first();
      const sendEnabled = await until(() => signedSend.isEnabled().catch(() => false), 3000);
      note(sendEnabled, 'the signed-in contact button enables when a message is typed');
      if (sendEnabled) {
        await signedSend.click();
        note(
          await visible(
            ownerPage.getByRole('status').filter({ hasText: 'Message sent.' }).first(),
            10000,
          ),
          'the signed-in contact form sends a message',
        );
      }
      await ownerPage.goto(`${BASE}/support#donate`, { waitUntil: 'domcontentloaded' });
      note(
        await visible(
          ownerPage.getByRole('heading', { name: 'Give once. Keep Cove small.', exact: true }),
          10000,
        ),
        'the signed-in old support donation link opens the donate page',
      );
    } finally {
      if (ctx.channelUrl) {
        await ownerPage.goto(ctx.channelUrl, { waitUntil: 'domcontentloaded' }).catch(() => undefined);
      }
    }

    for (const [width, height, label] of [
      [390, 844, 'a phone width'],
      [320, 568, 'a narrow phone width'],
    ]) {
      await page.setViewportSize({ width, height });
      for (const path of [
        '/plans',
        '/support',
        '/donate',
        '/status',
        '/contact',
        '/terms',
        '/rules',
        '/privacy',
      ]) {
        await openPage(page, path);
        const fit = await page.evaluate(() => ({
          width: window.innerWidth,
          doc: document.documentElement.scrollWidth,
          body: document.body.scrollWidth,
        }));
        note(
          fit.doc <= fit.width + 1 && fit.body <= fit.width + 1,
          `${path} fits ${label}`,
          JSON.stringify(fit),
        );
      }
    }

    // The React fallback pages must keep the same accessibility. Load the app
    // shell at each public address so the app renders its fallback component.
    const shellHtml = await (await fetch(`${BASE}/app`)).text();
    const fallbackPaths = [
      '/plans',
      '/pricing',
      '/support',
      '/donate',
      '/status',
      '/contact',
      '/terms',
      '/rules',
      '/privacy',
    ];
    const fallbackGuest = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      serviceWorkers: 'block',
    });
    const fallbackPage = await fallbackGuest.newPage();
    try {
      await fallbackPage.route(
        (url) => fallbackPaths.includes(url.pathname),
        (route) =>
          route.fulfill({
            status: 200,
            contentType: 'text/html; charset=utf-8',
            body: shellHtml,
          }),
      );
      for (const path of fallbackPaths) {
        await openPage(fallbackPage, path);
        await checkStructure(fallbackPage, path, 'React fallback ');
      }
      await openPage(fallbackPage, '/plans');
      await fallbackPage.keyboard.press('Tab');
      const fallbackFocus = await fallbackPage.evaluate(() => {
        const element = document.activeElement;
        const rect = element?.getBoundingClientRect();
        const style = element ? getComputedStyle(element) : null;
        return {
          className: typeof element?.className === 'string' ? element.className : '',
          text: (element?.textContent || '').trim(),
          top: rect?.top ?? -1,
          outlineStyle: style?.outlineStyle ?? '',
          outlineWidth: style?.outlineWidth ?? '',
        };
      });
      note(
        fallbackFocus.className.includes('public-skip-link') &&
          fallbackFocus.text === 'Skip to content' &&
          fallbackFocus.top >= 0 &&
          fallbackFocus.outlineStyle !== 'none' &&
          fallbackFocus.outlineWidth !== '0px',
        'React fallback keyboard focus reaches the skip link with a visible ring',
        JSON.stringify(fallbackFocus),
      );
      await fallbackPage.keyboard.press('Enter');
      note(
        await until(() => fallbackPage.evaluate(() => document.activeElement?.id === 'main'), 3000),
        'the React fallback skip link moves focus to the main content',
      );

      await fallbackPage.setViewportSize({ width: 320, height: 568 });
      for (const path of fallbackPaths) {
        await openPage(fallbackPage, path);
        const fit = await fallbackPage.evaluate(() => ({
          width: window.innerWidth,
          doc: document.documentElement.scrollWidth,
          body: document.body.scrollWidth,
        }));
        note(
          fit.doc <= fit.width + 1 && fit.body <= fit.width + 1,
          `React fallback ${path} fits a narrow phone width`,
          JSON.stringify(fit),
        );
      }
    } finally {
      await fallbackGuest.close().catch(() => undefined);
    }
  } finally {
    await guest.close().catch(() => undefined);
  }
}
