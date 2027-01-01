/**
 * Smoke checks for sign-up, sign-in guards, starter data, invites, live
 * sockets, channel messages, attachments and pins.
 */
export async function runChat(ctx) {
  const { base, check, Client, upload } = ctx;

  const publicConfig = await fetch(`${base}/api/config`);
  const configBody = await publicConfig.json();
  check('public config exposes the turnstile site key', configBody.turnstileSiteKey === 'test-site-key');

  const noBot = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ username: 'botless', displayName: 'Bot', password: 'cove-test-123' }),
  });
  check('sign-up without the bot check is refused', noBot.status === 400);
  await noBot.text();

  const badBot = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({
      username: 'badbot',
      displayName: 'Bot',
      password: 'cove-test-123',
      turnstileToken: 'wrong-token',
    }),
  });
  check('sign-up with a bad bot token is refused', badBot.status === 400);
  await badBot.text();

  const alice = new Client('alice');
  const bob = new Client('bob');

  const reg = await alice.request('POST', '/auth/register', {
    username: 'alice',
    displayName: 'Alice',
    password: 'cove-test-123',
    turnstileToken: 'good-token',
  });
  check('register returns 201', reg.status === 201, JSON.stringify(reg.data));
  check('session cookie set', alice.cookie.startsWith('cove_session='));

  const regBob = await bob.request('POST', '/auth/register', {
    username: 'bob',
    displayName: 'Bob',
    password: 'cove-test-123',
    turnstileToken: 'good-token',
  });
  check('second register returns 201', regBob.status === 201);

  const unauth = await fetch(`${base}/api/bootstrap`);
  check('bootstrap without a session is 401', unauth.status === 401);
  await unauth.text();

  // An old Windows shell gets a clear update message, not a wrong-password
  // answer it can never fix.
  const oldDesktop = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': 'CoveDesktop/1.0.9', origin: base },
    body: JSON.stringify({
      username: 'alice',
      password: 'cove-test-123',
      turnstileToken: 'good-token',
    }),
  });
  const oldDesktopBody = await oldDesktop.json();
  check(
    'an old desktop build is told to update',
    oldDesktop.status === 426 && /update to 1\.0\.11/i.test(String(oldDesktopBody.error)),
    JSON.stringify(oldDesktopBody),
  );

  const gifUnauth = await fetch(`${base}/api/gifs/trending`);
  check('GIF search needs a session', gifUnauth.status === 401);
  await gifUnauth.text();

  const boot = await alice.request('GET', '/bootstrap');
  check('bootstrap returns a starter server', boot.data.guilds?.length === 1);
  const guild = boot.data.guilds[0];
  const textChannel = guild.channels.find((channel) => channel.type === 'text');
  const voiceChannel = guild.channels.find((channel) => channel.type === 'voice');
  check('starter server has text and voice channels', Boolean(textChannel && voiceChannel));
  check('bootstrap includes channel metadata', typeof boot.data.channelMeta === 'object');
  check('starter server has an invite code', Boolean(guild.inviteCode));

  const preview = await bob.request('GET', `/invites/${guild.inviteCode}`);
  check(
    'an invite preview shows the name and size',
    preview.status === 200 &&
      preview.data.guild?.name === guild.name &&
      preview.data.guild?.memberCount === 1 &&
      preview.data.alreadyMember === false,
    JSON.stringify(preview.data),
  );
  check(
    'an invite preview never lists members',
    !JSON.stringify(preview.data).includes('members'),
  );

  const missingPreview = await bob.request('GET', '/invites/notacode');
  check('an unknown invite preview is 404', missingPreview.status === 404);

  const join = await bob.request('POST', `/invites/${guild.inviteCode}`);
  check('invite join works', join.status === 200 && join.data.guild.id === guild.id);

  const joinAgain = await bob.request('POST', `/invites/${guild.inviteCode}`);
  check(
    'joining twice is harmless',
    joinAgain.status === 200 &&
      joinAgain.data.guild.members.filter((member) => member.id === regBob.data.user.id).length === 1,
  );

  const aliceWs = await alice.connect();
  const bobWs = await bob.connect();
  const ready = await bob.wait('ready');
  check('realtime ready frame arrives', Boolean(ready));
  const regionsFrame = await bob.wait('ready:regions');
  check(
    'region view follows the first frame',
    Boolean(regionsFrame) && Array.isArray(regionsFrame.voice),
  );

  // Alice should see Bob come online.
  const presence = await alice.wait('presence');
  check('presence is broadcast', presence?.userId === regBob.data.user.id, JSON.stringify(presence));

  const sent = await alice.request('POST', `/channels/${textChannel.id}/messages`, {
    content: 'hello **cove**',
    id: 'smoke-message-1',
  });
  check('message posts', sent.status === 201 && sent.data.message.content === 'hello **cove**');
  const created = await bob.wait('message:create');
  check('message is pushed to the other client', created?.message?.id === 'smoke-message-1');
  check(
    'a pushed message does not carry private account fields',
    !['email', 'stripeCustomerId', 'stripeSubscriptionId'].some(
      (key) => key in (created?.author ?? {}),
    ),
    JSON.stringify(created?.author),
  );

  const edit = await alice.request('PATCH', '/messages/smoke-message-1', { content: 'edited line' });
  check('message edits', edit.status === 200 && edit.data.message.editedAt !== null);
  const edited = await bob.wait('message:update');
  check('edit is pushed', edited?.message?.content === 'edited line');
  await alice.wait('message:update');

  const react = await bob.request('POST', '/messages/smoke-message-1/reactions', { emoji: '🔥' });
  check('reaction toggles on', react.status === 200 && react.data.message.reactions['🔥']?.length === 1);
  const reacted = await alice.wait('message:update');
  check('reaction is pushed', Boolean(reacted?.message?.reactions?.['🔥']));

  const noDelete = await bob.request('DELETE', '/messages/smoke-message-1');
  check('members cannot delete another user message', noDelete.status === 403);

  const history = await bob.request('GET', `/channels/${textChannel.id}/messages`);
  // The first text channel is #welcome, which also holds the join greeting.
  check(
    'history returns the message',
    history.data.messages?.some((message) => message.id === 'smoke-message-1') === true,
  );

  /* ----------------------------------------------------------- attachments */

  const notes = await upload(
    alice,
    'file',
    Buffer.from('quarterly numbers'),
    'text/plain',
    'notes.txt',
  );
  check(
    'a text file uploads with its name',
    notes.status === 201 && notes.data?.media?.name === 'notes.txt',
    JSON.stringify(notes.data),
  );
  const dataFile = await upload(
    alice,
    'file',
    Buffer.from('{"a":1}'),
    'application/json',
    'data.json',
  );
  check(
    'a JSON file is an attachment, not a dead body',
    dataFile.status === 201 && dataFile.data?.media?.name === 'data.json',
    JSON.stringify(dataFile.data),
  );
  const csvFile = await upload(alice, 'file', Buffer.from('a,b\n1,2'), 'text/csv', 'rows.csv');
  const withFiles = await alice.request('POST', `/channels/${textChannel.id}/messages`, {
    content: 'three files',
    id: 'smoke-files-1',
    mediaIds: [notes.data.media.id, dataFile.data.media.id, csvFile.data.media.id],
  });
  const filesMessage = withFiles.data?.message;
  check(
    'a message carries three files in order',
    withFiles.status === 201 &&
      filesMessage?.attachments?.length === 3 &&
      filesMessage.attachments[0]?.name === 'notes.txt' &&
      filesMessage.attachments[1]?.name === 'data.json' &&
      filesMessage.attachments[2]?.type === 'file' &&
      filesMessage.attachments[2]?.name === 'rows.csv',
    JSON.stringify(filesMessage?.attachments),
  );

  const withFilesHistory = await alice.request('GET', `/channels/${textChannel.id}/messages`);
  const storedFiles = withFilesHistory.data.messages?.find((one) => one.id === 'smoke-files-1');
  check(
    'every file comes back on the stored message',
    storedFiles?.attachments?.length === 3 && storedFiles.attachments[0]?.size === 17,
    JSON.stringify(storedFiles?.attachments),
  );

  const anonFile = await fetch(`${base}${notes.data.media.url}`);
  check('an attached file needs a signed-in reader', anonFile.status === 401);
  const downloaded = await fetch(`${base}${notes.data.media.url}`, {
    headers: { cookie: alice.cookie },
  });
  check(
    'an attached file arrives as a download',
    downloaded.status === 200 &&
      downloaded.headers.get('content-type') === 'application/octet-stream' &&
      (downloaded.headers.get('content-disposition') ?? '').includes('notes.txt'),
    `${downloaded.status} ${downloaded.headers.get('content-type')} ${downloaded.headers.get('content-disposition')}`,
  );

  const fileReaction = await bob.request('POST', '/messages/smoke-files-1/reactions', {
    emoji: '🔥',
  });
  check(
    'a reaction keeps every file and its type',
    fileReaction.status === 200 &&
      fileReaction.data.message?.attachments?.length === 3 &&
      fileReaction.data.message.attachments[0]?.name === 'notes.txt' &&
      fileReaction.data.message.attachments[2]?.name === 'rows.csv',
    JSON.stringify(fileReaction.data.message?.attachments),
  );

  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const mixedImage = await upload(alice, 'message', pngBytes, 'image/png');
  const mixed = await alice.request('POST', `/channels/${textChannel.id}/messages`, {
    content: 'mixed',
    id: 'smoke-mixed-1',
    mediaIds: [mixedImage.data.media.id, notes.data.media.id],
  });
  check(
    'a picture and a file keep their order',
    mixed.status === 201 &&
      mixed.data.message?.attachments?.[0]?.type === 'image' &&
      (mixed.data.message.attachments[0]?.size ?? 0) > 0 &&
      mixed.data.message.attachments[1]?.type === 'file',
    JSON.stringify(mixed.data.message?.attachments),
  );

  const capFiles = [];
  for (const number of [1, 2, 3]) {
    capFiles.push(
      await upload(alice, 'file', Buffer.from(`cap ${number}`), 'text/plain', `cap-${number}.txt`),
    );
  }
  const sixFiles = [notes, dataFile, csvFile, mixedImage, ...capFiles].map(
    (one) => one.data.media.id,
  );
  const sixMessage = await alice.request('POST', `/channels/${textChannel.id}/messages`, {
    content: 'six files',
    id: 'smoke-six-1',
    mediaIds: sixFiles,
  });
  check(
    'six files in one message are refused',
    sixMessage.status === 400,
    JSON.stringify(sixMessage.data),
  );

  const foreignMedia = await bob.request('POST', `/channels/${textChannel.id}/messages`, {
    content: 'not mine',
    id: 'smoke-foreign-1',
    mediaIds: [notes.data.media.id],
  });
  check(
    'a file must belong to its sender',
    foreignMedia.status === 400,
    JSON.stringify(foreignMedia.data),
  );

  const read = await bob.request('POST', `/channels/${textChannel.id}/read`, { at: Date.now() });
  check('read marker saves', read.status === 200);

  /* ------------------------------------------------------------------ pins */

  const pinTarget = await alice.request('POST', `/channels/${textChannel.id}/messages`, {
    content: 'keep this rule close',
    id: 'smoke-pin-1',
  });
  check('a message can be prepared for pinning', pinTarget.status === 201);

  const memberPin = await bob.request('PUT', '/messages/smoke-pin-1/pin');
  check('a plain member cannot pin', memberPin.status === 403);

  const ownerPin = await alice.request('PUT', '/messages/smoke-pin-1/pin');
  check(
    'the owner can pin',
    ownerPin.status === 200 && ownerPin.data.message?.pinned === true,
    JSON.stringify(ownerPin.data),
  );
  const pinEvent = await alice.wait('message:pin');
  check('a pin is pushed to the channel', pinEvent?.messageId === 'smoke-pin-1');

  const duplicatePin = await alice.request('PUT', '/messages/smoke-pin-1/pin');
  const pinnedList = await alice.request('GET', `/channels/${textChannel.id}/pins`);
  check(
    'a duplicate pin is harmless',
    duplicatePin.status === 200 &&
      pinnedList.status === 200 &&
      pinnedList.data.pins?.filter((one) => one.id === 'smoke-pin-1').length === 1,
    JSON.stringify(pinnedList.data),
  );

  const unpin = await alice.request('DELETE', '/messages/smoke-pin-1/pin');
  const emptyPins = await alice.request('GET', `/channels/${textChannel.id}/pins`);
  check(
    'the owner can unpin',
    unpin.status === 200 &&
      emptyPins.status === 200 &&
      emptyPins.data.pins?.every((one) => one.id !== 'smoke-pin-1'),
  );

  const repin = await alice.request('PUT', '/messages/smoke-pin-1/pin');
  check('a message can be pinned again', repin.status === 200);
  const removePinned = await alice.request('DELETE', '/messages/smoke-pin-1');
  const afterPinDelete = await alice.request('GET', `/channels/${textChannel.id}/pins`);
  check(
    'deleting a message removes its pin',
    removePinned.status === 200 &&
      afterPinDelete.status === 200 &&
      afterPinDelete.data.pins?.every((one) => one.id !== 'smoke-pin-1'),
  );

  const privateGuild = await alice.request('POST', '/guilds', { name: 'Pin private' });
  const privateChannel = privateGuild.data.guild?.channels?.find((one) => one.type === 'text');
  const hiddenPins = await bob.request('GET', `/channels/${privateChannel?.id}/pins`);
  check('a hidden channel hides its pins', hiddenPins.status === 404);

  ctx.alice = alice;
  ctx.bob = bob;
  ctx.aliceWs = aliceWs;
  ctx.bobWs = bobWs;
  ctx.reg = reg;
  ctx.regBob = regBob;
  ctx.guild = guild;
  ctx.textChannel = textChannel;
  ctx.voiceChannel = voiceChannel;
  ctx.notes = notes;
}
