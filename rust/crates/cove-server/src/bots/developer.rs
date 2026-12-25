//! Bot developer routes, ported from Node `routes/bots/developer.mjs`.

use super::shared::{
    announce_bot_profile, bot_from_row, bot_text, bot_view, clean_redirect_uris, clean_scopes,
    clean_username_shape, hash_bot_token, hash_client_secret, intent_names, looks_official,
    may_manage, new_bot_token, new_client_secret, own_bot, random_bytes, sanitize_intents,
    scope_string, servers_for, BOT_ACTIVITY_MS, BOT_COLUMNS,
};
use crate::access::signed_user;
use crate::auth::{error, take_rate_limit};
use crate::guild::db_fail;
use crate::r2;
use crate::util::js_string_value;
use crate::{now_ms, AppState};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use sqlx::postgres::PgPool;
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

static BOT_ACTIVITY: LazyLock<Mutex<HashMap<String, u64>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub(crate) fn touch_bot_activity(pool: &PgPool, bot_id: &str, time: u64) {
    let mut activity = BOT_ACTIVITY
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let last = activity.get(bot_id).copied().unwrap_or(0);
    if time.saturating_sub(last) < BOT_ACTIVITY_MS {
        return;
    }
    if activity.len() > 10_000 {
        activity.clear();
    }
    activity.insert(bot_id.to_string(), time);
    drop(activity);
    let pool = pool.clone();
    let bot_id = bot_id.to_string();
    tokio::spawn(async move {
        let _ = sqlx::query(
            "WITH touched AS (
               UPDATE bots SET last_used_at = $1 WHERE user_id = $2 RETURNING user_id
             )
             UPDATE users SET last_seen = $1 WHERE id = $2",
        )
        .bind(time as i64)
        .bind(&bot_id)
        .execute(&pool)
        .await;
    });
}

fn hex_random(count: usize) -> String {
    random_bytes(count)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn db_json(result: Result<Value, sqlx::Error>, what: &str) -> Response {
    match result {
        Ok(value) => Json(value).into_response(),
        Err(db_error) => db_fail(db_error, what),
    }
}

async fn revoke_bot_gateway(state: &AppState, pool: &PgPool, bot_id: &str, reason: &str) {
    let _ = sqlx::query("DELETE FROM bot_gateway_events WHERE bot_id = $1")
        .bind(bot_id)
        .execute(pool)
        .await;
    let _ = sqlx::query("DELETE FROM bot_gateway_sessions WHERE bot_id = $1")
        .bind(bot_id)
        .execute(pool)
        .await;
    state.realtime_hub().close_user(bot_id, reason);
    crate::bus_bridge::revoke_user_peers(bot_id, None);
}

/// GET `/api/bots`.
pub(crate) async fn list_bots(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let done = async {
        let sql = format!(
            "SELECT {BOT_COLUMNS} FROM bots b JOIN users u ON u.id = b.user_id
              WHERE b.owner_id = $1 ORDER BY b.created_at"
        );
        let rows = sqlx::query(&sql).bind(&user_id).fetch_all(&pool).await?;
        let mut bots_rows = Vec::with_capacity(rows.len());
        for row in &rows {
            bots_rows.push(bot_from_row(row)?);
        }
        let ids: Vec<String> = bots_rows.iter().map(|row| row.user_id.clone()).collect();
        let mut by_bot: HashMap<String, Vec<Value>> = HashMap::new();
        if !ids.is_empty() {
            let server_rows: Vec<(String, String, String)> = sqlx::query_as(
                "SELECT m.user_id, g.id, g.name
                   FROM guild_members m JOIN guilds g ON g.id = m.guild_id
                  WHERE m.user_id = ANY($1::text[]) ORDER BY g.name",
            )
            .bind(&ids)
            .fetch_all(&pool)
            .await?;
            for (bot_id, id, name) in server_rows {
                by_bot
                    .entry(bot_id)
                    .or_default()
                    .push(json!({ "id": id, "name": name }));
            }
        }
        let mut bots = Vec::with_capacity(bots_rows.len());
        for row in &bots_rows {
            let mut view = bot_view(row);
            if let Value::Object(map) = &mut view {
                map.insert(
                    "servers".to_string(),
                    json!(by_bot.get(&row.user_id).cloned().unwrap_or_default()),
                );
            }
            bots.push(view);
        }
        let servers: Vec<(String, String)> = sqlx::query_as(
            "SELECT g.id, g.name FROM guilds g JOIN guild_members m ON m.guild_id = g.id
              WHERE m.user_id = $1 AND m.role IN ('owner','admin') ORDER BY g.name",
        )
        .bind(&user_id)
        .fetch_all(&pool)
        .await?;
        let servers: Vec<Value> = servers
            .into_iter()
            .map(|(id, name)| json!({ "id": id, "name": name }))
            .collect();
        Ok::<Value, sqlx::Error>(json!({ "bots": bots, "servers": servers }))
    }
    .await;
    db_json(done, "bots list")
}

/// POST `/api/bots`.
pub(crate) async fn create_bot(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let name = bot_text(body.get("name"), 40);
    let username = bot_text(body.get("username"), 24).to_lowercase();
    if name.is_empty() {
        return error(StatusCode::BAD_REQUEST, "Give the bot a name.");
    }
    if !clean_username_shape(&username) {
        return error(
            StatusCode::BAD_REQUEST,
            "Use 3 to 24 letters, numbers, dots, dashes or underscores.",
        );
    }
    if looks_official(&username) {
        return error(StatusCode::BAD_REQUEST, "That username is reserved.");
    }
    if looks_official(&name) {
        return error(
            StatusCode::BAD_REQUEST,
            "That name looks official. Pick another.",
        );
    }
    let at = now_ms();
    if !take_rate_limit(&format!("bot-create:{user_id}"), 10, 60 * 60_000, at) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many bots. Try again later.",
        );
    }
    let done = async {
        let taken: Option<i32> =
            sqlx::query_scalar("SELECT 1 FROM users WHERE lower(username) = $1")
                .bind(&username)
                .fetch_optional(&pool)
                .await?;
        if taken.is_some() {
            return Ok(Err(error(StatusCode::CONFLICT, "That username is taken.")));
        }
        let password = js_string_value(body.get("password"));
        if !password.is_empty() {
            return Ok(Err(error(StatusCode::BAD_REQUEST, "Bad request.")));
        }
        let scopes = clean_scopes(body.get("scopes"));
        if scopes.is_empty() {
            return Ok(Err(error(
                StatusCode::BAD_REQUEST,
                "Pick at least one scope: read or write.",
            )));
        }
        let intents = if body.get("intents").is_none() {
            3
        } else {
            match sanitize_intents(body.get("intents")) {
                Ok(value) => value,
                Err(message) => return Ok(Err(error(StatusCode::BAD_REQUEST, message))),
            }
        };
        let id = uuid::Uuid::new_v4().to_string();
        let token = new_bot_token();
        let client_secret = new_client_secret();
        let tag = 1000 + (random_bytes(2)[0] as u32 * 256 + random_bytes(2)[1] as u32) % 9000;
        sqlx::query(
            "INSERT INTO users (id, username, display_name, password_hash, avatar_color, tag, status, created_at, is_bot)
             VALUES ($1, $2, $3, $4, '#7c9cff', $5, 'online', $6, TRUE)",
        )
        .bind(&id)
        .bind(&username)
        .bind(&name)
        .bind(format!("bot:{}", hex_random(24)))
        .bind(tag.to_string())
        .bind(at as i64)
        .execute(&pool)
        .await?;
        sqlx::query(
            "INSERT INTO bots (user_id, owner_id, token_hash, created_at, scopes, intents, client_secret_hash)
             VALUES ($1, $2, $3, $4, $5, $6, $7)",
        )
        .bind(&id)
        .bind(&user_id)
        .bind(hash_bot_token(&token))
        .bind(at as i64)
        .bind(scope_string(&scopes))
        .bind(intents)
        .bind(hash_client_secret(&client_secret))
        .execute(&pool)
        .await?;
        let row = match own_bot(&pool, &id, &user_id).await? {
            Some(row) => row,
            None => return Ok(Err(error(StatusCode::NOT_FOUND, "No such bot."))),
        };
        Ok(Ok((
            StatusCode::CREATED,
            Json(json!({ "bot": bot_view(&row), "token": token, "clientSecret": client_secret })),
        )
            .into_response()))
    }
    .await;
    match done {
        Ok(Ok(response)) => response,
        Ok(Err(response)) => response,
        Err(db_error) => db_fail(db_error, "bot create"),
    }
}

/// PATCH `/api/bots/:id`.
pub(crate) async fn update_bot(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(bot_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    let done = async {
        let Some(bot) = own_bot(&pool, &bot_id, &user_id).await? else {
            return Ok(Err(error(StatusCode::NOT_FOUND, "No such bot.")));
        };
        if !take_rate_limit(&format!("bot-profile:{}", bot.user_id), 30, 60_000, at) {
            return Ok(Err(error(
                StatusCode::TOO_MANY_REQUESTS,
                "Too many profile changes. Try again in a minute.",
            )));
        }
        match super::shared::edit_bot_profile(&pool, &bot, &body, &[user_id.as_str()]).await? {
            Ok(updated) => {
                announce_bot_profile(&updated);
                let servers = servers_for(&pool, &bot.user_id).await?;
                let mut view = bot_view(&updated);
                if let Value::Object(map) = &mut view {
                    map.insert("servers".to_string(), json!(servers));
                }
                Ok(Ok(Json(json!({ "bot": view })).into_response()))
            }
            Err(failure) => Ok(Err(error(failure.status, &failure.message))),
        }
    }
    .await;
    match done {
        Ok(Ok(response)) => response,
        Ok(Err(response)) => response,
        Err(db_error) => db_fail(db_error, "bot profile update"),
    }
}

/// POST `/api/bots/:id/token`.
pub(crate) async fn rotate_token(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(bot_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let done = async {
        let Some(bot) = own_bot(&pool, &bot_id, &user_id).await? else {
            return Ok(Err(error(StatusCode::NOT_FOUND, "No such bot.")));
        };
        let token = new_bot_token();
        sqlx::query("UPDATE bots SET token_hash = $1 WHERE user_id = $2")
            .bind(hash_bot_token(&token))
            .bind(&bot.user_id)
            .execute(&pool)
            .await?;
        revoke_bot_gateway(&state, &pool, &bot.user_id, "bot token rotated").await;
        Ok(Ok(Json(json!({ "token": token })).into_response()))
    }
    .await;
    match done {
        Ok(Ok(response)) => response,
        Ok(Err(response)) => response,
        Err(db_error) => db_fail(db_error, "bot token rotate"),
    }
}

/// PATCH `/api/bots/:id/oauth`.
pub(crate) async fn update_oauth(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(bot_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    let done = async {
        let Some(bot) = own_bot(&pool, &bot_id, &user_id).await? else {
            return Ok(Err(error(StatusCode::NOT_FOUND, "No such bot.")));
        };
        if !take_rate_limit(&format!("bot-oauth:{}", bot.user_id), 30, 60_000, at) {
            return Ok(Err(error(
                StatusCode::TOO_MANY_REQUESTS,
                "Too many OAuth changes. Try again in a minute.",
            )));
        }
        let uris = match clean_redirect_uris(body.get("redirectUris")) {
            Ok(uris) => uris,
            Err(message) => return Ok(Err(error(StatusCode::BAD_REQUEST, &message))),
        };
        sqlx::query("UPDATE bots SET redirect_uris = $1::jsonb WHERE user_id = $2")
            .bind(json!(uris).to_string())
            .bind(&bot.user_id)
            .execute(&pool)
            .await?;
        let row = match own_bot(&pool, &bot.user_id, &user_id).await? {
            Some(row) => row,
            None => return Ok(Err(error(StatusCode::NOT_FOUND, "No such bot."))),
        };
        let servers = servers_for(&pool, &bot.user_id).await?;
        let mut view = bot_view(&row);
        if let Value::Object(map) = &mut view {
            map.insert("servers".to_string(), json!(servers));
        }
        Ok(Ok(Json(json!({ "bot": view })).into_response()))
    }
    .await;
    match done {
        Ok(Ok(response)) => response,
        Ok(Err(response)) => response,
        Err(db_error) => db_fail(db_error, "bot oauth update"),
    }
}

/// POST `/api/bots/:id/secret`.
pub(crate) async fn rotate_secret(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(bot_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    let done = async {
        let Some(bot) = own_bot(&pool, &bot_id, &user_id).await? else {
            return Ok(Err(error(StatusCode::NOT_FOUND, "No such bot.")));
        };
        if !take_rate_limit(&format!("bot-secret:{}", bot.user_id), 10, 60_000, at) {
            return Ok(Err(error(
                StatusCode::TOO_MANY_REQUESTS,
                "Too many secret changes. Try again in a minute.",
            )));
        }
        let client_secret = new_client_secret();
        sqlx::query("DELETE FROM bot_oauth_codes WHERE bot_id = $1 AND used_at IS NULL")
            .bind(&bot.user_id)
            .execute(&pool)
            .await?;
        sqlx::query("DELETE FROM bot_oauth_tokens WHERE bot_id = $1")
            .bind(&bot.user_id)
            .execute(&pool)
            .await?;
        sqlx::query("UPDATE bots SET client_secret_hash = $1 WHERE user_id = $2")
            .bind(hash_client_secret(&client_secret))
            .bind(&bot.user_id)
            .execute(&pool)
            .await?;
        revoke_bot_gateway(&state, &pool, &bot.user_id, "bot secret rotated").await;
        Ok(Ok(
            Json(json!({ "clientSecret": client_secret })).into_response()
        ))
    }
    .await;
    match done {
        Ok(Ok(response)) => response,
        Ok(Err(response)) => response,
        Err(db_error) => db_fail(db_error, "bot secret rotate"),
    }
}

/// PATCH `/api/bots/:id/intents`.
pub(crate) async fn update_intents(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(bot_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let done = async {
        let Some(bot) = own_bot(&pool, &bot_id, &user_id).await? else {
            return Ok(Err(error(StatusCode::NOT_FOUND, "No such bot.")));
        };
        let intents = match sanitize_intents(body.get("intents")) {
            Ok(value) => value,
            Err(message) => return Ok(Err(error(StatusCode::BAD_REQUEST, message))),
        };
        sqlx::query("UPDATE bots SET intents = $1 WHERE user_id = $2")
            .bind(intents)
            .bind(&bot.user_id)
            .execute(&pool)
            .await?;
        let row = match own_bot(&pool, &bot.user_id, &user_id).await? {
            Some(row) => row,
            None => return Ok(Err(error(StatusCode::NOT_FOUND, "No such bot."))),
        };
        let servers = servers_for(&pool, &bot.user_id).await?;
        let mut view = bot_view(&row);
        if let Value::Object(map) = &mut view {
            map.insert("servers".to_string(), json!(servers));
        }
        Ok(Ok(Json(json!({
            "bot": view,
            "intents": intents,
            "names": intent_names(intents),
        }))
        .into_response()))
    }
    .await;
    match done {
        Ok(Ok(response)) => response,
        Ok(Err(response)) => response,
        Err(db_error) => db_fail(db_error, "bot intents update"),
    }
}

/// DELETE `/api/bots/:id`.
pub(crate) async fn delete_bot(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(bot_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let done = async {
        let Some(bot) = own_bot(&pool, &bot_id, &user_id).await? else {
            return Ok(Err(error(StatusCode::NOT_FOUND, "No such bot.")));
        };
        revoke_bot_gateway(&state, &pool, &bot.user_id, "bot deleted").await;
        sqlx::query("DELETE FROM bots WHERE user_id = $1")
            .bind(&bot.user_id)
            .execute(&pool)
            .await?;
        let compact: String = bot
            .user_id
            .chars()
            .filter(|ch| *ch != '-')
            .take(12)
            .collect();
        sqlx::query(
            "UPDATE users
                SET username = $2, bio = NULL, avatar_media_id = NULL,
                    banner_media_id = NULL, status = 'offline'
              WHERE id = $1",
        )
        .bind(&bot.user_id)
        .bind(format!("dbot_{compact}"))
        .execute(&pool)
        .await?;
        sqlx::query("DELETE FROM guild_member_roles WHERE user_id = $1")
            .bind(&bot.user_id)
            .execute(&pool)
            .await?;
        sqlx::query("DELETE FROM guild_members WHERE user_id = $1")
            .bind(&bot.user_id)
            .execute(&pool)
            .await?;
        let uploads: Vec<(String, Option<String>)> = sqlx::query_as(
            "SELECT id, url FROM media
              WHERE owner_id = ANY($1::text[])
                AND kind IN ('bot-avatar', 'bot-banner')
                AND NOT EXISTS (
                  SELECT 1 FROM users
                   WHERE avatar_media_id = media.id OR banner_media_id = media.id
                )",
        )
        .bind(vec![bot.user_id.clone(), bot.owner_id.clone()])
        .fetch_all(&pool)
        .await?;
        for (id, url) in uploads {
            if r2::forget_media_object(url.as_deref()).await.is_ok() {
                let _ = sqlx::query("DELETE FROM media WHERE id = $1")
                    .bind(&id)
                    .execute(&pool)
                    .await;
            }
        }
        Ok::<Result<Response, Response>, sqlx::Error>(Ok(StatusCode::NO_CONTENT.into_response()))
    }
    .await;
    match done {
        Ok(Ok(response)) => response,
        Ok(Err(response)) => response,
        Err(db_error) => db_fail(db_error, "bot delete"),
    }
}

/// POST `/api/bots/:id/servers`.
pub(crate) async fn add_server(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(bot_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let guild_id = js_string_value(body.get("guildId"));
    let done = async {
        let Some(bot) = own_bot(&pool, &bot_id, &user_id).await? else {
            return Ok(Err(error(StatusCode::NOT_FOUND, "No such bot.")));
        };
        match may_manage(&pool, &guild_id, &user_id).await {
            Ok(Ok(_)) => {}
            Ok(Err(response)) => return Ok(Err(response)),
            Err(response) => return Ok(Err(response)),
        }
        sqlx::query(
            "INSERT INTO guild_members (guild_id, user_id, role, joined_at)
             VALUES ($1, $2, 'member', $3) ON CONFLICT DO NOTHING",
        )
        .bind(&guild_id)
        .bind(&bot.user_id)
        .bind(now_ms() as i64)
        .execute(&pool)
        .await?;
        let servers = servers_for(&pool, &bot.user_id).await?;
        Ok(Ok(Json(json!({ "servers": servers })).into_response()))
    }
    .await;
    match done {
        Ok(Ok(response)) => response,
        Ok(Err(response)) => response,
        Err(db_error) => db_fail(db_error, "bot server add"),
    }
}

/// DELETE `/api/bots/:id/servers/:guildId`.
pub(crate) async fn remove_server(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((bot_id, guild_id)): Path<(String, String)>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let done = async {
        let Some(bot) = own_bot(&pool, &bot_id, &user_id).await? else {
            return Ok(Err(error(StatusCode::NOT_FOUND, "No such bot.")));
        };
        match may_manage(&pool, &guild_id, &user_id).await {
            Ok(Ok(_)) => {}
            Ok(Err(response)) => return Ok(Err(response)),
            Err(response) => return Ok(Err(response)),
        }
        sqlx::query("DELETE FROM guild_members WHERE guild_id = $1 AND user_id = $2")
            .bind(&guild_id)
            .bind(&bot.user_id)
            .execute(&pool)
            .await?;
        let servers = servers_for(&pool, &bot.user_id).await?;
        Ok(Ok(Json(json!({ "servers": servers })).into_response()))
    }
    .await;
    match done {
        Ok(Ok(response)) => response,
        Ok(Err(response)) => response,
        Err(db_error) => db_fail(db_error, "bot server remove"),
    }
}
