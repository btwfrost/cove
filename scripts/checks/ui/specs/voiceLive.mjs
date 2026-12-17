import { STAMP, note, skip, visible, hidden, until, api } from '../harness.mjs';

const FAKE_MEDIA = () => {
  const media = navigator.mediaDevices;
  if (!media) return;
  const fake = async () => {
    const AudioCtor = window.AudioContext || window.webkitAudioContext;
    const audio = new AudioCtor();
    window.__coveFakeAudio = audio;
    return audio.createMediaStreamDestination().stream;
  };
  Object.defineProperty(media, 'getUserMedia', { configurable: true, value: fake });
};

function stageFor(page, voiceChannel) {
  return page
    .locator('div.max-w-2xl')
    .filter({ has: page.getByRole('heading', { name: voiceChannel.name, exact: true }) })
    .first();
}

async function openChannelPage(browser, storageState, ctx) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    storageState,
  });
  await context.addInitScript(FAKE_MEDIA);
  const page = await context.newPage();
  await page.goto(ctx.channelUrl, { waitUntil: 'domcontentloaded' });
  await visible(page.getByRole('heading', { name: ctx.channel.name }).first(), 20000);
  return { context, page };
}

async function enterVoice(page, voiceChannel) {
  // The sidebar button name gains an occupant count while a call is open.
  const voiceButton = page.getByRole('button', { name: voiceChannel.name }).first();
  if (!(await visible(voiceButton, 10000))) return false;
  // Clicking a voice channel in the sidebar opens its stage and joins it.
  await voiceButton.click();
  const leave = page.getByRole('button', { name: 'Leave', exact: true }).first();
  if (await visible(leave, 8000)) return true;
  const joinButton = page.getByRole('button', { name: 'Join voice', exact: true }).first();
  if (await visible(joinButton, 3000)) {
    await joinButton.click();
    return visible(leave, 12000);
  }
  return false;
}

async function inviteCodeFor(ownerContext, guild) {
  if (guild.inviteCode) return guild.inviteCode;
  const settings = await api(ownerContext, 'GET', `/api/guilds/${guild.id}/settings`);
  return settings.body?.invites?.[0]?.code ?? null;
}

export async function checkLiveVoice(ctx) {
  const { browser, owner, member, guild } = ctx;
  const voiceResult = await api(owner.context, 'POST', `/api/guilds/${guild.id}/channels`, {
    name: `Live Voice ${STAMP}`,
    type: 'voice',
  });
  const voiceChannel = voiceResult.body?.channel;
  note(
    voiceResult.status === 201 && Boolean(voiceChannel),
    'a voice channel exists for the live voice UI check',
  );
  if (!voiceChannel) {
    skip('live voice UI checks', 'the voice channel was not created');
    return;
  }

  const ownerCall = await openChannelPage(browser, await owner.context.storageState(), ctx);
  const memberCall = await openChannelPage(browser, await member.context.storageState(), ctx);
  const ownerPage = ownerCall.page;
  const memberPage = memberCall.page;
  const ownerStage = stageFor(ownerPage, voiceChannel);
  const memberStage = stageFor(memberPage, voiceChannel);
  let operatorContext = null;
  let memberKicked = false;
  let memberRejoined = true;
  let memberSuspended = false;

  try {
    const ownerHeading = await visible(
      ownerPage.getByRole('heading', { name: ctx.channel.name }).first(),
      20000,
    );
    const memberHeading = await visible(
      memberPage.getByRole('heading', { name: ctx.channel.name }).first(),
      20000,
    );
    note(
      ownerHeading && memberHeading,
      'two browser pages open the server channel for live voice checks',
    );

    if (!ownerHeading || !memberHeading) {
      skip('live voice UI checks', 'the channel pages did not open');
      return;
    }

    const ownerInCall = await enterVoice(ownerPage, voiceChannel);
    note(ownerInCall, 'the owner joins the voice channel in the browser');
    const memberInCall = await enterVoice(memberPage, voiceChannel);
    note(memberInCall, 'the second person joins the same voice channel in the browser');
    if (!ownerInCall || !memberInCall) {
      skip('live voice UI checks', 'both browser pages did not join the voice channel');
      return;
    }

    note(
      await visible(ownerStage.getByText(member.displayName, { exact: false }).first(), 12000),
      'the owner sees the second person in the voice stage',
    );
    note(
      await visible(memberStage.getByText(owner.displayName, { exact: false }).first(), 10000),
      'the second person sees the owner in the voice stage',
    );
    note(
      await visible(ownerPage.getByText(`Voice · ${voiceChannel.name}`, { exact: true }).first(), 8000),
      'the owner voice dock names the joined channel',
    );
    note(
      await visible(
        memberPage.getByText(`Voice · ${voiceChannel.name}`, { exact: true }).first(),
        8000,
      ),
      'the second person voice dock names the joined channel',
    );

    // Normal leave from the voice dock.
    await memberPage.getByRole('button', { name: 'Disconnect', exact: true }).first().click();
    note(
      await hidden(ownerStage.getByText(member.displayName, { exact: false }).first(), 8000),
      'a normal leave removes the second person from the owner stage',
    );
    note(
      await visible(ownerPage.getByRole('button', { name: 'Disconnect', exact: true }).first(), 5000),
      'the owner stays in the call after a normal leave',
    );
    note(
      await hidden(memberPage.getByRole('button', { name: 'Disconnect', exact: true }).first(), 8000),
      'the second person leaves the call after Disconnect',
    );
    note(
      await visible(memberPage.getByRole('button', { name: 'Join voice', exact: true }).first(), 8000),
      'the second person can join the voice channel again',
    );

    // Rejoin, then kick the member while both are in voice.
    await memberPage.getByRole('button', { name: 'Join voice', exact: true }).first().click();
    note(
      await visible(memberPage.getByRole('button', { name: 'Leave', exact: true }).first(), 15000),
      'the second person rejoins the voice call',
    );
    note(
      await visible(ownerStage.getByText(member.displayName, { exact: false }).first(), 12000),
      'the owner sees the second person after the rejoin',
    );

    const kicked = await api(
      owner.context,
      'DELETE',
      `/api/guilds/${guild.id}/members/${member.user.id}`,
    );
    memberKicked = kicked.status === 200;
    note(memberKicked, 'the owner kicks the second person while both are in voice', String(kicked.status));
    if (memberKicked) {
      note(
        await hidden(ownerStage.getByText(member.displayName, { exact: false }).first(), 10000),
        'kicking removes the second person from the owner voice stage',
      );
      note(
        await visible(
          ownerPage.getByRole('button', { name: 'Disconnect', exact: true }).first(),
          5000,
        ),
        'the owner stays in the call after the kick',
      );
      note(
        await visible(
          memberPage.getByText('A moderator removed you from the call.', { exact: true }).first(),
          10000,
        ),
        'the kicked person sees the moderator removal notice',
      );
      note(
        await hidden(
          memberPage.getByRole('button', { name: 'Disconnect', exact: true }).first(),
          8000,
        ),
        'the kicked person leaves the call',
      );

      // Put the member back in the guild so later checks and cleanup see a
      // complete workspace.
      const invite = await inviteCodeFor(owner.context, guild);
      if (invite) {
        const rejoined = await api(member.context, 'POST', `/api/invites/${invite}`);
        memberRejoined = rejoined.status === 200;
        note(memberRejoined, 'the kicked person can join the server again', String(rejoined.status));
      } else {
        memberRejoined = false;
        skip('re-invite after kick', 'no invite code was available');
      }
      if (memberRejoined) {
        memberKicked = false;
        await memberPage.goto(ctx.channelUrl, { waitUntil: 'domcontentloaded' });
        const back = await visible(
          memberPage.getByRole('heading', { name: ctx.channel.name }).first(),
          20000,
        );
        note(back, 'the second person opens the server channel again after the kick');
        if (back) {
          const rejoinedCall = await enterVoice(memberPage, voiceChannel);
          note(rejoinedCall, 'the second person rejoins voice for the suspension check');
        }
      }
    } else {
      skip('kick live voice checks', 'the kick request failed');
    }

    // Operator suspension while both are in voice, when operator access exists.
    if (!ctx.operator?.username || !ctx.operator?.password) {
      skip('operator suspension live voice check', 'no operator credentials in this environment');
    } else if (!(await visible(ownerStage.getByText(member.displayName, { exact: false }).first(), 5000))) {
      skip('operator suspension live voice check', 'the second person is not in the call');
    } else {
      operatorContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const login = await api(operatorContext, 'POST', '/api/auth/login', {
        username: ctx.operator.username,
        password: ctx.operator.password,
      });
      note(login.status === 200, 'the operator signs in for the live voice check', String(login.status));
      if (login.status === 200) {
        const suspended = await api(
          operatorContext,
          'POST',
          `/api/admin/users/${member.user.id}/suspend`,
          { reason: 'Live voice UI check', durationHours: 1 },
        );
        memberSuspended = suspended.status === 200;
        note(memberSuspended, 'the operator suspends the person in the voice call', String(suspended.status));
        if (memberSuspended) {
          note(
            await hidden(ownerStage.getByText(member.displayName, { exact: false }).first(), 10000),
            'suspension removes the second person from the owner voice stage',
          );
          note(
            await visible(
              ownerPage.getByRole('button', { name: 'Disconnect', exact: true }).first(),
              5000,
            ),
            'the owner stays in the call after the suspension',
          );
          note(
            await hidden(
              memberPage.getByRole('button', { name: 'Disconnect', exact: true }).first(),
              8000,
            ),
            'the suspended person leaves the call UI',
          );
          note(
            await visible(
              memberPage.getByRole('heading', { name: 'Welcome back!', exact: true }).first(),
              10000,
            ),
            'the suspended person sees the sign-in screen',
          );
        }
      }
    }
  } finally {
    if (memberSuspended && operatorContext) {
      await api(operatorContext, 'POST', `/api/admin/users/${member.user.id}/unsuspend`).catch(
        () => undefined,
      );
    }
    if (memberSuspended) {
      await api(member.context, 'POST', '/api/auth/login', {
        username: member.username,
        password: member.password,
      }).catch(() => undefined);
    }
    if (memberKicked && !memberRejoined) {
      const invite = await inviteCodeFor(owner.context, guild).catch(() => null);
      if (invite) await api(member.context, 'POST', `/api/invites/${invite}`).catch(() => undefined);
    }
    if (operatorContext) await operatorContext.close().catch(() => undefined);
    await memberCall.context.close().catch(() => undefined);
    await ownerCall.context.close().catch(() => undefined);
  }
}
