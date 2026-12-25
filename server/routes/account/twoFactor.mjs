import { one, run } from '../../db.mjs';
import { verifyPassword } from '../../auth.mjs';
import {
  generateSecret,
  hashRecovery,
  otpauthUrl,
  recoveryCodes,
  verifyTotpStep,
} from '../../totp.mjs';

/** Setup, enable and disable for authenticator two-factor. */
export function registerTwoFactorRoutes(router, deps) {
  const { requireAuth, fail, rateLimit, acceptSecondFactor } = deps;

  router.post('/2fa/setup', requireAuth, async (req, res) => {
    if (!rateLimit(`2fa-setup:${req.user.id}`, 10, 15 * 60_000))
      return fail(res, 429, 'Too many attempts. Wait a while.');
    const row = await one('SELECT * FROM users WHERE id = $1', [req.user.id]);
    const password = String(req.body?.password ?? '');
    if (!row || !verifyPassword(password.slice(0, 200), row.password_hash)) {
      return fail(res, 401, 'Wrong password.');
    }
    if (row.totp_enabled) return fail(res, 409, 'Two-factor is already on.');

    const secret = generateSecret();
    const codes = recoveryCodes();
    await run(
      `UPDATE users
          SET totp_secret = $1, totp_enabled = false, recovery_codes = $2, totp_last_step = NULL
        WHERE id = $3`,
      [secret, JSON.stringify(codes.map(hashRecovery)), row.id],
    );
    res.json({
      secret,
      otpauthUrl: otpauthUrl({ secret, account: row.username }),
      recoveryCodes: codes,
    });
  });

  router.post('/2fa/enable', requireAuth, async (req, res) => {
    if (!rateLimit(`2fa-enable:${req.user.id}`, 15, 15 * 60_000))
      return fail(res, 429, 'Too many attempts. Wait a while.');
    const row = await one('SELECT * FROM users WHERE id = $1', [req.user.id]);
    if (!row?.totp_secret) return fail(res, 400, 'Start the setup again.');
    const step = verifyTotpStep(row.totp_secret, String(req.body?.code ?? ''));
    if (step === null) return fail(res, 400, 'That code is wrong.');
    await run(
      `UPDATE users
          SET totp_enabled = true,
              totp_last_step = GREATEST(COALESCE(totp_last_step, 0), $2)
        WHERE id = $1`,
      [row.id, step],
    );
    res.json({ ok: true, twoFactorEnabled: true });
  });

  router.post('/2fa/disable', requireAuth, async (req, res) => {
    if (!rateLimit(`2fa-disable:${req.user.id}`, 15, 15 * 60_000))
      return fail(res, 429, 'Too many attempts. Wait a while.');
    const row = await one('SELECT * FROM users WHERE id = $1', [req.user.id]);
    if (!row) return fail(res, 401, 'You are signed out.');
    const password = String(req.body?.password ?? '');
    if (!verifyPassword(password.slice(0, 200), row.password_hash))
      return fail(res, 401, 'Wrong password.');
    if (!(await acceptSecondFactor(row, String(req.body?.code ?? ''))))
      return fail(res, 400, 'That code is wrong.');
    await run(
      'UPDATE users SET totp_enabled = false, totp_secret = NULL, recovery_codes = NULL WHERE id = $1',
      [row.id],
    );
    res.json({ ok: true, twoFactorEnabled: false });
  });
}
