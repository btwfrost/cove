import crypto from 'node:crypto';
import { one, run } from '../../db.mjs';
import {
  DUMMY_HASH,
  createSession,
  deviceLabel,
  setSessionCookie,
  verifyPassword,
} from '../../auth.mjs';
import { verifyTurnstile } from '../../turnstile.mjs';
import { publicUser } from '../../public.mjs';
import { suspensionMessage, suspensionActive } from '../../suspension.mjs';
import { FIND_ACCOUNT } from './emailCodes.mjs';
import { DESKTOP_MINIMUM, desktopVersionOf, versionOlder } from './shared.mjs';

/** Password login, with the bot gate, email proof and second-factor challenge. */
export function registerAuthLoginRoutes(router, deps) {
  const { fail, rateLimit, now } = deps;

  router.post('/auth/login', async (req, res) => {
    const ip = req.clientIp ?? 'unknown';
    if (!rateLimit(`login:${ip}`, 25, 10 * 60_000))
      return fail(res, 429, 'Too many attempts. Wait a few minutes.');

    const desktop = desktopVersionOf(req);
    if (desktop && versionOlder(desktop, DESKTOP_MINIMUM)) {
      return fail(
        res,
        426,
        `This Cove is ${desktop}. Update to ${DESKTOP_MINIMUM} or newer to sign in: covevoice.com/download/standard`,
      );
    }

    // The bot check comes before the password check, so a script cannot use
    // this route to guess passwords even when it knows a username.
    const bot = await verifyTurnstile(String(req.body?.turnstileToken ?? ''), ip);
    if (!bot.ok) return fail(res, 400, 'Please finish the bot check and try again.');

    const username = String(req.body?.username ?? '').trim().toLowerCase();
    const password = String(req.body?.password ?? '');
    const row = await one(FIND_ACCOUNT, [username]);

    // Always run a bcrypt compare, even for unknown usernames, so the response
    // time does not tell an attacker which usernames exist.
    const valid = verifyPassword(password.slice(0, 200), row ? row.password_hash : DUMMY_HASH);
    if (!row || !valid) {
      return fail(res, 401, 'Wrong username, email, or password.');
    }

    // Check the suspension only after the password, so a stranger cannot use
    // the reply to learn that a username exists or that it is suspended.
    if (suspensionActive(row, now())) {
      return fail(res, 403, suspensionMessage(row, now()));
    }

    // An account made with an email must prove it owns that email first.
    if (row.email && !row.email_verified) {
      res.json({ verifyEmail: true, username: row.username, email: row.email });
      return;
    }

    // A second factor means no cookie yet: the browser gets a short challenge
    // and has to send a code to /auth/2fa before the session is created.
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

    const token = await createSession(row.id, { device: deviceLabel(req) });
    setSessionCookie(req, res, token);
    res.json({ user: publicUser(row) });
  });
}
