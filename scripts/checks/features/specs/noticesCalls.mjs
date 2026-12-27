// Feature checks for group notice choices, invitations, missed calls and group call rings.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { apiFetch, login, sleep } from '../helpers.mjs';

export async function runGroupNoticeInviteCallChecks(ctx) {
  const { base, db, owner, member, ownerId, memberId, now, password, hashPassword, outsider, outsiderId, late, socketFor } = ctx;

  /* --------------------------------------- notices, invites, sessions, plans */

  const comfortGuestId = crypto.randomUUID();
  const declineGuestId = crypto.randomUUID();
  const sessionUserId = crypto.randomUUID();
  for (const [id, username, name] of [
    [comfortGuestId, 'feature_comfort', 'Feature Comfort'],
    [declineGuestId, 'feature_decline', 'Feature Decline'],
    [sessionUserId, 'feature_session', 'Feature Session'],
  ]) {
    await db.run(
      `INSERT INTO users (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
       VALUES ($1, $2, $3, $4, '#8cd6ff', '1000', 'online', $5)`,
      [id, username, name, hashPassword(password), now],
    );
  }
  const comfortGuest = await login(base, 'feature_comfort', password);
  const declineGuest = await login(base, 'feature_decline', password);
  for (const friendId of [comfortGuestId, declineGuestId, outsiderId]) {
    await db.run(
      "INSERT INTO friendships (id, requester_id, addressee_id, status, created_at) VALUES ($1, $2, $3, 'accepted', $4)",
      [crypto.randomUUID(), ownerId, friendId, now],
    );
  }

  const comfortGroupCreate = await apiFetch(base, '/api/dms/group', {
    method: 'POST',
    cookie: owner,
    body: { userIds: [memberId, comfortGuestId], name: 'Comfort Crew' },
  });
  assert.equal(comfortGroupCreate.status, 201, `comfort group: ${JSON.stringify(comfortGroupCreate.data)}`);
  const comfortGroup = comfortGroupCreate.data.dm;

  // Group notice choices: mentions only still rings for a mention, and a muted
  // group drops both the sound flag and the phone push.
  const defaultNotify = await apiFetch(base, `/api/dms/${comfortGroup.id}/notify`, {
    cookie: comfortGuest,
  });
  assert.deepEqual(defaultNotify.data, { level: 'all', sound: true });
  const guestNotify = await apiFetch(base, `/api/dms/${comfortGroup.id}/notify`, {
    method: 'PUT',
    cookie: comfortGuest,
    body: { level: 'mentions', sound: true },
  });
  assert.equal(guestNotify.status, 200);
  const memberNotify = await apiFetch(base, `/api/dms/${comfortGroup.id}/notify`, {
    method: 'PUT',
    cookie: member,
    body: { level: 'none', sound: true },
  });
  assert.equal(memberNotify.status, 200);

  const notifyOwnerSocket = await socketFor(owner);
  const notifyMemberSocket = await socketFor(member);
  const notifyGuestSocket = await socketFor(comfortGuest);
  try {
    const quietPost = await apiFetch(base, `/api/dms/${comfortGroup.id}/messages`, {
      method: 'POST',
      cookie: owner,
      body: { content: 'Quiet group line.', id: crypto.randomUUID() },
    });
    assert.equal(quietPost.status, 201);
    const quietId = quietPost.data.message.id;
    const quietGuest = await notifyGuestSocket.next(
      (data) => data.type === 'dm:create' && data.message?.id === quietId,
    );
    assert.equal(quietGuest.silent, true, 'mentions-only without a mention is silent');
    const quietMember = await notifyMemberSocket.next(
      (data) => data.type === 'dm:create' && data.message?.id === quietId,
    );
    assert.equal(quietMember.silent, true, 'a muted group message is silent');

    const mentionPost = await apiFetch(base, `/api/dms/${comfortGroup.id}/messages`, {
      method: 'POST',
      cookie: owner,
      body: { content: 'Hello @feature_comfort please look.', id: crypto.randomUUID() },
    });
    assert.equal(mentionPost.status, 201);
    const mentionId = mentionPost.data.message.id;
    const mentionGuest = await notifyGuestSocket.next(
      (data) => data.type === 'dm:create' && data.message?.id === mentionId,
    );
    assert.equal(mentionGuest.silent, false, 'a mention breaks through mentions-only');
    const mentionMember = await notifyMemberSocket.next(
      (data) => data.type === 'dm:create' && data.message?.id === mentionId,
    );
    assert.equal(mentionMember.silent, true, 'a muted group stays silent even for a mention');

    const soundOffSave = await apiFetch(base, `/api/dms/${comfortGroup.id}/notify`, {
      method: 'PUT',
      cookie: comfortGuest,
      body: { level: 'all', sound: false },
    });
    assert.equal(soundOffSave.status, 200);
    const soundOffPost = await apiFetch(base, `/api/dms/${comfortGroup.id}/messages`, {
      method: 'POST',
      cookie: owner,
      body: { content: 'Quiet line with sound off.', id: crypto.randomUUID() },
    });
    assert.equal(soundOffPost.status, 201);
    const soundOffGuest = await notifyGuestSocket.next(
      (data) => data.type === 'dm:create' && data.message?.id === soundOffPost.data.message.id,
    );
    assert.equal(
      soundOffGuest.silent,
      true,
      'turning sound off makes a group message silent even with all notices',
    );
    await apiFetch(base, `/api/dms/${comfortGroup.id}/notify`, {
      method: 'PUT',
      cookie: comfortGuest,
      body: { level: 'mentions', sound: true },
    });
  } finally {
    notifyOwnerSocket.ws.close();
    notifyMemberSocket.ws.close();
    notifyGuestSocket.ws.close();
  }

  // Invitations can be declined, accepted, or replaced by a revocable link.
  const declinedInvite = await apiFetch(base, `/api/dms/${comfortGroup.id}/invites`, {
    method: 'POST',
    cookie: owner,
    body: { userId: declineGuestId },
  });
  assert.equal(declinedInvite.status, 201, `send invite: ${JSON.stringify(declinedInvite.data)}`);
  const pendingDecline = await apiFetch(base, '/api/dm-invites', { cookie: declineGuest });
  assert.ok(
    pendingDecline.data.invites.some((invite) => invite.id === declinedInvite.data.inviteId),
    'the invitee sees the pending invitation',
  );
  const declined = await apiFetch(base, `/api/dm-invites/${declinedInvite.data.inviteId}/decline`, {
    method: 'POST',
    cookie: declineGuest,
  });
  assert.equal(declined.status, 200, 'an invitation can be declined');
  const afterDecline = await apiFetch(base, `/api/dm-invites`, { cookie: declineGuest });
  assert.ok(
    !afterDecline.data.invites.some((invite) => invite.id === declinedInvite.data.inviteId),
    'a declined invitation disappears',
  );

  const acceptedInvite = await apiFetch(base, `/api/dms/${comfortGroup.id}/invites`, {
    method: 'POST',
    cookie: owner,
    body: { userId: outsiderId },
  });
  assert.equal(acceptedInvite.status, 201, `send second invite: ${JSON.stringify(acceptedInvite.data)}`);
  const accepted = await apiFetch(base, `/api/dm-invites/${acceptedInvite.data.inviteId}/accept`, {
    method: 'POST',
    cookie: outsider,
  });
  assert.equal(accepted.status, 200, 'an invitation can be accepted');
  assert.ok(
    accepted.data.dm.members.some((member) => member.id === outsiderId),
    'accepting an invitation adds the person to the group',
  );

  const noLink = await apiFetch(base, `/api/dms/${comfortGroup.id}/invite-link`, { cookie: owner });
  assert.equal(noLink.data.link, null, 'a group has no link until one is made');
  const madeLink = await apiFetch(base, `/api/dms/${comfortGroup.id}/invite-link`, {
    method: 'POST',
    cookie: owner,
  });
  assert.equal(madeLink.status, 201, `make invite link: ${JSON.stringify(madeLink.data)}`);
  const linkCode = madeLink.data.link.code;
  const joinedByLink = await apiFetch(base, `/api/dm-invite-links/${linkCode}/join`, {
    method: 'POST',
    cookie: declineGuest,
  });
  assert.equal(joinedByLink.status, 200, `join by link: ${JSON.stringify(joinedByLink.data)}`);
  assert.ok(
    joinedByLink.data.dm.members.some((member) => member.id === declineGuestId),
    'an invite link adds the signed-in person',
  );
  const revoked = await apiFetch(base, `/api/dms/${comfortGroup.id}/invite-link`, {
    method: 'DELETE',
    cookie: owner,
  });
  assert.equal(revoked.status, 200, 'the invite link can be revoked');
  const afterRevoke = await apiFetch(base, `/api/dms/${comfortGroup.id}/invite-link`, {
    cookie: owner,
  });
  assert.equal(afterRevoke.data.link, null, 'a revoked link is gone');
  const lateJoin = await apiFetch(base, `/api/dm-invite-links/${linkCode}/join`, {
    method: 'POST',
    cookie: late,
  });
  assert.equal(lateJoin.status, 404, 'a revoked link cannot be used');

  // Missed group calls leave a short private list.
  const missedPost = await apiFetch(base, `/api/dms/${comfortGroup.id}/missed`, {
    method: 'POST',
    cookie: comfortGuest,
    body: { callerId: ownerId },
  });
  assert.equal(missedPost.status, 201, `log missed call: ${JSON.stringify(missedPost.data)}`);
  const missedList = await apiFetch(base, `/api/dms/${comfortGroup.id}/missed`, {
    cookie: comfortGuest,
  });
  assert.equal(missedList.data.missed[0]?.caller?.id, ownerId, 'the missed call names the caller');
  const missedByOutsider = await apiFetch(base, `/api/dms/${comfortGroup.id}/missed`, {
    method: 'POST',
    cookie: late,
    body: { callerId: ownerId },
  });
  assert.equal(missedByOutsider.status, 404, 'outsiders cannot write missed calls');
  const missedDismiss = await apiFetch(
    base,
    `/api/dms/${comfortGroup.id}/missed/${missedPost.data.missed.id}`,
    { method: 'DELETE', cookie: comfortGuest },
  );
  assert.equal(missedDismiss.status, 200, 'a missed call can be dismissed');

  // Group calls announce an open room, respect Do Not Disturb, and clear it.
  const callGuestSocket = await socketFor(comfortGuest);
  const callMemberSocket = await socketFor(member);
  const callOwnerSocket = await socketFor(owner);
  try {
    await db.run("UPDATE users SET status = 'dnd' WHERE id = $1", [comfortGuestId]);
    const room = `dm:${comfortGroup.id}`;
    callOwnerSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: room }));
    await callOwnerSocket.next((data) => data.type === 'voice:joined' && data.channelId === room);
    const guestActive = await callGuestSocket.next(
      (data) => data.type === 'dm:call-active' && data.dmId === comfortGroup.id && data.active === true,
    );
    assert.equal(guestActive.count, 1, 'the active call shows how many people are in it');
    const memberActive = await callMemberSocket.next(
      (data) => data.type === 'dm:call-active' && data.dmId === comfortGroup.id && data.active === true,
    );
    assert.equal(memberActive.count, 1);
    const memberRing = await callMemberSocket.next(
      (data) => data.type === 'dm:call' && data.dmId === comfortGroup.id,
    );
    assert.equal(memberRing.from.id, ownerId, 'online members ring');
    assert.equal(memberRing.group, true, 'a group ring is marked as a group call');
    const callSnapshot = await apiFetch(base, '/api/dms', { cookie: member });
    const snapshotEntry = callSnapshot.data.dms.find((entry) => entry.dm.id === comfortGroup.id);
    assert.equal(
      snapshotEntry?.activeCall?.count,
      1,
      'the DM list carries the open group-call snapshot for reloads and late opens',
    );
    const guestNoRing = await callGuestSocket
      .next((data) => data.type === 'dm:call' && data.dmId === comfortGroup.id, 700)
      .then(() => false)
      .catch(() => true);
    assert.equal(guestNoRing, true, 'a person on Do Not Disturb is not rung');
    callOwnerSocket.ws.send(JSON.stringify({ type: 'voice:leave', channelId: room }));
    const guestEnded = await callGuestSocket.next(
      (data) => data.type === 'dm:call-active' && data.dmId === comfortGroup.id && data.active === false,
    );
    assert.equal(guestEnded.count, 0, 'the active call clears when the room empties');
  } finally {
    callGuestSocket.ws.close();
    callMemberSocket.ws.close();
    callOwnerSocket.ws.close();
  }

  // The server records the missed call when the ring timeout runs out, even
  // for a Do Not Disturb or offline member, and tells open tabs.
  const missedOwnerSocket = await socketFor(owner);
  const missedMemberSocket = await socketFor(member);
  try {
    const room = `dm:${comfortGroup.id}`;
    missedOwnerSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: room }));
    await missedOwnerSocket.next((data) => data.type === 'voice:joined' && data.channelId === room);
    const missedEvent = await missedMemberSocket.next(
      (data) => data.type === 'dm:missed' && data.dmId === comfortGroup.id,
      4000,
    );
    assert.equal(missedEvent.missed?.caller?.id, ownerId, 'the server names the caller in a missed call');
    const memberMissed = await apiFetch(base, `/api/dms/${comfortGroup.id}/missed`, {
      cookie: member,
    });
    assert.equal(
      memberMissed.data.missed[0]?.id,
      missedEvent.missed.id,
      'the server missed-call entry is stored for an unanswered ring',
    );
    const dndMissed = await apiFetch(base, `/api/dms/${comfortGroup.id}/missed`, {
      cookie: comfortGuest,
    });
    assert.equal(
      dndMissed.data.missed[0]?.caller?.id,
      ownerId,
      'a Do Not Disturb or offline member still gets the missed-call entry',
    );
    missedOwnerSocket.ws.send(JSON.stringify({ type: 'voice:leave', channelId: room }));
    await missedMemberSocket.next(
      (data) =>
        data.type === 'dm:call-active' && data.dmId === comfortGroup.id && data.active === false,
      2000,
    );
  } finally {
    missedOwnerSocket.ws.close();
    missedMemberSocket.ws.close();
  }

  // Direct calls: the DM list snapshot restores a waiting ring after a reload
  // or reconnect, and the server records a missed one to one call on timeout.
  await db.run("UPDATE users SET status = 'online' WHERE id = $1", [comfortGuestId]);
  const directOpen = await apiFetch(base, '/api/dms', {
    method: 'POST',
    cookie: owner,
    body: { userId: comfortGuestId },
  });
  assert.equal(directOpen.status, 201, `open direct dm: ${JSON.stringify(directOpen.data)}`);
  const directDmId = directOpen.data.dm.id;
  const directRoom = `dm:${directDmId}`;
  const directOwnerSocket = await socketFor(owner);
  const directGuestSocket = await socketFor(comfortGuest);
  try {
    directOwnerSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: directRoom }));
    await directOwnerSocket.next(
      (data) => data.type === 'voice:joined' && data.channelId === directRoom,
    );
    const directRing = await directGuestSocket.next(
      (data) => data.type === 'dm:call' && data.dmId === directDmId,
      2000,
    );
    assert.equal(directRing.from.id, ownerId, 'the other person rings for a direct call');
    assert.equal(directRing.group, false, 'a direct ring is marked as a direct call');
    const guestList = await apiFetch(base, '/api/dms', { cookie: comfortGuest });
    const guestEntry = guestList.data.dms.find((entry) => entry.dm.id === directDmId);
    assert.equal(
      guestEntry?.activeCall?.ringing,
      true,
      'the DM list marks a waiting one to one ring for reloads and reconnects',
    );
    const ownerList = await apiFetch(base, '/api/dms', { cookie: owner });
    const ownerEntry = ownerList.data.dms.find((entry) => entry.dm.id === directDmId);
    assert.equal(ownerEntry?.activeCall, undefined, 'the caller does not see a waiting ring');
    const directMissed = await directGuestSocket.next(
      (data) => data.type === 'dm:missed' && data.dmId === directDmId,
      4000,
    );
    assert.equal(directMissed.group, false, 'the missed event is marked as a direct call');
    assert.equal(directMissed.missed?.caller?.id, ownerId);
    const directEnd = await directGuestSocket.next(
      (data) => data.type === 'dm:call-end' && data.dmId === directDmId,
      2000,
    );
    assert.equal(directEnd.timeout, true, 'the server ends the unanswered direct call for both');
    const ownerEnd = await directOwnerSocket.next(
      (data) => data.type === 'dm:call-end' && data.dmId === directDmId,
      2000,
    );
    assert.equal(ownerEnd.timeout, true, 'the caller gets the timeout end event');
    const directMissedList = await apiFetch(base, `/api/dms/${directDmId}/missed`, {
      cookie: comfortGuest,
    });
    assert.equal(
      directMissedList.data.missed[0]?.id,
      directMissed.missed.id,
      'the server stores a missed one to one call',
    );
    directOwnerSocket.ws.send(JSON.stringify({ type: 'voice:leave', channelId: directRoom }));
    await sleep(150);
    const afterTimeoutList = await apiFetch(base, '/api/dms', { cookie: comfortGuest });
    const afterTimeoutEntry = afterTimeoutList.data.dms.find((entry) => entry.dm.id === directDmId);
    assert.equal(
      afterTimeoutEntry?.activeCall?.ringing,
      undefined,
      'a finished one to one call does not come back as a ring from the snapshot',
    );

    // Declining a direct call stores one missed call at once. The caller's
    // hang-up after the end event must not add a duplicate.
    const beforeDecline = await apiFetch(base, `/api/dms/${directDmId}/missed`, {
      cookie: comfortGuest,
    });
    assert.equal(
      beforeDecline.data.missed.length,
      1,
      'a timed out direct call leaves one missed row after the caller hangs up',
    );
    const beforeDeclineIds = new Set(beforeDecline.data.missed.map((entry) => entry.id));
    directOwnerSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: directRoom }));
    await directOwnerSocket.next(
      (data) => data.type === 'voice:joined' && data.channelId === directRoom,
    );
    const secondRing = await directGuestSocket.next(
      (data) => data.type === 'dm:call' && data.dmId === directDmId && data.at !== directRing.at,
      2000,
    );
    const declineRingAt = secondRing.at;
    const declined = await apiFetch(base, `/api/dms/${directDmId}/decline-call`, {
      method: 'POST',
      cookie: comfortGuest,
    });
    assert.equal(declined.status, 200, 'a direct call can be declined');
    const declineMissed = await directGuestSocket.next(
      (data) =>
        data.type === 'dm:missed' &&
        data.dmId === directDmId &&
        !beforeDeclineIds.has(data.missed?.id),
      2000,
    );
    assert.equal(declineMissed.missed?.caller?.id, ownerId, 'decline names the caller');
    assert.equal(beforeDeclineIds.has(declineMissed.missed.id), false, 'decline adds a fresh row');
    await directOwnerSocket.next(
      (data) => data.type === 'dm:call-end' && data.dmId === directDmId && !data.timeout,
      2000,
    );
    directOwnerSocket.ws.send(JSON.stringify({ type: 'voice:leave', channelId: directRoom }));
    await sleep(250);
    const afterDecline = await apiFetch(base, `/api/dms/${directDmId}/missed`, {
      cookie: comfortGuest,
    });
    assert.equal(
      afterDecline.data.missed.filter((entry) => entry.id === declineMissed.missed.id).length,
      1,
      'decline and the caller hang-up store only one missed call',
    );

    // A caller who hangs up before an answer also stores a missed direct call.
    directOwnerSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: directRoom }));
    await directOwnerSocket.next(
      (data) => data.type === 'voice:joined' && data.channelId === directRoom,
    );
    await directGuestSocket.next(
      (data) =>
        data.type === 'dm:call' &&
        data.dmId === directDmId &&
        data.at !== directRing.at &&
        data.at !== declineRingAt,
      2000,
    );
    directOwnerSocket.ws.send(JSON.stringify({ type: 'voice:leave', channelId: directRoom }));
    const cancelMissed = await directGuestSocket.next(
      (data) =>
        data.type === 'dm:missed' &&
        data.dmId === directDmId &&
        data.missed?.id !== declineMissed.missed.id &&
        !beforeDeclineIds.has(data.missed?.id),
      2000,
    );
    assert.equal(cancelMissed.missed?.caller?.id, ownerId, 'a cancelled ring names the caller');
    const cancelEnd = await directGuestSocket.next(
      (data) => data.type === 'dm:call-end' && data.dmId === directDmId && !data.timeout,
      2000,
    );
    assert.ok(cancelEnd, 'a cancelled direct call ends for the person who was rung');
    const cancelList = await apiFetch(base, `/api/dms/${directDmId}/missed`, {
      cookie: comfortGuest,
    });
    assert.equal(
      cancelList.data.missed[0]?.id,
      cancelMissed.missed.id,
      'a caller hang-up before an answer stores the missed call',
    );
    await directOwnerSocket.next(
      (data) => data.type === 'dm:call-end' && data.dmId === directDmId && !data.timeout,
      2000,
    );

    // Leaving an answered one to one call ends it for both people, so the
    // person still connected does not sit in the room alone. Neither hang-up
    // may add a missed-call row: both people answered before the call ended.
    const answeredBefore = await apiFetch(base, `/api/dms/${directDmId}/missed`, {
      cookie: comfortGuest,
    });
    const answeredBeforeIds = new Set(answeredBefore.data.missed.map((entry) => entry.id));
    const ownerBefore = await apiFetch(base, `/api/dms/${directDmId}/missed`, {
      cookie: owner,
    });
    const ownerBeforeIds = new Set(ownerBefore.data.missed.map((entry) => entry.id));
    directOwnerSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: directRoom }));
    await directOwnerSocket.next(
      (data) => data.type === 'voice:joined' && data.channelId === directRoom,
    );
    directGuestSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: directRoom }));
    await directGuestSocket.next(
      (data) => data.type === 'voice:joined' && data.channelId === directRoom,
    );
    directGuestSocket.ws.send(JSON.stringify({ type: 'voice:leave', channelId: directRoom }));
    const leftEnd = await directOwnerSocket.next(
      (data) => data.type === 'dm:call-end' && data.dmId === directDmId && !data.timeout,
      2000,
    );
    assert.ok(leftEnd, 'a one to one call ends for both when one person leaves');
    await directGuestSocket.next(
      (data) => data.type === 'dm:call-end' && data.dmId === directDmId && !data.timeout,
      2000,
    );
    directOwnerSocket.ws.send(JSON.stringify({ type: 'voice:leave', channelId: directRoom }));
    await sleep(300);
    const answeredAfter = await apiFetch(base, `/api/dms/${directDmId}/missed`, {
      cookie: comfortGuest,
    });
    assert.equal(
      answeredAfter.data.missed.filter((entry) => !answeredBeforeIds.has(entry.id)).length,
      0,
      'hanging up an answered direct call does not add a missed call for the callee',
    );
    const ownerAfter = await apiFetch(base, `/api/dms/${directDmId}/missed`, {
      cookie: owner,
    });
    assert.equal(
      ownerAfter.data.missed.filter((entry) => !ownerBeforeIds.has(entry.id)).length,
      0,
      'hanging up an answered direct call does not add a missed call for the caller',
    );

    // A direct call rings the one person it is for even on Do Not Disturb,
    // and the DM list snapshot restores that ring after a reload.
    await db.run("UPDATE users SET status = 'dnd' WHERE id = $1", [comfortGuestId]);
    const dndStart = Date.now();
    directOwnerSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: directRoom }));
    await directOwnerSocket.next(
      (data) => data.type === 'voice:joined' && data.channelId === directRoom,
    );
    const dndRing = await directGuestSocket.next(
      (data) =>
        data.type === 'dm:call' && data.dmId === directDmId && data.at >= dndStart,
      2000,
    );
    assert.equal(dndRing.from.id, ownerId, 'a direct call still reaches a Do Not Disturb person');
    const dndList = await apiFetch(base, '/api/dms', { cookie: comfortGuest });
    const dndEntry = dndList.data.dms.find((entry) => entry.dm.id === directDmId);
    assert.equal(
      dndEntry?.activeCall?.ringing,
      true,
      'the DM list still marks a waiting direct ring on Do Not Disturb',
    );
    directOwnerSocket.ws.send(JSON.stringify({ type: 'voice:leave', channelId: directRoom }));
    await directGuestSocket.next(
      (data) => data.type === 'dm:call-end' && data.dmId === directDmId,
      2000,
    );
    await db.run("UPDATE users SET status = 'online' WHERE id = $1", [comfortGuestId]);
  } finally {
    directOwnerSocket.ws.close();
    directGuestSocket.ws.close();
  }
}
