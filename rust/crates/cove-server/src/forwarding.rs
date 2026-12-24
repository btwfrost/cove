//! Channel message forwarding, ported from Node `routes/messages/forwarding.mjs`.
//! Writes the row, checks AutoMod/screening/timeout/slow mode, shapes the
//! message and broadcasts `message:create` like Node.

use crate::access::{
    channel_access, channel_allows, channel_for, member_timeout, needs_screening, signed_user,
    Channel, MENTION_EVERYONE_BIT,
};
use crate::auth::{error, public_user, rate_wait_seconds, take_rate_limit};
use crate::automod::enforce_automod;
use crate::guild::db_fail;
use crate::messages::{
    is_bot_account, load_message, mentions_everyone, new_member_pause, shape_single,
};
use crate::perms;
use crate::preferences::is_uuid;
use crate::util::{js_len, js_string_value, js_trim, json_body, message_text};
use crate::{now_ms, AppState};
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use sqlx::Row;
use uuid::Uuid;

const MAX_MESSAGE: usize = 4000;

struct Original {
    id: String,
    channel_id: String,
    author_id: String,
    content: String,
    created_at: i64,
    embeds: Vec<Value>,
    media_id: Option<String>,
    media_ids: Vec<String>,
    channel_name: String,
    channel_guild_id: Option<String>,
    guild_name: Option<String>,
    username: String,
    author_name: Option<String>,
}

/// POST `/api/messages/:messageId/forward`.
pub(crate) async fn forward(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(message_id): Path<String>,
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
    let at = now_ms();
    if !take_rate_limit(&format!("forward:{user_id}"), 20, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    if !is_uuid(&message_id) {
        return error(StatusCode::NOT_FOUND, "Message not found.");
    }
    let target_raw = js_string_value(body.get("channelId"));
    let target_id = js_trim(&target_raw).to_string();
    if !is_uuid(&target_id) {
        return error(StatusCode::BAD_REQUEST, "Pick a text channel.");
    }

    let row = match sqlx::query(
        "SELECT m.id, m.channel_id, m.author_id, m.content, m.created_at,
                m.embeds::text AS embeds_text, m.media_id, m.media_ids,
                c.name AS channel_name, c.guild_id AS channel_guild_id,
                g.name AS guild_name, u.username,
                COALESCE(NULLIF(gm.nickname, ''), u.display_name, u.username) AS author_name
           FROM messages m
           JOIN channels c ON c.id = m.channel_id
           LEFT JOIN guilds g ON g.id = c.guild_id
           JOIN users u ON u.id = m.author_id
           LEFT JOIN guild_members gm
             ON gm.guild_id = c.guild_id AND gm.user_id = m.author_id
          WHERE m.id = $1",
    )
    .bind(&message_id)
    .fetch_optional(&pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "forward original lookup"),
    };
    let Some(row) = row else {
        return error(StatusCode::NOT_FOUND, "Message not found.");
    };
    let embeds: Vec<Value> = row
        .try_get::<Option<String>, _>("embeds_text")
        .ok()
        .flatten()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|value| match value {
            Value::Array(items) => Some(items),
            _ => None,
        })
        .unwrap_or_default();
    let original = match (
        row.try_get::<String, _>("id"),
        row.try_get::<String, _>("channel_id"),
        row.try_get::<String, _>("author_id"),
        row.try_get::<String, _>("content"),
        row.try_get::<i64, _>("created_at"),
        row.try_get::<Option<String>, _>("media_id"),
        row.try_get::<Option<Vec<String>>, _>("media_ids"),
        row.try_get::<String, _>("channel_name"),
        row.try_get::<Option<String>, _>("channel_guild_id"),
        row.try_get::<Option<String>, _>("guild_name"),
        row.try_get::<String, _>("username"),
        row.try_get::<Option<String>, _>("author_name"),
    ) {
        (
            Ok(id),
            Ok(channel_id),
            Ok(author_id),
            Ok(content),
            Ok(created_at),
            Ok(media_id),
            Ok(media_ids),
            Ok(channel_name),
            Ok(channel_guild_id),
            Ok(guild_name),
            Ok(username),
            Ok(author_name),
        ) => Original {
            id,
            channel_id,
            author_id,
            content,
            created_at,
            embeds,
            media_id,
            media_ids: media_ids.unwrap_or_default(),
            channel_name,
            channel_guild_id,
            guild_name,
            username,
            author_name,
        },
        _ => return db_fail(sqlx::Error::RowNotFound, "forward original columns"),
    };

    match channel_for(&pool, &original.channel_id, &user_id).await {
        Ok(Some(_)) => {}
        Ok(None) => return error(StatusCode::NOT_FOUND, "Message not found."),
        Err(db_error) => return db_fail(db_error, "forward source channel"),
    }
    let target: Channel = match channel_for(&pool, &target_id, &user_id).await {
        Ok(Some(channel)) => channel,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Channel not found."),
        Err(db_error) => return db_fail(db_error, "forward target channel"),
    };
    if target.kind != "text" {
        return error(StatusCode::BAD_REQUEST, "Forward to a text channel.");
    }
    match member_timeout(&pool, &target.guild_id, &user_id, at as i64).await {
        Ok(until) if until > at as i64 => {
            return error(StatusCode::FORBIDDEN, "You are timed out in that server.")
        }
        Ok(_) => {}
        Err(db_error) => return db_fail(db_error, "forward timeout check"),
    }
    if !target.guild_id.is_empty() {
        match needs_screening(&pool, &target.guild_id, &user_id).await {
            Ok(true) => {
                return error(
                    StatusCode::FORBIDDEN,
                    "Accept the server rules before forwarding messages.",
                )
            }
            Ok(false) => {}
            Err(db_error) => return db_fail(db_error, "forward screening check"),
        }
    }
    let access = match channel_access(&pool, &target.id, &target.guild_id, &user_id).await {
        Ok(Some(access)) => access,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Channel not found."),
        Err(db_error) => return db_fail(db_error, "forward access"),
    };
    if !channel_allows(&access, "sendMessages") {
        return error(
            StatusCode::FORBIDDEN,
            perms::denied("sendMessages").unwrap_or("You cannot do that here."),
        );
    }

    let content = message_text(Some(&Value::String(original.content.clone())));
    if js_len(&content) > MAX_MESSAGE {
        return error(StatusCode::BAD_REQUEST, "Message is too long.");
    }
    if content.is_empty() && original.embeds.is_empty() && original.media_id.is_none() {
        return error(StatusCode::BAD_REQUEST, "This message cannot be forwarded.");
    }
    if mentions_everyone(&content) && access.bits & MENTION_EVERYONE_BIT == 0 {
        return error(
            StatusCode::FORBIDDEN,
            "You cannot ping everyone in this server.",
        );
    }
    let is_bot = match is_bot_account(&pool, &user_id).await {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "forward bot lookup"),
    };
    match new_member_pause(&pool, &target, &user_id, is_bot, at).await {
        Ok(true) => {
            return error(
                StatusCode::TOO_MANY_REQUESTS,
                "New members wait five seconds between messages.",
            )
        }
        Ok(false) => {}
        Err(db_error) => return db_fail(db_error, "forward new member pause"),
    }
    match enforce_automod(
        &state,
        &pool,
        &target.guild_id,
        &target.id,
        &user_id,
        is_bot,
        &content,
        at,
    )
    .await
    {
        Ok(Some((status, message))) => return error(status, &message),
        Ok(None) => {}
        Err(db_error) => return db_fail(db_error, "forward automod"),
    }
    let slowmode = target.slowmode_seconds.max(0) as u64;
    if slowmode > 0 {
        let key = format!("slow:{user_id}:{}", target.id);
        if !take_rate_limit(&key, 1, slowmode * 1000, at) {
            return error(
                StatusCode::TOO_MANY_REQUESTS,
                &format!("Slow mode: wait {} s.", rate_wait_seconds(&key, at)),
            );
        }
    }

    let author_name = original
        .author_name
        .clone()
        .unwrap_or_else(|| original.username.clone());
    let forwarded_from = json!({
        "messageId": original.id,
        "channelId": original.channel_id,
        "channelName": original.channel_name,
        "guildId": original.channel_guild_id,
        "guildName": original.guild_name,
        "authorId": original.author_id,
        "authorName": author_name,
        "createdAt": original.created_at,
    });
    let id = Uuid::new_v4().to_string();
    let time = at;
    let embeds_json = Value::Array(original.embeds.clone());
    let embeds_text = serde_json::to_string(&embeds_json).unwrap_or_else(|_| "[]".to_string());
    let forwarded_text =
        serde_json::to_string(&forwarded_from).unwrap_or_else(|_| "{}".to_string());
    if let Err(db_error) = sqlx::query(
        "INSERT INTO messages
           (id, channel_id, author_id, content, created_at, embeds, media_id, media_ids, forwarded_from)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9::jsonb)",
    )
    .bind(&id)
    .bind(&target.id)
    .bind(&user_id)
    .bind(&content)
    .bind(time as i64)
    .bind(&embeds_text)
    .bind(&original.media_id)
    .bind(&original.media_ids)
    .bind(&forwarded_text)
    .execute(&pool)
    .await
    {
        return db_fail(db_error, "forward insert");
    }
    let fresh = match load_message(&pool, &id).await {
        Ok(Some(row)) => row,
        Ok(None) => {
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Something went wrong on the server.",
            )
        }
        Err(db_error) => return db_fail(db_error, "forward reload"),
    };
    let message = match shape_single(&pool, &fresh, Some(false)).await {
        Ok(message) => message,
        Err(db_error) => return db_fail(db_error, "forward shaping"),
    };
    let author = match sqlx::query("SELECT * FROM users WHERE id = $1")
        .bind(&user_id)
        .fetch_optional(&pool)
        .await
    {
        Ok(Some(row)) => public_user(&row)
            .ok()
            .and_then(|user| serde_json::to_value(user).ok())
            .unwrap_or(Value::Null),
        Ok(None) => Value::Null,
        Err(db_error) => {
            tracing::warn!(%db_error, "forward author lookup for broadcast failed");
            Value::Null
        }
    };
    crate::realtime_bridge::broadcast_channel(
        &state,
        &target.id,
        &target.guild_id,
        json!({
            "type": "message:create",
            "message": &message,
            "author": author,
        }),
        None,
    )
    .await;
    (StatusCode::CREATED, Json(json!({ "message": message }))).into_response()
}

pub(crate) fn routes() -> axum::Router<AppState> {
    use axum::routing::post;
    axum::Router::new().route("/api/messages/{message_id}/forward", post(forward))
}
