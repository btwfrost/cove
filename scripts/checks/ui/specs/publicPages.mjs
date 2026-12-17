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
      (await page.locator('a[href="/app"]').count()) > 0,
      'the status page links to the app',
    );
    note(
      (await page.locator('a[href="/rules"], a[href="/terms"], a[href="/privacy"], a[href="/contact"]').count()) >= 4,
      'the status page links to the legal and contact pages',
    );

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
        await visible(ownerPage.getByText('Your plan belongs to your account.', { exact: true }), 5000),
        'the signed-in plans page shows account wording',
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
      for (const [path, heading] of [
        ['/pricing', 'More room, when your group grows.'],
        ['/support', 'How can we help?'],
        ['/donate', 'Give once. Keep Cove small.'],
        ['/status', 'Cove Status'],
        ['/contact', 'Contact the operator'],
        ['/terms', 'Terms of service'],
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

    await page.setViewportSize({ width: 390, height: 844 });
    for (const path of ['/plans', '/support', '/donate', '/status', '/contact', '/terms']) {
      await openPage(page, path);
      const fit = await page.evaluate(() => ({
        width: window.innerWidth,
        doc: document.documentElement.scrollWidth,
        body: document.body.scrollWidth,
      }));
      note(
        fit.doc <= fit.width + 1 && fit.body <= fit.width + 1,
        `${path} fits a phone width`,
        JSON.stringify(fit),
      );
    }
  } finally {
    await guest.close().catch(() => undefined);
  }
}
