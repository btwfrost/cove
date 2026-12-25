// Account deletion and data export, for the person who owns the account.
//
// Deleting an account removes the profile, the messages, the memberships and
// the pictures. It does not touch a server the person owns: the owner has to
// delete or hand over each server first, or other people lose their history.
import { all, one, run } from '../db.mjs';
import { DUMMY_HASH, clearSessionCookie, verifyPassword } from '../auth.mjs';
import { forgetMediaObject } from '../mediaStore.mjs';
import { cancelSubscriptionNow } from '../billing.mjs';
import { closeUserSockets } from '../hub.mjs';
import { postEveryPeer } from '../bus.mjs';
import { invalidateGuildCache } from '../rooms.mjs';
import { parseAppearance, parseServerLayout } from '../preferences.mjs';

const HOUR = 60 * 60 * 1000;
const MAX_EXPORT_MESSAGES = 10_000;

/** The account that runs this site must survive every request. */
function operatorName() {
  return (process.env.OPERATOR_USERNAME || '').trim().toLowerCase() || 'hunter';
}

export function addPrivacyRoutes(_express, router, deps) {
  const { requireAuth, fail, rateLimit, acceptSecondFactor } = deps;

  // Delete my account. The password is checked even when the row is missing,
  // so the answer time does not say whether the account still exists.
  router.delete('/account', requireAuth, async (req, res) => {
    if (!rateLimit(`delete-account:${req.user.id}`, 3, HOUR)) {
      return fail(res, 429, 'Too many tries. Wait an hour.');
    }
    if (req.user.username === operatorName()) {
      return fail(res, 403, 'The operator account cannot delete itself.');
    }

    const row = await one('SELECT * FROM users WHERE id = $1', [req.user.id]);
    const valid = verifyPassword(
      String(req.body?.password ?? '').slice(0, 200),
      row ? row.password_hash : DUMMY_HASH,
    );
    if (!row) return fail(res, 401, 'Sign in again.');
    if (!valid) return fail(res, 403, 'That password did not work.');
    if (String(req.body?.confirm ?? '') !== 'DELETE') {
      return fail(res, 400, 'Type DELETE to confirm.');
    }
    if (row.totp_enabled) {
      const code = String(req.body?.code ?? '');
      if (!code.trim()) return fail(res, 400, 'Enter your two-factor code.');
      if (!(await acceptSecondFactor(row, code))) {
        return fail(res, 403, 'That two-factor code did not work.');
      }
    }

    const owned = await one('SELECT count(*)::int AS n FROM guilds WHERE owner_id = $1', [
      req.user.id,
    ]);
    if (Number(owned?.n ?? 0) > 0) {
      return fail(res, 409, 'You own a server. Delete or hand over every server first.');
    }

    // Stop future charges before the account goes away. A failure keeps the
    // account so the person can try again and is not billed forever.
    if (row.plan && row.plan !== 'free' && row.stripe_subscription_id) {
      try {
        await cancelSubscriptionNow(row.stripe_subscription_id);
      } catch (error) {
        console.error('[account] subscription cancel failed', req.user.id, error.message);
        return fail(res, 502, 'Could not stop your paid plan. Try again in a minute.');
      }
    }

    // Remove the stored objects before the rows. When the bucket refuses, the
    // rows stay, so a later try still knows which objects to remove.
    const media = await all('SELECT id, url FROM media WHERE owner_id = $1', [req.user.id]);
    for (const item of media) {
      try {
        await forgetMediaObject(item);
      } catch (error) {
        console.error('[account] media delete failed', item.id, error.message);
        return fail(res, 502, 'Could not remove your pictures. Try again in a minute.');
      }
    }

    // Sessions, messages, memberships, reports, pictures and tokens cascade
    // from the users row.
    const removed = await run('DELETE FROM users WHERE id = $1', [req.user.id]);
    if (!removed) return fail(res, 401, 'Sign in again.');
    // A deleted account must lose its live sockets and cached membership at
    // once, on this machine and on every other region.
    invalidateGuildCache(req.user.id);
    closeUserSockets(req.user.id, 'account deleted');
    void postEveryPeer('/internal/revoke-user', { userId: req.user.id }).catch(() => undefined);
    clearSessionCookie(res, req);
    console.log(`[account] deleted ${req.user.id}`);
    res.json({ ok: true });
  });

  // Everything this person wrote, plus their profile, in one file.
  router.get('/account/export', requireAuth, async (req, res) => {
    if (!rateLimit(`export-account:${req.user.id}`, 3, HOUR)) {
      return fail(res, 429, 'Too many copies. Wait an hour.');
    }

    const user = await one(
      `SELECT id, username, display_name, created_at, accent, bio, appearance, server_layout
         FROM users WHERE id = $1`,
      [req.user.id],
    );
    if (!user) return fail(res, 401, 'Sign in again.');

    const [owned, joined, messages, dms, reports, media] = await Promise.all([
      all('SELECT id, name, created_at FROM guilds WHERE owner_id = $1 ORDER BY created_at', [
        user.id,
      ]),
      all(
        `SELECT g.id, g.name, m.role, m.joined_at
           FROM guild_members m JOIN guilds g ON g.id = m.guild_id
          WHERE m.user_id = $1 ORDER BY m.joined_at`,
        [user.id],
      ),
      all(
        `SELECT id, channel_id, content, created_at, edited_at
           FROM messages WHERE author_id = $1
          ORDER BY created_at DESC LIMIT ${MAX_EXPORT_MESSAGES}`,
        [user.id],
      ),
      all(
        `SELECT id, dm_id, content, created_at, edited_at
           FROM dm_messages WHERE author_id = $1
          ORDER BY created_at DESC LIMIT ${MAX_EXPORT_MESSAGES}`,
        [user.id],
      ),
      all(
        'SELECT reason, note, created_at FROM reports WHERE reporter_id = $1 ORDER BY created_at',
        [user.id],
      ),
      all(
        'SELECT id, kind, mime, size, created_at FROM media WHERE owner_id = $1 ORDER BY created_at',
        [user.id],
      ),
    ]);

    const serverLayout = parseServerLayout(user.server_layout, {
      guildIds: new Set(joined.map((row) => row.id)),
    });
    const payload = {
      exportedAt: new Date().toISOString(),
      profile: {
        username: user.username,
        displayName: user.display_name,
        createdAt: user.created_at,
        accent: user.accent ?? null,
        bio: user.bio ?? null,
        appearance: parseAppearance(user.appearance),
        serverLayout,
      },
      serversOwned: owned.map((row) => ({
        id: row.id,
        name: row.name,
        createdAt: row.created_at,
      })),
      serversJoined: joined.map((row) => ({
        id: row.id,
        name: row.name,
        role: row.role,
        joinedAt: row.joined_at,
      })),
      channelMessages: messages.map((row) => ({
        id: row.id,
        channelId: row.channel_id,
        content: row.content,
        createdAt: row.created_at,
        editedAt: row.edited_at ?? null,
      })),
      directMessages: dms.map((row) => ({
        id: row.id,
        dmId: row.dm_id,
        content: row.content,
        createdAt: row.created_at,
        editedAt: row.edited_at ?? null,
      })),
      reportsFiled: reports.map((row) => ({
        reason: row.reason,
        note: row.note ?? '',
        createdAt: row.created_at,
      })),
      pictures: {
        note: 'Each picture is served at /api/media/<id> while the account exists.',
        items: media.map((row) => ({
          id: row.id,
          kind: row.kind,
          mime: row.mime,
          size: row.size,
          createdAt: row.created_at,
        })),
      },
      limits: {
        channelMessages: MAX_EXPORT_MESSAGES,
        directMessages: MAX_EXPORT_MESSAGES,
      },
    };

    const safeName = String(user.username).replace(/[^a-z0-9._-]/gi, '_') || 'account';
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="cove-${safeName}.json"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(JSON.stringify(payload, null, 2));
  });
}
