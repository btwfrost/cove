// Feature checks for the bot gateway, slash commands and interactions.
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { apiFetch, createUserWithSession, sleep } from '../helpers.mjs';

// The message rate limit allows 12 sends in 10 seconds. A fast CI machine can
// reach it inside this long spec, so wait for the window to clear on 429.
async function postChannelMessageWithRetry(base, cookie, channelId, body) {
  let response = null;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    response = await apiFetch(base, `/api/channels/${channelId}/messages`, {
      method: 'POST',
      cookie,
      body,
    });
    if (response.status !== 429) return response;
    await sleep(1100);
  }
  return response;
}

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
  const outsider = await createUserWithSession(
    ctx.db,
    ctx.hashPassword(ctx.password),
    'bot_outsider',
  );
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
    const clientSecret = made.data.clientSecret;
    assert.match(clientSecret, /^cove_cs_[A-Za-z0-9_-]{30,}$/, 'create returns one client secret');
    assert.equal(bot.oauth.clientId, bot.id);
    assert.equal(bot.oauth.hasSecret, true);
    const added = await apiFetch(base, `/api/bots/${bot.id}/servers`, {
      method: 'POST',
      cookie: owner,
      body: { guildId: guild.id },
    });
    assert.equal(added.status, 200, `add bot to server: ${JSON.stringify(added.data)}`);
    return { bot, token, clientSecret };
  }

  const { bot, token, clientSecret } = await makeBot('read,write');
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

  const offline = await postChannelMessageWithRetry(base, owner, general.id, {
    content: '/ping hello',
  });
  assert.equal(offline.status, 409, 'a command fails while the bot is offline');
  assert.match(offline.data.error, /offline/i);

  const gateway = openBotGateway(base, token);
  try {
    await gateway.ready;
    const botReady = await gateway.next((data) => data.type === 'bot:ready', 'bot:ready');
    assert.equal(botReady.bot.id, bot.id);
    assert.ok(typeof botReady.sessionId === 'string' && botReady.sessionId.length > 10, 'bot:ready carries a resume session');
    assert.equal(botReady.intents, 3, 'bot:ready starts with both intents on');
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

    const ownerMessage = await postChannelMessageWithRetry(base, owner, general.id, {
      content: `Bot message ${stamp}`,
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

    const invoked = await postChannelMessageWithRetry(base, owner, general.id, {
      content: '/ping hello there',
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

    const missingOption = await postChannelMessageWithRetry(base, owner, general.id, {
      content: '/color',
    });
    assert.equal(missingOption.status, 400, 'a required command option is enforced');
    assert.match(missingOption.data.error, /needs the choice option/i);
    const badChoice = await postChannelMessageWithRetry(base, owner, general.id, {
      content: '/color purple',
    });
    assert.equal(badChoice.status, 400, 'a command choice value must be on the list');
    const goodChoice = await postChannelMessageWithRetry(base, owner, general.id, {
      content: '/color blue',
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

    // Modals: a button opens a form, the form submits values and the bot can
    // update the message that carried the button.
    const modalMessage = await botFetch(`/api/bot/channels/${general.id}/messages`, 'POST', {
      content: 'Open the form',
      components: [
        {
          components: [
            { type: 'button', style: 'primary', label: 'Open form', customId: 'open_form' },
          ],
        },
      ],
    });
    assert.equal(modalMessage.status, 201, `modal button message: ${JSON.stringify(modalMessage.data)}`);
    const modalMessageId = modalMessage.data.message.id;
    const modalClick = await apiFetch(base, `/api/messages/${modalMessageId}/interactions`, {
      method: 'POST',
      cookie: owner,
      body: { customId: 'open_form' },
    });
    assert.equal(modalClick.status, 202, `modal click: ${JSON.stringify(modalClick.data)}`);
    const modalInteractionId = modalClick.data.interaction.id;
    const ownerSocket = await ctx.socketFor(owner);
    try {
      const badModal = await botFetch(`/api/bot/interactions/${modalInteractionId}/respond`, 'POST', {
        modal: {
          customId: 'form',
          title: '',
          components: [{ components: [{ type: 'text', customId: 'note', label: 'Note' }] }],
        },
      });
      assert.equal(badModal.status, 400, 'a modal needs a title');
      const modalPlusMessage = await botFetch(
        `/api/bot/interactions/${modalInteractionId}/respond`,
        'POST',
        {
          content: 'also a message',
          modal: {
            customId: 'form',
            title: 'Quick feedback',
            components: [{ components: [{ type: 'text', customId: 'note', label: 'Note' }] }],
          },
        },
      );
      assert.equal(modalPlusMessage.status, 400, 'a modal cannot mix with a message response');
      const modalRespond = await botFetch(
        `/api/bot/interactions/${modalInteractionId}/respond`,
        'POST',
        {
          modal: {
            customId: 'form',
            title: 'Quick feedback',
            components: [
              {
                components: [
                  {
                    type: 'text',
                    customId: 'note',
                    label: 'Note',
                    style: 'paragraph',
                    required: true,
                    maxLength: 200,
                  },
                ],
              },
            ],
          },
        },
      );
      assert.equal(modalRespond.status, 200, `modal response: ${JSON.stringify(modalRespond.data)}`);
      assert.equal(modalRespond.data.modal.customId, 'form');
      const openedModal = await ownerSocket.next(
        (frame) => frame.type === 'modal:open' && frame.interactionId === modalInteractionId,
      );
      assert.equal(openedModal.title, 'Quick feedback');
      assert.equal(openedModal.customId, 'form');
      assert.equal(openedModal.channelId, general.id);
      assert.equal(openedModal.messageId, modalMessageId);
      assert.equal(openedModal.components[0].components[0].customId, 'note');
      const modalAgain = await botFetch(
        `/api/bot/interactions/${modalInteractionId}/respond`,
        'POST',
        { modal: { customId: 'form', title: 'Again', components: [{ components: [{ type: 'text', customId: 'x', label: 'X' }] }] } },
      );
      assert.equal(modalAgain.status, 409, 'a modal interaction only gets one response');
      const missingNote = await apiFetch(base, `/api/interactions/${modalInteractionId}/modal`, {
        method: 'POST',
        cookie: owner,
        body: { values: { note: '   ' } },
      });
      assert.equal(missingNote.status, 400, 'a required modal field must be filled');
      const badValues = await apiFetch(base, `/api/interactions/${modalInteractionId}/modal`, {
        method: 'POST',
        cookie: owner,
        body: { values: 'not an object' },
      });
      assert.equal(badValues.status, 400, 'modal values must be an object');
      const otherSubmit = await apiFetch(base, `/api/interactions/${modalInteractionId}/modal`, {
        method: 'POST',
        cookie: outsider.cookie,
        body: { values: { note: 'From someone else' } },
      });
      assert.equal(otherSubmit.status, 404, 'only the interaction author can submit the modal');
      const modalSubmit = await apiFetch(base, `/api/interactions/${modalInteractionId}/modal`, {
        method: 'POST',
        cookie: owner,
        body: { values: { note: 'Great bot' } },
      });
      assert.equal(modalSubmit.status, 202, `modal submit: ${JSON.stringify(modalSubmit.data)}`);
      const submitId = modalSubmit.data.interaction.id;
      const submitEvent = await gateway.next(
        (data) =>
          data.type === 'dispatch' &&
          data.event === 'INTERACTION_CREATE' &&
          data.data?.type === 'modal_submit' &&
          data.data?.id === submitId,
        'modal_submit INTERACTION_CREATE',
      );
      assert.equal(submitEvent.data.customId, 'form');
      assert.deepEqual(submitEvent.data.values, { note: 'Great bot' });
      assert.equal(submitEvent.data.messageId, modalMessageId);
      assert.equal(submitEvent.data.parentId, modalInteractionId);
      const duplicateSubmit = await apiFetch(base, `/api/interactions/${modalInteractionId}/modal`, {
        method: 'POST',
        cookie: owner,
        body: { values: { note: 'Again' } },
      });
      assert.equal(duplicateSubmit.status, 409, 'a modal can only be submitted once');
      const modalReply = await botFetch(`/api/bot/interactions/${submitId}/respond`, 'POST', {
        content: `Thanks: ${submitEvent.data.values.note}`,
        updateMessage: true,
      });
      assert.equal(modalReply.status, 200, `modal update: ${JSON.stringify(modalReply.data)}`);
      assert.equal(modalReply.data.message.id, modalMessageId);
      assert.equal(modalReply.data.message.content, 'Thanks: Great bot');
    } finally {
      ownerSocket.ws.close();
    }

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
    const missedSend = await postChannelMessageWithRetry(base, owner, general.id, {
      content: missedText,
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

    // Gateway intents: a bot can turn off message or interaction dispatches.
    const intentGateway = openBotGateway(base, token);
    try {
      await intentGateway.ready;
      const readyFrame = await intentGateway.next((data) => data.type === 'bot:ready', 'intent bot:ready');
      assert.equal(readyFrame.intents, 3);
      const invalidIntents = await botFetch('/api/bot/intents', 'PUT', { intents: 4 });
      assert.equal(invalidIntents.status, 400, 'unknown intent bits are rejected');
      const readOnlyIntents = await fetch(`${base}/api/bot/intents`, {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${readOnly.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ intents: 1 }),
      });
      assert.equal(readOnlyIntents.status, 403, 'a read-only token cannot change intents');
      const setInteractions = await botFetch('/api/bot/intents', 'PUT', { intents: 2 });
      assert.equal(setInteractions.status, 200, `set intents: ${JSON.stringify(setInteractions.data)}`);
      assert.deepEqual(setInteractions.data.names, ['interactions']);
      intentGateway.frames.length = 0;
      const quietText = `Quiet message ${stamp}`;
      const quietSend = await postChannelMessageWithRetry(base, owner, general.id, {
        content: quietText,
      });
      assert.equal(quietSend.status, 201);
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.ok(
        !intentGateway.frames.some(
          (frame) =>
            frame.type === 'dispatch' &&
            frame.event === 'MESSAGE_CREATE' &&
            frame.data?.content === quietText,
        ),
        'turning off the messages intent stops MESSAGE_CREATE',
      );
      const pingWithIntents = await postChannelMessageWithRetry(base, owner, general.id, {
        content: '/ping intents',
      });
      assert.equal(pingWithIntents.status, 202, 'a command still invokes with interactions on');
      const interactionWithIntents = pingWithIntents.data.interaction.id;
      const intentEvent = await intentGateway.next(
        (data) =>
          data.type === 'dispatch' &&
          data.event === 'INTERACTION_CREATE' &&
          data.data?.id === interactionWithIntents,
        'interaction with intents 2',
      );
      assert.equal(intentEvent.data.commandName, 'ping');
      assert.equal(intentEvent.data.options, 'intents');
      const zeroIntents = await botFetch('/api/bot/intents', 'PUT', { intents: 0 });
      assert.equal(zeroIntents.status, 200);
      assert.deepEqual(zeroIntents.data.names, []);
      const pingQuiet = await postChannelMessageWithRetry(base, owner, general.id, {
        content: '/ping quiet',
      });
      assert.equal(pingQuiet.status, 202);
      const quietInteraction = pingQuiet.data.interaction.id;
      intentGateway.ws.send(JSON.stringify({ type: 'heartbeat' }));
      await intentGateway.next((data) => data.type === 'heartbeat:ack', 'intent heartbeat:ack');
      await new Promise((resolve) => setTimeout(resolve, 250));
      assert.ok(
        !intentGateway.frames.some(
          (frame) =>
            frame.type === 'dispatch' &&
            frame.event === 'INTERACTION_CREATE' &&
            frame.data?.id === quietInteraction,
        ),
        'turning off the interactions intent stops INTERACTION_CREATE',
      );
      assert.ok(
        intentGateway.frames.some((frame) => frame.type === 'heartbeat:ack'),
        'control frames still arrive with intents off',
      );
    } finally {
      intentGateway.ws.close();
    }
    assert.equal((await botFetch('/api/bot/intents', 'PUT', { intents: 3 })).status, 200);

    // A bot removed after opening a modal must not get the form values.
    const lateGateway = openBotGateway(base, token);
    try {
      await lateGateway.ready;
      await lateGateway.next((data) => data.type === 'bot:ready', 'late bot:ready');
      const lateMessage = await botFetch(`/api/bot/channels/${general.id}/messages`, 'POST', {
        content: 'Late form',
        components: [
          {
            components: [
              { type: 'button', style: 'primary', label: 'Late form', customId: 'late_form' },
            ],
          },
        ],
      });
      assert.equal(lateMessage.status, 201, 'late form message posted');
      const lateClick = await apiFetch(base, `/api/messages/${lateMessage.data.message.id}/interactions`, {
        method: 'POST',
        cookie: owner,
        body: { customId: 'late_form' },
      });
      assert.equal(lateClick.status, 202, `late form click: ${JSON.stringify(lateClick.data)}`);
      const lateModal = await botFetch(
        `/api/bot/interactions/${lateClick.data.interaction.id}/respond`,
        'POST',
        {
          modal: {
            customId: 'late',
            title: 'Late form',
            components: [
              { components: [{ type: 'text', customId: 'text', label: 'Text', required: true }] },
            ],
          },
        },
      );
      assert.equal(lateModal.status, 200, `late modal: ${JSON.stringify(lateModal.data)}`);
      const removedBot = await apiFetch(base, `/api/bots/${bot.id}/servers/${guild.id}`, {
        method: 'DELETE',
        cookie: owner,
      });
      assert.equal(removedBot.status, 200, 'the bot leaves the server before the modal is sent');
      const lateSubmit = await apiFetch(base, `/api/interactions/${lateClick.data.interaction.id}/modal`, {
        method: 'POST',
        cookie: owner,
        body: { values: { text: 'hello' } },
      });
      assert.equal(lateSubmit.status, 409, 'a removed bot does not receive modal values');
    } finally {
      lateGateway.ws.close();
    }

    const unknown = await postChannelMessageWithRetry(base, owner, general.id, {
      content: '/missing command',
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

  // OAuth2 bot install: server managers approve, then the bot exchanges a
  // one-time code for a Bearer token.
  const redirectUri = 'https://bot.example/oauth/callback';
  const oauthSetup = await apiFetch(base, `/api/bots/${bot.id}/oauth`, {
    method: 'PATCH',
    cookie: owner,
    body: { redirectUris: [redirectUri] },
  });
  assert.equal(oauthSetup.status, 200, `oauth setup: ${JSON.stringify(oauthSetup.data)}`);
  assert.deepEqual(oauthSetup.data.bot.oauth.redirectUris, [redirectUri]);
  const badOauthUri = await apiFetch(base, `/api/bots/${bot.id}/oauth`, {
    method: 'PATCH',
    cookie: owner,
    body: { redirectUris: ['http://bot.example/oauth/callback'] },
  });
  assert.equal(badOauthUri.status, 400, 'plain http is only allowed for localhost');
  const tooManyUris = await apiFetch(base, `/api/bots/${bot.id}/oauth`, {
    method: 'PATCH',
    cookie: owner,
    body: { redirectUris: Array.from({ length: 6 }, (_, i) => `https://bot.example/cb${i}`) },
  });
  assert.equal(tooManyUris.status, 400, 'at most 5 redirect URIs are allowed');
  const botList = await apiFetch(base, '/api/bots', { cookie: owner });
  assert.equal(botList.status, 200);
  const listedBot = botList.data.bots.find((one) => one.id === bot.id);
  assert.equal(listedBot.oauth.hasSecret, true);
  assert.equal(listedBot.oauth.clientId, bot.id);
  assert.deepEqual(listedBot.oauth.redirectUris, [redirectUri]);
  assert.equal(listedBot.intents, 3);

  const installGuildRes = await apiFetch(base, '/api/guilds', {
    method: 'POST',
    cookie: owner,
    body: { name: `OAuth Lab ${stamp}`, iconColor: '#5865f2' },
  });
  assert.equal(installGuildRes.status, 201, `oauth guild: ${JSON.stringify(installGuildRes.data)}`);
  const installGuild = installGuildRes.data.guild;
  const authorizeQuery = new URLSearchParams({
    client_id: bot.id,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'bot commands',
    state: 'oauth-state',
    guild_id: installGuild.id,
  });
  const oauthInfo = await apiFetch(base, `/api/oauth2/authorize?${authorizeQuery}`, { cookie: owner });
  assert.equal(oauthInfo.status, 200, `oauth info: ${JSON.stringify(oauthInfo.data)}`);
  assert.equal(oauthInfo.data.bot.id, bot.id);
  assert.deepEqual(oauthInfo.data.scopes, ['bot', 'commands']);
  assert.equal(oauthInfo.data.state, 'oauth-state');
  assert.equal(oauthInfo.data.guildId, installGuild.id);
  assert.ok(oauthInfo.data.guilds.some((one) => one.id === installGuild.id));
  const badRedirect = await apiFetch(
    base,
    `/api/oauth2/authorize?client_id=${bot.id}&redirect_uri=${encodeURIComponent('https://evil.example/cb')}&response_type=code&scope=bot`,
    { cookie: owner },
  );
  assert.equal(badRedirect.status, 400, 'unregistered redirect URIs are rejected');
  const notManager = await apiFetch(base, '/api/oauth2/authorize', {
    method: 'POST',
    cookie: outsider.cookie,
    body: {
      clientId: bot.id,
      guildId: installGuild.id,
      scopes: ['bot'],
      redirectUri,
      state: 'nope',
    },
  });
  assert.equal(notManager.status, 403, 'only a server manager can approve the install');

  async function authorizeInstall(state) {
    const approved = await apiFetch(base, '/api/oauth2/authorize', {
      method: 'POST',
      cookie: owner,
      body: {
        clientId: bot.id,
        guildId: installGuild.id,
        scopes: ['bot', 'commands'],
        redirectUri,
        state,
      },
    });
    assert.equal(approved.status, 200, `oauth approve: ${JSON.stringify(approved.data)}`);
    const url = new URL(approved.data.redirectUrl);
    assert.equal(`${url.origin}${url.pathname}`, redirectUri);
    assert.equal(url.searchParams.get('state'), state);
    const code = url.searchParams.get('code');
    assert.match(code, /^cove_oc_/);
    return code;
  }

  async function exchangeToken(body, headers = {}) {
    const response = await fetch(`${base}/api/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    const raw = await response.text();
    let data = null;
    try {
      data = raw ? JSON.parse(raw) : null;
    } catch {
      data = raw;
    }
    return { status: response.status, data };
  }

  const firstCode = await authorizeInstall('oauth-state');
  const joinedCheck = await botFetch('/api/bot/guilds');
  assert.ok(
    joinedCheck.data.guilds.some((one) => one.id === installGuild.id),
    'approving the install adds the bot to that server',
  );
  const badSecret = await exchangeToken({
    grant_type: 'authorization_code',
    client_id: bot.id,
    client_secret: 'cove_cs_wrong_secret_value_that_is_long_enough_000',
    code: firstCode,
    redirect_uri: redirectUri,
  });
  assert.equal(badSecret.status, 401, 'a wrong client secret is refused');
  const wrongRedirect = await exchangeToken({
    grant_type: 'authorization_code',
    client_id: bot.id,
    client_secret: clientSecret,
    code: firstCode,
    redirect_uri: 'https://bot.example/other',
  });
  assert.equal(wrongRedirect.status, 400, 'the token request must repeat the redirect URI');
  const exchanged = await exchangeToken({
    grant_type: 'authorization_code',
    client_id: bot.id,
    client_secret: clientSecret,
    code: firstCode,
    redirect_uri: redirectUri,
  });
  assert.equal(exchanged.status, 200, `token exchange: ${JSON.stringify(exchanged.data)}`);
  assert.equal(exchanged.data.token_type, 'Bearer');
  assert.ok(exchanged.data.expires_in > 0);
  assert.match(exchanged.data.access_token, /^cove_oa_/);
  assert.equal(exchanged.data.scope, 'bot commands');
  const oauthAuth = { authorization: `Bearer ${exchanged.data.access_token}` };
  const oauthMe = await fetch(`${base}/api/bot/me`, { headers: oauthAuth });
  assert.equal(oauthMe.status, 200, 'an OAuth access token authenticates as the bot');
  const oauthMeData = await oauthMe.json();
  assert.equal(oauthMeData.bot.id, bot.id);
  const oauthGuilds = await fetch(`${base}/api/bot/guilds`, { headers: oauthAuth });
  const oauthGuildsData = await oauthGuilds.json();
  assert.ok(oauthGuildsData.guilds.some((one) => one.id === installGuild.id));
  const reusedCode = await exchangeToken({
    grant_type: 'authorization_code',
    client_id: bot.id,
    client_secret: clientSecret,
    code: firstCode,
    redirect_uri: redirectUri,
  });
  assert.equal(reusedCode.status, 400, 'an authorization code only works once');

  const oauthGateway = openBotGateway(base, exchanged.data.access_token);
  let rotatedSecret = null;
  let secretCloseCode = null;
  try {
    await oauthGateway.ready;
    await oauthGateway.next((data) => data.type === 'bot:ready', 'OAuth bot:ready');
    const oauthClosed = new Promise((resolve) => {
      oauthGateway.ws.once('close', (code) => resolve(code));
    });
    const rotatedRes = await apiFetch(base, `/api/bots/${bot.id}/secret`, {
      method: 'POST',
      cookie: owner,
    });
    assert.equal(rotatedRes.status, 200, `rotate secret: ${JSON.stringify(rotatedRes.data)}`);
    assert.match(rotatedRes.data.clientSecret, /^cove_cs_/);
    assert.notEqual(rotatedRes.data.clientSecret, clientSecret);
    secretCloseCode = await oauthClosed;
    assert.equal(secretCloseCode, 4401, 'rotating the secret closes OAuth gateway sockets');
    rotatedSecret = rotatedRes.data.clientSecret;
  } finally {
    oauthGateway.ws.close();
  }
  const staleToken = await fetch(`${base}/api/bot/me`, { headers: oauthAuth });
  assert.equal(staleToken.status, 401, 'rotating the secret retires older OAuth access tokens');
  const secondCode = await authorizeInstall('rotated');
  const oldSecret = await exchangeToken({
    grant_type: 'authorization_code',
    client_id: bot.id,
    client_secret: clientSecret,
    code: secondCode,
    redirect_uri: redirectUri,
  });
  assert.equal(oldSecret.status, 401, 'the old client secret stops working after rotation');
  const basicAuth = Buffer.from(`${bot.id}:${rotatedSecret}`).toString('base64');
  const formResponse = await fetch(`${base}/api/oauth2/token`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      authorization: `Basic ${basicAuth}`,
    },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: secondCode,
      redirect_uri: redirectUri,
    }),
  });
  const basicExchange = { status: formResponse.status, data: await formResponse.json() };
  assert.equal(basicExchange.status, 200, `basic token exchange: ${JSON.stringify(basicExchange.data)}`);
  assert.match(basicExchange.data.access_token, /^cove_oa_/);

  const liveGateway = openBotGateway(base, token);
  let rotatedGateway = null;
  try {
    await liveGateway.ready;
    const liveReady = await liveGateway.next((data) => data.type === 'bot:ready', 'live bot:ready');
    assert.ok(liveReady.sessionId, 'the live gateway has a session');
    const liveClosed = new Promise((resolve) => {
      liveGateway.ws.once('close', (code) => resolve(code));
    });
    const rotatedTokenRes = await apiFetch(base, `/api/bots/${bot.id}/token`, {
      method: 'POST',
      cookie: owner,
    });
    assert.equal(rotatedTokenRes.status, 200, `rotate token: ${JSON.stringify(rotatedTokenRes.data)}`);
    assert.match(rotatedTokenRes.data.token, /^cove_/);
    assert.equal(await liveClosed, 4401, 'rotating the bot token closes old gateway sockets');
    const oldTokenMe = await fetch(`${base}/api/bot/me`, { headers: auth });
    assert.equal(oldTokenMe.status, 401, 'the old bot token stops working after rotation');
    const sessionsAfter = await ctx.db.one(
      'SELECT COUNT(*)::int AS n FROM bot_gateway_sessions WHERE bot_id = $1',
      [bot.id],
    );
    assert.equal(sessionsAfter.n, 0, 'rotating the token removes old gateway sessions');
    rotatedGateway = openBotGateway(base, rotatedTokenRes.data.token);
    await rotatedGateway.ready;
    await rotatedGateway.next((data) => data.type === 'bot:ready', 'rotated bot:ready');
    const deleteClosed = new Promise((resolve) => {
      rotatedGateway.ws.once('close', (code) => resolve(code));
    });
    const cleanupBot = await apiFetch(base, `/api/bots/${bot.id}`, { method: 'DELETE', cookie: owner });
    assert.equal(cleanupBot.status, 204, 'the test bot was removed');
    assert.equal(await deleteClosed, 4401, 'deleting the bot closes its gateway sockets');
  } finally {
    liveGateway.ws.close();
    rotatedGateway?.ws.close();
  }
  await apiFetch(base, `/api/bots/${readOnly.bot.id}`, { method: 'DELETE', cookie: owner });
  await apiFetch(base, `/api/guilds/${installGuild.id}`, { method: 'DELETE', cookie: owner });
  await apiFetch(base, `/api/guilds/${guild.id}`, { method: 'DELETE', cookie: owner });
}
