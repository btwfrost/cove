//! Raw Stripe webhook route, ported from Node `billing.mjs` `stripeWebhook`.
//!
//! Stripe signs the raw request bytes, so the JSON body reader skips this
//! path and the handler reads `Bytes` directly. The route also sits before
//! the Node cross-site guard and API rate limiter.

use crate::auth::{constant_time_equal, error};
use crate::util::js_string_value;
use crate::{now_ms, AppState};
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::Sha256;
use sqlx::{PgPool, Row};

const MAX_WEBHOOK_BODY: usize = 1024 * 1024;
const SIGNATURE_TOLERANCE_SECONDS: f64 = 300.0;
const PLANS: [&str; 3] = ["free", "plus", "pro"];

fn stripe_key() -> String {
    let api = std::env::var("STRIPE_API").unwrap_or_default();
    let trimmed = api.trim();
    if !trimmed.is_empty() {
        return trimmed.to_string();
    }
    std::env::var("STRIPE_SECRET_KEY")
        .unwrap_or_default()
        .trim()
        .to_string()
}

fn webhook_secret() -> String {
    std::env::var("STRIPE_WEBHOOK_SECRET")
        .unwrap_or_default()
        .trim()
        .to_string()
}

/// Node `verifyStripeSignature`: HMAC-SHA256 of `<timestamp>.<raw body>`.
pub(crate) fn verify_stripe_signature(
    raw_body: &[u8],
    header: Option<&str>,
    secret: &str,
    now_ms: u64,
) -> bool {
    if secret.is_empty() {
        return false;
    }
    let Some(header) = header else {
        return false;
    };
    if header.is_empty() {
        return false;
    }
    let mut timestamp: Option<&str> = None;
    let mut signatures: Vec<&str> = Vec::new();
    for part in header.split(',') {
        let Some(index) = part.find('=') else {
            continue;
        };
        let key = &part[..index];
        let value = &part[index + 1..];
        if key == "t" {
            timestamp = Some(value);
        } else if key == "v1" {
            signatures.push(value);
        }
    }
    let Some(timestamp) = timestamp.filter(|value| !value.is_empty()) else {
        return false;
    };
    if signatures.is_empty() {
        return false;
    }
    // Node `Number(timestamp)` accepts surrounding whitespace and numeric
    // strings; anything else gives NaN and fails the finite check.
    let Ok(stamp) = timestamp.trim().parse::<f64>() else {
        return false;
    };
    if !stamp.is_finite() {
        return false;
    }
    let now_seconds = (now_ms / 1000) as f64;
    let age = (now_seconds - stamp).abs();
    if !age.is_finite() || age > SIGNATURE_TOLERANCE_SECONDS {
        return false;
    }
    let Some(mut mac) = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).ok() else {
        return false;
    };
    mac.update(timestamp.as_bytes());
    mac.update(b".");
    mac.update(raw_body);
    let expected = mac.finalize().into_bytes();
    signatures.iter().any(|value| {
        // Node Buffer.from(value, 'hex') reads hex pairs and stops at the
        // first non-hex character or a trailing odd digit.
        let mut bytes = Vec::new();
        let chars: Vec<u8> = value.bytes().collect();
        let mut index = 0usize;
        while index + 1 < chars.len() {
            let Some(high) = (chars[index] as char).to_digit(16) else {
                break;
            };
            let Some(low) = (chars[index + 1] as char).to_digit(16) else {
                break;
            };
            bytes.push(((high << 4) | low) as u8);
            index += 2;
        }
        constant_time_equal(&expected, &bytes)
    })
}

/// JS truthiness for values decoded from JSON.
fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(flag)) => *flag,
        Some(Value::Number(number)) => number.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        Some(Value::String(text)) => !text.is_empty(),
        Some(Value::Array(_)) | Some(Value::Object(_)) => true,
    }
}

/// JS `Number(value)` for the shapes Stripe events carry.
fn js_number(value: Option<&Value>) -> f64 {
    match value {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(flag)) => {
            if *flag {
                1.0
            } else {
                0.0
            }
        }
        Some(Value::Number(number)) => number.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(text)) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                0.0
            } else if trimmed == "Infinity" || trimmed == "+Infinity" {
                f64::INFINITY
            } else if trimmed == "-Infinity" {
                f64::NEG_INFINITY
            } else {
                trimmed.parse::<f64>().unwrap_or(f64::NAN)
            }
        }
        Some(Value::Array(items)) => {
            if items.is_empty() {
                0.0
            } else {
                js_number(Some(&items[0]))
            }
        }
        Some(Value::Object(_)) => f64::NAN,
    }
}

/// A scalar value as pg would bind it to a TEXT column; null/undefined and
/// objects become SQL NULL for the fields these events read.
fn nullable_text(value: Option<&Value>) -> Option<String> {
    match value {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => Some(text.clone()),
        Some(Value::Number(number)) => Some(number.to_string()),
        Some(Value::Bool(flag)) => Some(flag.to_string()),
        Some(Value::Array(_)) | Some(Value::Object(_)) => None,
    }
}

/// Node `String(value ?? ...)` for the currency field.
fn currency_text(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => "usd".to_string(),
        Some(other) => js_string_value(Some(other)),
    }
}

fn known_plan(value: Option<&Value>) -> Option<&'static str> {
    match value {
        Some(Value::String(plan)) => PLANS.iter().copied().find(|entry| entry == plan),
        _ => None,
    }
}

fn webhook_failed(db_error: sqlx::Error) -> Response {
    tracing::error!(%db_error, "stripe webhook database error");
    error(StatusCode::INTERNAL_SERVER_ERROR, "Webhook failed.")
}

fn stale_subscription_event(
    last_event_at: i64,
    current_subscription: Option<&str>,
    event_at: Option<i64>,
    deleted: bool,
) -> bool {
    let Some(at) = event_at.filter(|at| *at > 0) else {
        return false;
    };
    if last_event_at > at {
        return true;
    }
    // Stripe event times are whole seconds, so a stale update can share the
    // delete timestamp. Do not let it reactivate a canceled subscription.
    !deleted && last_event_at > 0 && last_event_at == at && current_subscription.is_none()
}

async fn grant_business(
    pool: &PgPool,
    user_id: Option<&str>,
    plan: Option<&Value>,
    customer_id: Option<String>,
    subscription_id: Option<String>,
    event_at: Option<i64>,
) -> Result<(), sqlx::Error> {
    let Some(user_id) = user_id.filter(|value| !value.is_empty()) else {
        return Ok(());
    };
    let plan = known_plan(plan).unwrap_or("free");
    let at = event_at.filter(|at| *at > 0).unwrap_or(0);
    sqlx::query(
        "UPDATE users
            SET plan = $1,
                stripe_customer_id = COALESCE($2, stripe_customer_id),
                stripe_subscription_id = COALESCE($3, stripe_subscription_id),
                stripe_subscription_event_at = GREATEST(stripe_subscription_event_at, $5::bigint)
          WHERE id = $4
            AND ($5::bigint = 0 OR stripe_subscription_event_at = 0 OR stripe_subscription_event_at < $5::bigint)",
    )
    .bind(plan)
    .bind(customer_id)
    .bind(subscription_id)
    .bind(user_id)
    .bind(at)
    .execute(pool)
    .await?;
    Ok(())
}

async fn apply_subscription(
    pool: &PgPool,
    object: &Value,
    deleted: bool,
    event_at: Option<i64>,
) -> Result<(), sqlx::Error> {
    let metadata = object.get("metadata");
    let raw_user = metadata.and_then(|value| value.get("cove_user_id"));
    let user_id = if truthy(raw_user) {
        nullable_text(raw_user)
    } else {
        None
    };
    let customer_id = nullable_text(object.get("customer"));
    let mut tx = pool.begin().await?;
    let mut account: Option<(String, Option<String>, Option<String>, i64)> = None;
    if let Some(user_id) = user_id.as_deref() {
        let row = sqlx::query(
            "SELECT id, plan, stripe_subscription_id,
                    COALESCE(stripe_subscription_event_at, 0)::bigint AS event_at
               FROM users WHERE id = $1 FOR UPDATE",
        )
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await?;
        account = row.map(|row| {
            (
                row.get("id"),
                row.get("plan"),
                row.get("stripe_subscription_id"),
                row.get("event_at"),
            )
        });
    }
    if account.is_none() {
        if let Some(customer) = customer_id.as_deref().filter(|value| !value.is_empty()) {
            let row = sqlx::query(
                "SELECT id, plan, stripe_subscription_id,
                        COALESCE(stripe_subscription_event_at, 0)::bigint AS event_at
                   FROM users WHERE stripe_customer_id = $1 FOR UPDATE",
            )
            .bind(customer)
            .fetch_optional(&mut *tx)
            .await?;
            account = row.map(|row| {
                (
                    row.get("id"),
                    row.get("plan"),
                    row.get("stripe_subscription_id"),
                    row.get("event_at"),
                )
            });
        }
    }
    let Some((account_id, _plan, current_subscription, last_event_at)) = account else {
        return Ok(());
    };
    if event_at.unwrap_or(0) == 0 && last_event_at > 0 && current_subscription.is_none() {
        return Ok(());
    }
    if stale_subscription_event(
        last_event_at,
        current_subscription.as_deref(),
        event_at,
        deleted,
    ) {
        return Ok(());
    }
    // Ignore an older subscription that still sends events after a replacement.
    if let Some(object_id) = object.get("id").filter(|value| truthy(Some(value))) {
        match object_id {
            Value::String(id) => {
                if current_subscription
                    .as_deref()
                    .is_some_and(|current| current != id)
                {
                    return Ok(());
                }
            }
            _ => {
                if current_subscription.is_some() {
                    return Ok(());
                }
            }
        }
    }
    let active = !deleted
        && matches!(
            object.get("status").and_then(Value::as_str),
            Some("active" | "trialing" | "past_due")
        );
    let plan = if active {
        known_plan(
            object
                .get("metadata")
                .and_then(|value| value.get("cove_plan")),
        )
        .unwrap_or("free")
    } else {
        "free"
    };
    // Stripe moved the billing period onto each subscription item. Keep the
    // old top-level field as a fallback, as Node does with `??`.
    let item_period = object
        .get("items")
        .and_then(|items| items.get("data"))
        .and_then(|data| data.get(0))
        .and_then(|item| item.get("current_period_end"));
    let period = match item_period {
        Some(Value::Null) | None => object.get("current_period_end"),
        Some(value) => Some(value),
    };
    let renews = js_number(period);
    let renews_at = if renews.is_finite() && renews > 0.0 {
        Some((renews * 1000.0) as i64)
    } else {
        None
    };
    let subscription_id = if active {
        nullable_text(object.get("id"))
    } else {
        None
    };
    sqlx::query(
        "UPDATE users
            SET plan = $1,
                stripe_customer_id = COALESCE($2, stripe_customer_id),
                stripe_subscription_id = $3,
                plan_renews_at = $4,
                stripe_subscription_event_at = GREATEST(stripe_subscription_event_at, $6::bigint)
          WHERE id = $5",
    )
    .bind(plan)
    .bind(customer_id)
    .bind(subscription_id)
    .bind(renews_at)
    .bind(&account_id)
    .bind(event_at.unwrap_or(0))
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

async fn handle_event(pool: &PgPool, event: &Value) -> Result<(), sqlx::Error> {
    if std::env::var("NODE_ENV").as_deref() == Ok("production")
        && event.get("livemode").and_then(Value::as_bool) != Some(true)
    {
        return Ok(());
    }
    let object = event
        .get("data")
        .and_then(|data| data.get("object"))
        .filter(|value| value.is_object())
        .cloned()
        .unwrap_or_else(|| json!({}));
    let event_type = event.get("type").and_then(Value::as_str).unwrap_or("");
    let event_seconds = js_number(event.get("created"));
    let event_at = if event_seconds.is_finite() && event_seconds > 0.0 {
        Some((event_seconds * 1000.0) as i64)
    } else {
        None
    };
    if event_type == "checkout.session.completed" {
        let kind = object
            .get("metadata")
            .and_then(|metadata| metadata.get("cove_kind"))
            .and_then(Value::as_str);
        let mode = object.get("mode").and_then(Value::as_str).unwrap_or("");
        let payment_status = object
            .get("payment_status")
            .and_then(Value::as_str)
            .unwrap_or("");
        if kind == Some("donation") && mode == "payment" && payment_status == "paid" {
            let user_id = nullable_text(
                object
                    .get("metadata")
                    .and_then(|metadata| metadata.get("cove_user_id")),
            );
            let amount = js_number(object.get("amount_total"));
            let amount = if amount == 0.0 || amount.is_nan() {
                0
            } else {
                amount as i64
            };
            sqlx::query(
                "INSERT INTO donations (session_id, user_id, amount_cents, currency, status, created_at)
                 VALUES ($1, $2, $3, $4, $5, $6)
                 ON CONFLICT (session_id) DO NOTHING",
            )
            .bind(nullable_text(object.get("id")))
            .bind(user_id)
            .bind(amount)
            .bind(currency_text(object.get("currency")))
            .bind("paid")
            .bind(now_ms() as i64)
            .execute(pool)
            .await?;
        } else if kind == Some("subscription")
            && mode == "subscription"
            && matches!(payment_status, "paid" | "no_payment_required")
        {
            let metadata = object.get("metadata");
            let user_id = metadata
                .and_then(|value| value.get("cove_user_id"))
                .filter(|value| truthy(Some(value)));
            let user_id = nullable_text(user_id);
            let plan_value = metadata.and_then(|value| value.get("cove_plan"));
            let customer = object.get("customer").filter(|value| truthy(Some(value)));
            let subscription = object
                .get("subscription")
                .filter(|value| truthy(Some(value)));
            let subscription = nullable_text(subscription).filter(|value| !value.is_empty());
            if let Some(subscription) = subscription {
                let valid_id = !subscription.is_empty()
                    && subscription
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_');
                let active = if valid_id {
                    match crate::billing::stripe_get(&format!("/v1/subscriptions/{subscription}"))
                        .await
                    {
                        Ok(row) => {
                            let status_active = matches!(
                                row.get("status").and_then(Value::as_str),
                                Some("active" | "trialing" | "past_due")
                            );
                            let owner = row
                                .get("metadata")
                                .and_then(|value| value.get("cove_user_id"))
                                .and_then(Value::as_str)
                                .filter(|value| !value.is_empty());
                            let owner_ok = match owner {
                                Some(owner) => user_id.as_deref() == Some(owner),
                                None => true,
                            };
                            status_active && owner_ok
                        }
                        Err(_) => {
                            tracing::warn!("stripe checkout subscription lookup failed");
                            false
                        }
                    }
                } else {
                    false
                };
                if active {
                    grant_business(
                        pool,
                        user_id.as_deref(),
                        plan_value,
                        nullable_text(customer),
                        Some(subscription),
                        event_at,
                    )
                    .await?;
                }
            }
        }
    }
    if event_type == "customer.subscription.created"
        || event_type == "customer.subscription.updated"
    {
        apply_subscription(pool, &object, false, event_at).await?;
    }
    if event_type == "customer.subscription.deleted" {
        apply_subscription(pool, &object, true, event_at).await?;
    }
    Ok(())
}

fn json_error(status: StatusCode, message: &str) -> Response {
    error(status, message)
}

/// POST `/api/stripe/webhook` with the raw request bytes.
pub(crate) async fn stripe_webhook(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let key = stripe_key();
    let secret = webhook_secret();
    if key.is_empty() || secret.is_empty() {
        return json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Billing webhook is not configured.",
        );
    }
    if body.len() > MAX_WEBHOOK_BODY {
        return json_error(StatusCode::PAYLOAD_TOO_LARGE, "That request is too large.");
    }
    // express.raw only fills req.body when the content type matches JSON;
    // anything else behaves like an empty Buffer and fails the signature.
    let is_json = headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(|value| {
            value
                .split(';')
                .next()
                .unwrap_or("")
                .trim()
                .eq_ignore_ascii_case("application/json")
        })
        .unwrap_or(false);
    let raw: &[u8] = if is_json { body.as_ref() } else { &[] };
    let signature = headers
        .get("stripe-signature")
        .and_then(|value| value.to_str().ok());
    if !verify_stripe_signature(raw, signature, &secret, now_ms()) {
        return json_error(StatusCode::BAD_REQUEST, "Bad Stripe signature.");
    }
    let text = String::from_utf8_lossy(raw);
    let Ok(event) = serde_json::from_str::<Value>(&text) else {
        return json_error(StatusCode::BAD_REQUEST, "Bad Stripe event.");
    };
    let id = js_string_value(event.get("id"));
    if id.is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "Bad Stripe event.");
    }
    let Some(pool) = state.db.as_ref() else {
        tracing::error!("stripe webhook received without a database");
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "Webhook failed.");
    };
    let seen = match sqlx::query("SELECT 1 AS seen FROM stripe_events WHERE id = $1")
        .bind(&id)
        .fetch_optional(pool)
        .await
    {
        Ok(row) => row.is_some(),
        Err(db_error) => return webhook_failed(db_error),
    };
    if seen {
        return Json(json!({ "received": true })).into_response();
    }
    if let Err(db_error) = handle_event(pool, &event).await {
        return webhook_failed(db_error);
    }
    let event_type = js_string_value(event.get("type"));
    if let Err(db_error) = sqlx::query(
        "INSERT INTO stripe_events (id, type, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
    )
    .bind(&id)
    .bind(event_type)
    .bind(now_ms() as i64)
    .execute(pool)
    .await
    {
        return webhook_failed(db_error);
    }
    Json(json!({ "received": true })).into_response()
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new().route("/api/stripe/webhook", post(stripe_webhook))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sign(secret: &str, timestamp: &str, body: &[u8]) -> String {
        let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(timestamp.as_bytes());
        mac.update(b".");
        mac.update(body);
        let digest = mac.finalize().into_bytes();
        digest.iter().map(|byte| format!("{byte:02x}")).collect()
    }

    #[test]
    fn signature_matches_node_rules() {
        let body = br#"{"id":"evt_1","type":"customer.subscription.created"}"#;
        let secret = "whsec_test_secret";
        let now = 1_798_113_600_000u64;
        let timestamp = (now / 1000).to_string();
        let signature = sign(secret, &timestamp, body);
        assert!(verify_stripe_signature(
            body,
            Some(&format!("t={timestamp},v1={signature}")),
            secret,
            now
        ));
        // Multiple v1 entries: one bad, one good.
        assert!(verify_stripe_signature(
            body,
            Some(&format!("t={timestamp},v1=deadbeef,v1={signature}")),
            secret,
            now
        ));
        // Wrong signature, wrong secret, missing pieces, and stale timestamps.
        assert!(!verify_stripe_signature(
            body,
            Some(&format!("t={timestamp},v1={}", "0".repeat(64))),
            secret,
            now
        ));
        assert!(!verify_stripe_signature(
            body,
            Some(&format!("t={timestamp},v1={signature}")),
            "other_secret",
            now
        ));
        assert!(!verify_stripe_signature(body, None, secret, now));
        assert!(!verify_stripe_signature(body, Some(""), secret, now));
        assert!(!verify_stripe_signature(body, Some("v1=abc"), secret, now));
        let boundary = (now / 1000 - 300).to_string();
        let boundary_signature = sign(secret, &boundary, body);
        assert!(verify_stripe_signature(
            body,
            Some(&format!("t={boundary},v1={boundary_signature}")),
            secret,
            now
        ));
        let stale = (now / 1000 - 301).to_string();
        let stale_signature = sign(secret, &stale, body);
        assert!(!verify_stripe_signature(
            body,
            Some(&format!("t={stale},v1={stale_signature}")),
            secret,
            now
        ));
        assert!(!verify_stripe_signature(
            &[],
            Some(&format!("t={timestamp},v1={signature}")),
            secret,
            now
        ));
    }

    #[test]
    fn signature_hashes_raw_non_utf8_bytes() {
        let body = &[0x7b, 0xff, 0xfe, 0x7d];
        let secret = "whsec_test_secret";
        let now = 1_798_113_600_000u64;
        let timestamp = (now / 1000).to_string();
        let signature = sign(secret, &timestamp, body);
        assert!(verify_stripe_signature(
            body,
            Some(&format!("t={timestamp},v1={signature}")),
            secret,
            now
        ));
        let lossy = String::from_utf8_lossy(body);
        let text_body = format!("{}.", timestamp);
        let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(text_body.as_bytes());
        mac.update(lossy.as_bytes());
        let lossy_signature: String = mac
            .finalize()
            .into_bytes()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        assert!(!verify_stripe_signature(
            body,
            Some(&format!("t={timestamp},v1={lossy_signature}")),
            secret,
            now
        ));
    }

    #[test]
    fn stale_subscription_events_are_rejected() {
        assert!(stale_subscription_event(1000, None, Some(1000), false));
        assert!(stale_subscription_event(
            2000,
            Some("sub"),
            Some(1000),
            false
        ));
        assert!(!stale_subscription_event(
            1000,
            Some("sub"),
            Some(1000),
            false
        ));
        assert!(!stale_subscription_event(1000, None, Some(1000), true));
        assert!(stale_subscription_event(2000, None, Some(1000), true));
        assert!(!stale_subscription_event(0, None, Some(1000), false));
    }

    #[test]
    fn helper_conversions_follow_js() {
        assert_eq!(js_number(Some(&json!(null))), 0.0);
        assert!(js_number(None).is_nan());
        assert_eq!(js_number(Some(&json!(" 42 "))), 42.0);
        assert!(js_number(Some(&json!("abc"))).is_nan());
        assert_eq!(js_number(Some(&json!(true))), 1.0);
        assert_eq!(currency_text(None), "usd");
        assert_eq!(currency_text(Some(&json!(null))), "usd");
        assert_eq!(currency_text(Some(&json!("eur"))), "eur");
        assert_eq!(known_plan(Some(&json!("plus"))), Some("plus"));
        assert_eq!(known_plan(Some(&json!("gold"))), None);
        assert_eq!(known_plan(Some(&json!(3))), None);
        assert!(truthy(Some(&json!("x"))));
        assert!(!truthy(Some(&json!(""))));
        assert!(!truthy(Some(&json!(0))));
        assert!(truthy(Some(&json!([1]))));
        assert_eq!(nullable_text(Some(&json!(12))), Some("12".to_string()));
        assert_eq!(nullable_text(Some(&json!(null))), None);
    }
}
