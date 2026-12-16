import { BASE, STAMP, note, skip, visible, until, api } from '../harness.mjs';

export async function checkOperatorInbox(ctx) {
  const { browser, owner, member } = ctx;
  if (!ctx.operator?.username || !ctx.operator?.password) {
    skip('operator inbox checks', 'no operator credentials in this environment');
    return;
  }

  const external = Boolean(process.env.UI_BASE || process.env.CALL_BASE);
  const tag = `admin-${STAMP}`;
  const reportNote = `Report note ${tag}`;
  const contactMessage = `Operator contact ${tag}`;
  const privateNote = `Private operator note ${tag}`;

  if (!external) {
    const createdReport = await api(owner.context, 'POST', '/api/reports', {
      userId: member.user.id,
      reason: 'spam',
      note: reportNote,
    });
    note(
      createdReport.status === 201 || createdReport.status === 200,
      'a report is ready for the operator inbox',
      String(createdReport.status),
    );
    const createdContact = await api(owner.context, 'POST', '/api/contact', {
      topic: 'other',
      message: contactMessage,
    });
    note(
      createdContact.status === 200,
      'a private contact message is ready for the operator inbox',
      String(createdContact.status),
    );
  } else {
    skip('operator report and contact writes', 'read-only mode on an existing server');
  }

  const ownerReports = await api(owner.context, 'GET', '/api/reports');
  const ownerContact = await api(owner.context, 'GET', '/api/contact');
  const ownerDirectory = await api(owner.context, 'GET', '/api/admin/directory');
  const ownerNumbers = await api(owner.context, 'GET', '/api/admin/metrics?days=1');
  note(
    ownerReports.status === 403 &&
      ownerContact.status === 403 &&
      ownerDirectory.status === 403 &&
      ownerNumbers.status === 403,
    'operator-only endpoints refuse a normal account',
    `${ownerReports.status}/${ownerContact.status}/${ownerDirectory.status}/${ownerNumbers.status}`,
  );

  const operatorContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await operatorContext.newPage();
  try {
    const login = await api(operatorContext, 'POST', '/api/auth/login', {
      username: ctx.operator.username,
      password: ctx.operator.password,
    });
    if (login.status !== 200) {
      skip('operator inbox checks', 'the operator sign-in failed');
      return;
    }
    if (login.body?.twoFactor || login.body?.challenge) {
      skip('operator inbox checks', 'the operator account needs two-factor sign-in');
      return;
    }
    note(true, 'the operator signs in for the inbox');

    await page.goto(`${BASE}/admin`, { waitUntil: 'domcontentloaded' });
    note(
      await visible(page.getByRole('heading', { name: 'Operator inbox', exact: true }), 20000),
      'the operator inbox opens',
    );
    note(
      await until(async () => (await page.title()) === 'Operator inbox — Cove', 5000),
      'the operator inbox sets its title',
      await page.title(),
    );
    const csvLink = page.getByRole('link', { name: /Download the people list/ }).first();
    note(
      (await csvLink.getAttribute('href')) === '/api/admin/users.csv',
      'the operator inbox offers the people list CSV',
    );
    note(
      (await page.getByRole('button', { name: /^Reports/ }).count()) > 0 &&
        (await page.getByRole('button', { name: /^Contact/ }).count()) > 0 &&
        (await page.getByRole('button', { name: 'Public servers', exact: true }).count()) > 0 &&
        (await page.getByRole('button', { name: 'First week', exact: true }).count()) > 0,
      'the operator inbox shows all four tabs',
    );

    if (!external) {
      const reportRow = page.locator('li', { hasText: reportNote }).first();
      const reportShown = await visible(reportRow, 12000);
      note(reportShown, 'the report shows in the Reports tab');
      if (reportShown) {
        const reportText = await reportRow.innerText().catch(() => '');
        note(
          reportText.includes(owner.displayName) &&
            reportText.includes(member.displayName) &&
            reportText.includes(reportNote),
          'the report row shows the reporter, target and note',
        );
        const handled = page.waitForResponse(
          (response) =>
            response.url().includes('/api/reports/') &&
            response.request().method() === 'PATCH' &&
            response.ok(),
          { timeout: 10000 },
        );
        await reportRow.getByRole('button', { name: 'Mark handled' }).click();
        note(
          await handled.then((response) => response.ok()).catch(() => false),
          'the operator can mark a report handled',
        );
        note(
          await visible(reportRow.getByRole('button', { name: 'Mark as new' }), 5000),
          'the handled report changes its button',
        );
        await reportRow.getByLabel('Private operator note').fill(privateNote);
        const noteSaved = page.waitForResponse(
          (response) =>
            response.url().includes('/api/reports/') &&
            response.request().method() === 'PATCH' &&
            response.ok(),
          { timeout: 10000 },
        );
        await reportRow.getByRole('button', { name: 'Save note' }).click();
        note(
          await noteSaved.then((response) => response.ok()).catch(() => false),
          'the operator can save a private note',
        );
        note(
          await visible(page.getByText('Private note saved.', { exact: true }).first(), 5000),
          'the inbox confirms the saved private note',
        );
      }

      await page.getByRole('button', { name: /^Contact/ }).click();
      const contactRow = page.locator('li', { hasText: contactMessage }).first();
      const contactShown = await visible(contactRow, 10000);
      note(contactShown, 'the private message shows in the Contact tab');
      if (contactShown) {
        const contactText = await contactRow.innerText().catch(() => '');
        note(
          contactText.includes(owner.displayName) && contactText.includes(contactMessage),
          'the contact row shows the sender and message',
        );
        const contactHandled = page.waitForResponse(
          (response) =>
            response.url().includes('/api/contact/') &&
            response.request().method() === 'PATCH' &&
            response.ok(),
          { timeout: 10000 },
        );
        await contactRow.getByRole('button', { name: 'Mark handled' }).click();
        note(
          await contactHandled.then((response) => response.ok()).catch(() => false),
          'the operator can mark a private message handled',
        );
        note(
          await visible(contactRow.getByRole('button', { name: 'Mark as new' }), 5000),
          'the handled private message changes its button',
        );
      }
    }

    await page.getByRole('button', { name: 'Public servers', exact: true }).click();
    note(
      await visible(
        page
          .getByText(/Any server on the public list can be removed here/)
          .first(),
        5000,
      ),
      'the Public servers tab shows its directory text',
    );
    const directoryLoaded = await until(
      async () => (await page.getByText('Loading…').count()) === 0,
      8000,
    );
    const hasRemove = (await page.getByRole('button', { name: /Remove from list|Allow to list again/ }).count()) > 0;
    const emptyDirectory =
      (await page.getByText('No server is on the public list, and none is blocked.', { exact: true }).count()) >
      0;
    note(
      directoryLoaded && (hasRemove || emptyDirectory),
      'the Public servers tab shows the directory state',
    );

    await page.getByRole('button', { name: 'First week', exact: true }).click();
    note(
      await visible(page.getByText(/Counters only: no name, address or message/).first(), 10000),
      'the First week tab shows its counters text',
    );
    const numbersLoaded = await until(
      async () =>
        (await page.getByText('Loading…').count()) === 0 &&
        (await page.locator('table').count()) > 0,
      10000,
    );
    const tableText = numbersLoaded ? await page.locator('table').first().innerText().catch(() => '') : '';
    note(
      numbersLoaded && /day \(utc\)/i.test(tableText),
      'the first-week numbers table loads with its day column',
    );

    await owner.page.goto(`${BASE}/admin`, { waitUntil: 'domcontentloaded' });
    note(
      await visible(owner.page.getByRole('heading', { name: 'Operator inbox', exact: true }), 15000),
      'the admin page loads for a normal account',
    );
    note(
      await visible(owner.page.getByText(/Not yours to read/i).first(), 10000),
      'the admin page refuses a normal account',
    );
    const ownerText = await owner.page.locator('body').innerText().catch(() => '');
    note(
      !ownerText.includes(reportNote) &&
        !ownerText.includes(contactMessage) &&
        !ownerText.includes(privateNote),
      'a normal account cannot see operator data',
    );
  } finally {
    await operatorContext.close().catch(() => undefined);
    if (ctx.channelUrl) {
      await owner.page.goto(ctx.channelUrl, { waitUntil: 'domcontentloaded' }).catch(() => undefined);
    }
  }
}
