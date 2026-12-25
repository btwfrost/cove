# Rust rewrite parity map

Audit date: 25 December 2026. This map compares the working tree against the
existing Node/Electron implementation. It replaces older checklist notes where
they disagree with current code or tests.

Legend:

- **Done** — Rust code exists and has matching tests or a parity check in the repository. This does not mean it is deployed or verified against every live vendor.
- **Partial** — main code exists, but an important route, client screen, side effect, platform behavior, or live check is missing.
- **Missing** — no Rust equivalent found.

Some public-page and account-settings work was in the working tree while this
audit ran. Re-check those rows after that work is committed. Production is still
described by the Node/Electron configuration in this repository; any live Fly
deployment change needs operator confirmation.

## 1. Summary

| Part | State | Main remaining work |
| --- | --- | --- |
| Rust server/API | **Mostly Done, Partial overall** | GIF routes, slow-mode/retention settings routes, bot directory/email-invite landing, SEO/PWA/static delivery, external live checks, a few side effects |
| Rust web client | **Partial** | Notification/push/sound/privacy/developer settings, plans/billing UI, admin/operator page, bot dashboard/OAuth UI, forum/GIF/scheduled-message UI, deep-link routes, mobile and voice gaps |
| Rust Windows desktop | **Partial** | Notification clicks, menu/tray/screen-picker differences, deep links, updater/release pipeline, live Windows retest |
| Fly cutover | **Missing** | Rust image/config, isolated database rehearsal, staging, two-region deployment check, verified rollback |

The Rust server is far ahead of the Rust clients. A finish date cannot be
derived reliably until each Partial/Missing row below is scoped into work items.

## 2. Server and API: Node vs Rust

Evidence: `cove/server/api.mjs`, `cove/server/routes/`, `cove/server/http/`,
`cove/rust/crates/cove-server/src/lib.rs`, module files under
`cove/rust/crates/cove-server/src/`, and integration tests under
`cove/rust/crates/cove-server/tests/`.

| Area | State | Evidence | What remains / risk |
| --- | --- | --- | --- |
| Public pages and public helpers | **Mostly Done; Partial** | `public_site.rs` serves guest `/` (signed-in cookie gets the app shell), `/about`, `/faq`, `/plans`/`/pricing`, `/support`, `/donate`, `/contact`, `/rules`, `/terms`, `/privacy`, `/status`, `/discord-alternative`, `/download` + `/download/windows|exe` redirect, `/import`, `/servers`, `/servers/{id}`, `/bots`, `/bots/directory`, `/settings/account` redirect to `/app?settings=account`, and the shared JS/CSS/logo/landing assets; `tests/ui.rs` and the 80-check browser run cover them. Public server join links use `/app?join=<id>`. | Remaining: Node `/invite/:code` email-invite landing (Rust redirects to the app join dialog), server-directory tag filters/pinned polish, download disk-cache streaming, and browser coverage of signed-in plan states, live DB-backed server lists or the direct-join flow. |
| Public frontend delivery, SEO and downloads | **Partial** | Node `http/frontend.mjs`, `http/seo.mjs`, `http/downloads.mjs`, `publicCss.mjs`, `public/sw.js`; Rust now serves landing images, `/favicon.ico`, public CSS/helpers and `/download/windows|exe` (GitHub redirect). | Missing Rust service worker/manifest/offline shell, `/robots.txt`, `/sitemap.xml`, canonical `www` redirect, public-page limiter, PWA icons/fonts, and SPA deep-link fallbacks (`/g/...`, `/dm/...`, `/settings/...`, `/admin`, `/bots`, `/oauth/authorize`, `/friends`, `/dms`). |
| Public status API/page | **Done** | `src/status.rs`, `public_site.rs`, `tests/status.rs`, `tests/ui.rs`; shared `shared/statusView.js`. | Needs live deployment of the Rust version; startup status snapshot is checking-state until the browser helper fetches `/api/status`. |
| Auth: login, 2FA, logout, signup, verify, resend, forgot/reset, recovery-code sign-in | **Done** | `auth.rs`, `register.rs`, `recovery.rs`, `two_factor.rs`, `tests/auth.rs`, `tests/register.rs`, `tests/settings.rs`. | Live mail delivery still uses vendor credentials and was tested with mocks/debug codes, not a live Brevo message. |
| Account security: 2FA setup/enable/disable, email change/verify/resend/cancel, password change, recovery codes, sessions, onboarding dismiss, invite-shared, limits | **Done** | `two_factor.rs`, `profile.rs`, `sessions.rs`, `recovery.rs`, `tests/settings.rs`, `tests/account_extras.rs`. | Server complete; remaining UI gaps are listed in the web table. |
| Profile edits, appearance, server layout and media | **Done** | `user_profile.rs`, `preferences.rs`, `media.rs`, `r2.rs`, `media_prune.rs`, `tests/account_profile.rs`, `tests/media.rs`, `tests/media_prune.rs`. | R2 reads buffer the whole object rather than streaming; live R2 signer was checked with a local S3 mock, not the real bucket. |
| Export and account deletion | **Done** | `privacy.rs` routes `GET /api/account/export`, `DELETE /api/account`; live Node/Rust privacy parity in `scripts/checks/rust-account.mjs`; Rust web Your data tab links export and deletes an account after password/DELETE confirmation in the 80-check browser run. | Stripe cancellation and R2 cleanup on deletion need a live-vendor test. |
| Guild core, roles, permissions, channels, member moderation, invites | **Done** | `guild.rs`, `roles.rs`, `channels.rs`, `members.rs`, `invites.rs`, `perms.rs`, `tests/guilds.rs`, `tests/invites_members.rs`. | Full Node parity suite checks HTTP/DB results; some lower-traffic realtime/cleanup side effects are only partially exercised. |
| Onboarding, welcome, events, AutoMod, templates, directory, settings, bans and audit APIs | **Done, Partial side effects** | `guild_extras.rs`, `automod.rs`, `members.rs`, `tests/guilds.rs`, `tests/invites_members.rs`, browser check for onboarding/welcome/AutoMod/settings. | No Rust equivalents of Node `GET/PATCH /api/guilds/:id/retention` or `GET/PATCH /api/channels/:id/slowmode` settings routes. Retention pruning and slow-mode enforcement exist (`workers.rs`, `messages.rs`), but clients cannot configure them. Some guild writes still need confirmation for permission-cache invalidation and every realtime/email/voice side effect. |
| Messages: list/send/edit/delete, replies/threads, reactions, pins, reaction roles, polls, forums, search, saved, forwarding, link previews, drafts, scheduled storage/delivery | **Done, Partial gaps** | `messages.rs`, `activity.rs`, `polls.rs`, `forums.rs`, `saved.rs`, `forwarding.rs`, `link_preview.rs`, `drafts.rs`, `scheduled.rs`, `workers.rs`, `tests/messages.rs`, `tests/polls.rs`, `tests/message_extras.rs`, `tests/account_extras.rs`. | Node Giphy catalog routes (`GET /api/gifs/trending`, `/api/gifs`, `/api/gifs/preview` in `server/gif.mjs`) are missing in Rust; Rust only validates/picks Giphy links in `gif.rs`/`messages.rs`. Poll expiry, rich bot components/embeds, and some forum/poll restrictions are not exercised by the Rust browser check. |
| Attachments and media permissions | **Done** | `media.rs`, `r2.rs`, `tests/media.rs`, `tests/media_prune.rs`. | Streaming behavior differs with R2; live range tests against real R2 are not present. |
| Emoji, stickers, soundboard APIs | **Done** | `assets.rs`, `tests/assets.rs`, browser check for emoji/sticker/soundboard settings and mocked sound playback. | Browser check does not cover voice-room socket soundboard playback in Rust web. |
| DMs, friends, requests, blocks, group DMs, DM invites, invite links, notify settings, missed calls | **Done** | `dm.rs`, `tests/dms.rs`, `cove-realtime` voice/call handlers. | Rust web group invite-link UI and DM-invite join page need verification/completion; see web table. |
| Realtime WebSocket gateway, presence, typing, read state, reconnect | **Done** | `cove-realtime/src/lib.rs`, `hub.rs`, `limits.rs`, `auth.rs`, `tests/ws_paths.rs`; server broadcasts from route modules. | No full Rust soak/load test is present; peer-machine realtime uses the bus. |
| Voice, stage, screen signalling, SFU tokens/webhooks/admin calls, DM/group/hangout calls, call ring and missed calls | **Done on server; Partial verification** | `cove-realtime/src/voice.rs`, `cove-server/src/sfu.rs`, `sfu_webhook.rs`, `hangouts.rs`, `rtc.rs`, `tests/sfu_calls.rs`, `tests/sfu_webhook.rs`, peer smoke checks described in `rust/README.md`. | Admin Twirp calls have mock tests, not a live Rust-against-LiveKit run. A mixed SFU/mesh call is not bridged/tested. Multi-region SFU and production Fly secrets are not verified. |
| Multi-region bus and peer network | **Done in code/tests; not deployed** | `cove-realtime/src/bus.rs`, `internal.rs`, `bus_bridge.rs`, `tests/internal_routes.rs`, two-server `iad`/`sjc` smoke noted in `rust/README.md`. | Must be repeated with the final Rust image and Fly configuration before cutover; production still runs Node. |
| Web Push subscriptions and encrypted delivery | **Done server** | `push.rs`, realtime push hooks, `tests/account_extras.rs`; Node contract tests for VAPID/endpoint rules. | Rust web client has no push subscription/service-worker UI found in `cove-web/static/app.js`; closed-app Rust push still needs an end-to-end browser check. |
| Notifications API: prefs, mentions, replies, inbox, sounds/auth | **Done server** | `notifications.rs`, Node contract parity checks and browser inbox checks; Node routes under `routes/notifications.mjs`. | Rust web exposes the inbox but not the preference/sound settings screens. |
| Email, debug codes and mail failure alerts | **Done** | `mail.rs`, `register.rs`, `profile.rs`, `tests/register.rs`, `tests/account_extras.rs` (local Brevo/mock scenarios), `MAIL_ALERT_WEBHOOK`. | No live Brevo send in CI. Exact parity of the Node mail-health cache needs confirmation. |
| Bots: developer CRUD, token, media, directory, OAuth, gateway, commands, components, modals, intents | **Done API; Partial live check** | `bots.rs`, `bots/*.rs`, `cove-realtime/src/bot.rs`, `tests/bot_commands.rs`, `cove-realtime/tests/bot_paths.rs`; public `/bots` and `/bots/directory` pages are in `public_site.rs`. | Remote-machine bot presence and live peer gateway were not exercised by `tests/bot_commands.rs`. Signed-in bot developer dashboard and OAuth authorize UI are still missing in Rust web. |
| Webhooks and incoming webhook messages | **Done API; Partial live check** | `webhooks.rs`, `tests/message_extras.rs`, parity checks for CRUD and posting. | Outbound webhook delivery is not covered by the Rust browser check; verify against a real receiver. |
| Billing, plans, Stripe Checkout/portal/webhook, donations, renewals | **Done server; Partial live verification** | `billing.rs`, `stripe_webhook.rs`, `renewals.rs`, Node/Stripe contract parity tests and billing DB tests; public plans and donate pages now exist in `public_site.rs`. | No live Stripe network test in Rust CI. Rust web still has no in-app plan/checkout/portal UI. |
| Moderation, reports, contact, operator admin, directory takedown, metrics | **Done server** | `moderation.rs`, `insights.rs`, `tests/*`, Node route parity; routes match Node admin/report/contact/directory/metrics endpoints. | Rust web has no operator `/admin` UI, no user report dialog flow verified, and no reports history screen. Daily metrics bump parity needs confirmation. |
| Data layer and migrations | **Done** | `cove-db`, `tests/migrate.rs`, `scripts/checks/rust-migrations.mjs`, shared `server/migrations/`. | Schema compatibility is tested with Node; a production-copy migration rehearsal is still required. |
| Backups, restore drills and R2 migration scripts | **Missing in Rust** | Node `scripts/backup.mjs`, `backup-rotate.mjs`, `r2-backup.mjs`, `restore-drill.mjs`; no Rust equivalents found. | A Rust cutover must keep Node scripts available or port them, and prove restore from a Rust-written database/media set. |
| External integrations | **Partial** | Discord import, link preview, SFU, email and billing routes exist in Rust. | Live link-preview fetch, Discord API, Stripe API and Brevo send success are not compared live in Rust checks. Giphy discovery is missing. |

## 3. Web client: React (`cove/src`) vs Rust (`cove-web`)

Rust web is a server-rendered HTML/JavaScript client served by `cove-web` and
`cove-server`; it is not a WebAssembly/Leptos build. Production web still serves
the React app from `cove/src`.

| Area | State | Evidence | What remains / risk |
| --- | --- | --- | --- |
| Auth pages: login, register, verify email, forgot/reset password | **Done** | `cove-web/src/lib.rs`, `render.rs`, `static/app.js`, `scripts/checks/rust-web-chat.mjs`. | Good coverage; Turnstile/login retry edge cases should be checked against React `AuthScreen`/`Reset`. |
| Main app shell: servers, channels, chat, DMs, friends, hangouts | **Done, Partial edges** | `app.js`, `render.rs`; browser check covers server management, channel creation, DMs/friends, hangouts, messages. | Missing React deep-link URL routes (`/g/:guild/:channel`, `/dm/:id`, `/dms`, `/friends`, `/settings/*`) and mobile tab layout. Group DM invite links and DM-invite join flow need confirmation. |
| Message features | **Partial** | Reactions, replies/threads, pins, saved, search with older-history jump, polls, forwarding, link previews, attachments, edit/delete are present and tested. | Missing/baseline gaps: persistent drafts UI and `/api/drafts` use, scheduled-message UI, GIF picker (server route also missing), rich bot embeds/components rendering, poll expiry display, full forum UI (post list/tags/composer) versus React `components/forum.tsx`. |
| Global navigation/search | **Missing** | React has `Ctrl+K` `Palette.tsx` with message search across the app. | Rust app uses channel search/side panels; no command palette, global channel/DM jump, or keyboard shortcut layer found. |
| Server settings | **Done for listed tabs** | `render.rs` has all 15 tabs; browser check covers overview, roles, emoji, stickers, soundboard, onboarding, welcome, webhooks, members, events, AutoMod, bans, audit, invites, danger zone. | React-only rows still missing: templates UI, public directory listing controls, retention setting, channel-level settings/slow mode, category management UI (if not exposed elsewhere). Server API for retention/slow-mode is also missing. |
| Server onboarding and welcome | **Done** | Onboarding gate, screening review, welcome modal, featured channels and dismissal persistence in browser check. | Mobile layout and accessibility beyond Escape focus return not fully checked. |
| User settings: profile, password, theme | **Done** | `render.rs` settings modal; `app.js` `wireSettings`; profile, avatar/banner upload, accent color, password and theme checks in the 80-check browser run. | Profile picture/banner and accent color are covered by the same browser run as the account settings below. |
| User settings: account/security, email, recovery codes, sessions/devices, 2FA, plans/billing, export/delete, accent, background upload/link/dim, voice controls, mic test | **Partial** | `cove-web/src/render.rs`, `static/app.js` Profile/Account/Appearance/Devices/Your data tabs: email change/add/verify/resend/cancel, password repeat/authenticator checks, recovery codes, 2FA setup entry/cancel, session list and sign-out-others, background upload/remove/dim/link, export link and delete account; `/settings/account` opens the account tab. The 80-check browser run covers the settings link, email, recovery codes, 2FA setup cancel, password mismatch, sessions, background and delete. | Remaining: in-app plan/checkout/portal UI, voice controls/mic test screens, 2FA enable/disable UI and QR code (server tests cover the endpoints), and browser coverage of recovery-code sign-in, avatar/banner upload, accent picker and background-by-link. |
| User settings: notifications, sounds, privacy, blocked people, developer, legal/about | **Partial/Missing** | React tabs `Notifications`, `Privacy`, `Developer`, `Legal`; Rust inbox and Your data legal/status links exist, but no desktop-notices toggle, push toggle, sound settings screen, blocked-people management screen, developer bot card, or full legal/about tab. | Needs these settings screens plus push/service-worker support. |
| Notification inbox | **Done** | Mentions, replies, requests, unread tabs, read marking, friend actions and unread badge in browser check. | Notification preferences (server/channel levels, mute timers) have no UI. |
| Operator admin UI | **Missing** | React `components/admin.tsx`, `components/admin/*`, `/admin` route; Node route checks in `ui-followups.mjs`. Rust server has operator APIs, but `cove-web` has no `/admin` route or screen. | Operator cannot use the Rust web app for reports, contact messages, takedowns, suspension or directory moderation. |
| Bot developer dashboard and OAuth authorize UI | **Missing** | React `components/bots/BotsPage.tsx`, `BotAuthorizePage.tsx`, `/oauth/authorize`; Rust has bot APIs in `cove-server` and public `/bots` and `/bots/directory` pages in `public_site.rs`. | Users cannot create bots, rotate tokens, edit listings, install bots or approve OAuth in Rust web. |
| Voice, stage, calls and hangouts | **Partial** | Server voice/stage/SFU, call rings, hangout calls; Rust web has voice panel, stage controls, soundboard, speaking indicators, mesh calls/hangouts, bundled LiveKit client. | Rust web uses SFU only for server voice/stage; React can use SFU for DM/group/hangout calls behind `SFU_DM=1`. Camera/screen share, call quality, camera menu, voice mixer, push-to-talk and live Rust SFU browser tests are missing or unverified. Voice-room socket soundboard playback and mobile voice layout are untested. |
| Realtime reconnect and presence | **Done, Partial verification** | Rust `app.js` socket/reconnect/presence handling; browser check verifies live messages/reactions/events and no console errors. | No soak/offline-reconnect browser test in Rust check; React handles more connection states and PWA recovery. |
| PWA/install/offline and push client | **Missing** | React `public/sw.js`, manifest, install hint, push client and `lib/push.ts`; Rust web serves no service worker/manifest and `app.js` has no push subscription flow. | Offline shell, installed-app behavior and closed-app push cannot match React until ported. |
| Deep links and mobile/phone layout | **Missing/Partial** | Node React supports `/g/...`, `/dm/...`, `/settings/*`, `/friends`, `/dms`, `/admin`, `/bots`, OAuth paths and phone layout tests in `scripts/checks/ui/specs/phone.mjs`. Rust web routes only auth pages, `/app`, invite redirects and assets. | Bookmarks, shared message/DM links and phone navigation fail or fall back. Needs route wiring and responsive checks. |
| Public pages in Rust web | **Done, Partial edges** | `public_site.rs`, `tests/ui.rs` and the 80-check browser run cover guest landing, about, FAQ, plans/pricing, support, donate, contact form, legal pages, download, import, public servers, bot pages and status; signed-in `/` opens the app and `/settings/account` opens the account tab. | Invite landing, directory filters, download cache streaming, SEO/PWA files and deep-link routes are tracked in section 2. |

## 4. Windows desktop: Electron (`cove/desktop`) vs Rust (`cove-desktop`)

Rust desktop is Tauri 2 behind the `gui` feature, version `1.0.20`. The
production Windows release is still Electron (`desktop/package.json`,
`desktop/main.js`, release workflows).

| Area | State | Evidence | What remains / risk |
| --- | --- | --- | --- |
| Local login window, 2FA, forgot/reset, Turnstile embed, cookie session check | **Done** | `cove-desktop/src/lib.rs`, `app.rs`, `ui/login.*`, `ui/index.html`; README records live login; 16 GUI tests described. | Turnstile live edge cases and expired-session transitions should be rechecked on Windows. |
| Startup, splash, main window, single instance, auth handover | **Done, Partial retest** | `app.rs`, `lib.rs`, splash/main UI; earlier live run passed; splash runtime was not rechecked in the latest pass. | Need a fresh Windows smoke run for splash timing and hidden startup. |
| Native call popup | **Done, Partial flags** | `app.rs` call popup window, `ui/call-popup.html`, live Open/Dismiss/call-end test recorded. | Topmost is boolean always-on-top, not Electron's `screen-saver` level; popup movable/fullscreenable flags differ. Re-run Windows call smoke against the final build. |
| Notifications and tray | **Partial** | Tauri notification plugin and tray code; Electron uses `Tray`/notification behavior. README lists click/notice differences. | Notification-click behavior across page reload was removed as incomplete; tray uses native toast, not Electron `displayBalloon`. Notification clicks and tray alert parity were not rechecked after the latest changes. |
| Menus, permissions, screen/mic/camera capture | **Partial** | Tauri menus/permission handler; README records installed-copy mic/camera/monitor capture and WebView2 picker fix. | Electron `autoHideMenuBar`, login menu, spellcheck setter, load-failure logging hook and some window flags are absent. Screen picker behavior differs (WebView2 picker). |
| External links | **Done, unverified in app** | `lib.rs` uses `ShellExecuteW` with URL checks; unit test compiles. | Not tested by opening a link in the running Tauri window. |
| Auto-update | **Done, Partial platform parity** | `app.rs`/`lib.rs` update feed check, download, SHA-512 verify and install staging; README records earlier check/install tests. | Custom downloader lacks electron-updater progress/message-detail dialogs and manual-updater warning differences; no release-feed end-to-end update test for Tauri. |
| Deep links / protocol handler | **Missing** | No Tauri deep-link plugin/config found; Electron does not appear to register one either (needs confirmation for product requirement). | If deep links are required, add protocol registration and test on Windows. |
| Smoke/CI coverage | **Partial** | Tauri GUI tests are described for `cargo test -p cove-desktop --features gui`; `.github/workflows/ci.yml` desktop jobs check only Electron JS parsing and Windows Electron tray/call smoke. | Rust desktop has no CI Windows job for GUI build, installer, call popup or tray smoke. |
| Installer and release/signing | **Partial** | `tauri.conf.json` builds NSIS; README records `Cove_1.0.20_x64-setup.exe` install/run/uninstall. `.github/workflows/desktop-windows.yml` and `desktop-release.yml` build/publish Electron only. | No Tauri signing/publish workflow or production update manifest. Electron remains the shipped app. |

## 5. Data, operations, deployment and cutover

| Area | State | Evidence | What remains / risk |
| --- | --- | --- | --- |
| Shared PostgreSQL schema/migrations | **Done** | `cove-db`, shared `server/migrations/` (13 files), `cove-db/tests/migrate.rs`, `scripts/checks/rust-migrations.mjs`; Node accepts Rust-migrated database in CI. | Must still rehearse on an isolated copy of production data, including row counts and media references. |
| R2 media and pruning | **Done** | `r2.rs`, `media.rs`, `media_prune.rs`, local S3 mock tests, background object deletion. | No live R2 bucket test found; restore/backup path is Node-only. |
| Fly image and config | **Missing for Rust** | Root `fly.toml` and `Dockerfile` build/run Node (`node server/index.mjs`); no Rust Dockerfile or Fly config found. | Cannot deploy Rust to Fly yet. Needs a release image, health checks, env/secrets mapping, multi-process/machine settings and cost review. |
| Staging and isolated database rehearsal | **Missing** | `docs/STAGING.md` describes a separate Fly staging app for voice; no Rust staging config/image exists. | Need a separate Rust app and database, seeded/anonymised copy, feature and browser checks, and cleanup. |
| Cross-region behavior | **Partial** | Rust multi-region bus has tests and a recorded `iad`/`sjc` two-server smoke. | Repeat with the final Rust image and Fly config; verify WebSocket routing, peer peering, voice seats, SFU, push and status under real Fly private networking. |
| Rollback | **Missing rehearsal** | Node code and shared schema remain present; migration compatibility is tested. | No rehearsed switch-back from Rust to Node. Rust writes must be backward-compatible with Node's schema expectations; keep a two-week rollback plan and database backup snapshot. |
| Backups, restores and operator recovery | **Missing in Rust** | Node backup/R2/restore scripts and `scripts/operator-recover.mjs` exist; no Rust equivalents. | Provide a tested operational path before removing Node. |
| Monitoring/logging/rate limits | **Partial** | Middleware rate limits, security headers, JSON body rules, status API and logs exist in Rust; tests in `tests/middleware.rs`, `tests/status.rs`. | Production metrics/log shipping, alerting, public page limiter and load behavior still need validation. |

## 6. Test and check coverage found

| Check | Coverage | Gaps |
| --- | --- | --- |
| Rust CI job (`.github/workflows/ci.yml`) | `cargo fmt --check`, `cargo clippy --all-targets -D warnings`, `cargo test` with PostgreSQL, Node migration acceptance (`check:rust-migrations`), account contract parity (`check:rust-account`), Playwright Rust browser check | No Rust desktop build/install smoke, no Rust Fly deploy/staging, no live Stripe/Brevo/R2/LiveKit/Discord/link-preview checks |
| Rust server tests (`cove/rust/crates/cove-server/tests/`) | Auth, register, settings, account/profile/extras, guilds, invites/members, messages, message extras, polls, DMs, assets, media, media prune, middleware, SFU calls/webhook, bot commands, internal routes, status, UI | Several are DB-backed and may clean up/skip without `DATABASE_URL`; not every route has a dedicated realtime side-effect test |
| Rust realtime tests (`cove-realtime/tests/`) | `ws_paths.rs`, `voice_paths.rs`, `bot_paths.rs` | No long-running peer/network soak test in the repo |
| Rust web browser check (`scripts/checks/rust-web-chat.mjs`) | 80 Playwright checks: written public pages (including `/bots` and `/bots/directory`) and guest navigation, support-to-donate redirect, contact form, signed-in root, account settings link, email change/verify, recovery codes, 2FA setup cancel, password mismatch, device sessions/sign-out-others, background upload/dim/remove, export link and account deletion, server management, invites/new-account flow, chat/reactions/replies/threads/pins/saved/search/polls/forwarding/link previews/inbox, roles, members, bans, audit, all server settings tabs, onboarding/welcome, AutoMod, events, invites, assets, danger zone, icon/banner, and no console errors | Not covered: admin UI, bots/OAuth UI, notification/sound/privacy settings, plan/billing UI, 2FA enable/disable UI, full forum UI, GIF picker, scheduled messages/drafts API UI, mobile layout, DM search, poll expiry, forum/poll restrictions, webhook delivery, voice-room socket soundboard, camera/screen share, live SFU/voice, live Stripe/Brevo/R2 |
| Node app/call/UI CI | Typecheck, build, first-load budget, security/regression/feature checks, closed-app alerts, billing/migrations/R2 backup/restore, real two-browser camera/screen call, 35 UI feature steps, Electron Windows tray/call smoke | These validate Node/React/Electron, not Rust; Rust remains unverified against these suites until ported or run against Rust |
| Desktop Rust | 16 `cargo test -p cove-desktop --features gui` tests and `cargo build` recorded; earlier manual Windows login/installer/call/screen/mic/camera checks | Not in CI; latest UI/key-parity pass has no fresh live GUI run; splash, notification clicks and final installer need retest |

## 7. Top remaining gaps, in priority order

1. **Finish public delivery edges in Rust**: email-invite landing, server-directory filters/pinned ordering, download cache streaming, SEO files (`/robots.txt`, `/sitemap.xml`), PWA service worker/manifest, www redirect, page limiter and deep-link routes.
2. **Finish Rust web user and operator surfaces**: remaining notification/sound/privacy/developer settings, plan/checkout/portal UI, `/admin` operator inbox, `/bots` signed-in developer dashboard and OAuth authorize page, contact/report flows.
3. **Close remaining Rust web feature gaps**: forum post UI, GIF picker, rich message embeds/components, scheduled messages and persistent drafts, notification preferences, push/service worker/PWA, mobile layout, command palette/shortcuts, channel settings/slow-mode/retention/templates/directory UI.
4. **Add missing Rust server routes**: `/api/gifs*`, `/api/channels/:id/slowmode`, `/api/guilds/:id/retention`; then verify remaining realtime/cleanup side effects and poll/forum edge cases.
5. **Finish voice and realtime proof**: Rust browser tests for camera/screen share, DM/hangout SFU or document mesh-only decision, mixed SFU/mesh behavior, LiveKit admin calls against real LiveKit, multi-region SFU, voice soundboard, reconnect/soak/load.
6. **Finish Windows desktop parity**: notification-click design, tray/menu/screen-picker differences, window flags, deep links if required, updater/release workflow, fresh live Windows smoke and CI job.
7. **Build a real cutover rehearsal**: Rust Docker image and Fly staging config, isolated production-like database, backups/restores, two-region checks, full browser/API/voice suite, rollback test, then phased traffic switch while Node remains available.
8. **External integration and operations checks**: live Stripe checkout/portal/webhook/donation/renewal, live Brevo send/failure, link preview SSRF/fetch, Discord import, live R2, monitoring/alerts, rate limits, security and load.

## 8. Effort note

Earlier calendar estimates were rough and not tied to a measured gap list. The
server is mostly ported, but the remaining client, desktop and cutover work is
substantial and still partly unscoped. A reliable completion date needs each
Partial/Missing item above broken into an estimated task; do not promise weeks
or months until that estimate is done.
