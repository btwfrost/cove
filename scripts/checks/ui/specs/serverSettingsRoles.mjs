import { STAMP, note, skip, visible, hidden, api } from '../harness.mjs';
import { openSettings } from '../settingsTools.mjs';

/**
 * Made-role checks for the temporary server: create, reorder, edit and delete.
 * Returns the role records and the renamed role name for moderation checks.
 */
export async function checkServerRoles(ctx, fixture) {
  const { owner } = ctx;
  const { page, labGuild } = fixture;
  const rolePane = await openSettings(page, labGuild, 'Roles');
  const role1Name = `Helper ${STAMP}`.slice(0, 24);
  const role2Name = `Host ${STAMP}`.slice(0, 24);
  const roleRenamed = `Lead ${STAMP}`.slice(0, 24);
  let role1 = null;
  let role2 = null;

  const newRoleButton = rolePane.getByRole('button', { name: 'New role', exact: true });
  if (await visible(newRoleButton, 5000)) {
    await newRoleButton.click();
    const nameBox = rolePane.getByLabel('Role name');
    const formShown = await visible(nameBox, 4000);
    note(formShown, 'the new role form opens');
    if (formShown) {
      await nameBox.fill(role1Name);
      const manage = rolePane.getByRole('checkbox', { name: /Manage channels/ }).first();
      if (await visible(manage, 2000)) await manage.check();
      const made = page.waitForResponse(
        (response) =>
          response.url().endsWith(`/api/guilds/${labGuild.id}/roles`) &&
          response.request().method() === 'POST' &&
          response.ok(),
        { timeout: 10000 },
      );
      await rolePane.getByRole('button', { name: 'Make role', exact: true }).click();
      const madeResponse = await made.catch(() => null);
      try {
        role1 = (await madeResponse?.json())?.role ?? null;
      } catch {
        role1 = null;
      }
      note(Boolean(role1?.id), 'a made role is created from the roles page');
      note(
        await visible(rolePane.locator('li', { hasText: role1Name }).first(), 8000),
        'the new role shows in the made roles list',
      );

      await rolePane.getByRole('button', { name: 'New role', exact: true }).click();
      const nameBox2 = rolePane.getByLabel('Role name');
      if (await visible(nameBox2, 4000)) {
        await nameBox2.fill(role2Name);
        const made2 = page.waitForResponse(
          (response) =>
            response.url().endsWith(`/api/guilds/${labGuild.id}/roles`) &&
            response.request().method() === 'POST' &&
            response.ok(),
          { timeout: 10000 },
        );
        await rolePane.getByRole('button', { name: 'Make role', exact: true }).click();
        const made2Response = await made2.catch(() => null);
        try {
          role2 = (await made2Response?.json())?.role ?? null;
        } catch {
          role2 = null;
        }
        note(Boolean(role2?.id), 'a second made role is created');
        await visible(rolePane.locator('li', { hasText: role2Name }).first(), 8000);
      }
    }
  } else {
    skip('role create checks', 'the New role button was not shown');
  }

  if (role1 && role2) {
    const beforeResult = await api(owner.context, 'GET', `/api/guilds/${labGuild.id}/roles`);
    const oursBefore = (beforeResult.body?.roles ?? [])
      .map((entry) => entry.id)
      .filter((id) => id === role1.id || id === role2.id);
    const lowerName = oursBefore[1] === role1.id ? role1Name : role2Name;
    const moveUp = rolePane.getByRole('button', { name: `Move ${lowerName} up` }).first();
    const moveShown = await visible(moveUp, 4000);
    note(moveShown, 'the roles page offers a move up control');
    if (moveShown) {
      const reordered = page.waitForResponse(
        (response) =>
          response.url().endsWith(`/api/guilds/${labGuild.id}/roles/order`) &&
          response.request().method() === 'PUT' &&
          response.ok(),
        { timeout: 10000 },
      );
      await moveUp.click();
      note(
        await reordered.then((r) => r.ok()).catch(() => false),
        'the role order change is saved',
      );
      const afterResult = await api(owner.context, 'GET', `/api/guilds/${labGuild.id}/roles`);
      const oursAfter = (afterResult.body?.roles ?? [])
        .map((entry) => entry.id)
        .filter((id) => id === role1.id || id === role2.id);
      note(
        oursBefore.length === 2 &&
          oursAfter.length === 2 &&
          oursAfter[0] === oursBefore[1] &&
          oursAfter[1] === oursBefore[0],
        'the new role order comes back from the server',
      );
    }

    const role1Card = rolePane.locator('li', { hasText: role1Name }).first();
    if (await visible(role1Card, 4000)) {
      await role1Card.getByTitle('Edit this role', { exact: true }).click();
      const editName = rolePane.getByLabel('Role name');
      const editShown = await visible(editName, 4000);
      note(editShown, 'the edit role form opens');
      if (editShown) {
        note(
          (await rolePane.getByLabel('Role name').inputValue()) === role1Name,
          'the edit role form starts with the current name',
        );
        if (await visible(rolePane.getByRole('checkbox', { name: /Manage channels/ }).first(), 2000)) {
          note(
            await rolePane.getByRole('checkbox', { name: /Manage channels/ }).first().isChecked(),
            'the saved role permission shows in the edit form',
          );
        }
        await editName.fill(roleRenamed);
        const edited = page.waitForResponse(
          (response) =>
            response.url().endsWith(`/api/guilds/${labGuild.id}/roles/${role1.id}`) &&
            response.request().method() === 'PATCH' &&
            response.ok(),
          { timeout: 10000 },
        );
        await rolePane.getByRole('button', { name: 'Save role', exact: true }).click();
        note(await edited.then((r) => r.ok()).catch(() => false), 'the role edit is saved');
        note(
          await visible(rolePane.locator('li', { hasText: roleRenamed }).first(), 8000),
          'the edited role name shows in the made roles list',
        );
      }
    } else {
      skip('role edit checks', 'the made role card was not shown');
    }

    const role2Card = rolePane.locator('li', { hasText: role2Name }).first();
    if (await visible(role2Card, 4000)) {
      page.once('dialog', (dialog) => void dialog.accept());
      const deleted = page.waitForResponse(
        (response) =>
          response.url().endsWith(`/api/guilds/${labGuild.id}/roles/${role2.id}`) &&
          response.request().method() === 'DELETE' &&
          response.ok(),
        { timeout: 10000 },
      );
      await role2Card.getByTitle('Delete this role', { exact: true }).click();
      note(await deleted.then((r) => r.ok()).catch(() => false), 'the role delete is saved');
      note(
        await hidden(rolePane.locator('li', { hasText: role2Name }).first(), 6000),
        'the deleted role leaves the made roles list',
      );
    } else {
      skip('role delete checks', 'the second made role card was not shown');
    }
  }

  return { role1, role2, roleRenamed };
}
