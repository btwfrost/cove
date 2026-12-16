import crypto from 'node:crypto';
import { AVATAR_COLORS, all, one, pickColor, run, tx } from '../db.mjs';
import {
  DUMMY_HASH,
  createSession,
  createUser,
  destroySession,
  deviceLabel,
  readToken,
  requireAuth,
  setSessionCookie,
  clearSessionCookie,
  changePasswordAndRevoke,
  InvalidRecoveryCodeError,
  userByToken,
  verifyPassword,
} from '../auth.mjs';
import {
  broadcastGuild,
  closeSessionSockets,
  closeUserSockets,
  hasSockets,
  sendToPeers,
  sendToUser,
} from '../hub.mjs';
import { postEveryPeer } from '../bus.mjs';
import { forgetMediaObject, saveMedia } from '../mediaStore.mjs';
import { getObject } from '../r2.mjs';
import { notifyUser } from '../push.mjs';
import { invalidateGuildCache } from '../rooms.mjs';
import { cachedIceServers } from '../rtc.mjs';
import { turnstileEnabled, turnstileSiteKey, verifyTurnstile } from '../turnstile.mjs';
import { cleanCustomStatus } from '../customStatus.mjs';
import { OPERATOR_NAME, SUPPORT_EMAIL } from '../instance.mjs';
import {
  areFriends,
  friendList,
  friendshipBetween,
  isBlockedEither,
  relationFor,
  requestsFor,
} from '../friends.mjs';
import {
  dmForUser,
  dmList,
  dmPayload,
  openDm,
  otherMember,
  recentDmMessages,
  shapeDmMessage,
} from '../dm.mjs';
import { mediaUrl, publicUser } from '../public.mjs';
import { recentChannelPage, shapeChannelPage } from '../messagePage.mjs';
import {
  emailChangedEmail,
  mailConfigured,
  passwordChangedEmail,
  passwordResetEmail,
  sendMail,
  verificationEmail,
} from '../mail.mjs';
import {
  NAME_POLICY,
  cleanChannelName,
  cleanDisplayName,
  cleanGuildName,
  cleanRoleName,
  cleanUsername,
  cleanVoiceName,
} from '../names.mjs';
import {
  BITS,
  CUSTOM_PERMISSIONS,
  ROLE_ADMIN,
  ROLE_MEMBER,
  ROLE_OWNER,
  assignableRole,
  baseBits,
  bitsFromNames,
  guildAccess,
  channelAccess,
  namesFromBits,
  permissionsFor,
} from '../perms.mjs';
import {
  generateSecret,
  hashRecovery,
  otpauthUrl,
  recoveryCodes,
  takeRecovery,
  verifyTotp,
} from '../totp.mjs';
import { installer } from '../pages.mjs';
import { planUploadBytes } from '../billing.mjs';
import { bump, bumpOnce, dayKey, onceKey } from '../metrics.mjs';
import { cleanAppearance, cleanServerLayout, parseAppearance, parseServerLayout } from '../preferences.mjs';

// The first build with the Turnstile sign-in and the current updater. Older
// desktop builds cannot finish a login, so they get a clear update message
// instead of a misleading "wrong password".
const DESKTOP_MINIMUM = '1.0.11';

function desktopVersionOf(request) {
  const match = /CoveDesktop\/(\d+(?:\.\d+){1,3})/.exec(String(request.headers['user-agent'] ?? ''));
  return match ? match[1] : null;
}

function versionOlder(given, minimum) {
  const left = given.split('.').map(Number);
  const right = minimum.split('.').map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const a = left[i] ?? 0;
    const b = right[i] ?? 0;
    if (a !== b) return a < b;
  }
  return false;
}


/** Routes in this file receive the shared helpers from `api.mjs`. */
export function addAccountRoutes(express, router, deps) {
  const {
    requireAuth,
    fail,
    rateLimit,
    now,
    imageMime,
    contactText,
    ownsMedia,
    roleColor,
    parsePermissions,
    shapeRole,
    clean,
    membership,
    afterMembershipChange,
    memberPayload,
    channelFor,
    memberTimeout,
    acceptSecondFactor,
    reactionsFor,
    shapeMessage,
    replyInfoFor,
    guildPayload,
    newInvite,
    createGuildFor,
    MAX_MESSAGE,
    MAX_IMAGE,
    MAX_VIDEO,
    videoMime,
    UUID,
    IMAGE_KINDS,
    CONTACT_TOPICS,
    MAX_NOTE,
    REPORT_REASONS,
  } = deps;

  router.get('/health', (_req, res) => res.json({ ok: true, at: now() }));

  /* ------------------------------------------------------------- email codes */

  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
  const emailSignupOn = () => mailConfigured() || process.env.COVE_EMAIL_DEBUG === '1';

  // Bind a code to the address it was sent to. Without this, a code for one
  // pending address would also verify a later pending address on the same account.
  function emailCodeHash(userId, email, code) {
    const address = String(email ?? '').trim().toLowerCase();
    return crypto.createHash('sha256').update(`${userId}:${address}:${code}`).digest('hex');
  }

  // A sign-in name can be a username or an email. The result is always one row:
  // usernames and emails are unique across accounts.
  const FIND_ACCOUNT = `SELECT * FROM users
    WHERE lower(username) = lower($1)
       OR (email IS NOT NULL AND lower(email) = lower($1))
    LIMIT 1`;

  /** Makes a fresh 6-digit code, stores its hash and mails the code. */
  async function sendEmailCode(user, email) {
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    await run(
      `INSERT INTO email_codes (user_id, code_hash, expires_at, attempts, sent_at, extra_hashes)
       VALUES ($1, $2, $3, 0, $4, '{}')
       ON CONFLICT (user_id) DO UPDATE SET
         extra_hashes = (ARRAY[email_codes.code_hash] || email_codes.extra_hashes)[1:4],
         code_hash = excluded.code_hash,
         expires_at = excluded.expires_at,
         attempts = 0,
         sent_at = excluded.sent_at`,
      [user.id, emailCodeHash(user.id, email, code), now() + 10 * 60_000, now()],
    );
    if (process.env.COVE_EMAIL_DEBUG === '1' && !mailConfigured()) {
      console.log(`[mail] debug code for ${email}: ${code}`);
      return { ok: true, code };
    }
    const body = verificationEmail(code);
    const sent = await sendMail({ to: email, subject: 'Your Cove code', ...body });
    return { ok: sent.ok, code, error: sent.error };
  }

  /* ------------------------------------------------------------------ auth */

  router.post('/auth/register', async (req, res) => {
    const ip = req.clientIp ?? 'unknown';
    if (!rateLimit(`reg:${ip}`, 10, 60 * 60_000))
      return fail(res, 429, 'Too many accounts from here. Try later.');
    if (process.env.ALLOW_SIGNUP === 'false')
      return fail(res, 403, 'Sign-ups are closed on this Cove.');

    const bot = await verifyTurnstile(String(req.body?.turnstileToken ?? ''), ip);
    if (!bot.ok) return fail(res, 400, 'Please finish the bot check and try again.');

    const operator = (process.env.OPERATOR_USERNAME || 'hunter').toLowerCase();
    if (cleanUsername(req.body?.username).value === operator) {
      return fail(res, 409, 'That username is taken.');
    }
    const checkedUsername = cleanUsername(req.body?.username);
    if (!checkedUsername.ok) return fail(res, 400, checkedUsername.error);
    const username = checkedUsername.value;
    const wanted = String(req.body?.displayName ?? '').trim();
    const checkedDisplay = wanted ? cleanDisplayName(wanted) : { ok: true, value: username };
    if (!checkedDisplay.ok) return fail(res, 400, checkedDisplay.error);
    const displayName = checkedDisplay.value;
    const password = String(req.body?.password ?? '');

    if (password.length < 8) return fail(res, 400, 'Password must be at least 8 characters.');
    if (password.length > 200) return fail(res, 400, 'Password is too long.');

    const exists = await one('SELECT 1 AS taken FROM users WHERE username = $1', [username]);
    if (exists) return fail(res, 409, 'That username is taken.');

    // With Mailjet set up, a new account must prove it owns its email before
    // it gets a session. Without mail, the old username-only flow still works.
    const wantsEmail = emailSignupOn();
    const email = String(req.body?.email ?? '').trim().toLowerCase();
    if (wantsEmail) {
      if (!EMAIL_RE.test(email) || email.length > 254) {
        return fail(res, 400, 'Enter a real email address.');
      }
      const emailTaken = await one('SELECT 1 AS taken FROM users WHERE lower(email) = $1', [email]);
      if (emailTaken) return fail(res, 409, 'That email is already used.');
    }

    const user = await createUser({ username, displayName, password, email: wantsEmail ? email : null });
    void bump('signup');

    if (!wantsEmail) {
      await createGuildFor(user.id, `${displayName}'s Cove`, pickColor(user.id));
      const token = await createSession(user.id, { device: deviceLabel(req) });
      setSessionCookie(req, res, token);
      res.status(201).json({ user });
      return;
    }

    const sent = await sendEmailCode(user, email);
    if (!sent.ok) {
      await run('DELETE FROM users WHERE id = $1', [user.id]);
      return fail(res, 502, 'We could not send the email. Try again in a minute.');
    }
    res.status(201).json({
      verify: true,
      username,
      email,
      ...(process.env.COVE_EMAIL_DEBUG === '1' && !mailConfigured() ? { debugCode: sent.code } : {}),
    });
  });

  // The code from the email finishes the account and starts the session.
  router.post('/auth/verify-email', async (req, res) => {
    const ip = req.clientIp ?? 'unknown';
    if (!rateLimit(`verify:${ip}`, 20, 10 * 60_000))
      return fail(res, 429, 'Too many tries. Wait a few minutes.');
    const username = String(req.body?.username ?? '').trim().toLowerCase();
    const code = String(req.body?.code ?? '').replace(/\s+/g, '');
    if (!/^\d{6}$/.test(code)) return fail(res, 400, 'Type the 6-digit code.');

    const row = await one('SELECT * FROM users WHERE username = $1', [username]);
    if (!row || !row.email) return fail(res, 400, 'That code did not work.');
    if (row.email_verified) return fail(res, 400, 'This email is already verified. Sign in.');

    const saved = await one('SELECT * FROM email_codes WHERE user_id = $1', [row.id]);
    if (!saved || saved.expires_at < now()) return fail(res, 400, 'That code expired. Send a new one.');
    if (saved.attempts >= 6) return fail(res, 429, 'Too many wrong codes. Send a new one.');

    const given = Buffer.from(emailCodeHash(row.id, row.email, code));
    // A resend can arrive out of order. Any recent code is valid until the
    // newest one expires, so the message the person reads is not refused.
    const good = [saved.code_hash, ...(saved.extra_hashes ?? [])].some((savedHash) => {
      const want = Buffer.from(String(savedHash));
      return given.length === want.length && crypto.timingSafeEqual(given, want);
    });
    if (!good) {
      await run('UPDATE email_codes SET attempts = attempts + 1 WHERE user_id = $1', [row.id]);
      return fail(res, 400, 'That code did not work.');
    }

    await run('UPDATE users SET email_verified = TRUE WHERE id = $1', [row.id]);
    await run('DELETE FROM email_codes WHERE user_id = $1', [row.id]);
    // A second factor still applies after the email step. Do not swap one
    // proof of ownership for the other.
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
    const hasGuild = await one('SELECT 1 AS n FROM guild_members WHERE user_id = $1 LIMIT 1', [row.id]);
    if (!hasGuild) {
      await createGuildFor(row.id, `${row.display_name}'s Cove`, pickColor(row.id));
    }
    const token = await createSession(row.id, { device: deviceLabel(req) });
    setSessionCookie(req, res, token);
    res.json({ user: { ...publicUser(row), email: row.email, emailVerified: true } });
  });

  router.post('/auth/resend-code', async (req, res) => {
    const ip = req.clientIp ?? 'unknown';
    if (!rateLimit(`resend-ip:${ip}`, 15, 10 * 60_000)) {
      return fail(res, 429, 'Too many tries. Wait a few minutes.');
    }
    const username = String(req.body?.username ?? '').trim().toLowerCase();
    const row = await one('SELECT * FROM users WHERE username = $1', [username]);
    // The answer is the same whether the account exists, is already verified
    // or is waiting for a code, so this route cannot enumerate accounts. A
    // mail failure is logged and does not change the public answer.
    let debugCode = null;
    if (row?.email && !row.email_verified && rateLimit(`resend:${row.id}`, 3, 10 * 60_000)) {
      const sent = await sendEmailCode(row, row.email);
      if (!sent.ok) console.error('[mail] sign-up code was not resent:', sent.error);
      if (sent.ok && process.env.COVE_EMAIL_DEBUG === '1' && !mailConfigured()) {
        debugCode = sent.code;
      }
    }
    res.json({ ok: true, ...(debugCode ? { debugCode } : {}) });
  });

  router.post('/auth/login', async (req, res) => {
    const ip = req.clientIp ?? 'unknown';
    if (!rateLimit(`login:${ip}`, 25, 10 * 60_000))
      return fail(res, 429, 'Too many attempts. Wait a few minutes.');

    const desktop = desktopVersionOf(req);
    if (desktop && versionOlder(desktop, DESKTOP_MINIMUM)) {
      return fail(
        res,
        426,
        `This Cove is ${desktop}. Update to ${DESKTOP_MINIMUM} or newer to sign in: covevoice.com/download/windows`,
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

  // Forgot password. The answer is always the same, so this cannot be used to
  // learn which usernames or emails have an account.
  router.post('/auth/forgot-password', async (req, res) => {
    const ip = req.clientIp ?? 'unknown';
    if (!rateLimit(`forgot:${ip}`, 10, 15 * 60_000)) {
      return fail(res, 429, 'Too many tries. Wait a few minutes.');
    }
    const identifier = String(req.body?.identifier ?? '').trim().slice(0, 254);
    if (identifier) {
      const row = await one(FIND_ACCOUNT, [identifier]);
      // Only a verified email can receive a reset code. An unverified address
      // may belong to someone else.
      if (row?.email && row.email_verified && rateLimit(`forgot-user:${row.id}`, 3, 10 * 60_000)) {
        const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
        const sentAt = now();
        const codeHash = emailCodeHash(row.id, row.email, code);
        await run('DELETE FROM password_resets WHERE expires_at < $1', [sentAt]);
        await run(
          `INSERT INTO password_resets (user_id, code_hash, expires_at, attempts, sent_at)
           VALUES ($1, $2, $3, 0, $4)
           ON CONFLICT (user_id) DO UPDATE
           SET code_hash = EXCLUDED.code_hash,
               expires_at = EXCLUDED.expires_at,
               attempts = 0,
               sent_at = EXCLUDED.sent_at`,
          [row.id, codeHash, sentAt + 15 * 60_000, sentAt],
        );
        const body = passwordResetEmail(code);
        const sent = await sendMail({
          to: row.email,
          subject: 'Reset your Cove password',
          ...body,
        });
        if (!sent.ok) console.error('[mail] password reset was not sent:', sent.error);
      }
    }
    res.json({
      ok: true,
      message: 'If that account has a verified email, a reset code is on its way.',
    });
  });

  // The code proves control of the email. A successful reset signs out every
  // old session, so a stolen password cannot stay signed in.
  router.post('/auth/reset-password', async (req, res) => {
    const ip = req.clientIp ?? 'unknown';
    if (!rateLimit(`reset:${ip}`, 15, 15 * 60_000)) {
      return fail(res, 429, 'Too many tries. Wait a few minutes.');
    }
    const identifier = String(req.body?.identifier ?? '').trim().slice(0, 254);
    const code = String(req.body?.code ?? '').replace(/\s+/g, '');
    const password = String(req.body?.password ?? '');
    if (!/^\d{6}$/.test(code)) return fail(res, 400, 'Type the 6-digit code.');
    if (password.length < 8) return fail(res, 400, 'Password must be at least 8 characters.');
    if (password.length > 200) return fail(res, 400, 'Password is too long.');

    const row = await one(FIND_ACCOUNT, [identifier]);
    const saved = row
      ? await one('SELECT * FROM password_resets WHERE user_id = $1', [row.id])
      : null;
    if (!row || !saved || saved.expires_at < now()) {
      return fail(res, 400, 'That code did not work or it expired.');
    }
    if (saved.attempts >= 6) {
      return fail(res, 429, 'Too many wrong codes. Ask for a new one.');
    }

    const given = Buffer.from(emailCodeHash(row.id, row.email, code));
    const want = Buffer.from(String(saved.code_hash));
    const good = given.length === want.length && crypto.timingSafeEqual(given, want);
    if (!good) {
      await run('UPDATE password_resets SET attempts = attempts + 1 WHERE user_id = $1', [row.id]);
      return fail(res, 400, 'That code did not work.');
    }

    // An email reset must also kill every saved account recovery code. A code
    // that was exposed is useless after the password is reset by email.
    await changePasswordAndRevoke(row.id, password, { clearRecoveryCodes: true });
    // A deleted session must not keep an already-open socket alive. Tell the
    // other machines too; each one closes only its own connections.
    closeUserSockets(row.id, 'password changed');
    void postEveryPeer('/internal/revoke-user', { userId: row.id }).catch(() => undefined);
    res.json({ ok: true, message: 'Your password is changed. Sign in with the new one.' });
    // The password is already changed. Tell the account owner in the
    // background, so a slow mail service cannot hold up the reply.
    if (row.email) {
      const notice = passwordChangedEmail();
      void sendMail({
        to: row.email,
        subject: 'Your Cove password changed',
        ...notice,
      }).then((sent) => {
        if (!sent.ok) console.error('[mail] password change notice was not sent:', sent.error);
      });
    }
  });

  // A recovery code is the fallback for an account with no verified email.
  // The answer never says which half was wrong, and the code is single-use.
  router.post('/auth/recovery', async (req, res) => {
    const ip = req.clientIp ?? 'unknown';
    if (!rateLimit(`account-recovery:${ip}`, 10, 15 * 60_000)) {
      return fail(res, 429, 'Too many tries. Wait a few minutes.');
    }
    const identifier = String(req.body?.identifier ?? '').trim().slice(0, 254);
    const code = String(req.body?.code ?? '').trim().slice(0, 64);
    const password = String(req.body?.password ?? '');
    if (password.length < 8) return fail(res, 400, 'Password must be at least 8 characters.');
    if (password.length > 200) return fail(res, 400, 'Password is too long.');

    const row = await one(FIND_ACCOUNT, [identifier]);
    if (!row) {
      // Spend the same password-hash time as a real account, so the reply does
      // not reveal whether the account exists.
      verifyPassword(password, DUMMY_HASH);
      return fail(res, 400, 'That username or recovery code did not work.');
    }

    // This is a full recovery: the used code, all saved sessions and every
    // other unused code go. Two-factor stays on, so the account keeps it.
    try {
      await changePasswordAndRevoke(row.id, password, {
        clearRecoveryCodes: true,
        consumeRecoveryCodeHash: hashRecovery(code),
      });
    } catch (error) {
      if (error instanceof InvalidRecoveryCodeError) {
        return fail(res, 400, 'That username or recovery code did not work.');
      }
      console.error('[account] recovery reset failed:', error);
      return fail(res, 500, 'Could not change the password. Try again.');
    }
    closeUserSockets(row.id, 'password recovered');
    void postEveryPeer('/internal/revoke-user', { userId: row.id }).catch(() => undefined);
    res.json({
      ok: true,
      message: 'Your password is changed. Sign in with the new one.',
      twoFactorRequired: Boolean(row.totp_enabled),
    });
    if (row.email && row.email_verified) {
      const notice = passwordChangedEmail();
      void sendMail({ to: row.email, subject: 'Your Cove password changed', ...notice }).then(
        (sent) => {
          if (!sent.ok) console.error('[mail] password change notice was not sent:', sent.error);
        },
      );
    }
  });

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
    if (!row || !(await acceptSecondFactor(row, code))) {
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

  /* ------------------------------------------------------- signed-in devices */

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

  /* ------------------------------------------------------ drafts and schedule */

  function validScope(scope) {
    return /^(channel|dm):[A-Za-z0-9-]{8,64}$/.test(String(scope ?? ''));
  }

  router.get('/drafts', requireAuth, async (req, res) => {
    const rows = await all(
      'SELECT scope, content, updated_at FROM message_drafts WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 200',
      [req.user.id],
    );
    res.json({
      drafts: rows.map((row) => ({ scope: row.scope, content: row.content, updatedAt: row.updated_at })),
    });
  });

  router.put('/drafts', requireAuth, async (req, res) => {
    if (!rateLimit(`drafts:${req.user.id}`, 240, 60_000))
      return fail(res, 429, 'Slow down a moment.');
    const scope = String(req.body?.scope ?? '');
    if (!validScope(scope)) return fail(res, 400, 'That draft is not valid.');
    const [kind, targetId] = scope.split(':');
    if (kind === 'channel') {
      const channel = await channelFor(targetId, req.user.id);
      if (!channel || !(await channelAccess(channel.id, channel.guild_id, req.user.id, 'viewChannel')).ok)
        return fail(res, 404, 'Channel not found.');
    } else {
      const dm = await dmForUser(targetId, req.user.id);
      if (!dm) return fail(res, 404, 'Conversation not found.');
    }
    const content = typeof req.body?.content === 'string' ? req.body.content.slice(0, MAX_MESSAGE) : '';
    if (!content.trim()) {
      await run('DELETE FROM message_drafts WHERE user_id = $1 AND scope = $2', [req.user.id, scope]);
      res.json({ ok: true, saved: false });
      return;
    }
    await run(
      `INSERT INTO message_drafts (user_id, scope, content, updated_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, scope) DO UPDATE SET content = EXCLUDED.content, updated_at = EXCLUDED.updated_at`,
      [req.user.id, scope, content, now()],
    );
    res.json({ ok: true, saved: true, updatedAt: now() });
  });

  const SCHEDULED_SELECT = `SELECT s.*,
         c.name AS channel_name, g.name AS guild_name,
         d.name AS dm_name, d.is_group AS dm_is_group
    FROM scheduled_messages s
    LEFT JOIN channels c ON s.scope = 'channel' AND c.id = s.target_id
    LEFT JOIN guilds g ON g.id = c.guild_id
    LEFT JOIN dms d ON s.scope = 'dm' AND d.id = s.target_id`;

  function scheduledView(row) {
    return {
      id: row.id,
      scope: row.scope,
      targetId: row.target_id,
      content: row.content,
      sendAt: Number(row.send_at),
      createdAt: Number(row.created_at),
      channelName: row.scope === 'channel' ? (row.channel_name ?? null) : null,
      guildName: row.scope === 'channel' ? (row.guild_name ?? null) : null,
      dmName: row.scope === 'dm' && row.dm_is_group ? (row.dm_name ?? null) : null,
    };
  }

  router.get('/scheduled', requireAuth, async (req, res) => {
    const rows = await all(
      `${SCHEDULED_SELECT} WHERE s.user_id = $1 ORDER BY s.send_at ASC LIMIT 100`,
      [req.user.id],
    );
    res.json({ scheduled: rows.map(scheduledView) });
  });

  router.post('/scheduled', requireAuth, async (req, res) => {
    if (!rateLimit(`schedule:${req.user.id}`, 30, 60_000))
      return fail(res, 429, 'Slow down a moment.');
    const scope = String(req.body?.scope ?? '');
    const targetId = String(req.body?.targetId ?? '');
    if (!['channel', 'dm'].includes(scope) || !UUID.test(targetId))
      return fail(res, 400, 'Pick a conversation.');
    const content = contactText(req.body?.content);
    if (!content) return fail(res, 400, 'Write a message first.');
    if (content.length > MAX_MESSAGE) return fail(res, 400, 'Message is too long.');
    const sendAt = Number(req.body?.sendAt);
    const at = now();
    if (!Number.isFinite(sendAt) || sendAt < at + 1000 || sendAt > at + 30 * 24 * 60 * 60_000)
      return fail(res, 400, 'Pick a time between 1 second and 30 days from now.');
    if (scope === 'channel') {
      const channel = await channelFor(targetId, req.user.id);
      if (!channel || channel.type !== 'text') return fail(res, 404, 'Channel not found.');
      const seen = await channelAccess(channel.id, channel.guild_id, req.user.id, 'viewChannel');
      const send = await channelAccess(channel.id, channel.guild_id, req.user.id, 'sendMessages');
      if (!seen.ok || !send.ok) return fail(res, 403, 'You cannot send messages there.');
      if ((await memberTimeout(channel.guild_id, req.user.id)) > at)
        return fail(res, 403, 'You are timed out in this server.');
      if (/@(everyone|here)\b/i.test(content) && (send.bits & BITS.mentionEveryone) === 0)
        return fail(res, 403, 'You cannot ping everyone in this server.');
    } else {
      const dm = await dmForUser(targetId, req.user.id);
      if (!dm) return fail(res, 404, 'Conversation not found.');
      if (!dm.is_group && (await isBlockedEither(req.user.id, otherMember(dm, req.user.id))))
        return fail(res, 403, 'You cannot message this person.');
    }
    const id = crypto.randomUUID();
    await run(
      `INSERT INTO scheduled_messages (id, user_id, scope, target_id, content, send_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, req.user.id, scope, targetId, content, sendAt, at],
    );
    const row = await one(`${SCHEDULED_SELECT} WHERE s.id = $1`, [id]);
    res.status(201).json({ scheduled: scheduledView(row) });
  });

  router.delete('/scheduled/:id', requireAuth, async (req, res) => {
    const removed = await run('DELETE FROM scheduled_messages WHERE id = $1 AND user_id = $2', [
      req.params.id,
      req.user.id,
    ]);
    if (!removed) return fail(res, 404, 'That scheduled message is gone.');
    res.json({ ok: true });
  });

  router.get('/me', async (req, res) => {
    const user = await userByToken(readToken(req));
    if (!user) return fail(res, 401, 'You are signed out.');
    const row = await one(
      'SELECT email, email_verified, pending_email FROM users WHERE id = $1',
      [user.id],
    );
    res.json({
      user: {
        ...user,
        email: row?.email ?? null,
        emailVerified: Boolean(row?.email_verified),
        pendingEmail: row?.pending_email ?? null,
      },
    });
  });

  // Hide the Get started checklist for this account, on every device. The
  // browser also keeps a local flag, so the click is instant and survives an
  // offline moment.
  router.post('/me/onboarding/dismiss', requireAuth, async (req, res) => {
    await run('UPDATE users SET onboarding_dismissed_at = $1 WHERE id = $2', [
      now(),
      req.user.id,
    ]);
    res.json({ ok: true });
  });

  /** A new address needs the current password, then a code sent to it. */
  router.post('/me/email', requireAuth, async (req, res) => {
    if (!rateLimit(`email-change:${req.user.id}`, 5, 15 * 60_000)) {
      return fail(res, 429, 'Too many email changes. Wait a few minutes.');
    }
    const row = await one('SELECT * FROM users WHERE id = $1', [req.user.id]);
    if (!row) return fail(res, 401, 'You are signed out.');
    if (!verifyPassword(String(req.body?.password ?? '').slice(0, 200), row.password_hash)) {
      return fail(res, 401, 'Wrong password.');
    }

    const email = String(req.body?.email ?? '').trim().toLowerCase();
    if (!EMAIL_RE.test(email) || email.length > 254) {
      return fail(res, 400, 'Enter a real email address.');
    }
    if (row.email && row.email_verified && email === String(row.email).toLowerCase()) {
      return fail(res, 400, 'That is already your email.');
    }
    const taken = await one('SELECT 1 AS taken FROM users WHERE lower(email) = $1 AND id <> $2', [
      email,
      row.id,
    ]);
    if (taken) return fail(res, 409, 'That email is already used.');

    // A stolen signed-in session must not move the recovery address on its own.
    if (row.totp_enabled) {
      const code = String(req.body?.code ?? '');
      if (!code) return fail(res, 400, 'Type your authenticator code.');
      if (!(await acceptSecondFactor(row, code))) {
        return fail(res, 401, 'That authenticator code is wrong.');
      }
    }

    await run('UPDATE users SET pending_email = $1 WHERE id = $2', [email, row.id]);
    const sent = await sendEmailCode(row, email);
    if (!sent.ok) {
      await run('UPDATE users SET pending_email = NULL WHERE id = $1', [row.id]);
      return fail(res, 502, 'We could not send the email. Try again in a minute.');
    }
    res.json({
      ok: true,
      pendingEmail: email,
      ...(process.env.COVE_EMAIL_DEBUG === '1' && !mailConfigured() ? { debugCode: sent.code } : {}),
    });
  });

  router.post('/me/email/resend', requireAuth, async (req, res) => {
    const row = await one('SELECT * FROM users WHERE id = $1', [req.user.id]);
    if (!row?.pending_email) return fail(res, 400, 'Start with a new address first.');
    if (!rateLimit(`email-resend:${row.id}`, 3, 10 * 60_000)) {
      return fail(res, 429, 'Wait a few minutes before asking for another code.');
    }
    const sent = await sendEmailCode(row, row.pending_email);
    if (!sent.ok) return fail(res, 502, 'We could not send the email. Try again in a minute.');
    res.json({
      ok: true,
      pendingEmail: row.pending_email,
      ...(process.env.COVE_EMAIL_DEBUG === '1' && !mailConfigured() ? { debugCode: sent.code } : {}),
    });
  });

  router.delete('/me/email', requireAuth, async (req, res) => {
    await run('UPDATE users SET pending_email = NULL WHERE id = $1', [req.user.id]);
    await run('DELETE FROM email_codes WHERE user_id = $1', [req.user.id]);
    res.json({ ok: true });
  });

  router.post('/me/email/verify', requireAuth, async (req, res) => {
    if (!rateLimit(`email-verify:${req.user.id}`, 20, 10 * 60_000)) {
      return fail(res, 429, 'Too many tries. Wait a few minutes.');
    }
    const code = String(req.body?.code ?? '').replace(/\s+/g, '');
    if (!/^\d{6}$/.test(code)) return fail(res, 400, 'Type the 6-digit code.');

    const row = await one('SELECT * FROM users WHERE id = $1', [req.user.id]);
    if (!row?.pending_email) return fail(res, 400, 'Start with a new address first.');
    const saved = await one('SELECT * FROM email_codes WHERE user_id = $1', [row.id]);
    if (!saved || saved.expires_at < now()) return fail(res, 400, 'That code expired. Send a new one.');
    if (saved.attempts >= 6) return fail(res, 429, 'Too many wrong codes. Send a new one.');

    const given = Buffer.from(emailCodeHash(row.id, row.pending_email, code));
    const good = [saved.code_hash, ...(saved.extra_hashes ?? [])].some((savedHash) => {
      const want = Buffer.from(String(savedHash));
      return given.length === want.length && crypto.timingSafeEqual(given, want);
    });
    if (!good) {
      await run('UPDATE email_codes SET attempts = attempts + 1 WHERE user_id = $1', [row.id]);
      return fail(res, 400, 'That code did not work.');
    }

    const email = String(row.pending_email).toLowerCase();
    const taken = await one('SELECT 1 AS taken FROM users WHERE lower(email) = $1 AND id <> $2', [
      email,
      row.id,
    ]);
    if (taken) {
      await run('UPDATE users SET pending_email = NULL WHERE id = $1', [row.id]);
      return fail(res, 409, 'That email was just used by another account.');
    }

    await tx(async (client) => {
      await client.query(
        'UPDATE users SET email = $1, email_verified = TRUE, pending_email = NULL WHERE id = $2',
        [email, row.id],
      );
      await client.query('DELETE FROM email_codes WHERE user_id = $1', [row.id]);
      await client.query('DELETE FROM password_resets WHERE user_id = $1', [row.id]);
    });

    const oldEmail = row.email && row.email_verified ? row.email : null;
    if (oldEmail) {
      const notice = emailChangedEmail(oldEmail, email);
      void sendMail({ to: oldEmail, subject: 'Your Cove email changed', ...notice }).then((sent) => {
        if (!sent.ok) console.error('[mail] email change notice was not sent:', sent.error);
      });
    }
    res.json({
      user: {
        ...publicUser(row),
        email,
        emailVerified: true,
        pendingEmail: null,
      },
    });
  });

  /** A signed-in password change keeps this device, and signs out the rest. */
  router.post('/me/password', requireAuth, async (req, res) => {
    if (!rateLimit(`password-change:${req.user.id}`, 8, 15 * 60_000)) {
      return fail(res, 429, 'Too many tries. Wait a few minutes.');
    }
    const row = await one('SELECT * FROM users WHERE id = $1', [req.user.id]);
    if (!row) return fail(res, 401, 'You are signed out.');
    const current = String(req.body?.currentPassword ?? '');
    const next = String(req.body?.newPassword ?? '');
    if (!verifyPassword(current.slice(0, 200), row.password_hash)) {
      return fail(res, 401, 'Wrong current password.');
    }
    if (next.length < 8) return fail(res, 400, 'The new password must be at least 8 characters.');
    if (next.length > 200) return fail(res, 400, 'The new password is too long.');
    if (verifyPassword(next, row.password_hash)) {
      return fail(res, 400, 'Pick a password you have not used here.');
    }
    if (row.totp_enabled) {
      const code = String(req.body?.code ?? '');
      if (!code) return fail(res, 400, 'Type your authenticator code.');
      if (!(await acceptSecondFactor(row, code))) {
        return fail(res, 401, 'That authenticator code is wrong.');
      }
    }

    await changePasswordAndRevoke(row.id, next, { keepSessionToken: req.sessionToken });
    // The other devices lose their session row and their open socket. This
    // device keeps both, because this is the person who made the change.
    closeUserSockets(row.id, 'password changed', { keepToken: req.sessionToken });
    void postEveryPeer('/internal/revoke-user', {
      userId: row.id,
      keepToken: req.sessionToken,
    }).catch(() => undefined);

    if (row.email && row.email_verified) {
      const notice = passwordChangedEmail();
      void sendMail({ to: row.email, subject: 'Your Cove password changed', ...notice }).then(
        (sent) => {
          if (!sent.ok) console.error('[mail] password change notice was not sent:', sent.error);
        },
      );
    }
    res.json({ ok: true });
  });

  // The settings page shows how many unused codes are saved, never the codes.
  router.get('/me/recovery-codes', requireAuth, async (req, res) => {
    const status = await one(
      `SELECT COUNT(*)::int AS count, MAX(created_at) AS created_at
         FROM account_recovery_codes WHERE user_id = $1`,
      [req.user.id],
    );
    res.json({ count: Number(status?.count ?? 0), createdAt: status?.created_at ?? null });
  });

  // Codes are shown once. Replacing a set needs the current password, and the
  // authenticator too when two-factor is on.
  router.post('/me/recovery-codes', requireAuth, async (req, res) => {
    if (!rateLimit(`recovery-codes:${req.user.id}`, 5, 15 * 60_000)) {
      return fail(res, 429, 'Too many tries. Wait a few minutes.');
    }
    const row = await one('SELECT * FROM users WHERE id = $1', [req.user.id]);
    if (!row) return fail(res, 401, 'You are signed out.');
    if (!verifyPassword(String(req.body?.password ?? '').slice(0, 200), row.password_hash)) {
      return fail(res, 401, 'Wrong password.');
    }
    if (row.totp_enabled) {
      const code = String(req.body?.code ?? '');
      if (!code) return fail(res, 400, 'Type your authenticator code.');
      if (!(await acceptSecondFactor(row, code))) {
        return fail(res, 401, 'That authenticator code is wrong.');
      }
    }

    const codes = recoveryCodes();
    const createdAt = now();
    await tx(async (client) => {
      await client.query('DELETE FROM account_recovery_codes WHERE user_id = $1', [row.id]);
      for (const code of codes) {
        await client.query(
          'INSERT INTO account_recovery_codes (user_id, code_hash, created_at) VALUES ($1, $2, $3)',
          [row.id, hashRecovery(code), createdAt],
        );
      }
    });
    res.json({ codes, createdAt });
  });

  router.get('/config', (req, res) => {
    const desktop = desktopVersionOf(req);
    res.json({
      turnstileSiteKey: turnstileEnabled() ? turnstileSiteKey() : '',
      siteOrigin: process.env.SITE_ORIGIN || null,
      supportEmail: SUPPORT_EMAIL,
      operatorName: OPERATOR_NAME,
      emailSignup: emailSignupOn(),
      desktopVersion: installer().version,
      desktopMinimum: DESKTOP_MINIMUM,
      downloadUrl: '/download/windows',
      // Old shells do not report a usable version to the page. Their own user
      // agent still names the build, so an already signed-in window can show
      // the update banner too.
      desktopOutdated: Boolean(desktop && versionOlder(desktop, DESKTOP_MINIMUM)),
    });
  });

  // The same limits the server enforces, so the client can show them.
  router.get('/names/policy', (_req, res) => res.json(NAME_POLICY));

  router.get('/rtc-config', requireAuth, async (_req, res) => {
    try {
      res.json(await cachedIceServers());
    } catch (error) {
      console.error('[rtc]', error);
      res.json({ iceServers: [], provider: 'none' });
    }
  });

  /* ---------------------------------------------------------------- images */

  const chatMedia = (kind) => kind === 'message' || kind === 'video' || kind === 'file';

  /** The exact byte cap for one upload kind and plan, checked before reading. */
  function mediaCap(kind, plan) {
    const chatLimit = chatMedia(kind) ? planUploadBytes(plan) : MAX_IMAGE;
    const limitMb = Math.round(chatLimit / (1024 * 1024));
    if (kind === 'emoji') return { bytes: 512 * 1024, error: 'Keep an emoji under 512 KB.' };
    if (kind === 'video') {
      return {
        bytes: Math.min(MAX_VIDEO, chatLimit),
        error: `That video is too large. Keep it under ${Math.min(8, limitMb)} MB.`,
      };
    }
    if (kind === 'file') {
      return { bytes: chatLimit, error: `That file is too large. Keep it under ${limitMb} MB.` };
    }
    return { bytes: chatLimit, error: `That image is too large. Keep it under ${limitMb} MB.` };
  }

  /** A download name that cannot break the header or the file system. */
  function attachmentHeader(name) {
    const clean = String(name ?? 'file')
      .replace(/[\r\n"\\/]/g, '')
      .trim()
      .slice(0, 120) || 'file';
    const ascii = clean.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
    return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(clean)}`;
  }

  // Raw image bytes, not JSON: the body limit here is only for this route.
  router.post(
    '/media',
    requireAuth,
    // Check the budget, kind and size cap BEFORE reading any bytes. The raw
    // reader then uses the exact cap for this account and this kind.
    (req, res, next) => {
      if (!rateLimit(`media:${req.user.id}`, 20, 60 * 60_000)) {
        return fail(res, 429, 'Too many uploads. Try again later.');
      }
      const kind = String(req.query.kind ?? '');
      if (!IMAGE_KINDS.has(kind)) {
        return fail(
          res,
          400,
          'Pick avatar, banner, icon, background, message, video, file or emoji.',
        );
      }
      const limit = mediaCap(kind, req.user.plan);
      const stated = Number(req.headers['content-length'] ?? 0);
      if (Number.isFinite(stated) && stated > limit.bytes) {
        return fail(res, 413, limit.error);
      }
      req.mediaKind = kind;
      return express.raw({ type: () => true, limit: limit.bytes })(req, res, (error) => {
        if (!error) return next();
        if (error?.type === 'entity.too.large' || error?.status === 413) {
          return fail(res, 413, limit.error);
        }
        return next(error);
      });
    },
    async (req, res) => {
      const kind = req.mediaKind ?? String(req.query.kind ?? '');
      const body = Buffer.isBuffer(req.body) ? req.body : null;
      if (!body || body.length === 0) return fail(res, 400, 'Send a file.');

      // A chat picture or file follows the plan. A profile picture or a server
      // icon keeps the free limit, so a paid account cannot store a 30 MB face.
      const chatLimit = chatMedia(kind) ? planUploadBytes(req.user.plan) : MAX_IMAGE;
      const limitMb = Math.round(chatLimit / (1024 * 1024));

      // The bytes decide the type, never the file name.
      if (kind === 'video') {
        if (body.length > Math.min(MAX_VIDEO, chatLimit)) {
          return fail(res, 413, `That video is too large. Keep it under ${Math.min(8, limitMb)} MB.`);
        }
        const mime = videoMime(body);
        if (!mime) return fail(res, 415, 'Use an MP4 or WebM video.');
        const id = crypto.randomUUID();
        await saveMedia({ id, ownerId: req.user.id, kind, mime, bytes: body, createdAt: now() });
        res.status(201).json({ media: { id, url: `/api/media/${id}`, mime } });
        return;
      }

      // A custom emoji is small on purpose: it sits in a line of text, and a
      // server can hold many of them.
      if (kind === 'emoji') {
        if (body.length > 512 * 1024) {
          return fail(res, 413, 'Keep an emoji under 512 KB.');
        }
        const mime = imageMime(body);
        if (!mime) return fail(res, 415, 'Use a PNG, JPEG, WebP or GIF image.');
        const id = crypto.randomUUID();
        await saveMedia({ id, ownerId: req.user.id, kind, mime, bytes: body, createdAt: now() });
        res.status(201).json({ media: { id, url: `/api/media/${id}`, mime } });
        return;
      }

      if (kind === 'file') {
        if (body.length > chatLimit) {
          return fail(res, 413, `That file is too large. Keep it under ${limitMb} MB.`);
        }
        const raw = String(req.query.name ?? '')
          .replace(/[\u0000-\u001f\u007f]/g, '')
          .replace(/[\\/]/g, ' ')
          .trim()
          .slice(0, 120);
        const id = crypto.randomUUID();
        const mime = 'application/octet-stream';
        await saveMedia({
          id,
          ownerId: req.user.id,
          kind,
          mime,
          bytes: body,
          createdAt: now(),
          name: raw || 'file',
        });
        res.status(201).json({ media: { id, url: `/api/media/${id}`, mime, name: raw || 'file', size: body.length } });
        return;
      }

      if (body.length > chatLimit) {
        return fail(res, 413, `That image is too large. Keep it under ${limitMb} MB.`);
      }
      const mime = imageMime(body);
      if (!mime) return fail(res, 415, 'Use a PNG, JPEG, WebP or GIF image.');

      const id = crypto.randomUUID();
      await saveMedia({ id, ownerId: req.user.id, kind, mime, bytes: body, createdAt: now() });
      // One live image per person per kind: drop the ones this replaces. A
      // picture or a clip in a chat is different — the older ones stay
      // readable. Bot pictures and server icons are also kept: their kind is
      // shared by every bot or server the owner has, so pruning here would
      // break another bot's picture or another server's icon. The daily media
      // prune removes the old one once nothing points at it.
      if (
        kind !== 'message' &&
        kind !== 'file' &&
        kind !== 'icon' &&
        kind !== 'background' &&
        kind !== 'bot-avatar' &&
        kind !== 'bot-banner' &&
        kind !== 'emoji'
      ) {
        await run('DELETE FROM media WHERE owner_id = $1 AND kind = $2 AND id <> $3', [
          req.user.id,
          kind,
          id,
        ]);
      }
      res.status(201).json({ media: { id, url: `/api/media/${id}`, mime } });
    },
  );

  // The random id is the key, like an unguessable link. A year of cache is fine
  // because a new upload gets a new id.
  router.get('/media/:id', async (req, res) => {
    if (!UUID.test(req.params.id)) return fail(res, 404, 'No such file.');
    const row = await one('SELECT mime, bytes, url, kind, owner_id, name FROM media WHERE id = $1', [
      req.params.id,
    ]);
    if (!row) return fail(res, 404, 'No such file.');
    // A picture or clip sent in a chat is private: a signed-out visitor who
    // guesses the id must not read it. Faces, banners and icons stay public so
    // an <img> on the landing page still works. An older upload may carry a
    // plain image kind by mistake; a message that points at it still makes it
    // private.
    const sent = chatMedia(row.kind)
      ? null
      : await one(
          'SELECT 1 AS ok FROM messages WHERE media_id = $1 OR $1 = ANY(media_ids) UNION ALL SELECT 1 FROM dm_messages WHERE media_id = $1 OR $1 = ANY(media_ids) LIMIT 1',
          [req.params.id],
        );
    const privateOne = chatMedia(row.kind) || Boolean(sent);
    if (privateOne) {
      const viewer = await userByToken(readToken(req));
      if (!viewer) return fail(res, 401, 'Sign in first.');
      // Being signed in is not enough: the viewer must be in the channel or the
      // conversation that holds this picture, or know someone who is.
      const channel = await one(
        'SELECT c.id, c.guild_id FROM messages m JOIN channels c ON c.id = m.channel_id WHERE m.media_id = $1 OR $1 = ANY(m.media_ids) LIMIT 1',
        [req.params.id],
      );
      const dm = await one(
        `SELECT 1 AS ok FROM dm_messages m JOIN dms d ON d.id = m.dm_id
          WHERE (m.media_id = $1 OR $1 = ANY(m.media_ids))
            AND (EXISTS (SELECT 1 FROM dm_members dm WHERE dm.dm_id = d.id AND dm.user_id = $2)
                 OR d.user_a = $2 OR d.user_b = $2)
          LIMIT 1`,
        [req.params.id, viewer.id],
      );
      if (channel) {
        // Membership is not enough: the channel may be hidden from this member.
        const seen = await channelAccess(channel.id, channel.guild_id, viewer.id, 'viewChannel');
        if (!seen.ok) return fail(res, 403, 'Not yours to see.');
      } else if (!dm && row.owner_id !== viewer.id) {
        // Not sent in a chat and not the uploader: nobody else may look.
        return fail(res, 403, 'Not yours to see.');
      }
    }
    // A custom emoji belongs to one server. A signed-out visitor and a person
    // outside that server must not read it.
    if (row.kind === 'emoji') {
      const viewer = await userByToken(readToken(req));
      if (!viewer) return fail(res, 401, 'Sign in first.');
      const member = await one(
        `SELECT 1 AS ok FROM guild_emojis e
           JOIN guild_members m ON m.guild_id = e.guild_id
          WHERE e.media_id = $1 AND m.user_id = $2`,
        [req.params.id, viewer.id],
      );
      if (!member) return fail(res, 403, 'Not yours to see.');
    }
    // A chat picture and a custom emoji are private, so a shared cache must
    // not keep them.
    const privateMedia = privateOne || row.kind === 'emoji';
    // The checks above are done. Only now may the bytes leave the bucket.
    if (row.url) {
      // The bucket is private, so the server reads the object and passes it on.
      // Nothing is ever linked to directly.
      const wanted = String(req.headers.range ?? '');
      const object = await getObject(row.url, { range: wanted || undefined });
      if (!object.ok) {
        if (object.status === 404) return fail(res, 404, 'No such file.');
        return fail(res, 502, 'The picture store did not answer.');
      }
      res.status(object.status === 206 ? 206 : 200);
      res.setHeader('Content-Type', row.mime);
      res.setHeader(
        'Cache-Control',
        privateMedia ? 'private, max-age=86400' : 'public, max-age=31536000, immutable',
      );
      res.setHeader('Content-Disposition', row.kind === 'file' ? attachmentHeader(row.name) : 'inline');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      res.setHeader('Accept-Ranges', 'bytes');
      if (object.contentLength) res.setHeader('Content-Length', object.contentLength);
      if (object.contentRange) res.setHeader('Content-Range', object.contentRange);
      if (!object.body) {
        res.end();
        return;
      }
      // A client that leaves early must not keep the bucket stream open.
      res.on('close', () => {
        void object.body.cancel?.().catch(() => undefined);
      });
      object.body.pipeTo(
        new WritableStream({
          write(chunk) {
            res.write(chunk);
          },
          close() {
            res.end();
          },
          abort() {
            res.end();
          },
        }),
      ).catch(() => res.end());
      return;
    }

    const bytes = row.bytes;
    if (!bytes) return fail(res, 404, 'No such file.');
    res.setHeader('Content-Type', row.mime);
    res.setHeader(
      'Cache-Control',
      privateMedia ? 'private, max-age=86400' : 'public, max-age=31536000, immutable',
    );
    res.setHeader('Content-Disposition', row.kind === 'file' ? attachmentHeader(row.name) : 'inline');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Accept-Ranges', 'bytes');

    // A video player asks for pieces of the file. Without this, seeking a clip
    // does not work and some browsers refuse to start it at all.
    const range = String(req.headers.range ?? '');
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (match && bytes?.length) {
      const total = bytes.length;
      let start = match[1] ? Number(match[1]) : 0;
      let end = match[2] ? Number(match[2]) : total - 1;
      if (!match[1] && match[2]) {
        start = Math.max(0, total - Number(match[2]));
        end = total - 1;
      }
      if (Number.isFinite(start) && Number.isFinite(end) && start <= end && start < total) {
        end = Math.min(end, total - 1);
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
        res.setHeader('Content-Length', String(end - start + 1));
        res.end(bytes.subarray(start, end + 1));
        return;
      }
      res.status(416).setHeader('Content-Range', `bytes */${total}`);
      res.end();
      return;
    }

    res.send(bytes);
  });

  /* -------------------------------------------------------------- bootstrap */

  /** The newest page of one channel, shaped like GET /channels/:id/messages. */
  async function initialChannelPage(target, userId) {
    try {
      const rows = await recentChannelPage(target.channel.id, 50);
      const page = await shapeChannelPage(
        rows,
        { id: target.channel.id, guild_id: target.guild.id },
        userId,
        50,
        deps,
      );
      return { channelId: target.channel.id, ...page };
    } catch (error) {
      // A broken first page must not stop the rest of the app from loading.
      console.error('[bootstrap] initial channel page:', error?.message ?? error);
      return null;
    }
  }

  router.get('/bootstrap', requireAuth, async (req, res) => {
    const userId = req.user.id;
    const guildRows = await all(
      'SELECT guild_id FROM guild_members WHERE user_id = $1 ORDER BY joined_at',
      [userId],
    );
    // The server payloads and the small account reads do not need each other.
    // Start them together, so a first load waits for one round instead of one
    // round per server plus one per table.
    const [guilds, readRows, prefRows, account, savedRows, savedDmRows] = await Promise.all([
      Promise.all(guildRows.map((row) => guildPayload(row.guild_id, userId))).then((list) =>
        list.filter(Boolean),
      ),
      all('SELECT channel_id, last_read_at FROM reads WHERE user_id = $1', [userId]),
      all('SELECT guild_id, channel_id, level FROM notification_prefs WHERE user_id = $1', [
        userId,
      ]),
      one(
        `SELECT created_at, invite_shared_at, appearance, server_layout,
                (EXISTS (SELECT 1 FROM messages WHERE author_id = $1)
                 OR EXISTS (SELECT 1 FROM dm_messages WHERE author_id = $1)) AS sent
           FROM users WHERE id = $1`,
        [userId],
      ),
      all('SELECT message_id FROM saved_messages WHERE user_id = $1', [userId]),
      all('SELECT dm_message_id FROM saved_dm_messages WHERE user_id = $1', [userId]),
    ]);

    const channelIds = guilds.flatMap((guild) => guild.channels.map((channel) => channel.id));
    // Only channels this member may still see. A read marker for a channel
    // that became private must not travel to the browser.
    const visibleChannels = new Set(channelIds);
    const readState = {};
    for (const row of readRows) {
      if (visibleChannels.has(row.channel_id)) readState[row.channel_id] = row.last_read_at;
    }

    // Pick the channel whose first page travels with this response. A deep link
    // names its channel; otherwise use the channel the app opens by default.
    // DM and Friends pages send `messages=0` and skip this read.
    const requestedChannel = UUID.test(String(req.query.channel ?? ''))
      ? String(req.query.channel)
      : null;
    const wantsPage = String(req.query.messages ?? '') !== '0';
    let pageTarget = null;
    if (wantsPage) {
      let requestedKnown = false;
      if (requestedChannel) {
        for (const guild of guilds) {
          const channel = guild.channels.find((one) => one.id === requestedChannel);
          if (!channel) continue;
          requestedKnown = true;
          if (channel.type === 'text') pageTarget = { guild, channel };
          break;
        }
      }
      // A hidden or missing link falls back to the default first text channel,
      // because that is the channel the app will open instead.
      if (!pageTarget && !requestedKnown) {
        for (const guild of guilds) {
          const channel = guild.channels.find((one) => one.type === 'text');
          if (!channel) continue;
          pageTarget = { guild, channel };
          break;
        }
      }
    }

    const [metaRows, initialMessages] = await Promise.all([
      channelIds.length
        ? all(
            `SELECT channel_id, MAX(created_at) AS last FROM messages
              WHERE channel_id = ANY($1::text[]) GROUP BY channel_id`,
            [channelIds],
          )
        : Promise.resolve([]),
      pageTarget ? initialChannelPage(pageTarget, userId) : Promise.resolve(null),
    ]);
    const channelMeta = {};
    for (const row of metaRows) channelMeta[row.channel_id] = row.last;

    // The browser needs the same notice choices the server uses for a push, so
    // a muted channel is quiet in the tab too. Only current servers and channels
    // travel; a stale row cannot leak a name.
    const notificationPrefs = { guilds: {}, channels: {} };
    for (const row of prefRows) {
      if (!guilds.some((guild) => guild.id === row.guild_id)) continue;
      if (row.channel_id) {
        if (visibleChannels.has(row.channel_id)) notificationPrefs.channels[row.channel_id] = row.level;
      } else {
        notificationPrefs.guilds[row.guild_id] = row.level;
      }
    }

    const operatorName = (process.env.OPERATOR_USERNAME || 'hunter').toLowerCase();

    // One active row per person per day. The unique row is the lock, so a
    // page reload cannot count twice. A person who made the account on an
    // earlier day and comes back counts as a return.
    void bumpOnce('active', onceKey(userId, dayKey())).then((firstToday) => {
      if (firstToday && account?.created_at && dayKey(account.created_at) < dayKey()) {
        void bump('return');
      }
    });

    // The signed-in person may see their own email, but the Stripe ids stay
    // on the server. No client code reads them.
    const self = { ...req.user };
    delete self.stripeCustomerId;
    delete self.stripeSubscriptionId;
    delete self.appearance;
    delete self.server_layout;
    const visibleGuildIds = new Set(guilds.map((guild) => guild.id));

    res.json({
      user: {
        ...self,
        joinedAt: account?.created_at ?? null,
        hasSentMessage: Boolean(account?.sent),
        hasInvited: Boolean(account?.invite_shared_at),
        isOperator: req.user.username === operatorName,
      },
      guilds,
      readState,
      channelMeta,
      initialMessages,
      notificationPrefs,
      savedIds: [
        ...savedRows.map((row) => row.message_id),
        ...savedDmRows.map((row) => row.dm_message_id),
      ],
      appearance: parseAppearance(account?.appearance),
      serverLayout: parseServerLayout(account?.server_layout, { guildIds: visibleGuildIds }),
      siteOrigin: process.env.SITE_ORIGIN || null,
    });
  });

  /* ------------------------------------------------------------------ users */

  // A copied or shared link is the action the checklist means. Opening the
  // dialog alone is not enough, and the automatic invite of a new server does
  // not count.
  router.post('/invites/shared', requireAuth, async (req, res) => {
    const at = Date.now();
    await run('UPDATE users SET invite_shared_at = COALESCE(invite_shared_at, $1) WHERE id = $2', [
      at,
      req.user.id,
    ]);
    res.json({ ok: true, at });
  });

  // Appearance and server folders are account settings, not device settings.
  // They travel to the Windows app, the web app and a phone on the next load.
  router.put('/account/appearance', requireAuth, async (req, res) => {
    if (!rateLimit(`appearance:${req.user.id}`, 120, 60_000))
      return fail(res, 429, 'Slow down a moment.');
    const appearance = cleanAppearance(req.body?.appearance);
    if (!appearance) return fail(res, 400, 'That theme is not valid.');
    await run('UPDATE users SET appearance = $1 WHERE id = $2', [
      JSON.stringify(appearance),
      req.user.id,
    ]);
    res.json({ appearance });
  });

  router.put('/account/server-layout', requireAuth, async (req, res) => {
    if (!rateLimit(`server-layout:${req.user.id}`, 120, 60_000))
      return fail(res, 429, 'Slow down a moment.');
    if (!req.body?.serverLayout || typeof req.body.serverLayout !== 'object')
      return fail(res, 400, 'That server layout is not valid.');
    const rows = await all('SELECT guild_id FROM guild_members WHERE user_id = $1', [req.user.id]);
    const serverLayout = cleanServerLayout(req.body.serverLayout, {
      guildIds: new Set(rows.map((row) => row.guild_id)),
    });
    if (!serverLayout) return fail(res, 400, 'That server layout is not valid.');
    await run('UPDATE users SET server_layout = $1 WHERE id = $2', [
      JSON.stringify(serverLayout),
      req.user.id,
    ]);
    res.json({ serverLayout });
  });

  router.patch('/me', requireAuth, async (req, res) => {
    const status = String(req.body?.status ?? '');
    if (String(req.body?.displayName ?? '').trim() !== '') {
      const checked = cleanDisplayName(req.body.displayName);
      if (!checked.ok) return fail(res, 400, checked.error);
      await run('UPDATE users SET display_name = $1 WHERE id = $2', [checked.value, req.user.id]);
    }
    if (['online', 'idle', 'dnd', 'invisible'].includes(status)) {
      await run('UPDATE users SET status = $1 WHERE id = $2', [status, req.user.id]);
    }
    const accent = String(req.body?.accent ?? '');
    if (AVATAR_COLORS.includes(accent)) {
      await run('UPDATE users SET accent = $1 WHERE id = $2', [accent, req.user.id]);
    }
    if (typeof req.body?.bio === 'string') {
      await run('UPDATE users SET bio = $1 WHERE id = $2', [clean(req.body.bio, 190) || null, req.user.id]);
    }
    if ('customStatusText' in (req.body ?? {}) || 'customStatusEmoji' in (req.body ?? {})) {
      const beforeStatus = await one(
        'SELECT custom_status_text, custom_status_emoji FROM users WHERE id = $1',
        [req.user.id],
      );
      const cleanStatus = cleanCustomStatus(
        'customStatusText' in req.body ? req.body.customStatusText : beforeStatus?.custom_status_text,
        'customStatusEmoji' in req.body ? req.body.customStatusEmoji : beforeStatus?.custom_status_emoji,
      );
      await run(
        'UPDATE users SET custom_status_text = $1, custom_status_emoji = $2 WHERE id = $3',
        [cleanStatus.text || null, cleanStatus.emoji || null, req.user.id],
      );
    }
    for (const [field, column] of [
      ['avatarMediaId', 'avatar_media_id'],
      ['bannerMediaId', 'banner_media_id'],
      ['backgroundMediaId', 'background_media_id'],
    ]) {
      if (!req.body || !(field in req.body)) continue;
      const value = req.body[field];
      const before = await one(`SELECT ${column} AS id FROM users WHERE id = $1`, [req.user.id]);
      if (value === null || value === '') {
        await run(`UPDATE users SET ${column} = NULL WHERE id = $1`, [req.user.id]);
      } else {
        if (typeof value !== 'string' || !UUID.test(value)) {
          return fail(res, 400, 'That image is not valid.');
        }
        if (!(await ownsMedia(value, req.user.id))) return fail(res, 400, 'That image is not yours.');
        // The kind keeps an emoji or a chat picture out of a face or banner:
        // those uploads read only for members of a server, so the face would
        // break for everyone else.
        const wanted =
          field === 'avatarMediaId' ? 'avatar' : field === 'bannerMediaId' ? 'banner' : 'background';
        const image = await one('SELECT kind FROM media WHERE id = $1 AND owner_id = $2', [
          value,
          req.user.id,
        ]);
        if (image?.kind !== wanted) return fail(res, 400, 'That picture is not for this spot.');
        await run(`UPDATE users SET ${column} = $1 WHERE id = $2`, [value, req.user.id]);
      }

      // A replaced or removed background leaves the account. Delete both the
      // row and the stored object now; if the bucket refuses, the daily prune
      // still sees the row because nothing points at it any more.
      if (field === 'backgroundMediaId' && before?.id && before.id !== value) {
        const old = await one(
          "SELECT id, url FROM media WHERE id = $1 AND owner_id = $2 AND kind = 'background'",
          [before.id, req.user.id],
        );
        if (old) {
          try {
            await forgetMediaObject(old);
            await run('DELETE FROM media WHERE id = $1', [old.id]);
          } catch {
            // The prune gets it next run; the account already points away.
          }
        }
      }
    }
    const row = await one('SELECT * FROM users WHERE id = $1', [req.user.id]);
    const user = publicUser(row);
    await sendToPeers(req.user.id, { type: 'user:update', user });
    sendToUser(req.user.id, { type: 'user:update', user });
    res.json({ user });
  });

  // The numbers come from the tables, not from the in-memory limiter, so a
  // restart does not reset them.
  router.get('/limits', requireAuth, async (req, res) => {
    const at = Date.now();
    const [reportRow, contactRow, mediaRow, messageRow] = await Promise.all([
      one('SELECT COUNT(*)::int AS n FROM reports WHERE reporter_id = $1 AND created_at > $2', [
        req.user.id,
        at - 60 * 60_000,
      ]),
      one('SELECT COUNT(*)::int AS n FROM contact_messages WHERE user_id = $1 AND created_at > $2', [
        req.user.id,
        at - 24 * 60 * 60_000,
      ]),
      one('SELECT COUNT(*)::int AS n FROM media WHERE owner_id = $1 AND created_at > $2', [
        req.user.id,
        at - 60 * 60_000,
      ]),
      one('SELECT COUNT(*)::int AS n FROM messages WHERE author_id = $1 AND created_at > $2', [
        req.user.id,
        at - 60_000,
      ]),
    ]);

    const window = (id, label, used, limit, period) => ({
      id,
      label,
      used: Math.min(Math.max(Number(used ?? 0), 0), limit),
      limit,
      period,
    });

    res.json({
      windows: [
        // The message guard is 12 in ten seconds, which is 72 a minute.
        window('messages', 'Messages sent', messageRow?.n, 72, 'minute'),
        window('reports', 'Reports sent', reportRow?.n, 5, 'hour'),
        window('media', 'Pictures and files uploaded', mediaRow?.n, 20, 'hour'),
        window('contact', 'Messages to the operator', contactRow?.n, 3, 'day'),
      ],
    });
  });


  /* ------------------------------------------------------------ two factor auth */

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
    await run('UPDATE users SET totp_secret = $1, totp_enabled = false, recovery_codes = $2 WHERE id = $3', [
      secret,
      JSON.stringify(codes.map(hashRecovery)),
      row.id,
    ]);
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
    if (!verifyTotp(row.totp_secret, String(req.body?.code ?? '')))
      return fail(res, 400, 'That code is wrong.');
    await run('UPDATE users SET totp_enabled = true WHERE id = $1', [row.id]);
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
