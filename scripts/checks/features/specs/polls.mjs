// Feature checks for poll creation, voting, closing and realtime vote privacy.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { apiFetch, login } from '../helpers.mjs';

export async function runPollChecks(ctx) {
  const { base, db, owner, member, general, password, hashPassword, socketFor } = ctx;

  /* ------------------------------------------------------------- polls */

  const pollBad = await apiFetch(base, `/api/channels/${general.id}/polls`, {
    method: 'POST',
    cookie: owner,
    body: { question: 'Pick one', options: ['Same', 'same'], durationHours: 24 },
  });
  assert.equal(pollBad.status, 400, 'duplicate poll answers are refused');
  const pollTooFew = await apiFetch(base, `/api/channels/${general.id}/polls`, {
    method: 'POST',
    cookie: owner,
    body: { question: 'Pick one', options: ['Only one'], durationHours: 24 },
  });
  assert.equal(pollTooFew.status, 400, 'a poll needs at least two answers');
  const pollCreated = await apiFetch(base, `/api/channels/${general.id}/polls`, {
    method: 'POST',
    cookie: owner,
    body: {
      question: 'Where should we meet?',
      options: ['Library', 'Park', 'Cafe'],
      durationHours: 24,
    },
  });
  assert.equal(pollCreated.status, 201, `create poll: ${JSON.stringify(pollCreated.data)}`);
  const pollMessage = pollCreated.data.message;
  assert.equal(pollMessage.poll.question, 'Where should we meet?');
  assert.equal(pollMessage.poll.options.length, 3);
  assert.equal(pollMessage.poll.totalVotes, 0);
  assert.equal(pollMessage.poll.myVote, null);
  assert.ok(pollMessage.poll.expiresAt > Date.now(), 'the poll has an end time');
  assert.equal(pollMessage.poll.closed, false);

  // Create Polls is a channel permission, like Discord. A channel override can
  // deny it for members without taking away their other rights.
  const denyPolls = await apiFetch(base, `/api/channels/${general.id}/permissions`, {
    method: 'PUT',
    cookie: owner,
    body: { roleId: 'member', allow: [], deny: ['createPolls'] },
  });
  assert.equal(denyPolls.status, 200, `deny polls: ${JSON.stringify(denyPolls.data)}`);
  const deniedPoll = await apiFetch(base, `/api/channels/${general.id}/polls`, {
    method: 'POST',
    cookie: member,
    body: { question: 'Blocked poll', options: ['A', 'B'], durationHours: 24 },
  });
  assert.equal(deniedPoll.status, 403, 'a channel override can deny poll creation');
  const allowPolls = await apiFetch(base, `/api/channels/${general.id}/permissions`, {
    method: 'PUT',
    cookie: owner,
    body: { roleId: 'member', allow: [], deny: [] },
  });
  assert.equal(allowPolls.status, 200, `allow polls: ${JSON.stringify(allowPolls.data)}`);
  const memberPoll = await apiFetch(base, `/api/channels/${general.id}/polls`, {
    method: 'POST',
    cookie: member,
    body: { question: 'Member poll', options: ['A', 'B'], durationHours: 24 },
  });
  assert.equal(memberPoll.status, 201, `member poll: ${JSON.stringify(memberPoll.data)}`);
  const memberPollDelete = await apiFetch(base, `/api/messages/${memberPoll.data.message.id}`, {
    method: 'DELETE',
    cookie: member,
  });
  assert.equal(memberPollDelete.status, 200, 'a member can delete their own poll');

  // Voting follows View Channel, not Add Reactions. A read-only member can
  // still vote, as on Discord.
  const denyReactions = await apiFetch(base, `/api/channels/${general.id}/permissions`, {
    method: 'PUT',
    cookie: owner,
    body: { roleId: 'member', allow: [], deny: ['addReactions'] },
  });
  assert.equal(denyReactions.status, 200, `deny reactions: ${JSON.stringify(denyReactions.data)}`);
  const voteWithoutReactions = await apiFetch(base, `/api/messages/${pollMessage.id}/poll/vote`, {
    method: 'POST',
    cookie: member,
    body: { optionIndex: 0 },
  });
  assert.equal(
    voteWithoutReactions.status,
    200,
    `a member can vote without Add Reactions: ${JSON.stringify(voteWithoutReactions.data)}`,
  );
  const removeWithoutReactions = await apiFetch(base, `/api/messages/${pollMessage.id}/poll/vote`, {
    method: 'POST',
    cookie: member,
    body: { optionIndex: 0, remove: true },
  });
  assert.equal(removeWithoutReactions.status, 200, 'a member can remove a vote without Add Reactions');
  const clearReactions = await apiFetch(base, `/api/channels/${general.id}/permissions`, {
    method: 'PUT',
    cookie: owner,
    body: { roleId: 'member', allow: [], deny: [] },
  });
  assert.equal(clearReactions.status, 200, `clear reactions: ${JSON.stringify(clearReactions.data)}`);

  const outsiderId = crypto.randomUUID();
  await db.run(
    `INSERT INTO users (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
     VALUES ($1, 'feature_outsider', 'Feature Outsider', $2, '#7c9cff', '1000', 'online', $3)`,
    [outsiderId, hashPassword(password), Date.now()],
  );
  const outsider = await login(base, 'feature_outsider', password);
  ctx.outsiderId = outsiderId;
  ctx.outsider = outsider;
  const outsiderPoll = await apiFetch(base, `/api/channels/${general.id}/polls`, {
    method: 'POST',
    cookie: outsider,
    body: { question: 'Not mine', options: ['A', 'B'], durationHours: 24 },
  });
  assert.equal(outsiderPoll.status, 404, 'an outsider cannot create a poll in this channel');
  const outsiderVote = await apiFetch(base, `/api/messages/${pollMessage.id}/poll/vote`, {
    method: 'POST',
    cookie: outsider,
    body: { optionIndex: 0 },
  });
  assert.equal(outsiderVote.status, 404, 'an outsider cannot vote in this poll');

  const badIndex = await apiFetch(base, `/api/messages/${pollMessage.id}/poll/vote`, {
    method: 'POST',
    cookie: member,
    body: { optionIndex: 9 },
  });
  assert.equal(badIndex.status, 400, 'an answer index outside the poll is refused');
  const pollOwnerSocket = await socketFor(owner);
  const pollMemberSocket = await socketFor(member);
  const publicPollEvent = pollOwnerSocket.next(
    (data) => data.type === 'message:update' && data.message?.id === pollMessage.id,
  );
  const ownPollEvent = pollMemberSocket.next(
    (data) =>
      data.type === 'message:update' &&
      data.message?.id === pollMessage.id &&
      data.message.poll &&
      Object.prototype.hasOwnProperty.call(data.message.poll, 'myVote'),
  );
  const pollVote = await apiFetch(base, `/api/messages/${pollMessage.id}/poll/vote`, {
    method: 'POST',
    cookie: member,
    body: { optionIndex: 1 },
  });
  const [seenPublic, seenOwn] = await Promise.all([publicPollEvent, ownPollEvent]);
  pollOwnerSocket.ws.close();
  pollMemberSocket.ws.close();
  assert.equal(
    Object.prototype.hasOwnProperty.call(seenPublic.message.poll, 'myVote'),
    false,
    'other members do not receive the voter choice in realtime',
  );
  assert.equal(seenOwn.message.poll.myVote, 1, 'the voter sessions receive their own choice');
  assert.equal(pollVote.status, 200, `vote: ${JSON.stringify(pollVote.data)}`);
  assert.equal(pollVote.data.message.poll.myVote, 1);
  assert.equal(pollVote.data.message.poll.totalVotes, 1);
  assert.equal(pollVote.data.message.poll.options[1].votes, 1);

  const pollReadMember = await apiFetch(base, `/api/channels/${general.id}/messages`, {
    cookie: member,
  });
  const seenByMember = pollReadMember.data.messages.find((row) => row.id === pollMessage.id);
  assert.equal(seenByMember.poll.myVote, 1, 'the voter sees their own choice');
  assert.equal(seenByMember.poll.totalVotes, 1);
  const pollReadOwner = await apiFetch(base, `/api/channels/${general.id}/messages`, {
    cookie: owner,
  });
  const seenByOwner = pollReadOwner.data.messages.find((row) => row.id === pollMessage.id);
  assert.equal(seenByOwner.poll.myVote, null, 'another person does not see the voter choice');
  assert.equal(seenByOwner.poll.totalVotes, 1);

  const pollMove = await apiFetch(base, `/api/messages/${pollMessage.id}/poll/vote`, {
    method: 'POST',
    cookie: member,
    body: { optionIndex: 0 },
  });
  assert.equal(pollMove.data.message.poll.totalVotes, 1, 'changing a vote does not add a vote');
  assert.equal(pollMove.data.message.poll.options[0].votes, 1);
  assert.equal(pollMove.data.message.poll.options[1].votes, 0);
  const pollRemove = await apiFetch(base, `/api/messages/${pollMessage.id}/poll/vote`, {
    method: 'POST',
    cookie: member,
    body: { optionIndex: 0, remove: true },
  });
  assert.equal(pollRemove.data.message.poll.totalVotes, 0, 'clicking the chosen answer removes the vote');
  assert.equal(pollRemove.data.message.poll.myVote, null);

  await db.run('UPDATE polls SET expires_at = $1 WHERE message_id = $2', [
    Date.now() - 1000,
    pollMessage.id,
  ]);
  const pollClosedRead = await apiFetch(base, `/api/channels/${general.id}/messages`, {
    cookie: member,
  });
  assert.equal(
    pollClosedRead.data.messages.find((row) => row.id === pollMessage.id)?.poll.closed,
    true,
    'an expired poll reads as closed',
  );
  const closedVote = await apiFetch(base, `/api/messages/${pollMessage.id}/poll/vote`, {
    method: 'POST',
    cookie: member,
    body: { optionIndex: 0 },
  });
  assert.equal(closedVote.status, 400, 'a closed poll refuses votes');

  const pollEdit = await apiFetch(base, `/api/messages/${pollMessage.id}`, {
    method: 'PATCH',
    cookie: owner,
    body: { content: 'changed' },
  });
  assert.equal(pollEdit.status, 400, 'a poll message cannot be edited into normal text');
  await apiFetch(base, `/api/messages/${pollMessage.id}`, { method: 'DELETE', cookie: owner });
  const pollGone = await apiFetch(base, `/api/messages/${pollMessage.id}/poll/vote`, {
    method: 'POST',
    cookie: member,
    body: { optionIndex: 0 },
  });
  assert.equal(pollGone.status, 404, 'deleting a poll removes its votes with it');
}
