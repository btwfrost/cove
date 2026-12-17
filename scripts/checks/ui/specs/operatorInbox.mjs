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
  const takedownText = `Takedown message ${tag}`;
  const serverName = `Takedown server ${tag}`;
  const scheduledText = `Scheduled while suspended ${tag}`;
  const dmText = `Direct message takedown ${tag}`;
  const botUsername = `sbot_${STAMP.slice(-8)}`;
  let reportedMessageId = null;
  let tempGuildId = null;
  let dmId = null;
  let dmMessageId = null;
  let memberNeedsRestore = false;
  let botToken = null;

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

    const posted = await api(member.context, 'POST', `/api/channels/${ctx.channel.id}/messages`, {
      content: takedownText,
    });
    reportedMessageId = posted.body?.message?.id ?? null;
    const reported = reportedMessageId
      ? await api(owner.context, 'POST', '/api/reports', {
          messageId: reportedMessageId,
          reason: 'spam',
          note: 'Message for takedown',
        })
      : { status: 0 };
    note(
      posted.status === 201 && reported.status === 201,
      'a reported message is ready for takedown',
      `${posted.status}/${reported.status}`,
    );

    const madeServer = await api(owner.context, 'POST', '/api/guilds', { name: serverName });
    tempGuildId = madeServer.body?.guild?.id ?? null;
    note(
      madeServer.status === 201 && Boolean(tempGuildId),
      'a server is ready for operator takedown',
      String(madeServer.status),
    );
    if (tempGuildId) {
      const listed = await api(owner.context, 'PATCH', `/api/guilds/${tempGuildId}/directory`, {
        listed: true,
        blurb: 'Operator directory check',
        tags: [],
      });
      note(
        listed.status === 200,
        'a server is listed for the directory safety check',
        String(listed.status),
      );
    }
    const openedDm = await api(owner.context, 'POST', '/api/dms', { userId: member.user.id });
    dmId = openedDm.body?.dm?.id ?? null;
    const dmPosted = dmId
      ? await api(owner.context, 'POST', `/api/dms/${dmId}/messages`, { content: dmText })
      : { status: 0, body: null };
    dmMessageId = dmPosted.body?.message?.id ?? null;
    note(
      openedDm.status === 201 && dmPosted.status === 201 && Boolean(dmMessageId),
      'a direct message is ready for operator deletion',
      `${openedDm.status}/${dmPosted.status}`,
    );

    const madeBot = await api(member.context, 'POST', '/api/bots', {
      name: `Safety helper ${STAMP}`,
      username: botUsername,
    });
    botToken = madeBot.body?.token ?? null;
    note(
      madeBot.status === 201 && Boolean(botToken),
      'a bot token is ready for the suspension check',
      String(madeBot.status),
    );
    if (botToken) {
      const botBefore = await member.context.request.get(`${BASE}/api/bot/me`, {
        headers: { Authorization: `Bearer ${botToken}` },
        failOnStatusCode: false,
      });
      note(botBefore.status() === 200, 'the bot token works before the suspension');
    }
  } else {
    skip('operator report and contact writes', 'read-only mode on an existing server');
    skip('operator safety writes', 'read-only mode on an existing server');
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
  const ownerUsers = await api(owner.context, 'GET', '/api/admin/users');
  const ownerServers = await api(owner.context, 'GET', '/api/admin/servers');
  const ownerAudit = await api(owner.context, 'GET', '/api/admin/audit');
  const ownerSuspend = await api(owner.context, 'POST', `/api/admin/users/${member.user.id}/suspend`, {
    reason: 'not allowed',
    durationHours: 24,
  });
  const ownerMessageDelete = await api(owner.context, 'POST', '/api/admin/messages/not-real/delete', {});
  const ownerServerDelete = await api(owner.context, 'POST', '/api/admin/servers/not-real/delete', {
    reason: 'not allowed',
  });
  note(
    ownerUsers.status === 403 &&
      ownerServers.status === 403 &&
      ownerAudit.status === 403 &&
      ownerSuspend.status === 403 &&
      ownerMessageDelete.status === 403 &&
      ownerServerDelete.status === 403,
    'operator safety endpoints refuse a normal account',
    `${ownerUsers.status}/${ownerServers.status}/${ownerAudit.status}/${ownerSuspend.status}/${ownerMessageDelete.status}/${ownerServerDelete.status}`,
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

    if (!external && dmId && dmMessageId) {
      const dmDeleted = await api(
        operatorContext,
        'POST',
        `/api/admin/dm-messages/${dmMessageId}/delete`,
        { reason: 'Operator check' },
      );
      note(
        dmDeleted.status === 200,
        'the operator can delete a reported direct message',
        String(dmDeleted.status),
      );
      const memberDm = await api(member.context, 'GET', `/api/dms/${dmId}/messages`);
      note(
        !(memberDm.body?.messages ?? []).some((entry) => entry.id === dmMessageId),
        'the deleted direct message is gone',
      );
    }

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
        (await page.getByRole('button', { name: 'People', exact: true }).count()) > 0 &&
        (await page.getByRole('button', { name: 'Audit log', exact: true }).count()) > 0 &&
        (await page.getByRole('button', { name: 'First week', exact: true }).count()) > 0,
      'the operator inbox shows all six tabs',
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

      const messageReportRow = page.locator('li', { hasText: takedownText }).first();
      const messageReportShown = await visible(messageReportRow, 12000);
      note(messageReportShown, 'the reported message shows in the Reports tab');
      if (messageReportShown) {
        page.once('dialog', (dialog) => void dialog.accept());
        const messageDeleted = page.waitForResponse(
          (response) =>
            response.url().includes('/api/admin/messages/') &&
            response.url().endsWith('/delete') &&
            response.request().method() === 'POST' &&
            response.ok(),
          { timeout: 10000 },
        );
        await messageReportRow.getByRole('button', { name: 'Delete message', exact: true }).click();
        note(
          await messageDeleted.then((response) => response.ok()).catch(() => false),
          'the operator can delete a reported message',
        );
        note(
          await visible(messageReportRow.getByText('Message removed', { exact: true }), 5000),
          'the report marks the message as removed',
        );
        const channelMessages = await api(
          owner.context,
          'GET',
          `/api/channels/${ctx.channel.id}/messages`,
        );
        note(
          !(channelMessages.body?.messages ?? []).some((entry) => entry.id === reportedMessageId),
          'the deleted message is gone from the channel',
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
        page.getByText(/Any server on the public list can be removed here/).first(),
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

    if (!external) {
      const listedRow = page.locator('li', { hasText: serverName }).first();
      const listedShown = await visible(listedRow, 8000);
      note(listedShown, 'the listed server shows in the Public servers tab');
      if (listedShown) {
        const removed = page.waitForResponse(
          (response) =>
            response.url().includes(`/api/admin/directory/${tempGuildId}/remove`) &&
            response.request().method() === 'POST' &&
            response.ok(),
          { timeout: 10000 },
        );
        await listedRow.getByRole('button', { name: 'Remove from list', exact: true }).click();
        note(
          await removed.then((response) => response.ok()).catch(() => false),
          'the operator can remove a server from the public list',
        );
        note(
          await visible(listedRow.getByText('Blocked', { exact: true }), 5000),
          'the removed server shows as blocked',
        );
        const relist = await api(owner.context, 'PATCH', `/api/guilds/${tempGuildId}/directory`, {
          listed: true,
          blurb: 'Blocked check',
          tags: [],
        });
        note(
          relist.status === 403,
          'a blocked server cannot list itself again',
          String(relist.status),
        );
        const restored = page.waitForResponse(
          (response) =>
            response.url().includes(`/api/admin/directory/${tempGuildId}/restore`) &&
            response.request().method() === 'POST' &&
            response.ok(),
          { timeout: 10000 },
        );
        await listedRow.getByRole('button', { name: 'Allow to list again', exact: true }).click();
        note(
          await restored.then((response) => response.ok()).catch(() => false),
          'the operator can allow a blocked server to list again',
        );
        note(
          await visible(
            page.getByText(`${serverName} can be listed again`, { exact: false }).first(),
            5000,
          ),
          'the inbox confirms the directory restore',
        );
      }
      await page.getByLabel('Find any server to take down').fill(serverName);
      const searchResults = page.waitForResponse(
        (response) =>
          response.url().includes('/api/admin/servers?') &&
          response.request().method() === 'GET' &&
          response.ok(),
        { timeout: 10000 },
      );
      await page.getByRole('button', { name: 'Search servers', exact: true }).click();
      note(
        await searchResults.then((response) => response.ok()).catch(() => false),
        'the operator can search all servers',
      );
      const serverResult = page
        .locator('li', { hasText: serverName })
        .filter({ has: page.getByRole('button', { name: 'Take down server', exact: true }) })
        .first();
      const serverResultShown = await visible(serverResult, 8000);
      note(serverResultShown, 'the server search finds the server to take down');
      if (serverResultShown) {
        await serverResult.getByRole('button', { name: 'Take down server', exact: true }).click();
        await serverResult.getByLabel(`Reason for taking down ${serverName}`).fill('Safety check');
        const serverDeleted = page.waitForResponse(
          (response) =>
            response.url().includes(`/api/admin/servers/${tempGuildId}/delete`) &&
            response.request().method() === 'POST' &&
            response.ok(),
          { timeout: 10000 },
        );
        await serverResult.getByRole('button', { name: 'Confirm takedown', exact: true }).click();
        note(
          await serverDeleted.then((response) => response.ok()).catch(() => false),
          'the operator can take down a server',
        );
        note(
          await visible(page.getByText(`${serverName} was taken down`, { exact: false }).first(), 5000),
          'the inbox confirms the server takedown',
        );
        const ownerBoot = await api(owner.context, 'GET', '/api/bootstrap');
        note(
          !(ownerBoot.body?.guilds ?? []).some((entry) => entry.id === tempGuildId),
          'the taken-down server is gone for its owner',
        );
      }
    }

    await page.getByRole('button', { name: 'People', exact: true }).click();
    note(
      await visible(page.getByText(/Suspend an account to stop it/).first(), 5000),
      'the People tab explains account suspension',
    );
    const peopleLoaded = await until(
      async () => (await page.getByText('Loading…').count()) === 0,
      8000,
    );
    note(peopleLoaded, 'the People tab loads accounts');
    if (!external) {
      await page.getByLabel('Search people').fill(member.username);
      const peopleSearch = page.waitForResponse(
        (response) =>
          response.url().includes('/api/admin/users?q=') &&
          response.request().method() === 'GET' &&
          response.ok(),
        { timeout: 10000 },
      );
      await page.getByRole('button', { name: 'Find people', exact: true }).click();
      await peopleSearch.catch(() => null);
      const memberCard = page.locator('li', { hasText: `@${member.username}` }).first();
      const memberCardShown = await visible(memberCard, 8000);
      note(memberCardShown, 'the People tab finds an account');
      if (memberCardShown) {
        const scheduledAt = Date.now() + 3000;
        const queued = await api(member.context, 'POST', '/api/scheduled', {
          scope: 'channel',
          targetId: ctx.channel.id,
          content: scheduledText,
          sendAt: scheduledAt,
        });
        note(
          queued.status === 201,
          'a scheduled message is queued before the suspension',
          String(queued.status),
        );
        await memberCard.getByRole('button', { name: 'Suspend', exact: true }).click();
        await memberCard
          .getByLabel(`Reason for suspending @${member.username}`)
          .fill('Operator safety check');
        const suspended = page.waitForResponse(
          (response) =>
            response.url().includes(`/api/admin/users/${member.user.id}/suspend`) &&
            response.request().method() === 'POST' &&
            response.ok(),
          { timeout: 10000 },
        );
        await memberCard.getByRole('button', { name: 'Confirm suspension', exact: true }).click();
        note(
          await suspended.then((response) => response.ok()).catch(() => false),
          'the operator can suspend an account',
        );
        memberNeedsRestore = true;
        note(
          await visible(
            memberCard.getByText(/Suspended until|Suspended permanently/).first(),
            5000,
          ),
          'the suspended account shows its state',
        );
        const blockedBoot = await api(member.context, 'GET', '/api/bootstrap');
        note(
          blockedBoot.status === 401,
          'a suspended account loses its active session',
          String(blockedBoot.status),
        );
        const blockedLogin = await api(member.context, 'POST', '/api/auth/login', {
          username: member.username,
          password: member.password,
        });
        note(
          blockedLogin.status === 403 && /suspended/i.test(blockedLogin.body?.error ?? ''),
          'a suspended account cannot sign in',
          `${blockedLogin.status} ${blockedLogin.body?.error ?? ''}`,
        );
        if (botToken) {
          const botBlocked = await member.context.request.get(`${BASE}/api/bot/me`, {
            headers: { Authorization: `Bearer ${botToken}` },
            failOnStatusCode: false,
          });
          note(
            botBlocked.status() === 401,
            'a suspended account cannot use its bot token',
            String(botBlocked.status()),
          );
        }
        if (queued.status === 201) {
          await new Promise((resolve) =>
            setTimeout(resolve, Math.max(0, scheduledAt + 3500 - Date.now())),
          );
          const afterDue = await api(
            owner.context,
            'GET',
            `/api/channels/${ctx.channel.id}/messages`,
          );
          note(
            !(afterDue.body?.messages ?? []).some((entry) => entry.content === scheduledText),
            'a scheduled message does not post while its author is suspended',
          );
        }
        const cleared = page.waitForResponse(
          (response) =>
            response.url().includes(`/api/admin/users/${member.user.id}/unsuspend`) &&
            response.request().method() === 'POST' &&
            response.ok(),
          { timeout: 10000 },
        );
        await memberCard.getByRole('button', { name: 'Clear suspension', exact: true }).click();
        note(
          await cleared.then((response) => response.ok()).catch(() => false),
          'the operator can clear a suspension',
        );
        const loginBack = await api(member.context, 'POST', '/api/auth/login', {
          username: member.username,
          password: member.password,
        });
        note(
          loginBack.status === 200,
          'the account can sign in again after the suspension is cleared',
          String(loginBack.status),
        );
        if (loginBack.status === 200) memberNeedsRestore = false;
        if (loginBack.status === 200 && botToken) {
          const botBack = await member.context.request.get(`${BASE}/api/bot/me`, {
            headers: { Authorization: `Bearer ${botToken}` },
            failOnStatusCode: false,
          });
          note(
            botBack.status() === 200,
            'the bot token works again after the suspension is cleared',
            String(botBack.status()),
          );
        }
      }
    }

    await page.getByRole('button', { name: 'Audit log', exact: true }).click();
    note(
      await visible(page.getByText(/Every operator safety action is kept here/).first(), 5000),
      'the Audit log tab explains the private log',
    );
    const auditLoaded = await until(
      async () =>
        (await page.getByText('Loading…').count()) === 0 &&
        ((await page.locator('time').count()) > 0 ||
          (await page.getByText('No operator actions yet.', { exact: true }).count()) > 0),
      8000,
    );
    if (!external) {
      const auditText = auditLoaded
        ? await page.locator('main, body').first().innerText().catch(() => '')
        : '';
      note(
        auditLoaded &&
          auditText.includes('Suspended account') &&
          auditText.includes('Cleared suspension') &&
          auditText.includes('Deleted channel message') &&
          auditText.includes('Deleted direct message') &&
          auditText.includes('Removed server from public list') &&
          auditText.includes('Restored server listing') &&
          auditText.includes('Took down server'),
        'the audit log records the safety actions',
      );
    } else {
      note(auditLoaded, 'the audit log loads in read-only mode');
    }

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
    if (!external && memberNeedsRestore) {
      await api(operatorContext, 'POST', `/api/admin/users/${member.user.id}/unsuspend`).catch(
        () => undefined,
      );
      await api(member.context, 'POST', '/api/auth/login', {
        username: member.username,
        password: member.password,
      }).catch(() => undefined);
    }
    if (!external && tempGuildId) {
      await api(owner.context, 'DELETE', `/api/guilds/${tempGuildId}`).catch(() => undefined);
    }
    await operatorContext.close().catch(() => undefined);
    if (ctx.channelUrl) {
      await owner.page.goto(ctx.channelUrl, { waitUntil: 'domcontentloaded' }).catch(() => undefined);
    }
  }
}
