# Bot platform

This is the current state of the Cove bot platform and the protocol bots use.
It is a start, not the full Discord bot platform.

## What works today

- **Bot accounts and tokens**: create a bot at `/bots` (or `POST /api/bots`)
  with `read` and/or `write` scopes. The plain token is shown once; only its
  hash is stored. Rotate it with `POST /api/bots/:id/token`.
- **HTTP API**: `GET /api/bot/me`, profile edits, media upload, server and
  channel lists, message history and message send. Message send accepts
  `content` and/or `embeds`; history returns each message's `embeds`. See
  `server/routes/bots/token.mjs`.
- **Embeds**: messages from bots (and interaction responses) can carry up to
  10 embeds with `title`, `description`, `url`, `color`, `author`, `footer`,
  `image`, `thumbnail`, `fields` (up to 25) and `timestamp`. Only http(s)
  URLs survive sanitation; colours normalise to `#rrggbb`; embed text stays
  under 6000 characters.
- **Gateway**: a bot connects to `wss://<host>/ws` with its token in the
  `Authorization: Bearer <token>` header (or `?token=<token>` because browser
  WebSocket clients cannot set headers). The connection needs the `read`
  scope. A write-only bot cannot open the gateway. The server sends `ready`,
  then `bot:ready` with the bot's id and server ids.
- **Heartbeats**: send `{"type":"heartbeat"}`; the gateway answers
  `{"type":"heartbeat:ack","now":<ms>}`.
- **Dispatches**: the gateway sends
  `{"type":"dispatch","event":"...","data":{...}}` for events the bot can see.
  Delivery uses the same hub and cross-machine bus as browser events, so a bot
  connected to one machine receives events and interactions that arrive on
  another machine:
  - `MESSAGE_CREATE`: a new message in a channel the bot can view. Includes
    `id`, `channelId`, `content`, `createdAt`, `author`, `attachments`, `replyTo`,
    `embeds` and `webhook`.
  - `MESSAGE_UPDATE`: an edited message (`id`, `channelId`, `content`, `editedAt`).
  - `MESSAGE_DELETE`: a deleted message (`id`, `channelId`).
  - `INTERACTION_CREATE`: a person invoked one of the bot's slash commands
    (`id`, `commandName`, `options`, `guildId`, `channelId`, `channel`, `user`).
- **Slash commands**: a write-scoped bot registers up to 25 commands with
  `PUT /api/bot/commands`:
  ```json
  { "commands": [{ "name": "ping", "description": "Replies with pong" }] }
  ```
  Names are 1–32 lowercase letters, digits, dashes or underscores.
  `GET /api/bot/commands` lists them. In a server text channel where the bot
  is a member, typing `/name` in the composer (or sending `/<name> options` as
  a message) creates an interaction. A helpful picker appears when a person
  types `/`; Enter or Tab picks the first match. A command with attachments, a
  sticker or a reply target stays a normal message; an unknown `/name` stays a
  normal message, and forum channels stay reply-only.
- **Interaction response**: the bot answers once with
  `POST /api/bot/interactions/:id/respond` and `{ "content": "...", "embeds": [...] }`
  where either content or at least one embed is present (write scope). Cove
  posts the message as the bot in the same channel and broadcasts it to
  everyone. Interactions expire after 15 minutes; a second response returns
  `409`.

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

- Message components (buttons, select menus), modals, command choices and
  autocomplete.
- Editing or deleting messages through a webhook URL, webhook threads/forum
  posts and webhook follow-ups.
- OAuth2 install flow and per-server command permissions.
- Gateway resume/session replay, intents, sharding and presence updates.
- Bot marketplace, reviews and paid bots.
