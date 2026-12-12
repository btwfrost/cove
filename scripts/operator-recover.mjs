#!/usr/bin/env node
// Recovery for the one operator account when it has no working email.
//
// This is not a web route. It needs a shell on a Cove machine, the database
// connection already in the environment, and the exact account name. The new
// password comes from stdin so it does not appear in the command line, the
// shell history or the process list.
//
//   node scripts/operator-recover.mjs status
//   node scripts/operator-recover.mjs --set-password --confirm hunter < secret.txt
//
// Add --clear-2fa only when the operator also lost the authenticator. It leaves
// every other account alone and is refused for any username except the one in
// OPERATOR_USERNAME.
import { parseArgs } from 'node:util';
import { closeDb, one } from '../server/db.mjs';
import { changePasswordAndRevoke, verifyPassword } from '../server/auth.mjs';
import { BUS_ON, postEveryPeer } from '../server/bus.mjs';
import { mailConfigured, passwordChangedEmail, sendMail } from '../server/mail.mjs';

const operatorName = String(process.env.OPERATOR_USERNAME || 'hunter').trim().toLowerCase();

function usage(message) {
  if (message) console.error(`Error: ${message}`);
  console.error(
    [
      'Usage:',
      '  node scripts/operator-recover.mjs status',
      '  node scripts/operator-recover.mjs --set-password --confirm <name> [--clear-2fa]',
      '',
      'The new password is read from stdin, never from an argument.',
      `Only the operator account (${operatorName}) can be changed.`,
    ].join('\n'),
  );
  process.exitCode = 1;
}

function parseCli() {
  let parsed;
  try {
    parsed = parseArgs({
      args: process.argv.slice(2),
      options: {
        status: { type: 'boolean' },
        'set-password': { type: 'boolean' },
        'clear-2fa': { type: 'boolean' },
        confirm: { type: 'string' },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (error) {
    usage(error instanceof Error ? error.message : String(error));
    return null;
  }

  const { values, positionals } = parsed;
  if (positionals.length > 1 || (positionals[0] && positionals[0] !== 'status')) {
    usage(`unexpected argument ${positionals[0]}`);
    return null;
  }
  const wantsStatus = Boolean(values.status) || positionals[0] === 'status';
  if (wantsStatus && values['set-password']) {
    usage('pick status or --set-password, not both');
    return null;
  }
  if (values['clear-2fa'] && !values['set-password']) {
    usage('--clear-2fa only works with --set-password');
    return null;
  }
  if (values.confirm !== undefined && !values['set-password']) {
    usage('--confirm only works with --set-password');
    return null;
  }
  if (values['set-password'] && values.confirm !== operatorName) {
    usage(`add --confirm ${operatorName} to change this account`);
    return null;
  }
  return values;
}

async function readPasswordFromStdin() {
  if (process.stdin.isTTY) {
    throw new Error('Pipe the new password on stdin. Do not type it into the command.');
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

async function findOperator() {
  return one(
    `SELECT id, username, display_name, email, email_verified, totp_enabled,
            is_bot, password_hash,
            (SELECT count(*)::int FROM sessions s WHERE s.user_id = users.id) AS active_sessions
       FROM users
      WHERE lower(username) = $1
      LIMIT 1`,
    [operatorName],
  );
}

function printStatus(row) {
  if (!row) {
    console.log(`No account is named ${operatorName}. Nothing was changed.`);
    return;
  }
  console.log(
    [
      `Account: ${row.username}`,
      `Display name: ${row.display_name}`,
      `Email: ${row.email ? (row.email_verified ? 'set and verified' : 'set but not verified') : 'none'}`,
      `Two-factor sign-in: ${row.totp_enabled ? 'on' : 'off'}`,
      `Active sessions: ${Number(row.active_sessions ?? 0)}`,
      `Bot account: ${row.is_bot ? 'yes' : 'no'}`,
    ].join('\n'),
  );
}

async function closeLiveSockets(userId) {
  if (!BUS_ON) {
    console.log('Live sockets: the machine bus is off, so open sockets close when the client reloads.');
    return;
  }
  const report = await postEveryPeer('/internal/revoke-user', { userId });
  const good = report.results.filter((entry) => entry.ok);
  const bad = report.results.filter((entry) => !entry.ok);
  const closed = good.reduce((sum, entry) => sum + entry.closed, 0);
  console.log(`Live sockets closed: ${closed} on ${good.length}/${report.results.length} machines.`);
  for (const entry of bad) {
    console.error(`A machine did not close its sockets: ${entry.error}`);
  }
  if (bad.length) process.exitCode = 1;
}

async function main() {
  const values = parseCli();
  if (!values) return;

  const row = await findOperator();
  if (!values['set-password']) {
    printStatus(row);
    return;
  }

  if (!row) throw new Error(`No account is named ${operatorName}. Nothing was changed.`);
  if (row.is_bot) throw new Error('That account is a bot. Nothing was changed.');

  const password = await readPasswordFromStdin();
  if (password.length < 12) throw new Error('Use at least 12 characters for the operator password.');
  if (password.length > 200) throw new Error('Use no more than 200 characters.');
  if (/[\u0000-\u001f\u007f]/.test(password)) throw new Error('The password contains a control character.');
  if (verifyPassword(password, row.password_hash)) {
    throw new Error('That is the current password. Pick a different one.');
  }

  await changePasswordAndRevoke(row.id, password, {
    clearTwoFactor: Boolean(values['clear-2fa']),
    // The old recovery set must die with the old password.
    clearRecoveryCodes: true,
  });
  const changedAt = new Date().toISOString();
  await closeLiveSockets(row.id);

  // The hash is live before mail. A failed notice must not undo the change.
  try {
    if (row.email && row.email_verified && mailConfigured()) {
      const notice = passwordChangedEmail();
      const sent = await sendMail({
        to: row.email,
        subject: 'Your Cove password changed',
        ...notice,
      });
      if (!sent.ok) console.error(`[mail] password change notice was not sent: ${sent.error}`);
    }
  } catch (error) {
    console.error(`[mail] password change notice failed: ${error instanceof Error ? error.message : error}`);
  }

  console.log(`Password changed for ${row.username} at ${changedAt}.`);
  console.log(`Deleted ${Number(row.active_sessions ?? 0)} saved session(s).`);
  console.log(
    values['clear-2fa']
      ? 'Two-factor sign-in and recovery codes were cleared.'
      : 'Two-factor sign-in was left as it was.',
  );
  if (!values['clear-2fa'] && row.totp_enabled) {
    console.log('Two-factor is still on. You must enter your authenticator code after the new password.');
  }
}

main()
  .catch((error) => {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDb().catch(() => {});
  });
