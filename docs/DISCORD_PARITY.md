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
| Voice | Peer-to-peer voice rooms up to 8 people, **stage channels** (up to 16 people, up to 8 speakers, listeners muted, raise hand, invite to speak and move to audience), camera, screen share, noise gate, quality picker, push to talk, DM and group calls |
| Direct messages and friends | One-to-one and group DMs (up to 10), message requests, friend requests, blocking, reporting, calls |
| Moderation | Kick, ban, ban list, timeouts, audit log, AutoMod (keywords, invites, mass mentions, links; alert/block/timeout), admin two-factor rule |
| Community | Public server directory, tags, official servers, email invites, Discord import (channels, roles, emoji, messages where possible), server templates |
| Customisation | Avatars, profile banners, custom status, themes, backgrounds, server icons, custom emoji (with use counts, rename and reorder) |
| **Server banners** | Owner/admin upload a wide banner picture in Server settings → Overview; shown on the server settings card and saved on the guild payload |
| **Scheduled server events** | Events tab in Server settings and the server menu; title, description, start/end time, channel or external place, interested/going RSVPs with counts, edit and delete; audited (`event_create`, `event_update`, `event_delete`) |
| **Stickers** | Stickers tab in Server settings: upload static or animated stickers (up to 512 by 512 pixels and 1 MB, 30 per server), name, description, use counts, delete; composer sticker picker sends the sticker as a large picture message; audited (`sticker_create`, `sticker_update`, `sticker_delete`) |
| **Soundboard** | Soundboard tab in Server settings: upload short audio clips (MP3, OGG, WAV, M4A, WebM, FLAC; up to 10 seconds checked **on the server** from the audio header, 1 MB, 20 per server; headers that do not match the real audio frames, or a length of zero, are refused), preview, delete; the Soundboard picker in the voice stage and the call dock plays a clip for everyone in the voice room and shows who played what; audited (`sound_create`, `sound_update`, `sound_delete`) |
| **Onboarding and membership screening** | Onboarding tab in Server settings: up to 20 server rules and up to 5 join questions with 2–6 answers. When screening is on, a plain member must accept the rules and answer every question before posting, editing a message, creating or voting in polls, scheduling messages, creating forum posts, typing or joining voice; open tabs update live when the rules change, and a scheduled message due after a reset is dropped. Saving rules or questions clears earlier acceptances. Owner and admin accounts are exempt. Audited (`onboarding_rules`, `onboarding_questions`, `onboarding_settings`) |
| **Stage channels** | Create a stage from Server settings → Overview ("New stage") or the channel menu. The first person in an open stage is a speaker; later joiners are muted listeners. Listeners raise or lower a hand; anyone who can manage channels can invite a listener to speak (up to 8 speakers) or move a speaker to the audience (muted). Seats and roles update live, including across machines. |
| **Membership review queue** | With screening on, owners/admins turn on "Review new members before they can post". A member who accepts the rules and answers the join questions waits with a "Waiting for approval" screen, a chat banner and no composer. Server settings → Onboarding lists each pending request with the member's answers and Approve/Deny buttons; approval opens posting and sends a live notice, denial removes the member with a live notice and audit rows (`onboarding_approve`, `onboarding_deny`). Turning review off accepts waiting members; changing rules restarts pending requests. |
| Bots | Bot accounts, tokens, profiles, public bot directory, **bot gateway** on `/ws` (token auth, `bot:ready`, heartbeat, `MESSAGE_CREATE`/`UPDATE`/`DELETE` and `INTERACTION_CREATE` dispatches), **slash commands** registered by bots (`/api/bot/commands`), a `/` command picker in the composer, and one-time interaction responses that post as the bot; see [`BOT_PLATFORM.md`](BOT_PLATFORM.md) |
| SFU voice plan | Architecture, LiveKit recommendation, signaling, security, migration phases, cost and test plan in [`SFU_VOICE_PLAN.md`](SFU_VOICE_PLAN.md) (design only; voice is still a mesh) |
| Platform | Web app, installable PWA, Windows app, self-hosting docs |

## Still missing for a 1:1 Discord clone

These are real gaps. They are listed in the order we plan to add them. The
full brainstorm with phases is in
[`DISCORD_1_1_ROADMAP.md`](DISCORD_1_1_ROADMAP.md).

1. **Welcome screen**: there is a review queue for applicants and rule
   answers, but no welcome screen editor to pick the channels newcomers see
   first.
2. **Sticker packs and Nitro extras**: server stickers exist (static and
   animated pictures, sent as messages, up to 30 per server), but Discord-style
   global sticker packs, pack browsing and Nitro-only sticker packs do not.
3. **Threads list and announcement channels**: reply threads exist in a side
   panel; Discord's thread browser, announcement channels and crossposting do
   not.
4. **Server levels and boosts**: boost tiers, extra upload limits, vanity URLs
   and role rewards. Not started; Cove uses paid account plans instead.
5. **Activities and embedded apps**: watch together, mini-games and the rich
   presence/activity API. Bots can post messages, but there is no activity SDK.
6. **Bot platform depth and marketplace**: the gateway, slash commands and
   interaction responses exist, but message components, embeds, webhooks,
   OAuth2 install, gateway resume and marketplace discovery/reviews/paid bots
   are still missing. See [`BOT_PLATFORM.md`](BOT_PLATFORM.md).
7. **Forum and thread extras**: tags on threads, forum media galleries and
   per-thread notification settings.
8. **Voice and video extras**: SFU voice for large rooms, receive-only stage
   listeners (today listeners join muted but still open a microphone sender),
   video backgrounds, stronger noise suppression, Go Live streaming to many
   viewers, and native mobile apps. Stages cap at 16 people and 8 speakers
   because voice is a peer-to-peer mesh. The soundboard covers server clips
   only; there is no per-user soundboard or preview in the picker beyond the
   settings page player.
9. **Nitro-style extras**: animated avatars/banners and profile effects,
   custom themes and global sticker/emoji packs. Larger uploads are already
   plan-based.
10. **Scale and operations**: SFU capacity, search at scale, localization and
    accessibility, native mobile push and advanced trust-and-safety tooling.

## Next feature batch

This batch landed the **membership review queue** (review switch, queue with
answers, approve/deny, waiting gate and live notices), the **first part of the
bot platform** (gateway, heartbeats, message and interaction dispatches, slash
commands, composer picker, one-time interaction responses) and the **SFU
voice plan** ([`SFU_VOICE_PLAN.md`](SFU_VOICE_PLAN.md)). The brainstorm for
the next batch is in [`NEXT_BATCH.md`](NEXT_BATCH.md): webhooks, embeds and
message components, command choices, gateway resume; then the welcome screen,
stage talk-on queue and thread browser; then the SFU phase 1 spike.

The full list of what is done and what is missing stays in
[`DISCORD_PARITY.md`](DISCORD_PARITY.md).
