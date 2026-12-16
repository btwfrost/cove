import { BASE, PASSWORD, note, skip, visible, hidden, api } from '../harness.mjs';

const PHONE = { width: 390, height: 844 };

function inside(box, width = PHONE.width, height = PHONE.height) {
  return (
    Boolean(box) &&
    box.x >= -1 &&
    box.y >= -1 &&
    box.x + box.width <= width + 1 &&
    box.y + box.height <= height + 1
  );
}

/** Waits for finite dialog animations to finish before measuring the box. */
async function settledBox(locator) {
  const target = locator.first();
  await target
    .evaluate((node) =>
      Promise.all(
        node
          .getAnimations({ subtree: true })
          .filter((animation) => {
            const endTime = animation.effect?.getComputedTiming?.().endTime;
            return typeof endTime === 'number' && Number.isFinite(endTime);
          })
          .map((animation) => animation.finished.catch(() => undefined)),
      ),
    )
    .catch(() => undefined);
  return target.boundingBox();
}

/**
 * One reusable phone viewport pass over the main signed-in screens: the
 * channel view and composer, the member list, the Inbox, the group safety and
 * settings dialogs, and the call bar. Uses its own browser context so the
 * desktop session stays untouched.
 */
export async function checkPhoneLayout(ctx) {
  const { browser, owner, guild, channel, group, groupName } = ctx;
  const phoneContext = await browser.newContext({
    viewport: PHONE,
    hasTouch: true,
    isMobile: true,
  });
  try {
    const login = await api(phoneContext, 'POST', '/api/auth/login', {
      username: owner.username,
      password: PASSWORD,
    });
    note(login.status === 200, 'the phone signs in to the owner account');
    if (login.status !== 200) {
      skip('phone screen checks', 'the phone sign-in failed');
      return;
    }
    // Keep the microphone request pending for this layout-only pass. The call
    // bar still enters its ringing state, and no real device is needed.
    await phoneContext.addInitScript(() => {
      if (navigator.mediaDevices) {
        navigator.mediaDevices.getUserMedia = () => new Promise(() => {});
      }
    });
    const page = await phoneContext.newPage();

    // --- Channel view and composer -----------------------------------------
    await page.goto(`${BASE}/g/${guild.id}/${channel.id}`, { waitUntil: 'domcontentloaded' });
    const heading = page.getByRole('heading', { name: channel.name }).first();
    const composer = page.getByPlaceholder(`Message #${channel.name}`);
    const channelOpen = (await visible(heading, 20000)) && (await visible(composer, 15000));
    note(channelOpen, 'the channel opens on a phone');
    if (channelOpen) {
      const metrics = await page.evaluate(() => ({
        width: window.innerWidth,
        doc: document.documentElement.scrollWidth,
        body: document.body.scrollWidth,
      }));
      note(
        metrics.doc <= metrics.width + 1 && metrics.body <= metrics.width + 1,
        'the channel page has no sideways overflow on a phone',
        JSON.stringify(metrics),
      );
      const composerBox = await composer.boundingBox();
      note(
        inside(composerBox) && composerBox.width > 150,
        'the message box fits inside the phone screen',
        JSON.stringify(composerBox),
      );
      const headerActions = ['Inbox', 'Members', 'Back to channels'];
      for (const name of headerActions) {
        const control = page.getByRole('button', { name, exact: true }).first();
        const shown = await visible(control, 4000);
        note(shown, `the channel header shows ${name} on a phone`);
        if (shown) {
          const box = await control.boundingBox();
          note(inside(box), `${name} fits inside the phone screen`, JSON.stringify(box));
        }
      }
    } else {
      skip('phone channel layout checks', 'the channel did not open');
    }

    // --- Member list --------------------------------------------------------
    if (channelOpen) {
      const membersButton = page.getByRole('button', { name: 'Members', exact: true }).first();
      if (await visible(membersButton, 4000)) {
        await membersButton.click();
        const panel = page.getByRole('dialog', { name: 'Members' });
        const panelShown = await visible(panel, 8000);
        note(panelShown, 'the member list opens as a panel on a phone');
        if (panelShown) {
          const panelBox = await panel.boundingBox();
          note(
            inside(panelBox),
            'the member list panel fits the phone screen',
            JSON.stringify(panelBox),
          );
          note(
            await visible(panel.getByText(owner.displayName, { exact: true }).first(), 4000),
            'the phone member list shows the owner',
          );
          note(
            await visible(
              panel.getByText(ctx.member.displayName, { exact: true }).first(),
              4000,
            ),
            'the phone member list shows the other member',
          );
          const back = panel.getByRole('button', { name: 'Back', exact: true }).first();
          if (await visible(back, 2000)) await back.click();
          else await page.keyboard.press('Escape');
          note(await hidden(panel, 5000), 'the phone member list closes');
        }
      } else {
        skip('phone member panel checks', 'the member list button was not shown');
      }
    }

    // --- Inbox --------------------------------------------------------------
    if (channelOpen) {
      const inboxButton = page.getByRole('button', { name: 'Inbox', exact: true }).first();
      if (await visible(inboxButton, 4000)) {
        await inboxButton.click();
        const inbox = page.getByRole('dialog', { name: 'Inbox' });
        const inboxShown = await visible(inbox, 8000);
        note(inboxShown, 'the Inbox opens on a phone');
        if (inboxShown) {
          const inboxBox = await settledBox(inbox);
          note(inboxBox?.x >= -1 && inboxBox?.x + inboxBox?.width <= PHONE.width + 1,
            'the Inbox fits the phone width',
            JSON.stringify(inboxBox));
          note(
            inboxBox?.y >= -1 && inboxBox?.y + inboxBox?.height <= PHONE.height + 1,
            'the Inbox fits the phone height',
            JSON.stringify(inboxBox),
          );
          note(
            await visible(inbox.getByRole('button', { name: /Mentions/ }).first(), 4000),
            'the phone Inbox shows its tabs',
          );
          const close = inbox.getByRole('button', { name: 'Close', exact: true }).first();
          if (await visible(close, 2000)) await close.click();
          note(await hidden(inbox, 5000), 'the phone Inbox closes');
        }
      } else {
        skip('phone Inbox checks', 'the Inbox button was not shown');
      }
    }

    // --- Group safety and settings dialogs ----------------------------------
    if (group && groupName) {
      await page.goto(`${BASE}/dm/${group.id}`, { waitUntil: 'domcontentloaded' });
      const groupBox = page.getByPlaceholder(`Message ${groupName}`);
      const groupOpen = await visible(groupBox, 20000);
      note(groupOpen, 'the group conversation opens on a phone');
      if (groupOpen) {
        const metrics = await page.evaluate(() => ({
          width: window.innerWidth,
          doc: document.documentElement.scrollWidth,
          body: document.body.scrollWidth,
        }));
        note(
          metrics.doc <= metrics.width + 1 && metrics.body <= metrics.width + 1,
          'the group conversation has no sideways overflow on a phone',
          JSON.stringify(metrics),
        );

        const safetyButton = page.getByRole('button', { name: 'Group safety' }).first();
        if (await visible(safetyButton, 5000)) {
          await safetyButton.click();
          const safety = page.getByRole('dialog', { name: 'Group safety' });
          const safetyShown = await visible(safety, 8000);
          note(safetyShown, 'group safety opens on a phone');
          if (safetyShown) {
            const box = await settledBox(safety);
            note(inside(box), 'the group safety dialog fits the phone screen', JSON.stringify(box));
            note(
              await visible(safety.getByRole('button', { name: 'Report this group' }), 4000),
              'the phone group safety dialog shows its actions',
            );
            const close = safety.getByRole('button', { name: 'Close', exact: true }).first();
            if (await visible(close, 2000)) await close.click();
            note(await hidden(safety, 5000), 'the group safety dialog closes on a phone');
          }
        } else {
          skip('phone group safety checks', 'the group safety button was not shown');
        }

        const settingsButton = page.getByRole('button', { name: 'Group settings' }).first();
        if (await visible(settingsButton, 5000)) {
          await settingsButton.click();
          const settings = page.getByRole('dialog', { name: 'Group settings' });
          const settingsShown = await visible(settings, 8000);
          note(settingsShown, 'group settings open on a phone');
          if (settingsShown) {
            const box = await settledBox(settings);
            note(inside(box), 'the group settings dialog fits the phone screen', JSON.stringify(box));
            note(
              await visible(settings.getByLabel('Group name'), 4000),
              'the phone group settings keep the group name field',
            );
            const close = settings.getByRole('button', { name: 'Close', exact: true }).first();
            if (await visible(close, 2000)) await close.click();
            note(await hidden(settings, 5000), 'the group settings dialog closes on a phone');
          }
        } else {
          skip('phone group settings checks', 'the group settings button was not shown');
        }

        // --- Call bar -------------------------------------------------------
        // A call click starts the ringing state before the microphone opens,
        // so the phone call bar can be checked without real media hardware.
        const callButton = page.getByRole('button', { name: 'Call', exact: true }).first();
        if (await visible(callButton, 5000)) {
          await callButton.click();
          const callBar = page.locator('[data-call-bar]').first();
          const callShown = await visible(callBar, 8000);
          note(callShown, 'the call bar opens on a phone');
          if (callShown) {
            const callBarHangup = callBar.getByTitle('Leave call', { exact: true }).first();
            await visible(callBarHangup, 3000);
            const barBox = await callBar.boundingBox();
            note(inside(barBox), 'the phone call bar fits the screen', JSON.stringify(barBox));
            const hangupBox = await callBarHangup.boundingBox();
            note(
              inside(hangupBox),
              'the call bar hangs up control fits the phone screen',
              JSON.stringify(hangupBox),
            );
            for (const title of ['Mute', 'Share screen', 'Turn the camera on']) {
              const control = callBar.getByTitle(title, { exact: true }).first();
              const shown = await visible(control, 3000);
              note(shown, `the phone call bar shows ${title}`);
              if (shown) {
                const box = await control.boundingBox();
                note(inside(box), `the call bar ${title} control fits the phone screen`, JSON.stringify(box));
              }
            }
            await callBarHangup.click();
            note(
              await hidden(callBar, 5000),
              'the phone call bar closes after hanging up',
            );
          } else {
            skip('phone call bar controls', 'the call bar did not open');
          }
        } else {
          skip('phone call bar checks', 'the call button was not shown');
        }
      } else {
        skip('phone group dialog checks', 'the group conversation did not open');
      }
    } else {
      skip('phone group dialog checks', 'the group conversation was not set up');
    }
  } finally {
    await phoneContext.close().catch(() => undefined);
  }
}
