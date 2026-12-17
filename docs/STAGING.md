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
   The app must listen on `[::]:8787` as in `fly.staging.toml`.
2. Deploy with `flyctl deploy --config fly.staging.toml --remote-only`. Start
   two staging machines and leave them running during the check. Apply the
   private peer addresses above after the machines exist, then verify both
   machines restarted with the same settings. Staging auto-stop must not stop
   either machine while this check runs.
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
The optional `deploy` input deploys staging first. It does not create machines,
accounts, servers or databases. Run it only after confirming the staging app
uses the isolated database and secrets. Rotate expired cookies as needed.

## Run the check

With `flyctl`, Node 22 and the staging secrets set in the environment:

```bash
STAGING_CONFIRM=cove-staging-voice node scripts/checks/staging-voice.mjs
```

The script fixes the Fly app and public host to `cove-staging-voice`. The remote
app port defaults to `8787`; set `STAGING_APP_PORT` if the staging app listens on
another port. Set `FLYCTL_PATH` to use a different `flyctl` binary. It selects two
started machines and opens private tunnels to their individual addresses. It
checks that public and unauthenticated private requests cannot read internal
routes. It then checks voice join, call setup data and leave across machines.
It closes the two test sockets and tunnels at the end. It does not create test
accounts or server records. Voice membership is temporary in-memory state;
authenticated requests may update the sessions' last-active times. If the app, machines, private network, accounts or secrets are missing,
the check fails rather than using production or silently skipping.

## Local fixture and dry run

`npm run check:regressions` runs the staging voice script without Fly or staging
credentials in two ways. `STAGING_DRY_RUN=1` checks the arguments and prints a
JSON plan with the app, remote port and proxy arguments, then exits before Fly.
The end-to-end local fixture sets the test-only hooks `STAGING_TEST_MODE=1`,
`STAGING_TEST_PUBLIC_URL=http://127.0.0.1:<port>` (loopback only),
`FLYCTL_PATH=<node>` and `FLYCTL_NODE_SCRIPT=<fake fly>` to run the full tunnel,
HTTP and WebSocket flow against local servers. Outside test mode the script uses
only the fixed Fly app and public host above, and the live staging secrets.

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
