//! Saved message drafts, ported from Node `routes/account/drafts.mjs`.

use crate::access::{channel_for, dm_for_user, signed_user};
use crate::auth::{error, take_rate_limit, truncate_utf16};
use crate::now_ms;
use crate::util::{js_string_value, js_trim};
use crate::AppState;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};

const MAX_MESSAGE: usize = 4000;

fn valid_scope(scope: &str) -> bool {
    let Some((kind, target_id)) = scope.split_once(':') else {
        return false;
    };
    if kind != "channel" && kind != "dm" {
        return false;
    }
    let bytes = target_id.as_bytes();
    (8..=64).contains(&bytes.len())
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'-')
}

/// GET `/api/drafts`.
pub(crate) async fn list(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let rows: Result<Vec<(String, String, i64)>, sqlx::Error> = sqlx::query_as(
        "SELECT scope, content, updated_at FROM message_drafts
          WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 200",
    )
    .bind(&user_id)
    .fetch_all(&pool)
    .await;
    let rows = match rows {
        Ok(rows) => rows,
        Err(db_error) => {
            tracing::error!(%db_error, "draft list failed");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Something went wrong on the server.",
            );
        }
    };
    let drafts: Vec<Value> = rows
        .into_iter()
        .map(|(scope, content, updated_at)| {
            json!({ "scope": scope, "content": content, "updatedAt": updated_at })
        })
        .collect();
    Json(json!({ "drafts": drafts })).into_response()
}

/// PUT `/api/drafts`.
pub(crate) async fn save(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("drafts:{user_id}"), 240, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let scope = js_string_value(body.get("scope"));
    if !valid_scope(&scope) {
        return error(StatusCode::BAD_REQUEST, "That draft is not valid.");
    }
    let (kind, target_id) = scope.split_once(':').unwrap_or(("", ""));
    if kind == "channel" {
        match channel_for(&pool, target_id, &user_id).await {
            Ok(Some(_)) => {}
            Ok(None) => return error(StatusCode::NOT_FOUND, "Channel not found."),
            Err(db_error) => {
                tracing::error!(%db_error, "draft channel lookup failed");
                return error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Something went wrong on the server.",
                );
            }
        }
    } else {
        match dm_for_user(&pool, target_id, &user_id).await {
            Ok(Some(_)) => {}
            Ok(None) => return error(StatusCode::NOT_FOUND, "Conversation not found."),
            Err(db_error) => {
                tracing::error!(%db_error, "draft dm lookup failed");
                return error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Something went wrong on the server.",
                );
            }
        }
    }
    let content = match body.get("content").and_then(Value::as_str) {
        Some(raw) => truncate_utf16(raw, MAX_MESSAGE),
        None => String::new(),
    };
    if js_trim(&content).is_empty() {
        if let Err(db_error) =
            sqlx::query("DELETE FROM message_drafts WHERE user_id = $1 AND scope = $2")
                .bind(&user_id)
                .bind(&scope)
                .execute(&pool)
                .await
        {
            tracing::error!(%db_error, "draft delete failed");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Something went wrong on the server.",
            );
        }
        return Json(json!({ "ok": true, "saved": false })).into_response();
    }
    let saved = sqlx::query(
        "INSERT INTO message_drafts (user_id, scope, content, updated_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (user_id, scope) DO UPDATE
           SET content = EXCLUDED.content, updated_at = EXCLUDED.updated_at",
    )
    .bind(&user_id)
    .bind(&scope)
    .bind(&content)
    .bind(at as i64)
    .execute(&pool)
    .await;
    if let Err(db_error) = saved {
        tracing::error!(%db_error, "draft save failed");
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Something went wrong on the server.",
        );
    }
    Json(json!({ "ok": true, "saved": true, "updatedAt": at })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scopes_follow_the_node_pattern() {
        assert!(valid_scope("channel:12345678"));
        assert!(valid_scope("dm:abcdefgh-1234"));
        assert!(valid_scope(&format!("channel:{}", "a".repeat(64))));
        assert!(!valid_scope(&format!("channel:{}", "a".repeat(65))));
        assert!(!valid_scope("channel:short"));
        assert!(!valid_scope("channel:abc_defgh"));
        assert!(!valid_scope("channel:abc/defgh"));
        assert!(!valid_scope("server:12345678"));
        assert!(!valid_scope("channel:12345678:extra"));
    }
}
