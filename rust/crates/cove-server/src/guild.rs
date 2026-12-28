//! Guild management routes and the guild payload, ported from Node
//! `routes/guilds/core.mjs` and `api/guilds.mjs`. Realtime broadcasts and voice
//! evictions stay in the Node hub.

use crate::access::{
    account_plan, account_totp_enabled, admin_needs_two_factor, guild_access, permissions_for,
    signed_user, viewable_channel_ids, Access,
};
use crate::auth::{error, public_user, truncate_utf16};
use crate::names::clean_guild_name;
use crate::perms::{base_bits, names_from_bits, ROLE_ADMIN, ROLE_MEMBER, ROLE_OWNER};
use crate::preferences::is_uuid;
use crate::register::create_guild_for;
use crate::util::{clean_text, js_string_value, js_trim, js_truthy};
use crate::{now_ms, AppState};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Map, Value};
use sqlx::{PgPool, Row};
use std::collections::HashMap;
use uuid::Uuid;

const AVATAR_COLORS: [&str; 17] = [
    "#5865f2", "#7c9cff", "#f7a3ff", "#ffb86b", "#ff7a8a", "#9fe870", "#8cd9ff", "#c6a4ff",
    "#8fc8ff", "#62ffd0", "#ffb27d", "#38d9ff", "#ff9a5c", "#8ee06a", "#ff77d1", "#cbd5e1",
    "#9ed8ff",
];

pub(crate) fn db_fail(db_error: sqlx::Error, what: &str) -> Response {
    tracing::error!(%db_error, what, "guild database error");
    error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "Something went wrong on the server.",
    )
}

/// Resolves a guild permission or returns the Node error response.
pub(crate) async fn require_guild(
    pool: &PgPool,
    guild_id: &str,
    user_id: &str,
    permission: &str,
) -> Result<Access, Response> {
    match guild_access(pool, guild_id, user_id, permission).await {
        Ok(Ok(access)) => Ok(access),
        Ok(Err((status, message))) => Err(error(status, message)),
        Err(db_error) => Err(db_fail(db_error, "guild access")),
    }
}

/// Applies the Node `adminNeedsTwoFactor` rule or returns the 403 response.
pub(crate) async fn require_admin_2fa(
    pool: &PgPool,
    guild_id: &str,
    user_id: &str,
    access: &Access,
) -> Result<(), Response> {
    let totp = match account_totp_enabled(pool, user_id).await {
        Ok(value) => value,
        Err(db_error) => return Err(db_fail(db_error, "two-factor check")),
    };
    match admin_needs_two_factor(pool, guild_id, access, totp).await {
        Ok(Some(message)) => Err(error(StatusCode::FORBIDDEN, message)),
        Ok(None) => Ok(()),
        Err(db_error) => Err(db_fail(db_error, "two-factor rule")),
    }
}

/// Node `auditLog`: writes one moderation row; a log failure never undoes the
/// action.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn audit_log(
    pool: &PgPool,
    guild_id: &str,
    actor_id: &str,
    action: &str,
    target_id: Option<&str>,
    target_name: Option<&str>,
    note: Option<&str>,
) {
    audit_log_as(
        pool,
        guild_id,
        Some(actor_id),
        action,
        target_id,
        target_name,
        note,
    )
    .await;
}

/// Node `auditLog` with an optional actor, for AutoMod rows with no actor.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn audit_log_as(
    pool: &PgPool,
    guild_id: &str,
    actor_id: Option<&str>,
    action: &str,
    target_id: Option<&str>,
    target_name: Option<&str>,
    note: Option<&str>,
) {
    let target_name = target_name
        .filter(|value| !value.is_empty())
        .map(|value| truncate_utf16(value, 80));
    let note = note
        .filter(|value| !value.is_empty())
        .map(|value| truncate_utf16(value, 300));
    let result = sqlx::query(
        "INSERT INTO guild_audit
           (id, guild_id, actor_id, action, target_id, target_name, note, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(guild_id)
    .bind(actor_id)
    .bind(action)
    .bind(target_id)
    .bind(target_name)
    .bind(note)
    .bind(now_ms() as i64)
    .execute(pool)
    .await;
    if let Err(db_error) = result {
        tracing::warn!(%db_error, action, "guild audit write failed");
    }
}

fn is_hex_color(value: &str) -> bool {
    value.len() == 7
        && value.starts_with('#')
        && value.bytes().skip(1).all(|byte| byte.is_ascii_hexdigit())
}

/// Node `pickColor`: the first UTF-16 unit of each character picks a colour.
pub(crate) fn pick_color(seed: &str) -> &'static str {
    let mut sum: u32 = 0;
    for ch in seed.chars() {
        let mut buffer = [0u16; 2];
        let units = ch.encode_utf16(&mut buffer);
        sum = sum.wrapping_add(units[0] as u32);
    }
    AVATAR_COLORS[(sum as usize) % AVATAR_COLORS.len()]
}

fn plan_max_guilds(plan: &str) -> i64 {
    match plan {
        "plus" => 10,
        "pro" => 25,
        _ => 5,
    }
}

type GuildRow = (
    String,
    String,
    String,
    String,
    Option<String>,
    Option<String>,
    bool,
    Option<String>,
    Option<String>,
    bool,
    bool,
    Option<String>,
    Vec<String>,
    bool,
);

type ChannelRow = (
    String,
    String,
    String,
    Option<String>,
    Option<String>,
    Vec<String>,
    i32,
);
type RoleRow = (String, String, String, i32, i32, bool);

/// Builds the Node `guildPayload` answer for one member.
pub(crate) async fn guild_payload(
    pool: &PgPool,
    guild_id: &str,
    user_id: &str,
) -> Result<Option<Value>, sqlx::Error> {
    let guild: Option<GuildRow> = sqlx::query_as(
        "SELECT id, name, icon_color, owner_id, icon_media_id, banner_media_id,
                screening_enabled, welcome_channel_id, welcome_message, listed,
                directory_blocked, directory_blurb, directory_tags, directory_official
           FROM guilds WHERE id = $1",
    )
    .bind(guild_id)
    .fetch_optional(pool)
    .await?;
    let Some(guild) = guild else {
        return Ok(None);
    };
    let mine: Option<(String, bool)> = sqlx::query_as(
        "SELECT role, pending_review FROM guild_members WHERE guild_id = $1 AND user_id = $2",
    )
    .bind(guild_id)
    .bind(user_id)
    .fetch_optional(pool)
    .await?;
    let Some((my_role, pending_review)) = mine else {
        return Ok(None);
    };

    let channel_rows: Vec<ChannelRow> = sqlx::query_as(
        "SELECT id, name, type, topic, category_id, forum_tags, position
           FROM channels WHERE guild_id = $1 ORDER BY position, created_at",
    )
    .bind(guild_id)
    .fetch_all(pool)
    .await?;
    let category_rows: Vec<(String, String, i32)> = sqlx::query_as(
        "SELECT id, name, position FROM channel_categories
          WHERE guild_id = $1 ORDER BY position, created_at",
    )
    .bind(guild_id)
    .fetch_all(pool)
    .await?;
    let role_rows: Vec<RoleRow> = sqlx::query_as(
        "SELECT id, name, color, permissions, position, hoist
           FROM guild_roles WHERE guild_id = $1 ORDER BY position DESC, created_at",
    )
    .bind(guild_id)
    .fetch_all(pool)
    .await?;
    let assignments: Vec<(String, String)> =
        sqlx::query_as("SELECT user_id, role_id FROM guild_member_roles WHERE guild_id = $1")
            .bind(guild_id)
            .fetch_all(pool)
            .await?;
    let member_rows = sqlx::query(
        "SELECT u.*, m.role, m.nickname, t.until AS timeout_until
           FROM guild_members m
           JOIN users u ON u.id = m.user_id
           LEFT JOIN guild_timeouts t
             ON t.guild_id = m.guild_id AND t.user_id = m.user_id AND t.until > $2
          WHERE m.guild_id = $1 ORDER BY m.joined_at",
    )
    .bind(guild_id)
    .bind(now_ms() as i64)
    .fetch_all(pool)
    .await?;
    let invite: Option<String> = sqlx::query_scalar(
        "SELECT code FROM invites WHERE guild_id = $1 ORDER BY created_at LIMIT 1",
    )
    .bind(guild_id)
    .fetch_optional(pool)
    .await?;
    let emoji_rows: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT id, name, media_id FROM guild_emojis
          WHERE guild_id = $1 ORDER BY position, name LIMIT 100",
    )
    .bind(guild_id)
    .fetch_all(pool)
    .await?;
    let sticker_rows: Vec<(String, String, Option<String>, String)> = sqlx::query_as(
        "SELECT id, name, description, media_id FROM guild_stickers
          WHERE guild_id = $1 ORDER BY position, name LIMIT 30",
    )
    .bind(guild_id)
    .fetch_all(pool)
    .await?;
    let sound_rows: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT id, name, media_id FROM guild_sounds
          WHERE guild_id = $1 ORDER BY position, name LIMIT 20",
    )
    .bind(guild_id)
    .fetch_all(pool)
    .await?;
    let permissions = permissions_for(pool, guild_id, user_id).await?;
    let accepted: Option<i32> = sqlx::query_scalar(
        "SELECT 1 FROM guild_rule_acceptances WHERE guild_id = $1 AND user_id = $2",
    )
    .bind(guild_id)
    .bind(user_id)
    .fetch_optional(pool)
    .await?;

    let channel_ids: Vec<String> = channel_rows.iter().map(|row| row.0.clone()).collect();
    let visible =
        viewable_channel_ids(pool, &channel_ids, guild_id, user_id, permissions.as_ref()).await?;
    let channels: Vec<Value> = channel_rows
        .iter()
        .filter(|row| visible.contains(&row.0))
        .map(|row| {
            json!({
                "id": row.0,
                "name": row.1,
                "type": row.2,
                "topic": row.3.clone().unwrap_or_default(),
                "position": row.6,
                "categoryId": row.4,
                "forumTags": row.5,
            })
        })
        .collect();

    let categories: Vec<Value> = category_rows
        .iter()
        .map(|row| json!({ "id": row.0, "name": row.1, "position": row.2 }))
        .collect();

    let mut extra_bits: HashMap<String, i64> = HashMap::new();
    for role in &role_rows {
        extra_bits.insert(role.0.clone(), role.3 as i64);
    }
    let mut roles_by_user: HashMap<String, Vec<String>> = HashMap::new();
    for (user, role) in &assignments {
        roles_by_user
            .entry(user.clone())
            .or_default()
            .push(role.clone());
    }

    let mut base_counts: HashMap<String, usize> = HashMap::new();
    let mut members: Vec<Value> = Vec::new();
    for row in &member_rows {
        let member_id: String = row.try_get("id")?;
        let role: String = row.try_get("role")?;
        let role_ids = roles_by_user.get(&member_id).cloned().unwrap_or_default();
        let mut extra = 0i64;
        for role_id in &role_ids {
            if let Some(bits) = extra_bits.get(role_id) {
                extra |= *bits;
            }
        }
        let bits = base_bits(&role) | extra;
        *base_counts.entry(role.clone()).or_default() += 1;
        let public = public_user(row)?;
        let account_name = public.display_name.clone();
        let nickname: Option<String> = row
            .try_get::<Option<String>, _>("nickname")?
            .filter(|value| !value.is_empty());
        let mut obj = match serde_json::to_value(public) {
            Ok(Value::Object(map)) => map,
            _ => Map::new(),
        };
        obj.insert(
            "displayName".to_string(),
            json!(nickname.clone().unwrap_or(account_name)),
        );
        obj.insert("nickname".to_string(), json!(nickname));
        obj.insert("role".to_string(), json!(role));
        obj.insert("roleIds".to_string(), json!(role_ids));
        obj.insert("permissions".to_string(), json!(names_from_bits(bits)));
        let last_seen: Option<i64> = row.try_get("last_seen")?;
        obj.insert("lastSeenAt".to_string(), json!(last_seen));
        let timeout_until: Option<i64> = row.try_get("timeout_until")?;
        obj.insert(
            "timeoutUntil".to_string(),
            json!(timeout_until.filter(|value| *value != 0)),
        );
        members.push(Value::Object(obj));
    }

    let owner_count = *base_counts.get(ROLE_OWNER).unwrap_or(&0);
    let admin_count = *base_counts.get(ROLE_ADMIN).unwrap_or(&0);
    let member_count = *base_counts.get(ROLE_MEMBER).unwrap_or(&0);
    let mut roles: Vec<Value> = vec![
        json!({
            "id": ROLE_OWNER, "name": "Owner", "color": "#ffc978",
            "permissions": names_from_bits(base_bits(ROLE_OWNER)),
            "position": 300, "hoist": false, "memberCount": owner_count,
        }),
        json!({
            "id": ROLE_ADMIN, "name": "Admin", "color": "#5865f2",
            "permissions": names_from_bits(base_bits(ROLE_ADMIN)),
            "position": 200, "hoist": false, "memberCount": admin_count,
        }),
        json!({
            "id": ROLE_MEMBER, "name": "Member", "color": "#9aa4b2",
            "permissions": names_from_bits(base_bits(ROLE_MEMBER)),
            "position": 100, "hoist": false, "memberCount": member_count,
        }),
    ];
    for role in &role_rows {
        let count = assignments
            .iter()
            .filter(|(_, role_id)| role_id == &role.0)
            .count();
        roles.push(json!({
            "id": role.0,
            "name": role.1,
            "color": role.2,
            "permissions": names_from_bits(role.3 as i64),
            "position": role.4,
            "hoist": role.5,
            "memberCount": count,
        }));
    }

    let emojis: Vec<Value> = emoji_rows
        .iter()
        .map(|row| {
            json!({
                "id": row.0,
                "name": row.1,
                "url": format!("/api/media/{}", row.2),
            })
        })
        .collect();
    let stickers: Vec<Value> = sticker_rows
        .iter()
        .map(|row| {
            json!({
                "id": row.0,
                "name": row.1,
                "description": row.2.clone().unwrap_or_default(),
                "url": format!("/api/media/{}", row.3),
            })
        })
        .collect();
    let sounds: Vec<Value> = sound_rows
        .iter()
        .map(|row| {
            json!({
                "id": row.0,
                "name": row.1,
                "url": format!("/api/media/{}", row.2),
            })
        })
        .collect();

    let media_url = |id: &Option<String>| -> Option<String> {
        id.as_ref()
            .filter(|value| !value.is_empty())
            .map(|value| format!("/api/media/{value}"))
    };
    let screening_required =
        my_role == ROLE_MEMBER && (pending_review || (guild.6 && accepted.is_none()));

    Ok(Some(json!({
        "id": guild.0,
        "name": guild.1,
        "iconColor": guild.2,
        "iconUrl": media_url(&guild.4),
        "bannerUrl": media_url(&guild.5),
        "ownerId": guild.3,
        "role": my_role,
        "screeningRequired": screening_required,
        "reviewPending": pending_review,
        "channels": channels,
        "categories": categories,
        "members": members,
        "roles": roles,
        "emojis": emojis,
        "stickers": stickers,
        "sounds": sounds,
        "inviteCode": invite,
        "welcomeChannelId": guild.7,
        "welcomeMessage": guild.8.clone().unwrap_or_default(),
        "listed": guild.9,
        "directoryBlocked": guild.10,
        "directoryBlurb": guild.11.clone().unwrap_or_default(),
        "directoryTags": guild.12,
        "directoryOfficial": guild.13,
    })))
}

async fn payload_or_fail(pool: &PgPool, guild_id: &str, user_id: &str) -> Result<Value, Response> {
    match guild_payload(pool, guild_id, user_id).await {
        Ok(Some(guild)) => Ok(guild),
        Ok(None) => Err(error(StatusCode::NOT_FOUND, "Server not found.")),
        Err(db_error) => Err(db_fail(db_error, "guild payload")),
    }
}

/// POST `/api/guilds`.
pub(crate) async fn create(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let raw_name = match body.get("name") {
        Some(Value::String(text)) => text.clone(),
        _ => String::new(),
    };
    let name = match clean_guild_name(&raw_name) {
        Ok(value) => value,
        Err(message) => return error(StatusCode::BAD_REQUEST, &message),
    };
    let requested_color = js_string_value(body.get("iconColor"));
    let icon_color = if is_hex_color(&requested_color) {
        requested_color
    } else {
        pick_color(&name).to_string()
    };
    let plan = match account_plan(&pool, &user_id).await {
        Ok(plan) => plan,
        Err(db_error) => return db_fail(db_error, "plan lookup"),
    };
    let max_servers = plan_max_guilds(&plan);
    let owned: Option<i64> =
        match sqlx::query_scalar("SELECT count(*) FROM guilds WHERE owner_id = $1")
            .bind(&user_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "owned guild count"),
        };
    if owned.unwrap_or(0) >= max_servers {
        return error(
            StatusCode::BAD_REQUEST,
            &format!(
                "Your plan allows {max_servers} servers. Delete one or upgrade to make another."
            ),
        );
    }
    let id = match create_guild_for(&pool, &user_id, &name, &icon_color).await {
        Ok(id) => id,
        Err(db_error) => return db_fail(db_error, "guild create"),
    };
    let guild = match payload_or_fail(&pool, &id, &user_id).await {
        Ok(guild) => guild,
        Err(response) => return response,
    };
    (StatusCode::CREATED, Json(json!({ "guild": guild }))).into_response()
}

/// PATCH `/api/guilds/:guildId`.
pub(crate) async fn update(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let access = match require_guild(&pool, &guild_id, &user_id, "manageGuild").await {
        Ok(access) => access,
        Err(response) => return response,
    };
    if let Err(response) = require_admin_2fa(&pool, &guild_id, &user_id, &access).await {
        return response;
    }
    let empty = Map::new();
    let map = body.as_object().unwrap_or(&empty);

    let mut name: Option<String> = None;
    let raw_name = js_string_value(map.get("name"));
    if !js_trim(&raw_name).is_empty() {
        let text = match map.get("name") {
            Some(Value::String(text)) => text.clone(),
            _ => String::new(),
        };
        match clean_guild_name(&text) {
            Ok(value) => name = Some(value),
            Err(message) => return error(StatusCode::BAD_REQUEST, &message),
        }
    }
    let requested_color = js_string_value(map.get("iconColor"));
    let icon_color = if is_hex_color(&requested_color) {
        Some(requested_color)
    } else {
        None
    };

    if map.contains_key("requireAdmin2fa") {
        if access.role != ROLE_OWNER {
            return error(
                StatusCode::FORBIDDEN,
                "Only the owner can change this rule.",
            );
        }
        let flag = js_truthy(map.get("requireAdmin2fa"));
        if let Err(db_error) = sqlx::query("UPDATE guilds SET require_admin_2fa = $1 WHERE id = $2")
            .bind(flag)
            .bind(&guild_id)
            .execute(&pool)
            .await
        {
            return db_fail(db_error, "require admin 2FA update");
        }
    }
    if let Some(name) = name {
        if let Err(db_error) = sqlx::query("UPDATE guilds SET name = $1 WHERE id = $2")
            .bind(&name)
            .bind(&guild_id)
            .execute(&pool)
            .await
        {
            return db_fail(db_error, "guild name update");
        }
    }
    if let Some(icon_color) = icon_color {
        if let Err(db_error) = sqlx::query("UPDATE guilds SET icon_color = $1 WHERE id = $2")
            .bind(&icon_color)
            .bind(&guild_id)
            .execute(&pool)
            .await
        {
            return db_fail(db_error, "guild color update");
        }
    }

    for (field, column, wanted, message) in [
        (
            "iconMediaId",
            "icon_media_id",
            "icon",
            "That image is not a server icon.",
        ),
        (
            "bannerMediaId",
            "banner_media_id",
            "server-banner",
            "That image is not a server banner.",
        ),
    ] {
        if !map.contains_key(field) {
            continue;
        }
        let value = map.get(field).unwrap_or(&Value::Null);
        if value.is_null() || value.as_str() == Some("") {
            if let Err(db_error) =
                sqlx::query(&format!("UPDATE guilds SET {column} = NULL WHERE id = $1"))
                    .bind(&guild_id)
                    .execute(&pool)
                    .await
            {
                return db_fail(db_error, "guild image clear");
            }
        } else if let Some(media_id) = value.as_str().filter(|value| is_uuid(value)) {
            let kind: Option<String> =
                match sqlx::query_scalar("SELECT kind FROM media WHERE id = $1 AND owner_id = $2")
                    .bind(media_id)
                    .bind(&user_id)
                    .fetch_optional(&pool)
                    .await
                {
                    Ok(value) => value,
                    Err(db_error) => return db_fail(db_error, "guild image lookup"),
                };
            if kind.as_deref() != Some(wanted) {
                return error(StatusCode::BAD_REQUEST, message);
            }
            if let Err(db_error) =
                sqlx::query(&format!("UPDATE guilds SET {column} = $1 WHERE id = $2"))
                    .bind(media_id)
                    .bind(&guild_id)
                    .execute(&pool)
                    .await
            {
                return db_fail(db_error, "guild image update");
            }
        } else {
            return error(StatusCode::BAD_REQUEST, "That image is not valid.");
        }
    }

    if map.contains_key("welcomeChannelId") {
        let value = map.get("welcomeChannelId").unwrap_or(&Value::Null);
        if value.is_null() || value.as_str() == Some("") {
            if let Err(db_error) =
                sqlx::query("UPDATE guilds SET welcome_channel_id = NULL WHERE id = $1")
                    .bind(&guild_id)
                    .execute(&pool)
                    .await
            {
                return db_fail(db_error, "welcome channel clear");
            }
        } else if let Some(channel_id) = value.as_str().filter(|value| is_uuid(value)) {
            let found: Option<String> = match sqlx::query_scalar(
                "SELECT id FROM channels WHERE id = $1 AND guild_id = $2 AND type = 'text'",
            )
            .bind(channel_id)
            .bind(&guild_id)
            .fetch_optional(&pool)
            .await
            {
                Ok(value) => value,
                Err(db_error) => return db_fail(db_error, "welcome channel lookup"),
            };
            if found.is_none() {
                return error(
                    StatusCode::BAD_REQUEST,
                    "Pick a text channel in this server.",
                );
            }
            if let Err(db_error) =
                sqlx::query("UPDATE guilds SET welcome_channel_id = $1 WHERE id = $2")
                    .bind(channel_id)
                    .bind(&guild_id)
                    .execute(&pool)
                    .await
            {
                return db_fail(db_error, "welcome channel update");
            }
        } else {
            return error(
                StatusCode::BAD_REQUEST,
                "That welcome channel is not valid.",
            );
        }
    }
    if map.contains_key("welcomeMessage") {
        let cleaned = match map.get("welcomeMessage") {
            Some(Value::String(text)) => clean_text(text, 200),
            _ => String::new(),
        };
        let stored = if cleaned.is_empty() {
            None
        } else {
            Some(cleaned)
        };
        if let Err(db_error) = sqlx::query("UPDATE guilds SET welcome_message = $1 WHERE id = $2")
            .bind(stored)
            .bind(&guild_id)
            .execute(&pool)
            .await
        {
            return db_fail(db_error, "welcome message update");
        }
    }

    let guild = match payload_or_fail(&pool, &guild_id, &user_id).await {
        Ok(guild) => guild,
        Err(response) => return response,
    };
    crate::realtime_bridge::broadcast_guild(
        &state,
        &guild_id,
        json!({"type": "guild:update", "guildId": &guild_id}),
        None,
    )
    .await;
    Json(json!({ "guild": guild })).into_response()
}

/// GET `/api/guilds/:guildId/admin-2fa`.
pub(crate) async fn get_admin_2fa(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Err(response) = require_guild(&pool, &guild_id, &user_id, "manageGuild").await {
        return response;
    }
    let flag: Option<bool> =
        match sqlx::query_scalar("SELECT require_admin_2fa FROM guilds WHERE id = $1")
            .bind(&guild_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "admin 2FA lookup"),
        };
    Json(json!({ "requireAdmin2fa": flag.unwrap_or(false) })).into_response()
}

/// PATCH `/api/guilds/:guildId/admin-2fa`.
pub(crate) async fn set_admin_2fa(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let access = match require_guild(&pool, &guild_id, &user_id, "manageGuild").await {
        Ok(access) => access,
        Err(response) => return response,
    };
    if access.role != ROLE_OWNER {
        return error(
            StatusCode::FORBIDDEN,
            "Only the owner can change this rule.",
        );
    }
    let flag = js_truthy(body.get("require"));
    if let Err(db_error) = sqlx::query("UPDATE guilds SET require_admin_2fa = $1 WHERE id = $2")
        .bind(flag)
        .bind(&guild_id)
        .execute(&pool)
        .await
    {
        return db_fail(db_error, "admin 2FA update");
    }
    Json(json!({ "ok": true, "requireAdmin2fa": flag })).into_response()
}

/// DELETE `/api/guilds/:guildId`.
pub(crate) async fn delete(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let owner: Option<String> =
        match sqlx::query_scalar("SELECT owner_id FROM guilds WHERE id = $1")
            .bind(&guild_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "guild owner lookup"),
        };
    let Some(owner) = owner else {
        return error(StatusCode::NOT_FOUND, "Server not found.");
    };
    if owner != user_id {
        return error(
            StatusCode::FORBIDDEN,
            "Only the owner can delete this server.",
        );
    }
    let captured = crate::realtime_bridge::capture_guild_voice(&state, &pool, &guild_id).await;
    let audience = crate::realtime_bridge::guild_members(&state, &guild_id).await;
    if let Err(db_error) = sqlx::query("DELETE FROM guilds WHERE id = $1")
        .bind(&guild_id)
        .execute(&pool)
        .await
    {
        return db_fail(db_error, "guild delete");
    }
    crate::realtime_bridge::clear_captured_guild(&state, &captured);
    let channel_ids: Vec<String> = captured.iter().map(|room| room.room_id.clone()).collect();
    crate::bus_bridge::evict_voice_peers(&guild_id, None, None, Some(&channel_ids));
    crate::realtime_bridge::send_to_users(
        &state,
        &audience,
        &json!({"type": "guild:delete", "guildId": &guild_id}),
    );
    Json(json!({ "ok": true })).into_response()
}

/// POST `/api/guilds/:guildId/leave`.
pub(crate) async fn leave(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let mine: Option<(String, bool)> = match sqlx::query_as(
        "SELECT role, pending_review FROM guild_members WHERE guild_id = $1 AND user_id = $2",
    )
    .bind(&guild_id)
    .bind(&user_id)
    .fetch_optional(&pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "membership lookup"),
    };
    let Some((my_role, _)) = mine else {
        return error(StatusCode::NOT_FOUND, "Server not found.");
    };
    let members: Vec<(String, bool)> = match sqlx::query_as(
        "SELECT m.user_id, u.is_bot
           FROM guild_members m JOIN users u ON u.id = m.user_id
          WHERE m.guild_id = $1 ORDER BY m.joined_at",
    )
    .bind(&guild_id)
    .fetch_all(&pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "member list"),
    };
    let audience: Vec<String> = members.iter().map(|(id, _)| id.clone()).collect();
    let people: Vec<String> = members
        .into_iter()
        .filter(|(_, is_bot)| !*is_bot)
        .map(|(id, _)| id)
        .collect();
    let captured = crate::realtime_bridge::capture_guild_voice(&state, &pool, &guild_id).await;
    if people.len() <= 1 {
        if let Err(db_error) = sqlx::query("DELETE FROM guilds WHERE id = $1")
            .bind(&guild_id)
            .execute(&pool)
            .await
        {
            return db_fail(db_error, "guild delete on leave");
        }
        crate::realtime_bridge::clear_captured_guild(&state, &captured);
        let channel_ids: Vec<String> = captured.iter().map(|room| room.room_id.clone()).collect();
        crate::bus_bridge::evict_voice_peers(&guild_id, None, None, Some(&channel_ids));
        crate::realtime_bridge::send_to_users(
            &state,
            &audience,
            &json!({"type": "guild:delete", "guildId": &guild_id}),
        );
    } else {
        let left = async {
            sqlx::query("DELETE FROM guild_members WHERE guild_id = $1 AND user_id = $2")
                .bind(&guild_id)
                .bind(&user_id)
                .execute(&pool)
                .await?;
            sqlx::query("DELETE FROM guild_member_roles WHERE guild_id = $1 AND user_id = $2")
                .bind(&guild_id)
                .bind(&user_id)
                .execute(&pool)
                .await?;
            if my_role == ROLE_OWNER {
                if let Some(next) = people.iter().find(|id| *id != &user_id) {
                    sqlx::query(
                        "UPDATE guild_members SET role = 'owner' WHERE guild_id = $1 AND user_id = $2",
                    )
                    .bind(&guild_id)
                    .bind(next)
                    .execute(&pool)
                    .await?;
                    sqlx::query("UPDATE guilds SET owner_id = $1 WHERE id = $2")
                        .bind(next)
                        .bind(&guild_id)
                        .execute(&pool)
                        .await?;
                }
            }
            Ok::<(), sqlx::Error>(())
        }
        .await;
        if let Err(db_error) = left {
            return db_fail(db_error, "guild leave");
        }
        crate::realtime_bridge::leave_user_captured(&state, &captured, &user_id);
        crate::bus_bridge::evict_voice_peers(&guild_id, Some(&user_id), None, None);
        crate::realtime_bridge::broadcast_guild(
            &state,
            &guild_id,
            json!({"type": "guild:members", "guildId": &guild_id}),
            None,
        )
        .await;
        if my_role == ROLE_OWNER {
            crate::realtime_bridge::broadcast_guild(
                &state,
                &guild_id,
                json!({"type": "guild:update", "guildId": &guild_id}),
                None,
            )
            .await;
        }
        crate::realtime_bridge::send_to_user(
            &state,
            &user_id,
            &json!({"type": "guild:removed", "guildId": &guild_id}),
        );
    }
    Json(json!({ "ok": true })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn colours_and_plan_limits_match_node() {
        let sum: u32 = "alpha".encode_utf16().map(u32::from).sum();
        assert_eq!(
            pick_color("alpha"),
            AVATAR_COLORS[(sum as usize) % AVATAR_COLORS.len()]
        );
        assert_eq!(pick_color("Alpha"), "#ffb27d");
        assert_eq!(pick_color(""), AVATAR_COLORS[0]);
        assert!(is_hex_color("#aBc123"));
        assert!(!is_hex_color("aBc123"));
        assert!(!is_hex_color("#aBc12"));
        assert_eq!(plan_max_guilds("free"), 5);
        assert_eq!(plan_max_guilds("plus"), 10);
        assert_eq!(plan_max_guilds("pro"), 25);
        assert_eq!(plan_max_guilds("other"), 5);
    }
}
