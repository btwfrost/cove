//! Server emojis, stickers and sounds, ported from Node `routes/guilds/*`.
//! Realtime guild broadcasts stay in the Node hub.

use crate::access::{permissions_for, signed_user, Access};
use crate::auth::{error, take_rate_limit};
use crate::guild::{audit_log, db_fail, require_admin_2fa, require_guild};
use crate::preferences::is_uuid;
use crate::util::{clean_line, js_string_value, js_trim, js_whitespace};
use crate::{now_ms, AppState};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use sqlx::PgPool;
use uuid::Uuid;

const EMOJI_NAME_MAX: usize = 24;
const MAX_EMOJIS: i64 = 50;
const STICKER_NAME_MAX: usize = 24;
const MAX_STICKERS: i64 = 30;
const MAX_SOUNDS: i64 = 20;
const MAX_DESCRIPTION: usize = 100;

type EmojiRow = (String, String, String, i32, i32, i64);
type StickerRow = (String, String, String, String, i32, i32, i64);
type SoundRow = (String, String, String, i32, i32, i64);

fn valid_short_name(name: &str, max: usize) -> bool {
    let bytes = name.as_bytes();
    (2..=max).contains(&bytes.len())
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'_')
}

fn clean_emoji_name(value: Option<&Value>) -> String {
    js_trim(&js_string_value(value)).to_lowercase()
}

fn clean_sticker_description(value: Option<&Value>) -> String {
    clean_line(&js_string_value(value), MAX_DESCRIPTION)
}

/// Node `cleanSoundName`: trim, lowercase and collapse whitespace.
fn clean_sound_name(value: Option<&Value>) -> String {
    let lowered = js_trim(&js_string_value(value)).to_lowercase();
    let mut out = String::new();
    let mut in_space = false;
    for ch in lowered.chars() {
        if js_whitespace(ch) {
            if !in_space {
                out.push(' ');
                in_space = true;
            }
        } else {
            out.push(ch);
            in_space = false;
        }
    }
    out
}

fn valid_sound_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    if !(2..=31).contains(&bytes.len()) {
        return false;
    }
    if !(bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit()) {
        return false;
    }
    bytes.iter().all(|byte| {
        byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b' ' | b'_' | b'-')
    })
}

async fn membership_only(
    pool: &PgPool,
    guild_id: &str,
    user_id: &str,
) -> Result<bool, sqlx::Error> {
    Ok(permissions_for(pool, guild_id, user_id).await?.is_some())
}

async fn manager(pool: &PgPool, guild_id: &str, user_id: &str) -> Result<Access, Response> {
    let access = require_guild(pool, guild_id, user_id, "manageGuild").await?;
    require_admin_2fa(pool, guild_id, user_id, &access).await?;
    Ok(access)
}

/// True while a message, profile, server or server asset still points at it.
async fn media_still_used(pool: &PgPool, media_id: &str) -> Result<bool, sqlx::Error> {
    let row: Option<i32> = sqlx::query_scalar(
        "SELECT 1 WHERE
           EXISTS (SELECT 1 FROM messages WHERE media_id = $1 OR $1 = ANY(media_ids))
           OR EXISTS (SELECT 1 FROM dm_messages WHERE media_id = $1 OR $1 = ANY(media_ids))
           OR EXISTS (SELECT 1 FROM guild_emojis WHERE media_id = $1)
           OR EXISTS (SELECT 1 FROM guild_stickers WHERE media_id = $1)
           OR EXISTS (SELECT 1 FROM guild_sounds WHERE media_id = $1)
           OR EXISTS (SELECT 1 FROM guilds WHERE icon_media_id = $1 OR banner_media_id = $1)
           OR EXISTS (SELECT 1 FROM users WHERE avatar_media_id = $1 OR banner_media_id = $1
                        OR background_media_id = $1)",
    )
    .bind(media_id)
    .fetch_optional(pool)
    .await?;
    Ok(row.is_some())
}

/// Node `releaseMedia`: removes the upload once nothing points at it. The
/// bucket object goes first; a store failure keeps the row for the prune run.
async fn release_media(pool: &PgPool, media_id: &str) -> bool {
    match media_still_used(pool, media_id).await {
        Ok(true) | Err(_) => return false,
        Ok(false) => {}
    }
    let row: Option<(String, Option<String>)> =
        match sqlx::query_as("SELECT id, url FROM media WHERE id = $1")
            .bind(media_id)
            .fetch_optional(pool)
            .await
        {
            Ok(row) => row,
            Err(_) => return false,
        };
    let Some((id, url)) = row else {
        return false;
    };
    if crate::r2::forget_media_object(url.as_deref())
        .await
        .is_err()
    {
        return false;
    }
    sqlx::query("DELETE FROM media WHERE id = $1")
        .bind(&id)
        .execute(pool)
        .await
        .is_ok()
}

async fn own_media(
    pool: &PgPool,
    media_id: &str,
    owner_id: &str,
    kind: &str,
) -> Result<Option<(String, String)>, sqlx::Error> {
    let row: Option<(String, String, String)> =
        sqlx::query_as("SELECT owner_id, kind, mime FROM media WHERE id = $1")
            .bind(media_id)
            .fetch_optional(pool)
            .await?;
    Ok(row.and_then(|(row_owner, row_kind, mime)| {
        if row_owner == owner_id && row_kind == kind {
            Some((row_kind, mime))
        } else {
            None
        }
    }))
}

async fn broadcast_assets(state: &AppState, guild_id: &str, event: &str) {
    crate::realtime_bridge::broadcast_guild(
        state,
        guild_id,
        json!({"type": event, "guildId": guild_id}),
        None,
    )
    .await;
}

/* ------------------------------------------------------------------ emojis */

/// GET `/api/guilds/:guildId/emojis`.
pub(crate) async fn list_emojis(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    match membership_only(&pool, &guild_id, &user_id).await {
        Ok(true) => {}
        Ok(false) => return error(StatusCode::NOT_FOUND, "Server not found."),
        Err(db_error) => return db_fail(db_error, "emoji membership"),
    }
    let rows: Result<Vec<EmojiRow>, sqlx::Error> = sqlx::query_as(
        "SELECT id, name, media_id, uses, position, created_at
           FROM guild_emojis WHERE guild_id = $1
          ORDER BY position, name LIMIT $2",
    )
    .bind(&guild_id)
    .bind(MAX_EMOJIS)
    .fetch_all(&pool)
    .await;
    let rows = match rows {
        Ok(rows) => rows,
        Err(db_error) => return db_fail(db_error, "emoji list"),
    };
    let emojis: Vec<Value> = rows
        .into_iter()
        .map(|(id, name, media_id, uses, position, created_at)| {
            json!({
                "id": id,
                "name": name,
                "url": format!("/api/media/{media_id}"),
                "uses": uses,
                "position": position,
                "createdAt": created_at,
            })
        })
        .collect();
    Json(json!({ "emojis": emojis })).into_response()
}

/// POST `/api/guilds/:guildId/emojis`.
pub(crate) async fn create_emoji(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("emoji:{user_id}"), 20, 60 * 60_000, at) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many changes. Try again later.",
        );
    }
    if let Err(response) = manager(&pool, &guild_id, &user_id).await {
        return response;
    }
    let name = clean_emoji_name(body.get("name"));
    if !valid_short_name(&name, EMOJI_NAME_MAX) {
        return error(
            StatusCode::BAD_REQUEST,
            "Use 2 to 24 letters, numbers or underscores, like party_parrot.",
        );
    }
    let media_id = js_string_value(body.get("mediaId"));
    if !is_uuid(&media_id) {
        return error(StatusCode::BAD_REQUEST, "Upload the emoji picture first.");
    }
    let picture = match own_media(&pool, &media_id, &user_id, "emoji").await {
        Ok(picture) => picture,
        Err(db_error) => return db_fail(db_error, "emoji media lookup"),
    };
    let Some((_, mime)) = picture else {
        return error(
            StatusCode::BAD_REQUEST,
            "That upload is not an emoji picture.",
        );
    };
    if !mime.starts_with("image/") {
        return error(StatusCode::BAD_REQUEST, "A custom emoji must be a picture.");
    }
    let count: Option<i32> =
        match sqlx::query_scalar("SELECT count(*)::int FROM guild_emojis WHERE guild_id = $1")
            .bind(&guild_id)
            .fetch_one(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "emoji count"),
        };
    if i64::from(count.unwrap_or(0)) >= MAX_EMOJIS {
        return error(
            StatusCode::BAD_REQUEST,
            "A server can hold 50 custom emoji. Remove one first.",
        );
    }
    let top: Option<i32> = match sqlx::query_scalar(
        "SELECT COALESCE(MAX(position), 0) FROM guild_emojis WHERE guild_id = $1",
    )
    .bind(&guild_id)
    .fetch_one(&pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "emoji position"),
    };
    let id = Uuid::new_v4().to_string();
    let inserted = sqlx::query(
        "INSERT INTO guild_emojis (id, guild_id, name, media_id, created_by, created_at, position)
         VALUES ($1, $2, $3, $4, $5, $6, $7)",
    )
    .bind(&id)
    .bind(&guild_id)
    .bind(&name)
    .bind(&media_id)
    .bind(&user_id)
    .bind(at as i64)
    .bind(top.unwrap_or(0) + 1)
    .execute(&pool)
    .await;
    if inserted.is_err() {
        return error(
            StatusCode::CONFLICT,
            "That name is already taken in this server.",
        );
    }
    broadcast_assets(&state, &guild_id, "guild:emojis").await;
    (
        StatusCode::CREATED,
        Json(
            json!({ "emoji": { "id": id, "name": name, "url": format!("/api/media/{media_id}") } }),
        ),
    )
        .into_response()
}

/// PATCH `/api/guilds/:guildId/emojis/:emojiId`.
pub(crate) async fn update_emoji(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((guild_id, emoji_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Err(response) = manager(&pool, &guild_id, &user_id).await {
        return response;
    }
    let name = clean_emoji_name(body.get("name"));
    if !valid_short_name(&name, EMOJI_NAME_MAX) {
        return error(
            StatusCode::BAD_REQUEST,
            "Use 2 to 24 letters, numbers or underscores, like party_parrot.",
        );
    }
    let row: Option<(String,)> =
        match sqlx::query_as("SELECT id FROM guild_emojis WHERE id = $1 AND guild_id = $2")
            .bind(&emoji_id)
            .bind(&guild_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(row) => row,
            Err(db_error) => return db_fail(db_error, "emoji lookup"),
        };
    let Some((id,)) = row else {
        return error(StatusCode::NOT_FOUND, "That emoji is gone.");
    };
    let updated = sqlx::query("UPDATE guild_emojis SET name = $1 WHERE id = $2")
        .bind(&name)
        .bind(&id)
        .execute(&pool)
        .await;
    if updated.is_err() {
        return error(
            StatusCode::CONFLICT,
            "That name is already taken in this server.",
        );
    }
    broadcast_assets(&state, &guild_id, "guild:emojis").await;
    Json(json!({ "ok": true, "name": name })).into_response()
}

/// PUT `/api/guilds/:guildId/emojis/order`.
pub(crate) async fn order_emojis(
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
    let ids: Vec<String> = match body.get("ids") {
        Some(Value::Array(items)) => items.iter().map(crate::util::js_string_exact).collect(),
        _ => Vec::new(),
    };
    if ids.is_empty() {
        return error(StatusCode::BAD_REQUEST, "Send the emoji order.");
    }
    let rows: Result<Vec<(String,)>, sqlx::Error> =
        sqlx::query_as("SELECT id FROM guild_emojis WHERE guild_id = $1")
            .bind(&guild_id)
            .fetch_all(&pool)
            .await;
    let rows = match rows {
        Ok(rows) => rows,
        Err(db_error) => return db_fail(db_error, "emoji order lookup"),
    };
    let owned: std::collections::HashSet<String> = rows.into_iter().map(|(id,)| id).collect();
    let unique: std::collections::HashSet<&String> = ids.iter().collect();
    if unique.len() != ids.len()
        || ids.iter().any(|id| !owned.contains(id))
        || ids.len() != owned.len()
    {
        return error(
            StatusCode::BAD_REQUEST,
            "That order does not match this server.",
        );
    }
    let saved = async {
        let mut tx = pool.begin().await?;
        for (index, id) in ids.iter().enumerate() {
            sqlx::query("UPDATE guild_emojis SET position = $1 WHERE id = $2")
                .bind((index + 1) as i32)
                .bind(id)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await
    }
    .await;
    if let Err(db_error) = saved {
        return db_fail(db_error, "emoji order update");
    }
    broadcast_assets(&state, &guild_id, "guild:emojis").await;
    Json(json!({ "ok": true })).into_response()
}

/// DELETE `/api/guilds/:guildId/emojis/:emojiId`.
pub(crate) async fn delete_emoji(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((guild_id, emoji_id)): Path<(String, String)>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Err(response) = manager(&pool, &guild_id, &user_id).await {
        return response;
    }
    let row: Option<(String,)> =
        match sqlx::query_as("SELECT media_id FROM guild_emojis WHERE id = $1 AND guild_id = $2")
            .bind(&emoji_id)
            .bind(&guild_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(row) => row,
            Err(db_error) => return db_fail(db_error, "emoji lookup"),
        };
    let Some((media_id,)) = row else {
        return error(StatusCode::NOT_FOUND, "That emoji is already gone.");
    };
    if let Err(db_error) = sqlx::query("DELETE FROM guild_emojis WHERE id = $1 AND guild_id = $2")
        .bind(&emoji_id)
        .bind(&guild_id)
        .execute(&pool)
        .await
    {
        return db_fail(db_error, "emoji delete");
    }
    release_media(&pool, &media_id).await;
    broadcast_assets(&state, &guild_id, "guild:emojis").await;
    Json(json!({ "ok": true })).into_response()
}

/* ---------------------------------------------------------------- stickers */

fn sticker_view(
    id: &str,
    name: &str,
    description: &str,
    media_id: &str,
    uses: i32,
    position: i32,
    created_at: Option<i64>,
) -> Value {
    json!({
        "id": id,
        "name": name,
        "description": description,
        "url": format!("/api/media/{media_id}"),
        "uses": uses,
        "position": position,
        "createdAt": created_at.filter(|value| *value != 0),
    })
}

/// GET `/api/guilds/:guildId/stickers`.
pub(crate) async fn list_stickers(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    match membership_only(&pool, &guild_id, &user_id).await {
        Ok(true) => {}
        Ok(false) => return error(StatusCode::NOT_FOUND, "Server not found."),
        Err(db_error) => return db_fail(db_error, "sticker membership"),
    }
    let rows: Result<Vec<StickerRow>, sqlx::Error> = sqlx::query_as(
        "SELECT id, name, description, media_id, uses, position, created_at
               FROM guild_stickers WHERE guild_id = $1
              ORDER BY position, name LIMIT $2",
    )
    .bind(&guild_id)
    .bind(MAX_STICKERS)
    .fetch_all(&pool)
    .await;
    let rows = match rows {
        Ok(rows) => rows,
        Err(db_error) => return db_fail(db_error, "sticker list"),
    };
    let stickers: Vec<Value> = rows
        .into_iter()
        .map(
            |(id, name, description, media_id, uses, position, created_at)| {
                sticker_view(
                    &id,
                    &name,
                    &description,
                    &media_id,
                    uses,
                    position,
                    Some(created_at),
                )
            },
        )
        .collect();
    Json(json!({ "stickers": stickers })).into_response()
}

/// POST `/api/guilds/:guildId/stickers`.
pub(crate) async fn create_sticker(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("sticker:{user_id}"), 20, 60 * 60_000, at) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many changes. Try again later.",
        );
    }
    if let Err(response) = manager(&pool, &guild_id, &user_id).await {
        return response;
    }
    let name = clean_emoji_name(body.get("name"));
    if !valid_short_name(&name, STICKER_NAME_MAX) {
        return error(
            StatusCode::BAD_REQUEST,
            "Use 2 to 24 letters, numbers or underscores, like game_night.",
        );
    }
    let description = clean_sticker_description(body.get("description"));
    let media_id = js_string_value(body.get("mediaId"));
    if !is_uuid(&media_id) {
        return error(StatusCode::BAD_REQUEST, "Upload the sticker picture first.");
    }
    let picture = match own_media(&pool, &media_id, &user_id, "sticker").await {
        Ok(picture) => picture,
        Err(db_error) => return db_fail(db_error, "sticker media lookup"),
    };
    let Some((_, mime)) = picture else {
        return error(
            StatusCode::BAD_REQUEST,
            "That upload is not a sticker picture.",
        );
    };
    if !mime.starts_with("image/") {
        return error(StatusCode::BAD_REQUEST, "A sticker must be a picture.");
    }
    let count: Option<i32> =
        match sqlx::query_scalar("SELECT count(*)::int FROM guild_stickers WHERE guild_id = $1")
            .bind(&guild_id)
            .fetch_one(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "sticker count"),
        };
    if i64::from(count.unwrap_or(0)) >= MAX_STICKERS {
        return error(
            StatusCode::BAD_REQUEST,
            "A server can hold 30 stickers. Remove one first.",
        );
    }
    let top: Option<i32> = match sqlx::query_scalar(
        "SELECT COALESCE(MAX(position), 0) FROM guild_stickers WHERE guild_id = $1",
    )
    .bind(&guild_id)
    .fetch_one(&pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "sticker position"),
    };
    let position = top.unwrap_or(0) + 1;
    let id = Uuid::new_v4().to_string();
    let inserted = sqlx::query(
        "INSERT INTO guild_stickers
           (id, guild_id, name, description, media_id, created_by, created_at, position)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    )
    .bind(&id)
    .bind(&guild_id)
    .bind(&name)
    .bind(&description)
    .bind(&media_id)
    .bind(&user_id)
    .bind(at as i64)
    .bind(position)
    .execute(&pool)
    .await;
    if inserted.is_err() {
        return error(
            StatusCode::CONFLICT,
            "That sticker name is already taken in this server.",
        );
    }
    audit_log(
        &pool,
        &guild_id,
        &user_id,
        "sticker_create",
        Some(&id),
        Some(&name),
        None,
    )
    .await;
    let sticker = sticker_view(
        &id,
        &name,
        &description,
        &media_id,
        0,
        position,
        Some(at as i64),
    );
    broadcast_assets(&state, &guild_id, "guild:stickers").await;
    (StatusCode::CREATED, Json(json!({ "sticker": sticker }))).into_response()
}

/// PATCH `/api/guilds/:guildId/stickers/:stickerId`.
pub(crate) async fn update_sticker(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((guild_id, sticker_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Err(response) = manager(&pool, &guild_id, &user_id).await {
        return response;
    }
    let existing: Option<StickerRow> = match sqlx::query_as(
        "SELECT id, name, description, media_id, uses, position, created_at
           FROM guild_stickers WHERE id = $1 AND guild_id = $2",
    )
    .bind(&sticker_id)
    .bind(&guild_id)
    .fetch_optional(&pool)
    .await
    {
        Ok(row) => row,
        Err(db_error) => return db_fail(db_error, "sticker lookup"),
    };
    let Some((id, existing_name, existing_description, media_id, uses, position, created_at)) =
        existing
    else {
        return error(StatusCode::NOT_FOUND, "That sticker is gone.");
    };
    let name = if body.get("name").is_none() {
        existing_name
    } else {
        clean_emoji_name(body.get("name"))
    };
    if !valid_short_name(&name, STICKER_NAME_MAX) {
        return error(
            StatusCode::BAD_REQUEST,
            "Use 2 to 24 letters, numbers or underscores, like game_night.",
        );
    }
    let description = if body.get("description").is_none() {
        existing_description
    } else {
        clean_sticker_description(body.get("description"))
    };
    let updated =
        sqlx::query("UPDATE guild_stickers SET name = $1, description = $2 WHERE id = $3")
            .bind(&name)
            .bind(&description)
            .bind(&id)
            .execute(&pool)
            .await;
    if updated.is_err() {
        return error(
            StatusCode::CONFLICT,
            "That sticker name is already taken in this server.",
        );
    }
    audit_log(
        &pool,
        &guild_id,
        &user_id,
        "sticker_update",
        Some(&id),
        Some(&name),
        None,
    )
    .await;
    let sticker = sticker_view(
        &id,
        &name,
        &description,
        &media_id,
        uses,
        position,
        Some(created_at),
    );
    broadcast_assets(&state, &guild_id, "guild:stickers").await;
    Json(json!({ "sticker": sticker })).into_response()
}

/// DELETE `/api/guilds/:guildId/stickers/:stickerId`.
pub(crate) async fn delete_sticker(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((guild_id, sticker_id)): Path<(String, String)>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Err(response) = manager(&pool, &guild_id, &user_id).await {
        return response;
    }
    let row: Option<(String, String, String)> = match sqlx::query_as(
        "SELECT id, name, media_id FROM guild_stickers WHERE id = $1 AND guild_id = $2",
    )
    .bind(&sticker_id)
    .bind(&guild_id)
    .fetch_optional(&pool)
    .await
    {
        Ok(row) => row,
        Err(db_error) => return db_fail(db_error, "sticker lookup"),
    };
    let Some((id, name, media_id)) = row else {
        return error(StatusCode::NOT_FOUND, "That sticker is already gone.");
    };
    if let Err(db_error) = sqlx::query("DELETE FROM guild_stickers WHERE id = $1 AND guild_id = $2")
        .bind(&id)
        .bind(&guild_id)
        .execute(&pool)
        .await
    {
        return db_fail(db_error, "sticker delete");
    }
    release_media(&pool, &media_id).await;
    audit_log(
        &pool,
        &guild_id,
        &user_id,
        "sticker_delete",
        Some(&id),
        Some(&name),
        None,
    )
    .await;
    broadcast_assets(&state, &guild_id, "guild:stickers").await;
    Json(json!({ "ok": true })).into_response()
}

/* ------------------------------------------------------------------ sounds */

fn sound_view(
    id: &str,
    name: &str,
    media_id: &str,
    uses: i32,
    position: i32,
    created_at: Option<i64>,
) -> Value {
    json!({
        "id": id,
        "name": name,
        "url": format!("/api/media/{media_id}"),
        "uses": uses,
        "position": position,
        "createdAt": created_at.filter(|value| *value != 0),
    })
}

/// GET `/api/guilds/:guildId/sounds`.
pub(crate) async fn list_sounds(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    match membership_only(&pool, &guild_id, &user_id).await {
        Ok(true) => {}
        Ok(false) => return error(StatusCode::NOT_FOUND, "Server not found."),
        Err(db_error) => return db_fail(db_error, "sound membership"),
    }
    let rows: Result<Vec<SoundRow>, sqlx::Error> = sqlx::query_as(
        "SELECT id, name, media_id, uses, position, created_at
           FROM guild_sounds WHERE guild_id = $1
          ORDER BY position, name LIMIT $2",
    )
    .bind(&guild_id)
    .bind(MAX_SOUNDS)
    .fetch_all(&pool)
    .await;
    let rows = match rows {
        Ok(rows) => rows,
        Err(db_error) => return db_fail(db_error, "sound list"),
    };
    let sounds: Vec<Value> = rows
        .into_iter()
        .map(|(id, name, media_id, uses, position, created_at)| {
            sound_view(&id, &name, &media_id, uses, position, Some(created_at))
        })
        .collect();
    Json(json!({ "sounds": sounds })).into_response()
}

/// POST `/api/guilds/:guildId/sounds`.
pub(crate) async fn create_sound(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("sound:{user_id}"), 20, 60 * 60_000, at) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many changes. Try again later.",
        );
    }
    if let Err(response) = manager(&pool, &guild_id, &user_id).await {
        return response;
    }
    let name = clean_sound_name(body.get("name"));
    if !valid_sound_name(&name) {
        return error(
            StatusCode::BAD_REQUEST,
            "Use 2 to 31 letters, numbers, spaces, dashes or underscores.",
        );
    }
    let media_id = js_string_value(body.get("mediaId"));
    if !is_uuid(&media_id) {
        return error(StatusCode::BAD_REQUEST, "Upload the sound first.");
    }
    let file = match own_media(&pool, &media_id, &user_id, "sound").await {
        Ok(file) => file,
        Err(db_error) => return db_fail(db_error, "sound media lookup"),
    };
    let Some((_, mime)) = file else {
        return error(StatusCode::BAD_REQUEST, "That upload is not a sound.");
    };
    if !mime.starts_with("audio/") {
        return error(StatusCode::BAD_REQUEST, "A soundboard file must be audio.");
    }
    let count: Option<i32> =
        match sqlx::query_scalar("SELECT count(*)::int FROM guild_sounds WHERE guild_id = $1")
            .bind(&guild_id)
            .fetch_one(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "sound count"),
        };
    if i64::from(count.unwrap_or(0)) >= MAX_SOUNDS {
        return error(
            StatusCode::BAD_REQUEST,
            "A server can hold 20 sounds. Remove one first.",
        );
    }
    let top: Option<i32> = match sqlx::query_scalar(
        "SELECT COALESCE(MAX(position), 0) FROM guild_sounds WHERE guild_id = $1",
    )
    .bind(&guild_id)
    .fetch_one(&pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "sound position"),
    };
    let position = top.unwrap_or(0) + 1;
    let id = Uuid::new_v4().to_string();
    let inserted = sqlx::query(
        "INSERT INTO guild_sounds (id, guild_id, name, media_id, created_by, created_at, position)
         VALUES ($1, $2, $3, $4, $5, $6, $7)",
    )
    .bind(&id)
    .bind(&guild_id)
    .bind(&name)
    .bind(&media_id)
    .bind(&user_id)
    .bind(at as i64)
    .bind(position)
    .execute(&pool)
    .await;
    if inserted.is_err() {
        return error(
            StatusCode::CONFLICT,
            "That sound name is already taken in this server.",
        );
    }
    audit_log(
        &pool,
        &guild_id,
        &user_id,
        "sound_create",
        Some(&id),
        Some(&name),
        None,
    )
    .await;
    let sound = sound_view(&id, &name, &media_id, 0, position, Some(at as i64));
    broadcast_assets(&state, &guild_id, "guild:sounds").await;
    (StatusCode::CREATED, Json(json!({ "sound": sound }))).into_response()
}

/// PATCH `/api/guilds/:guildId/sounds/:soundId`.
pub(crate) async fn update_sound(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((guild_id, sound_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Err(response) = manager(&pool, &guild_id, &user_id).await {
        return response;
    }
    let existing: Option<SoundRow> = match sqlx::query_as(
        "SELECT id, name, media_id, uses, position, created_at
           FROM guild_sounds WHERE id = $1 AND guild_id = $2",
    )
    .bind(&sound_id)
    .bind(&guild_id)
    .fetch_optional(&pool)
    .await
    {
        Ok(row) => row,
        Err(db_error) => return db_fail(db_error, "sound lookup"),
    };
    let Some((id, existing_name, media_id, uses, position, created_at)) = existing else {
        return error(StatusCode::NOT_FOUND, "That sound is gone.");
    };
    let name = if body.get("name").is_none() {
        existing_name
    } else {
        clean_sound_name(body.get("name"))
    };
    if !valid_sound_name(&name) {
        return error(
            StatusCode::BAD_REQUEST,
            "Use 2 to 31 letters, numbers, spaces, dashes or underscores.",
        );
    }
    let updated = sqlx::query("UPDATE guild_sounds SET name = $1 WHERE id = $2")
        .bind(&name)
        .bind(&id)
        .execute(&pool)
        .await;
    if updated.is_err() {
        return error(
            StatusCode::CONFLICT,
            "That sound name is already taken in this server.",
        );
    }
    audit_log(
        &pool,
        &guild_id,
        &user_id,
        "sound_update",
        Some(&id),
        Some(&name),
        None,
    )
    .await;
    let sound = sound_view(&id, &name, &media_id, uses, position, Some(created_at));
    broadcast_assets(&state, &guild_id, "guild:sounds").await;
    Json(json!({ "sound": sound })).into_response()
}

/// DELETE `/api/guilds/:guildId/sounds/:soundId`.
pub(crate) async fn delete_sound(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((guild_id, sound_id)): Path<(String, String)>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Err(response) = manager(&pool, &guild_id, &user_id).await {
        return response;
    }
    let row: Option<(String, String, String)> = match sqlx::query_as(
        "SELECT id, name, media_id FROM guild_sounds WHERE id = $1 AND guild_id = $2",
    )
    .bind(&sound_id)
    .bind(&guild_id)
    .fetch_optional(&pool)
    .await
    {
        Ok(row) => row,
        Err(db_error) => return db_fail(db_error, "sound lookup"),
    };
    let Some((id, name, media_id)) = row else {
        return error(StatusCode::NOT_FOUND, "That sound is already gone.");
    };
    if let Err(db_error) = sqlx::query("DELETE FROM guild_sounds WHERE id = $1 AND guild_id = $2")
        .bind(&id)
        .bind(&guild_id)
        .execute(&pool)
        .await
    {
        return db_fail(db_error, "sound delete");
    }
    release_media(&pool, &media_id).await;
    audit_log(
        &pool,
        &guild_id,
        &user_id,
        "sound_delete",
        Some(&id),
        Some(&name),
        None,
    )
    .await;
    broadcast_assets(&state, &guild_id, "guild:sounds").await;
    Json(json!({ "ok": true })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn names_follow_node_rules() {
        assert_eq!(
            clean_emoji_name(Some(&json!("  Party_Parrot "))),
            "party_parrot"
        );
        assert!(valid_short_name("party_parrot", EMOJI_NAME_MAX));
        assert!(!valid_short_name("a", EMOJI_NAME_MAX));
        assert!(!valid_short_name("bad-name", EMOJI_NAME_MAX));
        assert!(!valid_short_name(
            "a234567890123456789012345",
            EMOJI_NAME_MAX
        ));
        assert_eq!(clean_sound_name(Some(&json!("  My   Sound "))), "my sound");
        assert!(valid_sound_name("my sound"));
        assert!(valid_sound_name("a1"));
        assert!(!valid_sound_name(" sound"));
        assert!(!valid_sound_name("s"));
        assert!(!valid_sound_name("bad!"));
        assert_eq!(
            clean_sticker_description(Some(&json!("  Hi\tthere\n"))),
            "Hi there"
        );
    }
}
