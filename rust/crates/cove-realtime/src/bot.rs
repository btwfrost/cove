//! Bot gateway: live events for bots with an open read socket, ported from
//! Node `botIntents.mjs`, `botEvents.mjs`, `botDispatch.mjs` and
//! `botGateway.mjs`.
//!
//! Bots authenticate on the same `/ws` socket as people with a bot token.
//! A bot socket gets `ready`, then `bot:ready`, may send only `heartbeat` and
//! `resume`, and receives only gateway frames. Browser channel events become
//! `dispatch` frames (`MESSAGE_CREATE`, `MESSAGE_UPDATE`, `MESSAGE_DELETE`).
//! Bots with an active session get sequenced events stored for replay.

use crate::auth::AuthUser;
use crate::Hub;
use serde_json::{json, Map, Value};
use sqlx::PgPool;
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::sync::Mutex;

/// Gateway intent bits. Unknown or missing values use all intents.
pub const BOT_INTENTS_MESSAGES: i64 = 1;
pub const BOT_INTENTS_INTERACTIONS: i64 = 2;
pub const ALL_BOT_INTENTS: i64 = BOT_INTENTS_MESSAGES | BOT_INTENTS_INTERACTIONS;
pub const DEFAULT_BOT_INTENTS: i64 = ALL_BOT_INTENTS;

pub const GATEWAY_SESSION_TTL_MS: u64 = 15 * 60_000;
pub const MAX_REPLAY_EVENTS: usize = 500;
const EVENT_RETENTION_MS: u64 = 60 * 60_000;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

/// JavaScript `Number(value)` for the scalar values the gateway sees.
fn js_number(value: &Value) -> Option<f64> {
    match value {
        Value::Null => Some(0.0),
        Value::Bool(value) => Some(if *value { 1.0 } else { 0.0 }),
        Value::Number(number) => number.as_f64(),
        Value::String(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                return Some(0.0);
            }
            trimmed.parse::<f64>().ok()
        }
        Value::Array(items) if items.is_empty() => Some(0.0),
        Value::Array(items) if items.len() == 1 => js_number(&items[0]),
        Value::Array(_) | Value::Object(_) => None,
    }
}

fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number
            .as_f64()
            .is_some_and(|value| value != 0.0 && !value.is_nan()),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// Node `normalizeIntents` for a JSON value.
pub fn normalize_intents_value(value: Option<&Value>) -> i64 {
    let Some(value) = value else {
        return DEFAULT_BOT_INTENTS;
    };
    if value.is_null() || value.as_str() == Some("") {
        return DEFAULT_BOT_INTENTS;
    }
    match js_number(value) {
        Some(number)
            if number.is_finite()
                && number.fract() == 0.0
                && number >= 0.0
                && number <= i64::MAX as f64 =>
        {
            (number as i64) & ALL_BOT_INTENTS
        }
        _ => DEFAULT_BOT_INTENTS,
    }
}

/// Node `normalizeIntents` for the stored `bots.intents` integer.
pub fn normalize_intents(value: Option<i32>) -> i64 {
    match value {
        Some(number) if number >= 0 => i64::from(number) & ALL_BOT_INTENTS,
        _ => DEFAULT_BOT_INTENTS,
    }
}

/// Node `sanitizeIntents`: validates a developer-supplied bitmask.
pub fn sanitize_intents(value: Option<&Value>) -> Result<i64, &'static str> {
    let Some(value) = value else {
        return Err("Intents must be a whole number bitmask.");
    };
    if matches!(value, Value::Bool(_) | Value::Null) || value.as_str() == Some("") {
        return Err("Intents must be a whole number bitmask.");
    }
    let Some(number) = js_number(value) else {
        return Err("Intents must be a bitmask of 0 to 3: messages (1) and interactions (2).");
    };
    if !number.is_finite()
        || number.fract() != 0.0
        || number < 0.0
        || number > 3.0
        || (number as i64 as f64 - number).abs() > f64::EPSILON
    {
        return Err("Intents must be a bitmask of 0 to 3: messages (1) and interactions (2).");
    }
    Ok(number as i64 & ALL_BOT_INTENTS)
}

/// Names for a stored intents mask, in Node order.
pub fn intent_names(value: i64) -> Vec<&'static str> {
    let intents = value & ALL_BOT_INTENTS;
    let mut names = Vec::new();
    if intents & BOT_INTENTS_MESSAGES != 0 {
        names.push("messages");
    }
    if intents & BOT_INTENTS_INTERACTIONS != 0 {
        names.push("interactions");
    }
    names
}

/// The intent bit an event requires, or 0 when it is always delivered.
pub fn intent_for_event(event: &str) -> i64 {
    if event.starts_with("MESSAGE_") {
        BOT_INTENTS_MESSAGES
    } else if event.starts_with("INTERACTION_") {
        BOT_INTENTS_INTERACTIONS
    } else {
        0
    }
}

/// Node `allowsEvent`.
pub fn allows_event(intents: i64, event: &str) -> bool {
    let bit = intent_for_event(event);
    bit == 0 || (intents & ALL_BOT_INTENTS) & bit != 0
}

fn non_null(value: Option<&Value>) -> Option<&Value> {
    value.filter(|value| !value.is_null())
}

fn get_non_null<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    value.get(key).filter(|value| !value.is_null())
}

fn insert_defined(map: &mut Map<String, Value>, key: &str, value: Option<&Value>) {
    if let Some(value) = value {
        map.insert(key.to_string(), value.clone());
    }
}

fn default_array(value: Option<&Value>) -> Value {
    non_null(value).cloned().unwrap_or_else(|| json!([]))
}

/// Node `gatewayFrameFor`: returns a dispatch frame for a browser event, or
/// `None` when bots ignore it.
pub fn gateway_frame_for(payload: &Value) -> Option<Value> {
    let kind = payload.get("type").and_then(Value::as_str)?;
    match kind {
        "message:create" => {
            let message = payload.get("message").filter(|value| js_truthy(value))?;
            let author = payload
                .get("author")
                .filter(|value| js_truthy(value))
                .cloned()
                .unwrap_or_else(|| json!({}));
            let mut data = Map::new();
            insert_defined(&mut data, "id", message.get("id"));
            insert_defined(&mut data, "channelId", message.get("channelId"));
            data.insert(
                "content".to_string(),
                non_null(message.get("content"))
                    .cloned()
                    .unwrap_or_else(|| json!("")),
            );
            insert_defined(&mut data, "createdAt", message.get("createdAt"));
            data.insert(
                "editedAt".to_string(),
                non_null(message.get("editedAt"))
                    .cloned()
                    .unwrap_or(Value::Null),
            );

            let author_username = non_null(author.get("username"))
                .cloned()
                .unwrap_or_else(|| json!(""));
            let display_name = non_null(author.get("displayName"))
                .or_else(|| author.get("username").filter(|value| !value.is_null()))
                .cloned()
                .unwrap_or_else(|| json!(""));
            let mut author_out = Map::new();
            if let Some(id) =
                get_non_null(&author, "id").or_else(|| get_non_null(message, "authorId"))
            {
                author_out.insert("id".to_string(), id.clone());
            }
            author_out.insert("username".to_string(), author_username);
            author_out.insert("displayName".to_string(), display_name);
            let is_bot = get_non_null(&author, "isBot")
                .or_else(|| get_non_null(&author, "is_bot"))
                .is_some_and(js_truthy);
            author_out.insert("isBot".to_string(), json!(is_bot));
            data.insert("author".to_string(), Value::Object(author_out));

            data.insert(
                "attachments".to_string(),
                default_array(message.get("attachments")),
            );
            data.insert("embeds".to_string(), default_array(message.get("embeds")));
            data.insert(
                "webhook".to_string(),
                non_null(message.get("webhook"))
                    .cloned()
                    .unwrap_or(Value::Null),
            );
            data.insert(
                "components".to_string(),
                default_array(message.get("components")),
            );
            let reply_to = message
                .get("replyTo")
                .and_then(|reply| reply.get("id"))
                .cloned()
                .unwrap_or(Value::Null);
            data.insert("replyTo".to_string(), reply_to);

            Some(json!({
                "type": "dispatch",
                "event": "MESSAGE_CREATE",
                "data": Value::Object(data),
            }))
        }
        "message:update" => {
            let message = payload.get("message").filter(|value| js_truthy(value))?;
            let mut data = Map::new();
            insert_defined(&mut data, "id", message.get("id"));
            insert_defined(&mut data, "channelId", message.get("channelId"));
            data.insert(
                "content".to_string(),
                non_null(message.get("content"))
                    .cloned()
                    .unwrap_or_else(|| json!("")),
            );
            data.insert(
                "editedAt".to_string(),
                non_null(message.get("editedAt"))
                    .cloned()
                    .unwrap_or(Value::Null),
            );
            data.insert("embeds".to_string(), default_array(message.get("embeds")));
            data.insert(
                "components".to_string(),
                default_array(message.get("components")),
            );
            Some(json!({
                "type": "dispatch",
                "event": "MESSAGE_UPDATE",
                "data": Value::Object(data),
            }))
        }
        "message:delete" => {
            let mut data = Map::new();
            let id = non_null(payload.get("id")).or_else(|| non_null(payload.get("messageId")));
            insert_defined(&mut data, "id", id);
            insert_defined(&mut data, "channelId", payload.get("channelId"));
            Some(json!({
                "type": "dispatch",
                "event": "MESSAGE_DELETE",
                "data": Value::Object(data),
            }))
        }
        _ => None,
    }
}

/// Frames a bot socket always receives as-is, like Node `isGatewayFrame`.
pub fn is_gateway_frame(payload: &Value) -> bool {
    matches!(
        payload.get("type").and_then(Value::as_str),
        Some(
            "ready"
                | "ready:regions"
                | "heartbeat:ack"
                | "bot:ready"
                | "resumed"
                | "resume-failed"
                | "dispatch"
        )
    )
}

/// Node `dedupeKeyFor`: updates never collapse, other events key on the id.
pub fn dedupe_key_for_frame(frame: &Value) -> Option<String> {
    let data = frame.get("data")?;
    let id = non_null(data.get("id"))?;
    if frame.get("event").and_then(Value::as_str) == Some("MESSAGE_UPDATE") {
        return None;
    }
    let event = frame.get("event").and_then(Value::as_str).unwrap_or("");
    let id_text = match id {
        Value::String(text) => text.clone(),
        Value::Number(number) => number.to_string(),
        Value::Bool(value) => value.to_string(),
        _ => return None,
    };
    Some(format!("{event}:{id_text}"))
}

/// One recorded or ready-to-send bot gateway frame.
#[derive(Debug, Clone, PartialEq)]
pub struct BotDispatch {
    pub bot_id: String,
    pub frame: Value,
}

/// Removes expired sessions and old events. Failures are ignored like Node.
pub async fn prune_bot_gateway(pool: &PgPool, now: u64) {
    let _ = sqlx::query("DELETE FROM bot_gateway_sessions WHERE expires_at < $1")
        .bind(now as i64)
        .execute(pool)
        .await;
    let _ = sqlx::query("DELETE FROM bot_gateway_events WHERE created_at < $1")
        .bind((now.saturating_sub(EVENT_RETENTION_MS)) as i64)
        .execute(pool)
        .await;
}

/// Creates a fresh resume session for a bot socket.
pub async fn create_bot_session(
    pool: &PgPool,
    bot_id: &str,
    now: u64,
) -> Result<String, sqlx::Error> {
    let id = uuid::Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO bot_gateway_sessions (id, bot_id, created_at, expires_at)
         VALUES ($1, $2, $3, $4)",
    )
    .bind(&id)
    .bind(bot_id)
    .bind(now as i64)
    .bind((now + GATEWAY_SESSION_TTL_MS) as i64)
    .execute(pool)
    .await?;
    let pool = pool.clone();
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        handle.spawn(async move {
            prune_bot_gateway(&pool, now).await;
        });
    }
    Ok(id)
}

/// Keeps a live session open while the bot is connected and active.
pub async fn touch_bot_session(pool: &PgPool, session_id: Option<&str>, now: u64) {
    let Some(session_id) = session_id.filter(|value| !value.is_empty()) else {
        return;
    };
    let _ = sqlx::query(
        "UPDATE bot_gateway_sessions SET expires_at = $1 WHERE id = $2 AND expires_at > $3",
    )
    .bind((now + GATEWAY_SESSION_TTL_MS) as i64)
    .bind(session_id)
    .bind(now as i64)
    .execute(pool)
    .await;
}

/// Builds the `bot:ready` frame and creates its session id.
pub async fn bot_ready_payload(
    pool: &PgPool,
    bot: &AuthUser,
    now: u64,
) -> Result<(Option<String>, Value), sqlx::Error> {
    let guilds: Vec<String> =
        sqlx::query_scalar("SELECT guild_id FROM guild_members WHERE user_id = $1")
            .bind(&bot.id)
            .fetch_all(pool)
            .await?;
    let intents: Option<i32> = sqlx::query_scalar("SELECT intents FROM bots WHERE user_id = $1")
        .bind(&bot.id)
        .fetch_optional(pool)
        .await?;
    let session_id = create_bot_session(pool, &bot.id, now).await.ok();
    let payload = json!({
        "sessionId": session_id,
        "type": "bot:ready",
        "bot": {
            "id": bot.id,
            "username": bot.username,
            "displayName": bot.display_name,
            "isBot": true,
        },
        "intents": normalize_intents(intents),
        "guilds": guilds,
    });
    Ok((session_id, payload))
}

/// Result of resuming one stored session.
#[derive(Debug, Clone)]
pub struct ResumeResult {
    pub ok: bool,
    pub session_id: String,
    pub frames: Vec<Value>,
    pub reason: String,
}

fn failed_resume(reason: &str) -> ResumeResult {
    ResumeResult {
        ok: false,
        session_id: String::new(),
        frames: Vec::new(),
        reason: reason.to_string(),
    }
}

/// JavaScript `String(value ?? '')` for session ids.
fn js_string_value(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Number(number)) => number.to_string(),
        Some(Value::Bool(value)) => value.to_string(),
        Some(_) => "[object Object]".to_string(),
    }
}

fn after_seq(value: Option<&Value>) -> i64 {
    match value.and_then(js_number) {
        Some(number)
            if number.is_finite()
                && number.fract() == 0.0
                && number > 0.0
                && number <= i64::MAX as f64 =>
        {
            number as i64
        }
        _ => 0,
    }
}

/// Node `resumeBotSession`: validates a session and returns missed frames
/// filtered by intents, up to the replay cap.
pub async fn resume_bot_session(
    pool: Option<&PgPool>,
    bot_id: &str,
    session_id: &str,
    after: i64,
    now: u64,
) -> ResumeResult {
    let Some(pool) = pool else {
        return failed_resume("Resume failed");
    };
    let session: Result<Option<(String, i64, i64)>, sqlx::Error> = sqlx::query_as(
        "SELECT id, created_at, expires_at FROM bot_gateway_sessions
          WHERE id = $1 AND bot_id = $2",
    )
    .bind(session_id)
    .bind(bot_id)
    .fetch_optional(pool)
    .await;
    let session = match session {
        Ok(Some(session)) => session,
        Ok(None) => return failed_resume("Invalid session"),
        Err(_) => return failed_resume("Resume failed"),
    };
    let (id, created_at, expires_at) = session;
    if expires_at <= now as i64 {
        return failed_resume("Invalid session");
    }
    let intents: Option<i32> = sqlx::query_scalar("SELECT intents FROM bots WHERE user_id = $1")
        .bind(bot_id)
        .fetch_optional(pool)
        .await
        .unwrap_or(None);
    let intents = normalize_intents(intents);
    let rows: Result<Vec<String>, sqlx::Error> = sqlx::query_scalar(
        "SELECT frame::text FROM bot_gateway_events
          WHERE bot_id = $1 AND seq > $2 AND created_at >= $3
          ORDER BY seq ASC LIMIT $4",
    )
    .bind(bot_id)
    .bind(after)
    .bind(created_at)
    .bind((MAX_REPLAY_EVENTS + 1) as i64)
    .fetch_all(pool)
    .await;
    let rows = match rows {
        Ok(rows) => rows,
        Err(_) => return failed_resume("Resume failed"),
    };
    if rows.len() > MAX_REPLAY_EVENTS {
        return failed_resume("Too many missed events");
    }
    let _ = sqlx::query("UPDATE bot_gateway_sessions SET expires_at = $1 WHERE id = $2")
        .bind((now + GATEWAY_SESSION_TTL_MS) as i64)
        .bind(&id)
        .execute(pool)
        .await;
    let frames = rows
        .into_iter()
        .filter_map(|text| serde_json::from_str::<Value>(&text).ok())
        .filter(|frame| {
            let event = frame.get("event").and_then(Value::as_str).unwrap_or("");
            allows_event(intents, event)
        })
        .collect();
    ResumeResult {
        ok: true,
        session_id: id,
        frames,
        reason: String::new(),
    }
}

/// The direct replies and optional close for a bot `resume` frame.
#[derive(Debug, Default)]
pub struct ResumeOutcome {
    pub frames: Vec<Value>,
    pub close: bool,
}

/// Node `resumeBotGateway`: replays only channels the bot can still view,
/// then sends `resumed`. A failed resume sends `resume-failed` and closes.
pub async fn resume_bot_gateway(
    pool: Option<&PgPool>,
    bot_id: &str,
    message: &Value,
    now: u64,
) -> ResumeOutcome {
    let session_id = js_string_value(message.get("sessionId"));
    let after = after_seq(message.get("seq"));
    let result = resume_bot_session(pool, bot_id, &session_id, after, now).await;
    if !result.ok {
        return ResumeOutcome {
            frames: vec![json!({
                "type": "resume-failed",
                "reason": result.reason,
            })],
            close: true,
        };
    }
    let mut access_by_channel: HashMap<String, bool> = HashMap::new();
    let mut frames = Vec::new();
    for frame in result.frames {
        let channel_id = frame
            .get("data")
            .and_then(|data| data.get("channelId"))
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        let Some(channel_id) = channel_id else {
            frames.push(frame);
            continue;
        };
        let allowed = if let Some(allowed) = access_by_channel.get(&channel_id) {
            *allowed
        } else {
            let mut guild_id = frame
                .get("data")
                .and_then(|data| data.get("guildId"))
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .map(str::to_string);
            let pool_ref = pool.expect("resume requires a database");
            if guild_id.is_none() {
                guild_id =
                    sqlx::query_scalar::<_, String>("SELECT guild_id FROM channels WHERE id = $1")
                        .bind(&channel_id)
                        .fetch_optional(pool_ref)
                        .await
                        .ok()
                        .flatten();
            }
            let allowed = match guild_id.filter(|value| !value.is_empty()) {
                Some(guild_id) => crate::can_view_channel(pool_ref, &channel_id, &guild_id, bot_id)
                    .await
                    .unwrap_or(false),
                None => false,
            };
            access_by_channel.insert(channel_id.clone(), allowed);
            allowed
        };
        if allowed {
            frames.push(frame);
        }
    }
    frames.push(json!({ "type": "resumed", "sessionId": result.session_id }));
    ResumeOutcome {
        frames,
        close: false,
    }
}

static DISPATCH_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn dispatch_lock() -> &'static Mutex<()> {
    DISPATCH_LOCK.get_or_init(|| Mutex::new(()))
}

/// Node `recordBotDispatch`: stores a dispatch for every bot with an active
/// session, adds its sequence number, and returns the frames to send. Bots
/// without a session get an unsequenced frame. Writes are serialized so
/// sequence order matches the wire order.
pub async fn record_bot_dispatch(
    pool: &PgPool,
    bot_ids: &[String],
    event: &str,
    data: &Value,
    dedupe_key: Option<&str>,
) -> Result<Vec<BotDispatch>, sqlx::Error> {
    let guard = dispatch_lock().lock().await;
    let result = record_bot_dispatch_inner(pool, bot_ids, event, data, dedupe_key).await;
    drop(guard);
    result
}

async fn record_bot_dispatch_inner(
    pool: &PgPool,
    bot_ids: &[String],
    event: &str,
    data: &Value,
    dedupe_key: Option<&str>,
) -> Result<Vec<BotDispatch>, sqlx::Error> {
    if bot_ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut requested: Vec<String> = Vec::new();
    for id in bot_ids {
        if !requested.iter().any(|seen| seen == id) {
            requested.push(id.clone());
        }
    }
    let bot_rows: Vec<(String, Option<i32>)> =
        sqlx::query_as("SELECT user_id, intents FROM bots WHERE user_id = ANY($1::text[])")
            .bind(&requested)
            .fetch_all(pool)
            .await?;
    let mut intents_by: HashMap<String, i64> = HashMap::new();
    for (id, intents) in bot_rows {
        intents_by.insert(id, normalize_intents(intents));
    }
    let ids: Vec<String> = requested
        .into_iter()
        .filter(|id| {
            intents_by
                .get(id)
                .copied()
                .is_some_and(|intents| allows_event(intents, event))
        })
        .collect();
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let now = now_ms();
    let sessions: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT bot_id FROM bot_gateway_sessions
          WHERE bot_id = ANY($1::text[]) AND expires_at > $2",
    )
    .bind(&ids)
    .bind(now as i64)
    .fetch_all(pool)
    .await?;
    let active: HashSet<String> = sessions.into_iter().collect();
    if !active.is_empty() {
        let active_ids: Vec<String> = ids
            .iter()
            .filter(|id| active.contains(*id))
            .cloned()
            .collect();
        let _ = sqlx::query(
            "UPDATE bot_gateway_sessions SET expires_at = $1
              WHERE bot_id = ANY($2::text[]) AND expires_at > $3",
        )
        .bind((now + GATEWAY_SESSION_TTL_MS) as i64)
        .bind(&active_ids)
        .bind(now as i64)
        .execute(pool)
        .await;
    }
    let mut out = Vec::new();
    for bot_id in ids {
        let base = json!({
            "type": "dispatch",
            "event": event,
            "data": data,
        });
        if !active.contains(&bot_id) {
            out.push(BotDispatch {
                bot_id,
                frame: base,
            });
            continue;
        }
        let key: Option<String> = dedupe_key.map(|key| key.chars().take(200).collect());
        let payload = if data.is_null() {
            json!({})
        } else {
            data.clone()
        };
        let data_text = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_string());
        let inserted: Option<(i64, String)> = sqlx::query_as(
            "WITH next AS (
               SELECT nextval(pg_get_serial_sequence('bot_gateway_events', 'seq')) AS seq
             )
             INSERT INTO bot_gateway_events (seq, bot_id, dedupe_key, frame, created_at)
             SELECT next.seq, $1, $2,
                    jsonb_build_object(
                      'type', 'dispatch',
                      'event', $3::text,
                      'data', $4::jsonb,
                      'seq', next.seq
                    ),
                    $5
               FROM next
             ON CONFLICT (bot_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
             RETURNING seq, frame::text",
        )
        .bind(&bot_id)
        .bind(&key)
        .bind(event)
        .bind(&data_text)
        .bind(now as i64)
        .fetch_optional(pool)
        .await?;
        let Some((seq, frame_text)) = inserted else {
            continue;
        };
        let Ok(mut frame) = serde_json::from_str::<Value>(&frame_text) else {
            continue;
        };
        if let Some(object) = frame.as_object_mut() {
            object.insert("seq".to_string(), json!(seq));
        }
        out.push(BotDispatch { bot_id, frame });
    }
    Ok(out)
}

/// Node `sendBotEvent`: records one dispatch for one bot and sends it through
/// the hub (so a bot on another machine receives it through the bus).
/// Recording errors are ignored like Node's `.catch(() => [])`.
pub async fn send_bot_event(
    pool: &PgPool,
    hub: &Hub,
    bot_id: &str,
    event: &str,
    data: Value,
    dedupe_key: Option<&str>,
) -> usize {
    let frames =
        match record_bot_dispatch(pool, &[bot_id.to_string()], event, &data, dedupe_key).await {
            Ok(frames) => frames,
            Err(error) => {
                tracing::warn!(%error, "bot dispatch record failed");
                Vec::new()
            }
        };
    let mut sent = 0;
    for entry in frames {
        sent += hub.send_to_user(&entry.bot_id, &entry.frame);
    }
    sent
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn intents_match_node_rules() {
        assert_eq!(normalize_intents_value(None), 3);
        assert_eq!(normalize_intents_value(Some(&Value::Null)), 3);
        assert_eq!(normalize_intents_value(Some(&json!(""))), 3);
        assert_eq!(normalize_intents_value(Some(&json!(0))), 0);
        assert_eq!(normalize_intents_value(Some(&json!(1))), 1);
        assert_eq!(normalize_intents_value(Some(&json!(7))), 3);
        assert_eq!(normalize_intents_value(Some(&json!(-1))), 3);
        assert_eq!(normalize_intents_value(Some(&json!(true))), 1);
        assert_eq!(normalize_intents_value(Some(&json!("2"))), 2);
        assert_eq!(normalize_intents_value(Some(&json!(1.5))), 3);
        assert_eq!(normalize_intents(Some(2)), 2);
        assert_eq!(normalize_intents(None), 3);
        assert_eq!(normalize_intents(Some(-4)), 3);
        assert_eq!(intent_names(3), vec!["messages", "interactions"]);
        assert_eq!(intent_names(1), vec!["messages"]);
        assert_eq!(intent_names(0), Vec::<&str>::new());
    }

    #[test]
    fn sanitize_intents_matches_node_messages() {
        assert_eq!(
            sanitize_intents(None),
            Err("Intents must be a whole number bitmask.")
        );
        assert_eq!(
            sanitize_intents(Some(&Value::Null)),
            Err("Intents must be a whole number bitmask.")
        );
        assert_eq!(
            sanitize_intents(Some(&json!(true))),
            Err("Intents must be a whole number bitmask.")
        );
        assert_eq!(
            sanitize_intents(Some(&json!(""))),
            Err("Intents must be a whole number bitmask.")
        );
        assert_eq!(
            sanitize_intents(Some(&json!("abc"))),
            Err("Intents must be a bitmask of 0 to 3: messages (1) and interactions (2).")
        );
        assert_eq!(sanitize_intents(Some(&json!(3))), Ok(3));
        assert_eq!(sanitize_intents(Some(&json!("2"))), Ok(2));
        assert_eq!(
            sanitize_intents(Some(&json!(4))),
            Err("Intents must be a bitmask of 0 to 3: messages (1) and interactions (2).")
        );
    }

    #[test]
    fn event_intents_match_node() {
        assert!(allows_event(1, "MESSAGE_CREATE"));
        assert!(!allows_event(2, "MESSAGE_CREATE"));
        assert!(allows_event(2, "INTERACTION_CREATE"));
        assert!(!allows_event(1, "INTERACTION_CREATE"));
        assert!(allows_event(0, "TYPING"));
        assert_eq!(intent_for_event("MESSAGE_UPDATE"), 1);
        assert_eq!(intent_for_event("INTERACTION_CREATE"), 2);
        assert_eq!(intent_for_event("OTHER"), 0);
    }

    #[test]
    fn gateway_frames_match_node_shapes() {
        let payload = json!({
            "type": "message:create",
            "message": {
                "id": "m1",
                "channelId": "c1",
                "content": "hello",
                "createdAt": 10,
                "attachments": [{"id": "a1"}],
                "replyTo": {"id": "m0"},
            },
            "author": {
                "id": "u1",
                "username": "bot",
                "displayName": "Bot",
                "isBot": true,
            },
        });
        let frame = gateway_frame_for(&payload).expect("create frame");
        assert_eq!(frame["type"], "dispatch");
        assert_eq!(frame["event"], "MESSAGE_CREATE");
        assert_eq!(frame["data"]["id"], "m1");
        assert_eq!(frame["data"]["content"], "hello");
        assert_eq!(frame["data"]["editedAt"], Value::Null);
        assert_eq!(frame["data"]["author"]["id"], "u1");
        assert_eq!(frame["data"]["author"]["isBot"], true);
        assert_eq!(frame["data"]["replyTo"], "m0");
        assert_eq!(frame["data"]["attachments"][0]["id"], "a1");
        assert_eq!(frame["data"]["webhook"], Value::Null);
        assert_eq!(frame["data"]["embeds"], json!([]));
        assert_eq!(frame["data"]["components"], json!([]));

        let no_author = json!({
            "type": "message:create",
            "message": {"id": "m2", "channelId": "c1", "authorId": "u2"},
        });
        let frame = gateway_frame_for(&no_author).expect("fallback author");
        assert_eq!(frame["data"]["author"]["id"], "u2");
        assert_eq!(frame["data"]["author"]["username"], "");
        assert_eq!(frame["data"]["author"]["displayName"], "");
        assert_eq!(frame["data"]["author"]["isBot"], false);
        assert_eq!(frame["data"]["content"], "");
        assert!(frame["data"].get("createdAt").is_none());
        assert_eq!(frame["data"]["replyTo"], Value::Null);

        let update = json!({
            "type": "message:update",
            "message": {"id": "m1", "channelId": "c1", "content": "new", "editedAt": 20},
        });
        let frame = gateway_frame_for(&update).expect("update frame");
        assert_eq!(frame["event"], "MESSAGE_UPDATE");
        assert_eq!(frame["data"]["editedAt"], 20);
        assert_eq!(frame["data"]["content"], "new");

        let delete = json!({"type": "message:delete", "messageId": "m1", "channelId": "c1"});
        let frame = gateway_frame_for(&delete).expect("delete frame");
        assert_eq!(frame["event"], "MESSAGE_DELETE");
        assert_eq!(frame["data"]["id"], "m1");
        assert_eq!(frame["data"]["channelId"], "c1");

        assert!(gateway_frame_for(&json!({"type": "typing", "channelId": "c1"})).is_none());
        assert!(gateway_frame_for(&json!({"type": "message:create"})).is_none());
    }

    #[test]
    fn gateway_frame_whitelist_and_dedupe_match_node() {
        for kind in [
            "ready",
            "ready:regions",
            "heartbeat:ack",
            "bot:ready",
            "resumed",
            "resume-failed",
            "dispatch",
        ] {
            assert!(is_gateway_frame(&json!({"type": kind})), "{kind}");
        }
        for kind in [
            "presence",
            "typing",
            "message:create",
            "pong",
            "voice:leave",
        ] {
            assert!(!is_gateway_frame(&json!({"type": kind})), "{kind}");
        }
        let create = json!({"type": "dispatch", "event": "MESSAGE_CREATE", "data": {"id": "m1"}});
        assert_eq!(
            dedupe_key_for_frame(&create).as_deref(),
            Some("MESSAGE_CREATE:m1")
        );
        let update = json!({"type": "dispatch", "event": "MESSAGE_UPDATE", "data": {"id": "m1"}});
        assert_eq!(dedupe_key_for_frame(&update), None);
        let no_id = json!({"type": "dispatch", "event": "MESSAGE_CREATE", "data": {}});
        assert_eq!(dedupe_key_for_frame(&no_id), None);
    }
}
