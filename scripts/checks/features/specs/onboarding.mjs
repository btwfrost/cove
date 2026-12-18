// Feature checks for server rules, join questions and membership screening.
import assert from 'node:assert/strict';
import { apiFetch, createUserWithSession } from '../helpers.mjs';

export async function runOnboardingChecks(ctx) {
  const { base, owner, password, hashPassword } = ctx;
  // Earlier steps revoke the shared member session, so sign in a fresh
  // plain member for this throwaway database.
  const member = (await createUserWithSession(ctx.db, hashPassword(password), 'rules_member')).cookie;
  // The shared owner account already holds several test servers from
  // earlier steps, so lift its plan for this throwaway database.
  await ctx.db.run("UPDATE users SET plan = 'pro' WHERE id = $1", [ctx.ownerId]);
  const created = await apiFetch(base, '/api/guilds', {
    method: 'POST',
    cookie: owner,
    body: { name: 'Rules Lab', iconColor: '#5865f2' },
  });
  assert.equal(created.status, 201, `create onboarding guild: ${JSON.stringify(created.data)}`);
  const guild = created.data.guild;
  const general = guild.channels.find((channel) => channel.name === 'general');
  const voice = guild.channels.find((channel) => channel.type === 'voice');
  assert.ok(general && voice, 'the new server has a text channel and a voice room');
  let invite = guild.inviteCode;
  if (!invite) {
    const made = await apiFetch(base, `/api/guilds/${guild.id}/invites`, {
      method: 'POST',
      cookie: owner,
      body: { maxUses: 10 },
    });
    invite = made.data.invite.code;
  }
  const joined = await apiFetch(base, `/api/invites/${invite}`, { method: 'POST', cookie: member });
  assert.equal(joined.status, 200, `member joins rules server: ${JSON.stringify(joined.data)}`);

  const url = `/api/guilds/${guild.id}/onboarding`;

  /* ------------------------------------------------------------- management */

  const memberRules = await apiFetch(base, `${url}/rules`, {
    method: 'PUT',
    cookie: member,
    body: { rules: [{ title: 'No', description: '' }] },
  });
  assert.equal(memberRules.status, 403, 'plain members cannot change the rules');
  const memberToggle = await apiFetch(base, url, {
    method: 'PATCH',
    cookie: member,
    body: { screeningEnabled: true },
  });
  assert.equal(memberToggle.status, 403, 'plain members cannot turn screening on');

  const earlyToggle = await apiFetch(base, url, {
    method: 'PATCH',
    cookie: owner,
    body: { screeningEnabled: true },
  });
  assert.equal(earlyToggle.status, 400, 'screening needs at least one rule');

  const emptyTitle = await apiFetch(base, `${url}/rules`, {
    method: 'PUT',
    cookie: owner,
    body: { rules: [{ title: '   ', description: 'x' }] },
  });
  assert.equal(emptyTitle.status, 400, 'a rule needs a title');
  const tooManyRules = await apiFetch(base, `${url}/rules`, {
    method: 'PUT',
    cookie: owner,
    body: {
      rules: Array.from({ length: 21 }, (_, index) => ({
        title: `Rule ${index + 1}`,
        description: '',
      })),
    },
  });
  assert.equal(tooManyRules.status, 400, 'a server lists at most 20 rules');

  const savedRules = await apiFetch(base, `${url}/rules`, {
    method: 'PUT',
    cookie: owner,
    body: {
      rules: [
        { title: 'Be kind', description: 'Treat everyone with respect.' },
        { title: 'No spam', description: '' },
      ],
    },
  });
  assert.equal(savedRules.status, 200, `save rules: ${JSON.stringify(savedRules.data)}`);
  assert.equal(savedRules.data.rules.length, 2);
  assert.equal(savedRules.data.rules[0].title, 'Be kind');

  const badQuestion = await apiFetch(base, `${url}/questions`, {
    method: 'PUT',
    cookie: owner,
    body: { questions: [{ prompt: 'Why are you here?', options: ['Only one'] }] },
  });
  assert.equal(badQuestion.status, 400, 'a question needs 2 to 6 answers');
  const duplicateOptions = await apiFetch(base, `${url}/questions`, {
    method: 'PUT',
    cookie: owner,
    body: { questions: [{ prompt: 'Why?', options: ['Same', 'same'] }] },
  });
  assert.equal(duplicateOptions.status, 400, 'a question cannot repeat an answer');
  const savedQuestions = await apiFetch(base, `${url}/questions`, {
    method: 'PUT',
    cookie: owner,
    body: {
      questions: [{ prompt: 'What brings you here?', options: ['Friends', 'Learning'] }],
    },
  });
  assert.equal(savedQuestions.status, 200, `save questions: ${JSON.stringify(savedQuestions.data)}`);
  const questionId = savedQuestions.data.questions[0].id;

  const earlyMessage = await apiFetch(base, `/api/channels/${general.id}/messages`, {
    method: 'POST',
    cookie: member,
    body: { content: 'Before rules edit' },
  });
  assert.equal(earlyMessage.status, 201, `member posts before screening: ${JSON.stringify(earlyMessage.data)}`);
  const earlyMessageId = earlyMessage.data.message.id;

  const on = await apiFetch(base, url, {
    method: 'PATCH',
    cookie: owner,
    body: { screeningEnabled: true },
  });
  assert.equal(on.status, 200, `turn screening on: ${JSON.stringify(on.data)}`);
  assert.equal(on.data.screeningEnabled, true);

  /* --------------------------------------------------------------- the gate */

  const memberBoot = await apiFetch(base, '/api/bootstrap', { cookie: member });
  assert.equal(
    memberBoot.data.guilds.find((entry) => entry.id === guild.id).screeningRequired,
    true,
    'a plain member must accept the rules',
  );
  const ownerBoot = await apiFetch(base, '/api/bootstrap', { cookie: owner });
  assert.equal(
    ownerBoot.data.guilds.find((entry) => entry.id === guild.id).screeningRequired,
    false,
    'the owner does not wait on their own rules',
  );
  const mine = await apiFetch(base, url, { cookie: member });
  assert.equal(mine.status, 200);
  assert.equal(mine.data.rules.length, 2);
  assert.equal(mine.data.questions[0].prompt, 'What brings you here?');
  assert.equal(mine.data.accepted, false);

  const blockedPost = await apiFetch(base, `/api/channels/${general.id}/messages`, {
    method: 'POST',
    cookie: member,
    body: { content: 'Before rules' },
  });
  assert.equal(blockedPost.status, 403, 'posting waits for rules acceptance');
  assert.match(blockedPost.data.error, /Accept the server rules/);
  const blockedPoll = await apiFetch(base, `/api/channels/${general.id}/polls`, {
    method: 'POST',
    cookie: member,
    body: { question: 'Before?', options: ['Yes', 'No'], durationHours: 24 },
  });
  assert.equal(blockedPoll.status, 403, 'polls wait for rules acceptance');
  const poll = await apiFetch(base, `/api/channels/${general.id}/polls`, {
    method: 'POST',
    cookie: owner,
    body: { question: 'Lunch?', options: ['Pizza', 'Soup'], durationHours: 24 },
  });
  assert.equal(poll.status, 201, `owner poll: ${JSON.stringify(poll.data)}`);
  const pollId = poll.data.message.id;
  const blockedVote = await apiFetch(base, `/api/messages/${pollId}/poll/vote`, {
    method: 'POST',
    cookie: member,
    body: { optionIndex: 0 },
  });
  assert.equal(blockedVote.status, 403, 'poll votes wait for rules acceptance');
  assert.match(blockedVote.data.error, /Accept the server rules/);
  const blockedEdit = await apiFetch(base, `/api/messages/${earlyMessageId}`, {
    method: 'PATCH',
    cookie: member,
    body: { content: 'Edited before rules' },
  });
  assert.equal(blockedEdit.status, 403, 'message edits wait for rules acceptance');
  const blockedSchedule = await apiFetch(base, '/api/scheduled', {
    method: 'POST',
    cookie: member,
    body: {
      scope: 'channel',
      targetId: general.id,
      content: 'Later',
      sendAt: Date.now() + 60_000,
    },
  });
  assert.equal(blockedSchedule.status, 403, 'scheduled messages wait for rules acceptance');

  const memberSocket = await ctx.socketFor(member);
  try {
    memberSocket.clear();
    memberSocket.ws.send(JSON.stringify({ type: 'typing', channelId: general.id }));
    memberSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: voice.id }));
    const voiceDenied = await memberSocket.next((data) => data.type === 'voice:error');
    assert.match(voiceDenied.message, /Accept the server rules before joining voice/);
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.ok(
      !memberSocket.events.some((event) => event.type === 'typing' && event.channelId === general.id),
      'typing is blocked before rules acceptance',
    );
  } finally {
    memberSocket.ws.close();
  }

  const ownerPost = await apiFetch(base, `/api/channels/${general.id}/messages`, {
    method: 'POST',
    cookie: owner,
    body: { content: 'Owner can post' },
  });
  assert.equal(ownerPost.status, 201, 'the owner posts without accepting');

  /* ---------------------------------------------------------------- accept */

  const missing = await apiFetch(base, `${url}/accept`, {
    method: 'POST',
    cookie: member,
    body: { answers: [] },
  });
  assert.equal(missing.status, 400, 'every join question needs an answer');
  const invalid = await apiFetch(base, `${url}/accept`, {
    method: 'POST',
    cookie: member,
    body: { answers: [{ questionId, optionIndex: 9 }] },
  });
  assert.equal(invalid.status, 400, 'the answer must be one of the options');
  const accepted = await apiFetch(base, `${url}/accept`, {
    method: 'POST',
    cookie: member,
    body: { answers: [{ questionId, optionIndex: 1 }] },
  });
  assert.equal(accepted.status, 200, `accept the rules: ${JSON.stringify(accepted.data)}`);

  const mineAfter = await apiFetch(base, url, { cookie: member });
  assert.equal(mineAfter.data.accepted, true);
  assert.equal(mineAfter.data.answers[questionId], 1);
  const bootAfter = await apiFetch(base, '/api/bootstrap', { cookie: member });
  assert.equal(
    bootAfter.data.guilds.find((entry) => entry.id === guild.id).screeningRequired,
    false,
    'acceptance clears the gate',
  );
  const allowedPost = await apiFetch(base, `/api/channels/${general.id}/messages`, {
    method: 'POST',
    cookie: member,
    body: { content: 'After rules' },
  });
  assert.equal(allowedPost.status, 201, `post after accepting: ${JSON.stringify(allowedPost.data)}`);

  const voteAfter = await apiFetch(base, `/api/messages/${pollId}/poll/vote`, {
    method: 'POST',
    cookie: member,
    body: { optionIndex: 1 },
  });
  assert.equal(voteAfter.status, 200, `vote after accepting: ${JSON.stringify(voteAfter.data)}`);
  const editAfter = await apiFetch(base, `/api/messages/${earlyMessageId}`, {
    method: 'PATCH',
    cookie: member,
    body: { content: 'Edited after rules' },
  });
  assert.equal(editAfter.status, 200, `edit after accepting: ${JSON.stringify(editAfter.data)}`);
  const scheduledContent = `Scheduled before reset ${Date.now()}`;
  const pendingSchedule = await apiFetch(base, '/api/scheduled', {
    method: 'POST',
    cookie: member,
    body: {
      scope: 'channel',
      targetId: general.id,
      content: scheduledContent,
      sendAt: Date.now() + 1800,
    },
  });
  assert.equal(pendingSchedule.status, 201, `schedule after accepting: ${JSON.stringify(pendingSchedule.data)}`);

  const voiceSocket = await ctx.socketFor(member);
  try {
    voiceSocket.clear();
    voiceSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: voice.id }));
    const joinedVoice = await voiceSocket.next(
      (data) => data.type === 'voice:joined' && data.channelId === voice.id,
    );
    assert.ok(joinedVoice, 'voice join works after accepting the rules');
    voiceSocket.ws.send(JSON.stringify({ type: 'voice:leave', channelId: voice.id }));
  } finally {
    voiceSocket.ws.close();
  }

  /* ------------------------------------------------------- reset and audit */

  const screenSocket = await ctx.socketFor(member);
  try {
    screenSocket.clear();
    const rulesAgain = await apiFetch(base, `${url}/rules`, {
      method: 'PUT',
      cookie: owner,
      body: { rules: [{ title: 'Be kind', description: 'Updated.' }] },
    });
    assert.equal(rulesAgain.status, 200);
    const push = await screenSocket.next(
      (data) => data.type === 'guild:screening' && data.guildId === guild.id,
      5000,
    );
    assert.equal(push?.screeningRequired, true, 'members are told when the rules change');
  } finally {
    screenSocket.ws.close();
  }
  // A scheduled message queued before the rules changed is dropped at send time.
  await new Promise((resolve) => setTimeout(resolve, 4500));
  const afterReset = await apiFetch(base, `/api/channels/${general.id}/messages`, { cookie: owner });
  assert.ok(
    !(afterReset.data.messages ?? []).some((message) => message.content === scheduledContent),
    'a scheduled message is dropped when the rules change before it is due',
  );
  const bootReset = await apiFetch(base, '/api/bootstrap', { cookie: member });
  assert.equal(
    bootReset.data.guilds.find((entry) => entry.id === guild.id).screeningRequired,
    true,
    'changing rules makes members accept again',
  );

  const audit = await apiFetch(base, `/api/guilds/${guild.id}/audit`, { cookie: owner });
  const actions = audit.data.entries.map((entry) => entry.action);
  for (const action of ['onboarding_rules', 'onboarding_questions', 'onboarding_settings']) {
    assert.ok(actions.includes(action), `${action} is audited`);
  }

  const forum = await apiFetch(base, `/api/guilds/${guild.id}/channels`, {
    method: 'POST',
    cookie: owner,
    body: { name: 'ideas', type: 'forum' },
  });
  assert.equal(forum.status, 201);
  const forumPost = await apiFetch(base, `/api/channels/${forum.data.channel.id}/forum-posts`, {
    method: 'POST',
    cookie: member,
    body: { title: 'Blocked post', content: 'Nope', tags: [] },
  });
  assert.equal(forumPost.status, 403, 'forum posts wait for rules acceptance too');

  const zeroRules = await apiFetch(base, `${url}/rules`, {
    method: 'PUT',
    cookie: owner,
    body: { rules: [] },
  });
  assert.equal(zeroRules.status, 400, 'screening needs at least one rule');

  const off = await apiFetch(base, url, {
    method: 'PATCH',
    cookie: owner,
    body: { screeningEnabled: false },
  });
  assert.equal(off.status, 200);
  const bootOff = await apiFetch(base, '/api/bootstrap', { cookie: member });
  assert.equal(
    bootOff.data.guilds.find((entry) => entry.id === guild.id).screeningRequired,
    false,
  );
  const postAfterOff = await apiFetch(base, `/api/channels/${general.id}/messages`, {
    method: 'POST',
    cookie: member,
    body: { content: 'Screening off' },
  });
  assert.equal(postAfterOff.status, 201, 'turning screening off lets members post');

  await apiFetch(base, `/api/guilds/${guild.id}`, { method: 'DELETE', cookie: owner });
}
