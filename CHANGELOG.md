# Changelog

## Unreleased

- The Rust desktop port is feature-complete against the Electron shell's main behaviors: Tauri crate now has a local login window with 2FA/forgot/reset bridge and cookie storage, startup session check, splash window, native always-on-top call popup windows, `window.coveDesktop` notification bridge, app and tray menus, Cove-origin permission handler for microphone/camera/notifications/display capture, auto-update feed parse, installer download with SHA-512 check, restart/later prompt and silent Windows install staging. 16 unit tests pass, `cargo build -p cove-desktop --features gui` builds, and `cove-desktop.exe --smoke --hidden` exited 0. Visual runtime of login/splash/call popup and real microphone/camera/screen capture were not tested; screen capture uses WebView2's own picker, notification click mapping depends on the plugin toast id, and installer download/install was not run against a live release feed. The Electron app remains the production desktop client.
- Rust delivery workers are now spawned by `cove-server` when a database is configured: scheduled-message delivery every 2 seconds for channels and DMs/groups with broadcasts, mentions, unread counts and offline push hooks; renewal reminder emails through the mail helper with per-period claims; hourly session purge and message retention prune. Encrypted Web Push sending (VAPID ES256 plus RFC 8291 aes128gcm) is still not implemented; push notice payloads and invalid-endpoint cleanup exist, but `notify_user` returns 0 sent instead of faking delivery. Multi-region voice-drift monitor and mention/offline phone pushes stay in Node.
- Rust voice rooms and calls are ported into `cove-realtime`: `voice:join`, `voice:leave`, `voice:state`, `voice:soundboard`, `voice:stage` and `rtc` offer/answer/ICE/media-state relay, with channel access, screening, timeouts, DM/hangout membership and block checks, room caps, stage speaker seats, hand raise and moderator invite/audience rules. DM/group/hangout calls ring targets (`dm:call`), skip DND users, time out after 30 seconds, write and expire missed-call rows, and send `dm:call-end`/`dm:call-active`/`dm:missed`; socket close leaves rooms. `ready` includes visible local voice seats, and SFU stage tokens now read live local speaker seats from the shared hub. 18 realtime unit tests plus 3 voice-path and 3 `/ws` integration tests pass. Still Node: multi-region peer voice members and seat eviction, offline ring push, voice drift monitor, clearing rooms on channel/guild delete or permission changes, and SFU seats from other regions.
- The Rust web UI finished message edit/delete for channels and DMs (inline edit, delete confirmation, realtime update/delete sync), group DM rename/add/remove member/invite/invite-link management and pending invites, voice and stage panels with join/leave, mute/deafen/camera/screen-share, speaker controls, live participant tiles, DM/group call banners with accept/decline/end and mesh WebRTC using `/api/rtc-config` ICE servers, plus in-page toasts and browser notifications when hidden. A live Chromium check against the Rust server passed inline edit (`PATCH 200`, edited marker shown) and joining the voice channel (`/api/rtc-config 200`, live participant count and controls, no console errors). Still missing: hangouts UI, SFU client mode, speaking-level indicator and a soundboard button.
- Fly.io costs were cut by destroying the London, Frankfurt, Tokyo and Singapore machines in `covevoice`, deleting the London-only `cove-staging-voice` staging app, and keeping only the two US machines (`iad` and `sjc`, shared-cpu-1x 256 MB each). `COVE_REGIONS` was set to `iad,sjc` and `COVE_PEERS` to the two remaining machine URLs, both machines are healthy, and `fly.toml` now names `iad` as the primary region. The deployment went from 8 machines across 2 apps to 2 machines in 1 app; staging can be recreated from `fly.staging.toml` and `docs/STAGING.md` if needed. Node parity, workspace tests and the Rust UI live check pass. No Rust claim was added.

- The Rust web UI was tested live in a browser against a running Rust server and database. Login, app bootstrap, channel switching, message send, typing and read calls, DM and friends views, friend search and request, and the settings profile save worked with no console errors. A new `cove-server` route test checks that all web UI pages and assets are served through the API app. Fixed a stale build artifact that hid the UI routes during the live check. The Rust web UI gained DM and friends views (DM list, message load/send, typing/read, realtime `dm:*` events, friend search, requests, accept/decline/remove, blocks), attachment upload and rendering through `/api/media`, email verification, forgot-password and reset-password pages, and a settings dialog for profile, password, theme and logout. Voice/RTC controls are not connected (voice channels show a notice), message edit/delete UI and group DM management (members/invites/rename) are not added, and there is no WASM build. A new `cove-desktop` crate starts the Rust desktop app with Tauri behind a `gui` feature: URL/origin and launch-flag helpers, desktop prefs, updater-feed parsing/summary, Windows startup entry helpers, main window loading the Cove app, navigation guard to the system browser, single-instance lock, tray menu, close-to-tray, update-feed check logging and smoke exit; `cargo build -p cove-desktop --features gui` builds `cove-desktop.exe`. Still Electron-only in behavior: separate local login window, native call popup, notification/IPC bridge, screen-share picker, media permission handlers, app menu bar and installer download/install; the Electron desktop app remains the production client. Closed more server gaps: logout, session revoke and password reset/change now close removed sockets with 4401; metrics bumps for active/return, joins, invites and first messages; bot media uploads use the shared R2-or-PostgreSQL storage path; email invite mail is wired through the existing mail helper. Still in Node: scheduled-message delivery worker, push delivery, multi-region revoke endpoints, SFU stage seats, voice/RTC and bot gateway. The Node parity harness still passes. No Rust claim was added.

- The Rust rewrite closed the remaining broadcast, webhook and UI gaps. Missing realtime events now fire for profile edits (`user:update`), forwarded messages, webhook message create/update/delete, email-invite member joins, hangout messages, guild directory joins and updates, welcome, events and RSVP, onboarding screening/review results, and moderation actions such as suspend socket close, message and DM delete, server delete and directory remove/restore. The realtime hub can close sockets for one account or session with code 4401 and reason; account delete closes the deleted account's sockets. Added the raw `POST /api/stripe/webhook` route with raw-body handling, Stripe signature verification, timestamp tolerance, idempotent event dedupe and subscription/donation updates; middleware skips JSON parsing, the cross-site guard and the API rate limit for it, like Node. Link-preview fetches now enforce their byte cap while streaming. Fixed the privacy owned-server guard count type. Stage SFU tokens still stay listener-only because the voice room seat engine and multi-region presence remain in Node; multi-region bus, bot gateway, voice/RTC, call rings and push delivery are also still Node. Live Node comparison flows now cover operator metrics, link-preview validation, forwarding, SFU disabled and configured tokens, webhooks, email invites, billing summary and Stripe-unset errors, hangouts, Discord import validation, privacy export and delete guards/success, and the raw Stripe webhook route; real external network calls (link preview fetch, Stripe API, Discord API) and the email invite mail-send success path are not compared live. The `cove-web` crate is now served by `cove-server` on the same origin as the API and `/ws`: login, registration, 2FA and logout call the Rust auth routes; `/app` loads `/api/bootstrap`, channel messages, sends messages, typing and read calls, and handles `ready`, presence, message create/update/delete and pin, typing and `user:update` socket events. The web UI still lacks DM/friends UI, voice controls, attachment upload and email verification pages; it was checked by unit tests and JS syntax check, not viewed in a browser, the React app and Electron `.exe` are still the production clients, and no Rust claim was added.

- The Rust rewrite gained realtime broadcasts, the remaining HTTP route groups and the first Rust web UI crate. The HTTP side now owns one shared realtime hub and sends channel message create/update/delete, reactions, pins and reaction-role member updates, direct message create/change/update/delete/read/typing and channel typing events to open `/ws` sockets with Node audience rules; presence, status, heartbeat and browser socket paths have end-to-end tests. Still Node only in realtime: voice and RTC frames, call rings, bot gateway frames and resume, multi-region bus forwarding, and broadcasts from several lower-traffic routes (profile edits, forwarding, webhooks, email invites, hangouts, guild extras and moderation). New Rust route groups cover account deletion and export, operator metrics summary, link preview metadata and picture proxy, channel message forwarding, SFU join tokens, guild webhooks and public webhook messages, email invitations, billing and Stripe checkout/portal/donation calls, hangouts and Discord server import preview/import. Known gaps in these routes: the raw Stripe webhook route, socket close and permission-cache invalidation on account delete, streaming byte cap on link preview, voice/room seat state for SFU stage tokens, and push, mail, metrics or realtime side effects where noted in the module docs. The stage parity harness now covers directory, guild settings, templates, welcome, events, onboarding, contact, reports, operator tools, bot developer and token routes, OAuth, and bot token API flows against Node on one database; the new remaining route groups have Rust unit tests but not live Node comparison flows yet. A new `cove-web` crate starts the Rust web UI as an escaped server-rendered app shell (login, registration, guild rail, channel sidebar, message list, composer, member list, static CSS/JS, preview binary) with sample data, not yet wired to the Rust API or `/ws`; the `wasm32-unknown-unknown` target is not installed, so no WASM build exists, and the TypeScript/React app and Electron `.exe` are still the production clients. No Rust claim was added.

- The Rust rewrite gained app bootstrap, guild extras, moderation, bot HTTP routes and the start of a Rust realtime crate. `GET /api/bootstrap` matches Node for guild payloads, visible read state, channel metadata, notification preferences, saved ids, appearance, server layout, site origin and the first channel page; daily active/return metrics bumps are not ported. Guild extras cover the public directory list and join, directory listing update, guild settings and invite delete, template create/list/apply, welcome screen get/set, events and RSVPs, and onboarding rules, questions, review and acceptance. Moderation covers contact notes, reports and the reporter history, operator people and server tools, CSV export, suspend/unsuspend, message and server delete, operator audit and directory removal/restore. Bot routes cover developer bot management, token and profile edits, servers, public directory and listings, OAuth2 authorize and token exchange, and the bot token API for profile, commands, intents, interactions, media, guilds, channels and channel messages. A new `cove-realtime` crate starts the Rust WebSocket service: `/ws` handshake, Origin check, per-IP handshake budget, session cookie and bot token auth, connection caps, ping heartbeat with session revalidation, local hub presence, `ready`, heartbeat, ping, status and typing frames, and close cleanup; voice/RTC, call rings, bot gateway, multi-region bus and HTTP-route broadcasts stay in Node. `npm run check:rust-account` adds Node comparisons for bootstrap, directory, settings, welcome, events, onboarding, report/operator guards, bot lists and OAuth bad credentials. Still Node only: realtime broadcasts from HTTP writes, push delivery, scheduled-message delivery, voice rooms and calls, metrics counters, bot slash-command dispatch and gateway, the Node mail health cache and alerts, R2 backup and migrate scripts, the Stripe webhook raw route, the www redirect, the public page limiter and the non-API frontend. The web app, server and Windows `.exe` are still TypeScript/React, Node.js and Electron, the full Rust rewrite is not done, and no "Made with Rust" claim was added to the site or GitHub.

- The Rust rewrite gained per-server and per-channel notification preferences and the mention and reply inboxes in `cove-server`. `GET/PUT/DELETE /api/notification-prefs` follow Node for all/mentions/none levels, the 1 minute to 30 day mute time, guild membership and channel view checks, upsert and clear answers. `GET /api/mentions`, `GET /api/replies`, `POST /api/mentions/read` and `POST /api/replies/read` follow Node for unread counts, hidden-channel filtering, content limits, UUID-only read ids and mark-all behavior. `npm run check:rust-account` compares notification preference, mention and reply flows against Node with matching status codes and JSON bodies. Still Node only: realtime broadcasts, push delivery, scheduled-message delivery, voice rooms and calls, metrics counters, bot slash commands, bootstrap, the Node mail health cache and alerts, R2 backup and migrate scripts, the Stripe webhook raw route, the www redirect, the public page limiter and the non-API frontend. The web app, server and Windows `.exe` are still TypeScript/React, Node.js and Electron, the full Rust rewrite is not done, and no "Made with Rust" claim was added to the site or GitHub.

- The Rust rewrite gained polls, forum posts and metadata, channel read and typing markers, message search, saved messages, AutoMod rule management, server emoji, sticker and sound management, and all direct-message routes in `cove-server`. Poll creation and voting follow Node question and answer cleaning, the 2 to 10 answer limit, the 0, 1, 24, 72 and 168 hour duration choices, single-choice vote add/remove, channel permissions and poll result shapes. Forum post create, list and metadata edit follow Node title, content, tag, locked and pinned rules, forum tag lists, sort and tag filters and the manage-messages permission. Channel read and typing follow the Node timestamp and view-permission rules. Message search follows the Node text, `from:`, `in:`, `has:link`, `has:file`, `has:image`, `has:video`, before/after date, hidden-channel and content-match rules, returns direct-message hits with `dmId`, and applies the plan windows (Free 365 days, Plus 1095 days, Pro no limit). Saved messages store and remove channel and DM saves with the Node duplicate and access answers. AutoMod rule list, create, update and delete cover the 25-rule cap, keyword, invite, mentions and link kinds, thresholds, actions, timeout lengths and audit rows. Emoji, sticker and sound list, create, edit, order and delete follow the Node name, description and media kinds, caps and duplicate names; stickers and sounds write audit rows, and all three delete the media row after reference checks across messages, DMs, guild icons and banners, profile images and server assets. Direct messages cover friends, friend requests, blocks, user search with relation, DM list and open, accept, decline, messages list, send, edit, delete, read, typing, group create, rename, add and remove members, decline-call, notify settings, DM invites and invite links with 12-character codes and join, and missed calls, including the pending request, blocked, shared-server, group friendship and pair-to-group history rules. Rust integration tests `tests/message_extras.rs`, `tests/assets.rs` and `tests/dms.rs` cover these flows. `npm run check:rust-account` now compares poll, forum, read, typing, search, saved, AutoMod, emoji, sticker, sound, friend, block, direct message, group, invite and missed-call flows against Node with matching status codes, JSON bodies, audit rows and database state. Still Node only: realtime broadcasts and socket events, push delivery, scheduled-message delivery, voice rooms and calls, metrics counters, bot slash commands, bootstrap, the Node mail health cache and alerts, R2 backup and migrate scripts, the Stripe webhook raw route, the www redirect, the public page limiter and the non-API frontend. The web app, server and Windows `.exe` are still TypeScript/React, Node.js and Electron, the full Rust rewrite is not done, and no "Made with Rust" claim was added to the site or GitHub.

- The Rust rewrite gained invite, member moderation, channel message, reaction, reaction role and pin routes in `cove-server`. `POST /api/guilds/{guildId}/invite` and `POST /api/guilds/{guildId}/invites` cover share and rotate with the two-factor rule, limited-use and end-time validation and 16-hex codes; `GET/POST /api/invites/{code}` cover preview, join limits, bans and the welcome message. Nickname, member role, kick, timeout, bans, audit list and ownership transfer routes cover the Node cleaning, rank, bot, two-factor, self/owner guards and audit rows. Message list, access, replies, send, edit and delete follow Node for channel permissions, paging, media, stickers, Giphy GIF saving, AutoMod block/alert/timeout, mention inbox rows, reply alerts, emoji and sticker use counts, requested ids, rate limits, locked forum posts and role-rank delete rules. Reactions toggle and grant or remove reaction roles; pins follow the text channel, reply/forum, permission and 50-pin rules. Rust integration tests `tests/invites_members.rs` and `tests/messages.rs` cover these flows. `npm run check:rust-account` now compares invite, member moderation, message, reaction, reaction role and pin flows against Node with matching status codes, JSON bodies, audit rows and database state. Still Node only: realtime guild, channel, role, membership and message broadcasts, voice room evictions, permission-cache invalidation, AutoMod rule management, bot slash commands, poll creation, thread/forum management and search. The web app, server and Windows `.exe` are still TypeScript/React, Node.js and Electron, the full Rust rewrite is not done, and no "Made with Rust" claim was added to the site or GitHub.

- The Rust rewrite gained guild, role, category, channel and channel-permission routes in `cove-server`. `POST /api/guilds`, `PATCH/DELETE /api/guilds/{guildId}`, `POST /api/guilds/{guildId}/leave` and `GET/PATCH /api/guilds/{guildId}/admin-2fa` match Node for cleaned and reserved names, plan guild caps (5/10/25), color, icon and banner media checks, welcome and screening fields, the admin two-factor fields with the owner two-factor check, ownership transfer and delete cleanup, and the full guild payload with directory fields. `GET/POST /api/guilds/{guildId}/roles`, `PUT /api/guilds/{guildId}/roles/order`, `PATCH/DELETE /api/guilds/{guildId}/roles/{roleId}` and `PUT /api/guilds/{guildId}/members/{userId}/roles` match Node for the made-role cap, custom permission whitelist, color, hoist, ordering, member role rules and audit rows. `POST /api/guilds/{guildId}/categories`, `PATCH/DELETE /api/categories/{categoryId}`, `POST /api/guilds/{guildId}/channels`, `PATCH/DELETE /api/channels/{channelId}` and `GET/PUT /api/channels/{channelId}/permissions` match Node for name rules, text, voice and forum kinds, forum tags, category moves, channel limits, the last text channel guard, role and member overrides, the admin two-factor rule, audit rows and the channel-delete event move. Rust integration `tests/guilds.rs` covers these flows. `npm run check:rust-account` now compares guild, role, category, channel and override flows against Node with matching status codes, JSON bodies, audit rows and database state. Still Node only: realtime guild, channel, role and membership broadcasts, voice room evictions, permission-cache invalidation, invites, member moderation routes (kick, ban, timeout), messages, reactions, pins, polls, threads and search. The web app, server and Windows `.exe` are still TypeScript/React, Node.js and Electron, the full Rust rewrite is not done, and no "Made with Rust" claim was added to the site or GitHub.

- The Rust rewrite gained Web Push subscription routes, RTC ICE config, drafts and scheduled-message storage in `cove-server`. `POST /api/push/subscribe` and `POST /api/push/unsubscribe` match Node: sign-in, the enabled switch driven by both `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY` (with `GET /api/push/key` returning `publicKey: null` when off), the per-IP `push:<ip>` 20-per-hour limit, the HTTPS endpoint allowlist, UTF-16 text caps, the ten-device cap, same-owner upsert and owner-only deletion. `GET /api/rtc-config` returns default STUN or `STUN_URLS`, static TURN from `TURN_URLS`, `TURN_USERNAME` and `TURN_PASSWORD`, and Cloudflare TURN from `CF_TURN_KEY_ID`, `CF_TURN_KEY_API_TOKEN`, optional `CF_TURN_TTL` and `CF_TURN_API_BASE` with a 6-second timeout, the Node cache key/TTL rules and a static fallback when Cloudflare fails. `GET/PUT /api/drafts` and `GET/POST /api/scheduled` with `DELETE /api/scheduled/{id}` match Node scope, target, content, time-bound and rate-limit checks, channel role and override permissions, timeouts, screening, mention-all and DM pending/blocked/group rules. Rust integration `tests/account_extras.rs` covers push rules and draft and scheduled-message validation, permissions, screening, timeouts, mentions and delete ownership. `npm run check:rust-account` adds a mock Cloudflare TURN server and scenarios for push, RTC cache and fallback, drafts and scheduled messages, including database state. Still Node only: Web Push delivery, scheduled-message delivery, the realtime hub and socket closure, the Node mail health cache/alerts, R2 backup and migrate, the Stripe webhook raw route, the www redirect, the public page limiter and the non-API frontend. The web app, server and Windows `.exe` are still TypeScript/React, Node.js and Electron, the full Rust rewrite is not done, and no "Made with Rust" claim was added to the site or GitHub.

- The Rust rewrite gained the Node base `/api` middleware and R2 storage in `cove-server`. The middleware now sets the global security headers and CSP (with the analytics switch), blocks cross-site Origin and `Sec-Fetch-Site` requests, enforces the per-IP API read/write and heavy/media-read budgets with `Retry-After` and `X-RateLimit-*` headers when `NODE_ENV=production` or `COVE_RATE_LIMIT=on` (skipping `/api/status`), adds `Cache-Control: no-store` unless a route sets one, normalizes JSON to `application/json; charset=utf-8`, and runs the API JSON body reader: empty or non-JSON bodies become `{}`, gzip and deflate are inflated, the cap is 96 KiB, and JSON must be an object or array with the Node `Bad request.` and too-large answers. The R2 client signs `PUT`, `GET` and `DELETE` with the Node SigV4 rules and reads `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET` and optional `R2_ENDPOINT` (plain HTTP for a local `http://` endpoint). With R2 configured, uploads store an object first, roll it back if the row insert fails, and save a row with `bytes` NULL and `url` as `media/{id}`; reads serve the object with ranges and 404/502 answers; background replacement deletes the old object and row. The startup media prune job runs after 60 seconds and then daily with the Node 7-day cutoff, 300-row batch and all keep tables. With R2 off, uploads keep bytes in PostgreSQL and rows with R2 keys answer 502 as before. Rust unit and integration tests cover the signer vectors, a mock S3 round trip, prune references and middleware rules; `npm run check:rust-account` now compares JSON API headers, adds a `COVE_RATE_LIMIT=on` scenario for headers, Origin/`Sec-Fetch-Site` blocks, compressed and bad JSON bodies and read/write/heavy limits, and adds an R2 scenario against a local S3 mock that verifies the SigV4 signature, upload row shape, serve/range, missing-object 404 and background object deletion. Still Node only: the realtime hub and socket close, `user:update` events, Node mail health cache/alerts/sender list, R2 backup and migrate scripts, canonical www redirect, public page limiter, the Stripe webhook raw route, and the non-API frontend, static and SEO routes. The live site, web app and Windows `.exe` are still Node and Electron, the full Rust rewrite is not done, and no "Made with Rust" claim was added.

- The Rust rewrite gained media upload, read and range serving in `cove-server`: `POST /api/media` and `GET /api/media/{id}`. Uploads cover all 13 media kinds with the hourly per-user limit, plan and kind byte caps, byte-based PNG/JPEG/GIF/WebP, MP4/WebM and audio checks, sticker pixel limits, container-based sound length checks, cleaned file names and old avatar/banner row pruning. Reads check UUIDs, public profile images, private chat and DM access with channel role and override permissions, guild emoji, sticker and sound membership, safe attachment headers, byte ranges and cache headers. Rust unit and database tests cover the MIME, image-size and audio-length readers, upload validation, headers, ranges, plan caps, rate limit and permission cases; `npm run check:rust-account` compares Node and Rust media answers, chosen binary media headers, duplicate and bracket query values and database state; JSON answers compare status, JSON shape and content class, not full headers. Duplicate and bracket query values for `kind` and `name` follow Node `qs` string coercion. The Node base `/api` middleware is not ported yet: Rust media routes do not check the Origin or `Sec-Fetch-Site` cross-site guard, do not use the Node per-IP API and media-read rate budgets, and do not set global security headers or JSON `no-store` and charset headers. The Rust server still stores media bytes only in PostgreSQL: the R2 storage client for upload, read and delete, stored R2 object deletion and the media prune job are not ported, and rows that hold an R2 key return the same 502 answer as Node without R2 configured. The media routes follow the existing Node auth, session and permission rules with Postgres bytes, but the live site, app and Windows `.exe` are still Node and Electron, and no "Made with Rust" claim was added.

- The Rust rewrite gained profile and preference writes in `cove-server`: `PATCH /api/me`, `PUT /api/account/appearance` and `PUT /api/account/server-layout`. Profile edits follow the Node order for display name, status, accent, bio and custom status, check that avatar, banner and background media IDs are owned and have the right kind, allow clearing with null or an empty string, and remove an old background row when it is replaced or cleared. Appearance cleans the theme, background URL and dim value and stores the same JSON; server layout filters guilds to current memberships, cleans folders, duplicates, colors and names, applies the Node caps and stores the same JSON. Rust unit and database tests cover the cleaners, partial profile updates, custom status, media ownership and cleanup, appearance and layout storage; `npm run check:rust-account` compares Node and Rust answers and database state for the new routes, including non-string display names, JavaScript number coercion, U+0085, malformed or non-JSON bodies, empty bodies and the layout caps. A cap that cuts an astral character at a UTF-16 boundary still stores U+FFFD where Node keeps a lone surrogate. Profile updates do not emit `user:update` socket or peer events, and removing an R2 background row does not delete the stored bucket object because the Rust storage client is not ported. At that stage media upload/read/serve routes, bootstrap and realtime sockets still lived in Node, and the live site, app and Windows `.exe` are still Node and Electron with no "Made with Rust" claim.

- The Rust rewrite gained account security and session routes in `cove-server`: `POST /api/2fa/setup`, `POST /api/2fa/enable`, `POST /api/2fa/disable`, `POST /api/me/onboarding/dismiss`, `POST /api/me/email`, `POST /api/me/email/resend`, `DELETE /api/me/email`, `POST /api/me/email/verify`, `POST /api/me/password`, `GET` and `POST /api/me/recovery-codes`, `GET /api/limits`, `POST /api/invites/shared`, `GET` and `DELETE /api/account/sessions`, and `DELETE /api/account/sessions/:id`. Two-factor setup returns the same base32 secret, otpauth URL and eight recovery codes, stores hashed authenticator recovery codes, and enable/disable accept TOTP or a single-use recovery code after the password check. Email change checks the password and optional authenticator code, sends hashed codes with resend fallback, rejects an address taken before verification, updates the account and clears password resets in one transaction, and sends the Node email-changed notice in the background. Password change keeps this session, clears other sessions, challenges and resets, and keeps account recovery codes. Account recovery codes store eight hashed single-use codes in one transaction. Device sessions use the same hashed ids, ordering, unknown-device label and revocation errors as Node. Usage limits read the same database windows and counts, and onboarding dismiss and invite-shared store the same fields. Rust unit and database tests cover all new flows, 2FA-protected errors, conflicts, resets and validation; `npm run check:rust-account` compares Node and Rust answers and database state for the new routes. Password changes and device revocation do not close open sockets or notify peers because the Rust realtime hub is not ported, media uploads and R2 object deletion were still Node only at that stage, and the live site, app and Windows `.exe` are still Node and Electron with no "Made with Rust" claim.

- The Rust rewrite gained the rest of self-service account auth in `cove-server`: `POST /api/auth/register`, `POST /api/auth/verify-email`, `POST /api/auth/resend-code`, `POST /api/auth/forgot-password`, `POST /api/auth/reset-password`, `POST /api/auth/recovery` and `GET /api/names/policy`. The routes follow the Node name and password rules, six-digit code hashes with resend fallback hashes, expiry and attempt caps, Turnstile and address limits, sign-up closed switch, Brevo mail payload and templates (or debug codes when `COVE_EMAIL_DEBUG=1` and no Brevo key), default server creation with welcome/general/Lounge channels and invite, and session/cookie answers. Password reset and recovery-code sign-in change the password and clear sessions, challenges, reset rows and recovery codes in one transaction; recovery-code sign-in keeps TOTP on and accepts each code once. Rust unit and database tests cover the new flows, expired and capped codes, suspended verification, unverified and limited forgot-password answers, expired and capped resets, and JavaScript-style field trimming/coercion. A local mock Brevo server checks the send payload, accepted, rejected and unanswered sends, and the `mail_health` row. The dummy password hash is built at startup so the first unknown-account recovery request takes the same one hash as a known account. Failure to store a reset or email code now returns an error instead of a false success. `npm run check:rust-account` now compares Node and Rust names policy, username-only sign-up with server state, debug email sign-up with wrong/resend/old codes, forgot/reset password and recovery-code sign-in. Tests do not send a live Brevo message or cover the Node mail health cache, failure alerts and sender list check, and realtime sockets are not closed on password change because the Rust hub is not ported. The live site, web app and Windows `.exe` are still Node and Electron, the full Rust rewrite is not done, and no "Made with Rust" claim was added.

- Calls now stop ringing as soon as a call is answered, joined or left, and when sounds are turned off. The ring output goes through its own gain bus, and a queued `AudioContext.resume()` callback checks a ring generation and disconnects the bus when the ring stops, so no old ring note can sound after both sides answer. Turning sounds back on starts the ring again while the call is still active. New regression tests hold a suspended audio context, stop and resume the ring, and check the sound-switch listener; they use a fake audio context, not a live two-site call.

- The Rust rewrite gained real password login, second-factor and logout routes: `POST /api/auth/login`, `POST /api/auth/2fa` and `POST /api/auth/logout` in `cove-server`. Login checks the 25-per-10-minute address limit, the desktop minimum version and Turnstile when configured, verifies bcrypt passwords with the Node SHA-256 prehash and legacy hash support, returns the Node suspension, email-verification and 2FA challenge answers, creates the `sessions` and `login_events` rows in one transaction and sets the 30-day `cove_session` cookie. The 2FA route checks the challenge and suspension, accepts a TOTP code or a single-use recovery code, then creates the session and cookie; logout deletes the session row and clears the cookie. The rate limit uses the socket peer when present, with the Node Cloudflare and Fly header trust rules. `npm run check:rust-account` compares Node and Rust login, wrong password, logout, 2FA start, wrong 2FA code and 2FA completion answers. Rust tests also cover recovery codes, the 429 route limit, password truncation, secure-cookie trust and form verification against a mock Turnstile server. The live site, app and Windows `.exe` are still Node and Electron, the full Rust rewrite is not done, and Rust logout does not close open realtime sockets because the realtime hub is not ported.

- Checks now include a Windows call job (`windows-call` on `windows-latest`). It installs the desktop dependencies and runs `npm run smoke:call`, the real Electron call popup check, on every push and pull request.

- The Rust rewrite continued with the account read slice: `cove-server` now has `GET /api/config` and `GET /api/me`. The account route reads the real `cove_session` cookie, checks the 30-day session and suspension, and returns the same JSON shape as Node. A new `npm run check:rust-account` check starts Node and Rust on one database and compares both routes; CI runs it after the Rust tests.

- Checks now include a Windows tray job (`windows-tray` on `windows-latest`). It installs the desktop dependencies and runs `npm run smoke:tray`, the real Electron tray call alert check, on every push and pull request.

- A real closed-tab push notice check (`npm run check:push-notice`, also in CI) runs Chromium with the production service worker, closes the app tab, delivers a push through the browser protocol, and confirms the worker calls `showNotification` with the **Incoming call** title. It does not check a visible OS notification or send through a real push service (FCM or Mozilla).

- A real tray call alert check (`npm --prefix desktop run smoke:call -- --tray`) opens Electron with a real tray icon, hides the window in the tray, sends a call through the desktop bridge, and checks that the alert window is visible, on top, inside the screen, has the right text, and closes from Dismiss. The temporary tray profile is removed. The smoke sends the call through the desktop bridge, not from a server socket.

- A direct `--smoke-call` run now uses and removes its own temporary profile with a detached Node-mode helper after the app exits, including timeout and lock-failure paths. It no longer deletes the profile of a smoke run that is still open. The npm smoke wrapper still removes its own profile.

- Closed-app alerts now have an integration check (`npm run check:closed-alerts`, also in CI): the real server builds call ring and direct message pushes for an offline member with real `web-push` VAPID signing and `aes128gcm` encryption, and stops after unsubscribe. The test captures the request instead of sending it to a real push service.

- `npm --prefix desktop run smoke:call` now runs through a small wrapper that removes its temporary Electron profile after the app exits, so no test profile stays in Temp.

- The Rust rewrite continued into Phase 1: a new `cove-db` crate embeds the shared SQL migrations and applies them with the same `schema_migrations` checksums and advisory lock id as Node, and `cove-server` runs migrations at startup. CI runs the migration test against PostgreSQL and then checks that Node accepts the Rust-migrated database with equal checksums and applies nothing new. The live app is still Node and Electron; no full rewrite or site claim yet.

## 1.0.28

- Closed-app alerts now turn on for browser users who allow notices. After the browser permission is granted, Cove saves a push subscription for calls, mentions and direct messages, so a call can alert after the tab or browser is closed. Turning the switch off in Settings → Notices and privacy keeps it off. Production serves web push with VAPID keys.

- Windows app 1.0.20 keeps alerts when the window is closed in the notification area and can start with Windows in the background. The tray menu and Cove menu have a **Start Cove when Windows starts** checkbox; installed builds turn it on once by default, and a hidden start does not flash a window.

- A new `npm --prefix desktop run smoke:call` check opens the real call popup in Electron and checks it is visible, always on top, inside the screen, shows the right text and closes from Dismiss.

- The Windows build got a real popup check, and a closed-tab push check covers the service worker notice and click routing. The bot platform feature check now waits for the 10-second message rate window on HTTP 429, so fast CI machines no longer fail that step.

- Added `docs/RUST_REWRITE_PLAN.md`, a phased plan for a full Rust rewrite. No application code has been rewritten in Rust yet, and the site does not claim it has.

## 1.0.27

- Incoming calls now show a notice even when the Cove window is in front. On Windows the call notice is its own always-on-top window with Open and Dismiss buttons, so a call cannot be lost to Windows Focus Assist or a disabled toast. Clicking Open brings Cove forward and opens the call. The hidden Windows tray window also runs at full speed so rings and timers are not delayed.

- A one to one call that was missed during a reload, reconnect or short socket drop now comes back from the server. The DM list tells the page when one other person is waiting in a direct call, and the app restores the incoming ring card and notice. Duplicate ring events are ignored.

- Direct calls now get the same server-side missed-call record and `Missed call from ...` notice as group calls. The 30-second server timeout ends an unanswered direct call for both people, sends the caller a `did not answer` notice, and stops the ring card at the same time. The ring timeout no longer depends on a group, a caller who rejoins gets only one missed record, and a finished call cannot come back as a ring from the DM snapshot. Starting a call loads relay details earlier so the first call rings without an extra lookup delay.

- Windows app rebuilt as 1.0.19 with the call popup files. The popup closes as soon as the call is answered, ignored or ends. New checks cover focused-window call notices, a reload during a direct ring, and the direct-call timeout end event.

## 1.0.26

- Email now sends through Brevo instead of Mailjet. Sign-up codes, password resets, email-change notices, invites and renewal reminders use the Brevo transactional API with one `BREVO_API_KEY` secret. All Mailjet code paths and environment names are removed, so nothing can send through Mailjet.

- Email health checks the active Brevo sender or an authenticated and verified sender domain. The status page names Brevo when the sender is not active.

- The manual **Set up Brevo email** workflow copies the GitHub `BREVO_API` secret to Fly as `BREVO_API_KEY`, removes the old Mailjet secrets, and can send one Brevo test message. `npm run check:brevo` runs the same check by hand.

## 1.0.25

- Call notices now work on the web and in the Windows app. The browser asks for notice permission on the first click or key press after sign-in and when starting or answering a call, so calls, mentions and direct messages show a system notice when the tab is in the background. The Windows app shows notices through the main-process Windows notification (Electron 42 and later no longer draw page notifications on Windows); clicking a notice opens the app and the right conversation. The Windows app is rebuilt as 1.0.18 with the installer and update files in `desktop/builds/`.

- Calls no longer stay on **Ringing…** after the other person answers. A signal from the other person in the call counts as an answer even if the join event was lost or late, and the caller hears the ringback for the whole wait until someone answers. A new call also starts from the server's member list instead of the stale list from an earlier call.

- New browser check: the call check now covers the Ringing label before and after the answer, a missing join event, the notice permission ask and the incoming-call notice. A new regression check covers browser and Windows notice routing.

## 1.0.22

- Status peer health and stale peer alert: `/status` shows configured and answering peers, voice seat drift, peer errors and double-delivered events (counts only, no addresses). `npm run check:peers` and the ten-minute **Peer alert** workflow open an issue when a configured peer stops answering, catching stale `COVE_PEERS` addresses; the next clean check closes it.

- First-week visit counter: the home page now waits for the daily visit write before it answers, so the first-week metrics feature check no longer races the database and flakes.

- Forums: forum channels hold titled posts with tags, replies, an Active/New sort and tag filters. Authors can edit the title, tags and body; staff can pin and lock a post. Forums have unread badges and live updates.

- Message requests: people in a shared server who are not friends can send one opening message; the recipient can accept, decline, or accept by replying. Pending requests stay quiet and unread-free, and limit the sender to one message until accepted. Declining removes the conversation and records the refusal.

- Server nicknames: owners and admins can rename members (not the owner), and each person can rename themselves. The nickname applies only inside that server in messages, replies, member lists, profiles, search and mention matching.

- AutoMod: Server settings → AutoMod manages up to 25 rules for keywords, invites, mention counts or links with alert, block or timeout actions. Owners, admins, managers and bots are exempt; edits, forum posts and post titles are checked too. The most serious matching rule wins, timeouts remove the member from voice, and all actions are audited.

- Link previews: the first web link in a message shows a compact card with title, description, site name and picture. The server-side fetcher blocks private and local addresses, rechecks each redirect, enforces size and time caps, caches results, and proxies only images from fresh cached previews.

- Chat scroll on refresh: a direct message or channel restores its place before the first paint, keeps the saved distance while older pages load instead of showing the top of the chat, and a phone refresh inside a chat stays in the chat instead of opening the channel drawer.

- Server folders and order: drag one server onto another to make a Discord-style folder, drag servers onto a folder or between rail slots to arrange them, and use the folder panel or right-click/long-press menu to rename, colour, move or remove. The layout is saved to the account and follows every device.

- Appearance follows the account: the theme, background picture or link and dim level are saved on the server and applied on the web app, the Windows app and a phone at sign-in or reload.

- Umami analytics: the site now loads the Umami script from `stats.pastesite.com` with website id `071867d9-8de3-4ec1-8593-5a9db9e37913`; the content security policy allows that host, and the privacy notice, terms, FAQ, landing page and README describe the cookie-free page counter. Self-hosted copies keep the script and CSP host off unless `COVE_ANALYTICS=on` is set. The legal pages are dated 15 December 2026.

- Account export now includes the saved appearance and server folder layout.

- Rail and settings cleanup: the server rail is split into item, menu, folder panel and drag helper files; one shared config holds theme, folder and analytics values; appearance saving uses one serialized account sync path. Browser checks now also cover drag to a folder, drag to a rail slot, folder server reorder, touch long-press and the phone folder panel.

- Group notice controls: each group member can choose **All messages**, **Mentions only** or **Muted**, and a sound/phone-notice switch. Mentions still alert someone on Mentions only; a muted group sends no sound and no phone push, and turning the sound switch off stops both too. The choice lives in Group settings and is saved on the server.

- Group calls now show a **Join call** card in the thread while a call is open, with how many people are in it, including after a reload, reconnect or late open. A group ring stops after 30 seconds and the server records the missed-call entry at the top of the thread, even for a closed tab, offline phone or Do Not Disturb member; the entry can be dismissed. People on Do Not Disturb see the open call card but their tabs and phones do not ring.

- Group invitations: adding a friend to a group now sends an invitation that the friend can accept or decline from the direct-message sidebar. A group also has a revocable invite link that opens `/dm-invite/<code>` and joins the signed-in person once; revoking it stops the link at once.

- Reports now keep a bounded snapshot of what was reported, the lines around it, the channel and server or group member names, even after a group changes or closes. Operators also have a private note on each report that only they can read or edit.

- Signed-in devices in Privacy and safety: shows every open session with its short device name, created and last-active times, and a list of recent sign-ins. You can sign out one device or all other devices; a new sign-in sends a live notice to open tabs.

- Voice comfort controls: per-person volume sliders in a call, hold-to-talk with Space or by holding the mic button, and a browser noise-suppression switch beside the existing noise gate, microphone and speaker pickers. Volume choices are kept on this device only.

- Saved drafts and scheduled messages: channel and direct-message boxes keep a draft per conversation on the server with a local copy, restored when you return. A clock button schedules a text message up to 30 days ahead; a scheduled message can be canceled before it sends, and the server delivers due messages with current permissions, blocks, `@everyone`, new-member pause and slow mode checked again. Drafts are stored per account on the server and keyed per account in the browser, so a shared browser cannot leak one person's draft to another.

- Bundle budget: Account settings and the operator inbox now load on demand. The first-load script is 137.6 KB gzipped, under the 150 KB limit, and all scripts and styles stay under 260 KB.

## 1.0.21

- Group safety controls: a shield button in the group header and a shortcut in Group settings open **Group safety**. From there any member can report the group, view a member's profile, report a member, block a member, or leave. Blocking someone now removes them from every group you share, takes them out of that group's call, and prevents them from being added back. Reports on a group, or on a member or message inside it, appear in the operator inbox with the group name, even after the group changes or closes.

- Group DMs match one-to-one DMs more closely: the header shows how many members are online, member lists show presence dots, profiles open for every group member even without a friendship, and typing indicators clear when the message arrives or after a few seconds. Sending a message also clears your typing label at once.

## 1.0.20

- Group direct messages: start a named group with two or more friends from **New message → New group message**, or add someone to a one-to-one conversation to turn it into a group without losing its history. Members can rename the group, add friends, remove people, or leave; groups hold up to 10 people. Messages, mentions, typing, unread counts, saved messages, search and attachments work for every member, and a removed member loses access to the conversation and its files.

- Group calls: a call in a group rings every other member and holds the conversation's members (up to 10) in one audio, video and screen-sharing call. Ignoring a group ring only dismisses it locally, one person leaving keeps the call open for the rest, and removal from the group takes that person out of the call.

- One-to-one direct messages and calls keep working beside groups, including the existing block and decline behavior.

## 1.0.19

- Polls in text channels: a poll button in the message box builds a question with 2 to 10 answers and a length from 1 hour to 1 week or no end time. Each person has one vote and can move or remove it. The card shows live bars and counts, hides each voter's choice from other people while keeping the voter's own sessions in step, locks when the poll ends, and deletes its votes with the message. Poll questions cannot be edited into normal text, and a new poll obeys the same new-member pause and slow mode as a message.

- Custom status: the status menu now has **Set custom status**, with an optional emoji and up to 128 characters of text. It is saved on the account, updates live for other members, and shows in the member list, profile card and bottom-left user panel.

- Chat formatting now covers Discord-style spoilers (`||hidden||`, click to reveal), underline (`__text__`), block quotes (`> text`), headings (`#`, `##`, `###`), bullet lists, masked links (`[label](https://address)`), trailing punctuation trimming on links, and the existing bold, italic, strike-through, code and links.

- The Message button and menu item now appear only when a conversation can open (a friend or an existing direct message), instead of showing on a shared-server stranger and failing.

- Security and bug fixes from the audit: 2FA recovery codes are consumed in one locked transaction; typing and voice signalling now require real channel access and room membership; deleting an account closes its live sockets on every region and clears stale caches; sign-up code resend gives one generic answer and has an IP limit; new invite codes carry 64 bits; bot-check requests time out after six seconds; Discord import emoji URLs must match the configured Discord media host; and cross-region member caches are cleared on changes with a short lifetime as a fallback.

- More audit fixes: slow mode covers file-only messages and runs only after permission checks; the admin two-factor rule now covers slow mode, message retention, emoji, templates, email invites and bots; leaving or deleting a server clears voice-room membership; hangouts block members who blocked each other; edited messages and bot sends obey `@everyone`; all HTTP uploads are checked for sign-in, rate limit, kind and plan size before any bytes are read, and cross-site posts are refused first; logout closes that session's sockets on every region and expired sessions are swept; leaving or deleting a server clears voice seats on every region; downloads and visit counts use each visitor's real address; GIF previews stream under the size cap; TURN requests time out and share one request; public pages and handshakes are rate-limited; malformed requests no longer write passwords to logs; the service worker no longer caches downloads or public pages; payment redirects accept only HTTPS Stripe pages; external GIF embeds accept only Giphy hosts; PDF previews check the file signature; and push clicks stay on this site.

- The voice dock at the bottom left of a server channel no longer overlaps: the channel name and ping sit on their own line, the disconnect button is at the right, and the mute, deafen, camera and screen buttons have their own row.

- A region alert runs every ten minutes: if any place in the deployment stops answering, the workflow opens or updates one GitHub issue and confirms again when every region is back. `npm run check:regions` runs the same check by hand.

- The Windows app is rebuilt as 1.0.17 with the Discord Dark sign-in and splash screens. The installer and update files sit in `desktop/builds/`.

- The home page now points at fresh logo, icon and screenshot URLs, and unhashed pictures revalidate at the edge, so a CDN cache cannot keep showing the old teal homepage after a deploy.

- Cove now runs in Tokyo as well as London, Virginia, Frankfurt, Singapore and San Jose: one small machine in each of the six regions Fly lists, for about $15.50 a month before tax (inside the $20 budget). The home page and status page show all six places, and the status page shows each one's state and round-trip time.

- GIFs picked from Giphy no longer fail as "too large": the picker chooses a smaller Giphy rendition that fits within 10 MB, and the server falls back to a smaller rendition when a pasted Giphy link is over the cap. Previews use the same 10 MB limit.

- The desktop sign-in and splash now use the Discord Dark grey and blurple look, with the blurple tile mark. The call ring card no longer draws twice in the open conversation; it stays a floating card on every other view. The call check now covers the ring cards, the call dock with camera and screen, and opening the thread again from the dock.

- The remaining panels now match Discord Dark too: Inbox tabs and rows, thread and call panels, Hangouts, quick switch, profile cards, settings tabs, billing pages and the sign-in reset flow. Theme surfaces come from one set of CSS variables instead of per-theme override lists, so every theme still works and custom backgrounds show through. Docs now name Neon Postgres as the hosted database and the README screenshots show the new look. The app icons use the blurple mark, and stale old-look screenshots were removed from `docs/`.

- The app now uses a Discord-style look throughout: the flat grey and blurple **Discord Dark** theme, a server icon rail, channel and member sidebars, chat rows, message box, friends and direct messages, sign-in card, server settings and public pages. All existing features and routes stay the same.

- A renewal reminder is sent once per paid period. When the mail service answer times out, Cove keeps the claim instead of sending a second copy. `npm run check:renewals` tests this against a local database.

- Roles are one click from the chat: a **Roles** item in the server menu opens Server settings → Roles, a profile card has an **Add a role** list, and a right-click on a person has **New role…**. The owner can give or take a made role without leaving the chat. The settings address follows the open tab, so a reload keeps the roles page.

- Each made role has a **Show separately** switch. Only a role with the switch on gets its own group in the member list, so a server with many roles stays compact. A Discord import keeps the roles that already showed separately.

- A direct reply to your message now waits in a new **Replies** tab in the Inbox, with the parent line. Opening the tab marks the list read. **Mark all read** clears replies too.

- A paid plan sends a reminder email three days before it renews. The email names the date and price, links to the plan page and the terms, and says payments are not refunded for unused time. The claim is one database statement, so five app machines send one email, not five.

- Made roles can be moved up or down in Server settings → Roles. The top role groups first in the member list and sets the colour of a name, as in Discord.

- Each role group in the member list folds with a click and stays folded for that server. People who are offline now sit together in one group at the end.

- The Inbox **Unread** tab lists channels as well as direct messages, with a **Mark all read** button that clears mentions, channels and direct messages.

- A paid checkout needs a tick on the plan terms. The server refuses a request without it, and Cove saves the date and version of the terms the account accepted.

- Direct messages show **Online** only while the other person's app is connected. A saved status is no longer read as presence, and presence now reaches guild co-members, friends and direct-message partners, never a blocked person.

- A two-browser call test runs in CI on every change: two accounts become friends, start a direct call, join, turn a camera on, share a stubbed screen, and check the other side sees two videos and the screen. It also checks that presence turns offline when the other app closes.

- A monthly restore drill takes a real backup, restores it into a throwaway Postgres, compares every table and starts the app against the copy. `npm run check:restore` runs the same drill by hand.

- A live canary runs every fifteen minutes against `covevoice.com`: home page, config, status counters, a missing picture, the GIF route and a signed-out WebSocket. A failure opens one issue, and later failures comment on it. The status page now shows how many sockets were closed for sending too fast.

- A small dot in a server voice room, a direct call and the direct-call dock shows the real connection quality from WebRTC: green is good, amber is fair, red is poor, and the tooltip gives round-trip time, packet loss and jitter. It reads "checking" until the first report arrives.

- Public servers cap arrivals at 60 joins a minute per server and 25 per address in ten minutes, on top of the per-person cap. A new member of a public server waits five seconds between channel messages for fifteen minutes, so a raid cannot fill a channel before a moderator sees it. Owners, admins, bots and private servers are not paused.

- Pictures and files can move from Postgres to a private Cloudflare R2 bucket with `npm run media:r2`; `docs/R2.md` has the one-time steps. A weekly **Storage** workflow warns when too many bytes still sit in Postgres.

- A second Fly app, `cove-staging-voice`, has its own config, manual deploy workflow and `docs/STAGING.md`. It uses a separate database, address and secrets, so a risky release can be tried before it reaches the live site.

- Custom emoji: an owner or admin adds pictures in Server settings → Emoji, and anyone in the server can type `:party_parrot:` to show one. Up to 50 per server, each under 512 KB. The picture reads only for members of that server, and deleting the emoji deletes its picture.

- Saved messages: the bookmark on a message keeps it in a private list, and the bookmark in the channel header opens that list from any server or direct message. Up to 200 per account. A saved picture or file shows in the list, opening a save puts the message in view, and the list has a search box. A deleted message leaves the list.

- The emoji list in Server settings can rename an emoji, move it up or down, and shows how many messages used each name. A Discord import now copies the server's custom emoji too.

- A camera in voice rooms, direct calls and hangouts, next to screen share. A person can show a camera and a screen at the same time; the two pictures keep their own windows when either one stops or starts. The site now allows the camera for its own pages; before, the security header blocked it. A small menu beside the camera button picks the camera, swaps the front and back camera on a phone, and turns the mirror on or off.
- A hangout call now shares a screen from the hangout window, and the camera and the screen show together. A direct call shows both pictures in its thread; the small call dock shows both when the conversation is elsewhere.
- GIF pictures in the picker come through Cove's server, so the grid still loads where the browser cannot reach Giphy. A profile picture that misses once tries again before it falls back to initials.
- One screen card is used for every screen picture: voice stage, hangout, direct call, call dock and floating window.
- A direct call no longer drops when a camera or screen starts. Call setup sends a burst of network messages; it now has its own budget, so that burst cannot close the connection and end the call.
- Search engines get one address: `www.covevoice.com` redirects to `covevoice.com` with a permanent redirect, the app pages answer with a `noindex` header instead of a robots.txt block, and every written page has its own description. The sitemap lists the public pages.

- Server settings is opaque over chat again: its full-page surface had dropped to 86% and the channel names showed through the labels.

- A picture window in a server call no longer appears twice (one copy was cut off by the sidebar), and a camera stays out of the way while the voice room itself is open. A shared screen still shows there.

- A custom emoji resolves inside its own server, so two servers can use the same name without showing each other's picture. A camera that was on before someone joined arrives as a camera, not as a screen. An emoji picture can no longer be set as a face or banner, and deleting an emoji also removes its stored picture.

- Donate, Plans and Support are separate pages. Donate holds the one-time gifts, Plans explains the three account plans, and Support is a list of help topics. Account settings shows every plan and its limits in one place. The ? button opens Support only; a gem button opens plans and upgrades.

- A new Appearance tab has five themes, including Deep space and see-through glass, plus a custom background picture or image link and a dim control.

- The operator First week tab now shows funnel rates: visit to signup, signup to first message, and active to invite.

- A Discord import now copies the server icon when Discord sends it. The import page and preview say so.

- The Windows app checks for a shell update 15 seconds after start, every hour, and when it regains focus after an hour. The CI budget now builds production bytes instead of an unminified test build.

- First-week counters for the operator: visits, new accounts, daily active accounts, joins, first messages and invites. They are one day and one number, never an address, name or message. The numbers are on a new **First week** tab in the operator inbox.

- The Get started checklist has a fifth step, **Invite someone**, and the invite dialog has a phone share button. An empty text channel now offers **Invite someone** instead of only the words "This is the start".

- Paid plans now change things people feel: Free keeps 10 MB uploads and one year of search, Plus raises them to 20 MB and three years, and Pro to 30 MB and every message. The plan list no longer says "video calls"; it says voice rooms and screen share, which is what the app does.

- Notification control per server and per channel, plus a **Mentions** inbox. A muted channel sends no phone notice, no sound and no popup; the unread count still works. A mention is stored when it arrives, so the inbox never reads message text again.

- Group voice in Hangouts. Up to eight people in a hangout can talk, with mute and leave in the hangout window. The call ends when the window closes. The server checks hangout membership, so a stranger cannot join the room.

- A public `/import` page explains how to move a Discord server: what comes over, what does not, the six steps and the limits. The page is in the sitemap and the footer.

- The web app is installable on a phone: a manifest, the right home-screen tags and a short iPhone hint. Safe-area padding keeps the message box and call controls off the phone edge.

- The Windows build reads a signing certificate from `CSC_LINK` and `CSC_KEY_PASSWORD` when one exists, and `docs/CODE_SIGNING.md` gives the signing steps. The current installer is still unsigned.

- Chat uploads now follow the plan on the server and in the composer. The raw upload reader allows 31 MB, and every smaller rule is unchanged.

- Channels and direct messages carry files, not only pictures and clips. Any file up to 10 MB goes as a download card with its name and size; the server stores it privately, serves it only to people in that chat, and always sends it as an attachment, never as a page. Up to five files go in one message, picked together or dropped on the message box. A PDF or a text file opens in a preview from the card.

- A new account sees a small "Get started" checklist above the conversation: add a picture, send a message, join a voice room and find a community. It hides itself when the four are done, or on request, and is not shown after the first month.

- The home page shows up to four official servers, linked to their public pages, above the regions list.

- The public directory can be filtered by tag, official servers come first, and each listed server has its own page at `/servers/<id>` in the sitemap. Owners pick up to three tags in server settings. `npm run seed:official <username>` creates four official servers.

- Servers can invite people by email: a one-use link, a pending list with cancel, and the link works after sign-in or account creation.

- Settings → Account can download a JSON copy of the account and delete the account. Owners must remove or hand over their servers first; the operator account is refused.

- Bots can be published to `/bots/directory` with a description, and the owner controls the listing.

- A voice room shows whether a relay is configured and offers **Try again** when a call cannot connect. On phones, Account explains how to add Cove to the Home Screen.

- A scheduled workflow asks `/api/status` every ten minutes and opens one issue when the site stops answering.

- A public server directory at `/servers`. Anyone can read it without an account, open a listed server and join it without an invite code. A server is private by default; only its owner can list it, from Server settings → Overview, with an optional 160-character description. The listing shows the name, icon, description and member count, never channels or messages, and the owner can unlist it at any time. `/app?join=<id>` joins the server after sign-in. The landing page, footer and join dialog link to the list, and the FAQ and comparison page are corrected: they no longer say Cove has no public discovery.

- The operator can remove any server from the public directory from the operator inbox, even without owner access. The removal sticks: the owner cannot list the server again until the operator restores it from the same tab. Both changes appear in the server's audit log, and a note in the inbox explains the power.

- The hosted service is the main path. The home page, header, footer and README now send new people to create a free account at the configured public address, and self-hosting is presented as the optional second path.
- A `?mode=register` link opens the account form directly instead of the sign-in tab.
- The README cost note now describes the five-region deployment and its roughly $14 monthly Fly bill, instead of the old one-machine $3 estimate.
- Self-hosting: a Docker Compose stack, a full guide for Docker, manual and Fly.io installs, an operator setup command, and a complete environment template. The nginx example now allows 11 MB uploads, and the systemd unit can write backups.
- The README, FAQ and landing page now point to the self-hosting guide instead of saying other deployments are unsupported.
- On phones, the sign-in screen opens on the account form. The marketing panel is hidden below the large-screen breakpoint, so sign-in and account creation no longer sit below the fold.
- A small warning in Account settings when no account recovery codes exist, with a link that focuses the password field so the person can make a set.
- A ranked backlink directory list in `docs/BACKLINK_DIRECTORIES.md`, with submission links, costs, link-type caveats and the prerequisites for self-hosted lists.
- Account recovery for normal users: eight single-use codes, made in Settings → Account with the current password and two-factor when it is on. They work without email, are stored as hashes, and a successful reset removes every unused code, revokes all sessions, closes live sockets and keeps two-factor on. The public reset page also has a recovery-code tab.
- Recovery codes are consumed in the same transaction as the password change, so two simultaneous requests cannot both use one code. Email reset and the operator command also clear the code set. A password change now closes the other devices' live sockets and keeps the current one.
- The home page carries `FAQPage` structured data and an `Organization` contact point alongside the existing application data; the sitemap was resubmitted and IndexNow received the ten public URLs.
- `@` mentions open a keyboard menu of people and bots in channels and direct messages.
- Separate sounds for a channel message, a direct message, a mention, a friend request, and mute or deafen, including voice rooms. The audio context is unlocked on the first click or key press.
- A channel or conversation keeps its scroll position across a refresh.
- Forgot-password on the website and in the Windows app: a 6-digit code by email, a new password, and every old session signed out. Sign-in accepts a username or a verified email.
- The Windows app has the local username/email sign-in page and the full reset flow; the download page reads `latest.yml` so it lists the current installer.
- Email failures write a log line and can post to `MAIL_ALERT_WEBHOOK`; `npm run check:health` covers the mail-health rules.
- Legal and privacy copy names the controller, the actual regions, and how reports and reset codes are kept.
- Two written pages answer from the server for search engines: `/about` and `/faq`, with a question-and-answer block in the page data and a link from the sign-in screen.
- The mention action in the member menu now puts `@name` into the message box.
- The server API is split into `server/routes/` (account, guilds, messages, direct messages, moderation) and the client into `components/chat/` and `components/layout/`; no file is above about 600 lines.
- A headless test of the updater lives in `desktop/test-update/`.
- A mention in a channel sends a push to a person with no tab open.
- Pictures, short video and GIF links in channels, and an emoji picker with search.
- A chat picture or clip needs a signed-in member of that channel or conversation.
- The tab count drops when the newest unread message is deleted.
- `npm run check:security`, 21 cases, now runs in CI.
- GIF search beside the message box, ready for a Giphy key.
- A moving microphone level in a voice room, and a microphone test in Account.
- The download page reads the newest installer and its size by itself.
- One rate-limit helper for the whole server.
- Server settings and direct messages split into folders of small files.
- The magnifier in a channel header searches only that channel.
- The phone thread panel closes on a right swipe as well as the X.
- Pictures in direct messages and screen share inside a direct-message call.
- Server setting: require two-factor for admins.
- A `/download` page, written by the server.
- The operator can download the people list as CSV from `/admin`.
- `db.mjs` owns every table and column; the routers add none.
- The dead `/api/updates` route, its client call and its GitHub code are gone.
- CI runs typecheck, build, a first-load budget, the smoke checks, a desktop parse check and a README link check.
- IndexNow key file and `scripts/indexnow.mjs`.

- Replies and threads: a reply shows its quoted parent, and `N replies` opens a side panel with its own composer.
- Screen share in a voice room, with a picture window for every shared screen.
- Noise gate and a voice quality picker (24, 32 or 48 kbps) in Account.
- Slow mode per text channel: off, 5, 10, 30 or 60 seconds.
- Old message limit per server: off, 30, 90 or 365 days.
- Member search in a server with more than eight people.
- Notices when Cove is closed, through the browser push service.
- Keyboard control of the message results in Ctrl K: arrows, Home, End, Page Up and Down, Enter.
- The service worker lives at `/service-worker`, so an old shell cannot stay after a deploy.

## 1.0.3

- Right-click a channel for open, mark as read, copy link, rename, slow mode, edit and delete; right-click a person for profile, message, mention (inserts `@name`), copy and report. Long-press does the same on a touch screen.
- The thread panel sits in a right-hand column on a wide screen and shows new replies at once; reply counts update for everyone.
- A send that fails keeps the text in the box.
- Slow mode and retention use the same permission rule as the rest of the server: `manageChannels` and `manageGuild`.
- Settings pages keep the back arrow only.
- The Windows app updates itself from `desktop/builds` through `electron-updater`; one installer, no second download.
- Rate budgets: 600 reads and 120 writes a minute, 300 shell reads, 900 pictures.
- Each legal page has its own title, description and canonical address.

## 1.0.2

- Voice calls in a direct message, with a ring, a call strip, a timer and mute.
- Operator inbox at `/admin`: reports and private contact messages with a handled button.
- Limit gauges in Account: messages, reports, pictures and contact messages used.
- Back buttons and real links for settings: `/settings/account`, `/settings/server/roles`.
- Message search over the messages you can read.
- Call and mention notices on the desktop app, and in the browser tab.
- Service worker: a repeat visit paints from disk.
- Per-visitor rate limits that ignore faked forwarding headers.
- Nightly database backup through a GitHub workflow (`COVE_DATABASE_URL` secret).
- Smaller first load: stylesheet first, fonts after paint.
- Real links for a channel and a direct message, so a reload opens the same spot.

## 1.0.1

- Profile pictures, banners and server icons.
- Made roles with colours and permissions.
- Invites with uses, revoke and rotate.
- Full-page user settings and server settings.
- Status page, contact page, sitemap and robots file.

## 1.0.0

First public release: servers, text channels, voice rooms, friends and direct messages.
