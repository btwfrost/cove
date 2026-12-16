import { BASE, PASSWORD, note, skip, api, visible } from '../harness.mjs';

export async function checkAccountSettings(ctx) {
  const { owner, browser } = ctx;
  await owner.page.goto(`${BASE}/settings/account`, { waitUntil: 'domcontentloaded' });
  const plusButton = owner.page.getByRole('button', { name: /Choose Cove Plus/ }).first();
  const planShown = await visible(plusButton, 20000);
  note(planShown, 'the plan list opens');
  if (planShown) {
    note(await plusButton.isDisabled(), 'a paid plan stays locked before the terms tick');
    await owner.page.getByRole('checkbox', { name: /renews every month/ }).check();
    note(await plusButton.isEnabled(), 'the terms tick unlocks the paid plan');
  } else {
    skip('plan terms checks', 'the plan list did not open');
  }

  const noiseButton = owner.page.getByRole('button', { name: /Browser noise suppression/ }).first();
  const noiseShown = await visible(noiseButton, 10000);
  note(noiseShown, 'voice settings show browser noise suppression');
  if (noiseShown) {
    const before = await noiseButton.getAttribute('aria-pressed');
    await noiseButton.click();
    const after = await noiseButton.getAttribute('aria-pressed');
    const savedNoise = await owner.page.evaluate(() => localStorage.getItem('cove.noisesuppress'));
    note(
      before !== after && (savedNoise === 'off' || savedNoise === 'on'),
      'noise suppression toggles and saves on this device',
    );
    await noiseButton.click();
  } else {
    skip('noise suppression toggle', 'the noise suppression control was not shown');
  }
  const pttButton = owner.page.getByRole('button', { name: /Hold-to-talk/ }).first();
  const pttShown = await visible(pttButton, 10000);
  note(pttShown, 'voice settings show hold-to-talk');
  if (pttShown) {
    const before = await pttButton.getAttribute('aria-pressed');
    await pttButton.click();
    const after = await pttButton.getAttribute('aria-pressed');
    const savedPtt = await owner.page.evaluate(() => localStorage.getItem('cove.holdtotalk'));
    note(
      before !== after && (savedPtt === 'on' || savedPtt === 'off'),
      'hold-to-talk toggles and saves on this device',
    );
    await pttButton.click();
  } else {
    skip('hold-to-talk toggle', 'the hold-to-talk control was not shown');
  }
  const privacyTab = owner.page.getByRole('button', { name: 'Privacy and safety' }).first();
  if ((await privacyTab.count()) > 0) {
    const secondContext = await browser.newContext();
    const secondLogin = await api(secondContext, 'POST', '/api/auth/login', {
      username: owner.username,
      password: PASSWORD,
    });
    note(secondLogin.status === 200, 'a second sign-in is recorded');
    await secondContext.close().catch(() => undefined);
    await privacyTab.click();
    const devicesHeading = owner.page.getByText('Signed-in devices').first();
    const devicesShown = await visible(devicesHeading, 10000);
    note(devicesShown, 'privacy settings show signed-in devices');
    if (devicesShown) {
      const thisDevice = await visible(owner.page.getByText('This device'), 10000);
      note(thisDevice, 'the signed-in devices list marks this device');
      const recentSignIns = await visible(owner.page.getByText('Recent sign-ins'), 10000);
      note(recentSignIns, 'the signed-in devices panel lists recent sign-ins');
      note(
        (await owner.page.getByRole('button', { name: 'Sign out all other devices' }).count()) > 0,
        'the signed-in devices panel offers signing out other devices',
      );
    } else {
      skip('signed-in devices checks', 'the devices panel was not shown');
    }
  } else {
    skip('privacy and safety settings', 'the privacy tab was not shown');
  }

  await owner.page.goto(`${BASE}/terms`, { waitUntil: 'domcontentloaded' });
  const refundLine = await visible(owner.page.getByText(/Payments are final and are not refunded/), 10000);
  note(refundLine, 'the terms say payments are final');
  await owner.page.goto(`${BASE}/privacy`, { waitUntil: 'domcontentloaded' });
  const cardLine = await visible(owner.page.getByText(/Stripe takes the payment/), 10000);
  note(cardLine, 'the privacy page names Stripe and the card handling');
}
