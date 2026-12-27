//! Billing routes, ported from Node `server/routes/billing.mjs` and the
//! Stripe client in `server/billing.mjs`. The Stripe webhook raw route is not
//! part of this module.

use crate::access::signed_user;
use crate::auth::{auth_account, client_ip, error, take_rate_limit};
use crate::guild::db_fail;
use crate::preferences::js_number;
use crate::util::{js_number_to_string, js_string_value, js_trim, js_truthy};
use crate::{now_ms, AppState};
use axum::extract::{ConnectInfo, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use sqlx::{PgPool, Row};
use std::net::SocketAddr;

const PLAN_TERMS_VERSION: &str = "2026-12-14";
const DONATION_AMOUNTS: [i64; 4] = [300, 500, 1000, 2500];
const MAX_DONATION_CENTS: f64 = 50_000.0;

struct Plan {
    id: &'static str,
    name: &'static str,
    price_cents: i64,
    servers: i64,
    blurb: &'static str,
    features: &'static [&'static str],
}

const PLANS: [Plan; 3] = [
    Plan {
        id: "free",
        name: "Cove Free",
        price_cents: 0,
        servers: 5,
        blurb: "Everything you need to talk with friends.",
        features: &[
            "5 servers you own",
            "Voice rooms and screen share",
            "10 MB pictures and files",
            "One year of message search",
            "Unlimited direct messages",
        ],
    },
    Plan {
        id: "plus",
        name: "Cove Plus",
        price_cents: 500,
        servers: 10,
        blurb: "More room for your groups and projects.",
        features: &[
            "10 servers you own",
            "Voice rooms and screen share",
            "20 MB files, 10 MB pictures",
            "Three years of message search",
            "A Plus badge on your profile",
            "Unlimited direct messages",
        ],
    },
    Plan {
        id: "pro",
        name: "Cove Pro",
        price_cents: 1000,
        servers: 25,
        blurb: "For busy communities and small teams.",
        features: &[
            "25 servers you own",
            "Voice rooms and screen share",
            "30 MB files, 10 MB pictures",
            "Search every message, with no time limit",
            "A Pro badge on your profile",
            "Unlimited direct messages",
        ],
    },
];

fn plan_of(id: &str) -> Option<&'static Plan> {
    PLANS.iter().find(|plan| plan.id == id)
}

/// The paid plan a live Stripe subscription actually bills for.
pub(crate) fn subscription_plan(object: &Value) -> Option<&'static str> {
    let item = object.pointer("/items/data/0");
    let amount_value = item.and_then(|item| {
        item.get("price")
            .and_then(|price| {
                price
                    .get("unit_amount")
                    .filter(|value| !value.is_null())
                    .or_else(|| {
                        price
                            .get("unit_amount_decimal")
                            .filter(|value| !value.is_null())
                    })
            })
            .or_else(|| {
                item.get("plan")
                    .and_then(|plan| plan.get("amount"))
                    .filter(|value| !value.is_null())
            })
    });
    if let Some(value) = amount_value {
        let amount = js_number(value)?;
        if !amount.is_finite() {
            return None;
        }
        return PLANS
            .iter()
            .find(|plan| plan.id != "free" && plan.price_cents as f64 == amount)
            .map(|plan| plan.id);
    }
    let requested = object
        .get("metadata")
        .and_then(|value| value.get("cove_plan"))
        .map(|value| js_string_value(Some(value)))
        .unwrap_or_default();
    plan_of(&requested)
        .filter(|plan| plan.id != "free")
        .map(|plan| plan.id)
}

fn plans_json() -> Value {
    Value::Array(
        PLANS
            .iter()
            .map(|plan| {
                json!({
                    "id": plan.id,
                    "name": plan.name,
                    "priceCents": plan.price_cents,
                    "servers": plan.servers,
                    "blurb": plan.blurb,
                    "features": plan.features,
                })
            })
            .collect(),
    )
}

#[derive(Debug, Clone)]
pub(crate) struct StripeError {
    status: StatusCode,
    message: String,
}

impl StripeError {
    fn new(status: u16, message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY),
            message: message.into(),
        }
    }
}

fn stripe_error_response(err: StripeError) -> Response {
    error(err.status, &err.message)
}

fn secret_key() -> String {
    let api = std::env::var("STRIPE_API").unwrap_or_default();
    let raw = if api.is_empty() {
        std::env::var("STRIPE_SECRET_KEY").unwrap_or_default()
    } else {
        api
    };
    js_trim(&raw).to_string()
}

fn billing_configured() -> bool {
    !secret_key().is_empty()
}

fn trim_one_slash(value: String) -> String {
    match value.strip_suffix('/') {
        Some(trimmed) => trimmed.to_string(),
        None => value,
    }
}

fn stripe_base() -> String {
    let raw = std::env::var("STRIPE_API_BASE").unwrap_or_default();
    let base = if raw.is_empty() {
        "https://api.stripe.com".to_string()
    } else {
        raw
    };
    trim_one_slash(base)
}

fn site_origin() -> String {
    let raw = std::env::var("SITE_ORIGIN").unwrap_or_default();
    let origin = if raw.is_empty() {
        "https://covevoice.com".to_string()
    } else {
        raw
    };
    trim_one_slash(origin)
}

fn encode_component(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            )
        {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// Node `add(form, key, value)`: skip undefined, null and the empty string.
fn form_add(form: &mut Vec<(String, String)>, key: &str, value: Option<String>) {
    if let Some(value) = value.filter(|value| !value.is_empty()) {
        form.push((key.to_string(), value));
    }
}

fn encode_form(form: &[(String, String)]) -> String {
    let mut serializer = url::form_urlencoded::Serializer::new(String::new());
    for (key, value) in form {
        serializer.append_pair(key, value);
    }
    serializer.finish()
}

pub(crate) async fn stripe_get(path: &str) -> Result<Value, StripeError> {
    let key = secret_key();
    if key.is_empty() {
        return Err(StripeError::new(503, "Billing is not set up yet."));
    }
    let client = reqwest::Client::new();
    let response = client
        .get(format!("{}{}", stripe_base(), path))
        .header("authorization", format!("Bearer {key}"))
        .header("accept", "application/json")
        .header("user-agent", "Cove/1 billing")
        .send()
        .await
        .map_err(|err| StripeError::new(502, err.to_string()))?;
    let ok = response.status().is_success();
    let bytes = response.bytes().await.unwrap_or_default();
    let data: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    if !ok {
        let message = data
            .get("error")
            .and_then(|value| value.get("message"))
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .unwrap_or("Stripe did not accept that request.");
        return Err(StripeError::new(502, message));
    }
    Ok(data)
}

async fn stripe_post(path: &str, form: &[(String, String)]) -> Result<Value, StripeError> {
    let key = secret_key();
    if key.is_empty() {
        return Err(StripeError::new(503, "Billing is not set up yet."));
    }
    let client = reqwest::Client::new();
    let response = client
        .post(format!("{}{}", stripe_base(), path))
        .header("authorization", format!("Bearer {key}"))
        .header("content-type", "application/x-www-form-urlencoded")
        .header("user-agent", "Cove/1 billing")
        .body(encode_form(form))
        .send()
        .await
        .map_err(|err| StripeError::new(502, err.to_string()))?;
    let ok = response.status().is_success();
    let bytes = response.bytes().await.unwrap_or_default();
    let data: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    if !ok {
        let message = data
            .get("error")
            .and_then(|value| value.get("message"))
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .unwrap_or("Stripe did not accept that request.");
        return Err(StripeError::new(502, message));
    }
    Ok(data)
}

#[derive(Debug, Clone)]
struct BillingUser {
    id: String,
    email: Option<String>,
    plan: String,
    stripe_customer_id: Option<String>,
    stripe_subscription_id: Option<String>,
    plan_renews_at: Option<i64>,
    plan_terms_version: Option<String>,
    plan_terms_accepted_at: Option<i64>,
}

async fn load_user(pool: &PgPool, user_id: &str) -> Result<Option<BillingUser>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT id, email, COALESCE(plan, 'free') AS plan, stripe_customer_id,
                stripe_subscription_id, plan_renews_at, plan_terms_version,
                plan_terms_accepted_at
           FROM users WHERE id = $1",
    )
    .bind(user_id)
    .fetch_optional(pool)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    Ok(Some(BillingUser {
        id: row.try_get("id")?,
        email: row.try_get("email").unwrap_or_default(),
        plan: row.try_get("plan").unwrap_or_else(|_| "free".to_string()),
        stripe_customer_id: row.try_get("stripe_customer_id").unwrap_or_default(),
        stripe_subscription_id: row.try_get("stripe_subscription_id").unwrap_or_default(),
        plan_renews_at: row.try_get("plan_renews_at").unwrap_or_default(),
        plan_terms_version: row.try_get("plan_terms_version").unwrap_or_default(),
        plan_terms_accepted_at: row.try_get("plan_terms_accepted_at").unwrap_or_default(),
    }))
}

fn nullish_text(primary: Option<&Value>, fallback: &str) -> String {
    match primary {
        None | Some(Value::Null) => fallback.to_string(),
        Some(value) => js_string_value(Some(value)),
    }
}

fn truthy_text(value: Option<&Value>) -> Option<String> {
    match value {
        None | Some(Value::Null) => None,
        Some(value) => {
            if !js_truthy(Some(value)) {
                None
            } else {
                let text = js_string_value(Some(value));
                if text.is_empty() {
                    None
                } else {
                    Some(text)
                }
            }
        }
    }
}

fn truthy_text_of(value: Option<&str>) -> Option<String> {
    value.filter(|value| !value.is_empty()).map(str::to_string)
}

async fn remember_plan_terms(pool: &PgPool, user_id: &str) {
    let result = sqlx::query(
        "UPDATE users
            SET plan_terms_accepted_at = $1,
                plan_terms_version = $2
          WHERE id = $3",
    )
    .bind(now_ms() as i64)
    .bind(PLAN_TERMS_VERSION)
    .bind(user_id)
    .execute(pool)
    .await;
    if let Err(db_error) = result {
        tracing::error!(%db_error, "billing plan terms record");
    }
}

async fn apply_subscription(
    pool: &PgPool,
    object: &Value,
    deleted: bool,
) -> Result<(), sqlx::Error> {
    let metadata = object.get("metadata");
    let user_id = truthy_text(metadata.and_then(|value| value.get("cove_user_id")));
    let customer_id = object
        .get("customer")
        .filter(|value| !value.is_null())
        .map(|value| match value {
            Value::String(text) => text.clone(),
            other => js_string_value(Some(other)),
        });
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
        if let Some(row) = row {
            account = Some((
                row.try_get("id")?,
                row.try_get("plan").unwrap_or_default(),
                row.try_get("stripe_subscription_id")?,
                row.try_get("event_at")?,
            ));
        }
    }
    if account.is_none() {
        if let Some(customer_id) = customer_id.as_deref().filter(|value| !value.is_empty()) {
            let row = sqlx::query(
                "SELECT id, plan, stripe_subscription_id,
                        COALESCE(stripe_subscription_event_at, 0)::bigint AS event_at
                   FROM users WHERE stripe_customer_id = $1 FOR UPDATE",
            )
            .bind(customer_id)
            .fetch_optional(&mut *tx)
            .await?;
            if let Some(row) = row {
                account = Some((
                    row.try_get("id")?,
                    row.try_get("plan").unwrap_or_default(),
                    row.try_get("stripe_subscription_id")?,
                    row.try_get("event_at")?,
                ));
            }
        }
    }
    let Some((account_id, _plan, stored_subscription, last_event_at)) = account else {
        return Ok(());
    };
    let stored_subscription = stored_subscription.unwrap_or_default();
    // A live refresh has no event time. Do not let it reactivate an account
    // that a newer webhook already canceled.
    if last_event_at > 0 && stored_subscription.is_empty() {
        return Ok(());
    }
    let object_id = object
        .get("id")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty());
    if let (Some(stored), Some(object_id)) = (Some(stored_subscription.as_str()), object_id) {
        if !stored.is_empty() && stored != object_id {
            return Ok(());
        }
    }
    let status = object.get("status").and_then(Value::as_str).unwrap_or("");
    let status_active = !deleted && matches!(status, "active" | "trialing" | "past_due");
    let billed_plan = if status_active {
        subscription_plan(object)
    } else {
        None
    };
    let active = billed_plan.is_some();
    let plan = billed_plan.unwrap_or("free");
    let renews_value = object
        .get("items")
        .and_then(|value| value.get("data"))
        .and_then(|value| value.get(0))
        .and_then(|value| value.get("current_period_end"))
        .filter(|value| !value.is_null())
        .or_else(|| object.get("current_period_end"));
    let renews = renews_value.and_then(js_number);
    let renews_ms = renews
        .filter(|value| value.is_finite() && *value > 0.0)
        .map(|value| (value * 1000.0) as i64);
    let active_subscription = if active {
        object_id.map(str::to_string)
    } else {
        None
    };
    sqlx::query(
        "UPDATE users
            SET plan = $1,
                stripe_customer_id = COALESCE($2, stripe_customer_id),
                stripe_subscription_id = $3,
                plan_renews_at = $4
          WHERE id = $5",
    )
    .bind(plan)
    .bind(customer_id.as_deref())
    .bind(active_subscription)
    .bind(renews_ms)
    .bind(&account_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

async fn grant_business(
    pool: &PgPool,
    user_id: Option<&str>,
    plan: &str,
    customer_id: Option<&str>,
    subscription_id: Option<&str>,
) -> Result<bool, sqlx::Error> {
    let Some(user_id) = user_id.filter(|value| !value.is_empty()) else {
        return Ok(false);
    };
    let plan = plan_of(plan).map(|entry| entry.id).unwrap_or("free");
    let result = sqlx::query(
        "UPDATE users
            SET plan = $1,
                stripe_customer_id = COALESCE($2, stripe_customer_id),
                stripe_subscription_id = COALESCE($3, stripe_subscription_id)
          WHERE id = $4
            AND (COALESCE(stripe_subscription_event_at, 0) = 0
                 OR ($3::text IS NOT NULL AND stripe_subscription_id = $3::text))",
    )
    .bind(plan)
    .bind(truthy_text_of(customer_id))
    .bind(truthy_text_of(subscription_id))
    .bind(user_id)
    .execute(pool)
    .await?;
    Ok(result.rows_affected() > 0)
}

#[derive(Debug)]
struct CheckoutSession {
    url: String,
}

fn checkout_form(
    plan: &str,
    amount: f64,
    origin: &str,
    user: Option<&BillingUser>,
) -> Vec<(String, String)> {
    let is_donation = plan == "donation";
    let success = if is_donation {
        format!("{origin}/donate?donation=thanks&session_id={{CHECKOUT_SESSION_ID}}")
    } else {
        format!("{origin}/settings/account?billing=success&session_id={{CHECKOUT_SESSION_ID}}")
    };
    let cancel = if is_donation {
        format!("{origin}/donate?donation=cancelled")
    } else {
        format!("{origin}/settings/account?billing=cancelled")
    };
    let entry = plan_of(plan);
    let product_name = if is_donation {
        "Donation to Cove".to_string()
    } else {
        entry.map(|entry| entry.name).unwrap_or("").to_string()
    };
    let description = if is_donation {
        "A one-time gift to help pay for Cove.".to_string()
    } else {
        format!(
            "{} servers, billed every month.",
            entry.map(|entry| entry.servers).unwrap_or(0)
        )
    };
    let amount_text = if amount.fract() == 0.0 {
        format!("{}", amount as i64)
    } else {
        js_number_to_string(amount)
    };

    let mut form = Vec::new();
    form_add(
        &mut form,
        "mode",
        Some(
            if is_donation {
                "payment"
            } else {
                "subscription"
            }
            .to_string(),
        ),
    );
    form_add(&mut form, "success_url", Some(success));
    form_add(&mut form, "cancel_url", Some(cancel));
    form_add(
        &mut form,
        "allowed_payment_method_types[0]",
        Some("card".to_string()),
    );
    form_add(&mut form, "allow_promotion_codes", Some("true".to_string()));
    form_add(&mut form, "line_items[0][quantity]", Some("1".to_string()));
    form_add(
        &mut form,
        "line_items[0][price_data][currency]",
        Some("usd".to_string()),
    );
    form_add(
        &mut form,
        "line_items[0][price_data][unit_amount]",
        Some(amount_text),
    );
    form_add(
        &mut form,
        "line_items[0][price_data][product_data][name]",
        Some(product_name),
    );
    form_add(
        &mut form,
        "line_items[0][price_data][product_data][description]",
        Some(description),
    );
    if !is_donation {
        form_add(
            &mut form,
            "line_items[0][price_data][recurring][interval]",
            Some("month".to_string()),
        );
    }
    form_add(
        &mut form,
        "metadata[cove_kind]",
        Some(
            if is_donation {
                "donation"
            } else {
                "subscription"
            }
            .to_string(),
        ),
    );
    form_add(
        &mut form,
        "metadata[cove_plan]",
        Some(if is_donation { "donation" } else { plan }.to_string()),
    );
    if let Some(user) = user {
        form_add(
            &mut form,
            "client_reference_id",
            truthy_text_of(Some(&user.id)),
        );
        if !user.id.is_empty() {
            form_add(&mut form, "metadata[cove_user_id]", Some(user.id.clone()));
            form_add(
                &mut form,
                "subscription_data[metadata][cove_user_id]",
                Some(user.id.clone()),
            );
            form_add(
                &mut form,
                "subscription_data[metadata][cove_plan]",
                Some(plan.to_string()),
            );
        }
        if let Some(customer) = truthy_text_of(user.stripe_customer_id.as_deref()) {
            form_add(&mut form, "customer", Some(customer));
        } else if let Some(email) = truthy_text_of(user.email.as_deref()) {
            form_add(&mut form, "customer_email", Some(email));
        }
    }
    if is_donation {
        form_add(&mut form, "submit_type", Some("donate".to_string()));
        form_add(
            &mut form,
            "customer_creation",
            Some("if_required".to_string()),
        );
    }
    form
}

async fn create_checkout(
    user: Option<&BillingUser>,
    plan: &str,
    donation_cents: Option<f64>,
) -> Result<CheckoutSession, StripeError> {
    let is_donation = plan == "donation";
    let entry = plan_of(plan);
    if !is_donation && entry.is_none() {
        return Err(StripeError::new(400, "That plan is not available."));
    }
    let amount = if is_donation {
        donation_cents.unwrap_or(f64::NAN)
    } else {
        entry
            .map(|entry| entry.price_cents as f64)
            .unwrap_or(f64::NAN)
    };
    if !amount.is_finite() || amount.fract() != 0.0 || amount < 100.0 || amount > MAX_DONATION_CENTS
    {
        return Err(StripeError::new(400, "Choose a donation from $1 to $500."));
    }
    let form = checkout_form(plan, amount, &site_origin(), user);
    let session = stripe_post("/v1/checkout/sessions", &form).await?;
    let url = session
        .get("url")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let Some(url) = url else {
        return Err(StripeError::new(
            502,
            "Stripe did not return a checkout link.",
        ));
    };
    Ok(CheckoutSession { url })
}

async fn change_plan(pool: &PgPool, user: &BillingUser, plan: &str) -> Result<String, StripeError> {
    if plan_of(plan).is_none() || plan == "free" {
        return Err(StripeError::new(400, "That plan is not available."));
    }
    let Some(subscription_id) = user
        .stripe_subscription_id
        .as_deref()
        .filter(|value| !value.is_empty())
    else {
        return Err(StripeError::new(
            400,
            "There is no paid subscription to change.",
        ));
    };
    let current = stripe_get(&format!(
        "/v1/subscriptions/{}",
        encode_component(subscription_id)
    ))
    .await?;
    let item_id = current
        .get("items")
        .and_then(|value| value.get("data"))
        .and_then(|value| value.get(0))
        .and_then(|value| value.get("id"))
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let Some(item_id) = item_id else {
        return Err(StripeError::new(
            502,
            "Stripe did not return a subscription item.",
        ));
    };
    let entry = plan_of(plan).expect("plan checked");
    let mut form = Vec::new();
    form_add(&mut form, "items[0][id]", Some(item_id));
    form_add(&mut form, "items[0][quantity]", Some("1".to_string()));
    form_add(
        &mut form,
        "items[0][price_data][currency]",
        Some("usd".to_string()),
    );
    form_add(
        &mut form,
        "items[0][price_data][unit_amount]",
        Some(entry.price_cents.to_string()),
    );
    form_add(
        &mut form,
        "items[0][price_data][recurring][interval]",
        Some("month".to_string()),
    );
    form_add(
        &mut form,
        "items[0][price_data][product_data][name]",
        Some(entry.name.to_string()),
    );
    form_add(
        &mut form,
        "items[0][price_data][product_data][description]",
        Some(format!("{} servers, billed every month.", entry.servers)),
    );
    form_add(
        &mut form,
        "proration_behavior",
        Some("create_prorations".to_string()),
    );
    form_add(
        &mut form,
        "metadata[cove_kind]",
        Some("subscription".to_string()),
    );
    form_add(&mut form, "metadata[cove_plan]", Some(plan.to_string()));
    form_add(&mut form, "metadata[cove_user_id]", Some(user.id.clone()));
    let updated = stripe_post(
        &format!("/v1/subscriptions/{}", encode_component(subscription_id)),
        &form,
    )
    .await?;
    apply_subscription(pool, &updated, false)
        .await
        .map_err(|db_error| StripeError::new(502, db_error.to_string()))?;
    Ok(plan.to_string())
}

async fn create_portal(customer_id: Option<&str>) -> Result<String, StripeError> {
    let Some(customer_id) = customer_id.filter(|value| !value.is_empty()) else {
        return Err(StripeError::new(
            400,
            "There is no paid subscription to manage.",
        ));
    };
    let mut form = Vec::new();
    form_add(&mut form, "customer", Some(customer_id.to_string()));
    form_add(
        &mut form,
        "return_url",
        Some(format!("{}/settings/account", site_origin())),
    );
    let session = stripe_post("/v1/billing_portal/sessions", &form).await?;
    session
        .get("url")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .ok_or_else(|| StripeError::new(502, "Stripe did not return a billing link."))
}

fn valid_session_id(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("cs_") else {
        return false;
    };
    !rest.is_empty()
        && rest
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
}

async fn confirm_checkout(
    pool: Option<&PgPool>,
    user_id: Option<&str>,
    session_id: Option<&Value>,
) -> Result<Value, StripeError> {
    let session_id = js_string_value(session_id);
    if !valid_session_id(&session_id) {
        return Err(StripeError::new(400, "That checkout is not valid."));
    }
    let session = stripe_get(&format!(
        "/v1/checkout/sessions/{}",
        encode_component(&session_id)
    ))
    .await?;
    let metadata = session.get("metadata");
    let metadata_user = metadata.and_then(|value| value.get("cove_user_id"));
    let owner = if metadata_user.is_none() || metadata_user == Some(&Value::Null) {
        nullish_text(session.get("client_reference_id"), "")
    } else {
        js_string_value(metadata_user)
    };
    if let Some(user_id) = user_id.filter(|value| !value.is_empty()) {
        if !owner.is_empty() && owner != user_id {
            return Err(StripeError::new(
                403,
                "That checkout belongs to another account.",
            ));
        }
    }
    let kind = nullish_text(metadata.and_then(|value| value.get("cove_kind")), "");
    if kind == "donation" {
        if session.get("payment_status").and_then(Value::as_str) != Some("paid") {
            return Err(StripeError::new(400, "That donation is not paid yet."));
        }
        let raw_amount = session
            .get("amount_total")
            .and_then(js_number)
            .filter(|value| value.is_finite() && *value != 0.0)
            .unwrap_or(0.0);
        let amount_cents = raw_amount as i64;
        let currency = nullish_text(session.get("currency"), "usd");
        let Some(pool) = pool else {
            return Err(StripeError::new(502, "Could not confirm the donation."));
        };
        let checkout_id = js_string_value(session.get("id"));
        sqlx::query(
            "INSERT INTO donations (session_id, user_id, amount_cents, currency, status, created_at)
             VALUES ($1, $2, $3, $4, 'paid', $5)
             ON CONFLICT (session_id) DO NOTHING",
        )
        .bind(&checkout_id)
        .bind(user_id.filter(|value| !value.is_empty()))
        .bind(amount_cents as i32)
        .bind(&currency)
        .bind(now_ms() as i64)
        .execute(pool)
        .await
        .map_err(|db_error| StripeError::new(502, db_error.to_string()))?;
        return Ok(json!({ "kind": kind, "amountCents": amount_cents }));
    }
    let Some(user_id) = user_id.filter(|value| !value.is_empty()) else {
        return Err(StripeError::new(400, "That checkout is not a plan."));
    };
    if kind != "subscription" {
        return Err(StripeError::new(400, "That checkout is not a plan."));
    }
    if owner.is_empty() {
        return Err(StripeError::new(400, "That checkout is not valid."));
    }
    if owner != user_id {
        return Err(StripeError::new(
            403,
            "That checkout belongs to another account.",
        ));
    }
    let status = session.get("status").and_then(Value::as_str);
    let payment_status = session.get("payment_status").and_then(Value::as_str);
    if status != Some("complete") || !matches!(payment_status, Some("paid" | "no_payment_required"))
    {
        return Err(StripeError::new(400, "The payment is not complete yet."));
    }
    if session.get("mode").and_then(Value::as_str) != Some("subscription") {
        return Err(StripeError::new(400, "That checkout is not a plan."));
    }
    let customer = session.get("customer").map(|value| match value {
        Value::String(text) => text.clone(),
        other => js_string_value(Some(other)),
    });
    let subscription = session.get("subscription").map(|value| match value {
        Value::String(text) => text.clone(),
        other => js_string_value(Some(other)),
    });
    let Some(subscription_id) = subscription.as_deref().filter(|value| !value.is_empty()) else {
        return Err(StripeError::new(400, "That checkout has no subscription."));
    };
    if !subscription_id
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
    {
        return Err(StripeError::new(400, "That checkout has no subscription."));
    }
    let subscription_row = stripe_get(&format!(
        "/v1/subscriptions/{}",
        encode_component(subscription_id)
    ))
    .await?;
    let subscription_status = subscription_row.get("status").and_then(Value::as_str);
    if !matches!(
        subscription_status,
        Some("active" | "trialing" | "past_due")
    ) {
        return Err(StripeError::new(
            409,
            "That subscription is no longer active.",
        ));
    }
    if let Some(owner) = subscription_row
        .get("metadata")
        .and_then(|value| value.get("cove_user_id"))
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
    {
        if owner != user_id {
            return Err(StripeError::new(
                403,
                "That checkout belongs to another account.",
            ));
        }
    }
    let plan = subscription_plan(&subscription_row)
        .ok_or_else(|| StripeError::new(409, "That subscription has no active paid plan."))?;
    let Some(pool) = pool else {
        return Err(StripeError::new(502, "Could not confirm the payment."));
    };
    let stored: Option<Option<String>> =
        sqlx::query_scalar("SELECT stripe_subscription_id FROM users WHERE id = $1")
            .bind(user_id)
            .fetch_optional(pool)
            .await
            .map_err(|db_error| StripeError::new(502, db_error.to_string()))?;
    let stored = stored.flatten().filter(|value| !value.is_empty());
    if stored
        .as_deref()
        .is_some_and(|current| current != subscription_id)
    {
        return Err(StripeError::new(
            409,
            "That checkout is not for your current subscription.",
        ));
    }
    let changed = grant_business(
        pool,
        Some(user_id),
        plan,
        customer.as_deref(),
        Some(subscription_id),
    )
    .await
    .map_err(|db_error| StripeError::new(502, db_error.to_string()))?;
    if !changed {
        return Err(StripeError::new(
            409,
            "Your subscription changed. Refresh and try again.",
        ));
    }
    Ok(json!({ "kind": kind, "plan": plan }))
}

async fn billing_summary(pool: &PgPool, user: BillingUser) -> Result<Value, sqlx::Error> {
    let mut current = user;
    if billing_configured() {
        if let Some(subscription_id) = current
            .stripe_subscription_id
            .as_deref()
            .filter(|value| !value.is_empty())
        {
            let refreshed = async {
                let subscription = stripe_get(&format!(
                    "/v1/subscriptions/{}",
                    encode_component(subscription_id)
                ))
                .await
                .map_err(|_| ())?;
                apply_subscription(pool, &subscription, false)
                    .await
                    .map_err(|_| ())?;
                load_user(pool, &current.id).await.map_err(|_| ())
            }
            .await;
            if let Ok(Some(reloaded)) = refreshed {
                current = reloaded;
            }
        }
    }
    let limits = plan_of(&current.plan).unwrap_or_else(|| plan_of("free").expect("free plan"));
    let accepted = current.plan_terms_version.as_deref() == Some(PLAN_TERMS_VERSION)
        && current
            .plan_terms_accepted_at
            .is_some_and(|value| value != 0);
    let plans = plans_json();
    Ok(json!({
        "configured": billing_configured(),
        "plan": limits.id,
        "planName": limits.name,
        "renewsAt": current.plan_renews_at.filter(|value| *value != 0),
        "canManage": current.stripe_customer_id.as_deref().is_some_and(|value| !value.is_empty()),
        "termsVersion": PLAN_TERMS_VERSION,
        "termsAccepted": accepted,
        "termsAcceptedAt": current.plan_terms_accepted_at.filter(|value| *value != 0),
        "plans": plans,
        "donationAmounts": DONATION_AMOUNTS,
    }))
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/billing", get(get_billing))
        .route("/api/billing/checkout", post(checkout))
        .route("/api/billing/confirm", post(confirm))
        .route("/api/billing/donation/confirm", post(confirm_donation))
        .route("/api/billing/portal", post(portal))
        .route("/api/billing/donate", post(donate))
}

async fn get_billing(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let mut user = match load_user(&pool, &user_id).await {
        Ok(Some(user)) => user,
        Ok(None) => return error(StatusCode::UNAUTHORIZED, "You are signed out."),
        Err(db_error) => return db_fail(db_error, "billing summary"),
    };
    // Node `req.user` carries the camelCase session shape, which has the
    // Stripe ids but not the raw renewal and plan-terms columns. A live Stripe
    // refresh below reloads the full row from the database.
    user.plan_renews_at = None;
    user.plan_terms_version = None;
    user.plan_terms_accepted_at = None;
    match billing_summary(&pool, user).await {
        Ok(summary) => Json(summary).into_response(),
        Err(db_error) => db_fail(db_error, "billing summary"),
    }
}

async fn checkout(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let plan = js_string_value(body.get("plan"));
    if plan_of(&plan).is_none() || plan == "free" {
        return error(StatusCode::BAD_REQUEST, "Pick Plus or Pro.");
    }
    let at = now_ms();
    if !take_rate_limit(&format!("checkout:{user_id}"), 6, 60_000, at) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many checkout attempts. Wait a minute.",
        );
    }
    if body.get("acceptTerms") != Some(&Value::Bool(true)) {
        return error(
            StatusCode::BAD_REQUEST,
            "Read and accept the plan terms first.",
        );
    }
    let account = match load_user(&pool, &user_id).await {
        Ok(Some(user)) => user,
        Ok(None) => return error(StatusCode::UNAUTHORIZED, "You are signed out."),
        Err(db_error) => return db_fail(db_error, "billing account"),
    };
    let has_subscription = account
        .stripe_subscription_id
        .as_deref()
        .is_some_and(|value| !value.is_empty());
    if has_subscription {
        if account.plan == plan {
            let plan_name = plan_of(&plan).map(|entry| entry.name).unwrap_or("");
            return error(
                StatusCode::CONFLICT,
                &format!("You are already on {plan_name}."),
            );
        }
        return match change_plan(&pool, &account, &plan).await {
            Ok(changed) => {
                remember_plan_terms(&pool, &user_id).await;
                Json(json!({ "changed": true, "plan": changed })).into_response()
            }
            Err(err) => stripe_error_response(err),
        };
    }
    if account.plan != "free" {
        return error(
            StatusCode::CONFLICT,
            "Your paid plan has no active subscription. Use Manage billing or contact support.",
        );
    }
    match create_checkout(Some(&account), &plan, None).await {
        Ok(session) => {
            remember_plan_terms(&pool, &user_id).await;
            Json(json!({ "url": session.url })).into_response()
        }
        Err(err) => stripe_error_response(err),
    }
}

async fn confirm(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("confirm:{user_id}"), 10, 60_000, at) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many requests. Wait a minute.",
        );
    }
    match confirm_checkout(Some(&pool), Some(&user_id), body.get("sessionId")).await {
        Ok(result) => {
            let mut map = serde_json::Map::new();
            map.insert("ok".to_string(), Value::Bool(true));
            if let Value::Object(fields) = result {
                map.extend(fields);
            }
            Json(Value::Object(map)).into_response()
        }
        Err(err) => stripe_error_response(err),
    }
}

async fn confirm_donation(
    State(state): State<AppState>,
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Json(body): Json<Value>,
) -> Response {
    let at = now_ms();
    let ip = client_ip(&headers, Some(peer.ip().to_string()));
    if !take_rate_limit(&format!("donation-confirm:{ip}"), 10, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Too many requests.");
    }
    let pool = state.db.as_ref();
    match confirm_checkout(pool, None, body.get("sessionId")).await {
        Ok(result) => {
            let mut map = serde_json::Map::new();
            map.insert("ok".to_string(), Value::Bool(true));
            if let Value::Object(fields) = result {
                map.extend(fields);
            }
            Json(Value::Object(map)).into_response()
        }
        Err(err) => stripe_error_response(err),
    }
}

async fn portal(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("portal:{user_id}"), 6, 60_000, at) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many requests. Wait a minute.",
        );
    }
    let customer_id = match load_user(&pool, &user_id).await {
        Ok(Some(user)) => user.stripe_customer_id,
        Ok(None) => return error(StatusCode::UNAUTHORIZED, "You are signed out."),
        Err(db_error) => return db_fail(db_error, "billing account"),
    };
    match create_portal(customer_id.as_deref()).await {
        Ok(url) => Json(json!({ "url": url })).into_response(),
        Err(err) => stripe_error_response(err),
    }
}

async fn donate(
    State(state): State<AppState>,
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Json(body): Json<Value>,
) -> Response {
    let at = now_ms();
    let ip = client_ip(&headers, Some(peer.ip().to_string()));
    if !take_rate_limit(&format!("donate:{ip}"), 8, 60_000, at) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many attempts. Wait a minute.",
        );
    }
    let cents = body.get("amountCents").and_then(js_number);
    let mut account: Option<BillingUser> = None;
    if let Some(pool) = state.db.as_ref() {
        if let Ok(authed) = auth_account(pool, &headers, at).await {
            account = load_user(pool, &authed.user_id).await.ok().flatten();
        }
    }
    match create_checkout(account.as_ref(), "donation", cents).await {
        Ok(session) => Json(json!({ "url": session.url })).into_response(),
        Err(err) => stripe_error_response(err),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plan_catalog_matches_shared_public_content() {
        assert_eq!(PLANS.len(), 3);
        assert_eq!(plan_of("free").map(|plan| plan.price_cents), Some(0));
        assert_eq!(plan_of("plus").map(|plan| plan.price_cents), Some(500));
        assert_eq!(
            plan_of("pro").map(|plan| (plan.price_cents, plan.servers)),
            Some((1000, 25))
        );
        assert!(plan_of("gold").is_none());
        assert_eq!(PLAN_TERMS_VERSION, "2026-12-14");
        assert_eq!(DONATION_AMOUNTS, [300, 500, 1000, 2500]);
        let summary = plans_json();
        assert_eq!(summary.as_array().map(Vec::len), Some(3));
        assert_eq!(summary[1]["features"].as_array().map(Vec::len), Some(6));
    }

    #[test]
    fn checkout_form_matches_node_fields() {
        let user = BillingUser {
            id: "user-1".to_string(),
            email: Some("one@example.test".to_string()),
            plan: "free".to_string(),
            stripe_customer_id: None,
            stripe_subscription_id: None,
            plan_renews_at: None,
            plan_terms_version: None,
            plan_terms_accepted_at: None,
        };
        let form = checkout_form("plus", 500.0, "https://cove.test", Some(&user));
        let get = |key: &str| {
            form.iter()
                .find(|(name, _)| name == key)
                .map(|(_, value)| value.as_str())
        };
        assert_eq!(get("mode"), Some("subscription"));
        assert_eq!(get("line_items[0][price_data][unit_amount]"), Some("500"));
        assert_eq!(
            get("line_items[0][price_data][recurring][interval]"),
            Some("month")
        );
        assert_eq!(get("allowed_payment_method_types[0]"), Some("card"));
        assert_eq!(get("payment_method_types[0]"), None);
        assert_eq!(get("metadata[cove_plan]"), Some("plus"));
        assert_eq!(get("metadata[cove_user_id]"), Some("user-1"));
        assert_eq!(get("customer_email"), Some("one@example.test"));
        assert!(get("success_url")
            .unwrap_or_default()
            .contains("session_id={CHECKOUT_SESSION_ID}"));

        let donation = checkout_form("donation", 1000.0, "https://cove.test", None);
        let get = |key: &str| {
            donation
                .iter()
                .find(|(name, _)| name == key)
                .map(|(_, value)| value.as_str())
        };
        assert_eq!(get("mode"), Some("payment"));
        assert_eq!(get("line_items[0][price_data][unit_amount]"), Some("1000"));
        assert_eq!(get("submit_type"), Some("donate"));
        assert_eq!(get("metadata[cove_kind]"), Some("donation"));
        assert_eq!(get("customer_creation"), Some("if_required"));
        assert_eq!(get("client_reference_id"), None);
        assert_eq!(get("line_items[0][price_data][recurring][interval]"), None);
    }

    #[test]
    fn session_ids_and_encoding_follow_node() {
        assert!(valid_session_id("cs_test_123"));
        assert!(valid_session_id("cs_live_A1b2"));
        assert!(!valid_session_id("cs_"));
        assert!(!valid_session_id("cs_test-123"));
        assert!(!valid_session_id("sub_test_123"));
        assert_eq!(encode_component("sub_a/b c"), "sub_a%2Fb%20c");
        assert_eq!(encode_component("a!*'()~_-.b"), "a!*'()~_-.b");
        assert_eq!(form_add_skip(""), None);
    }

    #[test]
    fn subscription_plan_uses_the_live_price_first() {
        let priced = json!({
            "metadata": { "cove_plan": "pro" },
            "items": { "data": [{ "price": { "unit_amount": 500 } }] }
        });
        assert_eq!(subscription_plan(&priced), Some("plus"));
        let unknown_price = json!({
            "metadata": { "cove_plan": "pro" },
            "items": { "data": [{ "price": { "unit_amount": 2500 } }] }
        });
        assert_eq!(subscription_plan(&unknown_price), None);
        let metadata_only = json!({ "metadata": { "cove_plan": "pro" } });
        assert_eq!(subscription_plan(&metadata_only), Some("pro"));
        let free_only = json!({
            "metadata": { "cove_plan": "free" },
            "items": { "data": [{ "price": { "unit_amount": 0 } }] }
        });
        assert_eq!(subscription_plan(&free_only), None);
    }

    fn form_add_skip(value: &str) -> Option<String> {
        let mut form = Vec::new();
        form_add(&mut form, "key", Some(value.to_string()));
        form.into_iter().next().map(|(_, value)| value)
    }
}
