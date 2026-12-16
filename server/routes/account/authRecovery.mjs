import crypto from 'node:crypto';
import { one, run } from '../../db.mjs';
import {
  DUMMY_HASH,
  InvalidRecoveryCodeError,
  changePasswordAndRevoke,
  verifyPassword,
} from '../../auth.mjs';
import { postEveryPeer } from '../../bus.mjs';
import { closeUserSockets } from '../../hub.mjs';
import { mailConfigured, passwordChangedEmail, passwordResetEmail, sendMail } from '../../mail.mjs';
import { hashRecovery } from '../../totp.mjs';
import { FIND_ACCOUNT, emailCodeHash } from './emailCodes.mjs';

/** Forgot-password, reset-password and recovery-code sign-in. */
export function registerAuthRecoveryRoutes(router, deps) {
  const { fail, rateLimit, now } = deps;

  // Forgot password. The answer is always the same, so this cannot be used to
  // learn which usernames or emails have an account.
  router.post('/auth/forgot-password', async (req, res) => {
    const ip = req.clientIp ?? 'unknown';
    if (!rateLimit(`forgot:${ip}`, 10, 15 * 60_000)) {
      return fail(res, 429, 'Too many tries. Wait a few minutes.');
    }
    const identifier = String(req.body?.identifier ?? '').trim().slice(0, 254);
    let debugCode = null;
    if (identifier) {
      const row = await one(FIND_ACCOUNT, [identifier]);
      // Only a verified email can receive a reset code. An unverified address
      // may belong to someone else.
      if (row?.email && row.email_verified && rateLimit(`forgot-user:${row.id}`, 3, 10 * 60_000)) {
        const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
        if (process.env.COVE_EMAIL_DEBUG === '1' && !mailConfigured()) debugCode = code;
        const sentAt = now();
        const codeHash = emailCodeHash(row.id, row.email, code);
        await run('DELETE FROM password_resets WHERE expires_at < $1', [sentAt]);
        await run(
          `INSERT INTO password_resets (user_id, code_hash, expires_at, attempts, sent_at)
           VALUES ($1, $2, $3, 0, $4)
           ON CONFLICT (user_id) DO UPDATE
           SET code_hash = EXCLUDED.code_hash,
               expires_at = EXCLUDED.expires_at,
               attempts = 0,
               sent_at = EXCLUDED.sent_at`,
          [row.id, codeHash, sentAt + 15 * 60_000, sentAt],
        );
        const body = passwordResetEmail(code);
        const sent = await sendMail({
          to: row.email,
          subject: 'Reset your Cove password',
          ...body,
        });
        if (!sent.ok) console.error('[mail] password reset was not sent:', sent.error);
      }
    }
    res.json({
      ok: true,
      message: 'If that account has a verified email, a reset code is on its way.',
      ...(debugCode ? { debugCode } : {}),
    });
  });

  // The code proves control of the email. A successful reset signs out every
  // old session, so a stolen password cannot stay signed in.
  router.post('/auth/reset-password', async (req, res) => {
    const ip = req.clientIp ?? 'unknown';
    if (!rateLimit(`reset:${ip}`, 15, 15 * 60_000)) {
      return fail(res, 429, 'Too many tries. Wait a few minutes.');
    }
    const identifier = String(req.body?.identifier ?? '').trim().slice(0, 254);
    const code = String(req.body?.code ?? '').replace(/\s+/g, '');
    const password = String(req.body?.password ?? '');
    if (!/^\d{6}$/.test(code)) return fail(res, 400, 'Type the 6-digit code.');
    if (password.length < 8) return fail(res, 400, 'Password must be at least 8 characters.');
    if (password.length > 200) return fail(res, 400, 'Password is too long.');

    const row = await one(FIND_ACCOUNT, [identifier]);
    const saved = row
      ? await one('SELECT * FROM password_resets WHERE user_id = $1', [row.id])
      : null;
    if (!row || !saved || saved.expires_at < now()) {
      return fail(res, 400, 'That code did not work or it expired.');
    }
    if (saved.attempts >= 6) {
      return fail(res, 429, 'Too many wrong codes. Ask for a new one.');
    }

    const given = Buffer.from(emailCodeHash(row.id, row.email, code));
    const want = Buffer.from(String(saved.code_hash));
    const good = given.length === want.length && crypto.timingSafeEqual(given, want);
    if (!good) {
      await run('UPDATE password_resets SET attempts = attempts + 1 WHERE user_id = $1', [row.id]);
      return fail(res, 400, 'That code did not work.');
    }

    // An email reset must also kill every saved account recovery code. A code
    // that was exposed is useless after the password is reset by email.
    await changePasswordAndRevoke(row.id, password, { clearRecoveryCodes: true });
    // A deleted session must not keep an already-open socket alive. Tell the
    // other machines too; each one closes only its own connections.
    closeUserSockets(row.id, 'password changed');
    void postEveryPeer('/internal/revoke-user', { userId: row.id }).catch(() => undefined);
    res.json({ ok: true, message: 'Your password is changed. Sign in with the new one.' });
    // The password is already changed. Tell the account owner in the
    // background, so a slow mail service cannot hold up the reply.
    if (row.email) {
      const notice = passwordChangedEmail();
      void sendMail({
        to: row.email,
        subject: 'Your Cove password changed',
        ...notice,
      }).then((sent) => {
        if (!sent.ok) console.error('[mail] password change notice was not sent:', sent.error);
      });
    }
  });

  // A recovery code is the fallback for an account with no verified email.
  // The answer never says which half was wrong, and the code is single-use.
  router.post('/auth/recovery', async (req, res) => {
    const ip = req.clientIp ?? 'unknown';
    if (!rateLimit(`account-recovery:${ip}`, 10, 15 * 60_000)) {
      return fail(res, 429, 'Too many tries. Wait a few minutes.');
    }
    const identifier = String(req.body?.identifier ?? '').trim().slice(0, 254);
    const code = String(req.body?.code ?? '').trim().slice(0, 64);
    const password = String(req.body?.password ?? '');
    if (password.length < 8) return fail(res, 400, 'Password must be at least 8 characters.');
    if (password.length > 200) return fail(res, 400, 'Password is too long.');

    const row = await one(FIND_ACCOUNT, [identifier]);
    if (!row) {
      // Spend the same password-hash time as a real account, so the reply does
      // not reveal whether the account exists.
      verifyPassword(password, DUMMY_HASH);
      return fail(res, 400, 'That username or recovery code did not work.');
    }

    // This is a full recovery: the used code, all saved sessions and every
    // other unused code go. Two-factor stays on, so the account keeps it.
    try {
      await changePasswordAndRevoke(row.id, password, {
        clearRecoveryCodes: true,
        consumeRecoveryCodeHash: hashRecovery(code),
      });
    } catch (error) {
      if (error instanceof InvalidRecoveryCodeError) {
        return fail(res, 400, 'That username or recovery code did not work.');
      }
      console.error('[account] recovery reset failed:', error);
      return fail(res, 500, 'Could not change the password. Try again.');
    }
    closeUserSockets(row.id, 'password recovered');
    void postEveryPeer('/internal/revoke-user', { userId: row.id }).catch(() => undefined);
    res.json({
      ok: true,
      message: 'Your password is changed. Sign in with the new one.',
      twoFactorRequired: Boolean(row.totp_enabled),
    });
    if (row.email && row.email_verified) {
      const notice = passwordChangedEmail();
      void sendMail({ to: row.email, subject: 'Your Cove password changed', ...notice }).then(
        (sent) => {
          if (!sent.ok) console.error('[mail] password change notice was not sent:', sent.error);
        },
      );
    }
  });
}
