# Staging

Staging is a separate Fly app at `https://cove-staging-voice.fly.dev`. It does not
exist until an operator creates it. Use a new database, new bus secret and new
test accounts. Never copy production database, R2, mail, TURN or session keys.

## One-time setup

1. Create `cove-staging-voice` and attach a **new, empty** Postgres database. Keep
   this database separate from production. Set these Fly secrets on staging:
   `DATABASE_URL`, `SITE_ORIGIN=https://cove-staging-voice.fly.dev`,
   `OPERATOR_USERNAME`, and a new random `COVE_BUS_SECRET` of at least 16
   characters. Set `COVE_PEERS` to the private addresses of the two staging
   machines, for example
   `http://<machine-a>.vm.cove-staging-voice.internal:8787,http://<machine-b>.vm.cove-staging-voice.internal:8787`.
   These must be distinct staging machines, never production addresses.
   The app must listen on `[::]:8787` as in `fly.staging.toml`. Staging has
   machines only in London, and `fly.staging.toml` sets `COVE_REGIONS=lhr`, so
   the status page lists one region and the region check passes. Set
   `COVE_REGIONS` to your own machine places if you use another region.
2. Deploy with `flyctl deploy --config fly.staging.toml --remote-only`. Staging
   keeps two machines awake (`auto_stop_machines = false`,
   `min_machines_running = 2`), so both peers stay healthy and ready for a
   check. Apply the private peer addresses above after the machines exist,
   then verify both machines restarted with the same settings. The staging
   workflow runs `node scripts/checks/peer-guard.mjs --app cove-staging-voice`
   before every deploy, then runs the region check against staging after the
   deploy. Run it by hand after a machine change; it fails when
   `COVE_PEERS` has a stale, missing, duplicate or wrong-app peer address.
3. Create two dedicated **non-operator** accounts with usernames beginning
   `staging_voice_`. Create a dedicated server named `Staging Voice` and a
   voice channel in it. Join both accounts to that server. Do not use these
   accounts in other calls. Obtain their `cove_session` cookies securely. The
   check refuses to run if either account already has a seat in voice.
4. Add these repository secrets in GitHub Actions:
   - `FLY_STAGING_API_TOKEN`: Fly token with access to staging.
   - `STAGING_BUS_SECRET`: the staging `COVE_BUS_SECRET` value.
   - `STAGING_COOKIE_A` and `STAGING_COOKIE_B`: the two test session cookies.
   - `STAGING_VOICE_CHANNEL`: the dedicated voice channel UUID.

The staging workflow is manual. It runs the existing two machines by default.
The optional `deploy` input guards the staging peer list and deploys staging
first. It does not create machines,
accounts, servers or databases. Run it only after confirming the staging app
uses the isolated database and secrets. Rotate expired cookies as needed.

## Run the check

With `flyctl`, Node 22 and the staging secrets set in the environment:

```bash
STAGING_CONFIRM=cove-staging-voice node scripts/checks/staging-voice.mjs
```

For a repeatable setup, use the guarded setup command:

```bash
STAGING_SETUP_CONFIRM=cove-staging-voice npm run check:staging:setup
```

It starts the two staging machines, checks that the staging database is not the
production database, reads the staging bus secret with Fly machine exec, removes stale
`staging_voice_*` accounts and `Staging Voice*` servers, creates two temporary
accounts and a server with a voice channel, runs the live check, then deletes
every server it can see for both accounts and both accounts. It checks that both
accounts are gone and that the staging database has no test users or servers
left. It refuses to run without the confirmation value, if staging has Turnstile
or email sign-up on, if fewer than two staging machines exist, or if it cannot
prove that staging and production use different databases. Set `FLYCTL_PATH` to
use another `flyctl` binary and `STAGING_APP_PORT` if the app listens on another
port.

The database check reads a hash of the database cluster identity and database
ID from the staging app and the production app `covevoice` with Fly machine
exec. It falls back to a hash of the database host, port and name if the cluster
query is not allowed. It never prints the secret or the database URL. Set
`PRODUCTION_DB_IDENTITY_HASH` to the production hash to skip the production Fly
read; the check then compares the staging hash with that pinned value. If the
variable is not set, the operator or token needs Fly access to both apps. Set
`FLY_PRODUCTION_API_TOKEN` to use a separate Fly token for the production
identity check; otherwise the normal `FLY_API_TOKEN` is used. Update
`PRODUCTION_DB_IDENTITY_HASH` if the production database is recreated.

To remove stale staging test data without running the voice check:

```bash
STAGING_CLEAN_CONFIRM=cove-staging-voice npm run check:staging:clean
```

The manual GitHub Actions workflow `Staging setup check` runs the setup command.
Type `cove-staging-voice` in the confirmation input. It uses
`FLY_STAGING_API_TOKEN` for staging and the repository variable
`PRODUCTION_DB_IDENTITY_HASH` for the production database identity check. The
token needs Fly access to the staging app.

The script fixes the Fly app and public host to `cove-staging-voice`. The remote
app port defaults to `8787`; set `STAGING_APP_PORT` if the staging app listens on
another port. Set `FLYCTL_PATH` to use a different `flyctl` binary. It selects two
started machines and opens private tunnels to their individual addresses. It
checks that public and unauthenticated private requests cannot read internal
routes. It then checks voice join, call setup data and leave across machines.
It closes the two test sockets and tunnels at the end. The production CLI does
not create test accounts or server records. Voice membership is temporary in-memory state;
authenticated requests may update the sessions' last-active times. If the app, machines, private network, accounts or secrets are missing,
the check fails rather than using production or silently skipping.

## Local fixture

The production CLI (`scripts/checks/staging-voice.mjs`) fixes the Fly app and
public host above and has no test-mode branches. It reads only the live
credentials above, optional `STAGING_APP_PORT` and `FLYCTL_PATH`.

`npm run check:regressions` runs `scripts/checks/staging-voice-tests.mjs`. It
tests the CLI guards and helpers without Fly or staging credentials, then runs
the core (`scripts/checks/staging-voice-core.mjs`) end to end against local HTTP
and WebSocket fixtures with a fake fly proxy. `staging-voice-fixture.mjs` owns
the HTTP and WebSocket fixture servers. `staging-voice-fake-fly.mjs` owns the
fake Fly CLI. Shared HTTP, redaction and config helpers live in
`staging-voice-shared.mjs`; credential parsing lives in
`staging-voice-credentials.mjs`; Fly helpers live in `staging-voice-fly.mjs`;
database helpers live in `staging-voice-db.mjs` with remote scripts in
`staging-voice-remote-*.mjs`; provisioning lives in
`staging-voice-provision.mjs`; the mock API lives in
`staging-voice-mock-api.mjs`. The test passes its local origin, fly
command and credentials directly to the core, so no test-only environment hooks
exist in the production CLI. The tests also cover failure paths: too few
machines, a wrong bus secret, a tunnel timeout, a public internal route leak, an
early socket close, a socket handshake close, event timeouts, malformed proxy
arguments and a busy local port. `scripts/checks/staging-voice-setup-tests.mjs`
covers setup and cleanup failures: bad config, machine start failure, SSH
failures, unsafe database identity, registration, server, channel, invite and
join failures, stale data cleanup, expired cleanup sessions, server delete
failures, leftover accounts, count failures and database verification.

## Live canary

Create a separate, low-permission live test account and a dedicated voice
channel. Add its session cookie as the repository secret `CANARY_COOKIE` and
its channel UUID as `CANARY_VOICE_CHANNEL`. The scheduled live canary requires
both values and fails if either is missing. It joins and leaves the channel;
it does not create accounts or send messages. Rotate the cookie when it
expires. Local `npm run check:canary` without both values remains signed-out and
read-only. Setting only one value fails so a partial setup cannot be missed.

## Restore checks

CI runs `node scripts/checks/restore-fixture.mjs` on every pull request and
each day. It creates a random local source database with suspension, audit,
ban and timeout records. The restore drill makes a second scratch database,
compares the restored records, creates a temporary operator only in the copy,
signs in, clears a suspension and checks the audit. It removes both databases.
The monthly live backup drill copies the source into a local scratch database;
it never changes the source. If the live source has no suspended account, it
uses a scratch-only target for the action check. The app started on the copy
has no production mail, push, bus, helper or storage credentials.
