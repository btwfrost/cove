/**
 * Smoke checks for image media, bot and user pictures, server settings,
 * invites and contact messages.
 */
export async function runAssetsAndSettings(ctx) {
  const {
    base,
    check,
    upload,
    alice,
    bob,
    dave,
    guild,
    textChannel,
    botId,
    botToken,
  } = ctx;

  /* ------------------------------------ images, server settings and contact */

  const PNG_1PX =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const png = Buffer.from(PNG_1PX, 'base64');

  const avatar = await upload(alice, 'avatar', png, 'image/png');
  check(
    'a PNG avatar uploads',
    avatar.status === 201 && Boolean(avatar.data?.media?.id),
    JSON.stringify(avatar.data),
  );

  const mediaRes = await fetch(`${base}${avatar.data.media.url}`);
  const mediaBytes = Buffer.from(await mediaRes.arrayBuffer());
  check(
    'the avatar comes back byte for byte',
    mediaRes.status === 200 && mediaBytes.equals(png),
    `${mediaRes.status} ${mediaBytes.length}`,
  );
  check(
    'the image keeps its type and a long cache',
    mediaRes.headers.get('content-type') === 'image/png' &&
      (mediaRes.headers.get('cache-control') ?? '').includes('immutable'),
    `${mediaRes.headers.get('content-type')} ${mediaRes.headers.get('cache-control')}`,
  );

  const svg = await upload(
    alice,
    'avatar',
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
    'image/svg+xml',
  );
  check('an SVG is refused', svg.status === 415, JSON.stringify(svg.data));

  const gifBytes = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  const gif = await upload(alice, 'banner', gifBytes, 'image/gif');
  check(
    'an animated GIF is accepted as a banner',
    gif.status === 201 && Boolean(gif.data?.media?.id),
    JSON.stringify(gif.data),
  );
  const gifBack = await fetch(`${base}${gif.data.media.url}`);
  const gifOut = Buffer.from(await gifBack.arrayBuffer());
  check(
    'the GIF keeps its bytes and type',
    gifOut.equals(gifBytes) && gifBack.headers.get('content-type') === 'image/gif',
    `${gifBack.headers.get('content-type')} ${gifOut.length}`,
  );

  const fakeImage = await upload(alice, 'avatar', Buffer.from('this is not an image'), 'image/png');
  check('a fake image is refused', fakeImage.status === 415, JSON.stringify(fakeImage.data));

  const bobFace = await upload(bob, 'avatar', png, 'image/png');
  await bob.request('PATCH', '/me', { avatarMediaId: bobFace.data.media.id });
  const botPicture = await upload(bob, 'bot-avatar', png, 'image/png');
  const botBanner = await upload(bob, 'bot-banner', gifBytes, 'image/gif');
  const botAvatar = await bob.request('PATCH', `/bots/${botId}`, {
    avatarMediaId: botPicture.data.media.id,
    bannerMediaId: botBanner.data.media.id,
  });
  check(
    'a bot owner can set the bot picture and banner',
    botAvatar.status === 200 &&
      Boolean(botAvatar.data.bot?.avatarUrl) &&
      Boolean(botAvatar.data.bot?.bannerUrl),
    JSON.stringify(botAvatar.data),
  );
  const bobMe = await bob.request('GET', '/me');
  check(
    'a bot picture does not replace the owner avatar',
    bobMe.data.user?.avatarUrl === bobFace.data.media.url,
    JSON.stringify(bobMe.data.user),
  );
  const stolenBotAvatar = await bob.request('PATCH', `/bots/${botId}`, {
    avatarMediaId: avatar.data.media.id,
  });
  check(
    'a bot cannot use a picture owned by someone else',
    stolenBotAvatar.status === 400,
    JSON.stringify(stolenBotAvatar.data),
  );

  const botOwnPicture = await fetch(`${base}/api/bot/media?kind=bot-avatar`, {
    method: 'POST',
    headers: { 'content-type': 'image/png', authorization: `Bearer ${botToken}` },
    body: png,
  });
  const botOwnPictureData = await botOwnPicture.json().catch(() => null);
  check(
    'a bot token can upload its own picture',
    botOwnPicture.status === 201 && Boolean(botOwnPictureData?.media?.id),
    JSON.stringify(botOwnPictureData),
  );
  const botSetOwnPictureResponse = await fetch(`${base}/api/bot/me`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${botToken}` },
    body: JSON.stringify({ avatarMediaId: botOwnPictureData.media.id }),
  });
  const botSetOwnPicture = await botSetOwnPictureResponse.json().catch(() => null);
  check(
    'a bot token can set the picture it uploaded',
    botSetOwnPictureResponse.status === 200 &&
      Boolean(botSetOwnPicture?.bot?.avatarUrl),
    JSON.stringify(botSetOwnPicture),
  );

  const botMessage = await fetch(`${base}/api/bot/channels/${textChannel.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${botToken}` },
    body: JSON.stringify({ content: 'a bot message that outlives the bot' }),
  });
  check('a bot can post before it is deleted', botMessage.status === 201);
  await botMessage.text();

  const setAvatar = await alice.request('PATCH', '/me', { avatarMediaId: avatar.data.media.id });
  check(
    'the avatar is saved to the profile',
    Boolean(setAvatar.data.user?.avatarUrl),
    JSON.stringify(setAvatar.data.user),
  );
  const aliceBoot = await alice.request('GET', '/bootstrap');
  check('bootstrap carries avatarUrl', Boolean(aliceBoot.data.user?.avatarUrl));

  const cleared = await alice.request('PATCH', '/me', { avatarMediaId: null });
  check('the avatar can be cleared', cleared.data.user?.avatarUrl === null, JSON.stringify(cleared.data.user));

  const banner = await upload(alice, 'banner', png, 'image/png');
  await alice.request('PATCH', '/me', { bannerMediaId: banner.data.media.id });
  const aliceMe = await alice.request('GET', '/me');
  check('the banner is saved', Boolean(aliceMe.data.user?.bannerUrl), JSON.stringify(aliceMe.data.user));

  const daveIcon = await upload(dave, 'icon', png, 'image/png');
  const outsiderIcon = await dave.request('PATCH', `/guilds/${guild.id}`, {
    iconMediaId: daveIcon.data.media.id,
  });
  check(
    'a non-member cannot set the server icon',
    outsiderIcon.status === 403 || outsiderIcon.status === 404,
    JSON.stringify(outsiderIcon.data),
  );

  const ownerIcon = await upload(alice, 'icon', png, 'image/png');
  const iconSet = await alice.request('PATCH', `/guilds/${guild.id}`, {
    iconMediaId: ownerIcon.data.media.id,
  });
  check(
    'the owner can set the server icon',
    Boolean(iconSet.data.guild?.iconUrl),
    JSON.stringify(iconSet.data.guild),
  );

  await dave.request('POST', `/invites/${guild.inviteCode}`);
  const settings = await alice.request('GET', `/guilds/${guild.id}/settings`);
  check(
    'guild settings list the invite with a use count',
    settings.status === 200 &&
      (settings.data.invites ?? []).some(
        (entry) => entry.code === guild.inviteCode && entry.uses >= 1,
      ),
    JSON.stringify(settings.data),
  );

  const revoke = await alice.request('DELETE', `/guilds/${guild.id}/invites/${guild.inviteCode}`);
  check('the owner can revoke the invite', revoke.status === 200, JSON.stringify(revoke.data));
  const deadCode = await bob.request('GET', `/invites/${guild.inviteCode}`);
  check('a revoked code is gone', deadCode.status === 404, `${deadCode.status}`);

  const rotated = await alice.request('POST', `/guilds/${guild.id}/invite`, { rotate: true });
  check(
    'rotating makes a new code',
    typeof rotated.data?.code === 'string' && rotated.data.code !== guild.inviteCode,
    JSON.stringify(rotated.data),
  );
  const newJoin = await dave.request('POST', `/invites/${rotated.data.code}`);
  check('the new code works', newJoin.status === 200, JSON.stringify(newJoin.data));

  const contact = await bob.request('POST', '/contact', {
    topic: 'privacy',
    message: 'please delete my old account and its messages',
  });
  check(
    'a contact message is stored',
    contact.status === 200 && contact.data?.ok === true,
    JSON.stringify(contact.data),
  );
  const inbox = await bob.request('GET', '/contact');
  check('only the operator can read the inbox', inbox.status === 403, JSON.stringify(inbox.data));
  const shortContact = await bob.request('POST', '/contact', { topic: 'privacy', message: 'hi' });
  check('a too-short contact message is refused', shortContact.status === 400);

  ctx.rotated = rotated;
  ctx.botOwnPictureData = botOwnPictureData;
}
