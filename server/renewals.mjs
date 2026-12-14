import { all, run } from './db.mjs';
import { PLANS } from './billing.mjs';
import { mailConfigured, sendMail } from './mail.mjs';
import { RENEWAL_WINDOW_MS, renewalEmail } from './renewalEmail.mjs';

/**
 * Sends one reminder before each paid period. The claim and the read are one
 * statement, so five app machines cannot send the same reminder five times.
 */
export async function runRenewalReminders(now = Date.now()) {
  if (!mailConfigured()) return { due: 0, sent: 0, off: true };
  const due = await all(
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
    const result = await sendMail({ to: row.email, ...mail });
    if (result.ok) {
      sent += 1;
      continue;
    }
    // Let the next run try again when the mail service recovers. The second
    // condition keeps a newer claim for a later period untouched.
    await run(
      `UPDATE users
          SET renewal_reminder_at = NULL,
              renewal_reminder_for = NULL
        WHERE id = $1 AND renewal_reminder_for = $2`,
      [row.id, row.plan_renews_at],
    ).catch(() => undefined);
  }

  if (due.length) console.log(`[renewal] ${sent}/${due.length} reminders sent`);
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
