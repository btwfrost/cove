//! Category, channel and channel-override routes, ported from Node
//! `routes/guilds/channels.mjs`. Realtime broadcasts and voice evictions stay
//! in the Node hub.

use crate::access::{channel_access, channel_for, signed_user, Channel, VIEW_CHANNEL_BIT};
use crate::auth::error;
use crate::forums::clean_channel_tags;
use crate::guild::{audit_log, db_fail, require_admin_2fa, require_guild};
use crate::names::{clean_channel_name, clean_voice_name};
use crate::perms::{
    bits_from_names, denied, names_from_bits, CHANNEL_PERMISSION_KEYS, ROLE_ADMIN, ROLE_MEMBER,
};
use crate::preferences::{is_uuid, js_number};
use crate::util::{clean_text, js_string_value, js_trim};
use crate::{now_ms, AppState};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Map, Value};
use sqlx::PgPool;
use uuid::Uuid;

type ChannelUpdateRow = (
    String,
    String,
    String,
    Option<String>,
    Option<String>,
    Vec<String>,
    i32,
);

fn is_voice_like(kind: &str) -> bool {
    kind == "voice" || kind == "stage"
}

fn filter_channel_names(value: Option<&Value>) -> Vec<String> {
    let Some(Value::Array(items)) = value else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(Value::as_str)
        .filter(|name| CHANNEL_PERMISSION_KEYS.contains(name))
        .map(str::to_string)
        .collect()
}

/// Loads a channel this user may see, or the Node 404 answer.
async fn visible_channel(
    pool: &PgPool,
    channel_id: &str,
    user_id: &str,
) -> Result<Channel, Response> {
    match channel_for(pool, channel_id, user_id).await {
        Ok(Some(channel)) => Ok(channel),
        Ok(None) => Err(error(StatusCode::NOT_FOUND, "Channel not found.")),
        Err(db_error) => Err(db_fail(db_error, "channel lookup")),
    }
}

/// POST `/api/guilds/:guildId/categories`.
pub(crate) async fn create_category(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let access = match require_guild(&pool, &guild_id, &user_id, "manageChannels").await {
        Ok(access) => access,
        Err(response) => return response,
    };
    if let Err(response) = require_admin_2fa(&pool, &guild_id, &user_id, &access).await {
        return response;
    }
    let name = match body.get("name") {
        Some(Value::String(text)) => clean_text(text, 40),
        _ => String::new(),
    };
    if name.is_empty() {
        return error(StatusCode::BAD_REQUEST, "Give the category a name.");
    }
    let position: i32 = match sqlx::query_scalar(
        "SELECT COALESCE(MAX(position), 0) + 1 FROM channel_categories WHERE guild_id = $1",
    )
    .bind(&guild_id)
    .fetch_one(&pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "category position"),
    };
    let id = Uuid::new_v4().to_string();
    if let Err(db_error) = sqlx::query(
        "INSERT INTO channel_categories (id, guild_id, name, position, created_at)
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(&id)
    .bind(&guild_id)
    .bind(&name)
    .bind(position)
    .bind(now_ms() as i64)
    .execute(&pool)
    .await
    {
        return db_fail(db_error, "category create");
    }
    (
        StatusCode::CREATED,
        Json(json!({ "category": { "id": id, "name": name, "position": position } })),
    )
        .into_response()
}

/// PATCH `/api/categories/:categoryId`.
pub(crate) async fn update_category(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(category_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let guild_id: Option<String> =
        match sqlx::query_scalar("SELECT guild_id FROM channel_categories WHERE id = $1")
            .bind(&category_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "category lookup"),
        };
    let Some(guild_id) = guild_id else {
        return error(StatusCode::NOT_FOUND, "Category not found.");
    };
    let access = match require_guild(&pool, &guild_id, &user_id, "manageChannels").await {
        Ok(access) => access,
        Err(response) => return response,
    };
    if let Err(response) = require_admin_2fa(&pool, &guild_id, &user_id, &access).await {
        return response;
    }
    if let Some(Value::String(raw_name)) = body.get("name") {
        let name = clean_text(raw_name, 40);
        if name.is_empty() {
            return error(StatusCode::BAD_REQUEST, "Give the category a name.");
        }
        if let Err(db_error) = sqlx::query("UPDATE channel_categories SET name = $1 WHERE id = $2")
            .bind(&name)
            .bind(&category_id)
            .execute(&pool)
            .await
        {
            return db_fail(db_error, "category name update");
        }
    }
    if let Some(position) = body.get("position").and_then(js_number) {
        if position.is_finite() && position >= 0.0 {
            let value = position.floor() as i32;
            if let Err(db_error) =
                sqlx::query("UPDATE channel_categories SET position = $1 WHERE id = $2")
                    .bind(value)
                    .bind(&category_id)
                    .execute(&pool)
                    .await
            {
                return db_fail(db_error, "category position update");
            }
        }
    }
    let updated: Option<(String, String, i32)> =
        match sqlx::query_as("SELECT id, name, position FROM channel_categories WHERE id = $1")
            .bind(&category_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "category reload"),
        };
    let Some((id, name, position)) = updated else {
        return error(StatusCode::NOT_FOUND, "Category not found.");
    };
    Json(json!({ "category": { "id": id, "name": name, "position": position } })).into_response()
}

/// DELETE `/api/categories/:categoryId`.
pub(crate) async fn delete_category(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(category_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let guild_id: Option<String> =
        match sqlx::query_scalar("SELECT guild_id FROM channel_categories WHERE id = $1")
            .bind(&category_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "category lookup"),
        };
    let Some(guild_id) = guild_id else {
        return error(StatusCode::NOT_FOUND, "Category not found.");
    };
    let access = match require_guild(&pool, &guild_id, &user_id, "manageChannels").await {
        Ok(access) => access,
        Err(response) => return response,
    };
    if let Err(response) = require_admin_2fa(&pool, &guild_id, &user_id, &access).await {
        return response;
    }
    let removed = async {
        sqlx::query("UPDATE channels SET category_id = NULL WHERE category_id = $1")
            .bind(&category_id)
            .execute(&pool)
            .await?;
        sqlx::query("DELETE FROM channel_categories WHERE id = $1")
            .bind(&category_id)
            .execute(&pool)
            .await?;
        Ok::<(), sqlx::Error>(())
    }
    .await;
    if let Err(db_error) = removed {
        return db_fail(db_error, "category delete");
    }
    Json(json!({ "ok": true })).into_response()
}

/// POST `/api/guilds/:guildId/channels`.
pub(crate) async fn create_channel(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let access = match require_guild(&pool, &guild_id, &user_id, "manageChannels").await {
        Ok(access) => access,
        Err(response) => return response,
    };
    if let Err(response) = require_admin_2fa(&pool, &guild_id, &user_id, &access).await {
        return response;
    }
    let kind = match body.get("type") {
        Some(Value::String(text)) if matches!(text.as_str(), "voice" | "stage" | "forum") => {
            text.clone()
        }
        _ => "text".to_string(),
    };
    let raw_name = match body.get("name") {
        Some(Value::String(text)) => text.clone(),
        _ => String::new(),
    };
    let checked = if is_voice_like(&kind) {
        clean_voice_name(&raw_name)
    } else {
        clean_channel_name(&raw_name)
    };
    let name = match checked {
        Ok(name) => name,
        Err(message) => return error(StatusCode::BAD_REQUEST, &message),
    };
    let mut forum_tags: Vec<String> = Vec::new();
    if kind == "forum" {
        match clean_channel_tags(body.get("forumTags")) {
            Ok(tags) => forum_tags = tags,
            Err(message) => return error(StatusCode::BAD_REQUEST, &message),
        }
    }
    let position: i32 = match sqlx::query_scalar(
        "SELECT COALESCE(MAX(position), 0) + 1 FROM channels WHERE guild_id = $1",
    )
    .bind(&guild_id)
    .fetch_one(&pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "channel position"),
    };
    let category_id = match body.get("categoryId") {
        Some(Value::String(text)) if is_uuid(text) => {
            let found: Option<String> = match sqlx::query_scalar(
                "SELECT id FROM channel_categories WHERE id = $1 AND guild_id = $2",
            )
            .bind(text)
            .bind(&guild_id)
            .fetch_optional(&pool)
            .await
            {
                Ok(value) => value,
                Err(db_error) => return db_fail(db_error, "category lookup"),
            };
            if found.is_none() {
                return error(StatusCode::BAD_REQUEST, "That category is not here.");
            }
            Some(text.clone())
        }
        _ => None,
    };
    let id = Uuid::new_v4().to_string();
    if let Err(db_error) = sqlx::query(
        "INSERT INTO channels
           (id, guild_id, name, type, topic, position, category_id, forum_tags, created_at)
         VALUES ($1, $2, $3, $4, '', $5, $6, $7, $8)",
    )
    .bind(&id)
    .bind(&guild_id)
    .bind(&name)
    .bind(&kind)
    .bind(position)
    .bind(&category_id)
    .bind(&forum_tags)
    .bind(now_ms() as i64)
    .execute(&pool)
    .await
    {
        return db_fail(db_error, "channel create");
    }
    audit_log(
        &pool,
        &guild_id,
        &user_id,
        "channel_create",
        Some(&id),
        Some(&name),
        None,
    )
    .await;
    (
        StatusCode::CREATED,
        Json(json!({
            "channel": {
                "id": id,
                "name": name,
                "type": kind,
                "topic": "",
                "position": position,
                "categoryId": category_id,
                "forumTags": forum_tags,
            }
        })),
    )
        .into_response()
}

/// PATCH `/api/channels/:channelId`.
pub(crate) async fn update_channel(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(channel_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let channel = match visible_channel(&pool, &channel_id, &user_id).await {
        Ok(channel) => channel,
        Err(response) => return response,
    };
    let access = match require_guild(&pool, &channel.guild_id, &user_id, "manageChannels").await {
        Ok(access) => access,
        Err(response) => return response,
    };
    if let Err(response) = require_admin_2fa(&pool, &channel.guild_id, &user_id, &access).await {
        return response;
    }
    let empty = Map::new();
    let map = body.as_object().unwrap_or(&empty);

    let raw_name = js_string_value(map.get("name"));
    if !js_trim(&raw_name).is_empty() {
        let text = match map.get("name") {
            Some(Value::String(text)) => text.clone(),
            _ => String::new(),
        };
        let checked = if is_voice_like(&channel.kind) {
            clean_voice_name(&text)
        } else {
            clean_channel_name(&text)
        };
        match checked {
            Ok(name) => {
                if let Err(db_error) = sqlx::query("UPDATE channels SET name = $1 WHERE id = $2")
                    .bind(name)
                    .bind(&channel.id)
                    .execute(&pool)
                    .await
                {
                    return db_fail(db_error, "channel name update");
                }
            }
            Err(message) => return error(StatusCode::BAD_REQUEST, &message),
        }
    }
    if let Some(Value::String(raw_topic)) = map.get("topic") {
        let topic = clean_text(raw_topic, 200);
        if let Err(db_error) = sqlx::query("UPDATE channels SET topic = $1 WHERE id = $2")
            .bind(topic)
            .bind(&channel.id)
            .execute(&pool)
            .await
        {
            return db_fail(db_error, "channel topic update");
        }
    }
    if map.contains_key("forumTags") {
        if channel.kind != "forum" {
            return error(StatusCode::BAD_REQUEST, "Only forums have post tags.");
        }
        match clean_channel_tags(map.get("forumTags")) {
            Ok(tags) => {
                if let Err(db_error) =
                    sqlx::query("UPDATE channels SET forum_tags = $1 WHERE id = $2")
                        .bind(&tags)
                        .bind(&channel.id)
                        .execute(&pool)
                        .await
                {
                    return db_fail(db_error, "channel tags update");
                }
            }
            Err(message) => return error(StatusCode::BAD_REQUEST, &message),
        }
    }
    if map.contains_key("categoryId") {
        let wanted = map.get("categoryId").unwrap_or(&Value::Null);
        if wanted.is_null() || wanted.as_str() == Some("") {
            if let Err(db_error) =
                sqlx::query("UPDATE channels SET category_id = NULL WHERE id = $1")
                    .bind(&channel.id)
                    .execute(&pool)
                    .await
            {
                return db_fail(db_error, "channel category clear");
            }
        } else if let Some(text) = wanted.as_str().filter(|value| is_uuid(value)) {
            let found: Option<String> = match sqlx::query_scalar(
                "SELECT id FROM channel_categories WHERE id = $1 AND guild_id = $2",
            )
            .bind(text)
            .bind(&channel.guild_id)
            .fetch_optional(&pool)
            .await
            {
                Ok(value) => value,
                Err(db_error) => return db_fail(db_error, "category lookup"),
            };
            if found.is_none() {
                return error(StatusCode::BAD_REQUEST, "That category is not here.");
            }
            if let Err(db_error) = sqlx::query("UPDATE channels SET category_id = $1 WHERE id = $2")
                .bind(&found)
                .bind(&channel.id)
                .execute(&pool)
                .await
            {
                return db_fail(db_error, "channel category update");
            }
        } else {
            return error(StatusCode::BAD_REQUEST, "That category is not valid.");
        }
    }
    if let Some(position) = map.get("position") {
        let number = position.as_i64().or_else(|| {
            position
                .as_f64()
                .filter(|value| value.fract() == 0.0)
                .map(|value| value as i64)
        });
        let Some(number) = number.filter(|value| (0..=i32::MAX as i64).contains(value)) else {
            return error(StatusCode::BAD_REQUEST, "That position is not valid.");
        };
        if let Err(db_error) = sqlx::query("UPDATE channels SET position = $1 WHERE id = $2")
            .bind(number as i32)
            .bind(&channel.id)
            .execute(&pool)
            .await
        {
            return db_fail(db_error, "channel position update");
        }
    }
    let updated: Option<ChannelUpdateRow> = match sqlx::query_as(
        "SELECT id, name, type, topic, category_id, forum_tags, position FROM channels WHERE id = $1",
    )
    .bind(&channel.id)
    .fetch_optional(&pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "channel reload"),
    };
    let Some((id, name, kind, topic, category_id, forum_tags, position)) = updated else {
        return error(StatusCode::NOT_FOUND, "Channel not found.");
    };
    Json(json!({
        "channel": {
            "id": id,
            "name": name,
            "type": kind,
            "topic": topic.unwrap_or_default(),
            "position": position,
            "categoryId": category_id,
            "forumTags": forum_tags,
        }
    }))
    .into_response()
}

/// GET `/api/channels/:channelId/permissions`.
pub(crate) async fn get_permissions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(channel_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let channel = match visible_channel(&pool, &channel_id, &user_id).await {
        Ok(channel) => channel,
        Err(response) => return response,
    };
    let access = match channel_access(&pool, &channel.id, &channel.guild_id, &user_id).await {
        Ok(Some(access)) => access,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Channel not found."),
        Err(db_error) => return db_fail(db_error, "channel access"),
    };
    if access.bits & VIEW_CHANNEL_BIT == 0 {
        return error(
            StatusCode::FORBIDDEN,
            denied("viewChannel").unwrap_or("You cannot see this channel."),
        );
    }
    let rows: Vec<(String, i32, i32)> = match sqlx::query_as(
        "SELECT role_id, allow, deny FROM channel_overrides
          WHERE channel_id = $1 ORDER BY role_id",
    )
    .bind(&channel.id)
    .fetch_all(&pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "override list"),
    };
    let overrides: Vec<Value> = rows
        .into_iter()
        .map(|(role_id, allow, deny)| {
            json!({
                "roleId": role_id,
                "allow": names_from_bits(allow as i64),
                "deny": names_from_bits(deny as i64),
            })
        })
        .collect();
    Json(json!({
        "overrides": overrides,
        "me": { "bits": access.bits, "permissions": names_from_bits(access.bits) },
    }))
    .into_response()
}

/// PUT `/api/channels/:channelId/permissions`.
pub(crate) async fn put_permissions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(channel_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let channel = match visible_channel(&pool, &channel_id, &user_id).await {
        Ok(channel) => channel,
        Err(response) => return response,
    };
    let access = match require_guild(&pool, &channel.guild_id, &user_id, "manageChannels").await {
        Ok(access) => access,
        Err(response) => return response,
    };
    if let Err(response) = require_admin_2fa(&pool, &channel.guild_id, &user_id, &access).await {
        return response;
    }
    let role_id = js_trim(&js_string_value(body.get("roleId"))).to_string();
    if role_id == ROLE_ADMIN {
        return error(
            StatusCode::BAD_REQUEST,
            "Admins always keep access to every channel.",
        );
    }
    if role_id != ROLE_MEMBER {
        let found: Option<String> =
            match sqlx::query_scalar("SELECT id FROM guild_roles WHERE id = $1 AND guild_id = $2")
                .bind(&role_id)
                .bind(&channel.guild_id)
                .fetch_optional(&pool)
                .await
            {
                Ok(value) => value,
                Err(db_error) => return db_fail(db_error, "override role lookup"),
            };
        if found.is_none() {
            return error(StatusCode::BAD_REQUEST, "That role is not in this server.");
        }
    }
    let allow_names = filter_channel_names(body.get("allow"));
    let deny_names = filter_channel_names(body.get("deny"));
    let allow = bits_from_names(&allow_names) as i32;
    let deny = bits_from_names(&deny_names) as i32;
    if let Err(db_error) = save_override(&pool, &channel.id, &role_id, allow, deny).await {
        return db_fail(db_error, "override save");
    }
    if is_voice_like(&channel.kind) {
        crate::realtime_bridge::evict_denied_voice(
            &state,
            &pool,
            &channel.guild_id,
            Some(&channel.id),
            None,
        )
        .await;
    }
    Json(json!({
        "override": { "roleId": role_id, "allow": allow_names, "deny": deny_names },
    }))
    .into_response()
}

async fn save_override(
    pool: &PgPool,
    channel_id: &str,
    role_id: &str,
    allow: i32,
    deny: i32,
) -> Result<(), sqlx::Error> {
    let mut tx = pool.begin().await?;
    sqlx::query("SELECT id FROM channels WHERE id = $1 FOR UPDATE")
        .bind(channel_id)
        .fetch_optional(&mut *tx)
        .await?;
    if allow == 0 && deny == 0 {
        sqlx::query("DELETE FROM channel_overrides WHERE channel_id = $1 AND role_id = $2")
            .bind(channel_id)
            .bind(role_id)
            .execute(&mut *tx)
            .await?;
    } else {
        sqlx::query(
            "INSERT INTO channel_overrides (channel_id, role_id, allow, deny)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (channel_id, role_id) DO UPDATE SET allow = $3, deny = $4",
        )
        .bind(channel_id)
        .bind(role_id)
        .bind(allow)
        .bind(deny)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await
}

/// DELETE `/api/channels/:channelId`.
pub(crate) async fn delete_channel(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(channel_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let channel = match visible_channel(&pool, &channel_id, &user_id).await {
        Ok(channel) => channel,
        Err(response) => return response,
    };
    let access = match require_guild(&pool, &channel.guild_id, &user_id, "manageChannels").await {
        Ok(access) => access,
        Err(response) => return response,
    };
    if let Err(response) = require_admin_2fa(&pool, &channel.guild_id, &user_id, &access).await {
        return response;
    }
    if channel.kind == "text" {
        let count: i64 = match sqlx::query_scalar(
            "SELECT COUNT(*) FROM channels WHERE guild_id = $1 AND type = 'text'",
        )
        .bind(&channel.guild_id)
        .fetch_one(&pool)
        .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "text channel count"),
        };
        if count <= 1 {
            return error(StatusCode::BAD_REQUEST, "Keep at least one text channel.");
        }
    }
    let name: Option<String> = match sqlx::query_scalar("SELECT name FROM channels WHERE id = $1")
        .bind(&channel.id)
        .fetch_optional(&pool)
        .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "channel name lookup"),
    };
    let captured = if is_voice_like(&channel.kind) {
        Some(
            crate::realtime_bridge::capture_voice_channel(&state, &channel.id, &channel.guild_id)
                .await,
        )
    } else {
        None
    };
    let removed = async {
        sqlx::query(
            "UPDATE guild_events
                SET channel_id = NULL,
                    location = CASE WHEN location = '' THEN $2 ELSE location END,
                    updated_at = $3
              WHERE channel_id = $1",
        )
        .bind(&channel.id)
        .bind("Removed channel")
        .bind(now_ms() as i64)
        .execute(&pool)
        .await?;
        sqlx::query("DELETE FROM channels WHERE id = $1")
            .bind(&channel.id)
            .execute(&pool)
            .await?;
        Ok::<(), sqlx::Error>(())
    }
    .await;
    if let Err(db_error) = removed {
        return db_fail(db_error, "channel delete");
    }
    if let Some(capture) = &captured {
        crate::realtime_bridge::clear_voice_channel(&state, capture);
        crate::bus_bridge::evict_voice_peers(&channel.guild_id, None, Some(&channel.id), None);
    }
    audit_log(
        &pool,
        &channel.guild_id,
        &user_id,
        "channel_delete",
        Some(&channel.id),
        name.as_deref(),
        None,
    )
    .await;
    Json(json!({ "ok": true })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn channel_override_names_follow_node() {
        assert_eq!(
            filter_channel_names(Some(&json!([
                "sendMessages",
                "manageGuild",
                "viewChannel",
                "sendMessages",
                5
            ]))),
            vec![
                "sendMessages".to_string(),
                "viewChannel".to_string(),
                "sendMessages".to_string()
            ]
        );
        assert_eq!(filter_channel_names(None), Vec::<String>::new());
        assert_eq!(
            filter_channel_names(Some(&json!("sendMessages"))),
            Vec::<String>::new()
        );
    }
}
