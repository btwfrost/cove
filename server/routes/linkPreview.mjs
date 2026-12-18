import { previewForUrl, fetchPreviewImage } from '../linkPreview.mjs';

/** Link preview lookup and the same-origin picture proxy. */
export function addLinkPreviewRoutes(router, deps) {
  const { requireAuth, fail, rateLimit } = deps;

  router.get('/link-preview', requireAuth, async (req, res) => {
    if (!rateLimit(`link-preview:${req.user.id}`, 60, 60_000)) {
      return fail(res, 429, 'Slow down a moment.');
    }
    const raw = typeof req.query.url === 'string' ? req.query.url : '';
    if (!raw) return fail(res, 400, 'Pick a link.');
    if (raw.length > 2048) return fail(res, 400, 'That link is too long.');
    const result = await previewForUrl(raw);
    if (!result.ok) return fail(res, result.status ?? 400, result.error ?? 'That link cannot be previewed.');
    res.set('Cache-Control', 'private, max-age=300');
    res.json({ preview: result.preview });
  });

  router.get('/link-preview/image', requireAuth, async (req, res) => {
    if (!rateLimit(`link-preview-img:${req.user.id}`, 180, 60_000)) {
      return fail(res, 429, 'Slow down a moment.');
    }
    const raw = typeof req.query.url === 'string' ? req.query.url : '';
    if (!raw || raw.length > 2048) return fail(res, 404, 'Picture not available.');
    const result = await fetchPreviewImage(raw);
    if (!result.ok) return fail(res, result.status ?? 404, result.error ?? 'Picture not available.');
    res.set('Content-Type', result.contentType);
    res.set('Content-Length', String(result.buffer.length));
    res.set('Cache-Control', 'private, max-age=1800');
    res.set('X-Content-Type-Options', 'nosniff');
    res.send(result.buffer);
  });
}
