//! Notification preferences and the mention and reply inboxes, ported from
//! Node `routes/notifications.mjs`. Realtime notice delivery stays in Node.

use crate::access::{channel_access, channel_allows, signed_user};
use crate::account::media_url;
use crate::auth::{error, take_rate_limit, truncate_utf16};
use crate::guild::db_fail;
use crate::media::query_value;
use crate::preferences::{is_uuid, js_number};
use crate::util::{js_string_exact, js_string_value};
use crate::{now_ms, AppState};
use axum::extract::{RawQuery, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use sqlx::postgres::PgRow;
use sqlx::{PgPool, Row};
use std::collections::HashMap;

const LEVELS: [&str; 3] = ["all", "mentions", "none"];

fn json_or_db_error(result: Result<Value, sqlx::Error>, what: &str) -> Response {
    match result {
        Ok(value) => Json(value).into_response(),
        Err(db_error) => db_fail(db_error, what),
    }
}

fn pref_field(body: &Value, key: &str) -> String {
    js_string_value(body.get(key)).trim().to_string()
}

async fn can_view_channel(
    pool: &PgPool,
    channel_id: &str,
    guild_id: &str,
    user_id: &str,
) -> Result<bool, sqlx::Error> {
    let member: Option<i32> =
        sqlx::query_scalar("SELECT 1 FROM guild_members WHERE guild_id = $1 AND user_id = $2")
            .bind(guild_id)
            .bind(user_id)
            .fetch_optional(pool)
            .await?;
    if member.is_none() {
        return Ok(false);
    }
    Ok(channel_access(pool, channel_id, guild_id, user_id)
        .await?
        .is_some_and(|access| channel_allows(&access, "viewChannel")))
}

/// GET `/api/notification-prefs`.
pub(crate) async fn list_prefs(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms() as i64;
    let done = async {
        let rows = sqlx::query(
            "SELECT guild_id, channel_id, level, expires_at FROM notification_prefs
              WHERE user_id = $1 AND (expires_at IS NULL OR expires_at > $2)",
        )
        .bind(&user_id)
        .bind(at)
        .fetch_all(&pool)
        .await?;
        let mut levels = Vec::with_capacity(rows.len());
        for row in rows {
            let guild_id: String = row.try_get("guild_id")?;
            let channel_id: String = row.try_get("channel_id")?;
            let level: String = row.try_get("level")?;
            let expires_at: Option<i64> = row.try_get("expires_at")?;
            levels.push(json!({
                "guildId": guild_id,
                "channelId": (!channel_id.is_empty()).then_some(channel_id),
                "level": level,
                "expiresAt": expires_at,
            }));
        }
        Ok::<Value, sqlx::Error>(json!({ "levels": levels }))
    }
    .await;
    json_or_db_error(done, "notification prefs lookup")
}

/// PUT `/api/notification-prefs`.
pub(crate) async fn set_pref(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("notify-prefs:{user_id}"), 60, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let guild_id = pref_field(&body, "guildId");
    let channel_id = pref_field(&body, "channelId");
    let level = pref_field(&body, "level");
    if !LEVELS.contains(&level.as_str()) {
        return error(StatusCode::BAD_REQUEST, "Pick all, mentions or none.");
    }
    if guild_id.is_empty() {
        return error(StatusCode::BAD_REQUEST, "Which server?");
    }
    let mut expires_at: Option<i64> = None;
    let duration = body.get("durationMinutes");
    if let Some(value) = duration {
        if !value.is_null() && value.as_str() != Some("") {
            let minutes = js_number(value);
            let valid = minutes.filter(|number| {
                number.is_finite() && number.fract() == 0.0 && *number >= 1.0 && *number <= 43_200.0
            });
            let Some(minutes) = valid else {
                return error(
                    StatusCode::BAD_REQUEST,
                    "Pick a mute time from 1 minute up to 30 days.",
                );
            };
            expires_at = Some(at as i64 + minutes as i64 * 60_000);
        }
    }
    let done = async {
        let member: Option<i32> =
            sqlx::query_scalar("SELECT 1 FROM guild_members WHERE guild_id = $1 AND user_id = $2")
                .bind(&guild_id)
                .bind(&user_id)
                .fetch_optional(&pool)
                .await?;
        if member.is_none() {
            return Ok(Err(error(
                StatusCode::NOT_FOUND,
                "That server is not yours.",
            )));
        }
        if !channel_id.is_empty() {
            let channel: Option<String> =
                sqlx::query_scalar("SELECT id FROM channels WHERE id = $1 AND guild_id = $2")
                    .bind(&channel_id)
                    .bind(&guild_id)
                    .fetch_optional(&pool)
                    .await?;
            if channel.is_none() {
                return Ok(Err(error(
                    StatusCode::NOT_FOUND,
                    "That channel is not in this server.",
                )));
            }
            if !can_view_channel(&pool, &channel_id, &guild_id, &user_id).await? {
                return Ok(Err(error(
                    StatusCode::FORBIDDEN,
                    "You cannot see that channel.",
                )));
            }
        }
        sqlx::query(
            "INSERT INTO notification_prefs (user_id, guild_id, channel_id, level, expires_at)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (user_id, guild_id, channel_id)
             DO UPDATE SET level = EXCLUDED.level, expires_at = EXCLUDED.expires_at",
        )
        .bind(&user_id)
        .bind(&guild_id)
        .bind(&channel_id)
        .bind(&level)
        .bind(expires_at)
        .execute(&pool)
        .await?;
        Ok::<Result<Response, Response>, sqlx::Error>(Ok(Json(json!({
            "ok": true,
            "guildId": guild_id,
            "channelId": (!channel_id.is_empty()).then_some(channel_id),
            "level": level,
            "expiresAt": expires_at,
        }))
        .into_response()))
    }
    .await;
    match done {
        Ok(Ok(response)) => response,
        Ok(Err(response)) => response,
        Err(db_error) => db_fail(db_error, "notification prefs save"),
    }
}

/// DELETE `/api/notification-prefs`.
pub(crate) async fn delete_pref(
    State(state): State<AppState>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("notify-prefs:{user_id}"), 60, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let raw_query = query.as_deref().unwrap_or("");
    let guild_id = query_value(raw_query, "guildId")
        .unwrap_or_default()
        .trim()
        .to_string();
    let channel_id = query_value(raw_query, "channelId")
        .unwrap_or_default()
        .trim()
        .to_string();
    if guild_id.is_empty() {
        return error(StatusCode::BAD_REQUEST, "Which server?");
    }
    let done = async {
        sqlx::query(
            "DELETE FROM notification_prefs WHERE user_id = $1 AND guild_id = $2 AND channel_id = $3",
        )
        .bind(&user_id)
        .bind(&guild_id)
        .bind(&channel_id)
        .execute(&pool)
        .await?;
        Ok::<Value, sqlx::Error>(json!({
            "ok": true,
            "guildId": guild_id,
            "channelId": (!channel_id.is_empty()).then_some(channel_id),
            "cleared": true,
        }))
    }
    .await;
    json_or_db_error(done, "notification prefs delete")
}

struct InboxRow {
    id: String,
    message_id: String,
    parent_id: Option<String>,
    channel_id: String,
    guild_id: String,
    guild_name: String,
    channel_name: String,
    content: String,
    parent_content: Option<String>,
    created_at: i64,
    read_at: Option<i64>,
    author_id: String,
    username: String,
    display_name: String,
    avatar_color: String,
    avatar_media_id: Option<String>,
}

fn inbox_row(row: &PgRow) -> Result<InboxRow, sqlx::Error> {
    Ok(InboxRow {
        id: row.try_get("id")?,
        message_id: row.try_get("message_id")?,
        parent_id: row.try_get::<Option<String>, _>("parent_id").ok().flatten(),
        channel_id: row.try_get("channel_id")?,
        guild_id: row.try_get("guild_id")?,
        guild_name: row.try_get("guild_name")?,
        channel_name: row.try_get("channel_name")?,
        content: row.try_get("content")?,
        parent_content: row
            .try_get::<Option<String>, _>("parent_content")
            .ok()
            .flatten(),
        created_at: row.try_get("created_at")?,
        read_at: row.try_get("read_at")?,
        author_id: row.try_get("author_id")?,
        username: row.try_get("username")?,
        display_name: row.try_get("display_name")?,
        avatar_color: row.try_get("avatar_color")?,
        avatar_media_id: row.try_get("avatar_media_id")?,
    })
}

async fn visible_inbox_rows(
    pool: &PgPool,
    rows: Vec<PgRow>,
    user_id: &str,
) -> Result<Vec<InboxRow>, sqlx::Error> {
    let mut seen: HashMap<String, bool> = HashMap::new();
    let mut visible = Vec::new();
    for row in &rows {
        let parsed = inbox_row(row)?;
        let allowed = match seen.get(&parsed.channel_id) {
            Some(value) => *value,
            None => {
                let value =
                    can_view_channel(pool, &parsed.channel_id, &parsed.guild_id, user_id).await?;
                seen.insert(parsed.channel_id.clone(), value);
                value
            }
        };
        if allowed {
            visible.push(parsed);
        }
    }
    Ok(visible)
}

/// GET `/api/mentions`.
pub(crate) async fn list_mentions(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("mentions:{user_id}"), 60, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let done = async {
        let rows = sqlx::query(
            "SELECT m.id, m.channel_id, m.guild_id, m.message_id, m.created_at, m.read_at,
                    msg.content, u.id AS author_id, u.username, u.display_name,
                    u.avatar_color, u.avatar_media_id,
                    c.name AS channel_name, g.name AS guild_name
               FROM mentions m
               JOIN messages msg ON msg.id = m.message_id
               JOIN users u ON u.id = msg.author_id
               JOIN channels c ON c.id = m.channel_id
               JOIN guilds g ON g.id = m.guild_id
              WHERE m.user_id = $1
              ORDER BY m.created_at DESC
              LIMIT 40",
        )
        .bind(&user_id)
        .fetch_all(&pool)
        .await?;
        let visible = visible_inbox_rows(&pool, rows, &user_id).await?;
        let unread = visible.iter().filter(|row| row.read_at.is_none()).count();
        let mentions: Vec<Value> = visible
            .iter()
            .map(|row| {
                json!({
                    "id": row.id,
                    "messageId": row.message_id,
                    "channelId": row.channel_id,
                    "guildId": row.guild_id,
                    "guildName": row.guild_name,
                    "channelName": row.channel_name,
                    "content": truncate_utf16(&row.content, 240),
                    "createdAt": row.created_at,
                    "readAt": row.read_at,
                    "author": {
                        "id": row.author_id,
                        "username": row.username,
                        "displayName": row.display_name,
                        "avatarColor": row.avatar_color,
                        "avatarUrl": media_url(row.avatar_media_id.clone()),
                    },
                })
            })
            .collect();
        Ok::<Value, sqlx::Error>(json!({ "unread": unread, "mentions": mentions }))
    }
    .await;
    json_or_db_error(done, "mentions lookup")
}

/// GET `/api/replies`.
pub(crate) async fn list_replies(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("replies:{user_id}"), 60, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let done = async {
        let rows = sqlx::query(
            "SELECT r.id, r.channel_id, r.guild_id, r.message_id, r.parent_id, r.created_at,
                    r.read_at, msg.content, parent.content AS parent_content,
                    u.id AS author_id, u.username, u.display_name,
                    u.avatar_color, u.avatar_media_id,
                    c.name AS channel_name, g.name AS guild_name
               FROM reply_alerts r
               JOIN messages msg ON msg.id = r.message_id
               JOIN messages parent ON parent.id = r.parent_id
               JOIN users u ON u.id = msg.author_id
               JOIN channels c ON c.id = r.channel_id
               JOIN guilds g ON g.id = r.guild_id
              WHERE r.user_id = $1
              ORDER BY r.created_at DESC
              LIMIT 40",
        )
        .bind(&user_id)
        .fetch_all(&pool)
        .await?;
        let visible = visible_inbox_rows(&pool, rows, &user_id).await?;
        let unread = visible.iter().filter(|row| row.read_at.is_none()).count();
        let replies: Vec<Value> = visible
            .iter()
            .map(|row| {
                let parent_content = row.parent_content.clone().unwrap_or_default();
                json!({
                    "id": row.id,
                    "messageId": row.message_id,
                    "parentId": row.parent_id,
                    "channelId": row.channel_id,
                    "guildId": row.guild_id,
                    "guildName": row.guild_name,
                    "channelName": row.channel_name,
                    "content": truncate_utf16(&row.content, 240),
                    "parentContent": truncate_utf16(&parent_content, 120),
                    "createdAt": row.created_at,
                    "readAt": row.read_at,
                    "author": {
                        "id": row.author_id,
                        "username": row.username,
                        "displayName": row.display_name,
                        "avatarColor": row.avatar_color,
                        "avatarUrl": media_url(row.avatar_media_id.clone()),
                    },
                })
            })
            .collect();
        Ok::<Value, sqlx::Error>(json!({ "unread": unread, "replies": replies }))
    }
    .await;
    json_or_db_error(done, "replies lookup")
}

fn read_ids(body: &Value) -> Vec<String> {
    let Some(items) = body.get("ids").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut ids: Vec<String> = Vec::new();
    for item in items {
        let id = js_string_exact(item);
        if is_uuid(&id) && !ids.contains(&id) {
            ids.push(id);
        }
    }
    ids
}

/// POST `/api/mentions/read`.
pub(crate) async fn read_mentions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let ids = read_ids(&body);
    let at = now_ms() as i64;
    let done = async {
        if ids.is_empty() {
            sqlx::query(
                "UPDATE mentions SET read_at = $1 WHERE user_id = $2 AND read_at IS NULL",
            )
            .bind(at)
            .bind(&user_id)
            .execute(&pool)
            .await?;
        } else {
            sqlx::query(
                "UPDATE mentions SET read_at = $1 WHERE user_id = $2 AND id = ANY($3::text[]) AND read_at IS NULL",
            )
            .bind(at)
            .bind(&user_id)
            .bind(&ids)
            .execute(&pool)
            .await?;
        }
        Ok::<Value, sqlx::Error>(json!({ "ok": true }))
    }
    .await;
    json_or_db_error(done, "mentions read")
}

/// POST `/api/replies/read`.
pub(crate) async fn read_replies(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let ids = read_ids(&body);
    let at = now_ms() as i64;
    let done = async {
        if ids.is_empty() {
            sqlx::query(
                "UPDATE reply_alerts SET read_at = $1 WHERE user_id = $2 AND read_at IS NULL",
            )
            .bind(at)
            .bind(&user_id)
            .execute(&pool)
            .await?;
        } else {
            sqlx::query(
                "UPDATE reply_alerts SET read_at = $1 WHERE user_id = $2 AND id = ANY($3::text[]) AND read_at IS NULL",
            )
            .bind(at)
            .bind(&user_id)
            .bind(&ids)
            .execute(&pool)
            .await?;
        }
        Ok::<Value, sqlx::Error>(json!({ "ok": true }))
    }
    .await;
    json_or_db_error(done, "replies read")
}
