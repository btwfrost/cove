// A small, complete bot: it says hello in each server it is in, then answers
// "!ping" with "pong". It is also the quick-start example for /bots.
//
//   COVE_BOT_TOKEN=cove_... node scripts/bot-demo.mjs
//
// Env:
//   COVE_URL           default https://covevoice.com
//   COVE_BOT_TOKEN     required, from the /bots page (shown once)
//   COVE_BOT_CHANNEL   optional channel id; default: first text channel
//   COVE_BOT_SECONDS   how long to run, default 3600
//   COVE_BOT_GREETING  set to 1 to post one hello on start
//   COVE_BOT_WS        set to 1 to use live WebSocket events instead of polling
import WebSocket from 'ws';

const base = (process.env.COVE_URL ?? 'https://covevoice.com').replace(/\/+$/, '');
const token = String(process.env.COVE_BOT_TOKEN ?? '');
const seconds = Number(process.env.COVE_BOT_SECONDS ?? 3600);
const greeting = process.env.COVE_BOT_GREETING === '1';

if (!token) {
  console.error('Set COVE_BOT_TOKEN to the token from the /bots page.');
  process.exit(1);
}

const headers = { authorization: `Bearer ${token}` };

async function call(path, options = {}) {
  const response = await fetch(base + '/api/bot' + path, {
    ...options,
    headers: { ...headers, ...(options.body ? { 'content-type': 'application/json' } : {}) },
  });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`${options.method ?? 'GET'} ${path} -> ${response.status} ${body}`);
  }
  if (response.status === 204) return null;
  return response.json();
}

const me = await call('/me');
console.log(`signed in as @${me.bot.username} (${me.bot.displayName})`);
for (const guild of me.guilds) {
  const { channels } = await call(`/guilds/${guild.id}/channels`);
  console.log(`${guild.name}: ${channels.map((channel) => '#' + channel.name).join(', ') || 'no text channels'}`);
}

const chosen = process.env.COVE_BOT_CHANNEL;
const guild = chosen
  ? me.guilds.find((g) => g.id === chosen) ?? me.guilds[0]
  : me.guilds[0];
if (!guild) {
  console.error('The bot is not in a server yet. Add it on the /bots page, then run again.');
  process.exit(1);
}
const { channels } = await call(`/guilds/${guild.id}/channels`);
const channel = chosen || channels[0]?.id;
if (!channel) {
  console.error('The bot cannot see a text channel in that server.');
  process.exit(1);
}
const name = channels.find((c) => c.id === channel)?.name ?? 'channel';
console.log(`listening in #${name}`);

if (greeting) {
  await call(`/channels/${channel}/messages`, {
    method: 'POST',
    body: JSON.stringify({ content: 'Hello! I am online. Try !ping.' }),
  });
  console.log('sent the hello');
}

async function answer(message, authorName) {
  if (!message || message.channelId !== channel) return;
  if (message.authorId === me.bot.id) return;
  if (String(message.content ?? '').trim() !== '!ping') return;
  await call(`/channels/${channel}/messages`, {
    method: 'POST',
    body: JSON.stringify({ content: 'pong' }),
  });
  console.log(`pong -> @${message.authorName ?? authorName ?? 'someone'}`);
}

if (process.env.COVE_BOT_WS === '1') {
  // The header keeps the token out of URLs and access logs. A browser socket
  // cannot set headers; there, add ?token=<token> to the URL instead.
  const url = base.replace(/^http/, 'ws') + '/ws';
  let stopped = false;
  let socket = null;

  function connect() {
    socket = new WebSocket(url, { headers });
    socket.on('open', () => console.log('websocket connected'));
    socket.on('message', (raw) => {
      let data;
      try {
        data = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (data.type !== 'message:create') return;
      void answer(data.message, data.author?.displayName).catch((error) =>
        console.error(String(error instanceof Error ? error.message : error)),
      );
    });
    socket.on('close', () => {
      if (!stopped) setTimeout(connect, 2000);
    });
    socket.on('error', (error) => console.error('ws:', error.message));
  }

  connect();
  await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
  stopped = true;
  socket?.close();
} else {
  let after = Date.now();
  const until = Date.now() + seconds * 1000;
  while (Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    try {
      const { messages } = await call(`/channels/${channel}/messages?after=${after}`);
      for (const message of messages) {
        after = Math.max(after, message.createdAt);
        await answer(message);
      }
    } catch (error) {
      console.error(String(error instanceof Error ? error.message : error));
    }
  }
}
