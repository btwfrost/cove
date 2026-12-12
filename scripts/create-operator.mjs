#!/usr/bin/env node
// Creates the operator account on a fresh Cove database.
//
// The password is read from stdin, never from an argument, so it does not
// appear in the shell history or the process list.
//
//   OPERATOR_USERNAME=alice npm run create-operator
//   printf '%s\n' "$PASSWORD" | docker compose exec -T app node scripts/create-operator.mjs
//
// Set OPERATOR_USERNAME to the same value in .env. The first sign-in creates
// the operator's server. Use scripts/operator-recover.mjs to change the
// password later.
const username = String(process.env.OPERATOR_USERNAME || 'hunter').trim().toLowerCase();
let closeDb = async () => {};
const displayName = String(process.env.OPERATOR_DISPLAY_NAME || username).trim();

function usage(message, code = 1) {
  if (message) console.error(`Error: ${message}`);
  console.error(
    [
      'Usage:',
      '  OPERATOR_USERNAME=alice npm run create-operator',
      '  printf \'%s\\n\' "$PASSWORD" | docker compose exec -T app node scripts/create-operator.mjs',
      '',
      'The password is read from stdin. Use 12 to 200 characters.',
      `The account name comes from OPERATOR_USERNAME (now ${username}).`,
    ].join('\n'),
  );
  process.exitCode = code;
}

async function readPasswordFromStdin() {
  if (process.stdin.isTTY) {
    throw new Error('Pipe the password on stdin. Do not type it into the command.');
  }
  let raw = '';
  for await (const chunk of process.stdin) {
    raw += chunk;
    if (raw.length > 4096) throw new Error('The input is too long.');
  }
  if (raw.endsWith('\n')) raw = raw.slice(0, -1);
  if (raw.endsWith('\r')) raw = raw.slice(0, -1);
  if (/[\r\n]/.test(raw)) throw new Error('Send one password on one line.');
  return raw;
}

async function main() {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    usage(undefined, 0);
    return;
  }

  const { closeDb: close, initDb, one } = await import('../server/db.mjs');
  const { createUser } = await import('../server/auth.mjs');
  const { cleanDisplayName, cleanUsername } = await import('../server/names.mjs');
  closeDb = close;

  const checkedUsername = cleanUsername(username);
  if (!checkedUsername.ok) throw new Error(checkedUsername.error);
  const checkedDisplay = cleanDisplayName(displayName);
  if (!checkedDisplay.ok) throw new Error(checkedDisplay.error);

  await initDb();
  const existing = await one(
    'SELECT username FROM users WHERE lower(username) = lower($1) LIMIT 1',
    [checkedUsername.value],
  );
  if (existing) {
    console.log(`The account ${existing.username} already exists. Nothing was changed.`);
    console.log('Use scripts/operator-recover.mjs to set a new password.');
    return;
  }

  const password = await readPasswordFromStdin();
  if (password.length < 12) throw new Error('Use at least 12 characters for the operator password.');
  if (password.length > 200) throw new Error('Use no more than 200 characters.');
  if (/[\u0000-\u001f\u007f]/.test(password)) {
    throw new Error('The password contains a control character.');
  }

  const user = await createUser({
    username: checkedUsername.value,
    displayName: checkedDisplay.value,
    password,
  });
  const origin = String(process.env.SITE_ORIGIN || '').replace(/\/$/, '') || 'http://localhost:8787';
  console.log(`Created operator ${user.username}.`);
  console.log(`Sign in at ${origin} with the password you piped in.`);
  console.log('The first sign-in creates the operator server. Keep OPERATOR_USERNAME set to this name.');
}

main()
  .catch((error) => {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDb().catch(() => {});
  });
