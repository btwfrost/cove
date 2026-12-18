// Feature checks for server stickers, sticker messages and the soundboard.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { apiFetch, createUserWithSession, login } from '../helpers.mjs';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function wavBytes() {
  const data = Buffer.alloc(44);
  data.write('RIFF', 0, 'latin1');
  data.writeUInt32LE(36, 4);
  data.write('WAVE', 8, 'latin1');
  data.write('fmt ', 12, 'latin1');
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(8000, 24);
  data.writeUInt32LE(8000, 28);
  data.writeUInt16LE(1, 32);
  data.writeUInt16LE(8, 34);
  data.write('data', 36, 'latin1');
  data.writeUInt32LE(0, 40);
  return data;
}

function wavOfSeconds(seconds) {
  const dataBytes = seconds * 8000;
  const out = Buffer.alloc(44 + dataBytes);
  wavBytes().copy(out);
  out.writeUInt32LE(36 + dataBytes, 4);
  out.writeUInt32LE(dataBytes, 40);
  return out;
}

async function uploadKind(base, cookie, kind, bytes, mime) {
  const response = await fetch(`${base}/api/media?kind=${kind}`, {
    method: 'POST',
    headers: { 'content-type': mime, cookie },
    body: bytes,
  });
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  return { status: response.status, data };
}

async function mediaGet(base, id, cookie) {
  const response = await fetch(`${base}/api/media/${id}`, {
    headers: cookie ? { cookie } : {},
  });
  return response.status;
}

export async function runStickerAndSoundboardChecks(ctx) {
  const { base, db, password, hashPassword } = ctx;
  const people = [
    ['feature_stickers', 'Sticker Owner', '#5865f2'],
    ['feature_sticker_member', 'Sticker Member', '#3ee0bb'],
  ];
  for (const [username, displayName, color] of people) {
    await db.run(
      `INSERT INTO users (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
       VALUES ($1, $2, $3, $4, $5, '1000', 'online', $6)`,
      [crypto.randomUUID(), username, displayName, hashPassword(password), color, Date.now()],
    );
  }
  const owner = await login(base, 'feature_stickers', password);
  const member = await login(base, 'feature_sticker_member', password);
  // A signed-in account outside the server, with its own session row.
  const outsider = (await createUserWithSession(db, hashPassword(password), 'sticker_outsider'))
    .cookie;
  const { pruneMediaOnce } = await import('../../../../server/mediaPrune.mjs');

  const created = await apiFetch(base, '/api/guilds', {
    method: 'POST',
    cookie: owner,
    body: { name: 'Sticker Stage', iconColor: '#5865f2' },
  });
  assert.equal(created.status, 201, `create sticker guild: ${JSON.stringify(created.data)}`);
  const guild = created.data.guild;
  const general = guild.channels.find((channel) => channel.name === 'general');
  const voice = guild.channels.find((channel) => channel.type === 'voice');
  assert.ok(general && voice, 'the new server has a text channel and a voice room');
  assert.deepEqual(guild.stickers, [], 'a new server has no stickers');
  assert.deepEqual(guild.sounds, [], 'a new server has no sounds');
  let invite = guild.inviteCode;
  if (!invite) {
    const made = await apiFetch(base, `/api/guilds/${guild.id}/invites`, {
      method: 'POST',
      cookie: owner,
      body: { maxUses: 10 },
    });
    invite = made.data.invite.code;
  }
  const joined = await apiFetch(base, `/api/invites/${invite}`, {
    method: 'POST',
    cookie: member,
  });
  assert.equal(joined.status, 200, `member joins sticker server: ${JSON.stringify(joined.data)}`);

  /* ----------------------------------------------------------- sticker uploads */

  const stickerUp = await uploadKind(base, owner, 'sticker', PNG, 'image/png');
  assert.equal(stickerUp.status, 201, `upload sticker picture: ${JSON.stringify(stickerUp.data)}`);
  const stickerMediaId = stickerUp.data.media.id;

  const soundUp = await uploadKind(base, owner, 'sound', wavOfSeconds(1), 'audio/wav');
  assert.equal(soundUp.status, 201, `upload sound file: ${JSON.stringify(soundUp.data)}`);
  const soundMediaId = soundUp.data.media.id;
  assert.equal(soundUp.data.media.mime, 'audio/wav');

  // The server reads the length from the container, not from the browser.
  const longWav = await uploadKind(base, owner, 'sound', wavOfSeconds(12), 'audio/wav');
  assert.equal(longWav.status, 400, 'a sound over 10 seconds is refused on the server');
  assert.match(String(longWav.data?.error ?? ''), /10 seconds/);
  const mp3Frames = Math.round((12 * 44100) / 1152);
  const longMp3 = Buffer.alloc(mp3Frames * 417);
  for (let index = 0; index < mp3Frames; index += 1) {
    longMp3.set([0xff, 0xfb, 0x90, 0x00], index * 417);
  }
  const longMp3Up = await uploadKind(base, owner, 'sound', longMp3, 'audio/mpeg');
  assert.equal(longMp3Up.status, 400, 'a long MP3 is refused by its frame header');
  assert.match(String(longMp3Up.data?.error ?? ''), /10 seconds/);
  // A Xing header that claims one frame cannot hide a large junk tail.
  const fakeMp3 = Buffer.alloc(480_000);
  fakeMp3.set([0xff, 0xfb, 0x90, 0x00]);
  fakeMp3.write('Xing', 36, 'latin1');
  fakeMp3.writeUInt32BE(1, 40);
  fakeMp3.writeUInt32BE(1, 44);
  const fakeMp3Up = await uploadKind(base, owner, 'sound', fakeMp3, 'audio/mpeg');
  assert.equal(fakeMp3Up.status, 400, 'a crafted MP3 header is refused');
  const shortWavUp = await uploadKind(base, owner, 'sound', wavOfSeconds(3), 'audio/wav');
  assert.equal(shortWavUp.status, 201, 'a sound under 10 seconds is accepted');

  const pngAsSound = await uploadKind(base, owner, 'sound', PNG, 'image/png');
  assert.equal(pngAsSound.status, 415, 'an image is not accepted as a sound');
  const wavAsSticker = await uploadKind(base, owner, 'sticker', wavBytes(), 'audio/wav');
  assert.equal(wavAsSticker.status, 415, 'a sound is not accepted as a sticker picture');

  // A tiny file that claims to be a 2000 by 2000 picture is refused.
  const hugePng = Buffer.alloc(33);
  PNG.copy(hugePng, 0, 0, 8);
  hugePng.write('IHDR', 12, 'latin1');
  hugePng.writeUInt32BE(2000, 16);
  hugePng.writeUInt32BE(2000, 20);
  const hugeSticker = await uploadKind(base, owner, 'sticker', hugePng, 'image/png');
  assert.equal(hugeSticker.status, 400, 'a sticker picture is at most 512 by 512 pixels');

  /* --------------------------------------------------------------- stickers API */

  const stickersUrl = `/api/guilds/${guild.id}/stickers`;
  const memberAdd = await apiFetch(base, stickersUrl, {
    method: 'POST',
    cookie: member,
    body: { name: 'game_night', mediaId: stickerMediaId },
  });
  assert.equal(memberAdd.status, 403, 'plain members cannot add stickers');

  const badStickerName = await apiFetch(base, stickersUrl, {
    method: 'POST',
    cookie: owner,
    body: { name: 'Bad Name!', mediaId: stickerMediaId },
  });
  assert.equal(badStickerName.status, 400, 'a sticker name only uses letters, numbers and underscores');

  const wrongStickerMedia = await apiFetch(base, stickersUrl, {
    method: 'POST',
    cookie: owner,
    body: { name: 'game_night', mediaId: soundMediaId },
  });
  assert.equal(wrongStickerMedia.status, 400, 'a sound upload is not a sticker picture');

  const added = await apiFetch(base, stickersUrl, {
    method: 'POST',
    cookie: owner,
    body: { name: 'game_night', description: '  Friday fun  ', mediaId: stickerMediaId },
  });
  assert.equal(added.status, 201, `add sticker: ${JSON.stringify(added.data)}`);
  const sticker = added.data.sticker;
  assert.equal(sticker.name, 'game_night');
  assert.equal(sticker.description, 'Friday fun');
  assert.equal(sticker.url, `/api/media/${stickerMediaId}`);

  const duplicateSticker = await apiFetch(base, stickersUrl, {
    method: 'POST',
    cookie: owner,
    body: { name: 'game_night', mediaId: stickerMediaId },
  });
  assert.equal(duplicateSticker.status, 409, 'sticker names are unique in a server');

  const listedStickers = await apiFetch(base, stickersUrl, { cookie: member });
  assert.equal(listedStickers.status, 200, `list stickers: ${JSON.stringify(listedStickers.data)}`);
  assert.deepEqual(
    listedStickers.data.stickers.map((entry) => entry.name),
    ['game_night'],
  );

  const patchedSticker = await apiFetch(base, `${stickersUrl}/${sticker.id}`, {
    method: 'PATCH',
    cookie: owner,
    body: { name: 'friday_night', description: 'Board games' },
  });
  assert.equal(patchedSticker.status, 200, `edit sticker: ${JSON.stringify(patchedSticker.data)}`);
  assert.equal(patchedSticker.data.sticker.name, 'friday_night');
  assert.equal(patchedSticker.data.sticker.description, 'Board games');

  const boot = await apiFetch(base, '/api/bootstrap', { cookie: member });
  assert.equal(boot.status, 200, 'member bootstrap loads');
  const payloadGuild = boot.data.guilds.find((entry) => entry.id === guild.id);
  assert.deepEqual(
    payloadGuild?.stickers?.map((entry) => entry.name),
    ['friday_night'],
    'the guild payload follows sticker changes',
  );

  /* ---------------------------------------------------------- sticker messages */

  const messagesUrl = `/api/channels/${general.id}/messages`;
  const stickerWithText = await apiFetch(base, messagesUrl, {
    method: 'POST',
    cookie: owner,
    body: { stickerId: sticker.id, content: 'hello' },
  });
  assert.equal(stickerWithText.status, 400, 'a sticker message cannot also hold text');

  const unknownSticker = await apiFetch(base, messagesUrl, {
    method: 'POST',
    cookie: owner,
    body: { stickerId: crypto.randomUUID() },
  });
  assert.equal(unknownSticker.status, 400, 'an unknown sticker is refused');

  const sentSticker = await apiFetch(base, messagesUrl, {
    method: 'POST',
    cookie: owner,
    body: { stickerId: sticker.id },
  });
  assert.equal(sentSticker.status, 201, `send sticker: ${JSON.stringify(sentSticker.data)}`);
  const stickerMessage = sentSticker.data.message;
  assert.equal(stickerMessage.stickerId, sticker.id);
  assert.equal(stickerMessage.content, '');
  assert.equal(stickerMessage.attachments?.length, 1, 'the sticker arrives as one attachment');
  assert.equal(stickerMessage.attachments[0].url, `/api/media/${stickerMediaId}`);
  assert.equal(stickerMessage.attachments[0].type, 'image');

  const page = await apiFetch(base, messagesUrl, { cookie: member });
  assert.equal(page.status, 200, 'member reads the sticker message');
  const listedMessage = page.data.messages.find((entry) => entry.id === stickerMessage.id);
  assert.equal(listedMessage?.stickerId, sticker.id, 'the page keeps the sticker marker');

  assert.equal(await mediaGet(base, stickerMediaId, member), 200, 'members can load the sticker');
  assert.equal(await mediaGet(base, stickerMediaId), 401, 'signed-out visitors cannot load a sticker');
  assert.equal(
    await mediaGet(base, stickerMediaId, outsider),
    403,
    'people outside the server cannot load a sticker',
  );

  const audit = await apiFetch(base, `/api/guilds/${guild.id}/audit`, { cookie: owner });
  assert.equal(audit.status, 200, 'audit log loads');
  const actions = audit.data.entries.map((entry) => entry.action);
  assert.ok(actions.includes('sticker_create'), 'sticker creation is audited');
  assert.ok(actions.includes('sticker_update'), 'sticker edits are audited');

  // The sticker media survives the prune while a sticker points at it.
  const oldMedia = Date.now() - 8 * 24 * 60 * 60_000;
  await db.run('UPDATE media SET created_at = $1 WHERE id = $2', [oldMedia, stickerMediaId]);
  await pruneMediaOnce(Date.now());
  assert.ok(
    await db.one('SELECT id FROM media WHERE id = $1', [stickerMediaId]),
    'an active sticker survives the media prune',
  );

  const removedSticker = await apiFetch(base, `${stickersUrl}/${sticker.id}`, {
    method: 'DELETE',
    cookie: owner,
  });
  assert.equal(removedSticker.status, 200, `delete sticker: ${JSON.stringify(removedSticker.data)}`);
  const afterSticker = await apiFetch(base, stickersUrl, { cookie: owner });
  assert.deepEqual(afterSticker.data.stickers, [], 'the deleted sticker is gone');

  const pageAfterSticker = await apiFetch(base, messagesUrl, { cookie: member });
  const keptMessage = pageAfterSticker.data.messages.find((entry) => entry.id === stickerMessage.id);
  assert.equal(
    keptMessage?.attachments?.[0]?.url,
    `/api/media/${stickerMediaId}`,
    'a sent sticker keeps its picture after the sticker is deleted',
  );
  assert.equal(
    await mediaGet(base, stickerMediaId, member),
    200,
    'the kept sticker picture stays readable in the channel',
  );

  const fullAudit = await apiFetch(base, `/api/guilds/${guild.id}/audit`, { cookie: owner });
  assert.ok(
    fullAudit.data.entries.some((entry) => entry.action === 'sticker_delete'),
    'sticker deletion is audited',
  );

  // An unused old sticker upload is removed by the prune.
  const spareSticker = await uploadKind(base, owner, 'sticker', PNG, 'image/png');
  assert.equal(spareSticker.status, 201, 'upload a spare sticker picture');
  const spareId = spareSticker.data.media.id;
  await db.run('UPDATE media SET created_at = $1 WHERE id = $2', [oldMedia, spareId]);
  await pruneMediaOnce(Date.now());
  assert.equal(
    await db.one('SELECT id FROM media WHERE id = $1', [spareId]),
    null,
    'an unused old sticker upload is pruned',
  );

  /* ---------------------------------------------------------------- sounds API */

  const soundsUrl = `/api/guilds/${guild.id}/sounds`;
  const memberSound = await apiFetch(base, soundsUrl, {
    method: 'POST',
    cookie: member,
    body: { name: 'air horn', mediaId: soundMediaId },
  });
  assert.equal(memberSound.status, 403, 'plain members cannot add sounds');

  const badSoundName = await apiFetch(base, soundsUrl, {
    method: 'POST',
    cookie: owner,
    body: { name: '!', mediaId: soundMediaId },
  });
  assert.equal(badSoundName.status, 400, 'a sound name has letters or numbers');

  const wrongSoundMedia = await apiFetch(base, soundsUrl, {
    method: 'POST',
    cookie: owner,
    body: { name: 'air horn', mediaId: stickerUp.data.media.id },
  });
  assert.equal(wrongSoundMedia.status, 400, 'a sticker upload is not a sound');

  const addedSound = await apiFetch(base, soundsUrl, {
    method: 'POST',
    cookie: owner,
    body: { name: 'Air  Horn', mediaId: soundMediaId },
  });
  assert.equal(addedSound.status, 201, `add sound: ${JSON.stringify(addedSound.data)}`);
  const sound = addedSound.data.sound;
  assert.equal(sound.name, 'air horn');
  assert.equal(sound.url, `/api/media/${soundMediaId}`);

  const duplicateSound = await apiFetch(base, soundsUrl, {
    method: 'POST',
    cookie: owner,
    body: { name: 'air horn', mediaId: soundMediaId },
  });
  assert.equal(duplicateSound.status, 409, 'sound names are unique in a server');

  const listedSounds = await apiFetch(base, soundsUrl, { cookie: member });
  assert.equal(listedSounds.status, 200, `list sounds: ${JSON.stringify(listedSounds.data)}`);
  assert.deepEqual(
    listedSounds.data.sounds.map((entry) => entry.name),
    ['air horn'],
  );

  const patchedSound = await apiFetch(base, `${soundsUrl}/${sound.id}`, {
    method: 'PATCH',
    cookie: owner,
    body: { name: 'big horn' },
  });
  assert.equal(patchedSound.status, 200, `rename sound: ${JSON.stringify(patchedSound.data)}`);
  assert.equal(patchedSound.data.sound.name, 'big horn');

  assert.equal(await mediaGet(base, soundMediaId, member), 200, 'members can load a sound');
  assert.equal(await mediaGet(base, soundMediaId), 401, 'signed-out visitors cannot load a sound');
  assert.equal(
    await mediaGet(base, soundMediaId, outsider),
    403,
    'people outside the server cannot load a sound',
  );

  /* ------------------------------------------------------ soundboard in voice */

  const ownerSocket = await ctx.socketFor(owner);
  const memberSocket = await ctx.socketFor(member);
  try {
    ownerSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: voice.id }));
    await ownerSocket.next(
      (data) => data.type === 'voice:joined' && data.channelId === voice.id,
    );

    // A guild member who has not joined the room cannot play a sound into it.
    memberSocket.clear();
    memberSocket.ws.send(
      JSON.stringify({ type: 'voice:soundboard', channelId: voice.id, soundId: sound.id }),
    );
    const refused = await memberSocket.next((data) => data.type === 'voice:soundboard-error');
    assert.match(refused.message, /Join the voice room first/);

    memberSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: voice.id }));
    await memberSocket.next((data) => data.type === 'voice:joined' && data.channelId === voice.id);
    await ownerSocket.next((data) => data.type === 'voice:join' && data.userId !== undefined);

    ownerSocket.clear();
    memberSocket.clear();
    memberSocket.ws.send(
      JSON.stringify({ type: 'voice:soundboard', channelId: voice.id, soundId: sound.id }),
    );
    const heardByOwner = await ownerSocket.next(
      (data) => data.type === 'voice:soundboard' && data.channelId === voice.id,
    );
    assert.equal(heardByOwner.sound.id, sound.id);
    assert.equal(heardByOwner.sound.name, 'big horn');
    assert.equal(heardByOwner.sound.url, `/api/media/${soundMediaId}`);
    assert.equal(heardByOwner.userName, 'Sticker Member');
    const heardBySender = await memberSocket.next(
      (data) => data.type === 'voice:soundboard' && data.channelId === voice.id,
    );
    assert.equal(heardBySender.sound.id, sound.id);

    ownerSocket.ws.send(JSON.stringify({ type: 'voice:leave', channelId: voice.id }));
    memberSocket.ws.send(JSON.stringify({ type: 'voice:leave', channelId: voice.id }));
  } finally {
    ownerSocket.ws.close();
    memberSocket.ws.close();
  }

  const soundAudit = await apiFetch(base, `/api/guilds/${guild.id}/audit`, { cookie: owner });
  const soundActions = soundAudit.data.entries.map((entry) => entry.action);
  assert.ok(soundActions.includes('sound_create'), 'sound creation is audited');
  assert.ok(soundActions.includes('sound_update'), 'sound edits are audited');

  const removedSound = await apiFetch(base, `${soundsUrl}/${sound.id}`, {
    method: 'DELETE',
    cookie: owner,
  });
  assert.equal(removedSound.status, 200, `delete sound: ${JSON.stringify(removedSound.data)}`);
  assert.equal(
    await db.one('SELECT id FROM media WHERE id = $1', [soundMediaId]),
    null,
    'deleting a sound removes its unused upload',
  );
  const afterSound = await apiFetch(base, soundsUrl, { cookie: owner });
  assert.deepEqual(afterSound.data.sounds, [], 'the deleted sound is gone');

  await apiFetch(base, `/api/guilds/${guild.id}`, { method: 'DELETE', cookie: owner });
}
