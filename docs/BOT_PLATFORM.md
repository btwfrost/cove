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
- **Modals**: a bot answers a slash command or component interaction with
  `POST /api/bot/interactions/:id/respond` and
  `{ "modal": { "customId": "...", "title": "...", "components": [...] } }`.
  A modal response cannot also carry content, embeds, components or
  `updateMessage`. `title` is 1–45 characters, `customId` is 1–100, and there
  are 1–5 rows, each with one text input (`type: "text"` or `4`, `customId`,
  `label` 1–45, `style`: `short` or `paragraph`, `placeholder`, `value`,
  `required` (default true), `minLength`, `maxLength` up to 4000). Custom ids
  are unique in the modal. Cove marks the interaction answered, stores the
  modal and sends a targeted `modal:open` socket event to the person who
  invoked it. The app opens a form and sends values to
  `POST /api/interactions/:id/modal` with `{ "values": { "field": "text" } }`.
  The interaction author, channel send permission, screening, timeout and
  field rules are checked. Cove creates a child interaction
  (`kind = 'modal_submit'`, `custom_id`, `values`, `message_id`, `parent_id`)
  and dispatches `INTERACTION_CREATE` with `type: "modal_submit"`,
  `customId`, `values`, `parentId`, `messageId` and the usual server, channel
  and user fields. The bot answers it once; with a `messageId`,
  `updateMessage: true` edits the message that opened the modal. A modal can
  only be submitted once; a second submit returns `409`.
- **Embeds**: messages from bots (and interaction responses) can carry up to
  10 embeds with `title`, `description`, `url`, `color`, `author`, `footer`,
  `image`, `thumbnail`, `fields` (up to 25) and `timestamp`. Only http(s)
  URLs survive sanitation; colours normalise to `#rrggbb`; embed text stays
  under 6000 characters.
- **Gateway**: a bot connects to `wss://<host>/ws` with its token in the
  `Authorization: Bearer <token>` header (or `?token=<token>` because browser
  WebSocket clients cannot set headers). The connection needs the `read`
  scope. A write-only bot cannot open the gateway. The server sends `ready`,
  then `bot:ready` with the bot's id, server ids, the current `intents` mask
  and a resume `sessionId`.
- **Gateway intents**: a bot stores a bitmask: `1` messages (`MESSAGE_*`),
  `2` interactions (`INTERACTION_*`), `3` both (the default), and `0` none.
  The owner sets it at `/bots` or with `PATCH /api/bots/:id/intents`; the bot
  can set its own with `PUT /api/bot/intents` and `{ "intents": 2 }` (write
  scope). Dispatches are saved and sent only when the event's bit is on, and
  resume replay filters by the current mask. Control frames (`ready`,
  `bot:ready`, heartbeats, resume) always arrive.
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
  can see and whose intent bit is on. The `seq` increases per bot and lets a resumed socket pick up where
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
    `values`, `messageId`, `guildId`, `channelId`, `channel`, `user`). A
    modal submit arrives as `type: "modal_submit"` with `customId`, `values`,
    `parentId` and `messageId`.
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
  15 minutes; a second response returns `409`. A modal response uses
  `{ "modal": { ... } }` instead of message fields and answers `200` with
  `{ "modal": { "customId", "title" } }`.

## OAuth2 bot install

Each bot is an OAuth2 client. Its client id is the bot id. The owner sees the
client id, redirect URIs, install link and intents at `/bots` → OAuth, or uses
the API:

- `PATCH /api/bots/:id/oauth` with `{ "redirectUris": [...] }` stores 1–5 exact
  redirect URIs (https; plain http only for localhost).
- `POST /api/bots/:id/secret` returns a new client secret once. The secret is
  also returned once when the bot is created; only its hash is stored.

A server manager opens
`/oauth2/authorize?client_id=<bot>&redirect_uri=<uri>&response_type=code&scope=bot%20commands&state=<state>`.
The page asks them to approve the bot and pick a server they manage. In the
API, `GET /api/oauth2/authorize` returns the bot, scopes, guild picker and
validation; `POST /api/oauth2/authorize` with `{ "clientId", "guildId",
"scopes", "redirectUri", "state" }` adds the bot to that server (same manage
permission and two-factor checks as the server membership route), makes a
one-time code valid for 10 minutes and returns `{ "redirectUrl" }` with `code`
and `state` added to the redirect URI. Unknown scopes, unregistered redirect
URIs and servers the person cannot manage are refused. Install scopes are
recorded and returned; `bot` is required, and `commands` marks apps that
register slash commands. The bot's own `read`/`write` token scopes still decide
which bot HTTP routes a token may use.

The bot backend swaps the code with `POST /api/oauth2/token`:
`{ "grant_type": "authorization_code", "client_id", "client_secret", "code",
"redirect_uri" }`. Client credentials can also use HTTP Basic auth. A good
exchange returns `{ "access_token": "cove_oa_...", "token_type": "Bearer",
"expires_in", "scope" }`; the token lasts 30 days and works as `Authorization:
Bearer <token>` on the bot HTTP API. Codes work once, expire, must match the
bot and redirect URI. Rotating the client secret also retires unused codes and
older OAuth access tokens; old client secrets stop working for token requests.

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

External services post, edit and delete with no Cove session:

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
- `PATCH /api/webhooks/:id/:token/messages/:messageId` edits text and/or
  embeds on a message that webhook posted. `DELETE` on the same path deletes
  it. Both need the current token, and a message that is not linked to this
  webhook answers 404. Edits use the same actor, permission, timeout and ping
  checks as a post; edits are limited to 60 per 10 seconds and broadcast
  `message:update`; deletes broadcast `message:delete` and are limited to 60
  per 10 seconds. Deleting the webhook leaves its old messages in history.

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

## Rust port

The Rust server now implements this bot platform contract: developer, token,
directory and OAuth HTTP routes; the bot gateway on `/ws` with `bot:ready`,
heartbeat, resume/replay, intents and invalid-session close 4009; command
registration and listing; slash-command invocation from channel messages;
static and live autocomplete; message components (buttons and single select
menus); modal open and submit; interaction responses that post or update
messages; and bot replies and modal opens delivered over the realtime hub and
multi-region bus. Bot online checks include bots connected on another machine.
`crates/cove-server/tests/bot_commands.rs` covers the command, component and
modal flow end to end against PostgreSQL. The gateway is in
`crates/cove-realtime/src/bot.rs`; commands, components and modals are in
`crates/cove-server/src/bots/commands.rs` and `bots/token.rs`. The Rust server
is not the live production server yet; the live server is still Node.js.

## Not built yet

- Multi-select menus, user/message context menu commands, and component
  messages with files or polls.
- Webhook threads/forum posts and webhook follow-ups.
- Per-server bot command permissions and command scope management.
- Gateway sharding, presence updates and outbound bot WebSocket connections.
- Bot marketplace, reviews and paid bots.
