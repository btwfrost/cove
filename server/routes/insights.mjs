import { funnelRates, summary } from '../metrics.mjs';

/**
 * The operator's first-week numbers. These are counters, not people: a day, a
 * fixed event name and a number. No account, address or message is readable
 * here, and nobody but the operator can open the route.
 */
export function addInsightsRoutes(router, deps) {
  const { requireAuth, fail } = deps;
  const operatorName = (process.env.OPERATOR_USERNAME || 'hunter').toLowerCase();

  router.get('/admin/metrics', requireAuth, async (req, res) => {
    if (String(req.user.username ?? '').toLowerCase() !== operatorName) {
      return fail(res, 403, 'Not yours.');
    }
    const wanted = Number(req.query?.days);
    const days = Number.isFinite(wanted) ? Math.min(90, Math.max(1, Math.trunc(wanted))) : 14;
    const data = await summary(days);
    const totals = {};
    for (const row of data.rows) totals[row.name] = (totals[row.name] ?? 0) + row.count;
    res.json({ ...data, totals, rates: funnelRates(totals) });
  });
}
