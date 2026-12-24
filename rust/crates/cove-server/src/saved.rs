//! Saved messages, ported from Node `routes/messages/saved.mjs`.

use crate::access::{channel_for, dm_for_user, signed_user};
use crate::account::media_url;
use crate::auth::{error, take_rate_limit};
use crate::guild::db_fail;
use crate::{now_ms, AppState};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use sqlx::PgPool;
use std::collections::HashMap;

const MAX_SAVED: i64 = 200;

struct SavedChannelRow {
    saved_at: i64,
    id: String,
    channel_id: String,
    author_id: String,
    content: String,
    created_at: i64,
    media_id: Option<String>,
    media_ids: Option<Vec<String>>,
    channel_name: String,
    guild_id: String,
    guild_name: String,
    display_name: String,
    avatar_color: String,
    avatar_media_id: Option<String>,
}

struct SavedDmRow {
    saved_at: i64,
    id: String,
    dm_id: String,
    author_id: String,
    content: String,
    created_at: i64,
    media_id: Option<String>,
    media_ids: Option<Vec<String>>,
    display_name: String,
    avatar_color: String,
    avatar_media_id: Option<String>,
    peer_name: Option<String>,
}

fn row_media_ids(media_id: Option<&String>, media_ids: Option<&Vec<String>>) -> Vec<String> {
    match media_ids {
        Some(ids) if !ids.is_empty() => ids.clone(),
        _ => media_id.cloned().into_iter().collect(),
    }
}

async fn fetch_media(pool: &PgPool, ids: &[String]) -> Result<HashMap<String, Value>, sqlx::Error> {
    let mut unique: Vec<String> = Vec::new();
    for id in ids {
        if !unique.contains(id) {
            unique.push(id.clone());
        }
    }
    let mut map = HashMap::new();
    if unique.is_empty() {
        return Ok(map);
    }
    let rows: Vec<(String, String, Option<String>, i32)> =
        sqlx::query_as("SELECT id, mime, name, size FROM media WHERE id = ANY($1::text[])")
            .bind(&unique)
            .fetch_all(pool)
            .await?;
    for (id, mime, name, size) in rows {
        let kind = if mime.starts_with("video/") {
            "video"
        } else if mime.starts_with("image/") {
            "image"
        } else {
            "file"
        };
        map.insert(
            id.clone(),
            json!({
                "url": media_url(Some(id)),
                "type": kind,
                "name": name,
                "size": size,
            }),
        );
    }
    Ok(map)
}

fn attachments_for(
    media_id: Option<&String>,
    media_ids: Option<&Vec<String>>,
    media: &HashMap<String, Value>,
) -> Vec<Value> {
    row_media_ids(media_id, media_ids)
        .iter()
        .filter_map(|id| media.get(id).cloned())
        .collect()
}

/// GET `/api/saved`.
pub(crate) async fn list(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    type ChannelTuple = (
        i64,
        String,
        String,
        String,
        String,
        i64,
        Option<String>,
        Option<Vec<String>>,
        String,
        String,
        String,
        String,
        String,
        Option<String>,
    );
    let channel_rows: Result<Vec<ChannelTuple>, sqlx::Error> = sqlx::query_as(
        "SELECT s.saved_at, m.id, m.channel_id, m.author_id, m.content, m.created_at,
                m.media_id, m.media_ids,
                c.name AS channel_name, g.id AS guild_id, g.name AS guild_name,
                u.display_name, u.avatar_color, u.avatar_media_id
           FROM saved_messages s
           JOIN messages m ON m.id = s.message_id
           JOIN channels c ON c.id = m.channel_id
           JOIN guilds g ON g.id = c.guild_id
           JOIN users u ON u.id = m.author_id
          WHERE s.user_id = $1
          ORDER BY s.saved_at DESC
          LIMIT $2",
    )
    .bind(&user_id)
    .bind(MAX_SAVED)
    .fetch_all(&pool)
    .await;
    let channel_rows: Vec<SavedChannelRow> = match channel_rows {
        Ok(rows) => rows
            .into_iter()
            .map(
                |(
                    saved_at,
                    id,
                    channel_id,
                    author_id,
                    content,
                    created_at,
                    media_id,
                    media_ids,
                    channel_name,
                    guild_id,
                    guild_name,
                    display_name,
                    avatar_color,
                    avatar_media_id,
                )| SavedChannelRow {
                    saved_at,
                    id,
                    channel_id,
                    author_id,
                    content,
                    created_at,
                    media_id,
                    media_ids,
                    channel_name,
                    guild_id,
                    guild_name,
                    display_name,
                    avatar_color,
                    avatar_media_id,
                },
            )
            .collect(),
        Err(db_error) => return db_fail(db_error, "saved channel list"),
    };
    type DmTuple = (
        i64,
        String,
        String,
        String,
        String,
        i64,
        Option<String>,
        Option<Vec<String>>,
        String,
        String,
        Option<String>,
        Option<String>,
    );
    let dm_rows: Result<Vec<DmTuple>, sqlx::Error> = sqlx::query_as(
        "SELECT s.saved_at, m.id, m.dm_id, m.author_id, m.content, m.created_at,
                m.media_id, m.media_ids,
                u.display_name, u.avatar_color, u.avatar_media_id,
                COALESCE(
                  NULLIF(d.name, ''),
                  CASE WHEN d.is_group THEN (
                    SELECT string_agg(u2.display_name, ', ' ORDER BY m2.joined_at)
                      FROM dm_members m2 JOIN users u2 ON u2.id = m2.user_id
                     WHERE m2.dm_id = d.id
                  ) ELSE peer.display_name END,
                  'Group'
                ) AS peer_name
           FROM saved_dm_messages s
           JOIN dm_messages m ON m.id = s.dm_message_id
           JOIN dms d ON d.id = m.dm_id
           JOIN users u ON u.id = m.author_id
           LEFT JOIN users peer ON NOT d.is_group
             AND peer.id = CASE WHEN d.user_a = $1 THEN d.user_b ELSE d.user_a END
          WHERE s.user_id = $1
            AND (EXISTS (SELECT 1 FROM dm_members dm WHERE dm.dm_id = d.id AND dm.user_id = $1)
                 OR d.user_a = $1 OR d.user_b = $1)
          ORDER BY s.saved_at DESC
          LIMIT $2",
    )
    .bind(&user_id)
    .bind(MAX_SAVED)
    .fetch_all(&pool)
    .await;
    let dm_rows: Vec<SavedDmRow> = match dm_rows {
        Ok(rows) => rows
            .into_iter()
            .map(
                |(
                    saved_at,
                    id,
                    dm_id,
                    author_id,
                    content,
                    created_at,
                    media_id,
                    media_ids,
                    display_name,
                    avatar_color,
                    avatar_media_id,
                    peer_name,
                )| SavedDmRow {
                    saved_at,
                    id,
                    dm_id,
                    author_id,
                    content,
                    created_at,
                    media_id,
                    media_ids,
                    display_name,
                    avatar_color,
                    avatar_media_id,
                    peer_name,
                },
            )
            .collect(),
        Err(db_error) => return db_fail(db_error, "saved dm list"),
    };
    let mut all_ids: Vec<String> = Vec::new();
    for row in &channel_rows {
        all_ids.extend(row_media_ids(row.media_id.as_ref(), row.media_ids.as_ref()));
    }
    for row in &dm_rows {
        all_ids.extend(row_media_ids(row.media_id.as_ref(), row.media_ids.as_ref()));
    }
    let media = match fetch_media(&pool, &all_ids).await {
        Ok(media) => media,
        Err(db_error) => return db_fail(db_error, "saved media"),
    };
    let mut visible: Vec<String> = Vec::new();
    let mut seen_channels: Vec<String> = Vec::new();
    for row in &channel_rows {
        if seen_channels.contains(&row.channel_id) {
            continue;
        }
        seen_channels.push(row.channel_id.clone());
        match channel_for(&pool, &row.channel_id, &user_id).await {
            Ok(Some(_)) => visible.push(row.channel_id.clone()),
            Ok(None) => {}
            Err(db_error) => return db_fail(db_error, "saved channel visibility"),
        }
    }
    let mut saved: Vec<(i64, Value)> = Vec::new();
    for row in &channel_rows {
        if !visible.contains(&row.channel_id) {
            continue;
        }
        saved.push((
            row.saved_at,
            json!({
                "id": row.id,
                "channelId": row.channel_id,
                "channelName": row.channel_name,
                "guildId": row.guild_id,
                "guildName": row.guild_name,
                "dmId": Value::Null,
                "dmName": Value::Null,
                "authorId": row.author_id,
                "authorName": row.display_name,
                "authorColor": row.avatar_color,
                "authorAvatarUrl": media_url(row.avatar_media_id.clone()),
                "content": row.content,
                "attachments": attachments_for(row.media_id.as_ref(), row.media_ids.as_ref(), &media),
                "createdAt": row.created_at,
                "savedAt": row.saved_at,
            }),
        ));
    }
    for row in &dm_rows {
        saved.push((
            row.saved_at,
            json!({
                "id": row.id,
                "channelId": Value::Null,
                "channelName": Value::Null,
                "guildId": Value::Null,
                "guildName": Value::Null,
                "dmId": row.dm_id,
                "dmName": row.peer_name,
                "authorId": row.author_id,
                "authorName": row.display_name,
                "authorColor": row.avatar_color,
                "authorAvatarUrl": media_url(row.avatar_media_id.clone()),
                "content": row.content,
                "attachments": attachments_for(row.media_id.as_ref(), row.media_ids.as_ref(), &media),
                "createdAt": row.created_at,
                "savedAt": row.saved_at,
            }),
        ));
    }
    saved.sort_by_key(|item| std::cmp::Reverse(item.0));
    let list: Vec<Value> = saved
        .into_iter()
        .take(MAX_SAVED as usize)
        .map(|(_, value)| value)
        .collect();
    Json(json!({ "saved": list })).into_response()
}

async fn saved_count(pool: &PgPool, user_id: &str) -> Result<i64, sqlx::Error> {
    let count: Option<i64> = sqlx::query_scalar(
        "SELECT (SELECT count(*) FROM saved_messages WHERE user_id = $1)
              + (SELECT count(*) FROM saved_dm_messages WHERE user_id = $1)",
    )
    .bind(user_id)
    .fetch_one(pool)
    .await?;
    Ok(count.unwrap_or(0))
}

async fn already_saved(
    pool: &PgPool,
    table: &str,
    column: &str,
    user_id: &str,
    message_id: &str,
) -> Result<bool, sqlx::Error> {
    let sql = format!("SELECT 1 FROM {table} WHERE user_id = $1 AND {column} = $2");
    let row: Option<i32> = sqlx::query_scalar(&sql)
        .bind(user_id)
        .bind(message_id)
        .fetch_optional(pool)
        .await?;
    Ok(row.is_some())
}

/// PUT `/api/messages/:messageId/save`.
pub(crate) async fn save_channel(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(message_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("saved:{user_id}"), 60, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let row: Option<(String, String)> =
        match sqlx::query_as("SELECT id, channel_id FROM messages WHERE id = $1")
            .bind(&message_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(row) => row,
            Err(db_error) => return db_fail(db_error, "saved message lookup"),
        };
    let Some((id, channel_id)) = row else {
        return error(StatusCode::NOT_FOUND, "Message not found.");
    };
    match channel_for(&pool, &channel_id, &user_id).await {
        Ok(Some(_)) => {}
        Ok(None) => return error(StatusCode::NOT_FOUND, "Message not found."),
        Err(db_error) => return db_fail(db_error, "saved channel lookup"),
    }
    let existing = match already_saved(&pool, "saved_messages", "message_id", &user_id, &id).await {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "saved message check"),
    };
    if !existing {
        match saved_count(&pool, &user_id).await {
            Ok(count) if count >= MAX_SAVED => {
                return error(
                    StatusCode::BAD_REQUEST,
                    "You can save 200 messages. Remove one first.",
                )
            }
            Ok(_) => {}
            Err(db_error) => return db_fail(db_error, "saved count"),
        }
        if let Err(db_error) = sqlx::query(
            "INSERT INTO saved_messages (user_id, message_id, saved_at)
             VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
        )
        .bind(&user_id)
        .bind(&id)
        .bind(at as i64)
        .execute(&pool)
        .await
        {
            return db_fail(db_error, "saved message insert");
        }
    }
    Json(json!({ "ok": true, "savedAt": at, "alreadySaved": existing })).into_response()
}

/// DELETE `/api/messages/:messageId/save`.
pub(crate) async fn unsave_channel(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(message_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("saved:{user_id}"), 60, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    if let Err(db_error) =
        sqlx::query("DELETE FROM saved_messages WHERE user_id = $1 AND message_id = $2")
            .bind(&user_id)
            .bind(&message_id)
            .execute(&pool)
            .await
    {
        return db_fail(db_error, "saved message delete");
    }
    Json(json!({ "ok": true })).into_response()
}

/// PUT `/api/dm-messages/:messageId/save`.
pub(crate) async fn save_dm(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(message_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("saved:{user_id}"), 60, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let row: Option<(String, String)> =
        match sqlx::query_as("SELECT id, dm_id FROM dm_messages WHERE id = $1")
            .bind(&message_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(row) => row,
            Err(db_error) => return db_fail(db_error, "saved dm lookup"),
        };
    let Some((id, dm_id)) = row else {
        return error(StatusCode::NOT_FOUND, "Message not found.");
    };
    match dm_for_user(&pool, &dm_id, &user_id).await {
        Ok(Some(_)) => {}
        Ok(None) => return error(StatusCode::NOT_FOUND, "Message not found."),
        Err(db_error) => return db_fail(db_error, "saved dm membership"),
    }
    let existing =
        match already_saved(&pool, "saved_dm_messages", "dm_message_id", &user_id, &id).await {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "saved dm check"),
        };
    if !existing {
        match saved_count(&pool, &user_id).await {
            Ok(count) if count >= MAX_SAVED => {
                return error(
                    StatusCode::BAD_REQUEST,
                    "You can save 200 messages. Remove one first.",
                )
            }
            Ok(_) => {}
            Err(db_error) => return db_fail(db_error, "saved count"),
        }
        if let Err(db_error) = sqlx::query(
            "INSERT INTO saved_dm_messages (user_id, dm_message_id, saved_at)
             VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
        )
        .bind(&user_id)
        .bind(&id)
        .bind(at as i64)
        .execute(&pool)
        .await
        {
            return db_fail(db_error, "saved dm insert");
        }
    }
    Json(json!({ "ok": true, "savedAt": at, "alreadySaved": existing })).into_response()
}

/// DELETE `/api/dm-messages/:messageId/save`.
pub(crate) async fn unsave_dm(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(message_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("saved:{user_id}"), 60, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    if let Err(db_error) =
        sqlx::query("DELETE FROM saved_dm_messages WHERE user_id = $1 AND dm_message_id = $2")
            .bind(&user_id)
            .bind(&message_id)
            .execute(&pool)
            .await
    {
        return db_fail(db_error, "saved dm delete");
    }
    Json(json!({ "ok": true })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn media_ids_prefer_the_list_then_the_first_field() {
        let first = "first".to_string();
        let list = vec!["a".to_string(), "b".to_string()];
        assert_eq!(row_media_ids(Some(&first), Some(&list)), list);
        assert_eq!(
            row_media_ids(Some(&first), Some(&Vec::new())),
            vec!["first".to_string()]
        );
        assert_eq!(row_media_ids(Some(&first), None), vec!["first".to_string()]);
        assert!(row_media_ids(None, None).is_empty());
    }
}
