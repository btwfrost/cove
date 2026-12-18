# Next batch brainstorm

This is the brainstorm for the batch after membership review, bot gateway and
slash commands, and the SFU plan. It is ordered by impact per day of work.
Nothing here is a promise; the full map is in
[`DISCORD_1_1_ROADMAP.md`](DISCORD_1_1_ROADMAP.md).

## Already done in this batch

- **Membership review queue**: owners and admins turn review on after rule
  acceptance, see pending join requests with answers in Server settings →
  Onboarding, approve or deny them, and members see a waiting screen and
  banner until approved. Decisions are audited (`onboarding_approve`,
  `onboarding_deny`). Turning review off accepts waiting members; changing
  rules restarts pending requests.
- **Bot platform start**: bot gateway on `/ws` with `bot:ready`, heartbeat,
  `MESSAGE_CREATE` / `MESSAGE_UPDATE` / `MESSAGE_DELETE` dispatches,
  bot-registered slash commands (`/api/bot/commands`), command picker in the
  composer, `INTERACTION_CREATE` dispatches and a one-time response endpoint
  that posts as the bot. See [`BOT_PLATFORM.md`](BOT_PLATFORM.md).
- **SFU voice plan**: architecture, LiveKit recommendation, signaling,
  security, phases, cost and test plan in [`SFU_VOICE_PLAN.md`](SFU_VOICE_PLAN.md).
- **CI fix**: the UI soundboard test now uploads a real one-second WAV clip,
  so the server-side length parser accepts it and the full UI job passes.

## Candidate next batches

### Batch A: finish the bot platform core (about 2-3 days)

1. **Webhooks**: `webhooks` table, create/list/delete in Server settings →
   Integrations, `POST /api/webhooks/:id/:token` to post as the webhook name
   with avatar, token rotation, message edit/delete by webhook token, and
   audit rows. This unlocks GitHub/Twitter-style feeds without a gateway bot.
2. **Embeds and message components**: embed object on messages (title,
   description, colour, fields, footer, image, thumbnail, author) and buttons
   with interaction callbacks. Add a safe renderer in the chat message list.
3. **Command choices and autocomplete**: options in the command definition,
   required/optional flags, a picker prompt after `/name`, and
   `INTERACTION_AUTOCOMPLETE` dispatch.
4. **Gateway resume and intents**: session id, `resume` frame with missed
   event replay from a short Redis/DB buffer, intent bitmask so bots do not
   receive events they do not need.

Why first: this is the shortest path to a useful bot ecosystem and builds
directly on the gateway and interactions that just landed.

### Batch B: finish the community surface (about 2-3 days)

1. **Welcome screen editor**: choose channels newcomers see first with short
   descriptions and a recommended channel; show it to new members before the
   rules gate.
2. **Stage talk-on queue and stage text chat**: listeners request to speak in
   a queue visible to moderators; a text channel tied to each stage or voice
   room.
3. **First-class thread browser**: a Threads view under a channel with
   archived threads, thread member list and per-thread notification setting.
4. **Announcement channels and crossposting**: follow a channel from another
   server and publish messages into it.
5. **Per-channel notification overrides**: all messages / mentions only /
   none / mute with expiry, plus per-category defaults.

Why second: small visible parity items that need no new infrastructure.

### Batch C: SFU phase 1 spike (about 3-5 days)

1. Deploy LiveKit on one Fly region with a test app and run the phase 0
   checks from [`SFU_VOICE_PLAN.md`](SFU_VOICE_PLAN.md).
2. Add SFU join token minting with an `SFU_DM` feature flag for DM and group
   calls; client transport abstraction with mesh fallback.
3. Add SFU webhook verification and kick/ban/timeout eviction calls.
4. Then stage receive-only listeners and raise stage caps.

Why third: biggest infrastructure item; do the spike before committing to
self-hosted capacity in every region.

### Batch D: polish and trust (about 2 days)

1. **Moderation extras**: timeouts with a reason, scheduled unban, warning
   system, ban appeals inbox.
2. **Audit log improvements**: filters, search, before/after diffs, export.
3. **Message forwarding** and richer markdown (`<t:...>` timestamps, lists,
   code highlighting).
4. **Per-user soundboards** with a preview inside the picker and personal
   clips that play through the same server length check.
5. **Inbox tabs**: unread, mentions and scheduled in one Inbox page.

## Recommendation for the next batch

Take **Batch A (bot platform core)** and **Batch B items 1-2 (welcome screen,
stage talk-on queue)** together. They build on the code and data model from
this batch, give visible community progress, and avoid touching the voice
transport until the SFU spike (Batch C) is measured.

## What still blocks a literal 1:1 clone

- SFU voice is planned, not built: rooms still cap at 8, stages at 16.
- No webhooks, embeds, components, OAuth2 install, bot marketplace or
  gateway resume yet.
- No welcome screen, announcement channels, full thread browser or boosts.
- No native mobile apps or macOS/Linux desktop builds yet.
- Discord's scale, safety operations, localization and monetisation systems
  are much larger than a single batch; the roadmap lists them by phase.
