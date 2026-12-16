// Feature checks for drafts and scheduled messages, including slow-mode delivery.
import assert from 'node:assert/strict';
import { apiFetch, sleep } from '../helpers.mjs';

export async function runDraftAndScheduledChecks(ctx) {
  const { base, db, owner, member, outsider, general, dmId } = ctx;

  // Drafts save per conversation and can be cleared.
  const draftScope = `channel:${general.id}`;
  const draftSave = await apiFetch(base, '/api/drafts', {
    method: 'PUT',
    cookie: owner,
    body: { scope: draftScope, content: 'Draft in progress' },
  });
  assert.equal(draftSave.status, 200, 'a draft can be saved');
  const draftList = await apiFetch(base, '/api/drafts', { cookie: owner });
  assert.equal(
    draftList.data.drafts.find((row) => row.scope === draftScope)?.content,
    'Draft in progress',
    'the draft is returned for its conversation',
  );
  await apiFetch(base, '/api/drafts', {
    method: 'PUT',
    cookie: owner,
    body: { scope: draftScope, content: '' },
  });
  const draftAfterClear = await apiFetch(base, '/api/drafts', { cookie: owner });
  assert.ok(
    !draftAfterClear.data.drafts.some((row) => row.scope === draftScope),
    'clearing a draft removes it',
  );
  await apiFetch(base, '/api/drafts', {
    method: 'PUT',
    cookie: owner,
    body: { scope: draftScope, content: 'Owner-only draft' },
  });
  const memberDrafts = await apiFetch(base, '/api/drafts', { cookie: member });
  assert.ok(
    !memberDrafts.data.drafts.some((row) => row.scope === draftScope),
    'drafts are private to each account',
  );
  await apiFetch(base, '/api/drafts', {
    method: 'PUT',
    cookie: owner,
    body: { scope: draftScope, content: '' },
  });
  const badDraft = await apiFetch(base, '/api/drafts', {
    method: 'PUT',
    cookie: owner,
    body: { scope: 'bad', content: 'Nope' },
  });
  assert.equal(badDraft.status, 400, 'a draft needs a real conversation');
  const hiddenDraft = await apiFetch(base, '/api/drafts', {
    method: 'PUT',
    cookie: outsider,
    body: { scope: draftScope, content: 'Outsider' },
  });
  assert.equal(hiddenDraft.status, 404, 'a draft cannot target a channel you cannot see');

  // Scheduled messages deliver on time, and a canceled one never sends.
  const sendAt = Date.now() + 1800;
  const scheduledChannel = await apiFetch(base, '/api/scheduled', {
    method: 'POST',
    cookie: owner,
    body: { scope: 'channel', targetId: general.id, content: 'Scheduled hello from API', sendAt },
  });
  assert.equal(scheduledChannel.status, 201, `schedule channel: ${JSON.stringify(scheduledChannel.data)}`);
  const scheduledDm = await apiFetch(base, '/api/scheduled', {
    method: 'POST',
    cookie: owner,
    body: { scope: 'dm', targetId: dmId, content: 'Scheduled dm from API', sendAt },
  });
  assert.equal(scheduledDm.status, 201, `schedule dm: ${JSON.stringify(scheduledDm.data)}`);
  const scheduledCancel = await apiFetch(base, '/api/scheduled', {
    method: 'POST',
    cookie: owner,
    body: { scope: 'channel', targetId: general.id, content: 'Canceled scheduled line', sendAt: sendAt + 50 },
  });
  assert.equal(scheduledCancel.status, 201);
  const scheduledList = await apiFetch(base, '/api/scheduled', { cookie: owner });
  assert.ok(
    scheduledList.data.scheduled.some((row) => row.id === scheduledChannel.data.scheduled.id),
    'the scheduled list shows the queued message',
  );
  const cancelResult = await apiFetch(base, `/api/scheduled/${scheduledCancel.data.scheduled.id}`, {
    method: 'DELETE',
    cookie: owner,
  });
  assert.equal(cancelResult.status, 200, 'a scheduled message can be canceled');
  const tooSoon = await apiFetch(base, '/api/scheduled', {
    method: 'POST',
    cookie: owner,
    body: { scope: 'channel', targetId: general.id, content: 'Too soon', sendAt: Date.now() - 5000 },
  });
  assert.equal(tooSoon.status, 400, 'a time in the past is refused');
  const everyoneScheduled = await apiFetch(base, '/api/scheduled', {
    method: 'POST',
    cookie: member,
    body: {
      scope: 'channel',
      targetId: general.id,
      content: '@everyone scheduled ping',
      sendAt: Date.now() + 5000,
    },
  });
  assert.equal(
    everyoneScheduled.status,
    403,
    'a scheduled @everyone needs the mention permission at queue time',
  );
  let channelDelivered = false;
  let dmDelivered = false;
  for (let attempt = 0; attempt < 24 && !(channelDelivered && dmDelivered); attempt += 1) {
    await sleep(500);
    if (!channelDelivered) {
      const page = await apiFetch(base, `/api/channels/${general.id}/messages?limit=100`, {
        cookie: owner,
      });
      channelDelivered = (page.data.messages ?? []).some(
        (message) => message.content === 'Scheduled hello from API',
      );
    }
    if (!dmDelivered) {
      const dmPage = await apiFetch(base, `/api/dms/${dmId}/messages?limit=100`, { cookie: owner });
      dmDelivered = (dmPage.data.messages ?? []).some(
        (message) => message.content === 'Scheduled dm from API',
      );
    }
  }
  assert.ok(channelDelivered, 'a scheduled channel message is sent when due');
  assert.ok(dmDelivered, 'a scheduled direct message is sent when due');
  const afterSchedule = await apiFetch(base, `/api/channels/${general.id}/messages?limit=100`, {
    cookie: owner,
  });
  assert.ok(
    !(afterSchedule.data.messages ?? []).some((message) => message.content === 'Canceled scheduled line'),
    'a canceled scheduled message is never sent',
  );

  // A scheduled channel message cannot bypass slow mode: if the sender uses
  // the slow-mode slot just before the scheduled time, delivery moves forward.
  await db.run('UPDATE channels SET slowmode_seconds = 10 WHERE id = $1', [general.id]);
  try {
    const guarded = await apiFetch(base, '/api/scheduled', {
      method: 'POST',
      cookie: owner,
      body: {
        scope: 'channel',
        targetId: general.id,
        content: 'Slow-mode guarded scheduled line',
        sendAt: Date.now() + 1100,
      },
    });
    assert.equal(guarded.status, 201, `guarded scheduled line: ${JSON.stringify(guarded.data)}`);
    await sleep(900);
    const live = await apiFetch(base, `/api/channels/${general.id}/messages`, {
      method: 'POST',
      cookie: owner,
      body: { content: 'Live line takes the slow slot.' },
    });
    assert.equal(live.status, 201, 'the live line uses the slow-mode slot');
    await sleep(2800);
    const guardedPage = await apiFetch(base, `/api/channels/${general.id}/messages?limit=100`, {
      cookie: owner,
    });
    assert.ok(
      !(guardedPage.data.messages ?? []).some(
        (message) => message.content === 'Slow-mode guarded scheduled line',
      ),
      'slow mode moves a scheduled message forward instead of letting it bypass',
    );
    const stillQueued = await apiFetch(base, '/api/scheduled', { cookie: owner });
    assert.ok(
      stillQueued.data.scheduled.some((row) => row.id === guarded.data.scheduled.id),
      'the deferred scheduled message stays in the queue',
    );
    await apiFetch(base, `/api/scheduled/${guarded.data.scheduled.id}`, {
      method: 'DELETE',
      cookie: owner,
    });
  } finally {
    await db.run('UPDATE channels SET slowmode_seconds = 0 WHERE id = $1', [general.id]);
  }
}
