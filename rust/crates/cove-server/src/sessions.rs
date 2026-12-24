//! Signed-in device list and session revocation, ported from Node devices route.

use crate::auth::{auth_account, error, sha256_hex};
use crate::{now_ms, AppState};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use sqlx::Row;

fn session_id(token: &str) -> String {
    sha256_hex(token).chars().take(16).collect()
}

fn device_or_unknown(device: String) -> String {
    if device.is_empty() {
        "Unknown device".to_string()
    } else {
        device
    }
}

pub(crate) async fn list(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let Some(pool) = state.db.as_ref() else {
        return error(
            StatusCode::SERVICE_UNAVAILABLE,
            "The database is not ready.",
        );
    };
    let now = now_ms();
    let authed = match auth_account(pool, &headers, now).await {
        Ok(authed) => authed,
        Err(response) => return response,
    };
    let current_id = session_id(&authed.token);
    let rows = match sqlx::query(
        "SELECT token, device, created_at, last_seen_at FROM sessions
          WHERE user_id = $1 AND created_at > $2 ORDER BY created_at DESC",
    )
    .bind(&authed.user_id)
    .bind(now as i64 - crate::account::SESSION_MS)
    .fetch_all(pool)
    .await
    {
        Ok(rows) => rows,
        Err(db_error) => {
            tracing::error!(%db_error, "could not load sessions");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not read the sessions.",
            );
        }
    };
    let mut sessions = Vec::with_capacity(rows.len());
    for row in rows {
        let token: String = row.try_get("token").unwrap_or_default();
        let device: String = row.try_get("device").unwrap_or_default();
        let created_at: i64 = row.try_get("created_at").unwrap_or_default();
        let last_seen_at: i64 = row.try_get("last_seen_at").unwrap_or_default();
        let id = session_id(&token);
        sessions.push(json!({
            "id": id,
            "device": device_or_unknown(device),
            "createdAt": created_at,
            "lastSeenAt": if last_seen_at == 0 { created_at } else { last_seen_at },
            "current": id == current_id,
        }));
    }
    let login_rows = match sqlx::query(
        "SELECT id, device, created_at FROM login_events
          WHERE user_id = $1 ORDER BY created_at DESC LIMIT 10",
    )
    .bind(&authed.user_id)
    .fetch_all(pool)
    .await
    {
        Ok(rows) => rows,
        Err(db_error) => {
            tracing::error!(%db_error, "could not load login events");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not read the sessions.",
            );
        }
    };
    let logins: Vec<Value> = login_rows
        .into_iter()
        .map(|row| {
            let id: String = row.try_get("id").unwrap_or_default();
            let device: String = row.try_get("device").unwrap_or_default();
            let created_at: i64 = row.try_get("created_at").unwrap_or_default();
            json!({
                "id": id,
                "device": device_or_unknown(device),
                "at": created_at,
            })
        })
        .collect();
    (
        StatusCode::OK,
        Json(json!({"sessions": sessions, "logins": logins})),
    )
        .into_response()
}

pub(crate) async fn revoke_others(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let Some(pool) = state.db.as_ref() else {
        return error(
            StatusCode::SERVICE_UNAVAILABLE,
            "The database is not ready.",
        );
    };
    let now = now_ms();
    let authed = match auth_account(pool, &headers, now).await {
        Ok(authed) => authed,
        Err(response) => return response,
    };
    let tokens: Vec<String> =
        match sqlx::query_scalar("SELECT token FROM sessions WHERE user_id = $1 AND token <> $2")
            .bind(&authed.user_id)
            .bind(&authed.token)
            .fetch_all(pool)
            .await
        {
            Ok(tokens) => tokens,
            Err(db_error) => {
                tracing::error!(%db_error, "could not load sessions to revoke");
                return error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Could not sign out the other devices.",
                );
            }
        };
    if !tokens.is_empty() {
        if let Err(db_error) =
            sqlx::query("DELETE FROM sessions WHERE user_id = $1 AND token <> $2")
                .bind(&authed.user_id)
                .bind(&authed.token)
                .execute(pool)
                .await
        {
            tracing::error!(%db_error, "could not revoke other sessions");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not sign out the other devices.",
            );
        }
        for token in &tokens {
            state
                .realtime_hub()
                .close_session(token, "signed out elsewhere");
        }
        crate::bus_bridge::revoke_sessions_peers(tokens.clone());
    }
    (
        StatusCode::OK,
        Json(json!({"ok": true, "signedOut": tokens.len()})),
    )
        .into_response()
}

pub(crate) async fn revoke_one(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let Some(pool) = state.db.as_ref() else {
        return error(
            StatusCode::SERVICE_UNAVAILABLE,
            "The database is not ready.",
        );
    };
    let now = now_ms();
    let authed = match auth_account(pool, &headers, now).await {
        Ok(authed) => authed,
        Err(response) => return response,
    };
    let tokens: Vec<String> =
        match sqlx::query_scalar("SELECT token FROM sessions WHERE user_id = $1")
            .bind(&authed.user_id)
            .fetch_all(pool)
            .await
        {
            Ok(tokens) => tokens,
            Err(db_error) => {
                tracing::error!(%db_error, "could not load sessions to revoke one");
                return error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Could not sign out that device.",
                );
            }
        };
    let Some(target) = tokens.into_iter().find(|token| session_id(token) == id) else {
        return error(StatusCode::NOT_FOUND, "That device is not signed in.");
    };
    if target == authed.token {
        return error(StatusCode::BAD_REQUEST, "Use Sign out to end this device.");
    }
    if let Err(db_error) = sqlx::query("DELETE FROM sessions WHERE token = $1")
        .bind(&target)
        .execute(pool)
        .await
    {
        tracing::error!(%db_error, "could not revoke the session");
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not sign out that device.",
        );
    }
    state
        .realtime_hub()
        .close_session(&target, "signed out elsewhere");
    crate::bus_bridge::revoke_session_peers(&target);
    (StatusCode::OK, Json(json!({"ok": true}))).into_response()
}
