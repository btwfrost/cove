//! Web Push subscription routes, ported from the Node `push.mjs` handlers.

use crate::auth::truncate_utf16;
use crate::auth::{auth_account, client_ip, error, take_rate_limit};
use crate::now_ms;
use crate::AppState;
use axum::body::to_bytes;
use axum::extract::{Request, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use std::net::SocketAddr;
use url::Url;
use uuid::Uuid;

const MAX_PER_ACCOUNT: i64 = 10;
const SUBSCRIBE_MAX_PER_HOUR: u32 = 20;
const SUBSCRIBE_WINDOW_MS: u64 = 60 * 60 * 1000;
const PUSH_HOSTS: [&str; 7] = [
    "fcm.googleapis.com",
    "android.googleapis.com",
    "updates.push.services.mozilla.com",
    "push.services.mozilla.com",
    "notify.windows.com",
    "push.apple.com",
    "web.push.apple.com",
];

fn push_endpoint(value: &str) -> Option<String> {
    let url = Url::parse(value).ok()?;
    if url.scheme() != "https" {
        return None;
    }
    let host = url.host_str()?.to_ascii_lowercase();
    let allowed = PUSH_HOSTS
        .iter()
        .any(|allowed| host == *allowed || host.ends_with(&format!(".{allowed}")));
    if !allowed {
        return None;
    }
    Some(url.to_string())
}

fn short_text(value: Option<&Value>, limit: usize) -> String {
    match value {
        Some(Value::String(text)) => truncate_utf16(text, limit),
        _ => String::new(),
    }
}

async fn signed_in(pool: &sqlx::PgPool, headers: &HeaderMap) -> Result<String, Response> {
    auth_account(pool, headers, now_ms())
        .await
        .map(|account| account.user_id)
}

/// POST `/api/push/subscribe`.
pub(crate) async fn subscribe(State(state): State<AppState>, request: Request) -> Response {
    let peer = request
        .extensions()
        .get::<axum::extract::ConnectInfo<SocketAddr>>()
        .map(|info| info.0.ip().to_string());
    let headers = request.headers().clone();
    let Some(pool) = state.db.as_ref() else {
        return error(StatusCode::UNAUTHORIZED, "You are signed out.");
    };
    let user_id = match signed_in(pool, &headers).await {
        Ok(user_id) => user_id,
        Err(response) => return response,
    };
    if !state.push_enabled() {
        return error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Notices are off on this server.",
        );
    }
    let at = now_ms();
    let ip = client_ip(&headers, peer);
    if !take_rate_limit(
        &format!("push:{ip}"),
        SUBSCRIBE_MAX_PER_HOUR,
        SUBSCRIBE_WINDOW_MS,
        at,
    ) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many tries. Wait an hour.",
        );
    }
    let body = match to_bytes(request.into_body(), 256 * 1024).await {
        Ok(bytes) => serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null),
        Err(_) => return error(StatusCode::BAD_REQUEST, "That subscription is not valid."),
    };
    let endpoint_raw = short_text(body.get("endpoint"), 500);
    let p256dh = short_text(body.pointer("/keys/p256dh"), 200);
    let auth = short_text(body.pointer("/keys/auth"), 100);
    let Some(endpoint) = push_endpoint(&endpoint_raw) else {
        return error(StatusCode::BAD_REQUEST, "That subscription is not valid.");
    };
    if p256dh.is_empty() || auth.is_empty() {
        return error(StatusCode::BAD_REQUEST, "That subscription is not valid.");
    }
    let mine: Result<Option<i64>, sqlx::Error> = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM push_subscriptions WHERE user_id = $1 AND endpoint <> $2",
    )
    .bind(&user_id)
    .bind(&endpoint)
    .fetch_optional(pool)
    .await;
    let mine = match mine {
        Ok(count) => count.unwrap_or(0),
        Err(db_error) => {
            tracing::error!(%db_error, "push subscription count failed");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not save that device.",
            );
        }
    };
    if mine >= MAX_PER_ACCOUNT {
        return error(
            StatusCode::BAD_REQUEST,
            "Ten devices is the limit. Remove one first.",
        );
    }
    let saved = sqlx::query(
        "INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (endpoint) DO UPDATE
           SET p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth
         WHERE push_subscriptions.user_id = EXCLUDED.user_id",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&user_id)
    .bind(&endpoint)
    .bind(&p256dh)
    .bind(&auth)
    .bind(at as i64)
    .execute(pool)
    .await;
    if let Err(db_error) = saved {
        tracing::error!(%db_error, "push subscription save failed");
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not save that device.",
        );
    }
    Json(json!({ "ok": true })).into_response()
}

/// POST `/api/push/unsubscribe`.
pub(crate) async fn unsubscribe(State(state): State<AppState>, request: Request) -> Response {
    let headers = request.headers().clone();
    let Some(pool) = state.db.as_ref() else {
        return error(StatusCode::UNAUTHORIZED, "You are signed out.");
    };
    let user_id = match signed_in(pool, &headers).await {
        Ok(user_id) => user_id,
        Err(response) => return response,
    };
    let body = match to_bytes(request.into_body(), 256 * 1024).await {
        Ok(bytes) => serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null),
        Err(_) => return error(StatusCode::BAD_REQUEST, "Which device?"),
    };
    let endpoint = short_text(body.get("endpoint"), 500);
    if endpoint.is_empty() {
        return error(StatusCode::BAD_REQUEST, "Which device?");
    }
    if let Err(db_error) =
        sqlx::query("DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2")
            .bind(&user_id)
            .bind(&endpoint)
            .execute(pool)
            .await
    {
        tracing::error!(%db_error, "push unsubscribe failed");
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not remove that device.",
        );
    }
    Json(json!({ "ok": true })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn endpoints_match_the_node_allowlist() {
        assert_eq!(
            push_endpoint("https://fcm.googleapis.com/fcm/send/abc"),
            Some("https://fcm.googleapis.com/fcm/send/abc".to_string())
        );
        assert_eq!(
            push_endpoint("https://foo.push.apple.com/x"),
            Some("https://foo.push.apple.com/x".to_string())
        );
        assert_eq!(
            push_endpoint("https://fcm.googleapis.com"),
            Some("https://fcm.googleapis.com/".to_string())
        );
        assert_eq!(push_endpoint("http://fcm.googleapis.com/x"), None);
        assert_eq!(
            push_endpoint("https://fcm.googleapis.com.evil.test/x"),
            None
        );
        assert_eq!(push_endpoint("https://evil-fcm.googleapis.com/x"), None);
        assert_eq!(push_endpoint("not a url"), None);
        assert_eq!(push_endpoint(""), None);
    }

    #[test]
    fn short_text_uses_utf16_slicing() {
        assert_eq!(short_text(Some(&json!("abc")), 2), "ab");
        assert_eq!(short_text(Some(&json!(12)), 10), "");
        assert_eq!(short_text(None, 10), "");
    }
}
