# Discord parity plan

Cove aims to match Discord's core servers, channels, voice and community
features for small groups. This page lists what is in place and what is still
missing. Parity is **not complete** yet: several Discord features below do not
exist in Cove. For the full gap list and the phased plan to get closer to a
1:1 clone, see [`DISCORD_1_1_ROADMAP.md`](DISCORD_1_1_ROADMAP.md).

## In place

| Area | What Cove has |
| --- | --- |
| Servers and channels | Invite codes, roles, categories, text, voice, stage and forum channels, per-channel permissions, server folders and drag order |
| Text chat | Edit, delete, reactions, reply threads, pins, search, mentions, markdown, attachments, GIFs, polls, saved messages, scheduled messages, drafts |
| Voice | Peer-to-peer voice rooms up to 8 people, **stage channels** (up to 16 people, up to 8 speakers, listeners muted, raise hand, invite to speak and move to audience), camera, screen share, noise gate, quality picker, push to talk, DM and group calls; optional LiveKit SFU audio in both web clients for server voice/stage and DM/group/hangout calls (`SFU_DM=1`), off on the hosted instance |
| Direct messages and friends | One-to-one and group DMs (up to 10), message requests, friend requests, blocking, reporting, calls |
| Moderation | Kick, ban, ban list, timeouts, audit log, AutoMod (keywords, invites, mass mentions, links; alert/block/timeout), admin two-factor rule |
| Community | Public server directory, tags, official servers, email invites, Discord import (channels, roles, emoji, messages where possible), server templates |
| Customisation | Avatars, profile banners, custom status, themes, backgrounds, server icons, custom emoji (with use counts, rename and reorder) |
| **Server banners** | Owner/admin upload a wide banner picture in Server settings → Overview; shown on the server settings card and saved on the guild payload |
| **Scheduled server events** | Events tab in Server settings and the server menu; title, description, start/end time, channel or external place, interested/going RSVPs with counts, edit and delete; audited (`event_create`, `event_update`, `event_delete`) |
| **Stickers** | Stickers tab in Server settings: upload static or animated stickers (up to 512 by 512 pixels and 1 MB, 30 per server), name, description, use counts, delete; composer sticker picker sends the sticker as a large picture message; audited (`sticker_create`, `sticker_update`, `sticker_delete`) |
| **Soundboard** | Soundboard tab in Server settings: upload short audio clips (MP3, OGG, WAV, M4A, WebM, FLAC; up to 10 seconds checked **on the server** from the audio header, 1 MB, 20 per server; headers that do not match the real audio frames, or a length of zero, are refused), preview, delete; the Soundboard picker in the voice stage and the call dock plays a clip for everyone in the voice room and shows who played what; audited (`sound_create`, `sound_update`, `sound_delete`) |
| **Onboarding and membership screening** | Onboarding tab in Server settings: up to 20 server rules and up to 5 join questions with 2–6 answers. When screening is on, a plain member must accept the rules and answer every question before posting, editing a message, creating or voting in polls, scheduling messages, creating forum posts, typing or joining voice; open tabs update live when the rules change, and a scheduled message due after a reset is dropped. Saving rules or questions clears earlier acceptances. Owner and admin accounts are exempt. Audited (`onboarding_rules`, `onboarding_questions`, `onboarding_settings`) |
| **Stage channels** | Create a stage from Server settings → Overview ("New stage") or the channel menu. The first person in an open stage is a speaker; later joiners are muted listeners. Listeners raise or lower a hand; raised hands form an ordered speaker queue (`Speaker queue · N`, positions `#1`, `#2`, ...), and anyone who can manage channels can invite a listener to speak (up to 8 speakers) from the queue or audience list, or move a speaker to the audience (muted). A raised hand keeps its place until it is lowered or the listener is moved to the stage. Seats, roles and queue times update live, including across machines. |
| **Welcome screen** | Server settings → Welcome turns on a member dialog with a description (up to 300 characters) and up to 8 featured channels with short notes (up to 120 characters). Members see channel links and Continue to server; dismissing it is remembered per account and server. Hidden channels are filtered for each member, changes update open tabs live (`guild:welcome`), and saves are audited (`welcome_update`). |
| **Incoming webhooks and embeds** | Server settings → Webhooks creates up to 10 incoming webhooks for text channels, shows the token URL once, rotates the token and deletes the webhook. `POST /api/webhooks/:id/:token` posts content and up to 10 embeds (title, description, link, colour, author, footer, image, thumbnail, timestamp, up to 25 fields) with optional username/avatar, using the maker's channel permissions or the owner's, rate limited and audited (`webhook_create`, `webhook_token`, `webhook_delete`). `PATCH` and `DELETE` on `/api/webhooks/:id/:token/messages/:messageId` edit or delete messages that webhook posted, under the same actor checks. Unsafe URLs are dropped. Chat renders embeds as cards; bot message send and interaction responses accept embeds too. |
| **Message forwarding** | The Forward action on a server channel message opens a searchable text-channel picker. The server checks access to the source, target send rights, timeout, screening and AutoMod, then copies content, embeds and files with a source snapshot (`forwardedFrom`). Chat shows "Forwarded from #channel in Server" above the copy; forwards send no new mention notices. Direct-message forwarding is not built. |
| **Notice choices and timed mute** | Server and channel notice choices support On, Mentions and Off. Channel overrides can reset to the server default or mute for 1 hour, 8 hours, 1 day or 1 week (`expires_at`). Expired mutes fall back to the server choice for pushes and bootstrap state. Per-category defaults are not built. |
| **Membership review queue** | With screening on, owners/admins turn on "Review new members before they can post". A member who accepts the rules and answers the join questions waits with a "Waiting for approval" screen, a chat banner and no composer. Server settings → Onboarding lists each pending request with the member's answers and Approve/Deny buttons; approval opens posting and sends a live notice, denial removes the member with a live notice and audit rows (`onboarding_approve`, `onboarding_deny`). Turning review off accepts waiting members; changing rules restarts pending requests. |
| Bots | Bot accounts, tokens, profiles, public bot directory, **bot gateway** on `/ws` (token auth, `bot:ready` with `sessionId` and `intents`, heartbeat, `resume` with missed-event replay, sequenced `MESSAGE_CREATE`/`UPDATE`/`DELETE` and `INTERACTION_CREATE` dispatches), **gateway intents** (messages `1`, interactions `2`, both `3`, none `0`) filtering dispatches and replay, **slash commands** with options/choices/autocomplete (`/api/bot/commands`), a `/` command picker with choice and autocomplete menus, **message components** (buttons and select menus on bot messages, component interactions, update-in-place responses), **modals** (one to five text inputs, targeted `modal:open`, `modal_submit` interactions, update-in-place answers), **OAuth2 install** (client id/secret, redirect URIs, `/oauth2/authorize` approval page, one-time code exchange for a 30-day Bearer token), one-time interaction responses that post as the bot, and embeds on bot messages and responses; see [`BOT_PLATFORM.md`](BOT_PLATFORM.md) |
| SFU voice | Optional LiveKit SFU in Node and Rust, off on the hosted instance. Join tokens, both web clients' SFU audio (server voice/stage, and DM/group/hangout calls with `SFU_DM=1`), per-region settings, LiveKit webhooks, Twirp admin calls (`UpdateParticipant`, `RemoveParticipant`, `DeleteRoom`) and fallback to the mesh are built. Stage listeners connect receive-only over SFU unless promoted. The Node React client keeps mesh camera and screen video while SFU carries audio; the Rust client stays SFU-only while connected, and its camera and screen share with an active SFU is not live-tested. See [`SFU_VOICE_PLAN.md`](SFU_VOICE_PLAN.md). |
| Platform | Web app, installable PWA, Windows app, self-hosting docs |

## Still missing for a 1:1 Discord clone

These are real gaps. They are listed in the order we plan to add them. The
full brainstorm with phases is in
[`DISCORD_1_1_ROADMAP.md`](DISCORD_1_1_ROADMAP.md).

1. **Bot platform depth**: webhooks (including message edit/delete), embeds,
   slash commands, components, modals, command choices/autocomplete, OAuth2
   install, gateway resume and intents exist, but user/message context menu
   commands, per-server command permissions and marketplace
   discovery/reviews/paid bots are still missing. See
   [`BOT_PLATFORM.md`](BOT_PLATFORM.md).
2. **Sticker packs and Nitro extras**: server stickers exist (static and
   animated pictures, sent as messages, up to 30 per server), but Discord-style
   global sticker packs, pack browsing and Nitro-only sticker packs do not.
3. **Threads list and announcement channels**: reply threads exist in a side
   panel; Discord's thread browser, announcement channels and crossposting do
   not. Stage text chat is also missing.
4. **Server levels and boosts**: boost tiers, extra upload limits, vanity URLs
   and role rewards. Not started; Cove uses paid account plans instead.
5. **Activities and embedded apps**: watch together, mini-games and the rich
   presence/activity API. Bots can post messages, but there is no activity SDK.
6. **Forum and thread extras**: tags on threads, forum media galleries and
   per-thread notification settings.
7. **Voice and video extras**: optional LiveKit SFU audio, webhooks and server
   API enforcement exist, but SFU room and stage cap increases, Go Live video
   through the SFU, multi-node SFU capacity, receive-only stage listeners on
   the mesh path (listeners join muted but still open a microphone sender),
   video backgrounds, stronger noise suppression, Go Live streaming and native
   mobile apps are missing. The soundboard covers server clips only; per-user
   soundboards and picker preview are not built.
8. **Nitro-style extras**: animated avatars/banners and profile effects,
   custom themes and global sticker/emoji packs. Larger uploads are already
   plan-based.
9. **Scale and operations**: SFU capacity, search at scale, localization and
   accessibility, native mobile push and advanced trust-and-safety tooling.

## Next feature batch

This batch landed **webhook message edit/delete**, **notice choices with
timed mute and reset** (On/Mentions/Off, 1 hour to 1 week mute, expired mutes
fall back) and **server channel message forwarding** with a source snapshot
and target checks. The brainstorm for the next batch is in
[`NEXT_BATCH.md`](NEXT_BATCH.md): context menu commands and per-server command
permissions; SFU room and stage scale and Go Live video; thread browser and
announcement channels.

The full list of what is done and what is missing stays in
[`DISCORD_PARITY.md`](DISCORD_PARITY.md).
