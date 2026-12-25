//! Webhooks, ported from Node `server/routes/webhooks.mjs`.
//!
//! Message create, edit and delete events go through the local realtime hub;
//! push delivery and mention inboxes stay in their own modules.

use crate::access::{channel_access, channel_allows, signed_user, Channel, MENTION_EVERYONE_BIT};
use crate::auth::{
    constant_time_equal, error, public_user, sha256_hex, take_rate_limit, truncate_utf16,
};
use crate::automod::enforce_automod;
use crate::guild::{audit_log, db_fail, require_admin_2fa, require_guild};
use crate::messages::{deliver_mentions, load_message, mentions_everyone, shape_single};
use crate::preferences::is_uuid;
use crate::util::{clean_line, js_len, js_string_value, js_trim, js_truthy};
use crate::{now_ms, AppState};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post};
use axum::{Json, Router};
use base64::Engine as _;
use serde_json::{json, Map, Value};
use sqlx::{PgPool, Row};
use url::Url;
use uuid::Uuid;

const MAX_WEBHOOKS: i64 = 10;

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/guilds/{guild_id}/webhooks",
            get(list_webhooks).post(create_webhook),
        )
        .route(
            "/api/guilds/{guild_id}/webhooks/{webhook_id}/rotate",
            post(rotate_webhook),
        )
        .route(
            "/api/guilds/{guild_id}/webhooks/{webhook_id}",
            delete(delete_webhook),
        )
        .route("/api/webhooks/{webhook_id}/{token}", post(webhook_post))
        .route(
            "/api/webhooks/{webhook_id}/{token}/messages/{message_id}",
            patch(webhook_edit).delete(webhook_delete),
        )
}

fn webhook_token_valid(token: &str) -> bool {
    let bytes = token.as_bytes();
    (24..=128).contains(&bytes.len())
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'_' || *byte == b'-')
}

/// Node `crypto.randomBytes(24).toString('base64url')`.
fn new_webhook_token() -> String {
    let first = Uuid::new_v4();
    let second = Uuid::new_v4();
    let mut bytes = [0u8; 24];
    bytes[..16].copy_from_slice(first.as_bytes());
    bytes[16..].copy_from_slice(&second.as_bytes()[..8]);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

fn webhook_view(
    id: &str,
    name: &str,
    channel_id: &str,
    channel_name: Option<&str>,
    created_at: i64,
) -> Value {
    json!({
        "id": id,
        "name": name,
        "channelId": channel_id,
        "channelName": channel_name,
        "createdAt": created_at,
    })
}

async fn manager(pool: &PgPool, guild_id: &str, user_id: &str) -> Result<(), Response> {
    let access = require_guild(pool, guild_id, user_id, "manageGuild").await?;
    require_admin_2fa(pool, guild_id, user_id, &access).await?;
    Ok(())
}

/// GET `/api/guilds/:guildId/webhooks`.
async fn list_webhooks(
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
    type WebhookListRow = (String, String, String, Option<String>, i64);
    let rows: Result<Vec<WebhookListRow>, sqlx::Error> = sqlx::query_as(
        "SELECT w.id, w.name, w.channel_id, c.name AS channel_name, w.created_at
               FROM webhooks w JOIN channels c ON c.id = w.channel_id
              WHERE w.guild_id = $1 ORDER BY w.created_at ASC",
    )
    .bind(&guild_id)
    .fetch_all(&pool)
    .await;
    let rows = match rows {
        Ok(rows) => rows,
        Err(db_error) => return db_fail(db_error, "webhook list"),
    };
    let webhooks: Vec<Value> = rows
        .iter()
        .map(|(id, name, channel_id, channel_name, created_at)| {
            webhook_view(id, name, channel_id, channel_name.as_deref(), *created_at)
        })
        .collect();
    Json(json!({ "webhooks": webhooks })).into_response()
}

/// POST `/api/guilds/:guildId/webhooks`.
async fn create_webhook(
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
    if !take_rate_limit(&format!("webhook-create:{user_id}"), 20, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    if let Err(response) = manager(&pool, &guild_id, &user_id).await {
        return response;
    }
    let name = clean_line(&js_string_value(body.get("name")), 80);
    if name.is_empty() {
        return error(StatusCode::BAD_REQUEST, "Give the webhook a name.");
    }
    let channel_id = js_trim(&js_string_value(body.get("channelId"))).to_string();
    if !is_uuid(&channel_id) {
        return error(StatusCode::BAD_REQUEST, "Pick a text channel.");
    }
    let channel: Result<Option<(String, String)>, sqlx::Error> =
        sqlx::query_as("SELECT name, type FROM channels WHERE id = $1 AND guild_id = $2")
            .bind(&channel_id)
            .bind(&guild_id)
            .fetch_optional(&pool)
            .await;
    let channel_name = match channel {
        Ok(Some((channel_name, kind))) if kind == "text" => channel_name,
        Ok(_) => {
            return error(
                StatusCode::BAD_REQUEST,
                "Webhooks can only post in text channels.",
            )
        }
        Err(db_error) => return db_fail(db_error, "webhook channel lookup"),
    };
    let count: i32 =
        match sqlx::query_scalar("SELECT count(*)::int FROM webhooks WHERE guild_id = $1")
            .bind(&guild_id)
            .fetch_one(&pool)
            .await
        {
            Ok(count) => count,
            Err(db_error) => return db_fail(db_error, "webhook count"),
        };
    if i64::from(count) >= MAX_WEBHOOKS {
        return error(
            StatusCode::BAD_REQUEST,
            "A server can hold 10 webhooks. Remove one first.",
        );
    }
    let id = Uuid::new_v4().to_string();
    let token = new_webhook_token();
    let created_at = at as i64;
    let inserted = sqlx::query(
        "INSERT INTO webhooks (id, guild_id, channel_id, name, token_hash, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)",
    )
    .bind(&id)
    .bind(&guild_id)
    .bind(&channel_id)
    .bind(&name)
    .bind(sha256_hex(&token))
    .bind(&user_id)
    .bind(created_at)
    .execute(&pool)
    .await;
    if let Err(db_error) = inserted {
        return db_fail(db_error, "webhook create");
    }
    audit_log(
        &pool,
        &guild_id,
        &user_id,
        "webhook_create",
        Some(&id),
        Some(&name),
        Some(&channel_name),
    )
    .await;
    (
        StatusCode::CREATED,
        Json(json!({
            "webhook": webhook_view(&id, &name, &channel_id, Some(&channel_name), created_at),
            "url": format!("/api/webhooks/{id}/{token}"),
        })),
    )
        .into_response()
}

/// POST `/api/guilds/:guildId/webhooks/:webhookId/rotate`.
async fn rotate_webhook(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((guild_id, webhook_id)): Path<(String, String)>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Err(response) = manager(&pool, &guild_id, &user_id).await {
        return response;
    }
    let row: Result<Option<(String, String)>, sqlx::Error> =
        sqlx::query_as("SELECT id, name FROM webhooks WHERE id = $1 AND guild_id = $2")
            .bind(&webhook_id)
            .bind(&guild_id)
            .fetch_optional(&pool)
            .await;
    let (id, name) = match row {
        Ok(Some(row)) => row,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Webhook not found."),
        Err(db_error) => return db_fail(db_error, "webhook lookup"),
    };
    let token = new_webhook_token();
    let updated = sqlx::query("UPDATE webhooks SET token_hash = $1 WHERE id = $2")
        .bind(sha256_hex(&token))
        .bind(&id)
        .execute(&pool)
        .await;
    if let Err(db_error) = updated {
        return db_fail(db_error, "webhook rotate");
    }
    audit_log(
        &pool,
        &guild_id,
        &user_id,
        "webhook_token",
        Some(&id),
        Some(&name),
        None,
    )
    .await;
    Json(json!({ "url": format!("/api/webhooks/{id}/{token}") })).into_response()
}

/// DELETE `/api/guilds/:guildId/webhooks/:webhookId`.
async fn delete_webhook(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((guild_id, webhook_id)): Path<(String, String)>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Err(response) = manager(&pool, &guild_id, &user_id).await {
        return response;
    }
    let row: Result<Option<(String, String)>, sqlx::Error> =
        sqlx::query_as("SELECT id, name FROM webhooks WHERE id = $1 AND guild_id = $2")
            .bind(&webhook_id)
            .bind(&guild_id)
            .fetch_optional(&pool)
            .await;
    let (id, name) = match row {
        Ok(Some(row)) => row,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Webhook not found."),
        Err(db_error) => return db_fail(db_error, "webhook lookup"),
    };
    let removed = sqlx::query("DELETE FROM webhooks WHERE id = $1")
        .bind(&id)
        .execute(&pool)
        .await;
    if let Err(db_error) = removed {
        return db_fail(db_error, "webhook delete");
    }
    audit_log(
        &pool,
        &guild_id,
        &user_id,
        "webhook_delete",
        Some(&id),
        Some(&name),
        None,
    )
    .await;
    Json(json!({ "ok": true })).into_response()
}

struct Webhook {
    id: String,
    guild_id: String,
    channel_id: String,
    name: String,
    created_by: Option<String>,
    guild_owner_id: String,
}

async fn load_webhook(pool: &PgPool, webhook_id: &str, token: &str) -> Result<Webhook, Response> {
    if !is_uuid(webhook_id) || !webhook_token_valid(token) {
        return Err(error(StatusCode::NOT_FOUND, "Webhook not found."));
    }
    let row = sqlx::query(
        "SELECT w.id, w.guild_id, w.channel_id, w.name, w.token_hash, w.created_by,
                c.type AS channel_type, g.owner_id AS guild_owner_id
           FROM webhooks w
           JOIN channels c ON c.id = w.channel_id
           JOIN guilds g ON g.id = w.guild_id
          WHERE w.id = $1",
    )
    .bind(webhook_id)
    .fetch_optional(pool)
    .await
    .map_err(|db_error| db_fail(db_error, "webhook lookup"))?;
    let Some(row) = row else {
        return Err(error(StatusCode::NOT_FOUND, "Webhook not found."));
    };
    let stored: String = row
        .try_get("token_hash")
        .map_err(|db_error| db_fail(db_error, "webhook row"))?;
    let expected = sha256_hex(token);
    if !constant_time_equal(stored.as_bytes(), expected.as_bytes()) {
        return Err(error(StatusCode::NOT_FOUND, "Webhook not found."));
    }
    let channel_type: String = row
        .try_get("channel_type")
        .map_err(|db_error| db_fail(db_error, "webhook row"))?;
    if channel_type != "text" {
        return Err(error(
            StatusCode::CONFLICT,
            "This webhook channel is not a text channel.",
        ));
    }
    Ok(Webhook {
        id: row
            .try_get("id")
            .map_err(|db_error| db_fail(db_error, "webhook row"))?,
        guild_id: row
            .try_get("guild_id")
            .map_err(|db_error| db_fail(db_error, "webhook row"))?,
        channel_id: row
            .try_get("channel_id")
            .map_err(|db_error| db_fail(db_error, "webhook row"))?,
        name: row
            .try_get("name")
            .map_err(|db_error| db_fail(db_error, "webhook row"))?,
        created_by: row
            .try_get("created_by")
            .map_err(|db_error| db_fail(db_error, "webhook row"))?,
        guild_owner_id: row
            .try_get("guild_owner_id")
            .map_err(|db_error| db_fail(db_error, "webhook row"))?,
    })
}

struct Sender {
    actor_id: String,
    is_bot: bool,
}

/// Node `webhookSender`: the webhook acts with the rights of its maker, or the
/// owner if that account has left the server.
async fn webhook_sender(
    pool: &PgPool,
    webhook: &Webhook,
    content: &str,
) -> Result<Sender, Response> {
    let mut actor_id = webhook.guild_owner_id.clone();
    if let Some(created_by) = &webhook.created_by {
        let maker: Option<i32> =
            sqlx::query_scalar("SELECT 1 FROM guild_members WHERE guild_id = $1 AND user_id = $2")
                .bind(&webhook.guild_id)
                .bind(created_by)
                .fetch_optional(pool)
                .await
                .map_err(|db_error| db_fail(db_error, "webhook maker lookup"))?;
        if maker.is_some() {
            actor_id = created_by.clone();
        }
    }
    let access = channel_access(pool, &webhook.channel_id, &webhook.guild_id, &actor_id)
        .await
        .map_err(|db_error| db_fail(db_error, "webhook channel access"))?;
    let Some(access) = access else {
        return Err(error(
            StatusCode::FORBIDDEN,
            "This webhook cannot post in that channel.",
        ));
    };
    if !channel_allows(&access, "sendMessages") {
        return Err(error(
            StatusCode::FORBIDDEN,
            "This webhook cannot post in that channel.",
        ));
    }
    if mentions_everyone(content) && access.bits & MENTION_EVERYONE_BIT == 0 {
        return Err(error(
            StatusCode::FORBIDDEN,
            "This webhook cannot ping everyone in this server.",
        ));
    }
    let timed_out: Option<i32> = sqlx::query_scalar(
        "SELECT 1 FROM guild_timeouts
          WHERE guild_id = $1 AND user_id = $2 AND until > $3 LIMIT 1",
    )
    .bind(&webhook.guild_id)
    .bind(&actor_id)
    .bind(now_ms() as i64)
    .fetch_optional(pool)
    .await
    .map_err(|db_error| db_fail(db_error, "webhook timeout lookup"))?;
    if timed_out.is_some() {
        return Err(error(
            StatusCode::FORBIDDEN,
            "This webhook is timed out in that server.",
        ));
    }
    let actor = sqlx::query("SELECT * FROM users WHERE id = $1")
        .bind(&actor_id)
        .fetch_optional(pool)
        .await
        .map_err(|db_error| db_fail(db_error, "webhook actor lookup"))?;
    let Some(actor) = actor else {
        return Err(error(StatusCode::NOT_FOUND, "Webhook owner not found."));
    };
    let is_bot: bool = actor
        .try_get::<Option<bool>, _>("is_bot")
        .ok()
        .flatten()
        .unwrap_or(false);
    Ok(Sender { actor_id, is_bot })
}

fn avatar_value(body: &Value) -> Option<&Value> {
    match body.get("avatar_url") {
        Some(value) if !value.is_null() => Some(value),
        _ => body.get("avatarUrl"),
    }
}

/// POST `/api/webhooks/:webhookId/:token`.
async fn webhook_post(
    State(state): State<AppState>,
    Path((webhook_id, token)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    if !is_uuid(&webhook_id) {
        return error(StatusCode::NOT_FOUND, "Webhook not found.");
    }
    let Some(pool) = state.db.clone() else {
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Something went wrong on the server.",
        );
    };
    let at = now_ms();
    if !take_rate_limit(&format!("webhook:{webhook_id}"), 30, 10_000, at) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "This webhook is posting too fast.",
        );
    }
    let webhook = match load_webhook(&pool, &webhook_id, &token).await {
        Ok(webhook) => webhook,
        Err(response) => return response,
    };
    let raw_content = match body.get("content") {
        Some(Value::String(text)) => js_trim(text).to_string(),
        _ => String::new(),
    };
    if js_len(&raw_content) > 2000 {
        return error(
            StatusCode::BAD_REQUEST,
            "Webhook content can be up to 2000 characters.",
        );
    }
    let content = raw_content;
    let embeds = match sanitize_embeds(body.get("embeds")) {
        Ok(embeds) => embeds,
        Err(message) => return error(StatusCode::BAD_REQUEST, &message),
    };
    if content.is_empty() && embeds.is_empty() {
        return error(StatusCode::BAD_REQUEST, "Send content or an embed.");
    }
    let override_name = clean_line(&js_string_value(body.get("username")), 80);
    let display_name = if override_name.is_empty() {
        webhook.name.clone()
    } else {
        override_name
    };
    let avatar = avatar_value(&body).and_then(|value| clean_url(Some(value), 512));
    let sender = match webhook_sender(&pool, &webhook, &content).await {
        Ok(sender) => sender,
        Err(response) => return response,
    };
    match crate::access::needs_screening(&pool, &webhook.guild_id, &sender.actor_id).await {
        Ok(true) => {
            return error(
                StatusCode::FORBIDDEN,
                "Accept the server rules before posting messages.",
            )
        }
        Ok(false) => {}
        Err(db_error) => return db_fail(db_error, "webhook screening lookup"),
    }
    match enforce_automod(
        &state,
        &pool,
        &webhook.guild_id,
        &webhook.channel_id,
        &sender.actor_id,
        sender.is_bot,
        &content,
        at,
    )
    .await
    {
        Ok(Some((status, message))) => return error(status, &message),
        Ok(None) => {}
        Err(db_error) => return db_fail(db_error, "webhook automod"),
    }
    let id = Uuid::new_v4().to_string();
    let created_at = at as i64;
    let embeds_json = serde_json::to_string(&embeds).unwrap_or_else(|_| "[]".to_string());
    let inserted = sqlx::query(
        "INSERT INTO messages
           (id, channel_id, author_id, content, created_at, embeds, webhook_name, webhook_avatar_url, webhook_id)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)",
    )
    .bind(&id)
    .bind(&webhook.channel_id)
    .bind(&sender.actor_id)
    .bind(&content)
    .bind(created_at)
    .bind(&embeds_json)
    .bind(&display_name)
    .bind(&avatar)
    .bind(&webhook.id)
    .execute(&pool)
    .await;
    if let Err(db_error) = inserted {
        return db_fail(db_error, "webhook message insert");
    }
    let message = match load_message(&pool, &id).await {
        Ok(Some(row)) => match shape_single(&pool, &row, None).await {
            Ok(message) => message,
            Err(db_error) => return db_fail(db_error, "webhook message shape"),
        },
        Ok(None) => {
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Something went wrong on the server.",
            )
        }
        Err(db_error) => return db_fail(db_error, "webhook message load"),
    };
    if !content.is_empty() {
        let channel = Channel {
            id: webhook.channel_id.clone(),
            guild_id: webhook.guild_id.clone(),
            kind: "text".to_string(),
            slowmode_seconds: 0,
        };
        deliver_mentions(
            &state,
            &pool,
            &channel,
            &sender.actor_id,
            &id,
            &content,
            created_at,
        )
        .await;
    }
    let author = match sqlx::query("SELECT * FROM users WHERE id = $1")
        .bind(&sender.actor_id)
        .fetch_optional(&pool)
        .await
    {
        Ok(Some(row)) => public_user(&row)
            .ok()
            .and_then(|user| serde_json::to_value(user).ok())
            .unwrap_or(Value::Null),
        Ok(None) => Value::Null,
        Err(db_error) => {
            tracing::warn!(%db_error, "webhook author lookup for broadcast failed");
            Value::Null
        }
    };
    crate::realtime_bridge::broadcast_channel(
        &state,
        &webhook.channel_id,
        &webhook.guild_id,
        json!({
            "type": "message:create",
            "message": &message,
            "author": author,
        }),
        None,
    )
    .await;
    (StatusCode::CREATED, Json(json!({ "message": message }))).into_response()
}

fn parse_embeds(text: Option<&str>) -> Vec<Value> {
    match text.and_then(|raw| serde_json::from_str::<Value>(raw).ok()) {
        Some(Value::Array(items)) => items,
        _ => Vec::new(),
    }
}

/// PATCH `/api/webhooks/:webhookId/:token/messages/:messageId`.
async fn webhook_edit(
    State(state): State<AppState>,
    Path((webhook_id, token, message_id)): Path<(String, String, String)>,
    Json(body): Json<Value>,
) -> Response {
    if !is_uuid(&message_id) {
        return error(StatusCode::NOT_FOUND, "Message not found.");
    }
    let Some(pool) = state.db.clone() else {
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Something went wrong on the server.",
        );
    };
    let at = now_ms();
    if !take_rate_limit(&format!("webhook-edit:{webhook_id}"), 60, 10_000, at) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "This webhook is editing too fast.",
        );
    }
    let webhook = match load_webhook(&pool, &webhook_id, &token).await {
        Ok(webhook) => webhook,
        Err(response) => return response,
    };
    let exists: Result<Option<String>, sqlx::Error> = sqlx::query_scalar(
        "SELECT id FROM messages WHERE id = $1 AND channel_id = $2 AND webhook_id = $3",
    )
    .bind(&message_id)
    .bind(&webhook.channel_id)
    .bind(&webhook.id)
    .fetch_optional(&pool)
    .await;
    match exists {
        Ok(Some(_)) => {}
        Ok(None) => return error(StatusCode::NOT_FOUND, "Message not found."),
        Err(db_error) => return db_fail(db_error, "webhook message lookup"),
    }
    let row = match load_message(&pool, &message_id).await {
        Ok(Some(row)) => row,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Message not found."),
        Err(db_error) => return db_fail(db_error, "webhook message load"),
    };
    let mut content = row.content.clone();
    if let Some(value) = body.get("content") {
        let Some(text) = value.as_str() else {
            return error(StatusCode::BAD_REQUEST, "Webhook content must be text.");
        };
        let raw_content = js_trim(text);
        if js_len(raw_content) > 2000 {
            return error(
                StatusCode::BAD_REQUEST,
                "Webhook content can be up to 2000 characters.",
            );
        }
        content = raw_content.to_string();
    }
    let mut embeds = parse_embeds(row.embeds_text.as_deref());
    if let Some(value) = body.get("embeds") {
        match sanitize_embeds(Some(value)) {
            Ok(clean) => embeds = clean,
            Err(message) => return error(StatusCode::BAD_REQUEST, &message),
        }
    }
    if content.is_empty() && embeds.is_empty() {
        return error(StatusCode::BAD_REQUEST, "Send content or an embed.");
    }
    let sender = match webhook_sender(&pool, &webhook, &content).await {
        Ok(sender) => sender,
        Err(response) => return response,
    };
    match crate::access::needs_screening(&pool, &webhook.guild_id, &sender.actor_id).await {
        Ok(true) => {
            return error(
                StatusCode::FORBIDDEN,
                "Accept the server rules before editing messages.",
            )
        }
        Ok(false) => {}
        Err(db_error) => return db_fail(db_error, "webhook screening lookup"),
    }
    match enforce_automod(
        &state,
        &pool,
        &webhook.guild_id,
        &webhook.channel_id,
        &sender.actor_id,
        sender.is_bot,
        &content,
        at,
    )
    .await
    {
        Ok(Some((status, message))) => return error(status, &message),
        Ok(None) => {}
        Err(db_error) => return db_fail(db_error, "webhook automod"),
    }
    let edited = at as i64;
    let embeds_json = serde_json::to_string(&embeds).unwrap_or_else(|_| "[]".to_string());
    let updated = sqlx::query(
        "UPDATE messages SET content = $1, embeds = $2::jsonb, edited_at = $3 WHERE id = $4",
    )
    .bind(&content)
    .bind(&embeds_json)
    .bind(edited)
    .bind(&row.id)
    .execute(&pool)
    .await;
    if let Err(db_error) = updated {
        return db_fail(db_error, "webhook message update");
    }
    let message = match load_message(&pool, &row.id).await {
        Ok(Some(row)) => match shape_single(&pool, &row, None).await {
            Ok(message) => message,
            Err(db_error) => return db_fail(db_error, "webhook message shape"),
        },
        Ok(None) => return error(StatusCode::NOT_FOUND, "Message not found."),
        Err(db_error) => return db_fail(db_error, "webhook message load"),
    };
    crate::realtime_bridge::broadcast_channel(
        &state,
        &webhook.channel_id,
        &webhook.guild_id,
        json!({"type": "message:update", "message": &message}),
        None,
    )
    .await;
    Json(json!({ "message": message })).into_response()
}

/// DELETE `/api/webhooks/:webhookId/:token/messages/:messageId`.
async fn webhook_delete(
    State(state): State<AppState>,
    Path((webhook_id, token, message_id)): Path<(String, String, String)>,
) -> Response {
    if !is_uuid(&message_id) {
        return error(StatusCode::NOT_FOUND, "Message not found.");
    }
    let Some(pool) = state.db.clone() else {
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Something went wrong on the server.",
        );
    };
    let at = now_ms();
    if !take_rate_limit(&format!("webhook-delete:{webhook_id}"), 60, 10_000, at) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "This webhook is deleting too fast.",
        );
    }
    let webhook = match load_webhook(&pool, &webhook_id, &token).await {
        Ok(webhook) => webhook,
        Err(response) => return response,
    };
    let exists: Result<Option<String>, sqlx::Error> = sqlx::query_scalar(
        "SELECT id FROM messages WHERE id = $1 AND channel_id = $2 AND webhook_id = $3",
    )
    .bind(&message_id)
    .bind(&webhook.channel_id)
    .bind(&webhook.id)
    .fetch_optional(&pool)
    .await;
    let id = match exists {
        Ok(Some(id)) => id,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Message not found."),
        Err(db_error) => return db_fail(db_error, "webhook message lookup"),
    };
    let removed = sqlx::query("DELETE FROM messages WHERE id = $1")
        .bind(&id)
        .execute(&pool)
        .await;
    if let Err(db_error) = removed {
        return db_fail(db_error, "webhook message delete");
    }
    let newest: i64 = sqlx::query_scalar(
        "SELECT COALESCE(max(created_at), 0)::bigint FROM messages WHERE channel_id = $1",
    )
    .bind(&webhook.channel_id)
    .fetch_one(&pool)
    .await
    .unwrap_or(0);
    crate::realtime_bridge::broadcast_channel(
        &state,
        &webhook.channel_id,
        &webhook.guild_id,
        json!({
            "type": "message:delete",
            "messageId": &id,
            "channelId": &webhook.channel_id,
            "latestAt": newest,
        }),
        None,
    )
    .await;
    Json(json!({ "ok": true })).into_response()
}

/* ---------- embeds (Node server/embeds.mjs) ---------- */

fn clean_block(value: Option<&Value>, max: usize) -> String {
    let raw = js_string_value(value).replace("\r\n", "\n");
    let replaced: String = raw
        .chars()
        .map(|ch| {
            if matches!(ch as u32, 0..=8 | 0x0b | 0x0c | 0x0e..=0x1f | 0x7f) {
                ' '
            } else {
                ch
            }
        })
        .collect();
    truncate_utf16(js_trim(&replaced), max)
}

fn clean_url(value: Option<&Value>, max: usize) -> Option<String> {
    let raw = js_trim(&js_string_value(value)).to_string();
    if raw.is_empty() || js_len(&raw) > max {
        return None;
    }
    let parsed = Url::parse(&raw).ok()?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return None;
    }
    Some(parsed.to_string())
}

fn clean_color(value: Option<&Value>) -> Option<String> {
    if let Some(Value::Number(number)) = value {
        if let Some(as_int) = number.as_i64() {
            if (0..=0xffffff).contains(&as_int) && number.as_u64() == Some(as_int as u64) {
                return Some(format!("#{as_int:06x}"));
            }
        }
        if let Some(as_float) = number.as_f64() {
            if as_float.fract() == 0.0 && (0.0..=16_777_215.0).contains(&as_float) {
                return Some(format!("#{:06x}", as_float as i64));
            }
        }
    }
    let raw = js_trim(&js_string_value(value))
        .trim_start_matches('#')
        .to_string();
    if raw.len() == 6 && raw.chars().all(|ch| ch.is_ascii_hexdigit()) {
        return Some(format!("#{}", raw.to_lowercase()));
    }
    None
}

/// Node `sanitizeEmbeds`: keeps only safe http(s) links and plain text.
fn sanitize_embeds(input: Option<&Value>) -> Result<Vec<Value>, String> {
    let Some(input) = input else {
        return Ok(Vec::new());
    };
    if input.is_null() {
        return Ok(Vec::new());
    }
    let Some(items) = input.as_array() else {
        return Err("Embeds must be a list.".to_string());
    };
    if items.len() > 10 {
        return Err("A message can have up to 10 embeds.".to_string());
    }
    let mut embeds = Vec::new();
    let mut total_text = 0usize;
    for raw in items {
        let Some(obj) = raw.as_object() else {
            return Err("Each embed must be an object.".to_string());
        };
        let mut embed = Map::new();
        let title = clean_line(&js_string_value(obj.get("title")), 256);
        if !title.is_empty() {
            total_text += js_len(&title);
            embed.insert("title".to_string(), json!(title));
        }
        let description = clean_block(obj.get("description"), 4096);
        if !description.is_empty() {
            total_text += js_len(&description);
            embed.insert("description".to_string(), json!(description));
        }
        if let Some(url) = clean_url(obj.get("url"), 2048) {
            embed.insert("url".to_string(), json!(url));
        }
        if let Some(color) = clean_color(obj.get("color")) {
            embed.insert("color".to_string(), json!(color));
        }
        if let Some(Value::Object(author_raw)) = obj.get("author") {
            let name = clean_line(&js_string_value(author_raw.get("name")), 256);
            if !name.is_empty() {
                let mut author = Map::new();
                author.insert("name".to_string(), json!(name.clone()));
                if let Some(url) = clean_url(author_raw.get("url"), 2048) {
                    author.insert("url".to_string(), json!(url));
                }
                let icon_raw = match author_raw.get("icon_url") {
                    Some(inner) if !inner.is_null() => Some(inner),
                    _ => author_raw.get("iconUrl"),
                };
                if let Some(icon) = clean_url(icon_raw, 512) {
                    author.insert("iconUrl".to_string(), json!(icon));
                }
                embed.insert("author".to_string(), Value::Object(author));
                total_text += js_len(&name);
            }
        }
        if let Some(Value::Object(footer_raw)) = obj.get("footer") {
            let text = clean_line(&js_string_value(footer_raw.get("text")), 2048);
            if !text.is_empty() {
                let mut footer = Map::new();
                footer.insert("text".to_string(), json!(text.clone()));
                let fallback = footer_raw.get("iconUrl").unwrap_or(&Value::Null);
                let icon_raw = match footer_raw.get("icon_url") {
                    Some(inner) if !inner.is_null() => Some(inner),
                    _ => Some(fallback),
                }
                .filter(|value| !value.is_null());
                if let Some(icon) = clean_url(icon_raw, 512) {
                    footer.insert("iconUrl".to_string(), json!(icon));
                }
                embed.insert("footer".to_string(), Value::Object(footer));
                total_text += js_len(&text);
            }
        }
        let image_raw = match obj.get("image") {
            Some(Value::Object(image)) => match image.get("url") {
                Some(inner) if !inner.is_null() => Some(inner),
                _ => Some(obj.get("image").unwrap_or(&Value::Null)),
            },
            Some(inner) => Some(inner),
            None => None,
        }
        .filter(|value| !value.is_null());
        if let Some(image) = clean_url(image_raw, 2048) {
            embed.insert("image".to_string(), json!(image));
        }
        let thumbnail_raw = match obj.get("thumbnail") {
            Some(Value::Object(thumb)) => match thumb.get("url") {
                Some(inner) if !inner.is_null() => Some(inner),
                _ => Some(obj.get("thumbnail").unwrap_or(&Value::Null)),
            },
            Some(inner) => Some(inner),
            None => None,
        }
        .filter(|value| !value.is_null());
        if let Some(thumbnail) = clean_url(thumbnail_raw, 2048) {
            embed.insert("thumbnail".to_string(), json!(thumbnail));
        }
        if let Some(Value::Array(fields_raw)) = obj.get("fields") {
            if fields_raw.len() > 25 {
                return Err("An embed can have up to 25 fields.".to_string());
            }
            let mut fields = Vec::new();
            for field in fields_raw {
                let Some(field) = field.as_object() else {
                    continue;
                };
                let name = clean_line(&js_string_value(field.get("name")), 256);
                let value = clean_block(field.get("value"), 1024);
                if name.is_empty() || value.is_empty() {
                    continue;
                }
                total_text += js_len(&name) + js_len(&value);
                fields.push(json!({
                    "name": name,
                    "value": value,
                    "inline": js_truthy(field.get("inline")),
                }));
            }
            if !fields.is_empty() {
                embed.insert("fields".to_string(), json!(fields));
            }
        }
        if let Some(Value::String(timestamp)) = obj.get("timestamp") {
            if let Some(iso) = parse_iso_timestamp(timestamp) {
                embed.insert("timestamp".to_string(), json!(iso));
            }
        }
        let has_content = embed.contains_key("title")
            || embed.contains_key("description")
            || embed.contains_key("fields")
            || embed.contains_key("image")
            || embed.contains_key("author")
            || embed.contains_key("footer");
        if has_content {
            embeds.push(Value::Object(embed));
        }
        if total_text > 6000 {
            return Err("The embed text is too long. Keep it under 6000 characters.".to_string());
        }
    }
    Ok(embeds)
}

fn days_in_month(year: i64, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if (year % 4 == 0 && year % 100 != 0) || year % 400 == 0 => 29,
        2 => 28,
        _ => 0,
    }
}

fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let yoe = (year - era * 400) as u64;
    let mp = if month > 2 { month - 3 } else { month + 9 } as u64;
    let doy = (153 * mp + 2) / 5 + day as u64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe as i64 - 719_468
}

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let shifted = days + 719_468;
    let era = if shifted >= 0 {
        shifted
    } else {
        shifted - 146_096
    } / 146_097;
    let day_of_era = (shifted - era * 146_097) as u64;
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let year = year_of_era as i64 + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let mp = (5 * day_of_year + 2) / 153;
    let day = (day_of_year - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if month <= 2 { year + 1 } else { year }, month, day)
}

fn iso_from_ms(ms: i64) -> String {
    let days = ms.div_euclid(86_400_000);
    let rem = ms.rem_euclid(86_400_000);
    let (year, month, day) = civil_from_days(days);
    let hours = rem / 3_600_000;
    let minutes = (rem / 60_000) % 60;
    let seconds = (rem / 1000) % 60;
    let millis = rem % 1000;
    format!("{year:04}-{month:02}-{day:02}T{hours:02}:{minutes:02}:{seconds:02}.{millis:03}Z")
}

fn digits(bytes: &[u8]) -> Option<u32> {
    if bytes.is_empty() || !bytes.iter().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let mut value = 0u32;
    for byte in bytes {
        value = value * 10 + (byte - b'0') as u32;
    }
    Some(value)
}

fn parse_iso_timestamp(raw: &str) -> Option<String> {
    let text = js_trim(raw);
    let bytes = text.as_bytes();
    if bytes.len() < 10
        || !bytes[..4].iter().all(|byte| byte.is_ascii_digit())
        || bytes[4] != b'-'
        || !bytes[5..7].iter().all(|byte| byte.is_ascii_digit())
        || bytes[7] != b'-'
        || !bytes[8..10].iter().all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    let year = digits(&bytes[0..4])? as i64;
    let month = digits(&bytes[5..7])?;
    let day = digits(&bytes[8..10])?;
    if !(1..=12).contains(&month) || day < 1 || day > days_in_month(year, month) {
        return None;
    }
    let mut hour = 0u32;
    let mut minute = 0u32;
    let mut second = 0u32;
    let mut millis = 0u32;
    let mut offset_minutes = 0i64;
    if bytes.len() > 10 {
        let separator = bytes[10];
        if !matches!(separator, b'T' | b't' | b' ') {
            return None;
        }
        let rest = &text[11..];
        let rest_bytes = rest.as_bytes();
        if rest_bytes.len() < 5 || rest_bytes[2] != b':' {
            return None;
        }
        hour = digits(&rest_bytes[0..2])?;
        minute = digits(&rest_bytes[3..5])?;
        let mut index = 5;
        if rest_bytes.len() >= index + 3 && rest_bytes[index] == b':' {
            second = digits(&rest_bytes[index + 1..index + 3])?;
            index += 3;
        }
        if rest_bytes.len() > index && matches!(rest_bytes[index], b'.' | b',') {
            index += 1;
            let start = index;
            while index < rest_bytes.len() && rest_bytes[index].is_ascii_digit() {
                index += 1;
            }
            let fraction = &rest_bytes[start..index];
            if fraction.is_empty() {
                return None;
            }
            let mut value = 0u32;
            for position in 0..3 {
                value *= 10;
                if let Some(digit) = fraction.get(position) {
                    value += (digit - b'0') as u32;
                }
            }
            millis = value;
        }
        if index < rest_bytes.len() {
            let zone = &rest_bytes[index..];
            match zone[0] {
                b'Z' | b'z' if zone.len() == 1 => {}
                b'+' | b'-' if zone.len() == 6 && zone[3] == b':' => {
                    let sign = if zone[0] == b'+' { 1i64 } else { -1i64 };
                    let zh = digits(&zone[1..3])? as i64;
                    let zm = digits(&zone[4..6])? as i64;
                    if zh > 23 || zm > 59 {
                        return None;
                    }
                    offset_minutes = sign * (zh * 60 + zm);
                }
                b'+' | b'-' if zone.len() == 5 => {
                    let sign = if zone[0] == b'+' { 1i64 } else { -1i64 };
                    let zh = digits(&zone[1..3])? as i64;
                    let zm = digits(&zone[3..5])? as i64;
                    if zh > 23 || zm > 59 {
                        return None;
                    }
                    offset_minutes = sign * (zh * 60 + zm);
                }
                _ => return None,
            }
        }
        if hour > 24
            || minute > 59
            || second > 59
            || (hour == 24 && (minute > 0 || second > 0 || millis > 0))
        {
            return None;
        }
    }
    let days = days_from_civil(year, month, day);
    let ms = (days * 86_400_000)
        + (hour as i64) * 3_600_000
        + (minute as i64) * 60_000
        + (second as i64) * 1000
        + millis as i64
        - offset_minutes * 60_000;
    Some(iso_from_ms(ms))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embeds_match_node_rules() {
        let clean = sanitize_embeds(Some(&json!([
            {
                "title": " Hello\u{0000} ",
                "description": "line one\r\nline two",
                "url": "javascript:alert(1)",
                "color": 0x5865f2,
                "author": { "name": "Ada", "icon_url": "https://example.test/a.png" },
                "image": { "url": "https://example.test/i.png" },
                "thumbnail": "http://example.test/t.png",
                "fields": [{ "name": "A", "value": "B", "inline": 1 }, { "name": "", "value": "x" }],
                "timestamp": "2024-05-01T12:00:00Z",
                "ignored": true
            },
            { "url": "https://example.test/only" },
            "bad"
        ])))
        .expect_err("string embed must fail");
        assert_eq!(clean, "Each embed must be an object.");

        let embeds = sanitize_embeds(Some(&json!([
            {
                "title": " Hello\u{0000} ",
                "description": "line one\r\nline two",
                "url": "javascript:alert(1)",
                "color": "#ABCDEF",
                "author": { "name": "Ada", "icon_url": "https://example.test/a.png" },
                "image": { "url": "https://example.test/i.png" },
                "thumbnail": "http://example.test/t.png",
                "fields": [{ "name": "A", "value": "B", "inline": 1 }, { "name": "", "value": "x" }],
                "timestamp": "2024-05-01T12:00:00Z"
            },
            { "url": "https://example.test/only" },
            { "color": "#123456" }
        ])))
        .expect("embeds");
        assert_eq!(embeds.len(), 1);
        let embed = &embeds[0];
        assert_eq!(embed["title"], "Hello");
        assert_eq!(embed["description"], "line one\nline two");
        assert_eq!(embed["color"], "#abcdef");
        assert_eq!(embed["author"]["iconUrl"], "https://example.test/a.png");
        assert_eq!(embed["image"], "https://example.test/i.png");
        assert_eq!(embed["thumbnail"], "http://example.test/t.png");
        assert_eq!(
            embed["fields"],
            json!([{ "name": "A", "value": "B", "inline": true }])
        );
        assert_eq!(embed["timestamp"], "2024-05-01T12:00:00.000Z");
        assert!(embed.get("url").is_none());
        assert!(embed.get("ignored").is_none());
    }

    #[test]
    fn embed_limits_and_links_follow_node() {
        assert_eq!(
            sanitize_embeds(Some(&json!({}))).unwrap_err(),
            "Embeds must be a list."
        );
        assert_eq!(sanitize_embeds(None).unwrap(), Vec::<Value>::new());
        let too_many = Value::Array((0..11).map(|_| json!({})).collect());
        assert_eq!(
            sanitize_embeds(Some(&too_many)).unwrap_err(),
            "A message can have up to 10 embeds."
        );
        let long = "x".repeat(4000);
        assert_eq!(
            sanitize_embeds(Some(&json!([
                { "description": long },
                { "description": long }
            ])))
            .unwrap_err(),
            "The embed text is too long. Keep it under 6000 characters."
        );
        assert_eq!(
            parse_iso_timestamp("2024-05-01T12:00:00+02:00").as_deref(),
            Some("2024-05-01T10:00:00.000Z")
        );
        assert_eq!(parse_iso_timestamp("not a date"), None);
        assert_eq!(
            clean_url(Some(&json!("https://example.test/a b")), 100).as_deref(),
            Some("https://example.test/a%20b")
        );
        assert_eq!(clean_url(Some(&json!("javascript:alert(1)")), 100), None);
        assert_eq!(
            clean_url(Some(&json!("https://example.test/a")), 100).as_deref(),
            Some("https://example.test/a")
        );
    }

    #[test]
    fn webhook_tokens_match_node_shape() {
        let token = new_webhook_token();
        assert_eq!(token.len(), 32);
        assert!(webhook_token_valid(&token));
        assert!(!webhook_token_valid("short"));
        assert!(!webhook_token_valid(&"a".repeat(129)));
        assert!(!webhook_token_valid(&format!("{}!", "a".repeat(24))));
        assert!(webhook_token_valid(&format!("{}-_", "a".repeat(24))));
    }
}
