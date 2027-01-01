/**
 * Smoke checks for friends, direct messages, profile text and two-factor login.
 */
import { codeFor } from '../../server/totp.mjs';

export async function runSocial(ctx) {
  const { base, check, Client, upload, alice, bob, reg, regBob, notes } = ctx;

  /* ------------------------------------------------------------- friends */

  const search = await alice.request('GET', '/users/search?q=bo');
  check(
    'user search finds a username',
    search.data.users?.some((u) => u.username === 'bob' && u.relation === 'none'),
    JSON.stringify(search.data),
  );

  const ask = await alice.request('POST', '/friends/request', { username: 'bob' });
  check('friend request is created', ask.status === 201, JSON.stringify(ask.data));
  const incomingEvent = await bob.wait('friend:request');
  check('friend request is pushed', incomingEvent?.user?.username === 'alice');

  const again = await alice.request('POST', '/friends/request', { username: 'bob' });
  check('a second request is refused', again.status === 409);

  const bobFriends = await bob.request('GET', '/friends');
  check(
    'incoming request is listed',
    bobFriends.data.incoming?.some((entry) => entry.user.username === 'alice'),
  );

  const accept = await bob.request('POST', '/friends/accept', { userId: reg.data.user.id });
  check(
    'friend request is accepted',
    accept.status === 200 && accept.data.friend?.username === 'alice',
    JSON.stringify(accept.data),
  );
  const accepted = await alice.wait('friend:accept');
  check('acceptance is pushed', accepted?.user?.username === 'alice');

  const friendSearch = await alice.request('GET', '/users/search?q=bob');
  check(
    'search now reports the friendship',
    friendSearch.data.users?.find((u) => u.username === 'bob')?.relation === 'friend',
  );

  /* ----------------------------------------------------- direct messages */

  const carol = new Client('carol');
  const regCarol = await carol.request('POST', '/auth/register', {
    username: 'carol',
    displayName: 'Carol',
    password: 'cove-test-123',
    turnstileToken: 'good-token',
  });
  check('third account registers', regCarol.status === 201, JSON.stringify(regCarol.data));

  const outsiderFile = await fetch(`${base}${notes.data.media.url}`, {
    headers: { cookie: carol.cookie },
  });
  check(
    'a signed-in outsider cannot read a channel file',
    outsiderFile.status === 403 || outsiderFile.status === 404,
    String(outsiderFile.status),
  );

  const blocked = await carol.request('POST', '/dms', { userId: reg.data.user.id });
  check('a stranger cannot open a dm', blocked.status === 403);

  const dmOpen = await alice.request('POST', '/dms', { userId: regBob.data.user.id });
  check(
    'friends can open a dm',
    dmOpen.status === 201 && dmOpen.data.dm?.peer?.username === 'bob',
    JSON.stringify(dmOpen.data),
  );
  const dmId = dmOpen.data.dm.id;
  const dmEvent = await bob.wait('dm:create');
  check('the open dm is pushed to the other side', dmEvent?.dm?.id === dmId);
  check(
    'a pushed dm does not carry private account fields',
    !['email', 'stripeCustomerId', 'stripeSubscriptionId'].some(
      (key) => key in (dmEvent?.peer ?? {}),
    ),
    JSON.stringify(dmEvent?.peer),
  );

  const dmSent = await alice.request('POST', `/dms/${dmId}/messages`, { content: 'hey bob' });
  check('dm message posts', dmSent.status === 201 && dmSent.data.message.content === 'hey bob');
  const dmPushed = await bob.wait('dm:create');
  check('dm message is pushed', dmPushed?.message?.content === 'hey bob');

  const dmListBob = await bob.request('GET', '/dms');
  check(
    'dm list shows the conversation',
    dmListBob.data.dms?.some((entry) => entry.dm.id === dmId) === true,
  );
  check(
    'dm list counts it as unread',
    (dmListBob.data.dms?.find((entry) => entry.dm.id === dmId)?.unread ?? 0) >= 1,
  );

  const dmHistory = await bob.request('GET', `/dms/${dmId}/messages`);
  check('dm history returns the message', dmHistory.data.messages?.length === 1);

  const dmEdit = await alice.request('PATCH', `/dms/${dmId}/messages/${dmSent.data.message.id}`, {
    content: 'hey bob!',
  });
  check('dm message edits', dmEdit.status === 200 && dmEdit.data.message.editedAt !== null);
  await bob.wait('dm:update');

  const dmRead = await bob.request('POST', `/dms/${dmId}/read`, { at: Date.now() });
  check('dm read marker saves', dmRead.status === 200);

  const strangerPost = await carol.request('POST', `/dms/${dmId}/messages`, { content: 'nope' });
  check('a stranger cannot post in a dm', strangerPost.status === 404);

  const dmDelete = await alice.request('DELETE', `/dms/${dmId}/messages/${dmSent.data.message.id}`);
  check('dm message deletes', dmDelete.status === 200);
  await bob.wait('dm:delete');

  const dmOne = await upload(alice, 'file', Buffer.from('one'), 'text/plain', 'dm-one.txt');
  const dmTwo = await upload(alice, 'file', Buffer.from('two'), 'text/plain', 'dm-two.txt');
  const dmFiles = await alice.request('POST', `/dms/${dmId}/messages`, {
    content: 'two dm files',
    mediaIds: [dmOne.data.media.id, dmTwo.data.media.id],
  });
  check(
    'a dm carries two files in order',
    dmFiles.status === 201 &&
      dmFiles.data.message?.attachments?.length === 2 &&
      dmFiles.data.message.attachments[0]?.name === 'dm-one.txt' &&
      dmFiles.data.message.attachments[1]?.name === 'dm-two.txt',
    JSON.stringify(dmFiles.data.message?.attachments),
  );
  const dmFilesHistory = await bob.request('GET', `/dms/${dmId}/messages`);
  const storedDmFiles = dmFilesHistory.data.messages?.find((one) => one.id === dmFiles.data.message.id);
  check(
    'a dm reader sees both files',
    storedDmFiles?.attachments?.length === 2 && storedDmFiles.attachments[1]?.name === 'dm-two.txt',
    JSON.stringify(storedDmFiles?.attachments),
  );

  /* ------------------------------------------------------- customisation */

  const styled = await alice.request('PATCH', '/me', { accent: '#7c9cff', bio: 'hello there' });
  check(
    'accent and bio save',
    styled.data.user?.accent === '#7c9cff' && styled.data.user?.bio === 'hello there',
    JSON.stringify(styled.data),
  );
  const me = await alice.request('GET', '/me');
  check('me reports the two factor state', typeof me.data.user?.twoFactorEnabled === 'boolean');

  /* ---------------------------------------------------------- two factor */

  const totpStep = 30_000;
  const totpAt = Date.now();
  const setup = await alice.request('POST', '/2fa/setup', { password: 'cove-test-123' });
  check(
    'two factor setup returns a secret and codes',
    setup.status === 200 &&
      typeof setup.data.secret === 'string' &&
      setup.data.recoveryCodes?.length === 8,
    JSON.stringify(setup.data).slice(0, 120),
  );

  const wrongEnable = await alice.request('POST', '/2fa/enable', { code: '000000' });
  check('two factor enable refuses a wrong code', wrongEnable.status === 400);

  const enable = await alice.request('POST', '/2fa/enable', {
    code: codeFor(setup.data.secret, totpAt),
  });
  check('two factor turns on', enable.status === 200 && enable.data.twoFactorEnabled === true);

  const challengeLogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({
      username: 'alice',
      password: 'cove-test-123',
      turnstileToken: 'good-token',
    }),
  });
  const challengeBody = await challengeLogin.json();
  check(
    'login asks for the code instead of setting a cookie',
    challengeLogin.status === 200 &&
      challengeBody.twoFactor === true &&
      challengeLogin.headers.get('set-cookie') === null,
    JSON.stringify(challengeBody),
  );

  const badSecond = await fetch(`${base}/api/auth/2fa`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ challenge: challengeBody.challenge, code: '000000' }),
  });
  check('a wrong second factor is refused', badSecond.status === 401);
  await badSecond.text();

  const goodSecond = await fetch(`${base}/api/auth/2fa`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({
      challenge: challengeBody.challenge,
      code: codeFor(setup.data.secret, totpAt + totpStep),
    }),
  });
  check(
    'a correct second factor signs in',
    goodSecond.status === 200 &&
      (goodSecond.headers.get('set-cookie') ?? '').startsWith('cove_session='),
  );
  await goodSecond.text();

  const recoveryLogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({
      username: 'alice',
      password: 'cove-test-123',
      turnstileToken: 'good-token',
    }),
  });
  const recoveryChallenge = await recoveryLogin.json();

  const recoveryUse = await fetch(`${base}/api/auth/2fa`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({
      challenge: recoveryChallenge.challenge,
      code: setup.data.recoveryCodes[0],
    }),
  });
  check('a recovery code signs in', recoveryUse.status === 200);
  await recoveryUse.text();

  const reuseLogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({
      username: 'alice',
      password: 'cove-test-123',
      turnstileToken: 'good-token',
    }),
  });
  const reuseChallenge = await reuseLogin.json();
  const reuse = await fetch(`${base}/api/auth/2fa`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({
      challenge: reuseChallenge.challenge,
      code: setup.data.recoveryCodes[0],
    }),
  });
  check('a used recovery code is refused', reuse.status === 401);
  await reuse.text();

  const disable = await alice.request('POST', '/2fa/disable', {
    password: 'cove-test-123',
    code: setup.data.recoveryCodes[1] ?? setup.data.recoveryCodes[0],
  });
  check(
    'two factor can be turned off',
    disable.status === 200 && disable.data.twoFactorEnabled === false,
    JSON.stringify(disable.data),
  );

  ctx.carol = carol;
  ctx.dmId = dmId;
}
