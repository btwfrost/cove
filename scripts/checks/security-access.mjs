// Account, inbox, cookie and access-control checks for security.mjs.
export async function checkAccess({ call, check, run, password, serverLog }) {
  const signedOut = await call('GET', '/api/reports');
  check('operator inbox needs a session (401)', signedOut.status === 401, `got ${signedOut.status}`);

  const a = await call('POST', '/api/auth/register', {
    body: { username: `sec_a_${run}`, displayName: `sec_a_${run}`, password, turnstileToken: 'x' },
  });
  const b = await call('POST', '/api/auth/register', {
    body: { username: `sec_b_${run}`, displayName: `sec_b_${run}`, password, turnstileToken: 'x' },
  });
  check('two accounts register', a.status === 201 && b.status === 201, `${a.status}/${b.status}`);
  if (a.status !== 201 || b.status !== 201) {
    throw new Error(`accounts did not register: ${a.status}/${b.status} ${serverLog.slice(-600)}`);
  }
  const cookieA = a.cookie;
  const cookieB = b.cookie;

  check('operator inbox refuses a normal account (403)', (await call('GET', '/api/reports', { cookie: cookieA })).status === 403);
  check('contact inbox refuses a normal account (403)', (await call('GET', '/api/contact', { cookie: cookieA })).status === 403);
  check('people export refuses a normal account (403)', (await call('GET', '/api/admin/users.csv', { cookie: cookieA })).status === 403);

  const setCookie = a.setCookie.join('\n');
  check('session cookie is HttpOnly', /HttpOnly/i.test(setCookie), setCookie);
  check('session cookie is SameSite', /SameSite=/i.test(setCookie), setCookie);

  const bootA = await call('GET', '/api/bootstrap', { cookie: cookieA });
  const bootB = await call('GET', '/api/bootstrap', { cookie: cookieB });
  const guildA = bootA.data?.guilds?.[0];
  const channelA = guildA?.channels?.find((one) => one.type === 'text');
  // Friend gate: A may only open a DM with a friend, so the friendship is made
  // through the real flow first.
  await call('POST', '/api/friends/request', { cookie: cookieA, body: { username: `sec_b_${run}` } });
  await call('POST', '/api/friends/accept', { cookie: cookieB, body: { userId: bootA.data.user.id } });
  const dmOpen = await call('POST', '/api/dms', { cookie: cookieA, body: { userId: bootB.data.user.id } });
  const dmId = dmOpen.data?.dm?.id ?? dmOpen.data?.id;

  check('a direct message opens for a friend', Boolean(dmId), JSON.stringify(dmOpen.data).slice(0, 120));

  // A third account is the real test: it is neither member of the DM.
  const c = await call('POST', '/api/auth/register', {
    body: { username: `sec_c_${run}`, displayName: `sec_c_${run}`, password, turnstileToken: 'x' },
  });
  const outsider = c.cookie;
  const outsiderRead = await call('GET', `/api/dms/${dmId}/messages`, { cookie: outsider });
  check('an outsider cannot read the DM by id', outsiderRead.status === 403 || outsiderRead.status === 404, `got ${outsiderRead.status}`);
  const outsiderSend = await call('POST', `/api/dms/${dmId}/messages`, { cookie: outsider, body: { content: 'hello' } });
  check('an outsider cannot write into the DM', outsiderSend.status === 403 || outsiderSend.status === 404, `got ${outsiderSend.status}`);

  const outsiderPost = await call('POST', `/api/channels/${channelA?.id}/messages`, {
    cookie: outsider,
    body: { content: 'not my server' },
  });
  check(
    'an outsider cannot post into a channel of another server',
    outsiderPost.status === 403 || outsiderPost.status === 404,
    `got ${outsiderPost.status}`,
  );
  const outsiderReadChannel = await call('GET', `/api/channels/${channelA?.id}/messages`, { cookie: outsider });
  check(
    'an outsider cannot read that channel',
    outsiderReadChannel.status === 403 || outsiderReadChannel.status === 404,
    `got ${outsiderReadChannel.status}`,
  );

  return { cookieA, cookieB, outsider, guildA, channelA, bootB };
}
