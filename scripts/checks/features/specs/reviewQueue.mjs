// Feature checks for the membership review queue.
import assert from 'node:assert/strict';
import { apiFetch, createUserWithSession } from '../helpers.mjs';

export async function runReviewQueueChecks(ctx) {
  const { base, owner, ownerId, password, hashPassword } = ctx;
  await ctx.db.run("UPDATE users SET plan = 'pro' WHERE id = $1", [ownerId]);
  const created = await apiFetch(base, '/api/guilds', {
    method: 'POST',
    cookie: owner,
    body: { name: 'Review Lab', iconColor: '#5865f2' },
  });
  assert.equal(created.status, 201, `create review guild: ${JSON.stringify(created.data)}`);
  const guild = created.data.guild;
  const general = guild.channels.find((channel) => channel.name === 'general');
  assert.ok(general, 'the review server has a text channel');
  let invite = guild.inviteCode;
  if (!invite) {
    const made = await apiFetch(base, `/api/guilds/${guild.id}/invites`, {
      method: 'POST',
      cookie: owner,
      body: { maxUses: 20 },
    });
    invite = made.data.invite.code;
  }
  const url = `/api/guilds/${guild.id}/onboarding`;

  const earlyReview = await apiFetch(base, url, {
    method: 'PATCH',
    cookie: owner,
    body: { reviewEnabled: true },
  });
  assert.equal(earlyReview.status, 400, 'review needs membership screening first');
  assert.match(earlyReview.data.error, /membership screening/i);

  const rules = await apiFetch(base, `${url}/rules`, {
    method: 'PUT',
    cookie: owner,
    body: { rules: [{ title: 'Be kind', description: 'Treat people well.' }] },
  });
  assert.equal(rules.status, 200);
  const questions = await apiFetch(base, `${url}/questions`, {
    method: 'PUT',
    cookie: owner,
    body: { questions: [{ prompt: 'Why join?', options: ['Friends', 'Learning'] }] },
  });
  assert.equal(questions.status, 200);
  const questionId = questions.data.questions[0].id;
  const screening = await apiFetch(base, url, {
    method: 'PATCH',
    cookie: owner,
    body: { screeningEnabled: true },
  });
  assert.equal(screening.status, 200);
  const review = await apiFetch(base, url, {
    method: 'PATCH',
    cookie: owner,
    body: { reviewEnabled: true },
  });
  assert.equal(review.status, 200, `turn review on: ${JSON.stringify(review.data)}`);
  assert.equal(review.data.reviewEnabled, true);
  assert.equal(review.data.screeningEnabled, true);
  const settings = await apiFetch(base, url, { cookie: owner });
  assert.equal(settings.data.reviewEnabled, true, 'managers see review on');

  async function makeMember(label) {
    const account = await createUserWithSession(ctx.db, hashPassword(password), label);
    const joined = await apiFetch(base, `/api/invites/${invite}`, {
      method: 'POST',
      cookie: account.cookie,
    });
    assert.equal(joined.status, 200, `${label} joins: ${JSON.stringify(joined.data)}`);
    return account;
  }

  // First member: accepts the rules and waits in the queue.
  const first = await makeMember('review_one');
  let unseen = await ctx.socketFor(first.cookie);
  const accepted = await apiFetch(base, `${url}/accept`, {
    method: 'POST',
    cookie: first.cookie,
    body: { answers: [{ questionId, optionIndex: 1 }] },
  });
  assert.equal(accepted.status, 200, `accept for review: ${JSON.stringify(accepted.data)}`);
  assert.equal(accepted.data.accepted, false, 'review acceptance is not final');
  assert.equal(accepted.data.pending, true, 'the member waits for review');

  const mine = await apiFetch(base, url, { cookie: first.cookie });
  assert.equal(mine.data.pending, true);
  assert.equal(mine.data.reviewEnabled, true);
  const bootPending = await apiFetch(base, '/api/bootstrap', { cookie: first.cookie });
  const guildPending = bootPending.data.guilds.find((entry) => entry.id === guild.id);
  assert.equal(guildPending.screeningRequired, true, 'a pending member still cannot post');
  assert.equal(guildPending.reviewPending, true, 'the payload says review is pending');
  const pendingPost = await apiFetch(base, `/api/channels/${general.id}/messages`, {
    method: 'POST',
    cookie: first.cookie,
    body: { content: 'Post while pending' },
  });
  assert.equal(pendingPost.status, 403, 'posting waits for a moderator decision');
  assert.match(pendingPost.data.error, /Accept the server rules/);
  const ownerPost = await apiFetch(base, `/api/channels/${general.id}/messages`, {
    method: 'POST',
    cookie: owner,
    body: { content: 'Owner message for reactions' },
  });
  assert.equal(ownerPost.status, 201);
  const pendingReaction = await apiFetch(
    base,
    `/api/messages/${ownerPost.data.message.id}/reactions`,
    { method: 'POST', cookie: first.cookie, body: { emoji: '👍' } },
  );
  assert.equal(pendingReaction.status, 403, 'reactions wait for review approval');
  assert.match(pendingReaction.data.error, /Accept the server rules before reacting/);

  const memberQueue = await apiFetch(base, `${url}/review`, { cookie: first.cookie });
  assert.equal(memberQueue.status, 403, 'plain members cannot read the review queue');
  const memberApprove = await apiFetch(base, `${url}/review/${first.id}/approve`, {
    method: 'POST',
    cookie: first.cookie,
  });
  assert.equal(memberApprove.status, 403, 'plain members cannot approve themselves');

  const queue = await apiFetch(base, `${url}/review`, { cookie: owner });
  assert.equal(queue.status, 200, `review queue: ${JSON.stringify(queue.data)}`);
  assert.equal(queue.data.requests.length, 1);
  assert.equal(queue.data.requests[0].userId, first.id);
  assert.equal(queue.data.requests[0].answers[0].prompt, 'Why join?');
  assert.equal(queue.data.requests[0].answers[0].answer, 'Learning');

  const approveMissing = await apiFetch(
    base,
    `${url}/review/00000000-0000-4000-8000-000000000000/approve`,
    { method: 'POST', cookie: owner },
  );
  assert.equal(approveMissing.status, 404, 'approving an unknown request fails');

  unseen.clear();
  const approved = await apiFetch(base, `${url}/review/${first.id}/approve`, {
    method: 'POST',
    cookie: owner,
  });
  assert.equal(approved.status, 200, `approve member: ${JSON.stringify(approved.data)}`);
  assert.equal(approved.data.approved, true);
  const notice = await unseen.next(
    (data) => data.type === 'guild:review-result' && data.guildId === guild.id,
    5000,
  );
  assert.equal(notice.approved, true, 'the member is told about approval');
  unseen.ws.close();

  const bootApproved = await apiFetch(base, '/api/bootstrap', { cookie: first.cookie });
  const guildApproved = bootApproved.data.guilds.find((entry) => entry.id === guild.id);
  assert.equal(guildApproved.screeningRequired, false, 'approval clears the gate');
  assert.equal(guildApproved.reviewPending, false, 'approval clears review pending');
  const postApproved = await apiFetch(base, `/api/channels/${general.id}/messages`, {
    method: 'POST',
    cookie: first.cookie,
    body: { content: 'Post after approval' },
  });
  assert.equal(postApproved.status, 201, 'an approved member posts');
  const queueAfter = await apiFetch(base, `${url}/review`, { cookie: owner });
  assert.equal(queueAfter.data.requests.length, 0, 'the approved request leaves the queue');
  const approveAgain = await apiFetch(base, `${url}/review/${first.id}/approve`, {
    method: 'POST',
    cookie: owner,
  });
  assert.equal(approveAgain.status, 404, 'an approved member is no longer in the queue');

  // Second member: denied and removed from the server.
  const second = await makeMember('review_two');
  const secondAccept = await apiFetch(base, `${url}/accept`, {
    method: 'POST',
    cookie: second.cookie,
    body: { answers: [{ questionId, optionIndex: 0 }] },
  });
  assert.equal(secondAccept.data.pending, true);
  const denied = await apiFetch(base, `${url}/review/${second.id}/deny`, {
    method: 'POST',
    cookie: owner,
  });
  assert.equal(denied.status, 200, `deny member: ${JSON.stringify(denied.data)}`);
  assert.equal(denied.data.denied, true);
  const bootDenied = await apiFetch(base, '/api/bootstrap', { cookie: second.cookie });
  assert.ok(
    !bootDenied.data.guilds.some((entry) => entry.id === guild.id),
    'a denied member loses the server',
  );
  const deniedRejoin = await apiFetch(base, `/api/guilds/${guild.id}/onboarding`, {
    cookie: second.cookie,
  });
  assert.equal(deniedRejoin.status, 404, 'a denied member cannot read the server rules');

  // Third member: turning review off accepts waiting members.
  const third = await makeMember('review_three');
  const thirdAccept = await apiFetch(base, `${url}/accept`, {
    method: 'POST',
    cookie: third.cookie,
    body: { answers: [{ questionId, optionIndex: 0 }] },
  });
  assert.equal(thirdAccept.data.pending, true);
  const reviewOff = await apiFetch(base, url, {
    method: 'PATCH',
    cookie: owner,
    body: { reviewEnabled: false },
  });
  assert.equal(reviewOff.status, 200);
  assert.equal(reviewOff.data.reviewEnabled, false);
  const bootReleased = await apiFetch(base, '/api/bootstrap', { cookie: third.cookie });
  const released = bootReleased.data.guilds.find((entry) => entry.id === guild.id);
  assert.equal(released.screeningRequired, false, 'review off releases waiting members');
  assert.equal(released.reviewPending, false);
  const releasedPost = await apiFetch(base, `/api/channels/${general.id}/messages`, {
    method: 'POST',
    cookie: third.cookie,
    body: { content: 'Post after review off' },
  });
  assert.equal(releasedPost.status, 201, 'a released member can post');

  // Changing the rules restarts a pending request.
  const reviewOnAgain = await apiFetch(base, url, {
    method: 'PATCH',
    cookie: owner,
    body: { reviewEnabled: true },
  });
  assert.equal(reviewOnAgain.status, 200);
  const fourth = await makeMember('review_four');
  const fourthAccept = await apiFetch(base, `${url}/accept`, {
    method: 'POST',
    cookie: fourth.cookie,
    body: { answers: [{ questionId, optionIndex: 1 }] },
  });
  assert.equal(fourthAccept.data.pending, true);
  const rulesChanged = await apiFetch(base, `${url}/rules`, {
    method: 'PUT',
    cookie: owner,
    body: { rules: [{ title: 'Be kind', description: 'Updated rule.' }] },
  });
  assert.equal(rulesChanged.status, 200);
  const bootReset = await apiFetch(base, '/api/bootstrap', { cookie: fourth.cookie });
  const resetGuild = bootReset.data.guilds.find((entry) => entry.id === guild.id);
  assert.equal(resetGuild.reviewPending, false, 'new rules clear an old pending request');
  assert.equal(resetGuild.screeningRequired, true, 'new rules ask the member to accept again');
  const resetQueue = await apiFetch(base, `${url}/review`, { cookie: owner });
  assert.equal(resetQueue.data.requests.length, 0, 'the stale request left the queue');

  const audit = await apiFetch(base, `/api/guilds/${guild.id}/audit`, { cookie: owner });
  const actions = audit.data.entries.map((entry) => entry.action);
  for (const action of ['onboarding_approve', 'onboarding_deny', 'onboarding_settings']) {
    assert.ok(actions.includes(action), `${action} is audited`);
  }

  const off = await apiFetch(base, url, {
    method: 'PATCH',
    cookie: owner,
    body: { screeningEnabled: false },
  });
  assert.equal(off.status, 200);
  assert.equal(off.data.screeningEnabled, false);
  assert.equal(off.data.reviewEnabled, false, 'screening off also turns review off');

  await apiFetch(base, `/api/guilds/${guild.id}`, { method: 'DELETE', cookie: owner });
}
