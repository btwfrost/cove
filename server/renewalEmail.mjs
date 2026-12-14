// A reminder before a paid plan charges again.
//
// The rule is pure, so a test can check it without a database or a mail
// service. One reminder is due per paid period, in the three days before the
// renewal date.

const DAY = 24 * 60 * 60 * 1000;
export const RENEWAL_WINDOW_MS = 3 * DAY;

/** True when this account needs one reminder for the current period. */
export function renewalReminderDue({ renewsAt, reminderFor }, now = Date.now()) {
  const renew = Number(renewsAt) || 0;
  if (renew <= now || renew > now + RENEWAL_WINDOW_MS) return false;
  return Number(reminderFor) !== renew;
}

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

/** The text and HTML of a renewal reminder. */
export function renewalEmail({
  planName,
  priceCents,
  renewsAt,
  origin = 'https://covevoice.com',
  supportEmail = 'support@covevoice.com',
}) {
  const site = String(origin).replace(/\/$/, '');
  const date = new Date(renewsAt).toLocaleDateString('en-US', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
  const price = `US$${(Number(priceCents) / 100).toFixed(2)}`;
  const safeName = escapeHtml(planName);
  const safeDate = escapeHtml(date);
  const safePrice = escapeHtml(price);
  const text = [
    `Your ${planName} plan renews on ${date} for ${price}.`,
    '',
    'You can cancel any time from Account settings. The plan stays active until the end of the period you paid for.',
    'Payments are not refunded for unused time, except where the law requires a refund.',
    '',
    `Manage your plan: ${site}/settings/account`,
    `Plan terms: ${site}/terms`,
    '',
    'This is a service message about your Cove account.',
    `Privacy: ${site}/privacy`,
    `Questions: ${supportEmail}`,
  ].join('\n');
  const html = `<!doctype html><html><body style="margin:0;background:#080b11;color:#e8eef7;font-family:system-ui,-apple-system,Segoe UI,sans-serif;padding:32px">
    <div style="max-width:440px;margin:0 auto;background:#0b0f16;border:1px solid #1a2230;border-radius:16px;padding:28px">
      <p style="margin:0 0 18px;font-size:13px;letter-spacing:.18em;color:#7ff0d4">COVE</p>
      <h1 style="margin:0 0 10px;font-size:22px">Your plan renews soon</h1>
      <p style="margin:0 0 18px;color:#a3b2c7;font-size:14px"><strong>${safeName}</strong> renews on <strong>${safeDate}</strong> for <strong>${safePrice}</strong>.</p>
      <p style="margin:0 0 12px;color:#a3b2c7;font-size:13px">You can cancel any time from Account settings. The plan stays active until the end of the period you paid for.</p>
      <p style="margin:0 0 18px;color:#a3b2c7;font-size:13px">Payments are not refunded for unused time, except where the law requires a refund.</p>
      <p style="margin:0 0 20px"><a href="${site}/settings/account" style="display:inline-block;background:#3ee0bb;color:#08110e;text-decoration:none;font-weight:600;font-size:14px;padding:10px 16px;border-radius:10px">Manage your plan</a></p>
      <p style="margin:0 0 6px;color:#6b7a90;font-size:12px">This is a service message about your Cove account.</p>
      <p style="margin:0;color:#6b7a90;font-size:12px"><a href="${site}/terms" style="color:#7ff0d4">Plan terms</a> · <a href="${site}/privacy" style="color:#7ff0d4">Privacy</a> · ${escapeHtml(supportEmail)}</p>
    </div>
  </body></html>`;
  return { subject: `Your ${planName} plan renews on ${date}`, text, html };
}
