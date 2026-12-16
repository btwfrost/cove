import crypto from 'node:crypto';
import { one, run, tx } from '../../db.mjs';
import {
  changePasswordAndRevoke,
  readToken,
  userByToken,
  verifyPassword,
} from '../../auth.mjs';
import { postEveryPeer } from '../../bus.mjs';
import { closeUserSockets } from '../../hub.mjs';
import { emailChangedEmail, mailConfigured, passwordChangedEmail, sendMail } from '../../mail.mjs';
import { publicUser } from '../../public.mjs';
import { hashRecovery, recoveryCodes } from '../../totp.mjs';
import { EMAIL_RE, emailCodeHash, sendEmailCode } from './emailCodes.mjs';

/** Current account details, email change, password change and recovery codes. */
export function registerProfileRoutes(router, deps) {
  const { requireAuth, fail, rateLimit, now, acceptSecondFactor } = deps;

  router.get('/me', async (req, res) => {
    const user = await userByToken(readToken(req));
    if (!user) return fail(res, 401, 'You are signed out.');
    const row = await one(
      'SELECT email, email_verified, pending_email FROM users WHERE id = $1',
      [user.id],
    );
    res.json({
      user: {
        ...user,
        email: row?.email ?? null,
        emailVerified: Boolean(row?.email_verified),
        pendingEmail: row?.pending_email ?? null,
      },
    });
  });

  // Hide the Get started checklist for this account, on every device. The
  // browser also keeps a local flag, so the click is instant and survives an
  // offline moment.
  router.post('/me/onboarding/dismiss', requireAuth, async (req, res) => {
    await run('UPDATE users SET onboarding_dismissed_at = $1 WHERE id = $2', [
      now(),
      req.user.id,
    ]);
    res.json({ ok: true });
  });

  /** A new address needs the current password, then a code sent to it. */
  router.post('/me/email', requireAuth, async (req, res) => {
    if (!rateLimit(`email-change:${req.user.id}`, 5, 15 * 60_000)) {
      return fail(res, 429, 'Too many email changes. Wait a few minutes.');
    }
    const row = await one('SELECT * FROM users WHERE id = $1', [req.user.id]);
    if (!row) return fail(res, 401, 'You are signed out.');
    if (!verifyPassword(String(req.body?.password ?? '').slice(0, 200), row.password_hash)) {
      return fail(res, 401, 'Wrong password.');
    }

    const email = String(req.body?.email ?? '').trim().toLowerCase();
    if (!EMAIL_RE.test(email) || email.length > 254) {
      return fail(res, 400, 'Enter a real email address.');
    }
    if (row.email && row.email_verified && email === String(row.email).toLowerCase()) {
      return fail(res, 400, 'That is already your email.');
    }
    const taken = await one('SELECT 1 AS taken FROM users WHERE lower(email) = $1 AND id <> $2', [
      email,
      row.id,
    ]);
    if (taken) return fail(res, 409, 'That email is already used.');

    // A stolen signed-in session must not move the recovery address on its own.
    if (row.totp_enabled) {
      const code = String(req.body?.code ?? '');
      if (!code) return fail(res, 400, 'Type your authenticator code.');
      if (!(await acceptSecondFactor(row, code))) {
        return fail(res, 401, 'That authenticator code is wrong.');
      }
    }

    await run('UPDATE users SET pending_email = $1 WHERE id = $2', [email, row.id]);
    const sent = await sendEmailCode(row, email, now);
    if (!sent.ok) {
      await run('UPDATE users SET pending_email = NULL WHERE id = $1', [row.id]);
      return fail(res, 502, 'We could not send the email. Try again in a minute.');
    }
    res.json({
      ok: true,
      pendingEmail: email,
      ...(process.env.COVE_EMAIL_DEBUG === '1' && !mailConfigured() ? { debugCode: sent.code } : {}),
    });
  });

  router.post('/me/email/resend', requireAuth, async (req, res) => {
    const row = await one('SELECT * FROM users WHERE id = $1', [req.user.id]);
    if (!row?.pending_email) return fail(res, 400, 'Start with a new address first.');
    if (!rateLimit(`email-resend:${row.id}`, 3, 10 * 60_000)) {
      return fail(res, 429, 'Wait a few minutes before asking for another code.');
    }
    const sent = await sendEmailCode(row, row.pending_email, now);
    if (!sent.ok) return fail(res, 502, 'We could not send the email. Try again in a minute.');
    res.json({
      ok: true,
      pendingEmail: row.pending_email,
      ...(process.env.COVE_EMAIL_DEBUG === '1' && !mailConfigured() ? { debugCode: sent.code } : {}),
    });
  });

  router.delete('/me/email', requireAuth, async (req, res) => {
    await run('UPDATE users SET pending_email = NULL WHERE id = $1', [req.user.id]);
    await run('DELETE FROM email_codes WHERE user_id = $1', [req.user.id]);
    res.json({ ok: true });
  });

  router.post('/me/email/verify', requireAuth, async (req, res) => {
    if (!rateLimit(`email-verify:${req.user.id}`, 20, 10 * 60_000)) {
      return fail(res, 429, 'Too many tries. Wait a few minutes.');
    }
    const code = String(req.body?.code ?? '').replace(/\s+/g, '');
    if (!/^\d{6}$/.test(code)) return fail(res, 400, 'Type the 6-digit code.');

    const row = await one('SELECT * FROM users WHERE id = $1', [req.user.id]);
    if (!row?.pending_email) return fail(res, 400, 'Start with a new address first.');
    const saved = await one('SELECT * FROM email_codes WHERE user_id = $1', [row.id]);
    if (!saved || saved.expires_at < now()) return fail(res, 400, 'That code expired. Send a new one.');
    if (saved.attempts >= 6) return fail(res, 429, 'Too many wrong codes. Send a new one.');

    const given = Buffer.from(emailCodeHash(row.id, row.pending_email, code));
    const good = [saved.code_hash, ...(saved.extra_hashes ?? [])].some((savedHash) => {
      const want = Buffer.from(String(savedHash));
      return given.length === want.length && crypto.timingSafeEqual(given, want);
    });
    if (!good) {
      await run('UPDATE email_codes SET attempts = attempts + 1 WHERE user_id = $1', [row.id]);
      return fail(res, 400, 'That code did not work.');
    }

    const email = String(row.pending_email).toLowerCase();
    const taken = await one('SELECT 1 AS taken FROM users WHERE lower(email) = $1 AND id <> $2', [
      email,
      row.id,
    ]);
    if (taken) {
      await run('UPDATE users SET pending_email = NULL WHERE id = $1', [row.id]);
      return fail(res, 409, 'That email was just used by another account.');
    }

    await tx(async (client) => {
      await client.query(
        'UPDATE users SET email = $1, email_verified = TRUE, pending_email = NULL WHERE id = $2',
        [email, row.id],
      );
      await client.query('DELETE FROM email_codes WHERE user_id = $1', [row.id]);
      await client.query('DELETE FROM password_resets WHERE user_id = $1', [row.id]);
    });

    const oldEmail = row.email && row.email_verified ? row.email : null;
    if (oldEmail) {
      const notice = emailChangedEmail(oldEmail, email);
      void sendMail({ to: oldEmail, subject: 'Your Cove email changed', ...notice }).then((sent) => {
        if (!sent.ok) console.error('[mail] email change notice was not sent:', sent.error);
      });
    }
    res.json({
      user: {
        ...publicUser(row),
        email,
        emailVerified: true,
        pendingEmail: null,
      },
    });
  });

  /** A signed-in password change keeps this device, and signs out the rest. */
  router.post('/me/password', requireAuth, async (req, res) => {
    if (!rateLimit(`password-change:${req.user.id}`, 8, 15 * 60_000)) {
      return fail(res, 429, 'Too many tries. Wait a few minutes.');
    }
    const row = await one('SELECT * FROM users WHERE id = $1', [req.user.id]);
    if (!row) return fail(res, 401, 'You are signed out.');
    const current = String(req.body?.currentPassword ?? '');
    const next = String(req.body?.newPassword ?? '');
    if (!verifyPassword(current.slice(0, 200), row.password_hash)) {
      return fail(res, 401, 'Wrong current password.');
    }
    if (next.length < 8) return fail(res, 400, 'The new password must be at least 8 characters.');
    if (next.length > 200) return fail(res, 400, 'The new password is too long.');
    if (verifyPassword(next, row.password_hash)) {
      return fail(res, 400, 'Pick a password you have not used here.');
    }
    if (row.totp_enabled) {
      const code = String(req.body?.code ?? '');
      if (!code) return fail(res, 400, 'Type your authenticator code.');
      if (!(await acceptSecondFactor(row, code))) {
        return fail(res, 401, 'That authenticator code is wrong.');
      }
    }

    await changePasswordAndRevoke(row.id, next, { keepSessionToken: req.sessionToken });
    // The other devices lose their session row and their open socket. This
    // device keeps both, because this is the person who made the change.
    closeUserSockets(row.id, 'password changed', { keepToken: req.sessionToken });
    void postEveryPeer('/internal/revoke-user', {
      userId: row.id,
      keepToken: req.sessionToken,
    }).catch(() => undefined);

    if (row.email && row.email_verified) {
      const notice = passwordChangedEmail();
      void sendMail({ to: row.email, subject: 'Your Cove password changed', ...notice }).then(
        (sent) => {
          if (!sent.ok) console.error('[mail] password change notice was not sent:', sent.error);
        },
      );
    }
    res.json({ ok: true });
  });

  // The settings page shows how many unused codes are saved, never the codes.
  router.get('/me/recovery-codes', requireAuth, async (req, res) => {
    const status = await one(
      `SELECT COUNT(*)::int AS count, MAX(created_at) AS created_at
         FROM account_recovery_codes WHERE user_id = $1`,
      [req.user.id],
    );
    res.json({ count: Number(status?.count ?? 0), createdAt: status?.created_at ?? null });
  });

  // Codes are shown once. Replacing a set needs the current password, and the
  // authenticator too when two-factor is on.
  router.post('/me/recovery-codes', requireAuth, async (req, res) => {
    if (!rateLimit(`recovery-codes:${req.user.id}`, 5, 15 * 60_000)) {
      return fail(res, 429, 'Too many tries. Wait a few minutes.');
    }
    const row = await one('SELECT * FROM users WHERE id = $1', [req.user.id]);
    if (!row) return fail(res, 401, 'You are signed out.');
    if (!verifyPassword(String(req.body?.password ?? '').slice(0, 200), row.password_hash)) {
      return fail(res, 401, 'Wrong password.');
    }
    if (row.totp_enabled) {
      const code = String(req.body?.code ?? '');
      if (!code) return fail(res, 400, 'Type your authenticator code.');
      if (!(await acceptSecondFactor(row, code))) {
        return fail(res, 401, 'That authenticator code is wrong.');
      }
    }

    const codes = recoveryCodes();
    const createdAt = now();
    await tx(async (client) => {
      await client.query('DELETE FROM account_recovery_codes WHERE user_id = $1', [row.id]);
      for (const code of codes) {
        await client.query(
          'INSERT INTO account_recovery_codes (user_id, code_hash, created_at) VALUES ($1, $2, $3)',
          [row.id, hashRecovery(code), createdAt],
        );
      }
    });
    res.json({ codes, createdAt });
  });
}
