# Rust Fly cutover rehearsal

Status: **two isolated rehearsal runs completed, including browser, backup/restore and Node rollback drills; production cutover not done**.
Production still runs the Node app described by root `fly.toml` and `Dockerfile`
(`node server/index.mjs`). Do not change production DNS, secrets, machines or
database from this plan without a separate change window and operator approval.

## 1. Goal

Prove that the Rust `cove-server` can run the frontend, API, realtime gateway,
workers and multi-region bus on Fly with a production-like isolated database,
and that a switch back to Node is fast and safe.

Success means:

- The Rust image starts on two Fly machines in `iad` and `sjc`, applies the
  shared migrations, and passes health, status, WebSocket and browser checks.
- Production-like data (anonymised copy) shows matching counts, media links,
  logins, messages, DMs, uploads, billing read paths and guild permissions.
- Node and Rust can read the same migrated schema in both directions, so a
  rollback does not need a database restore for schema-only changes.
- A restore from backup and a Node switch-back are both rehearsed and timed.

Non-goals for the rehearsal: real customer traffic, live customer emails,
live Stripe charges, and changing the production Fly app.

## 2. Current deploy facts that matter

- Root `fly.toml` and `Dockerfile` are Node. The Rust rehearsal now uses
  `Dockerfile.rust` and `fly.rust-rehearsal.toml` (app `cove-rust-rehearsal`).
  Do not deploy root `fly.toml` as Rust; keep the Node production config until a
  separate cutover change is approved.
- `cove-server` listens on `HOST` / `COVE_PORT` (or `PORT`) and applies
  migrations at startup. On Fly set `HOST=::`, `COVE_PORT=8787` and the
  internal port to match, as `fly.staging.toml` does for Node.
- The browser UI is served by `cove-web` on the same origin as `/api/*` and
  `/ws`. `/ws` needs sticky sessions or a Fly setup that keeps a socket on one
  machine; test reconnect through the front proxy.
- `docs/STAGING.md` requires a separate app, a new empty database and no
  production secrets. This rehearsal is stricter on data (an anonymised copy)
  but must still use separate Fly secrets and vendor test credentials.
- Node backup, restore and R2 backup scripts are still needed until Rust
  equivalents exist: `scripts/backup.mjs`, `scripts/backup-rotate.mjs`,
  `scripts/r2-backup.mjs`, `scripts/restore-drill.mjs`, and
  `scripts/operator-recover.mjs`.
- Rust does not yet have a download disk cache; `/download/windows|exe`
  redirects to the GitHub release. Keep the Node download path in front or
  confirm the redirect with the release artifacts before cutover.
- SFU, Stripe, Brevo, R2 and link previews need live credentials. Use test
  keys/buckets/rooms in the rehearsal and record what was not live-tested.
- The repository manual workflow `.github/workflows/live-vendor-checks.yml`
  covers shared Brevo/R2/read-only Stripe checks and the Rust server's own
  throwaway-database Brevo send and R2 upload/full/range read/account-deletion
  cleanup via `scripts/checks/rust-vendor-live.mjs`; the latest run
  (51723377415) passed all four jobs, including the 9-check `rust-vendor` job
  and the fixed R2 DELETE `x-amz-content-sha256` signing. This does not replace
  the isolated Fly rehearsal checks or touch production.

## 3. Preconditions and isolated resources

1. Create a separate Fly app `cove-rust-staging` (never the production app) in
   a non-production org, with two machines in `iad` and `sjc`. Keep them awake
   for the rehearsal (`min_machines_running = 2`, no auto-stop).
2. Create a separate Postgres database/cluster for staging. It must not share
   credentials or host identity with production. Record a hash of the database
   identity and check it on every rehearsal run, like `docs/STAGING.md`.
3. Take a fresh production backup and restore it into the staging database.
   Anonymise or replace personal data before any non-operator can use it:
   - replace user emails with `@example.test` addresses and clear mail keys;
   - clear or test-replace Stripe customer IDs, VAPID keys, Turnstile keys;
   - use a separate R2 bucket or keep media read-only for the rehearsal;
   - keep one small set of real-like guilds, channels, messages, DMs, roles,
     uploads, invites, polls, pins, reactions, notifications and moderation
     rows so joins, indexes and queries see realistic shapes;
   - remove sessions/cookies or mark them expired, then create fresh staging
     accounts.
4. Set staging secrets: `DATABASE_URL`, `SITE_ORIGIN=https://cove-rust-staging.fly.dev`,
   `OPERATOR_USERNAME`, a new random `COVE_BUS_SECRET`, `COVE_PEERS` with the
   two staging machine private addresses, `COVE_REGIONS=iad,sjc`, test Stripe
   keys with webhook secret for the staging endpoint, test Brevo/mock mail
   settings, test R2/S3 credentials, test LiveKit/TURN settings and a test
   `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY`. Never copy production session,
   mail, Stripe live or R2 production secrets.
5. Build the Rust release image from the pinned commit, with `cove-server`
   release binary and its static web assets. Record the image digest.
6. Keep a rollback snapshot of the staging database immediately before the
   first Rust start (`pg_dump` or Fly snapshot) and note the restore command.

## 4. Rehearsal steps

### A. Build and local gate

1. Run the same checks as CI on the cutover commit:
   - `cargo fmt --all -- --check`
   - `cargo clippy --all-targets -- -D warnings`
   - `cargo test` with PostgreSQL
   - `npm run check:rust-migrations`
   - `npm run check:rust-account`
   - `node scripts/checks/rust-web-chat.mjs` with local Postgres and built
     `cove-server` (expect the current check count printed by the script).
2. Build the Rust release binary and image. Record sizes and start time.

### B. Isolated database and migration check

1. Before Rust starts, run Node SQL checks on the restored staging copy:
   row counts for users, guilds, members, channels, messages, DMs, uploads,
   sessions, subscriptions and audit rows; and check key foreign keys.
2. Start one Rust machine against the staging copy. Confirm the log says
   `database migrations checked` and the process stays up. Check migrations
   are idempotent by restarting the same machine.
3. Run a Node read check against the same migrated database (the
   `check:rust-migrations` pattern in `scripts/checks/rust-migrations.mjs`)
   and confirm Node still boots and reads core rows. Do not run Node
   maintenance writes yet.
4. Compare counts again. Rust startup must not delete or rewrite unrelated
   rows; media prune and workers must be observed with logging and low-risk
   data.

### C. Single-machine smoke on Fly

1. Deploy the Rust image to one `cove-rust-staging` machine, then check:
   `/api/health`, `/api/status`, `/robots.txt`, `/sitemap.xml`,
   `/manifest.webmanifest`, `/service-worker`, `/icon-512.png`,
   `/download/windows`, `/servers`, `/servers?tag=...`, `/invite/test` and
   `/settings/account?billing=success&session_id=test`.
2. With two fresh staging accounts, run the browser path against the Fly URL:
   login and 2FA, register and verify, settings tabs (profile, account and
   plans, notifications, privacy, devices, your data), save and reload,
   guild/channel/message, DM/friend, invite link, public directory join,
   service worker registration and push subscription with test VAPID keys.
3. Check headers: CSP, HSTS, `X-Content-Type-Options`, cookie flags,
   `Cache-Control` on public pages, signed-in shell and API.
4. Check rate limits on login, public pages, contact, invite and push; confirm
   the Fly proxy does not make every user share one IP bucket. If it does, set
   the existing trusted-forwarded configuration and verify it, or document the
   limitation before cutover.

### D. Two-machine region and realtime check

1. Scale to two staging machines in `iad` and `sjc`; set `COVE_PEERS` to the
   machine private addresses and restart both.
2. Confirm `/api/status` shows both regions and healthy peers, and `/api/status`
   peer/drift fields settle without errors.
3. Open WebSocket sessions on different machines through the public Fly URL:
   send messages, typing, presence, guild updates and DM calls across machines.
   Repeat reconnect after a forced socket close.
4. Repeat the Rust `iad`/`sjc` peer smoke and voice-seat checks recorded in
   `rust/README.md`, then run a two-browser voice join and a real SFU room with
   test LiveKit. Check camera/screen-share fallback and SFU/mesh limits
   honestly; do not claim a mixed SFU/mesh call works until tested.
5. Check push delivery to a real browser subscription, offline ring behavior,
   mail via test provider/mock, Stripe test checkout/portal/webhook if enabled,
   uploads to the test R2 bucket and link-preview fetch restrictions.
6. Run a short load/soak on the staging URL: repeated messages, socket
   reconnects, many channel loads and public page requests. Record latency,
   error rate, memory and any worker duplicate side effects across machines.

### E. Backup, restore and rollback drill

1. Stop load. Take a backup with the Node scripts from the Rust-written
   staging database and R2 test bucket. Restore into a second empty staging
   database and verify row counts, login, message read, upload read and
   directory listing.
2. Record RPO/RTO for the restore and for switching traffic back.
3. Rollback drill on staging only:
   - stop Rust traffic (point staging DNS/proxy to the Node staging deploy);
   - deploy the existing Node image/config against the same migrated database;
   - keep Rust workers stopped so they cannot write during rollback;
   - verify login, messages, uploads, voice and admin paths on Node;
   - restore the pre-Rust snapshot only if Node cannot read the schema. Prefer
     the no-restore path if migrations remain additive and compatible.
4. Document exact commands and Fly app names used, with any difference between
   Node and Rust schema expectations.

### F. Clean up

- Destroy rehearsal machines, staging database and test R2 objects, or reset
  them to empty per `docs/STAGING.md`.
- Rotate any test vendor keys created for the rehearsal.
- Remove temporary cookies and sessions.
- Record results in this document or a linked run log: image digest, commit,
  check counts, timings, failures, and open risks.

## 5. Production cutover outline (only after rehearsal passes)

1. Pick a low-traffic window; announce the window. Take and verify a fresh
   production backup and snapshot. Record the Node release/image to roll back to.
2. Prepare production Rust secrets and the two-region settings, but do not
   start Rust writers on the production database yet.
3. Stop Node machines one region at a time while switching the Fly service to
   the Rust image/config and the same database/media bucket; keep Node code
   and the previous release available for a fast switch-back. Do not run Node
   and Rust workers writing duplicate side effects against production at the
   same time unless a deliberate drain/leader lock is verified.
4. Watch `/api/health`, `/api/status`, login, message send, WebSocket errors,
   push, mail, media, billing webhooks, worker queues and error logs. Use the
   agreed rollback triggers below.
5. Keep Node deployable for at least two weeks; do not delete the old Fly
   release, Node scripts or backups.

## 6. Rollback triggers and steps

Switch back to Node if any of these lasts beyond the agreed short window or
has no immediate fix:

- login, register, verify, reset or session loss fails for a material share of
  users;
- message send/read, DM, upload or invite flows fail or data looks wrong;
- WebSocket connect/reconnect, voice join or peer forwarding fails across
  regions;
- workers duplicate or drop scheduled messages, renewals, reminders or push;
- error rate/latency crosses the agreed threshold, or R2/Stripe/Brevo hooks
  fail;
- a security, privacy or data-integrity issue is found.

Rollback steps:

1. Announce the rollback and freeze deploys.
2. Switch Fly service/DNS back to the previous Node release and config; stop
   Rust machines (scale to zero) so only one writer set runs.
3. Confirm Node can read the shared schema and serve login, messages, media
   and voice. If not, stop writes and restore the pre-cutover snapshot per the
   rehearsed command, then accept the recorded RPO.
4. Reconcile or re-queue in-flight pushes, scheduled messages, Stripe events
   and uploads that may have been handled only on one side. Check row counts
   and recent writes.
5. Keep the incident log, root cause and a new rehearsal requirement before a
   second attempt.

## 7. First rehearsal run (25 December 2026)

Run log for the isolated rehearsal. No production app, database, DNS or secret
was changed.

**Resources**

- Fly app: `cove-rust-rehearsal` (personal org), `fly.rust-rehearsal.toml`,
  image from `Dockerfile.rust` built remotely from commit `f8ea313` plus the
  working-tree changes, labelled `COVE_BUILD=rehearsal-f8ea313`, 34 MB image.
- Machines: `87454ddf33d738` in `iad` and `869796cee73098` in `sjc`, each
  `shared-cpu-1x` with 256 MB and one app process.
- Database: isolated Neon branch `rust-rehearsal`
  (`br-solitary-leaf-bj81bl06`, endpoint `ep-cold-paper-bjskbwh0`) in
  `damp-cloud-14343709` (`cove-staging`), connected with the direct endpoint.
  The branch copied the staging schema; it started with 0 users, 0 servers and
  0 messages. It was not a copy of production data.
- Secrets: fresh random `COVE_BUS_SECRET`, `SITE_ORIGIN=https://cove-rust-rehearsal.fly.dev`,
  `OPERATOR_USERNAME=rehearsal_op_9k4m`, `COVE_EMAIL_DEBUG=1`, and the isolated
  database URL. No production Stripe, Brevo, R2, VAPID, Turnstile or TURN
  secrets were added; push was off and mail used debug codes.

**Results**

- First deploy built and started on Fly. Startup logged
  `database migrations checked applied=0` (schema already current) and
  `cove-server listening on http://:::8787`.
- `/api/health` returned 200. `/api/config` returned the test site origin,
  support address and desktop version.
- Two-region status: `iad:up`, `sjc:up`; peer network
  `{"answered":2,"configured":2,"enabled":true,"failed":0}`.
- `scripts/checks/rust-fly-rehearsal.mjs` (8 checks) passed against
  `https://cove-rust-rehearsal.fly.dev`: health; public pages, `/admin` shell,
  SEO/PWA files and service worker build/network-first asset; status and peers;
  two test accounts register/sign in with debug email codes; operator API allows
  the operator and returns 403 for a normal member; public directory list/tag
  filter/join; message send; WebSocket `/ws` returns `ready`.
- Browser smoke with Playwright against the Fly URL: operator login reached
  `/app` with the app shell visible; `/admin` opened with 6 tabs visible and 0
  page errors.
- Machine restart test: log showed `cove_server: shutting down` on SIGTERM,
  then migration check, listener start and a passing health check.
- Local full browser check after the review fixes: `scripts/checks/rust-web-chat.mjs`
  passed **83 checks** against a throwaway local Postgres database (includes the
  new operator inbox and settings/directory flows).

**Not covered by this run**

- No production data copy, row-count comparison or anonymisation pass (the
  database started empty from staging schema).
- No live push, Stripe checkout/portal/webhook, Brevo send, R2 upload or
  LiveKit/TURN SFU voice test; those keys were intentionally absent.
- No backup/restore drill, no Node rollback against the migrated database, and
  no production traffic switch.
- No full browser feature suite against the Fly URL; only the login/app/admin
  smoke ran there.
- The isolated Fly app and Neon branch were removed after the run to avoid
  ongoing cost. Recreate them with `fly.rust-rehearsal.toml` and the steps
  above.

### Second rehearsal run (25 December 2026)

Run log for the isolated rehearsal with the report, tone/voice and desktop smoke
changes. No production app, database, DNS or secret was changed.

**Resources**

- Fly app: `cove-rust-rehearsal` (personal org), `fly.rust-rehearsal.toml`,
  image built remotely from the working tree with `Dockerfile.rust` and label
  `COVE_BUILD=rehearsal-r2`, 34 MB,
  `registry.fly.io/cove-rust-rehearsal:deployment-01MANHWPMTCKM9NQB1H5VBT78E`.
  Machines `874549db663748` (`iad`) and `891261c63d6178` (`sjc`),
  `shared-cpu-1x`, 256 MB.
- Database: Neon branch `rust-rehearsal-2`
  (`br-wild-lab-bj5z5o2o`, endpoint `ep-wild-mountain-bj9w0iin`) in
  `damp-cloud-14343709` (`cove-staging`), copied from staging `main`. No
  production data was copied. Staging `main` stayed at 0 users, 0 servers and
  13 migration rows.
- Secrets: isolated database URL, `SITE_ORIGIN=https://cove-rust-rehearsal.fly.dev`,
  `OPERATOR_USERNAME=rehearsal_op_3k8q`, `COVE_EMAIL_DEBUG=1`, fresh random
  `COVE_BUS_SECRET` and `COVE_PEERS` for the two machines. No live Stripe,
  Brevo, R2, VAPID, Turnstile, TURN or LiveKit secrets were used.
- Two-region status: `iad:up`, `sjc:up`; peer network
  `{"answered":2,"configured":2,"enabled":true,"failed":0}`.

**Results**

- `scripts/checks/rust-fly-rehearsal.mjs` printed all 8 checks passed against
  the Fly URL (health; public/admin/PWA routes and service worker; two-region
  status and peers; register/login with debug mail; operator access and member
  403; directory join; message send; WebSocket `ready`). Its final test-account
  cleanup did not finish within 90 s and was stopped after the checks printed.
- `scripts/checks/rust-rehearsal-browser.mjs` passed **9 checks on Fly** against
  `https://cove-rust-rehearsal.fly.dev` with owner `own_my2f1xn5954`, member
  `mem_my2f1xn5954` and operator `rehearsal_op_3k8q`: account registration;
  server plus text/voice channel creation; 660/720/880 Hz settings tones with
  master and per-sound switches; microphone test meter and saved voice prefs;
  incoming channel/mention 660/880 Hz tones; voice join with fake mic, Space
  push-to-talk and two-user presence; report dialog plus Privacy report
  history; operator mark handled, save note, delete message and users CSV; no
  browser page errors. Owner and member sessions exchanged live typing and
  message events through the Fly URL across regions.
- The same browser script passed **9 checks locally** against a throwaway
  Postgres database in the same pass. The existing `rust-web-chat.mjs` suite
  passed **83 checks** after the report/UI edits.
- Windows smoke with the final release `rust/target/release/cove-desktop.exe`:
  `COVE_URL=https://cove-rust-rehearsal.fly.dev ... --smoke` exited 0 and loaded
  the real app URL (redirecting to the sign-in page without a session);
  `--smoke-call` showed, checked and closed the always-on-top call popup and
  exited 0. The smoke URL now points at the configured app URL instead of the
  local placeholder. The NSIS installer was not rebuilt in this pass.
- Backup/restore drill (no `pg_dump`/`psql` on this machine, so Neon branches
  were used): after scaling Fly to zero, branch `rust-rehearsal-2-backup`
  (`br-misty-resonance-bjfiw52c`) was created at 03:16:52Z from the final
  rehearsal state, and branch `rust-rehearsal-2-restore`
  (`br-shy-glade-bjsardm2`, endpoint `ep-holy-resonance-bjv402r5`) was created
  from it at 03:16:59Z; the endpoint existed at 03:17:07Z and the first query
  connected in 775 ms. Counts matched the original exactly: 11 users, 15
  guilds, 18 members, 49 channels, 9 messages, 1 report, 27 sessions and 13
  migrations; the handled report note and both rehearsal users were present.
  Approximate restore RTO to a readable database was under 20 s; RPO was the
  zero writes after Fly was scaled to zero (snapshot LSN `0/22F7668`).
- Node rollback read check against the restored branch: local Node
  `server/index.mjs` with `OPERATOR_USERNAME=rehearsal_op_3k8q` served the
  restored branch; `scripts/checks/rust-node-rollback.mjs` passed **5 checks
  in 5084 ms** (health, login and `/api/me`, bootstrap and history including the
  Rust-written message, operator `/api/reports` list and users CSV, WebSocket
  `ready`).
- Node rollback drill on the original rehearsal branch: with Fly at zero,
  `COVE_MIGRATION_TEST=1 DATABASE_URL=... node scripts/checks/rust-migrations.mjs`
  reported `Rust-migrated database matches Node migrations (13 versions,
  checksums equal, 0 new)`. Local Node served the original branch and the same
  rollback check passed **5 checks in 5110 ms**; users, guilds, messages,
  reports and migrations stayed at 11, 15, 9, 1 and 13. The rollback script was
  corrected to use the Node/Rust reports path `/api/reports`.
- Cleanup: Fly app `cove-rust-rehearsal` was destroyed; Neon branches
  `rust-rehearsal-2`, `rust-rehearsal-2-backup` and `rust-rehearsal-2-restore`
  were hard-deleted. Only staging `main` remains, still with 0 users, 0 servers
  and 13 migrations. Production Fly app `covevoice` was not changed.

**Gaps and observations from this run**

- The Neon rehearsal branch is in `eu-west-2` while the Fly machines were in
  `iad`/`sjc`; API calls took roughly 2-6 s and browser checks needed 30-45 s
  waits. This is rehearsal latency, not a production placement.
- No production data copy, anonymisation pass or live vendor test: Stripe,
  Brevo, R2, VAPID/push, Turnstile, TURN and LiveKit SFU were not exercised.
  Voice used the mesh/fake-mic path; the SFU returned 503 when unconfigured and
  the client fell back to mesh.
- The Fly browser check is functional browser coverage, not a full replacement
  for every existing `rust-web-chat.mjs` screen on Fly. Node rollback was
  read-only: it did not run a Node browser UI walk or Node write flows after
  the switch.
- The `rust-fly-rehearsal.mjs` cleanup hang after its 8 passing checks was
  fixed after this run. The script now creates its own test server, deletes
  member-owned servers, the member account and that test server with explicit
  45 s request timeouts, terminates the WebSocket instead of leaving a close
  handshake open, logs each cleanup step and fails clearly if cleanup fails.
  A localhost run passed 8 checks and left only the operator account and its
  personal server. The Fly app was already destroyed, so cleanup was not
  rerun on Fly in this pass.
- The Fly app limits sign-ups to 10 accounts per IP per hour; repeated failed
  runs use that quota, and restarting the machines cleared the in-memory bucket
  during this rehearsal.

### Live vendor checks (25 December 2026)

Checked from local Rust code on this machine. No production Fly app, database
or secret was changed, and no secret values were printed.

- **Cloudflare Turnstile**: live `siteverify` with the configured secret and a
  bad token returned HTTP 200 and `invalid-input-response` (the secret is valid
  and the bad token is rejected). Rust `POST /api/auth/register` with the live
  Turnstile secret but no token returned 400
  `Please finish the bot check and try again.`
- **Cloudflare TURN**: live credential generation returned HTTP 201 with STUN
  and TURN URLs and a credential. A signed-in Rust `GET /api/rtc-config` with
  the same keys returned HTTP 200 with a Cloudflare TURN server entry
  (username and credential present).
- **VAPID push**: Rust `GET /api/push/key` with the local VAPID keys returned
  HTTP 200, `enabled: true` and the 87-character public key.
- **LiveKit SFU**: the real local LiveKit 1.14.1 Docker server started on
  port 7880. `scripts/checks/rust-rehearsal-browser.mjs` passed all 9 checks
  against the Rust server with `SFU_URL`, `SFU_API_KEY` and `SFU_API_SECRET`
  set; LiveKit logs showed RTC sessions and a published media track from the
  Rust web client.
- **GitHub-secret vendor checks (25 December 2026)**: the manual read-only
  workflow `.github/workflows/live-vendor-checks.yml` ran against repository
  secrets without changing production. Brevo: account answered, one active
  sender and two authenticated/verified sender domains, and Brevo accepted one
  test email from `no-reply@covevoice.com`. R2: one temporary 44-byte object
  in `cove-media` was written, read back byte-for-byte and deleted. Stripe:
  the repository `STRIPE_API` key is a test-mode key; the account answered
  HTTP 200 and the enabled Cove webhook endpoint exists with 5 events. These
  checks used the Node/shared helper scripts, not Rust server live sends.
- **Rust SFU (25 December 2026)**: `scripts/checks/rust-sfu-live.mjs` passed
  all 54 live checks against a throwaway PostgreSQL database, the Rust server
  and LiveKit 1.14.1 in Docker with a real webhook URL. It covered server
  voice two-way 440 Hz SFU audio, mesh audio silent while SFU is active,
  `RemoveParticipant` on normal leave, signed webhook seat cleanup after a
  direct LiveKit removal, stage listener receive-only then promote/demote on
  the same connection, DM and hangout SFU calls behind `SFU_DM=1`, active
  channel delete calling `DeleteRoom`, LiveKit Twirp `UpdateParticipant`,
  `RemoveParticipant` and `DeleteRoom` calls, and 503 fallback to mesh audio.
  The run exposed and fixed missing Rust leave cleanup, mesh audio playing
  beside SFU, stage reconnect clearing the seat through the webhook, and a
  stale socket-close cleanup race.
- **Not live-tested here**: real push delivery (headless Chromium denied the
  push subscription with `Registration failed - permission denied`); Rust
  server Brevo send and R2 upload paths (the shared Node helpers passed the
  live checks); live-mode Stripe checkout/portal/webhook delivery (the
  repository key is test mode and no webhook signing secret is available
  locally); hosted or remote-TLS LiveKit and multi-region SFU (only one local
  LiveKit container was used); mixed SFU/mesh calls (transports are not
  bridged); and Rust camera/screen share while SFU is active. These need
  additional test credentials or implementation before they can be called
  live-tested.

## 8. Exit criteria

The rehearsal passes only when all checks above are recorded, the rollback
drill has exact commands and measured times, staging uses a separate database
and secrets, and the remaining unverified vendors/features are listed as known
risks for the operator's go/no-go decision.
