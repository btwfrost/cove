# Check scripts

Most of these scripts talk to the live site at <https://covevoice.com>. They are not part of the build or the normal test run. The operator recovery test uses a local throwaway database instead.

## `operator-recovery.mjs` - local recovery test

```bash
npm run check:operator-recovery
```

Makes a throwaway database named `cove_operator_recovery`, starts a local
server, and runs the real operator recovery command. It checks a wrong
confirmation, a short password, a new-password sign-in, session deletion,
`--clear-2fa`, and closure of a live socket. It needs `DATABASE_URL` and
removes the database afterwards.

## `live-check.mjs` — the whole app over HTTP

```bash
npm run check:live
```

Creates two accounts and a third one for the "stranger" case, then checks sign-up, the bot gate, friends, direct messages, two-factor, bio and accent, and the security headers. It needs the Cloudflare Turnstile **test** secret on the server while it runs. It leaves its accounts behind, so delete them afterwards.

## `live-roles.mjs` — servers, roles, invites, kicks

```bash
npm run check:live:roles
```

Creates three accounts, makes a server, invites the other two, and checks the permission matrix: promote, demote, admin limits, kick, ownership transfer, and a bad invite code. It needs the same test secret, and it also leaves accounts behind.

To turn the test secret on and off:

```bash
flyctl secrets set TURNSTILE_SECRET_KEY=1x0000000000000000000000000000000AA
# run the check, then put the real key back
flyctl secrets set TURNSTILE_SECRET_KEY=<real key>
```

## `region-watch.mjs` — alert when a region is lost

```bash
npm run check:regions
```

Asks `https://covevoice.com/api/status` three times, five seconds apart, and
exits non-zero if any region is not up. The **Region alert** workflow runs it
every ten minutes and opens one GitHub issue when a region stops answering.
Set `REGION_CHECK_BASE` to check another address.

## `visual-seed.mjs` — fill an empty install with sample data

```bash
node scripts/checks/visual-seed.mjs
```

Makes two accounts (`shot_a`, `shot_b`) with a server, an invited admin, a few messages, a friendship and a direct message. Prints the session cookies. It needs the test secret too.

## `visual-shots.mjs` — screenshots of the signed-in app

```bash
node scripts/checks/visual-shots.mjs <sessionToken> ../docs
```

Needs `playwright-core` and a local Chrome:

```bash
npm install --no-save playwright-core
```

Change the `CHROME` path near the top of the file if Chrome is somewhere else.

## Clean up

The live scripts make real accounts. Remove them when you are done:

```sql
DELETE FROM users WHERE username LIKE 'shot_%' OR username LIKE 'livetest_%' OR username LIKE 'role_%';
```
