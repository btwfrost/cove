// Feature checks for the bot gateway, slash commands and interactions.
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { apiFetch } from '../helpers.mjs';

function openBotGateway(base, token) {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws`, {
    headers: { authorization: `Bearer ${token}` },
  });
  const frames = [];
  const waiters = [];
  let closed = null;
  ws.on('close', (code, reason) => {
    closed = `${code} ${String(reason)}`;
  });
  ws.on('error', () => undefined);
  ws.on('message', (raw) => {
    let data;
    try {
      data = JSON.parse(String(raw));
    } catch {
      return;
    }
    frames.push(data);
    for (const waiter of [...waiters]) {
      if (waiter.match(data)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(data);
      }
    }
  });
  function next(match, label = 'frame', ms = 5000) {
    const found = frames.find(match);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const waiter = { match, resolve };
      waiters.push(waiter);
      const timer = setTimeout(() => {
        const index = waiters.indexOf(waiter);
        if (index !== -1) waiters.splice(index, 1);
        reject(
          new Error(
            `bot gateway ${label} timed out; frames=${frames.map((f) => f.type + (f.event ? `:${f.event}` : '')).join(',')} closed=${closed}`,
          ),
        );
      }, ms);
      const done = waiter.resolve;
      waiter.resolve = (value) => {
        clearTimeout(timer);
        done(value);
      };
    });
  }
  const ready = new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  return { ws, frames, next, ready };
}

export async function runBotPlatformChecks(ctx) {
  const { base, owner, ownerId } = ctx;
  await ctx.db.run("UPDATE users SET plan = 'pro' WHERE id = $1", [ownerId]);
  const created = await apiFetch(base, '/api/guilds', {
    method: 'POST',
    cookie: owner,
    body: { name: 'Bot Lab', iconColor: '#5865f2' },
  });
  assert.equal(created.status, 201, `create bot guild: ${JSON.stringify(created.data)}`);
  const guild = created.data.guild;
  const general = guild.channels.find((channel) => channel.name === 'general');
  assert.ok(general, 'the bot server has a text channel');
  const stamp = Date.now().toString(36);
  const username = `checkbot_${stamp}`.slice(0, 24);

  async function makeBot(scopes) {
    const made = await apiFetch(base, '/api/bots', {
      method: 'POST',
      cookie: owner,
      body: { name: `Check Bot ${stamp}`, username: scopes === 'read' ? `${username}_r`.slice(0, 24) : username, scopes },
    });
    assert.equal(made.status, 201, `create bot: ${JSON.stringify(made.data)}`);
    const bot = made.data.bot;
    const token = made.data.token;
    const added = await apiFetch(base, `/api/bots/${bot.id}/servers`, {
      method: 'POST',
      cookie: owner,
      body: { guildId: guild.id },
    });
    assert.equal(added.status, 200, `add bot to server: ${JSON.stringify(added.data)}`);
    return { bot, token };
  }

  const { bot, token } = await makeBot('read,write');
  const auth = { authorization: `Bearer ${token}` };
  async function botFetch(pathname, method = 'GET', body) {
    const response = await fetch(`${base}${pathname}`, {
      method,
      headers: {
        ...auth,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return { status: response.status, data };
  }

  // A read-only bot cannot register commands or answer interactions.
  const readOnly = await makeBot('read');
  const readAuth = { authorization: `Bearer ${readOnly.token}` };
  const readPut = await fetch(`${base}/api/bot/commands`, {
    method: 'PUT',
    headers: { ...readAuth, 'content-type': 'application/json' },
    body: JSON.stringify({ commands: [{ name: 'nope', description: 'No write scope' }] }),
  });
  assert.equal(readPut.status, 403, 'a read-only bot cannot register commands');

  const badName = await botFetch('/api/bot/commands', 'PUT', {
    commands: [{ name: 'Bad Name!', description: 'Nope' }],
  });
  assert.equal(badName.status, 400, 'command names use lowercase letters, digits, dashes or underscores');
  const noDescription = await botFetch('/api/bot/commands', 'PUT', {
    commands: [{ name: 'ping', description: '  ' }],
  });
  assert.equal(noDescription.status, 400, 'a command needs a description');
  const duplicate = await botFetch('/api/bot/commands', 'PUT', {
    commands: [
      { name: 'ping', description: 'One' },
      { name: 'ping', description: 'Two' },
    ],
  });
  assert.equal(duplicate.status, 400, 'a bot cannot register the same command twice');
  const registered = await botFetch('/api/bot/commands', 'PUT', {
    commands: [
      { name: 'ping', description: 'Replies with pong' },
      { name: 'roll', description: 'Rolls a dice' },
    ],
  });
  assert.equal(registered.status, 200, `register commands: ${JSON.stringify(registered.data)}`);
  assert.equal(registered.data.commands.length, 2);
  const listed = await botFetch('/api/bot/commands');
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.data.commands.map((command) => command.name), ['ping', 'roll']);

  const channelCommands = await apiFetch(base, `/api/channels/${general.id}/commands`, {
    cookie: owner,
  });
  assert.equal(channelCommands.status, 200);
  const ping = channelCommands.data.commands.find((command) => command.name === 'ping');
  assert.ok(ping, 'people can list the commands installed in the channel');
  assert.equal(ping.botUsername, username);
  assert.equal(ping.description, 'Replies with pong');

  const offline = await apiFetch(base, `/api/channels/${general.id}/messages`, {
    method: 'POST',
    cookie: owner,
    body: { content: '/ping hello' },
  });
  assert.equal(offline.status, 409, 'a command fails while the bot is offline');
  assert.match(offline.data.error, /offline/i);

  const gateway = openBotGateway(base, token);
  try {
    await gateway.ready;
    const botReady = await gateway.next((data) => data.type === 'bot:ready', 'bot:ready');
    assert.equal(botReady.bot.id, bot.id);
    assert.ok(botReady.guilds.includes(guild.id), 'bot:ready lists the server the bot is in');
    gateway.ws.send(JSON.stringify({ type: 'heartbeat' }));
    const ack = await gateway.next((data) => data.type === 'heartbeat:ack', 'heartbeat:ack');
    assert.ok(Number.isFinite(ack.now), 'the gateway answers a heartbeat');

    const ownerMessage = await apiFetch(base, `/api/channels/${general.id}/messages`, {
      method: 'POST',
      cookie: owner,
      body: { content: `Bot message ${stamp}` },
    });
    assert.equal(ownerMessage.status, 201);
    const createdEvent = await gateway.next(
      (data) =>
        data.type === 'dispatch' &&
        data.event === 'MESSAGE_CREATE' &&
        data.data?.content === `Bot message ${stamp}`,
      'MESSAGE_CREATE',
    );
    assert.equal(createdEvent.data.channelId, general.id);
    assert.equal(createdEvent.data.author.id, ownerId);

    const invoked = await apiFetch(base, `/api/channels/${general.id}/messages`, {
      method: 'POST',
      cookie: owner,
      body: { content: '/ping hello there' },
    });
    assert.equal(invoked.status, 202, `slash command accepted: ${JSON.stringify(invoked.data)}`);
    assert.equal(invoked.data.pending, true);
    const interactionId = invoked.data.interaction.id;
    const interaction = await gateway.next(
      (data) =>
        data.type === 'dispatch' &&
        data.event === 'INTERACTION_CREATE' &&
        data.data?.id === interactionId,
      'INTERACTION_CREATE',
    );
    assert.equal(interaction.data.commandName, 'ping');
    assert.equal(interaction.data.options, 'hello there');
    assert.equal(interaction.data.channelId, general.id);
    assert.equal(interaction.data.user.id, ownerId);

    const responded = await botFetch(`/api/bot/interactions/${interactionId}/respond`, 'POST', {
      content: 'Pong from the bot',
      embeds: [{ title: 'Pong card', description: 'Answered with an embed.', color: '#5865f2' }],
    });
    assert.equal(responded.status, 201, `interaction response: ${JSON.stringify(responded.data)}`);
    assert.equal(responded.data.message.authorId, bot.id);
    assert.equal(responded.data.message.content, 'Pong from the bot');
    assert.equal(responded.data.message.embeds[0].title, 'Pong card');
    const respondedAgain = await botFetch(`/api/bot/interactions/${interactionId}/respond`, 'POST', {
      content: 'Second answer',
    });
    assert.equal(respondedAgain.status, 409, 'an interaction only gets one response');
    const history = await apiFetch(base, `/api/channels/${general.id}/messages`, { cookie: owner });
    assert.ok(
      history.data.messages.some((message) => message.content === 'Pong from the bot'),
      'the bot reply is a normal channel message',
    );
    const botHistory = await botFetch(`/api/bot/channels/${general.id}/messages`);
    assert.equal(botHistory.status, 200);
    assert.ok(
      botHistory.data.messages.some(
        (message) =>
          message.content === 'Pong from the bot' && message.embeds[0]?.title === 'Pong card',
      ),
    );

    const unknown = await apiFetch(base, `/api/channels/${general.id}/messages`, {
      method: 'POST',
      cookie: owner,
      body: { content: '/missing command' },
    });
    assert.equal(unknown.status, 201, 'an unknown slash name stays a normal message');
    assert.equal(unknown.data.message.content, '/missing command');

    const wrongBot = await botFetch('/api/bot/interactions/not-a-real-id/respond', 'POST', {
      content: 'Nope',
    });
    assert.equal(wrongBot.status, 404, 'a bot cannot answer an unknown interaction');
  } finally {
    gateway.ws.close();
  }

  const cleanupBot = await apiFetch(base, `/api/bots/${bot.id}`, { method: 'DELETE', cookie: owner });
  assert.equal(cleanupBot.status, 204, 'the test bot was removed');
  await apiFetch(base, `/api/bots/${readOnly.bot.id}`, { method: 'DELETE', cookie: owner });
  await apiFetch(base, `/api/guilds/${guild.id}`, { method: 'DELETE', cookie: owner });
}
