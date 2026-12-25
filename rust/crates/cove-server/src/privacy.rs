//! Account deletion and data export, ported from Node `routes/privacy.mjs`.
//!
//! Live socket close, guild cache invalidation and the peer revoke notice stay
//! in Node; this port deletes the rows, stops the Stripe subscription, clears
//! the objects and clears the session cookie.

use crate::access::signed_user;
use crate::account::COOKIE_NAME;
use crate::auth::{
    dummy_hash, error, secure_request, take_rate_limit, truncate_password, verify_password_async,
    verify_second_factor,
};
use crate::guild::db_fail;
use crate::media::encode_uri_component;
use crate::preferences::{clean_appearance, clean_server_layout};
use crate::r2;
use crate::util::{js_string_value, json_body};
use crate::{now_ms, AppState};
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use sqlx::{PgPool, Row};
use std::collections::HashSet;
use std::time::Duration;

const HOUR: u64 = 60 * 60 * 1000;
const MAX_EXPORT_MESSAGES: i64 = 10_000;

fn operator_name() -> String {
    std::env::var("OPERATOR_USERNAME")
        .ok()
        .map(|value| value.trim().to_lowercase())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "hunter".to_string())
}

fn stripe_secret() -> String {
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

/// Node `cancelSubscriptionNow`: delete the Stripe subscription at once.
/// A subscription Stripe already dropped counts as cancelled.
async fn cancel_subscription_now(subscription_id: &str) -> Result<(), String> {
    let key = stripe_secret();
    if key.is_empty() {
        return Err("Billing is not set up yet.".to_string());
    }
    let base = std::env::var("STRIPE_API_BASE")
        .unwrap_or_else(|_| "https://api.stripe.com".to_string())
        .trim_end_matches('/')
        .to_string();
    let url = format!(
        "{base}/v1/subscriptions/{}",
        encode_uri_component(subscription_id)
    );
    let answer = reqwest::Client::new()
        .delete(url)
        .bearer_auth(&key)
        .header("accept", "application/json")
        .header("user-agent", "Cove/1 billing")
        .timeout(Duration::from_millis(15_000))
        .send()
        .await
        .map_err(|error| error.to_string())?;
    if answer.status().as_u16() == 404 {
        return Ok(());
    }
    let ok = answer.status().is_success();
    let data: Value = answer.json().await.unwrap_or(Value::Null);
    if !ok {
        return Err(data
            .pointer("/error/message")
            .and_then(Value::as_str)
            .unwrap_or("Stripe did not cancel the subscription.")
            .to_string());
    }
    Ok(())
}

/// Node `String(user.username).replace(/[^a-z0-9._-]/gi, '_') || 'account'`.
fn export_file_name(username: &str) -> String {
    let mut cleaned = String::new();
    for unit in username.encode_utf16() {
        let allowed = unit < 128
            && ((unit as u8).is_ascii_alphanumeric() || matches!(unit as u8, b'.' | b'_' | b'-'));
        if allowed {
            cleaned.push(unit as u8 as char);
        } else {
            cleaned.push('_');
        }
    }
    if cleaned.is_empty() {
        "account".to_string()
    } else {
        cleaned
    }
}

async fn run_export(pool: &PgPool, user_id: &str) -> Result<Option<Value>, sqlx::Error> {
    let user = sqlx::query(
        "SELECT id, username, display_name, created_at, accent, bio, appearance, server_layout
           FROM users WHERE id = $1",
    )
    .bind(user_id)
    .fetch_optional(pool)
    .await?;
    let Some(user) = user else {
        return Ok(None);
    };
    let username: String = user.try_get("username")?;
    let display_name: String = user.try_get("display_name")?;
    let created_at: i64 = user.try_get("created_at")?;
    let accent: Option<String> = user.try_get("accent")?;
    let bio: Option<String> = user.try_get("bio")?;
    let appearance_raw: Option<String> = user.try_get("appearance")?;
    let layout_raw: Option<String> = user.try_get("server_layout")?;

    let owned: Vec<(String, String, i64)> = sqlx::query_as(
        "SELECT id, name, created_at FROM guilds WHERE owner_id = $1 ORDER BY created_at",
    )
    .bind(user_id)
    .fetch_all(pool)
    .await?;
    let joined: Vec<(String, String, String, Option<i64>)> = sqlx::query_as(
        "SELECT g.id, g.name, m.role, m.joined_at
           FROM guild_members m JOIN guilds g ON g.id = m.guild_id
          WHERE m.user_id = $1 ORDER BY m.joined_at",
    )
    .bind(user_id)
    .fetch_all(pool)
    .await?;
    let messages_sql = format!(
        "SELECT id, channel_id, content, created_at, edited_at
           FROM messages WHERE author_id = $1
          ORDER BY created_at DESC LIMIT {MAX_EXPORT_MESSAGES}"
    );
    let messages: Vec<(String, String, String, i64, Option<i64>)> = sqlx::query_as(&messages_sql)
        .bind(user_id)
        .fetch_all(pool)
        .await?;
    let dms_sql = format!(
        "SELECT id, dm_id, content, created_at, edited_at
           FROM dm_messages WHERE author_id = $1
          ORDER BY created_at DESC LIMIT {MAX_EXPORT_MESSAGES}"
    );
    let dms: Vec<(String, String, String, i64, Option<i64>)> = sqlx::query_as(&dms_sql)
        .bind(user_id)
        .fetch_all(pool)
        .await?;
    let reports: Vec<(String, Option<String>, i64)> = sqlx::query_as(
        "SELECT reason, note, created_at FROM reports WHERE reporter_id = $1 ORDER BY created_at",
    )
    .bind(user_id)
    .fetch_all(pool)
    .await?;
    let media: Vec<(String, String, String, i32, i64)> = sqlx::query_as(
        "SELECT id, kind, mime, size, created_at FROM media WHERE owner_id = $1 ORDER BY created_at",
    )
    .bind(user_id)
    .fetch_all(pool)
    .await?;

    let allowed: HashSet<String> = joined.iter().map(|(id, _, _, _)| id.clone()).collect();
    let layout_value = layout_raw.map(Value::String).unwrap_or(Value::Null);
    let server_layout =
        clean_server_layout(Some(&layout_value), &allowed).map(|layout| json!(layout));
    let appearance_value = appearance_raw.map(Value::String).unwrap_or(Value::Null);
    let appearance = clean_appearance(Some(&appearance_value)).map(|appearance| json!(appearance));

    let payload = json!({
        "exportedAt": iso_now(now_ms()),
        "profile": {
            "username": username,
            "displayName": display_name,
            "createdAt": created_at,
            "accent": accent,
            "bio": bio,
            "appearance": appearance,
            "serverLayout": server_layout,
        },
        "serversOwned": owned
            .into_iter()
            .map(|(id, name, created_at)| json!({
                "id": id,
                "name": name,
                "createdAt": created_at,
            }))
            .collect::<Vec<_>>(),
        "serversJoined": joined
            .into_iter()
            .map(|(id, name, role, joined_at)| json!({
                "id": id,
                "name": name,
                "role": role,
                "joinedAt": joined_at,
            }))
            .collect::<Vec<_>>(),
        "channelMessages": messages
            .into_iter()
            .map(|(id, channel_id, content, created_at, edited_at)| json!({
                "id": id,
                "channelId": channel_id,
                "content": content,
                "createdAt": created_at,
                "editedAt": edited_at,
            }))
            .collect::<Vec<_>>(),
        "directMessages": dms
            .into_iter()
            .map(|(id, dm_id, content, created_at, edited_at)| json!({
                "id": id,
                "dmId": dm_id,
                "content": content,
                "createdAt": created_at,
                "editedAt": edited_at,
            }))
            .collect::<Vec<_>>(),
        "reportsFiled": reports
            .into_iter()
            .map(|(reason, note, created_at)| json!({
                "reason": reason,
                "note": note.unwrap_or_default(),
                "createdAt": created_at,
            }))
            .collect::<Vec<_>>(),
        "pictures": {
            "note": "Each picture is served at /api/media/<id> while the account exists.",
            "items": media
                .into_iter()
                .map(|(id, kind, mime, size, created_at)| json!({
                    "id": id,
                    "kind": kind,
                    "mime": mime,
                    "size": size,
                    "createdAt": created_at,
                }))
                .collect::<Vec<_>>(),
        },
        "limits": {
            "channelMessages": MAX_EXPORT_MESSAGES,
            "directMessages": MAX_EXPORT_MESSAGES,
        },
    });
    Ok(Some(payload))
}

/// Node `new Date(ms).toISOString()` for the export timestamp.
fn iso_now(ms: u64) -> String {
    let ms = ms as i64;
    let days = ms.div_euclid(86_400_000);
    let rem = ms.rem_euclid(86_400_000);
    let (year, month, day) = civil_from_days(days);
    let hour = rem / 3_600_000;
    let minute = (rem % 3_600_000) / 60_000;
    let second = (rem % 60_000) / 1000;
    let milli = rem % 1000;
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{milli:03}Z")
}

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let shifted = days + 719_468;
    let era = if shifted >= 0 {
        shifted
    } else {
        shifted - 146_096
    } / 146_097;
    let day_of_era = shifted - era * 146_097;
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let year = year_of_era + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let mp = (5 * day_of_year + 2) / 153;
    let day = (day_of_year - (153 * mp + 2) / 5 + 1) as u32;
    let month = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    (if month <= 2 { year + 1 } else { year }, month, day)
}

/// DELETE `/api/account`.
pub(crate) async fn delete_account(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let body = match json_body(&headers, &body) {
        Ok(body) => body,
        Err(response) => return response,
    };
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let now = now_ms();
    if !take_rate_limit(&format!("delete-account:{user_id}"), 3, HOUR, now) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many tries. Wait an hour.",
        );
    }
    let username: Option<String> =
        match sqlx::query_scalar("SELECT username FROM users WHERE id = $1")
            .bind(&user_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "account delete user lookup"),
        };
    let Some(username) = username else {
        return error(StatusCode::UNAUTHORIZED, "Sign in again.");
    };
    if username == operator_name() {
        return error(
            StatusCode::FORBIDDEN,
            "The operator account cannot delete itself.",
        );
    }

    let row: Option<(String, Option<String>, Option<String>)> = match sqlx::query_as(
        "SELECT password_hash, plan, stripe_subscription_id FROM users WHERE id = $1",
    )
    .bind(&user_id)
    .fetch_optional(&pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "account delete password lookup"),
    };
    let raw_password = js_string_value(body.get("password"));
    let password = truncate_password(&raw_password);
    let hash = row
        .as_ref()
        .map(|(hash, _, _)| hash.clone())
        .unwrap_or_else(dummy_hash);
    let valid = verify_password_async(password, hash).await;
    let Some((_, plan, subscription_id)) = row else {
        return error(StatusCode::UNAUTHORIZED, "Sign in again.");
    };
    if !valid {
        return error(StatusCode::FORBIDDEN, "That password did not work.");
    }
    if js_string_value(body.get("confirm")) != "DELETE" {
        return error(StatusCode::BAD_REQUEST, "Type DELETE to confirm.");
    }
    let second_factor_row = match sqlx::query(
        "SELECT id, COALESCE(totp_enabled, FALSE) AS totp_enabled, totp_secret, recovery_codes
           FROM users WHERE id = $1",
    )
    .bind(&user_id)
    .fetch_optional(&pool)
    .await
    {
        Ok(Some(row)) => row,
        Ok(None) => return error(StatusCode::UNAUTHORIZED, "Sign in again."),
        Err(db_error) => return db_fail(db_error, "account delete two-factor lookup"),
    };
    if second_factor_row
        .try_get::<bool, _>("totp_enabled")
        .unwrap_or(false)
    {
        let code = js_string_value(body.get("code"));
        if code.trim().is_empty() {
            return error(StatusCode::BAD_REQUEST, "Enter your two-factor code.");
        }
        match verify_second_factor(&pool, &second_factor_row, &code, now as i64).await {
            Ok(true) => {}
            Ok(false) => return error(StatusCode::FORBIDDEN, "That two-factor code did not work."),
            Err(db_error) => return db_fail(db_error, "account delete two-factor check"),
        }
    }

    let owned: i64 =
        match sqlx::query_scalar("SELECT count(*)::bigint FROM guilds WHERE owner_id = $1")
            .bind(&user_id)
            .fetch_one(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "account delete owned count"),
        };
    if owned > 0 {
        return error(
            StatusCode::CONFLICT,
            "You own a server. Delete or hand over every server first.",
        );
    }

    let paid = plan
        .as_deref()
        .is_some_and(|value| !value.is_empty() && value != "free");
    let subscription = subscription_id.filter(|value| !value.is_empty());
    if paid {
        if let Some(subscription_id) = subscription {
            if let Err(message) = cancel_subscription_now(&subscription_id).await {
                tracing::error!(%message, user_id, "subscription cancel failed");
                return error(
                    StatusCode::BAD_GATEWAY,
                    "Could not stop your paid plan. Try again in a minute.",
                );
            }
        }
    }

    let media: Vec<(String, Option<String>)> =
        match sqlx::query_as("SELECT id, url FROM media WHERE owner_id = $1")
            .bind(&user_id)
            .fetch_all(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "account delete media lookup"),
        };
    for (media_id, url) in media {
        if let Err(r2_error) = r2::forget_media_object(url.as_deref()).await {
            tracing::error!(%r2_error, media_id, "media delete failed");
            return error(
                StatusCode::BAD_GATEWAY,
                "Could not remove your pictures. Try again in a minute.",
            );
        }
    }

    let removed = match sqlx::query("DELETE FROM users WHERE id = $1")
        .bind(&user_id)
        .execute(&pool)
        .await
    {
        Ok(result) => result.rows_affected(),
        Err(db_error) => return db_fail(db_error, "account delete"),
    };
    if removed == 0 {
        return error(StatusCode::UNAUTHORIZED, "Sign in again.");
    }
    let closed = state.realtime_hub().close_user(&user_id, "account deleted");
    crate::bus_bridge::revoke_user_peers(&user_id, None);
    tracing::info!(user_id, closed, "account deleted");
    let secure = secure_request(&headers);
    let cookie = format!(
        "{COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0{}",
        if secure { "; Secure" } else { "" }
    );
    let mut response = Json(json!({ "ok": true })).into_response();
    if let Ok(value) = HeaderValue::from_str(&cookie) {
        response.headers_mut().insert(header::SET_COOKIE, value);
    }
    response
}

/// GET `/api/account/export`.
pub(crate) async fn export_account(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let now = now_ms();
    if !take_rate_limit(&format!("export-account:{user_id}"), 3, HOUR, now) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many copies. Wait an hour.",
        );
    }
    let payload = match run_export(&pool, &user_id).await {
        Ok(Some(payload)) => payload,
        Ok(None) => return error(StatusCode::UNAUTHORIZED, "Sign in again."),
        Err(db_error) => return db_fail(db_error, "account export"),
    };
    let username = payload
        .pointer("/profile/username")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let safe_name = export_file_name(username);
    let body = match serde_json::to_string_pretty(&payload) {
        Ok(text) => text,
        Err(_) => {
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Something went wrong on the server.",
            )
        }
    };
    let mut out = HeaderMap::new();
    out.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    if let Ok(value) =
        HeaderValue::from_str(&format!("attachment; filename=\"cove-{safe_name}.json\""))
    {
        out.insert(header::CONTENT_DISPOSITION, value);
    }
    out.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    (StatusCode::OK, out, body).into_response()
}

pub(crate) fn routes() -> axum::Router<AppState> {
    use axum::routing::{delete, get};
    axum::Router::new()
        .route("/api/account", delete(delete_account))
        .route("/api/account/export", get(export_account))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn export_file_name_matches_node_regex() {
        assert_eq!(export_file_name("ada"), "ada");
        assert_eq!(export_file_name("Ada_Lovelace-1.0"), "Ada_Lovelace-1.0");
        assert_eq!(export_file_name("a b/c"), "a_b_c");
        assert_eq!(export_file_name("josé"), "jos_");
        assert_eq!(export_file_name("😀"), "__");
        assert_eq!(export_file_name(""), "account");
        // Each UTF-16 unit that is not allowed becomes one underscore.
        assert_eq!(export_file_name("x😀y"), "x__y");
    }

    #[test]
    fn iso_timestamp_matches_javascript() {
        assert_eq!(iso_now(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_now(1_798_113_600_250), "2026-12-24T12:00:00.250Z");
        assert_eq!(iso_now(951_782_400_000), "2000-02-29T00:00:00.000Z");
        assert_eq!(iso_now(1_767_225_599_999), "2025-12-31T23:59:59.999Z");
    }
}
