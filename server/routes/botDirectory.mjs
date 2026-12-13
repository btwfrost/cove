// Routes for the public bot directory: the list everyone can read, and the
// owner's switch that puts a bot on it.
import { all, one, run } from '../db.mjs';
import { requireAuth } from '../auth.mjs';
import { publicUser } from '../public.mjs';

const MAX_DESCRIPTION = 200;

/** One line of text: control bytes gone, runs of spaces collapsed. */
function text(value, max) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/** The public shape of a bot listing. No token, no scopes, no owner email. */
function listing(row) {
  return {
    id: row.user_id,
    username: row.username,
    displayName: row.display_name,
    description: row.description ?? '',
    avatarUrl: publicUser(row).avatarUrl,
    listed: Boolean(row.listed),
  };
}

const COLUMNS = `b.user_id, b.description, b.listed,
  u.username, u.display_name, u.avatar_color, u.avatar_media_id`;

export function addBotDirectoryRoutes(_express, router, deps) {
  const { fail, rateLimit } = deps;

  // Anyone can read this, signed in or not.
  router.get('/bots/directory', async (_req, res) => {
    try {
      const rows = await all(
        `SELECT ${COLUMNS}
           FROM bots b JOIN users u ON u.id = b.user_id
          WHERE b.listed = TRUE
          ORDER BY b.created_at DESC
          LIMIT 60`,
      );
      res.json({ bots: rows.map(listing) });
    } catch (error) {
      console.error('[bot directory]', error.message);
      fail(res, 500, 'Could not load the bot directory.');
    }
  });

  // The listing state for the caller's own bots. The client reads this once,
  // so the switch shows what the server already has.
  router.get('/bots/listing', requireAuth, async (req, res) => {
    const rows = await all(
      `SELECT ${COLUMNS}
         FROM bots b JOIN users u ON u.id = b.user_id
        WHERE b.owner_id = $1
        ORDER BY b.created_at`,
      [req.user.id],
    );
    res.json({ listings: rows.map(listing) });
  });

  router.patch('/bots/:id/listing', requireAuth, async (req, res) => {
    if (!rateLimit(`bot-listing:${req.user.id}`, 20, 60 * 60_000)) {
      return fail(res, 429, 'Too many changes. Try again later.');
    }
    const row = await one(
      `SELECT ${COLUMNS}
         FROM bots b JOIN users u ON u.id = b.user_id
        WHERE b.user_id = $1 AND b.owner_id = $2`,
      [req.params.id, req.user.id],
    );
    if (!row) return fail(res, 404, 'No such bot.');

    const listed = typeof req.body?.listed === 'boolean' ? req.body.listed : Boolean(row.listed);
    const description =
      req.body?.description !== undefined
        ? text(req.body.description, MAX_DESCRIPTION)
        : text(row.description, MAX_DESCRIPTION);
    if (listed && !description) {
      return fail(res, 400, 'Write a short description before you list this bot.');
    }

    await run('UPDATE bots SET listed = $1, description = $2 WHERE user_id = $3', [
      listed,
      description || null,
      row.user_id,
    ]);
    res.json({ bot: listing({ ...row, listed, description }) });
  });
}
