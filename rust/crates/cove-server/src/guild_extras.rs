//! Guild directory, settings, templates, welcome, events and onboarding routes,
//! ported from Node `server/routes/guilds/{directory,settings,templates,welcome,events,onboarding}.mjs`.
//! Realtime broadcasts, permission-cache clearing and metrics bumps stay in Node.

use crate::access::{
    account_plan, channel_access, channel_allows, guild_access, permissions_for, signed_user,
    viewable_channel_ids, Access,
};
use crate::account::media_url;
use crate::auth::{auth_account, error, take_rate_limit, truncate_utf16};
use crate::guild::{
    audit_log, db_fail, guild_payload, pick_color, require_admin_2fa, require_guild,
};
use crate::names::{clean_channel_name, clean_guild_name, clean_role_name, clean_voice_name};
use crate::perms::{bits_from_names, names_from_bits, CUSTOM_PERMISSIONS, ROLE_OWNER};
use crate::preferences::{is_uuid, js_number};
use crate::register::create_guild_for;
use crate::util::{
    clean_line, clean_text, js_len, js_string_exact, js_string_value, js_trim, js_truthy,
};
use crate::{now_ms, AppState};
use axum::extract::{ConnectInfo, Path, RawQuery, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post, put};
use axum::{Json, Router};
use serde_json::{json, Map, Value};
use sqlx::postgres::PgRow;
use sqlx::{PgPool, Row};
use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use uuid::Uuid;

const DIRECTORY_TAGS: [&str; 8] = [
    "gaming",
    "music",
    "tech",
    "art",
    "study",
    "sports",
    "community",
    "voice",
];
const WELCOME_TYPES: [&str; 4] = ["text", "forum", "voice", "stage"];
const MAX_WELCOME_CHANNELS: usize = 8;
const MAX_EVENT_TITLE: usize = 80;
const MAX_EVENT_DESCRIPTION: usize = 500;
const MAX_EVENT_LOCATION: usize = 120;
const MAX_EVENTS: i64 = 100;
const MAX_EVENT_MS: i64 = 30 * 24 * 60 * 60 * 1000;
const MAX_AHEAD_MS: i64 = 366 * 24 * 60 * 60 * 1000;
const MAX_RULES: usize = 20;
const MAX_RULE_TITLE: usize = 80;
const MAX_RULE_BODY: usize = 200;
const MAX_QUESTIONS: usize = 5;
const MAX_PROMPT: usize = 120;
const MAX_OPTIONS: usize = 6;
const MAX_OPTION: usize = 60;

fn json_response(result: Result<Value, sqlx::Error>, what: &str) -> Response {
    match result {
        Ok(value) => Json(value).into_response(),
        Err(db_error) => db_fail(db_error, what),
    }
}

fn ok_json(value: Value) -> Response {
    Json(value).into_response()
}

fn created_json(value: Value) -> Response {
    (StatusCode::CREATED, Json(value)).into_response()
}

/// Node `clean(text, max)`: only a string passes, then clean text rules.
fn clean_string(value: Option<&Value>, max: usize) -> String {
    match value {
        Some(Value::String(text)) => clean_text(text, max),
        _ => String::new(),
    }
}

/// Node event `cleanLine`: only a string passes.
fn event_clean_line(value: Option<&Value>, max: usize) -> String {
    match value {
        Some(Value::String(text)) => clean_line(text, max),
        _ => String::new(),
    }
}

/// Node event `cleanDescription`: only a string passes, CR and CRLF become LF.
fn event_clean_description(value: Option<&Value>) -> String {
    let Some(Value::String(text)) = value else {
        return String::new();
    };
    let replaced = text.replace("\r\n", "\n").replace('\r', "\n");
    let mut out = String::with_capacity(replaced.len());
    for ch in replaced.chars() {
        let code = ch as u32;
        if matches!(code, 0..=8 | 0x0b | 0x0c | 0x0e..=0x1f | 0x7f) {
            out.push(' ');
        } else {
            out.push(ch);
        }
    }
    truncate_utf16(js_trim(&out), MAX_EVENT_DESCRIPTION)
}

/// Node welcome `cleanLine`: String(value ?? ''), control bytes to spaces.
fn welcome_clean_line(value: Option<&Value>, max: usize) -> String {
    clean_line(&js_string_value(value), max)
}

/// Node welcome `cleanBlock`: CRLF to LF, control bytes to spaces, keep tabs and newlines.
fn welcome_clean_block(value: Option<&Value>, max: usize) -> String {
    let raw = js_string_value(value).replace("\r\n", "\n");
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        let code = ch as u32;
        if matches!(code, 0..=8 | 0x0b | 0x0c | 0x0e..=0x1f | 0x7f) {
            out.push(' ');
        } else {
            out.push(ch);
        }
    }
    truncate_utf16(js_trim(&out), max)
}

fn js_num_or_zero(value: Option<&Value>) -> f64 {
    match value {
        Some(value) => js_number(value)
            .filter(|number| number.is_finite())
            .unwrap_or(0.0),
        None => 0.0,
    }
}

fn num_to_i32(value: f64) -> i32 {
    if !value.is_finite() {
        return 0;
    }
    value.trunc().clamp(i32::MIN as f64, i32::MAX as f64) as i32
}

fn num_to_i64(value: f64) -> i64 {
    if !value.is_finite() {
        return 0;
    }
    value.trunc().clamp(i64::MIN as f64, i64::MAX as f64) as i64
}

fn is_hex_color(value: &str) -> bool {
    value.len() == 7
        && value.starts_with('#')
        && value.bytes().skip(1).all(|byte| byte.is_ascii_hexdigit())
}

fn clean_directory_tags(value: Option<&Value>) -> Vec<String> {
    let Some(Value::Array(items)) = value else {
        return Vec::new();
    };
    let mut wanted: HashSet<String> = HashSet::new();
    for item in items {
        let raw = js_string_value(Some(item));
        let tag = js_trim(&raw).to_lowercase();
        if DIRECTORY_TAGS.contains(&tag.as_str()) {
            wanted.insert(tag);
        }
    }
    DIRECTORY_TAGS
        .iter()
        .filter(|tag| wanted.contains(**tag))
        .take(3)
        .map(|tag| (*tag).to_string())
        .collect()
}

/// Optional signed-in account for the public directory list. A missing or
/// invalid cookie reads as signed out, never as an error.
async fn optional_user_id(pool: &PgPool, headers: &HeaderMap, now: u64) -> Option<String> {
    auth_account(pool, headers, now)
        .await
        .ok()
        .map(|account| account.user_id)
}

async fn membership(
    pool: &PgPool,
    guild_id: &str,
    user_id: &str,
) -> Result<Option<(String, bool)>, sqlx::Error> {
    let row: Option<(String, bool)> = sqlx::query_as(
        "SELECT role, pending_review FROM guild_members WHERE guild_id = $1 AND user_id = $2",
    )
    .bind(guild_id)
    .bind(user_id)
    .fetch_optional(pool)
    .await?;
    Ok(row)
}

async fn manager(pool: &PgPool, guild_id: &str, user_id: &str) -> Result<Access, Response> {
    let access = require_guild(pool, guild_id, user_id, "manageGuild").await?;
    require_admin_2fa(pool, guild_id, user_id, &access).await?;
    Ok(access)
}

/// GET `/api/directory`.
pub(crate) async fn directory(
    State(state): State<AppState>,
    headers: HeaderMap,
    RawQuery(raw_query): RawQuery,
) -> Response {
    let Some(pool) = state.db.clone() else {
        return error(StatusCode::UNAUTHORIZED, "You are signed out.");
    };
    let now = now_ms();
    let user_id = optional_user_id(&pool, &headers, now).await;
    let raw_tag =
        crate::media::query_value(&raw_query.unwrap_or_default(), "tag").unwrap_or_default();
    let wanted_tag = if DIRECTORY_TAGS.contains(&raw_tag.as_str()) {
        Some(raw_tag)
    } else {
        None
    };
    let done = async {
        let rows = sqlx::query(
            "SELECT g.id, g.name, g.icon_color, g.icon_media_id, g.directory_blurb,
                    g.directory_tags, g.directory_official,
                    (SELECT count(*)::int FROM guild_members m WHERE m.guild_id = g.id) AS member_count
               FROM guilds g
              WHERE g.listed = TRUE AND g.directory_blocked = FALSE
                AND ($1::text IS NULL OR $1 = ANY(g.directory_tags))
              ORDER BY g.directory_official DESC, g.directory_featured DESC,
                       member_count DESC, g.name ASC
              LIMIT 60",
        )
        .bind(wanted_tag.as_deref())
        .fetch_all(&pool)
        .await?;
        let mut mine: HashSet<String> = HashSet::new();
        if let Some(user_id) = &user_id {
            let list: Vec<String> =
                sqlx::query_scalar("SELECT guild_id FROM guild_members WHERE user_id = $1")
                    .bind(user_id)
                    .fetch_all(&pool)
                    .await?;
            mine = list.into_iter().collect();
        }
        let mut servers = Vec::with_capacity(rows.len());
        for row in rows {
            let id: String = row.try_get("id")?;
            let name: String = row.try_get("name")?;
            let icon_color: String = row.try_get("icon_color")?;
            let icon_media_id: Option<String> = row.try_get("icon_media_id")?;
            let blurb: Option<String> = row.try_get("directory_blurb")?;
            let tags: Vec<String> = row.try_get("directory_tags")?;
            let official: bool = row.try_get("directory_official")?;
            let member_count: i32 = row.try_get("member_count")?;
            let joined = mine.contains(&id);
            servers.push(json!({
                "id": id,
                "name": name,
                "iconColor": icon_color,
                "iconUrl": media_url(icon_media_id),
                "blurb": blurb.unwrap_or_default(),
                "memberCount": member_count,
                "joined": joined,
                "tags": tags,
                "official": official,
            }));
        }
        Ok::<Value, sqlx::Error>(json!({ "servers": servers }))
    }
    .await;
    json_response(done, "directory lookup")
}

async fn announce_join(pool: &PgPool, guild_id: &str, user_id: &str) -> Result<(), sqlx::Error> {
    let guild: Option<(Option<String>, Option<String>)> =
        sqlx::query_as("SELECT welcome_channel_id, welcome_message FROM guilds WHERE id = $1")
            .bind(guild_id)
            .fetch_optional(pool)
            .await?;
    let (welcome_channel_id, welcome_message) = guild.unwrap_or((None, None));
    let mut channel: Option<String> = None;
    if let Some(channel_id) = welcome_channel_id.filter(|id| !id.is_empty()) {
        channel = sqlx::query_scalar(
            "SELECT id FROM channels WHERE id = $1 AND guild_id = $2 AND type = 'text'",
        )
        .bind(&channel_id)
        .bind(guild_id)
        .fetch_optional(pool)
        .await?;
    }
    let channel = match channel {
        Some(id) => Some(id),
        None => {
            sqlx::query_scalar(
                "SELECT id FROM channels
                  WHERE guild_id = $1 AND type = 'text'
                  ORDER BY (lower(name) = 'welcome') DESC, (lower(name) = 'general') DESC, position ASC
                  LIMIT 1",
            )
            .bind(guild_id)
            .fetch_optional(pool)
            .await?
        }
    };
    let Some(channel_id) = channel else {
        return Ok(());
    };
    let user: Option<String> = sqlx::query_scalar("SELECT id FROM users WHERE id = $1")
        .bind(user_id)
        .fetch_optional(pool)
        .await?;
    if user.is_none() {
        return Ok(());
    }
    let content = truncate_utf16(js_trim(&welcome_message.unwrap_or_default()), 200);
    let content = if content.is_empty() {
        "joined the server. Say hello!".to_string()
    } else {
        content
    };
    sqlx::query(
        "INSERT INTO messages (id, channel_id, author_id, content, created_at)
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&channel_id)
    .bind(user_id)
    .bind(&content)
    .bind(now_ms() as i64)
    .execute(pool)
    .await?;
    Ok(())
}

/// POST `/api/directory/:guildId/join`.
pub(crate) async fn directory_join(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let now = now_ms();
    if !take_rate_limit(&format!("join:{user_id}"), 10, 60_000, now) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let guild: Option<(String, bool, bool)> =
        match sqlx::query_as("SELECT id, listed, directory_blocked FROM guilds WHERE id = $1")
            .bind(&guild_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "directory guild lookup"),
        };
    let Some((guild_id, listed, blocked)) = guild else {
        return error(
            StatusCode::NOT_FOUND,
            "That server is not in the public list.",
        );
    };
    if !listed || blocked {
        return error(
            StatusCode::NOT_FOUND,
            "That server is not in the public list.",
        );
    }
    let banned: Option<i32> =
        match sqlx::query_scalar("SELECT 1 FROM guild_bans WHERE guild_id = $1 AND user_id = $2")
            .bind(&guild_id)
            .bind(&user_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "directory ban lookup"),
        };
    if banned.is_some() {
        return error(StatusCode::FORBIDDEN, "You are banned from this server.");
    }
    let mine = match membership(&pool, &guild_id, &user_id).await {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "directory membership lookup"),
    };
    let mut joined_now = false;
    if mine.is_none() {
        let join_ip = crate::auth::client_ip(&headers, Some(peer.ip().to_string()));
        if !take_rate_limit(&format!("join-guild:{guild_id}"), 60, 60_000, now)
            || !take_rate_limit(
                &format!("join-guild-ip:{guild_id}:{join_ip}"),
                25,
                600_000,
                now,
            )
        {
            return error(
                StatusCode::TOO_MANY_REQUESTS,
                "This server is taking a short break from new people.",
            );
        }
        let added: Result<Option<String>, sqlx::Error> = sqlx::query_scalar(
            "INSERT INTO guild_members (guild_id, user_id, role, joined_at)
             VALUES ($1, $2, 'member', $3) ON CONFLICT DO NOTHING
             RETURNING user_id",
        )
        .bind(&guild_id)
        .bind(&user_id)
        .bind(now as i64)
        .fetch_optional(&pool)
        .await;
        match added {
            Ok(Some(_)) => {
                crate::insights::bump(&pool, "join", 1).await;
                if let Err(db_error) = announce_join(&pool, &guild_id, &user_id).await {
                    tracing::error!(%db_error, "directory join welcome message failed");
                }
                joined_now = true;
            }
            Ok(None) => {}
            Err(db_error) => return db_fail(db_error, "directory join"),
        }
    }
    let payload = match guild_payload(&pool, &guild_id, &user_id).await {
        Ok(Some(payload)) => payload,
        Ok(None) => {
            return error(
                StatusCode::NOT_FOUND,
                "That server is not in the public list.",
            );
        }
        Err(db_error) => return db_fail(db_error, "directory guild payload"),
    };
    if joined_now {
        crate::realtime_bridge::broadcast_guild(
            &state,
            &guild_id,
            json!({"type": "guild:members", "guildId": &guild_id}),
            None,
        )
        .await;
        crate::realtime_bridge::send_to_user(
            &state,
            &user_id,
            &json!({"type": "guild:join", "guild": &payload}),
        );
        let status = state.realtime_hub().get_presence(&user_id);
        crate::realtime_bridge::send_to_peers(
            &state,
            &user_id,
            &json!({
                "type": "presence",
                "userId": &user_id,
                "status": status,
                "at": now_ms(),
            }),
        )
        .await;
    }
    ok_json(json!({ "guild": payload }))
}

/// PATCH `/api/guilds/:guildId/directory`.
pub(crate) async fn update_directory(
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
            "Only the owner can list this server.",
        );
    }
    let listed = js_truthy(body.get("listed"));
    let blurb = {
        let cleaned = clean_string(body.get("blurb"), 160);
        if cleaned.is_empty() {
            None
        } else {
            Some(cleaned)
        }
    };
    let tags = clean_directory_tags(body.get("tags"));
    let done = async {
        let current: Option<bool> =
            sqlx::query_scalar("SELECT directory_blocked FROM guilds WHERE id = $1")
                .bind(&guild_id)
                .fetch_optional(&pool)
                .await?;
        let Some(blocked) = current else {
            return Ok(Err(error(StatusCode::NOT_FOUND, "That server is gone.")));
        };
        if listed && blocked {
            return Ok(Err(error(
                StatusCode::FORBIDDEN,
                "The operator removed this server from the public list. Ask the operator to restore it first.",
            )));
        }
        sqlx::query(
            "UPDATE guilds SET listed = $1, directory_blurb = $2, directory_tags = $3 WHERE id = $4",
        )
        .bind(listed)
        .bind(&blurb)
        .bind(&tags)
        .bind(&guild_id)
        .execute(&pool)
        .await?;
        let payload = guild_payload(&pool, &guild_id, &user_id).await?;
        Ok::<Result<Value, Response>, sqlx::Error>(Ok(json!({ "guild": payload })))
    }
    .await;
    let result = match done {
        Ok(Ok(value)) => value,
        Ok(Err(response)) => return response,
        Err(db_error) => return db_fail(db_error, "directory update"),
    };
    audit_log(
        &pool,
        &guild_id,
        &user_id,
        "directory_update",
        Some(&guild_id),
        None,
        Some(if listed {
            "Listed in the public directory"
        } else {
            "Removed from the public directory"
        }),
    )
    .await;
    crate::realtime_bridge::broadcast_guild(
        &state,
        &guild_id,
        json!({"type": "guild:update", "guildId": &guild_id}),
        None,
    )
    .await;
    ok_json(result)
}

/// GET `/api/guilds/:guildId/settings`.
pub(crate) async fn settings(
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
    let done = async {
        let Some(guild) = guild_payload(&pool, &guild_id, &user_id).await? else {
            return Ok(Err(error(StatusCode::NOT_FOUND, "Server not found.")));
        };
        let rows: Vec<(String, i64, Option<i32>, Option<i64>)> = sqlx::query_as(
            "SELECT code, created_at, max_uses, expires_at FROM invites WHERE guild_id = $1 ORDER BY created_at",
        )
        .bind(&guild_id)
        .fetch_all(&pool)
        .await?;
        let mut invites = Vec::with_capacity(rows.len());
        for (code, created_at, max_uses, expires_at) in rows {
            let used: Option<i32> =
                sqlx::query_scalar("SELECT COUNT(*)::int FROM invite_uses WHERE code = $1")
                    .bind(&code)
                    .fetch_optional(&pool)
                    .await?;
            invites.push(json!({
                "code": code,
                "uses": used.unwrap_or(0),
                "createdAt": created_at,
                "maxUses": max_uses,
                "expiresAt": expires_at,
            }));
        }
        Ok::<Result<Value, Response>, sqlx::Error>(Ok(json!({
            "guild": guild,
            "invites": invites,
        })))
    }
    .await;
    match done {
        Ok(Ok(value)) => ok_json(value),
        Ok(Err(response)) => response,
        Err(db_error) => db_fail(db_error, "guild settings"),
    }
}

/// DELETE `/api/guilds/:guildId/invites/:code`.
pub(crate) async fn delete_invite(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((guild_id, code)): Path<(String, String)>,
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
    let result = sqlx::query("DELETE FROM invites WHERE guild_id = $1 AND code = $2")
        .bind(&guild_id)
        .bind(code.to_lowercase())
        .execute(&pool)
        .await;
    match result {
        Ok(done) if done.rows_affected() == 0 => {
            error(StatusCode::NOT_FOUND, "That invite is not valid.")
        }
        Ok(_) => ok_json(json!({ "ok": true })),
        Err(db_error) => db_fail(db_error, "invite delete"),
    }
}

fn plan_max_guilds(plan: &str) -> i64 {
    match plan {
        "plus" => 10,
        "pro" => 25,
        _ => 5,
    }
}

type SnapshotChannel = (
    String,
    String,
    Option<String>,
    i32,
    Option<i32>,
    Option<String>,
);
type SnapshotRole = (String, Option<String>, Option<i32>, i32, Option<bool>);

async fn snapshot_layout(pool: &PgPool, guild_id: &str) -> Result<Value, sqlx::Error> {
    let categories: Vec<(String, String, i32)> = sqlx::query_as(
        "SELECT id, name, position FROM channel_categories WHERE guild_id = $1 ORDER BY position, created_at",
    )
    .bind(guild_id)
    .fetch_all(pool)
    .await?;
    let category_index: HashMap<String, usize> = categories
        .iter()
        .enumerate()
        .map(|(index, (id, _, _))| (id.clone(), index))
        .collect();
    let channels: Vec<SnapshotChannel> = sqlx::query_as(
            "SELECT name, type, topic, position, slowmode_seconds, category_id FROM channels WHERE guild_id = $1 ORDER BY position, created_at",
        )
        .bind(guild_id)
        .fetch_all(pool)
        .await?;
    let roles: Vec<SnapshotRole> = sqlx::query_as(
        "SELECT name, color, permissions, position, hoist FROM guild_roles WHERE guild_id = $1 ORDER BY position DESC, created_at",
    )
    .bind(guild_id)
    .fetch_all(pool)
    .await?;
    Ok(json!({
        "categories": categories
            .iter()
            .map(|(_, name, position)| json!({ "name": name, "position": position }))
            .collect::<Vec<_>>(),
        "channels": channels
            .iter()
            .map(|(name, kind, topic, position, slowmode, category_id)| json!({
                "name": name,
                "type": kind,
                "topic": topic.clone().unwrap_or_default(),
                "position": position,
                "slowmode": slowmode.unwrap_or(0),
                "categoryIndex": category_id
                    .as_ref()
                    .and_then(|id| category_index.get(id))
                    .copied(),
            }))
            .collect::<Vec<_>>(),
        "roles": roles
            .iter()
            .map(|(name, color, permissions, position, hoist)| json!({
                "name": name,
                "color": color.clone().unwrap_or_default(),
                "permissions": permissions.unwrap_or(0),
                "position": position,
                "hoist": hoist.unwrap_or(false),
            }))
            .collect::<Vec<_>>(),
    }))
}

/// POST `/api/guilds/:guildId/template`.
pub(crate) async fn create_template(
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
    let done = async {
        let guild_name: Option<String> =
            sqlx::query_scalar("SELECT name FROM guilds WHERE id = $1")
                .bind(&guild_id)
                .fetch_optional(&pool)
                .await?;
        let Some(guild_name) = guild_name else {
            return Ok(Err(error(StatusCode::NOT_FOUND, "Server not found.")));
        };
        let raw_name = match body.get("name") {
            None | Some(Value::Null) => guild_name,
            Some(Value::String(text)) => text.clone(),
            Some(_) => String::new(),
        };
        let name = match clean_guild_name(&raw_name) {
            Ok(value) => value,
            Err(message) => return Ok(Err(error(StatusCode::BAD_REQUEST, &message))),
        };
        let structure = snapshot_layout(&pool, &guild_id).await?;
        let id = Uuid::new_v4().to_string();
        let created = now_ms() as i64;
        let structure_text = serde_json::to_string(&structure).unwrap_or_else(|_| "{}".to_string());
        sqlx::query(
            "INSERT INTO guild_templates (id, owner_id, name, structure, created_at)
             VALUES ($1, $2, $3, $4::jsonb, $5)",
        )
        .bind(&id)
        .bind(&user_id)
        .bind(&name)
        .bind(&structure_text)
        .bind(created)
        .execute(&pool)
        .await?;
        Ok::<Result<Value, Response>, sqlx::Error>(Ok(json!({
            "template": { "id": id, "name": name, "createdAt": created }
        })))
    }
    .await;
    match done {
        Ok(Ok(value)) => created_json(value),
        Ok(Err(response)) => response,
        Err(db_error) => db_fail(db_error, "template create"),
    }
}

/// GET `/api/templates`.
pub(crate) async fn list_templates(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let done = async {
        let rows: Vec<(String, String, i64)> = sqlx::query_as(
            "SELECT id, name, created_at FROM guild_templates WHERE owner_id = $1 ORDER BY created_at DESC LIMIT 50",
        )
        .bind(&user_id)
        .fetch_all(&pool)
        .await?;
        let templates: Vec<Value> = rows
            .iter()
            .map(|(id, name, created_at)| {
                json!({ "id": id, "name": name, "createdAt": created_at })
            })
            .collect();
        Ok::<Value, sqlx::Error>(json!({ "templates": templates }))
    }
    .await;
    json_response(done, "templates list")
}

/// POST `/api/templates/:id/apply`.
pub(crate) async fn apply_template(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(template_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let row: Option<(String, String)> = match sqlx::query_as(
        "SELECT name, structure::text FROM guild_templates WHERE id = $1 AND owner_id = $2",
    )
    .bind(&template_id)
    .bind(&user_id)
    .fetch_optional(&pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "template lookup"),
    };
    let Some((name, structure_text)) = row else {
        return error(StatusCode::NOT_FOUND, "That template is not yours.");
    };
    let plan = match account_plan(&pool, &user_id).await {
        Ok(plan) => plan,
        Err(db_error) => return db_fail(db_error, "template plan lookup"),
    };
    let max_servers = plan_max_guilds(&plan);
    let owned: Option<i32> =
        match sqlx::query_scalar("SELECT count(*)::int FROM guilds WHERE owner_id = $1")
            .bind(&user_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "template owned count"),
        };
    if i64::from(owned.unwrap_or(0)) >= max_servers {
        return error(
            StatusCode::BAD_REQUEST,
            &format!(
                "Your plan allows {max_servers} servers. Delete one or upgrade to make another."
            ),
        );
    }
    let structure: Value = match serde_json::from_str::<Value>(&structure_text) {
        Ok(value) => value,
        Err(_) => return error(StatusCode::BAD_REQUEST, "That template is damaged."),
    };
    let structure = match structure {
        Value::String(text) => match serde_json::from_str::<Value>(&text) {
            Ok(value) => value,
            Err(_) => return error(StatusCode::BAD_REQUEST, "That template is damaged."),
        },
        other => other,
    };
    let Value::Object(structure_map) = &structure else {
        return error(StatusCode::BAD_REQUEST, "That template is damaged.");
    };
    if !matches!(structure_map.get("channels"), Some(Value::Array(_))) {
        return error(StatusCode::BAD_REQUEST, "That template is damaged.");
    }
    let guild_id = match create_guild_for(&pool, &user_id, &name, pick_color(&template_id)).await {
        Ok(id) => id,
        Err(db_error) => return db_fail(db_error, "template guild create"),
    };
    let tx_result: Result<(), sqlx::Error> = async {
        let mut tx = pool.begin().await?;
        sqlx::query("DELETE FROM channels WHERE guild_id = $1")
            .bind(&guild_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM channel_categories WHERE guild_id = $1")
            .bind(&guild_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM guild_roles WHERE guild_id = $1")
            .bind(&guild_id)
            .execute(&mut *tx)
            .await?;
        let categories: Vec<Value> = match structure_map.get("categories") {
            Some(Value::Array(items)) => items.clone(),
            _ => Vec::new(),
        };
        let mut category_ids: Vec<Option<String>> = Vec::with_capacity(categories.len());
        for category in categories {
            let raw_name = js_string_value(category.get("name"));
            let category_name = clean_text(&raw_name, 40);
            if category_name.is_empty() {
                category_ids.push(None);
                continue;
            }
            let category_id = Uuid::new_v4().to_string();
            let position = num_to_i32(js_num_or_zero(category.get("position")));
            sqlx::query(
                "INSERT INTO channel_categories (id, guild_id, name, position, created_at)
                 VALUES ($1, $2, $3, $4, $5)",
            )
            .bind(&category_id)
            .bind(&guild_id)
            .bind(&category_name)
            .bind(position)
            .bind(now_ms() as i64)
            .execute(&mut *tx)
            .await?;
            category_ids.push(Some(category_id));
        }
        let mut welcome_id: Option<String> = None;
        let mut first_text_id: Option<String> = None;
        let channels = match structure_map.get("channels") {
            Some(Value::Array(items)) => items.clone(),
            _ => Vec::new(),
        };
        for channel in channels {
            let kind = if channel.get("type").and_then(Value::as_str) == Some("voice") {
                "voice"
            } else {
                "text"
            };
            let raw_name = js_string_value(channel.get("name"));
            let checked = if kind == "voice" {
                clean_voice_name(&raw_name)
            } else {
                clean_channel_name(&raw_name)
            };
            let Ok(channel_name) = checked else {
                continue;
            };
            let channel_id = Uuid::new_v4().to_string();
            let category_id = match channel.get("categoryIndex") {
                Some(Value::Number(number)) => number
                    .as_f64()
                    .filter(|value| value.is_finite() && value.fract() == 0.0 && *value >= 0.0)
                    .and_then(|value| {
                        let index = value as usize;
                        category_ids.get(index).cloned().flatten()
                    }),
                _ => None,
            };
            let raw_topic = js_string_value(channel.get("topic"));
            let topic = clean_text(&raw_topic, 200);
            let position = num_to_i32(js_num_or_zero(channel.get("position")));
            let slow_raw = js_num_or_zero(channel.get("slowmode"));
            let slowmode = if slow_raw.is_finite() {
                slow_raw.clamp(0.0, 3600.0) as i32
            } else {
                0
            };
            sqlx::query(
                "INSERT INTO channels
                   (id, guild_id, name, type, topic, position, slowmode_seconds, category_id, created_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
            )
            .bind(&channel_id)
            .bind(&guild_id)
            .bind(&channel_name)
            .bind(kind)
            .bind(&topic)
            .bind(position)
            .bind(slowmode)
            .bind(&category_id)
            .bind(now_ms() as i64)
            .execute(&mut *tx)
            .await?;
            if kind == "text" {
                if channel_name.to_lowercase() == "welcome" {
                    welcome_id = Some(channel_id.clone());
                }
                if first_text_id.is_none() {
                    first_text_id = Some(channel_id);
                }
            }
        }
        if first_text_id.is_none() {
            let fallback_id = Uuid::new_v4().to_string();
            sqlx::query(
                "INSERT INTO channels (id, guild_id, name, type, topic, position, created_at)
                 VALUES ($1, $2, 'general', 'text', '', 0, $3)",
            )
            .bind(&fallback_id)
            .bind(&guild_id)
            .bind(now_ms() as i64)
            .execute(&mut *tx)
            .await?;
            first_text_id = Some(fallback_id);
        }
        let welcome_channel = welcome_id.or(first_text_id);
        sqlx::query("UPDATE guilds SET welcome_channel_id = $1 WHERE id = $2")
            .bind(&welcome_channel)
            .bind(&guild_id)
            .execute(&mut *tx)
            .await?;
        let roles: Vec<Value> = match structure_map.get("roles") {
            Some(Value::Array(items)) => items.clone(),
            _ => Vec::new(),
        };
        for role in roles {
            let raw_name = js_string_value(role.get("name"));
            let Ok(role_name) = clean_role_name(&raw_name) else {
                continue;
            };
            let raw_color = js_string_value(role.get("color"));
            let color = if is_hex_color(&raw_color) {
                raw_color
            } else {
                "#9aa4b2".to_string()
            };
            let bits_raw = js_num_or_zero(role.get("permissions"));
            let bits = if bits_raw.is_finite() {
                bits_raw.trunc() as i64
            } else {
                0
            };
            let allowed: Vec<String> = names_from_bits(bits)
                .into_iter()
                .filter(|name| CUSTOM_PERMISSIONS.contains(name))
                .map(str::to_string)
                .collect();
            let permissions = bits_from_names(&allowed) as i32;
            let position = num_to_i32(js_num_or_zero(role.get("position")));
            let hoist = role.get("hoist") == Some(&Value::Bool(true));
            sqlx::query(
                "INSERT INTO guild_roles
                   (id, guild_id, name, color, permissions, position, hoist, created_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
            )
            .bind(Uuid::new_v4().to_string())
            .bind(&guild_id)
            .bind(&role_name)
            .bind(&color)
            .bind(permissions)
            .bind(position)
            .bind(hoist)
            .bind(now_ms() as i64)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(())
    }
    .await;
    if let Err(tx_error) = tx_result {
        tracing::error!(%tx_error, "template layout apply failed");
        let _ = sqlx::query("DELETE FROM guilds WHERE id = $1")
            .bind(&guild_id)
            .execute(&pool)
            .await;
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not make the server from that template.",
        );
    }
    match guild_payload(&pool, &guild_id, &user_id).await {
        Ok(guild) => created_json(json!({ "guild": guild })),
        Err(db_error) => db_fail(db_error, "template guild payload"),
    }
}

fn welcome_type(kind: &str) -> bool {
    WELCOME_TYPES.contains(&kind)
}

async fn welcome_channels(pool: &PgPool, guild_id: &str) -> Result<Vec<Value>, sqlx::Error> {
    let rows: Vec<(String, Option<String>, String, String)> = sqlx::query_as(
        "SELECT w.channel_id, w.description, c.name, c.type
           FROM guild_welcome_channels w
           JOIN channels c ON c.id = w.channel_id
          WHERE w.guild_id = $1
          ORDER BY w.position ASC, c.created_at ASC",
    )
    .bind(guild_id)
    .fetch_all(pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(channel_id, description, name, kind)| {
            json!({
                "id": channel_id,
                "name": name,
                "type": kind,
                "description": description.unwrap_or_default(),
            })
        })
        .collect())
}

/// GET `/api/guilds/:guildId/welcome`.
pub(crate) async fn get_welcome(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let done = async {
        let mine = membership(&pool, &guild_id, &user_id).await?;
        if mine.is_none() {
            return Ok(Err(error(StatusCode::NOT_FOUND, "Server not found.")));
        }
        let guild: Option<(bool, Option<String>)> =
            sqlx::query_as("SELECT welcome_enabled, welcome_description FROM guilds WHERE id = $1")
                .bind(&guild_id)
                .fetch_optional(&pool)
                .await?;
        let Some((welcome_enabled, welcome_description)) = guild else {
            return Ok(Err(error(StatusCode::NOT_FOUND, "Server not found.")));
        };
        let is_manager = match guild_access(&pool, &guild_id, &user_id, "manageGuild").await? {
            Ok(access) => require_admin_2fa(&pool, &guild_id, &user_id, &access)
                .await
                .is_ok(),
            Err(_) => false,
        };
        if !welcome_enabled && !is_manager {
            return Ok(Ok(json!({
                "enabled": false,
                "description": "",
                "channels": [],
                "canEdit": false,
            })));
        }
        let rows = welcome_channels(&pool, &guild_id).await?;
        let mut channels = Vec::new();
        for row in rows {
            let channel_id = row["id"].as_str().unwrap_or_default().to_string();
            let kind = row["type"].as_str().unwrap_or_default().to_string();
            if !is_manager {
                let seen = channel_access(&pool, &channel_id, &guild_id, &user_id).await?;
                let allowed = seen
                    .as_ref()
                    .is_some_and(|access| channel_allows(access, "viewChannel"));
                if !allowed {
                    continue;
                }
            }
            if !welcome_type(&kind) {
                continue;
            }
            channels.push(row);
        }
        Ok::<Result<Value, Response>, sqlx::Error>(Ok(json!({
            "enabled": welcome_enabled,
            "description": welcome_description.unwrap_or_default(),
            "channels": channels,
            "canEdit": is_manager,
        })))
    }
    .await;
    match done {
        Ok(Ok(value)) => ok_json(value),
        Ok(Err(response)) => response,
        Err(db_error) => db_fail(db_error, "welcome lookup"),
    }
}

/// PUT `/api/guilds/:guildId/welcome`.
pub(crate) async fn set_welcome(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let now = now_ms();
    if !take_rate_limit(&format!("welcome:{user_id}"), 20, 60_000, now) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let access = match require_guild(&pool, &guild_id, &user_id, "manageGuild").await {
        Ok(access) => access,
        Err(response) => return response,
    };
    if let Err(response) = require_admin_2fa(&pool, &guild_id, &user_id, &access).await {
        return response;
    }
    let exists: Result<Option<String>, sqlx::Error> =
        sqlx::query_scalar("SELECT id FROM guilds WHERE id = $1")
            .bind(&guild_id)
            .fetch_optional(&pool)
            .await;
    match exists {
        Ok(Some(_)) => {}
        Ok(None) => return error(StatusCode::NOT_FOUND, "Server not found."),
        Err(db_error) => return db_fail(db_error, "welcome guild lookup"),
    }
    let enabled = body.get("enabled") == Some(&Value::Bool(true));
    let description = welcome_clean_block(body.get("description"), 300);
    let raw_channels: Vec<Value> = match body.get("channels") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(items)) => items.clone(),
        Some(_) => return error(StatusCode::BAD_REQUEST, "Channels must be a list."),
    };
    if raw_channels.len() > MAX_WELCOME_CHANNELS {
        return error(
            StatusCode::BAD_REQUEST,
            "Pick up to 8 channels for the welcome screen.",
        );
    }
    if enabled && description.is_empty() && raw_channels.is_empty() {
        return error(
            StatusCode::BAD_REQUEST,
            "Add a description or a channel for the welcome screen.",
        );
    }
    struct Picked {
        channel_id: String,
        name: String,
        kind: String,
        description: String,
    }
    let mut picked: Vec<Picked> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for entry in &raw_channels {
        let raw_channel = js_string_value(entry.get("channelId"));
        let channel_id = js_trim(&raw_channel).to_string();
        if !is_uuid(&channel_id) {
            return error(StatusCode::BAD_REQUEST, "That channel is not valid.");
        }
        if !seen.insert(channel_id.clone()) {
            return error(StatusCode::BAD_REQUEST, "Each channel can be listed once.");
        }
        let channel: Result<Option<(String, String)>, sqlx::Error> =
            sqlx::query_as("SELECT name, type FROM channels WHERE id = $1 AND guild_id = $2")
                .bind(&channel_id)
                .bind(&guild_id)
                .fetch_optional(&pool)
                .await;
        let channel = match channel {
            Ok(Some(channel)) => channel,
            Ok(None) => {
                return error(
                    StatusCode::BAD_REQUEST,
                    "Pick channels that belong to this server.",
                );
            }
            Err(db_error) => return db_fail(db_error, "welcome channel lookup"),
        };
        if !welcome_type(&channel.1) {
            return error(
                StatusCode::BAD_REQUEST,
                "Pick channels that belong to this server.",
            );
        }
        picked.push(Picked {
            channel_id,
            name: channel.0,
            kind: channel.1,
            description: welcome_clean_line(entry.get("description"), 120),
        });
    }
    let tx_result: Result<(), sqlx::Error> = async {
        let mut tx = pool.begin().await?;
        sqlx::query(
            "UPDATE guilds SET welcome_enabled = $1, welcome_description = $2 WHERE id = $3",
        )
        .bind(enabled)
        .bind(&description)
        .bind(&guild_id)
        .execute(&mut *tx)
        .await?;
        sqlx::query("DELETE FROM guild_welcome_channels WHERE guild_id = $1")
            .bind(&guild_id)
            .execute(&mut *tx)
            .await?;
        for (index, entry) in picked.iter().enumerate() {
            sqlx::query(
                "INSERT INTO guild_welcome_channels (guild_id, channel_id, description, position)
                 VALUES ($1, $2, $3, $4)",
            )
            .bind(&guild_id)
            .bind(&entry.channel_id)
            .bind(&entry.description)
            .bind(index as i32)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(())
    }
    .await;
    if let Err(db_error) = tx_result {
        return db_fail(db_error, "welcome save");
    }
    let count_note = format!(
        "{} channel{}",
        picked.len(),
        if picked.len() == 1 { "" } else { "s" }
    );
    audit_log(
        &pool,
        &guild_id,
        &user_id,
        "welcome_update",
        Some(&guild_id),
        Some(if enabled {
            "Welcome screen on"
        } else {
            "Welcome screen off"
        }),
        Some(&count_note),
    )
    .await;
    crate::realtime_bridge::broadcast_guild(
        &state,
        &guild_id,
        json!({"type": "guild:welcome", "guildId": &guild_id}),
        None,
    )
    .await;
    let channels: Vec<Value> = picked
        .iter()
        .map(|entry| {
            json!({
                "id": entry.channel_id,
                "name": entry.name,
                "type": entry.kind,
                "description": entry.description,
            })
        })
        .collect();
    ok_json(json!({
        "enabled": enabled,
        "description": description,
        "channels": channels,
        "canEdit": true,
    }))
}

#[derive(Debug, Clone)]
struct EventRow {
    id: String,
    guild_id: String,
    channel_id: Option<String>,
    created_by: Option<String>,
    title: String,
    description: String,
    location: String,
    starts_at: i64,
    ends_at: i64,
    created_at: i64,
    updated_at: i64,
    channel_name: Option<String>,
    creator_name: Option<String>,
}

const EVENT_SELECT: &str = "SELECT e.id, e.guild_id, e.channel_id, e.created_by, e.title,
        e.description, e.location, e.starts_at, e.ends_at, e.created_at, e.updated_at,
        c.name AS channel_name, u.display_name AS creator_name
   FROM guild_events e
   LEFT JOIN channels c ON c.id = e.channel_id
   LEFT JOIN users u ON u.id = e.created_by";

fn event_row(row: &PgRow) -> Result<EventRow, sqlx::Error> {
    Ok(EventRow {
        id: row.try_get("id")?,
        guild_id: row.try_get("guild_id")?,
        channel_id: row.try_get("channel_id")?,
        created_by: row.try_get("created_by")?,
        title: row.try_get("title")?,
        description: row.try_get("description")?,
        location: row.try_get("location")?,
        starts_at: row.try_get("starts_at")?,
        ends_at: row.try_get("ends_at")?,
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
        channel_name: row.try_get("channel_name")?,
        creator_name: row.try_get("creator_name")?,
    })
}

#[derive(Debug)]
struct ParsedEvent {
    title: String,
    description: String,
    location: String,
    channel_id: Option<String>,
    starts_at: i64,
    ends_at: i64,
}

fn parse_event_input(
    body: &Value,
    existing: Option<&EventRow>,
    now: i64,
) -> Result<ParsedEvent, String> {
    let empty = Map::new();
    let map = body.as_object().unwrap_or(&empty);
    let has = |key: &str| map.contains_key(key);
    let title = if has("title") {
        event_clean_line(map.get("title"), MAX_EVENT_TITLE)
    } else {
        existing
            .map(|row| event_clean_line(Some(&Value::String(row.title.clone())), MAX_EVENT_TITLE))
            .unwrap_or_default()
    };
    if js_len(&title) < 2 {
        return Err("Give the event a title of 2 to 80 characters.".to_string());
    }
    let description = if has("description") {
        event_clean_description(map.get("description"))
    } else {
        existing
            .map(|row| event_clean_description(Some(&Value::String(row.description.clone()))))
            .unwrap_or_default()
    };
    let location = if has("location") {
        event_clean_line(map.get("location"), MAX_EVENT_LOCATION)
    } else {
        existing
            .map(|row| {
                event_clean_line(
                    Some(&Value::String(row.location.clone())),
                    MAX_EVENT_LOCATION,
                )
            })
            .unwrap_or_default()
    };
    let raw_channel: Option<Value> = if has("channelId") {
        Some(map.get("channelId").cloned().unwrap_or(Value::Null))
    } else {
        existing
            .and_then(|row| row.channel_id.clone())
            .map(Value::String)
    };
    let channel_id = match raw_channel {
        None | Some(Value::Null) => None,
        Some(value) => {
            let raw = js_string_value(Some(&value));
            let trimmed = js_trim(&raw).to_string();
            if trimmed.is_empty() {
                None
            } else {
                if !is_uuid(&trimmed) {
                    return Err("Pick a channel in this server, or give a place.".to_string());
                }
                Some(trimmed)
            }
        }
    };
    if channel_id.is_none() && location.is_empty() {
        return Err("Pick a channel, or give a place for the event.".to_string());
    }
    let starts_at_number = if has("startsAt") {
        map.get("startsAt").and_then(js_number)
    } else {
        existing.map(|row| row.starts_at as f64)
    };
    let ends_at_number = if has("endsAt") {
        map.get("endsAt").and_then(js_number)
    } else {
        existing.map(|row| row.ends_at as f64)
    };
    let (Some(starts), Some(ends)) = (starts_at_number, ends_at_number) else {
        return Err("Pick a start and end time for the event.".to_string());
    };
    if !starts.is_finite() || !ends.is_finite() {
        return Err("Pick a start and end time for the event.".to_string());
    }
    let start = num_to_i64(starts);
    let end = num_to_i64(ends);
    if start < 1 || end < 1 {
        return Err("Pick a start and end time for the event.".to_string());
    }
    let start_changed = existing.is_none_or(|row| start != row.starts_at);
    if start_changed && start < now - 60_000 {
        return Err("The event must start in the future.".to_string());
    }
    if end <= start {
        return Err("The event must end after it starts.".to_string());
    }
    if (end as i128 - start as i128) > MAX_EVENT_MS as i128 {
        return Err("An event can last up to 30 days.".to_string());
    }
    if start_changed && start > now + MAX_AHEAD_MS {
        return Err("The event must start within the next year.".to_string());
    }
    Ok(ParsedEvent {
        title,
        description,
        location,
        channel_id,
        starts_at: start,
        ends_at: end,
    })
}

fn event_view(row: &EventRow, counts: (i64, i64, Option<String>), now: i64) -> Value {
    let (interested, going, mine) = counts;
    let status = if row.starts_at <= now {
        if row.ends_at > now {
            "active"
        } else {
            "ended"
        }
    } else {
        "upcoming"
    };
    json!({
        "id": row.id,
        "guildId": row.guild_id,
        "title": row.title,
        "description": row.description,
        "location": row.location,
        "channelId": row.channel_id,
        "channelName": row.channel_name,
        "startsAt": row.starts_at,
        "endsAt": row.ends_at,
        "createdBy": row.created_by,
        "creatorName": row.creator_name,
        "createdAt": (row.created_at != 0).then_some(row.created_at),
        "updatedAt": (row.updated_at != 0).then_some(row.updated_at),
        "interestedCount": interested,
        "goingCount": going,
        "myRsvp": mine,
        "status": status,
    })
}

async fn decorate_events(
    pool: &PgPool,
    guild_id: &str,
    user_id: &str,
    rows: Vec<EventRow>,
    now: i64,
) -> Result<Vec<Value>, sqlx::Error> {
    if rows.is_empty() {
        return Ok(Vec::new());
    }
    let channel_ids: Vec<String> =
        sqlx::query_scalar("SELECT id FROM channels WHERE guild_id = $1")
            .bind(guild_id)
            .fetch_all(pool)
            .await?;
    let permissions = permissions_for(pool, guild_id, user_id).await?;
    let visible =
        viewable_channel_ids(pool, &channel_ids, guild_id, user_id, permissions.as_ref()).await?;
    let shown: Vec<EventRow> = rows
        .into_iter()
        .filter(|row| {
            row.channel_id
                .as_ref()
                .is_none_or(|channel_id| visible.contains(channel_id))
        })
        .collect();
    if shown.is_empty() {
        return Ok(Vec::new());
    }
    let ids: Vec<String> = shown.iter().map(|row| row.id.clone()).collect();
    let votes: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT event_id, user_id, status FROM guild_event_rsvps WHERE event_id = ANY($1::text[])",
    )
    .bind(&ids)
    .fetch_all(pool)
    .await?;
    let mut counts: HashMap<String, (i64, i64, Option<String>)> = HashMap::new();
    for (event_id, voter_id, status) in votes {
        let entry = counts.entry(event_id).or_insert((0, 0, None));
        if status == "going" {
            entry.1 += 1;
        } else {
            entry.0 += 1;
        }
        if voter_id == user_id {
            entry.2 = Some(status);
        }
    }
    Ok(shown
        .iter()
        .map(|row| {
            let entry = counts.get(&row.id).cloned().unwrap_or((0, 0, None));
            event_view(row, entry, now)
        })
        .collect())
}

async fn single_event(
    pool: &PgPool,
    guild_id: &str,
    user_id: &str,
    event_id: &str,
    now: i64,
) -> Result<Option<Value>, sqlx::Error> {
    let sql = format!("{EVENT_SELECT} WHERE e.id = $1 AND e.guild_id = $2");
    let row = sqlx::query(&sql)
        .bind(event_id)
        .bind(guild_id)
        .fetch_optional(pool)
        .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let parsed = event_row(&row)?;
    let mut list = decorate_events(pool, guild_id, user_id, vec![parsed], now).await?;
    Ok(if list.is_empty() {
        None
    } else {
        Some(list.remove(0))
    })
}

async fn channel_belongs(
    pool: &PgPool,
    guild_id: &str,
    channel_id: Option<&str>,
) -> Result<bool, sqlx::Error> {
    let Some(channel_id) = channel_id else {
        return Ok(true);
    };
    let row: Option<String> =
        sqlx::query_scalar("SELECT id FROM channels WHERE id = $1 AND guild_id = $2")
            .bind(channel_id)
            .bind(guild_id)
            .fetch_optional(pool)
            .await?;
    Ok(row.is_some())
}

/// GET `/api/guilds/:guildId/events`.
pub(crate) async fn list_events(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let done = async {
        if membership(&pool, &guild_id, &user_id).await?.is_none() {
            return Ok(Err(error(StatusCode::NOT_FOUND, "Server not found.")));
        }
        let now = now_ms() as i64;
        let sql = format!(
            "{EVENT_SELECT} WHERE e.guild_id = $1 AND e.ends_at >= $2 ORDER BY e.starts_at ASC LIMIT $3"
        );
        let rows = sqlx::query(&sql)
            .bind(&guild_id)
            .bind(now)
            .bind(MAX_EVENTS)
            .fetch_all(&pool)
            .await?;
        let mut parsed = Vec::with_capacity(rows.len());
        for row in &rows {
            parsed.push(event_row(row)?);
        }
        let events = decorate_events(&pool, &guild_id, &user_id, parsed, now).await?;
        Ok::<Result<Value, Response>, sqlx::Error>(Ok(json!({ "events": events })))
    }
    .await;
    match done {
        Ok(Ok(value)) => ok_json(value),
        Ok(Err(response)) => response,
        Err(db_error) => db_fail(db_error, "events list"),
    }
}

/// POST `/api/guilds/:guildId/events`.
pub(crate) async fn create_event(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let now = now_ms();
    if !take_rate_limit(&format!("event:{user_id}"), 30, 60_000, now) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many event changes. Try again later.",
        );
    }
    if let Err(response) = manager(&pool, &guild_id, &user_id).await {
        return response;
    }
    let now_i64 = now_ms() as i64;
    let parsed = match parse_event_input(&body, None, now_i64) {
        Ok(value) => value,
        Err(message) => return error(StatusCode::BAD_REQUEST, &message),
    };
    let done = async {
        if !channel_belongs(&pool, &guild_id, parsed.channel_id.as_deref()).await? {
            return Ok(Err(error(
                StatusCode::BAD_REQUEST,
                "Pick a channel in this server, or give a place.",
            )));
        }
        let count: Option<i32> = sqlx::query_scalar(
            "SELECT count(*)::int FROM guild_events WHERE guild_id = $1 AND ends_at >= $2",
        )
        .bind(&guild_id)
        .bind(now_i64)
        .fetch_optional(&pool)
        .await?;
        if i64::from(count.unwrap_or(0)) >= MAX_EVENTS {
            return Ok(Err(error(
                StatusCode::BAD_REQUEST,
                "A server can hold up to 100 upcoming events.",
            )));
        }
        let id = Uuid::new_v4().to_string();
        let stamp = now_ms() as i64;
        sqlx::query(
            "INSERT INTO guild_events
               (id, guild_id, channel_id, created_by, title, description, location, starts_at, ends_at, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)",
        )
        .bind(&id)
        .bind(&guild_id)
        .bind(&parsed.channel_id)
        .bind(&user_id)
        .bind(&parsed.title)
        .bind(&parsed.description)
        .bind(&parsed.location)
        .bind(parsed.starts_at)
        .bind(parsed.ends_at)
        .bind(stamp)
        .execute(&pool)
        .await?;
        let event = single_event(&pool, &guild_id, &user_id, &id, now_ms() as i64).await?;
        Ok::<Result<(String, Value), Response>, sqlx::Error>(Ok((id, json!({ "event": event }))))
    }
    .await;
    match done {
        Ok(Ok((id, value))) => {
            audit_log(
                &pool,
                &guild_id,
                &user_id,
                "event_create",
                Some(&id),
                Some(&parsed.title),
                None,
            )
            .await;
            crate::realtime_bridge::broadcast_guild(
                &state,
                &guild_id,
                json!({"type": "guild:events", "guildId": &guild_id}),
                None,
            )
            .await;
            created_json(value)
        }
        Ok(Err(response)) => response,
        Err(db_error) => db_fail(db_error, "event create"),
    }
}

/// PATCH `/api/guilds/:guildId/events/:eventId`.
pub(crate) async fn update_event(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((guild_id, event_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Err(response) = manager(&pool, &guild_id, &user_id).await {
        return response;
    }
    let existing: Result<Option<EventRow>, sqlx::Error> = async {
        let sql = format!("{EVENT_SELECT} WHERE e.id = $1 AND e.guild_id = $2");
        let row = sqlx::query(&sql)
            .bind(&event_id)
            .bind(&guild_id)
            .fetch_optional(&pool)
            .await?;
        row.as_ref().map(event_row).transpose()
    }
    .await;
    let existing = match existing {
        Ok(Some(row)) => row,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Event not found."),
        Err(db_error) => return db_fail(db_error, "event lookup"),
    };
    let parsed = match parse_event_input(&body, Some(&existing), now_ms() as i64) {
        Ok(value) => value,
        Err(message) => return error(StatusCode::BAD_REQUEST, &message),
    };
    let done = async {
        if !channel_belongs(&pool, &guild_id, parsed.channel_id.as_deref()).await? {
            return Ok(Err(error(
                StatusCode::BAD_REQUEST,
                "Pick a channel in this server, or give a place.",
            )));
        }
        sqlx::query(
            "UPDATE guild_events
                SET title = $1, description = $2, location = $3, channel_id = $4,
                    starts_at = $5, ends_at = $6, updated_at = $7
              WHERE id = $8 AND guild_id = $9",
        )
        .bind(&parsed.title)
        .bind(&parsed.description)
        .bind(&parsed.location)
        .bind(&parsed.channel_id)
        .bind(parsed.starts_at)
        .bind(parsed.ends_at)
        .bind(now_ms() as i64)
        .bind(&existing.id)
        .bind(&guild_id)
        .execute(&pool)
        .await?;
        let event = single_event(&pool, &guild_id, &user_id, &existing.id, now_ms() as i64).await?;
        Ok::<Result<Value, Response>, sqlx::Error>(Ok(json!({ "event": event })))
    }
    .await;
    match done {
        Ok(Ok(value)) => {
            audit_log(
                &pool,
                &guild_id,
                &user_id,
                "event_update",
                Some(&existing.id),
                Some(&parsed.title),
                None,
            )
            .await;
            crate::realtime_bridge::broadcast_guild(
                &state,
                &guild_id,
                json!({"type": "guild:events", "guildId": &guild_id}),
                None,
            )
            .await;
            ok_json(value)
        }
        Ok(Err(response)) => response,
        Err(db_error) => db_fail(db_error, "event update"),
    }
}

/// DELETE `/api/guilds/:guildId/events/:eventId`.
pub(crate) async fn delete_event(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((guild_id, event_id)): Path<(String, String)>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Err(response) = manager(&pool, &guild_id, &user_id).await {
        return response;
    }
    let done = async {
        let existing: Option<(String, String)> =
            sqlx::query_as("SELECT id, title FROM guild_events WHERE id = $1 AND guild_id = $2")
                .bind(&event_id)
                .bind(&guild_id)
                .fetch_optional(&pool)
                .await?;
        let Some((id, title)) = existing else {
            return Ok(Err(error(StatusCode::NOT_FOUND, "Event not found.")));
        };
        sqlx::query("DELETE FROM guild_events WHERE id = $1 AND guild_id = $2")
            .bind(&id)
            .bind(&guild_id)
            .execute(&pool)
            .await?;
        Ok::<Result<(String, String), Response>, sqlx::Error>(Ok((id, title)))
    }
    .await;
    match done {
        Ok(Ok((id, title))) => {
            audit_log(
                &pool,
                &guild_id,
                &user_id,
                "event_delete",
                Some(&id),
                Some(&title),
                None,
            )
            .await;
            crate::realtime_bridge::broadcast_guild(
                &state,
                &guild_id,
                json!({"type": "guild:events", "guildId": &guild_id}),
                None,
            )
            .await;
            ok_json(json!({ "ok": true }))
        }
        Ok(Err(response)) => response,
        Err(db_error) => db_fail(db_error, "event delete"),
    }
}

/// PUT `/api/guilds/:guildId/events/:eventId/rsvp`.
pub(crate) async fn set_rsvp(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((guild_id, event_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let now = now_ms();
    if !take_rate_limit(&format!("event-rsvp:{user_id}"), 60, 60_000, now) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let mine = match membership(&pool, &guild_id, &user_id).await {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "rsvp membership"),
    };
    if mine.is_none() {
        return error(StatusCode::NOT_FOUND, "Server not found.");
    }
    let status = js_string_value(body.get("status"));
    if status != "interested" && status != "going" {
        return error(StatusCode::BAD_REQUEST, "Pick interested or going.");
    }
    let done = async {
        let existing: Option<(String, i64)> =
            sqlx::query_as("SELECT id, ends_at FROM guild_events WHERE id = $1 AND guild_id = $2")
                .bind(&event_id)
                .bind(&guild_id)
                .fetch_optional(&pool)
                .await?;
        let Some((id, ends_at)) = existing else {
            return Ok(Err(error(StatusCode::NOT_FOUND, "Event not found.")));
        };
        if ends_at <= now as i64 {
            return Ok(Err(error(StatusCode::BAD_REQUEST, "That event has ended.")));
        }
        if single_event(&pool, &guild_id, &user_id, &id, now as i64)
            .await?
            .is_none()
        {
            return Ok(Err(error(StatusCode::NOT_FOUND, "Event not found.")));
        }
        sqlx::query(
            "INSERT INTO guild_event_rsvps (event_id, user_id, status, created_at)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (event_id, user_id) DO UPDATE SET status = EXCLUDED.status",
        )
        .bind(&id)
        .bind(&user_id)
        .bind(&status)
        .bind(now as i64)
        .execute(&pool)
        .await?;
        let event = single_event(&pool, &guild_id, &user_id, &id, now_ms() as i64).await?;
        Ok::<Result<Value, Response>, sqlx::Error>(Ok(json!({ "event": event })))
    }
    .await;
    match done {
        Ok(Ok(value)) => {
            crate::realtime_bridge::broadcast_guild(
                &state,
                &guild_id,
                json!({"type": "guild:events", "guildId": &guild_id}),
                None,
            )
            .await;
            ok_json(value)
        }
        Ok(Err(response)) => response,
        Err(db_error) => db_fail(db_error, "rsvp save"),
    }
}

/// DELETE `/api/guilds/:guildId/events/:eventId/rsvp`.
pub(crate) async fn clear_rsvp(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((guild_id, event_id)): Path<(String, String)>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let mine = match membership(&pool, &guild_id, &user_id).await {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "rsvp membership"),
    };
    if mine.is_none() {
        return error(StatusCode::NOT_FOUND, "Server not found.");
    }
    let done = async {
        let existing: Option<String> =
            sqlx::query_scalar("SELECT id FROM guild_events WHERE id = $1 AND guild_id = $2")
                .bind(&event_id)
                .bind(&guild_id)
                .fetch_optional(&pool)
                .await?;
        let Some(id) = existing else {
            return Ok(Err(error(StatusCode::NOT_FOUND, "Event not found.")));
        };
        if single_event(&pool, &guild_id, &user_id, &id, now_ms() as i64)
            .await?
            .is_none()
        {
            return Ok(Err(error(StatusCode::NOT_FOUND, "Event not found.")));
        }
        sqlx::query("DELETE FROM guild_event_rsvps WHERE event_id = $1 AND user_id = $2")
            .bind(&id)
            .bind(&user_id)
            .execute(&pool)
            .await?;
        let event = single_event(&pool, &guild_id, &user_id, &id, now_ms() as i64).await?;
        Ok::<Result<Value, Response>, sqlx::Error>(Ok(json!({ "event": event })))
    }
    .await;
    match done {
        Ok(Ok(value)) => {
            crate::realtime_bridge::broadcast_guild(
                &state,
                &guild_id,
                json!({"type": "guild:events", "guildId": &guild_id}),
                None,
            )
            .await;
            ok_json(value)
        }
        Ok(Err(response)) => response,
        Err(db_error) => db_fail(db_error, "rsvp delete"),
    }
}

#[derive(Debug, Clone)]
struct Rule {
    id: String,
    title: String,
    description: String,
}

#[derive(Debug, Clone)]
struct Question {
    id: String,
    prompt: String,
    options: Vec<String>,
}

/// Node `notifyScreening`: tells every plain member whether they must accept
/// rules or wait for review after onboarding changes.
async fn notify_screening(state: &AppState, pool: &PgPool, guild_id: &str) {
    let rows: Vec<(String, bool, bool)> = match sqlx::query_as(
        "SELECT m.user_id, m.pending_review,
                (m.pending_review OR (g.screening_enabled AND NOT EXISTS (
                  SELECT 1 FROM guild_rule_acceptances a
                   WHERE a.guild_id = g.id AND a.user_id = m.user_id
                ))) AS required
           FROM guild_members m
           JOIN guilds g ON g.id = m.guild_id
          WHERE m.guild_id = $1 AND m.role = 'member'",
    )
    .bind(guild_id)
    .fetch_all(pool)
    .await
    {
        Ok(rows) => rows,
        Err(error) => {
            tracing::warn!(%error, "onboarding screening broadcast lookup failed");
            return;
        }
    };
    let mut free: Vec<String> = Vec::new();
    for (user_id, pending, required) in rows {
        if required {
            crate::realtime_bridge::send_to_user(
                state,
                &user_id,
                &json!({
                    "type": "guild:screening",
                    "guildId": guild_id,
                    "screeningRequired": true,
                    "reviewPending": pending,
                }),
            );
        } else {
            free.push(user_id);
        }
    }
    if !free.is_empty() {
        crate::realtime_bridge::send_to_users(
            state,
            &free,
            &json!({
                "type": "guild:screening",
                "guildId": guild_id,
                "screeningRequired": false,
                "reviewPending": false,
            }),
        );
    }
}

async fn guild_name(pool: &PgPool, guild_id: &str) -> String {
    sqlx::query_scalar("SELECT name FROM guilds WHERE id = $1")
        .bind(guild_id)
        .fetch_optional(pool)
        .await
        .ok()
        .flatten()
        .unwrap_or_else(|| "the server".to_string())
}

fn parse_options_value(value: &Value) -> Vec<String> {
    let parsed: Value = match value {
        Value::Array(_) => value.clone(),
        Value::String(text) => serde_json::from_str::<Value>(text).unwrap_or(Value::Null),
        _ => return Vec::new(),
    };
    match parsed {
        Value::Array(items) => items.iter().map(js_string_exact).collect(),
        _ => Vec::new(),
    }
}

async fn load_rules(pool: &PgPool, guild_id: &str) -> Result<Vec<Rule>, sqlx::Error> {
    let rows: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT id, title, description FROM guild_rules WHERE guild_id = $1 ORDER BY position, created_at",
    )
    .bind(guild_id)
    .fetch_all(pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(id, title, description)| Rule {
            id,
            title,
            description,
        })
        .collect())
}

async fn load_questions(pool: &PgPool, guild_id: &str) -> Result<Vec<Question>, sqlx::Error> {
    let rows: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT id, prompt, options::text FROM guild_onboarding_questions WHERE guild_id = $1 ORDER BY position, created_at",
    )
    .bind(guild_id)
    .fetch_all(pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(id, prompt, options_text)| {
            let parsed: Value = serde_json::from_str::<Value>(&options_text).unwrap_or(Value::Null);
            Question {
                id,
                prompt,
                options: parse_options_value(&parsed),
            }
        })
        .collect())
}

fn rules_json(rules: &[Rule]) -> Value {
    Value::Array(
        rules
            .iter()
            .map(|rule| {
                json!({
                    "id": rule.id,
                    "title": rule.title,
                    "description": rule.description,
                })
            })
            .collect(),
    )
}

fn questions_json(questions: &[Question]) -> Value {
    Value::Array(
        questions
            .iter()
            .map(|question| {
                json!({
                    "id": question.id,
                    "prompt": question.prompt,
                    "options": question.options,
                })
            })
            .collect(),
    )
}

async fn load_review_queue(pool: &PgPool, guild_id: &str) -> Result<Vec<Value>, sqlx::Error> {
    let requests = sqlx::query(
        "SELECT m.user_id, u.username, u.display_name, u.avatar_color, u.avatar_media_id,
                COALESCE(r.created_at, m.joined_at) AS created_at
           FROM guild_members m
           JOIN users u ON u.id = m.user_id
           LEFT JOIN guild_review_requests r
             ON r.guild_id = m.guild_id AND r.user_id = m.user_id AND r.status = 'pending'
          WHERE m.guild_id = $1 AND m.role = 'member' AND m.pending_review = TRUE
          ORDER BY COALESCE(r.created_at, m.joined_at) ASC, u.username ASC",
    )
    .bind(guild_id)
    .fetch_all(pool)
    .await?;
    if requests.is_empty() {
        return Ok(Vec::new());
    }
    let answers = sqlx::query(
        "SELECT a.user_id, q.prompt, q.options::text, a.option_index
           FROM guild_onboarding_answers a
           JOIN guild_onboarding_questions q ON q.id = a.question_id
          WHERE a.guild_id = $1
          ORDER BY q.position, q.created_at",
    )
    .bind(guild_id)
    .fetch_all(pool)
    .await?;
    let mut by_user: HashMap<String, Vec<Value>> = HashMap::new();
    for row in &answers {
        let user_id: String = row.try_get("user_id")?;
        let prompt: String = row.try_get("prompt")?;
        let options_text: String = row.try_get("options")?;
        let option_index: i32 = row.try_get("option_index")?;
        let parsed: Value = serde_json::from_str::<Value>(&options_text).unwrap_or(Value::Null);
        let options = parse_options_value(&parsed);
        let answer = if option_index >= 0 {
            options
                .get(option_index as usize)
                .cloned()
                .unwrap_or_default()
        } else {
            String::new()
        };
        by_user
            .entry(user_id)
            .or_default()
            .push(json!({ "prompt": prompt, "answer": answer }));
    }
    let mut out = Vec::with_capacity(requests.len());
    for row in &requests {
        let user_id: String = row.try_get("user_id")?;
        let username: String = row.try_get("username")?;
        let display_name: String = row.try_get("display_name")?;
        let avatar_color: String = row.try_get("avatar_color")?;
        let avatar_media_id: Option<String> = row.try_get("avatar_media_id")?;
        let created_at: i64 = row.try_get("created_at")?;
        let list = by_user.remove(&user_id).unwrap_or_default();
        out.push(json!({
            "userId": user_id,
            "username": username,
            "displayName": display_name,
            "avatarColor": avatar_color,
            "avatarUrl": media_url(avatar_media_id),
            "createdAt": if created_at != 0 { created_at } else { 0 },
            "answers": list,
        }));
    }
    Ok(out)
}

/// GET `/api/guilds/:guildId/onboarding`.
pub(crate) async fn get_onboarding(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let done = async {
        let guild: Option<(bool, bool)> = sqlx::query_as(
            "SELECT screening_enabled, screening_review FROM guilds WHERE id = $1",
        )
        .bind(&guild_id)
        .fetch_optional(&pool)
        .await?;
        let Some((screening_enabled, screening_review)) = guild else {
            return Ok(Err(error(StatusCode::NOT_FOUND, "Server not found.")));
        };
        let Some((_, pending_review)) = membership(&pool, &guild_id, &user_id).await? else {
            return Ok(Err(error(StatusCode::NOT_FOUND, "Server not found.")));
        };
        let rules = load_rules(&pool, &guild_id).await?;
        let questions = load_questions(&pool, &guild_id).await?;
        let accepted: Option<i64> = sqlx::query_scalar(
            "SELECT accepted_at FROM guild_rule_acceptances WHERE guild_id = $1 AND user_id = $2",
        )
        .bind(&guild_id)
        .bind(&user_id)
        .fetch_optional(&pool)
        .await?;
        let answer_rows: Vec<(String, i32)> = sqlx::query_as(
            "SELECT question_id, option_index FROM guild_onboarding_answers WHERE guild_id = $1 AND user_id = $2",
        )
        .bind(&guild_id)
        .bind(&user_id)
        .fetch_all(&pool)
        .await?;
        let mut answers = Map::new();
        for (question_id, option_index) in answer_rows {
            answers.insert(question_id, json!(option_index));
        }
        Ok::<Result<Value, Response>, sqlx::Error>(Ok(json!({
            "screeningEnabled": screening_enabled,
            "reviewEnabled": screening_review,
            "rules": rules_json(&rules),
            "questions": questions_json(&questions),
            "accepted": accepted.is_some(),
            "pending": pending_review,
            "answers": Value::Object(answers),
        })))
    }
    .await;
    match done {
        Ok(Ok(value)) => ok_json(value),
        Ok(Err(response)) => response,
        Err(db_error) => db_fail(db_error, "onboarding lookup"),
    }
}

/// PUT `/api/guilds/:guildId/onboarding/rules`.
pub(crate) async fn set_onboarding_rules(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Err(response) = manager(&pool, &guild_id, &user_id).await {
        return response;
    }
    let input = match body.get("rules") {
        Some(Value::Array(items)) if items.len() <= MAX_RULES => items.clone(),
        _ => {
            return error(StatusCode::BAD_REQUEST, "A server can list up to 20 rules.");
        }
    };
    let mut rules: Vec<Rule> = Vec::with_capacity(input.len());
    for (index, item) in input.iter().enumerate() {
        let title = clean_text(&js_string_value(item.get("title")), MAX_RULE_TITLE);
        if title.is_empty() {
            return error(
                StatusCode::BAD_REQUEST,
                &format!("Rule {} needs a short title.", index + 1),
            );
        }
        rules.push(Rule {
            id: Uuid::new_v4().to_string(),
            title,
            description: clean_text(&js_string_value(item.get("description")), MAX_RULE_BODY),
        });
    }
    if rules.is_empty() {
        let screening: Result<Option<bool>, sqlx::Error> =
            sqlx::query_scalar("SELECT screening_enabled FROM guilds WHERE id = $1")
                .bind(&guild_id)
                .fetch_optional(&pool)
                .await;
        match screening {
            Ok(Some(true)) => {
                return error(
                    StatusCode::BAD_REQUEST,
                    "Add at least one rule, or turn off membership screening first.",
                );
            }
            Ok(_) => {}
            Err(db_error) => return db_fail(db_error, "onboarding rules guild lookup"),
        }
    }
    let stamp = now_ms() as i64;
    let tx_result: Result<(), sqlx::Error> = async {
        let mut tx = pool.begin().await?;
        sqlx::query("SELECT id FROM guilds WHERE id = $1 FOR UPDATE")
            .bind(&guild_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM guild_rules WHERE guild_id = $1")
            .bind(&guild_id)
            .execute(&mut *tx)
            .await?;
        for (index, rule) in rules.iter().enumerate() {
            sqlx::query(
                "INSERT INTO guild_rules (id, guild_id, title, description, position, created_at)
                 VALUES ($1, $2, $3, $4, $5, $6)",
            )
            .bind(&rule.id)
            .bind(&guild_id)
            .bind(&rule.title)
            .bind(&rule.description)
            .bind(index as i32)
            .bind(stamp)
            .execute(&mut *tx)
            .await?;
        }
        sqlx::query("DELETE FROM guild_rule_acceptances WHERE guild_id = $1")
            .bind(&guild_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "UPDATE guild_members SET pending_review = FALSE
              WHERE guild_id = $1 AND role = 'member' AND pending_review = TRUE",
        )
        .bind(&guild_id)
        .execute(&mut *tx)
        .await?;
        sqlx::query("DELETE FROM guild_review_requests WHERE guild_id = $1 AND status = 'pending'")
            .bind(&guild_id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }
    .await;
    if let Err(db_error) = tx_result {
        return db_fail(db_error, "onboarding rules save");
    }
    let count_note = format!("{} rules", rules.len());
    audit_log(
        &pool,
        &guild_id,
        &user_id,
        "onboarding_rules",
        Some(&guild_id),
        Some(&count_note),
        None,
    )
    .await;
    notify_screening(&state, &pool, &guild_id).await;
    ok_json(json!({ "rules": rules_json(&rules) }))
}

/// PUT `/api/guilds/:guildId/onboarding/questions`.
pub(crate) async fn set_onboarding_questions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Err(response) = manager(&pool, &guild_id, &user_id).await {
        return response;
    }
    let input = match body.get("questions") {
        Some(Value::Array(items)) if items.len() <= MAX_QUESTIONS => items.clone(),
        _ => {
            return error(
                StatusCode::BAD_REQUEST,
                "A server can ask up to 5 questions.",
            );
        }
    };
    let mut questions: Vec<Question> = Vec::with_capacity(input.len());
    for (index, item) in input.iter().enumerate() {
        let prompt = clean_text(&js_string_value(item.get("prompt")), MAX_PROMPT);
        if prompt.is_empty() {
            return error(
                StatusCode::BAD_REQUEST,
                &format!("Question {} needs a prompt.", index + 1),
            );
        }
        let raw_options: Vec<Value> = match item.get("options") {
            Some(Value::Array(items)) => items.clone(),
            _ => Vec::new(),
        };
        let options: Vec<String> = raw_options
            .iter()
            .map(|option| clean_text(&js_string_value(Some(option)), MAX_OPTION))
            .filter(|option| !option.is_empty())
            .collect();
        if options.len() < 2 || options.len() > MAX_OPTIONS {
            return error(
                StatusCode::BAD_REQUEST,
                &format!("Question {} needs 2 to {MAX_OPTIONS} answers.", index + 1),
            );
        }
        let mut seen: HashSet<String> = HashSet::new();
        if options
            .iter()
            .any(|option| !seen.insert(option.to_lowercase()))
        {
            return error(
                StatusCode::BAD_REQUEST,
                &format!("Question {} has the same answer twice.", index + 1),
            );
        }
        questions.push(Question {
            id: Uuid::new_v4().to_string(),
            prompt,
            options,
        });
    }
    let stamp = now_ms() as i64;
    let tx_result: Result<(), sqlx::Error> = async {
        let mut tx = pool.begin().await?;
        sqlx::query("SELECT id FROM guilds WHERE id = $1 FOR UPDATE")
            .bind(&guild_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM guild_onboarding_answers WHERE guild_id = $1")
            .bind(&guild_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM guild_onboarding_questions WHERE guild_id = $1")
            .bind(&guild_id)
            .execute(&mut *tx)
            .await?;
        for (index, question) in questions.iter().enumerate() {
            let options_text =
                serde_json::to_string(&question.options).unwrap_or_else(|_| "[]".to_string());
            sqlx::query(
                "INSERT INTO guild_onboarding_questions (id, guild_id, prompt, options, position, created_at)
                 VALUES ($1, $2, $3, $4::jsonb, $5, $6)",
            )
            .bind(&question.id)
            .bind(&guild_id)
            .bind(&question.prompt)
            .bind(&options_text)
            .bind(index as i32)
            .bind(stamp)
            .execute(&mut *tx)
            .await?;
        }
        sqlx::query("DELETE FROM guild_rule_acceptances WHERE guild_id = $1")
            .bind(&guild_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "UPDATE guild_members SET pending_review = FALSE
              WHERE guild_id = $1 AND role = 'member' AND pending_review = TRUE",
        )
        .bind(&guild_id)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "DELETE FROM guild_review_requests WHERE guild_id = $1 AND status = 'pending'",
        )
        .bind(&guild_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }
    .await;
    if let Err(db_error) = tx_result {
        return db_fail(db_error, "onboarding questions save");
    }
    let count_note = format!("{} questions", questions.len());
    audit_log(
        &pool,
        &guild_id,
        &user_id,
        "onboarding_questions",
        Some(&guild_id),
        Some(&count_note),
        None,
    )
    .await;
    notify_screening(&state, &pool, &guild_id).await;
    ok_json(json!({ "questions": questions_json(&questions) }))
}

/// PATCH `/api/guilds/:guildId/onboarding`.
pub(crate) async fn set_onboarding(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Err(response) = manager(&pool, &guild_id, &user_id).await {
        return response;
    }
    let raw_screening = body.get("screeningEnabled").and_then(Value::as_bool);
    let raw_review = body.get("reviewEnabled").and_then(Value::as_bool);
    if raw_screening.is_none() && raw_review.is_none() {
        return error(
            StatusCode::BAD_REQUEST,
            "Say whether screening is on or off.",
        );
    }
    let current: Result<Option<(bool, bool)>, sqlx::Error> =
        sqlx::query_as("SELECT screening_enabled, screening_review FROM guilds WHERE id = $1")
            .bind(&guild_id)
            .fetch_optional(&pool)
            .await;
    let current = match current {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "onboarding settings lookup"),
    };
    let Some((current_screening, current_review)) = current else {
        return error(StatusCode::NOT_FOUND, "Server not found.");
    };
    let screening = raw_screening.unwrap_or(current_screening);
    let mut review = raw_review.unwrap_or(current_review);
    if raw_screening == Some(false) && raw_review.is_none() {
        review = false;
    }
    if review && !screening {
        return error(
            StatusCode::BAD_REQUEST,
            "Turn on membership screening before you turn on review.",
        );
    }
    if screening {
        let count: Result<Option<i32>, sqlx::Error> =
            sqlx::query_scalar("SELECT count(*)::int FROM guild_rules WHERE guild_id = $1")
                .bind(&guild_id)
                .fetch_optional(&pool)
                .await;
        match count {
            Ok(Some(0)) | Ok(None) => {
                return error(
                    StatusCode::BAD_REQUEST,
                    "Add at least one rule before you turn on membership screening.",
                );
            }
            Ok(Some(_)) => {}
            Err(db_error) => return db_fail(db_error, "onboarding rules count"),
        }
    }
    let stamp = now_ms() as i64;
    let releasing = current_review && !review;
    let tx_result: Result<(), sqlx::Error> = async {
        let mut tx = pool.begin().await?;
        sqlx::query("SELECT id FROM guilds WHERE id = $1 FOR UPDATE")
            .bind(&guild_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "UPDATE guilds SET screening_enabled = $1, screening_review = $2 WHERE id = $3",
        )
        .bind(screening)
        .bind(review)
        .bind(&guild_id)
        .execute(&mut *tx)
        .await?;
        if releasing {
            sqlx::query(
                "INSERT INTO guild_rule_acceptances (guild_id, user_id, accepted_at)
                 SELECT guild_id, user_id, $2 FROM guild_members
                  WHERE guild_id = $1 AND pending_review = TRUE
                 ON CONFLICT (guild_id, user_id) DO NOTHING",
            )
            .bind(&guild_id)
            .bind(stamp)
            .execute(&mut *tx)
            .await?;
            sqlx::query(
                "UPDATE guild_review_requests
                    SET status = 'approved', decided_at = $2, decided_by = $3
                  WHERE guild_id = $1 AND status = 'pending'",
            )
            .bind(&guild_id)
            .bind(stamp)
            .bind(&user_id)
            .execute(&mut *tx)
            .await?;
            sqlx::query(
                "UPDATE guild_members SET pending_review = FALSE
                  WHERE guild_id = $1 AND pending_review = TRUE",
            )
            .bind(&guild_id)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(())
    }
    .await;
    if let Err(db_error) = tx_result {
        return db_fail(db_error, "onboarding settings save");
    }
    let note = format!(
        "{}{}",
        if screening {
            "Membership screening on"
        } else {
            "Membership screening off"
        },
        if review {
            ", review on"
        } else if releasing {
            ", review off and waiting members accepted"
        } else {
            ""
        }
    );
    audit_log(
        &pool,
        &guild_id,
        &user_id,
        "onboarding_settings",
        Some(&guild_id),
        None,
        Some(&note),
    )
    .await;
    notify_screening(&state, &pool, &guild_id).await;
    if releasing {
        crate::realtime_bridge::broadcast_guild(
            &state,
            &guild_id,
            json!({"type": "guild:review", "guildId": &guild_id}),
            None,
        )
        .await;
    }
    ok_json(json!({ "screeningEnabled": screening, "reviewEnabled": review }))
}

/// GET `/api/guilds/:guildId/onboarding/review`.
pub(crate) async fn onboarding_review(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Err(response) = manager(&pool, &guild_id, &user_id).await {
        return response;
    }
    let done = async {
        let requests = load_review_queue(&pool, &guild_id).await?;
        Ok::<Value, sqlx::Error>(json!({ "requests": requests }))
    }
    .await;
    json_response(done, "onboarding review queue")
}

/// POST `/api/guilds/:guildId/onboarding/review/:userId/approve`.
pub(crate) async fn approve_review(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((guild_id, target_id)): Path<(String, String)>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Err(response) = manager(&pool, &guild_id, &user_id).await {
        return response;
    }
    let stamp = now_ms() as i64;
    let tx_result: Result<Option<String>, sqlx::Error> = async {
        let mut tx = pool.begin().await?;
        sqlx::query("SELECT id FROM guilds WHERE id = $1 FOR UPDATE")
            .bind(&guild_id)
            .execute(&mut *tx)
            .await?;
        let found = sqlx::query(
            "SELECT m.role, m.pending_review, u.username, u.display_name
               FROM guild_members m JOIN users u ON u.id = m.user_id
              WHERE m.guild_id = $1 AND m.user_id = $2
              FOR UPDATE OF m",
        )
        .bind(&guild_id)
        .bind(&target_id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(row) = found else {
            return Ok(None);
        };
        let role: String = row.try_get("role")?;
        let pending: bool = row.try_get("pending_review")?;
        if role != "member" || !pending {
            return Ok(None);
        }
        let username: String = row.try_get("username")?;
        sqlx::query(
            "UPDATE guild_members SET pending_review = FALSE WHERE guild_id = $1 AND user_id = $2",
        )
        .bind(&guild_id)
        .bind(&target_id)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT INTO guild_rule_acceptances (guild_id, user_id, accepted_at)
             VALUES ($1, $2, $3)
             ON CONFLICT (guild_id, user_id) DO UPDATE SET accepted_at = EXCLUDED.accepted_at",
        )
        .bind(&guild_id)
        .bind(&target_id)
        .bind(stamp)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT INTO guild_review_requests
               (id, guild_id, user_id, status, created_at, decided_at, decided_by)
             VALUES ($1, $2, $3, 'approved', $4, $4, $5)
             ON CONFLICT (guild_id, user_id) DO UPDATE
                SET status = 'approved', decided_at = EXCLUDED.decided_at, decided_by = EXCLUDED.decided_by",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&guild_id)
        .bind(&target_id)
        .bind(stamp)
        .bind(&user_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(Some(username))
    }
    .await;
    let username = match tx_result {
        Ok(Some(username)) => username,
        Ok(None) => {
            return error(
                StatusCode::NOT_FOUND,
                "No join request from that person is waiting.",
            );
        }
        Err(db_error) => return db_fail(db_error, "onboarding approve"),
    };
    audit_log(
        &pool,
        &guild_id,
        &user_id,
        "onboarding_approve",
        Some(&target_id),
        Some(&username),
        None,
    )
    .await;
    notify_screening(&state, &pool, &guild_id).await;
    let name = guild_name(&pool, &guild_id).await;
    crate::realtime_bridge::send_to_user(
        &state,
        &target_id,
        &json!({
            "type": "guild:review-result",
            "guildId": &guild_id,
            "guildName": name,
            "approved": true,
        }),
    );
    crate::realtime_bridge::broadcast_guild(
        &state,
        &guild_id,
        json!({"type": "guild:review", "guildId": &guild_id}),
        None,
    )
    .await;
    ok_json(json!({ "ok": true, "approved": true, "userId": target_id }))
}

/// POST `/api/guilds/:guildId/onboarding/review/:userId/deny`.
pub(crate) async fn deny_review(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((guild_id, target_id)): Path<(String, String)>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Err(response) = manager(&pool, &guild_id, &user_id).await {
        return response;
    }
    let stamp = now_ms() as i64;
    let captured = crate::realtime_bridge::capture_guild_voice(&state, &pool, &guild_id).await;
    let tx_result: Result<Option<String>, sqlx::Error> = async {
        let mut tx = pool.begin().await?;
        sqlx::query("SELECT id FROM guilds WHERE id = $1 FOR UPDATE")
            .bind(&guild_id)
            .execute(&mut *tx)
            .await?;
        let found = sqlx::query(
            "SELECT m.role, m.pending_review, u.username, u.display_name
               FROM guild_members m JOIN users u ON u.id = m.user_id
              WHERE m.guild_id = $1 AND m.user_id = $2
              FOR UPDATE OF m",
        )
        .bind(&guild_id)
        .bind(&target_id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(row) = found else {
            return Ok(None);
        };
        let role: String = row.try_get("role")?;
        let pending: bool = row.try_get("pending_review")?;
        if role != "member" || !pending {
            return Ok(None);
        }
        let username: String = row.try_get("username")?;
        sqlx::query("DELETE FROM guild_members WHERE guild_id = $1 AND user_id = $2")
            .bind(&guild_id)
            .bind(&target_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM guild_rule_acceptances WHERE guild_id = $1 AND user_id = $2")
            .bind(&guild_id)
            .bind(&target_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "DELETE FROM guild_onboarding_answers WHERE guild_id = $1 AND user_id = $2",
        )
        .bind(&guild_id)
        .bind(&target_id)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT INTO guild_review_requests
               (id, guild_id, user_id, status, created_at, decided_at, decided_by)
             VALUES ($1, $2, $3, 'denied', $4, $4, $5)
             ON CONFLICT (guild_id, user_id) DO UPDATE
                SET status = 'denied', decided_at = EXCLUDED.decided_at, decided_by = EXCLUDED.decided_by",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&guild_id)
        .bind(&target_id)
        .bind(stamp)
        .bind(&user_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(Some(username))
    }
    .await;
    let username = match tx_result {
        Ok(Some(username)) => username,
        Ok(None) => {
            return error(
                StatusCode::NOT_FOUND,
                "No join request from that person is waiting.",
            );
        }
        Err(db_error) => return db_fail(db_error, "onboarding deny"),
    };
    audit_log(
        &pool,
        &guild_id,
        &user_id,
        "onboarding_deny",
        Some(&target_id),
        Some(&username),
        None,
    )
    .await;
    let _ = sqlx::query("DELETE FROM guild_member_roles WHERE guild_id = $1 AND user_id = $2")
        .bind(&guild_id)
        .bind(&target_id)
        .execute(&pool)
        .await;
    crate::realtime_bridge::leave_user_captured(&state, &captured, &target_id);
    crate::bus_bridge::evict_voice_peers(&guild_id, Some(&target_id), None, None);
    crate::realtime_bridge::send_to_user(
        &state,
        &target_id,
        &json!({ "type": "guild:removed", "guildId": &guild_id }),
    );
    crate::realtime_bridge::broadcast_guild(
        &state,
        &guild_id,
        json!({ "type": "guild:members", "guildId": &guild_id }),
        None,
    )
    .await;
    let name = guild_name(&pool, &guild_id).await;
    crate::realtime_bridge::send_to_user(
        &state,
        &target_id,
        &json!({
            "type": "guild:review-result",
            "guildId": &guild_id,
            "guildName": name,
            "approved": false,
        }),
    );
    crate::realtime_bridge::broadcast_guild(
        &state,
        &guild_id,
        json!({"type": "guild:review", "guildId": &guild_id}),
        None,
    )
    .await;
    ok_json(json!({ "ok": true, "denied": true, "userId": target_id }))
}

/// POST `/api/guilds/:guildId/onboarding/accept`.
pub(crate) async fn accept_onboarding(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let now = now_ms();
    if !take_rate_limit(&format!("onboarding:{user_id}"), 10, 60_000, now) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many tries. Wait a moment.",
        );
    }
    let done = async {
        let guild: Option<(bool, bool)> = sqlx::query_as(
            "SELECT screening_enabled, screening_review FROM guilds WHERE id = $1",
        )
        .bind(&guild_id)
        .fetch_optional(&pool)
        .await?;
        let mine = match &guild {
            Some(_) => membership(&pool, &guild_id, &user_id).await?,
            None => None,
        };
        let (Some((screening_enabled, _screening_review)), Some((mine_role, _))) = (guild, mine)
        else {
            return Ok(Err(error(StatusCode::NOT_FOUND, "Server not found.")));
        };
        if !screening_enabled {
            return Ok(Ok(json!({ "ok": true, "accepted": true })));
        }
        let rules = load_rules(&pool, &guild_id).await?;
        let questions = load_questions(&pool, &guild_id).await?;
        if rules.is_empty() {
            return Ok(Err(error(
                StatusCode::BAD_REQUEST,
                "This server has no rules to accept yet.",
            )));
        }
        let raw_answers: Vec<Value> = match body.get("answers") {
            Some(Value::Array(items)) => items.clone(),
            _ => Vec::new(),
        };
        let mut by_question: HashMap<String, f64> = HashMap::new();
        for answer in &raw_answers {
            let question_id = js_string_value(answer.get("questionId"));
            if question_id.is_empty() {
                continue;
            }
            let choice = answer
                .get("optionIndex")
                .and_then(js_number)
                .unwrap_or(f64::NAN);
            by_question.insert(question_id, choice);
        }
        let mut answers: Vec<(String, usize)> = Vec::with_capacity(questions.len());
        for question in &questions {
            let Some(choice) = by_question.get(&question.id).copied() else {
                return Ok(Err(error(
                    StatusCode::BAD_REQUEST,
                    "Answer every question to continue.",
                )));
            };
            if !choice.is_finite()
                || choice.fract() != 0.0
                || choice < 0.0
                || choice >= question.options.len() as f64
            {
                return Ok(Err(error(
                    StatusCode::BAD_REQUEST,
                    "Pick one of the listed answers.",
                )));
            }
            answers.push((question.id.clone(), choice as usize));
        }
        let stamp = now_ms() as i64;
        let tx_result: Result<Option<bool>, sqlx::Error> = async {
            let mut tx = pool.begin().await?;
            sqlx::query("SELECT id FROM guilds WHERE id = $1 FOR UPDATE")
                .bind(&guild_id)
                .execute(&mut *tx)
                .await?;
            let current_rules: Vec<String> = sqlx::query_scalar(
                "SELECT id FROM guild_rules WHERE guild_id = $1 ORDER BY position, created_at",
            )
            .bind(&guild_id)
            .fetch_all(&mut *tx)
            .await?;
            let expected_rules: Vec<String> =
                rules.iter().map(|rule| rule.id.clone()).collect();
            if current_rules != expected_rules {
                return Ok(None);
            }
            let current_questions: Vec<String> = sqlx::query_scalar(
                "SELECT id FROM guild_onboarding_questions WHERE guild_id = $1 ORDER BY position, created_at",
            )
            .bind(&guild_id)
            .fetch_all(&mut *tx)
            .await?;
            let expected_questions: Vec<String> =
                questions.iter().map(|question| question.id.clone()).collect();
            if current_questions != expected_questions {
                return Ok(None);
            }
            let flags: Option<(bool, bool)> = sqlx::query_as(
                "SELECT screening_enabled, screening_review FROM guilds WHERE id = $1",
            )
            .bind(&guild_id)
            .fetch_optional(&mut *tx)
            .await?;
            let review_enabled = flags.map(|entry| entry.1).unwrap_or(false);
            let pending = review_enabled && mine_role == "member";
            if pending {
                sqlx::query(
                    "DELETE FROM guild_rule_acceptances WHERE guild_id = $1 AND user_id = $2",
                )
                .bind(&guild_id)
                .bind(&user_id)
                .execute(&mut *tx)
                .await?;
                sqlx::query(
                    "UPDATE guild_members SET pending_review = TRUE WHERE guild_id = $1 AND user_id = $2",
                )
                .bind(&guild_id)
                .bind(&user_id)
                .execute(&mut *tx)
                .await?;
                sqlx::query(
                    "INSERT INTO guild_review_requests
                       (id, guild_id, user_id, status, created_at, decided_at, decided_by)
                     VALUES ($1, $2, $3, 'pending', $4, NULL, NULL)
                     ON CONFLICT (guild_id, user_id) DO UPDATE
                        SET status = 'pending', created_at = EXCLUDED.created_at,
                            decided_at = NULL, decided_by = NULL",
                )
                .bind(Uuid::new_v4().to_string())
                .bind(&guild_id)
                .bind(&user_id)
                .bind(stamp)
                .execute(&mut *tx)
                .await?;
            } else {
                sqlx::query(
                    "UPDATE guild_members SET pending_review = FALSE WHERE guild_id = $1 AND user_id = $2",
                )
                .bind(&guild_id)
                .bind(&user_id)
                .execute(&mut *tx)
                .await?;
                sqlx::query(
                    "INSERT INTO guild_rule_acceptances (guild_id, user_id, accepted_at)
                     VALUES ($1, $2, $3)
                     ON CONFLICT (guild_id, user_id) DO UPDATE SET accepted_at = EXCLUDED.accepted_at",
                )
                .bind(&guild_id)
                .bind(&user_id)
                .bind(stamp)
                .execute(&mut *tx)
                .await?;
            }
            sqlx::query(
                "DELETE FROM guild_onboarding_answers WHERE guild_id = $1 AND user_id = $2",
            )
            .bind(&guild_id)
            .bind(&user_id)
            .execute(&mut *tx)
            .await?;
            for (question_id, option_index) in &answers {
                sqlx::query(
                    "INSERT INTO guild_onboarding_answers
                       (guild_id, user_id, question_id, option_index, answered_at)
                     VALUES ($1, $2, $3, $4, $5)",
                )
                .bind(&guild_id)
                .bind(&user_id)
                .bind(question_id)
                .bind(*option_index as i32)
                .bind(stamp)
                .execute(&mut *tx)
                .await?;
            }
            tx.commit().await?;
            Ok(Some(pending))
        }
        .await;
        match tx_result {
            Ok(Some(pending)) => Ok(Ok(json!({
                "ok": true,
                "accepted": !pending,
                "pending": pending,
            }))),
            Ok(None) => Ok(Err(error(
                StatusCode::CONFLICT,
                "The server rules changed. Read them again.",
            ))),
            Err(db_error) => Err(db_error),
        }
    }
    .await;
    match done {
        Ok(Ok(value)) => {
            let pending = value
                .get("pending")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            notify_screening(&state, &pool, &guild_id).await;
            if pending {
                crate::realtime_bridge::broadcast_guild(
                    &state,
                    &guild_id,
                    json!({"type": "guild:review", "guildId": &guild_id}),
                    None,
                )
                .await;
            }
            ok_json(value)
        }
        Ok(Err(response)) => response,
        Err(db_error) => db_fail(db_error, "onboarding accept"),
    }
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/directory", get(directory))
        .route("/api/directory/{guild_id}/join", post(directory_join))
        .route("/api/guilds/{guild_id}/directory", patch(update_directory))
        .route("/api/guilds/{guild_id}/settings", get(settings))
        .route(
            "/api/guilds/{guild_id}/invites/{code}",
            delete(delete_invite),
        )
        .route("/api/guilds/{guild_id}/template", post(create_template))
        .route("/api/templates", get(list_templates))
        .route("/api/templates/{template_id}/apply", post(apply_template))
        .route(
            "/api/guilds/{guild_id}/welcome",
            get(get_welcome).put(set_welcome),
        )
        .route(
            "/api/guilds/{guild_id}/events",
            get(list_events).post(create_event),
        )
        .route(
            "/api/guilds/{guild_id}/events/{event_id}",
            patch(update_event).delete(delete_event),
        )
        .route(
            "/api/guilds/{guild_id}/events/{event_id}/rsvp",
            put(set_rsvp).delete(clear_rsvp),
        )
        .route(
            "/api/guilds/{guild_id}/onboarding",
            get(get_onboarding).patch(set_onboarding),
        )
        .route(
            "/api/guilds/{guild_id}/onboarding/rules",
            put(set_onboarding_rules),
        )
        .route(
            "/api/guilds/{guild_id}/onboarding/questions",
            put(set_onboarding_questions),
        )
        .route(
            "/api/guilds/{guild_id}/onboarding/review",
            get(onboarding_review),
        )
        .route(
            "/api/guilds/{guild_id}/onboarding/review/{user_id}/approve",
            post(approve_review),
        )
        .route(
            "/api/guilds/{guild_id}/onboarding/review/{user_id}/deny",
            post(deny_review),
        )
        .route(
            "/api/guilds/{guild_id}/onboarding/accept",
            post(accept_onboarding),
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_event() -> EventRow {
        EventRow {
            id: "e1".to_string(),
            guild_id: "g1".to_string(),
            channel_id: None,
            created_by: None,
            title: "Game night".to_string(),
            description: "".to_string(),
            location: "Lounge".to_string(),
            starts_at: 1_000,
            ends_at: 2_000,
            created_at: 100,
            updated_at: 100,
            channel_name: None,
            creator_name: None,
        }
    }

    #[test]
    fn directory_tags_keep_known_tags_in_list_order_and_cap_three() {
        assert_eq!(
            clean_directory_tags(Some(&json!([
                "voice", "tech", "unknown", "Gaming", "music"
            ]))),
            vec!["gaming", "music", "tech", "voice"]
                .into_iter()
                .take(3)
                .map(str::to_string)
                .collect::<Vec<_>>()
        );
        assert!(clean_directory_tags(Some(&json!("gaming"))).is_empty());
        assert!(clean_directory_tags(None).is_empty());
    }

    #[test]
    fn welcome_block_cleans_crlf_controls_and_length() {
        assert_eq!(
            welcome_clean_block(Some(&json!("  Hi\r\nthere\u{0} friend \u{7f} ")), 300),
            "Hi\nthere  friend"
        );
        assert_eq!(welcome_clean_block(Some(&json!(null)), 300), "");
        assert_eq!(welcome_clean_block(Some(&json!(5)), 300), "5");
        assert_eq!(welcome_clean_line(Some(&json!("  a\t b ")), 120), "a b");
    }

    #[test]
    fn event_input_follows_node_rules() {
        let now = 1_000_000i64;
        let good = parse_event_input(
            &json!({
                "title": "  Game   night ",
                "location": " Lounge ",
                "startsAt": now + 5_000,
                "endsAt": now + 10_000,
            }),
            None,
            now,
        )
        .expect("valid event");
        assert_eq!(good.title, "Game night");
        assert_eq!(good.location, "Lounge");
        assert_eq!(good.starts_at, now + 5_000);
        assert_eq!(good.ends_at, now + 10_000);
        let short = parse_event_input(
            &json!({ "title": "a", "location": "x", "startsAt": now + 1, "endsAt": now + 2 }),
            None,
            now,
        );
        assert_eq!(
            short.unwrap_err(),
            "Give the event a title of 2 to 80 characters."
        );
        let past = parse_event_input(
            &json!({ "title": "Ok", "location": "x", "startsAt": now - 61_000, "endsAt": now + 2 }),
            None,
            now,
        );
        assert_eq!(past.unwrap_err(), "The event must start in the future.");
        let existing = sample_event();
        let edited = parse_event_input(&json!({ "title": "Renamed" }), Some(&existing), now)
            .expect("partial edit");
        assert_eq!(edited.title, "Renamed");
        assert_eq!(edited.location, "Lounge");
        assert_eq!(edited.starts_at, 1_000);
        let view = event_view(&existing, (2, 1, Some("going".to_string())), 1_500);
        assert_eq!(view["status"], "active");
        assert_eq!(view["goingCount"], 1);
        assert_eq!(view["myRsvp"], "going");
        assert_eq!(view["createdAt"], 100);
    }

    #[test]
    fn onboarding_options_parse_arrays_and_json_strings() {
        assert_eq!(
            parse_options_value(&json!(["A", null, 2])),
            vec!["A".to_string(), "null".to_string(), "2".to_string()]
        );
        assert_eq!(
            parse_options_value(&json!("[\"Yes\",\"No\"]")),
            vec!["Yes".to_string(), "No".to_string()]
        );
        assert!(parse_options_value(&json!("not json")).is_empty());
        assert!(parse_options_value(&json!({"a": 1})).is_empty());
    }
}
