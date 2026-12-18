import fs from 'node:fs';
import path from 'node:path';
import { BASE, STAMP, note, skip, visible, hidden, api } from '../harness.mjs';
import { openSettings } from '../settingsTools.mjs';

const FAKE_MEDIA = () => {
  const media = navigator.mediaDevices;
  if (!media) return;
  const fake = async () => {
    const AudioCtor = window.AudioContext || window.webkitAudioContext;
    const audio = new AudioCtor();
    return audio.createMediaStreamDestination().stream;
  };
  Object.defineProperty(media, 'getUserMedia', { configurable: true, value: fake });
};

async function shot(page, name) {
  const dir = process.env.UI_SCREENSHOT_DIR;
  if (!dir) return;
  try {
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: false, timeout: 5000 });
  } catch {
    /* a screenshot must never fail the check */
  }
}

/**
 * Stage channels through the real browser: create a stage from the Overview
 * tab, join as the first speaker, join second as a listener, raise a hand,
 * invite to speak and move back to the audience.
 */
export async function checkServerStage(ctx) {
  const { owner, member } = ctx;
  const page = owner.page;
  const memberPage = member.page;
  let labGuild = null;

  try {
    const created = await api(owner.context, 'POST', '/api/guilds', {
      name: `Stage Lab ${STAMP}`,
    });
    labGuild = created.body?.guild ?? null;
    note(
      created.status === 201 && Boolean(labGuild?.id),
      'a separate server is ready for stage checks',
    );
    if (!labGuild?.id) {
      skip('server stage checks', 'the separate server was not made');
      return;
    }
    const general =
      labGuild.channels.find((entry) => entry.name === 'general') ??
      labGuild.channels.find((entry) => entry.type === 'text');
    if (!general?.id) {
      note(false, 'the stage server has a text channel');
      return;
    }
    await page.goto(`${BASE}/g/${labGuild.id}/${general.id}`, { waitUntil: 'domcontentloaded' });
    const channelReady = await visible(
      page.getByRole('heading', { name: general.name }).first(),
      20000,
    );
    note(channelReady, 'the stage server opens');
    if (!channelReady) return;

    /* ------------------------------------------------ create a stage from UI */

    const pane = await openSettings(page, labGuild, 'Overview');
    await pane.getByRole('button', { name: 'New stage', exact: true }).click();
    note(
      await visible(page.getByText('New stage', { exact: true }).first(), 5000),
      'the New stage dialog opens',
    );
    const stageName = `Town Hall ${STAMP}`;
    const createdStage = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/api/guilds/${labGuild.id}/channels`) &&
        response.request().method() === 'POST' &&
        response.ok(),
      { timeout: 10000 },
    );
    await page.getByPlaceholder('Town Hall').fill(stageName);
    await page.getByRole('button', { name: 'Create channel', exact: true }).click();
    const response = await createdStage.catch(() => null);
    let stageChannel = null;
    if (response) {
      try {
        stageChannel = (await response.json()).channel;
      } catch {
        stageChannel = null;
      }
    }
    note(
      stageChannel?.type === 'stage' && stageChannel?.name === stageName,
      'the Overview button creates a stage channel',
    );
    await hidden(page.getByPlaceholder('Town Hall'), 5000);
    if (!stageChannel?.id) {
      const made = await api(owner.context, 'POST', `/api/guilds/${labGuild.id}/channels`, {
        name: stageName,
        type: 'stage',
      });
      stageChannel = made.body?.channel ?? null;
    }
    if (!stageChannel?.id) {
      note(false, 'a stage channel exists for the UI check');
      return;
    }

    await page.goto(`${BASE}/g/${labGuild.id}/${stageChannel.id}`, {
      waitUntil: 'domcontentloaded',
    });
    note(
      await visible(page.getByRole('heading', { name: stageChannel.name, exact: true }).first(), 20000),
      'the stage channel page opens',
    );

    /* ------------------------------------------- first joiner is a speaker */

    await page.evaluate(FAKE_MEDIA);
    const joinStage = page.getByRole('button', { name: 'Join stage', exact: true }).first();
    const joinShown = await visible(joinStage, 6000);
    note(joinShown, 'the stage offers Join stage');
    if (joinShown) await joinStage.click();
    note(
      await visible(page.getByRole('button', { name: 'Leave', exact: true }).first(), 12000),
      'the first person joins the stage',
    );
    note(
      await visible(page.getByText('Speakers', { exact: true }).first(), 6000),
      'the stage shows a Speakers list',
    );
    note(
      await visible(page.getByText(/UI Owner \(you\)/).first(), 6000),
      'the first person is shown as a speaker',
    );
    note(
      await visible(page.getByRole('button', { name: 'Mute', exact: true }).first(), 6000),
      'a speaker has the mic controls',
    );
    await shot(page, 'stage-speaker');

    /* --------------------------------------------- second joiner is audience */

    let invite = labGuild.inviteCode;
    if (!invite) {
      const settings = await api(owner.context, 'GET', `/api/guilds/${labGuild.id}/settings`);
      invite = settings.body?.invites?.[0]?.code;
    }
    const joined = await api(member.context, 'POST', `/api/invites/${invite}`);
    note(joined.status === 200, 'the second account joins the stage server', String(joined.status));
    await memberPage.goto(`${BASE}/g/${labGuild.id}/${stageChannel.id}`, {
      waitUntil: 'domcontentloaded',
    });
    await visible(
      memberPage.getByRole('heading', { name: stageChannel.name, exact: true }).first(),
      20000,
    );
    await memberPage.evaluate(FAKE_MEDIA);
    const memberJoin = memberPage.getByRole('button', { name: 'Join stage', exact: true }).first();
    if (await visible(memberJoin, 6000)) await memberJoin.click();
    note(
      await visible(memberPage.getByRole('button', { name: 'Leave', exact: true }).first(), 12000),
      'the second person joins the stage',
    );
    const raiseHand = memberPage.getByRole('button', { name: 'Raise hand', exact: true }).first();
    note(await visible(raiseHand, 6000), 'a listener sees Raise hand');
    note(
      await visible(memberPage.getByText(/UI Member \(you\)/).first(), 6000),
      'a listener is shown in the audience',
    );
    await shot(memberPage, 'stage-listener');

    /* ------------------------------------------ raise hand and moderation */

    await raiseHand.click();
    note(
      await visible(memberPage.getByRole('button', { name: 'Lower hand', exact: true }).first(), 5000),
      'the listener can lower the raised hand again',
    );
    note(
      await visible(page.getByText('Hand raised', { exact: false }).first(), 6000),
      'the speaker sees the raised hand',
    );
    note(
      await visible(page.getByText('Speaker queue', { exact: false }).first(), 6000),
      'the moderator sees the speaker queue',
    );
    note(
      await visible(page.getByText('#1', { exact: true }).first(), 6000),
      'the queue shows the first place',
    );
    note(
      await visible(memberPage.getByText('#1', { exact: true }).first(), 6000),
      'the listener sees their place in the queue',
    );
    const inviteButton = page.getByRole('button', { name: 'Invite to speak', exact: true }).first();
    const inviteShown = await visible(inviteButton, 6000);
    note(inviteShown, 'the moderator sees Invite to speak');
    if (inviteShown) {
      await inviteButton.click();
      note(
        await visible(memberPage.getByRole('button', { name: 'Mute', exact: true }).first(), 8000),
        'the invited listener becomes a speaker',
      );
      note(
        await visible(memberPage.getByText('You are now a speaker.', { exact: true }).first(), 6000),
        'the promoted listener gets a notice',
      );
      await shot(memberPage, 'stage-promoted');
      const moveButton = page.getByRole('button', { name: 'Move to audience', exact: true }).first();
      const moveShown = await visible(moveButton, 6000);
      note(moveShown, 'the moderator sees Move to audience on a speaker');
      if (moveShown) {
        await moveButton.click();
        note(
          await visible(
            memberPage.getByRole('button', { name: 'Raise hand', exact: true }).first(),
            8000,
          ),
          'moving to the audience returns the listener controls',
        );
        note(
          await visible(
            memberPage.getByText('You moved to the audience.', { exact: true }).first(),
            6000,
          ),
          'the demoted speaker gets a notice',
        );
        note(
          await visible(page.getByText('Audience · 1', { exact: true }).first(), 6000),
          'the audience count goes back to one',
        );
      }
    }
  } finally {
    if (labGuild?.id) {
      await api(owner.context, 'DELETE', `/api/guilds/${labGuild.id}`).catch(() => undefined);
    }
  }
}
