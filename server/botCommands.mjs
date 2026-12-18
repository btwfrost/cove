// Slash commands registered by bots, invoked by people in server channels.
import crypto from 'node:crypto';
import { all, one, run, tx } from './db.mjs';
import { broadcastChannel, isOnline, sendToUser } from './hub.mjs';
import { BUS_ON, remoteOnlineIds } from './bus.mjs';
import { BITS, channelAccess } from './perms.mjs';
import { publicUser } from './public.mjs';
import { sendBotEvent } from './botGateway.mjs';
import { sanitizeEmbeds } from './embeds.mjs';
import {
  componentsFromRow,
  findComponent,
  sanitizeComponents,
  sanitizeModal,
} from './components.mjs';

export const MAX_BOT_COMMANDS = 25;
export const MAX_COMMAND_OPTIONS = 10;
export const COMMAND_NAME = /^[a-z0-9_-]{1,32}$/;
export const INTERACTION_TTL_MS = 15 * 60_000;

function clean(value, max) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, max);
}

function parseStoredOptions(raw) {
  if (!raw) return [];
  let list = raw;
  if (typeof raw === 'string') {
    try {
      list = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  return list.filter((item) => item && typeof item.name === 'string');
}

function commandView(row) {
  return {
    name: row.name,
    description: row.description ?? '',
    options: parseStoredOptions(row.options),
    botId: row.bot_id,
    botUsername: row.username,
    botDisplayName: row.display_name ?? row.username ?? 'Bot',
  };
}

/** Validates the option list of a slash command. */
export function sanitizeCommandOptions(input) {
  if (input == null) return { options: [] };
  if (!Array.isArray(input)) return { error: 'Options must be a list.' };
  if (input.length > MAX_COMMAND_OPTIONS) {
    return { error: `A command can have up to ${MAX_COMMAND_OPTIONS} options.` };
  }
  const options = [];
  const names = new Set();
  for (const item of input) {
    const name = String(item?.name ?? '').trim().toLowerCase();
    if (!COMMAND_NAME.test(name)) {
      return { error: 'Option names use 1 to 32 lowercase letters, numbers, dashes or underscores.' };
    }
    if (names.has(name)) return { error: `The option "${name}" is listed twice.` };
    names.add(name);
    const description = clean(item?.description, 100);
    if (!description) return { error: `Give the option "${name}" a short description.` };
    const type = item?.type ?? 'string';
    if (!['string', 'integer', 'boolean'].includes(type)) {
      return { error: 'Option types are string, integer or boolean.' };
    }
    const required = Boolean(item?.required);
    const autocomplete = Boolean(item?.autocomplete);
    const rawChoices = item?.choices;
    if (rawChoices != null && !Array.isArray(rawChoices)) {
      return { error: 'Choices must be a list.' };
    }
    if (rawChoices && rawChoices.length > 25) {
      return { error: 'An option can have up to 25 choices.' };
    }
    if (rawChoices && rawChoices.length > 0 && autocomplete) {
      return { error: 'An option cannot have both choices and autocomplete.' };
    }
    if ((autocomplete || (rawChoices && rawChoices.length)) && type === 'boolean') {
      return { error: 'Boolean options cannot have choices or autocomplete.' };
    }
    const option = { name, description, type, required };
    if (rawChoices && rawChoices.length > 0) {
      const choices = [];
      for (const choice of rawChoices) {
        const label = clean(choice?.name, 100);
        if (!label) return { error: 'Every choice needs a name.' };
        let value;
        if (type === 'integer') {
          if (!Number.isInteger(choice?.value)) {
            return { error: 'Integer option choices must use whole numbers.' };
          }
          value = choice.value;
        } else {
          value = clean(choice?.value, 100);
          if (!value) return { error: 'Every choice needs a value.' };
        }
        choices.push({ name: label, value });
      }
      option.choices = choices;
    }
    if (autocomplete) option.autocomplete = true;
    options.push(option);
  }
  return { options };
}

/** Keeps only well-shaped autocomplete choices, up to 25. */
export function sanitizeAutocompleteChoices(input) {
  if (!Array.isArray(input)) return { error: 'Send a list of choices.' };
  if (input.length > 25) return { error: 'Send up to 25 choices.' };
  const choices = [];
  for (const item of input) {
    const name = clean(item?.name, 100);
    if (!name) return { error: 'Every choice needs a name.' };
    const raw = item?.value;
    const value = typeof raw === 'number' && Number.isFinite(raw) ? raw : clean(raw, 100);
    if (value === '') return { error: 'Every choice needs a value.' };
    choices.push({ name, value });
  }
  return { choices };
}

/** True when the bot has an open read socket here or on another machine. */
async function botIsOnline(botId) {
  if (isOnline(botId)) return true;
  if (!BUS_ON) return false;
  const remote = await remoteOnlineIds().catch(() => new Map());
  return remote.has(botId);
}

/** Commands installed in this channel's server, ordered by name. */
export async function listCommandsForChannel(channel) {
  if (!channel?.guild_id) return [];
  const rows = await all(
    `SELECT c.name, c.description, c.options, c.bot_id, u.username, u.display_name
       FROM bot_commands c
       JOIN guild_members m ON m.guild_id = $1 AND m.user_id = c.bot_id
       JOIN users u ON u.id = c.bot_id AND u.is_bot = TRUE
      ORDER BY c.name ASC, u.username ASC`,
    [channel.guild_id],
  );
  return rows.map(commandView);
}

async function findCommand(channel, name) {
  return one(
    `SELECT c.name, c.description, c.options, c.bot_id, u.username, u.display_name, b.owner_id
       FROM bot_commands c
       JOIN guild_members m ON m.guild_id = $1 AND m.user_id = c.bot_id
       JOIN users u ON u.id = c.bot_id AND u.is_bot = TRUE
       JOIN bots b ON b.user_id = c.bot_id
      WHERE c.name = $2
      ORDER BY c.created_at ASC
      LIMIT 1`,
    [channel.guild_id, String(name).toLowerCase()],
  );
}

function interactionUser(user) {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName ?? user.display_name ?? user.username,
  };
}

/**
 * If content names a bot command in this server, create an interaction and
 * tell the bot over its gateway socket. Returns null when the name is not a
 * command, so normal chat can keep the text as a message.
 */
export async function invokeBotCommand({ channel, user, name, options, now, rateLimit }) {
  if (!channel?.guild_id) return null;
  const command = await findCommand(channel, name);
  if (!command) return null;
  if (rateLimit && !rateLimit(`interaction:${user.id}`, 20, 10_000)) {
    return { ok: false, status: 429, error: 'Slow down a moment.' };
  }
  if (!(await botIsOnline(command.bot_id))) {
    return { ok: false, status: 409, error: 'That bot is offline right now.' };
  }
  const text = String(options ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, 500);
  const defined = parseStoredOptions(command.options);
  if (defined.length > 0) {
    const provided = text ? text.split(/\s+/) : [];
    if (provided.length > defined.length) {
      return { ok: false, status: 400, error: `Too many options for /${command.name}.` };
    }
    for (let index = 0; index < defined.length; index += 1) {
      const option = defined[index];
      const value = provided[index];
      if (value === undefined) {
        if (option.required) {
          return {
            ok: false,
            status: 400,
            error: `/${command.name} needs the ${option.name} option.`,
          };
        }
        continue;
      }
      if (option.type === 'integer' && !/^-?\d+$/.test(value)) {
        return { ok: false, status: 400, error: `Option ${option.name} must be a whole number.` };
      }
      if (option.type === 'boolean' && value !== 'true' && value !== 'false') {
        return { ok: false, status: 400, error: `Option ${option.name} must be true or false.` };
      }
      if (
        Array.isArray(option.choices) &&
        option.choices.length > 0 &&
        !option.choices.some((choice) => String(choice.value) === value)
      ) {
        return { ok: false, status: 400, error: `Option ${option.name} must be a listed choice.` };
      }
    }
  }
  const id = crypto.randomUUID();
  const time = typeof now === 'function' ? now() : Date.now();
  await run(
    `INSERT INTO bot_interactions (id, bot_id, command_name, guild_id, channel_id, user_id, options, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [id, command.bot_id, command.name, channel.guild_id, channel.id, user.id, text, time],
  );
  await sendBotEvent(
    command.bot_id,
    'INTERACTION_CREATE',
    {
      id,
      commandName: command.name,
      options: text,
      guildId: channel.guild_id,
      channelId: channel.id,
      channel: { id: channel.id, name: channel.name },
      user: interactionUser(user),
      createdAt: time,
    },
    `INTERACTION_CREATE:${id}`,
  );
  return { ok: true, interaction: { id, commandName: command.name } };
}

/** Static choices or a live autocomplete request for one command option. */
export async function autocompleteBotCommand({
  channel,
  user,
  name,
  option: optionName,
  query,
  now,
  rateLimit,
}) {
  if (!channel?.guild_id) return { status: 404, error: 'No such channel.' };
  const command = await findCommand(channel, name);
  if (!command) return { status: 404, error: 'No such command.' };
  const options = parseStoredOptions(command.options);
  const option = options.find((entry) => entry.name === String(optionName ?? '').toLowerCase());
  if (!option) return { status: 400, error: 'No such option.' };
  const needle = clean(query, 100).toLowerCase();
  if (Array.isArray(option.choices) && option.choices.length > 0) {
    const choices = option.choices
      .filter(
        (choice) =>
          String(choice.name).toLowerCase().includes(needle) ||
          String(choice.value).toLowerCase().includes(needle),
      )
      .slice(0, 25)
      .map((choice) => ({ name: choice.name, value: choice.value }));
    return { choices };
  }
  if (!option.autocomplete) return { choices: [] };
  if (rateLimit && !rateLimit(`autocomplete:${user.id}`, 30, 10_000)) {
    return { status: 429, error: 'Slow down a moment.' };
  }
  if (!(await botIsOnline(command.bot_id))) return { choices: [] };
  const id = crypto.randomUUID();
  const time = typeof now === 'function' ? now() : Date.now();
  await run(
    `INSERT INTO bot_interactions
       (id, bot_id, command_name, guild_id, channel_id, user_id, options, created_at, kind)
     VALUES ($1, $2, $3, $4, $5, $6, '', $7, 'autocomplete')`,
    [id, command.bot_id, command.name, channel.guild_id, channel.id, user.id, time],
  );
  void sendBotEvent(
    command.bot_id,
    'INTERACTION_AUTOCOMPLETE',
    {
      id,
      commandName: command.name,
      optionName: option.name,
      query: clean(query, 100),
      guildId: channel.guild_id,
      channelId: channel.id,
      channel: { id: channel.id, name: channel.name },
      user: interactionUser(user),
      createdAt: time,
    },
    `INTERACTION_AUTOCOMPLETE:${id}`,
  ).catch(() => undefined);
  const deadline = Date.now() + 1200;
  while (Date.now() < deadline) {
    const got = await one(
      'SELECT autocomplete, responded_at FROM bot_interactions WHERE id = $1',
      [id],
    );
    if (got?.responded_at) {
      const parsed = sanitizeAutocompleteChoices(got.autocomplete ?? []);
      return { choices: parsed.error ? [] : parsed.choices };
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return { choices: [] };
}

/** A bot sends autocomplete choices for an open autocomplete interaction. */
export async function submitAutocomplete({ bot, interactionId, choices, now }) {
  const row = await one(
    "SELECT * FROM bot_interactions WHERE id = $1 AND bot_id = $2 AND kind = 'autocomplete'",
    [interactionId, bot.id],
  );
  if (!row) return { status: 404, error: 'No such interaction.' };
  if (row.responded_at) return { status: 409, error: 'This interaction already got a response.' };
  const time = now();
  if (time - Number(row.created_at) > INTERACTION_TTL_MS) {
    return { status: 410, error: 'This interaction has expired.' };
  }
  const parsed = sanitizeAutocompleteChoices(choices);
  if (parsed.error) return { status: 400, error: parsed.error };
  const updated = await run(
    `UPDATE bot_interactions
        SET autocomplete = $1::jsonb, responded_at = $2
      WHERE id = $3 AND responded_at IS NULL`,
    [JSON.stringify(parsed.choices), time, row.id],
  );
  if (updated.rowCount === 0) {
    return { status: 409, error: 'This interaction already got a response.' };
  }
  return { status: 200, choices: parsed.choices };
}

/** A person clicks a button or picks from a select on a bot message. */
export async function createComponentInteraction({
  message,
  channel,
  user,
  customId,
  values,
  now,
  rateLimit,
  memberIsTimedOut,
  needsScreening,
}) {
  const author = await one('SELECT is_bot FROM users WHERE id = $1', [message.author_id]);
  if (!author?.is_bot) return { status: 400, error: 'That message has no components to use.' };
  const botMember = await one(
    'SELECT 1 AS ok FROM guild_members WHERE guild_id = $1 AND user_id = $2',
    [channel.guild_id, message.author_id],
  );
  if (!botMember) return { status: 409, error: 'That bot is no longer in this server.' };
  const botAccess = await channelAccess(
    channel.id,
    channel.guild_id,
    message.author_id,
    'viewChannel',
  );
  if (!botAccess.ok) return { status: 409, error: 'That bot cannot view this channel.' };
  if (await memberIsTimedOut(channel, user.id)) {
    return { status: 403, error: 'You are timed out in this server.' };
  }
  if (await needsScreening(channel.guild_id, user.id)) {
    return { status: 403, error: 'Accept the server rules before posting.' };
  }
  const access = await channelAccess(channel.id, channel.guild_id, user.id, 'sendMessages');
  if (!access.ok) return { status: access.status, error: access.error };
  const components = componentsFromRow(message);
  const component = findComponent(components, clean(customId, 100));
  if (!component) return { status: 400, error: 'That component is not on this message.' };
  if (component.disabled) return { status: 400, error: 'That component is disabled.' };
  if (rateLimit && !rateLimit(`component:${user.id}`, 30, 10_000)) {
    return { status: 429, error: 'Slow down a moment.' };
  }
  let picked = [];
  if (component.type === 'select') {
    const allowed = new Set(component.options.map((entry) => entry.value));
    const raw = Array.isArray(values) ? values : [];
    picked = [...new Set(raw.map((entry) => String(entry)))];
    if (
      picked.length > 25 ||
      picked.some((entry) => !allowed.has(entry)) ||
      picked.length < component.minValues ||
      picked.length > component.maxValues
    ) {
      return { status: 400, error: 'Pick a valid option.' };
    }
  }
  if (!(await botIsOnline(message.author_id))) {
    return { status: 409, error: 'That bot is offline right now.' };
  }
  const id = crypto.randomUUID();
  const time = now();
  await run(
    `INSERT INTO bot_interactions
       (id, bot_id, command_name, guild_id, channel_id, user_id, options, created_at,
        kind, custom_id, values, message_id)
     VALUES ($1, $2, NULL, $3, $4, $5, '', $6, 'component', $7, $8::jsonb, $9)`,
    [
      id,
      message.author_id,
      channel.guild_id,
      channel.id,
      user.id,
      time,
      component.customId,
      JSON.stringify(picked),
      message.id,
    ],
  );
  await sendBotEvent(
    message.author_id,
    'INTERACTION_CREATE',
    {
      id,
      type: 'component',
      customId: component.customId,
      values: picked,
      messageId: message.id,
      guildId: channel.guild_id,
      channelId: channel.id,
      channel: { id: channel.id, name: channel.name },
      user: interactionUser(user),
      createdAt: time,
    },
    `INTERACTION_CREATE:${id}`,
  );
  return {
    status: 202,
    pending: true,
    interaction: { id, customId: component.customId, messageId: message.id },
  };
}

/** A bot answers one interaction by posting a message, editing the bot
 *  message that carried the button or select, or opening a modal. */
export async function respondToInteraction({
  bot,
  interactionId,
  content,
  embeds,
  components,
  modal,
  updateMessage,
  deps,
}) {
  const { now, shapeMessage, rateLimit, MAX_CONTENT } = deps;
  const body = String(content ?? '').trim().slice(0, MAX_CONTENT);
  const parsed = sanitizeEmbeds(embeds);
  if (parsed.error) return { status: 400, error: parsed.error };
  const cleanEmbeds = parsed.embeds;
  const parsedComponents = sanitizeComponents(components);
  if (parsedComponents.error) return { status: 400, error: parsedComponents.error };
  const cleanComponents = parsedComponents.components;
  const wantsModal = modal !== undefined && modal !== null;
  let cleanModal = null;
  if (wantsModal) {
    if (body || cleanEmbeds.length > 0 || cleanComponents.length > 0 || updateMessage) {
      return { status: 400, error: 'Send a modal or a message response, not both.' };
    }
    const parsedModal = sanitizeModal(modal);
    if (parsedModal.error) return { status: 400, error: parsedModal.error };
    cleanModal = parsedModal.modal;
  } else if (!body && cleanEmbeds.length === 0 && cleanComponents.length === 0) {
    return { status: 400, error: 'Write a message, add an embed or add components.' };
  }
  if (!rateLimit(`bot-respond:${bot.id}`, 30, 10_000)) {
    return { status: 429, error: 'Slow down.' };
  }
  const row = await one(
    'SELECT * FROM bot_interactions WHERE id = $1 AND bot_id = $2',
    [interactionId, bot.id],
  );
  if (!row) return { status: 404, error: 'No such interaction.' };
  if (row.responded_at) return { status: 409, error: 'This interaction already got a response.' };
  const time = now();
  if (time - Number(row.created_at) > INTERACTION_TTL_MS) {
    return { status: 410, error: 'This interaction has expired.' };
  }
  if (wantsModal) {
    if (row.kind !== 'command' && row.kind !== 'component') {
      return { status: 400, error: 'A modal can only answer a command or component interaction.' };
    }
    const claimed = await run(
      `UPDATE bot_interactions
          SET response = 'modal', responded_at = $1, modal = $2::jsonb
        WHERE id = $3 AND responded_at IS NULL`,
      [time, JSON.stringify(cleanModal), row.id],
    );
    if (claimed.rowCount === 0) {
      return { status: 409, error: 'This interaction already got a response.' };
    }
    sendToUser(row.user_id, {
      type: 'modal:open',
      interactionId: row.id,
      customId: cleanModal.customId,
      title: cleanModal.title,
      components: cleanModal.components,
      channelId: row.channel_id,
      guildId: row.guild_id,
      messageId: row.message_id ?? null,
    });
    return { status: 200, modal: { customId: cleanModal.customId, title: cleanModal.title } };
  }
  const channel = await one('SELECT * FROM channels WHERE id = $1', [row.channel_id]);
  if (!channel || channel.type !== 'text') return { status: 404, error: 'No such channel.' };
  const member = await one(
    'SELECT 1 AS ok FROM guild_members WHERE guild_id = $1 AND user_id = $2',
    [channel.guild_id, bot.id],
  );
  if (!member) return { status: 404, error: 'No such channel.' };
  const access = await channelAccess(channel.id, channel.guild_id, bot.id, 'sendMessages');
  if (!access.ok) return { status: 403, error: 'The bot cannot write in that channel.' };
  if (/@(everyone|here)\b/i.test(body) && (access.bits & BITS.mentionEveryone) === 0) {
    return { status: 403, error: 'This bot cannot ping everyone in this server.' };
  }
  const timedOut = await one(
    `SELECT 1 AS n FROM guild_timeouts
      WHERE guild_id = $1 AND user_id IN ($2, $3) AND until > $4 LIMIT 1`,
    [channel.guild_id, bot.id, bot.owner_id, time],
  );
  if (timedOut) return { status: 403, error: 'This bot is timed out in that server.' };

  if (updateMessage) {
    if (!row.message_id) {
      return { status: 400, error: 'This interaction has no message to update.' };
    }
    let duplicate = false;
    let updated = null;
    await tx(async (client) => {
      const claimed = await client.query(
        `UPDATE bot_interactions
            SET response = $1, responded_at = $2
          WHERE id = $3 AND responded_at IS NULL
          RETURNING id`,
        [body, time, row.id],
      );
      if (claimed.rowCount === 0) {
        duplicate = true;
        return;
      }
      const result = await client.query(
        `UPDATE messages
            SET content = $1, embeds = $2::jsonb, components = $3::jsonb, edited_at = $4
          WHERE id = $5 AND author_id = $6
          RETURNING *`,
        [
          body,
          JSON.stringify(cleanEmbeds),
          JSON.stringify(cleanComponents),
          time,
          row.message_id,
          bot.id,
        ],
      );
      updated = result.rows[0] ?? null;
      if (!updated) {
        throw Object.assign(new Error('No such message.'), { status: 404 });
      }
    }).catch((error) => {
      if (error?.status === 404) updated = null;
      else throw error;
    });
    if (duplicate) return { status: 409, error: 'This interaction already got a response.' };
    if (!updated) return { status: 404, error: 'No such message.' };
    const message = shapeMessage(updated, [], {});
    await broadcastChannel(channel.id, channel.guild_id, { type: 'message:update', message });
    return { status: 200, message };
  }

  const id = crypto.randomUUID();
  let duplicate = false;
  await tx(async (client) => {
    // Claim the interaction and write the reply together, so a failed insert
    // never leaves an answered interaction without its message.
    const claimed = await client.query(
      `UPDATE bot_interactions
          SET response = $1, responded_at = $2
        WHERE id = $3 AND responded_at IS NULL
        RETURNING id`,
      [body, time, row.id],
    );
    if (claimed.rowCount === 0) {
      duplicate = true;
      return;
    }
    await client.query(
      'INSERT INTO messages (id, channel_id, author_id, content, created_at, embeds, components) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)',
      [
        id,
        channel.id,
        bot.id,
        body,
        time,
        JSON.stringify(cleanEmbeds),
        JSON.stringify(cleanComponents),
      ],
    );
  });
  if (duplicate) return { status: 409, error: 'This interaction already got a response.' };
  const message = shapeMessage(
    {
      id,
      channel_id: channel.id,
      author_id: bot.id,
      content: body,
      created_at: time,
      embeds: cleanEmbeds,
      components: cleanComponents,
    },
    [],
    {},
  );
  await broadcastChannel(channel.id, channel.guild_id, {
    type: 'message:create',
    message,
    author: publicUser(bot),
  });
  return { status: 201, message };
}

/** A person fills in and sends a bot modal. The child interaction goes to the
 *  bot over its gateway, and the parent can no longer be answered. */
export async function submitModal({ interactionId, user, values, deps }) {
  const { now, rateLimit, channelVisible, memberIsTimedOut, needsScreening } = deps;
  if (rateLimit && !rateLimit(`modal:${user.id}`, 30, 10_000)) {
    return { status: 429, error: 'Slow down a moment.' };
  }
  const row = await one('SELECT * FROM bot_interactions WHERE id = $1 AND user_id = $2', [
    interactionId,
    user.id,
  ]);
  if (!row) return { status: 404, error: 'No such interaction.' };
  if (!row.modal) return { status: 400, error: 'That interaction has no modal.' };
  if (row.modal_submitted_at) return { status: 409, error: 'This modal was already submitted.' };
  const time = now();
  const opened = Number(row.responded_at ?? row.created_at);
  if (time - opened > INTERACTION_TTL_MS) {
    return { status: 410, error: 'This modal has expired.' };
  }
  let stored = row.modal;
  if (typeof stored === 'string') {
    try {
      stored = JSON.parse(stored);
    } catch {
      stored = null;
    }
  }
  const parsed = sanitizeModal(stored);
  if (parsed.error) return { status: 400, error: 'That modal is not valid.' };
  const modal = parsed.modal;
  if (!values || typeof values !== 'object' || Array.isArray(values)) {
    return { status: 400, error: 'Send an object of field values.' };
  }
  const fields = modal.components.flatMap((rowValue) => rowValue.components);
  const cleanValues = {};
  for (const field of fields) {
    const raw = values[field.customId];
    if (raw !== undefined && raw !== null && typeof raw !== 'string') {
      return { status: 400, error: `${field.label} must be text.` };
    }
    const textValue = String(raw ?? '')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ');
    if (textValue.length > field.maxLength) {
      return { status: 400, error: `${field.label} is too long. Keep it to ${field.maxLength} characters.` };
    }
    if (field.required && !textValue.trim()) {
      return { status: 400, error: `${field.label} is required.` };
    }
    if (textValue.length < field.minLength) {
      return { status: 400, error: `${field.label} must be at least ${field.minLength} characters.` };
    }
    cleanValues[field.customId] = textValue;
  }
  const channel = await one('SELECT * FROM channels WHERE id = $1', [row.channel_id]);
  if (!channel || channel.type !== 'text') return { status: 404, error: 'No such interaction.' };
  if (channelVisible && !(await channelVisible(channel.id, user.id))) {
    return { status: 404, error: 'No such interaction.' };
  }
  const access = await channelAccess(channel.id, channel.guild_id, user.id, 'sendMessages');
  if (!access.ok) return { status: 403, error: 'You cannot post in that channel.' };
  if (await memberIsTimedOut(channel, user.id)) {
    return { status: 403, error: 'You are timed out in this server.' };
  }
  if (await needsScreening(channel.guild_id, user.id)) {
    return { status: 403, error: 'Accept the server rules before posting.' };
  }
  const botMember = await one(
    'SELECT 1 AS ok FROM guild_members WHERE guild_id = $1 AND user_id = $2',
    [channel.guild_id, row.bot_id],
  );
  if (!botMember) return { status: 409, error: 'That bot is no longer in this server.' };
  const botAccess = await channelAccess(channel.id, channel.guild_id, row.bot_id, 'viewChannel');
  if (!botAccess.ok) return { status: 409, error: 'That bot cannot view this channel.' };
  const id = crypto.randomUUID();
  let duplicate = false;
  await tx(async (client) => {
    const claimed = await client.query(
      `UPDATE bot_interactions
          SET modal_submitted_at = $1
        WHERE id = $2 AND modal_submitted_at IS NULL
        RETURNING id`,
      [time, row.id],
    );
    if (claimed.rowCount === 0) {
      duplicate = true;
      return;
    }
    await client.query(
      `INSERT INTO bot_interactions
         (id, bot_id, command_name, guild_id, channel_id, user_id, options, created_at,
          kind, custom_id, values, message_id, parent_id)
       VALUES ($1, $2, NULL, $3, $4, $5, '', $6, 'modal_submit', $7, $8::jsonb, $9, $10)`,
      [
        id,
        row.bot_id,
        row.guild_id,
        row.channel_id,
        user.id,
        time,
        modal.customId,
        JSON.stringify(cleanValues),
        row.message_id ?? null,
        row.id,
      ],
    );
  });
  if (duplicate) return { status: 409, error: 'This modal was already submitted.' };
  await sendBotEvent(
    row.bot_id,
    'INTERACTION_CREATE',
    {
      id,
      type: 'modal_submit',
      customId: modal.customId,
      values: cleanValues,
      messageId: row.message_id ?? null,
      parentId: row.id,
      guildId: row.guild_id,
      channelId: row.channel_id,
      channel: { id: channel.id, name: channel.name },
      user: interactionUser(user),
      createdAt: time,
    },
    `INTERACTION_CREATE:${id}`,
  );
  return {
    status: 202,
    pending: true,
    interaction: { id, customId: modal.customId, parentId: row.id },
  };
}
