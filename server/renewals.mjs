import { all } from './db.mjs';
import { PLANS } from './billing.mjs';
import { mailConfigured, sendMail } from './mail.mjs';
import { RENEWAL_WINDOW_MS, renewalEmail } from './renewalEmail.mjs';

/**
 * Sends one reminder before each paid period. The claim and the read are one
 * statement, so five app machines cannot send the same reminder five times.
 *
 * A claim is final. When the mail service is slow, the message may already be
 * on its way, so a second try could send it twice. A failed send is logged,
 * and the next paid period still gets its own reminder.
 */
export async function runRenewalReminders(now = Date.now(), deps = {}) {
  const claimDue = deps.all ?? all;
  const send = deps.sendMail ?? sendMail;
  const isConfigured = deps.mailConfigured ?? mailConfigured;
  if (!isConfigured()) return { due: 0, sent: 0, off: true };
  const due = await claimDue(
    `UPDATE users
        SET renewal_reminder_at = $1,
            renewal_reminder_for = plan_renews_at
      WHERE plan <> 'free'
        AND plan_renews_at > $1
        AND plan_renews_at <= $2
        AND email IS NOT NULL
        AND email <> ''
        AND (renewal_reminder_for IS NULL OR renewal_reminder_for <> plan_renews_at)
      RETURNING id, email, plan, plan_renews_at`,
    [now, now + RENEWAL_WINDOW_MS],
  );

  let sent = 0;
  for (const row of due) {
    const plan = PLANS[String(row.plan)] ?? null;
    if (!plan) continue;
    const mail = renewalEmail({
      planName: plan.name,
      priceCents: plan.priceCents,
      renewsAt: Number(row.plan_renews_at),
    });
    const result = await send({ to: row.email, ...mail });
    if (result.ok) sent += 1;
  }

  if (due.length) {
    const failed = due.length - sent;
    console.log(
      `[renewal] ${sent}/${due.length} reminders sent${failed ? `, ${failed} failed` : ''}`,
    );
  }
  return { due: due.length, sent };
}

/** Runs the check after start, then every six hours. */
export function startRenewalReminders() {
  let running = false;
  const tick = () => {
    if (running) return;
    running = true;
    void runRenewalReminders()
      .catch((error) => console.error('[renewal]', error?.message ?? error))
      .finally(() => {
        running = false;
      });
  };
  setTimeout(tick, 90_000).unref();
  setInterval(tick, 6 * 60 * 60_000).unref();
}
