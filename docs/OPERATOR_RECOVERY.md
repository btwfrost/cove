# Operator account recovery

Cove has a public recovery flow for normal accounts that saved recovery codes.
The operator account can use it too, but only if it made a set beforehand. When
the codes are lost, a reset needs shell
access to the service and the database connection that the service already has.

## Check the account

On a self-hosted Docker install:

```sh
docker compose exec -T app node scripts/operator-recover.mjs status
```

On the official Fly app:

```sh
flyctl ssh console -a covevoice -C "node scripts/operator-recover.mjs status"
```

For a manual install, run the same command from the Cove folder with
`node --env-file=.env scripts/operator-recover.mjs status`.

The status shows whether an email is set, whether two-factor sign-in is on, and
how many sessions are active. It does not show a password hash or a secret.

## Set a new password

Write the new password to a temporary file on your own computer and restrict
it first. The command reads it from stdin, so it does not appear in the remote
command line or shell history.

For a self-hosted Docker install:

```sh
chmod 600 new-password.txt
docker compose exec -T app node scripts/operator-recover.mjs --set-password --confirm yourname < new-password.txt
```

For a manual install:

```sh
chmod 600 new-password.txt
node --env-file=.env scripts/operator-recover.mjs --set-password --confirm yourname < new-password.txt
```

Replace `yourname` with the value of `OPERATOR_USERNAME` in `.env`. The Fly
commands below use the official app name; replace `covevoice` with your own
app.

```sh
chmod 600 new-password.txt
flyctl ssh console -a covevoice -C "node scripts/operator-recover.mjs --set-password --confirm hunter" < new-password.txt
```

On Windows, put the file in your private user folder. Do not put it in a shared
folder or a cloud-synced folder.

The password must be 12 to 200 characters. The command:

- changes only the account named by `OPERATOR_USERNAME` (default `hunter`);
- deletes every saved session and every pending sign-in challenge;
- closes live sockets for the account on every machine that the bus can reach;
- leaves two-factor sign-in on unless you add `--clear-2fa`;
- refuses a bot account or a missing confirmation name.

Add `--clear-2fa` only if the authenticator and the recovery codes are both
lost:

```sh
flyctl ssh console -a covevoice -C "node scripts/operator-recover.mjs --set-password --confirm hunter --clear-2fa" < new-password.txt
```

Then sign in, change the password again, and turn on two-factor sign-in with a
new authenticator.

Delete the temporary password file after use.

## Test

Run the recovery test against a throwaway database. It starts a local server,
creates `cove_operator_recovery`, and removes it when the test ends.

```sh
DATABASE_URL=... npm run check:operator-recovery
```

The test checks a wrong confirmation, a short password, a real sign-in with the
new password, deletion of saved sessions, `--clear-2fa`, and closure of a live
socket with code 4401.

## Why this is not a web route

A web reset for the operator without a saved code would need another proof of
ownership. The operator account usually has no email, and a public route with a
weaker proof would let an attacker take over the service. Account recovery
codes are that proof when the operator makes them. Shell access is already equal
to full control, so the command adds no new public path for the no-code case.

## Limits

- The command does not restore deleted messages, servers or pictures.
- It does not change the username, email or profile.
- It cannot help a normal user without a recovery code. That user must contact
  the operator from a signed-in device, use a saved account recovery code, or
  make a new account.
