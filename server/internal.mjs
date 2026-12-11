// Routes for the other machines of this app, never for a browser.
//
// They are reachable only with the shared secret, only when the bus is on, and
// only from the private network: Fly adds `fly-client-ip` to anything that came
// in from the internet, so a request through the proxy is refused even if the
// secret leaks. Without the secret the routes answer 404, like a path that does
// not exist.
import { BUS_ON, busSecretMatches } from './bus.mjs';
import { deliverLocal, localOnlineIds } from './hub.mjs';
import { forgetLocalPermissions } from './perms.mjs';

/** @param {import('express').Express} express */
export function createBusRouter(express) {
  const router = express.Router();

  router.use('/internal', (req, res, next) => {
    if (!BUS_ON) return res.status(404).end();
    if (req.headers['fly-client-ip']) return res.status(404).end();
    if (!busSecretMatches(req.headers['x-cove-bus'])) return res.status(404).end();
    return next();
  });

  router.post('/internal/bus', (req, res) => {
    const ids = req.body?.userIds;
    const payload = req.body?.payload;
    if (!Array.isArray(ids) || !payload || typeof payload !== 'object') {
      return res.status(400).json({ error: 'bad event' });
    }
    const clean = ids.filter((id) => typeof id === 'string').slice(0, 5_000);
    // Deliver only. A forwarded event must never be forwarded again.
    deliverLocal(clean, payload);
    return res.status(204).end();
  });

  router.get('/internal/online', (_req, res) => {
    res.json({ userIds: localOnlineIds() });
  });

  router.post('/internal/forget', (_req, res) => {
    forgetLocalPermissions();
    return res.status(204).end();
  });

  return router;
}
