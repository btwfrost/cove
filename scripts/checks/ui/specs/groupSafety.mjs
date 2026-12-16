import { BASE, note, skip, api } from '../harness.mjs';

/** Group safety controls: reports, profile, block and remove member. */
export async function checkGroupSafety(ctx) {
  const { owner, member, third, group } = ctx;
  if (!group) {
    skip('group chat and safety checks', 'the group was not created');
    return;
  }
  await third.page.goto(`${BASE}/dm/${group.id}`, { waitUntil: 'domcontentloaded' });
  await third.page
    .locator('header h1', { hasText: ctx.groupRenamedName })
    .first()
    .waitFor({ timeout: 20000 })
    .catch(() => null);
  await owner.page.goto(`${BASE}/dm/${group.id}`, { waitUntil: 'domcontentloaded' });
  await owner.page
    .getByRole('button', { name: 'Group safety' })
    .first()
    .waitFor({ timeout: 20000 })
    .catch(() => null);

  const thirdSafetyButton = third.page.getByRole('button', { name: 'Group safety' }).first();
  const thirdSafetyShown = await thirdSafetyButton
    .waitFor({ timeout: 10000 })
    .then(() => true)
    .catch(() => false);
  note(thirdSafetyShown, 'the group header has a safety button');
  if (thirdSafetyShown) {
    await thirdSafetyButton.click();
    const thirdSafetyDialog = third.page.getByRole('dialog');
    const thirdSafetyOpen = await thirdSafetyDialog
      .getByRole('heading', { name: 'Group safety' })
      .waitFor({ timeout: 10000 })
      .then(() => true)
      .catch(() => false);
    note(thirdSafetyOpen, 'group safety controls open');
    if (thirdSafetyOpen) {
      note(
        (await thirdSafetyDialog
          .getByRole('button', { name: 'Report this group' })
          .count()) > 0,
        'the safety dialog offers a group report',
      );
      const memberProfileButton = thirdSafetyDialog.getByRole('button', {
        name: 'Profile for UI Member',
      });
      const profileShown = await memberProfileButton
        .waitFor({ timeout: 10000 })
        .then(() => true)
        .catch(() => false);
      if (profileShown) {
        await memberProfileButton.click();
        const profileOpen = await third.page
          .getByRole('dialog', { name: "UI Member's profile" })
          .waitFor({ timeout: 10000 })
          .then(() => true)
          .catch(() => false);
        note(profileOpen, 'a group member profile opens from the safety list');
        if (profileOpen) await third.page.keyboard.press('Escape');
      } else {
        skip('member profile from safety list', 'the profile button was not shown');
      }
    } else {
      skip('third member safety dialog checks', 'the safety controls did not open');
    }
  } else {
    skip('third member safety checks', 'the safety button was not shown');
  }

  const safetyButton = owner.page.getByRole('button', { name: 'Group safety' }).first();
  const safetyShown = await safetyButton
    .waitFor({ timeout: 10000 })
    .then(() => true)
    .catch(() => false);
  note(safetyShown, 'the group thread has a safety button');
  if (safetyShown) {
    await safetyButton.click();
    const safetyDialog = owner.page.getByRole('dialog');
    const safetyOpen = await safetyDialog
      .getByRole('heading', { name: 'Group safety' })
      .waitFor({ timeout: 10000 })
      .then(() => true)
      .catch(() => false);
    note(safetyOpen, 'the group safety dialog opens');
    if (safetyOpen) {
      note(
        (await safetyDialog.getByText('UI Member').count()) > 0 &&
          (await safetyDialog.getByText('UI Third').count()) > 0,
        'the safety dialog lists the other members',
      );
      note(
        (await safetyDialog.getByRole('button', { name: 'Report UI Member' }).count()) > 0 &&
          (await safetyDialog.getByRole('button', { name: 'Profile for UI Member' }).count()) >
            0 &&
          (await safetyDialog.getByRole('button', { name: 'Block UI Member' }).count()) > 0 &&
          (await safetyDialog.getByRole('button', { name: 'Remove UI Member from group' })
            .count()) > 0,
        'each member has profile, report, block and remove controls',
      );
      const reportGroupButton = safetyDialog.getByRole('button', {
        name: 'Report this group',
      });
      await reportGroupButton.click();
      const reportDialog = owner.page.getByRole('dialog');
      const reportOpen = await reportDialog
        .getByRole('heading', { name: 'Report' })
        .waitFor({ timeout: 10000 })
        .then(() => true)
        .catch(() => false);
      note(reportOpen, 'the group report form opens');
      if (reportOpen) {
        const reported = owner.page.waitForResponse(
          (response) =>
            response.url().endsWith('/api/reports') &&
            response.request().method() === 'POST' &&
            response.ok(),
          { timeout: 10000 },
        );
        await reportDialog.getByRole('button', { name: 'Send report' }).click();
        const reportResponse = await reported.catch(() => null);
        note(Boolean(reportResponse?.ok()), 'the group report is sent');
        const reportBody = reportResponse?.request().postDataJSON?.();
        note(reportBody?.dmId === group.id, 'the report names the group');
        await reportDialog
          .waitFor({ state: 'detached', timeout: 5000 })
          .catch(() => undefined);
      } else {
        skip('group report checks', 'the report form did not open');
      }
      await safetyButton.click();
      const safetyAgain = await owner.page
        .getByRole('dialog')
        .getByRole('heading', { name: 'Group safety' })
        .waitFor({ timeout: 10000 })
        .then(() => true)
        .catch(() => false);
      note(safetyAgain, 'group safety opens again');
      if (safetyAgain) {
        const memberReportButton = owner.page
          .getByRole('dialog')
          .getByRole('button', { name: 'Report UI Member' });
        await memberReportButton.click();
        const memberReportDialog = owner.page.getByRole('dialog');
        const memberReportOpen = await memberReportDialog
          .getByRole('heading', { name: 'Report' })
          .waitFor({ timeout: 10000 })
          .then(() => true)
          .catch(() => false);
        note(memberReportOpen, 'the member report form opens');
        if (memberReportOpen) {
          const memberReported = owner.page.waitForResponse(
            (response) =>
              response.url().endsWith('/api/reports') &&
              response.request().method() === 'POST' &&
              response.ok(),
            { timeout: 10000 },
          );
          await memberReportDialog.getByRole('button', { name: 'Send report' }).click();
          const memberReportResponse = await memberReported.catch(() => null);
          note(Boolean(memberReportResponse?.ok()), 'the member report is sent');
          const memberReportBody = memberReportResponse?.request().postDataJSON?.();
          note(
            memberReportBody?.userId === member.user.id &&
              memberReportBody?.dmId === group.id,
            'the member report names the member and the group',
          );
          await memberReportDialog
            .waitFor({ state: 'detached', timeout: 5000 })
            .catch(() => undefined);
        } else {
          skip('member report submission', 'the member report form did not open');
        }
      } else {
        skip('member report checks', 'group safety did not reopen');
      }
      await safetyButton.click();
      const safetyForBlock = await owner.page
        .getByRole('dialog')
        .getByRole('heading', { name: 'Group safety' })
        .waitFor({ timeout: 10000 })
        .then(() => true)
        .catch(() => false);
      note(safetyForBlock, 'group safety opens for blocking');
      if (safetyForBlock) {
        const blockButton = owner.page
          .getByRole('dialog')
          .getByRole('button', { name: 'Block UI Third' });
        const blockShown = await blockButton
          .waitFor({ timeout: 10000 })
          .then(() => true)
          .catch(() => false);
        note(blockShown, 'a member can be blocked from group safety');
        if (blockShown) {
          owner.page.once('dialog', (dialog) => void dialog.accept());
          const blocked = owner.page.waitForResponse(
            (response) =>
              response.url().endsWith(`/api/blocks/${third.user.id}`) &&
              response.request().method() === 'POST' &&
              response.ok(),
            { timeout: 10000 },
          );
          await blockButton.click();
          note(
            await blocked.then((r) => r.ok()).catch(() => false),
            'the block request succeeds',
          );
          const blockGone = await blockButton
            .waitFor({ state: 'detached', timeout: 10000 })
            .then(() => true)
            .catch(() => false);
          note(blockGone, 'the blocked member leaves the safety list');
          const ownerBlockedDms = await api(owner.context, 'GET', '/api/dms');
          note(
            ownerBlockedDms.body?.dms?.find((entry) => entry.dm.id === group.id)?.dm
              ?.members?.length === 2,
            'the blocked member is removed from the shared group',
          );
          const thirdAfterBlock = await api(third.context, 'GET', '/api/dms');
          note(
            !thirdAfterBlock.body?.dms?.some((entry) => entry.dm.id === group.id),
            'the blocked member loses the group',
          );
          const removeMemberButton = owner.page
            .getByRole('dialog')
            .getByRole('button', { name: 'Remove UI Member from group' });
          const removeMemberShown = await removeMemberButton
            .waitFor({ timeout: 10000 })
            .then(() => true)
            .catch(() => false);
          note(removeMemberShown, 'a member can be removed from group safety');
          if (removeMemberShown) {
            owner.page.once('dialog', (dialog) => void dialog.accept());
            const removedDirectly = owner.page.waitForResponse(
              (response) =>
                response.url().includes(`/api/dms/${group.id}/members/${member.user.id}`) &&
                response.request().method() === 'DELETE' &&
                response.ok(),
              { timeout: 10000 },
            );
            await removeMemberButton.click();
            note(
              await removedDirectly.then((r) => r.ok()).catch(() => false),
              'the safety remove request succeeds',
            );
            const afterSafetyRemove = await api(owner.context, 'GET', '/api/dms');
            note(
              !afterSafetyRemove.body?.dms?.some((entry) => entry.dm.id === group.id),
              'the group closes when only one person is left',
            );
            const memberAfterSafetyRemove = await api(member.context, 'GET', '/api/dms');
            note(
              !memberAfterSafetyRemove.body?.dms?.some((entry) => entry.dm.id === group.id),
              'the removed member loses the group',
            );
          } else {
            skip('removing a member from safety', 'the remove control was not shown');
          }
        } else {
          skip('blocking a member', 'the block control was not shown');
        }
      } else {
        skip('group block checks', 'group safety did not reopen for blocking');
      }
    } else {
      skip('group safety dialog checks', 'the safety dialog did not open');
    }
  } else {
    skip('group safety checks', 'the safety button was not shown');
  }
}
