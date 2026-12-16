// Feature checks for group direct messages, safety, calls and blocking.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { apiFetch, login } from '../helpers.mjs';

export async function runGroupDmChecks(ctx) {
  const { base, db, owner, member, ownerId, memberId, now, password, hashPassword, dmId, outsider, socketFor } = ctx;

  /* ---------------------------------------------------------- group dms */

  const groupmateId = crypto.randomUUID();
  const lateId = crypto.randomUUID();
  for (const [id, username, name] of [
    [groupmateId, 'feature_group', 'Feature Group'],
    [lateId, 'feature_late', 'Feature Late'],
  ]) {
    await db.run(
      `INSERT INTO users (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
       VALUES ($1, $2, $3, $4, '#ffb86b', '1000', 'online', $5)`,
      [id, username, name, hashPassword(password), now],
    );
  }
  const groupmate = await login(base, 'feature_group', password);
  const late = await login(base, 'feature_late', password);
  ctx.late = late;

  const notFriendGroup = await apiFetch(base, '/api/dms/group', {
    method: 'POST',
    cookie: owner,
    body: { userIds: [memberId, groupmateId], name: 'Weekend Crew' },
  });
  assert.equal(
    notFriendGroup.status,
    403,
    'a group can only hold friends of the person making it',
  );
  const tooMany = await apiFetch(base, '/api/dms/group', {
    method: 'POST',
    cookie: owner,
    body: { userIds: Array.from({ length: 10 }, () => crypto.randomUUID()), name: 'Too Big' },
  });
  assert.equal(tooMany.status, 400, 'a group holds at most ten people');
  for (const [a, b] of [
    [ownerId, groupmateId],
    [memberId, groupmateId],
  ]) {
    await db.run(
      "INSERT INTO friendships (id, requester_id, addressee_id, status, created_at) VALUES ($1, $2, $3, 'accepted', $4)",
      [crypto.randomUUID(), a, b, now],
    );
  }

  const groupCreate = await apiFetch(base, '/api/dms/group', {
    method: 'POST',
    cookie: owner,
    body: { userIds: [memberId, groupmateId], name: '  Weekend Crew  ' },
  });
  assert.equal(groupCreate.status, 201, `create group: ${JSON.stringify(groupCreate.data)}`);
  const groupDm = groupCreate.data.dm;
  assert.equal(groupDm.isGroup, true, 'the new conversation is a group');
  assert.equal(groupDm.name, 'Weekend Crew', 'the group keeps its name');
  assert.equal(groupDm.peer, null, 'a group has no single peer');
  assert.equal(groupDm.members.length, 3, 'all three people are in the group');

  for (const cookie of [owner, member, groupmate]) {
    const list = await apiFetch(base, '/api/dms', { cookie });
    const entry = list.data.dms.find((row) => row.dm.id === groupDm.id);
    assert.ok(entry, 'the group is in every member list');
    assert.equal(entry.dm.isGroup, true);
    assert.equal(entry.dm.name, 'Weekend Crew');
    assert.equal(entry.dm.members.length, 3);
  }

  // A group can be reported as a whole; only its members may do that.
  const groupReport = await apiFetch(base, '/api/reports', {
    method: 'POST',
    cookie: groupmate,
    body: { dmId: groupDm.id, reason: 'harassment', note: 'Group safety test' },
  });
  assert.equal(groupReport.status, 201, `report a group: ${JSON.stringify(groupReport.data)}`);
  const outsiderReport = await apiFetch(base, '/api/reports', {
    method: 'POST',
    cookie: outsider,
    body: { dmId: groupDm.id, reason: 'spam' },
  });
  assert.equal(outsiderReport.status, 404, 'an outsider cannot report a group');
  const memberReport = await apiFetch(base, '/api/reports', {
    method: 'POST',
    cookie: groupmate,
    body: { userId: ownerId, dmId: groupDm.id, reason: 'harassment', note: 'Member safety test' },
  });
  assert.equal(memberReport.status, 201, `report a member in a group: ${JSON.stringify(memberReport.data)}`);
  const operatorReports = await apiFetch(base, '/api/reports', { cookie: owner });
  assert.equal(operatorReports.status, 200, 'the operator reads the report inbox');
  const reportedGroup = operatorReports.data.reports.find((row) => row.note === 'Group safety test');
  assert.equal(reportedGroup?.dmName, 'Weekend Crew', 'a group report keeps the group name');
  const reportedMember = operatorReports.data.reports.find((row) => row.note === 'Member safety test');
  assert.equal(reportedMember?.target?.id, ownerId, 'a member report names the member');
  assert.equal(reportedMember?.dmName, 'Weekend Crew', 'a member report keeps the group name');

  // A report keeps the group name even after the group closes.
  const snapshotCreate = await apiFetch(base, '/api/dms/group', {
    method: 'POST',
    cookie: owner,
    body: { userIds: [memberId, groupmateId], name: 'Snapshot Crew' },
  });
  assert.equal(snapshotCreate.status, 201, `snapshot group: ${JSON.stringify(snapshotCreate.data)}`);
  const snapshotDm = snapshotCreate.data.dm;
  const snapshotReport = await apiFetch(base, '/api/reports', {
    method: 'POST',
    cookie: groupmate,
    body: { dmId: snapshotDm.id, reason: 'spam', note: 'Snapshot test' },
  });
  assert.equal(snapshotReport.status, 201, `snapshot report: ${JSON.stringify(snapshotReport.data)}`);
  for (const [cookie, userId] of [
    [owner, ownerId],
    [member, memberId],
  ]) {
    const left = await apiFetch(base, `/api/dms/${snapshotDm.id}/members/${userId}`, {
      method: 'DELETE',
      cookie,
    });
    assert.equal(left.status, 200, 'a member leaves the snapshot group');
  }
  const afterDissolveReports = await apiFetch(base, '/api/reports', { cookie: owner });
  const dissolvedReport = afterDissolveReports.data.reports.find((row) => row.note === 'Snapshot test');
  assert.equal(
    dissolvedReport?.dmName,
    'Snapshot Crew',
    'a report keeps the group name after the group closes',
  );

  // One to one conversations keep working beside groups.
  const directAgain = await apiFetch(base, '/api/dms', {
    method: 'POST',
    cookie: owner,
    body: { userId: memberId },
  });
  assert.equal(directAgain.status, 201);
  assert.equal(directAgain.data.dm.id, dmId, 'the old one to one thread is reused');
  assert.equal(directAgain.data.dm.isGroup, false);
  assert.equal(directAgain.data.dm.peer.id, memberId);

  const groupOwnerSocket = await socketFor(owner);
  const groupMemberSocket = await socketFor(member);
  const groupmateSocket = await socketFor(groupmate);
  const groupLateSocket = await socketFor(late);
  try {
    const groupPost = await apiFetch(base, `/api/dms/${groupDm.id}/messages`, {
      method: 'POST',
      cookie: owner,
      body: { content: 'Hello group.', id: crypto.randomUUID() },
    });
    assert.equal(groupPost.status, 201, `group message: ${JSON.stringify(groupPost.data)}`);
    const groupMessageId = groupPost.data.message.id;
    const messageReport = await apiFetch(base, '/api/reports', {
      method: 'POST',
      cookie: groupmate,
      body: { dmMessageId: groupMessageId, reason: 'spam', note: 'Group message report test' },
    });
    assert.equal(messageReport.status, 201, `report a group message: ${JSON.stringify(messageReport.data)}`);
    const afterMessageReport = await apiFetch(base, '/api/reports', { cookie: owner });
    const reportedMessage = afterMessageReport.data.reports.find(
      (row) => row.note === 'Group message report test',
    );
    assert.equal(reportedMessage?.target?.id, ownerId, 'a group message report names its author');
    assert.equal(reportedMessage?.dmName, 'Weekend Crew', 'a group message report keeps the group name');
    const memberPush = await groupMemberSocket.next(
      (data) => data.type === 'dm:create' && data.message?.id === groupMessageId,
    );
    const groupmatePush = await groupmateSocket.next(
      (data) => data.type === 'dm:create' && data.message?.id === groupMessageId,
    );
    const typingStop = await groupMemberSocket.next(
      (data) =>
        data.type === 'dm:typing' &&
        data.dmId === groupDm.id &&
        data.userId === ownerId &&
        data.stop === true,
    );
    assert.equal(typingStop.stop, true, 'sending a group message stops its typing label');
    assert.equal(memberPush.dm?.isGroup, true, 'the pushed group view is a group');
    assert.ok(memberPush.unread >= 1, 'a group message counts as unread for other members');
    assert.equal(groupmatePush.message.content, 'Hello group.');

    for (const cookie of [member, groupmate]) {
      const list = await apiFetch(base, '/api/dms', { cookie });
      const entry = list.data.dms.find((row) => row.dm.id === groupDm.id);
      assert.ok(entry.unread >= 1, 'group messages mark the conversation unread');
      assert.equal(entry.dm.lastMessage.content, 'Hello group.');
    }
    const ownerGroupList = await apiFetch(base, '/api/dms', { cookie: owner });
    assert.equal(
      ownerGroupList.data.dms.find((row) => row.dm.id === groupDm.id)?.unread,
      0,
      'your own group message is not unread',
    );

    const groupTyping = groupMemberSocket.next(
      (data) => data.type === 'dm:typing' && data.dmId === groupDm.id && data.userId === ownerId,
    );
    await apiFetch(base, `/api/dms/${groupDm.id}/typing`, { method: 'POST', cookie: owner });
    assert.equal((await groupTyping).displayName, 'Feature Owner', 'group typing reaches other members');

    const renamePush = groupMemberSocket.next(
      (data) => data.type === 'dm:change' && data.dmId === groupDm.id && data.dm?.name === 'Saturday Crew',
    );
    const renamed = await apiFetch(base, `/api/dms/${groupDm.id}`, {
      method: 'PATCH',
      cookie: member,
      body: { name: ' Saturday Crew ' },
    });
    assert.equal(renamed.status, 200, `rename group: ${JSON.stringify(renamed.data)}`);
    assert.equal(renamed.data.dm.name, 'Saturday Crew');
    assert.equal((await renamePush).dm.name, 'Saturday Crew', 'renaming reaches every member');

    const notFriendAdd = await apiFetch(base, `/api/dms/${groupDm.id}/members`, {
      method: 'POST',
      cookie: owner,
      body: { userIds: [lateId] },
    });
    assert.equal(notFriendAdd.status, 403, 'only friends can be added to a group');
    await db.run(
      "INSERT INTO friendships (id, requester_id, addressee_id, status, created_at) VALUES ($1, $2, $3, 'accepted', $4)",
      [crypto.randomUUID(), ownerId, lateId, now],
    );
    const lateChange = groupLateSocket.next(
      (data) => data.type === 'dm:change' && data.dmId === groupDm.id && data.dm?.members?.length === 4,
    );
    const added = await apiFetch(base, `/api/dms/${groupDm.id}/members`, {
      method: 'POST',
      cookie: owner,
      body: { userIds: [lateId] },
    });
    assert.equal(added.status, 200, `add member: ${JSON.stringify(added.data)}`);
    assert.equal(added.data.dm.members.length, 4, 'the added friend joins the group');
    const lateView = await lateChange;
    assert.equal(lateView.dm.members.length, 4);
    const lateHistory = await apiFetch(base, `/api/dms/${groupDm.id}/messages`, { cookie: late });
    assert.equal(lateHistory.status, 200, 'a new group member can read the history');
    assert.ok(lateHistory.data.messages.some((row) => row.id === groupMessageId));
    assert.equal(
      lateHistory.data.messages.find((row) => row.id === groupMessageId)?.author?.displayName,
      'Feature Owner',
      'old messages carry their writer for a newly added member',
    );
    const lateListAfterAdd = await apiFetch(base, '/api/dms', { cookie: late });
    assert.equal(
      lateListAfterAdd.data.dms.find((row) => row.dm.id === groupDm.id)?.unread,
      0,
      'history from before joining is not counted as unread',
    );
    const groupmatePost = await apiFetch(base, `/api/dms/${groupDm.id}/messages`, {
      method: 'POST',
      cookie: groupmate,
      body: { content: 'A line from the groupmate.', id: crypto.randomUUID() },
    });
    assert.equal(groupmatePost.status, 201, 'a second member writes in the group');
    const duplicateAdd = await apiFetch(base, `/api/dms/${groupDm.id}/members`, {
      method: 'POST',
      cookie: owner,
      body: { userIds: [lateId] },
    });
    assert.equal(duplicateAdd.status, 409, 'an existing member is not added twice');

    // Saved group messages and search name the group, not a missing peer.
    const groupSave = await apiFetch(base, `/api/dm-messages/${groupMessageId}/save`, {
      method: 'PUT',
      cookie: member,
      body: {},
    });
    assert.equal(groupSave.status, 200);
    const savedGroups = await apiFetch(base, '/api/saved', { cookie: member });
    const savedGroup = savedGroups.data.saved.find((row) => row.id === groupMessageId);
    assert.ok(savedGroup, 'a group message can be saved');
    assert.equal(savedGroup.dmName, 'Saturday Crew', 'a saved group message names the group');
    const searchGroup = await apiFetch(base, '/api/search/messages?q=Hello%20group', {
      cookie: member,
    });
    assert.ok(
      searchGroup.data.results.some(
        (row) => row.dmId === groupDm.id && row.channelName === 'Saturday Crew',
      ),
      'search finds group messages and names the group',
    );
    // A removed member no longer finds or reads the group.
    const groupRoom = `dm:${groupDm.id}`;

    // A group call rings every other member and holds more than two people.
    groupOwnerSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: groupRoom }));
    const groupOwnerJoin = await groupOwnerSocket.next(
      (data) => data.type === 'voice:joined' && data.channelId === groupRoom,
    );
    assert.deepEqual(groupOwnerJoin.peers, [], 'the first caller starts alone');
    for (const socket of [groupMemberSocket, groupmateSocket, groupLateSocket]) {
      const ring = await socket.next(
        (data) => data.type === 'dm:call' && data.dmId === groupDm.id && data.from?.id === ownerId,
      );
      assert.equal(ring.channelId, groupRoom, 'every other member is rung');
    }
    groupMemberSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: groupRoom }));
    const groupMemberJoin = await groupMemberSocket.next(
      (data) => data.type === 'voice:joined' && data.channelId === groupRoom,
    );
    assert.deepEqual(groupMemberJoin.peers, [ownerId], 'the second member joins the group call');
    await groupOwnerSocket.next(
      (data) => data.type === 'voice:join' && data.channelId === groupRoom && data.userId === memberId,
    );
    groupmateSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: groupRoom }));
    const groupmateJoin = await groupmateSocket.next(
      (data) => data.type === 'voice:joined' && data.channelId === groupRoom,
    );
    assert.equal(groupmateJoin.peers.length, 2, 'a group call has room for a third person');
    assert.ok(groupmateJoin.peers.includes(ownerId) && groupmateJoin.peers.includes(memberId));
    groupLateSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: groupRoom }));
    const lateJoin = await groupLateSocket.next(
      (data) => data.type === 'voice:joined' && data.channelId === groupRoom,
    );
    assert.equal(lateJoin.peers.length, 3, 'a fourth member joins the same call');

    // Everyone leaves; the empty room ends the call for the members.
    for (const socket of [groupOwnerSocket, groupMemberSocket, groupmateSocket, groupLateSocket]) {
      socket.ws.send(JSON.stringify({ type: 'voice:leave', channelId: groupRoom }));
    }
    await groupOwnerSocket.next(
      (data) => data.type === 'voice:leave' && data.channelId === groupRoom && data.userId === lateId,
    );
    await groupOwnerSocket.next(
      (data) => data.type === 'dm:call-end' && data.dmId === groupDm.id,
    );

    // Removing someone from the group also takes them out of the call and
    // makes the conversation disappear for them.
    groupmateSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: groupRoom }));
    await groupmateSocket.next(
      (data) => data.type === 'voice:joined' && data.channelId === groupRoom,
    );
    const removedEvent = groupmateSocket.next(
      (data) => data.type === 'dm:removed' && data.dmId === groupDm.id,
    );
    const removedVoice = groupmateSocket.next(
      (data) => data.type === 'voice:leave' && data.channelId === groupRoom && data.userId === groupmateId,
    );
    const afterRemoveChange = groupOwnerSocket.next(
      (data) => data.type === 'dm:change' && data.dmId === groupDm.id && data.dm?.members?.length === 3,
    );
    const removed = await apiFetch(base, `/api/dms/${groupDm.id}/members/${groupmateId}`, {
      method: 'DELETE',
      cookie: owner,
    });
    assert.equal(removed.status, 200, `remove member: ${JSON.stringify(removed.data)}`);
    assert.equal(removed.data.dm.members.length, 3);
    await removedEvent;
    await removedVoice;
    assert.equal((await afterRemoveChange).dm.members.length, 3);
    const removedList = await apiFetch(base, '/api/dms', { cookie: groupmate });
    assert.ok(!removedList.data.dms.some((row) => row.dm.id === groupDm.id), 'the group leaves their list');
    const removedRead = await apiFetch(base, `/api/dms/${groupDm.id}/messages`, { cookie: groupmate });
    assert.equal(removedRead.status, 404, 'a removed member cannot read group messages');
    const gracefulHistory = await apiFetch(base, `/api/dms/${groupDm.id}/messages`, { cookie: member });
    assert.equal(
      gracefulHistory.data.messages.find((row) => row.content === 'A line from the groupmate.')?.author
        ?.displayName,
      'Feature Group',
      'a removed member keeps their name on old messages',
    );
    const removedSave = await apiFetch(base, `/api/dm-messages/${groupMessageId}/save`, {
      method: 'PUT',
      cookie: groupmate,
      body: {},
    });
    assert.equal(removedSave.status, 404, 'a removed member cannot save group messages');
    const removedTyping = await apiFetch(base, `/api/dms/${groupDm.id}/typing`, {
      method: 'POST',
      cookie: groupmate,
    });
    assert.equal(removedTyping.status, 404, 'a removed member cannot type in the group');
    const removedCall = groupmateSocket.next(
      (data) => data.type === 'voice:error' && data.message === 'That call is not yours to join.',
    );
    groupmateSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: groupRoom }));
    await removedCall;

    // One person leaves, then another: the group disappears when only one is left.
    const leaveSelf = await apiFetch(base, `/api/dms/${groupDm.id}/members/${lateId}`, {
      method: 'DELETE',
      cookie: late,
    });
    assert.equal(leaveSelf.status, 200, 'a member can leave a group');
    const afterLeave = await apiFetch(base, '/api/dms', { cookie: owner });
    const remainingGroup = afterLeave.data.dms.find((row) => row.dm.id === groupDm.id);
    assert.ok(remainingGroup, 'the group stays while two people remain');
    assert.equal(remainingGroup.dm.members.length, 2);
    const lastLeave = await apiFetch(base, `/api/dms/${groupDm.id}/members/${memberId}`, {
      method: 'DELETE',
      cookie: member,
    });
    assert.equal(lastLeave.status, 200, 'leaving the last pair closes the group');
    for (const cookie of [owner, member]) {
      const list = await apiFetch(base, '/api/dms', { cookie });
      assert.ok(!list.data.dms.some((row) => row.dm.id === groupDm.id), 'a closed group is gone');
    }

    // Adding a third person to a one to one thread turns that thread into a
    // group and keeps its history. A new one to one thread still works.
    const directLate = await apiFetch(base, '/api/dms', {
      method: 'POST',
      cookie: owner,
      body: { userId: lateId },
    });
    assert.equal(directLate.status, 201, `one to one with late: ${JSON.stringify(directLate.data)}`);
    const directLateId = directLate.data.dm.id;
    assert.equal(directLate.data.dm.isGroup, false);
    const directLateMessage = await apiFetch(base, `/api/dms/${directLateId}/messages`, {
      method: 'POST',
      cookie: owner,
      body: { content: 'History before the group.', id: crypto.randomUUID() },
    });
    assert.equal(directLateMessage.status, 201);
    const converted = await apiFetch(base, `/api/dms/${directLateId}/members`, {
      method: 'POST',
      cookie: owner,
      body: { userIds: [memberId] },
    });
    assert.equal(converted.status, 200, `convert one to one: ${JSON.stringify(converted.data)}`);
    assert.equal(converted.data.dm.id, directLateId, 'the conversation id stays the same');
    assert.equal(converted.data.dm.isGroup, true, 'adding a third person makes a group');
    assert.equal(converted.data.dm.members.length, 3);
    const convertedHistory = await apiFetch(base, `/api/dms/${directLateId}/messages`, {
      cookie: late,
    });
    assert.equal(convertedHistory.status, 200);
    assert.equal(convertedHistory.data.messages[0].content, 'History before the group.');
    const freshDirect = await apiFetch(base, '/api/dms', {
      method: 'POST',
      cookie: owner,
      body: { userId: lateId },
    });
    assert.equal(freshDirect.status, 201);
    assert.notEqual(freshDirect.data.dm.id, directLateId, 'a new one to one thread opens after the conversion');
    assert.equal(freshDirect.data.dm.isGroup, false);

    // Blocking stops a one to one thread from being turned into a group to
    // get around the block, and a group cannot join two people who blocked
    // each other.
    const blockedPairDm = await apiFetch(base, '/api/dms', {
      method: 'POST',
      cookie: member,
      body: { userId: groupmateId },
    });
    assert.equal(blockedPairDm.status, 201, `blocked pair dm: ${JSON.stringify(blockedPairDm.data)}`);
    const blockedPairId = blockedPairDm.data.dm.id;
    const blockResult = await apiFetch(base, `/api/blocks/${groupmateId}`, {
      method: 'POST',
      cookie: member,
    });
    assert.equal(blockResult.status, 200, 'the member blocks the groupmate');
    const blockedConvert = await apiFetch(base, `/api/dms/${blockedPairId}/members`, {
      method: 'POST',
      cookie: groupmate,
      body: { userIds: [ownerId] },
    });
    assert.equal(
      blockedConvert.status,
      403,
      'a blocked one to one conversation cannot be turned into a group',
    );
    const blockedGroup = await apiFetch(base, '/api/dms/group', {
      method: 'POST',
      cookie: owner,
      body: { userIds: [memberId, groupmateId], name: 'Blocked pair' },
    });
    assert.equal(
      blockedGroup.status,
      403,
      'a new group cannot hold two people who blocked each other',
    );

    // Blocking protects shared groups: the blocked person leaves every shared
    // group, loses its history and call, and cannot be added back.
    const lateRemoved = groupLateSocket.next(
      (data) => data.type === 'dm:removed' && data.dmId === directLateId,
    );
    const blockLate = await apiFetch(base, `/api/blocks/${lateId}`, {
      method: 'POST',
      cookie: owner,
    });
    assert.equal(blockLate.status, 200, 'the owner blocks the late member');
    await lateRemoved;
    const ownerAfterBlock = await apiFetch(base, '/api/dms', { cookie: owner });
    const blockedGroupEntry = ownerAfterBlock.data.dms.find((row) => row.dm.id === directLateId);
    assert.ok(blockedGroupEntry, 'the shared group stays for the people left');
    assert.ok(
      blockedGroupEntry.dm.members.every((member) => member.id !== lateId),
      'the blocked person is removed from the shared group',
    );
    const lateAfterBlock = await apiFetch(base, '/api/dms', { cookie: late });
    assert.ok(
      !lateAfterBlock.data.dms.some((row) => row.dm.id === directLateId),
      'the blocked person loses the shared group',
    );
    const lateGroupRead = await apiFetch(base, `/api/dms/${directLateId}/messages`, {
      cookie: late,
    });
    assert.equal(lateGroupRead.status, 404, 'the blocked person cannot read the group');
    const reAddLate = await apiFetch(base, `/api/dms/${directLateId}/members`, {
      method: 'POST',
      cookie: owner,
      body: { userIds: [lateId] },
    });
    assert.equal(reAddLate.status, 403, 'a blocked person cannot be added back to the group');
    const reAddLateByMember = await apiFetch(base, `/api/dms/${directLateId}/members`, {
      method: 'POST',
      cookie: member,
      body: { userIds: [lateId] },
    });
    assert.equal(
      reAddLateByMember.status,
      403,
      'another member cannot add someone blocked by a group member',
    );
    const lateGroupCall = groupLateSocket.next(
      (data) => data.type === 'voice:error' && data.message === 'That call is not yours to join.',
    );
    groupLateSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: `dm:${directLateId}` }));
    await lateGroupCall;
  } finally {
    groupOwnerSocket.ws.close();
    groupMemberSocket.ws.close();
    groupmateSocket.ws.close();
    groupLateSocket.ws.close();
  }
}
