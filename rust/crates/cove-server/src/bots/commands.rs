//! Bot slash commands, autocomplete, message components and modals, ported
//! from Node `server/botCommands.mjs` and the routes in
//! `server/routes/messages/channelMessages.mjs`.

use super::token::{
    command_clean, sanitize_autocomplete_choices, sanitize_components, sanitize_modal,
    INTERACTION_TTL_MS,
};
use crate::access::{
    channel_access, channel_allows, channel_for, member_timeout, needs_screening, signed_user,
    Channel,
};
use crate::auth::{error, take_rate_limit};
use crate::guild::db_fail;
use crate::messages::load_message;
use crate::perms;
use crate::util::{js_len, js_string_exact, js_string_value, js_trim, js_truthy, js_whitespace};
use crate::{now_ms, AppState};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Map, Value};
use sqlx::{PgPool, Row};
use std::collections::HashSet;
use std::time::{Duration, Instant};
use uuid::Uuid;

type CmdError = (StatusCode, String);
type CmdResult<T> = Result<Result<T, CmdError>, sqlx::Error>;

#[derive(Debug, Clone)]
struct StoredCommand {
    name: String,
    description: String,
    options: Vec<Value>,
    bot_id: String,
    username: String,
    display_name: Option<String>,
}

fn cmd_err(status: StatusCode, message: &str) -> CmdError {
    (status, message.to_string())
}

fn controls_to_space(value: &str) -> String {
    value
        .chars()
        .map(|ch| {
            if matches!(ch as u32, 0..=8 | 0x0b | 0x0c | 0x0e..=0x1f | 0x7f) {
                ' '
            } else {
                ch
            }
        })
        .collect()
}

fn parse_stored_options(raw: Option<&str>) -> Vec<Value> {
    let Some(raw) = raw else {
        return Vec::new();
    };
    let Ok(parsed) = serde_json::from_str::<Value>(raw) else {
        return Vec::new();
    };
    let Some(items) = parsed.as_array() else {
        return Vec::new();
    };
    items
        .iter()
        .filter(|item| item.is_object() && item.get("name").and_then(Value::as_str).is_some())
        .cloned()
        .collect()
}

fn command_view(command: &StoredCommand) -> Value {
    let display_name = command
        .display_name
        .clone()
        .unwrap_or_else(|| command.username.clone());
    json!({
        "name": command.name,
        "description": command.description,
        "options": command.options,
        "botId": command.bot_id,
        "botUsername": command.username,
        "botDisplayName": display_name,
    })
}

async fn find_command(
    pool: &PgPool,
    guild_id: &str,
    name: &str,
) -> Result<Option<StoredCommand>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT c.name, c.description, c.options::text AS options_text, c.bot_id,
                u.username, u.display_name
           FROM bot_commands c
           JOIN guild_members m ON m.guild_id = $1 AND m.user_id = c.bot_id
           JOIN users u ON u.id = c.bot_id AND u.is_bot = TRUE
           JOIN bots b ON b.user_id = c.bot_id
          WHERE c.name = $2
          ORDER BY c.created_at ASC
          LIMIT 1",
    )
    .bind(guild_id)
    .bind(name.to_lowercase())
    .fetch_optional(pool)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let options_text: Option<String> = row.try_get("options_text")?;
    let description: Option<String> = row.try_get("description")?;
    let display_name: Option<String> = row.try_get("display_name")?;
    Ok(Some(StoredCommand {
        name: row.try_get("name")?,
        description: description.unwrap_or_default(),
        options: parse_stored_options(options_text.as_deref()),
        bot_id: row.try_get("bot_id")?,
        username: row.try_get("username")?,
        display_name,
    }))
}

async fn list_for_channel(pool: &PgPool, channel: &Channel) -> Result<Vec<Value>, sqlx::Error> {
    if channel.guild_id.is_empty() {
        return Ok(Vec::new());
    }
    let rows = sqlx::query(
        "SELECT c.name, c.description, c.options::text AS options_text, c.bot_id,
                u.username, u.display_name
           FROM bot_commands c
           JOIN guild_members m ON m.guild_id = $1 AND m.user_id = c.bot_id
           JOIN users u ON u.id = c.bot_id AND u.is_bot = TRUE
          ORDER BY c.name ASC, u.username ASC",
    )
    .bind(&channel.guild_id)
    .fetch_all(pool)
    .await?;
    let mut commands = Vec::new();
    for row in rows {
        let options_text: Option<String> = row.try_get("options_text")?;
        let description: Option<String> = row.try_get("description")?;
        let command = StoredCommand {
            name: row.try_get("name")?,
            description: description.unwrap_or_default(),
            options: parse_stored_options(options_text.as_deref()),
            bot_id: row.try_get("bot_id")?,
            username: row.try_get("username")?,
            display_name: row.try_get("display_name")?,
        };
        commands.push(command_view(&command));
    }
    Ok(commands)
}

async fn interaction_user(pool: &PgPool, user_id: &str) -> Result<Value, sqlx::Error> {
    let row = sqlx::query("SELECT username, display_name FROM users WHERE id = $1")
        .bind(user_id)
        .fetch_optional(pool)
        .await?;
    let Some(row) = row else {
        return Ok(json!({ "id": user_id, "username": "", "displayName": "" }));
    };
    let username: String = row.try_get("username")?;
    let display_name: Option<String> = row.try_get("display_name").ok();
    let display = display_name.unwrap_or_else(|| username.clone());
    Ok(json!({ "id": user_id, "username": username, "displayName": display }))
}

async fn channel_name(pool: &PgPool, channel_id: &str) -> Result<String, sqlx::Error> {
    let name: Option<String> = sqlx::query_scalar("SELECT name FROM channels WHERE id = $1")
        .bind(channel_id)
        .fetch_optional(pool)
        .await?;
    Ok(name.unwrap_or_default())
}

async fn bot_is_online(state: &AppState, bot_id: &str) -> bool {
    if state.realtime_hub().has_sockets(bot_id) {
        return true;
    }
    if !cove_realtime::bus::bus_on() {
        return false;
    }
    cove_realtime::bus::remote_online_ids()
        .await
        .contains_key(bot_id)
}

/// Parses `/name options` with the Node route regex
/// `^/([a-z0-9_-]{1,32})(?:\s+([\s\S]*))?$`.
pub(crate) fn parse_slash(content: &str) -> Option<(String, String)> {
    let rest = content.strip_prefix('/')?;
    let bytes = rest.as_bytes();
    let mut end = 0;
    while end < bytes.len() {
        let byte = bytes[end];
        if byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_' || byte == b'-' {
            end += 1;
        } else {
            break;
        }
    }
    if end == 0 || end > 32 {
        return None;
    }
    let name = rest[..end].to_string();
    let tail = &rest[end..];
    if tail.is_empty() {
        return Some((name, String::new()));
    }
    let first = tail.chars().next()?;
    if !js_whitespace(first) {
        return None;
    }
    let options = tail.trim_start_matches(js_whitespace).to_string();
    Some((name, options))
}

fn integer_token(value: &str) -> bool {
    let digits = value.strip_prefix('-').unwrap_or(value);
    !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit())
}

fn validate_options(command: &StoredCommand, text: &str) -> Result<(), CmdError> {
    let defined = &command.options;
    if defined.is_empty() {
        return Ok(());
    }
    let provided: Vec<&str> = if text.is_empty() {
        Vec::new()
    } else {
        text.split(js_whitespace)
            .filter(|part| !part.is_empty())
            .collect()
    };
    if provided.len() > defined.len() {
        return Err(cmd_err(
            StatusCode::BAD_REQUEST,
            &format!("Too many options for /{}.", command.name),
        ));
    }
    for (index, option) in defined.iter().enumerate() {
        let option_name = option.get("name").and_then(Value::as_str).unwrap_or("");
        let Some(value) = provided.get(index).copied() else {
            if js_truthy(option.get("required")) {
                return Err(cmd_err(
                    StatusCode::BAD_REQUEST,
                    &format!("/{} needs the {} option.", command.name, option_name),
                ));
            }
            continue;
        };
        let option_type = option
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("string");
        if option_type == "integer" && !integer_token(value) {
            return Err(cmd_err(
                StatusCode::BAD_REQUEST,
                &format!("Option {option_name} must be a whole number."),
            ));
        }
        if option_type == "boolean" && value != "true" && value != "false" {
            return Err(cmd_err(
                StatusCode::BAD_REQUEST,
                &format!("Option {option_name} must be true or false."),
            ));
        }
        if let Some(choices) = option
            .get("choices")
            .and_then(Value::as_array)
            .filter(|choices| !choices.is_empty())
        {
            let listed = choices
                .iter()
                .any(|choice| js_string_value(choice.get("value")) == value);
            if !listed {
                return Err(cmd_err(
                    StatusCode::BAD_REQUEST,
                    &format!("Option {option_name} must be a listed choice."),
                ));
            }
        }
    }
    Ok(())
}

/// Called from message send before the message row is written. `Ok(None)`
/// means the text is not an installed command and stays a normal message.
pub(crate) async fn invoke_for_message(
    state: &AppState,
    pool: &PgPool,
    channel: &Channel,
    user_id: &str,
    name: &str,
    options: &str,
    at: u64,
) -> CmdResult<Option<Value>> {
    if channel.guild_id.is_empty() {
        return Ok(Ok(None));
    }
    let Some(command) = find_command(pool, &channel.guild_id, name).await? else {
        return Ok(Ok(None));
    };
    if !take_rate_limit(&format!("interaction:{user_id}"), 20, 10_000, at) {
        return Ok(Err(cmd_err(
            StatusCode::TOO_MANY_REQUESTS,
            "Slow down a moment.",
        )));
    }
    if !bot_is_online(state, &command.bot_id).await {
        return Ok(Err(cmd_err(
            StatusCode::CONFLICT,
            "That bot is offline right now.",
        )));
    }
    let text = command_clean(Some(&json!(options)), 500);
    if let Err(failure) = validate_options(&command, &text) {
        return Ok(Err(failure));
    }
    let user = interaction_user(pool, user_id).await?;
    let name = channel_name(pool, &channel.id).await?;
    let id = Uuid::new_v4().to_string();
    let time = at as i64;
    sqlx::query(
        "INSERT INTO bot_interactions
           (id, bot_id, command_name, guild_id, channel_id, user_id, options, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    )
    .bind(&id)
    .bind(&command.bot_id)
    .bind(&command.name)
    .bind(&channel.guild_id)
    .bind(&channel.id)
    .bind(user_id)
    .bind(&text)
    .bind(time)
    .execute(pool)
    .await?;
    let hub = state.realtime_hub();
    let dedupe = format!("INTERACTION_CREATE:{id}");
    cove_realtime::bot::send_bot_event(
        pool,
        &hub,
        &command.bot_id,
        "INTERACTION_CREATE",
        json!({
            "id": id,
            "commandName": command.name,
            "options": text,
            "guildId": channel.guild_id,
            "channelId": channel.id,
            "channel": { "id": channel.id, "name": name },
            "user": user,
            "createdAt": time,
        }),
        Some(&dedupe),
    )
    .await;
    Ok(Ok(Some(json!({
        "pending": true,
        "interaction": { "id": id, "commandName": command.name },
    }))))
}

async fn autocomplete_result(
    state: &AppState,
    pool: &PgPool,
    channel: &Channel,
    user_id: &str,
    name: &str,
    body: &Value,
    at: u64,
) -> CmdResult<Vec<Value>> {
    if channel.guild_id.is_empty() {
        return Ok(Err(cmd_err(StatusCode::NOT_FOUND, "No such channel.")));
    }
    let Some(command) = find_command(pool, &channel.guild_id, name).await? else {
        return Ok(Err(cmd_err(StatusCode::NOT_FOUND, "No such command.")));
    };
    let option_name = js_string_value(body.get("option")).to_lowercase();
    let Some(option) = command
        .options
        .iter()
        .find(|entry| entry.get("name").and_then(Value::as_str) == Some(option_name.as_str()))
    else {
        return Ok(Err(cmd_err(StatusCode::BAD_REQUEST, "No such option.")));
    };
    let cleaned_query = command_clean(body.get("query"), 100);
    let needle = cleaned_query.to_lowercase();
    if let Some(choices) = option
        .get("choices")
        .and_then(Value::as_array)
        .filter(|choices| !choices.is_empty())
    {
        let filtered: Vec<Value> = choices
            .iter()
            .filter(|choice| {
                js_string_value(choice.get("name"))
                    .to_lowercase()
                    .contains(&needle)
                    || js_string_value(choice.get("value"))
                        .to_lowercase()
                        .contains(&needle)
            })
            .take(25)
            .map(|choice| {
                json!({
                    "name": choice.get("name").cloned().unwrap_or(Value::Null),
                    "value": choice.get("value").cloned().unwrap_or(Value::Null),
                })
            })
            .collect();
        return Ok(Ok(filtered));
    }
    if !js_truthy(option.get("autocomplete")) {
        return Ok(Ok(Vec::new()));
    }
    if !take_rate_limit(&format!("autocomplete:{user_id}"), 30, 10_000, at) {
        return Ok(Err(cmd_err(
            StatusCode::TOO_MANY_REQUESTS,
            "Slow down a moment.",
        )));
    }
    if !bot_is_online(state, &command.bot_id).await {
        return Ok(Ok(Vec::new()));
    }
    let user = interaction_user(pool, user_id).await?;
    let name = channel_name(pool, &channel.id).await?;
    let id = Uuid::new_v4().to_string();
    let time = at as i64;
    sqlx::query(
        "INSERT INTO bot_interactions
           (id, bot_id, command_name, guild_id, channel_id, user_id, options, created_at, kind)
         VALUES ($1, $2, $3, $4, $5, $6, '', $7, 'autocomplete')",
    )
    .bind(&id)
    .bind(&command.bot_id)
    .bind(&command.name)
    .bind(&channel.guild_id)
    .bind(&channel.id)
    .bind(user_id)
    .bind(time)
    .execute(pool)
    .await?;
    let hub = state.realtime_hub();
    let dedupe = format!("INTERACTION_AUTOCOMPLETE:{id}");
    cove_realtime::bot::send_bot_event(
        pool,
        &hub,
        &command.bot_id,
        "INTERACTION_AUTOCOMPLETE",
        json!({
            "id": id,
            "commandName": command.name,
            "optionName": option.get("name").cloned().unwrap_or(Value::Null),
            "query": cleaned_query,
            "guildId": channel.guild_id,
            "channelId": channel.id,
            "channel": { "id": channel.id, "name": name },
            "user": user,
            "createdAt": time,
        }),
        Some(&dedupe),
    )
    .await;
    let deadline = Instant::now() + Duration::from_millis(1200);
    while Instant::now() < deadline {
        let row = sqlx::query(
            "SELECT autocomplete::text AS autocomplete_text, responded_at
               FROM bot_interactions WHERE id = $1",
        )
        .bind(&id)
        .fetch_optional(pool)
        .await?;
        if let Some(row) = row {
            let responded_at: Option<i64> = row.try_get("responded_at")?;
            if responded_at.is_some_and(|value| value != 0) {
                let stored: Option<String> = row.try_get("autocomplete_text")?;
                let parsed = stored
                    .as_deref()
                    .and_then(|text| serde_json::from_str::<Value>(text).ok())
                    .unwrap_or(Value::Null);
                let choices = sanitize_autocomplete_choices(Some(&parsed)).unwrap_or_default();
                return Ok(Ok(choices));
            }
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    Ok(Ok(Vec::new()))
}

fn components_from_text(raw: Option<&str>) -> Vec<Value> {
    let Some(raw) = raw else {
        return Vec::new();
    };
    let Ok(parsed) = serde_json::from_str::<Value>(raw) else {
        return Vec::new();
    };
    sanitize_components(Some(&parsed)).unwrap_or_default()
}

fn find_component<'a>(rows: &'a [Value], custom_id: &str) -> Option<&'a Value> {
    for row in rows {
        let Some(items) = row.get("components").and_then(Value::as_array) else {
            continue;
        };
        for component in items {
            let id = component.get("customId").and_then(Value::as_str);
            if id.is_some_and(|value| !value.is_empty() && value == custom_id) {
                return Some(component);
            }
        }
    }
    None
}

async fn has_guild_member(
    pool: &PgPool,
    guild_id: &str,
    user_id: &str,
) -> Result<bool, sqlx::Error> {
    let found: Option<i32> =
        sqlx::query_scalar("SELECT 1 FROM guild_members WHERE guild_id = $1 AND user_id = $2")
            .bind(guild_id)
            .bind(user_id)
            .fetch_optional(pool)
            .await?;
    Ok(found.is_some())
}

async fn component_result(
    state: &AppState,
    pool: &PgPool,
    message: &crate::messages::MessageRow,
    channel: &Channel,
    user_id: &str,
    body: &Value,
    at: u64,
) -> CmdResult<Value> {
    let author_is_bot: Option<bool> = sqlx::query_scalar("SELECT is_bot FROM users WHERE id = $1")
        .bind(&message.author_id)
        .fetch_optional(pool)
        .await?;
    if author_is_bot != Some(true) {
        return Ok(Err(cmd_err(
            StatusCode::BAD_REQUEST,
            "That message has no components to use.",
        )));
    }
    if !has_guild_member(pool, &channel.guild_id, &message.author_id).await? {
        return Ok(Err(cmd_err(
            StatusCode::CONFLICT,
            "That bot is no longer in this server.",
        )));
    }
    let bot_can_view =
        match channel_access(pool, &channel.id, &channel.guild_id, &message.author_id).await? {
            Some(access) => channel_allows(&access, "viewChannel"),
            None => false,
        };
    if !bot_can_view {
        return Ok(Err(cmd_err(
            StatusCode::CONFLICT,
            "That bot cannot view this channel.",
        )));
    }
    if member_timeout(pool, &channel.guild_id, user_id, at as i64).await? > at as i64 {
        return Ok(Err(cmd_err(
            StatusCode::FORBIDDEN,
            "You are timed out in this server.",
        )));
    }
    if needs_screening(pool, &channel.guild_id, user_id).await? {
        return Ok(Err(cmd_err(
            StatusCode::FORBIDDEN,
            "Accept the server rules before posting.",
        )));
    }
    match channel_access(pool, &channel.id, &channel.guild_id, user_id).await? {
        Some(access) if channel_allows(&access, "sendMessages") => {}
        Some(_) => {
            return Ok(Err(cmd_err(
                StatusCode::FORBIDDEN,
                perms::denied("sendMessages").unwrap_or("You cannot post in this server."),
            )));
        }
        None => return Ok(Err(cmd_err(StatusCode::NOT_FOUND, "Channel not found."))),
    }
    let components = components_from_text(message.components_text.as_deref());
    let custom_id = command_clean(body.get("customId"), 100);
    let Some(component) = find_component(&components, &custom_id) else {
        return Ok(Err(cmd_err(
            StatusCode::BAD_REQUEST,
            "That component is not on this message.",
        )));
    };
    if js_truthy(component.get("disabled")) {
        return Ok(Err(cmd_err(
            StatusCode::BAD_REQUEST,
            "That component is disabled.",
        )));
    }
    if !take_rate_limit(&format!("component:{user_id}"), 30, 10_000, at) {
        return Ok(Err(cmd_err(
            StatusCode::TOO_MANY_REQUESTS,
            "Slow down a moment.",
        )));
    }
    let mut picked: Vec<String> = Vec::new();
    if component.get("type").and_then(Value::as_str) == Some("select") {
        let allowed: HashSet<String> = component
            .get("options")
            .and_then(Value::as_array)
            .map(|options| {
                options
                    .iter()
                    .map(|entry| js_string_value(entry.get("value")))
                    .collect()
            })
            .unwrap_or_default();
        let raw = body
            .get("values")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut seen = HashSet::new();
        for entry in &raw {
            let value = js_string_exact(entry);
            if seen.insert(value.clone()) {
                picked.push(value);
            }
        }
        let min_values = component
            .get("minValues")
            .and_then(Value::as_i64)
            .unwrap_or(1);
        let max_values = component
            .get("maxValues")
            .and_then(Value::as_i64)
            .unwrap_or(1);
        let count = picked.len() as i64;
        if count > 25
            || picked.iter().any(|entry| !allowed.contains(entry))
            || count < min_values
            || count > max_values
        {
            return Ok(Err(cmd_err(
                StatusCode::BAD_REQUEST,
                "Pick a valid option.",
            )));
        }
    }
    if !bot_is_online(state, &message.author_id).await {
        return Ok(Err(cmd_err(
            StatusCode::CONFLICT,
            "That bot is offline right now.",
        )));
    }
    let user = interaction_user(pool, user_id).await?;
    let name = channel_name(pool, &channel.id).await?;
    let component_id = component
        .get("customId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let id = Uuid::new_v4().to_string();
    let time = at as i64;
    sqlx::query(
        "INSERT INTO bot_interactions
           (id, bot_id, command_name, guild_id, channel_id, user_id, options, created_at,
            kind, custom_id, values, message_id)
         VALUES ($1, $2, NULL, $3, $4, $5, '', $6, 'component', $7, $8::jsonb, $9)",
    )
    .bind(&id)
    .bind(&message.author_id)
    .bind(&channel.guild_id)
    .bind(&channel.id)
    .bind(user_id)
    .bind(time)
    .bind(&component_id)
    .bind(Value::Array(picked.iter().cloned().map(Value::String).collect()).to_string())
    .bind(&message.id)
    .execute(pool)
    .await?;
    let hub = state.realtime_hub();
    let dedupe = format!("INTERACTION_CREATE:{id}");
    cove_realtime::bot::send_bot_event(
        pool,
        &hub,
        &message.author_id,
        "INTERACTION_CREATE",
        json!({
            "id": id,
            "type": "component",
            "customId": component_id,
            "values": picked,
            "messageId": message.id,
            "guildId": channel.guild_id,
            "channelId": channel.id,
            "channel": { "id": channel.id, "name": name },
            "user": user,
            "createdAt": time,
        }),
        Some(&dedupe),
    )
    .await;
    Ok(Ok(json!({
        "pending": true,
        "interaction": {
            "id": id,
            "customId": component_id,
            "messageId": message.id,
        },
    })))
}

async fn submit_modal_result(
    state: &AppState,
    pool: &PgPool,
    interaction_id: &str,
    user_id: &str,
    body: &Value,
    at: u64,
) -> CmdResult<Value> {
    if !take_rate_limit(&format!("modal:{user_id}"), 30, 10_000, at) {
        return Ok(Err(cmd_err(
            StatusCode::TOO_MANY_REQUESTS,
            "Slow down a moment.",
        )));
    }
    let row = sqlx::query(
        "SELECT id, bot_id, guild_id, channel_id, user_id, message_id, created_at,
                responded_at, modal::text AS modal_text, modal_submitted_at
           FROM bot_interactions WHERE id = $1 AND user_id = $2",
    )
    .bind(interaction_id)
    .bind(user_id)
    .fetch_optional(pool)
    .await?;
    let Some(row) = row else {
        return Ok(Err(cmd_err(StatusCode::NOT_FOUND, "No such interaction.")));
    };
    let modal_text: Option<String> = row.try_get("modal_text")?;
    let Some(modal_text) = modal_text else {
        return Ok(Err(cmd_err(
            StatusCode::BAD_REQUEST,
            "That interaction has no modal.",
        )));
    };
    let submitted_at: Option<i64> = row.try_get("modal_submitted_at")?;
    if submitted_at.is_some() {
        return Ok(Err(cmd_err(
            StatusCode::CONFLICT,
            "This modal was already submitted.",
        )));
    }
    let time = at as i64;
    let created_at: i64 = row.try_get("created_at")?;
    let responded_at: Option<i64> = row.try_get("responded_at")?;
    let opened = responded_at.unwrap_or(created_at);
    if time - opened > INTERACTION_TTL_MS {
        return Ok(Err(cmd_err(StatusCode::GONE, "This modal has expired.")));
    }
    let stored = serde_json::from_str::<Value>(&modal_text).unwrap_or(Value::Null);
    let modal = match sanitize_modal(&stored) {
        Ok(modal) => modal,
        Err(_) => {
            return Ok(Err(cmd_err(
                StatusCode::BAD_REQUEST,
                "That modal is not valid.",
            )));
        }
    };
    let Some(values) = body.get("values").and_then(Value::as_object) else {
        return Ok(Err(cmd_err(
            StatusCode::BAD_REQUEST,
            "Send an object of field values.",
        )));
    };
    let mut clean_values = Map::new();
    let rows = modal
        .get("components")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for modal_row in &rows {
        let Some(fields) = modal_row.get("components").and_then(Value::as_array) else {
            continue;
        };
        for field in fields {
            let field_id = field
                .get("customId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let label = field.get("label").and_then(Value::as_str).unwrap_or("");
            let raw = values.get(&field_id);
            let initial = match raw {
                None | Some(Value::Null) => String::new(),
                Some(Value::String(text)) => text.clone(),
                Some(_) => {
                    return Ok(Err(cmd_err(
                        StatusCode::BAD_REQUEST,
                        &format!("{label} must be text."),
                    )));
                }
            };
            let text_value = controls_to_space(&initial);
            let max_length = field
                .get("maxLength")
                .and_then(Value::as_i64)
                .unwrap_or(4000);
            let min_length = field.get("minLength").and_then(Value::as_i64).unwrap_or(0);
            let required = js_truthy(field.get("required"));
            if js_len(&text_value) as i64 > max_length {
                return Ok(Err(cmd_err(
                    StatusCode::BAD_REQUEST,
                    &format!("{label} is too long. Keep it to {max_length} characters."),
                )));
            }
            if required && js_trim(&text_value).is_empty() {
                return Ok(Err(cmd_err(
                    StatusCode::BAD_REQUEST,
                    &format!("{label} is required."),
                )));
            }
            if (js_len(&text_value) as i64) < min_length {
                return Ok(Err(cmd_err(
                    StatusCode::BAD_REQUEST,
                    &format!("{label} must be at least {min_length} characters."),
                )));
            }
            clean_values.insert(field_id, Value::String(text_value));
        }
    }
    let interaction_channel: Option<String> = row.try_get("channel_id")?;
    let Some(interaction_channel) = interaction_channel else {
        return Ok(Err(cmd_err(StatusCode::NOT_FOUND, "No such interaction.")));
    };
    let channel_row = sqlx::query("SELECT id, guild_id, type, name FROM channels WHERE id = $1")
        .bind(&interaction_channel)
        .fetch_optional(pool)
        .await?;
    let Some(channel_row) = channel_row else {
        return Ok(Err(cmd_err(StatusCode::NOT_FOUND, "No such interaction.")));
    };
    let channel_type: String = channel_row.try_get("type")?;
    if channel_type != "text" {
        return Ok(Err(cmd_err(StatusCode::NOT_FOUND, "No such interaction.")));
    }
    let channel_guild: Option<String> = channel_row.try_get("guild_id")?;
    let channel_guild = channel_guild.unwrap_or_default();
    if channel_for(pool, &interaction_channel, user_id)
        .await?
        .is_none()
    {
        return Ok(Err(cmd_err(StatusCode::NOT_FOUND, "No such interaction.")));
    }
    let can_post = match channel_access(pool, &interaction_channel, &channel_guild, user_id).await?
    {
        Some(access) => channel_allows(&access, "sendMessages"),
        None => false,
    };
    if !can_post {
        return Ok(Err(cmd_err(
            StatusCode::FORBIDDEN,
            "You cannot post in that channel.",
        )));
    }
    if member_timeout(pool, &channel_guild, user_id, time).await? > time {
        return Ok(Err(cmd_err(
            StatusCode::FORBIDDEN,
            "You are timed out in this server.",
        )));
    }
    if needs_screening(pool, &channel_guild, user_id).await? {
        return Ok(Err(cmd_err(
            StatusCode::FORBIDDEN,
            "Accept the server rules before posting.",
        )));
    }
    let bot_id: String = row.try_get("bot_id")?;
    if !has_guild_member(pool, &channel_guild, &bot_id).await? {
        return Ok(Err(cmd_err(
            StatusCode::CONFLICT,
            "That bot is no longer in this server.",
        )));
    }
    let bot_can_view =
        match channel_access(pool, &interaction_channel, &channel_guild, &bot_id).await? {
            Some(access) => channel_allows(&access, "viewChannel"),
            None => false,
        };
    if !bot_can_view {
        return Ok(Err(cmd_err(
            StatusCode::CONFLICT,
            "That bot cannot view this channel.",
        )));
    }
    let parent_id: String = row.try_get("id")?;
    let guild_id: Option<String> = row.try_get("guild_id")?;
    let message_id: Option<String> = row.try_get("message_id")?;
    let modal_custom_id = modal
        .get("customId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let id = Uuid::new_v4().to_string();
    let values_value = Value::Object(clean_values);
    let values_json = values_value.to_string();
    let mut tx = pool.begin().await?;
    let claimed = sqlx::query(
        "UPDATE bot_interactions
            SET modal_submitted_at = $1
          WHERE id = $2 AND modal_submitted_at IS NULL
          RETURNING id",
    )
    .bind(time)
    .bind(&parent_id)
    .fetch_optional(&mut *tx)
    .await?;
    if claimed.is_none() {
        tx.rollback().await?;
        return Ok(Err(cmd_err(
            StatusCode::CONFLICT,
            "This modal was already submitted.",
        )));
    }
    sqlx::query(
        "INSERT INTO bot_interactions
           (id, bot_id, command_name, guild_id, channel_id, user_id, options, created_at,
            kind, custom_id, values, message_id, parent_id)
         VALUES ($1, $2, NULL, $3, $4, $5, '', $6, 'modal_submit', $7, $8::jsonb, $9, $10)",
    )
    .bind(&id)
    .bind(&bot_id)
    .bind(&guild_id)
    .bind(&interaction_channel)
    .bind(user_id)
    .bind(time)
    .bind(&modal_custom_id)
    .bind(&values_json)
    .bind(&message_id)
    .bind(&parent_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    let user = interaction_user(pool, user_id).await?;
    let name: String = channel_row.try_get("name")?;
    let hub = state.realtime_hub();
    let dedupe = format!("INTERACTION_CREATE:{id}");
    cove_realtime::bot::send_bot_event(
        pool,
        &hub,
        &bot_id,
        "INTERACTION_CREATE",
        json!({
            "id": id,
            "type": "modal_submit",
            "customId": modal_custom_id.clone(),
            "values": values_value,
            "messageId": message_id,
            "parentId": parent_id,
            "guildId": guild_id,
            "channelId": interaction_channel,
            "channel": { "id": interaction_channel, "name": name },
            "user": user,
            "createdAt": time,
        }),
        Some(&dedupe),
    )
    .await;
    Ok(Ok(json!({
        "pending": true,
        "interaction": { "id": id, "customId": modal_custom_id, "parentId": parent_id },
    })))
}

/// GET `/api/channels/{channel_id}/commands`.
pub(crate) async fn list(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(channel_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let channel = match channel_for(&pool, &channel_id, &user_id).await {
        Ok(Some(channel)) => channel,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Channel not found."),
        Err(db_error) => return db_fail(db_error, "bot command channel lookup"),
    };
    match list_for_channel(&pool, &channel).await {
        Ok(commands) => Json(json!({ "commands": commands })).into_response(),
        Err(db_error) => db_fail(db_error, "bot command list"),
    }
}

/// POST `/api/channels/{channel_id}/commands/{name}/autocomplete`.
pub(crate) async fn autocomplete(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((channel_id, name)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let channel = match channel_for(&pool, &channel_id, &user_id).await {
        Ok(Some(channel)) => channel,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Channel not found."),
        Err(db_error) => return db_fail(db_error, "autocomplete channel lookup"),
    };
    let at = now_ms();
    match autocomplete_result(&state, &pool, &channel, &user_id, &name, &body, at).await {
        Ok(Ok(choices)) => Json(json!({ "choices": choices })).into_response(),
        Ok(Err((status, message))) => error(status, &message),
        Err(db_error) => db_fail(db_error, "bot autocomplete"),
    }
}

/// POST `/api/messages/{message_id}/interactions`.
pub(crate) async fn component(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(message_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let message = match load_message(&pool, &message_id).await {
        Ok(Some(message)) => message,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Message not found."),
        Err(db_error) => return db_fail(db_error, "component message lookup"),
    };
    let channel = match channel_for(&pool, &message.channel_id, &user_id).await {
        Ok(Some(channel)) => channel,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Message not found."),
        Err(db_error) => return db_fail(db_error, "component channel lookup"),
    };
    let at = now_ms();
    match component_result(&state, &pool, &message, &channel, &user_id, &body, at).await {
        Ok(Ok(payload)) => (StatusCode::ACCEPTED, Json(payload)).into_response(),
        Ok(Err((status, message))) => error(status, &message),
        Err(db_error) => db_fail(db_error, "bot component interaction"),
    }
}

/// POST `/api/interactions/{interaction_id}/modal`.
pub(crate) async fn modal(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(interaction_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    match submit_modal_result(&state, &pool, &interaction_id, &user_id, &body, at).await {
        Ok(Ok(payload)) => (StatusCode::ACCEPTED, Json(payload)).into_response(),
        Ok(Err((status, message))) => error(status, &message),
        Err(db_error) => db_fail(db_error, "bot modal submit"),
    }
}
