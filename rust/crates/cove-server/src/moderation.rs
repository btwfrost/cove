//! Moderation inbox, reports, operator safety tools and the operator audit
//! trail, ported from Node `routes/moderation/*`.
//!
//! Realtime broadcasts, push/email delivery, voice evictions and permission
//! cache invalidation stay in Node. Database writes, audit rows, status codes
//! and JSON bodies follow the Node routes.

use crate::access::{channel_for, dm_for_user, signed_user};
use crate::account::suspension_active;
use crate::auth::{client_ip, error, take_rate_limit, truncate_utf16};
use crate::guild::{audit_log, db_fail};
use crate::media::query_value;
use crate::preferences::js_number;
use crate::util::{js_len, js_string_value, js_trim, js_truthy};
use crate::{now_ms, AppState};
use axum::body::Body;
use axum::extract::{ConnectInfo, Path, RawQuery, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use sqlx::{PgConnection, PgPool, Row};
use std::net::SocketAddr;
use uuid::Uuid;

const HOUR_MS: i64 = 3_600_000;
const CONTACT_TOPICS: [&str; 5] = ["privacy", "terms", "rules", "security", "other"];
const REPORT_REASONS: [&str; 7] = [
    "spam",
    "harassment",
    "hate",
    "sexual",
    "violence",
    "scam",
    "other",
];

macro_rules! db {
    ($expr:expr, $what:expr) => {
        match $expr {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, $what),
        }
    };
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/contact", get(list_contact).post(create_contact))
        .route("/api/contact/{id}", patch(update_contact))
        .route("/api/reports", get(list_reports).post(create_report))
        .route("/api/reports/mine", get(my_reports))
        .route("/api/reports/{id}", patch(update_report))
        .route("/api/admin/users", get(admin_users))
        .route("/api/admin/users.csv", get(admin_users_csv))
        .route("/api/admin/users/{user_id}/suspend", post(suspend_user))
        .route("/api/admin/users/{user_id}/unsuspend", post(unsuspend_user))
        .route(
            "/api/admin/messages/{message_id}/delete",
            post(admin_delete_message),
        )
        .route(
            "/api/admin/dm-messages/{message_id}/delete",
            post(admin_delete_dm_message),
        )
        .route("/api/admin/servers", get(admin_servers))
        .route(
            "/api/admin/servers/{guild_id}/delete",
            post(admin_delete_server),
        )
        .route("/api/admin/audit", get(admin_audit))
        .route("/api/admin/directory", get(admin_directory))
        .route(
            "/api/admin/directory/{guild_id}/remove",
            post(admin_directory_remove),
        )
        .route(
            "/api/admin/directory/{guild_id}/restore",
            post(admin_directory_restore),
        )
}

struct Caller {
    pool: PgPool,
    user_id: String,
    username: String,
}

async fn caller(state: &AppState, headers: &HeaderMap) -> Result<Caller, Response> {
    let (pool, user_id) = signed_user(state, headers).await?;
    let username: Option<String> =
        match sqlx::query_scalar("SELECT username FROM users WHERE id = $1")
            .bind(&user_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return Err(db_fail(db_error, "account lookup")),
        };
    let Some(username) = username else {
        return Err(error(StatusCode::UNAUTHORIZED, "You are signed out."));
    };
    Ok(Caller {
        pool,
        user_id,
        username,
    })
}

fn operator_name() -> String {
    std::env::var("OPERATOR_USERNAME")
        .ok()
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "hunter".to_string())
        .to_lowercase()
}

fn is_operator(username: &str) -> bool {
    username == operator_name()
}

fn require_operator(caller: &Caller, verb: &str) -> Option<Response> {
    if is_operator(&caller.username) {
        None
    } else {
        Some(error(
            StatusCode::FORBIDDEN,
            &format!("Not yours to {verb}."),
        ))
    }
}

fn controller_ip(headers: &HeaderMap, peer: &SocketAddr) -> String {
    client_ip(headers, Some(peer.ip().to_string()))
}

fn is_control(ch: char) -> bool {
    let code = ch as u32;
    matches!(code, 0..=8 | 0x0b | 0x0c | 0x0e..=0x1f | 0x7f)
}

/// Node `cleanText` in `routes/moderation/safety.mjs`: control bytes removed,
/// trimmed, then capped to the JavaScript length.
fn operator_text(value: &str, max: usize) -> String {
    let cleaned: String = value.chars().filter(|ch| !is_control(*ch)).collect();
    truncate_utf16(js_trim(&cleaned), max)
}

/// Node `contactText`: keeps newlines, removes control bytes, trims, caps 4000.
fn contact_text(value: Option<&Value>) -> String {
    let Some(Value::String(raw)) = value else {
        return String::new();
    };
    let cleaned: String = raw.chars().filter(|ch| !is_control(*ch)).collect();
    truncate_utf16(js_trim(&cleaned), 4000)
}

/// Node `cleanNote`-style value: control bytes removed, trimmed, capped; empty
/// becomes null.
fn optional_operator_text(value: &str, max: usize) -> Option<String> {
    let cleaned = operator_text(value, max);
    (!cleaned.is_empty()).then_some(cleaned)
}

fn required_reason(body: &Value) -> Option<String> {
    let text = operator_text(&js_string_value(body.get("reason")), 500);
    (js_len(&text) >= 3).then_some(text)
}

fn optional_reason(body: &Value) -> Option<String> {
    optional_operator_text(&js_string_value(body.get("reason")), 500)
}

fn parse_context(raw: Option<String>) -> Value {
    let Some(raw) = raw else {
        return Value::Null;
    };
    if raw.is_empty() {
        return Value::Null;
    }
    serde_json::from_str::<Value>(&raw).unwrap_or(Value::Null)
}

fn report_clip(value: &str, limit: usize) -> String {
    let replaced = value.replace("\r\n", "\n");
    truncate_utf16(&replaced, limit)
}

fn json_text(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_string())
}

fn json_opt(value: Option<&str>) -> String {
    serde_json::to_string(&value).unwrap_or_else(|_| "null".to_string())
}

fn author_name(display_name: &str, username: &str) -> String {
    if display_name.is_empty() {
        username.to_string()
    } else {
        display_name.to_string()
    }
}

fn nearby_item(id: &str, author: &str, content: &str, created_at: i64) -> String {
    format!(
        "{{\"id\":{},\"author\":{},\"content\":{},\"createdAt\":{}}}",
        json_text(id),
        json_text(author),
        json_text(&report_clip(content, 240)),
        created_at
    )
}

async fn build_report_context(
    pool: &PgPool,
    message_id: Option<&str>,
    dm_message_id: Option<&str>,
    group_dm_id: Option<&str>,
) -> Result<Option<String>, sqlx::Error> {
    if let Some(message_id) = message_id {
        let row = sqlx::query(
            "SELECT m.id, m.content, m.created_at, m.channel_id, u.username, u.display_name,
                    c.name AS channel_name, g.name AS guild_name
               FROM messages m JOIN users u ON u.id = m.author_id
               JOIN channels c ON c.id = m.channel_id
               JOIN guilds g ON g.id = c.guild_id
              WHERE m.id = $1",
        )
        .bind(message_id)
        .fetch_optional(pool)
        .await?;
        if let Some(msg) = row {
            let id: String = msg.try_get("id")?;
            let content: String = msg.try_get("content")?;
            let created_at: i64 = msg.try_get("created_at")?;
            let channel_id: String = msg.try_get("channel_id")?;
            let username: String = msg.try_get("username")?;
            let display_name: String = msg.try_get("display_name")?;
            let channel_name: Option<String> = msg.try_get("channel_name")?;
            let guild_name: Option<String> = msg.try_get("guild_name")?;
            let before = sqlx::query(
                "SELECT m.id, m.content, m.created_at, u.display_name FROM messages m
                   JOIN users u ON u.id = m.author_id
                  WHERE m.channel_id = $1 AND m.id <> $2 AND m.created_at <= $3
                  ORDER BY m.created_at DESC LIMIT 5",
            )
            .bind(&channel_id)
            .bind(&id)
            .bind(created_at)
            .fetch_all(pool)
            .await?;
            let after = sqlx::query(
                "SELECT m.id, m.content, m.created_at, u.display_name FROM messages m
                   JOIN users u ON u.id = m.author_id
                  WHERE m.channel_id = $1 AND m.id <> $2 AND m.created_at > $3
                  ORDER BY m.created_at ASC LIMIT 5",
            )
            .bind(&channel_id)
            .bind(&id)
            .bind(created_at)
            .fetch_all(pool)
            .await?;
            let mut nearby: Vec<String> = Vec::new();
            for row in before.iter().rev() {
                nearby.push(nearby_item(
                    &row.try_get::<String, _>("id")?,
                    &row.try_get::<String, _>("display_name")?,
                    &row.try_get::<String, _>("content")?,
                    row.try_get::<i64, _>("created_at")?,
                ));
            }
            for row in &after {
                nearby.push(nearby_item(
                    &row.try_get::<String, _>("id")?,
                    &row.try_get::<String, _>("display_name")?,
                    &row.try_get::<String, _>("content")?,
                    row.try_get::<i64, _>("created_at")?,
                ));
            }
            let message = format!(
                "{{\"author\":{},\"content\":{},\"createdAt\":{}}}",
                json_text(&author_name(&display_name, &username)),
                json_text(&report_clip(&content, 500)),
                created_at
            );
            return Ok(Some(format!(
                "{{\"kind\":\"channel\",\"guildName\":{},\"channelName\":{},\"message\":{},\"nearby\":[{}]}}",
                json_opt(guild_name.as_deref()),
                json_opt(channel_name.as_deref()),
                message,
                nearby.join(",")
            )));
        }
    }
    if let Some(dm_message_id) = dm_message_id {
        let row = sqlx::query(
            "SELECT m.id, m.content, m.created_at, m.dm_id, u.username, u.display_name,
                    d.is_group, d.name AS dm_name
               FROM dm_messages m JOIN users u ON u.id = m.author_id
               JOIN dms d ON d.id = m.dm_id
              WHERE m.id = $1",
        )
        .bind(dm_message_id)
        .fetch_optional(pool)
        .await?;
        if let Some(msg) = row {
            let id: String = msg.try_get("id")?;
            let content: String = msg.try_get("content")?;
            let created_at: i64 = msg.try_get("created_at")?;
            let dm_id: String = msg.try_get("dm_id")?;
            let username: String = msg.try_get("username")?;
            let display_name: String = msg.try_get("display_name")?;
            let is_group: bool = msg.try_get("is_group")?;
            let dm_name: Option<String> = msg.try_get("dm_name")?;
            let before = sqlx::query(
                "SELECT m.id, m.content, m.created_at, u.display_name FROM dm_messages m
                   JOIN users u ON u.id = m.author_id
                  WHERE m.dm_id = $1 AND m.id <> $2 AND m.created_at <= $3
                  ORDER BY m.created_at DESC LIMIT 5",
            )
            .bind(&dm_id)
            .bind(&id)
            .bind(created_at)
            .fetch_all(pool)
            .await?;
            let after = sqlx::query(
                "SELECT m.id, m.content, m.created_at, u.display_name FROM dm_messages m
                   JOIN users u ON u.id = m.author_id
                  WHERE m.dm_id = $1 AND m.id <> $2 AND m.created_at > $3
                  ORDER BY m.created_at ASC LIMIT 5",
            )
            .bind(&dm_id)
            .bind(&id)
            .bind(created_at)
            .fetch_all(pool)
            .await?;
            let mut nearby: Vec<String> = Vec::new();
            for row in before.iter().rev() {
                nearby.push(nearby_item(
                    &row.try_get::<String, _>("id")?,
                    &row.try_get::<String, _>("display_name")?,
                    &row.try_get::<String, _>("content")?,
                    row.try_get::<i64, _>("created_at")?,
                ));
            }
            for row in &after {
                nearby.push(nearby_item(
                    &row.try_get::<String, _>("id")?,
                    &row.try_get::<String, _>("display_name")?,
                    &row.try_get::<String, _>("content")?,
                    row.try_get::<i64, _>("created_at")?,
                ));
            }
            let message = format!(
                "{{\"author\":{},\"content\":{},\"createdAt\":{}}}",
                json_text(&author_name(&display_name, &username)),
                json_text(&report_clip(&content, 500)),
                created_at
            );
            let kind = if is_group { "group" } else { "direct" };
            return Ok(Some(format!(
                "{{\"kind\":\"{kind}\",\"dmName\":{},\"message\":{},\"nearby\":[{}]}}",
                json_opt(dm_name.as_deref()),
                message,
                nearby.join(",")
            )));
        }
    }
    if let Some(group_dm_id) = group_dm_id {
        let group: Option<String> = sqlx::query_scalar("SELECT name FROM dms WHERE id = $1")
            .bind(group_dm_id)
            .fetch_optional(pool)
            .await?
            .flatten();
        let members = sqlx::query(
            "SELECT u.username, u.display_name FROM dm_members m
               JOIN users u ON u.id = m.user_id
              WHERE m.dm_id = $1 ORDER BY m.joined_at, u.display_name LIMIT 12",
        )
        .bind(group_dm_id)
        .fetch_all(pool)
        .await?;
        let names: Vec<String> = members
            .iter()
            .map(|row| {
                let username: String = row.try_get("username").unwrap_or_default();
                let display_name: String = row.try_get("display_name").unwrap_or_default();
                json_text(&author_name(&display_name, &username))
            })
            .collect();
        return Ok(Some(format!(
            "{{\"kind\":\"group\",\"dmName\":{},\"members\":[{}]}}",
            json_opt(group.as_deref()),
            names.join(",")
        )));
    }
    Ok(None)
}

#[allow(clippy::too_many_arguments)]
async fn write_operator_audit(
    conn: &mut PgConnection,
    actor_id: &str,
    actor_name: &str,
    action: &str,
    target_type: &str,
    target_id: Option<&str>,
    target_name: Option<&str>,
    reason: Option<&str>,
    detail: Option<&str>,
    at: i64,
) -> Result<(), sqlx::Error> {
    let target_id = target_id
        .filter(|value| !value.is_empty())
        .map(|value| truncate_utf16(value, 80));
    let target_name = target_name
        .filter(|value| !value.is_empty())
        .map(|value| truncate_utf16(value, 160));
    let reason = reason
        .filter(|value| !value.is_empty())
        .map(|value| truncate_utf16(value, 500));
    let detail = detail
        .filter(|value| !value.is_empty())
        .map(|value| truncate_utf16(value, 300));
    sqlx::query(
        "INSERT INTO operator_audit
           (id, actor_id, actor_name, action, target_type, target_id, target_name, reason, detail, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(actor_id)
    .bind(truncate_utf16(actor_name, 80))
    .bind(truncate_utf16(action, 60))
    .bind(truncate_utf16(target_type, 40))
    .bind(target_id)
    .bind(target_name)
    .bind(reason)
    .bind(detail)
    .bind(at)
    .execute(conn)
    .await?;
    Ok(())
}

/* ------------------------------------------------------------------ contact */

/// POST `/api/contact`.
pub(crate) async fn create_contact(
    State(state): State<AppState>,
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Json(body): Json<Value>,
) -> Response {
    let caller = match caller(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    let ip = controller_ip(&headers, &peer);
    if !take_rate_limit(
        &format!("contact:{}", caller.user_id),
        3,
        24 * HOUR_MS as u64,
        at,
    ) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "You have sent enough messages today. Try again tomorrow.",
        );
    }
    if !take_rate_limit(&format!("contact-ip:{ip}"), 10, 24 * HOUR_MS as u64, at) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many messages from here today.",
        );
    }
    let topic = js_string_value(body.get("topic"));
    if !CONTACT_TOPICS.contains(&topic.as_str()) {
        return error(StatusCode::BAD_REQUEST, "Pick a topic.");
    }
    let message = contact_text(body.get("message"));
    if js_len(&message) < 10 {
        return error(
            StatusCode::BAD_REQUEST,
            "Write a little more (10 characters or more).",
        );
    }
    db!(
        sqlx::query(
            "INSERT INTO contact_messages (id, user_id, topic, message, created_at, handled)
             VALUES ($1, $2, $3, $4, $5, FALSE)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&caller.user_id)
        .bind(&topic)
        .bind(&message)
        .bind(at as i64)
        .execute(&caller.pool)
        .await,
        "contact insert"
    );
    Json(json!({ "ok": true })).into_response()
}

/// GET `/api/contact`.
pub(crate) async fn list_contact(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let caller = match caller(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Some(response) = require_operator(&caller, "read") {
        return response;
    }
    let rows = db!(
        sqlx::query(
            "SELECT c.id, c.topic, c.message, c.created_at, c.handled, c.user_id,
                    u.username, u.display_name
               FROM contact_messages c
               JOIN users u ON u.id = c.user_id
              ORDER BY c.created_at DESC LIMIT 100",
        )
        .fetch_all(&caller.pool)
        .await,
        "contact list"
    );
    let mut messages = Vec::with_capacity(rows.len());
    for row in rows {
        let id: String = db!(row.try_get("id"), "contact row");
        let topic: String = db!(row.try_get("topic"), "contact row");
        let message: String = db!(row.try_get("message"), "contact row");
        let created_at: i64 = db!(row.try_get("created_at"), "contact row");
        let handled: bool = db!(row.try_get("handled"), "contact row");
        let user_id: String = db!(row.try_get("user_id"), "contact row");
        let username: String = db!(row.try_get("username"), "contact row");
        let display_name: String = db!(row.try_get("display_name"), "contact row");
        messages.push(json!({
            "id": id,
            "topic": topic,
            "message": message,
            "createdAt": created_at,
            "handled": handled,
            "user": {
                "id": user_id,
                "username": username,
                "displayName": display_name,
            },
        }));
    }
    Json(json!({ "messages": messages })).into_response()
}

/// PATCH `/api/contact/{id}`.
pub(crate) async fn update_contact(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let caller = match caller(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Some(response) = require_operator(&caller, "change") {
        return response;
    }
    let handled = js_truthy(body.get("handled"));
    let at = now_ms() as i64;
    let done = async {
        let mut tx = caller.pool.begin().await?;
        sqlx::query("UPDATE contact_messages SET handled = $1 WHERE id = $2")
            .bind(handled)
            .bind(&id)
            .execute(&mut *tx)
            .await?;
        write_operator_audit(
            &mut tx,
            &caller.user_id,
            &caller.username,
            "contact_update",
            "contact",
            Some(&id),
            Some("Private message"),
            None,
            Some(if handled {
                "Marked handled"
            } else {
                "Marked new"
            }),
            at,
        )
        .await?;
        tx.commit().await?;
        Ok::<(), sqlx::Error>(())
    }
    .await;
    if let Err(db_error) = done {
        return db_fail(db_error, "contact update");
    }
    Json(json!({ "ok": true, "handled": handled })).into_response()
}

/* ------------------------------------------------------------------ reports */

/// POST `/api/reports`.
pub(crate) async fn create_report(
    State(state): State<AppState>,
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Json(body): Json<Value>,
) -> Response {
    let caller = match caller(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    let ip = controller_ip(&headers, &peer);
    if !take_rate_limit(
        &format!("report:user:{}", caller.user_id),
        5,
        HOUR_MS as u64,
        at,
    ) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "You have sent enough reports for now.",
        );
    }
    if !take_rate_limit(&format!("report:ip:{ip}"), 20, HOUR_MS as u64, at) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "You have sent enough reports for now.",
        );
    }
    let reason = js_trim(&js_string_value(body.get("reason"))).to_lowercase();
    if !REPORT_REASONS.contains(&reason.as_str()) {
        return error(StatusCode::BAD_REQUEST, "Pick a reason from the list.");
    }
    let note = match body.get("note") {
        Some(Value::String(raw)) => {
            let cleaned: String = raw.chars().filter(|ch| !is_control(*ch)).collect();
            let clipped = truncate_utf16(js_trim(&cleaned), 500);
            (!clipped.is_empty()).then_some(clipped)
        }
        _ => None,
    };
    let user_id = js_trim(&js_string_value(body.get("userId"))).to_string();
    let message_id = js_trim(&js_string_value(body.get("messageId"))).to_string();
    let dm_message_id = js_trim(&js_string_value(body.get("dmMessageId"))).to_string();
    let dm_id = js_trim(&js_string_value(body.get("dmId"))).to_string();
    if user_id.is_empty() && message_id.is_empty() && dm_message_id.is_empty() && dm_id.is_empty() {
        return error(StatusCode::BAD_REQUEST, "Pick what to report.");
    }

    let mut target_user_id: Option<String> = None;
    let mut guild_id: Option<String> = None;
    let mut group_dm_id: Option<String> = None;
    let mut group_dm_name: Option<String> = None;

    if !message_id.is_empty() {
        let row = db!(
            sqlx::query("SELECT author_id, channel_id FROM messages WHERE id = $1")
                .bind(&message_id)
                .fetch_optional(&caller.pool)
                .await,
            "report message lookup"
        );
        let Some(row) = row else {
            return error(StatusCode::NOT_FOUND, "Message not found.");
        };
        let author_id: String = db!(row.try_get("author_id"), "report row");
        let channel_id: String = db!(row.try_get("channel_id"), "report row");
        let channel = match channel_for(&caller.pool, &channel_id, &caller.user_id).await {
            Ok(Some(channel)) => channel,
            Ok(None) => return error(StatusCode::NOT_FOUND, "Message not found."),
            Err(db_error) => return db_fail(db_error, "report channel lookup"),
        };
        target_user_id = Some(author_id);
        guild_id = Some(channel.guild_id);
    }

    if !dm_message_id.is_empty() {
        let row = db!(
            sqlx::query("SELECT dm_id, author_id FROM dm_messages WHERE id = $1")
                .bind(&dm_message_id)
                .fetch_optional(&caller.pool)
                .await,
            "report dm message lookup"
        );
        let Some(row) = row else {
            return error(StatusCode::NOT_FOUND, "Message not found.");
        };
        let row_dm_id: String = db!(row.try_get("dm_id"), "report row");
        let author_id: String = db!(row.try_get("author_id"), "report row");
        match dm_for_user(&caller.pool, &row_dm_id, &caller.user_id).await {
            Ok(Some(_)) => {}
            Ok(None) => return error(StatusCode::NOT_FOUND, "Message not found."),
            Err(db_error) => return db_fail(db_error, "report dm lookup"),
        }
        target_user_id = Some(author_id);
        let group: Option<(String, Option<String>)> = db!(
            sqlx::query_as("SELECT id, name FROM dms WHERE id = $1 AND is_group = TRUE")
                .bind(&row_dm_id)
                .fetch_optional(&caller.pool)
                .await,
            "report group lookup"
        );
        if let Some((id, name)) = group {
            group_dm_id = Some(id);
            group_dm_name = name;
        }
    }

    if !dm_id.is_empty() {
        let dm: Option<(String, Option<String>)> = db!(
            sqlx::query_as("SELECT id, name FROM dms WHERE id = $1 AND is_group = TRUE")
                .bind(&dm_id)
                .fetch_optional(&caller.pool)
                .await,
            "report group lookup"
        );
        let Some((id, name)) = dm else {
            return error(StatusCode::NOT_FOUND, "Conversation not found.");
        };
        match dm_for_user(&caller.pool, &id, &caller.user_id).await {
            Ok(Some(_)) => {}
            Ok(None) => return error(StatusCode::NOT_FOUND, "Conversation not found."),
            Err(db_error) => return db_fail(db_error, "report dm lookup"),
        }
        if group_dm_id
            .as_deref()
            .is_some_and(|existing| existing != id)
        {
            return error(StatusCode::BAD_REQUEST, "Pick one conversation.");
        }
        group_dm_id = Some(id);
        group_dm_name = name;
    }

    if !user_id.is_empty() && target_user_id.as_deref() != Some(user_id.as_str()) {
        let target: Option<String> = db!(
            sqlx::query_scalar("SELECT id FROM users WHERE id = $1")
                .bind(&user_id)
                .fetch_optional(&caller.pool)
                .await,
            "report user lookup"
        );
        let Some(target) = target else {
            return error(StatusCode::NOT_FOUND, "No such person.");
        };
        if target_user_id.is_none() {
            target_user_id = Some(target);
        }
    }

    if target_user_id.is_none() && group_dm_id.is_none() {
        return error(StatusCode::BAD_REQUEST, "Pick what to report.");
    }
    if target_user_id.as_deref() == Some(caller.user_id.as_str()) {
        return error(StatusCode::BAD_REQUEST, "You cannot report yourself.");
    }

    let message_opt = (!message_id.is_empty()).then_some(message_id.clone());
    let dm_message_opt = (!dm_message_id.is_empty()).then_some(dm_message_id.clone());
    let already: Option<i32> = db!(
        sqlx::query_scalar(
            "SELECT 1 FROM reports
              WHERE reporter_id = $1 AND reason = $2 AND created_at > $3
                AND target_user_id IS NOT DISTINCT FROM $4
                AND message_id IS NOT DISTINCT FROM $5
                AND dm_message_id IS NOT DISTINCT FROM $6
                AND dm_id IS NOT DISTINCT FROM $7",
        )
        .bind(&caller.user_id)
        .bind(&reason)
        .bind(at as i64 - 10 * 60_000)
        .bind(&target_user_id)
        .bind(&message_opt)
        .bind(&dm_message_opt)
        .bind(&group_dm_id)
        .fetch_optional(&caller.pool)
        .await,
        "report duplicate lookup"
    );
    if already.is_some() {
        return Json(json!({ "ok": true })).into_response();
    }

    let context = match build_report_context(
        &caller.pool,
        message_opt.as_deref(),
        dm_message_opt.as_deref(),
        group_dm_id.as_deref(),
    )
    .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "report context"),
    };
    db!(
        sqlx::query(
            "INSERT INTO reports
               (id, reporter_id, target_user_id, message_id, dm_message_id, dm_id, dm_name, guild_id, reason, note, context, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&caller.user_id)
        .bind(&target_user_id)
        .bind(&message_opt)
        .bind(&dm_message_opt)
        .bind(&group_dm_id)
        .bind(&group_dm_name)
        .bind(&guild_id)
        .bind(&reason)
        .bind(&note)
        .bind(&context)
        .bind(at as i64)
        .execute(&caller.pool)
        .await,
        "report insert"
    );
    (StatusCode::CREATED, Json(json!({ "ok": true }))).into_response()
}

/// GET `/api/reports/mine`.
pub(crate) async fn my_reports(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let caller = match caller(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let rows = db!(
        sqlx::query(
            "SELECT id, reason, created_at FROM reports
              WHERE reporter_id = $1 ORDER BY created_at DESC LIMIT 50",
        )
        .bind(&caller.user_id)
        .fetch_all(&caller.pool)
        .await,
        "my reports lookup"
    );
    let mut reports = Vec::with_capacity(rows.len());
    for row in rows {
        let id: String = db!(row.try_get("id"), "report row");
        let reason: String = db!(row.try_get("reason"), "report row");
        let created_at: i64 = db!(row.try_get("created_at"), "report row");
        reports.push(json!({
            "id": id,
            "reason": reason,
            "createdAt": created_at,
            "status": "received",
        }));
    }
    Json(json!({ "reports": reports })).into_response()
}

/// GET `/api/reports` (operator inbox).
pub(crate) async fn list_reports(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let caller = match caller(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Some(response) = require_operator(&caller, "read") {
        return response;
    }
    let rows = db!(
        sqlx::query(
            "SELECT r.id, r.reason, r.note, r.created_at, r.handled,
                    r.reporter_id, reporter.username AS reporter_username,
                    reporter.display_name AS reporter_name,
                    r.target_user_id, target.username AS target_username,
                    target.display_name AS target_name,
                    g.name AS guild_name,
                    r.dm_id, COALESCE(grp.name, r.dm_name) AS resolved_dm_name,
                    r.message_id, r.dm_message_id,
                    EXISTS (SELECT 1 FROM messages m WHERE m.id = r.message_id) AS message_exists,
                    EXISTS (SELECT 1 FROM dm_messages dm WHERE dm.id = r.dm_message_id) AS dm_message_exists,
                    r.context, r.operator_note
               FROM reports r
               JOIN users reporter ON reporter.id = r.reporter_id
               LEFT JOIN users target ON target.id = r.target_user_id
               LEFT JOIN guilds g ON g.id = r.guild_id
               LEFT JOIN dms grp ON grp.id = r.dm_id AND grp.is_group = TRUE
              ORDER BY r.created_at DESC LIMIT 100",
        )
        .fetch_all(&caller.pool)
        .await,
        "reports list"
    );
    let mut reports = Vec::with_capacity(rows.len());
    for row in rows {
        let id: String = db!(row.try_get("id"), "report row");
        let reason: String = db!(row.try_get("reason"), "report row");
        let note: Option<String> = db!(row.try_get("note"), "report row");
        let created_at: i64 = db!(row.try_get("created_at"), "report row");
        let handled: bool = db!(row.try_get("handled"), "report row");
        let reporter_id: String = db!(row.try_get("reporter_id"), "report row");
        let reporter_username: String = db!(row.try_get("reporter_username"), "report row");
        let reporter_name: String = db!(row.try_get("reporter_name"), "report row");
        let target_user_id: Option<String> = db!(row.try_get("target_user_id"), "report row");
        let target_username: Option<String> = db!(row.try_get("target_username"), "report row");
        let target_name: Option<String> = db!(row.try_get("target_name"), "report row");
        let guild_name: Option<String> = db!(row.try_get("guild_name"), "report row");
        let dm_id: Option<String> = db!(row.try_get("dm_id"), "report row");
        let resolved_dm_name: Option<String> = db!(row.try_get("resolved_dm_name"), "report row");
        let message_id: Option<String> = db!(row.try_get("message_id"), "report row");
        let dm_message_id: Option<String> = db!(row.try_get("dm_message_id"), "report row");
        let message_exists: bool = db!(row.try_get("message_exists"), "report row");
        let dm_message_exists: bool = db!(row.try_get("dm_message_exists"), "report row");
        let context: Option<String> = db!(row.try_get("context"), "report row");
        let operator_note: Option<String> = db!(row.try_get("operator_note"), "report row");
        let target = match target_user_id.as_deref().filter(|value| !value.is_empty()) {
            Some(id) => json!({
                "id": id,
                "username": target_username,
                "displayName": target_name,
            }),
            None => Value::Null,
        };
        let dm_name = match dm_id.as_deref().filter(|value| !value.is_empty()) {
            Some(_) => {
                Value::String(resolved_dm_name.unwrap_or_else(|| "Group message".to_string()))
            }
            None => Value::Null,
        };
        let message_exists_flag =
            message_id.as_deref().is_some_and(|value| !value.is_empty()) && message_exists;
        let dm_message_exists_flag = dm_message_id
            .as_deref()
            .is_some_and(|value| !value.is_empty())
            && dm_message_exists;
        reports.push(json!({
            "id": id,
            "reason": reason,
            "note": note,
            "createdAt": created_at,
            "handled": handled,
            "reporter": {
                "id": reporter_id,
                "username": reporter_username,
                "displayName": reporter_name,
            },
            "target": target,
            "guildName": guild_name,
            "dmName": dm_name,
            "messageId": message_id,
            "dmMessageId": dm_message_id,
            "messageExists": message_exists_flag,
            "dmMessageExists": dm_message_exists_flag,
            "context": parse_context(context),
            "operatorNote": operator_note,
        }));
    }
    Json(json!({ "reports": reports })).into_response()
}

/// PATCH `/api/reports/{id}`.
pub(crate) async fn update_report(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let caller = match caller(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Some(response) = require_operator(&caller, "change") {
        return response;
    }
    let object = body.as_object();
    let has_handled = object.is_some_and(|map| map.contains_key("handled"));
    let has_note = object.is_some_and(|map| map.contains_key("operatorNote"));
    let existing = db!(
        sqlx::query("SELECT handled, operator_note FROM reports WHERE id = $1")
            .bind(&id)
            .fetch_optional(&caller.pool)
            .await,
        "report lookup"
    );
    let Some(existing) = existing else {
        return error(StatusCode::NOT_FOUND, "Report not found.");
    };
    let existing_handled: bool = db!(existing.try_get("handled"), "report row");
    let existing_note: Option<String> = db!(existing.try_get("operator_note"), "report row");
    let handled = if has_handled {
        js_truthy(body.get("handled"))
    } else {
        existing_handled
    };
    let raw_note = match body.get("operatorNote") {
        Some(Value::String(value)) => value.as_str(),
        _ => "",
    };
    let operator_note = if has_note {
        optional_operator_text(raw_note, 1000)
    } else {
        existing_note
    };
    let at = now_ms() as i64;
    let detail = format!(
        "{}{}",
        if handled { "Handled" } else { "Open" },
        if has_note { ", private note saved" } else { "" }
    );
    let done = async {
        let mut tx = caller.pool.begin().await?;
        sqlx::query("UPDATE reports SET handled = $1, operator_note = $2 WHERE id = $3")
            .bind(handled)
            .bind(&operator_note)
            .bind(&id)
            .execute(&mut *tx)
            .await?;
        write_operator_audit(
            &mut tx,
            &caller.user_id,
            &caller.username,
            "report_update",
            "report",
            Some(&id),
            Some("Report"),
            None,
            Some(&detail),
            at,
        )
        .await?;
        tx.commit().await?;
        Ok::<(), sqlx::Error>(())
    }
    .await;
    if let Err(db_error) = done {
        return db_fail(db_error, "report update");
    }
    Json(json!({
        "ok": true,
        "handled": handled,
        "operatorNote": operator_note,
    }))
    .into_response()
}

/* -------------------------------------------------------------------- people */

/// GET `/api/admin/users`.
pub(crate) async fn admin_users(
    State(state): State<AppState>,
    headers: HeaderMap,
    RawQuery(raw_query): RawQuery,
) -> Response {
    let caller = match caller(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Some(response) = require_operator(&caller, "read") {
        return response;
    }
    let raw_q = query_value(raw_query.as_deref().unwrap_or(""), "q").unwrap_or_default();
    let query = operator_text(&raw_q, 80);
    let pattern = format!("%{query}%");
    let at = now_ms() as i64;
    let rows = db!(
        sqlx::query(
            "SELECT u.id, u.username, u.display_name, u.plan, u.created_at,
                    u.suspended_at, u.suspended_until, u.suspension_reason,
                    (SELECT count(*)::int FROM guild_members gm WHERE gm.user_id = u.id) AS guilds,
                    (SELECT count(*)::int FROM guilds g WHERE g.owner_id = u.id) AS owned,
                    (SELECT count(*)::int FROM messages m WHERE m.author_id = u.id) +
                    (SELECT count(*)::int FROM dm_messages m WHERE m.author_id = u.id) AS messages
               FROM users u
              WHERE u.is_bot = FALSE
                AND ($1 = '' OR u.username ILIKE $2 OR u.display_name ILIKE $2)
              ORDER BY u.created_at DESC
              LIMIT 50",
        )
        .bind(&query)
        .bind(&pattern)
        .fetch_all(&caller.pool)
        .await,
        "admin users list"
    );
    let mut users = Vec::with_capacity(rows.len());
    for row in rows {
        let id: String = db!(row.try_get("id"), "admin user row");
        let username: String = db!(row.try_get("username"), "admin user row");
        let display_name: String = db!(row.try_get("display_name"), "admin user row");
        let plan: Option<String> = db!(row.try_get("plan"), "admin user row");
        let created_at: i64 = db!(row.try_get("created_at"), "admin user row");
        let suspended_at: Option<i64> = db!(row.try_get("suspended_at"), "admin user row");
        let suspended_until: Option<i64> = db!(row.try_get("suspended_until"), "admin user row");
        let suspension_reason: Option<String> =
            db!(row.try_get("suspension_reason"), "admin user row");
        let guilds: i32 = db!(row.try_get("guilds"), "admin user row");
        let owned: i32 = db!(row.try_get("owned"), "admin user row");
        let messages: i32 = db!(row.try_get("messages"), "admin user row");
        let active = suspension_active(suspended_at, suspended_until, at);
        let suspended_mark = suspended_at.is_some_and(|value| value != 0);
        users.push(json!({
            "id": id,
            "username": username,
            "displayName": display_name,
            "plan": plan.unwrap_or_else(|| "free".to_string()),
            "createdAt": created_at,
            "guilds": guilds,
            "owned": owned,
            "messages": messages,
            "suspended": active,
            "suspensionExpired": suspended_mark && !active,
            "suspendedAt": suspended_at.filter(|value| *value != 0),
            "suspendedUntil": suspended_until.filter(|value| *value != 0),
            "suspensionReason": suspension_reason,
        }));
    }
    Json(json!({ "users": users })).into_response()
}

async fn safety_audit_time(
    conn: &mut PgConnection,
    user_id: &str,
    at: i64,
) -> Result<i64, sqlx::Error> {
    let last: Option<i64> = sqlx::query_scalar(
        "SELECT MAX(created_at) FROM operator_audit
          WHERE target_type = 'user' AND target_id = $1
            AND action IN ('suspend_user', 'unsuspend_user')",
    )
    .bind(user_id)
    .fetch_one(conn)
    .await?;
    Ok(at.max(last.unwrap_or(0) + 1))
}

/// POST `/api/admin/users/{user_id}/suspend`.
pub(crate) async fn suspend_user(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(user_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let caller = match caller(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Some(response) = require_operator(&caller, "change") {
        return response;
    }
    let mut removed_tokens: Vec<String> = Vec::new();
    let done = async {
        let mut tx = caller.pool.begin().await?;
        let found = sqlx::query(
            "SELECT id, username, is_bot, suspended_at, suspended_until
               FROM users WHERE id = $1 FOR UPDATE",
        )
        .bind(&user_id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(target) = found else {
            return Ok(Err(error(StatusCode::NOT_FOUND, "Person not found.")));
        };
        let target_id: String = target.try_get("id")?;
        let username: String = target.try_get("username")?;
        let is_bot: Option<bool> = target.try_get("is_bot")?;
        let suspended_at: Option<i64> = target.try_get("suspended_at")?;
        let suspended_until: Option<i64> = target.try_get("suspended_until")?;
        if username.to_lowercase() == operator_name() {
            return Ok(Err(error(
                StatusCode::BAD_REQUEST,
                "The operator account cannot be suspended.",
            )));
        }
        if is_bot.unwrap_or(false) {
            return Ok(Err(error(
                StatusCode::BAD_REQUEST,
                "Bot accounts cannot be suspended here.",
            )));
        }
        let Some(reason) = required_reason(&body) else {
            return Ok(Err(error(
                StatusCode::BAD_REQUEST,
                "Write a reason with 3 characters or more.",
            )));
        };
        let hours: Option<i64> = match body.get("durationHours") {
            Some(Value::Null) => None,
            other => {
                let valid = other.and_then(js_number).filter(|number| {
                    number.is_finite()
                        && number.fract() == 0.0
                        && *number >= 1.0
                        && *number <= 8760.0
                });
                match valid {
                    Some(number) => Some(number as i64),
                    None => {
                        return Ok(Err(error(
                            StatusCode::BAD_REQUEST,
                            "Pick 1 to 8760 hours, or a permanent suspension.",
                        )));
                    }
                }
            }
        };
        let at = now_ms() as i64;
        let audit_at = safety_audit_time(&mut tx, &target_id, at).await?;
        let until = hours.map(|value| at + value * HOUR_MS);
        let active = suspension_active(suspended_at, suspended_until, at);
        let previous = if active {
            "Replaced an active suspension"
        } else if suspended_at.is_some_and(|value| value != 0) {
            "Replaced an expired suspension"
        } else {
            "Account was not suspended"
        };
        sqlx::query(
            "UPDATE users
                SET suspended_at = $1, suspended_until = $2, suspension_reason = $3, suspended_by = $4
              WHERE id = $5",
        )
        .bind(at)
        .bind(until)
        .bind(&reason)
        .bind(&caller.user_id)
        .bind(&target_id)
        .execute(&mut *tx)
        .await?;
        removed_tokens =
            sqlx::query_scalar("DELETE FROM sessions WHERE user_id = $1 RETURNING token")
                .bind(&target_id)
                .fetch_all(&mut *tx)
                .await?;
        sqlx::query("DELETE FROM login_challenges WHERE user_id = $1")
            .bind(&target_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM password_resets WHERE user_id = $1")
            .bind(&target_id)
            .execute(&mut *tx)
            .await?;
        let detail = format!(
            "{}; {previous}",
            match hours {
                None => "Permanent suspension".to_string(),
                Some(value) => format!("Suspended for {value} hour(s)"),
            }
        );
        write_operator_audit(
            &mut tx,
            &caller.user_id,
            &caller.username,
            "suspend_user",
            "user",
            Some(&target_id),
            Some(&format!("@{username}")),
            Some(&reason),
            Some(&detail),
            audit_at,
        )
        .await?;
        tx.commit().await?;
        Ok(Ok(json!({
            "ok": true,
            "suspended": true,
            "suspendedUntil": until,
            "suspensionReason": reason,
        })))
    }
    .await;
    match done {
        Ok(Ok(value)) => {
            for token in &removed_tokens {
                state
                    .realtime_hub()
                    .close_session(token, "account suspended");
            }
            crate::bus_bridge::revoke_sessions_peers(removed_tokens.clone());
            Json(value).into_response()
        }
        Ok(Err(response)) => response,
        Err(db_error) => db_fail(db_error, "suspend user"),
    }
}

/// POST `/api/admin/users/{user_id}/unsuspend`.
pub(crate) async fn unsuspend_user(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(user_id): Path<String>,
) -> Response {
    let caller = match caller(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Some(response) = require_operator(&caller, "change") {
        return response;
    }
    let done = async {
        let mut tx = caller.pool.begin().await?;
        let found = sqlx::query(
            "SELECT id, username, suspended_at, suspended_until
               FROM users WHERE id = $1 FOR UPDATE",
        )
        .bind(&user_id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(target) = found else {
            return Ok::<Result<Response, Response>, sqlx::Error>(Err(error(
                StatusCode::NOT_FOUND,
                "Person not found.",
            )));
        };
        let target_id: String = target.try_get("id")?;
        let username: String = target.try_get("username")?;
        let suspended_at: Option<i64> = target.try_get("suspended_at")?;
        let suspended_until: Option<i64> = target.try_get("suspended_until")?;
        if username.to_lowercase() == operator_name() {
            return Ok(Err(error(
                StatusCode::BAD_REQUEST,
                "The operator account cannot be changed here.",
            )));
        }
        let at = now_ms() as i64;
        let audit_at = safety_audit_time(&mut tx, &target_id, at).await?;
        let detail = if suspension_active(suspended_at, suspended_until, at) {
            "Suspension cleared"
        } else if suspended_at.is_some_and(|value| value != 0) {
            "Expired suspension cleared"
        } else {
            "Account was not suspended"
        };
        sqlx::query(
            "UPDATE users
                SET suspended_at = NULL, suspended_until = NULL,
                    suspension_reason = NULL, suspended_by = NULL
              WHERE id = $1",
        )
        .bind(&target_id)
        .execute(&mut *tx)
        .await?;
        write_operator_audit(
            &mut tx,
            &caller.user_id,
            &caller.username,
            "unsuspend_user",
            "user",
            Some(&target_id),
            Some(&format!("@{username}")),
            None,
            Some(detail),
            audit_at,
        )
        .await?;
        tx.commit().await?;
        Ok(Ok(
            Json(json!({ "ok": true, "suspended": false })).into_response()
        ))
    }
    .await;
    match done {
        Ok(Ok(response)) => response,
        Ok(Err(response)) => response,
        Err(db_error) => db_fail(db_error, "unsuspend user"),
    }
}

/* ------------------------------------------------------------------ takedown */

fn delete_target_name(content: &str) -> String {
    let cleaned = truncate_utf16(js_trim(content), 120);
    if cleaned.is_empty() {
        "Media message".to_string()
    } else {
        cleaned
    }
}

/// POST `/api/admin/messages/{message_id}/delete`.
pub(crate) async fn admin_delete_message(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(message_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let caller = match caller(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Some(response) = require_operator(&caller, "change") {
        return response;
    }
    let row = db!(
        sqlx::query(
            "SELECT m.id, m.channel_id, m.author_id, m.content,
                    c.guild_id, c.name AS channel_name, g.name AS guild_name,
                    u.username AS author_username
               FROM messages m
               JOIN channels c ON c.id = m.channel_id
               JOIN guilds g ON g.id = c.guild_id
               JOIN users u ON u.id = m.author_id
              WHERE m.id = $1",
        )
        .bind(&message_id)
        .fetch_optional(&caller.pool)
        .await,
        "admin message lookup"
    );
    let Some(row) = row else {
        return error(StatusCode::NOT_FOUND, "Message not found.");
    };
    let id: String = db!(row.try_get("id"), "admin message row");
    let channel_id: String = db!(row.try_get("channel_id"), "admin message row");
    let guild_id: String = db!(row.try_get("guild_id"), "admin message row");
    let content: String = db!(row.try_get("content"), "admin message row");
    let channel_name: String = db!(row.try_get("channel_name"), "admin message row");
    let guild_name: String = db!(row.try_get("guild_name"), "admin message row");
    let author_username: String = db!(row.try_get("author_username"), "admin message row");
    let target_name = delete_target_name(&content);
    let reason = optional_reason(&body);
    let detail = format!("In #{channel_name} of {guild_name}, by @{author_username}");
    let at = now_ms() as i64;
    let done = async {
        let mut tx = caller.pool.begin().await?;
        sqlx::query("DELETE FROM messages WHERE id = $1")
            .bind(&id)
            .execute(&mut *tx)
            .await?;
        write_operator_audit(
            &mut tx,
            &caller.user_id,
            &caller.username,
            "delete_message",
            "message",
            Some(&id),
            Some(&target_name),
            reason.as_deref(),
            Some(&detail),
            at,
        )
        .await?;
        tx.commit().await?;
        Ok::<(), sqlx::Error>(())
    }
    .await;
    if let Err(db_error) = done {
        return db_fail(db_error, "admin message delete");
    }
    let newest: i64 = sqlx::query_scalar(
        "SELECT COALESCE(max(created_at), 0)::bigint FROM messages WHERE channel_id = $1",
    )
    .bind(&channel_id)
    .fetch_one(&caller.pool)
    .await
    .unwrap_or(0);
    crate::realtime_bridge::broadcast_channel(
        &state,
        &channel_id,
        &guild_id,
        json!({
            "type": "message:delete",
            "messageId": &id,
            "channelId": &channel_id,
            "latestAt": newest,
        }),
        None,
    )
    .await;
    Json(json!({ "ok": true, "messageId": id })).into_response()
}

/// POST `/api/admin/dm-messages/{message_id}/delete`.
pub(crate) async fn admin_delete_dm_message(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(message_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let caller = match caller(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Some(response) = require_operator(&caller, "change") {
        return response;
    }
    let row = db!(
        sqlx::query(
            "SELECT m.id, m.dm_id, m.author_id, m.content, u.username AS author_username
               FROM dm_messages m JOIN users u ON u.id = m.author_id
              WHERE m.id = $1",
        )
        .bind(&message_id)
        .fetch_optional(&caller.pool)
        .await,
        "admin dm message lookup"
    );
    let Some(row) = row else {
        return error(StatusCode::NOT_FOUND, "Message not found.");
    };
    let id: String = db!(row.try_get("id"), "admin dm message row");
    let dm_id: String = db!(row.try_get("dm_id"), "admin dm message row");
    let author_id: String = db!(row.try_get("author_id"), "admin dm message row");
    let content: String = db!(row.try_get("content"), "admin dm message row");
    let author_username: String = db!(row.try_get("author_username"), "admin dm message row");
    let dm = db!(
        sqlx::query("SELECT is_group, name, user_a, user_b, request_state FROM dms WHERE id = $1")
            .bind(&dm_id)
            .fetch_optional(&caller.pool)
            .await,
        "admin dm lookup"
    );
    let Some(dm) = dm else {
        return error(StatusCode::NOT_FOUND, "Message not found.");
    };
    let is_group: bool = db!(dm.try_get("is_group"), "admin dm row");
    let dm_name: Option<String> = db!(dm.try_get("name"), "admin dm row");
    let user_a: Option<String> = db!(dm.try_get("user_a"), "admin dm row");
    let user_b: Option<String> = db!(dm.try_get("user_b"), "admin dm row");
    let request_state: String = db!(dm.try_get("request_state"), "admin dm row");
    let target_name = delete_target_name(&content);
    let reason = optional_reason(&body);
    let where_text = if is_group {
        let raw = format!("group {}", dm_name.unwrap_or_default());
        js_trim(&raw).to_string()
    } else {
        "a direct conversation".to_string()
    };
    let detail = format!("In {where_text}, by @{author_username}");
    let at = now_ms() as i64;
    let done = async {
        let mut tx = caller.pool.begin().await?;
        sqlx::query("DELETE FROM dm_messages WHERE id = $1")
            .bind(&id)
            .execute(&mut *tx)
            .await?;
        write_operator_audit(
            &mut tx,
            &caller.user_id,
            &caller.username,
            "delete_dm_message",
            "message",
            Some(&id),
            Some(&target_name),
            reason.as_deref(),
            Some(&detail),
            at,
        )
        .await?;
        tx.commit().await?;
        Ok::<(), sqlx::Error>(())
    }
    .await;
    if let Err(db_error) = done {
        return db_fail(db_error, "admin dm message delete");
    }
    let member_ids: Vec<String> = if is_group {
        sqlx::query_scalar("SELECT user_id FROM dm_members WHERE dm_id = $1")
            .bind(&dm_id)
            .fetch_all(&caller.pool)
            .await
            .unwrap_or_default()
    } else {
        [user_a.clone(), user_b.clone()]
            .into_iter()
            .flatten()
            .collect()
    };
    let blocked = if is_group {
        false
    } else if let (Some(a), Some(b)) = (&user_a, &user_b) {
        sqlx::query_scalar::<_, i32>(
            "SELECT 1 FROM blocks
              WHERE (blocker_id = $1 AND blocked_id = $2)
                 OR (blocker_id = $2 AND blocked_id = $1) LIMIT 1",
        )
        .bind(a)
        .bind(b)
        .fetch_optional(&caller.pool)
        .await
        .ok()
        .flatten()
        .is_some()
    } else {
        false
    };
    let pending = !is_group && request_state == "pending";
    for member_id in &member_ids {
        if blocked && member_id != &author_id {
            continue;
        }
        let unread: i64 = if pending {
            0
        } else {
            sqlx::query_scalar::<_, i32>(
                "SELECT COUNT(*)::int FROM dm_messages
                  WHERE dm_id = $1 AND author_id <> $2
                    AND created_at > COALESCE(
                      (SELECT last_read_at FROM dm_reads WHERE dm_id = $1 AND user_id = $2), 0)",
            )
            .bind(&dm_id)
            .bind(member_id)
            .fetch_one(&caller.pool)
            .await
            .map(i64::from)
            .unwrap_or(0)
        };
        crate::realtime_bridge::send_to_user(
            &state,
            member_id,
            &json!({
                "type": "dm:delete",
                "dmId": &dm_id,
                "messageId": &id,
                "authorId": &author_id,
                "unread": unread,
            }),
        );
    }
    Json(json!({ "ok": true, "messageId": id })).into_response()
}

/// GET `/api/admin/servers`.
pub(crate) async fn admin_servers(
    State(state): State<AppState>,
    headers: HeaderMap,
    RawQuery(raw_query): RawQuery,
) -> Response {
    let caller = match caller(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Some(response) = require_operator(&caller, "read") {
        return response;
    }
    let raw_q = query_value(raw_query.as_deref().unwrap_or(""), "q").unwrap_or_default();
    let query = operator_text(&raw_q, 80);
    let pattern = format!("%{query}%");
    let rows = db!(
        sqlx::query(
            "SELECT g.id, g.name, g.created_at, g.listed, g.directory_blocked,
                    owner.id AS owner_id, owner.username AS owner_username,
                    owner.display_name AS owner_name,
                    (SELECT count(*)::int FROM guild_members gm WHERE gm.guild_id = g.id) AS member_count
               FROM guilds g JOIN users owner ON owner.id = g.owner_id
              WHERE ($1 = '' OR g.name ILIKE $2 OR owner.username ILIKE $2 OR owner.display_name ILIKE $2)
              ORDER BY g.created_at DESC
              LIMIT 50",
        )
        .bind(&query)
        .bind(&pattern)
        .fetch_all(&caller.pool)
        .await,
        "admin servers list"
    );
    let operator = operator_name();
    let mut servers = Vec::with_capacity(rows.len());
    for row in rows {
        let id: String = db!(row.try_get("id"), "admin server row");
        let name: String = db!(row.try_get("name"), "admin server row");
        let created_at: i64 = db!(row.try_get("created_at"), "admin server row");
        let listed: bool = db!(row.try_get("listed"), "admin server row");
        let blocked: bool = db!(row.try_get("directory_blocked"), "admin server row");
        let owner_id: String = db!(row.try_get("owner_id"), "admin server row");
        let owner_username: String = db!(row.try_get("owner_username"), "admin server row");
        let owner_name: String = db!(row.try_get("owner_name"), "admin server row");
        let member_count: i32 = db!(row.try_get("member_count"), "admin server row");
        let removable = owner_username.to_lowercase() != operator;
        servers.push(json!({
            "id": id,
            "name": name,
            "createdAt": created_at,
            "memberCount": member_count,
            "listed": listed,
            "blocked": blocked,
            "removable": removable,
            "owner": {
                "id": owner_id,
                "username": owner_username,
                "displayName": owner_name,
            },
        }));
    }
    Json(json!({ "servers": servers })).into_response()
}

/// POST `/api/admin/servers/{guild_id}/delete`.
pub(crate) async fn admin_delete_server(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let caller = match caller(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Some(response) = require_operator(&caller, "change") {
        return response;
    }
    let guild = db!(
        sqlx::query(
            "SELECT g.id, g.name, owner.username AS owner_username
               FROM guilds g JOIN users owner ON owner.id = g.owner_id
              WHERE g.id = $1",
        )
        .bind(&guild_id)
        .fetch_optional(&caller.pool)
        .await,
        "admin server lookup"
    );
    let Some(guild) = guild else {
        return error(StatusCode::NOT_FOUND, "Server not found.");
    };
    let id: String = db!(guild.try_get("id"), "admin server row");
    let name: String = db!(guild.try_get("name"), "admin server row");
    let owner_username: String = db!(guild.try_get("owner_username"), "admin server row");
    if owner_username.to_lowercase() == operator_name() {
        return error(
            StatusCode::BAD_REQUEST,
            "Servers owned by the operator cannot be removed here.",
        );
    }
    let Some(reason) = required_reason(&body) else {
        return error(
            StatusCode::BAD_REQUEST,
            "Write a reason with 3 characters or more.",
        );
    };
    let members: i32 = db!(
        sqlx::query_scalar("SELECT count(*)::int FROM guild_members WHERE guild_id = $1")
            .bind(&id)
            .fetch_one(&caller.pool)
            .await,
        "admin server member count"
    );
    let detail = format!("Owner @{owner_username}, {members} member(s)");
    let member_ids = crate::realtime_bridge::guild_members(&state, &id).await;
    let captured = crate::realtime_bridge::capture_guild_voice(&state, &caller.pool, &id).await;
    let at = now_ms() as i64;
    let done = async {
        let mut tx = caller.pool.begin().await?;
        sqlx::query("DELETE FROM guilds WHERE id = $1")
            .bind(&id)
            .execute(&mut *tx)
            .await?;
        write_operator_audit(
            &mut tx,
            &caller.user_id,
            &caller.username,
            "delete_server",
            "server",
            Some(&id),
            Some(&name),
            Some(&reason),
            Some(&detail),
            at,
        )
        .await?;
        tx.commit().await?;
        Ok::<(), sqlx::Error>(())
    }
    .await;
    if let Err(db_error) = done {
        return db_fail(db_error, "admin server delete");
    }
    crate::realtime_bridge::clear_captured_guild(&state, &captured);
    let channel_ids: Vec<String> = captured.iter().map(|room| room.room_id.clone()).collect();
    crate::bus_bridge::evict_voice_peers(&id, None, None, Some(&channel_ids));
    crate::realtime_bridge::send_to_users(
        &state,
        &member_ids,
        &json!({"type": "guild:delete", "guildId": &id}),
    );
    Json(json!({ "ok": true, "guildId": id })).into_response()
}

/* --------------------------------------------------------------------- audit */

/// GET `/api/admin/audit`.
pub(crate) async fn admin_audit(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let caller = match caller(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Some(response) = require_operator(&caller, "read") {
        return response;
    }
    let rows = db!(
        sqlx::query(
            "SELECT id, actor_name, action, target_type, target_id, target_name,
                    reason, detail, created_at
               FROM operator_audit
              ORDER BY created_at DESC, id DESC
              LIMIT 100",
        )
        .fetch_all(&caller.pool)
        .await,
        "operator audit list"
    );
    let mut entries = Vec::with_capacity(rows.len());
    for row in rows {
        entries.push(json!({
            "id": db!(row.try_get::<String, _>("id"), "operator audit row"),
            "actorName": db!(row.try_get::<String, _>("actor_name"), "operator audit row"),
            "action": db!(row.try_get::<String, _>("action"), "operator audit row"),
            "targetType": db!(row.try_get::<String, _>("target_type"), "operator audit row"),
            "targetId": db!(row.try_get::<Option<String>, _>("target_id"), "operator audit row"),
            "targetName": db!(row.try_get::<Option<String>, _>("target_name"), "operator audit row"),
            "reason": db!(row.try_get::<Option<String>, _>("reason"), "operator audit row"),
            "detail": db!(row.try_get::<Option<String>, _>("detail"), "operator audit row"),
            "createdAt": db!(row.try_get::<i64, _>("created_at"), "operator audit row"),
        }));
    }
    Json(json!({ "entries": entries })).into_response()
}

/* ----------------------------------------------------------------- directory */

/// GET `/api/admin/directory`.
pub(crate) async fn admin_directory(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let caller = match caller(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Some(response) = require_operator(&caller, "read") {
        return response;
    }
    let rows = db!(
        sqlx::query(
            "SELECT g.id, g.name, g.directory_blurb, g.directory_blocked,
                    owner.id AS owner_id, owner.username AS owner_username,
                    owner.display_name AS owner_name,
                    (SELECT count(*)::int FROM guild_members m WHERE m.guild_id = g.id) AS member_count
               FROM guilds g JOIN users owner ON owner.id = g.owner_id
              WHERE g.listed = TRUE OR g.directory_blocked = TRUE
              ORDER BY g.directory_blocked DESC, g.name ASC
              LIMIT 100",
        )
        .fetch_all(&caller.pool)
        .await,
        "admin directory list"
    );
    let mut servers = Vec::with_capacity(rows.len());
    for row in rows {
        let id: String = db!(row.try_get("id"), "admin directory row");
        let name: String = db!(row.try_get("name"), "admin directory row");
        let blurb: Option<String> = db!(row.try_get("directory_blurb"), "admin directory row");
        let blocked: bool = db!(row.try_get("directory_blocked"), "admin directory row");
        let owner_id: String = db!(row.try_get("owner_id"), "admin directory row");
        let owner_username: String = db!(row.try_get("owner_username"), "admin directory row");
        let owner_name: String = db!(row.try_get("owner_name"), "admin directory row");
        let member_count: i32 = db!(row.try_get("member_count"), "admin directory row");
        servers.push(json!({
            "id": id,
            "name": name,
            "blurb": blurb.unwrap_or_default(),
            "memberCount": member_count,
            "blocked": blocked,
            "owner": {
                "id": owner_id,
                "username": owner_username,
                "displayName": owner_name,
            },
        }));
    }
    Json(json!({ "servers": servers })).into_response()
}

/// POST `/api/admin/directory/{guild_id}/remove`.
pub(crate) async fn admin_directory_remove(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
) -> Response {
    let caller = match caller(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Some(response) = require_operator(&caller, "change") {
        return response;
    }
    let guild = db!(
        sqlx::query("SELECT id, name, listed, directory_blocked FROM guilds WHERE id = $1",)
            .bind(&guild_id)
            .fetch_optional(&caller.pool)
            .await,
        "admin directory lookup"
    );
    let Some(guild) = guild else {
        return error(StatusCode::NOT_FOUND, "That server is gone.");
    };
    let id: String = db!(guild.try_get("id"), "admin directory row");
    let name: String = db!(guild.try_get("name"), "admin directory row");
    let listed: bool = db!(guild.try_get("listed"), "admin directory row");
    let blocked: bool = db!(guild.try_get("directory_blocked"), "admin directory row");
    if !listed && blocked {
        return error(StatusCode::CONFLICT, "That server is already removed.");
    }
    if !listed {
        return error(
            StatusCode::NOT_FOUND,
            "That server is not in the public list.",
        );
    }
    let at = now_ms() as i64;
    let done = async {
        let mut tx = caller.pool.begin().await?;
        sqlx::query("UPDATE guilds SET listed = FALSE, directory_blocked = TRUE WHERE id = $1")
            .bind(&id)
            .execute(&mut *tx)
            .await?;
        write_operator_audit(
            &mut tx,
            &caller.user_id,
            &caller.username,
            "directory_remove",
            "server",
            Some(&id),
            Some(&name),
            None,
            Some("Removed from the public directory"),
            at,
        )
        .await?;
        tx.commit().await?;
        Ok::<(), sqlx::Error>(())
    }
    .await;
    if let Err(db_error) = done {
        return db_fail(db_error, "admin directory remove");
    }
    audit_log(
        &caller.pool,
        &id,
        &caller.user_id,
        "directory_remove",
        None,
        None,
        None,
    )
    .await;
    crate::realtime_bridge::broadcast_guild(
        &state,
        &id,
        json!({"type": "guild:update", "guildId": &id}),
        None,
    )
    .await;
    Json(json!({ "ok": true, "guildId": id })).into_response()
}

/// POST `/api/admin/directory/{guild_id}/restore`.
pub(crate) async fn admin_directory_restore(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
) -> Response {
    let caller = match caller(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Some(response) = require_operator(&caller, "change") {
        return response;
    }
    let guild = db!(
        sqlx::query("SELECT id, name, directory_blocked FROM guilds WHERE id = $1")
            .bind(&guild_id)
            .fetch_optional(&caller.pool)
            .await,
        "admin directory lookup"
    );
    let Some(guild) = guild else {
        return error(StatusCode::NOT_FOUND, "That server is gone.");
    };
    let id: String = db!(guild.try_get("id"), "admin directory row");
    let name: String = db!(guild.try_get("name"), "admin directory row");
    let blocked: bool = db!(guild.try_get("directory_blocked"), "admin directory row");
    if !blocked {
        return error(StatusCode::NOT_FOUND, "That server is not blocked.");
    }
    let at = now_ms() as i64;
    let done = async {
        let mut tx = caller.pool.begin().await?;
        sqlx::query("UPDATE guilds SET directory_blocked = FALSE WHERE id = $1")
            .bind(&id)
            .execute(&mut *tx)
            .await?;
        write_operator_audit(
            &mut tx,
            &caller.user_id,
            &caller.username,
            "directory_restore",
            "server",
            Some(&id),
            Some(&name),
            None,
            Some("Allowed to list in the public directory again"),
            at,
        )
        .await?;
        tx.commit().await?;
        Ok::<(), sqlx::Error>(())
    }
    .await;
    if let Err(db_error) = done {
        return db_fail(db_error, "admin directory restore");
    }
    audit_log(
        &caller.pool,
        &id,
        &caller.user_id,
        "directory_restore",
        None,
        None,
        None,
    )
    .await;
    crate::realtime_bridge::broadcast_guild(
        &state,
        &id,
        json!({"type": "guild:update", "guildId": &id}),
        None,
    )
    .await;
    Json(json!({ "ok": true, "guildId": id })).into_response()
}

/* ----------------------------------------------------------------------- csv */

fn iso_from_ms(ms: i64) -> String {
    let days = ms.div_euclid(86_400_000);
    let rem = ms.rem_euclid(86_400_000);
    let hours = rem / 3_600_000;
    let minutes = (rem % 3_600_000) / 60_000;
    let seconds = (rem % 60_000) / 1_000;
    let millis = rem % 1_000;
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let mut year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = mp + if mp < 10 { 3 } else { -9 };
    if month <= 2 {
        year += 1;
    }
    format!("{year:04}-{month:02}-{day:02}T{hours:02}:{minutes:02}:{seconds:02}.{millis:03}Z")
}

fn csv_cell(raw: &str) -> String {
    let safe = if raw.starts_with(['=', '+', '-', '@', '\t', '\r']) {
        format!("'{raw}")
    } else {
        raw.to_string()
    };
    format!("\"{}\"", safe.replace('"', "\"\""))
}

/// GET `/api/admin/users.csv`.
pub(crate) async fn admin_users_csv(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let caller = match caller(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Some(response) = require_operator(&caller, "read") {
        return response;
    }
    let rows = db!(
        sqlx::query(
            "SELECT u.username, u.display_name, u.created_at, u.totp_enabled,
                    (SELECT count(*) FROM guild_members m WHERE m.user_id = u.id) AS guilds,
                    (SELECT count(*) FROM messages m WHERE m.author_id = u.id) AS messages
               FROM users u
              ORDER BY u.created_at ASC",
        )
        .fetch_all(&caller.pool)
        .await,
        "admin users csv"
    );
    let mut lines = vec!["username,display_name,joined_at,guilds,messages,two_factor".to_string()];
    for row in rows {
        let username: String = db!(row.try_get("username"), "csv row");
        let display_name: Option<String> = db!(row.try_get("display_name"), "csv row");
        let created_at: i64 = db!(row.try_get("created_at"), "csv row");
        let totp_enabled: Option<bool> = db!(row.try_get("totp_enabled"), "csv row");
        let guilds: i64 = db!(row.try_get::<Option<i64>, _>("guilds"), "csv row").unwrap_or(0);
        let messages: i64 = db!(row.try_get::<Option<i64>, _>("messages"), "csv row").unwrap_or(0);
        let cells = [
            csv_cell(&username),
            csv_cell(&display_name.unwrap_or_default()),
            csv_cell(&iso_from_ms(created_at)),
            csv_cell(&guilds.to_string()),
            csv_cell(&messages.to_string()),
            csv_cell(if totp_enabled.unwrap_or(false) {
                "yes"
            } else {
                "no"
            }),
        ];
        lines.push(cells.join(","));
    }
    let body = lines.join("\n");
    let mut response = Response::new(Body::from(body));
    *response.status_mut() = StatusCode::OK;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        header::HeaderValue::from_static("text/csv; charset=utf-8"),
    );
    response.headers_mut().insert(
        header::CONTENT_DISPOSITION,
        header::HeaderValue::from_static("attachment; filename=\"cove-users.csv\""),
    );
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn operator_text_removes_control_bytes_without_collapsing_spaces() {
        assert_eq!(operator_text("  a\n\t b\u{0}c  ", 40), "a\n\t bc");
        assert_eq!(operator_text("  a   b  ", 40), "a   b");
        assert_eq!(operator_text("abc", 2), "ab");
    }

    #[test]
    fn csv_cells_escape_formulas_and_quotes() {
        assert_eq!(csv_cell("hello"), "\"hello\"");
        assert_eq!(csv_cell("=SUM(A1)"), "\"'=SUM(A1)\"");
        assert_eq!(csv_cell("a\"b"), "\"a\"\"b\"");
        assert_eq!(csv_cell("@name"), "\"'@name\"");
    }

    #[test]
    fn iso_time_matches_javascript_iso_string() {
        assert_eq!(iso_from_ms(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_from_ms(1_000), "1970-01-01T00:00:01.000Z");
        assert_eq!(iso_from_ms(1_798_078_476_029), "2026-12-24T02:14:36.029Z");
    }

    #[test]
    fn report_context_parse_matches_node() {
        assert_eq!(parse_context(None), Value::Null);
        assert_eq!(parse_context(Some(String::new())), Value::Null);
        assert_eq!(
            parse_context(Some("{\"kind\":\"group\"}".into())),
            json!({"kind": "group"})
        );
        assert_eq!(parse_context(Some("not json".into())), Value::Null);
    }
}
