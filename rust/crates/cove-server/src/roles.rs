//! Made-role routes, ported from Node `routes/guilds/roles.mjs` and
//! `api/roles.mjs`. Membership broadcasts stay in the Node hub.

use crate::access::{permissions_for, signed_user};
use crate::auth::error;
use crate::guild::{audit_log, db_fail, guild_payload, require_guild};
use crate::names::clean_role_name;
use crate::perms::{bits_from_names, names_from_bits, parse_permissions, role_color};
use crate::{now_ms, AppState};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use sqlx::PgPool;
use std::collections::HashSet;
use uuid::Uuid;

fn shape_role(
    id: &str,
    name: &str,
    color: &str,
    permissions: i32,
    position: i32,
    hoist: bool,
    member_count: usize,
) -> Value {
    json!({
        "id": id,
        "name": name,
        "color": color,
        "permissions": names_from_bits(permissions as i64),
        "position": position,
        "hoist": hoist,
        "memberCount": member_count,
    })
}

/// Unique JavaScript strings from a JSON array, in first-seen order.
fn unique_strings(items: &[Value]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in items {
        let value = crate::util::js_string_exact(item);
        if seen.insert(value.clone()) {
            out.push(value);
        }
    }
    out
}

/// GET `/api/guilds/:guildId/roles`.
pub(crate) async fn list(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    match permissions_for(&pool, &guild_id, &user_id).await {
        Ok(Some(_)) => {}
        Ok(None) => return error(StatusCode::NOT_FOUND, "Server not found."),
        Err(db_error) => return db_fail(db_error, "role permission lookup"),
    }
    let guild = match guild_payload(&pool, &guild_id, &user_id).await {
        Ok(Some(guild)) => guild,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Server not found."),
        Err(db_error) => return db_fail(db_error, "guild payload"),
    };
    Json(json!({ "roles": guild.get("roles").cloned().unwrap_or(Value::Null) })).into_response()
}

/// POST `/api/guilds/:guildId/roles`.
pub(crate) async fn create(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Err(response) = require_guild(&pool, &guild_id, &user_id, "manageRoles").await {
        return response;
    }
    let raw_name = match body.get("name") {
        Some(Value::String(text)) => text.clone(),
        _ => String::new(),
    };
    let name = match clean_role_name(&raw_name) {
        Ok(value) => value,
        Err(message) => return error(StatusCode::BAD_REQUEST, &message),
    };
    let names = match parse_permissions(body.get("permissions")) {
        Ok(names) => names,
        Err(bad) => {
            return error(
                StatusCode::BAD_REQUEST,
                &format!("A made role cannot have {bad}."),
            )
        }
    };
    let count: i64 =
        match sqlx::query_scalar("SELECT COUNT(*) FROM guild_roles WHERE guild_id = $1")
            .bind(&guild_id)
            .fetch_one(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "role count"),
        };
    if count >= 20 {
        return error(StatusCode::BAD_REQUEST, "A server can have 20 made roles.");
    }
    let top: i32 = match sqlx::query_scalar(
        "SELECT COALESCE(MAX(position), 100) FROM guild_roles WHERE guild_id = $1",
    )
    .bind(&guild_id)
    .fetch_one(&pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "role position"),
    };
    let id = Uuid::new_v4().to_string();
    let color = role_color(body.get("color"));
    let bits = bits_from_names(&names) as i32;
    let position = top + 10;
    let hoist = matches!(body.get("hoist"), Some(Value::Bool(true)));
    if let Err(db_error) = sqlx::query(
        "INSERT INTO guild_roles
           (id, guild_id, name, color, permissions, position, hoist, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    )
    .bind(&id)
    .bind(&guild_id)
    .bind(&name)
    .bind(&color)
    .bind(bits)
    .bind(position)
    .bind(hoist)
    .bind(now_ms() as i64)
    .execute(&pool)
    .await
    {
        return db_fail(db_error, "role create");
    }
    audit_log(
        &pool,
        &guild_id,
        &user_id,
        "role_create",
        Some(&id),
        Some(&name),
        None,
    )
    .await;
    crate::realtime_bridge::broadcast_guild(
        &state,
        &guild_id,
        json!({"type": "guild:members", "guildId": &guild_id}),
        None,
    )
    .await;
    (
        StatusCode::CREATED,
        Json(json!({ "role": shape_role(&id, &name, &color, bits, position, hoist, 0) })),
    )
        .into_response()
}

/// PUT `/api/guilds/:guildId/roles/order`.
pub(crate) async fn order(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Err(response) = require_guild(&pool, &guild_id, &user_id, "manageRoles").await {
        return response;
    }
    let Some(Value::Array(items)) = body.get("ids") else {
        return error(StatusCode::BAD_REQUEST, "Send the role order.");
    };
    let ids = unique_strings(items);
    let rows: Vec<String> =
        match sqlx::query_scalar("SELECT id FROM guild_roles WHERE guild_id = $1")
            .bind(&guild_id)
            .fetch_all(&pool)
            .await
        {
            Ok(rows) => rows,
            Err(db_error) => return db_fail(db_error, "role order lookup"),
        };
    if ids.len() != rows.len() || rows.iter().any(|row| !ids.contains(row)) {
        return error(StatusCode::BAD_REQUEST, "Send every made role once.");
    }
    let saved = save_role_order(&pool, &guild_id, &ids).await;
    if let Err(db_error) = saved {
        return db_fail(db_error, "role order save");
    }
    audit_log(
        &pool,
        &guild_id,
        &user_id,
        "role_order",
        None,
        None,
        Some(&format!("{} made roles", ids.len())),
    )
    .await;
    crate::realtime_bridge::evict_denied_voice(&state, &pool, &guild_id, None, None).await;
    crate::realtime_bridge::broadcast_guild(
        &state,
        &guild_id,
        json!({"type": "guild:members", "guildId": &guild_id, "roleChange": true}),
        None,
    )
    .await;
    Json(json!({ "ok": true, "ids": ids })).into_response()
}

async fn save_role_order(pool: &PgPool, guild_id: &str, ids: &[String]) -> Result<(), sqlx::Error> {
    let mut tx = pool.begin().await?;
    for (index, id) in ids.iter().enumerate() {
        let position = ((ids.len() - index) * 10) as i32;
        sqlx::query("UPDATE guild_roles SET position = $1 WHERE id = $2 AND guild_id = $3")
            .bind(position)
            .bind(id)
            .bind(guild_id)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await
}

/// PATCH `/api/guilds/:guildId/roles/:roleId`.
pub(crate) async fn update(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((guild_id, role_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Err(response) = require_guild(&pool, &guild_id, &user_id, "manageRoles").await {
        return response;
    }
    let row: Option<(String, String, i32, i32, bool)> = match sqlx::query_as(
        "SELECT name, color, permissions, position, hoist
           FROM guild_roles WHERE id = $1 AND guild_id = $2",
    )
    .bind(&role_id)
    .bind(&guild_id)
    .fetch_optional(&pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "role lookup"),
    };
    let Some((old_name, old_color, old_bits, position, old_hoist)) = row else {
        return error(StatusCode::NOT_FOUND, "That role is not in this server.");
    };

    let name = if let Some(value) = body.get("name") {
        let raw = match value {
            Value::String(text) => text.clone(),
            _ => String::new(),
        };
        match clean_role_name(&raw) {
            Ok(value) => value,
            Err(message) => return error(StatusCode::BAD_REQUEST, &message),
        }
    } else {
        old_name
    };
    let names = if let Some(value) = body.get("permissions") {
        match parse_permissions(Some(value)) {
            Ok(names) => names,
            Err(bad) => {
                return error(
                    StatusCode::BAD_REQUEST,
                    &format!("A made role cannot have {bad}."),
                )
            }
        }
    } else {
        names_from_bits(old_bits as i64)
            .into_iter()
            .map(str::to_string)
            .collect()
    };
    let color = match body.get("color") {
        Some(value) => role_color(Some(value)),
        None => old_color,
    };
    let hoist = match body.get("hoist") {
        Some(value) => matches!(value, Value::Bool(true)),
        None => old_hoist,
    };
    let bits = bits_from_names(&names) as i32;
    if let Err(db_error) = sqlx::query(
        "UPDATE guild_roles SET name = $1, color = $2, permissions = $3, hoist = $4 WHERE id = $5",
    )
    .bind(&name)
    .bind(&color)
    .bind(bits)
    .bind(hoist)
    .bind(&role_id)
    .execute(&pool)
    .await
    {
        return db_fail(db_error, "role update");
    }
    audit_log(
        &pool,
        &guild_id,
        &user_id,
        "role_edit",
        Some(&role_id),
        Some(&name),
        None,
    )
    .await;
    crate::realtime_bridge::evict_denied_voice(&state, &pool, &guild_id, None, None).await;
    crate::realtime_bridge::broadcast_guild(
        &state,
        &guild_id,
        json!({"type": "guild:members", "guildId": &guild_id, "roleChange": true}),
        None,
    )
    .await;
    let used: i64 = match sqlx::query_scalar(
        "SELECT COUNT(*) FROM guild_member_roles WHERE guild_id = $1 AND role_id = $2",
    )
    .bind(&guild_id)
    .bind(&role_id)
    .fetch_one(&pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "role member count"),
    };
    Json(json!({
        "role": shape_role(&role_id, &name, &color, bits, position, hoist, used as usize),
    }))
    .into_response()
}

/// DELETE `/api/guilds/:guildId/roles/:roleId`.
pub(crate) async fn delete(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((guild_id, role_id)): Path<(String, String)>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Err(response) = require_guild(&pool, &guild_id, &user_id, "manageRoles").await {
        return response;
    }
    let name: Option<String> =
        match sqlx::query_scalar("SELECT name FROM guild_roles WHERE id = $1 AND guild_id = $2")
            .bind(&role_id)
            .bind(&guild_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "role lookup"),
        };
    let Some(name) = name else {
        return error(StatusCode::NOT_FOUND, "That role is not in this server.");
    };
    if let Err(db_error) = sqlx::query("DELETE FROM guild_roles WHERE id = $1 AND guild_id = $2")
        .bind(&role_id)
        .bind(&guild_id)
        .execute(&pool)
        .await
    {
        return db_fail(db_error, "role delete");
    }
    audit_log(
        &pool,
        &guild_id,
        &user_id,
        "role_delete",
        Some(&role_id),
        Some(&name),
        None,
    )
    .await;
    crate::realtime_bridge::evict_denied_voice(&state, &pool, &guild_id, None, None).await;
    crate::realtime_bridge::broadcast_guild(
        &state,
        &guild_id,
        json!({"type": "guild:members", "guildId": &guild_id, "roleChange": true}),
        None,
    )
    .await;
    Json(json!({ "ok": true })).into_response()
}

/// PUT `/api/guilds/:guildId/members/:userId/roles`.
pub(crate) async fn set_member_roles(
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
    match permissions_for(&pool, &guild_id, &user_id).await {
        Ok(Some(_)) => {}
        Ok(None) => return error(StatusCode::NOT_FOUND, "That person is not in this server."),
        Err(db_error) => return db_fail(db_error, "target membership lookup"),
    }
    let Some(Value::Array(items)) = body.get("roleIds") else {
        return error(StatusCode::BAD_REQUEST, "Send a list of role ids.");
    };
    let wanted = unique_strings(items);
    if wanted.len() > 20 {
        return error(StatusCode::BAD_REQUEST, "Too many roles for one person.");
    }
    let is_bot: Option<bool> = match sqlx::query_scalar("SELECT is_bot FROM users WHERE id = $1")
        .bind(&user_id)
        .fetch_optional(&pool)
        .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "target bot lookup"),
    };
    if is_bot == Some(true) && !wanted.is_empty() {
        return error(StatusCode::BAD_REQUEST, "A bot cannot be given a role.");
    }
    for role_id in &wanted {
        let found: Option<String> =
            match sqlx::query_scalar("SELECT id FROM guild_roles WHERE guild_id = $1 AND id = $2")
                .bind(&guild_id)
                .bind(role_id)
                .fetch_optional(&pool)
                .await
            {
                Ok(value) => value,
                Err(db_error) => return db_fail(db_error, "role membership lookup"),
            };
        if found.is_none() {
            return error(StatusCode::BAD_REQUEST, "That role is not in this server.");
        }
    }
    if let Err(db_error) = save_member_roles(&pool, &guild_id, &user_id, &wanted).await {
        return db_fail(db_error, "member role save");
    }
    let display_name: Option<String> =
        match sqlx::query_scalar("SELECT display_name FROM users WHERE id = $1")
            .bind(&user_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "target name lookup"),
        };
    let count = wanted.len();
    let note = format!("{count} role{}", if count == 1 { "" } else { "s" });
    audit_log(
        &pool,
        &guild_id,
        &actor_id,
        "roles_update",
        Some(&user_id),
        display_name.as_deref(),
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
    Json(json!({ "ok": true, "roleIds": wanted })).into_response()
}

async fn save_member_roles(
    pool: &PgPool,
    guild_id: &str,
    user_id: &str,
    wanted: &[String],
) -> Result<(), sqlx::Error> {
    let mut tx = pool.begin().await?;
    sqlx::query("SELECT 1 FROM guild_members WHERE guild_id = $1 AND user_id = $2 FOR UPDATE")
        .bind(guild_id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM guild_member_roles WHERE guild_id = $1 AND user_id = $2")
        .bind(guild_id)
        .bind(user_id)
        .execute(&mut *tx)
        .await?;
    for role_id in wanted {
        sqlx::query(
            "INSERT INTO guild_member_roles (guild_id, user_id, role_id) VALUES ($1, $2, $3)",
        )
        .bind(guild_id)
        .bind(user_id)
        .bind(role_id)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn role_shapes_follow_node() {
        assert_eq!(
            shape_role("id", "Mods", "#aabbcc", 5, 110, true, 2),
            json!({
                "id": "id", "name": "Mods", "color": "#aabbcc",
                "permissions": ["sendMessages", "createInvites"],
                "position": 110, "hoist": true, "memberCount": 2,
            })
        );
    }

    #[test]
    fn unique_strings_match_javascript_coercion() {
        assert_eq!(
            unique_strings(&[json!("a"), json!(1), json!("1"), json!(null), json!(true)]),
            vec![
                "a".to_string(),
                "1".to_string(),
                "null".to_string(),
                "true".to_string()
            ]
        );
    }
}
