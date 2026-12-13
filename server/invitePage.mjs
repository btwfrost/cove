// The page a person opens from an email invitation. Written on the server, so
// it reads without JavaScript and carries the server name as its title.
import { one } from './db.mjs';
import { page } from './pages.mjs';

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const CSS = `
      .invite-box {
        max-width: 30rem; border: 1px solid #1b2433; border-radius: 18px;
        background: #0e131d; padding: 1.4rem 1.5rem; margin: 1.2rem 0;
      }
      .invite-box h1 { margin: 0 0 0.35rem; font-size: 1.5rem; }
      .invite-go {
        display: inline-block; margin-top: 0.6rem;
        font-weight: 600; font-size: 0.95rem; text-decoration: none;
        color: #05221b; background: #3ee0bb; border-radius: 999px;
        padding: 0.6rem 1.1rem;
      }
      .invite-go:hover { background: #6ceacb; color: #05221b; }
      .invite-small { margin: 0.9rem 0 0; font-size: 0.8rem; color: #64748b; }
      .invite-small a { color: #7dd3c7; }
`;

export async function invitePage(code) {
  const clean = String(code ?? '');
  const row = /^[a-f0-9]{16,64}$/i.test(clean)
    ? await one(
        `SELECT e.accepted_at, g.name, u.display_name AS inviter
           FROM email_invites e
           JOIN guilds g ON g.id = e.guild_id
           LEFT JOIN users u ON u.id = e.invited_by
          WHERE e.code = $1`,
        [clean],
      )
    : null;

  if (!row || row.accepted_at) {
    return page({
      path: `/invite/${encodeURIComponent(clean)}`,
      title: 'This invitation is gone — Cove',
      description: 'This invitation link has already been used or no longer exists.',
      robots: 'noindex, nofollow',
      css: CSS,
      body: `
      <h1>This invitation is gone</h1>
      <p class="lede">
        The link was used already, or the invitation was cancelled. Ask the person who
        invited you for a new one.
      </p>
      <p><a class="invite-go" href="/servers">Browse public servers</a></p>
`,
    });
  }

  const name = escapeHtml(row.name);
  const inviter = escapeHtml(row.inviter ?? 'A member');
  const link = `/app?emailInvite=${encodeURIComponent(clean)}`;
  const register = `/app?mode=register&emailInvite=${encodeURIComponent(clean)}`;

  return page({
    path: `/invite/${encodeURIComponent(clean)}`,
    title: `Join ${escapeHtml(row.name)} on Cove`,
    description: `${escapeHtml(
      row.inviter ?? 'A member',
    )} invited you to ${escapeHtml(row.name)} on Cove. Join with a free account.`,
    robots: 'noindex, nofollow',
    css: CSS,
    body: `
      <div class="invite-box">
        <h1>Join ${name}</h1>
        <p class="lede" style="margin:0">${inviter} invited you to this server on Cove.</p>
        <p>
          <a class="invite-go" href="${link}">Join ${name}</a>
        </p>
        <p class="invite-small">
          A free account is needed. The link works once.
          New to Cove? <a href="${register}">Create an account</a>.
        </p>
      </div>
      <p>
        Cove has text channels, direct messages and voice rooms. The same account works
        in the browser and the Windows app.
      </p>
`,
  });
}
