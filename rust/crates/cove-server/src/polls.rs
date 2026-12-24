//! Poll creation and voting, ported from Node `routes/messages/polls.mjs`.

use crate::access::{
    channel_access, channel_allows, channel_for, member_timeout, needs_screening, signed_user,
};
use crate::auth::{error, public_user, rate_wait_seconds, take_rate_limit};
use crate::guild::db_fail;
use crate::messages::{
    is_bot_account, load_message, mentions_everyone, new_member_pause, polls_for, shape_single,
};
use crate::perms;
use crate::preferences::js_number;
use crate::util::{js_len, message_text};
use crate::{now_ms, AppState};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use sqlx::PgPool;

const DURATION_CHOICES: [f64; 5] = [0.0, 1.0, 24.0, 72.0, 168.0];

fn duration_hours(body: &Value) -> f64 {
    match body.get("durationHours") {
        None | Some(Value::Null) => 24.0,
        Some(value) => js_number(value).unwrap_or(f64::NAN),
    }
}

fn option_text(value: &Value) -> String {
    if value.is_string() {
        message_text(Some(value))
    } else {
        let inner = value.get("text").cloned().unwrap_or(Value::Null);
        message_text(Some(&inner))
    }
}

async fn load_poll(pool: &PgPool, message_id: &str) -> Result<Option<PollRow>, sqlx::Error> {
    let row: Option<(String, String, Option<String>, Option<i64>)> = sqlx::query_as(
        "SELECT m.id, m.channel_id, p.options::text, p.expires_at
           FROM messages m JOIN polls p ON p.message_id = m.id
          WHERE m.id = $1",
    )
    .bind(message_id)
    .fetch_optional(pool)
    .await?;
    Ok(
        row.map(|(id, channel_id, options_text, expires_at)| PollRow {
            id,
            channel_id,
            options_text,
            expires_at,
        }),
    )
}

struct PollRow {
    id: String,
    channel_id: String,
    options_text: Option<String>,
    expires_at: Option<i64>,
}

fn option_count(options_text: Option<&str>) -> usize {
    match options_text.and_then(|value| serde_json::from_str::<Value>(value).ok()) {
        Some(Value::Array(items)) => items.len(),
        _ => 0,
    }
}

async fn shaped_with_poll(
    pool: &PgPool,
    message_id: &str,
    viewer_id: &str,
    pinned_override: Option<bool>,
) -> Result<Option<Value>, sqlx::Error> {
    let Some(row) = load_message(pool, message_id).await? else {
        return Ok(None);
    };
    let mut message = shape_single(pool, &row, pinned_override).await?;
    let polls = polls_for(pool, std::slice::from_ref(&row.id), viewer_id, now_ms()).await?;
    if let Some(poll) = polls.get(&row.id) {
        if let Value::Object(map) = &mut message {
            map.insert("poll".to_string(), poll.clone());
        }
    }
    Ok(Some(message))
}

/// POST `/api/channels/:channelId/polls`.
pub(crate) async fn create(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(channel_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let channel = match channel_for(&pool, &channel_id, &user_id).await {
        Ok(Some(channel)) => channel,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Channel not found."),
        Err(db_error) => return db_fail(db_error, "channel lookup"),
    };
    if channel.kind != "text" {
        return error(StatusCode::BAD_REQUEST, "Polls only work in text channels.");
    }
    let at = now_ms();
    match member_timeout(&pool, &channel.guild_id, &user_id, at as i64).await {
        Ok(until) if until > at as i64 => {
            return error(StatusCode::FORBIDDEN, "You are timed out in this server.")
        }
        Ok(_) => {}
        Err(db_error) => return db_fail(db_error, "timeout lookup"),
    }
    match needs_screening(&pool, &channel.guild_id, &user_id).await {
        Ok(true) => {
            return error(
                StatusCode::FORBIDDEN,
                "Accept the server rules before posting.",
            )
        }
        Ok(false) => {}
        Err(db_error) => return db_fail(db_error, "screening lookup"),
    }
    let access = match channel_access(&pool, &channel.id, &channel.guild_id, &user_id).await {
        Ok(Some(access)) => access,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Channel not found."),
        Err(db_error) => return db_fail(db_error, "channel access"),
    };
    if !channel_allows(&access, "sendMessages") {
        return error(
            StatusCode::FORBIDDEN,
            perms::denied("sendMessages").unwrap_or("You cannot post in this server."),
        );
    }
    if access.bits & 1024 == 0 {
        return error(StatusCode::FORBIDDEN, "You cannot create polls here.");
    }
    let is_bot = match is_bot_account(&pool, &user_id).await {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "bot lookup"),
    };
    match new_member_pause(&pool, &channel, &user_id, is_bot, at).await {
        Ok(true) => {
            return error(
                StatusCode::TOO_MANY_REQUESTS,
                "New members wait five seconds between messages.",
            )
        }
        Ok(false) => {}
        Err(db_error) => return db_fail(db_error, "new member pause"),
    }

    let question = message_text(body.get("question"));
    if question.is_empty() {
        return error(StatusCode::BAD_REQUEST, "Write a poll question.");
    }
    if js_len(&question) > 300 {
        return error(
            StatusCode::BAD_REQUEST,
            "Keep the question under 300 characters.",
        );
    }
    if mentions_everyone(&question) && access.bits & 64 == 0 {
        return error(
            StatusCode::FORBIDDEN,
            "You cannot ping everyone in this server.",
        );
    }
    let raw_options: Vec<Value> = match body.get("options") {
        Some(Value::Array(items)) => items.clone(),
        _ => Vec::new(),
    };
    if !(2..=10).contains(&raw_options.len()) {
        return error(StatusCode::BAD_REQUEST, "Add 2 to 10 answers.");
    }
    let mut options: Vec<String> = Vec::new();
    for value in &raw_options {
        let text = option_text(value);
        if text.is_empty() {
            return error(StatusCode::BAD_REQUEST, "Each answer needs text.");
        }
        if js_len(&text) > 55 {
            return error(
                StatusCode::BAD_REQUEST,
                "Keep each answer under 55 characters.",
            );
        }
        let lower = text.to_lowercase();
        if options
            .iter()
            .any(|existing| existing.to_lowercase() == lower)
        {
            return error(StatusCode::BAD_REQUEST, "Answers must be different.");
        }
        options.push(text);
    }
    let hours = duration_hours(&body);
    if !DURATION_CHOICES.contains(&hours) {
        return error(
            StatusCode::BAD_REQUEST,
            "Pick a poll length from 1 hour to 1 week.",
        );
    }
    if !take_rate_limit(&format!("msg:{user_id}"), 12, 10_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    if channel.slowmode_seconds > 0 {
        let key = format!("slow:{user_id}:{}", channel.id);
        if !take_rate_limit(&key, 1, channel.slowmode_seconds as u64 * 1000, at) {
            let wait = rate_wait_seconds(&key, at);
            return error(
                StatusCode::TOO_MANY_REQUESTS,
                &format!("Slow mode: wait {wait} s."),
            );
        }
    }

    let id = uuid::Uuid::new_v4().to_string();
    let time = now_ms();
    let expires_at = if hours > 0.0 {
        Some(time as i64 + (hours as i64) * 3_600_000)
    } else {
        None
    };
    let options_json = serde_json::to_string(&options).unwrap_or_else(|_| "[]".to_string());
    let saved = async {
        let mut tx = pool.begin().await?;
        sqlx::query(
            "INSERT INTO messages (id, channel_id, author_id, content, created_at)
             VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(&id)
        .bind(&channel.id)
        .bind(&user_id)
        .bind(&question)
        .bind(time as i64)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT INTO polls (message_id, question, options, expires_at, created_at)
             VALUES ($1, $2, $3::jsonb, $4, $5)",
        )
        .bind(&id)
        .bind(&question)
        .bind(&options_json)
        .bind(expires_at)
        .bind(time as i64)
        .execute(&mut *tx)
        .await?;
        tx.commit().await
    }
    .await;
    if let Err(db_error) = saved {
        return db_fail(db_error, "poll insert");
    }
    crate::insights::bump_once(&pool, "first_message", &user_id, true).await;
    let message = match shaped_with_poll(&pool, &id, &user_id, Some(false)).await {
        Ok(Some(message)) => message,
        Ok(None) => {
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Something went wrong on the server.",
            )
        }
        Err(db_error) => return db_fail(db_error, "poll shaping"),
    };
    let author = match sqlx::query("SELECT * FROM users WHERE id = $1")
        .bind(&user_id)
        .fetch_optional(&pool)
        .await
    {
        Ok(Some(row)) => public_user(&row)
            .ok()
            .and_then(|user| serde_json::to_value(user).ok())
            .unwrap_or(Value::Null),
        Ok(None) => Value::Null,
        Err(db_error) => {
            tracing::warn!(%db_error, "poll author lookup for broadcast failed");
            Value::Null
        }
    };
    crate::realtime_bridge::broadcast_channel(
        &state,
        &channel.id,
        &channel.guild_id,
        json!({ "type": "message:create", "message": &message, "author": author }),
        None,
    )
    .await;
    (StatusCode::CREATED, Json(json!({ "message": message }))).into_response()
}

/// POST `/api/messages/:messageId/poll/vote`.
pub(crate) async fn vote(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(message_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("poll:{user_id}"), 60, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let row = match load_poll(&pool, &message_id).await {
        Ok(Some(row)) => row,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Poll not found."),
        Err(db_error) => return db_fail(db_error, "poll lookup"),
    };
    let channel = match channel_for(&pool, &row.channel_id, &user_id).await {
        Ok(Some(channel)) => channel,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Poll not found."),
        Err(db_error) => return db_fail(db_error, "channel lookup"),
    };
    match member_timeout(&pool, &channel.guild_id, &user_id, at as i64).await {
        Ok(until) if until > at as i64 => {
            return error(StatusCode::FORBIDDEN, "You are timed out in this server.")
        }
        Ok(_) => {}
        Err(db_error) => return db_fail(db_error, "timeout lookup"),
    }
    match needs_screening(&pool, &channel.guild_id, &user_id).await {
        Ok(true) => {
            return error(
                StatusCode::FORBIDDEN,
                "Accept the server rules before voting.",
            )
        }
        Ok(false) => {}
        Err(db_error) => return db_fail(db_error, "screening lookup"),
    }
    let count = option_count(row.options_text.as_deref());
    let index = match body.get("optionIndex").and_then(js_number) {
        Some(value)
            if value.is_finite()
                && value.fract() == 0.0
                && value >= 0.0
                && value < count as f64 =>
        {
            value as i32
        }
        _ => return error(StatusCode::BAD_REQUEST, "Pick an answer."),
    };
    if row.expires_at.is_some_and(|expires| expires <= at as i64) {
        return error(StatusCode::BAD_REQUEST, "This poll has closed.");
    }
    if body.get("remove") == Some(&Value::Bool(true)) {
        if let Err(db_error) =
            sqlx::query("DELETE FROM poll_votes WHERE message_id = $1 AND user_id = $2")
                .bind(&row.id)
                .bind(&user_id)
                .execute(&pool)
                .await
        {
            return db_fail(db_error, "poll vote delete");
        }
    } else {
        if let Err(db_error) = sqlx::query(
            "INSERT INTO poll_votes (message_id, user_id, option_index, created_at)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (message_id, user_id)
             DO UPDATE SET option_index = EXCLUDED.option_index, created_at = EXCLUDED.created_at",
        )
        .bind(&row.id)
        .bind(&user_id)
        .bind(index)
        .bind(at as i64)
        .execute(&pool)
        .await
        {
            return db_fail(db_error, "poll vote upsert");
        }
    }
    let message = match shaped_with_poll(&pool, &row.id, &user_id, None).await {
        Ok(Some(message)) => message,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Poll not found."),
        Err(db_error) => return db_fail(db_error, "poll shaping"),
    };
    // Other people's screens must not learn this voter's choice. They merge the
    // new counts and keep their own `myVote`; the voter's own sockets get it.
    let mut public_message = message.clone();
    if let Some(poll) = public_message
        .get_mut("poll")
        .and_then(Value::as_object_mut)
    {
        poll.remove("myVote");
    }
    crate::realtime_bridge::broadcast_channel(
        &state,
        &channel.id,
        &channel.guild_id,
        json!({ "type": "message:update", "message": &public_message }),
        None,
    )
    .await;
    crate::realtime_bridge::send_to_user(
        &state,
        &user_id,
        &json!({ "type": "message:update", "message": &message }),
    );
    Json(json!({ "message": message })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn poll_duration_coercion_matches_node() {
        assert_eq!(duration_hours(&json!({})), 24.0);
        assert_eq!(duration_hours(&json!({ "durationHours": null })), 24.0);
        assert_eq!(duration_hours(&json!({ "durationHours": "72" })), 72.0);
        assert_eq!(duration_hours(&json!({ "durationHours": 0 })), 0.0);
        assert!(duration_hours(&json!({ "durationHours": "x" })).is_nan());
        assert_eq!(duration_hours(&json!({ "durationHours": true })), 1.0);
    }

    #[test]
    fn option_text_matches_node() {
        assert_eq!(option_text(&json!("  One  ")), "One");
        assert_eq!(option_text(&json!({ "text": " Two " })), "Two");
        assert_eq!(option_text(&json!({ "text": 5 })), "5");
        assert_eq!(option_text(&json!({})), "");
        assert_eq!(option_text(&json!(null)), "");
    }

    #[test]
    fn option_count_reads_json_arrays() {
        assert_eq!(option_count(Some("[\"a\",\"b\"]")), 2);
        assert_eq!(option_count(Some("{}")), 0);
        assert_eq!(option_count(None), 0);
    }

    #[test]
    fn duration_choices_reject_fractions_and_strings() {
        let hours = duration_hours(&json!({ "durationHours": 1.5 }));
        assert!(!DURATION_CHOICES.contains(&hours));
    }
}
