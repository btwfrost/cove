// Upload, message, slow-mode, admin-rule and media privacy checks.
export async function checkContent({
  call,
  uploadStatusBeforeBody,
  check,
  base,
  cookieA,
  cookieB,
  guildA,
  channelA,
  bootB,
}) {
  // Uploads are sniffed from the bytes, never from the header.
  const fakePng = await call('POST', '/api/media?kind=message', {
    cookie: cookieA,
    headers: { 'content-type': 'image/png' },
    raw: Buffer.from('<html><script>alert(1)</script></html>'),
  });
  check('an upload with the wrong bytes is refused', fakePng.status === 415, `got ${fakePng.status}`);

  // A declared size over the kind limit must be refused from the headers, before
  // the upload bytes are read or buffered.
  let earlyUploadStatus = 0;
  try {
    earlyUploadStatus = await uploadStatusBeforeBody('/api/media?kind=emoji', cookieA, 2 * 1024 * 1024);
  } catch {
    earlyUploadStatus = -1;
  }
  check(
    'an upload over the kind limit is refused before its bytes are read',
    earlyUploadStatus === 413,
    `got ${earlyUploadStatus}`,
  );

  // HTML must stay text: it comes back as JSON, never as HTML.
  const htmlMessage = await call('POST', `/api/channels/${channelA?.id}/messages`, {
    cookie: cookieA,
    body: { content: '<img src=x onerror=alert(1)>' },
  });
  check('an HTML message is accepted as text', htmlMessage.status === 201, `got ${htmlMessage.status}`);
  check(
    'an HTML message is answered as JSON, not HTML',
    String(htmlMessage.headers.get('content-type') ?? '').includes('application/json'),
    String(htmlMessage.headers.get('content-type')),
  );
  const readBack = await call('GET', `/api/channels/${channelA?.id}/messages`, { cookie: cookieA });
  const stored = readBack.data?.messages?.find((one) => String(one.content).includes('onerror'));
  check('the HTML is stored unchanged as text', Boolean(stored) && stored.content.includes('<img'), JSON.stringify(stored?.content ?? '').slice(0, 80));

  // Slow mode must cover file-only messages that use mediaIds, not only text.
  const slowSet = await call('PATCH', `/api/channels/${channelA?.id}/slowmode`, {
    cookie: cookieA,
    body: { seconds: 5 },
  });
  const slowFile = await call('POST', '/api/media?kind=file&name=slow.txt', {
    cookie: cookieA,
    headers: { 'content-type': 'application/octet-stream' },
    raw: Buffer.from('slow mode check'),
  });
  const slowFileId = slowFile.data?.media?.id;
  const slowFirst = await call('POST', `/api/channels/${channelA?.id}/messages`, {
    cookie: cookieA,
    body: { mediaIds: [slowFileId] },
  });
  const slowSecond = await call('POST', `/api/channels/${channelA?.id}/messages`, {
    cookie: cookieA,
    body: { mediaIds: [slowFileId] },
  });
  check(
    'slow mode covers file-only messages',
    slowSet.status === 200 && slowFile.status === 201 && slowFirst.status === 201 && slowSecond.status === 429,
    `${slowSet.status}/${slowFile.status}/${slowFirst.status}/${slowSecond.status}`,
  );
  await call('PATCH', `/api/channels/${channelA?.id}/slowmode`, {
    cookie: cookieA,
    body: { seconds: 0 },
  });

  // An admin without two-factor cannot change retention or slow mode when the
  // owner turns the rule on; the owner stays exempt.
  const invite = await call('POST', `/api/guilds/${guildA?.id}/invite`, { cookie: cookieA });
  const joined = await call('POST', `/api/invites/${invite.data?.code}`, { cookie: cookieB, body: {} });
  const promoted = await call('PATCH', `/api/guilds/${guildA?.id}/members/${bootB.data.user.id}`, {
    cookie: cookieA,
    body: { role: 'admin' },
  });
  const ruleOn = await call('PATCH', `/api/guilds/${guildA?.id}/admin-2fa`, {
    cookie: cookieA,
    body: { require: true },
  });
  const retentionBlocked = await call('PATCH', `/api/guilds/${guildA?.id}/retention`, {
    cookie: cookieB,
    body: { days: 30 },
  });
  const slowBlocked = await call('PATCH', `/api/channels/${channelA?.id}/slowmode`, {
    cookie: cookieB,
    body: { seconds: 5 },
  });
  check(
    'the admin two-factor rule covers retention and slow mode',
    joined.status === 200 && promoted.status === 200 && ruleOn.status === 200 && retentionBlocked.status === 403 && slowBlocked.status === 403,
    `invite ${invite.status} join ${joined.status} role ${promoted.status} rule ${ruleOn.status} retention ${retentionBlocked.status} slow ${slowBlocked.status}`,
  );
  await call('PATCH', `/api/guilds/${guildA?.id}/admin-2fa`, {
    cookie: cookieA,
    body: { require: false },
  });

  // A signed-out request may not read media that belongs to a private chat.
  const media = await call('POST', '/api/media?kind=message', {
    cookie: cookieA,
    headers: { 'content-type': 'image/png' },
    raw: Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'),
  });
  const mediaId = media.data?.media?.id;
  const anonymous = mediaId ? await fetch(`${base}/api/media/${mediaId}`) : null;
  check(
    'a chat picture needs a signed-in viewer',
    Boolean(mediaId) && anonymous.status === 401,
    mediaId ? String(anonymous.status) : `upload ${media.status}`,
  );
  if (anonymous) await anonymous.arrayBuffer();
  const signedIn = mediaId ? await fetch(`${base}/api/media/${mediaId}`, { headers: { cookie: cookieA } }) : null;
  check(
    'media is served with nosniff and a fixed type',
    Boolean(mediaId) &&
      signedIn.status === 200 &&
      signedIn.headers.get('x-content-type-options') === 'nosniff' &&
      ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(
        signedIn.headers.get('content-type'),
      ),
    signedIn ? `${signedIn.status} ${signedIn.headers.get('content-type')}` : `upload ${media.status}`,
  );
  if (signedIn) await signedIn.arrayBuffer();
}
