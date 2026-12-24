//! Operator metrics summary, ported from Node `routes/insights.mjs` and the
//! read side of `metrics.mjs`.

use crate::access::signed_user;
use crate::auth::{error, utc_day};
use crate::guild::db_fail;
use crate::media::query_value;
use crate::preferences::number_from_string;
use crate::{now_ms, AppState};
use axum::extract::{RawQuery, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use hmac::{Hmac, Mac};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use sqlx::{PgPool, Row};
use std::sync::OnceLock;

const DAY_MS: i64 = 86_400_000;
const MAX_DAYS: i64 = 90;
const MAX_BY: i64 = 10_000;
const MAX_KEY: usize = 80;
const METRIC_NAMES: [&str; 7] = [
    "visit",
    "signup",
    "active",
    "first_message",
    "join",
    "invite",
    "return",
];

fn valid_metric_name(name: &str) -> bool {
    METRIC_NAMES.contains(&name)
}

fn metric_secret() -> &'static str {
    static SECRET: OnceLock<String> = OnceLock::new();
    SECRET.get_or_init(|| {
        for name in ["METRICS_SECRET", "COVE_BUS_SECRET", "DATABASE_URL"] {
            if let Ok(value) = std::env::var(name) {
                let value = value.trim();
                if !value.is_empty() {
                    return value.to_string();
                }
            }
        }
        uuid::Uuid::new_v4().to_string()
    })
}

fn hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

fn private_key(name: &str, day: &str, key: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(metric_secret().as_bytes())
        .expect("HMAC accepts any key length");
    mac.update(format!("{name}:{day}:{key}").as_bytes());
    hex_lower(&mac.finalize().into_bytes())[..40].to_string()
}

/// Node `onceKey`: trims parts, joins with `:`, hashes if longer than 80.
pub(crate) fn once_key(parts: &[&str]) -> String {
    let joined = parts
        .iter()
        .map(|part| part.trim())
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(":");
    if joined.len() <= MAX_KEY {
        joined
    } else {
        hex_lower(&Sha256::digest(joined.as_bytes()))
    }
}

/// Node `bump`: adds to today's fixed counter. Errors never reach the caller.
pub(crate) async fn bump(pool: &PgPool, name: &str, by: i64) {
    if !valid_metric_name(name) || by <= 0 {
        return;
    }
    let amount = by.min(MAX_BY);
    let result = sqlx::query(
        "INSERT INTO metrics_daily (day, name, count) VALUES ($1, $2, $3)
         ON CONFLICT (day, name) DO UPDATE
           SET count = metrics_daily.count + EXCLUDED.count",
    )
    .bind(utc_day(now_ms() as i64))
    .bind(name)
    .bind(amount)
    .execute(pool)
    .await;
    if let Err(db_error) = result {
        tracing::warn!(%db_error, name, "metrics bump failed");
    }
}

/// Node `bumpOnce`: returns true when this key was new and the counter moved.
pub(crate) async fn bump_once_first(pool: &PgPool, name: &str, key: &str, lifetime: bool) -> bool {
    if !valid_metric_name(name) {
        return false;
    }
    let clean: String = key
        .chars()
        .filter(|ch| !ch.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(MAX_KEY)
        .collect();
    if clean.is_empty() {
        return false;
    }
    let day = if lifetime {
        "once".to_string()
    } else {
        utc_day(now_ms() as i64)
    };
    let stored = private_key(name, &day, &clean);
    let inserted = sqlx::query(
        "INSERT INTO metric_once (day, name, key) VALUES ($1, $2, $3)
         ON CONFLICT (day, name, key) DO NOTHING",
    )
    .bind(&day)
    .bind(name)
    .bind(&stored)
    .execute(pool)
    .await;
    match inserted {
        Ok(result) if result.rows_affected() == 1 => {
            bump(pool, name, 1).await;
            true
        }
        Ok(_) => false,
        Err(db_error) => {
            tracing::warn!(%db_error, name, "metrics once insert failed");
            false
        }
    }
}

/// Node `bumpOnce`: adds once per hashed key per day (or once ever).
pub(crate) async fn bump_once(pool: &PgPool, name: &str, key: &str, lifetime: bool) {
    let _ = bump_once_first(pool, name, key, lifetime).await;
}

fn operator_name() -> String {
    std::env::var("OPERATOR_USERNAME")
        .unwrap_or_else(|_| "hunter".to_string())
        .to_lowercase()
}

/// Node `dayRange(days)`: the last `days` UTC days, oldest first.
pub(crate) fn day_range(days: i64, at: u64) -> Vec<String> {
    let count = days.clamp(1, MAX_DAYS);
    let today = (at as i64).div_euclid(DAY_MS);
    (0..count)
        .map(|offset| utc_day((today - (count - 1 - offset)) * DAY_MS))
        .collect()
}

/// Node `funnelRates(counts)`.
pub(crate) fn funnel_rates(counts: &Map<String, Value>) -> Value {
    let value = |name: &str| -> i64 {
        counts
            .get(name)
            .and_then(Value::as_f64)
            .map(|number| number.trunc() as i64)
            .unwrap_or(0)
            .max(0)
    };
    let rate = |top: i64, bottom: i64| -> Value {
        if bottom > 0 {
            let raw = ((top as f64 / bottom as f64) * 1000.0).round() / 10.0;
            if raw.fract() == 0.0 {
                json!(raw as i64)
            } else {
                json!(raw)
            }
        } else {
            Value::Null
        }
    };
    let visit = value("visit");
    let signup = value("signup");
    let first_message = value("first_message");
    let active = value("active");
    let invite = value("invite");
    json!([
        {
            "id": "signup",
            "label": "Visit to signup",
            "numerator": signup,
            "denominator": visit,
            "rate": rate(signup, visit),
        },
        {
            "id": "first_message",
            "label": "Signup to first message",
            "numerator": first_message,
            "denominator": signup,
            "rate": rate(first_message, signup),
        },
        {
            "id": "invite",
            "label": "Active to invite",
            "numerator": invite,
            "denominator": active,
            "rate": rate(invite, active),
        }
    ])
}

fn days_from_query(raw: Option<&str>) -> i64 {
    let Some(raw) = raw else {
        return 14;
    };
    let Some(number) = number_from_string(raw) else {
        return 14;
    };
    if !number.is_finite() {
        return 14;
    }
    (number.trunc() as i64).clamp(1, MAX_DAYS)
}

/// GET `/api/admin/metrics`.
pub(crate) async fn admin_metrics(
    State(state): State<AppState>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let username: Option<String> =
        match sqlx::query_scalar("SELECT username FROM users WHERE id = $1")
            .bind(&user_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "metrics operator lookup"),
        };
    if username.unwrap_or_default().to_lowercase().as_str() != operator_name() {
        return error(StatusCode::FORBIDDEN, "Not yours.");
    }
    let query = query.unwrap_or_default();
    let days = days_from_query(query_value(&query, "days").as_deref());
    let range = day_range(days, crate::now_ms());
    let first = range.first().cloned().unwrap_or_default();
    let last = range.last().cloned().unwrap_or_default();
    let fetched = sqlx::query(
        "SELECT day, name, count FROM metrics_daily
          WHERE day >= $1 AND day <= $2
          ORDER BY day ASC, name ASC",
    )
    .bind(&first)
    .bind(&last)
    .fetch_all(&pool)
    .await;
    let mut rows: Vec<Value> = Vec::new();
    let mut totals: Map<String, Value> = Map::new();
    match fetched {
        Ok(records) => {
            for record in records {
                let day: String = record.try_get("day").unwrap_or_default();
                let name: String = record.try_get("name").unwrap_or_default();
                let count: i64 = record.try_get::<i64, _>("count").unwrap_or(0);
                let count = count.max(0);
                let current = totals
                    .get(&name)
                    .and_then(Value::as_f64)
                    .map(|value| value as i64)
                    .unwrap_or(0);
                totals.insert(name.clone(), json!(current + count));
                rows.push(json!({ "day": day, "name": name, "count": count }));
            }
        }
        Err(db_error) => {
            tracing::error!(%db_error, "metrics summary read failed");
        }
    }
    let rates = funnel_rates(&totals);
    (
        StatusCode::OK,
        Json(json!({
            "days": range,
            "rows": rows,
            "totals": Value::Object(totals),
            "rates": rates,
        })),
    )
        .into_response()
}

pub(crate) fn routes() -> axum::Router<AppState> {
    use axum::routing::get;
    axum::Router::new().route("/api/admin/metrics", get(admin_metrics))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn day_range_matches_node() {
        // 2026-12-24T12:00:00Z
        let at = 1_798_113_600_000u64;
        assert_eq!(utc_day(at as i64), "2026-12-24");
        assert_eq!(day_range(1, at), vec!["2026-12-24"]);
        assert_eq!(
            day_range(3, at),
            vec!["2026-12-22", "2026-12-23", "2026-12-24"]
        );
        assert_eq!(day_range(0, at).len(), 1);
        assert_eq!(day_range(500, at).len(), 90);
        // Month and year boundary.
        let new_year = 1_767_225_600_000u64; // 2026-01-01T00:00:00Z
        assert_eq!(utc_day(new_year as i64), "2026-01-01");
        assert_eq!(day_range(2, new_year), vec!["2025-12-31", "2026-01-01"]);
    }

    #[test]
    fn query_days_rules_match_node() {
        assert_eq!(days_from_query(None), 14);
        assert_eq!(days_from_query(Some("")), 1);
        assert_eq!(days_from_query(Some("7")), 7);
        assert_eq!(days_from_query(Some(" 7.9 ")), 7);
        assert_eq!(days_from_query(Some("-5")), 1);
        assert_eq!(days_from_query(Some("0")), 1);
        assert_eq!(days_from_query(Some("500")), 90);
        assert_eq!(days_from_query(Some("nope")), 14);
        assert_eq!(days_from_query(Some("Infinity")), 14);
        assert_eq!(days_from_query(Some("0x10")), 16);
    }

    #[test]
    fn funnel_rates_match_node() {
        let mut counts = Map::new();
        counts.insert("visit".into(), json!(200));
        counts.insert("signup".into(), json!(3));
        counts.insert("first_message".into(), json!(0));
        counts.insert("active".into(), json!(0));
        counts.insert("invite".into(), json!(1));
        let rates = funnel_rates(&counts);
        assert_eq!(
            rates,
            json!([
                {
                    "id": "signup",
                    "label": "Visit to signup",
                    "numerator": 3,
                    "denominator": 200,
                    "rate": 1.5
                },
                {
                    "id": "first_message",
                    "label": "Signup to first message",
                    "numerator": 0,
                    "denominator": 3,
                    "rate": 0
                },
                {
                    "id": "invite",
                    "label": "Active to invite",
                    "numerator": 1,
                    "denominator": 0,
                    "rate": null
                }
            ])
        );
        let empty = funnel_rates(&Map::new());
        assert_eq!(empty[0]["rate"], Value::Null);
        assert_eq!(empty[0]["numerator"], 0);
    }
}
