# Cove

**Cove is a hosted chat and voice service, and an open source app you can run yourself.** Use the hosted instance at the address in `SITE_ORIGIN` for free: servers, channels, reactions, presence and peer-to-peer voice rooms, in one small web app. The official instance is <https://covevoice.com>. The code is MIT licensed, so you can also read it, change it and host your own copy.

| | |
| --- | --- |
| Use Cove (hosted) | The official instance is <https://covevoice.com> — free, no install and no server to run. A self-hosted copy uses its own `SITE_ORIGIN`. |
| Create an account | <https://covevoice.com/app?mode=register> on the official instance |
| Source code | <https://github.com/btwfrost/cove> |
| Self-hosting | [Docker, manual and Fly.io guide](docs/SELF_HOSTING.md) |
| Contributing | [CONTRIBUTING.md](CONTRIBUTING.md) |
| Issues and reports | <https://github.com/btwfrost/cove/issues> |
| Rules · Terms · Privacy | [/rules](https://covevoice.com/rules) · [/terms](https://covevoice.com/terms) · [/privacy](https://covevoice.com/privacy) |
| Private message to the operator | <https://covevoice.com/contact> or support@covevoice.com |
| Status | <https://covevoice.com/status> |
| Download page | <https://covevoice.com/download> — reads the newest installer and its size from `desktop/builds` |
| Windows app | [Download the Windows installer](https://covevoice.com/download/windows) (x64, 117 MB). Install it once; after that the app updates itself. |
| Rust Preview (optional) | [Download Cove Rust Preview](https://covevoice.com/download/rust) — optional side-by-side Rust build. It installs alongside the standard app as **Cove Rust Preview** and updates itself on its own channel. |

The hosted service is the main product. The project owner runs it, and the same code is public. Self-hosting is the optional second path for people who want their own copy; see the [self-hosting guide](docs/SELF_HOSTING.md).

## Use Cove

1. Open the hosted instance. The official one is <https://covevoice.com>; a self-hosted copy uses its own `SITE_ORIGIN`.
2. Make a free account with a username and a password. No phone number and no card.
3. Name your server, send one invite, and talk in a text channel or a voice room.

The browser works on a phone and a computer. The optional [Windows app](https://covevoice.com/download) uses the same account. Hosted Cove is free to use, with optional Plus and Pro plans that add more servers and a profile badge. There is no Nitro.

![Cove chat](docs/app.png)
![Direct messages and friends](docs/direct-messages.png)
![Member list with roles](docs/member-menu.png)

## Open source and self-hostable

- **Hosted first:** most people should use the hosted instance at `SITE_ORIGIN` (the official one is <https://covevoice.com>). It needs no install, no database and no server work. The rest of this section is for people who want their own copy.
- **Licence:** MIT (see [LICENSE](LICENSE)). Keep the copyright notice and you may use, change and share the code.
- **Everything is public:** `server/`, `src/`, `deploy/`, `scripts/`, plus `Dockerfile`, `compose.yaml` and `fly.toml`. There is no closed part, and self-hosting the code has no paid tier.
- **Self-hosting:** [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md) covers Docker Compose, a manual Node/Postgres install, and Fly.io. It includes the operator account, HTTPS, TURN, email, backups and upgrades. [Backups and the restore drill](docs/RESTORE.md), [pictures in R2](docs/R2.md) and [staging](docs/STAGING.md) have their own steps. The same code runs the official instance and your own.
- **Hosted service:** the owner runs the instance at `SITE_ORIGIN`. The official one is `covevoice.com`. A self-hosted copy is independent; its operator chooses the rules, the data location and the limits.
- **Take part:** bugs about the code are welcome as issues at <https://github.com/btwfrost/cove/issues>. Read [CONTRIBUTING.md](CONTRIBUTING.md) before a pull request. Pull requests are read but not always merged, because the owner keeps the live instance on one known state.
- **Brand:** the MIT licence covers the code, not the Cove name or logo. The name and logo identify the official instance. A public self-hosted copy should use its own name and logo unless you have permission, and must not present itself as the official service.
- **No domain is hardcoded:** the origin comes from configuration, so the code is not tied to `covevoice.com`.

## Features

- Servers with invite codes and roles: the owner can make a member an admin (or take it back), hand over the server, and remove people; admins can manage channels and remove members but never change roles. Rename, colour, delete. The server rail supports Discord-style folders, drag-and-drop order and right-click or long-press actions, saved to the account so it follows every device.
- Appearance that follows the account: the theme, background picture or link and dim level are saved on the server and shown on the web app, the Windows app and a phone. The server rail order and folders are saved in the same way.
- Umami analytics: the app shell and server-written pages load a deferred Umami script from `stats.pastesite.com` (website id `071867d9-8de3-4ec1-8593-5a9db9e37913`). It counts page views without cookies or advertising. The content security policy allows that host; the privacy notice and terms describe it. A self-hosted copy does not load it unless `COVE_ANALYTICS=on` is set; the official host `covevoice.com` turns it on by default.
- A public server directory at `/servers`: anyone can browse the servers that their owners chose to list and join one without an invite. Joins are capped per server and per address, and a person who just joined waits five seconds between channel messages for fifteen minutes. A server is private until its owner turns the listing on, and the listing shows only the name, icon, short description, tags and member count.
- Tags and official servers in the directory: a listed server carries up to three tags from a fixed list (gaming, music, tech, art, study, sports, community, voice), the page filters by one, and servers the operator runs appear first. Each listed server also has a page at `/servers/<id>` with its name, note and member count, and the sitemap lists it so a search engine can read it.
- Invite people by email: an owner or admin types an address, Cove sends a one-use link, and the link works after sign-in or account creation. Pending invitations are listed in the server's Invites tab and can be cancelled. `npm run seed:official <username>` fills the directory with four official servers for a topic; run it again to refresh their text and tags.
- Text channels: live messages, edit, delete, reactions, unread badges, typing indicator, Discord-style markdown (bold, italic, underline, strike-through, spoilers, quotes, headings, lists, code and masked links), links, `@name`, `#channel`, and custom emoji: an owner or admin adds pictures in Server settings → Emoji, then anyone types `:name:` to show one. The emoji list can rename, reorder and count uses, and a Discord import copies the emoji too.
- Forums: make a forum channel from the channel menu or Server settings. Posts have a title, body and tags chosen from the tags set for the channel (or up to three free tags when the channel has none), with tag filters and Active/New sorting. Replies live inside the post. Authors can edit the title, tags and body; staff can pin and lock a post. Forums show unread badges like text channels.
- Message requests: people who share a server but are not friends can send a message request with one opening message. The recipient sees it under Message requests and can accept, decline, or accept by replying. Until accepted, the sender cannot send more, call or add people. Declining removes the conversation and stops that sender from asking again; pending requests add no unread count or sound.
- Server nicknames: the owner or an admin can set a nickname for any member except the owner, and each person can set their own. The nickname applies only in that server and appears in messages, replies, the member list, profiles, search and mention matching; clear it to return to the account name.
- AutoMod: Server settings has an AutoMod tab with up to 25 rules for keywords, invite links, mention counts or links, each set to alert, block or timeout. Owners, admins, managers and bots are exempt. Rules also check edited messages, forum posts and post titles, and the most serious matching rule wins. Timeouts remove the member from voice, and alerts, blocks, timeouts and rule changes go to the audit log.
- Link previews: the first web link in a message shows a small card with title, description, site name and picture. The server fetches it with private and local addresses blocked, redirects rechecked, size and time caps, a cache, and a same-origin picture proxy that only serves images from a fresh cached preview.
- Polls: the bar-chart button in the message box opens a poll builder with a question, 2 to 10 answers and a length from one hour to one week (or no end time). One vote per person: click another answer to move the vote, or the same one to remove it. Vote counts and bars update live, other people do not see your choice, a closed poll locks voting, and the question stays searchable and replyable.
- Server events: Server settings → Events (or the server menu → Events) lists upcoming events. Owners and admins can create an event with a title, description, start and end time, and either a server channel or an outside place, then edit or delete it. Members can mark themselves interested or going, and counts update. Event changes go to the audit log.
- Server banners: owners and admins can upload a wide banner picture in Server settings → Overview. Server banners use their own upload kind, so they do not replace a personal profile banner. See [`docs/DISCORD_PARITY.md`](docs/DISCORD_PARITY.md) for what is still missing from Discord.
- Stickers: Server settings → Stickers lets an owner or admin upload static or animated sticker pictures (up to 512 by 512 pixels and 1 MB, 30 per server) with a name and description. The sticker button in the message box sends a sticker as a large picture on its own. Sent stickers keep their picture if the sticker is later deleted, and sticker changes go to the audit log.
- Soundboard: Server settings → Soundboard lets an owner or admin upload short audio clips (MP3, OGG, WAV, M4A, WebM or FLAC, up to 1 MB and 20 per server). The server reads the audio file header and refuses clips longer than 10 seconds, or with a length it cannot read or that does not match the file bytes, before it stores them; the settings page shows the same hint. In a server voice room or stage the Soundboard button in the voice stage and the call dock plays a clip for everyone in the room and shows who played it. Sound changes go to the audit log.
- Stage channels: create a stage from Server settings → Overview, the plus button in the Stage channels group, or a category menu. The first person in an open stage is a speaker; later joiners are muted listeners with Raise hand and Lower hand. Raised hands form a first-come, first-served speaker queue shown as `Speaker queue · N` with positions (`#1`, `#2`, ...) for everyone in the stage; raising again keeps the same place, lowering a hand or moving to the stage leaves the queue. Anyone who can manage channels can invite a listener to speak from the queue or the audience list, or move a speaker to the audience (muted). Up to 8 speakers and 16 people in a stage. Stages sit in their own sidebar group.
- Server onboarding and screening: Server settings → Onboarding holds up to 20 rules and up to 5 join questions with 2–6 answers. When "Require members to accept the rules" is on, a plain member must accept the rules and answer every question before posting, editing a message, creating a poll or voting, scheduling a message, making a forum post, typing or joining voice; a welcome dialog opens on entry and a banner replaces the message box until then. Open tabs update live when the rules change. Saving rules or questions clears earlier acceptances, a scheduled message due after a reset is dropped, and owner/admin accounts are exempt. Changes go to the audit log.
- Membership review queue: with screening on, owners and admins can turn on "Review new members before they can post". A member who accepts the rules and answers the questions then waits on a "Waiting for approval" screen with a banner and no composer. Server settings → Onboarding lists each join request with the member's answers and Approve/Deny buttons; approval opens posting with a live notice, denial removes the member with a live notice, and both decisions go to the audit log (`onboarding_approve`, `onboarding_deny`). Turning review off accepts waiting members; changing the rules restarts pending requests.
- Welcome screen: Server settings → Welcome turns on a welcome dialog with a description (up to 300 characters) and up to 8 featured channels, each with a short note. Members see the dialog with channel links when they open the server, choose Continue to server or a channel to dismiss it (saved for that account and server), and see later changes live. The server filters hidden channels for each member. Changes go to the audit log (`welcome_update`).
- Bot gateway and slash commands: a bot connects to `/ws` with its token, receives `bot:ready` with its intents mask and a resume session, answers heartbeats, gets sequenced `MESSAGE_CREATE`/`UPDATE`/`DELETE` dispatches for channels it can view, and can resume with `resume` to replay missed events. Gateway intents (`1` messages, `2` interactions, `3` both, `0` none) filter live dispatches and replay. Bots register up to 25 slash commands with options, static choices or autocomplete via `PUT /api/bot/commands`; the composer shows a command picker when you type `/` and choice or autocomplete menus after `/name `. Actions on bot messages (buttons and select menus) arrive as component `INTERACTION_CREATE` events; a bot answers an interaction once with `POST /api/bot/interactions/:id/respond`, posting a message or editing the original message with `updateMessage: true`. A bot can also answer with a modal form; the app shows the fields, sends the values back and dispatches a `modal_submit` interaction. Every bot is an OAuth2 client with a client secret, redirect URIs and an install page at `/oauth2/authorize`; server managers approve the install and the bot swaps a one-time code for a Bearer token. Bot messages and interaction responses accept embeds and components. The current protocol is in [`docs/BOT_PLATFORM.md`](docs/BOT_PLATFORM.md); context menu commands, per-server command permissions and a bot marketplace are still missing.
- Incoming webhooks and embeds: Server settings → Webhooks creates up to 10 webhooks per server for a text channel, shows the token URL once, rotates the token and deletes the webhook. `POST /api/webhooks/:id/:token` posts as the webhook name with an optional username and avatar, content and up to 10 embeds (title, description, http(s) link, colour, author, footer, image, thumbnail, timestamp, up to 25 fields). Unsafe links and bad payloads are dropped or refused; the post runs with the maker's channel permissions (or the owner's if the maker left), is rate limited and audited (`webhook_create`, `webhook_token`, `webhook_delete`). Chat renders embeds as colour-edged cards. The webhook URL can edit (`PATCH`) or delete (`DELETE`) `/api/webhooks/:id/:token/messages/:messageId` for messages that webhook posted, under the same actor checks; context menu commands and per-server command permissions are still missing.
- SFU token minting: [`docs/SFU_VOICE_PLAN.md`](docs/SFU_VOICE_PLAN.md) gives the plan for moving voice from the peer-to-peer mesh to a LiveKit SFU. `POST /api/channels/:channelId/voice/sfu-token` mints a two-hour HS256 LiveKit-compatible join token when `SFU_URL`, `SFU_API_KEY` and `SFU_API_SECRET` are set (16+ characters for the secret), after the normal view, screening and timeout checks; stage listeners get `canPublish: false`. The endpoint returns `503` when SFU settings are missing. The browser still uses mesh voice today. The brainstorm for the next batch is in [`docs/NEXT_BATCH.md`](docs/NEXT_BATCH.md).
- Saved messages: the bookmark on a message keeps it in a private list, and the bookmark in the channel header opens that list from any server or direct message. The list has a search box. A deleted message leaves the list too.
- Direct messages and friends: find people by username, send a friend request, accept it, then talk one to one with delivery, edit, delete and unread counts. **Online** means their app is connected right now; a status you saved earlier never makes you look online.
- Voice calls in a direct message: the phone button in the DM header rings the other person, with a call strip, a timer, mute, a camera, screen share and ignore. A small quality dot shows the real round-trip time, packet loss and jitter when you hover it. A call is only open to the two people in that conversation. A direct call shows a camera and a shared screen at the same time, one above the other. A hangout has the same camera, screen share, microphone and leave controls.
- Voice rooms: one click to join, mute, deafen, leave, live speaking rings, participant list, 8 people per room, a **camera**, and **screen share** with a picture window for every shared screen. A person can show a camera and a screen at the same time; each track carries its name, so every picture lands in the right window. Camera options pick a device, swap the front and back camera on a phone, and set the mirror.
- Noise gate and a voice quality picker (24, 32 or 48 kbps) in Account.
- Replies and threads: reply to any message, see the quoted line, and open `N replies` in a 340 px panel on the right with its own composer. Reply counts update live.
- Pinned messages: an owner or admin can pin a channel message, see it in the pinned panel and unpin it. Up to 50 per channel; a deleted message loses its pin.
- Slow mode per text channel (off, 5, 10, 30 or 60 seconds) and an old-message limit per server (off, 30, 90 or 365 days).
- Moderation: owners and admins can time a member out for a set period, ban and unban them with a reason, and read an audit log of role, channel and membership changes. A timeout lets the person read but blocks posting, reactions, typing and voice, and it stays in force if they leave and rejoin.
- Right-click a channel for open, mark as read, copy link, rename, slow mode, edit and delete; right-click a person for message, mention, copy username and report. Long-press does the same on a touch screen.
- Message search in Ctrl K over a year of messages you can read, with arrow keys and Enter; the magnifier in a channel header searches only that channel.
- Message forwarding: the Forward action on a server channel message opens a searchable text-channel picker. It checks access, send rights, timeout, screening and AutoMod in the target channel, copies text, embeds and files with a source snapshot, and shows "Forwarded from #channel in Server" above the copy. Forwards do not send new mention notices.
- A push when someone says `@yourname` in a channel and you have no tab open. Direct messages, pictures, calls and mentions all wake a closed app.
- Pictures, short MP4/WebM clips and other files in channel and direct messages. A picture or clip shows in place; any other file up to your plan's limit (10, 20 or 30 MB) becomes a download card with its name and size, served only to people in that conversation. Up to five files go in one message, picked together or dropped on the message box. A PDF opens in a reader (after checking its file signature) and a text file opens in place; every file also downloads. A Giphy GIF link on its own line shows in place; other GIF links stay clickable links, so a message cannot load an unknown host.
- A "Get started" checklist for a new account: picture, first message, a voice room, a community and an invitation for a friend. It hides itself when done or on request.
- A mentions inbox and a notice choice for each server and channel: On, Mentions or Off. A channel override can be reset to the server default, or muted for 1 hour, 8 hours, 1 day or 1 week; an expired mute falls back to the server choice. A muted channel sends no phone notice, sound or popup, but its unread count still works.
- Group voice in Hangouts: up to eight people in a hangout talk together, with mute, camera, screen share and leave in the same window. The camera and the screen show together in the hangout.
- Group direct messages: up to 10 friends in one named conversation. Any member can rename the group, add friends, remove people, or leave; adding a friend to a one-to-one conversation turns it into a group and keeps its history. Messages, mentions, typing, unread counts, saved messages, search and attachments work for every member, and a removed member loses access to the conversation and its files. A group call rings every other member and carries audio, video and screen share for everyone who joins (up to 10); ignoring a ring only dismisses it locally, and one person leaving keeps the call open for the rest. Group safety controls let any member report the group, report or block a person, view profiles (even without a friendship), or leave. Blocking someone removes them from every group you share, takes them out of that group's call, and stops them being added back.
- Paid plans change what people feel: Free keeps 10 MB uploads and one year of search, Plus gives 20 MB and three years, Pro gives 30 MB and every message.
- A public `/import` page explains how to move a Discord server, with the six steps, the limits and what does not come over yet.
- An installable phone app: manifest, home-screen icons, safe-area padding and a short iPhone hint.
- Custom status: pick an emoji and write up to 128 characters in the status menu. It follows the account, updates live for other people, and shows under the name in the member list, profile card and user panel.
- Discord-style layout and look: server icon rail, channel sidebar, member list, chat, friends and direct messages, plus the default flat grey and blurple **Discord Dark** theme. Other themes (Deep space, Aurora, Sunset, Ember, Forest, Candy, Noir and See-through) add a custom background picture or link and a dim control. The choice is kept on the device.
- Donate, Plans and Support are separate pages. Account settings lists what Free, Plus and Pro include; the ? button opens help only.
- First-week counters in the operator inbox: visits, accounts, active people, joins, first messages and invites, with no name, address or message stored.
- Up to four official servers on the home page, each linked to its public page.
- An emoji picker beside the message box: about 180 characters in seven groups, search by name, arrows and Enter.
- GIF search beside it. It needs a free Giphy key in `GIF_API_KEY` on the server; without one the panel says so and a GIF link still works.
- A live microphone meter in a voice room and a **Test your microphone** card in Account.
- Screen share inside a direct-message call, with the same picker as a voice room.
- Server setting: **Require two-factor for admins**. The owner turns it on; an admin without two-factor is refused on kick, channel delete and role change until they turn it on.
- A downloadable people list for the operator: `/api/admin/users.csv`, linked on the operator inbox.
- Account data in Settings → Account: **Download a copy** writes a JSON file with the account, its servers and the messages it wrote, and **Delete account** removes the account after the password and the typed word DELETE. A server owner must delete or hand over every server first, and the operator account cannot be deleted this way.
- Voice says whether a relay is configured, and a call that cannot connect shows the reason with a **Try again** button. On a phone, Account explains how to add Cove to the Home Screen, with the browser's install button on Android.
- Notices when Cove is closed, through the browser push service.
- Call sounds: a chime when you join or someone drops into your room, and a soft tick for new messages. Made in the browser, no files to download, and you can switch them off in Account.
- Presence: online, away, do not disturb, invisible.
- Two-factor sign-in: any authenticator app, six digits, plus eight one-time two-factor recovery codes.
- Account recovery codes for a forgotten password: eight single-use codes, made in Settings → Account with the current password and two-factor when it is on. They work without an email address, are stored as hashes, and a successful reset removes the whole set and every saved session.
- Profile pictures and banners, plus a server icon and a server banner: PNG, JPEG, WebP or GIF, so animated avatars work. Pictures are cropped and shrunk in the browser before they are sent.
- Customisation: accent colour and a short bio, saved to your account.
- User settings as a full page with tabs: Profile (picture, banner, name, status, bio), Account (accent colour, call sounds, updates), Security (two-factor, sign out) and Legal and about (where the data sits, links).
- Bot profiles: the owner can change a bot's display name, bio, picture and banner from `/bots`, and a write-scoped token can do the same through `PATCH /api/bot/me`. A bot with a short description can be published to `/bots/directory`, and its owner can turn the listing off at any time. Bot pictures use their own media kinds, so they do not replace the owner's personal avatar. Database usage is tracked in [`docs/DATABASE_USAGE.md`](docs/DATABASE_USAGE.md).
- Server settings as a full page with tabs: overview (name, icon, colour, public-directory switch, New stage), roles and what each one may do, a member list where the owner changes roles or hands the server over, invite codes with join counts, revoke and rotate, events, stickers, soundboard, onboarding, and a danger zone.
- Made roles colour the name of their holder in the member list and in messages.
- Private contact page for a data request, a rules question or a security report. Only the operator can read it. Mail to support@, reports@, abuse@, privacy@, security@ and legal@ at covevoice.com reaches the operator through Cloudflare Email Routing. Other addresses at the domain are currently dropped by the catch-all rule.
- Made roles: the owner can make up to 20 roles with chosen colours and permissions (send messages, react, invite, manage channels, mention everyone) and give them to members, on top of the fixed owner/admin/member roles.
- Written pages at `/about` (what Cove is, who runs it, why voice is cheap), `/faq` (ten questions on cost, privacy, voice and the Windows app) and `/download` (the one Windows installer, the size, the SmartScreen note and three questions). The server sends them as plain HTML with their own title, description and question-and-answer data, so a search engine reads them without running the app.
- Status page at `/status`: app, database, open connections, voice rooms and peer health (answering peers, voice seat drift, peer errors and duplicate events, counts only), refreshed every minute. Account and message counts come from the last server start, so the public status poll never wakes the database.
- Operator inbox at `/admin`: every report with the reporter, the target, the reason, the note and a handled button, plus the private contact messages and the public directory, where any listed server can be removed without owner access. A removed server stays blocked until the operator restores it, so its owner cannot list it again in the meantime. Safety tabs can search all servers and take one down, delete a reported channel or direct message, search people and suspend or restore an account with a reason and a length, and read the private audit log of every operator action. Each action and its audit row commit together, so a failed audit write changes nothing. A suspended account cannot sign in, keep a session, post, send a scheduled message or use a bot token. Operator-owned servers cannot be taken down. Only the operator account can open it; everyone else gets 403.
- Updates inside the Windows app: it checks 15 seconds after start, every hour and when the window gets focus after an hour, downloads the new build in the background and offers **Restart now**. The Cove menu has **Check for updates**. No second installer download.
- Ctrl K quick switch, member list, phone and small-screen layout.
- Dialog keyboard focus: while a dialog is open, Tab and Shift+Tab stay inside it, Escape closes it, and focus returns to the control that opened it. This covers modal dialogs, profile cards, the side panel and attachment previews.
- A person who is offline, or known only from an old answer from a slow place, shows **Last seen …** with a grey dot in the member list, the profile card and a direct conversation. The label uses the server clock, so a wrong computer clock does not change it. A reload starts with no invented time.
- Reporting: a Report button on every message and in every conversation, seven reasons, an optional note, a private report log for the operator, and a 5-per-hour limit so the button cannot be used to flood.
- Windows desktop app in `desktop/`: an Electron window with a loader animation, locked to the site's origin, with microphone and camera access for voice, calls and notices only. One installer sits in `desktop/builds/` (Git LFS). After that first install, `electron-updater` reads `desktop/builds/latest.yml`, downloads the new build and swaps it on restart; the Cove menu has **Check for updates**.
  - The app is currently **unsigned**, so the first install asks SmartScreen for **More info → Run anyway**. Later updates come from this repository, not from a store. Signing options and the cheap route (SignPath Foundation, then Certum Open Source at €49/year) are in [`docs/CODE_SIGNING.md`](docs/CODE_SIGNING.md). When a certificate exists, set `CSC_LINK` and `CSC_KEY_PASSWORD` for the build; `electron-builder` signs the installer, and no key is committed. The policy for a signing application is [`CODE_SIGNING_POLICY.md`](CODE_SIGNING_POLICY.md).
  - A new release means: raise the version in `desktop/package.json`, run `npm run dist`, and copy the new exe, its `.blockmap` and `latest.yml` into `desktop/builds/`. Cove Rust Preview releases use the signed manual workflow in [`docs/CODE_SIGNING.md`](docs/CODE_SIGNING.md) and the rolling `rust-latest` feed.
- Error boundaries: a broken view shows a retry card instead of a blank page.

## Security

Report a vulnerability privately as described in [`SECURITY.md`](SECURITY.md).

A picture or clip sent in a chat needs a signed-in member of that channel or that conversation; a face, banner or icon stays public. A custom emoji needs a signed-in member of the server that owns it. Uploads are typed from their bytes, not their name. `npm run check:security` boots the app on a free local port and asserts 28 cases: the operator inbox answers 401 signed out and 403 to a member, an outsider cannot read or write a DM or another server's channel, an upload with the wrong bytes is refused, an oversized upload is refused before its bytes are read, HTML stays text, slow mode covers file-only messages, the admin two-factor rule covers retention and slow mode, the session cookie is `HttpOnly` and `SameSite`, the token dies and the open socket closes on sign-out, public helpers revalidate, public CSS caches only its exact content version, signed-in plans stay private, and six security headers are present on `/` and `/plans`. It runs in CI.

## Checks on every push

`.github/workflows/ci.yml` runs on each push and pull request to `main`: typecheck, build, a first-load budget (scripts and styles must stay under 275 KB gzipped, one file under 155 KB), the smoke checks against a Postgres service, the security and regression checks, the feature and seed checks, the billing checks (`npm run check:billing`), the versioned migration checks (`npm run check:migrations`), the R2 backup checks (`npm run check:r2-backup`), a parse check of the desktop files, and a check that every local link in this README points at a real file. `scripts/indexnow.mjs` asks Bing and its partners to read the site now; Google is asked through the submitted sitemap.

## What it costs

**For people who use Cove: free.** Cove is free to use, with optional Plus and Pro plans that add more servers and a profile badge. There is no Nitro.

The hosted instance runs one small Fly machine (`shared-cpu-1x`, 256 MB) in Virginia (`iad`), beside Neon Postgres in US East (`aws-us-east-1`). That keeps database reads on the same coast as the app, plus a yearly domain and any traffic above the small current amount. Cloudflare is on the free plan, and Cloudflare TURN is optional at this size. Pictures live in the database, so there is no bucket or CDN bill. Voice is peer to peer and the API only passes small setup messages, so a long call adds no per-minute cost.

## How voice stays cheap

Voice is **peer to peer over WebRTC**. The server only passes small setup messages (offers, answers, ICE). Audio never goes through it, so there is no per-minute bill and the delay is one hop, not two. A room holds 8 people because each browser sends its audio to the other seven.

When two networks block the direct path, a TURN relay is needed. Cove asks Cloudflare for a short-lived relay credential when the operator has set one, and otherwise runs peer to peer.

## Search engines

The service worker at `/service-worker` keeps the page shell and the hashed assets in the browser, so a repeat visit paints from the disk cache while a fresh copy is fetched for the next one. API answers are never stored.

`/robots.txt` and `/sitemap.xml` are generated by the server. The home page carries canonical, Open Graph, Twitter, `SoftwareApplication`, `Organization` and `FAQPage` structured data; the comparison page also carries `Article` and `BreadcrumbList`. The sitemap is submitted to Google Search Console for `covevoice.com`, and `scripts/indexnow.mjs` asks Bing and its partners to crawl the same public pages. A ranked list of relevant directories for backlinks is in [`docs/BACKLINK_DIRECTORIES.md`](docs/BACKLINK_DIRECTORIES.md).

## Security defaults

What is on by default:

- Passwords: bcrypt, cost 12, 8–200 characters. Login always runs one hash compare, so response time does not reveal which usernames exist.
- Sessions: 32 random bytes in an `HttpOnly`, `SameSite=Lax` cookie, `Secure` behind TLS, 30-day expiry enforced in SQL, expired rows purged hourly.
- CSRF: state-changing API calls must come from the site's own origin; anything else gets `403`.
- WebSocket handshake checks `Origin`, so another site cannot open a socket with your cookie.
- CSP, HSTS (behind TLS), `X-Frame-Options: DENY`, `nosniff`, restrictive `Permissions-Policy` (microphone, camera and screen capture for this site only), no `X-Powered-By`.
- Replies and threads: hover a message and press Reply, or click `N replies` to open a 340 px thread panel with its own composer.
- Screen share in a voice room, a noise gate, browser noise suppression, per-person call volume, hold-to-talk, and a voice quality picker (24, 32 or 48 kbps).
- Group direct messages hold up to 10 people, with per-group notice choices (all messages, mentions only, or muted), accept-or-decline invitations, a revocable invite link, open-call cards, 30-second group ring timeout, Do Not Disturb respect and dismissible missed-call entries.
- Message drafts are kept per channel or conversation on the server with a local copy; scheduled text messages can be sent up to 30 days ahead and canceled before they go out.
- Reports in the operator inbox include a bounded snapshot of the reported message and nearby lines, plus a private operator note.
- Privacy and safety lists signed-in devices with recent sign-ins, and can sign out one device or all other devices; a new sign-in alerts open tabs.
- Slow mode per text channel (off, 5, 10, 30 or 60 seconds) and an old-message limit per server (off, 30, 90 or 365 days).
- Notices when Cove is closed, through the browser push service; the server reads `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT` and stays quiet when they are missing.
- Message search in the quick palette (Ctrl K): words from the last year in the channels you can read and your own direct messages, 30 results, 30 searches a minute.
- Desktop notices for an incoming call, a direct message and a mention while the window is hidden or unfocused, with a switch in User settings → Account.
- One account can own five servers; delete one to make another.
- Account settings can add or change a verified email and change the password; both need the current password, and two-factor is required when it is on. A password change signs out the other devices.
- Backups: `node --env-file=.env scripts/backup.mjs` writes every table (in foreign-key order) and every R2 media object into one gzipped line-per-row file in `backups/`, and `scripts/backup-rotate.mjs` keeps the newest seven. A nightly GitHub Actions job (03:15 UTC) runs the pair and keeps the file as a build artifact for 7 days.
- The nightly job needs the repository secret `COVE_DATABASE_URL`, which is the Postgres connection string. When pictures and files live in R2, also set the repository secrets `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` and `R2_BUCKET`. If R2 media rows exist without those R2 settings, the backup exits 1 and does not finish the archive. Restore puts the media objects back into R2, or into Postgres bytes if R2 is not set.
- Database migrations are numbered SQL files in `server/migrations/`. On boot the server applies the missing files in order under a Postgres advisory lock and records them in `schema_migrations`, so several machines can start at once and each migration runs once.
- A pooled Neon `DATABASE_URL` connects to the direct endpoint by default, so an idle free compute can sleep; set `DB_POOLER=1` when many serverless clients need pooling. `COVE_STATUS_LOG=1` logs the user agent and referer of `/api/status` so a monitor that keeps the database awake can be found.
- Pictures and clips live in Postgres by default. To keep them in Cloudflare R2 instead, set four variables: `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` and `R2_BUCKET`. With all four set, the server uploads to the bucket and the database keeps only the object key; with any one missing, the bytes stay in Postgres. The bucket stays private: every picture is read by the app after the same permission check, then passed to the browser, so there is no public link to share. Existing pictures keep working either way. Unused uploads (a deleted message, a replaced avatar) are removed after 7 days by a daily job.
- `COVE_REGIONS` names the places the deployment lists (default `lhr,iad,sin`), and the landing page and the status page read it. Each machine reads its own place from `FLY_REGION`, so the status page can say which machine answered.
- Several machines in different regions: set `COVE_BUS_SECRET` (16 or more random characters) and `COVE_PEERS` as app secrets (comma-separated private addresses such as `http://<machine-id>.vm.covevoice.internal:8787`, one per machine, this one included; each machine drops its own copy). Also set `HOST=::`: the private network is IPv6 only, and `0.0.0.0` would not answer it. A message, a presence change or a permission change is posted to the other machines over the Fly private network, and each one delivers it to its own sockets. A peer call waits up to 1.5 seconds, and each machine keeps the last good voice list and online list from every other machine for up to 30 seconds, so one slow answer does not hide people in a room or in the member list; a machine that stays away longer drops out of both. An event that fails to reach a machine is tried again for up to ten minutes, and the receiver drops a copy it already saw, so a slow or restarting region still delivers the message. A late message is placed by its time, not under newer ones. Each presence answer carries the time it was true, and a client ignores an answer older than the one on screen, so a retried presence event cannot put someone back online after they left. After a reconnect the open channel is reloaded and the new messages are merged in time order. The first good answer from a peer also sends its waiting events at once, so a machine that comes back does not wait for the next retry timer. The status page keeps no such answer: a miss shows that place as not checked. A configured peer that stops answering also shows on the status page as fewer answering peers than configured, and `npm run check:peers` (the ten-minute **Peer alert** workflow) opens an issue until every configured peer answers again, so a stale `COVE_PEERS` address is caught. Before a deploy, `npm run guard:peers -- --app <fly-app>` compares the Fly machine list with `COVE_PEERS` and fails on a stale, missing, duplicate or wrong-app peer. The staging deploy workflow runs this guard before every deploy. With either value missing the app runs as a single machine. The internal routes answer 404 without the secret, and refuse anything that arrived through the public proxy.
- Links carry the place: `/g/<server>/<channel>`, `/dm/<id>`, `/settings/account`, `/settings/server/roles`. A reload opens the same spot.
- Usage gauges in User settings → Account show messages, reports, pictures and contact messages used against their limits (`GET /api/limits`).
- Rate limits: 600 API requests per minute per visitor IP (120 of them writes), with separate budgets of 300 shell reads and 900 pictures. A forwarded address counts only when the proxy address is one of Cloudflare's own published ranges; a direct hit on the Fly address is counted from its socket, so a faked header buys no fresh bucket (`server/client-ip.mjs`, checked by `scripts/checks/ip-limit.mjs`), 25 logins per IP per 10 minutes, 10 sign-ups per IP per hour, 12 messages per 10 seconds, 20 forwards per minute, 30 friend requests per hour, 90 user searches per minute, 20 picture uploads per hour, 3 contact messages per day, plus typing and reaction limits.
- Sockets: 20 per user, 100 per IP, and 40 messages per 10 seconds per socket before the server closes it. Sign-out closes that session's open socket, expired sessions are closed within minutes, and a per-IP handshake budget runs before any sign-in lookup. Cloudflare sits in front of everything for the network-level flood protection.
- Two-factor sign-in: TOTP checked on the server with a one-step clock window; the password alone returns a five-minute challenge, never a session. Recovery codes are stored as SHA-256 hashes and each one works once. When an owner turns on the admin two-factor rule, admins and made-role holders with management or moderation rights need two-factor for slow mode, message retention, emoji, templates, email invites and bots too.
- Account recovery: eight single-use codes stored as SHA-256 hashes, replaced as a set, and accepted only with the account name. A successful reset changes the password, deletes every saved session, closes live sockets on the local machine and asks every configured peer to close its own, clears the unused codes, and leaves two-factor on. Generation needs the current password and, when enabled, a valid second factor.
- Sign-up can require a Cloudflare Turnstile token; the server checks it with the secret key, and the token check cannot be pointed at another host.
- Every SQL statement is parameterised; message bodies are capped at 4,000 characters and JSON request bodies at 96 KB. Cross-site write checks run before any body is read. Picture and file uploads are checked for sign-in, rate limit, kind and plan size before any byte is read; the raw reader uses the exact cap for that account and kind. Malformed requests are logged without their body, so a password is never written to logs.
- Pictures: the real type is read from the file bytes, only PNG, JPEG, WebP and GIF are accepted, SVG is refused, the size is capped, and the bytes are served back with `nosniff` and a long cache. Image ids are random and long, so a picture cannot be found by guessing.
- Servers are private by default: people join with an invite code. A server owner can list a server in the public directory at `/servers`, and then anyone with an account can join it. Voice audio is never recorded, and the server does not relay it unless the operator adds TURN, which passes encrypted media through without storing it.
- Names: usernames are 3–20 characters of `a-z 0-9 . _ -`, display and server names 2–32, channels and roles 1–24. Reserved words (admin, owner, support, staff, cove and others) and a short list of slurs are refused, even when padded with dots, dashes or leetspeak.
- Passwords are never logged. The database stores a bcrypt hash per account; nothing else keeps a copy of what you typed.

## Rules, terms and privacy

Three pages ship with the app and are linked from sign-in, from account settings and from every report dialog:

- `/rules` — the community rules: what may not be posted, what counts as abuse of the service, voice recording, and how reporting works.
- `/terms` — age (13+), the account, ownership of your messages, acceptable use, ending your use, limits of responsibility, changes and law.
- `/privacy` — what is stored (account, messages, reports, appearance and server folders), what is never stored (voice audio, readable passwords), who processes it (Cloudflare, Fly.io, Neon, Brevo, Stripe, Google Fonts, Umami analytics), how long, your choices, cookies, analytics and where the data sits.

Reports go to a `reports` table with the reporter, the target, the reason, the note and the time. Nothing is auto-deleted: the operator reads the report and acts. The reported person is never told who reported them.

There is no support mailbox. Questions about the rules, the terms or your data go to `/contact`, a private form that only the operator can read. Every legal page links to it. The operator reads the messages with `SELECT topic, message, created_at FROM contact_messages ORDER BY created_at DESC` or through `GET /api/contact`.

## Limits worth knowing

- 8 people per voice room and 16 per stage channel with up to 8 speakers (mesh design).
- Custom emoji: 50 per server, each picture under 512 KB.
- Saved messages: 200 per account.
- Pictures: up to 10 MB to pick. The browser shrinks a still picture to about 2 MB; an animated GIF keeps its bytes up to 10 MB, and a larger Giphy pick is swapped for a smaller Giphy rendition of the same GIF. Any other file up to 10 MB, five files per message. Drop files on the message box or pick them together.
- Messages are 4,000 characters at most.
- Invites do not expire. Delete the server to revoke every code for it.
- The fixed roles are owner, admin and member. A server can also make up to 20 custom roles.

## License

MIT — see [LICENSE](LICENSE).

## Layout

```
server/     express API, WebSocket hub, Postgres, voice rooms
src/lib/    api client, store, socket, WebRTC engine, message rendering
src/components/  auth, rail, sidebar, chat, voice stage, modals, error boundary
brand/      logo, app icon and social card sources (SVG)
desktop/    the Windows app (Electron) and its installer build
deploy/     systemd unit, nginx site, coturn config, Pages worker
docs/       self-hosting, operator recovery, database usage, signing notes,
            the Windows Store plan and the Discord import guide
scripts/    dev runner, demo seed, operator setup, backups, smoke test
scripts/checks/  manual checks and screenshots against the live site
                (live-check, live-roles, live-abuse, visual-seed, visual-shots)
compose.yaml  Postgres and Cove for a one-command Docker start
```
