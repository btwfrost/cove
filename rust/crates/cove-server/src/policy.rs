//! Slow-mode and retention settings routes, ported from Node
//! `server/policy.mjs`.
//!
//! Enforcement stays in `messages.rs` and `workers.rs`; these routes only read
//! and write the two settings columns.

use crate::access::{channel_access, guild_access, VIEW_CHANNEL_BIT};
use crate::auth::{auth_account, error};
use crate::guild::{db_fail, require_admin_2fa};
use crate::preferences::js_number;
use crate::{now_ms, AppState};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde_json::{json, Value};
use sqlx::PgPool;

const SLOWMODE_ALLOWED: [f64; 5] = [0.0, 5.0, 10.0, 30.0, 60.0];
const RETENTION_ALLOWED: [f64; 4] = [0.0, 30.0, 90.0, 365.0];

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/channels/{channel_id}/slowmode",
            get(get_slowmode).patch(set_slowmode),
        )
        .route(
            "/api/guilds/{guild_id}/retention",
            get(get_retention).patch(set_retention),
        )
}

/// Node `userByToken`: the policy routes answer 401 with `Sign in first.`.
async fn policy_user(state: &AppState, headers: &HeaderMap) -> Result<(PgPool, String), Response> {
    let Some(pool) = state.db.clone() else {
        return Err(error(StatusCode::UNAUTHORIZED, "Sign in first."));
    };
    match auth_account(&pool, headers, now_ms()).await {
        Ok(account) => Ok((pool, account.user_id)),
        Err(_) => Err(error(StatusCode::UNAUTHORIZED, "Sign in first.")),
    }
}

/// GET `/api/channels/:channelId/slowmode`.
pub(crate) async fn get_slowmode(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(channel_id): Path<String>,
) -> Response {
    let (pool, user_id) = match policy_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let row: Option<(String, String, Option<i32>)> =
        match sqlx::query_as("SELECT id, guild_id, slowmode_seconds FROM channels WHERE id = $1")
            .bind(&channel_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "slow-mode lookup"),
        };
    let Some((id, guild_id, slowmode_seconds)) = row else {
        return error(StatusCode::NOT_FOUND, "No such channel.");
    };
    let access = match channel_access(&pool, &id, &guild_id, &user_id).await {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "slow-mode access"),
    };
    match access {
        Some(access) if access.bits & VIEW_CHANNEL_BIT != 0 => {
            Json(json!({ "slowmodeSeconds": slowmode_seconds.unwrap_or(0) })).into_response()
        }
        _ => error(StatusCode::NOT_FOUND, "No such channel."),
    }
}

/// PATCH `/api/channels/:channelId/slowmode`.
pub(crate) async fn set_slowmode(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(channel_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match policy_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let guild_id: Option<String> =
        match sqlx::query_scalar("SELECT guild_id FROM channels WHERE id = $1")
            .bind(&channel_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "slow-mode channel lookup"),
        };
    let Some(guild_id) = guild_id else {
        return error(StatusCode::NOT_FOUND, "No such channel.");
    };
    let access = match guild_access(&pool, &guild_id, &user_id, "manageChannels").await {
        Ok(Ok(access)) => access,
        Ok(Err((status, message))) => return error(status, message),
        Err(db_error) => return db_fail(db_error, "slow-mode guild access"),
    };
    if let Err(response) = require_admin_2fa(&pool, &guild_id, &user_id, &access).await {
        return response;
    }
    let Some(value) = body
        .get("seconds")
        .and_then(js_number)
        .filter(|value| SLOWMODE_ALLOWED.contains(value))
    else {
        return error(StatusCode::BAD_REQUEST, "Pick 0, 5, 10, 30 or 60 seconds.");
    };
    let value = value as i32;
    if let Err(db_error) = sqlx::query("UPDATE channels SET slowmode_seconds = $1 WHERE id = $2")
        .bind(value)
        .bind(&channel_id)
        .execute(&pool)
        .await
    {
        return db_fail(db_error, "slow-mode update");
    }
    Json(json!({ "ok": true, "seconds": value })).into_response()
}

/// GET `/api/guilds/:guildId/retention`.
pub(crate) async fn get_retention(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
) -> Response {
    let (pool, user_id) = match policy_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let member: Option<i32> = match sqlx::query_scalar(
        "SELECT 1 FROM guild_members WHERE guild_id = $1 AND user_id = $2",
    )
    .bind(&guild_id)
    .bind(&user_id)
    .fetch_optional(&pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "retention membership lookup"),
    };
    if member.is_none() {
        return error(StatusCode::FORBIDDEN, "Not your server.");
    }
    let row: Option<Option<i32>> =
        match sqlx::query_scalar("SELECT retention_days FROM guilds WHERE id = $1")
            .bind(&guild_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "retention lookup"),
        };
    let days = row.flatten().unwrap_or(0);
    Json(json!({ "retentionDays": days })).into_response()
}

/// PATCH `/api/guilds/:guildId/retention`.
pub(crate) async fn set_retention(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match policy_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let access = match guild_access(&pool, &guild_id, &user_id, "manageGuild").await {
        Ok(Ok(access)) => access,
        Ok(Err((status, message))) => return error(status, message),
        Err(db_error) => return db_fail(db_error, "retention guild access"),
    };
    if let Err(response) = require_admin_2fa(&pool, &guild_id, &user_id, &access).await {
        return response;
    }
    let Some(value) = body
        .get("days")
        .and_then(js_number)
        .filter(|value| RETENTION_ALLOWED.contains(value))
    else {
        return error(StatusCode::BAD_REQUEST, "Pick off, 30, 90 or 365 days.");
    };
    let value = value as i32;
    let stored: Option<i32> = if value == 0 { None } else { Some(value) };
    if let Err(db_error) = sqlx::query("UPDATE guilds SET retention_days = $1 WHERE id = $2")
        .bind(stored)
        .bind(&guild_id)
        .execute(&pool)
        .await
    {
        return db_fail(db_error, "retention update");
    }
    Json(json!({ "ok": true, "days": value })).into_response()
}
