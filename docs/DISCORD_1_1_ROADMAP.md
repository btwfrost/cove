# Roadmap to a full 1:1 Discord clone

This is a brainstorm and a plan, not a promise. Discord is a large product made
by a company over many years: a web app, native mobile apps, a desktop app, a
voice and video network, a bot platform, an app directory, payments and a
trust-and-safety team. Cove cannot become a 100% copy in one batch. This page
lists every remaining area and orders the work so each step is useful on its
own.

The current list of what is done and what is missing is in
[`DISCORD_PARITY.md`](DISCORD_PARITY.md).

## What "1 for 1" means

A real 1:1 copy needs four kinds of parity at the same time:

1. **Feature parity**: every screen and control has a matching Cove feature.
2. **Behaviour parity**: the same limits, permissions, edge cases and defaults.
3. **Scale parity**: rooms with hundreds of listeners, many servers per person
   and fast search on large accounts.
4. **Ecosystem parity**: a public bot and app platform that other people build
   on, plus mobile apps on both stores.

Cove already matches Discord's core for small groups: servers, channels, roles,
text chat, forums, reactions, polls, voice rooms, DMs, group DMs, friends,
moderation, AutoMod, server events, banners, stickers, soundboard, stage
channels, membership screening with a review queue, and the first part of the
bot platform (gateway, slash commands, interaction responses). The gaps below
are real.

## Remaining areas

### 1. Voice, video and streaming

- **SFU voice** (Selective Forwarding Unit): the hosted instance and the mesh
  default run voice peer to peer, so a room holds 8 people and a stage holds 16
  with 8 speakers. Optional LiveKit SFU support now exists in both web clients
  for server voice, stages and DM/group/hangout calls (`SFU_DM=1`), with
  webhooks and server API enforcement. Still missing: larger SFU room and stage
  caps, Go Live video through the SFU, multi-node SFU capacity and a production
  SFU deployment.
- **Receive-only stage listeners**: SFU stage listeners connect receive-only
  and publish only when promoted. On the mesh path a listener joins muted but
  the browser still creates an audio sender.
- **Go Live / streaming**: one person streams video to a large audience, with
  one stream out and many viewers.
- **Noise suppression**: replace the current gate with WebRTC noise
  suppression or RNNoise, with a strength setting.
- **Video backgrounds and blur**: background replacement in the browser.
- **Screen share audio**: share tab or system audio with a shared screen.
- **Mobile screen share**: screen capture in a native phone app.
- **Per-user soundboard**: every person can upload their own clips, join
  multiple soundboard servers, and preview clips inside the picker.
- **Stage extras**: talk-ons, stage moderator roles, "request to speak" queue,
  Q&A panel, recording/notifications, stage chat channel tied to the stage.
- **Voice chat text channel**: a text room attached to each voice or stage
  channel.
- **Region selection** for calls and rooms.

### 2. Channels and messages

- **First-class threads**: Discord threads show as a list under a channel,
  with their own member list, tags, notifications and archive timer. Cove has
  reply threads in a side panel; a full thread browser is still missing.
- **Announcement channels and crossposting**: follow a channel from another
  server and publish messages into it.
- **Forum extras**: media galleries, per-thread notification settings, tag
  management from the post view, default sort and layout options.
- **Message forwarding** to another channel or DM.
- **Automatic link unfurls and richer embeds**: webhook and bot embed cards
  (fields, author, footer, image, thumbnail, timestamp) exist; automatic
  server-side unfurls for plain links with fields/oEmbed providers remain.
- **Timestamps, LaTeX and more markdown**: `<t:...>` timestamps, block math,
  subtext, headers, lists and code block highlighting.
- **Channel topics everywhere**, channel descriptions and channel banners.
- **Voice channel status**: a short text status on a voice channel.
- **Inbox and mentions tabs**: a dedicated inbox view with unread, mentions
  and scheduled tabs like Discord's.
- **Message components**: buttons, select menus, modals and autocomplete
  exist end to end; user/message context menu commands and multi-select menus
  are still missing.
- **Custom status presets**, quiet hours and scheduled status changes.

### 3. Servers and community

- **Community onboarding extras**: the welcome screen editor (description and
  up to 8 featured channels with notes) is built; a guided setup checklist,
  suggested channels and per-channel welcome cards remain.
- **Applicant direct messages**: the review queue approves or denies with a
  live notice, but staff cannot open a DM with an applicant before deciding.
- **Server levels and boosts**: boost tiers, extra upload limits, vanity URL,
  boost-only roles and perks, boost progress bar.
- **Server subscriptions and store channels**: paid roles and server
  monetisation (Cove uses account plans instead).
- **Discovery extras**: categories, featured servers, partner badges and
  verified server marks beyond the current directory and official list.
- **Community onboarding checklist** for new servers, "complete setup" tips
  and suggested channels.
- **Server templates gallery** and template sharing (Cove has templates; a
  public gallery is missing).
- **Guild applications and staff applications** built into a server.
- **Custom server tags**, pronouns fields and per-server profiles (avatar and
  bio per server).

### 4. Bots and the developer platform

- **Bot gateway extras**: the gateway, heartbeats, message dispatches, slash
  commands, webhooks, embeds, resume/session replay and intents exist
  ([`BOT_PLATFORM.md`](BOT_PLATFORM.md)); sharding and presence updates are
  missing.
- **Slash command extras and context menus**: options, choices, autocomplete
  and modals exist; user/message context menu commands and per-server command
  permissions are missing.
- **Message components and modals API**: buttons, selects, forms and
  autocomplete work end to end; multi-select menus are missing.
- **Webhook extras**: incoming webhooks (create, list, rotate, delete, post
  with content and embeds, optional name/avatar, edit/delete own messages with
  the URL) are built; threads/forum posts and signed follow-ups remain.
- **OAuth2 install flow**: install a bot into a server with chosen scopes
  (`bot`, `commands`) through `/oauth2/authorize` and exchange a one-time code
  for a 30-day token; per-server bot permissions are still missing.
- **Bot marketplace**: discovery, reviews, verification badges, categories,
  one-click install and paid bots.
- **Rich presence and activity SDK**: activities and live status on profiles.
- **Embedded apps and activity shelf**: watch together, mini-games and
  third-party activities in voice channels.
- **Command permissions and audit log filtering** for bot actions.

### 5. Customisation and expression

- **Global emoji and sticker packs**: shared packs, pack browsing, animated
  packs and Nitro-style packs.
- **Animated avatars and banners**: Discord gates these behind Nitro; Cove
  accepts animated GIFs already, so the gap is the pack store and effects.
- **Profile effects, nameplates and avatar decorations**.
- **Custom themes and "super themes"**, client themes sharing.
- **Soundboard packs** and sound sharing across servers.
- **Personal profile frames and badges**.

### 6. Trust, safety and moderation

- **Improved AutoMod**: smarter spam and raid detection, mention spam limits,
  per-channel keyword overrides and a rule dry-run mode.
- **Raid protection and lockdown**: freeze invites, auto-lockdown on join
  spikes, member verification gates.
- **Membership screening review** (see above) and age-restricted channels.
- **Mitigation tools**: server-wide slow mode, new-member chat limits
  (Cove already limits new public joins for a short time).
- **Moderation presets and timed roles** (temporary roles and permissions).
- **Better audit log**: filters, search, before/after diffs for more actions
  and export.
- **Timeouts with reasons and scheduled unban**, ban appeals, warning system.
- **Blocking everywhere**: blocking a person across DMs, friend requests and
  group invites (Cove has blocking in DMs and groups; a shared block list
  everywhere is still partial).
- **Safety center and reports inbox for users** with status updates.

### 7. Notifications, presence and messaging outside the app

- **Per-guild, per-channel and per-category notification overrides**: On,
  Mentions and Off plus timed mute with expiry exist per server and channel;
  per-category defaults remain.
- **Inbox** with unread, mentions and scheduled tabs.
- **Native mobile push** (APNs and FCM) once native apps exist.
- **Quiet hours / DND schedules** and custom status with auto-clear.
- **Notification sounds per server and per channel**.
- **Desktop overlay**, jump-to-message from notifications and unread badges
  on the OS taskbar.

### 8. Platforms and clients

- **Native iOS and Android apps**: push, calls, screen share and background
  voice; the PWA works today.
- **macOS and Linux desktop builds** with the same auto-update flow as the
  Windows app; signed Windows installers.
- **Global push-to-talk / keybinds** while the app is in the background.
- **Game overlay and rich presence client integration**.
- **Localization and accessibility**: translated UI strings, right-to-left
  layouts, screen-reader polish, live captions and transcription, reduced
  motion.
- **Better performance on large accounts**: virtualized lists, pagination and
  a smaller first-load bundle (Cove has a 275 KB gzipped budget).

### 9. Monetisation, accounts and business

- **Server boosts** and paid server perks.
- **Gift subscriptions** and localized pricing.
- **Nitro-equivalent bundle**: Cove Plus and Pro exist; a combined
  subscription with a bigger upload limit, global sticker packs and profile
  effects would match Nitro's shape.
- **Nitro-style features**: bigger uploads, HD streaming, custom emoji
  everywhere, profile themes.
- **Store and Quests** (Discord's rewards and game store experiments).
- **Connected accounts and profile connections** (GitHub, Steam, Twitch,
  etc.), plus an OAuth2 provider for third-party sign-in.
- **Passkeys** and hardware security keys (Cove has TOTP two-factor).
- **Teams and owned bot teams** for larger bot developers.
- **Compliance and safety tooling**: age assurance, legal hold, data-residency
  choices, DSA-style transparency reporting.

### 10. Infrastructure and operations

- **SFU and TURN capacity planning** across regions, with autoscaling.
- **Media CDN / object storage migration** for large files and video.
- **Search at scale** (dedicated index) and message retention policies.
- **Observability**: tracing, crash reports and real-user monitoring.
- **Multi-region write consistency** and faster failover.
- **Abuse scaling**: automated spam heuristics, trust scores and raid
  response runbooks.

## Suggested phases

| Phase | Focus | Why first |
| --- | --- | --- |
| 0 (done) | Stages, onboarding/screening, server-side sound length check | Closes two large community gaps with the current mesh design |
| 0.5 (done) | Membership review queue, bot gateway and slash commands, SFU voice plan | Review closes the screening loop; the gateway starts the ecosystem; the SFU plan makes the next voice step concrete |
| 0.6 (done) | Incoming webhooks and embeds, SFU join token minting, welcome screen, ordered stage speaker queue | Completes the webhook/embed basics, starts the SFU path with real tokens, and closes two visible community gaps |
| 1 | Announcement channels, threads list, per-channel notification overrides, channel topics everywhere, message forwarding, stage text chat | Small, visible parity items that do not need new infrastructure |
| 2 (part 1 done) | Bot platform: message components, command choices/autocomplete, gateway resume, modals, intents, OAuth2 install and webhook message edit/delete are in; context menu commands and per-server command permissions remain | Turns bots into real apps and unlocks the ecosystem |
| 3 | SFU scale: Go Live video, rooms over 8, stages over 16, receive-only stage listeners on the mesh path, noise suppression, larger soundboard limits (see [`SFU_VOICE_PLAN.md`](SFU_VOICE_PLAN.md); optional SFU audio and server hooks exist) | Removes the biggest scale limits and makes stages work for large audiences |
| 4 | Activities, embedded apps, bot marketplace, global emoji/sticker packs, boosts and subscriptions | Community and monetisation features that depend on the bot and voice work |
| 5 | Native mobile apps, macOS/Linux desktop, localization, accessibility | Wider reach and daily-use parity |
| 6 | Advanced safety (raid protection, appeals, age assurance), compliance, infrastructure at scale | Long-term trust and growth work |

## Near-term follow-ups after this batch

1. Bot platform: add user/message context menu commands and per-server command
   permissions (see [`NEXT_BATCH.md`](NEXT_BATCH.md)).
2. Community: add a thread browser, announcement channels and crossposting,
   stage text chat, forwarding to direct messages and per-category notice
   defaults.
3. Review queue: let staff open a DM with an applicant before approving or
   denying, and show a "rules accepted" badge in the member list.
4. Voice: the optional SFU browser transport, webhooks and server hooks are
   built in both clients and servers. Next are production SFU capacity, Go Live
   video, a receive-only path for mesh stage listeners and a stage cap above 16
   (see [`SFU_VOICE_PLAN.md`](SFU_VOICE_PLAN.md)).
5. Soundboard: add per-user soundboards and preview playback inside the
   picker; keep the server length check as the source of truth.
6. Keep this roadmap and [`NEXT_BATCH.md`](NEXT_BATCH.md) updated after each
   batch lands.

## How to read progress

Each batch updates [`DISCORD_PARITY.md`](DISCORD_PARITY.md): done items move to
the "In place" table, remaining items stay in the ordered gap list, and this
roadmap records the larger plan. A real 1:1 copy is a multi-year effort, not a
single change set.
