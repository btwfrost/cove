//! Brevo transactional email and templates, ported from Node.

use crate::now_ms;
use crate::util::js_trim;
use reqwest::header;
use serde_json::{json, Value};
use sqlx::PgPool;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

const BREVO_API: &str = "https://api.brevo.com/v3/smtp/email";
const BREVO_API_BASE: &str = "https://api.brevo.com/v3";
const FAILURE_WINDOW_MS: u64 = 30 * 60_000;
const SENDER_CACHE_MS: u64 = 5 * 60_000;
const SENDER_RETRY_MS: u64 = 60_000;
const SENDER_TIMEOUT_MS: u64 = 2_500;

fn last_send_slot() -> &'static Mutex<Option<Value>> {
    static LAST_SEND: OnceLock<Mutex<Option<Value>>> = OnceLock::new();
    LAST_SEND.get_or_init(|| Mutex::new(None))
}

type SenderCache = Option<(u64, Option<bool>)>;

fn sender_cache_slot() -> &'static Mutex<SenderCache> {
    static SENDER_CACHE: OnceLock<Mutex<SenderCache>> = OnceLock::new();
    SENDER_CACHE.get_or_init(|| Mutex::new(None))
}

fn alerted_state_slot() -> &'static Mutex<String> {
    static ALERTED_STATE: OnceLock<Mutex<String>> = OnceLock::new();
    ALERTED_STATE.get_or_init(|| Mutex::new("ok".to_string()))
}

fn alert_text(state: &str, last: Option<&Value>) -> String {
    if state == "inactive" {
        "Cove email ALERT: the Brevo sender is inactive. Sign-up codes are not delivered."
            .to_string()
    } else {
        let detail = last
            .and_then(|value| value.get("error"))
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
            .unwrap_or("unknown error");
        format!("Cove email ALERT: the last send failed ({detail}).")
    }
}

/// Node `alertedState`: one alert when the state enters a different failed
/// state; a healthy state resets the tracker without a message.
fn alert_transition(
    alerted_state: &mut String,
    state: &str,
    last: Option<&Value>,
) -> Option<String> {
    if state != "inactive" && state != "failed" {
        *alerted_state = state.to_string();
        return None;
    }
    if alerted_state == state {
        return None;
    }
    *alerted_state = state.to_string();
    Some(alert_text(state, last))
}

async fn post_alert_webhook(hook: &str, text: &str, state: &str) {
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(3))
        .redirect(reqwest::redirect::Policy::none())
        .build()
    {
        Ok(client) => client,
        Err(_) => {
            tracing::error!("[mail] alert webhook failed: client setup");
            return;
        }
    };
    let payload = json!({
        "text": text,
        "content": text,
        "state": state,
        "at": now_ms(),
    });
    match client.post(hook).json(&payload).send().await {
        Ok(_) => {}
        Err(error) => tracing::error!("[mail] alert webhook failed: {}", error.without_url()),
    }
}

fn take_alert(
    alerted_state: &mut String,
    state: &'static str,
    last: Option<&Value>,
) -> Option<String> {
    let text = alert_transition(alerted_state, state, last)?;
    tracing::error!("[mail] {text}");
    Some(text)
}

/// Node's `alertOnFailure` changes state and logs before its first await. Do
/// that synchronously so a later success cannot be overwritten by a late
/// spawned task, and spawn only the optional webhook POST.
fn queue_alert(state: &'static str, last: Option<Value>) {
    let text = {
        let mut slot = alerted_state_slot()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        take_alert(&mut slot, state, last.as_ref())
    };
    let Some(text) = text else {
        return;
    };
    let hook = env_trim("MAIL_ALERT_WEBHOOK");
    if hook.is_empty() {
        return;
    }
    tokio::spawn(async move {
        post_alert_webhook(&hook, &text, state).await;
    });
}

/// Node module-level `lastSend`, used by status even when no database is set.
pub(crate) fn last_send_memory() -> Option<Value> {
    last_send_slot()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
}

/// Node `mailHealthFallback`: used when the status check times out.
pub(crate) fn mail_health_fallback() -> Value {
    json!({ "state": "error", "lastSend": null, "checkedAt": now_ms() })
}

/// Node `mailState` from `mail-health.mjs`.
pub(crate) fn mail_state(
    sender_active: Option<bool>,
    last_send: Option<&Value>,
    now: u64,
) -> &'static str {
    let recent_failure = last_send.is_some_and(|last| {
        last.get("ok") == Some(&Value::Bool(false))
            && last
                .get("at")
                .and_then(Value::as_f64)
                .is_some_and(|at| now.saturating_sub(at.max(0.0) as u64) < FAILURE_WINDOW_MS)
    });
    if sender_active == Some(false) {
        "inactive"
    } else if recent_failure {
        "failed"
    } else if sender_active == Some(true) {
        "ok"
    } else {
        "error"
    }
}

/// Node `senderIsActive`: an active exact sender, or an authenticated and
/// verified domain that covers the From address.
pub(crate) fn sender_is_active(senders: &[Value], from: &str, domains: &[Value]) -> bool {
    let address = js_trim(from).to_lowercase();
    if address.is_empty() {
        return false;
    }
    let domain = address
        .split_once('@')
        .map(|(_, domain)| domain)
        .unwrap_or("");
    if senders.iter().any(|row| {
        row.get("active") == Some(&Value::Bool(true))
            && row
                .get("email")
                .and_then(Value::as_str)
                .map(|email| js_trim(email).to_lowercase())
                .as_deref()
                == Some(address.as_str())
    }) {
        return true;
    }
    if domain.is_empty() {
        return false;
    }
    domains.iter().any(|row| {
        row.get("authenticated") == Some(&Value::Bool(true))
            && row.get("verified") == Some(&Value::Bool(true))
            && row
                .get("domain_name")
                .and_then(Value::as_str)
                .map(|name| js_trim(name).to_lowercase())
                .as_deref()
                == Some(domain)
    })
}

/// Node `senderReadyFromLists`: null when the Brevo lists cannot answer.
fn sender_ready_from_lists(
    from: &str,
    senders: Option<&Vec<Value>>,
    domains: Option<&Vec<Value>>,
) -> Option<bool> {
    let senders = senders?;
    let address = js_trim(from).to_lowercase();
    if senders.iter().any(|row| {
        row.get("active") == Some(&Value::Bool(true))
            && row
                .get("email")
                .and_then(Value::as_str)
                .map(|email| js_trim(email).to_lowercase())
                .as_deref()
                == Some(address.as_str())
    }) {
        return Some(true);
    }
    let domains = domains?;
    Some(sender_is_active(senders, from, domains))
}

async fn sender_active(config: &MailConfig) -> Option<bool> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(SENDER_TIMEOUT_MS))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .ok()?;
    let base = brevo_api_base();
    let senders_url = format!("{base}/senders");
    let domains_url = format!("{base}/senders/domains");
    let get = |url: String| {
        let request = client
            .get(url)
            .header("api-key", &config.api_key)
            .header(header::ACCEPT, "application/json");
        async move {
            match request.send().await {
                Ok(response) if response.status().is_success() => {
                    response.json::<Value>().await.ok()
                }
                _ => None,
            }
        }
    };
    let (senders_body, domains_body) = tokio::join!(get(senders_url), get(domains_url));
    let senders: Option<Vec<Value>> = senders_body
        .as_ref()
        .and_then(|body| body.get("senders"))
        .and_then(Value::as_array)
        .cloned();
    let domains: Option<Vec<Value>> = domains_body
        .as_ref()
        .and_then(|body| body.get("domains"))
        .and_then(Value::as_array)
        .cloned();
    sender_ready_from_lists(&config.from, senders.as_ref(), domains.as_ref())
}

/// Cached Brevo sender readiness, like Node `senderActive` (5 minute cache,
/// 60 second retry when the answer is unknown).
async fn cached_sender_active(config: &MailConfig) -> (Option<bool>, u64) {
    let now = now_ms();
    {
        let cache = sender_cache_slot()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some((at, active)) = *cache {
            let ttl = if active.is_none() {
                SENDER_RETRY_MS
            } else {
                SENDER_CACHE_MS
            };
            if now.saturating_sub(at) < ttl {
                return (active, at);
            }
        }
    }
    let active = sender_active(config).await;
    let at = now_ms();
    *sender_cache_slot()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some((at, active));
    (active, at)
}

/// Node `mailHealth`: an unconfigured server reports `off`; otherwise the
/// sender check decides between `ok`, `inactive`, `failed` and `error`.
/// The status route passes `skip_shared = true` and uses memory lastSend.
pub(crate) async fn mail_health(skip_shared: bool, pool: Option<&PgPool>) -> Value {
    let config = MailConfig::from_env();
    if !config.configured() {
        return json!({
            "state": "off",
            "lastSend": last_send_memory(),
            "checkedAt": now_ms(),
        });
    }
    let shared = if skip_shared {
        None
    } else {
        shared_last_send(pool).await
    };
    let last = shared.or_else(last_send_memory);
    let (active, checked_at) = cached_sender_active(&config).await;
    let state = mail_state(active, last.as_ref(), now_ms());
    queue_alert(state, last.clone());
    json!({ "state": state, "lastSend": last, "checkedAt": checked_at })
}

async fn shared_last_send(pool: Option<&PgPool>) -> Option<Value> {
    let pool = pool?;
    let row: Option<(bool, i64, Option<String>)> =
        sqlx::query_as("SELECT last_ok, last_at, last_error FROM mail_health WHERE id = 1")
            .fetch_optional(pool)
            .await
            .ok()?;
    let (ok, at, error) = row?;
    let mut value = json!({ "ok": ok, "at": at });
    if let Some(error) = error.filter(|text| !text.is_empty()) {
        value["error"] = json!(error);
    }
    Some(value)
}

struct MailConfig {
    api_key: String,
    from: String,
    from_name: String,
}

impl MailConfig {
    fn from_env() -> Self {
        let from = match std::env::var("MAIL_FROM") {
            Ok(value) => js_trim(&value).to_string(),
            Err(_) => "no-reply@covevoice.com".to_string(),
        };
        let from_name = match std::env::var("MAIL_FROM_NAME") {
            Ok(value) => js_trim(&value).to_string(),
            Err(_) => "Cove".to_string(),
        };
        Self {
            api_key: env_trim("BREVO_API_KEY"),
            from,
            from_name,
        }
    }

    fn configured(&self) -> bool {
        !self.api_key.is_empty() && !self.from.is_empty()
    }
}

pub(crate) struct SendResult {
    pub ok: bool,
    pub error: Option<String>,
}

pub(crate) struct MailBody {
    pub text: String,
    pub html: String,
}

fn env_trim(name: &str) -> String {
    match std::env::var(name) {
        Ok(value) => js_trim(&value).to_string(),
        Err(_) => String::new(),
    }
}

/// Brevo API base. Tests can point this at a local mock server.
fn brevo_api_base() -> String {
    let custom = env_trim("BREVO_API_BASE");
    if custom.is_empty() {
        BREVO_API_BASE.to_string()
    } else {
        custom.trim_end_matches('/').to_string()
    }
}

/// Send endpoint. `BREVO_API_URL` wins, then a custom `BREVO_API_BASE`.
fn brevo_send_endpoint() -> String {
    let direct = env_trim("BREVO_API_URL");
    if !direct.is_empty() {
        return direct;
    }
    if env_trim("BREVO_API_BASE").is_empty() {
        BREVO_API.to_string()
    } else {
        format!("{}/smtp/email", brevo_api_base())
    }
}

pub(crate) fn mail_configured() -> bool {
    MailConfig::from_env().configured()
}

fn debug_email() -> bool {
    std::env::var("COVE_EMAIL_DEBUG").as_deref() == Ok("1")
        && std::env::var("NODE_ENV").as_deref() != Ok("production")
}

pub(crate) fn email_signup_on() -> bool {
    mail_configured() || debug_email()
}

pub(crate) fn debug_mail_enabled() -> bool {
    debug_email() && !mail_configured()
}

fn public_origin() -> String {
    let configured = env_trim("SITE_ORIGIN");
    let trimmed = configured.trim_end_matches('/');
    if trimmed.is_empty() {
        "https://covevoice.com".to_string()
    } else {
        trimmed.to_string()
    }
}

fn support_email() -> String {
    let configured = env_trim("SUPPORT_EMAIL");
    if !configured.is_empty() {
        return configured;
    }
    match url::Url::parse(&public_origin()) {
        Ok(url) => match url.host_str() {
            Some(host) if !host.is_empty() => format!("support@{host}"),
            _ => "support@covevoice.com".to_string(),
        },
        Err(_) => "support@covevoice.com".to_string(),
    }
}

fn localize(body: MailBody) -> MailBody {
    let origin = public_origin();
    let support = support_email();
    MailBody {
        text: body
            .text
            .replace("https://covevoice.com", &origin)
            .replace("support@covevoice.com", &support),
        html: body
            .html
            .replace("https://covevoice.com", &origin)
            .replace("support@covevoice.com", &support),
    }
}

async fn record_send(pool: Option<&PgPool>, ok: bool, error: Option<&str>) {
    let at = now_ms();
    let message = if ok {
        None
    } else {
        Some(
            error
                .filter(|text| !text.is_empty())
                .unwrap_or("Send failed."),
        )
    };
    let mut last = json!({ "ok": ok, "at": at });
    if let Some(message) = message {
        last["error"] = json!(message);
    }
    *last_send_slot()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(last.clone());
    if ok {
        *alerted_state_slot()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = "ok".to_string();
    } else {
        queue_alert("failed", Some(last.clone()));
    }
    let Some(pool) = pool else {
        return;
    };
    let result = sqlx::query(
        "INSERT INTO mail_health (id, last_ok, last_at, last_error)
         VALUES (1, $1, $2, $3)
         ON CONFLICT (id) DO UPDATE
         SET last_ok = EXCLUDED.last_ok,
             last_at = EXCLUDED.last_at,
             last_error = EXCLUDED.last_error",
    )
    .bind(ok)
    .bind(at as i64)
    .bind(message)
    .execute(pool)
    .await;
    if let Err(error) = result {
        tracing::warn!(%error, "mail health record failed");
    }
}

pub(crate) async fn send_mail(
    pool: Option<&PgPool>,
    to: &str,
    subject: &str,
    body: &MailBody,
) -> SendResult {
    let config = MailConfig::from_env();
    if !config.configured() {
        return SendResult {
            ok: false,
            error: Some("Email is not set up.".to_string()),
        };
    }
    let endpoint = brevo_send_endpoint();
    send_mail_at(pool, &config, &endpoint, to, subject, body).await
}

async fn send_mail_at(
    pool: Option<&PgPool>,
    config: &MailConfig,
    endpoint: &str,
    to: &str,
    subject: &str,
    body: &MailBody,
) -> SendResult {
    let payload = serde_json::json!({
        "sender": { "email": config.from, "name": config.from_name },
        "to": [{ "email": to }],
        "subject": subject,
        "htmlContent": body.html,
        "textContent": body.text,
    });
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .redirect(reqwest::redirect::Policy::none())
        .build();
    let result = match client {
        Ok(client) => {
            client
                .post(endpoint)
                .header("api-key", &config.api_key)
                .header(header::ACCEPT, "application/json")
                .json(&payload)
                .send()
                .await
        }
        Err(_) => {
            record_send(pool, false, Some("The mail service did not answer.")).await;
            return SendResult {
                ok: false,
                error: Some("The mail service did not answer.".to_string()),
            };
        }
    };
    match result {
        Ok(response) if response.status().is_success() => {
            record_send(pool, true, None).await;
            SendResult {
                ok: true,
                error: None,
            }
        }
        Ok(response) => {
            tracing::warn!(status = %response.status(), "Brevo did not accept the message");
            record_send(
                pool,
                false,
                Some("The mail service did not accept the message."),
            )
            .await;
            SendResult {
                ok: false,
                error: Some("The mail service did not accept the message.".to_string()),
            }
        }
        Err(error) => {
            tracing::warn!(error = %error.without_url(), "Brevo request failed");
            record_send(pool, false, Some("The mail service did not answer.")).await;
            SendResult {
                ok: false,
                error: Some("The mail service did not answer.".to_string()),
            }
        }
    }
}

pub(crate) fn verification_email(code: &str) -> MailBody {
    let text = [
        format!("Your Cove code is {code}."),
        String::new(),
        "It expires in 10 minutes. If you did not ask for this, ignore this email.".to_string(),
        String::new(),
        "This is a service message about your Cove account.".to_string(),
        "Privacy: https://covevoice.com/privacy".to_string(),
        "Cove".to_string(),
    ]
    .join("\n");
    let html = format!(
        r#"<!doctype html><html><body style="margin:0;background:#111214;color:#f2f3f5;font-family:system-ui,-apple-system,Segoe UI,sans-serif;padding:32px">
    <div style="max-width:420px;margin:0 auto;background:#1e1f22;border:1px solid #2b2d31;border-radius:16px;padding:28px">
      <p style="margin:0 0 18px;font-size:13px;letter-spacing:.18em;color:#5865f2">COVE</p>
      <h1 style="margin:0 0 10px;font-size:22px">Your sign-in code</h1>
      <p style="margin:0 0 20px;color:#b5bac1;font-size:14px">Type this code to finish making your account.</p>
      <p style="margin:0 0 20px;font-size:34px;font-weight:700;letter-spacing:.28em;color:#ffffff">{code}</p>
      <p style="margin:0 0 14px;color:#80848e;font-size:12px">It expires in 10 minutes. If you did not ask for this, ignore this email.</p>
      <p style="margin:0;color:#80848e;font-size:12px">This is a service message about your Cove account. <a href="https://covevoice.com/privacy" style="color:#5865f2">Privacy</a></p>
    </div>
  </body></html>"#
    );
    localize(MailBody { text, html })
}

pub(crate) fn password_reset_email(code: &str) -> MailBody {
    let text = [
        format!("Your Cove password reset code is {code}."),
        String::new(),
        "It expires in 15 minutes. If you did not ask for this, ignore this email; your password stays the same.".to_string(),
        String::new(),
        "This is a service message about your Cove account.".to_string(),
        "Privacy: https://covevoice.com/privacy".to_string(),
    ]
    .join("\n");
    let html = format!(
        r#"<!doctype html><html><body style="margin:0;background:#111214;color:#f2f3f5;font-family:system-ui,-apple-system,Segoe UI,sans-serif;padding:32px">
    <div style="max-width:420px;margin:0 auto;background:#1e1f22;border:1px solid #2b2d31;border-radius:16px;padding:28px">
      <p style="margin:0 0 18px;font-size:13px;letter-spacing:.18em;color:#5865f2">COVE</p>
      <h1 style="margin:0 0 10px;font-size:22px">Reset your password</h1>
      <p style="margin:0 0 20px;color:#b5bac1;font-size:14px">Type this code in Cove, then choose a new password.</p>
      <p style="margin:0 0 20px;font-size:34px;font-weight:700;letter-spacing:.28em;color:#ffffff">{code}</p>
      <p style="margin:0 0 14px;color:#80848e;font-size:12px">It expires in 15 minutes. If you did not ask for this, ignore this email; your password stays the same.</p>
      <p style="margin:0;color:#80848e;font-size:12px">This is a service message about your Cove account. <a href="https://covevoice.com/privacy" style="color:#5865f2">Privacy</a></p>
    </div>
  </body></html>"#
    );
    localize(MailBody { text, html })
}

pub(crate) fn password_changed_email() -> MailBody {
    let text = [
        "Your Cove password was changed, and every old session was signed out.".to_string(),
        String::new(),
        "If you did this, you can sign in with the new password. If you did not, reset it again and contact support@covevoice.com at once.".to_string(),
        String::new(),
        "This is a service message about your Cove account.".to_string(),
        "Privacy: https://covevoice.com/privacy".to_string(),
    ]
    .join("\n");
    let html = r#"<!doctype html><html><body style="margin:0;background:#111214;color:#f2f3f5;font-family:system-ui,-apple-system,Segoe UI,sans-serif;padding:32px">
    <div style="max-width:420px;margin:0 auto;background:#1e1f22;border:1px solid #2b2d31;border-radius:16px;padding:28px">
      <p style="margin:0 0 18px;font-size:13px;letter-spacing:.18em;color:#5865f2">COVE</p>
      <h1 style="margin:0 0 10px;font-size:22px">Your password changed</h1>
      <p style="margin:0 0 14px;color:#b5bac1;font-size:14px">Every old session was signed out. You can sign in with the new password.</p>
      <p style="margin:0 0 14px;color:#80848e;font-size:12px">If you did not do this, reset your password again and contact support@covevoice.com at once.</p>
      <p style="margin:0;color:#80848e;font-size:12px">This is a service message about your Cove account. <a href="https://covevoice.com/privacy" style="color:#5865f2">Privacy</a></p>
    </div>
  </body></html>"#
        .to_string();
    localize(MailBody { text, html })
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
            _ => out.push(ch),
        }
    }
    out
}

pub(crate) fn email_changed_email(old_email: &str, new_email: &str) -> MailBody {
    let safe_old = escape_html(old_email);
    let safe_new = escape_html(new_email);
    let text = [
        format!("The email on your Cove account was changed from {old_email} to {new_email}."),
        String::new(),
        "If you did this, nothing else is needed. If you did not, reset your password at once and contact support@covevoice.com.".to_string(),
        String::new(),
        "This is a service message about your Cove account.".to_string(),
        "Privacy: https://covevoice.com/privacy".to_string(),
    ]
    .join("\n");
    let html = format!(
        r#"<!doctype html><html><body style="margin:0;background:#111214;color:#f2f3f5;font-family:system-ui,-apple-system,Segoe UI,sans-serif;padding:32px">
    <div style="max-width:420px;margin:0 auto;background:#1e1f22;border:1px solid #2b2d31;border-radius:16px;padding:28px">
      <p style="margin:0 0 18px;font-size:13px;letter-spacing:.18em;color:#5865f2">COVE</p>
      <h1 style="margin:0 0 10px;font-size:22px">Your email changed</h1>
      <p style="margin:0 0 14px;color:#b5bac1;font-size:14px">The address on your account was changed from <strong>{safe_old}</strong> to <strong>{safe_new}</strong>.</p>
      <p style="margin:0 0 14px;color:#80848e;font-size:12px">If you did not do this, reset your password at once and contact support@covevoice.com.</p>
      <p style="margin:0;color:#80848e;font-size:12px">This is a service message about your Cove account. <a href="https://covevoice.com/privacy" style="color:#5865f2">Privacy</a></p>
    </div>
  </body></html>"#
    );
    localize(MailBody { text, html })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn email_changed_notice_escapes_addresses() {
        let body = email_changed_email("old<tag>@example.com", "new@example.com");
        assert!(body
            .text
            .contains("old<tag>@example.com to new@example.com"));
        assert!(body.html.contains("&lt;tag&gt;@example.com"));
        assert!(!body.html.contains("old<tag>@example.com"));
    }

    #[test]
    fn templates_include_the_code_and_localized_links() {
        let body = verification_email("123456");
        assert!(body.text.contains("123456"));
        assert!(body.html.contains("123456"));
        assert!(body.text.contains("https://covevoice.com/privacy"));
        let reset = password_reset_email("654321");
        assert!(reset.text.contains("654321"));
        let changed = password_changed_email();
        assert!(changed.text.contains("support@covevoice.com"));
    }

    #[tokio::test]
    async fn send_mail_reports_when_mail_is_not_configured() {
        if mail_configured() {
            return;
        }
        let body = verification_email("000000");
        let result = send_mail(None, "test@example.com", "Test", &body).await;
        assert!(!result.ok);
        assert_eq!(result.error.as_deref(), Some("Email is not set up."));
    }

    use axum::extract::State;
    use axum::http::{HeaderMap as AxumHeaderMap, StatusCode};
    use axum::routing::post;
    use axum::{Json, Router};
    use std::sync::{Arc, Mutex};

    type Captured = Arc<Mutex<Vec<(String, serde_json::Value)>>>;

    #[derive(Clone)]
    struct MockState {
        captured: Captured,
        status: StatusCode,
    }

    async fn mock_send(
        State(state): State<MockState>,
        headers: AxumHeaderMap,
        Json(body): Json<serde_json::Value>,
    ) -> (StatusCode, Json<serde_json::Value>) {
        let api_key = headers
            .get("api-key")
            .and_then(|value| value.to_str().ok())
            .unwrap_or("")
            .to_string();
        state
            .captured
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push((api_key, body));
        (
            state.status,
            Json(serde_json::json!({ "messageId": "mock" })),
        )
    }

    async fn spawn_mock(status: StatusCode) -> (String, Captured) {
        let captured: Captured = Arc::new(Mutex::new(Vec::new()));
        let state = MockState {
            captured: captured.clone(),
            status,
        };
        let router = Router::new()
            .route("/smtp/email", post(mock_send))
            .with_state(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock Brevo");
        let address = listener.local_addr().expect("mock address");
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        (format!("http://{address}/smtp/email"), captured)
    }

    fn test_config() -> MailConfig {
        MailConfig {
            api_key: "test-key".to_string(),
            from: "no-reply@covevoice.com".to_string(),
            from_name: "Cove".to_string(),
        }
    }

    #[tokio::test]
    async fn brevo_payload_and_failures_follow_the_node_contract() {
        let body = verification_email("123456");
        let (success_url, captured) = spawn_mock(StatusCode::CREATED).await;
        let result = send_mail_at(
            None,
            &test_config(),
            &success_url,
            "person@example.test",
            "Your Cove code",
            &body,
        )
        .await;
        assert!(result.ok, "mock Brevo send should succeed");
        {
            let requests = captured
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            assert_eq!(requests.len(), 1);
            let (api_key, payload) = &requests[0];
            assert_eq!(api_key, "test-key");
            assert_eq!(payload["sender"]["email"], "no-reply@covevoice.com");
            assert_eq!(payload["sender"]["name"], "Cove");
            assert_eq!(payload["to"][0]["email"], "person@example.test");
            assert_eq!(payload["subject"], "Your Cove code");
            assert!(payload["htmlContent"]
                .as_str()
                .unwrap_or("")
                .contains("123456"));
            assert!(payload["textContent"]
                .as_str()
                .unwrap_or("")
                .contains("123456"));
        }

        let (fail_url, _) = spawn_mock(StatusCode::BAD_REQUEST).await;
        let failed = send_mail_at(
            None,
            &test_config(),
            &fail_url,
            "person@example.test",
            "Your Cove code",
            &body,
        )
        .await;
        assert!(!failed.ok);
        assert_eq!(
            failed.error.as_deref(),
            Some("The mail service did not accept the message.")
        );

        let closed = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind closed port");
        let closed_address = closed.local_addr().expect("closed address");
        drop(closed);
        let network = send_mail_at(
            None,
            &test_config(),
            &format!("http://{closed_address}/smtp/email"),
            "person@example.test",
            "Your Cove code",
            &body,
        )
        .await;
        assert!(!network.ok);
        assert_eq!(
            network.error.as_deref(),
            Some("The mail service did not answer.")
        );
    }

    #[tokio::test]
    async fn brevo_send_records_mail_health_when_database_is_set() {
        let Ok(url) = std::env::var("DATABASE_URL") else {
            eprintln!("DATABASE_URL is not set; skipping mail health database test");
            return;
        };
        let pool = sqlx::postgres::PgPoolOptions::new()
            .max_connections(1)
            .connect(&url)
            .await
            .expect("connect to the test database");
        cove_db::migrate(&pool)
            .await
            .expect("migrate the test database");
        let previous: Option<(bool, i64, Option<String>)> =
            sqlx::query_as("SELECT last_ok, last_at, last_error FROM mail_health WHERE id = 1")
                .fetch_optional(&pool)
                .await
                .expect("read previous mail health");
        let body = verification_email("654321");
        let (success_url, _) = spawn_mock(StatusCode::CREATED).await;
        let sent = send_mail_at(
            Some(&pool),
            &test_config(),
            &success_url,
            "person@example.test",
            "Your Cove code",
            &body,
        )
        .await;
        assert!(sent.ok);
        let (ok, at, error): (bool, i64, Option<String>) =
            sqlx::query_as("SELECT last_ok, last_at, last_error FROM mail_health WHERE id = 1")
                .fetch_one(&pool)
                .await
                .expect("mail health row after success");
        assert!(ok);
        assert!(at > 0);
        assert_eq!(error, None);

        let (fail_url, _) = spawn_mock(StatusCode::BAD_REQUEST).await;
        let failed = send_mail_at(
            Some(&pool),
            &test_config(),
            &fail_url,
            "person@example.test",
            "Your Cove code",
            &body,
        )
        .await;
        assert!(!failed.ok);
        let (ok, _, error): (bool, i64, Option<String>) =
            sqlx::query_as("SELECT last_ok, last_at, last_error FROM mail_health WHERE id = 1")
                .fetch_one(&pool)
                .await
                .expect("mail health row after failure");
        assert!(!ok);
        assert_eq!(
            error.as_deref(),
            Some("The mail service did not accept the message.")
        );
        match previous {
            Some((ok, at, error)) => {
                sqlx::query(
                    "INSERT INTO mail_health (id, last_ok, last_at, last_error)
                     VALUES (1, $1, $2, $3)
                     ON CONFLICT (id) DO UPDATE
                     SET last_ok = EXCLUDED.last_ok,
                         last_at = EXCLUDED.last_at,
                         last_error = EXCLUDED.last_error",
                )
                .bind(ok)
                .bind(at)
                .bind(error)
                .execute(&pool)
                .await
                .expect("restore mail health");
            }
            None => {
                sqlx::query("DELETE FROM mail_health WHERE id = 1")
                    .execute(&pool)
                    .await
                    .expect("clear test mail health");
            }
        }
    }

    #[test]
    fn mail_alert_state_machine_matches_node() {
        let mut state = "ok".to_string();
        assert_eq!(
            alert_transition(&mut state, "inactive", None).as_deref(),
            Some(
                "Cove email ALERT: the Brevo sender is inactive. Sign-up codes are not delivered."
            )
        );
        assert_eq!(alert_transition(&mut state, "inactive", None), None);
        let failed = json!({
            "ok": false,
            "at": 1,
            "error": "The mail service did not accept the message."
        });
        assert_eq!(
            alert_transition(&mut state, "failed", Some(&failed)).as_deref(),
            Some("Cove email ALERT: the last send failed (The mail service did not accept the message.).")
        );
        assert_eq!(alert_transition(&mut state, "failed", Some(&failed)), None);
        assert_eq!(alert_transition(&mut state, "ok", Some(&failed)), None);
        let unknown = json!({ "ok": false, "at": 2 });
        assert_eq!(
            alert_transition(&mut state, "failed", Some(&unknown)).as_deref(),
            Some("Cove email ALERT: the last send failed (unknown error).")
        );
        assert_eq!(alert_transition(&mut state, "error", None), None);
        assert!(alert_transition(&mut state, "failed", Some(&failed)).is_some());
        // A success resets the tracker synchronously; a later failure alerts
        // again. take_alert owns the transition and the log before any await.
        let mut local = "ok".to_string();
        assert!(take_alert(&mut local, "failed", Some(&failed)).is_some());
        assert_eq!(local, "failed");
        assert_eq!(take_alert(&mut local, "failed", Some(&failed)), None);
        assert_eq!(take_alert(&mut local, "ok", Some(&failed)), None);
        assert_eq!(local, "ok");
        assert!(take_alert(&mut local, "failed", Some(&failed)).is_some());
        assert_eq!(local, "failed");
    }

    #[derive(Clone)]
    struct HookState {
        captured: Captured,
    }

    async fn hook_capture(
        State(state): State<HookState>,
        Json(body): Json<serde_json::Value>,
    ) -> StatusCode {
        state
            .captured
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push(("hook".to_string(), body));
        StatusCode::NO_CONTENT
    }

    #[tokio::test]
    async fn alert_webhook_posts_node_payload() {
        let captured: Captured = Arc::new(Mutex::new(Vec::new()));
        let router = Router::new()
            .route("/hook", post(hook_capture))
            .with_state(HookState {
                captured: captured.clone(),
            });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock alert hook");
        let address = listener.local_addr().expect("mock hook address");
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        let url = format!("http://{address}/hook");
        post_alert_webhook(&url, "Cove email ALERT: test", "inactive").await;
        {
            let requests = captured
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            assert_eq!(requests.len(), 1);
            let payload = &requests[0].1;
            assert_eq!(payload["text"], "Cove email ALERT: test");
            assert_eq!(payload["content"], "Cove email ALERT: test");
            assert_eq!(payload["state"], "inactive");
            assert!(payload["at"].as_u64().unwrap_or(0) > 0);
        }
        let closed = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind closed hook port");
        let closed_address = closed.local_addr().expect("closed hook address");
        drop(closed);
        post_alert_webhook(
            &format!("http://{closed_address}/hook"),
            "Cove email ALERT: down",
            "failed",
        )
        .await;
    }
}
