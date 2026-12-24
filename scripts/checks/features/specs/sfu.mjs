// Feature checks for SFU token minting, regional URLs, DM/hangout call tokens
// and the page CSP origin list.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { apiFetch, createUserWithSession } from '../helpers.mjs';
import { verifySfuToken } from '../../../../server/sfu.mjs';

const SECRET = 'cove-test-secret-0123456789abcdef';

export async function runSfuChecks(ctx) {
  const { base, owner, ownerId, password, hashPassword } = ctx;
  await ctx.db.run("UPDATE users SET plan = 'pro' WHERE id = $1", [ownerId]);
  const fresh = await createUserWithSession(ctx.db, hashPassword(password), 'sfu_member');
  const member = fresh.cookie;
  const memberId = fresh.id;
  const made = await apiFetch(base, '/api/guilds', {
    method: 'POST',
    cookie: owner,
    body: { name: 'SFU Lab', iconColor: '#5865f2' },
  });
  assert.equal(made.status, 201, `create sfu guild: ${JSON.stringify(made.data)}`);
  const guild = made.data.guild;
  const general = guild.channels.find((channel) => channel.name === 'general');
  assert.ok(general, 'the SFU server has a text channel');
  const voiceRes = await apiFetch(base, `/api/guilds/${guild.id}/channels`, {
    method: 'POST',
    cookie: owner,
    body: { name: 'Voice Lab', type: 'voice' },
  });
  assert.equal(voiceRes.status, 201, `make voice channel: ${JSON.stringify(voiceRes.data)}`);
  const voice = voiceRes.data.channel;
  const stageRes = await apiFetch(base, `/api/guilds/${guild.id}/channels`, {
    method: 'POST',
    cookie: owner,
    body: { name: 'Stage Lab', type: 'stage' },
  });
  assert.equal(stageRes.status, 201, `make stage channel: ${JSON.stringify(stageRes.data)}`);
  const stage = stageRes.data.channel;
  let invite = guild.inviteCode;
  if (!invite) {
    const madeInvite = await apiFetch(base, `/api/guilds/${guild.id}/invites`, {
      method: 'POST',
      cookie: owner,
      body: { maxUses: 10 },
    });
    invite = madeInvite.data.invite.code;
  }
  const joined = await apiFetch(base, `/api/invites/${invite}`, { method: 'POST', cookie: member });
  assert.equal(joined.status, 200, `member joins sfu guild: ${JSON.stringify(joined.data)}`);

  // Voice channel: any member with view access can publish.
  const voiceToken = await apiFetch(base, `/api/channels/${voice.id}/voice/sfu-token`, {
    method: 'POST',
    cookie: member,
    body: {},
  });
  assert.equal(voiceToken.status, 200, `mint voice token: ${JSON.stringify(voiceToken.data)}`);
  assert.equal(voiceToken.data.enabled, true);
  assert.equal(voiceToken.data.url, 'https://sfu-iad.test.local', 'the local Fly region uses its SFU URL');
  assert.equal(voiceToken.data.room, `channel:${voice.id}`);
  assert.equal(voiceToken.data.canPublish, true);
  assert.ok(voiceToken.data.expiresAt > Date.now() + 60_000, 'the token expires in the future');
  const voiceClaims = verifySfuToken(voiceToken.data.token, SECRET);
  assert.ok(voiceClaims, 'the SFU token has a valid signature');
  assert.equal(voiceClaims.iss, 'cove-test-key');
  assert.equal(voiceClaims.sub, memberId);
  assert.equal(voiceClaims.name, 'Check sfu_member');
  assert.equal(voiceClaims.video.room, `channel:${voice.id}`);
  assert.equal(voiceClaims.video.roomJoin, true);
  assert.equal(voiceClaims.video.canPublish, true);
  assert.equal(voiceClaims.video.canSubscribe, true);
  assert.equal(voiceClaims.exp - voiceClaims.iat, 7200, 'tokens last two hours');
  const metadata = JSON.parse(voiceClaims.metadata);
  assert.equal(metadata.guildId, guild.id);
  assert.equal(metadata.channelId, voice.id);
  assert.equal(metadata.role, 'speaker');
  assert.equal(verifySfuToken(voiceToken.data.token, 'wrong-secret-0123456789abcdef'), null);

  // Text channels do not give voice tokens.
  const textToken = await apiFetch(base, `/api/channels/${general.id}/voice/sfu-token`, {
    method: 'POST',
    cookie: member,
    body: {},
  });
  assert.equal(textToken.status, 404, 'text channels have no SFU token');

  // Stage: the empty stage lets the first person publish; later joiners listen.
  const ownerSocket = await ctx.socketFor(owner);
  const memberSocket = await ctx.socketFor(member);
  try {
    ownerSocket.clear();
    ownerSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: stage.id }));
    const joined = await ownerSocket.next(
      (data) => data.type === 'voice:joined' && data.channelId === stage.id,
    );
    assert.equal(joined.stageRole, 'speaker', 'the owner speaks in the empty stage');

    const ownerStage = await apiFetch(base, `/api/channels/${stage.id}/voice/sfu-token`, {
      method: 'POST',
      cookie: owner,
      body: {},
    });
    assert.equal(ownerStage.status, 200);
    assert.equal(ownerStage.data.canPublish, true, 'a stage speaker can publish');
    const ownerClaims = verifySfuToken(ownerStage.data.token, SECRET);
    assert.equal(JSON.parse(ownerClaims.metadata).role, 'speaker');

    const memberStage = await apiFetch(base, `/api/channels/${stage.id}/voice/sfu-token`, {
      method: 'POST',
      cookie: member,
      body: {},
    });
    assert.equal(memberStage.status, 200);
    assert.equal(memberStage.data.canPublish, false, 'a stage listener cannot publish');
    const memberClaims = verifySfuToken(memberStage.data.token, SECRET);
    assert.equal(memberClaims.sub, memberId);
    assert.equal(JSON.parse(memberClaims.metadata).role, 'listener');
    assert.equal(memberClaims.video.canPublish, false);

    // A signed-in account outside the server cannot get a token.
    const outsider = await createUserWithSession(ctx.db, hashPassword(password), 'sfu_outsider');
    const refused = await apiFetch(base, `/api/channels/${voice.id}/voice/sfu-token`, {
      method: 'POST',
      cookie: outsider.cookie,
      body: {},
    });
    assert.equal(refused.status, 404, 'non-members cannot mint voice tokens');

    /* ------------------------------------------- DM and hangout call tokens */
    const dm = await apiFetch(base, '/api/dms', {
      method: 'POST',
      cookie: owner,
      body: { userId: memberId },
    });
    assert.equal(dm.status, 201, `open DM: ${JSON.stringify(dm.data)}`);
    const dmId = dm.data.dm.id;
    const pendingToken = await apiFetch(base, `/api/dms/${dmId}/call/sfu-token`, {
      method: 'POST',
      cookie: member,
      body: {},
    });
    assert.equal(pendingToken.status, 404, 'a pending message request cannot mint a call token');
    const accepted = await apiFetch(base, `/api/dms/${dmId}/accept`, {
      method: 'POST',
      cookie: member,
    });
    assert.equal(accepted.status, 200, `accept DM: ${JSON.stringify(accepted.data)}`);
    const dmToken = await apiFetch(base, `/api/dms/${dmId}/call/sfu-token`, {
      method: 'POST',
      cookie: member,
      body: {},
    });
    assert.equal(dmToken.status, 200, `mint DM call token: ${JSON.stringify(dmToken.data)}`);
    assert.equal(dmToken.data.url, 'https://sfu-iad.test.local');
    assert.equal(dmToken.data.room, `dm:${dmId}`);
    assert.equal(dmToken.data.canPublish, true);
    const dmClaims = verifySfuToken(dmToken.data.token, SECRET);
    assert.equal(dmClaims.video.room, `dm:${dmId}`);
    assert.equal(dmClaims.video.roomJoin, true);
    const dmMeta = JSON.parse(dmClaims.metadata);
    assert.equal(dmMeta.dmId, dmId);
    assert.equal(dmMeta.channelId, `dm:${dmId}`);
    assert.equal(dmMeta.role, 'speaker');
    const outsiderDm = await apiFetch(base, `/api/dms/${dmId}/call/sfu-token`, {
      method: 'POST',
      cookie: outsider.cookie,
      body: {},
    });
    assert.equal(outsiderDm.status, 404, 'a non-member cannot mint a DM call token');

    await ctx.db.run(
      "INSERT INTO friendships (id, requester_id, addressee_id, status, created_at) VALUES ($1, $2, $3, 'accepted', $4)",
      [crypto.randomUUID(), ownerId, memberId, Date.now()],
    );
    const hangout = await apiFetch(base, '/api/hangouts', {
      method: 'POST',
      cookie: owner,
      body: { name: 'SFU Hangout', memberIds: [memberId] },
    });
    assert.equal(hangout.status, 201, `make hangout: ${JSON.stringify(hangout.data)}`);
    const hangoutId = hangout.data.hangout.id;
    const hangoutToken = await apiFetch(base, `/api/hangouts/${hangoutId}/call/sfu-token`, {
      method: 'POST',
      cookie: member,
      body: {},
    });
    assert.equal(hangoutToken.status, 200, `mint hangout call token: ${JSON.stringify(hangoutToken.data)}`);
    assert.equal(hangoutToken.data.room, `hangout:${hangoutId}`);
    assert.equal(hangoutToken.data.canPublish, true);
    const hangoutClaims = verifySfuToken(hangoutToken.data.token, SECRET);
    assert.equal(JSON.parse(hangoutClaims.metadata).hangoutId, hangoutId);
    const outsiderHangout = await apiFetch(base, `/api/hangouts/${hangoutId}/call/sfu-token`, {
      method: 'POST',
      cookie: outsider.cookie,
      body: {},
    });
    assert.equal(outsiderHangout.status, 404, 'a non-member cannot mint a hangout call token');
  } finally {
    ownerSocket.ws.close();
    memberSocket.ws.close();
  }

  // Both the shared and the regional SFU origin (with WebSocket forms) are
  // allowed for browser pages; API answers keep the base CSP.
  const page = await fetch(`${base}/login`);
  const csp = page.headers.get('content-security-policy') ?? '';
  for (const source of [
    'https://sfu.test.local',
    'wss://sfu.test.local',
    'https://sfu-iad.test.local',
    'wss://sfu-iad.test.local',
  ]) {
    assert.ok(csp.includes(source), `page CSP allows ${source}`);
  }
  const api = await fetch(`${base}/api/status`);
  assert.ok(!(api.headers.get('content-security-policy') ?? '').includes('sfu.test.local'), 'API CSP stays unchanged');

  await apiFetch(base, `/api/guilds/${guild.id}`, { method: 'DELETE', cookie: owner });
}
