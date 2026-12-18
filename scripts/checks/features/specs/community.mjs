// Feature checks for message requests, forums, server nicknames, AutoMod and
// link previews. Uses its own server and fresh accounts so earlier steps do not
// change the results.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { apiFetch, login } from '../helpers.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function runCommunityFeatureChecks(ctx) {
  const { base, db, owner, password, hashPassword, socketFor } = ctx;

  async function addUser(username, displayName) {
    const id = crypto.randomUUID();
    await db.run(
      `INSERT INTO users (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
       VALUES ($1, $2, $3, $4, '#7c9cff', '1000', 'online', $5)`,
      [id, username, displayName, hashPassword(password), Date.now()],
    );
    return { id, cookie: await login(base, username, password) };
  }

  const alice = await addUser('cf_alice', 'Alice Feature');
  const bob = await addUser('cf_bob', 'Bob Feature');
  const carol = await addUser('cf_carol', 'Carol Feature');
  const dana = await addUser('cf_dana', 'Dana Feature');
  const erin = await addUser('cf_erin', 'Erin Feature');
  const outsider = await addUser('cf_outsider', 'Outsider Feature');

  const created = await apiFetch(base, '/api/guilds', {
    method: 'POST',
    cookie: owner,
    body: { name: 'Community Features', iconColor: '#3ee0bb' },
  });
  assert.ok([200, 201].includes(created.status), `create guild: ${JSON.stringify(created.data)}`);
  const guild = created.data.guild;
  const general = guild.channels.find((channel) => channel.name === 'general');
  assert.ok(general, 'the new server has #general');
  let invite = guild.inviteCode;
  if (!invite) {
    const settings = await apiFetch(base, `/api/guilds/${guild.id}/settings`, { cookie: owner });
    invite = settings.data.invites?.[0]?.code;
  }
  if (!invite) {
    const made = await apiFetch(base, `/api/guilds/${guild.id}/invites`, {
      method: 'POST',
      cookie: owner,
      body: { maxUses: 20 },
    });
    assert.equal(made.status, 201, `create invite: ${JSON.stringify(made.data)}`);
    invite = made.data.invite.code;
  }
  for (const person of [alice, bob, carol, dana, erin]) {
    const joined = await apiFetch(base, `/api/invites/${invite}`, {
      method: 'POST',
      cookie: person.cookie,
    });
    assert.equal(joined.status, 200, `join guild: ${JSON.stringify(joined.data)}`);
  }

  /* ------------------------------------------------------ server nicknames */

  const ownerSetsErin = await apiFetch(
    base,
    `/api/guilds/${guild.id}/members/${erin.id}/nickname`,
    { method: 'PATCH', cookie: owner, body: { nickname: 'Forum Star' } },
  );
  assert.equal(ownerSetsErin.status, 200, `owner nickname: ${JSON.stringify(ownerSetsErin.data)}`);
  assert.equal(ownerSetsErin.data.nickname, 'Forum Star');
  assert.equal(ownerSetsErin.data.member.displayName, 'Forum Star');
  assert.equal(ownerSetsErin.data.member.nickname, 'Forum Star');

  const selfSets = await apiFetch(
    base,
    `/api/guilds/${guild.id}/members/${dana.id}/nickname`,
    { method: 'PATCH', cookie: dana.cookie, body: { nickname: 'Dee' } },
  );
  assert.equal(selfSets.status, 200, `self nickname: ${JSON.stringify(selfSets.data)}`);
  assert.equal(selfSets.data.member.displayName, 'Dee');

  const memberCannotEditOther = await apiFetch(
    base,
    `/api/guilds/${guild.id}/members/${erin.id}/nickname`,
    { method: 'PATCH', cookie: dana.cookie, body: { nickname: 'Nope' } },
  );
  assert.equal(memberCannotEditOther.status, 403, 'a plain member cannot rename someone else');

  const badNickname = await apiFetch(
    base,
    `/api/guilds/${guild.id}/members/${erin.id}/nickname`,
    { method: 'PATCH', cookie: owner, body: { nickname: '<bad>' } },
  );
  assert.equal(badNickname.status, 400, 'markup in a nickname is refused');
  const longNickname = await apiFetch(
    base,
    `/api/guilds/${guild.id}/members/${erin.id}/nickname`,
    { method: 'PATCH', cookie: owner, body: { nickname: 'x'.repeat(33) } },
  );
  assert.equal(longNickname.status, 400, 'a nickname over 32 characters is refused');

  const nameOutsideGuild = await apiFetch(
    base,
    `/api/guilds/${guild.id}/members/${outsider.id}/nickname`,
    { method: 'PATCH', cookie: owner, body: { nickname: 'Ghost' } },
  );
  assert.equal(nameOutsideGuild.status, 404, 'a person outside the server cannot be renamed');

  const ownerRenamesDana = await apiFetch(
    base,
    `/api/guilds/${guild.id}/members/${dana.id}/nickname`,
    { method: 'PATCH', cookie: owner, body: { nickname: 'Dana Nick' } },
  );
  assert.equal(ownerRenamesDana.status, 200, 'the owner can rename a member');
  assert.equal(ownerRenamesDana.data.member.displayName, 'Dana Nick');

  const danaClears = await apiFetch(
    base,
    `/api/guilds/${guild.id}/members/${dana.id}/nickname`,
    { method: 'PATCH', cookie: dana.cookie, body: { nickname: '' } },
  );
  assert.equal(danaClears.status, 200, `clear nickname: ${JSON.stringify(danaClears.data)}`);
  assert.equal(danaClears.data.nickname, null);
  assert.equal(danaClears.data.member.displayName, 'Dana Feature');

  const aliceBoot = await apiFetch(base, '/api/bootstrap', { cookie: alice.cookie });
  const bootGuild = aliceBoot.data.guilds.find((entry) => entry.id === guild.id);
  const bootErin = bootGuild.members.find((member) => member.id === erin.id);
  assert.equal(bootErin.nickname, 'Forum Star');
  assert.equal(bootErin.displayName, 'Forum Star', 'the nickname is the name others see');

  /* ---------------------------------------------------------------- forums */

  const forumResult = await apiFetch(base, `/api/guilds/${guild.id}/channels`, {
    method: 'POST',
    cookie: owner,
    body: { name: 'forum-test', type: 'forum', forumTags: ['help', 'showcase'] },
  });
  assert.equal(forumResult.status, 201, `create forum: ${JSON.stringify(forumResult.data)}`);
  const forum = forumResult.data.channel;
  assert.equal(forum.type, 'forum');
  assert.deepEqual(forum.forumTags, ['help', 'showcase']);

  const badTagsChannel = await apiFetch(base, `/api/guilds/${guild.id}/channels`, {
    method: 'POST',
    cookie: owner,
    body: { name: 'forum-bad', type: 'forum', forumTags: ['<bad>'] },
  });
  assert.equal(badTagsChannel.status, 400, 'forum tags with markup are refused');

  const tagsUpdate = await apiFetch(base, `/api/channels/${forum.id}`, {
    method: 'PATCH',
    cookie: owner,
    body: { forumTags: ['help', 'showcase', 'news'], topic: 'Share and ask.' },
  });
  assert.equal(tagsUpdate.status, 200, `update forum tags: ${JSON.stringify(tagsUpdate.data)}`);
  assert.deepEqual(tagsUpdate.data.channel.forumTags, ['help', 'showcase', 'news']);
  assert.equal(tagsUpdate.data.channel.topic, 'Share and ask.');
  const textTags = await apiFetch(base, `/api/channels/${general.id}`, {
    method: 'PATCH',
    cookie: owner,
    body: { forumTags: ['help'] },
  });
  assert.equal(textTags.status, 400, 'only forums accept post tags');

  const firstPost = await apiFetch(base, `/api/channels/${forum.id}/forum-posts`, {
    method: 'POST',
    cookie: erin.cookie,
    body: {
      id: crypto.randomUUID(),
      title: 'First post',
      content: 'Hello forum',
      tags: ['help'],
    },
  });
  assert.equal(firstPost.status, 201, `create forum post: ${JSON.stringify(firstPost.data)}`);
  const post = firstPost.data.post;
  assert.equal(post.forumTitle, 'First post');
  assert.deepEqual(post.forumTags, ['help']);
  assert.equal(post.forumLocked, false);
  assert.equal(post.forumPinnedAt, null);
  assert.equal(post.replyCount, 0);
  assert.equal(post.author.displayName, 'Forum Star', 'posts use the server nickname');

  const badTagPost = await apiFetch(base, `/api/channels/${forum.id}/forum-posts`, {
    method: 'POST',
    cookie: dana.cookie,
    body: { title: 'Bad tag', content: 'Body', tags: ['not-a-tag'] },
  });
  assert.equal(badTagPost.status, 400, 'a post must use a tag the forum has');
  const shortTitle = await apiFetch(base, `/api/channels/${forum.id}/forum-posts`, {
    method: 'POST',
    cookie: dana.cookie,
    body: { title: 'x', content: 'Body', tags: [] },
  });
  assert.equal(shortTitle.status, 400, 'a post title has a minimum length');

  await sleep(20);
  const secondPost = await apiFetch(base, `/api/channels/${forum.id}/forum-posts`, {
    method: 'POST',
    cookie: dana.cookie,
    body: {
      id: crypto.randomUUID(),
      title: 'Second post',
      content: 'Another topic',
      tags: ['showcase'],
    },
  });
  assert.equal(secondPost.status, 201, `second post: ${JSON.stringify(secondPost.data)}`);
  const postTwo = secondPost.data.post;

  await sleep(20);
  const rootAttempt = await apiFetch(base, `/api/channels/${forum.id}/messages`, {
    method: 'POST',
    cookie: dana.cookie,
    body: { content: 'A root without a title' },
  });
  assert.equal(rootAttempt.status, 400, 'normal messages cannot create forum roots');

  const firstReply = await apiFetch(base, `/api/channels/${forum.id}/messages`, {
    method: 'POST',
    cookie: dana.cookie,
    body: { id: crypto.randomUUID(), content: 'First reply', replyTo: post.id },
  });
  assert.equal(firstReply.status, 201, `forum reply: ${JSON.stringify(firstReply.data)}`);
  assert.equal(firstReply.data.message.replyTo.id, post.id);
  assert.equal(
    firstReply.data.message.replyTo.authorName,
    'Forum Star',
    'replies quote the nickname of the post author',
  );

  const activeList = await apiFetch(
    base,
    `/api/channels/${forum.id}/forum-posts?sort=active`,
    { cookie: alice.cookie },
  );
  assert.equal(activeList.status, 200, `list forum: ${JSON.stringify(activeList.data)}`);
  assert.deepEqual(
    activeList.data.posts.map((entry) => entry.id),
    [post.id, postTwo.id],
    'active order puts the post with the newest reply first',
  );
  assert.equal(activeList.data.posts[0].replyCount, 1);
  assert.ok(activeList.data.posts[0].lastActivityAt >= post.createdAt);
  assert.deepEqual(activeList.data.tags, ['help', 'showcase', 'news']);

  const newList = await apiFetch(base, `/api/channels/${forum.id}/forum-posts?sort=new`, {
    cookie: alice.cookie,
  });
  assert.deepEqual(
    newList.data.posts.map((entry) => entry.id),
    [postTwo.id, post.id],
    'new order puts the newest post first',
  );

  const helpList = await apiFetch(
    base,
    `/api/channels/${forum.id}/forum-posts?tag=help`,
    { cookie: alice.cookie },
  );
  assert.deepEqual(helpList.data.posts.map((entry) => entry.id), [post.id]);
  const noneList = await apiFetch(
    base,
    `/api/channels/${forum.id}/forum-posts?tag=missing`,
    { cookie: alice.cookie },
  );
  assert.equal(noneList.data.posts.length, 0);

  const thread = await apiFetch(base, `/api/messages/${post.id}/replies`, {
    cookie: alice.cookie,
  });
  assert.equal(thread.status, 200, `forum thread: ${JSON.stringify(thread.data)}`);
  assert.equal(thread.data.parent.forumTitle, 'First post');
  assert.equal(thread.data.parent.replyCount, 1);
  assert.equal(thread.data.replies.length, 1);
  assert.equal(thread.data.replies[0].content, 'First reply');

  const memberLock = await apiFetch(base, `/api/messages/${post.id}/forum-meta`, {
    method: 'PATCH',
    cookie: dana.cookie,
    body: { locked: true },
  });
  assert.equal(memberLock.status, 403, 'a plain member cannot lock a post');

  const ownerMeta = await apiFetch(base, `/api/messages/${post.id}/forum-meta`, {
    method: 'PATCH',
    cookie: owner,
    body: { locked: true, pinned: true },
  });
  assert.equal(ownerMeta.status, 200, `lock and pin: ${JSON.stringify(ownerMeta.data)}`);
  assert.equal(ownerMeta.data.post.forumLocked, true);
  assert.ok(ownerMeta.data.post.forumPinnedAt > 0);

  const mixedRefused = await apiFetch(base, `/api/messages/${post.id}/forum-meta`, {
    method: 'PATCH',
    cookie: erin.cookie,
    body: { title: 'Should not save', locked: false },
  });
  assert.equal(mixedRefused.status, 403, 'a refused field stops the whole change');
  const titleAfterMixed = await db.one('SELECT forum_title FROM messages WHERE id = $1', [post.id]);
  assert.equal(titleAfterMixed.forum_title, 'First post', 'a refused request leaves the title alone');

  const lockedReply = await apiFetch(base, `/api/channels/${forum.id}/messages`, {
    method: 'POST',
    cookie: dana.cookie,
    body: { id: crypto.randomUUID(), content: 'Too late', replyTo: post.id },
  });
  assert.equal(lockedReply.status, 403, 'a locked post refuses new replies');
  assert.match(String(lockedReply.data.error), /locked/i);

  const lockedEdit = await apiFetch(base, `/api/messages/${firstReply.data.message.id}`, {
    method: 'PATCH',
    cookie: dana.cookie,
    body: { content: 'Edit under lock' },
  });
  assert.equal(lockedEdit.status, 403, 'a reply under a locked post cannot be edited');
  assert.match(String(lockedEdit.data.error), /locked/i);

  const pinnedNew = await apiFetch(base, `/api/channels/${forum.id}/forum-posts?sort=new`, {
    cookie: alice.cookie,
  });
  assert.equal(
    pinnedNew.data.posts[0].id,
    post.id,
    'a pinned post stays above newer posts',
  );

  const ownerRenamesPost = await apiFetch(base, `/api/messages/${post.id}/forum-meta`, {
    method: 'PATCH',
    cookie: owner,
    body: { title: 'Owner change' },
  });
  assert.equal(ownerRenamesPost.status, 403, 'only the author changes the title or tags');

  const authorCannotUnlock = await apiFetch(base, `/api/messages/${post.id}/forum-meta`, {
    method: 'PATCH',
    cookie: erin.cookie,
    body: { locked: false },
  });
  assert.equal(authorCannotUnlock.status, 403, 'a plain author cannot unlock a post');
  const ownerUnlocks = await apiFetch(base, `/api/messages/${post.id}/forum-meta`, {
    method: 'PATCH',
    cookie: owner,
    body: { locked: false },
  });
  assert.equal(ownerUnlocks.status, 200);
  assert.equal(ownerUnlocks.data.post.forumLocked, false);

  const authorMeta = await apiFetch(base, `/api/messages/${post.id}/forum-meta`, {
    method: 'PATCH',
    cookie: erin.cookie,
    body: { title: 'Renamed post', tags: ['showcase'] },
  });
  assert.equal(authorMeta.status, 200, `author edit: ${JSON.stringify(authorMeta.data)}`);
  assert.equal(authorMeta.data.post.forumTitle, 'Renamed post');
  assert.deepEqual(authorMeta.data.post.forumTags, ['showcase']);
  assert.equal(authorMeta.data.post.forumLocked, false);
  assert.ok(authorMeta.data.post.forumPinnedAt > 0, 'the author edit keeps the pin');

  const authorBadTag = await apiFetch(base, `/api/messages/${post.id}/forum-meta`, {
    method: 'PATCH',
    cookie: erin.cookie,
    body: { tags: ['nope'] },
  });
  assert.equal(authorBadTag.status, 400, 'the author still must pick a real tag');

  const unlockedReply = await apiFetch(base, `/api/channels/${forum.id}/messages`, {
    method: 'POST',
    cookie: dana.cookie,
    body: { id: crypto.randomUUID(), content: 'Open again', replyTo: post.id },
  });
  assert.equal(unlockedReply.status, 201, 'an unlocked post accepts replies again');

  /* ---------------------------------------------------------- message requests */

  const requestOne = await apiFetch(base, '/api/dms', {
    method: 'POST',
    cookie: alice.cookie,
    body: { userId: dana.id },
  });
  assert.equal(requestOne.status, 201, `open request: ${JSON.stringify(requestOne.data)}`);
  const requestDmId = requestOne.data.dm.id;
  assert.equal(requestOne.data.dm.requestState, 'pending');
  assert.equal(requestOne.data.dm.requestedBy, alice.id);
  assert.equal(requestOne.data.unread, 0);

  const hiddenPending = await apiFetch(base, '/api/dms', { cookie: dana.cookie });
  assert.equal(
    hiddenPending.data.dms.some((entry) => entry.dm.id === requestDmId),
    false,
    'a request with no message stays hidden from the recipient',
  );

  const firstRequestMessage = await apiFetch(base, `/api/dms/${requestDmId}/messages`, {
    method: 'POST',
    cookie: alice.cookie,
    body: { id: crypto.randomUUID(), content: 'Hello Dana, this is a request.' },
  });
  assert.equal(firstRequestMessage.status, 201, `first request message: ${JSON.stringify(firstRequestMessage.data)}`);
  const secondRequesterMessage = await apiFetch(base, `/api/dms/${requestDmId}/messages`, {
    method: 'POST',
    cookie: alice.cookie,
    body: { id: crypto.randomUUID(), content: 'Second before accept' },
  });
  assert.equal(secondRequesterMessage.status, 403, 'the requester gets one message before accept');
  assert.match(String(secondRequesterMessage.data.error), /accept/i);

  const senderPendingList = await apiFetch(base, '/api/dms', { cookie: alice.cookie });
  const senderPending = senderPendingList.data.dms.find((entry) => entry.dm.id === requestDmId);
  assert.equal(senderPending?.dm.requestState, 'pending');
  assert.equal(senderPending?.unread, 0);

  const recipientPendingList = await apiFetch(base, '/api/dms', { cookie: dana.cookie });
  const recipientPending = recipientPendingList.data.dms.find((entry) => entry.dm.id === requestDmId);
  assert.ok(recipientPending, 'the recipient sees a request after the first message');
  assert.equal(recipientPending.dm.requestState, 'pending');
  assert.equal(recipientPending.dm.requestedBy, alice.id);
  assert.equal(recipientPending.unread, 0, 'a pending request does not add unread noise');
  assert.equal(recipientPending.dm.lastMessage.content, 'Hello Dana, this is a request.');

  const requesterCannotAccept = await apiFetch(base, `/api/dms/${requestDmId}/accept`, {
    method: 'POST',
    cookie: alice.cookie,
  });
  assert.equal(requesterCannotAccept.status, 403, 'only the recipient can accept a request');

  const accepted = await apiFetch(base, `/api/dms/${requestDmId}/accept`, {
    method: 'POST',
    cookie: dana.cookie,
  });
  assert.equal(accepted.status, 200, `accept request: ${JSON.stringify(accepted.data)}`);
  assert.equal(accepted.data.dm.requestState, 'accepted');
  assert.equal(accepted.data.dm.requestedBy, null);

  const secondAfterAccept = await apiFetch(base, `/api/dms/${requestDmId}/messages`, {
    method: 'POST',
    cookie: alice.cookie,
    body: { id: crypto.randomUUID(), content: 'Now accepted.' },
  });
  assert.equal(secondAfterAccept.status, 201, 'messages flow again after accept');

  const acceptedForRecipient = await apiFetch(base, '/api/dms', { cookie: dana.cookie });
  const acceptedEntry = acceptedForRecipient.data.dms.find((entry) => entry.dm.id === requestDmId);
  assert.equal(acceptedEntry?.dm.requestState, 'accepted');
  assert.equal(acceptedEntry?.unread, 2, 'accepted messages count as unread for the recipient');

  const acceptAgain = await apiFetch(base, `/api/dms/${requestDmId}/accept`, {
    method: 'POST',
    cookie: dana.cookie,
  });
  assert.equal(acceptAgain.status, 404, 'an accepted conversation is not a request');

  // A reply from the recipient accepts a pending request in one step.
  const requestTwo = await apiFetch(base, '/api/dms', {
    method: 'POST',
    cookie: bob.cookie,
    body: { userId: dana.id },
  });
  assert.equal(requestTwo.status, 201, `second request: ${JSON.stringify(requestTwo.data)}`);
  const requestTwoId = requestTwo.data.dm.id;
  const autoReply = await apiFetch(base, `/api/dms/${requestTwoId}/messages`, {
    method: 'POST',
    cookie: dana.cookie,
    body: { id: crypto.randomUUID(), content: 'Replying accepts this request.' },
  });
  assert.equal(autoReply.status, 201, `auto accept reply: ${JSON.stringify(autoReply.data)}`);
  const bobAfterAuto = await apiFetch(base, '/api/dms', { cookie: bob.cookie });
  assert.equal(
    bobAfterAuto.data.dms.find((entry) => entry.dm.id === requestTwoId)?.dm.requestState,
    'accepted',
    'the recipient reply accepts the request',
  );

  // Declining removes the conversation and blocks that requester for good.
  const requestThree = await apiFetch(base, '/api/dms', {
    method: 'POST',
    cookie: carol.cookie,
    body: { userId: dana.id },
  });
  assert.equal(requestThree.status, 201, `third request: ${JSON.stringify(requestThree.data)}`);
  const requestThreeId = requestThree.data.dm.id;
  const requestThreeMessage = await apiFetch(base, `/api/dms/${requestThreeId}/messages`, {
    method: 'POST',
    cookie: carol.cookie,
    body: { id: crypto.randomUUID(), content: 'Please read this.' },
  });
  assert.equal(requestThreeMessage.status, 201);
  const declined = await apiFetch(base, `/api/dms/${requestThreeId}/decline`, {
    method: 'POST',
    cookie: dana.cookie,
  });
  assert.equal(declined.status, 200, `decline request: ${JSON.stringify(declined.data)}`);
  assert.equal(declined.data.ok, true);
  const danaAfterDecline = await apiFetch(base, '/api/dms', { cookie: dana.cookie });
  assert.equal(
    danaAfterDecline.data.dms.some((entry) => entry.dm.id === requestThreeId),
    false,
    'a declined request disappears for the recipient',
  );
  const carolAfterDecline = await apiFetch(base, '/api/dms', { cookie: carol.cookie });
  assert.equal(
    carolAfterDecline.data.dms.some((entry) => entry.dm.id === requestThreeId),
    false,
    'a declined request disappears for the requester',
  );
  const retryDeclined = await apiFetch(base, '/api/dms', {
    method: 'POST',
    cookie: carol.cookie,
    body: { userId: dana.id },
  });
  assert.equal(retryDeclined.status, 403, 'a declined requester cannot ask again');

  const outsiderRequest = await apiFetch(base, '/api/dms', {
    method: 'POST',
    cookie: outsider.cookie,
    body: { userId: dana.id },
  });
  assert.equal(outsiderRequest.status, 403, 'requests need a shared server or friendship');

  /* --------------------------------------------------------------- AutoMod */

  const automodBase = `/api/guilds/${guild.id}/automod`;
  const memberRules = await apiFetch(base, automodBase, { cookie: erin.cookie });
  assert.equal(memberRules.status, 403, 'plain members cannot read AutoMod rules');

  const badRule = await apiFetch(base, automodBase, {
    method: 'POST',
    cookie: owner,
    body: { name: 'Empty', kind: 'keyword', words: [], action: 'block' },
  });
  assert.equal(badRule.status, 400, 'a keyword rule needs at least one word');
  const badKind = await apiFetch(base, automodBase, {
    method: 'POST',
    cookie: owner,
    body: { name: 'Bad kind', kind: 'magic', action: 'block' },
  });
  assert.equal(badKind.status, 400, 'unknown rule kinds are refused');
  const badTimeout = await apiFetch(base, automodBase, {
    method: 'POST',
    cookie: owner,
    body: { name: 'Bad timeout', kind: 'keyword', words: ['x'], action: 'timeout', timeoutMinutes: 5 },
  });
  assert.equal(badTimeout.status, 400, 'a timeout must be one of the offered lengths');

  const blockRule = await apiFetch(base, automodBase, {
    method: 'POST',
    cookie: owner,
    body: { name: 'No bad words', kind: 'keyword', words: ['BadWord', 'badword'], action: 'block' },
  });
  assert.equal(blockRule.status, 201, `block rule: ${JSON.stringify(blockRule.data)}`);
  assert.deepEqual(blockRule.data.rule.words, ['badword']);
  assert.equal(blockRule.data.rule.enabled, true);

  const alertRule = await apiFetch(base, automodBase, {
    method: 'POST',
    cookie: owner,
    body: { name: 'Watch suspicious', kind: 'keyword', words: ['suspicious'], action: 'alert' },
  });
  assert.equal(alertRule.status, 201, `alert rule: ${JSON.stringify(alertRule.data)}`);
  const inviteRule = await apiFetch(base, automodBase, {
    method: 'POST',
    cookie: owner,
    body: { name: 'No invites', kind: 'invite', action: 'block' },
  });
  assert.equal(inviteRule.status, 201, `invite rule: ${JSON.stringify(inviteRule.data)}`);
  const linkRule = await apiFetch(base, automodBase, {
    method: 'POST',
    cookie: owner,
    body: { name: 'No links', kind: 'link', action: 'block' },
  });
  assert.equal(linkRule.status, 201, `link rule: ${JSON.stringify(linkRule.data)}`);
  const mentionRule = await apiFetch(base, automodBase, {
    method: 'POST',
    cookie: owner,
    body: { name: 'No mass mentions', kind: 'mentions', threshold: 3, action: 'block' },
  });
  assert.equal(mentionRule.status, 201, `mention rule: ${JSON.stringify(mentionRule.data)}`);
  const timeoutRule = await apiFetch(base, automodBase, {
    method: 'POST',
    cookie: owner,
    body: {
      name: 'Cool down',
      kind: 'keyword',
      words: ['timeoutword'],
      action: 'timeout',
      timeoutMinutes: 60,
    },
  });
  assert.equal(timeoutRule.status, 201, `timeout rule: ${JSON.stringify(timeoutRule.data)}`);
  assert.equal(timeoutRule.data.rule.timeoutMinutes, 60);

  const generalMessages = `/api/channels/${general.id}/messages`;
  const blockedWord = await apiFetch(base, generalMessages, {
    method: 'POST',
    cookie: erin.cookie,
    body: { id: crypto.randomUUID(), content: 'This has BADWORD inside.' },
  });
  assert.equal(blockedWord.status, 403, 'a keyword rule blocks a message');
  assert.match(String(blockedWord.data.error), /AutoMod blocked/);
  const blockedCount = await db.one(
    'SELECT count(*)::int AS n FROM messages WHERE channel_id = $1 AND author_id = $2 AND content ILIKE $3',
    [general.id, erin.id, '%badword%'],
  );
  assert.equal(blockedCount.n, 0, 'a blocked message is never stored');

  const forumBlocked = await apiFetch(base, `/api/channels/${forum.id}/forum-posts`, {
    method: 'POST',
    cookie: dana.cookie,
    body: { title: 'Blocked post', content: 'badword in the body', tags: [] },
  });
  assert.equal(forumBlocked.status, 403, 'forum posts pass through AutoMod too');

  const ownerExempt = await apiFetch(base, generalMessages, {
    method: 'POST',
    cookie: owner,
    body: { id: crypto.randomUUID(), content: 'badword from the owner' },
  });
  assert.equal(ownerExempt.status, 201, 'owners are exempt from AutoMod');

  const alertMessage = await apiFetch(base, generalMessages, {
    method: 'POST',
    cookie: erin.cookie,
    body: { id: crypto.randomUUID(), content: 'Something suspicious happened.' },
  });
  assert.equal(alertMessage.status, 201, 'an alert rule lets the message pass');

  const cleanMessage = await apiFetch(base, generalMessages, {
    method: 'POST',
    cookie: erin.cookie,
    body: { id: crypto.randomUUID(), content: 'clean words first' },
  });
  assert.equal(cleanMessage.status, 201);
  const editBlocked = await apiFetch(base, `/api/messages/${cleanMessage.data.message.id}`, {
    method: 'PATCH',
    cookie: erin.cookie,
    body: { content: 'badword in an edit' },
  });
  assert.equal(editBlocked.status, 403, 'AutoMod checks edited messages too');
  assert.match(String(editBlocked.data.error), /AutoMod blocked/);
  const cleanAfterEdit = await db.one('SELECT content FROM messages WHERE id = $1', [
    cleanMessage.data.message.id,
  ]);
  assert.equal(cleanAfterEdit.content, 'clean words first', 'a blocked edit changes nothing');
  const titleBlocked = await apiFetch(base, `/api/messages/${post.id}/forum-meta`, {
    method: 'PATCH',
    cookie: erin.cookie,
    body: { title: 'badword in a title' },
  });
  assert.equal(titleBlocked.status, 403, 'AutoMod checks edited post titles too');
  const titleAfterBlock = await db.one('SELECT forum_title FROM messages WHERE id = $1', [post.id]);
  assert.equal(titleAfterBlock.forum_title, 'Renamed post', 'a blocked title edit changes nothing');

  const inviteMessage = await apiFetch(base, generalMessages, {
    method: 'POST',
    cookie: erin.cookie,
    body: { id: crypto.randomUUID(), content: 'come join discord.gg/abcdef' },
  });
  assert.equal(inviteMessage.status, 403, 'an invite rule blocks invite links');
  const linkMessage = await apiFetch(base, generalMessages, {
    method: 'POST',
    cookie: erin.cookie,
    body: { id: crypto.randomUUID(), content: 'look at https://example.com/page' },
  });
  assert.equal(linkMessage.status, 403, 'a link rule blocks web addresses');
  const mentionMessage = await apiFetch(base, generalMessages, {
    method: 'POST',
    cookie: erin.cookie,
    body: { id: crypto.randomUUID(), content: 'hey @alice @bob @carol' },
  });
  assert.equal(mentionMessage.status, 403, 'a mention rule blocks too many mentions');

  const rulesList = await apiFetch(base, automodBase, { cookie: owner });
  assert.equal(rulesList.status, 200);
  assert.equal(rulesList.data.rules.length, 6);

  const memberPatch = await apiFetch(base, `${automodBase}/${blockRule.data.rule.id}`, {
    method: 'PATCH',
    cookie: erin.cookie,
    body: { enabled: false },
  });
  assert.equal(memberPatch.status, 403, 'plain members cannot change rules');
  const memberDelete = await apiFetch(base, `${automodBase}/${alertRule.data.rule.id}`, {
    method: 'DELETE',
    cookie: erin.cookie,
  });
  assert.equal(memberDelete.status, 403, 'plain members cannot delete rules');

  const disabledRule = await apiFetch(base, `${automodBase}/${blockRule.data.rule.id}`, {
    method: 'PATCH',
    cookie: owner,
    body: { enabled: false },
  });
  assert.equal(disabledRule.status, 200, `disable rule: ${JSON.stringify(disabledRule.data)}`);
  assert.equal(disabledRule.data.rule.enabled, false);
  const afterDisable = await apiFetch(base, generalMessages, {
    method: 'POST',
    cookie: erin.cookie,
    body: { id: crypto.randomUUID(), content: 'badword again after disable' },
  });
  assert.equal(afterDisable.status, 201, 'a disabled rule stops matching');

  const removedRule = await apiFetch(base, `${automodBase}/${alertRule.data.rule.id}`, {
    method: 'DELETE',
    cookie: owner,
  });
  assert.equal(removedRule.status, 200, `delete rule: ${JSON.stringify(removedRule.data)}`);
  const rulesAfterDelete = await apiFetch(base, automodBase, { cookie: owner });
  assert.equal(rulesAfterDelete.data.rules.length, 5);

  const auditBefore = await apiFetch(base, `/api/guilds/${guild.id}/audit`, { cookie: owner });
  assert.equal(auditBefore.status, 200, `audit log: ${JSON.stringify(auditBefore.data)}`);
  const actionsBefore = auditBefore.data.entries.map((entry) => entry.action);
  assert.ok(actionsBefore.includes('nickname_update'), 'nickname changes are audited');
  assert.ok(actionsBefore.includes('automod_rule_create'), 'rule changes are audited');
  const alertEntry = auditBefore.data.entries.find((entry) => entry.action === 'automod_alert');
  assert.equal(alertEntry?.target?.id, erin.id, 'an alert names the member');
  assert.ok(
    auditBefore.data.entries.some(
      (entry) => entry.action === 'automod_block' && entry.target?.id === erin.id,
    ),
    'a block is audited',
  );

  const socket = await socketFor(owner);
  const timeoutStart = Date.now();
  const timedOut = await apiFetch(base, generalMessages, {
    method: 'POST',
    cookie: erin.cookie,
    body: { id: crypto.randomUUID(), content: 'this has timeoutword in it' },
  });
  assert.equal(timedOut.status, 403, `timeout trigger: ${JSON.stringify(timedOut.data)}`);
  assert.match(String(timedOut.data.error), /AutoMod timed you out/);
  const afterTimeout = await apiFetch(base, generalMessages, {
    method: 'POST',
    cookie: erin.cookie,
    body: { id: crypto.randomUUID(), content: 'hello after timeout' },
  });
  assert.equal(afterTimeout.status, 403, 'a timed out member cannot send');
  assert.match(String(afterTimeout.data.error), /timed out/i);
  const timeoutRow = await db.one(
    'SELECT until FROM guild_timeouts WHERE guild_id = $1 AND user_id = $2',
    [guild.id, erin.id],
  );
  assert.ok(Number(timeoutRow.until) > timeoutStart + 50 * 60_000, 'the timeout lasts an hour');
  const memberEvent = await socket.next(
    (data) => data.type === 'guild:members' && data.guildId === guild.id,
  );
  assert.equal(memberEvent.guildId, guild.id);
  socket.ws.close();

  const auditAfter = await apiFetch(base, `/api/guilds/${guild.id}/audit`, { cookie: owner });
  assert.ok(
    auditAfter.data.entries.some(
      (entry) => entry.action === 'automod_timeout' && entry.target?.id === erin.id,
    ),
    'a timeout is audited',
  );

  /* --------------------------------------------------------- link previews */

  const anonymous = await apiFetch(
    base,
    `/api/link-preview?url=${encodeURIComponent('https://example.com/a')}`,
  );
  assert.equal(anonymous.status, 401, 'link previews need a signed-in account');

  const missingUrl = await apiFetch(base, '/api/link-preview', { cookie: owner });
  assert.equal(missingUrl.status, 400, 'a preview needs a link');

  for (const bad of [
    'ftp://example.com/file',
    'javascript:alert(1)',
    'http://localhost/secret',
    'http://127.0.0.1/admin',
    'http://[::1]/',
    'http://10.0.0.5/',
    'http://192.168.1.2/',
    'http://169.254.169.254/latest/meta-data',
    'https://user:pass@example.com/private',
    'https://example.com:8443/path',
    'https://intranet/only-a-host',
  ]) {
    const refused = await apiFetch(
      base,
      `/api/link-preview?url=${encodeURIComponent(bad)}`,
      { cookie: owner },
    );
    assert.equal(refused.status, 400, `link preview refuses ${bad}: ${JSON.stringify(refused.data)}`);
  }

  const cachedUrl = 'https://example.com/cached-article';
  const cachedHash = crypto.createHash('sha256').update(cachedUrl).digest('hex');
  await db.run(
    `INSERT INTO link_previews (url_hash, title, description, site_name, image_url, ok, fetched_at)
     VALUES ($1, $2, $3, $4, NULL, TRUE, $5)`,
    [cachedHash, 'Cached title', 'Cached description', 'Example', Date.now()],
  );
  const cachedPreview = await apiFetch(
    base,
    `/api/link-preview?url=${encodeURIComponent(cachedUrl)}`,
    { cookie: owner },
  );
  assert.equal(cachedPreview.status, 200, `cached preview: ${JSON.stringify(cachedPreview.data)}`);
  assert.deepEqual(cachedPreview.data.preview, {
    title: 'Cached title',
    description: 'Cached description',
    siteName: 'Example',
    imageUrl: null,
  });

  const staleImageUrl = 'https://example.com/stale-picture.png';
  const staleHash = crypto.createHash('sha256').update('https://example.com/stale-page').digest('hex');
  await db.run(
    `INSERT INTO link_previews (url_hash, title, description, site_name, image_url, ok, fetched_at)
     VALUES ($1, $2, NULL, NULL, $3, TRUE, $4)`,
    [staleHash, 'Old page', staleImageUrl, Date.now() - 2 * 24 * 60 * 60_000],
  );
  const staleImage = await apiFetch(
    base,
    `/api/link-preview/image?url=${encodeURIComponent(staleImageUrl)}`,
    { cookie: owner },
  );
  assert.equal(staleImage.status, 404, 'the image proxy refuses a picture from an expired preview');

  const unknownImage = await apiFetch(
    base,
    `/api/link-preview/image?url=${encodeURIComponent('https://example.com/never-seen.png')}`,
    { cookie: owner },
  );
  assert.equal(unknownImage.status, 404, 'the image proxy refuses a picture with no preview');

  const privateImage = await apiFetch(
    base,
    `/api/link-preview/image?url=${encodeURIComponent('http://127.0.0.1/secret.png')}`,
    { cookie: owner },
  );
  assert.equal(privateImage.status, 404, 'the image proxy refuses private addresses');
}
