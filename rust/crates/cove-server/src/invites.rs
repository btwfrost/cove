//! Guild invite routes, ported from Node `routes/guilds/invites.mjs`.
//! Realtime broadcasts and voice evictions stay in the Node hub.

use crate::access::signed_user;
use crate::auth::{client_ip, error, take_rate_limit, truncate_utf16};
use crate::guild::{db_fail, guild_payload, require_admin_2fa, require_guild};
use crate::preferences::js_number;
use crate::util::{js_trim, js_truthy};
use crate::{now_ms, AppState};
use axum::extract::{ConnectInfo, Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use sqlx::{PgPool, Row};
use std::net::SocketAddr;
use uuid::Uuid;

/// Generates the Node invite code: 16 lowercase hex characters.
fn random_code() -> String {
    let uuid = Uuid::new_v4();
    let mut code = String::with_capacity(16);
    for byte in &uuid.as_bytes()[..8] {
        code.push_str(&format!("{byte:02x}"));
    }
    code
}

/// Node `newInvite`: stores one code and returns it. Metrics counters are not
/// ported.
pub(crate) async fn new_invite(
    pool: &PgPool,
    guild_id: &str,
    user_id: &str,
    max_uses: Option<i32>,
    expires_at: Option<i64>,
    at: u64,
) -> Result<String, sqlx::Error> {
    let code = random_code();
    sqlx::query(
        "INSERT INTO invites (code, guild_id, created_by, created_at, max_uses, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6)",
    )
    .bind(&code)
    .bind(guild_id)
    .bind(user_id)
    .bind(at as i64)
    .bind(max_uses)
    .bind(expires_at)
    .execute(pool)
    .await?;
    crate::insights::bump(pool, "invite", 1).await;
    Ok(code)
}

struct InviteRow {
    code: String,
    guild_id: String,
    max_uses: Option<i32>,
    expires_at: Option<i64>,
}

async fn load_invite(pool: &PgPool, code: &str) -> Result<Option<InviteRow>, sqlx::Error> {
    let row =
        sqlx::query("SELECT code, guild_id, max_uses, expires_at FROM invites WHERE code = $1")
            .bind(code)
            .fetch_optional(pool)
            .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    Ok(Some(InviteRow {
        code: row.try_get("code")?,
        guild_id: row.try_get("guild_id")?,
        max_uses: row.try_get("max_uses")?,
        expires_at: row.try_get("expires_at")?,
    }))
}

/// Applies the Node invite checks, in order: missing, expired, use limit.
async fn invite_error(
    pool: &PgPool,
    invite: &InviteRow,
    at: u64,
) -> Result<Option<(StatusCode, &'static str)>, sqlx::Error> {
    if let Some(expires_at) = invite.expires_at {
        if expires_at <= at as i64 {
            return Ok(Some((StatusCode::NOT_FOUND, "That invite has expired.")));
        }
    }
    if let Some(max_uses) = invite.max_uses.filter(|value| *value != 0) {
        let used: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM invite_uses WHERE code = $1")
            .bind(&invite.code)
            .fetch_one(pool)
            .await?;
        if used >= max_uses as i64 {
            return Ok(Some((
                StatusCode::NOT_FOUND,
                "That invite has reached its use limit.",
            )));
        }
    }
    Ok(None)
}

/// POST `/api/guilds/:guildId/invite`: share the current code or rotate it.
pub(crate) async fn share(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Err(response) = require_guild(&pool, &guild_id, &user_id, "createInvite").await {
        return response;
    }
    if js_truthy(body.get("rotate")) {
        let manage = match require_guild(&pool, &guild_id, &user_id, "manageGuild").await {
            Ok(access) => access,
            Err(response) => return response,
        };
        if let Err(response) = require_admin_2fa(&pool, &guild_id, &user_id, &manage).await {
            return response;
        }
        if let Err(db_error) = sqlx::query("DELETE FROM invites WHERE guild_id = $1")
            .bind(&guild_id)
            .execute(&pool)
            .await
        {
            return db_fail(db_error, "invite rotate delete");
        }
        let rotated = match new_invite(&pool, &guild_id, &user_id, None, None, now_ms()).await {
            Ok(code) => code,
            Err(db_error) => return db_fail(db_error, "invite rotate insert"),
        };
        return Json(json!({ "code": rotated })).into_response();
    }
    let existing: Result<Option<String>, sqlx::Error> = sqlx::query_scalar(
        "SELECT code FROM invites WHERE guild_id = $1 ORDER BY created_at LIMIT 1",
    )
    .bind(&guild_id)
    .fetch_optional(&pool)
    .await;
    let code = match existing {
        Ok(Some(code)) => code,
        Ok(None) => match new_invite(&pool, &guild_id, &user_id, None, None, now_ms()).await {
            Ok(code) => code,
            Err(db_error) => return db_fail(db_error, "invite insert"),
        },
        Err(db_error) => return db_fail(db_error, "invite lookup"),
    };
    Json(json!({ "code": code })).into_response()
}

/// POST `/api/guilds/:guildId/invites`: make a code with a use limit or end
/// time. A plain code stays unlimited.
pub(crate) async fn create_limited(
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
    if !take_rate_limit(&format!("invite-create:{user_id}"), 30, 60 * 60_000, at) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many invites. Try again later.",
        );
    }
    if let Err(response) = require_guild(&pool, &guild_id, &user_id, "createInvite").await {
        return response;
    }
    let max_raw = match body.get("maxUses") {
        None => 0.0,
        Some(value) => js_number(value).unwrap_or(f64::NAN),
    };
    if !max_raw.is_finite() || max_raw.fract() != 0.0 || !(0.0..=1000.0).contains(&max_raw) {
        return error(StatusCode::BAD_REQUEST, "Use a limit from 0 to 1000.");
    }
    let expires_raw = match body.get("expiresInHours") {
        None => 0.0,
        Some(value) => js_number(value).unwrap_or(f64::NAN),
    };
    if !expires_raw.is_finite() || !(0.0..=720.0).contains(&expires_raw) {
        return error(
            StatusCode::BAD_REQUEST,
            "Use an end time from 0 to 720 hours.",
        );
    }
    let max_uses = if max_raw > 0.0 {
        Some(max_raw as i32)
    } else {
        None
    };
    let expires_at = if expires_raw > 0.0 {
        Some(at as i64 + (expires_raw * 3_600_000.0).round() as i64)
    } else {
        None
    };
    let code = match new_invite(&pool, &guild_id, &user_id, max_uses, expires_at, at).await {
        Ok(code) => code,
        Err(db_error) => return db_fail(db_error, "limited invite insert"),
    };
    let created_at = now_ms() as i64;
    (
        StatusCode::CREATED,
        Json(json!({
            "invite": {
                "code": code,
                "uses": 0,
                "maxUses": max_uses,
                "expiresAt": expires_at,
                "createdAt": created_at,
            }
        })),
    )
        .into_response()
}

/// GET `/api/invites/:code`: preview for the join dialog.
pub(crate) async fn preview(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Path(code): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    let ip = client_ip(&headers, Some(peer.ip().to_string()));
    if !take_rate_limit(&format!("invite-lookup:{ip}"), 60, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let invite = match load_invite(&pool, &code.to_lowercase()).await {
        Ok(Some(invite)) => invite,
        Ok(None) => return error(StatusCode::NOT_FOUND, "That invite is not valid."),
        Err(db_error) => return db_fail(db_error, "invite lookup"),
    };
    match invite_error(&pool, &invite, at).await {
        Ok(Some((status, message))) => return error(status, message),
        Ok(None) => {}
        Err(db_error) => return db_fail(db_error, "invite check"),
    }
    let banned: Option<i32> =
        match sqlx::query_scalar("SELECT 1 FROM guild_bans WHERE guild_id = $1 AND user_id = $2")
            .bind(&invite.guild_id)
            .bind(&user_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "invite ban lookup"),
        };
    let guild: Option<(String, String, String, Option<String>)> = match sqlx::query_as(
        "SELECT id, name, icon_color, icon_media_id FROM guilds WHERE id = $1",
    )
    .bind(&invite.guild_id)
    .fetch_optional(&pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "invite guild lookup"),
    };
    let Some((guild_id, name, icon_color, icon_media_id)) = guild else {
        return error(StatusCode::NOT_FOUND, "That invite is not valid.");
    };
    let count: i64 =
        match sqlx::query_scalar("SELECT COUNT(*) FROM guild_members WHERE guild_id = $1")
            .bind(&guild_id)
            .fetch_one(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "invite member count"),
        };
    let already: Option<i32> = match sqlx::query_scalar(
        "SELECT 1 FROM guild_members WHERE guild_id = $1 AND user_id = $2",
    )
    .bind(&guild_id)
    .bind(&user_id)
    .fetch_optional(&pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "invite membership lookup"),
    };
    let icon_url = crate::account::media_url(icon_media_id);
    Json(json!({
        "guild": {
            "id": guild_id,
            "name": name,
            "iconColor": icon_color,
            "iconUrl": icon_url,
            "memberCount": count,
        },
        "alreadyMember": already.is_some(),
        "banned": banned.is_some(),
    }))
    .into_response()
}

/// Node `announceJoin`: the welcome message written when someone joins.
async fn announce_join(pool: &PgPool, guild_id: &str, user_id: &str) -> Result<(), sqlx::Error> {
    let guild = sqlx::query("SELECT welcome_channel_id, welcome_message FROM guilds WHERE id = $1")
        .bind(guild_id)
        .fetch_optional(pool)
        .await?;
    let Some(guild) = guild else {
        return Ok(());
    };
    let welcome_channel_id: Option<String> = guild.try_get("welcome_channel_id")?;
    let welcome_message: Option<String> = guild.try_get("welcome_message")?;
    let mut channel_id: Option<String> = None;
    if let Some(wanted) = welcome_channel_id.filter(|value| !value.is_empty()) {
        channel_id = sqlx::query_scalar(
            "SELECT id FROM channels WHERE id = $1 AND guild_id = $2 AND type = 'text'",
        )
        .bind(&wanted)
        .bind(guild_id)
        .fetch_optional(pool)
        .await?;
    }
    if channel_id.is_none() {
        channel_id = sqlx::query_scalar(
            "SELECT id FROM channels
              WHERE guild_id = $1 AND type = 'text'
              ORDER BY (lower(name) = 'welcome') DESC, (lower(name) = 'general') DESC, position ASC
              LIMIT 1",
        )
        .bind(guild_id)
        .fetch_optional(pool)
        .await?;
    }
    let Some(channel_id) = channel_id else {
        return Ok(());
    };
    let user: Option<(String, String, String)> =
        sqlx::query_as("SELECT username, display_name, avatar_color FROM users WHERE id = $1")
            .bind(user_id)
            .fetch_optional(pool)
            .await?;
    let Some((_username, _display_name, _avatar_color)) = user else {
        return Ok(());
    };
    let raw = welcome_message.unwrap_or_default();
    let sliced = truncate_utf16(js_trim(&raw), 200);
    let content = if sliced.is_empty() {
        "joined the server. Say hello!".to_string()
    } else {
        sliced
    };
    let id = Uuid::new_v4().to_string();
    let time = now_ms() as i64;
    sqlx::query(
        "INSERT INTO messages (id, channel_id, author_id, content, created_at)
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(&id)
    .bind(&channel_id)
    .bind(user_id)
    .bind(&content)
    .bind(time)
    .execute(pool)
    .await?;
    Ok(())
}

/// POST `/api/invites/:code`: join a server through a code.
pub(crate) async fn join(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Path(code): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("join:{user_id}"), 10, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let invite = match load_invite(&pool, &code.to_lowercase()).await {
        Ok(Some(invite)) => invite,
        Ok(None) => return error(StatusCode::NOT_FOUND, "That invite is not valid."),
        Err(db_error) => return db_fail(db_error, "invite lookup"),
    };
    match invite_error(&pool, &invite, at).await {
        Ok(Some((status, message))) => return error(status, message),
        Ok(None) => {}
        Err(db_error) => return db_fail(db_error, "invite check"),
    }
    let banned: Option<i32> =
        match sqlx::query_scalar("SELECT 1 FROM guild_bans WHERE guild_id = $1 AND user_id = $2")
            .bind(&invite.guild_id)
            .bind(&user_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "invite ban lookup"),
        };
    if banned.is_some() {
        return error(StatusCode::FORBIDDEN, "You are banned from this server.");
    }
    let already: Option<i32> = match sqlx::query_scalar(
        "SELECT 1 FROM guild_members WHERE guild_id = $1 AND user_id = $2",
    )
    .bind(&invite.guild_id)
    .bind(&user_id)
    .fetch_optional(&pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "invite membership lookup"),
    };
    if already.is_none() {
        let join_ip = client_ip(&headers, Some(peer.ip().to_string()));
        if !take_rate_limit(&format!("join-guild:{}", invite.guild_id), 60, 60_000, at)
            || !take_rate_limit(
                &format!("join-guild-ip:{}:{join_ip}", invite.guild_id),
                25,
                10 * 60_000,
                at,
            )
        {
            return error(
                StatusCode::TOO_MANY_REQUESTS,
                "This server is taking a short break from new people.",
            );
        }
    }

    let joined = match join_transaction(&pool, &invite, &user_id, at).await {
        Ok(Ok(joined)) => joined,
        Ok(Err((status, message))) => return error(status, message),
        Err(db_error) => return db_fail(db_error, "invite join"),
    };
    if joined {
        crate::insights::bump(&pool, "join", 1).await;
        if let Err(db_error) = announce_join(&pool, &invite.guild_id, &user_id).await {
            tracing::warn!(%db_error, "welcome message write failed");
        }
    }
    let guild = match guild_payload(&pool, &invite.guild_id, &user_id).await {
        Ok(Some(guild)) => guild,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Server not found."),
        Err(db_error) => return db_fail(db_error, "guild payload"),
    };
    if joined {
        crate::realtime_bridge::broadcast_guild(
            &state,
            &invite.guild_id,
            json!({"type": "guild:members", "guildId": &invite.guild_id}),
            None,
        )
        .await;
        crate::realtime_bridge::send_to_user(
            &state,
            &user_id,
            &json!({"type": "guild:join", "guild": &guild}),
        );
    }
    Json(json!({ "guild": guild })).into_response()
}

async fn join_transaction(
    pool: &PgPool,
    invite: &InviteRow,
    user_id: &str,
    at: u64,
) -> Result<Result<bool, (StatusCode, &'static str)>, sqlx::Error> {
    let mut tx = pool.begin().await?;
    let existing: Option<i32> =
        sqlx::query_scalar("SELECT 1 FROM guild_members WHERE guild_id = $1 AND user_id = $2")
            .bind(&invite.guild_id)
            .bind(user_id)
            .fetch_optional(&mut *tx)
            .await?;
    if existing.is_some() {
        tx.commit().await?;
        return Ok(Ok(false));
    }
    let locked: Option<Option<i32>> =
        sqlx::query_scalar("SELECT max_uses FROM invites WHERE code = $1 FOR UPDATE")
            .bind(&invite.code)
            .fetch_optional(&mut *tx)
            .await?;
    if let Some(max_uses) = locked.flatten().filter(|value| *value != 0) {
        let used: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM invite_uses WHERE code = $1")
            .bind(&invite.code)
            .fetch_one(&mut *tx)
            .await?;
        if used >= max_uses as i64 {
            return Ok(Err((
                StatusCode::NOT_FOUND,
                "This invite has reached its use limit.",
            )));
        }
    }
    sqlx::query(
        "INSERT INTO guild_members (guild_id, user_id, role, joined_at)
         VALUES ($1, $2, 'member', $3)",
    )
    .bind(&invite.guild_id)
    .bind(user_id)
    .bind(at as i64)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "INSERT INTO invite_uses (code, guild_id, user_id, created_at)
         VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
    )
    .bind(&invite.code)
    .bind(&invite.guild_id)
    .bind(user_id)
    .bind(at as i64)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Ok(true))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invite_code_is_sixteen_hex_characters() {
        let code = random_code();
        assert_eq!(code.len(), 16);
        assert!(code.chars().all(|ch| ch.is_ascii_hexdigit()));
    }
}
