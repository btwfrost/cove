// Feature checks for report snapshots, operator notes and signed-in device sessions.
import assert from 'node:assert/strict';
import { apiFetch } from '../helpers.mjs';

export async function runReportAndSessionChecks(ctx) {
  const { base, owner, member, general, password, socketFor } = ctx;

  // Reports keep a bounded snapshot of the message and nearby lines, plus a
  // private operator note that only the operator can change.
  const contextPost = await apiFetch(base, `/api/channels/${general.id}/messages`, {
    method: 'POST',
    cookie: owner,
    body: { content: 'Context snapshot message.' },
  });
  assert.equal(contextPost.status, 201, `context message: ${JSON.stringify(contextPost.data)}`);
  const contextReport = await apiFetch(base, '/api/reports', {
    method: 'POST',
    cookie: member,
    body: { messageId: contextPost.data.message.id, reason: 'spam', note: 'Context snapshot test' },
  });
  assert.equal(contextReport.status, 201, `context report: ${JSON.stringify(contextReport.data)}`);
  const reportsWithContext = await apiFetch(base, '/api/reports', { cookie: owner });
  const contextRow = reportsWithContext.data.reports.find((row) => row.note === 'Context snapshot test');
  assert.equal(contextRow?.context?.kind, 'channel', 'a channel report stores its snapshot kind');
  assert.equal(contextRow?.context?.message?.content, 'Context snapshot message.', 'the snapshot keeps the reported text');
  assert.equal(contextRow?.context?.channelName, 'general', 'the snapshot keeps the channel name');
  assert.ok(Array.isArray(contextRow?.context?.nearby), 'the snapshot keeps nearby lines');
  const groupContextRow = reportsWithContext.data.reports.find((row) => row.note === 'Group safety test');
  assert.equal(groupContextRow?.context?.kind, 'group', 'a group report snapshots the group');
  assert.ok(
    groupContextRow?.context?.members?.includes('Feature Owner'),
    'the group snapshot keeps member names',
  );
  const messageContextRow = reportsWithContext.data.reports.find(
    (row) => row.note === 'Group message report test',
  );
  assert.equal(messageContextRow?.context?.message?.content, 'Hello group.', 'a message report keeps its text');
  const noteSave = await apiFetch(base, `/api/reports/${contextRow.id}`, {
    method: 'PATCH',
    cookie: owner,
    body: { operatorNote: '  private context note  ' },
  });
  assert.equal(noteSave.status, 200, 'an operator can save a private note');
  assert.equal(noteSave.data.operatorNote, 'private context note');
  const memberNote = await apiFetch(base, `/api/reports/${contextRow.id}`, {
    method: 'PATCH',
    cookie: member,
    body: { operatorNote: 'not allowed' },
  });
  assert.equal(memberNote.status, 403, 'a normal account cannot write operator notes');
  const handledWithNote = await apiFetch(base, `/api/reports/${contextRow.id}`, {
    method: 'PATCH',
    cookie: owner,
    body: { handled: true },
  });
  assert.equal(handledWithNote.data.handled, true);
  assert.equal(handledWithNote.data.operatorNote, 'private context note', 'handling a report keeps its note');

  // Signed-in devices: a new login alerts open tabs and creates a new row.
  const sessionLoginA = await apiFetch(base, '/api/auth/login', {
    method: 'POST',
    body: { username: 'feature_session', password },
  });
  assert.equal(sessionLoginA.status, 200, `session login A: ${JSON.stringify(sessionLoginA.data)}`);
  const sessionA = sessionLoginA.cookie;
  const sessionSocket = await socketFor(sessionA);
  const sessionLoginB = await apiFetch(base, '/api/auth/login', {
    method: 'POST',
    body: { username: 'feature_session', password },
  });
  assert.equal(sessionLoginB.status, 200);
  const sessionB = sessionLoginB.cookie;
  const signInAlert = await sessionSocket.next((data) => data.type === 'security:alert');
  assert.ok(signInAlert.device, 'a new sign-in sends a device notice');
  const sessionList = await apiFetch(base, '/api/account/sessions', { cookie: sessionA });
  assert.equal(sessionList.status, 200, 'the session list answers');
  const currentSession = sessionList.data.sessions.find((row) => row.current);
  assert.ok(currentSession, 'the current device is marked');
  assert.ok(sessionList.data.sessions.length >= 2, 'both sign-ins are listed');
  assert.ok(sessionList.data.logins.length >= 2, 'recent sign-ins are recorded');
  assert.ok(currentSession.device.length > 0, 'each device has a short readable name');
  const otherSession = sessionList.data.sessions.find((row) => !row.current);
  const signOutOne = await apiFetch(base, `/api/account/sessions/${otherSession.id}`, {
    method: 'DELETE',
    cookie: sessionA,
  });
  assert.equal(signOutOne.status, 200, 'one device can be signed out');
  const revokedMe = await apiFetch(base, '/api/me', { cookie: sessionB });
  assert.equal(revokedMe.status, 401, 'a signed-out device loses its session');
  const keptMe = await apiFetch(base, '/api/me', { cookie: sessionA });
  assert.equal(keptMe.status, 200, 'the current device stays signed in');
  const sessionLoginC = await apiFetch(base, '/api/auth/login', {
    method: 'POST',
    body: { username: 'feature_session', password },
  });
  const sessionC = sessionLoginC.cookie;
  const signOutAll = await apiFetch(base, '/api/account/sessions', {
    method: 'DELETE',
    cookie: sessionA,
  });
  assert.equal(signOutAll.status, 200, 'all other devices can be signed out');
  assert.ok(signOutAll.data.signedOut >= 1);
  const revokedAll = await apiFetch(base, '/api/me', { cookie: sessionC });
  assert.equal(revokedAll.status, 401, 'sign out all other devices ends them');
  const stillHere = await apiFetch(base, '/api/me', { cookie: sessionA });
  assert.equal(stillHere.status, 200, 'sign out all keeps this device');
  sessionSocket.ws.close();
}
