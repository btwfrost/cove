import crypto from 'node:crypto';
import { one, pickColor, run } from '../../db.mjs';
import { createSession, createUser, deviceLabel, setSessionCookie } from '../../auth.mjs';
import { verifyTurnstile } from '../../turnstile.mjs';
import { cleanDisplayName, cleanUsername } from '../../names.mjs';
import { mailConfigured } from '../../mail.mjs';
import { bump } from '../../metrics.mjs';
import { publicUser } from '../../public.mjs';
import { suspensionMessage, suspensionActive } from '../../suspension.mjs';
import { EMAIL_RE, emailCodeHash, emailSignupOn, sendEmailCode } from './emailCodes.mjs';

/** Sign-up, email verification and code resend. */
export function registerAuthRegisterRoutes(router, deps) {
  const { fail, rateLimit, now, createGuildFor } = deps;

  router.post('/auth/register', async (req, res) => {
    const ip = req.clientIp ?? 'unknown';
    if (!rateLimit(`reg:${ip}`, 10, 60 * 60_000))
      return fail(res, 429, 'Too many accounts from here. Try later.');
    if (process.env.ALLOW_SIGNUP === 'false')
      return fail(res, 403, 'Sign-ups are closed on this Cove.');

    const bot = await verifyTurnstile(String(req.body?.turnstileToken ?? ''), ip);
    if (!bot.ok) return fail(res, 400, 'Please finish the bot check and try again.');

    const operator = (process.env.OPERATOR_USERNAME || 'hunter').toLowerCase();
    if (cleanUsername(req.body?.username).value === operator) {
      return fail(res, 409, 'That username is taken.');
    }
    const checkedUsername = cleanUsername(req.body?.username);
    if (!checkedUsername.ok) return fail(res, 400, checkedUsername.error);
    const username = checkedUsername.value;
    const wanted = String(req.body?.displayName ?? '').trim();
    const checkedDisplay = wanted ? cleanDisplayName(wanted) : { ok: true, value: username };
    if (!checkedDisplay.ok) return fail(res, 400, checkedDisplay.error);
    const displayName = checkedDisplay.value;
    const password = String(req.body?.password ?? '');

    if (password.length < 8) return fail(res, 400, 'Password must be at least 8 characters.');
    if (password.length > 200) return fail(res, 400, 'Password is too long.');

    const exists = await one('SELECT 1 AS taken FROM users WHERE username = $1', [username]);
    if (exists) return fail(res, 409, 'That username is taken.');

    // With Mailjet set up, a new account must prove it owns its email before
    // it gets a session. Without mail, the old username-only flow still works.
    const wantsEmail = emailSignupOn();
    const email = String(req.body?.email ?? '').trim().toLowerCase();
    if (wantsEmail) {
      if (!EMAIL_RE.test(email) || email.length > 254) {
        return fail(res, 400, 'Enter a real email address.');
      }
      const emailTaken = await one('SELECT 1 AS taken FROM users WHERE lower(email) = $1', [email]);
      if (emailTaken) return fail(res, 409, 'That email is already used.');
    }

    const user = await createUser({ username, displayName, password, email: wantsEmail ? email : null });
    void bump('signup');

    if (!wantsEmail) {
      await createGuildFor(user.id, `${displayName}'s Cove`, pickColor(user.id));
      const token = await createSession(user.id, { device: deviceLabel(req) });
      setSessionCookie(req, res, token);
      res.status(201).json({ user });
      return;
    }

    const sent = await sendEmailCode(user, email, now);
    if (!sent.ok) {
      await run('DELETE FROM users WHERE id = $1', [user.id]);
      return fail(res, 502, 'We could not send the email. Try again in a minute.');
    }
    res.status(201).json({
      verify: true,
      username,
      email,
      ...(process.env.COVE_EMAIL_DEBUG === '1' && !mailConfigured() ? { debugCode: sent.code } : {}),
    });
  });

  // The code from the email finishes the account and starts the session.
  router.post('/auth/verify-email', async (req, res) => {
    const ip = req.clientIp ?? 'unknown';
    if (!rateLimit(`verify:${ip}`, 20, 10 * 60_000))
      return fail(res, 429, 'Too many tries. Wait a few minutes.');
    const username = String(req.body?.username ?? '').trim().toLowerCase();
    const code = String(req.body?.code ?? '').replace(/\s+/g, '');
    if (!/^\d{6}$/.test(code)) return fail(res, 400, 'Type the 6-digit code.');

    const row = await one('SELECT * FROM users WHERE username = $1', [username]);
    if (!row || !row.email) return fail(res, 400, 'That code did not work.');
    if (suspensionActive(row, now())) return fail(res, 403, suspensionMessage(row, now()));
    if (row.email_verified) return fail(res, 400, 'This email is already verified. Sign in.');

    const saved = await one('SELECT * FROM email_codes WHERE user_id = $1', [row.id]);
    if (!saved || saved.expires_at < now()) return fail(res, 400, 'That code expired. Send a new one.');
    if (saved.attempts >= 6) return fail(res, 429, 'Too many wrong codes. Send a new one.');

    const given = Buffer.from(emailCodeHash(row.id, row.email, code));
    // A resend can arrive out of order. Any recent code is valid until the
    // newest one expires, so the message the person reads is not refused.
    const good = [saved.code_hash, ...(saved.extra_hashes ?? [])].some((savedHash) => {
      const want = Buffer.from(String(savedHash));
      return given.length === want.length && crypto.timingSafeEqual(given, want);
    });
    if (!good) {
      await run('UPDATE email_codes SET attempts = attempts + 1 WHERE user_id = $1', [row.id]);
      return fail(res, 400, 'That code did not work.');
    }

    await run('UPDATE users SET email_verified = TRUE WHERE id = $1', [row.id]);
    await run('DELETE FROM email_codes WHERE user_id = $1', [row.id]);
    // A second factor still applies after the email step. Do not swap one
    // proof of ownership for the other.
    if (row.totp_enabled) {
      await run('DELETE FROM login_challenges WHERE expires_at < $1', [now()]);
      const challenge = crypto.randomBytes(32).toString('base64url');
      await run('INSERT INTO login_challenges (token, user_id, expires_at) VALUES ($1, $2, $3)', [
        challenge,
        row.id,
        now() + 5 * 60_000,
      ]);
      res.json({ twoFactor: true, challenge });
      return;
    }
    const hasGuild = await one('SELECT 1 AS n FROM guild_members WHERE user_id = $1 LIMIT 1', [row.id]);
    if (!hasGuild) {
      await createGuildFor(row.id, `${row.display_name}'s Cove`, pickColor(row.id));
    }
    const token = await createSession(row.id, { device: deviceLabel(req) });
    setSessionCookie(req, res, token);
    res.json({ user: { ...publicUser(row), email: row.email, emailVerified: true } });
  });

  router.post('/auth/resend-code', async (req, res) => {
    const ip = req.clientIp ?? 'unknown';
    if (!rateLimit(`resend-ip:${ip}`, 15, 10 * 60_000)) {
      return fail(res, 429, 'Too many tries. Wait a few minutes.');
    }
    const username = String(req.body?.username ?? '').trim().toLowerCase();
    const row = await one('SELECT * FROM users WHERE username = $1', [username]);
    // The answer is the same whether the account exists, is already verified
    // or is waiting for a code, so this route cannot enumerate accounts. A
    // mail failure is logged and does not change the public answer.
    let debugCode = null;
    if (row?.email && !row.email_verified && rateLimit(`resend:${row.id}`, 3, 10 * 60_000)) {
      const sent = await sendEmailCode(row, row.email, now);
      if (!sent.ok) console.error('[mail] sign-up code was not resent:', sent.error);
      if (sent.ok && process.env.COVE_EMAIL_DEBUG === '1' && !mailConfigured()) {
        debugCode = sent.code;
      }
    }
    res.json({ ok: true, ...(debugCode ? { debugCode } : {}) });
  });
}
