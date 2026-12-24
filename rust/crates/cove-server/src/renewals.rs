//! Renewal reminder worker, ported from Node `renewals.mjs` and
//! `renewalEmail.mjs`. A reminder is claimed once per paid period with the
//! read and update in one statement, so several app machines cannot send the
//! same email twice.

use crate::mail::{mail_configured, send_mail, MailBody};
use sqlx::PgPool;

const DAY_MS: i64 = 24 * 60 * 60 * 1000;
pub(crate) const RENEWAL_WINDOW_MS: i64 = 3 * DAY_MS;
const ORIGIN: &str = "https://covevoice.com";
const SUPPORT_EMAIL: &str = "support@covevoice.com";

const MONTHS: [&str; 12] = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
];

/// Node `renewalReminderDue`: one reminder per paid period, in the three days
/// before the renewal date.
#[allow(dead_code)]
pub(crate) fn renewal_reminder_due(
    renews_at: Option<i64>,
    reminder_for: Option<i64>,
    now: i64,
) -> bool {
    let renew = renews_at.unwrap_or(0);
    if renew <= now || renew > now + RENEWAL_WINDOW_MS {
        return false;
    }
    reminder_for != Some(renew)
}

fn escape_html(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            other => out.push(other),
        }
    }
    out
}

/// UTC `en-US` long date without `Intl`: "December 24, 2026".
pub(crate) fn format_utc_date(ms: i64) -> String {
    let days = ms.div_euclid(DAY_MS);
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let mut year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month_index = if mp < 10 { mp + 3 } else { mp - 9 };
    if month_index <= 2 {
        year += 1;
    }
    let month = MONTHS[(month_index - 1) as usize];
    format!("{month} {day}, {year}")
}

fn plan_details(plan: &str) -> Option<(&'static str, i64)> {
    match plan {
        "plus" => Some(("Cove Plus", 500)),
        "pro" => Some(("Cove Pro", 1000)),
        _ => None,
    }
}

/// Node `renewalEmail`: the subject and both bodies for one reminder.
pub(crate) fn renewal_email(
    plan_name: &str,
    price_cents: i64,
    renews_at: i64,
) -> (String, MailBody) {
    let site = ORIGIN.trim_end_matches('/');
    let date = format_utc_date(renews_at);
    let price = format!("US${:.2}", price_cents as f64 / 100.0);
    let safe_name = escape_html(plan_name);
    let safe_date = escape_html(&date);
    let safe_price = escape_html(&price);
    let text = [
        format!("Your {plan_name} plan renews on {date} for {price}."),
        String::new(),
        "You can cancel any time from Account settings. The plan stays active until the end of the period you paid for.".to_string(),
        "Payments are not refunded for unused time, except where the law requires a refund.".to_string(),
        String::new(),
        format!("Manage your plan: {site}/settings/account"),
        format!("Plan terms: {site}/terms"),
        String::new(),
        "This is a service message about your Cove account.".to_string(),
        format!("Privacy: {site}/privacy"),
        format!("Questions: {SUPPORT_EMAIL}"),
    ]
    .join("\n");
    let html = format!(
        r#"<!doctype html><html><body style="margin:0;background:#080b11;color:#e8eef7;font-family:system-ui,-apple-system,Segoe UI,sans-serif;padding:32px">
    <div style="max-width:440px;margin:0 auto;background:#0b0f16;border:1px solid #1a2230;border-radius:16px;padding:28px">
      <p style="margin:0 0 18px;font-size:13px;letter-spacing:.18em;color:#5865f2">COVE</p>
      <h1 style="margin:0 0 10px;font-size:22px">Your plan renews soon</h1>
      <p style="margin:0 0 18px;color:#a3b2c7;font-size:14px"><strong>{safe_name}</strong> renews on <strong>{safe_date}</strong> for <strong>{safe_price}</strong>.</p>
      <p style="margin:0 0 12px;color:#a3b2c7;font-size:13px">You can cancel any time from Account settings. The plan stays active until the end of the period you paid for.</p>
      <p style="margin:0 0 18px;color:#a3b2c7;font-size:13px">Payments are not refunded for unused time, except where the law requires a refund.</p>
      <p style="margin:0 0 20px"><a href="{site}/settings/account" style="display:inline-block;background:#5865f2;color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;padding:10px 16px;border-radius:10px">Manage your plan</a></p>
      <p style="margin:0 0 6px;color:#80848e;font-size:12px">This is a service message about your Cove account.</p>
      <p style="margin:0;color:#80848e;font-size:12px"><a href="{site}/terms" style="color:#5865f2">Plan terms</a> · <a href="{site}/privacy" style="color:#5865f2">Privacy</a> · {support}</p>
    </div>
  </body></html>"#,
        support = escape_html(SUPPORT_EMAIL)
    );
    let subject = format!("Your {plan_name} plan renews on {date}");
    (subject, MailBody { text, html })
}

pub(crate) struct RenewalRun {
    pub due: usize,
    pub sent: usize,
    pub off: bool,
}

type DueRow = (String, String, String, i64);

/// Node `runRenewalReminders`: claim due rows, send one email per row.
pub(crate) async fn run_renewal_reminders(pool: &PgPool, now: i64) -> RenewalRun {
    if !mail_configured() {
        return RenewalRun {
            due: 0,
            sent: 0,
            off: true,
        };
    }
    let due: Result<Vec<DueRow>, sqlx::Error> = sqlx::query_as(
        "UPDATE users
            SET renewal_reminder_at = $1,
                renewal_reminder_for = plan_renews_at
          WHERE plan <> 'free'
            AND plan_renews_at > $1
            AND plan_renews_at <= $2
            AND email IS NOT NULL
            AND email <> ''
            AND (renewal_reminder_for IS NULL OR renewal_reminder_for <> plan_renews_at)
          RETURNING id, email, plan, plan_renews_at",
    )
    .bind(now)
    .bind(now + RENEWAL_WINDOW_MS)
    .fetch_all(pool)
    .await;
    let due = match due {
        Ok(rows) => rows,
        Err(db_error) => {
            tracing::warn!(%db_error, "renewal reminder claim failed");
            return RenewalRun {
                due: 0,
                sent: 0,
                off: false,
            };
        }
    };
    let mut sent = 0usize;
    for (_id, email, plan, renews_at) in &due {
        let Some((plan_name, price_cents)) = plan_details(plan) else {
            continue;
        };
        let (subject, body) = renewal_email(plan_name, price_cents, *renews_at);
        let result = send_mail(Some(pool), email, &subject, &body).await;
        if result.ok {
            sent += 1;
        } else if let Some(error) = result.error {
            tracing::warn!(%error, plan, "renewal reminder send failed");
        }
    }
    if !due.is_empty() {
        let failed = due.len() - sent;
        tracing::info!(sent, due = due.len(), failed, "renewal reminders processed");
    }
    RenewalRun {
        due: due.len(),
        sent,
        off: false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reminder_due_only_in_three_days_and_once_per_period() {
        let now = 1_800_000_000_000_i64;
        assert!(!renewal_reminder_due(None, None, now));
        assert!(!renewal_reminder_due(Some(now), None, now));
        assert!(!renewal_reminder_due(Some(now - 1), None, now));
        assert!(renewal_reminder_due(Some(now + 1), None, now));
        assert!(renewal_reminder_due(
            Some(now + RENEWAL_WINDOW_MS),
            None,
            now
        ));
        assert!(!renewal_reminder_due(
            Some(now + RENEWAL_WINDOW_MS + 1),
            None,
            now
        ));
        let renew = now + DAY_MS;
        assert!(!renewal_reminder_due(Some(renew), Some(renew), now));
        assert!(renewal_reminder_due(Some(renew), Some(renew - 1), now));
    }

    #[test]
    fn utc_long_date_matches_node() {
        assert_eq!(format_utc_date(0), "January 1, 1970");
        assert_eq!(format_utc_date(1_798_070_400_000), "December 24, 2026");
        assert_eq!(format_utc_date(1_709_164_800_000), "February 29, 2024");
        assert_eq!(format_utc_date(1_735_689_600_000), "January 1, 2025");
    }

    #[test]
    fn renewal_email_contains_node_text_and_escapes_plan_name() {
        let renews_at = 1_798_070_400_000;
        let (subject, body) = renewal_email("Cove <Plus>", 500, renews_at);
        assert_eq!(subject, "Your Cove <Plus> plan renews on December 24, 2026");
        assert!(body
            .text
            .contains("Your Cove <Plus> plan renews on December 24, 2026 for US$5.00."));
        assert!(body
            .text
            .contains("Manage your plan: https://covevoice.com/settings/account"));
        assert!(body.html.contains("Cove &lt;Plus&gt;"));
        assert!(!body.html.contains("Cove <Plus>"));
        assert!(body.html.contains("December 24, 2026"));
        assert!(body.html.contains("US$5.00"));
        assert!(body.html.contains("https://covevoice.com/terms"));
        assert!(body.html.contains("support@covevoice.com"));
    }

    #[test]
    fn plan_details_match_paid_plans() {
        assert_eq!(plan_details("plus"), Some(("Cove Plus", 500)));
        assert_eq!(plan_details("pro"), Some(("Cove Pro", 1000)));
        assert_eq!(plan_details("free"), None);
        assert_eq!(plan_details("other"), None);
    }
}
