# Bot platform

This is the current state of the Cove bot platform and the protocol bots use.
It is a start, not the full Discord bot platform.

## What works today

- **Bot accounts and tokens**: create a bot at `/bots` (or `POST /api/bots`)
  with `read` and/or `write` scopes. The plain token is shown once; only its
  hash is stored. Rotate it with `POST /api/bots/:id/token`.
- **HTTP API**: `GET /api/bot/me`, profile edits, media upload, server and
  channel lists, message history and message send. See
  `server/routes/bots/token.mjs`.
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
    `id`, `channelId`, `content`, `createdAt`, `author`, `attachments`, `replyTo`.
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
  `POST /api/bot/interactions/:id/respond` and `{ "content": "..." }`
  (write scope). Cove posts the message as the bot in the same channel and
  broadcasts it to everyone. Interactions expire after 15 minutes; a second
  response returns `409`.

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

- Webhooks (incoming webhook URLs with a token to post as a named hook),
  message embeds/components, modals, command choices and autocomplete.
- OAuth2 install flow and per-server command permissions.
- Gateway resume/session replay, intents, sharding and presence updates.
- Bot marketplace, reviews and paid bots.
