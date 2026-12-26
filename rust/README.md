# Cove Rust workspace

Status: **Phase 1 and early Phase 2 in progress**. This workspace is real Rust
code for Cove, but it does not replace the live Node server yet. The
`cove-realtime` crate runs the WebSocket gateway with auth, limits, presence,
voice rooms, stage seats, DM/group/hangout call ringing and WebRTC signaling,
and HTTP writes share its hub for message, reaction, pin, typing, DM, profile,
forwarding, webhook, email-invite, hangout, guild-extra, guild asset and moderation events.
`cove-server` spawns scheduled-message delivery, renewal reminder, session
purge and retention prune workers, and now sends encrypted Web Push (VAPID
ES256 + RFC 8291 aes128gcm) for channel mentions, DMs, group/invite notices,
scheduled messages and offline call rings. Multi-region peer presence, event
forwarding, voice seats, eviction, session/user revoke and the voice drift
monitor are ported to the Rust bus and private `/internal/*` routes, verified
on two live Rust servers (`iad` and `sjc`) sharing one database. Bot gateway
sessions, resume/replay, intents and message channel dispatch are ported and
passed a live test; slash-command listing, invocation, autocomplete, component
interactions, modal submit, reply broadcasts and remote-online bot presence
are ported. `tests/bot_commands.rs` covers commands, autocomplete, components
and modals on one server; remote-machine bot presence uses the bus and is not
exercised by that test. Mail failure alert logging and `MAIL_ALERT_WEBHOOK`
are ported too. SFU server webhooks are ported in
Node and Rust and passed live LiveKit delivery, and `/api/status` returns the
Node field set. SFU per-region config (`SFU_URL_<REGION>`,
`SFU_API_KEY_<REGION>`, `SFU_API_SECRET_<REGION>` via `FLY_REGION`), page CSP
for every configured SFU origin, DM/hangout call tokens behind `SFU_DM=1`, and
LiveKit Twirp admin calls (`UpdateParticipant`, `RemoveParticipant`,
`DeleteRoom`, disabled by `SFU_SERVER_API=off`) are ported in Node and Rust;
the Rust side passed a 54-check live run against LiveKit 1.14.1
(`scripts/checks/rust-sfu-live.mjs`) covering live Twirp calls, webhooks,
voice/DM/hangout SFU audio, stage changes, room delete and mesh fallback.
`cove-web` is a server-rendered Rust web UI served by
`cove-server` on the same origin; it includes auth, attachments, DMs/friends,
message edit/delete, group DM management, voice/stage controls, DM/group calls
and hangout calls with WebRTC, Hangouts chat, a soundboard button, speaking
indicators, and an optional LiveKit SFU client with the browser SDK bundled
locally (`/assets/livekit-client.js`) that runs SFU-only while connected and
falls back to mesh otherwise. The React app, still the production web client,
now also uses the SFU for server voice and stage rooms through
`/api/channels/:id/voice/sfu-token` and the bundled `/livekit-client.js`, and
for DM/group/hangout calls through `/api/dms/:id/call/sfu-token` and
`/api/hangouts/:id/call/sfu-token` when `SFU_DM=1` (mesh otherwise). Mesh
connections stay for camera and screen share, mesh audio returns on fallback or
disconnect, and the server voice dock shows an `SFU` chip. Live-testing passed
two browsers with a 440 Hz SFU tone, mesh camera/screen video, a 503 mesh
fallback and stage promotion/demotion, and LiveKit logged HTTP 200 for
`UpdateParticipant` on promotion/demotion and `RemoveParticipant` on leave; a
live browser DM/hangout SFU call in the Node React client, a mic switch while
SFU is active, a mid-call SFU network drop, remote TLS LiveKit and a real
multi-region SFU were not live-tested. SFU and mesh are chosen per client: if
one participant falls back to mesh while others stay on SFU, those
participants hear no audio from each other; a mixed SFU/mesh call was not
live-tested. The Rust `cove-web` client now uses SFU for server voice/stage and
DM/group/hangout calls behind `SFU_DM=1`; its DM and hangout SFU calls passed
the live LiveKit browser check. A later
`cove-web` chat parity pass added channel reactions (quick picker and reaction
chips), inline reply previews, thread panel replies, pinned messages panel and
pin/unpin, saved messages panel, message search panel with jump-to-message,
poll display/voting and a poll composer, plus live message-action updates.
It also searches DMs, shows attachment previews in saved/pinned rows, guards
the thread composer when `canSend` is false, keeps thread reply drafts during
live updates and walks up to eight older message pages when a jump target is
not in the latest 50. Rust poll creation and votes now broadcast like Node:
`message:create` for a new poll, public `message:update` counts without the
voter's `myVote`, and a private `message:update` to the voter's sockets;
`cove-web` merges counts while keeping its own vote. `tests/polls.rs` passed
against PostgreSQL. The committed Playwright check
`scripts/checks/rust-web-chat.mjs` covers the live multi-user and older-history
flows against the built Rust server and a throwaway database. It opens server
management (create, rename, invite link, join, leave, create channels), copied
invite links work for a signed-out recipient through login, and a new account
keeps the invite through register and verify-email to the join dialog. Rename,
channel-creation and invite controls are hidden unless the member holds
`manageGuild`, `manageChannels` or `createInvites`. Message forwarding uses a
searchable text-channel picker, shows the forwarded-from source label and
suppresses own-message and forwarded-copy notices like Node. The notification
inbox has a header bell with a badge, Mentions, Replies, Requests and Unread
tabs, read marking, friend-request actions, live unread updates and Mark all
read; the badge refreshes friend requests and DMs at boot. Messages show link
preview cards from `/api/link-preview` with the server image proxy. Server
settings now has all Node tabs in Node order: Overview, Roles, Emoji, Stickers,
Soundboard, Onboarding, Welcome, Webhooks, Members, Events, AutoMod, Bans,
Audit log, Invites and Danger zone. It covers emoji upload/rename/reorder/
delete, sticker add/delete, soundboard clip add/play/delete, onboarding rules and
join questions with screening/review switches and queue approve/deny plus the
member-facing onboarding gate (rules, questions, pending review, banner and
live unlock after approval), welcome screen and featured channel notes, webhook
create/rotate/delete, event create/edit/delete and RSVP, AutoMod rule
add/pause/resume/delete and enforcement, role edit/reorder/delete and show-
separately, member search, nickname, timeout/clear, ownership transfer, ban
reason, limited/rotated/revoked invites and email invite list/cancel/send
(checked against a local Brevo mock), and leave or owner-only server delete. Open tabs reload only for
matching guild asset, welcome, event, screening, review and member events, and
socket-triggered reloads keep typed form drafts. Invites and asset editing are
owner/admin-only, while onboarding, welcome, webhooks and events also accept
Manage server; staff-only controls are hidden from plain members. The welcome
screen stops at 8 featured channels, and rule and event text limits match the
server. Not covered there: DM search, DM saved-message panel, forum poll
restrictions, poll expiry, webhook delivery, voice-room soundboard socket
playback, and mobile layout. Members now see the welcome screen and featured
channels when entering a server that enabled it; dismissal is stored per user. Server overview
also supports icon and banner upload and removal; the browser check covers
these controls and preservation of an unsaved overview draft. The Rust server
now serves the public website too: the guest home page (signed-in `/` opens the
app), about, FAQ, plans and pricing, support, donate, contact, rules, terms,
privacy, status, Discord comparison, download links, import guide, the public
server directory and the bot pages (`/bots`, `/bots/directory`). Public server
join links use `/app?join=<id>`, and `/settings/account` opens the account tab.
Shared helper scripts run the contact and donation forms.
User settings now have Profile, Appearance, Account and plans, Notifications,
Privacy and safety, Developer, Legal and about, Devices and Your data tabs:
avatar/banner upload, accent color, email change with verification, password
checks, recovery codes, two-factor setup UI, plan cards, desktop notices/push,
sound choices, blocked people, voice preferences and mic test, session list and
sign-out-others, background upload/dim/remove, export link and account
deletion. The committed browser check passes 83 checks, including the operator
`/admin` inbox. `docs/RUST_PARITY.md` records what is still missing, including
bot management/OAuth UI, server directory listing controls, download streaming,
full voice/call verification and production cutover steps. The isolated Fly
rehearsal passed twice for the Rust image (`Dockerfile.rust`,
`fly.rust-rehearsal.toml`, `scripts/checks/rust-fly-rehearsal.mjs`). The second
run added `scripts/checks/rust-rehearsal-browser.mjs` (9 checks locally and on
Fly: report dialog/history, operator report handling, 660/720/880 Hz tones,
microphone test, voice join/PTT/presence), Windows desktop `--smoke` and
`--smoke-call`, a Neon branch backup/restore drill and read-only Node rollback
checks with `scripts/checks/rust-node-rollback.mjs`; the run log is in
`docs/RUST_CUTOVER_REHEARSAL.md`.
`cove-desktop` now ports the Electron shell's main
behaviors behind a `gui` feature: local login window with 2FA/forgot/reset,
Turnstile embed support, cookie session check, splash, native call popups,
notification bridge, menus/tray, permission handler, update-feed
check/download/SHA-512 verify/install staging and single instance; the current
preview is `1.0.36` as the optional **Cove Rust Preview** with in-app Tauri
signature verification, Tauri-origin Turnstile embed support, a hidden release
console and the shared voice changes (High 64 kbps default, 32/48/64/96 kbps
choices, mono 48 kHz capture and a 60 ms jitter target). Cove Rust Preview
`1.0.36` adds a retry state for failed DM loads; Electron `1.0.38` and
deployment 299 ship the same web build. Both include the 1.0.37/1.0.35
changes: cached direct-message switching, live SFU bitrate changes, and webhook
cleanup that uses the finish time for `room_finished` and protects newer seats.
The published `1.0.23` to `1.0.24` rolling update, installed smoke checks and
clean uninstall passed on 25 December 2026. The `1.0.33` rolling installer was
published and fresh-installed on 26 December 2026, and production calls with
Electron `1.0.36` passed popup ringtone confirmation and RTP in both
directions. Installed published `1.0.33` updated from the production feed to
the signed `1.0.34` build, installed it in place and reopened once as `1.0.34`.
On 26 December 2026, installed published `1.0.35` found and downloaded `1.0.36`
from the production feed, verified its signature, installed it in place after
**Restart now**, and reopened as `1.0.36`; the restarted app logged the feed as
current. Installed published Cove `1.0.37` also found and downloaded `1.0.38`,
installed it after **Restart now**, and reopened as `1.0.38`. On
26 December 2026, installed Electron `1.0.38` and Rust `1.0.36` made two
production direct calls: the native call popup rang (`ringing=on`) and closed
on Accept each time, both sides connected, RTP flowed both ways, and Leave from
Electron and from Rust each cleared both call bars. The physical microphone
returned zero samples while Windows showed its endpoints unmuted, so real
microphone audio was not confirmed; test tones supplied as the capture input in
both apps reached both remote streams (mean RMS 0.26, peak 0.38 on each side),
confirming decoded audio both ways. Release run 51948588343 published `1.0.36`
to `rust-v1.0.36` and `rust-latest`. A clean-VM test remains blocked.
Live login to the signed-in main window passed, and a real DM call
to the debug desktop app showed the native always-on-top call popup; Open,
Dismiss and closing on call end were verified live. The NSIS installer
(`Cove_1.0.20_x64-setup.exe`) installed, ran and uninstalled cleanly in a temp
folder. In the installed copy the default WebView2 screen picker resolved to a
live monitor track (Entire Screen, Screen 1, Share), and microphone and camera
opened live hardware tracks. The picker fix leaves `msWebOOUI` enabled and
excludes the main window from capture while a `getDisplayMedia()` request is
pending (WebView2Feedback #5763). Splash runtime and notification clicks were
not rechecked this round. Later parity passes added sign-in handover with
login close, splash timing and a 20 s main reveal fallback, unlimited 10 s
hidden retry, auth commands limited to the login window, UTF-16 length limits
for username/password/2FA/forgot/Turnstile, warning dialogs for manual updater
errors, notice map cleanup, `devtools` window flags, unminimize on restore and
the full Cove-origin check. `COVE_USER_DATA_DIR` now isolates prefs,
`updater.log` and staged updates. The updater uses shared `plan_update` and
`stage_update_bytes` helpers that require a non-empty base64 SHA-512 and check
the feed version, SHA-512 and optional byte size before staging; a missing
checksum fails before download. `--smoke-update` tests a local feed download and
verification without a dialog or installer launch. `scripts/checks/rust-desktop-smoke.mjs`
runs `--smoke`, `--smoke-call`, `--smoke-tray` and good/wrong-hash/missing-checksum
`--smoke-update` checks with a temp profile and local HTTP stub, and
`scripts/prepare-rust-desktop-release.mjs` renames the Tauri NSIS output to
`Cove-<version>-setup.exe`, renames an optional `.sig`, writes a matching
`latest.yml`, and supports `--require-signature`. On 25 December 2026 format,
clippy, 20 GUI tests and 5 verifier unit tests (`cargo test -p cove-desktop --features gui --all-targets`), the Tauri release
NSIS build, all six smoke checks and release preparation passed locally;
`.github/workflows/rust-desktop-windows.yml` run 51723796479 passed all steps
and uploaded the unsigned exe and manifest. New
`.github/workflows/rust-desktop-release.yml` adds guarded signing and publish
with repository secrets: it skips when no secrets are set, fails partial
signing config, verifies Authenticode, cryptographically verifies the Tauri
`.sig` with `TAURI_SIGNING_PUBLIC_KEY` through
`examples/verify-tauri-signature.rs` (public key, file name, app version and
bytes), checks `latest.yml` SHA-512, uploads a signed artifact, and uploads to a
release only with explicit `publish=true` without overwriting existing assets.
The guarded path was live-run for `v1.0.21` with repository Tauri secrets:
`publish=false` run 51731394262 (attempt 2) passed build, smoke, signing,
verification and artifact upload; `publish=true` run 51734734860 published
`Cove-1.0.21-setup.exe` (4,021,244 bytes), `.sig` and `latest.yml` as a
pre-release at <https://github.com/btwfrost/cove/releases/tag/v1.0.21>. The
published files were re-downloaded and verified against the repository public
key and `latest.yml` SHA-512; Authenticode is `NotSigned` as configured.
`scripts/checks/rust-desktop-signing-dry-run.mjs` passed locally against the
built installer: temporary Tauri keys signed a copy, the verifier accepted the
valid signature and rejected wrong version, wrong key, tampered bytes and a
renamed copy, the feed SHA-512 matched, and temp files were removed. It now runs in
`rust-desktop-windows.yml` to dry-run this path on every build. GitHub Actions
run 51729273465 passed every step, including this dry run, and uploaded the
unsigned artifact; release guard run 51729273349 passed and skipped build,
sign, upload and publish when no signing secrets were configured then. The
desktop still differs from Electron in screen capture (WebView2 picker), popup
topmost level (boolean always-on-top, not screen-saver), tray notice (native
toast, not `displayBalloon`), menus (always visible, no auto-hide or login
menu) and updater (custom feed downloader without electron-updater
progress/message-detail dialogs), and lacks a load-failure logging hook, a
spellcheck setter and call popup movable/fullscreenable flags. A clean installed
Windows VM retest and update install from the published feed are still needed.
`releases/latest` and the website download are Electron `v1.0.38`; Cove Rust
Preview `1.0.36` is published under `rust-v1.0.36` and the rolling `rust-latest`
feed (`Cove-Rust-Preview-setup.exe`, 3,964,324 bytes, SHA-256
`24a7971646a8d49675f3a288f9e623b0604d3120626f1558f92987388435ce2e`). Release
run 51948588343 passed signing, signature/feed verification and publish; the
downloaded versioned and rolling `.sig` files and `latest.yml` SHA-512 values
were verified. Fly deployment 299 serves the matching web build and reports
`rustDesktopVersion: "1.0.36"`. Installed published `1.0.35` updated in place
to `1.0.36`, and installed published Cove `1.0.37` updated in place to
`1.0.38`; both apps reopened after **Restart now**, and the restarted Rust app
logged the feed as current. Installed Cove Rust Preview `1.0.36` and Electron
`1.0.38` placed two real production direct calls on 26 December 2026: the
native call popup rang and closed on Accept each time, RTP flowed both ways,
and Leave from Electron and from Rust each cleared both call bars. The default
Turtle Beach headset devices were used, but the physical microphone returned
zero samples while Windows showed the microphone endpoints unmuted, so real
microphone audio was not confirmed; test tones supplied as the capture input in
both apps reached both remote streams (mean RMS 0.26, peak 0.38 on each side),
confirming decoded audio both ways.
The manual workflow `.github/workflows/live-vendor-checks.yml` also checks the
Rust server's own vendor paths with repository secrets. Its `rust-vendor` job
starts a throwaway Rust server and PostgreSQL database and runs
`scripts/checks/rust-vendor-live.mjs`; the latest run passed 9 checks: real
Rust sign-up sent a Brevo verification email, `mail_health` recorded the send,
`/api/status` reported email ok with live sender readiness, an R2 upload wrote
a media row with `url` and null `bytes`, full and byte-range reads matched from
R2, and account deletion removed the rows and R2 object. This pass also fixed
Node and Rust R2 DELETE signing to include `x-amz-content-sha256`. The Node
Brevo/R2 and read-only Stripe jobs passed in the same run; production Fly app,
data and secrets were not changed. Live-mode Stripe checkout/webhook delivery
and hosted LiveKit remain untested.
The basic account flows are ported: password login, second factor, logout, sign-up with
optional email verification, code resend, forgot/reset password,
recovery-code sign-in, two-factor setup/enable/disable, email change and
verification, signed-in password change, account recovery codes, device
sessions, onboarding dismiss, invite-shared marker, usage limits, profile
field edits, appearance and server-layout writes, media upload, read and
range serving, the R2 storage client with signed upload/read/delete, background
object deletion, the daily media prune job, Web Push subscribe/unsubscribe,
`GET /api/rtc-config` (Cloudflare TURN with cache, static TURN fallback and
STUN), drafts, scheduled-message storage, guild creation and settings, guild
two-factor rule, roles and member roles, categories, channels and channel
permission overrides, guild invites (share/rotate, limited create, preview,
join and welcome message), member moderation (nickname, role, kick, timeout,
bans, audit list and ownership transfer), channel messages (list, access,
replies, send with media/sticker/Giphy GIF/AutoMod/mentions/reply alerts,
edit, delete with role rank, reactions and reaction roles, pins), polls,
forum posts and metadata, channel read and typing, message search, saved
messages, notification preferences (server and channel levels plus temporary
mutes), the mention and reply inboxes, AutoMod rule management, emoji,
sticker and sound management,
direct messages (friends, blocks, requests, messages, groups, invites,
invite links, notify settings, missed calls), app bootstrap, guild directory,
settings, templates, welcome, events and onboarding, moderation reports,
contact and operator tools, bot developer/token/directory/OAuth HTTP routes,
privacy delete/export, operator metrics, link preview, forwarding, SFU tokens,
webhooks, email invites, billing, hangouts, Discord import, and the Node base
`/api` middleware (security headers, cross-site guard, per-IP rate budgets,
JSON `no-store`/charset and JSON body reader). Bot commands, autocomplete,
components, modals and remote-online bot presence, plus mail failure alert
logging/`MAIL_ALERT_WEBHOOK`, are now ported. Still Node only: R2 backup and
migrate scripts, and the public download disk cache. The canonical www redirect,
public page limiter, SEO/PWA/offline files, email-invite landing, directory tag
filters and main app-shell deep links are now ported in Rust. The
non-API public/SEO frontend remains partly Node-only where noted. `/api/status`
now returns the Node fields (including `data`, `email`, `servers`, `socket`,
`peerNetwork` and `voice`), and Node coerces some internal route body fields
while Rust requires strings. Session revoke and logout now close realtime sockets with
4401; metrics bump for active/return, joins, invites and first messages; bot
media uses the shared R2-or-PostgreSQL storage. The web app and Windows `.exe`
are still TypeScript/Electron production clients; `cove-web` and `cove-desktop`
are the Rust replacements in progress.

## Crates

- `crates/cove-protocol` — shared `serde` JSON types for the status, config,
  signed-in account and login/2FA/logout routes, with the same camelCase field
  names as the live API (not the full contract).
- `crates/cove-db` — embeds the shared SQL files from `server/migrations` and
  applies them with the same `schema_migrations` table, SHA-256 checksums and
  advisory lock as the Node server.
- `crates/cove-realtime` — `axum` WebSocket service: `/ws` upgrade, Origin
  check, per-IP handshake limit, session cookie and bot token auth, per-user and
  per-IP socket caps, 25-second ping heartbeat with session revalidation, local
  socket registry and presence, `ready` snapshot, `heartbeat:ack`, `pong`,
  `status` and `typing` frames, close cleanup, shared `Hub` broadcasts and
  `close_user`/`close_session` with 4401. Voice/call port adds `voice:join`,
  `voice:leave`, `voice:state`, `voice:soundboard`, `voice:stage` and `rtc`
  relay; stage seats and speaker rules; DM/group/hangout call ring, 30s timeout,
  missed-call rows, call end/active events, offline ring push hook; and local
  voice seats exposed to `sfu.rs`. Voice room cleanup hooks remove seats on
  channel/guild delete, permission changes, kicks/bans/timeouts, role changes
  and AutoMod timeouts. Multi-region `cove_realtime::bus` adds peer event
  forwarding with retry queues and event dedupe, remote presence and voice
  caches, fresh peer seat admission, peer eviction/revoke/stage calls, health
  probes, drift tracking and `/internal/*` auth. Bot gateway adds `bot:ready`,
  heartbeat, durable sessions with a 15-minute TTL, filtered replay/resume
  (bad resume closes with 4009), intent-filtered `MESSAGE_CREATE`/`UPDATE`/
  `DELETE` frames and `send_bot_event` for `INTERACTION_CREATE`; slash-command
  invocation, components, modals and remote-online bot presence are handled in
  `cove-server` and `cove-realtime`. `tests/bot_commands.rs` covers the
  local-hub command, component and modal flows, not peer-machine presence.
- `crates/cove-web` — Rust web UI served by `cove-server` at `/`, `/app`,
  `/login`, `/register`, `/verify-email`, `/forgot-password`, `/reset-password`
  and `/assets/*`: auth, bootstrap, channel messages, typing/read, DMs/friends
  with blocks, attachments, message edit/delete, group DM management
  (rename/add/remove/invite/invite-link), voice/stage panels and controls,
  DM/group/hangout calls with mesh WebRTC over `/api/rtc-config`, Hangouts
  list/create/chat/call, soundboard button, local/remote speaking indicators,
  optional LiveKit SFU client (bundled `/assets/livekit-client.js`, token via
  `/api/channels/:id/voice/sfu-token`, SFU only while connected and mesh only
  as fallback), desktop call/message notice bridge, settings, toasts and
  notifications. Chat parity adds message actions (quick reactions, reply,
  save, pin when allowed, edit/delete), reply preview in the composer, thread
  panel with replies, pins panel, saved messages panel, message search panel
  with jump-to-message, poll cards with voting and a poll composer, message
  forwarding with a searchable text-channel picker and forwarded-from source
  labels, a notification inbox with mentions, replies, requests and unread
  tabs, link preview cards, server settings (overview, made roles, emoji,
  stickers, soundboard, onboarding, welcome, webhooks, members, events, bans,
  audit log, invites, danger zone), and sidebar tool buttons. Server management adds
  create/join/rename/leave server, invite
  links, and text/voice/stage/forum channel creation through the server dialog
  (rail add button and sidebar server menu). Rename, channel creation and
  invite controls show only with `manageGuild`, `manageChannels` and
  `createInvites`. Copied `/invite/<code>` and `/i/<code>` links open the app
  join dialog, with a login round trip for a signed-out recipient; a new
  account keeps the invite through register and verify-email back to the join
  dialog. The committed Playwright check
  `scripts/checks/rust-web-chat.mjs` (`npm run check:rust-web`) runs the built
  Rust server against a throwaway database and passed 83 checks locally with
  browser sessions: all written public pages, guest navigation, the
  support-to-donate redirect, contact form validation and send, signed-in `/`
  opening the app, account email change with debug code, recovery codes,
  two-factor setup cancel, password mismatch, device sessions and
  sign-out-others, background upload/dim/remove, account export link and
  deletion, server create/rename/invite/join/leave, text and voice
  channel creation, a signed-out invite link opened through login, the new-
  account register/verify-email flow, hidden management controls for members
  without permission, live messages and reactions, inline replies, threads with
  draft preservation, pins, saved messages, search with older-history jump,
  polls with public counts and private votes, vote removal, message forwarding
  with its source label, a member seeing the forwarded copy, a member without
  send permission seeing the forward alert, the notification inbox with
  mentions, replies, friend-request decline and acceptance, unread channels,
  Mark all read, live unread updates, a direct-message row, Escape focus return
  and channel and DM jumps, link preview cards from a mocked API, null preview
  results and Giphy GIF-only messages skipping cards, server overview saves
  with an invalid color rejected, made role creation and deletion, made role
  assignment, switching a member base role between admin and member, a joining
  member appearing live in open settings, banning and unbanning a member,
  kicking a rejoined member, the audit log, server settings Escape focus return,
  hidden staff server settings tabs and controls for plain members, emoji
  upload/rename/reorder/delete, sticker and soundboard clip add/delete,
  onboarding rules/questions, welcome screen, webhook create/rotate/delete,
  events with live member RSVP keeping the edit draft, limited invite create/revoke and seeded email
  invite cancel, owner danger view, new tabs without staff controls for plain
  members, leaving through the danger zone, screening and review approval and
  denial, invite rotation, disposable server delete, and no browser errors.
  Also checked: AutoMod rule create/pause/resume/delete and blocking a member
  message, role edit/show separately/reorder/delete, member search/nickname/
  timeout/clear, ban reason, ownership transfer, the member onboarding gate
  through pending review and live approval, soundboard playback via a mocked
  Audio object, and mail invite send through a local Brevo mock with preview
  and   accept. The member welcome screen, featured-channel navigation and
  dismissal across reload are also checked. Not covered there: webhook delivery,
  voice-room soundboard socket playback, notification/sound/privacy settings,
  plan/billing UI, admin/bots/OAuth UI, 2FA enable/disable UI and mobile layout.
  CI's `rust` job runs this browser check. Poll merge clears `myVote` on an
  explicit null while keeping the local vote when a public update omits it.
  Live Chromium checks earlier passed message edit, voice join, hangout
  create/chat/call and soundboard use.
  Against a real local LiveKit
  1.14.1 server, two browser participants both reached `SFU` connected, each
  opened one WebRTC connection, LiveKit logged both published audio tracks,
  and local and remote speaking dots toggled on and off with real speech
audio. Mesh paths were not retested live after the SFU-only change. No WASM
  build; React app remains production.
- `crates/cove-desktop` — Tauri 2 desktop crate (version `1.0.36`) with pure
  Rust helpers and a `gui` feature porting the Electron shell's main
  behavior: local login window (2FA/forgot/reset, Turnstile embed), cookie
  session check, splash, main window, native call popups, `window.coveDesktop`
  notification bridge, app/tray menus, permission handler for
  microphone/camera/notifications/display capture, update-feed
  parse/download/SHA-512 verify/silent install staging, single instance,
  close-to-tray and smoke exit. `cargo build -p cove-desktop --features gui`
  builds, `--smoke`, `--smoke-call` and `--smoke-tray` passed, and a live run
  signed in to the signed-in main window. A live debug run received a real
  DM call while hidden and showed a visible, on-screen, always-on-top native
  `Cove call` window; Open focused the main window on the DM, Dismiss closed
  only the popup, and ending the call closed the popup and cleared the banner.
  Remote-origin Tauri ACL now grants the desktop bridge commands, and injected
  scripts resolve `window.__TAURI_INTERNALS__` lazily. The NSIS installer built,
  installed, smoke-ran and uninstalled cleanly. In the installed copy the
  default WebView2 picker returned a live monitor track (`screen:0:0`,
  3842x2162, 30 fps), and microphone and camera opened live hardware tracks.
  The main window uses `WDA_EXCLUDEFROMCAPTURE` while the picker is pending and
  `msWebOOUI` stays enabled (WebView2Feedback #5763). Splash runtime and
  notification clicks were not rechecked this round. Differences from
  Electron: screen capture uses WebView2's picker,
  popup topmost is normal topmost (not screen-saver level), the first-hide
  tray notice is a native toast (not a balloon), and updates use the custom
  feed downloader (not electron-updater). A later parity pass added UTF-16
  auth limits, sign-in handover/login close, hidden retry, manual updater
  warning dialogs, notice cleanup, `devtools` flags, unminimize on restore and
  full Cove-origin checks; clippy, the 16 `cargo test -p cove-desktop
  --features gui` tests and `cargo build -p cove-desktop --features gui` passed
  without a live GUI run. Remaining differences also include no menu auto-hide
  or login menu, no load-failure hook, no spellcheck setter, call popup
  movable/fullscreenable flags and smoke profile isolation. The Electron app
  remains the production desktop client.
- `crates/cove-server` — `axum` HTTP service (merges the realtime `/ws` route)
  with:
  - `GET /api/status`
  - `GET /api/health`
  - `GET /api/push/key` (enabled only when both `VAPID_PUBLIC_KEY` and
    `VAPID_PRIVATE_KEY` are set; `publicKey` is null when off)
  - `POST /api/push/subscribe` (sign-in, enabled switch, per-IP 20-per-hour
    limit, HTTPS push-host allowlist, UTF-16 text caps, ten-device cap,
    same-owner endpoint upsert)
  - `POST /api/push/unsubscribe` (removes the signed-in user's endpoint)
  - `GET /api/rtc-config` (signed-in ICE servers: `STUN_URLS`, static TURN from
    `TURN_URLS`/`TURN_USERNAME`/`TURN_PASSWORD`, Cloudflare TURN from
    `CF_TURN_KEY_ID`, `CF_TURN_KEY_API_TOKEN`, optional `CF_TURN_TTL` and
    `CF_TURN_API_BASE` with a 6-second timeout, Node cache key/TTL and static
    fallback on failure)
  - `GET/PUT /api/drafts` (scope validation, channel view and DM membership
    checks, 4000-code-unit content cap, blank delete, 240-per-minute limit)
  - `GET/POST /api/scheduled` and `DELETE /api/scheduled/{id}` (scope/UUID,
    contact-text and length checks, 1 second to 30 day time bounds, channel
    view/send bits with made-role overrides, timeout, screening, mention-all,
    DM pending/blocked/group checks, joined channel/guild/DM names, 30-per-minute
    create limit, list order and delete ownership; delivery is not ported)
  - `GET /api/config`
  - `GET /api/me` (reads the real `cove_session` cookie, checks session
    expiry and suspension, and returns the Node account shape)
  - `PATCH /api/me` (sequential Node-order updates for display name, status,
    accent, bio and custom status, plus avatar/banner/background media UUID
    ownership and kind checks, clear/replace behavior and old background row
    removal; no `user:update` socket event is sent)
  - `PUT /api/account/appearance` (theme whitelist and default, background
    URL cleaning and media path support, dimension coercion/clamp, JSON store)
  - `PUT /api/account/server-layout` (rate limit, guild membership filter,
    guild/folder item cleaning, duplicate ids, folder name/color rules and
    entry/member caps, JSON store)
  - Base `/api` middleware (global security headers and CSP with the
    analytics switch, Origin and `Sec-Fetch-Site` cross-site guard, per-IP
    API read/write and heavy/media-read budgets with `429`, `Retry-After` and
    `X-RateLimit-*` headers when `NODE_ENV=production` or
    `COVE_RATE_LIMIT=on`, `/api/status` skip, `Cache-Control: no-store`
    unless a route sets one, `application/json; charset=utf-8`
    normalization, and the JSON body reader with empty/non-JSON rewrite to
    `{}`, gzip/deflate inflation, 96 KiB cap, strict object/array validation
    and Node `Bad request.` answers; upload paths keep raw readers)
  - `POST /api/media` (sign-in and hourly per-user limit, all 13 media kinds,
    plan and kind byte caps, byte-based PNG/JPEG/GIF/WebP, MP4/WebM and
    audio checks, sticker dimensions, sound duration reader, file name
    cleanup, old avatar/banner row pruning, and R2 upload when configured:
    row with `bytes` NULL and `url` as `media/{id}`, object rollback if the
    row insert fails; PostgreSQL bytes otherwise)
  - `GET /api/media/{id}` (UUID lookup, public profile and server images,
    private chat and DM checks with channel role and override permissions,
    guild emoji/sticker/sound membership checks, safe download headers,
    byte ranges and cache headers; R2 rows are read through the app with
    404/502 answers, and rows that hold an R2 key answer 502 when R2 is not
    configured)
  - R2 storage client (`PUT`, `GET` and `DELETE` with the Node SigV4 signer;
    `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`,
    optional `R2_ENDPOINT`; old background objects and pruned objects are
    deleted)
  - Media prune task started by the binary when a database is set (first run
    after 60 seconds, then daily; 7-day cutoff, 300-row batch, all Node keep
    tables)
  - `POST /api/auth/login` (address rate limit through the Cloudflare and Fly
    header trust rules with a socket-peer fallback, desktop minimum, optional
    Turnstile, bcrypt prehash and legacy password check, suspension,
    email-verification and 2FA challenge answers, `sessions` and
    `login_events` writes in one transaction, `cove_session` cookie)
  - `POST /api/auth/2fa` (challenge lookup and expiry, suspension,
    RFC 6238 TOTP with the Node one-step window, single-use hashed recovery
    codes, session creation and cookie)
  - `POST /api/auth/logout` (deletes the session row and clears the cookie;
    open realtime sockets are not closed because the Rust hub is not ported)
  - `POST /api/auth/register` (address limit, closed-signup switch, optional
    Turnstile, operator name, cleaned username/display name, password rules,
    optional email code through `COVE_EMAIL_DEBUG` or Brevo, default server
    with welcome/general/Lounge channels and invite, session and cookie when no
    email is needed)
  - `POST /api/auth/verify-email` (six-digit code with resend fallback hashes,
    expiry and attempt cap, suspension check, email-verified update, 2FA
    challenge branch, default server creation, session and cookie)
  - `POST /api/auth/resend-code` (IP and account limits, same public answer
    for unknown or verified accounts, debug code when mail is in debug mode)
  - `POST /api/auth/forgot-password`, `POST /api/auth/reset-password` and
    `POST /api/auth/recovery` (code hashing, limits, password change and
    session/challenge/reset/recovery-code removal in one transaction, TOTP
    left on for recovery-code sign-in, optional password-changed email)
  - `POST /api/2fa/setup`, `POST /api/2fa/enable` and `POST /api/2fa/disable`
    (password and authenticator confirmation, base32 secret and otpauth URL,
    eight hashed authenticator recovery codes, enable/disable with TOTP or a
    single-use recovery code, limits and conflict/error answers)
  - `POST /api/me/onboarding/dismiss`
  - `POST /api/me/email`, `POST /api/me/email/resend`, `DELETE /api/me/email`
    and `POST /api/me/email/verify` (current password and optional
    authenticator code, address checks, hashed codes with resend fallback,
    expiry and attempt caps, conflict recheck, email update with reset-code
    cleanup, background email-changed notice, debug codes in debug mode)
  - `POST /api/me/password` (current-password check, length and reuse rules,
    optional authenticator code, current session kept, other sessions,
    challenges and resets cleared in one transaction, background notice)
  - `GET/POST /api/me/recovery-codes` (count and creation time, replacement
    of eight hashed account recovery codes with password and optional
    authenticator checks)
  - `GET /api/limits` (messages, reports, media and operator-message usage
    counts from the database with the Node windows)
  - `POST /api/invites/shared` (first-share timestamp with COALESCE)
  - `GET/DELETE /api/account/sessions` and `DELETE /api/account/sessions/{id}`
    (signed-in devices with hashed ids and login history, revoke others or
    one device; the database changes, but open sockets are not closed)
  - `GET /api/names/policy`
  - `POST /api/guilds`, `PATCH/DELETE /api/guilds/{guildId}`,
    `POST /api/guilds/{guildId}/leave` and
    `GET/PATCH /api/guilds/{guildId}/admin-2fa` (cleaned and reserved names,
    plan guild caps 5/10/25, color, icon and banner media ownership, welcome
    and screening fields, the admin two-factor rule with the owner two-factor
    check, ownership transfer on leave, delete cleanup, and directory, welcome
    and member fields in the full guild payload)
  - `GET/POST /api/guilds/{guildId}/roles`,
    `PUT /api/guilds/{guildId}/roles/order`,
    `PATCH/DELETE /api/guilds/{guildId}/roles/{roleId}` and
    `PUT /api/guilds/{guildId}/members/{userId}/roles` (20 made-role cap,
    custom permission whitelist, color, hoist, ordering, member role limits,
    audit rows)
  - `POST /api/guilds/{guildId}/categories`, `PATCH/DELETE /api/categories/{categoryId}`,
    `POST /api/guilds/{guildId}/channels`, `PATCH/DELETE /api/channels/{channelId}`
    and `GET/PUT /api/channels/{channelId}/permissions` (name rules, text,
    voice and forum kinds, forum tags, category moves, last text channel
    guard, role and member overrides, two-factor rule, audit rows; realtime
    broadcasts and voice room evictions are not ported)
  - `POST /api/guilds/{guildId}/invite` and `POST /api/guilds/{guildId}/invites`
    (share/rotate, limited max uses and end time, permissions, two-factor rule
    on rotate, random 16-hex codes), `GET/POST /api/invites/{code}` (preview,
    join, use limits, ban and member checks, welcome message) and
    `GET /api/guilds/{guildId}/audit` (newest first, `before` cursor, actor
    and target shape)
  - `PATCH /api/guilds/{guildId}/members/{userId}/nickname`,
    `PATCH/DELETE /api/guilds/{guildId}/members/{userId}`,
    `PATCH /api/guilds/{guildId}/members/{userId}/timeout`,
    `GET /api/guilds/{guildId}/bans`,
    `PUT/DELETE /api/guilds/{guildId}/bans/{userId}` and
    `POST /api/guilds/{guildId}/transfer` (nickname cleaning, admin and
    two-factor rules, self and owner guards, bot rules, timeout choices and
    audit notes, ban upsert and timeout clearing, ownership transfer; voice
    and room evictions and broadcasts are not sent)
  - `GET/POST /api/channels/{channelId}/messages` (paging cursor, channel
    access, poll result shape, send with media, sticker, Giphy GIF download,
    AutoMod block/alert/timeout, mention inbox rows, reply alerts, emoji and
    sticker use counts, requested id and 12-per-10-second limit; bot slash
    commands and bot reply broadcasts are handled in `bots/commands.rs` and
    `bots/token.rs`)
  - `GET /api/channels/{channelId}/access`, `GET /api/messages/{messageId}/replies`,
    `PATCH/DELETE /api/messages/{messageId}` (edit rules, AutoMod and timeout
    checks, locked forum posts, delete with role rank, protected owner
    messages) and `POST /api/messages/{messageId}/reactions` (toggle, timed
    out and screening checks, reaction role grant/remove)
  - `GET /api/channels/{channelId}/reaction-roles`,
    `GET/PUT /api/messages/{messageId}/reaction-roles` and
    `DELETE /api/messages/{messageId}/reaction-roles/{emoji}`
  - `GET /api/channels/{channelId}/pins` and `PUT/DELETE /api/messages/{messageId}/pin`
    (text channel check, `pinMessages` permission, reply and forum guards,
    50-pin channel cap, pin order and shape)
  - `POST /api/channels/{channelId}/polls` and
    `POST /api/messages/{messageId}/poll/vote` (question and answer cleaning,
    2 to 10 answers, duration choices 0, 1, 24, 72 or 168 hours, single-choice
    vote add/remove, channel permissions, poll result shape, `message:create`
    broadcast, public vote counts without another voter's `myVote`, and a
    private vote event to the voter; `tests/polls.rs`)
  - `GET/POST /api/channels/{channelId}/forum-posts` and
    `PATCH /api/messages/{messageId}/forum-meta` (title, content, tag, locked
    and pinned rules, forum tag lists, sort and tag filters,
    manage-messages permission)
  - `POST /api/channels/{channelId}/read` and
    `POST /api/channels/{channelId}/typing` (timestamp and view-permission
    rules; no realtime typing event)
  - `GET /api/search/messages` (text, `from:`, `in:`, `has:` link/file/image/
    video filters, before/after dates, hidden-channel and content-match rules,
    direct-message hits with `dmId` and plan windows Free 365 days, Plus 1095
    days and Pro no limit)
  - `GET /api/saved`, `PUT/DELETE /api/messages/{messageId}/save` and
    `PUT/DELETE /api/dm-messages/{messageId}/save` (channel and DM saves,
    duplicate and access answers)
  - `GET /api/bootstrap` (first-load guild payloads, visible read state, channel
    metadata, notification preferences, saved ids, appearance, server layout,
    site origin and first channel page; metrics bumps not ported)
  - Guild extras: `GET /api/directory`, `POST /api/directory/{guildId}/join`,
    `PATCH /api/guilds/{guildId}/directory`, `GET /api/guilds/{guildId}/settings`,
    `DELETE /api/guilds/{guildId}/invites/{code}`, `POST /api/guilds/{guildId}/template`,
    `GET /api/templates`, `POST /api/templates/{id}/apply`,
    `GET/PUT /api/guilds/{guildId}/welcome`, event list/create/edit/delete and
    RSVP routes, and onboarding get/edit/rules/questions/review/approve/deny/accept
    (no socket broadcasts, permission-cache clears, metrics or push/email)
  - Moderation: `POST/GET /api/contact`, `PATCH /api/contact/{id}`,
    `GET /api/reports`, `PATCH /api/reports/{id}`, `POST /api/reports`,
    `GET /api/reports/mine`, operator people, CSV export, suspend/unsuspend,
    message/server delete, audit and directory remove/restore (no socket closes,
    broadcasts, push/email or voice evictions)
  - SFU routes are ported: `POST /api/channels/{id}/voice/sfu-token`,
    `POST /api/dms/{dmId}/call/sfu-token` and
    `POST /api/hangouts/{hangoutId}/call/sfu-token` (the direct routes need
    `SFU_DM=1`) share the Node access, rate-limit and metadata rules. Per-region
    SFU settings, multi-SFU webhook verification and Twirp admin calls are
    ported too; `SFU_SERVER_API=off` turns the admin calls off for tests.
  - Route groups that were listed here as remaining are now ported:
    `DELETE /api/account`, `GET /api/account/export`,
    `GET /api/admin/metrics`, `GET /api/link-preview` and `/link-preview/image`,
    `POST /api/messages/{id}/forward`,
    guild webhook list/create/rotate/delete and public webhook
    post/edit/delete, email invite create/list/delete/preview/accept,
    `/api/billing` plus checkout/confirm/portal/donate/donation-confirm,
    hangouts and messages, Discord import preview/import, and raw
    `POST /api/stripe/webhook` with Stripe signature verification and event
    dedupe. The raw `POST /api/sfu/webhook` route verifies LiveKit HS256 JWTs
    and removes seats on `participant_left`/`room_finished`, broadcasting
    `voice:leave`. Middleware skips JSON parsing, the cross-site guard and the
    API rate limit for the raw webhooks, like Node. Link-preview byte caps are
    enforced while streaming. Stage SFU tokens use the live voice seats;
    stage listeners stay receive-only. No API route group is known to be
    missing; real external calls (link-preview fetch, Stripe, Discord) and the
    email invite mail-send success path are not compared live.
  - Realtime broadcasts from HTTP writes live in `realtime_bridge.rs` and call
    the shared hub (`AppState::realtime_hub()`): channel message
    create/update/delete, reactions, pins, reaction-role member updates, DM
    create/change/update/delete/read/typing, channel typing, profile
    `user:update`, forwarding, webhook message create/update/delete, email
    invite joins, hangout messages, guild directory/welcome/event/onboarding
    events, and moderation socket close, message/DM delete, server delete and
    directory update events. Multi-region bus, bot gateway message dispatch,
    push delivery, slash-command invocation, component interactions, modal
    flows and bot reply broadcasts are wired.
  - Bots: developer bot list/create/edit/delete, token/oauth/secret/intents and
    server routes, public directory and listing, OAuth2 authorize and token
    exchange, and bot token routes for profile, commands, intents, interactions,
    media upload, guilds, channels and channel messages (gateway sessions,
    resume/replay and message dispatch are ported in `bot.rs`; slash commands,
    autocomplete, components, modals, reply broadcasts and remote-online bot
    presence are ported in `bots/commands.rs` and `bots/token.rs`)
  - `GET/PUT/DELETE /api/notification-prefs` (all, mentions and none levels,
    guild membership and channel view checks, 1 minute to 30 day mute time,
    upsert and clear), `GET /api/mentions`, `GET /api/replies` (unread counts,
    hidden-channel filtering, 240 and 120 unit content limits) and
    `POST /api/mentions/read`, `POST /api/replies/read` (UUID-only id list or
    mark all; no realtime events)
  - `GET/POST /api/guilds/{guildId}/automod` and
    `PATCH/DELETE /api/guilds/{guildId}/automod/{ruleId}` (25-rule cap,
    keyword, invite, mentions and link kinds, thresholds, actions, timeout
    lengths and audit rows)
  - `GET/POST /api/guilds/{guildId}/emojis`,
    `PATCH/DELETE /api/guilds/{guildId}/emojis/{emojiId}`,
    `PUT /api/guilds/{guildId}/emojis/order`, `GET/POST /api/guilds/{guildId}/stickers`,
    `PATCH/DELETE /api/guilds/{guildId}/stickers/{stickerId}`,
    `GET/POST /api/guilds/{guildId}/sounds` and
    `PATCH/DELETE /api/guilds/{guildId}/sounds/{soundId}` (name, description
    and media kind checks, caps and duplicate names; stickers and sounds write
    audit rows, and all three release the media row after reference checks; no
    realtime events)
  - Friend, block, user search, DM, group, DM invite, invite-link and missed
    call routes under `/api/friends`, `/api/blocks`, `/api/users/search`,
    `/api/dms`, `/api/dm-invites`, `/api/dm-invite-links` and
    `/api/dms/{dmId}/missed` (pending message requests, blocked and
    shared-server rules, group friendship checks, pair-to-group history,
    12-character invite codes, notify settings and missed-call rows; no
    realtime broadcasts, push delivery, call timers or voice rooms)
  - PostgreSQL check and startup migrations when `DATABASE_URL` is set.

Brevo email uses the Node API payload and templates. In email debug mode the
code is logged and returned in the JSON answer. Sends update the shared
`mail_health` row. `/api/status` ported the Node mail health cache, sender list
readiness check and `mail_health` fallback; failure alert logging and
`MAIL_ALERT_WEBHOOK` are ported in `mail.rs`, with one alert per failed state
and a 3 s webhook timeout. Password-changed and email-changed notices are sent in
the background without realtime socket closure or peer-bus revocation, because
the Rust hub is not ported. Profile updates store media IDs, delete old
background objects from R2 when configured and then delete old rows, but do
not emit `user:update` events. R2 upload, read, range and delete use the Node
SigV4 rules; reads buffer the object before the response instead of streaming
it like Node, which is a remaining difference for large R2 files. With R2 not
configured uploads keep bytes in PostgreSQL and rows that already hold an R2
key answer 502 as Node does. The base `/api`
middleware matches Node for security headers and CSP, the cross-site guard,
per-IP read/write/heavy budgets, `no-store`, JSON charset and the JSON body
rules, including gzip/deflate inflation before route readers. Guild and role
writes now send `guild:update` for server updates and `guild:members` for role
create/edit/delete/order, made-role assignment, base-role changes, nickname
changes and timeouts; invite joins broadcast `guild:members` and send
`guild:join` to the joining account; kick and ban broadcast `guild:members`
and send `guild:removed` to the removed account. Channel/category and guild
leave/delete socket broadcasts, presence on join, and the Node permission-cache
invalidation keys are still not ported. Message routes
match Node HTTP status, JSON bodies and database rows for lists, access,
replies, sends, edits, deletes, reactions, reaction roles and pins, but they
do not cover every broadcast, push or metrics side effect; bot slash commands
and bot command replies are now handled in `bots/commands.rs`. AutoMod rule
matching and enforcement (block, alert
audit row, timeout and timeout row) are ported inside message send and edit,
and the AutoMod rule management routes match Node for validation, caps, audit
rows and database state. Poll, forum, read, typing, search, saved, emoji,
sticker, sound and direct-message routes match Node status codes, JSON bodies,
audit rows and database state; they do not cover every realtime broadcast,
push delivery, call timer or voice event. Giphy GIF messages fetch and
store the GIF media with the Node rules, counting bytes while streaming and
stopping at the 10 MiB cap without buffering the whole body; the offline
parity check does not call the Giphy network. Message list and audit `limit`,
`before` query values follow Node `qs` coercion for duplicate keys and bracket
keys. Fractional values are truncated or ignored in Rust; Node passes them to
PostgreSQL as a non-integer parameter, which the database rejects. Poll result shapes are included in message lists; poll create and vote broadcasts and private voter updates are covered by `tests/polls.rs`. Still Node only: R2 backup and
migrate scripts, and the public download disk cache. The canonical www redirect,
public page limiter, SEO/PWA files, invite landing, directory filters and main
app-shell deep links are now ported in Rust. The
non-API frontend, static and SEO routes remain partly Node-only where noted. Slash commands, components, modals,
remote-online bot presence and mail alert webhooks are ported; the dedicated
Rust bot flow test is `tests/bot_commands.rs`. Duplicate and bracket query values
for `kind` and `name` follow Node `qs` string coercion. Parity compares chosen
binary media headers and JSON API headers. The new profile and preference
routes use the Node JSON body rules: JSON content types only, a 96 KiB cap,
objects or arrays only, an empty body as an empty object, and a JSON `Bad
request.` error for malformed input. A length cap that cuts an astral
character in the middle stores U+FFFD where Node keeps a lone UTF-16
surrogate. Scheduled messages with a fractional `sendAt` are truncated in Rust;
Node passes the value to the PostgreSQL BIGINT insert and that insert fails.
A finite category `position` above the 32-bit integer range is clamped in
Rust; Node passes the value to an integer column and that write fails.
`GET /api/rtc-config` strips one trailing slash from `CF_TURN_API_BASE` like
Node and uses the raw `CF_TURN_KEY_ID` in its cache key, while trimming the key
for the request. Push is off after `AppState::new` unless
`with_push_private_key` or both VAPID environment values are set. The dummy bcrypt hash is built at startup so
the first unknown-account recovery request does the same one hash as a known
account.

## Run

```sh
cd rust
cargo fmt --check
cargo clippy --all-targets -- -D warnings
DATABASE_URL=postgres://postgres:test@127.0.0.1:5432/postgres cargo test
cargo run -p cove-server
```

`cove-server` reads `HOST`, `COVE_PORT` (or `PORT`), `DATABASE_URL`,
`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `SITE_ORIGIN`, `SUPPORT_EMAIL`, `OPERATOR_NAME`,
`OPERATOR_USERNAME`, `ALLOW_SIGNUP`, `TRUST_PROXY`, `TURNSTILE_SECRET_KEY`,
`TURNSTILE_SITE_KEY`, `BREVO_API_KEY`, `MAIL_FROM`, `MAIL_FROM_NAME`,
`COVE_EMAIL_DEBUG`, `FLY_REGION`, `COVE_REGIONS`, `COVE_RATE_LIMIT`,
`COVE_ANALYTICS`, `COVE_RUST_VERSION`, `SFU_URL`, `SFU_API_KEY`,
`SFU_API_SECRET`, optional `SFU_URL_<REGION>`, `SFU_API_KEY_<REGION>` and
`SFU_API_SECRET_<REGION>` overrides for `FLY_REGION`, `SFU_DM=1` for direct
call tokens, `SFU_SERVER_API=off` to disable LiveKit admin calls, and the R2 values `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`,
`R2_SECRET_ACCESS_KEY`, `R2_BUCKET` and optional `R2_ENDPOINT`, plus
`CF_TURN_KEY_ID`, `CF_TURN_KEY_API_TOKEN`, optional `CF_TURN_TTL` and
`CF_TURN_API_BASE`, `STUN_URLS`, `TURN_URLS`, `TURN_USERNAME` and
`TURN_PASSWORD`. R2 is used only
when all four required values are set; an `http://` `R2_ENDPOINT` selects plain
HTTP for local mocks. Web Push is enabled only when both VAPID keys are set.
API rate limits run when `NODE_ENV=production` or `COVE_RATE_LIMIT=on`. A
missing or unparseable `DATABASE_URL` reports `database: "down"` and
`ok: false` in `/api/status` like Node (the binary still stops at startup for a
bad URL instead of serving with it). `/api/status` `version` is
`COVE_RUST_VERSION` or the crate version (`0.1.0`); set it to the
`package.json` version to match Node's value. It defaults to `127.0.0.1:8787`.
The Node server stays on that port in normal use, so pick another port when
running the Rust preview next to it.

The migration test uses `DATABASE_URL` when it is set. On a fresh database it
applies all 13 shared migrations and checks that a second run applies none.
It also checks the baseline checksum against Node's value, rejects a changed
already-applied migration and backfills an empty checksum. Without
`DATABASE_URL` the test is skipped.

The account tests use `DATABASE_URL` when it is set and skip without it. They
insert a real user and session, then check `/api/me` for a live, expired,
unknown and suspended session. They also check `/api/config` fields and the
desktop update flag. The auth tests cover login success, cookie attributes,
session and login-event writes, wrong password, unknown account, email login,
unverified email, suspension, 2FA challenge rows, 2FA TOTP and single-use
recovery codes, expired and suspended challenges, the 429 route limit per
address, old desktop refusal, logout and missing-database answers. The
register tests cover username-only sign-up with its default server, channels,
invite and session, validation and closed sign-up answers, email sign-up in
debug mode, wrong and resent codes, old-code fallback, the 2FA verify branch,
forgot/reset password with session and recovery-code clearing, and
recovery-code sign-in with single-use codes and TOTP kept on. The settings
tests cover two-factor setup/enable/disable and hashed recovery codes, email
change validation, resend, conflict handling and verification, password
change keeping the current session and clearing other sessions/challenges/
resets while keeping account recovery codes, recovery-code replacement with
two-factor checks, session listing and revocation, onboarding dismiss,
invite-shared COALESCE behavior and usage-limit windows and counts. The
profile tests cover sequential field updates, custom status cleaning, media
UUID/ownership/kind checks, background replacement and clearing, appearance
validation and stored JSON, and server-layout filtering, folders and stored
JSON. The media tests cover image upload, replacement pruning, range and cache
headers, all upload kinds and validation errors, file metadata and download
headers, plan caps, the hourly upload limit, channel role and override
permissions, DM access, guild emoji/sticker/sound membership reads and the
R2 row fallback. A media prune database test checks the 7-day cutoff and every
keep reference (messages, direct messages, user avatar/banner/background,
guild icon/banner, emoji, sticker and sound) plus R2-off row removal. R2 unit
tests check the fixed Node SigV4 vectors and a local mock S3 upload/read/range/
delete round trip. Middleware unit and router tests cover CSP and analytics,
origin checks, JSON body rules, gzip/deflate, rate budgets and headers. The account-extras tests cover push subscribe/unsubscribe, device caps,
disabled and public-only answers, the RTC route, plus draft and
scheduled-message validation, permissions, screening, timeouts, mentions,
pending/blocked DMs, delete ownership and the draft 240-per-minute and
scheduled 30-per-minute limits. The guild tests cover guild create, update,
delete and leave, plan caps and the admin two-factor rule, roles, role order,
role limits, member roles and audit rows, plus categories, channels, forum
tags, last text channel, permission overrides and two-factor
rules. The invite and member tests cover invite share/rotate, limited use,
preview and join with the welcome message, nickname, role changes, kick
cleanup, timeout audit notes, bans, audit list, transfer and self guards. The
message tests cover list flags, send with media, emoji uses, replies and
reply alerts, mentions, AutoMod block and timeout, edit and delete rules,
reaction toggling, reaction role grant/remove, pins and pin unpin. The Rust
account
parity check adds push/RTC scenarios with a mock Cloudflare TURN server,
runs draft and scheduled-message flows against Node, and compares guild,
role, category, channel, override, invite, member moderation, message,
reaction, reaction role, pin, poll, forum, activity, search, saved, AutoMod,
emoji, sticker, sound, friend, block, DM, group, invite, missed-call, notification
preference, mention and reply flows against Node on one database, plus
bootstrap, full directory, settings, invite delete, template, welcome, event,
onboarding, contact, report, operator user/CSV/suspend/delete/audit/directory,
bot developer, token, OAuth form exchange, bot token API, listing and delete
flows, plus operator metrics, link-preview validation, forwarding, SFU disabled
and configured tokens, webhooks, email invites, billing summary and Stripe-unset
errors, hangouts, Discord import validation, privacy export/delete guards and
success, and raw Stripe webhook handling. Real external network calls (link
preview fetch, Stripe API, Discord API) and the email invite mail-send success
path are not compared live. The message extras tests cover polls, forums,
read, typing, search and saved messages; the asset tests cover AutoMod and
emoji, sticker and sound management; the DM tests cover friends, requests,
messages, blocks, groups, invite links and missed calls. The edge
tests cover expired and attempt-capped email codes, suspended email verification,
unverified and limited forgot-password answers, and expired and
attempt-capped password reset rows. Unit tests cover TOTP RFC vectors,
password truncation, secure-cookie trust, name rules, email and code shape,
JavaScript string coercion and number coercion, text cleaning, appearance and
layout cleaners, custom status cleaning, media MIME and image-size readers,
audio duration and anti-spoof checks, media upload caps and download/range
headers, mail templates and Turnstile form verification.
A local mock Brevo server checks the send payload, accepted, rejected and
unanswered requests, and the `mail_health` row. Mail tests also cover the
failure alert state machine and a mock alert webhook. No live Brevo or alert
webhook message is sent by the tests. `tests/bot_commands.rs` covers command
registration and listing, slash dispatch with required and listed-choice
validation, bot replies with broadcasts, static and live autocomplete,
button/select checks, in-place component updates, modal open and submit checks,
reply updates and the 409/404 guards.

From the repo root with the same `DATABASE_URL`:

- `npm run check:rust-migrations` makes Node read the Rust-migrated database
  and checks equal checksums and zero new migrations.
- `npm run check:rust-account` starts the Node and Rust servers on one
  database and compares `/api/config` for default, custom and scheme-less
  origin settings, plus `/api/me` for a live session and a signed-out request.
  It also compares login success (JSON, cookie attributes, session `/api/me`),
  wrong password, logout (JSON, cleared cookie, signed-out `/api/me`) and the
  2FA start, wrong code and TOTP completion flow. It compares `/api/names/policy`,
  username-only sign-up with its default server and session, email sign-up in
  debug mode with wrong-code, resend and old-code verification paths, forgot
  and reset password with session and recovery-code clearing, and
  recovery-code sign-in with a wrong code, single use and TOTP still on.
  It also compares the signed-out and signed-in account security routes,
  two-factor setup/enable/disable shape and database state, email change with
  resend and verification, password change and session cleanup, account
  recovery-code replacement, device session listing, usage limits, onboarding
  dismiss, invite-shared, profile edits (including non-string display names,
  JavaScript number coercion, U+0085, malformed and non-JSON bodies), background
  cleanup, appearance saves, server-layout responses and media uploads, ranges,
  chosen binary media headers and JSON API headers, duplicate query values,
  file headers, channel/DM/guild permissions and R2 row answers. A
  `COVE_RATE_LIMIT=on` scenario compares security and CSP headers, JSON
  `no-store`/charset, Origin and `Sec-Fetch-Site` blocks, gzip/deflate bodies,
  malformed, primitive, oversize and non-JSON bodies, write/read/heavy rate
  limit hits and `/api/status` skip. An R2 scenario uses a local S3 mock that
  verifies the real SigV4 signature, then compares R2 upload rows, serve and
  range answers, missing-object 404 and background replacement object and row
  deletion. It also compares guild, role, category, channel and permission
  override flows against Node with matching status codes, JSON bodies, audit
  rows and database state. Sign-up bodies with different generated values are
  compared after removing ids, usernames, tags and colors, with database state
  checked separately.
  The account check also compares the `/api/status` key set, types and shared
  values against Node. `scripts/checks/sfu-webhook.mjs` tests Node SFU webhook
  verification and seat cleanup, `scripts/checks/sfu-admin.mjs` tests regional
  config, admin tokens and Twirp calls (with a local mock), and
  `scripts/checks/voice-sfu-client.mjs` tests the Node React client's SFU
  transport (including mesh fallback) against a local LiveKit server; Rust SFU
  tests are unit tests in `sfu.rs`, `tests/sfu_calls.rs` and
  `tests/sfu_webhook.rs`. CI runs the account check after the Rust tests.

See `docs/RUST_REWRITE_PLAN.md` for the full phases and test gates.
