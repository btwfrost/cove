import { one, run } from '../../db.mjs';
import {
  clearSessionCookie,
  createSession,
  destroySession,
  deviceLabel,
  readToken,
  setSessionCookie,
} from '../../auth.mjs';
import { postEveryPeer } from '../../bus.mjs';
import { closeSessionSockets } from '../../hub.mjs';
import { publicUser } from '../../public.mjs';
import { suspensionMessage, suspensionActive } from '../../suspension.mjs';

/** Login second-factor challenge and logout. */
export function registerAuthChallengeRoutes(router, deps) {
  const { fail, rateLimit, now, acceptSecondFactor } = deps;

  router.post('/auth/2fa', async (req, res) => {
    const ip = req.clientIp ?? 'unknown';
    if (!rateLimit(`twofa:${ip}`, 15, 10 * 60_000))
      return fail(res, 429, 'Too many attempts. Wait a few minutes.');

    const challenge = String(req.body?.challenge ?? '');
    const code = String(req.body?.code ?? '');
    const pending = challenge
      ? await one('SELECT * FROM login_challenges WHERE token = $1 AND expires_at > $2', [
          challenge,
          now(),
        ])
      : null;
    if (!pending) return fail(res, 401, 'That sign-in expired. Try again.');

    const row = await one('SELECT * FROM users WHERE id = $1', [pending.user_id]);
    if (row && suspensionActive(row, now())) {
      await run('DELETE FROM login_challenges WHERE token = $1', [challenge]).catch(() => undefined);
      return fail(res, 403, suspensionMessage(row, now()));
    }
    if (!row) return fail(res, 401, 'Wrong code.');
    if (!rateLimit(`twofa-user:${row.id}`, 5, 15 * 60_000)) {
      return fail(res, 429, 'Too many attempts. Wait a few minutes.');
    }
    if (!(await acceptSecondFactor(row, code))) {
      return fail(res, 401, 'Wrong code.');
    }

    await run('DELETE FROM login_challenges WHERE token = $1', [challenge]);
    const token = await createSession(row.id, { device: deviceLabel(req) });
    setSessionCookie(req, res, token);
    res.json({ user: publicUser(row) });
  });

  router.post('/auth/logout', async (req, res) => {
    const token = readToken(req);
    await destroySession(token);
    closeSessionSockets(token, 'signed out');
    if (token) {
      void postEveryPeer('/internal/revoke-session', { token }).catch(() => undefined);
    }
    clearSessionCookie(res, req);
    res.json({ ok: true });
  });
}
