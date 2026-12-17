// Feature checks for search windows, upload caps and channel permission overrides.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { apiFetch } from '../helpers.mjs';

export async function runSearchUploadAndAccessChecks(ctx) {
  const { base, db, owner, member, memberId, guild, general, now } = ctx;

  // An old message is outside the free window and inside the Plus window.
  const oldId = crypto.randomUUID();
  await db.run(
    `INSERT INTO messages (id, channel_id, author_id, content, created_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [oldId, general.id, memberId, 'ancient-search-marker', now - 2 * 365 * 24 * 60 * 60 * 1000],
  );
  const freeSearch = await apiFetch(base, '/api/search/messages?q=ancient-search-marker', {
    cookie: member,
  });
  assert.equal(freeSearch.status, 200, `free search: ${JSON.stringify(freeSearch.data)}`);
  assert.equal(freeSearch.data.results.length, 0, 'free search stops at one year');
  await db.run("UPDATE users SET plan = 'plus' WHERE id = $1", [memberId]);
  const plusSearch = await apiFetch(base, '/api/search/messages?q=ancient-search-marker', {
    cookie: member,
  });
  assert.equal(plusSearch.data.results.length, 1, 'plus search reads three years');

  // Search filters: author, media kind, link, date range and channel name.
  const filterId = crypto.randomUUID();
  const imageId = crypto.randomUUID();
  const fileId = crypto.randomUUID();
  const filterAt = now - 10 * 24 * 60 * 60 * 1000;
  await db.run(
    `INSERT INTO media (id, owner_id, kind, mime, size, created_at)
     VALUES ($1, $2, 'message', 'image/png', 10, $3),
            ($4, $2, 'file', 'application/octet-stream', 10, $3)`,
    [imageId, memberId, filterAt, fileId],
  );
  await db.run(
    `INSERT INTO messages (id, channel_id, author_id, content, created_at, media_id, media_ids)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      filterId,
      general.id,
      memberId,
      'filter-target https://example.com/a',
      filterAt,
      imageId,
      [imageId, fileId],
    ],
  );
  const search = (query) =>
    apiFetch(base, `/api/search/messages?q=${encodeURIComponent(query)}`, { cookie: member });
  const filterDay = new Date(filterAt).toISOString().slice(0, 10);
  const nextDay = new Date(filterAt + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  for (const [query, expected] of [
    ['filter-target from:feature_member', 1],
    ['filter-target from:feature_owner', 0],
    ['filter-target has:image', 1],
    ['filter-target has:file', 1],
    ['filter-target has:link', 1],
    ['filter-target has:video', 0],
    [`filter-target before:${filterDay}`, 0],
    [`filter-target after:${filterDay}`, 1],
    [`filter-target before:${nextDay}`, 1],
    ['filter-target in:#general', 1],
    [`filter-target in:${general.id}`, 1],
    ['filter-target in:#not-a-channel', 0],
    ['filter-target from:me', 1],
  ]) {
    const result = await search(query);
    assert.equal(result.status, 200, `${query}: ${JSON.stringify(result.data)}`);
    assert.equal(result.data.results.length, expected, query);
  }
  const filteredOnly = await search('from:feature_member has:image');
  assert.equal(filteredOnly.status, 200, JSON.stringify(filteredOnly.data));
  assert.ok(
    filteredOnly.data.results.some((row) => row.id === filterId),
    'filters work without text',
  );
  assert.equal((await search('has:unknown')).status, 400);
  assert.equal((await search('before:2026-02-31')).status, 400);

  // 11 MB is over the free cap and under Plus; 21 MB is over Plus and under Pro.
  for (const { size, cases } of [
    { size: 11, cases: [['free', 413], ['plus', 201]] },
    { size: 21, cases: [['plus', 413], ['pro', 201]] },
  ]) {
    const file = Buffer.alloc(size * 1024 * 1024, 7);
    for (const [plan, expected] of cases) {
      await db.run('UPDATE users SET plan = $1 WHERE id = $2', [plan, memberId]);
      const response = await fetch(`${base}/api/media?kind=file&name=big.bin`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', cookie: member },
        body: file,
      });
      assert.equal(response.status, expected, `${plan} upload of ${size} MB`);
      if (expected === 201) await response.json();
      else await response.text();
    }
  }
  await db.run("UPDATE users SET plan = 'free' WHERE id = $1", [memberId]);

  // The server still refuses a send after the channel is read-only.
  const locked = await apiFetch(base, `/api/channels/${general.id}/permissions`, {
    method: 'PUT',
    cookie: owner,
    body: { roleId: 'member', allow: [], deny: ['sendMessages', 'createPolls'] },
  });
  assert.equal(locked.status, 200, `lock: ${JSON.stringify(locked.data)}`);
  const readOnly = await apiFetch(base, `/api/channels/${general.id}/messages`, {
    cookie: member,
  });
  assert.equal(readOnly.data.canSend, false);
  assert.equal(readOnly.data.canCreatePolls, false, 'a locked channel also hides poll creation');
  const accessLocked = await apiFetch(base, `/api/channels/${general.id}/access`, {
    cookie: member,
  });
  assert.equal(accessLocked.data.canSend, false);
  assert.equal(accessLocked.data.canCreatePolls, false);

  // A base role change must change the answer too. Promote to admin, then put
  // the member role back, with the channel still locked for members.
  const promoted = await apiFetch(base, `/api/guilds/${guild.id}/members/${memberId}`, {
    method: 'PATCH',
    cookie: owner,
    body: { role: 'admin' },
  });
  assert.equal(promoted.status, 200, `promote: ${JSON.stringify(promoted.data)}`);
  const accessAdmin = await apiFetch(base, `/api/channels/${general.id}/access`, {
    cookie: member,
  });
  assert.equal(accessAdmin.data.canSend, true, 'an admin is not blocked by the member override');
  const demoted = await apiFetch(base, `/api/guilds/${guild.id}/members/${memberId}`, {
    method: 'PATCH',
    cookie: owner,
    body: { role: 'member' },
  });
  assert.equal(demoted.status, 200, `demote: ${JSON.stringify(demoted.data)}`);
  const accessDemoted = await apiFetch(base, `/api/channels/${general.id}/access`, {
    cookie: member,
  });
  assert.equal(accessDemoted.data.canSend, false);

  const refused = await apiFetch(base, `/api/channels/${general.id}/messages`, {
    method: 'POST',
    cookie: member,
    body: { content: 'This must not land.', id: crypto.randomUUID() },
  });
  assert.equal(refused.status, 403, `refused send: ${JSON.stringify(refused.data)}`);

  const unlocked = await apiFetch(base, `/api/channels/${general.id}/permissions`, {
    method: 'PUT',
    cookie: owner,
    body: { roleId: 'member', allow: [], deny: [] },
  });
  assert.equal(unlocked.status, 200, `unlock: ${JSON.stringify(unlocked.data)}`);
  const accessOpen = await apiFetch(base, `/api/channels/${general.id}/access`, {
    cookie: member,
  });
  assert.equal(accessOpen.data.canSend, true);
  assert.equal(accessOpen.data.canCreatePolls, true);
}
