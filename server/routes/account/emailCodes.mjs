import crypto from 'node:crypto';
import { run } from '../../db.mjs';
import { mailConfigured, sendMail, verificationEmail } from '../../mail.mjs';

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
export const emailSignupOn = () => mailConfigured() || process.env.COVE_EMAIL_DEBUG === '1';

// Bind a code to the address it was sent to. Without this, a code for one
// pending address would also verify a later pending address on the same account.
export function emailCodeHash(userId, email, code) {
  const address = String(email ?? '').trim().toLowerCase();
  return crypto.createHash('sha256').update(`${userId}:${address}:${code}`).digest('hex');
}

// A sign-in name can be a username or an email. The result is always one row:
// usernames and emails are unique across accounts.
export const FIND_ACCOUNT = `SELECT * FROM users
    WHERE lower(username) = lower($1)
       OR (email IS NOT NULL AND lower(email) = lower($1))
    LIMIT 1`;

/** Makes a fresh 6-digit code, stores its hash and mails the code. */
export async function sendEmailCode(user, email, now) {
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  await run(
    `INSERT INTO email_codes (user_id, code_hash, expires_at, attempts, sent_at, extra_hashes)
       VALUES ($1, $2, $3, 0, $4, '{}')
       ON CONFLICT (user_id) DO UPDATE SET
         extra_hashes = (ARRAY[email_codes.code_hash] || email_codes.extra_hashes)[1:4],
         code_hash = excluded.code_hash,
         expires_at = excluded.expires_at,
         attempts = 0,
         sent_at = excluded.sent_at`,
    [user.id, emailCodeHash(user.id, email, code), now() + 10 * 60_000, now()],
  );
  if (process.env.COVE_EMAIL_DEBUG === '1' && !mailConfigured()) {
    console.log(`[mail] debug code for ${email}: ${code}`);
    return { ok: true, code };
  }
  const body = verificationEmail(code);
  const sent = await sendMail({ to: email, subject: 'Your Cove code', ...body });
  return { ok: sent.ok, code, error: sent.error };
}
