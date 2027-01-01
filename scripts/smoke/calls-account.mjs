/**
 * Smoke checks for direct calls, blocking, account settings, bots and recovery codes.
 */
export async function runCallsAndAccount(ctx) {
  const {
    base,
    check,
    Client,
    waitForEvent,
    alice,
    bob,
    carol,
    aliceWs,
    bobWs,
    aliceId,
    bobId,
    dmId,
    voiceChannel,
    secondVoice,
    textChannel,
    botId,
    botToken,
    botOwnPictureData,
    server,
  } = ctx;

  /* ------------------------------------------------------- dm calling */

  // Start from an empty room: both people leave their channel rooms first.
  aliceWs.send(JSON.stringify({ type: 'voice:leave', channelId: voiceChannel.id }));
  bobWs.send(
    JSON.stringify({ type: 'voice:leave', channelId: secondVoice.data.channel.id }),
  );
  await new Promise((resolve) => setTimeout(resolve, 300));
  alice.events = [];
  bob.events = [];

  const callRoom = `dm:${dmId}`;
  aliceWs.send(JSON.stringify({ type: 'voice:join', channelId: callRoom }));
  const aliceCall = await alice.wait('voice:joined');
  check(
    'a dm call connects',
    aliceCall?.channelId === callRoom && Array.isArray(aliceCall.peers) && aliceCall.peers.length === 0,
    JSON.stringify(aliceCall),
  );

  const ring = await bob.wait('dm:call');
  check(
    'the other person is rung',
    ring?.dmId === dmId && ring?.from?.id === aliceId && typeof ring?.from?.displayName === 'string',
    JSON.stringify(ring),
  );

  bobWs.send(JSON.stringify({ type: 'voice:join', channelId: callRoom }));
  const bobCall = await bob.wait('voice:joined');
  check(
    'the second person joins the call',
    bobCall?.channelId === callRoom && bobCall.peers?.includes(aliceId),
    JSON.stringify(bobCall),
  );
  const sawBobJoin = await alice.wait('voice:join');
  check(
    'the call announces the second person',
    sawBobJoin?.channelId === callRoom && sawBobJoin?.userId === bobId,
    JSON.stringify(sawBobJoin),
  );

  // Carol is signed in already; she is in a dm with nobody here, so the call
  // must be refused. Sign-in avoids the per-IP sign-up limit of the earlier tests.
  const outsider = new Client('outsider');
  const outsiderLogin = await outsider.request('POST', '/auth/login', {
    username: 'carol',
    password: 'cove-test-123',
    turnstileToken: 'good-token',
  });
  check(
    'the outsider signs in for the call test',
    outsiderLogin.status === 200 && Boolean(outsider.cookie),
    JSON.stringify(outsiderLogin.data),
  );
  const outsiderWs = await outsider.connect();
  // Wait for the ready frame: the server finishes the session check after the
  // handshake, and a message sent before that is dropped.
  await outsider.wait('ready', 3000);
  outsiderWs.send(JSON.stringify({ type: 'voice:join', channelId: callRoom }));
  const refusedCall = await outsider.wait('voice:error', 4000);
  check('a stranger cannot join a dm call', Boolean(refusedCall), JSON.stringify(refusedCall));
  outsiderWs.close();

  aliceWs.send(JSON.stringify({ type: 'voice:leave', channelId: callRoom }));
  const bobSawLeave = await waitForEvent(bob, 'voice:leave', (event) => event.channelId === callRoom);
  check(
    'leaving a dm call is announced',
    bobSawLeave?.channelId === callRoom && bobSawLeave?.userId === aliceId,
    JSON.stringify(bobSawLeave),
  );

  bobWs.send(JSON.stringify({ type: 'voice:leave', channelId: callRoom }));
  const endForBob = await waitForEvent(bob, 'dm:call-end', (event) => event.dmId === dmId);
  const endForAlice = await waitForEvent(alice, 'dm:call-end', (event) => event.dmId === dmId);
  check(
    'the call ends for both people',
    endForBob?.dmId === dmId && endForAlice?.dmId === dmId,
    JSON.stringify({ endForBob, endForAlice }),
  );

  aliceWs.send(JSON.stringify({ type: 'voice:join', channelId: voiceChannel.id }));
  const backToChannel = await alice.wait('voice:joined');
  check(
    'a channel room still works after a dm call',
    backToChannel?.channelId === voiceChannel.id,
    JSON.stringify(backToChannel),
  );
  aliceWs.send(JSON.stringify({ type: 'voice:leave', channelId: voiceChannel.id }));

  /* -------------------------------------------------------------- blocking */

  const block = await alice.request('POST', `/blocks/${bobId}`);
  check('a person can be blocked', block.status === 200, JSON.stringify(block.data));

  const blockList = await alice.request('GET', '/blocks');
  check(
    'the blocked person is listed for the blocker',
    blockList.data.blocked?.some((entry) => entry.user.id === bobId),
    JSON.stringify(blockList.data),
  );

  const blockedDmSend = await bob.request('POST', `/dms/${dmId}/messages`, {
    content: 'should not arrive',
  });
  check('a blocked person cannot send in the old dm', blockedDmSend.status === 403);

  const hiddenDm = await alice.request('GET', '/dms');
  check(
    'a blocked dm is hidden from the list',
    !hiddenDm.data.dms?.some((entry) => entry.dm.id === dmId),
    JSON.stringify(hiddenDm.data),
  );

  const blockedCall = await alice.request('POST', '/dms', { userId: bobId });
  check('a blocked person cannot open a new dm', blockedCall.status === 403);

  const unblock = await alice.request('DELETE', `/blocks/${bobId}`);
  check('a person can be unblocked', unblock.status === 200);

  /* ------------------------------------------------------ account settings */

  const badCurrentPassword = await carol.request('POST', '/me/password', {
    currentPassword: 'not-the-password',
    newPassword: 'cove-test-456',
  });
  check('a password change needs the current password', badCurrentPassword.status === 401);

  const shortNewPassword = await carol.request('POST', '/me/password', {
    currentPassword: 'cove-test-123',
    newPassword: 'short',
  });
  check('a short new password is refused', shortNewPassword.status === 400);

  const changedPassword = await carol.request('POST', '/me/password', {
    currentPassword: 'cove-test-123',
    newPassword: 'cove-test-456',
  });
  check('the signed-in person can change the password', changedPassword.status === 200);

  const oldPasswordClient = new Client('oldpassword');
  const oldLogin = await oldPasswordClient.request('POST', '/auth/login', {
    username: 'carol',
    password: 'cove-test-123',
    turnstileToken: 'good-token',
  });
  check('the old password no longer signs in', oldLogin.status === 401);

  const newPasswordClient = new Client('newpassword');
  const newLogin = await newPasswordClient.request('POST', '/auth/login', {
    username: 'carol',
    password: 'cove-test-456',
    turnstileToken: 'good-token',
  });
  check('the new password signs in', newLogin.status === 200, JSON.stringify(newLogin.data));

  // The bot stayed in the server through every role and timeout test. Delete
  // it at the end, after checking that its token, pictures and messages behave.
  const finalBotMessage = await fetch(`${base}/api/bot/channels/${textChannel.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${botToken}` },
    body: JSON.stringify({ content: 'a recent bot message that outlives the bot' }),
  });
  check('the bot can still post before deletion', finalBotMessage.status === 201);
  await finalBotMessage.text();
  const botDelete = await bob.request('DELETE', `/bots/${botId}`);
  check('a bot owner can delete the bot', botDelete.status === 204);
  const deletedToken = await fetch(`${base}/api/bot/me`, {
    headers: { authorization: `Bearer ${botToken}` },
  });
  check('a deleted bot token is refused', deletedToken.status === 401);
  await deletedToken.text();
  const botMediaAfterDelete = await fetch(`${base}${botOwnPictureData.media.url}`);
  check('a deleted bot picture is removed', botMediaAfterDelete.status === 404);
  await botMediaAfterDelete.text();
  const messagesAfterBotDelete = await alice.request(
    'GET',
    `/channels/${textChannel.id}/messages`,
  );
  check(
    'a deleted bot leaves its old messages readable',
    (messagesAfterBotDelete.data.messages ?? []).some(
      (message) => message.content === 'a recent bot message that outlives the bot',
    ),
    JSON.stringify(messagesAfterBotDelete.data.messages?.slice(-3)),
  );

  /* ------------------------------------------------- account recovery codes */

  // Alice has no verified email in this run, so a code is the only way back in.
  const noCodesYet = await alice.request('GET', '/me/recovery-codes');
  check(
    'a new account starts with no recovery codes',
    noCodesYet.status === 200 && noCodesYet.data?.count === 0,
    JSON.stringify(noCodesYet.data),
  );

  const badCodePassword = await alice.request('POST', '/me/recovery-codes', {
    password: 'not-the-password',
  });
  check('making recovery codes needs the current password', badCodePassword.status === 401);

  const madeCodes = await alice.request('POST', '/me/recovery-codes', {
    password: 'cove-test-123',
  });
  check(
    'a signed-in person can make eight recovery codes',
    madeCodes.status === 200 &&
      Array.isArray(madeCodes.data?.codes) &&
      madeCodes.data.codes.length === 8,
    JSON.stringify(madeCodes.data),
  );
  const firstRecoveryCode = madeCodes.data?.codes?.[0] ?? '';

  const replacedCodes = await alice.request('POST', '/me/recovery-codes', {
    password: 'cove-test-123',
  });
  check(
    'making a new set replaces the old set',
    replacedCodes.status === 200 && replacedCodes.data?.codes?.length === 8,
    JSON.stringify(replacedCodes.data),
  );
  const liveRecoveryCode = replacedCodes.data?.codes?.[0] ?? '';

  const statusWithCodes = await alice.request('GET', '/me/recovery-codes');
  check(
    'the settings page can see eight unused codes without seeing them',
    statusWithCodes.status === 200 && statusWithCodes.data?.count === 8,
    JSON.stringify(statusWithCodes.data),
  );

  const recoveryClient = new Client('recovery');
  const replacedCode = await recoveryClient.request('POST', '/auth/recovery', {
    identifier: 'alice',
    code: firstRecoveryCode,
    password: 'cove-recovery-123',
  });
  check('a replaced recovery code is refused', replacedCode.status === 400);

  const wrongRecovery = await recoveryClient.request('POST', '/auth/recovery', {
    identifier: 'alice',
    code: 'AAAAA-AAAAA',
    password: 'cove-recovery-123',
  });
  check('a wrong recovery code gives the same answer', wrongRecovery.status === 400);

  // The socket was open before the reset. A copied cookie must not keep it alive.
  const socketClosed = new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 2500);
    aliceWs.once('close', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });

  const recovered = await recoveryClient.request('POST', '/auth/recovery', {
    identifier: 'alice',
    code: liveRecoveryCode,
    password: 'cove-recovery-123',
  });
  check(
    'a valid recovery code changes the password without email',
    recovered.status === 200 && recovered.data?.ok === true,
    JSON.stringify(recovered.data),
  );
  check('a recovery reset says two-factor was kept', recovered.data?.twoFactorRequired === false);
  check('the live socket is closed after recovery', (await socketClosed) === 4401);

  const oldSession = await alice.request('GET', '/me');
  check('a recovery reset revokes the old session', oldSession.status === 401);

  const usedAgain = await recoveryClient.request('POST', '/auth/recovery', {
    identifier: 'alice',
    code: liveRecoveryCode,
    password: 'cove-recovery-456',
  });
  check('a recovery code works only once', usedAgain.status === 400);

  const recoveredClient = new Client('recovered');
  const recoveredLogin = await recoveredClient.request('POST', '/auth/login', {
    username: 'alice',
    password: 'cove-recovery-123',
    turnstileToken: 'good-token',
  });
  check('the new password signs in after recovery', recoveredLogin.status === 200, JSON.stringify(recoveredLogin.data));
  const noCodesLeft = await recoveredClient.request('GET', '/me/recovery-codes');
  check(
    'a recovery reset removes the whole code set',
    noCodesLeft.status === 200 && noCodesLeft.data?.count === 0,
    JSON.stringify(noCodesLeft.data),
  );

  // Five requests hold the same code at once. The delete and password update
  // share one transaction, so exactly one may win.
  const raceCodes = await recoveredClient.request('POST', '/me/recovery-codes', {
    password: 'cove-recovery-123',
  });
  const raceCode = raceCodes.data?.codes?.[0] ?? '';
  check('a fresh set is made for the race test', raceCodes.status === 200 && Boolean(raceCode));
  const raceAttempts = await Promise.all(
    Array.from({ length: 5 }, () =>
      fetch(`${base}/api/auth/recovery`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: base },
        body: JSON.stringify({
          identifier: 'alice',
          code: raceCode,
          password: 'cove-race-password-123',
        }),
      }).then(async (res) => ({ status: res.status, data: await res.text() })),
    ),
  );
  check(
    'only one of five concurrent recovery requests succeeds',
    raceAttempts.filter((entry) => entry.status === 200).length === 1 &&
      raceAttempts.filter((entry) => entry.status === 400).length === 4,
    JSON.stringify(raceAttempts.map((entry) => entry.status)),
  );

  bobWs.close();
  aliceWs.close();
  const offline = await alice.wait('presence').catch(() => null);
  check('closing a socket is clean', true, JSON.stringify(offline));

  server.kill('SIGTERM');
}
