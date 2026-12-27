# Next batch brainstorm

This is the brainstorm for the next batch after the recent webhook, SFU
audio, welcome screen and stage speaker queue work. It is ordered
by impact per day of work. Nothing here is a promise; the full map is in
[`DISCORD_1_1_ROADMAP.md`](DISCORD_1_1_ROADMAP.md).

## Already done in the recent batches

- **Webhook edit/delete, notice expiry and forwarding**: webhook URLs can edit
  and delete messages that webhook posted, with the same actor checks as a
  post. Server and channel notice choices support On, Mentions and Off;
  channel overrides can reset to the server default or mute for 1 hour to 1
  week, and expired mutes fall back to the server choice. The Forward action
  on a channel message opens a searchable text-channel picker, copies text,
  embeds and files with a source snapshot, checks target permissions,
  timeout, screening and AutoMod, and sends no new mention notices.
  See [`DISCORD_PARITY.md`](DISCORD_PARITY.md).
- **Modals, OAuth2 install and gateway intents**: bot slash commands and
  component interactions can answer with a modal (one to five text inputs);
  the app opens the form, submits values and dispatches `INTERACTION_CREATE`
  with `type: "modal_submit"`; the bot can update the message that opened the
  form. Each bot is an OAuth2 client with a client id, one-time shown client
  secret, redirect URIs and an install page at `/oauth2/authorize` that adds
  the bot to a server a manager picks; `POST /api/oauth2/token` swaps a
  one-time code for a 30-day Bearer token. Gateway intents (`1` messages, `2`
  interactions, `3` both, `0` none) filter live dispatches and resume replay.
  See [`BOT_PLATFORM.md`](BOT_PLATFORM.md).
- **Message components, command choices and gateway resume**: bot messages and
  interaction responses accept action rows with buttons (primary, secondary,
  success, danger, link) and select menus; chat renders them and sends
  `POST /api/messages/:messageId/interactions`, which creates a component
  interaction and dispatches `INTERACTION_CREATE` with `type: "component"`.
  `updateMessage: true` on the response edits the original bot message in
  place. Slash commands accept up to 10 options with types, required flags,
  static choices or autocomplete; `POST /api/channels/:channelId/commands/:name/autocomplete`
  returns static choices or asks the bot with `INTERACTION_AUTOCOMPLETE` and
  `POST /api/bot/interactions/:id/autocomplete`. The composer shows choice and
  autocomplete menus after `/name `. Bot gateway sessions give `bot:ready` a
  `sessionId`; dispatches carry `seq` and persist for one hour, and a `resume`
  frame replays missed events (up to 500) before `resumed`. Invalid sessions
  get `resume-failed` and close code `4009`. See [`BOT_PLATFORM.md`](BOT_PLATFORM.md).
- **Incoming webhooks and embeds**: Server settings → Webhooks creates up to
  10 webhooks for a text channel, shows the token URL once, rotates the token
  and deletes it. `POST /api/webhooks/:id/:token` posts content and up to 10
  embeds with optional username/avatar, using the maker's channel permissions
  (or the owner's), rate limited and audited. Embeds render as cards in chat;
  bot messages and interaction responses accept embeds; unsafe URLs are
  dropped. See [`BOT_PLATFORM.md`](BOT_PLATFORM.md).
- **Optional LiveKit SFU**: join tokens, browser audio in both web clients
  (server voice and stages, plus DM, group and hangout calls with `SFU_DM=1`),
  per-region settings, signed webhooks and Twirp admin calls are built. Stage
  listeners connect receive-only over SFU unless promoted. The hosted instance
  does not enable an SFU and stays on mesh voice. See
  [`SFU_VOICE_PLAN.md`](SFU_VOICE_PLAN.md).
- **Welcome screen**: Server settings → Welcome turns on a member dialog with
  a description (up to 300 characters) and up to 8 featured channels with
  notes; dismissal is remembered per account and server, hidden channels are
  filtered, and saves are audited (`welcome_update`).
- **Stage speaker queue**: raised hands sort by `handRaisedAt`, shown as
  `Speaker queue · N` with positions for everyone in the stage; raising again
  keeps the place, lowering a hand or moving to the stage leaves the queue,
  and moderators can invite from the queue.

## Candidate next batches

### Batch A: finish the bot platform core (about 2-3 days)

1. **Message components**: buttons, select menus and modals with interaction
   callbacks, rendered from bot messages and answered through interaction
   responses.
2. **Command choices and autocomplete**: options in the command definition,
   required/optional flags, a picker prompt after `/name`, and
   `INTERACTION_AUTOCOMPLETE` dispatch.
3. **Gateway resume and intents**: session id, `resume` frame with missed
   event replay from a short Redis/DB buffer, intent bitmask so bots do not
   receive events they do not need.
4. **Webhook extras and OAuth2 install**: edit/delete messages through the
   webhook URL, install a bot into a server with chosen permissions and
   command scopes.

Why first: this is the shortest path to a full bot ecosystem now that
webhooks, embeds, commands and interactions exist (the pieces listed under
"Already done" do not need a second build).

### Batch B: finish the community surface (about 2-3 days)

1. **Stage text chat**: a text channel tied to each stage or voice room.
2. **First-class thread browser**: a Threads view under a channel with
   archived threads, thread member list and per-thread notification setting.
3. **Announcement channels and crossposting**: follow a channel from another
   server and publish messages into it.
4. **Per-channel notification overrides**: all messages / mentions only /
   none / mute with expiry are done per server and channel; per-category
   defaults remain.
5. **Welcome screen extras**: a recommended channel, per-channel welcome cards
   and a guided setup checklist.

Why second: small visible parity items that need no new infrastructure.

### Batch C: SFU scale and Go Live (about 3-5 days)

1. Deploy LiveKit to one Fly region for staging and measure media capacity,
   latency and cost from [`SFU_VOICE_PLAN.md`](SFU_VOICE_PLAN.md).
2. Raise room and stage caps with SFU and keep mesh as the default for small
   calls; give mesh stage listeners a receive-only path.
3. Add Go Live video through the SFU, mixed SFU/mesh handling, server state
   reconciliation and multi-node SFU capacity.
4. Test camera and screen share with an active SFU in both web clients.

Why third: the browser transport, tokens, webhooks and server hooks are built;
capacity, Go Live, larger rooms and a staging deployment remain.

### Batch D: polish and trust (about 2 days)

1. **Moderation extras**: timeouts with a reason, scheduled unban, warning
   system, ban appeals inbox.
2. **Audit log improvements**: filters, search, before/after diffs, export.
3. Richer markdown (`<t:...>` timestamps, lists, code highlighting); message
   forwarding to server text channels is done (direct messages remain).
4. **Per-user soundboards** with a preview inside the picker and personal
   clips that play through the same server length check.
5. **Inbox tabs**: unread, mentions and scheduled in one Inbox page.

## Recommendation for the next batch

Finish the rest of **Batch A** (context menu commands and per-server command
permissions) or work on the next SFU step: larger rooms and stages, Go Live
video and multi-node capacity. The bot platform now has components, modals,
OAuth2 install, intents, resume and webhook message edit/delete. The SFU
browser transport is built in both web clients, and webhooks and server API
enforcement are built in both servers. The hosted instance stays on mesh voice.

## What still blocks a literal 1:1 clone

- Optional LiveKit SFU audio, webhooks and server API enforcement exist, but
  rooms still cap at 8 and stages at 16, and Go Live video through the SFU and
  multi-node SFU capacity are not built. The hosted instance stays on mesh.
- Bot gateway, components, modals, OAuth2 install, intents and webhook
  message edit/delete exist; no bot marketplace, reviews, paid bots, context
  menu commands or per-server command permissions yet.
- No stage text chat, announcement channels, full thread browser, per-category
  notification defaults, forwarding to direct messages or boosts.
- No native mobile apps or macOS/Linux desktop builds yet.
- Discord's scale, safety operations, localization and monetisation systems
  are much larger than a single batch; the roadmap lists them by phase.
