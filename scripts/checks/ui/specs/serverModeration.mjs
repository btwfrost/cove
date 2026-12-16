import { note, skip, visible, hidden, api } from '../harness.mjs';
import { openSettings, memberRow } from '../settingsTools.mjs';

/**
 * Member-role, timeout, kick, ban and audit-log checks for the temporary
 * server used by the server settings checks.
 */
export async function checkServerModeration(ctx, fixture) {
  const { owner, member } = ctx;
  const { page, labGuild, general, tag, createdMessages, inviteCode, role1, roleRenamed } =
    fixture;

  // --- Member roles, timeout, kick and ban -------------------------------
  let memberJoined = false;
  if (inviteCode) {
    const joined = await api(member.context, 'POST', `/api/invites/${inviteCode}`);
    memberJoined = joined.status === 200;
    note(memberJoined, 'the member joins the separate server with the fresh invite');
  } else {
    skip('moderation checks', 'no invite code was available');
  }

  if (memberJoined) {
    const membersPane = await openSettings(page, labGuild, 'Members');
    const row = memberRow(membersPane, member);
    const rowShown = await visible(row, 8000);
    note(rowShown, 'the members tab lists the joined member');
    if (rowShown) {
      const promiseRoleIds = async () => {
        const boot = await api(owner.context, 'GET', '/api/bootstrap');
        const guild = boot.body?.guilds?.find((entry) => entry.id === labGuild.id);
        return guild?.members?.find((entry) => entry.id === member.user.id) ?? null;
      };

      // Base role: Admin, then back to Member.
      const adminButton = row.getByRole('button', { name: 'Admin', exact: true });
      if (await visible(adminButton, 3000)) {
        const setAdmin = page.waitForResponse(
          (response) =>
            response.url().endsWith(`/api/guilds/${labGuild.id}/members/${member.user.id}`) &&
            response.request().method() === 'PATCH' &&
            response.ok(),
          { timeout: 10000 },
        );
        await adminButton.click();
        note(
          await setAdmin.then((r) => r.ok()).catch(() => false),
          'the member can be made an admin from the members tab',
        );
        note(
          (await promiseRoleIds())?.role === 'admin',
          'the member base role is saved as admin',
        );
        const memberButton = row.getByRole('button', { name: 'Member', exact: true });
        if (await visible(memberButton, 3000)) {
          const setMember = page.waitForResponse(
            (response) =>
              response.url().endsWith(`/api/guilds/${labGuild.id}/members/${member.user.id}`) &&
              response.request().method() === 'PATCH' &&
              response.ok(),
            { timeout: 10000 },
          );
          await memberButton.click();
          note(
            await setMember.then((r) => r.ok()).catch(() => false),
            'the member can be put back to the member role',
          );
          note(
            (await promiseRoleIds())?.role === 'member',
            'the member base role is saved back as member',
          );
        }
      }

      // Made role: give and take away.
      const roleNameNow = roleRenamed;
      const give = row.getByTitle(`Give ${roleNameNow}`, { exact: true });
      if (await visible(give, 4000)) {
        const given = page.waitForResponse(
          (response) =>
            response.url().endsWith(
              `/api/guilds/${labGuild.id}/members/${member.user.id}/roles`,
            ) &&
            response.request().method() === 'PUT' &&
            response.ok(),
          { timeout: 10000 },
        );
        await give.click();
        note(
          await given.then((r) => r.ok()).catch(() => false),
          'the made role can be given to the member',
        );
        let memberInfo = await promiseRoleIds();
        note(
          Boolean(memberInfo?.roleIds?.includes(role1?.id)),
          'the given made role is saved on the member',
        );
        const takeAway = memberRow(membersPane, member).getByTitle(`Take away ${roleNameNow}`, {
          exact: true,
        });
        if (await visible(takeAway, 6000)) {
          const taken = page.waitForResponse(
            (response) =>
              response.url().endsWith(
                `/api/guilds/${labGuild.id}/members/${member.user.id}/roles`,
              ) &&
              response.request().method() === 'PUT' &&
              response.ok(),
            { timeout: 10000 },
          );
          await takeAway.click();
          note(
            await taken.then((r) => r.ok()).catch(() => false),
            'the made role can be taken away from the member',
          );
          memberInfo = await promiseRoleIds();
          note(
            Boolean(memberInfo) && !memberInfo?.roleIds?.includes(role1?.id),
            'the taken role is gone from the member',
          );
        } else {
          skip('take away role checks', 'the take away role control was not shown');
        }
      } else {
        skip('give role checks', 'the give role control was not shown');
      }

      // Timeout and clear it.
      const timeoutSelect = memberRow(membersPane, member).getByLabel(
        `Timeout ${member.displayName}`,
      );
      if (await visible(timeoutSelect, 4000)) {
        const timed = page.waitForResponse(
          (response) =>
            response.url().endsWith(
              `/api/guilds/${labGuild.id}/members/${member.user.id}/timeout`,
            ) &&
            response.request().method() === 'PATCH' &&
            response.ok(),
          { timeout: 10000 },
        );
        await timeoutSelect.selectOption('60');
        note(
          await timed.then((r) => r.ok()).catch(() => false),
          'a member can be timed out from the members tab',
        );
        note(
          await visible(memberRow(membersPane, member).getByText('Timed out', { exact: true }), 8000),
          'the timed-out member shows a timeout mark',
        );
        const blockedPost = await api(member.context, 'POST', `/api/channels/${general.id}/messages`, {
          content: `Timeout try ${tag}`,
        });
        note(
          blockedPost.status === 403,
          'a timed-out member cannot send a message',
          String(blockedPost.status),
        );
        const cleared = page.waitForResponse(
          (response) =>
            response.url().endsWith(
              `/api/guilds/${labGuild.id}/members/${member.user.id}/timeout`,
            ) &&
            response.request().method() === 'PATCH' &&
            response.ok(),
          { timeout: 10000 },
        );
        await memberRow(membersPane, member)
          .getByLabel(`Timeout ${member.displayName}`)
          .selectOption('0');
        note(
          await cleared.then((r) => r.ok()).catch(() => false),
          'the timeout can be cleared from the members tab',
        );
        const allowPost = await api(member.context, 'POST', `/api/channels/${general.id}/messages`, {
          content: `After timeout ${tag}`,
        });
        createdMessages.push(allowPost.body?.message?.id);
        note(
          allowPost.status === 201,
          'the member can send a message after the timeout is cleared',
          String(allowPost.status),
        );
        note(
          await hidden(memberRow(membersPane, member).getByText('Timed out', { exact: true }), 6000),
          'the timeout mark goes away',
        );
      } else {
        skip('timeout checks', 'the timeout control was not shown');
      }

      // Kick, then let the member rejoin with the invite.
      const kickButton = memberRow(membersPane, member).getByTitle('Remove from server', {
        exact: true,
      });
      if (await visible(kickButton, 4000)) {
        page.once('dialog', (dialog) => void dialog.accept());
        const kicked = page.waitForResponse(
          (response) =>
            response.url().endsWith(`/api/guilds/${labGuild.id}/members/${member.user.id}`) &&
            response.request().method() === 'DELETE' &&
            response.ok(),
          { timeout: 10000 },
        );
        await kickButton.click();
        note(await kicked.then((r) => r.ok()).catch(() => false), 'the member can be kicked');
        note(
          await hidden(memberRow(membersPane, member), 8000),
          'the kicked member leaves the members list',
        );
        const memberBoot = await api(member.context, 'GET', '/api/bootstrap');
        note(
          !memberBoot.body?.guilds?.some((entry) => entry.id === labGuild.id),
          'the kicked member cannot see the server',
        );
        const rejoined = await api(member.context, 'POST', `/api/invites/${inviteCode}`);
        note(rejoined.status === 200, 'the kicked member can join again with an invite');
        let backRow = memberRow(membersPane, member);
        if (!(await visible(backRow, 6000))) {
          // Reopen the tab so the member list is read fresh after the join.
          await openSettings(page, labGuild, 'Overview');
          await openSettings(page, labGuild, 'Members');
          backRow = memberRow(membersPane, member);
        }
        note(await visible(backRow, 8000), 'the rejoined member shows in the members list');

        const banButton = backRow.getByTitle('Ban from server', { exact: true });
        if (await visible(banButton, 4000)) {
          page.once('dialog', (dialog) => void dialog.accept('Spam test'));
          const banned = page.waitForResponse(
            (response) =>
              response.url().endsWith(`/api/guilds/${labGuild.id}/bans/${member.user.id}`) &&
              response.request().method() === 'PUT' &&
              response.ok(),
            { timeout: 10000 },
          );
          await banButton.click();
          note(await banned.then((r) => r.ok()).catch(() => false), 'the member can be banned');
          note(
            await hidden(memberRow(membersPane, member), 8000),
            'the banned member leaves the members list',
          );
          const bannedBoot = await api(member.context, 'GET', '/api/bootstrap');
          note(
            !bannedBoot.body?.guilds?.some((entry) => entry.id === labGuild.id),
            'the banned member loses the server',
          );
          const tryRejoin = await api(member.context, 'POST', `/api/invites/${inviteCode}`);
          note(
            tryRejoin.status === 403,
            'the banned member cannot join again with the invite',
            String(tryRejoin.status),
          );
          const bansPane = await openSettings(page, labGuild, 'Bans');
          note(
            await visible(bansPane.getByText(member.displayName, { exact: true }).first(), 8000),
            'the bans tab lists the banned member',
          );
          note(
            await visible(bansPane.getByText('Spam test', { exact: true }).first(), 4000),
            'the bans tab shows the ban reason',
          );
        } else {
          skip('ban checks', 'the ban button was not shown');
        }
      } else {
        skip('kick checks', 'the kick button was not shown');
      }
    }
  }

  // --- Audit log ----------------------------------------------------------
  const auditPane = await openSettings(page, labGuild, 'Audit log');
  await auditPane
    .getByText('Created a channel', { exact: true })
    .first()
    .waitFor({ timeout: 8000 })
    .catch(() => null);
  const auditText = (await auditPane.textContent().catch(() => '')) ?? '';
  note(
    auditText.includes('Created a channel') &&
      auditText.includes('Made a role') &&
      auditText.includes('Changed a role') &&
      auditText.includes('Deleted a role'),
    'the audit log lists the channel and role changes',
  );
  note(
    auditText.includes('Timed out a member') &&
      auditText.includes('Ended a timeout') &&
      auditText.includes('Removed a member') &&
      auditText.includes('Banned a member'),
    'the audit log lists the moderation actions',
  );
  note(
    auditText.includes('Changed a base role') && auditText.includes('Changed made roles'),
    'the audit log lists the member role changes',
  );

  const back = auditPane.getByRole('button', { name: 'Back to Cove' }).first();
  if (await visible(back, 2000)) await back.click();
  note(await hidden(auditPane, 5000), 'server settings close');
}
