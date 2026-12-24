//! LiveKit SFU webhook receiver, mirroring the Node route in
//! `server/routes/sfuWebhook.mjs`.
//!
//! LiveKit signs the raw body with an HS256 JWT in `Authorization`. Only a
//! request with a valid signature, API key, expiry and body hash reaches the
//! cleanup here. `participant_left` removes one Cove seat and `room_finished`
//! clears every seat in the room; both tell viewers with `voice:leave` and
//! clear seats on the other machines through the private bus.

use crate::auth::error;
use crate::sfu::{sfu_config_from_env, verify_sfu_webhook};
use crate::{now_ms, AppState};
use axum::body::{to_bytes, Body};
use axum::extract::State;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

const MAX_WEBHOOK_BODY: usize = 1024 * 1024;
const SEEN_MAX: usize = 2_000;
const SEEN_RETENTION_MS: u64 = 10 * 60_000;

fn seen_slot() -> &'static Mutex<HashMap<String, u64>> {
    static SEEN: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();
    SEEN.get_or_init(|| Mutex::new(HashMap::new()))
}

fn seen_before(id: &str, now: u64) -> bool {
    let mut seen = seen_slot()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    seen.retain(|_, at| now.saturating_sub(*at) <= SEEN_RETENTION_MS);
    if seen.len() >= SEEN_MAX {
        seen.clear();
    }
    seen.contains_key(id)
}

fn remember_event(id: &str, now: u64) {
    let mut seen = seen_slot()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if seen.len() >= SEEN_MAX {
        seen.clear();
    }
    seen.insert(id.to_string(), now);
}

async fn channel_guild(state: &AppState, channel_id: &str) -> Option<String> {
    let pool = state.db.as_ref()?;
    match sqlx::query_scalar::<_, String>("SELECT guild_id FROM channels WHERE id = $1")
        .bind(channel_id)
        .fetch_optional(pool)
        .await
    {
        Ok(value) => value,
        Err(error) => {
            tracing::warn!(%error, "sfu webhook channel lookup failed");
            None
        }
    }
}

async fn announce_leave(state: &AppState, channel_id: &str, guild_id: Option<&str>, user_id: &str) {
    let payload = json!({
        "type": "voice:leave",
        "channelId": channel_id,
        "userId": user_id,
    });
    let mut audience = match guild_id {
        Some(guild_id) => {
            crate::realtime_bridge::channel_audience(state, channel_id, guild_id).await
        }
        None => Vec::new(),
    };
    if !audience.iter().any(|id| id == user_id) {
        audience.push(user_id.to_string());
    }
    if !audience.is_empty() {
        state.realtime_hub().send_to_users(&audience, &payload);
    }
}

async fn participant_left(state: &AppState, channel_id: &str, event: &Value) {
    let Some(user_id) = event
        .get("participant")
        .and_then(|participant| participant.get("identity"))
        .and_then(Value::as_str)
        .filter(|identity| !identity.is_empty())
    else {
        return;
    };
    let guild_id = channel_guild(state, channel_id).await;
    let had_seat = state.realtime_hub().voice().leave_room(channel_id, user_id);
    crate::bus_bridge::forget_remote_voice();
    if had_seat {
        crate::bus_bridge::note_voice_evictions(1);
    }
    announce_leave(state, channel_id, guild_id.as_deref(), user_id).await;
    if let Some(guild_id) = guild_id.as_deref() {
        crate::bus_bridge::evict_voice_peers(guild_id, Some(user_id), Some(channel_id), None);
    }
}

async fn room_finished(state: &AppState, channel_id: &str) {
    let guild_id = channel_guild(state, channel_id).await;
    let remote = tokio::time::timeout(
        Duration::from_millis(700),
        crate::bus_bridge::remote_voice_members(),
    )
    .await
    .unwrap_or_default();
    let mut users: Vec<String> = Vec::new();
    for entry in remote {
        if entry.get("channelId").and_then(Value::as_str) != Some(channel_id) {
            continue;
        }
        let Some(user_id) = entry.get("userId").and_then(Value::as_str) else {
            continue;
        };
        if !users.iter().any(|id| id == user_id) {
            users.push(user_id.to_string());
        }
    }
    let local = state.realtime_hub().voice().clear_room(channel_id);
    let local_count = local.len();
    for user_id in local {
        if !users.iter().any(|id| id == &user_id) {
            users.push(user_id);
        }
    }
    crate::bus_bridge::forget_remote_voice();
    if local_count > 0 {
        crate::bus_bridge::note_voice_evictions(local_count);
    }
    for user_id in &users {
        announce_leave(state, channel_id, guild_id.as_deref(), user_id).await;
    }
    if let Some(guild_id) = guild_id.as_deref() {
        let channel_ids = vec![channel_id.to_string()];
        crate::bus_bridge::evict_voice_peers(guild_id, None, None, Some(&channel_ids));
    }
}

async fn handle_event(state: &AppState, event_name: &str, event: &Value) {
    let Some(room_name) = event
        .get("room")
        .and_then(|room| room.get("name"))
        .and_then(Value::as_str)
    else {
        return;
    };
    let Some(channel_id) = room_name.strip_prefix("channel:") else {
        return;
    };
    if channel_id.is_empty() {
        return;
    }
    match event_name {
        "participant_left" => participant_left(state, channel_id, event).await,
        "room_finished" => room_finished(state, channel_id).await,
        _ => {}
    }
}

/// `POST /api/sfu/webhook`.
pub(crate) async fn receive(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let config = sfu_config_from_env();
    if !config.enabled {
        return error(
            StatusCode::SERVICE_UNAVAILABLE,
            "SFU voice is not configured on this server.",
        );
    }
    let raw = match to_bytes(body, MAX_WEBHOOK_BODY + 1).await {
        Ok(bytes) => bytes,
        Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "That request is too large."),
    };
    if raw.len() > MAX_WEBHOOK_BODY {
        return error(StatusCode::PAYLOAD_TOO_LARGE, "That request is too large.");
    }
    let authorization = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok());
    if verify_sfu_webhook(
        &raw,
        authorization,
        &config.api_key,
        &config.api_secret,
        now_ms(),
    )
    .is_none()
    {
        return error(StatusCode::UNAUTHORIZED, "Bad SFU webhook signature.");
    }
    let event: Value = match serde_json::from_slice(&raw) {
        Ok(value) => value,
        Err(_) => return error(StatusCode::BAD_REQUEST, "Bad SFU webhook event."),
    };
    let Some(object) = event.as_object() else {
        return error(StatusCode::BAD_REQUEST, "Bad SFU webhook event.");
    };
    let Some(event_name) = object.get("event").and_then(Value::as_str) else {
        return error(StatusCode::BAD_REQUEST, "Bad SFU webhook event.");
    };
    let event_id = object
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty());
    let now = now_ms();
    if let Some(id) = event_id {
        if seen_before(id, now) {
            return Json(json!({ "ok": true })).into_response();
        }
    }
    handle_event(&state, event_name, &event).await;
    if let Some(id) = event_id {
        remember_event(id, now_ms());
    }
    Json(json!({ "ok": true })).into_response()
}
