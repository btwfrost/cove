# Rust rewrite plan

Status: **Phase 1 and early Phase 2 in progress**. A real Rust workspace lives
in `rust/` with `cove-protocol`, `cove-db`, `cove-realtime`, `cove-server`,
`cove-web` and `cove-desktop`. `cove-server` now spawns workers for scheduled
message delivery (2s channel and DM/group delivery with broadcasts, mentions and
unread counts), renewal reminder emails, hourly session purge and retention
prune. Encrypted Web Push (VAPID ES256 + RFC 8291 aes128gcm) is implemented and
wired to mention, DM, group/invite, scheduled, and offline call-ring pushes,
with 404/410 subscription cleanup. `cove-realtime` runs
the WebSocket gateway and closes removed session sockets with 4401 on logout,
revoke, password change and reset; it now ports voice rooms, stage seats,
`voice:join/leave/state/soundboard/stage`, WebRTC `rtc` relay, DM/group/hangout
call ring with 30s timeout, missed-call rows and call-end/active events,
offline ring push hook, and exposes local voice seats to SFU stage-token
policy. Server hooks clear/evict local voice seats on channel and guild delete,
permission/role/member/timeout changes and AutoMod timeouts. Multi-region bus
is now ported: peer event forwarding with retry queues and dedupe, remote
presence and voice caches, fresh peer seat admission, private `/internal/*`
peer routes, peer eviction/revoke/stage calls, peer health and the voice drift
monitor. A two-server smoke on `iad` and `sjc` with one database passed remote
presence, chat forwarding, remote voice join and peer eviction, peer session
revoke, and `/api/status` peer/drift fields. Bot gateway sessions, resume/replay,
intents and message channel dispatch are ported and passed a live test;
slash-command listing, invocation, autocomplete, component interactions, modal
submit, reply broadcasts and remote-online bot presence are now ported too.
`tests/bot_commands.rs` covers command, component and modal flows on one
server; remote-machine bot presence uses the bus and is not exercised by that
test. Mail failure alerts and `MAIL_ALERT_WEBHOOK` are ported in `mail.rs`. SFU server webhooks are ported in
Node and Rust, and `/api/status` now returns the Node field set; both passed
live checks with real LiveKit 1.14.1 delivery and a shared database.
`/ws` handshake, Origin
check, per-IP handshake budget, session cookie and bot token auth, socket caps,
ping heartbeat with session revalidation, local hub presence, `ready`,
`heartbeat:ack`, `pong`, `status` and `typing` frames, close cleanup and
account/session close with 4401. HTTP routes share its hub and broadcast
channel message create/update/delete, reactions, pins, reaction-role member
updates, DM create/change/update/delete/read/typing, channel typing, profile
updates, forwarding, webhook messages, email-invite joins, hangout messages,
guild directory/welcome/event/onboarding events and moderation socket close,
message/DM delete, server delete and directory update events. Voice/RTC frames,
call rings, push delivery, the multi-region bus and bot gateway message
sessions/replay/dispatch are ported; slash-command invocation, autocomplete,
components, modals and remote-online presence are handled by `cove-server`
through the same hub and bus. SFU voice in Rust includes regional config
(`SFU_URL_<REGION>` and friends via `FLY_REGION`), channel and DM/hangout call
tokens, multi-SFU webhook verification and room parsing, and LiveKit Twirp
admin calls installed as stage and eviction hooks (`tests/sfu_calls.rs` and
`tests/sfu_webhook.rs`; mock HTTP plus local DB tests).
`cove-web` is served by `cove-server` on the same origin as the API and `/ws`:
login, registration, 2FA, logout, email verification and password reset call
the Rust auth API; `/app` loads bootstrap and channel messages, sends messages,
typing and read calls, handles core `/ws` events, and adds DM/friends views,
friend search and requests, blocks, attachment upload/rendering and a settings
dialog for profile, password and theme. It was tested live in a browser against
a running Rust server and passed login, bootstrap, channel switching, message
send, DM/friends views, friend request and profile save with no console errors.
It now includes message edit/delete, group DM management, voice/stage panels
and controls, DM/group/hangout calls with mesh WebRTC, Hangouts list/create/
chat/call, a soundboard button, speaking indicators and an optional LiveKit SFU
client with the browser SDK bundled locally, SFU only while connected and mesh
only as fallback; live Chromium checks passed message edit, voice join, hangout
create/chat/call and soundboard use. The Rust web client's chat parity pass
added reactions, inline reply previews, thread replies, pins, saved messages,
message search with jump-to-message, poll cards with voting and a poll
composer, and message action panels. The batch also added DM search, panel
attachment previews, a read-only thread composer guard, thread draft
preservation on updates and older-history walk (up to eight pages) for
jump-to-message. Rust poll create and vote broadcasts now match Node (public
counts without another voter's `myVote`, private voter update), with the
client keeping its own vote on merge; `tests/polls.rs` passed against
PostgreSQL. The web client now has message forwarding: a Forward action on channel
messages opens a searchable picker of server text channels, calls the Rust
forward route, shows a forwarded-from channel and server label, and suppresses
own-message and forwarded-copy notices like Node. A notification inbox in the
sidebar header has Mentions, Replies, Requests and Unread tabs with read
marking, friend-request actions, live unread updates and Mark all read.
Messages show link preview cards from the Rust preview API with the server image
proxy. Server settings has all Node tabs in Node order: Overview, Roles, Emoji,
Stickers, Soundboard, Onboarding, Welcome, Webhooks, Members, Events, AutoMod,
Bans, Audit log, Invites and Danger zone. It has overview edits, made role
create/edit/reorder/delete and show separately, member role assignment, base
role changes, member search, nickname, timeout/clear, ownership transfer, ban
reason, live member refreshes, ban/unban, kick, audit entries, emoji
upload/rename/reorder/delete, sticker and soundboard clip add/play/delete,
onboarding rules and join questions with screening/review switches and queue
approve/deny plus the member-facing onboarding gate, welcome
switch/description/featured channels, webhook create/rotate/delete, event
create/edit/delete and RSVP, AutoMod rule create/pause/resume/delete and
enforcement, limited/rotated/revoked invites and email invite list/cancel/send,
leave, owner-only server delete, Escape focus return, and hidden staff tabs and
controls for plain members. Server overview also supports icon and banner
upload and removal, covered by the browser check with unsaved draft preservation.
Members can see the welcome screen, open a featured channel and dismiss it;
the browser check verifies that dismissal persists across reload. The Rust server now serves the public website: guest `/` (signed-in `/` opens
the app), about, FAQ, plans/pricing, support, donate, contact, rules, terms,
privacy, status, Discord comparison, download links, import guide, public
server directory and bot pages (`/bots`, `/bots/directory`), using the shared
status and page helpers. Public directory links use `/app?join=<id>`, listing
cards show tags, icons and official marks, and `/servers?tag=` filters by topic;
`tests/ui.rs` and the browser check cover tag filtering and a signed-in Join
through `/app?join=<id>`. Public delivery now also serves `/invite/{code}`
(16-char link redirect and email-invite landing/gone page), `/robots.txt`,
`/sitemap.xml`, `/manifest.webmanifest`, `/site.webmanifest`, `/service-worker`,
PWA icons, canonical `www` redirect, public-page limiter and app-shell routes
for `/dms`, `/friends`, `/g/{guild}/{channel}`, `/dm/{dm_id}` and
`/settings/{tab}`; `/settings/account` opens the account tab and keeps query
parameters (for billing returns). The Rust web user settings now have Profile,
Appearance, Account and plans, Notifications, Privacy and safety, Developer,
Legal and about, Devices and Your data tabs: avatar/banner upload, accent
color, email change/verify, password checks, recovery codes, 2FA setup UI,
sessions/sign-out-others, plan cards/terms and checkout/portal actions, desktop
notices and push subscribe/unsubscribe, per-sound controls, blocked people
with Unblock, legal/about links, voice preferences and microphone level test,
background upload/dim/remove, export and account deletion. The separate
The Rust web client now has a user report dialog on channel and DM messages
with Privacy report history, and the `/admin` operator inbox can mark reports
handled, save a note, delete a reported message and download the users CSV.
The Rust `/admin` operator inbox page also covers reports, private contact messages,
public directory remove/restore, server search/takedown, people search with
suspend/unsuspend, the operator audit log and 14-day numbers; its APIs keep the
existing operator check. Remaining gaps are mapped in `docs/RUST_PARITY.md`;
they include bot developer/OAuth UI, server directory listing controls,
download cache streaming, live vendor and SFU verification, mobile and desktop
parity. The isolated two-region Fly rehearsal for the Rust image passed two
rounds, including a 9-check browser tone/voice/report/admin run, Windows
desktop smoke, backup/restore and a read-only Node rollback drill (see the run
log in `docs/RUST_CUTOVER_REHEARSAL.md`); production data copy, live vendor
checks and production cutover remain.
Invite and asset controls are owner/admin-only, while onboarding, welcome,
webhooks and events also accept Manage server. Open tabs reload only for
matching guild events, socket-triggered reloads keep typed form drafts, the
welcome screen stops at 8 featured channels, and rule and event text limits
match the server. It also has server management: create, rename, invite, join
and leave a server, create channels and copy an invite link.
Copied `/invite/<code>` and `/i/<code>` links open the app join dialog, and a
signed-out recipient signs in and returns to it; a new account keeps the
invite through register and verify-email back to the join dialog. Rename,
channel-creation and invite controls show only when the member has
`manageGuild`, `manageChannels` and `createInvites`. The committed Playwright
check `scripts/checks/rust-web-chat.mjs` starts the built Rust server on a
throwaway database and passed 83 checks locally with browser sessions: public guest pages, public directory tag filters and Join link membership, the support-to-donate redirect, the signed-in contact form and signed-in `/`, account plan load, notifications/privacy/developer/legal tabs, the operator inbox gating and reports/contact/directory/server/people/audit/numbers actions, account email change with the debug code, recovery codes, two-factor setup entry and cancel, password mismatch check, device sessions and sign-out-others, background upload/dim/remove, account export link and deletion, server
create/rename/invite/join/leave, text and voice channel creation, a signed-out
invite link through login, the new-account register/verify-email flow, hidden
management controls for members without permission, live messages and
reactions, inline replies, threads with draft preservation, pins, saved
messages, search with older-history jump, poll creation, public counts, private
votes, vote removal, forwarding through the channel picker with its source
label, a member seeing the forwarded copy, a member without send permission
seeing the forward alert, the notification inbox with mentions, replies,
friend-request decline and acceptance, unread channels, Mark all read, live
unread updates, a direct-message row, Escape focus return and channel and DM
jumps, link preview cards from a mocked API, null preview results and Giphy
GIF-only messages skipping cards, server overview saves with an invalid color
rejected, made role creation and deletion, made role assignment, switching a
member base role between admin and member, a joining member appearing live in
open settings, banning and unbanning a member, kicking a rejoined member, the
audit log, server settings Escape focus return, hidden staff server settings tabs and controls for plain members, custom emoji upload/rename/reorder/delete, sticker add/delete, soundboard clip add/delete, onboarding rules and join questions, welcome screen and featured channel save, webhook create/rotate/delete, events create/RSVP/edit/delete with a live member RSVP keeping the edit draft, limited invite create/revoke and email invite cancel, owner danger zone view, the new tabs without staff controls for plain members, a new member leaving through the danger zone, onboarding screening and review approval/denial, invite rotation, a disposable server deleted through the danger zone, and no browser errors. The public and account checks cover every written public page, guest navigation, contact form limits and send, signed-in root app loading, email change and verification, recovery codes, 2FA setup cancel, password confirmation, sessions, background picture controls, export link and account deletion. That check caught
and fixed poll merge clearing a removed vote when the server sends an explicit
`myVote: null`. CI's `rust` job installs Chromium and runs this check. Not
covered there: webhook delivery, voice-room soundboard socket playback, live
plan checkout/portal, push delivery to a real device, operator CSV download and
report-message deletion in the inbox, 2FA enable/disable UI,
DM search, poll expiry, forum poll restrictions and mobile layout. The check also covers the member
onboarding gate UI through pending review and live approval, AutoMod rule CRUD
and blocking, role edit/show separately/reorder, member search/nickname/
timeout/clear, ban reason, ownership transfer, soundboard playback through a
mocked Audio object, and email invite send/preview/accept through a local
Brevo mock server. Against a real local LiveKit 1.14.1
server, two browser participants both reached `SFU` connected, opened one
WebRTC connection each, published audio tracks to LiveKit, and showed local
and remote speaking indicators toggling with real speech audio. The Node React
web client now also uses the SFU for server voice and stage rooms, keeping mesh
connections for camera/screen share and restoring mesh audio on fallback or
disconnect; browser-page CSP adds the configured `SFU_URL` origin. Its live
check `scripts/checks/voice-sfu-client.mjs` passed two-browser 440 Hz SFU audio,
mesh camera/screen video, 503 mesh fallback and stage promotion/demotion; mic
switch during SFU, a mid-call SFU network drop and remote TLS LiveKit were not
live-tested. SFU and mesh are chosen per client, so a mixed call where one participant
falls back to mesh while others stay on SFU does not bridge audio between
them; that case was not live-tested. `cove-web` has no WASM build (target not
installed); the React app remains the production client.
`cove-desktop` (version `1.0.20`) ports the Electron shell's main behaviors
behind `gui`: local login window with Turnstile embed, 2FA/forgot/reset,
cookie session check, splash, native call popups, notification bridge,
menus/tray, permission handler, update download/SHA-512 verify/install
staging, single instance and smoke exit. A live run passed login to the
signed-in main window, and a real DM call to the hidden debug desktop app
showed a visible, on-screen, topmost native call popup; Open, Dismiss and
call-end auto-close passed live. Remote-origin Tauri ACL permissions and lazy
`__TAURI_INTERNALS__` resolution were fixed for the bridge. The latest NSIS
installer (`Cove_1.0.20_x64-setup.exe`) installed, ran and uninstalled cleanly;
in the installed copy the default WebView2 screen picker resolved to a live
monitor track (`screen:0:0`, 3842x2162, 30 fps), and microphone and camera
opened live hardware tracks. Splash runtime and notification clicks were not
rechecked this round; remaining differences are the WebView2 screen picker,
normal topmost level, native toast for the tray notice and the custom update
feed downloader. A further desktop parity pass added sign-in handover with
login close, splash timing and a 20 s main reveal fallback, unlimited 10 s
hidden retry, auth commands limited to the login window, UTF-16 limits for
username/password/2FA/forgot/Turnstile, warning dialogs for manual updater
errors, notice cleanup, `devtools` window flags, unminimize on restore and the
full Cove-origin check. Format, clippy, the 16 `cargo test -p cove-desktop
--features gui` tests and `cargo build -p cove-desktop --features gui` passed;
no live GUI run was done in that pass. Remaining differences also include no
menu auto-hide or login menu, no load-failure logging hook, no spellcheck
setter, call popup movable/fullscreenable flags and no smoke profile
isolation/`--user-data-dir`. The Electron app remains the production desktop
client. `cove-server` merges the
`/ws` route, the web UI and answers `/api/status`, `/api/health`, `/api/push/key`, `/api/config`,
`/api/me`, `GET /api/names/policy`, `POST /api/auth/login`,
`POST /api/auth/2fa`, `POST /api/auth/logout`, `POST /api/auth/register`,
`POST /api/auth/verify-email`, `POST /api/auth/resend-code`,
`POST /api/auth/forgot-password`, `POST /api/auth/reset-password`,
`POST /api/auth/recovery`, `POST /api/2fa/setup`, `POST /api/2fa/enable`,
`POST /api/2fa/disable`, `POST /api/me/onboarding/dismiss`,
`POST /api/me/email`, `POST /api/me/email/resend`, `DELETE /api/me/email`,
`POST /api/me/email/verify`, `POST /api/me/password`,
`GET/POST /api/me/recovery-codes`, `GET /api/limits`,
`POST /api/invites/shared`, `GET/DELETE /api/account/sessions`,
`DELETE /api/account/sessions/{id}`, `PATCH /api/me`,
`PUT /api/account/appearance`, `PUT /api/account/server-layout`,
`POST /api/media`, `GET /api/media/{id}`, `POST /api/push/subscribe`,
`POST /api/push/unsubscribe`, `GET /api/rtc-config`, `GET/PUT /api/drafts`,
`GET/POST /api/scheduled` and `DELETE /api/scheduled/{id}`,
`DELETE /api/account`, `GET /api/account/export`, `GET /api/admin/metrics`,
`GET /api/link-preview` and `/link-preview/image`, `POST /api/messages/{id}/forward`,
`POST /api/channels/{id}/voice/sfu-token`, guild webhooks and public webhook
messages, email invitations, `/api/billing` routes, hangouts, Discord import and
raw `POST /api/stripe/webhook` (signature verification, idempotent event dedupe),
`GET /api/bootstrap`, `GET/POST /api/contact`, `GET /api/reports`, `POST /api/reports`,
`GET /api/reports/mine`, the operator `/api/admin` routes, `GET /api/directory`,
`POST /api/directory/{guildId}/join`, `PATCH /api/guilds/{guildId}/directory`,
`GET /api/guilds/{guildId}/settings`, `DELETE /api/guilds/{guildId}/invites/{code}`,
guild template, welcome, event and onboarding routes, bot developer, token,
directory and OAuth2 routes under `/api/bots`, `/api/bot` and `/api/oauth2`,
`GET/POST /api/guilds/{guildId}/automod`,
`PATCH/DELETE /api/guilds/{guildId}/automod/{ruleId}`,
`GET/POST /api/guilds/{guildId}/emojis`,
`PATCH/DELETE /api/guilds/{guildId}/emojis/{emojiId}`,
`PUT /api/guilds/{guildId}/emojis/order`,
`GET/POST /api/guilds/{guildId}/stickers`,
`PATCH/DELETE /api/guilds/{guildId}/stickers/{stickerId}`,
`GET/POST /api/guilds/{guildId}/sounds`,
`PATCH/DELETE /api/guilds/{guildId}/sounds/{soundId}`,
`POST /api/channels/{channelId}/polls`,
`POST /api/messages/{messageId}/poll/vote`,
`GET/POST /api/channels/{channelId}/forum-posts`,
`PATCH /api/messages/{messageId}/forum-meta`,
`POST /api/channels/{channelId}/read`,
`POST /api/channels/{channelId}/typing`,
`GET /api/search/messages`, `GET /api/saved`,
`GET/PUT/DELETE /api/notification-prefs`, `GET /api/mentions`, `GET /api/replies`,
`POST /api/mentions/read`, `POST /api/replies/read`,
`PUT/DELETE /api/messages/{messageId}/save`,
`PUT/DELETE /api/dm-messages/{messageId}/save`, the friend, block, user search,
DM, group, DM invite, invite-link and missed-call routes under `/api/friends`,
`/api/blocks`, `/api/users/search`, `/api/dms`, `/api/dm-invites`,
`/api/dm-invite-links` and `/api/dms/{dmId}/missed`, checks PostgreSQL when
`DATABASE_URL` is set, and applies the shared SQL migrations at startup
through `cove-db`. `cove-db` embeds `server/migrations`
with Node's exact file filter, writes the same `schema_migrations` rows and
SHA-256 checksums as Node, and uses the same advisory lock id
(transaction-scoped), so both services can share one database. `/api/me`
reads the real `cove_session` cookie, checks the 30-day session window and
account suspension, touches `last_seen_at`, and returns the same JSON shape as
Node for the current account. Rust password login, second factor and logout
now match the Node contract for bcrypt prehash and legacy passwords, address
rate limiting, desktop minimum version, optional Turnstile, suspension,
unverified email, 2FA challenge creation, `sessions` and `login_events` rows
in one transaction and the `cove_session` cookie. The 2FA route checks an
unexpired challenge and suspension, then accepts a TOTP code or a single-use
recovery code before it creates the session and cookie. Logout deletes the
session row and clears the cookie, but does not close open realtime sockets
because the Rust hub is not ported. The rate limit follows the Node
Cloudflare and Fly address trust rules and uses the socket peer when no Fly
header is present. Rust sign-up, email verification, code resend, forgot and
reset password, and recovery-code sign-in now match the Node contract: name
and password rules, email code hashes with fallback hashes, expiry and attempt
caps, hashed reset and recovery codes, default server creation with channels
and invite, session and cookie creation, transaction-based password changes
that clear sessions, challenges, resets and recovery codes, and TOTP left on
for recovery-code sign-in. Brevo email uses the Node payload and templates;
debug mode logs and returns the code, and sends update `mail_health`. The
dummy bcrypt hash is built at startup. Rust account security now also matches
Node two-factor setup/challenge/disable (secret and otpauth URL, eight hashed
recovery codes, TOTP or single-use recovery-code confirmation), email change
with current-password and authenticator checks, resend, clear and
verification with conflict recheck, background email-changed notice and
password-reset cleanup, signed-in password change that keeps the current
session and clears other sessions/challenges/resets, account recovery-code
listing and replacement, signed-in device list and revocation, onboarding
dismiss, invite-shared marker and usage limits. Rust profile edits now match
Node sequential field updates for display name, status, accent, bio and
custom status, media UUID ownership and kind checks for avatar, banner and
background, old background row removal, appearance theme/background/dim
cleaning, and server-layout guild filtering, folder cleaning and stored JSON.
Profile updates do not emit `user:update` socket events. Replacing or clearing
a background deletes the old stored R2 object (when R2 is configured) and then
the old row, as Node does. The new profile routes also follow the Node JSON
body rules and JavaScript value coercion tested in parity; a length cap that
cuts an astral character in the middle stores U+FFFD where Node keeps a lone
UTF-16 surrogate. Rust media uploads and reads also follow the Node contracts:
all 13 media kinds, plan and kind byte caps, byte-based image, video and audio
type checks, sticker dimensions, container sound length with anti-spoof checks,
file name cleanup, PostgreSQL byte storage, avatar/banner old row pruning,
private channel and DM checks with role and override permissions, guild emoji,
sticker and sound membership checks, safe download headers and byte ranges.
Rust also has the R2 storage client: SigV4 `PUT`, `GET` and `DELETE` with the
Node signer rules, configured by `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`,
`R2_SECRET_ACCESS_KEY` and `R2_BUCKET`, plus optional `R2_ENDPOINT` (an
`http://` endpoint uses plain HTTP for local mocks). When R2 is configured,
uploads put the bytes first, roll back the object if the row insert fails, and
save a row with `bytes` NULL and `url` as `media/{id}`; reads serve the object
through the app checks with range and 404/502 answers, but buffer the whole
object before the response instead of streaming it like Node; profile background
replacement and prune delete old objects. The startup media prune job runs
once after 60 seconds and then daily, with the Node 7-day cutoff, 300-row
batch and keep checks for messages, direct messages, users, guilds, emojis,
stickers and sounds. With R2 not configured, Rust stores bytes in PostgreSQL
and answers 502 for a row that holds an R2 key, as Node does when R2 is not
configured. Rust Web Push subscription routes now match Node `POST /api/push/subscribe`
and `POST /api/push/unsubscribe`, with `GET /api/push/key` reporting enabled
only when both `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY` are set. Subscribe
checks sign-in, the enabled switch, the per-IP `push:<ip>` 20-per-hour limit,
the HTTPS endpoint allowlist (allowed push hosts and their subdomains), UTF-16
text caps, the ten-device account cap, upsert updates for the same endpoint
and owner, and endpoint deletion for unsubscribe. Rust `GET /api/rtc-config`
matches the Node ICE server answer: default STUN, `STUN_URLS`, static TURN from
`TURN_URLS`, `TURN_USERNAME` and `TURN_PASSWORD`, and Cloudflare TURN from
`CF_TURN_KEY_ID`, `CF_TURN_KEY_API_TOKEN`, optional `CF_TURN_TTL` and optional
`CF_TURN_API_BASE` with a 6-second timeout and the Node cache key/TTL rules;
a failed Cloudflare call falls back to static TURN or STUN. Rust draft routes
now match Node `GET/PUT /api/drafts`: scope validation, channel view and DM
membership checks, UTF-16 4000 cap, blank content deletion, 240-per-minute
limit and the same list shape. Rust scheduled-message storage routes match
Node `GET/POST /api/scheduled` and `DELETE /api/scheduled/{id}`: scope, UUID,
contact-text, length and 1 second to 30 day time checks; channel view/send
permissions with made-role overrides; timeout, screening and mention-all
checks; DM pending, blocked and group rules; joined channel/guild/DM names;
30-per-minute create limit; list order; and delete ownership. Rust truncates a
fractional scheduled `sendAt`; Node passes it to the PostgreSQL BIGINT insert
and that insert fails, which is the one deliberate difference in this route.
The scheduled delivery worker and realtime notifications remain Node only. The Node base
`/api` middleware is now ported: global security
headers and CSP with the analytics switch, the cross-site Origin and
`Sec-Fetch-Site` guard, per-IP API read/write and heavy/media-read budgets with
`429`, `Retry-After` and `X-RateLimit-*` headers (enabled by
`NODE_ENV=production` or `COVE_RATE_LIMIT=on`, with `/api/status` skipped),
`Cache-Control: no-store` unless a route sets its own value,
`application/json; charset=utf-8` normalization, and the API JSON body reader
(empty or non-JSON requests become `{}`, gzip and deflate inflation, 96 KiB
cap, strict object/array JSON, Node `Bad request.` and too-large answers).
Upload paths keep their raw body readers. The Stripe webhook raw-body route is
not in Rust yet. Duplicate and bracket query values for `kind` and `name`
follow Node `qs` string coercion. Parity compares chosen binary media headers
and JSON API headers (security, cache, content type and rate-limit headers),
and adds a `COVE_RATE_LIMIT=on` middleware scenario and an R2 scenario against
a local S3 mock that verifies the SigV4 signature. Password changes and session
revocation update the database but do not close open realtime sockets or
notify peers because the Rust hub is not ported. CI runs `cargo fmt`, `cargo clippy` and
`cargo test` with a Postgres service, then has Node accept the Rust-migrated
database and compares live Node and Rust `/api/config`, `/api/me`, login, 2FA,
logout, names policy, sign-up, verify/resend, forgot/reset, recovery-code,
account security, sessions, profile edits, appearance, server-layout, media,
push subscriptions, RTC ICE config, drafts, scheduled-message storage,
middleware answers, rate-limit flows, R2 storage flows, headers and database
state. The parity suite also checks push device caps, hourly limits and a public-key-only
disabled server, Cloudflare TURN requests and cache hits, static TURN fallback,
and draft and scheduled-message permission, screening, timeout, mention, DM and
delete ownership cases. Rust account-extras tests also check the RTC route and
the draft and scheduled-message rate limits. Rust tests cover Turnstile against a mock server,
Brevo payload and success/rejected/unanswered sends against a mock server with
`mail_health` checks, and expired, capped, suspended, unverified, limited,
suspended-session and 2FA-protected account edge cases; they do not send a
live Brevo message. Remaining account work includes profile update realtime
events, realtime socket closure and the Node mail health cache, failure alerts
and sender list check. Rust poll, forum, read, typing, search and saved routes
match Node status codes, JSON bodies and database state; poll, forum, saved
and DM routes send no realtime broadcasts, push delivery or voice events;
exceptions now ported include poll create/vote broadcasts with a private voter
update (`tests/polls.rs`) and message/reaction/pin/DM events listed above. Rust
AutoMod rule management and emoji, sticker and sound management match Node
for validation, caps, audit rows (stickers and sounds only) and media row
deletion with reference checks; emoji, sticker and sound routes send no
realtime events. Message search matches Node filters, direct-message hits and
plan windows. Rust direct messages
cover friends, requests, blocks, user search relation, DM open, accept,
decline, message list, send, edit, delete, read, typing, group create, rename,
add, remove, decline-call, notify settings, DM invites, invite links and missed
calls, with matching Node status codes, JSON bodies and database state, but
without realtime broadcasts, push delivery, call timers or voice rooms. Rust
notification preferences and the mention and reply inboxes match Node for
levels, mute times, membership and view checks, unread counts, hidden-channel
filtering and read markers, with realtime broadcasts for message, reaction, pin,
typing and DM events. Rust bootstrap matches Node for the first-load answer
except daily metrics bumps. Rust guild directory, settings, templates, welcome,
events, onboarding, moderation reports, contact, operator tools, and bot HTTP
routes match Node for the expanded stage parity flows; socket broadcasts from
some of those routes, permission-cache clears, push/email delivery and voice
evictions are not ported; bot gateway message dispatch, bot media
R2-or-PostgreSQL storage and bot slash commands, autocomplete, components,
modals and remote-online presence are ported (`tests/bot_commands.rs` covers
the local-hub command, component and modal flows, not peer-machine presence). Privacy,
metrics, link preview, forwarding, SFU, webhooks, email invites, billing,
hangouts, Discord import, privacy, operator metrics, SFU disabled/configured
tokens, email invites, billing Stripe-unset errors and the raw Stripe webhook
route now match Node in live parity flows, as do forwarding, link-preview
validation and webhook CRUD. Real external network calls (link preview fetch,
Stripe API, Discord API) and the email invite mail-send success path are not
compared live. Stage SFU tokens use the live Rust voice seats. Multi-region
bus, peer presence/voice forwarding, peer eviction/revoke and the voice drift
monitor are ported and passed a two-server `iad`/`sjc` smoke. Bot gateway
message sessions/replay/dispatch is ported and passed a live test; slash-command
invocation, autocomplete, component interactions, modal submit and
remote-online bot presence are ported (local-hub command, component and modal
flows passed `tests/bot_commands.rs`; remote-machine bot presence was not
exercised by that test). The public `/api/status` now returns the Node fields (including
`data`, `email`, per-region `servers`, `socket`, `peerNetwork` and `voice`),
and SFU server webhooks are ported and passed live LiveKit delivery on both
servers. Rust now implements
encrypted Web Push (VAPID ES256 + RFC 8291 aes128gcm) for mentions, DMs,
groups/invites, scheduled messages and offline call rings, local voice cleanup
on channel/guild delete, permission, member, role and timeout changes, and
AutoMod timeout voice eviction. The Rust web UI passed live Chromium checks
for login, bootstrap, channel messages, DM/friends, profile save, message edit,
voice join, hangout create/chat/call and soundboard use, and now includes
attachments, message edit/delete, group DM management, voice/call/hangout
controls, soundboard, speaking indicators and SFU-only client mode with the
LiveKit SDK bundled locally, plus reactions, replies/threads, pins, saved
messages, message search, polls, and server create/join/rename/leave, channel
creation and invite links, message forwarding, the notification inbox, the
new-account invite flow through register and verify-email, and permission-gated
management controls, link previews and server settings/roles/moderation UI
(all Node tabs, including AutoMod) with the committed Playwright check
`scripts/checks/rust-web-chat.mjs` (83 checks locally, run in CI's `rust` job). Against a real local LiveKit 1.14.1 server, two
browsers both reached SFU connected, published audio, and showed local and
remote speaking dots toggling with real speech audio. The `cove-desktop` crate
(version `1.0.20`) builds a Tauri app shell with login/splash/call popups,
notifications, menus, Turnstile embed support and update install staging; live
login passed and a real DM call showed the native popup with verified Open,
Dismiss and call-end auto-close; the installer plus default screen picker and
microphone/camera capture passed live in the installed copy, while splash
runtime and notification clicks were not rechecked and Electron remains the
production Windows client. Fly.io runs only the two US machines in `iad` and `sjc` (2
machines, no regions added) with the
staging app removed, `COVE_REGIONS=iad,sjc`, updated `COVE_PEERS` and
`primary_region = "iad"`. Bot slash-command invocation, autocomplete, component
interactions, modal submit, reply broadcasts and remote-online bot presence are
ported; an end-to-end Rust test passed the local-hub command, component and
modal flows, while remote-machine bot presence uses the bus and was not
exercised by that test. Mail failure alert logging and `MAIL_ALERT_WEBHOOK` are
ported too. Remaining Node-only items are R2 backup and
migrate scripts, the canonical www redirect, the public page limiter and the
non-API frontend, static and SEO routes. Older checklist notes below can lag
behind these ports. SFU per-region config, webhook verification across all configured
SFUs, DM/group/hangout call token routes behind `SFU_DM=1` and LiveKit Twirp
`UpdateParticipant`/`RemoveParticipant`/`DeleteRoom` hooks are now built in
both Node and Rust. The Rust server and `cove-web` passed 54 live checks against
a real local LiveKit 1.14.1 server, including Rust Twirp admin calls, signed
webhook seat cleanup, server voice and DM/hangout SFU audio, stage
promote/demote on one connection, room delete and 503 mesh fallback. Still not
done: hosted/remote-TLS or multi-region SFU, production Fly SFU secrets, Node
React DM/hangout SFU calls in a live browser, mixed SFU/mesh bridging and Rust
camera/screen share while SFU is active. The web app is still
TypeScript/React (using the SFU transport for server voice/stage and, behind
`SFU_DM=1`, DM/group/hangout calls), the live server still runs on Node.js, and
the Windows `.exe` is still Electron. No Rust claim is on the site or forum.

## Why it was not done in one pass

- The current app is about 219,000 lines of JavaScript, TypeScript, HTML and
  CSS in `server/`, `src/`, `desktop/`, `shared/` and `scripts/`, plus SQL
  migrations, 35 end-to-end feature steps, over 100 regression checks and a
  browser call test with real audio and video.
- The toolchain is now installed and the Phase 0 workspace exists, but a full
  rewrite touches authentication, payments, email, push, moderation, bots,
  webhooks, voice/WebRTC, multi-region rooms and the Windows shell. A rushed
  replacement would break calls, messages and accounts that work today.
- No Rust claim was added to the site or forum, because the live app is still
  the Node and Electron build.

## Target architecture

A Cargo workspace in `rust/`:

| Crate | Responsibility |
| --- | --- |
| `cove-protocol` | Shared `serde` request, response and WebSocket event types. Used by the server, the WASM web UI and the desktop shell. |
| `cove-db` | `sqlx` PostgreSQL queries and migrations. Keep the current PostgreSQL schema so data and backups stay valid. |
| `cove-server` | `axum` HTTP API: auth, sessions, 2FA, recovery, guilds, channels, messages, DMs, uploads, billing webhooks, Brevo email, web push, status and operator routes. |
| `cove-realtime` | Tokio WebSocket gateway: presence, hubs, rooms, DM/group calls, call ring and missed-call timers, stage and hangout signals, bot gateway, multi-region bus. |
| `cove-media` | WebRTC signalling policy, TURN credentials and optional SFU using `str0m` or `webrtc-rs`. Browsers keep native WebRTC and media security. |
| `cove-push` | Web Push (VAPID) delivery for calls, mentions and DMs when no tab or app socket is open. |
| `cove-web` | Full web UI in Rust with Leptos (or Dioxus), compiled to WebAssembly. Same REST and WebSocket protocol; service worker stays for offline shell and push. |
| `cove-desktop` | Tauri 2 shell in Rust, using WebView2 on Windows. Tray icon, hidden startup, always-on-top call popup, login window, auto-update and install with Windows. |
| `xtask` | CI helpers: protocol check, cross-build for Windows, fixture checks. |

Core libraries: `tokio`, `axum`, `tower-http`, `sqlx`, `serde`, `reqwest`,
`rustls`, `argon2`, `jsonwebtoken` (or PASETO), `tracing`, `image`, `hmac`,
`web-push` (or VAPID built from `p256` + `jwt`). Use `cargo fmt`, `cargo clippy
-D warnings` and `cargo test` in CI from day one.

## Migration phases

### Phase 0 — Toolchain and guard rails

- Install the stable Rust toolchain and add Windows MSVC cross-build support.
- Create the workspace with `cargo fmt`, `clippy`, tests and a Windows installer
  build in CI.
- Define one rule: the live Node service stays in place until a phase passes
  the existing checks against the Rust build.

Exit: an empty Rust service answers `/api/status` and CI builds it.

### Phase 1 — Protocol and database

- **Started:** `cove-db` applies the shared `server/migrations` files with
  `sqlx`, keeping the schema and Node migration tracking unchanged. The server
  runs migrations at startup. CI tests a fresh database, a second no-op run,
  checksum parity with Node, changed-migration rejection, `NULL` checksum
  backfill, and Node applying zero new migrations to the Rust-migrated database.
- Port the PostgreSQL migrations to `sqlx` without schema changes.
- Write `cove-protocol` types for users, guilds, channels, messages, DMs,
  calls, notices and WebSocket events.
- Build a fixture test that sends the same HTTP and WebSocket flows as
  `scripts/checks/features.mjs` and compares status codes and key fields.

Exit: contract tests pass for auth, bootstrap, DM list, message send and events.

### Phase 2 — Server features

Order by user risk:

1. Auth, sessions, 2FA, recovery, Brevo email, account settings.
   - **Started:** Rust reads the public config and signed-in session
     (`/api/config`, `/api/me`) with the Node cookie, expiry, suspension and
     JSON contract. Rust also has basic password login and logout
     (`/api/auth/login`, `/api/auth/2fa`, `/api/auth/logout`) with sessions,
     login events, cookies, Turnstile, desktop minimum, rate limiting,
     suspension and email-verification answers, TOTP and recovery-code second
     factor, and the 2FA challenge start. Rust also has sign-up, email
     verification and resend, forgot/reset password, recovery-code sign-in and
     `GET /api/names/policy`, with Node-style default server creation, Brevo
     email/debug codes and transaction-based session revocation. Two-factor
     setup/enable/disable, email change with verification and notice,
     signed-in password change, recovery-code status/replacement, device
     session list/revocation, onboarding dismiss, invite-shared marker,
     usage limits, profile edits (`PATCH /api/me`), appearance and
     server-layout writes are now ported with HTTP and database parity,
     including media UUID ownership/kind checks and background row cleanup.
     Media upload, read and range serving now run in Rust with PostgreSQL
     bytes, byte-based type and duration checks, file metadata and private
     channel/DM/guild access checks, the R2 storage client with signed
     upload/read/delete, background object deletion and the daily media prune
     job. Web Push subscribe/unsubscribe, `GET /api/rtc-config` (Cloudflare
     TURN with cache, static TURN fallback and STUN), drafts and
     scheduled-message storage with shared channel/DM permission helpers are
     now ported too; push delivery, scheduled-message delivery and realtime
     notifications stay Node only. The Node base `/api` middleware is ported too: security headers and
     CSP, cross-site Origin/`Sec-Fetch-Site` guard, per-IP read/write/heavy
     budgets, `no-store`, JSON charset, and the JSON body reader with
     gzip/deflate inflation. Profile `user:update` socket events, realtime
     socket close on logout/password/device changes, the mail health cache and
     failure alerts, the raw Stripe webhook route and the SFU webhook route
     are now ported; the canonical www redirect, the public page limiter and
     the non-API frontend/SEO routes are still Node only. Guild core routes
     (`POST /api/guilds`, `PATCH/DELETE /api/guilds/:guildId`, leave and the
     admin two-factor rule), roles, member roles, categories, channels, forum
     tags and channel permission overrides are now ported with HTTP, JSON and
     database parity, including the guild payload and audit rows. Guild
     invites (share/rotate, limited create, preview, join and welcome
     message), member moderation (nickname, role, kick, timeout, bans, audit
     list and ownership transfer) and channel messages (list, access,
     replies, send with media/sticker/Giphy GIF/AutoMod/mentions/reply
     alerts, edit, delete with role rank, reactions and reaction roles, pins)
     are now ported with HTTP, JSON and database parity. Realtime guild,
     channel, role and membership broadcasts, voice room evictions, the
     permission-cache invalidation and every remaining lower-traffic side
     effect are still partial. AutoMod rule management and alerts, bot slash
     commands and components, poll creation, forum flows and search are now
     ported in the Rust server.
2. Guilds, roles, permissions, channels, messages, reactions, pins, polls,
   threads, forums, search, uploads.
   - **Started:** guild creation and settings, the admin two-factor rule,
     roles, role ordering, member roles, categories, text/voice/forum
     channels, forum tags, channel permission overrides, invites, member
     moderation, channel message list/send/access/replies/edit/delete,
     reactions, reaction roles, pins and AutoMod enforcement are ported.
     AutoMod rule management, poll creation, forum flows, search, saved
     messages and media uploads are ported too; thread replies, pins, saved
     messages, polls, search, message forwarding and the notification inbox
     are in the `cove-web` client, along with server create/join/rename/leave,
     channel creation and invite links. Server settings (overview, roles,
     members moderation, bans and audit), link previews, message forwarding and
     the notification inbox are in `cove-web`. Remaining Server settings tabs:
     emoji, stickers, soundboard, onboarding, welcome, webhooks, events, invites
     and danger zone.
3. Direct messages, group DMs, requests, invites, blocks, push subscriptions
   and missed calls.
   - **Started:** push subscriptions, RTC ICE config, drafts,
     scheduled-message storage, message sending, missed calls, push delivery
     and scheduled-message delivery are ported.
4. Moderation, AutoMod, reports, audit log, operator tools, billing webhooks,
   status page.
5. Bots, webhooks, embeds, OAuth installs and the gateway.

Run the Rust server on a canary port and put the existing black-box feature
checks on it. Keep the Node server as the rollback target.

Exit: the HTTP and WebSocket feature checks pass against Rust with the same
database.

### Phase 3 — Realtime and voice

- Port WebSocket gateway, presence, sharding/peer bus, DM/group call events,
  ring timers, missed-call records and snapshots.
- Keep client WebRTC signalling compatible. Add the SFU only after mesh calls
  pass the browser test with real audio, video, screen share and reconnect.
- Run `check:call` (two real browsers, fake camera, moving screen share) and
  the two-machine voice checks against the Rust server.

Exit: `check:call` and all voice feature checks pass on Rust.

### Phase 4 — Web UI in Rust (WASM)

- Rewrite the web app with Leptos or Dioxus, route by route, behind a feature
  flag: sign-in, app shell, DMs, calls, servers, channels, settings, forums,
  bots, admin and public pages.
- Keep the same service worker secrets: push display, notification clicks and
  the offline shell.
- Check keyboard use, screen readers, phones, small screens and the Windows
  WebView2 browser.

Exit: every UI check passes on the WASM UI; no TypeScript UI is served.

### Phase 5 — Desktop app in Rust (Tauri 2)

- Build the shell with Tauri 2: sign-in window, session cookie, tray, hidden
  startup with Windows, single instance, deep links, permissions for microphone,
  camera and screen share, auto-updater.
- Recreate the always-on-top call popup as a Tauri window (undecorated, skip
  taskbar, positioned bottom-right, Open/Dismiss, closes when the call ends).
- Add a `--smoke-call` equivalent that opens the real popup and checks it is
  visible, always on top, on screen and closes from Dismiss.
- Keep update metadata and release asset names compatible where practical.

Exit: an installer is built on a clean Windows runner; calls, screen share,
tray alerts, hidden startup and updates pass the checks.

### Phase 6 — Cutover and cleanup

- Move traffic to the Rust server and desktop build behind a release flag.
- Keep Node and Electron code available for two clean weeks for rollback.
- Delete old code, update docs, CI, deploy scripts and the download page.
- Publish the Rust version only after it is live and the checks pass.

## Test gates for every phase

- Existing API/WebSocket feature suite (35 steps).
- Closed-app alert check (`npm run check:closed-alerts`): real server, offline member, encrypted VAPID call and DM pushes.
- Regression unit checks (`npm run check:regressions` equivalents in Rust).
- Browser call test with real WebRTC audio, camera, screen share and reconnect.
- Windows desktop popup smoke test and installer start test.
- Two-machine voice/safety checks.
- Load and soak test for message fan-out, call rings and push fan-out.
- Security pass: session cookies, rate limits, SSRF blocks, upload limits,
  permission checks, push endpoint allowlist.

## Effort estimate

Rough engineering estimate for one experienced Rust engineer:

- Server and database: 12–20 weeks.
- Realtime, voice signalling and SFU: 4–8 weeks.
- Web UI in Rust/WASM: 15–25 weeks.
- Tauri desktop shell and release/signing: 3–5 weeks.
- Migration, test port and cutover: 6–10 weeks.

That is about 6–12 months of full-time work, not a single pass. The estimate
shrinks if the server and desktop move first and the TypeScript web UI stays
until the Rust server is stable, but a complete Rust result still needs the
WASM UI phase.

## Phase 0 progress

Done:

- Rust stable toolchain installed for this workspace.
- `rust/` Cargo workspace with `cove-protocol` and `cove-server`.
- `cove-server` routes: `/api/status`, `/api/health`, `/api/push/key`.
- PostgreSQL status check through `sqlx` when `DATABASE_URL` is set.
- Rust tests plus a `rust` job in `.github/workflows/ci.yml` that runs
  `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings` and
  `cargo test`.

Next: contract tests for auth, bootstrap, DM list, message send and events
(Phase 1). Do not delete or replace the working Node service until Phase 2
passes the existing checks.
