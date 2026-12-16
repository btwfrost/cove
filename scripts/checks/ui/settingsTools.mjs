// Shared helpers for the temporary server settings and moderation checks.
import { visible } from './harness.mjs';

export function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function openSettings(page, labGuild, tab) {
  let pane = page.locator('.settings-pane');
  if (!(await visible(pane, 1500))) {
    const guildButton = page
      .locator('aside')
      .first()
      .getByRole('button', { name: new RegExp(escapeRegex(labGuild.name)) })
      .first();
    await visible(guildButton, 8000);
    await guildButton.click();
    const settingsButton = page.getByRole('button', { name: 'Server settings', exact: true });
    await visible(settingsButton, 5000);
    await settingsButton.click();
    pane = page.locator('.settings-pane');
    await visible(pane, 10000);
  }
  await pane.getByRole('button', { name: tab, exact: true }).click();
  // Callers wait for the controls or text they need in the selected tab.
  return pane;
}

export function memberRow(pane, member) {
  return pane.locator('li', { hasText: member.username }).first();
}
