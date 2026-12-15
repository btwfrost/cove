// Invitations sent by email. The link works once, then it is kept as history.
//
// A pending invitation is not a way past a ban: the accept route checks the ban
// list like the public-directory join does.
import crypto from 'node:crypto';
import { all, one, run } from '../db.mjs';
import { readToken, userByToken } from '../auth.mjs';
import { broadcastGuild, getPresence, sendToPeers, sendToUser } from '../hub.mjs';
import { guildAccess, needsAdminTwoFactor } from '../perms.mjs';
import { mailConfigured, sendMail } from '../mail.mjs';
import { inviteEmail } from '../mailInvite.mjs';
import { bump } from '../metrics.mjs';

// A conservative check. The real proof is that the mail arrives.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const MAX_PENDING = 20;

function shapeInvite(row) {
  return {
    id: row.id,
    email: row.email,
    createdAt: Number(row.created_at),
    acceptedAt: row.accepted_at ? Number(row.accepted_at) : null,
  };
}

export function addEmailInviteRoutes(express, router, deps) {
  const {
    requireAuth,
    fail,
    rateLimit,
    now,
    auditLog,
    guildPayload,
    afterMembershipChange,
    membership,
  } = deps;

  async function canManage(guildId, userId) {
    return guildAccess(guildId, userId, 'manageGuild');
  }

  // Send one invitation. The row is written first and removed again if the
  // mail service refuses, so a failed send never leaves a dead link.
  router.post('/guilds/:guildId/email-invites', requireAuth, async (req, res) => {
    const { guildId } = req.params;
    const access = await canManage(guildId, req.user.id);
    if (!access.ok) return fail(res, access.status, access.error);
    const needsTwoFactor = await needsAdminTwoFactor(guildId, access, req.user);
    if (needsTwoFactor) return fail(res, 403, needsTwoFactor);
    if (!mailConfigured()) {
      return fail(res, 503, 'Email is not set up on this server.');
    }
    if (!rateLimit(`email-invite:${guildId}`, 10, 60 * 60_000)) {
      return fail(res, 429, 'Too many invitations. Try again in a while.');
    }

    const email = String(req.body?.email ?? '').trim().toLowerCase();
    if (!EMAIL_RE.test(email) || email.length > 254) {
      return fail(res, 400, 'Enter a real email address.');
    }

    const guild = await one('SELECT id, name FROM guilds WHERE id = $1', [guildId]);
    if (!guild) return fail(res, 404, 'That server is gone.');

    const pending = await one(
      'SELECT count(*)::int AS n FROM email_invites WHERE guild_id = $1 AND accepted_at IS NULL',
      [guildId],
    );
    if (Number(pending?.n ?? 0) >= MAX_PENDING) {
      return fail(res, 429, `This server has ${MAX_PENDING} pending invitations. Cancel one first.`);
    }
    const already = await one(
      'SELECT 1 AS yes FROM email_invites WHERE guild_id = $1 AND lower(email) = $2 AND accepted_at IS NULL',
      [guildId, email],
    );
    if (already) return fail(res, 409, 'That address already has an invitation.');

    const inviter = await one('SELECT display_name FROM users WHERE id = $1', [req.user.id]);
    const code = crypto.randomBytes(12).toString('hex');
    const id = crypto.randomUUID();
    const time = now();
    await run(
      `INSERT INTO email_invites (id, guild_id, email, code, invited_by, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, guildId, email, code, req.user.id, time],
    );

    const mail = inviteEmail({
      guildName: guild.name,
      inviter: inviter?.display_name ?? req.user.username,
      code,
    });
    const sent = await sendMail({
      to: email,
      subject: `You are invited to ${guild.name} on Cove`,
      text: mail.text,
      html: mail.html,
    });
    if (!sent.ok) {
      await run('DELETE FROM email_invites WHERE id = $1', [id]);
      return fail(res, 502, sent.error ?? 'The invitation email could not be sent.');
    }

    await auditLog(
      guildId,
      req.user.id,
      'email_invite_create',
      id,
      email,
      `Invited ${email}`,
    );
    res.status(201).json({ invite: shapeInvite({ id, email, created_at: time, accepted_at: null }) });
  });

  // The list in Server settings, newest first.
  router.get('/guilds/:guildId/email-invites', requireAuth, async (req, res) => {
    const { guildId } = req.params;
    const access = await canManage(guildId, req.user.id);
    if (!access.ok) return fail(res, access.status, access.error);
    const rows = await all(
      `SELECT id, email, created_at, accepted_at FROM email_invites
        WHERE guild_id = $1 ORDER BY created_at DESC LIMIT 50`,
      [guildId],
    );
    res.json({ invites: rows.map(shapeInvite) });
  });

  // Only a pending invitation can be cancelled. A used one is history.
  router.delete('/guilds/:guildId/email-invites/:id', requireAuth, async (req, res) => {
    const { guildId, id } = req.params;
    const access = await canManage(guildId, req.user.id);
    if (!access.ok) return fail(res, access.status, access.error);
    const needsTwoFactor = await needsAdminTwoFactor(guildId, access, req.user);
    if (needsTwoFactor) return fail(res, 403, needsTwoFactor);
    const removed = await run(
      'DELETE FROM email_invites WHERE id = $1 AND guild_id = $2 AND accepted_at IS NULL',
      [id, guildId],
    );
    if (!removed) return fail(res, 404, 'That invitation is gone.');
    res.json({ ok: true });
  });

  // The page reads this before it draws the button. No account is needed.
  router.get('/invite-email/:code', async (req, res) => {
    const code = String(req.params.code ?? '');
    if (!/^[a-f0-9]{16,64}$/i.test(code)) return fail(res, 404, 'That invitation is gone.');
    const row = await one(
      `SELECT e.id, e.accepted_at, e.invited_by, g.id AS guild_id, g.name,
              u.display_name AS inviter
         FROM email_invites e
         JOIN guilds g ON g.id = e.guild_id
         LEFT JOIN users u ON u.id = e.invited_by
        WHERE e.code = $1`,
      [code],
    );
    if (!row || row.accepted_at) return fail(res, 404, 'That invitation is gone.');

    let joined = false;
    const token = readToken(req);
    const user = token ? await userByToken(token) : null;
    if (user) joined = Boolean(await membership(row.guild_id, user.id));

    res.json({
      guildName: row.name,
      inviter: row.inviter ?? 'A member',
      joined,
    });
  });

  // Accept once. Two people racing the same link: only the first wins.
  router.post('/invite-email/:code/accept', requireAuth, async (req, res) => {
    if (!rateLimit(`email-invite-accept:${req.user.id}`, 20, 60 * 60_000)) {
      return fail(res, 429, 'Slow down a moment.');
    }
    const code = String(req.params.code ?? '');
    if (!/^[a-f0-9]{16,64}$/i.test(code)) return fail(res, 404, 'That invitation is gone.');
    const row = await one(
      `SELECT e.id, e.email, e.accepted_at, e.accepted_by, g.id AS guild_id
         FROM email_invites e
         JOIN guilds g ON g.id = e.guild_id
        WHERE e.code = $1`,
      [code],
    );
    if (!row) return fail(res, 404, 'That invitation is gone.');
    if (row.accepted_at && row.accepted_by !== req.user.id) {
      return fail(res, 409, 'That invitation was used.');
    }

    const banned = await one(
      'SELECT 1 AS banned FROM guild_bans WHERE guild_id = $1 AND user_id = $2',
      [row.guild_id, req.user.id],
    );
    if (banned) return fail(res, 403, 'You are banned from this server.');

    // The link belongs to the address that received it. An account without an
    // email can still use it: the link itself is then the only proof.
    const account = await one('SELECT email FROM users WHERE id = $1', [req.user.id]);
    const invited = String(row.email ?? '').trim().toLowerCase();
    const mine = String(account?.email ?? '').trim().toLowerCase();
    if (invited && mine && invited !== mine) {
      return fail(
        res,
        403,
        'This invitation was sent to a different email address. Sign in with the address that received it.',
      );
    }

    // Already a member? Say so, and leave the link pending for a new person.
    if (await membership(row.guild_id, req.user.id)) {
      const payload = await guildPayload(row.guild_id, req.user.id);
      if (!payload) return fail(res, 404, 'That server is gone.');
      return res.json({ guild: payload, alreadyMember: true });
    }

    // Claim the link first, so a second person cannot also use it.
    const claimed = await run(
      'UPDATE email_invites SET accepted_at = $1, accepted_by = $2 WHERE id = $3 AND accepted_at IS NULL',
      [now(), req.user.id, row.id],
    );
    if (!claimed && row.accepted_by !== req.user.id) {
      return fail(res, 409, 'That invitation was used.');
    }

    if (!(await membership(row.guild_id, req.user.id))) {
      await run(
        "INSERT INTO guild_members (guild_id, user_id, role, joined_at) VALUES ($1, $2, 'member', $3)",
        [row.guild_id, req.user.id, now()],
      );
      void bump('join');
      await deps.announceJoin?.(row.guild_id, req.user.id);
      await afterMembershipChange(row.guild_id);
      await broadcastGuild(row.guild_id, { type: 'guild:members', guildId: row.guild_id });
      await sendToPeers(req.user.id, {
        type: 'presence',
        userId: req.user.id,
        status: getPresence(req.user.id),
        at: Date.now(),
      });
    }

    const payload = await guildPayload(row.guild_id, req.user.id);
    if (!payload) return fail(res, 404, 'That server is gone.');
    // The socket may not be open yet on a cold link; the answer also carries it.
    sendToUser(req.user.id, { type: 'guild:join', guild: payload });
    res.json({ guild: payload });
  });
}
