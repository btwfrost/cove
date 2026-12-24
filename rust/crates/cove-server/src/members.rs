//! Guild member moderation, bans, audit log and ownership transfer, ported
//! from Node `routes/guilds/members.mjs` and `api/members.mjs`. Realtime
//! broadcasts, voice evictions and permission caches stay in the Node hub.

use crate::access::{
    account_totp_enabled, admin_needs_two_factor, guild_access, permissions_for, signed_user,
    Access,
};
use crate::auth::{error, public_user, take_rate_limit};
use crate::guild::{audit_log, db_fail, guild_payload, require_admin_2fa, require_guild};
use crate::media::query_value;
use crate::names::clean_nickname;
use crate::perms::{names_from_bits, ROLE_ADMIN, ROLE_MEMBER, ROLE_OWNER};
use crate::preferences::{js_number, number_from_string};
use crate::util::{clean_text, js_string_value, js_trim};
use crate::{now_ms, AppState};
use axum::extract::{Path, RawQuery, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Map, Value};
use sqlx::{PgPool, Row};

const TIMEOUT_CHOICES: [i64; 6] = [0, 60, 300, 1440, 10080, 40320];

fn assignable_role(value: &str) -> Option<&'static str> {
    match value {
        ROLE_ADMIN => Some(ROLE_ADMIN),
        ROLE_MEMBER => Some(ROLE_MEMBER),
        _ => None,
    }
}

type MembershipRow = (String, bool);

async fn membership(
    pool: &PgPool,
    guild_id: &str,
    user_id: &str,
) -> Result<Option<MembershipRow>, sqlx::Error> {
    sqlx::query_as(
        "SELECT role, pending_review FROM guild_members WHERE guild_id = $1 AND user_id = $2",
    )
    .bind(guild_id)
    .bind(user_id)
    .fetch_optional(pool)
    .await
}

/// Builds the Node `memberPayload` answer for one guild member.
async fn member_payload(
    pool: &PgPool,
    guild_id: &str,
    user_id: &str,
    bits: Option<i64>,
    include_timeout: bool,
) -> Result<Option<Value>, sqlx::Error> {
    let sql = if include_timeout {
        "SELECT u.*, m.role, m.nickname, t.until AS timeout_until
           FROM guild_members m
           JOIN users u ON u.id = m.user_id
           LEFT JOIN guild_timeouts t
             ON t.guild_id = m.guild_id AND t.user_id = m.user_id AND t.until > $3
          WHERE m.guild_id = $1 AND m.user_id = $2"
    } else {
        "SELECT u.*, m.role, m.nickname, NULL::bigint AS timeout_until
           FROM guild_members m
           JOIN users u ON u.id = m.user_id
          WHERE m.guild_id = $1 AND m.user_id = $2"
    };
    let mut query = sqlx::query(sql).bind(guild_id).bind(user_id);
    if include_timeout {
        query = query.bind(now_ms() as i64);
    }
    let Some(row) = query.fetch_optional(pool).await? else {
        return Ok(None);
    };
    let role: String = row.try_get("role")?;
    let role_ids: Vec<String> = sqlx::query_scalar(
        "SELECT role_id FROM guild_member_roles WHERE guild_id = $1 AND user_id = $2",
    )
    .bind(guild_id)
    .bind(user_id)
    .fetch_all(pool)
    .await?;
    let total = bits.unwrap_or_else(|| crate::perms::base_bits(&role));
    let public = public_user(&row)?;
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
    obj.insert("permissions".to_string(), json!(names_from_bits(total)));
    let last_seen: Option<i64> = row.try_get("last_seen")?;
    obj.insert("lastSeenAt".to_string(), json!(last_seen));
    let timeout_until: Option<i64> = row.try_get("timeout_until")?;
    obj.insert(
        "timeoutUntil".to_string(),
        json!(timeout_until.filter(|value| *value != 0)),
    );
    Ok(Some(Value::Object(obj)))
}

struct TargetInfo {
    display_name: String,
}

/// The Node `moderationTarget` check: rights, two-factor, self, missing,
/// owner and admin limits.
async fn moderation_target(
    pool: &PgPool,
    guild_id: &str,
    actor_id: &str,
    target_id: &str,
    permission: &str,
) -> Result<Result<(Access, TargetInfo), (StatusCode, &'static str)>, sqlx::Error> {
    let access = match guild_access(pool, guild_id, actor_id, permission).await? {
        Ok(access) => access,
        Err((status, message)) => return Ok(Err((status, message))),
    };
    let totp = account_totp_enabled(pool, actor_id).await?;
    if let Some(message) = admin_needs_two_factor(pool, guild_id, &access, totp).await? {
        return Ok(Err((StatusCode::FORBIDDEN, message)));
    }
    if target_id == actor_id {
        return Ok(Err((
            StatusCode::BAD_REQUEST,
            "You cannot moderate yourself.",
        )));
    }
    let target: Option<(String, String)> = sqlx::query_as(
        "SELECT m.role, u.display_name
           FROM guild_members m JOIN users u ON u.id = m.user_id
          WHERE m.guild_id = $1 AND m.user_id = $2",
    )
    .bind(guild_id)
    .bind(target_id)
    .fetch_optional(pool)
    .await?;
    let Some((role, display_name)) = target else {
        return Ok(Err((
            StatusCode::NOT_FOUND,
            "That person is not in this server.",
        )));
    };
    if role == ROLE_OWNER {
        return Ok(Err((
            StatusCode::BAD_REQUEST,
            "The owner cannot be moderated.",
        )));
    }
    if access.role != ROLE_OWNER && role != ROLE_MEMBER {
        return Ok(Err((
            StatusCode::FORBIDDEN,
            "Only the owner can moderate another admin.",
        )));
    }
    Ok(Ok((access, TargetInfo { display_name })))
}

/// PATCH `/api/guilds/:guildId/members/:userId/nickname`.
pub(crate) async fn set_nickname(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((guild_id, user_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, actor_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("nickname:{actor_id}"), 30, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    match membership(&pool, &guild_id, &actor_id).await {
        Ok(Some(_)) => {}
        Ok(None) => return error(StatusCode::NOT_FOUND, "Server not found."),
        Err(db_error) => return db_fail(db_error, "membership lookup"),
    }
    let target: Option<(String, String, Option<String>)> = match sqlx::query_as(
        "SELECT u.display_name, m.role, m.nickname
           FROM guild_members m JOIN users u ON u.id = m.user_id
          WHERE m.guild_id = $1 AND m.user_id = $2",
    )
    .bind(&guild_id)
    .bind(&user_id)
    .fetch_optional(&pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "target lookup"),
    };
    let Some((display_name, target_role, target_nickname)) = target else {
        return error(StatusCode::NOT_FOUND, "That person is not in this server.");
    };
    if user_id != actor_id {
        let access = match require_guild(&pool, &guild_id, &actor_id, "manageGuild").await {
            Ok(access) => access,
            Err(response) => return response,
        };
        if let Err(response) = require_admin_2fa(&pool, &guild_id, &actor_id, &access).await {
            return response;
        }
        if target_role == ROLE_OWNER {
            return error(
                StatusCode::FORBIDDEN,
                "Only the owner can change their own nickname.",
            );
        }
    }
    let nickname: Option<String> = match body.get("nickname") {
        None | Some(Value::Null) => None,
        Some(value) => {
            let text = js_string_value(Some(value));
            if js_trim(&text).is_empty() {
                None
            } else {
                let checked = match value {
                    Value::String(text) => clean_nickname(text),
                    _ => clean_nickname(""),
                };
                match checked {
                    Ok(name) => Some(name),
                    Err(message) => return error(StatusCode::BAD_REQUEST, &message),
                }
            }
        }
    };
    if let Err(db_error) =
        sqlx::query("UPDATE guild_members SET nickname = $1 WHERE guild_id = $2 AND user_id = $3")
            .bind(nickname.as_deref())
            .bind(&guild_id)
            .bind(&user_id)
            .execute(&pool)
            .await
    {
        return db_fail(db_error, "nickname update");
    }
    let audit_name = nickname
        .clone()
        .or_else(|| target_nickname.clone().filter(|value| !value.is_empty()))
        .unwrap_or_else(|| display_name.clone());
    let note = match &nickname {
        Some(name) => format!("Nickname set to {name}"),
        None => "Nickname cleared".to_string(),
    };
    audit_log(
        &pool,
        &guild_id,
        &actor_id,
        "nickname_update",
        Some(&user_id),
        Some(&audit_name),
        Some(&note),
    )
    .await;
    crate::realtime_bridge::broadcast_guild(
        &state,
        &guild_id,
        json!({
            "type": "guild:members",
            "guildId": &guild_id,
            "userId": &user_id,
            "nickname": true,
        }),
        None,
    )
    .await;
    let bits = permissions_for(&pool, &guild_id, &user_id)
        .await
        .map(|access| access.map(|value| value.bits));
    let bits = match bits {
        Ok(bits) => bits,
        Err(db_error) => return db_fail(db_error, "member permission lookup"),
    };
    let member = match member_payload(&pool, &guild_id, &user_id, bits, true).await {
        Ok(Some(member)) => member,
        Ok(None) => return error(StatusCode::NOT_FOUND, "That person is not in this server."),
        Err(db_error) => return db_fail(db_error, "member payload"),
    };
    Json(json!({ "ok": true, "nickname": nickname, "member": member })).into_response()
}

/// PATCH `/api/guilds/:guildId/members/:userId`: set the base role.
pub(crate) async fn set_role(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((guild_id, user_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, actor_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Err(response) = require_guild(&pool, &guild_id, &actor_id, "manageRoles").await {
        return response;
    }
    let role_raw = js_string_value(body.get("role"));
    let Some(role) = assignable_role(&role_raw) else {
        return error(StatusCode::BAD_REQUEST, "Pick admin or member.");
    };
    if user_id == actor_id {
        return error(StatusCode::BAD_REQUEST, "You cannot change your own role.");
    }
    let target = match membership(&pool, &guild_id, &user_id).await {
        Ok(Some(target)) => target,
        Ok(None) => return error(StatusCode::NOT_FOUND, "That person is not in this server."),
        Err(db_error) => return db_fail(db_error, "target membership lookup"),
    };
    if target.0 == ROLE_OWNER {
        return error(
            StatusCode::BAD_REQUEST,
            "The owner keeps that role. Transfer ownership instead.",
        );
    }
    let target_bot: Option<bool> =
        match sqlx::query_scalar("SELECT is_bot FROM users WHERE id = $1")
            .bind(&user_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "target bot lookup"),
        };
    if target_bot == Some(true) && role == ROLE_ADMIN {
        return error(
            StatusCode::BAD_REQUEST,
            "A bot cannot be an admin. Keep bots as members.",
        );
    }
    let changed = async {
        let mut tx = pool.begin().await?;
        sqlx::query("SELECT 1 FROM guild_members WHERE guild_id = $1 AND user_id = $2 FOR UPDATE")
            .bind(&guild_id)
            .bind(&user_id)
            .fetch_optional(&mut *tx)
            .await?;
        sqlx::query(
            "UPDATE guild_members SET role = $1, pending_review = FALSE
              WHERE guild_id = $2 AND user_id = $3",
        )
        .bind(role)
        .bind(&guild_id)
        .bind(&user_id)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "DELETE FROM guild_review_requests
              WHERE guild_id = $1 AND user_id = $2 AND status = 'pending'",
        )
        .bind(&guild_id)
        .bind(&user_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await
    }
    .await;
    if let Err(db_error) = changed {
        return db_fail(db_error, "role change transaction");
    }
    let named: Option<String> =
        match sqlx::query_scalar("SELECT display_name FROM users WHERE id = $1")
            .bind(&user_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "target name lookup"),
        };
    let note = format!("{} to {}", target.0, role);
    audit_log(
        &pool,
        &guild_id,
        &actor_id,
        "role_update",
        Some(&user_id),
        named.as_deref(),
        Some(&note),
    )
    .await;
    crate::realtime_bridge::evict_denied_voice(&state, &pool, &guild_id, None, Some(&user_id))
        .await;
    crate::realtime_bridge::broadcast_guild(
        &state,
        &guild_id,
        json!({
            "type": "guild:members",
            "guildId": &guild_id,
            "roleChange": true,
            "userId": &user_id,
        }),
        None,
    )
    .await;
    let bits = match permissions_for(&pool, &guild_id, &user_id).await {
        Ok(value) => value.map(|access| access.bits),
        Err(db_error) => return db_fail(db_error, "member permission lookup"),
    };
    let member = match member_payload(&pool, &guild_id, &user_id, bits, false).await {
        Ok(Some(member)) => member,
        Ok(None) => return error(StatusCode::NOT_FOUND, "That person is not in this server."),
        Err(db_error) => return db_fail(db_error, "member payload"),
    };
    Json(json!({ "ok": true, "member": member })).into_response()
}

/// DELETE `/api/guilds/:guildId/members/:userId`: kick.
pub(crate) async fn kick(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((guild_id, user_id)): Path<(String, String)>,
) -> Response {
    let (pool, actor_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let access = match require_guild(&pool, &guild_id, &actor_id, "kickMembers").await {
        Ok(access) => access,
        Err(response) => return response,
    };
    if let Err(response) = require_admin_2fa(&pool, &guild_id, &actor_id, &access).await {
        return response;
    }
    let target = match membership(&pool, &guild_id, &user_id).await {
        Ok(Some(target)) => target,
        Ok(None) => return error(StatusCode::NOT_FOUND, "That person is not in this server."),
        Err(db_error) => return db_fail(db_error, "target membership lookup"),
    };
    if target.0 == ROLE_OWNER {
        return error(
            StatusCode::BAD_REQUEST,
            "The owner cannot be removed. Transfer ownership first.",
        );
    }
    if user_id == actor_id {
        return error(
            StatusCode::BAD_REQUEST,
            "Use Leave to exit a server yourself.",
        );
    }
    if access.role == ROLE_ADMIN && target.0 != ROLE_MEMBER {
        return error(
            StatusCode::FORBIDDEN,
            "Only the owner can remove another admin.",
        );
    }
    let named: Option<String> =
        match sqlx::query_scalar("SELECT display_name FROM users WHERE id = $1")
            .bind(&user_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "target name lookup"),
        };
    let captured = crate::realtime_bridge::capture_guild_voice(&state, &pool, &guild_id).await;
    if let Err(db_error) =
        sqlx::query("DELETE FROM guild_members WHERE guild_id = $1 AND user_id = $2")
            .bind(&guild_id)
            .bind(&user_id)
            .execute(&pool)
            .await
    {
        return db_fail(db_error, "member kick");
    }
    audit_log(
        &pool,
        &guild_id,
        &actor_id,
        "kick",
        Some(&user_id),
        named.as_deref(),
        None,
    )
    .await;
    // Node `afterMembershipChange` clears made roles for a removed member.
    if let Err(db_error) =
        sqlx::query("DELETE FROM guild_member_roles WHERE guild_id = $1 AND user_id = $2")
            .bind(&guild_id)
            .bind(&user_id)
            .execute(&pool)
            .await
    {
        return db_fail(db_error, "member role cleanup");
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
    crate::realtime_bridge::send_to_user(
        &state,
        &user_id,
        &json!({"type": "guild:removed", "guildId": &guild_id}),
    );
    Json(json!({ "ok": true })).into_response()
}

/// PATCH `/api/guilds/:guildId/members/:userId/timeout`.
pub(crate) async fn timeout(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((guild_id, user_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, actor_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("moderate:{actor_id}"), 60, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let (_, target) =
        match moderation_target(&pool, &guild_id, &actor_id, &user_id, "timeoutMembers").await {
            Ok(Ok(found)) => found,
            Ok(Err((status, message))) => return error(status, message),
            Err(db_error) => return db_fail(db_error, "moderation target"),
        };
    let minutes_raw = match body.get("minutes") {
        None => f64::NAN,
        Some(value) => js_number(value).unwrap_or(f64::NAN),
    };
    let Some(minutes) = TIMEOUT_CHOICES
        .iter()
        .copied()
        .find(|choice| minutes_raw == *choice as f64)
    else {
        return error(
            StatusCode::BAD_REQUEST,
            "Pick 1 hour, 5 hours, 1 day, 1 week or 4 weeks.",
        );
    };
    let until = if minutes == 0 {
        None
    } else {
        Some(at as i64 + minutes * 60_000)
    };
    let changed = async {
        let mut tx = pool.begin().await?;
        sqlx::query("SELECT 1 FROM guild_members WHERE guild_id = $1 AND user_id = $2 FOR UPDATE")
            .bind(&guild_id)
            .bind(&user_id)
            .fetch_optional(&mut *tx)
            .await?;
        if let Some(until) = until {
            sqlx::query(
                "INSERT INTO guild_timeouts (guild_id, user_id, until, moderator_id, created_at)
                 VALUES ($1, $2, $3, $4, $5)
                 ON CONFLICT (guild_id, user_id) DO UPDATE SET
                   until = $3, moderator_id = $4, created_at = $5",
            )
            .bind(&guild_id)
            .bind(&user_id)
            .bind(until)
            .bind(&actor_id)
            .bind(at as i64)
            .execute(&mut *tx)
            .await?;
        } else {
            sqlx::query("DELETE FROM guild_timeouts WHERE guild_id = $1 AND user_id = $2")
                .bind(&guild_id)
                .bind(&user_id)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await
    }
    .await;
    if let Err(db_error) = changed {
        return db_fail(db_error, "timeout transaction");
    }
    if until.is_some() {
        crate::realtime_bridge::evict_user_from_guild_voice(&state, &pool, &guild_id, &user_id)
            .await;
    }
    let reason = match body.get("reason") {
        Some(Value::String(text)) => {
            let cleaned = clean_text(text, 200);
            if cleaned.is_empty() {
                None
            } else {
                Some(cleaned)
            }
        }
        _ => None,
    };
    let action = if minutes == 0 {
        "timeout_clear"
    } else {
        "timeout"
    };
    let note = if minutes == 0 {
        None
    } else {
        Some(
            reason
                .clone()
                .unwrap_or_else(|| format!("{minutes} minutes")),
        )
    };
    audit_log(
        &pool,
        &guild_id,
        &actor_id,
        action,
        Some(&user_id),
        Some(&target.display_name),
        note.as_deref(),
    )
    .await;
    crate::realtime_bridge::broadcast_guild(
        &state,
        &guild_id,
        json!({"type": "guild:members", "guildId": &guild_id}),
        None,
    )
    .await;
    Json(json!({ "ok": true, "timeoutUntil": until })).into_response()
}

/// GET `/api/guilds/:guildId/bans`.
pub(crate) async fn list_bans(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Err(response) = require_guild(&pool, &guild_id, &user_id, "banMembers").await {
        return response;
    }
    type BanRow = (
        String,
        Option<String>,
        i64,
        Option<String>,
        String,
        String,
        String,
        Option<String>,
        Option<String>,
    );
    let rows: Result<Vec<BanRow>, sqlx::Error> = sqlx::query_as(
        "SELECT b.user_id, b.reason, b.created_at, b.banned_by,
                u.username, u.display_name, u.avatar_color, u.avatar_media_id,
                actor.display_name AS actor_name
           FROM guild_bans b
           JOIN users u ON u.id = b.user_id
           LEFT JOIN users actor ON actor.id = b.banned_by
          WHERE b.guild_id = $1
          ORDER BY b.created_at DESC LIMIT 100",
    )
    .bind(&guild_id)
    .fetch_all(&pool)
    .await;
    let rows = match rows {
        Ok(rows) => rows,
        Err(db_error) => return db_fail(db_error, "ban list"),
    };
    let bans: Vec<Value> = rows
        .into_iter()
        .map(
            |(
                user_id,
                reason,
                created_at,
                _banned_by,
                username,
                display_name,
                avatar_color,
                avatar_media_id,
                actor_name,
            )| {
                json!({
                    "userId": user_id,
                    "username": username,
                    "displayName": display_name,
                    "avatarColor": avatar_color,
                    "avatarUrl": crate::account::media_url(avatar_media_id),
                    "reason": reason,
                    "bannedBy": actor_name,
                    "createdAt": created_at,
                })
            },
        )
        .collect();
    Json(json!({ "bans": bans })).into_response()
}

/// PUT `/api/guilds/:guildId/bans/:userId`.
pub(crate) async fn ban(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((guild_id, user_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, actor_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("moderate:{actor_id}"), 60, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let (_, target) =
        match moderation_target(&pool, &guild_id, &actor_id, &user_id, "banMembers").await {
            Ok(Ok(found)) => found,
            Ok(Err((status, message))) => return error(status, message),
            Err(db_error) => return db_fail(db_error, "moderation target"),
        };
    let reason = match body.get("reason") {
        Some(Value::String(text)) => {
            let cleaned = clean_text(text, 300);
            if cleaned.is_empty() {
                None
            } else {
                Some(cleaned)
            }
        }
        _ => None,
    };
    let captured = crate::realtime_bridge::capture_guild_voice(&state, &pool, &guild_id).await;
    let banned = async {
        sqlx::query(
            "INSERT INTO guild_bans (guild_id, user_id, banned_by, reason, created_at)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (guild_id, user_id) DO UPDATE SET
               banned_by = $3, reason = $4, created_at = $5",
        )
        .bind(&guild_id)
        .bind(&user_id)
        .bind(&actor_id)
        .bind(reason.as_deref())
        .bind(at as i64)
        .execute(&pool)
        .await?;
        sqlx::query("DELETE FROM guild_members WHERE guild_id = $1 AND user_id = $2")
            .bind(&guild_id)
            .bind(&user_id)
            .execute(&pool)
            .await?;
        sqlx::query("DELETE FROM guild_timeouts WHERE guild_id = $1 AND user_id = $2")
            .bind(&guild_id)
            .bind(&user_id)
            .execute(&pool)
            .await?;
        Ok::<(), sqlx::Error>(())
    }
    .await;
    if let Err(db_error) = banned {
        return db_fail(db_error, "ban write");
    }
    audit_log(
        &pool,
        &guild_id,
        &actor_id,
        "ban",
        Some(&user_id),
        Some(&target.display_name),
        reason.as_deref(),
    )
    .await;
    if let Err(db_error) =
        sqlx::query("DELETE FROM guild_member_roles WHERE guild_id = $1 AND user_id = $2")
            .bind(&guild_id)
            .bind(&user_id)
            .execute(&pool)
            .await
    {
        return db_fail(db_error, "banned member role cleanup");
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
    crate::realtime_bridge::send_to_user(
        &state,
        &user_id,
        &json!({"type": "guild:removed", "guildId": &guild_id}),
    );
    Json(json!({ "ok": true })).into_response()
}

/// DELETE `/api/guilds/:guildId/bans/:userId`.
pub(crate) async fn unban(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((guild_id, user_id)): Path<(String, String)>,
) -> Response {
    let (pool, actor_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("moderate:{actor_id}"), 60, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let access = match require_guild(&pool, &guild_id, &actor_id, "banMembers").await {
        Ok(access) => access,
        Err(response) => return response,
    };
    if let Err(response) = require_admin_2fa(&pool, &guild_id, &actor_id, &access).await {
        return response;
    }
    let row: Option<(String, String)> = match sqlx::query_as(
        "SELECT b.user_id, u.display_name
           FROM guild_bans b
           JOIN users u ON u.id = b.user_id
          WHERE b.guild_id = $1 AND b.user_id = $2",
    )
    .bind(&guild_id)
    .bind(&user_id)
    .fetch_optional(&pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "ban lookup"),
    };
    let Some((_, display_name)) = row else {
        return error(StatusCode::NOT_FOUND, "That person is not banned.");
    };
    if let Err(db_error) =
        sqlx::query("DELETE FROM guild_bans WHERE guild_id = $1 AND user_id = $2")
            .bind(&guild_id)
            .bind(&user_id)
            .execute(&pool)
            .await
    {
        return db_fail(db_error, "ban delete");
    }
    audit_log(
        &pool,
        &guild_id,
        &actor_id,
        "unban",
        Some(&user_id),
        Some(&display_name),
        None,
    )
    .await;
    Json(json!({ "ok": true })).into_response()
}

/// GET `/api/guilds/:guildId/audit`.
pub(crate) async fn audit(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
    RawQuery(query): RawQuery,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Err(response) = require_guild(&pool, &guild_id, &user_id, "manageGuild").await {
        return response;
    }
    let query = query.unwrap_or_default();
    let before = query_value(&query, "before")
        .map(|raw| number_from_string(&raw).unwrap_or(f64::NAN))
        .unwrap_or(f64::NAN);
    let use_before = before.is_finite() && before > 0.0;
    type AuditRow = (
        String,
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        i64,
    );
    let rows: Result<Vec<AuditRow>, sqlx::Error> = if use_before {
        sqlx::query_as(
            "SELECT a.id, a.action, a.actor_id, a.target_id, a.target_name, a.note,
                    u.display_name AS actor_name, a.created_at
               FROM guild_audit a
               LEFT JOIN users u ON u.id = a.actor_id
              WHERE a.guild_id = $1 AND a.created_at < $2::double precision
              ORDER BY a.created_at DESC LIMIT 100",
        )
        .bind(&guild_id)
        .bind(before)
        .fetch_all(&pool)
        .await
    } else {
        sqlx::query_as(
            "SELECT a.id, a.action, a.actor_id, a.target_id, a.target_name, a.note,
                    u.display_name AS actor_name, a.created_at
               FROM guild_audit a
               LEFT JOIN users u ON u.id = a.actor_id
              WHERE a.guild_id = $1
              ORDER BY a.created_at DESC LIMIT 100",
        )
        .bind(&guild_id)
        .fetch_all(&pool)
        .await
    };
    let rows = match rows {
        Ok(rows) => rows,
        Err(db_error) => return db_fail(db_error, "audit list"),
    };
    let entries: Vec<Value> = rows
        .into_iter()
        .map(
            |(id, action, actor_id, target_id, target_name, note, actor_name, created_at)| {
                let target = target_name
                    .as_ref()
                    .filter(|value| !value.is_empty())
                    .map(|name| json!({ "id": target_id, "name": name }));
                json!({
                    "id": id,
                    "action": action,
                    "actor": {
                        "id": actor_id,
                        "name": actor_name.unwrap_or_else(|| "Someone".to_string()),
                    },
                    "target": target,
                    "note": note,
                    "createdAt": created_at,
                })
            },
        )
        .collect();
    Json(json!({ "entries": entries })).into_response()
}

/// POST `/api/guilds/:guildId/transfer`.
pub(crate) async fn transfer(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, actor_id) = match signed_user(&state, &headers).await {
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
    if owner != actor_id {
        return error(
            StatusCode::FORBIDDEN,
            "Only the owner can hand over this server.",
        );
    }
    let user_id = js_string_value(body.get("userId"));
    if user_id == actor_id {
        return error(StatusCode::BAD_REQUEST, "You already own this server.");
    }
    match membership(&pool, &guild_id, &user_id).await {
        Ok(Some(_)) => {}
        Ok(None) => {
            return error(
                StatusCode::BAD_REQUEST,
                "Pick someone who is in this server.",
            )
        }
        Err(db_error) => return db_fail(db_error, "transfer target lookup"),
    }
    let target_user: Option<(bool, String)> =
        match sqlx::query_as("SELECT is_bot, display_name FROM users WHERE id = $1")
            .bind(&user_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "transfer user lookup"),
        };
    if target_user.as_ref().map(|value| value.0) == Some(true) {
        return error(StatusCode::BAD_REQUEST, "A bot cannot own a server.");
    }
    let changed = async {
        let mut tx = pool.begin().await?;
        sqlx::query(
            "UPDATE guild_members SET role = $1, pending_review = FALSE
              WHERE guild_id = $2 AND user_id = $3",
        )
        .bind(ROLE_ADMIN)
        .bind(&guild_id)
        .bind(&actor_id)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "UPDATE guild_members SET role = $1, pending_review = FALSE
              WHERE guild_id = $2 AND user_id = $3",
        )
        .bind(ROLE_OWNER)
        .bind(&guild_id)
        .bind(&user_id)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "DELETE FROM guild_review_requests
              WHERE guild_id = $1 AND status = 'pending' AND user_id IN ($2, $3)",
        )
        .bind(&guild_id)
        .bind(&actor_id)
        .bind(&user_id)
        .execute(&mut *tx)
        .await?;
        sqlx::query("UPDATE guilds SET owner_id = $1 WHERE id = $2")
            .bind(&user_id)
            .bind(&guild_id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await
    }
    .await;
    if let Err(db_error) = changed {
        return db_fail(db_error, "transfer transaction");
    }
    let display_name = target_user.as_ref().map(|value| value.1.clone());
    audit_log(
        &pool,
        &guild_id,
        &actor_id,
        "transfer",
        Some(&user_id),
        display_name.as_deref(),
        None,
    )
    .await;
    crate::realtime_bridge::evict_denied_voice(&state, &pool, &guild_id, None, None).await;
    let guild = match guild_payload(&pool, &guild_id, &actor_id).await {
        Ok(Some(guild)) => guild,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Server not found."),
        Err(db_error) => return db_fail(db_error, "guild payload"),
    };
    Json(json!({ "ok": true, "guild": guild })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn assignable_roles_match_node() {
        assert_eq!(assignable_role("admin"), Some("admin"));
        assert_eq!(assignable_role("member"), Some("member"));
        assert_eq!(assignable_role("owner"), None);
        assert_eq!(assignable_role("mods"), None);
    }
}
