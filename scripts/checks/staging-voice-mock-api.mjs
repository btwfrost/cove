// Small in-memory API for staging setup and cleanup tests.
import http from 'node:http';

export function createMockApi(options = {}) {
  const accounts = new Map();
  const guilds = new Map();
  let nextId = 1;
  let base = '';
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body = {};
    try {
      body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    } catch {
      body = {};
    }
    const cookie = String(req.headers.cookie ?? '').split(/;\s*/).find((part) => part.startsWith('cove_session=')) ?? '';
    const account = [...accounts.values()].find((entry) => entry.cookie === cookie);
    const send = (status, data, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(data));
    };
    if (req.method === 'GET' && pathname === '/api/config') {
      return send(200, {
        siteOrigin: options.siteOrigin ?? base,
        turnstileSiteKey: options.turnstileSiteKey ?? '',
        emailSignup: options.emailSignup ?? false,
      });
    }
    if (req.method === 'POST' && pathname === '/api/auth/register') {
      if (options.failRegister) return send(500, { error: 'fail' });
      if (options.verifyRegister) return send(201, { verify: true });
      const cookieValue = `cove_session=${body.username}`;
      accounts.set(body.username, { username: body.username, password: body.password, cookie: cookieValue });
      return send(201, { ok: true }, { 'set-cookie': `${cookieValue}; Path=/; HttpOnly` });
    }
    if (req.method === 'POST' && pathname === '/api/guilds') {
      if (!account) return send(401, { error: 'auth' });
      if (options.failGuild) return send(500, { error: 'fail' });
      const id = `g${nextId++}`;
      guilds.set(id, { id, owner: account.cookie, members: new Set([account.cookie]) });
      return send(201, { guild: { id } });
    }
    const channelMatch = /^\/api\/guilds\/([^/]+)\/channels$/.exec(pathname);
    if (req.method === 'POST' && channelMatch) {
      if (!account) return send(401, { error: 'auth' });
      if (options.failChannel) return send(500, { error: 'fail' });
      return send(201, { channel: { id: `c${nextId++}` } });
    }
    const inviteMatch = /^\/api\/guilds\/([^/]+)\/invite$/.exec(pathname);
    if (req.method === 'POST' && inviteMatch) {
      if (!account) return send(401, { error: 'auth' });
      if (options.failInvite) return send(500, { error: 'fail' });
      return send(200, { code: 'invite-code' });
    }
    const joinMatch = /^\/api\/invites\/([^/]+)$/.exec(pathname);
    if (req.method === 'POST' && joinMatch) {
      if (!account) return send(401, { error: 'auth' });
      if (options.failJoin) return send(500, { error: 'fail' });
      for (const guild of guilds.values()) guild.members.add(account.cookie);
      return send(200, { ok: true });
    }
    if (req.method === 'GET' && pathname === '/api/bootstrap') {
      if (options.bootstrap401) return send(401, { error: 'auth' });
      if (!account) return send(401, { error: 'auth' });
      const visible = [...guilds.values()].filter(
        (guild) => guild.owner === account.cookie || guild.members.has(account.cookie),
      );
      return send(200, { guilds: visible.map((guild) => ({ id: guild.id, name: 'Staging Voice Mock' })) });
    }
    const guildMatch = /^\/api\/guilds\/([^/]+)$/.exec(pathname);
    if (req.method === 'DELETE' && guildMatch) {
      if (!account) return send(401, { error: 'auth' });
      if (options.failGuildDelete) return send(500, { error: 'fail' });
      const guild = guilds.get(guildMatch[1]);
      if (!guild) return send(404, { error: 'not found' });
      if (guild.owner !== account.cookie) return send(403, { error: 'forbidden' });
      guilds.delete(guild.id);
      return send(200, { ok: true });
    }
    if (req.method === 'DELETE' && pathname === '/api/account') {
      if (options.accountDelete401) return send(401, { error: 'auth' });
      if (!account) return send(401, { error: 'auth' });
      if (options.failAccountDelete) return send(500, { error: 'fail' });
      if ([...guilds.values()].some((guild) => guild.owner === account.cookie)) {
        return send(409, { error: 'owns server' });
      }
      accounts.delete(account.username);
      return send(200, { ok: true });
    }
    return send(404, { error: 'not found' });
  });
  return {
    accounts,
    guilds,
    get base() {
      return base;
    },
    async listen() {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      base = `http://127.0.0.1:${server.address().port}`;
      return base;
    },
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

export async function withMockApi(apiOptions, run) {
  const api = createMockApi(apiOptions);
  await api.listen();
  try {
    return await run(api);
  } finally {
    await api.close();
  }
}
