import { BASE, note, visible } from '../harness.mjs';

export async function checkResetPage(ctx) {
  const { owner, browser } = ctx;
  // The reset page keeps its own address and title even while signed in.
  await owner.page.goto(`${BASE}/reset`, { waitUntil: 'domcontentloaded' });
  const resetHeading = owner.page.getByRole('heading', { name: 'Forgot your password?' });
  const resetShown = await visible(resetHeading, 10000);
  await owner.page.waitForTimeout(500);
  note(resetShown, 'the reset page opens while signed in');
  note(
    new URL(owner.page.url()).pathname === '/reset',
    'the reset page keeps its address',
    new URL(owner.page.url()).pathname,
  );
  note(
    (await owner.page.title()) === 'Reset password — Cove',
    'the reset page keeps its title',
    await owner.page.title(),
  );
  await owner.page.reload({ waitUntil: 'domcontentloaded' });
  const resetAfterReload = await visible(resetHeading, 10000);
  note(
    resetAfterReload && new URL(owner.page.url()).pathname === '/reset',
    'a reload stays on the reset page',
    new URL(owner.page.url()).pathname,
  );
  const guestReset = await browser.newContext();
  const guestResetPage = await guestReset.newPage();
  await guestResetPage.goto(`${BASE}/reset`, { waitUntil: 'domcontentloaded' });
  const guestResetShown = await visible(
    guestResetPage.getByRole('heading', { name: 'Forgot your password?' }),
    10000,
  );
  note(guestResetShown, 'the reset page opens while signed out');
  note(
    new URL(guestResetPage.url()).pathname === '/reset',
    'the signed-out reset page keeps its address',
    new URL(guestResetPage.url()).pathname,
  );
  await guestReset.close().catch(() => undefined);
}
