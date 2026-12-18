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
    assert.ok(typeof botReady.sessionId === 'string' && botReady.sessionId.length > 10, 'bot:ready carries a resume session');
    assert.ok(botReady.guilds.includes(guild.id), 'bot:ready lists the server the bot is in');
    const sessionBefore = await ctx.db.one(
      'SELECT expires_at FROM bot_gateway_sessions WHERE bot_id = $1 ORDER BY created_at DESC LIMIT 1',
      [bot.id],
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    gateway.ws.send(JSON.stringify({ type: 'heartbeat' }));
    const ack = await gateway.next((data) => data.type === 'heartbeat:ack', 'heartbeat:ack');
    assert.ok(Number.isFinite(ack.now), 'the gateway answers a heartbeat');
    const sessionAfter = await ctx.db.one(
      'SELECT expires_at FROM bot_gateway_sessions WHERE bot_id = $1 ORDER BY created_at DESC LIMIT 1',
      [bot.id],
    );
    assert.ok(
      Number(sessionAfter.expires_at) > Number(sessionBefore.expires_at),
      'a heartbeat keeps the resume session alive',
    );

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
    assert.ok(Number.isInteger(createdEvent.seq), 'gateway dispatches carry a sequence number');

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

    // Command options, static choices and live autocomplete.
    const badChoiceAndAuto = await botFetch('/api/bot/commands', 'PUT', {
      commands: [
        {
          name: 'color',
          description: 'Pick a colour',
          options: [
            {
              name: 'choice',
              description: 'Colour',
              type: 'string',
              choices: [{ name: 'Red', value: 'red' }],
              autocomplete: true,
            },
          ],
        },
      ],
    });
    assert.equal(badChoiceAndAuto.status, 400, 'choices and autocomplete cannot be used together');
    const badIntegerChoice = await botFetch('/api/bot/commands', 'PUT', {
      commands: [
        {
          name: 'size',
          description: 'Pick a size',
          options: [
            {
              name: 'amount',
              description: 'Amount',
              type: 'integer',
              choices: [{ name: 'Small', value: 'small' }],
            },
          ],
        },
      ],
    });
    assert.equal(badIntegerChoice.status, 400, 'integer choices must use whole numbers');
    const optionPut = await botFetch('/api/bot/commands', 'PUT', {
      commands: [
        { name: 'ping', description: 'Replies with pong' },
        { name: 'roll', description: 'Rolls a dice' },
        {
          name: 'color',
          description: 'Pick a colour',
          options: [
            {
              name: 'choice',
              description: 'Colour',
              type: 'string',
              required: true,
              choices: [
                { name: 'Red', value: 'red' },
                { name: 'Blue', value: 'blue' },
              ],
            },
            {
              name: 'item',
              description: 'Item',
              type: 'string',
              autocomplete: true,
            },
          ],
        },
      ],
    });
    assert.equal(optionPut.status, 200, `register command options: ${JSON.stringify(optionPut.data)}`);
    const listedOptions = await botFetch('/api/bot/commands');
    const color = listedOptions.data.commands.find((command) => command.name === 'color');
    assert.equal(color.options.length, 2);
    assert.equal(color.options[0].choices[1].value, 'blue');
    assert.equal(color.options[1].autocomplete, true);
    const channelColor = await apiFetch(base, `/api/channels/${general.id}/commands`, { cookie: owner });
    const shownColor = channelColor.data.commands.find((command) => command.name === 'color');
    assert.equal(shownColor.options[0].name, 'choice', 'channel commands expose option definitions');

    const staticChoices = await apiFetch(
      base,
      `/api/channels/${general.id}/commands/color/autocomplete`,
      { method: 'POST', cookie: owner, body: { option: 'choice', query: 'BL' } },
    );
    assert.equal(staticChoices.status, 200, `static autocomplete: ${JSON.stringify(staticChoices.data)}`);
    assert.deepEqual(staticChoices.data.choices, [{ name: 'Blue', value: 'blue' }]);

    const liveChoices = apiFetch(
      base,
      `/api/channels/${general.id}/commands/color/autocomplete`,
      { method: 'POST', cookie: owner, body: { option: 'item', query: 're' } },
    );
    const autoEvent = await gateway.next(
      (data) =>
        data.type === 'dispatch' &&
        data.event === 'INTERACTION_AUTOCOMPLETE' &&
        data.data?.commandName === 'color',
      'INTERACTION_AUTOCOMPLETE',
    );
    assert.equal(autoEvent.data.optionName, 'item');
    assert.equal(autoEvent.data.query, 're');
    assert.equal(autoEvent.data.user.id, ownerId);
    const autoReply = await botFetch(
      `/api/bot/interactions/${autoEvent.data.id}/autocomplete`,
      'POST',
      { choices: [{ name: 'Red apple', value: 'red-apple' }] },
    );
    assert.equal(autoReply.status, 200, `autocomplete response: ${JSON.stringify(autoReply.data)}`);
    const liveAnswer = await liveChoices;
    assert.equal(liveAnswer.status, 200);
    assert.deepEqual(liveAnswer.data.choices, [{ name: 'Red apple', value: 'red-apple' }]);
    const autoAgain = await botFetch(
      `/api/bot/interactions/${autoEvent.data.id}/autocomplete`,
      'POST',
      { choices: [] },
    );
    assert.equal(autoAgain.status, 409, 'an autocomplete interaction only gets one answer');

    const missingOption = await apiFetch(base, `/api/channels/${general.id}/messages`, {
      method: 'POST',
      cookie: owner,
      body: { content: '/color' },
    });
    assert.equal(missingOption.status, 400, 'a required command option is enforced');
    assert.match(missingOption.data.error, /needs the choice option/i);
    const badChoice = await apiFetch(base, `/api/channels/${general.id}/messages`, {
      method: 'POST',
      cookie: owner,
      body: { content: '/color purple' },
    });
    assert.equal(badChoice.status, 400, 'a command choice value must be on the list');
    const goodChoice = await apiFetch(base, `/api/channels/${general.id}/messages`, {
      method: 'POST',
      cookie: owner,
      body: { content: '/color blue' },
    });
    assert.equal(goodChoice.status, 202, `a valid choice is accepted: ${JSON.stringify(goodChoice.data)}`);
    const choiceEvent = await gateway.next(
      (data) =>
        data.type === 'dispatch' &&
        data.event === 'INTERACTION_CREATE' &&
        data.data?.id === goodChoice.data.interaction.id,
      'choice INTERACTION_CREATE',
    );
    assert.equal(choiceEvent.data.options, 'blue');
    const choiceReply = await botFetch(
      `/api/bot/interactions/${goodChoice.data.interaction.id}/respond`,
      'POST',
      { content: 'Blue it is' },
    );
    assert.equal(choiceReply.status, 201);

    // Message components: buttons and selects on a bot message.
    const badDuplicate = await botFetch(`/api/bot/channels/${general.id}/messages`, 'POST', {
      content: 'Bad buttons',
      components: [
        {
          components: [
            { type: 'button', style: 'primary', label: 'One', customId: 'same' },
            { type: 'button', style: 'primary', label: 'Two', customId: 'same' },
          ],
        },
      ],
    });
    assert.equal(badDuplicate.status, 400, 'component customIds must be unique');
    const badLink = await botFetch(`/api/bot/channels/${general.id}/messages`, 'POST', {
      content: 'Bad link',
      components: [
        { components: [{ type: 'button', style: 'link', label: 'Bad', url: 'javascript:alert(1)' }] },
      ],
    });
    assert.equal(badLink.status, 400, 'link buttons only allow http or https');
    const badMixed = await botFetch(`/api/bot/channels/${general.id}/messages`, 'POST', {
      content: 'Bad row',
      components: [
        {
          components: [
            { type: 'select', customId: 'pick', options: [{ label: 'A', value: 'a' }] },
            { type: 'button', style: 'primary', label: 'Mixed', customId: 'mixed' },
          ],
        },
      ],
    });
    assert.equal(badMixed.status, 400, 'a select menu must sit alone in its row');

    const componentMessage = await botFetch(`/api/bot/channels/${general.id}/messages`, 'POST', {
      content: 'Choose a colour',
      components: [
        {
          components: [
            { type: 'button', style: 'success', label: 'Approve', customId: 'approve' },
            { type: 'button', style: 'link', label: 'Docs', url: 'https://example.com/docs' },
            { type: 'button', style: 'secondary', label: 'Off', customId: 'off', disabled: true },
          ],
        },
        {
          components: [
            {
              type: 'select',
              customId: 'pick',
              placeholder: 'Pick a colour',
              options: [
                { label: 'Red', value: 'red' },
                { label: 'Blue', value: 'blue' },
              ],
            },
          ],
        },
      ],
    });
    assert.equal(componentMessage.status, 201, `component message: ${JSON.stringify(componentMessage.data)}`);
    const componentMessageId = componentMessage.data.message.id;
    assert.equal(componentMessage.data.message.components.length, 2);
    assert.equal(componentMessage.data.message.components[1].components[0].customId, 'pick');
    const componentPage = await apiFetch(base, `/api/channels/${general.id}/messages`, { cookie: owner });
    const shownComponent = componentPage.data.messages.find((message) => message.id === componentMessageId);
    assert.equal(shownComponent.components[0].components[0].label, 'Approve', 'history carries components');
    const botWithComponents = await botFetch(`/api/bot/channels/${general.id}/messages`);
    assert.equal(
      botWithComponents.data.messages.find((message) => message.id === componentMessageId)?.components?.length,
      2,
      'bot history carries components',
    );

    const disabledClick = await apiFetch(base, `/api/messages/${componentMessageId}/interactions`, {
      method: 'POST',
      cookie: owner,
      body: { customId: 'off' },
    });
    assert.equal(disabledClick.status, 400, 'a disabled button cannot be used');
    const badPick = await apiFetch(base, `/api/messages/${componentMessageId}/interactions`, {
      method: 'POST',
      cookie: owner,
      body: { customId: 'pick', values: ['green'] },
    });
    assert.equal(badPick.status, 400, 'select values must be options on the menu');
    const unknownClick = await apiFetch(base, `/api/messages/${componentMessageId}/interactions`, {
      method: 'POST',
      cookie: owner,
      body: { customId: 'missing' },
    });
    assert.equal(unknownClick.status, 400, 'unknown component customIds are rejected');

    const buttonClick = await apiFetch(base, `/api/messages/${componentMessageId}/interactions`, {
      method: 'POST',
      cookie: owner,
      body: { customId: 'approve' },
    });
    assert.equal(buttonClick.status, 202, `button click: ${JSON.stringify(buttonClick.data)}`);
    const buttonEvent = await gateway.next(
      (data) =>
        data.type === 'dispatch' &&
        data.event === 'INTERACTION_CREATE' &&
        data.data?.id === buttonClick.data.interaction.id,
      'component INTERACTION_CREATE',
    );
    assert.equal(buttonEvent.data.type, 'component');
    assert.equal(buttonEvent.data.customId, 'approve');
    assert.equal(buttonEvent.data.messageId, componentMessageId);
    assert.deepEqual(buttonEvent.data.values, []);
    const edited = await botFetch(
      `/api/bot/interactions/${buttonClick.data.interaction.id}/respond`,
      'POST',
      {
        content: 'Approved by the bot',
        updateMessage: true,
        components: [
          {
            components: [
              {
                type: 'select',
                customId: 'pick',
                placeholder: 'Pick a colour',
                options: [
                  { label: 'Red', value: 'red' },
                  { label: 'Blue', value: 'blue' },
                ],
              },
            ],
          },
        ],
      },
    );
    assert.equal(edited.status, 200, `component update: ${JSON.stringify(edited.data)}`);
    assert.equal(edited.data.message.content, 'Approved by the bot');
    assert.equal(edited.data.message.components.length, 1);
    assert.equal(edited.data.message.components[0].components[0].customId, 'pick');
    assert.ok(Number.isFinite(edited.data.message.editedAt));
    const afterEdit = await apiFetch(base, `/api/channels/${general.id}/messages`, { cookie: owner });
    assert.equal(
      afterEdit.data.messages.find((message) => message.id === componentMessageId)?.content,
      'Approved by the bot',
      'the original bot message is edited in place',
    );

    const pickClick = await apiFetch(base, `/api/messages/${componentMessageId}/interactions`, {
      method: 'POST',
      cookie: owner,
      body: { customId: 'pick', values: ['blue'] },
    });
    assert.equal(pickClick.status, 202);
    const pickEvent = await gateway.next(
      (data) =>
        data.type === 'dispatch' &&
        data.event === 'INTERACTION_CREATE' &&
        data.data?.id === pickClick.data.interaction.id,
      'select INTERACTION_CREATE',
    );
    assert.deepEqual(pickEvent.data.values, ['blue']);
    const pickedReply = await botFetch(
      `/api/bot/interactions/${pickClick.data.interaction.id}/respond`,
      'POST',
      {
        content: 'Blue picked',
        components: [
          { components: [{ type: 'button', style: 'primary', label: 'Again', customId: 'again' }] },
        ],
      },
    );
    assert.equal(pickedReply.status, 201, `component reply: ${JSON.stringify(pickedReply.data)}`);
    assert.equal(pickedReply.data.message.components[0].components[0].customId, 'again');

    // Gateway resume: a new socket replays frames missed after the last seq.
    const seqBeforeClose = Math.max(
      ...gateway.frames
        .filter((frame) => frame.type === 'dispatch' && Number.isInteger(frame.seq))
        .map((frame) => frame.seq),
    );
    const oldClosed = new Promise((resolve) => gateway.ws.once('close', resolve));
    gateway.ws.close();
    await oldClosed;
    const missedText = `Missed while away ${stamp}`;
    const missedSend = await apiFetch(base, `/api/channels/${general.id}/messages`, {
      method: 'POST',
      cookie: owner,
      body: { content: missedText },
    });
    assert.equal(missedSend.status, 201);
    const resumedGateway = openBotGateway(base, token);
    try {
      await resumedGateway.ready;
      await resumedGateway.next((data) => data.type === 'bot:ready', 'second bot:ready');
      resumedGateway.ws.send(
        JSON.stringify({ type: 'resume', sessionId: botReady.sessionId, seq: seqBeforeClose }),
      );
      const replayed = await resumedGateway.next(
        (data) =>
          data.type === 'dispatch' &&
          data.event === 'MESSAGE_CREATE' &&
          data.data?.content === missedText,
        'replayed MESSAGE_CREATE',
      );
      assert.ok(replayed.seq > seqBeforeClose, 'replayed frames keep their sequence order');
      const resumedFrame = await resumedGateway.next((data) => data.type === 'resumed', 'resumed');
      assert.equal(resumedFrame.sessionId, botReady.sessionId);
      const failedClose = new Promise((resolve) => resumedGateway.ws.once('close', resolve));
      resumedGateway.ws.send(JSON.stringify({ type: 'resume', sessionId: 'not-a-session', seq: 0 }));
      const failedFrame = await resumedGateway.next(
        (data) => data.type === 'resume-failed',
        'resume-failed',
      );
      assert.match(failedFrame.reason, /session/i);
      assert.equal(await failedClose, 4009, 'an invalid resume closes with code 4009');
    } finally {
      resumedGateway.ws.close();
    }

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
