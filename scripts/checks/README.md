# Check scripts

Many of these scripts talk to the live site at <https://covevoice.com>. They are not part of the build or the normal test run. The operator recovery, billing, migration, R2 backup and restore checks use a local throwaway database or scratch databases instead.

## `check:billing`, `check:migrations`, `check:r2-backup` - local CI checks

```bash
DATABASE_URL=postgres://postgres:test@127.0.0.1:55433/postgres npm run check:billing
DATABASE_URL=postgres://postgres:test@127.0.0.1:55433/postgres npm run check:migrations
DATABASE_URL=postgres://postgres:test@127.0.0.1:55433/postgres npm run check:r2-backup
```

These run in the CI app job against its local Postgres service.

- `check:billing` runs the Stripe billing unit tests and database webhook tests. The database test needs a disposable local Postgres (or `COVE_BILLING_TEST=1` for another disposable test database) and cleans up its test rows.
- `check:migrations` makes two scratch databases. It checks a fresh database applies every file in `server/migrations/`, a second run applies none, and an old baseline database keeps its rows when upgraded. It needs a local Postgres (or `COVE_MIGRATION_TEST=1`).
- `check:r2-backup` starts a local S3 stub and checks that a backup carries R2 media bytes, refuses to finish when R2 settings are missing, restore uploads back to R2, and restore without R2 writes bytes into Postgres. It needs a local Postgres (or `COVE_R2_BACKUP_TEST=1`).

## `operator-recovery.mjs` - local recovery test

```bash
npm run check:operator-recovery
```

Makes a throwaway database named `cove_operator_recovery`, starts a local
server, and runs the real operator recovery command. It checks a wrong
confirmation, a short password, a new-password sign-in, session deletion,
`--clear-2fa`, and closure of a live socket. It needs `DATABASE_URL` and
removes the database afterwards.

## `rust-web-chat.mjs` — committed Playwright check for the Rust web client

```bash
(cd rust && cargo build -p cove-server)
DATABASE_URL=postgres://postgres:test@127.0.0.1:55433/postgres npm run check:rust-web
```

The script uses the built Rust server (`rust/target/debug/cove-server`) and
builds nothing itself. It starts the server on a free port with its own
throwaway PostgreSQL database, registers API users and opens Chromium. It
checks server create/rename/invite/leave, channel creation, a signed-out
recipient opening the invite link through login to join, a new account keeping
the invite through register and verify-email to the join dialog, hidden
rename, channel-creation and invite controls for members without permission
(plain members keep invite sharing because the server grants `createInvites`;
the invite-hidden case adjusts the browser bootstrap payload), live multi-user
messages and reactions, inline replies, threads with draft preservation, pins,
saved messages, search and older-history jump, polls with live public counts
and private votes, vote removal, message forwarding through the searchable
channel picker with its forwarded-from label, a member viewing the forwarded
copy, a denied forward showing the modal alert, the notification inbox with
mentions, replies, friend-request decline and acceptance, unread channels,
Mark all read, live unread updates, a direct-message row, Escape focus return
and channel and DM jumps, link preview cards from a mocked preview API, null
and Giphy GIF-only preview skips, server settings overview with invalid color
rejection, made roles, member role assignment, base-role switches, live member
joins, bans, kicks and audit log, Escape focus return, hidden staff server
settings tabs/controls for plain members, emoji upload/rename/reorder/delete,
sticker add/delete, soundboard clip add/play/delete with mocked audio playback,
onboarding rules and join questions, welcome screen and featured channel save,
webhook create/rotate/delete, events create/RSVP/edit/delete with a live member
RSVP that keeps the owner's edit draft, AutoMod rule add/pause/resume/delete and
blocking a member message, role edit/show separately/reorder/delete, member
search/nickname/timeout/clear, ban reason, ownership transfer, limited invite
create/revoke and cancel of a seeded email invite, email invite send through a
local Brevo mock with preview and accept, the member onboarding gate with
pending review and live approval, owner danger zone view, new tabs without
staff controls for plain members, a new member leaving through the danger
zone, onboarding screening and review approval/denial, invite rotation, a
disposable server deleted through the danger zone, and no browser errors. It
also checks every written public page for a guest (including the bot pages), the support-to-donate
redirect, contact form validation and signed-in send, signed-in `/` opening the
app, and account settings on a disposable account: email change with debug
code, recovery codes, two-factor setup and cancel, password mismatch, device
sessions and sign-out-others, background upload/dim/remove, export link and
account deletion. Not checked there: webhook delivery, voice-room soundboard
socket playback, notification/sound/privacy settings, billing/plan UI,
admin/bots/OAuth UI, 2FA enable/disable UI and mobile layout. The welcome
screen, featured-channel navigation and dismissal across reload are checked for
a new member. Server icon and banner upload and removal are checked along with
preservation of an unsaved overview draft. CI's `rust` job installs
Playwright Chromium and runs it after building `cove-server`. A local Postgres
URL is used as-is; a remote one needs `COVE_UI_TEST=1`.

## `ui-followups.mjs` — browser checks for the main signed-in flows

```bash
npm run check:ui
```

Runs the ordered browser checks for roles and the Inbox, polls, composers,
message actions, account settings, sign-up/sign-in/two-factor, password reset,
server settings and moderation, server events/banners/stickers/soundboard,
server onboarding/screening, the review queue and bot command picker, stage
channels (with the speaker queue), webhooks/embeds and the welcome screen,
group DMs, scroll refresh,
appearance, phone layout, server folders, public
pages, the operator inbox (`/admin`) and connection/keyboard/menu behavior. It needs Playwright Chromium (`npx
playwright install chromium`).

Without `UI_BASE` (or `CALL_BASE`), the run starts its own throwaway database on
`DATABASE_URL` and a real server on a free port, like `check:features`. A local
Postgres URL is used as-is; a remote one needs `COVE_UI_TEST=1`. Set `UI_BASE`
to test a server that is already running instead.

Every check can run alone with its own command, and the needed setup steps run
first:

```bash
npm run check:ui:composer
npm run check:ui:reset
npm run check:ui:messages
npm run check:ui:auth
npm run check:ui:server-settings
npm run check:ui:server-events
npm run check:ui:server-onboarding
npm run check:ui:server-review
npm run check:ui:server-stage
npm run check:ui:server-extras
npm run check:ui:phone
npm run check:ui:public-pages
npm run check:ui:operator-inbox
npm run check:ui:interactions
npm run check:ui -- --list   # list every step id
npm run check:ui -- <id>     # run one step by id
```

Other shortcuts are in `package.json` (`check:ui:roles`, `poll`, `account`,
`group-settings`, `group-chat`, `scroll`, `appearance`, `folders`). A missing
control logs `skip` with the reason. A thrown error marks that step failed, saves
a screenshot and page log under the system temp folder `cove-ui-failures`, and
the run prints a final summary and exits non-zero.

The self-contained run creates a throwaway operator account for the `/admin`
checks. Those checks cover reports and private notes, deleting a reported
message, contact messages, the public directory, searching and taking down a
server, suspending and restoring an account, the private audit log, the first
week numbers, and refusal for a normal account. When `UI_BASE` points at an
existing server, set `UI_OPERATOR_USERNAME` and `UI_OPERATOR_PASSWORD` to test
its operator inbox; otherwise that step skips with a clear reason.

## `live-check.mjs` — the whole app over HTTP

On the live site, make two fresh throwaway accounts in a browser, copy the
`cove_session` cookie value for each one (DevTools > Application > Cookies),
then run:

```bash
COVE_LIVE_COOKIE_A=<cookie A> COVE_LIVE_COOKIE_B=<cookie B> \
  COVE_LIVE_PASSWORD=<account A password> npm run check:live
```

Use new accounts for each run: the check makes A and B friends, joins B to A's
server, posts messages, and changes A's bio and accent (then restores them).
`COVE_LIVE_PASSWORD` is optional. With it, the script checks two-factor setup,
turn-on and turn-off, then puts the account back. On the live site a browser
is still needed for the Turnstile widget, so the password-login checks are
reported as skipped there.

It checks the bot gate, session sign-in, first paint (the channel page in
`/api/bootstrap`, the deep link and `messages=0`), reads refused before a
member joins, invites, channel chat, friends, direct messages and read markers,
CSRF refusal, two-factor, bio and accent (restored afterwards), and the
security headers.

`COVE_LIVE_BASE` changes the target. Without the cookies the script makes fresh
accounts and checks sign-up and email verification too; use that only on a test
deployment with `COVE_EMAIL_DEBUG=1` and the Turnstile test keys, where the
sign-up code comes back as `debugCode`. Add `COVE_LIVE_TURNSTILE_TOKEN` to check
password login on a test deployment.

## `live-roles.mjs` — servers, roles, invites, kicks

```bash
npm run check:live:roles
```

Creates three accounts, makes a server, invites the other two, and checks the permission matrix: promote, demote, admin limits, kick, ownership transfer, and a bad invite code. It leaves accounts behind.

This script does not work on live while email sign-up is on. Point `COVE_LIVE_BASE` at a test deployment (or local server) that has `COVE_EMAIL_DEBUG=1`, no Brevo key, and the Turnstile test keys (`TURNSTILE_SECRET_KEY=1x0000000000000000000000000000000AA`; site key `1x00000000000000000000AA`):

```bash
COVE_LIVE_BASE=http://127.0.0.1:8787 npm run check:live:roles
```

Do not change the live Turnstile keys for this script; live sign-up needs the real widget.

## `region-watch.mjs` — alert when a region is lost

```bash
npm run check:regions
```

Asks `https://covevoice.com/api/status` three times, five seconds apart, and
exits non-zero if any region is not up. The **Region alert** workflow runs it
every ten minutes and opens one GitHub issue when a region stops answering.
Set `REGION_CHECK_BASE` to check another address.

## `peer-watch.mjs` — alert when a configured peer is stale

```bash
npm run check:peers
```

Asks `https://covevoice.com/api/status` three times, five seconds apart, and
exits non-zero if the peer network is on and fewer configured peers answer
than `COVE_PEERS` lists. A stale machine address leaves every listed region up,
so the region alert does not catch it. The **Peer alert** workflow runs it every
ten minutes, opens one GitHub issue when a peer stops answering, and closes it
when every configured peer answers again. Set `PEER_CHECK_BASE` to check
another address. Both checks use the shared retry loop in `status-watch.mjs`,
and the three alert workflows use the shared `.github/actions/alert-issue`
action to open, comment on and close their issue.

## `peer-guard.mjs` — check `COVE_PEERS` before a deploy

```bash
npm run guard:peers -- --app covevoice
```

Lists the Fly machines for the app, reads `COVE_PEERS` from a started machine
with Fly machine exec, and fails if the list has a stale, missing, duplicate,
invalid or wrong-app peer address. Pass `--port` if the app does not use 8787,
or set `PEER_GUARD_APP` and `PEER_GUARD_PORT`. The staging deploy workflow runs
it before every staging deploy.

## `visual-seed.mjs` — fill an empty install with sample data

```bash
COVE_LIVE_BASE=http://127.0.0.1:8787 node scripts/checks/visual-seed.mjs
```

Makes two accounts (`shot_a`, `shot_b`) with a server, an invited admin, a few messages, a friendship and a direct message. Prints the session cookies. Like `live-roles.mjs`, it needs a test deployment with `COVE_EMAIL_DEBUG=1`, mail off and the Turnstile test keys (set `COVE_LIVE_BASE` for another address). It leaves accounts behind.

## `visual-shots.mjs` — screenshots of the signed-in app

```bash
COVE_LIVE_BASE=http://127.0.0.1:8787 node scripts/checks/visual-shots.mjs <sessionToken> ../docs
```

Needs `playwright-core` and a local Chrome:

```bash
npm install --no-save playwright-core
```

Change the `CHROME` path near the top of the file if Chrome is somewhere else.

## Clean up

The live scripts make real accounts. Remove them in Settings > Account and
plans, or with SQL when you have database access:

```sql
DELETE FROM users WHERE username LIKE 'shot_%' OR username LIKE 'livetest_%' OR username LIKE 'role_%';
```
