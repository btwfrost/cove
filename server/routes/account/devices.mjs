import crypto from 'node:crypto';
import { all, run } from '../../db.mjs';
import { postEveryPeer } from '../../bus.mjs';
import { closeSessionSockets } from '../../hub.mjs';

/** Routes for signed-in devices and session revocation. */
export function registerDeviceRoutes(router, deps) {
  const { requireAuth, fail, now } = deps;

  function sessionId(token) {
    return crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 16);
  }

  router.get('/account/sessions', requireAuth, async (req, res) => {
    const rows = await all(
      'SELECT token, device, created_at, last_seen_at FROM sessions WHERE user_id = $1 AND created_at > $2 ORDER BY created_at DESC',
      [req.user.id, now() - 30 * 24 * 60 * 60_000],
    );
    const currentId = sessionId(req.sessionToken);
    const logins = await all(
      'SELECT id, device, created_at FROM login_events WHERE user_id = $1 ORDER BY created_at DESC LIMIT 10',
      [req.user.id],
    );
    res.json({
      sessions: rows.map((row) => ({
        id: sessionId(row.token),
        device: row.device || 'Unknown device',
        createdAt: row.created_at,
        lastSeenAt: Number(row.last_seen_at) || row.created_at,
        current: sessionId(row.token) === currentId,
      })),
      logins: logins.map((row) => ({ id: row.id, device: row.device || 'Unknown device', at: row.created_at })),
    });
  });

  router.delete('/account/sessions', requireAuth, async (req, res) => {
    const rows = await all(
      'SELECT token FROM sessions WHERE user_id = $1 AND token <> $2',
      [req.user.id, req.sessionToken],
    );
    if (rows.length) {
      await run('DELETE FROM sessions WHERE user_id = $1 AND token <> $2', [
        req.user.id,
        req.sessionToken,
      ]);
      for (const row of rows) {
        closeSessionSockets(row.token, 'signed out elsewhere');
        void postEveryPeer('/internal/revoke-session', { token: row.token }).catch(() => undefined);
      }
    }
    res.json({ ok: true, signedOut: rows.length });
  });

  router.delete('/account/sessions/:id', requireAuth, async (req, res) => {
    const rows = await all('SELECT token FROM sessions WHERE user_id = $1', [req.user.id]);
    const match = rows.find((row) => sessionId(row.token) === req.params.id);
    if (!match) return fail(res, 404, 'That device is not signed in.');
    if (match.token === req.sessionToken)
      return fail(res, 400, 'Use Sign out to end this device.');
    await run('DELETE FROM sessions WHERE token = $1', [match.token]);
    closeSessionSockets(match.token, 'signed out elsewhere');
    void postEveryPeer('/internal/revoke-session', { token: match.token }).catch(() => undefined);
    res.json({ ok: true });
  });
}
