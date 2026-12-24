//! Web Push subscription routes and notice payload helpers, ported from the
//! Node `push.mjs` handlers. Sending an encrypted Web Push request needs
//! VAPID ES256 signing plus AES-128-GCM and ECDH P-256 (RFC 8291); those
//! crates are not direct dependencies here, so `notify_user` validates and
//! cleans subscriptions and reports zero sent notices instead of faking one.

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
use std::sync::Once;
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

/// One phone/browser notice, matching the fields Node `notifyUser` accepts.
#[derive(Debug, Clone)]
pub(crate) struct PushNotice {
    pub title: String,
    pub body: String,
    pub url: String,
    pub tag: String,
}

fn push_configured() -> bool {
    let public = std::env::var("VAPID_PUBLIC_KEY")
        .map(|value| value.trim().to_string())
        .unwrap_or_default();
    let private = std::env::var("VAPID_PRIVATE_KEY")
        .map(|value| value.trim().to_string())
        .unwrap_or_default();
    !public.is_empty() && !private.is_empty()
}

/// Node `notifyUser` payload JSON: fixed fallbacks and UTF-16 limits.
pub(crate) fn notice_payload(notice: &PushNotice) -> String {
    let title = {
        let cut = truncate_utf16(&notice.title, 80);
        if cut.is_empty() {
            "Cove".to_string()
        } else {
            cut
        }
    };
    let body = truncate_utf16(&notice.body, 160);
    let url = {
        let cut = truncate_utf16(&notice.url, 300);
        if cut.is_empty() {
            "/".to_string()
        } else {
            cut
        }
    };
    let tag = {
        let cut = truncate_utf16(&notice.tag, 60);
        if cut.is_empty() {
            "cove".to_string()
        } else {
            cut
        }
    };
    serde_json::to_string(&json!({
        "title": title,
        "body": body,
        "url": url,
        "tag": tag,
    }))
    .unwrap_or_default()
}

/// Node `notifyUser`: sends one notice to every device of one person. Never
/// throws. Web Push encryption/signing is not ported (needs crypto crates
/// that are not direct dependencies); invalid stored endpoints are removed
/// and the call returns 0 sent notices.
pub(crate) async fn notify_user(pool: &sqlx::PgPool, user_id: &str, notice: PushNotice) -> usize {
    if !push_configured() || user_id.is_empty() {
        return 0;
    }
    let rows: Vec<(String, String, String)> = match sqlx::query_as(
        "SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = $1",
    )
    .bind(user_id)
    .fetch_all(pool)
    .await
    {
        Ok(rows) => rows,
        Err(_) => return 0,
    };
    if rows.is_empty() {
        return 0;
    }
    let _payload = notice_payload(&notice);
    let mut valid = 0usize;
    for (endpoint, _p256dh, _auth) in &rows {
        if push_endpoint(endpoint).is_none() {
            let _ = sqlx::query("DELETE FROM push_subscriptions WHERE endpoint = $1")
                .bind(endpoint)
                .execute(pool)
                .await;
        } else {
            valid += 1;
        }
    }
    if valid > 0 {
        static WARNED: Once = Once::new();
        WARNED.call_once(|| {
            tracing::warn!(
                subscriptions = valid,
                "Web Push send is not ported; encrypted VAPID/aes128gcm delivery needs crypto dependencies"
            );
        });
    }
    0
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
    fn notice_payload_uses_node_fallbacks_and_utf16_limits() {
        let payload: Value = serde_json::from_str(&notice_payload(&PushNotice {
            title: String::new(),
            body: "😀".repeat(100),
            url: String::new(),
            tag: String::new(),
        }))
        .expect("payload JSON");
        assert_eq!(payload["title"], "Cove");
        assert_eq!(payload["url"], "/");
        assert_eq!(payload["tag"], "cove");
        let body = payload["body"].as_str().unwrap_or_default();
        assert_eq!(body.encode_utf16().count(), 160);
        let custom: Value = serde_json::from_str(&notice_payload(&PushNotice {
            title: "A title".into(),
            body: "hello".into(),
            url: "/dm/1".into(),
            tag: "dm-1".into(),
        }))
        .expect("payload JSON");
        assert_eq!(custom["title"], "A title");
        assert_eq!(custom["body"], "hello");
        assert_eq!(custom["url"], "/dm/1");
        assert_eq!(custom["tag"], "dm-1");
    }

    #[test]
    fn short_text_uses_utf16_slicing() {
        assert_eq!(short_text(Some(&json!("abc")), 2), "ab");
        assert_eq!(short_text(Some(&json!(12)), 10), "");
        assert_eq!(short_text(None, 10), "");
    }
}
