// The email that carries an invitation to a server. It reuses the transport in
// mail.mjs; only the words and the link live here.
import { PUBLIC_ORIGIN } from './instance.mjs';

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

export function inviteEmail({ guildName, inviter, code }) {
  const name = String(guildName ?? 'a server');
  const from = String(inviter ?? 'A member');
  const link = `${PUBLIC_ORIGIN}/invite/${encodeURIComponent(code)}`;
  const safeName = escapeHtml(name);
  const safeFrom = escapeHtml(from);
  const safeLink = escapeHtml(link);

  const text = [
    `${from} invited you to ${name} on Cove.`,
    '',
    `Join here: ${link}`,
    '',
    'The link works once. A free account is needed; the same account works in the browser and the Windows app.',
    '',
    'If you were not expecting this, ignore the email.',
    'Privacy: https://covevoice.com/privacy',
  ].join('\n');

  const html = `<!doctype html><html><body style="margin:0;background:#080b11;color:#e8eef7;font-family:system-ui,-apple-system,Segoe UI,sans-serif;padding:32px">
    <div style="max-width:460px;margin:0 auto;background:#0b0f16;border:1px solid #1a2230;border-radius:16px;padding:28px">
      <p style="margin:0 0 18px;font-size:13px;letter-spacing:.18em;color:#7ff0d4">COVE</p>
      <h1 style="margin:0 0 10px;font-size:22px">You are invited to ${safeName}</h1>
      <p style="margin:0 0 20px;color:#a3b2c7;font-size:14px">${safeFrom} invited you to a server on Cove.<br />Text channels, direct messages and voice rooms in one small app.</p>
      <p style="margin:0 0 22px">
        <a href="${safeLink}" style="display:inline-block;background:#3ee0bb;color:#05221b;font-weight:600;font-size:14px;text-decoration:none;border-radius:999px;padding:11px 20px">Join ${safeName}</a>
      </p>
      <p style="margin:0 0 14px;color:#6b7a90;font-size:12px">The link works once. A free account is needed; the same account works in the browser and the Windows app.</p>
      <p style="margin:0;color:#6b7a90;font-size:12px">If you were not expecting this, ignore the email. <a href="https://covevoice.com/privacy" style="color:#7ff0d4">Privacy</a></p>
    </div>
  </body></html>`;

  return { text, html };
}
