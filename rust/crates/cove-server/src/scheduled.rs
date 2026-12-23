//! Scheduled message storage routes, ported from Node
//! `routes/account/scheduled.mjs`. Delivery stays in the Node worker.

use crate::access::{
    channel_access, channel_for, dm_for_user, is_blocked_either, member_timeout, needs_screening,
    other_member, signed_user, MENTION_EVERYONE_BIT, SEND_MESSAGES_BIT, VIEW_CHANNEL_BIT,
};
use crate::auth::{error, take_rate_limit};
use crate::now_ms;
use crate::preferences::{is_uuid, js_number};
use crate::util::{contact_text, js_len, js_string_value};
use crate::AppState;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use uuid::Uuid;

const MAX_MESSAGE: usize = 4000;
const SCHEDULE_MAX_MS: f64 = 30.0 * 24.0 * 60.0 * 60.0 * 1000.0;

const SCHEDULED_SELECT: &str = "SELECT s.id, s.scope, s.target_id, s.content, s.send_at,
       s.created_at, c.name, g.name, d.name, d.is_group
  FROM scheduled_messages s
  LEFT JOIN channels c ON s.scope = 'channel' AND c.id = s.target_id
  LEFT JOIN guilds g ON g.id = c.guild_id
  LEFT JOIN dms d ON s.scope = 'dm' AND d.id = s.target_id";

type ScheduledRow = (
    String,
    String,
    String,
    String,
    i64,
    i64,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<bool>,
);

fn scheduled_view(row: ScheduledRow) -> Value {
    let (
        id,
        scope,
        target_id,
        content,
        send_at,
        created_at,
        channel_name,
        guild_name,
        dm_name,
        dm_is_group,
    ) = row;
    let channel = scope == "channel";
    let dm_group = scope == "dm" && dm_is_group.unwrap_or(false);
    json!({
        "id": id,
        "scope": scope,
        "targetId": target_id,
        "content": content,
        "sendAt": send_at,
        "createdAt": created_at,
        "channelName": if channel { channel_name } else { None },
        "guildName": if channel { guild_name } else { None },
        "dmName": if dm_group { dm_name } else { None },
    })
}

fn mentions_everyone(content: &str) -> bool {
    let lower = content.to_ascii_lowercase();
    for token in ["@everyone", "@here"] {
        let mut from = 0;
        while let Some(found) = lower[from..].find(token) {
            let end = from + found + token.len();
            let next = lower[end..].chars().next();
            if next.is_none_or(|ch| !(ch.is_ascii_alphanumeric() || ch == '_')) {
                return true;
            }
            from = end;
        }
    }
    false
}

/// GET `/api/scheduled`.
pub(crate) async fn list(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let sql = format!("{SCHEDULED_SELECT} WHERE s.user_id = $1 ORDER BY s.send_at ASC LIMIT 100");
    let rows: Result<Vec<ScheduledRow>, sqlx::Error> =
        sqlx::query_as(&sql).bind(&user_id).fetch_all(&pool).await;
    let rows = match rows {
        Ok(rows) => rows,
        Err(db_error) => {
            tracing::error!(%db_error, "scheduled list failed");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Something went wrong on the server.",
            );
        }
    };
    let scheduled: Vec<Value> = rows.into_iter().map(scheduled_view).collect();
    Json(json!({ "scheduled": scheduled })).into_response()
}

/// POST `/api/scheduled`.
pub(crate) async fn create(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("schedule:{user_id}"), 30, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let scope = js_string_value(body.get("scope"));
    let target_id = js_string_value(body.get("targetId"));
    if (scope != "channel" && scope != "dm") || !is_uuid(&target_id) {
        return error(StatusCode::BAD_REQUEST, "Pick a conversation.");
    }
    let content = contact_text(body.get("content"));
    if content.is_empty() {
        return error(StatusCode::BAD_REQUEST, "Write a message first.");
    }
    if js_len(&content) > MAX_MESSAGE {
        return error(StatusCode::BAD_REQUEST, "Message is too long.");
    }
    let Some(send_at) = body.get("sendAt").and_then(js_number) else {
        return error(
            StatusCode::BAD_REQUEST,
            "Pick a time between 1 second and 30 days from now.",
        );
    };
    let at = now_ms();
    let at_f = at as f64;
    if !send_at.is_finite() || send_at < at_f + 1000.0 || send_at > at_f + SCHEDULE_MAX_MS {
        return error(
            StatusCode::BAD_REQUEST,
            "Pick a time between 1 second and 30 days from now.",
        );
    }
    if scope == "channel" {
        let channel = match channel_for(&pool, &target_id, &user_id).await {
            Ok(Some(channel)) => channel,
            Ok(None) => return error(StatusCode::NOT_FOUND, "Channel not found."),
            Err(db_error) => {
                tracing::error!(%db_error, "scheduled channel lookup failed");
                return error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Something went wrong on the server.",
                );
            }
        };
        if channel.kind != "text" {
            return error(StatusCode::NOT_FOUND, "Channel not found.");
        }
        let access = match channel_access(&pool, &channel.id, &channel.guild_id, &user_id).await {
            Ok(Some(access)) => access,
            Ok(None) => return error(StatusCode::FORBIDDEN, "You cannot send messages there."),
            Err(db_error) => {
                tracing::error!(%db_error, "scheduled channel access failed");
                return error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Something went wrong on the server.",
                );
            }
        };
        if access.bits & (VIEW_CHANNEL_BIT | SEND_MESSAGES_BIT)
            != (VIEW_CHANNEL_BIT | SEND_MESSAGES_BIT)
        {
            return error(StatusCode::FORBIDDEN, "You cannot send messages there.");
        }
        let timeout = match member_timeout(&pool, &channel.guild_id, &user_id, at as i64).await {
            Ok(timeout) => timeout,
            Err(db_error) => {
                tracing::error!(%db_error, "scheduled timeout lookup failed");
                return error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Something went wrong on the server.",
                );
            }
        };
        if timeout > at as i64 {
            return error(StatusCode::FORBIDDEN, "You are timed out in this server.");
        }
        let screening = match needs_screening(&pool, &channel.guild_id, &user_id).await {
            Ok(value) => value,
            Err(db_error) => {
                tracing::error!(%db_error, "scheduled screening lookup failed");
                return error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Something went wrong on the server.",
                );
            }
        };
        if screening {
            return error(
                StatusCode::FORBIDDEN,
                "Accept the server rules before scheduling messages.",
            );
        }
        if mentions_everyone(&content) && access.bits & MENTION_EVERYONE_BIT == 0 {
            return error(
                StatusCode::FORBIDDEN,
                "You cannot ping everyone in this server.",
            );
        }
    } else {
        let dm = match dm_for_user(&pool, &target_id, &user_id).await {
            Ok(Some(dm)) => dm,
            Ok(None) => return error(StatusCode::NOT_FOUND, "Conversation not found."),
            Err(db_error) => {
                tracing::error!(%db_error, "scheduled dm lookup failed");
                return error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Something went wrong on the server.",
                );
            }
        };
        if !dm.is_group && dm.request_state == "pending" {
            return error(
                StatusCode::FORBIDDEN,
                "Wait for them to accept your message request.",
            );
        }
        if !dm.is_group {
            let other = other_member(&dm, &user_id);
            match is_blocked_either(&pool, &user_id, other.as_deref()).await {
                Ok(true) => return error(StatusCode::FORBIDDEN, "You cannot message this person."),
                Ok(false) => {}
                Err(db_error) => {
                    tracing::error!(%db_error, "scheduled block lookup failed");
                    return error(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "Something went wrong on the server.",
                    );
                }
            }
        }
    }
    let id = Uuid::new_v4().to_string();
    let inserted = sqlx::query(
        "INSERT INTO scheduled_messages (id, user_id, scope, target_id, content, send_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)",
    )
    .bind(&id)
    .bind(&user_id)
    .bind(&scope)
    .bind(&target_id)
    .bind(&content)
    .bind(send_at.trunc() as i64)
    .bind(at as i64)
    .execute(&pool)
    .await;
    if let Err(db_error) = inserted {
        tracing::error!(%db_error, "scheduled insert failed");
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Something went wrong on the server.",
        );
    }
    let sql = format!("{SCHEDULED_SELECT} WHERE s.id = $1");
    let row: Result<Option<ScheduledRow>, sqlx::Error> =
        sqlx::query_as(&sql).bind(&id).fetch_optional(&pool).await;
    match row {
        Ok(Some(row)) => (
            StatusCode::CREATED,
            Json(json!({ "scheduled": scheduled_view(row) })),
        )
            .into_response(),
        Ok(None) => error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Something went wrong on the server.",
        ),
        Err(db_error) => {
            tracing::error!(%db_error, "scheduled lookup failed");
            error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Something went wrong on the server.",
            )
        }
    }
}

/// DELETE `/api/scheduled/{id}`.
pub(crate) async fn delete(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let removed = sqlx::query("DELETE FROM scheduled_messages WHERE id = $1 AND user_id = $2")
        .bind(&id)
        .bind(&user_id)
        .execute(&pool)
        .await;
    match removed {
        Ok(result) if result.rows_affected() == 0 => {
            error(StatusCode::NOT_FOUND, "That scheduled message is gone.")
        }
        Ok(_) => Json(json!({ "ok": true })).into_response(),
        Err(db_error) => {
            tracing::error!(%db_error, "scheduled delete failed");
            error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Something went wrong on the server.",
            )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mention_detection_matches_node_word_boundary() {
        assert!(mentions_everyone("hi @everyone"));
        assert!(mentions_everyone("@here now"));
        assert!(mentions_everyone("hi @EVERYONE!"));
        assert!(mentions_everyone("@here"));
        assert!(!mentions_everyone("@everyone2"));
        assert!(!mentions_everyone("@here_x"));
        assert!(!mentions_everyone("@everybody"));
        assert!(!mentions_everyone("mail me @example.com"));
    }
}
