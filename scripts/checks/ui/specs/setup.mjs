import { BASE, STAMP, note, api, makeAccount } from '../harness.mjs';

function waitForSocketReady(page, timeout = 15000) {
  return new Promise((resolve) => {
    const handlers = new Map();
    let settled = false;
    let timer = null;
    const finish = (ready) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      page.off('websocket', onSocket);
      for (const [ws, handler] of handlers) ws.off('framereceived', handler);
      resolve(ready);
    };
    const onSocket = (ws) => {
      const onFrame = (frame) => {
        const text =
          typeof frame.payload === 'string' ? frame.payload : frame.payload?.toString?.('utf8');
        if (text?.includes('"type":"ready"')) finish(true);
      };
      handlers.set(ws, onFrame);
      ws.on('framereceived', onFrame);
    };
    page.on('websocket', onSocket);
    timer = setTimeout(() => finish(false), timeout);
  });
}

export async function setupWorkspace(ctx) {
  const { browser } = ctx;
  const config = await fetch(`${BASE}/api/config`);
  note(config.ok, 'the server answers', BASE);
  if (!config.ok) throw new Error('server is not running');

  const owner = await makeAccount(browser, 'ui_owner');
  ctx.owner = owner;
  const member = await makeAccount(browser, 'ui_member');
  ctx.member = member;
  note(true, 'two accounts made');

  const created = await api(owner.context, 'POST', '/api/guilds', { name: `Role group ${STAMP}` });
  const guild = created.body?.guild;
  ctx.guild = guild;
  note(created.status === 201 && Boolean(guild), 'a server was made', String(created.status));
  if (!guild) throw new Error('no guild');
  const channel = guild.channels.find((entry) => entry.name === 'general') ?? guild.channels[0];
  ctx.channel = channel;
  ctx.channelUrl = `${BASE}/g/${guild.id}/${channel.id}`;
  ctx.channelMarker = `Channel scroll marker ${STAMP}`;
  const newsResult = await api(owner.context, 'POST', `/api/guilds/${guild.id}/channels`, {
    name: 'news',
    type: 'text',
  });
  const newsChannel = newsResult.body?.channel;
  ctx.newsChannel = newsChannel;
  note(
    newsResult.status === 201 && Boolean(newsChannel),
    'a second channel was made',
    String(newsResult.status),
  );

  // A new account gets a small personal server. Remove it, so the settings
  // page and the member list show the server this test made.
  const bootAfterCreate = await api(owner.context, 'GET', '/api/bootstrap');
  for (const other of bootAfterCreate.body?.guilds ?? []) {
    if (other.id !== guild.id) await api(owner.context, 'DELETE', `/api/guilds/${other.id}`);
  }
  note(true, 'the personal server was removed');

  const role = await api(owner.context, 'POST', `/api/guilds/${guild.id}/roles`, {
    name: 'Pink Team',
    color: '#ff7a8a',
    permissions: ['manageChannels'],
    hoist: true,
  });
  note(role.status === 201, 'a made role exists', `${role.status} ${JSON.stringify(role.body)}`);
  const roleId = role.body?.role?.id;
  ctx.roleId = roleId;

  // A second role has no switch. The owner holds it, so the owner must stay
  // in the base group instead of getting a group of their own.
  const quiet = await api(owner.context, 'POST', `/api/guilds/${guild.id}/roles`, {
    name: 'Quiet Team',
    color: '#8cd9ff',
    permissions: [],
  });
  const quietId = quiet.body?.role?.id;
  note(quiet.status === 201 && Boolean(quietId), 'a role without the switch exists');
  const quietAssigned = await api(
    owner.context,
    'PUT',
    `/api/guilds/${guild.id}/members/${owner.user.id}/roles`,
    { roleIds: [quietId] },
  );
  note(quietAssigned.status === 200, 'the owner has the quiet role', String(quietAssigned.status));

  let invite = guild.inviteCode;
  if (!invite) {
    const settings = await api(owner.context, 'GET', `/api/guilds/${guild.id}/settings`);
    invite = settings.body?.invites?.[0]?.code;
  }
  const joined = await api(member.context, 'POST', `/api/invites/${invite}`);
  note(joined.status === 200, 'the member joined', String(joined.status));

  // The member list puts people in a role group only while they are online.
  // Wait for the member's socket ready frame instead of sleeping.
  const socketReady = waitForSocketReady(member.page);
  await member.page.goto(`${BASE}/g/${guild.id}/${channel.id}`, { waitUntil: 'domcontentloaded' });
  await member.page
    .getByRole('heading', { name: channel.name })
    .waitFor({ timeout: 20000 })
    .catch(() => null);
  if (!(await socketReady)) throw new Error('the member socket did not open for presence');

  const assigned = await api(
    owner.context,
    'PUT',
    `/api/guilds/${guild.id}/members/${member.user.id}/roles`,
    { roleIds: [roleId] },
  );
  note(assigned.status === 200, 'the member has the role', String(assigned.status));

  const mentioned = await api(member.context, 'POST', `/api/channels/${channel.id}/messages`, {
    content: `@${owner.username} hello from the inbox test`,
  });
  note(mentioned.status === 201, 'the mention was sent', String(mentioned.status));
  const asked = await api(member.context, 'POST', '/api/friends/request', {
    username: owner.username,
  });
  note(asked.status === 201, 'the member asked to be friends', String(asked.status));

  const parentPost = await api(owner.context, 'POST', `/api/channels/${channel.id}/messages`, {
    content: 'Please reply to this message.',
  });
  const replyPost = await api(member.context, 'POST', `/api/channels/${channel.id}/messages`, {
    content: 'This is the reply alert.',
    replyTo: parentPost.body?.message?.id,
  });
  note(
    parentPost.status === 201 && replyPost.status === 201,
    'a member replied to the owner',
    `${parentPost.status}/${replyPost.status}`,
  );
}
