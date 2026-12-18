# Discord parity plan

Cove aims to match Discord's core servers, channels, voice and community
features for small groups. This page lists what is in place and what is still
missing. Parity is **not complete** yet: several Discord features below do not
exist in Cove.

## In place

| Area | What Cove has |
| --- | --- |
| Servers and channels | Invite codes, roles, categories, text, voice and forum channels, per-channel permissions, server folders and drag order |
| Text chat | Edit, delete, reactions, reply threads, pins, search, mentions, markdown, attachments, GIFs, polls, saved messages, scheduled messages, drafts |
| Voice | Peer-to-peer voice rooms up to 8 people, camera, screen share, noise gate, quality picker, push to talk, DM and group calls |
| Direct messages and friends | One-to-one and group DMs (up to 10), message requests, friend requests, blocking, reporting, calls |
| Moderation | Kick, ban, ban list, timeouts, audit log, AutoMod (keywords, invites, mass mentions, links; alert/block/timeout), admin two-factor rule |
| Community | Public server directory, tags, official servers, email invites, Discord import (channels, roles, emoji, messages where possible), server templates |
| Customisation | Avatars, profile banners, custom status, themes, backgrounds, server icons, custom emoji (with use counts, rename and reorder) |
| **Server banners** | Owner/admin upload a wide banner picture in Server settings → Overview; shown on the server settings card and saved on the guild payload |
| **Scheduled server events** | Events tab in Server settings and the server menu; title, description, start/end time, channel or external place, interested/going RSVPs with counts, edit and delete; audited (`event_create`, `event_update`, `event_delete`) |
| Bots | Bot accounts, tokens, profiles, public bot directory |
| Platform | Web app, installable PWA, Windows app, self-hosting docs |

## Still missing for a 1:1 Discord clone

These are real gaps. They are listed in the order we plan to add them.

1. **Stickers**: a sticker picker in the composer, sticker packs, static and
   animated stickers, and sticker rendering in messages. Custom emoji exist,
   but stickers do not.
2. **Soundboard**: upload sounds, play them into a voice room, and show who
   played what. There is no soundboard yet.
3. **Stage channels and audience controls**: speakers, listeners, request to
   speak, raise hand and moderator controls. Voice rooms are flat today.
4. **Onboarding and membership screening**: welcome screen, server rules that
   must be accepted before posting, and join questions. Cove has a welcome
   channel/message only.
5. **Server levels and boosts**: boost tiers, extra upload limits, vanity URLs
   and role rewards. Not started; Cove uses paid account plans instead.
6. **Activities and embedded apps**: watch together, mini-games and the rich
   presence/activity API. Bots can post messages, but there is no activity SDK.
7. **Bot marketplace and monetisation**: discovery, reviews, one-click install
   permissions and paid bots. Cove has a simple public bot directory only.
8. **Forum and thread extras**: Discord-style thread list, tags on threads,
   forum media galleries and per-thread notification settings.
9. **Voice and video extras**: video backgrounds, noise suppression beyond the
   current gate, Go Live streaming to many viewers, and native mobile apps.
10. **Nitro-style extras**: larger uploads (already plan-based), animated
    avatars/banners, profile effects, custom themes and sticker/emoji packs.

## Next feature batch

The next batch should complete stickers and the soundboard end to end: database
tables and migrations, upload and limits, API endpoints, server settings
management, composer pickers, message/voice rendering, feature checks and audit
log entries. After that, stage channels and onboarding are the next largest
parity gaps. This plan will be updated as each batch lands.
