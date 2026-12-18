# Bot platform

This is the current state of the Cove bot platform and the protocol bots use.
It is a start, not the full Discord bot platform.

## What works today

- **Bot accounts and tokens**: create a bot at `/bots` (or `POST /api/bots`)
  with `read` and/or `write` scopes. The plain token is shown once; only its
  hash is stored. Rotate it with `POST /api/bots/:id/token`.
- **HTTP API**: `GET /api/bot/me`, profile edits, media upload, server and
  channel lists, message history and message send. Message send accepts
  `content`, `embeds` and/or `components`; history returns each message's
  `embeds` and `components`. See `server/routes/bots/token.mjs`.
- **Message components**: bot messages and interaction responses can carry up
  to 5 action rows (`[{ "components": [...] }]`) with up to 5 buttons per row
  (`style`: `primary`, `secondary`, `success`, `danger` or `link`; `label`;
  `customId`; or `url` for link buttons; `disabled`) or one select menu alone
  in its row (`type: "select"`, `customId`, `placeholder`, 1–25 `options` with
  `label`/`value`/`description`/`default`, `minValues`, `maxValues`,
  `disabled`). Custom ids are unique per message. Link buttons accept only
  http/https URLs. A select with `minValues: 0` may submit an empty list, and
  options marked `default: true` are preselected in the chat picker. Chat renders the rows under the message; a click or pick
  sends `POST /api/messages/:messageId/interactions` with
  `{ "customId", "values" }`. A signed-in member needs send permission and
  must pass screening and timeout checks. Cove creates a component interaction
  (`kind = 'component'`, `values` and `message_id`) and dispatches
  `INTERACTION_CREATE` with `type: "component"`, `customId`, `values` and
  `messageId`. A disabled component or an invalid select value is refused.
- **Embeds**: messages from bots (and interaction responses) can carry up to
  10 embeds with `title`, `description`, `url`, `color`, `author`, `footer`,
  `image`, `thumbnail`, `fields` (up to 25) and `timestamp`. Only http(s)
  URLs survive sanitation; colours normalise to `#rrggbb`; embed text stays
  under 6000 characters.
- **Gateway**: a bot connects to `wss://<host>/ws` with its token in the
  `Authorization: Bearer <token>` header (or `?token=<token>` because browser
  WebSocket clients cannot set headers). The connection needs the `read`
  scope. A write-only bot cannot open the gateway. The server sends `ready`,
  then `bot:ready` with the bot's id, server ids and a resume `sessionId`.
- **Heartbeats**: send `{"type":"heartbeat"}`; the gateway answers
  `{"type":"heartbeat:ack","now":<ms>}`.
- **Resume**: a bot gateway session lasts 15 minutes and extends on resume,
  heartbeats and new events while the bot is active. After a reconnect, send
  `{"type":"resume","sessionId":"...","seq":<last seq>}`.
  The gateway replays missed dispatches with a higher `seq` (up to 500), then
  sends `{"type":"resumed","sessionId":"..."}`. An unknown or expired session
  gets `{"type":"resume-failed","reason":"..."}` and close code `4009`. Events
  are kept for one hour; a session with more than 500 missed events must start
  fresh. Replayed events are filtered by the bot's current server membership
  and channel view permission, so a removed bot cannot recover old messages.
- **Dispatches**: the gateway sends
  `{"type":"dispatch","event":"...","data":{...},"seq":<n>}` for events the bot
  can see. The `seq` increases per bot and lets a resumed socket pick up where
  it stopped.
  Delivery uses the same hub and cross-machine bus as browser events, so a bot
  connected to one machine receives events and interactions that arrive on
  another machine:
  - `MESSAGE_CREATE`: a new message in a channel the bot can view. Includes
    `id`, `channelId`, `content`, `createdAt`, `author`, `attachments`, `replyTo`,
    `embeds`, `webhook` and `components`.
  - `MESSAGE_UPDATE`: an edited message (`id`, `channelId`, `content`, `editedAt`,
    `embeds`, `components`).
  - `MESSAGE_DELETE`: a deleted message (`id`, `channelId`).
  - `INTERACTION_CREATE`: a person invoked one of the bot's slash commands
    (`id`, `commandName`, `options`, `guildId`, `channelId`, `channel`, `user`)
    or used a component on a bot message (`id`, `type: "component"`, `customId`,
    `values`, `messageId`, `guildId`, `channelId`, `channel`, `user`).
- **Slash commands**: a write-scoped bot registers up to 25 commands with
  `PUT /api/bot/commands`:
  ```json
  {
    "commands": [
      {
        "name": "color",
        "description": "Pick a colour",
        "options": [
          {
            "name": "choice",
            "description": "Colour",
            "type": "string",
            "required": true,
            "choices": [{ "name": "Red", "value": "red" }, { "name": "Blue", "value": "blue" }]
          },
          { "name": "item", "description": "Item", "type": "string", "autocomplete": true }
        ]
      }
    ]
  }
  ```
  Names are 1–32 lowercase letters, digits, dashes or underscores. A command has
  up to 10 options with `type` `string`, `integer` or `boolean`, `required`,
  optional static `choices` (up to 25, integer choices must be whole numbers)
  or `autocomplete: true`. Choices and autocomplete cannot be combined, and
  boolean options have neither. `GET /api/bot/commands` lists commands with their
  options, and `GET /api/channels/:channelId/commands` exposes the same
  definitions to the composer. In a server text channel where the bot is a
  member, typing `/name` in the composer (or sending `/<name> options` as a
  message) creates an interaction. A helpful picker appears when a person
  types `/`; Enter or Tab picks the first match, and after `/name ` the composer
  shows static choices or live autocomplete suggestions; Enter or Tab picks the
  first suggestion. When a command has options, invoking it enforces required
  options, integer/boolean types and listed choices. A command with
  attachments, a sticker or a reply target stays a normal message; an unknown
  `/name` stays a normal message, and forum channels stay reply-only.
- **Autocomplete**:
  `POST /api/channels/:channelId/commands/:name/autocomplete` with
  `{ "option": "<name>", "query": "..." }` returns `{ "choices": [{ "name", "value" }] }`.
  Static choices filter by name or value, ignoring case. An autocomplete option
  checks that the bot is online, creates an autocomplete interaction and sends
  `INTERACTION_AUTOCOMPLETE` (`id`, `commandName`, `optionName`, `query`,
  `guildId`, `channelId`, `channel`, `user`), then waits up to 1.2 seconds for
  the bot to answer with `POST /api/bot/interactions/:id/autocomplete` and
  `{ "choices": [{ "name", "value" }] }` (up to 25, write scope, one answer per
  interaction). Offline bots and timeouts return an empty list.
- **Interaction response**: the bot answers once with
  `POST /api/bot/interactions/:id/respond` and
  `{ "content": "...", "embeds": [...], "components": [...] }` where content,
  an embed or a component is present (write scope). Cove posts the message as
  the bot in the same channel and broadcasts it to everyone. For a component
  interaction, `updateMessage: true` edits the original bot message in place
  (content, embeds and components are replaced, `edited_at` is set, and a
  `message:update` event goes out) and answers `200`. Interactions expire after
  15 minutes; a second response returns `409`.

## Incoming webhooks

Managers with the manage-server permission (and two-factor when required)
create webhooks for text channels in Server settings → Webhooks or over HTTP:

- `GET /api/guilds/:guildId/webhooks` lists webhooks without tokens.
- `POST /api/guilds/:guildId/webhooks` with `{ "name", "channelId" }` returns
  `{ "webhook", "url" }`; the URL (`/api/webhooks/:id/:token`) is shown only
  once. Up to 10 webhooks per server.
- `POST /api/guilds/:guildId/webhooks/:webhookId/rotate` returns a new URL and
  invalidates the old one.
- `DELETE /api/guilds/:guildId/webhooks/:webhookId` deletes the webhook.

External services post to the URL with no Cove session:

```sh
curl -X POST "https://covevoice.com/api/webhooks/<id>/<token>" \
  -H 'content-type: application/json' \
  -d '{"username":"Deploy Bot","content":"Build 42 passed","embeds":[{"title":"Build #42","description":"All checks pass","color":"#3ee0bb","fields":[{"name":"Branch","value":"main","inline":true}]}]}'
```

- `content` (up to 2000 characters) and/or up to 10 `embeds`; optional
  `username` (up to 80 characters) and `avatar_url` (http/https, up to 512
  characters).
- The post uses the channel permissions of the webhook's maker, or the server
  owner when the maker has left. It cannot bypass a missing send permission,
  a timeout on that actor, or pinging everyone without that permission.
- Each webhook is limited to 30 posts per 10 seconds. Inserts broadcast as a
  normal `message:create` with `message.webhook = { name, avatarUrl }`, render
  with a WEBHOOK badge in chat, and store the sanitized embeds on the message.
- Webhook create, rotate and delete write audit rows (`webhook_create`,
  `webhook_token`, `webhook_delete`).

## Gateway example

```js
import WebSocket from 'ws';

const ws = new WebSocket('wss://covevoice.com/ws', {
  headers: { authorization: `Bearer ${process.env.COVE_BOT_TOKEN}` },
});
ws.on('open', () => {
  ws.send(JSON.stringify({ type: 'heartbeat' }));
});
ws.on('message', async (raw) => {
  const frame = JSON.parse(String(raw));
  if (frame.type !== 'dispatch') return;
  if (frame.event === 'INTERACTION_CREATE' && frame.data.commandName === 'ping') {
    await fetch(`https://covevoice.com/api/bot/interactions/${frame.data.id}/respond`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${process.env.COVE_BOT_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ content: `Pong! ${frame.data.options}` }),
    });
  }
});
```

## Not built yet

- Modals, multi-select and text-input components, and component messages with
  files or polls.
- Editing or deleting messages through a webhook URL, webhook threads/forum
  posts and webhook follow-ups.
- OAuth2 install flow and per-server command permissions.
- Gateway intents, sharding and presence updates.
- Bot marketplace, reviews and paid bots.
