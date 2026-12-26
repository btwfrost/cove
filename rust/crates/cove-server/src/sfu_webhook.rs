//! LiveKit SFU webhook receiver, mirroring the Node route in
//! `server/routes/sfuWebhook.mjs`.
//!
//! LiveKit signs the raw body with an HS256 JWT in `Authorization`. Only a
//! request with a valid signature, API key, expiry and body hash reaches the
//! cleanup here. `participant_left` removes one Cove seat and `room_finished`
//! clears the room's seats; both tell viewers with `voice:leave` and clear
//! seats on the other machines through the private bus. Events carry the SFU
//! join time or the finish time, so a delayed cleanup never removes a Cove
//! seat that joined the same room again after the old SFU session ended.

use crate::auth::error;
use crate::sfu::{sfu_configs_from_env, verify_sfu_webhook};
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

#[derive(Debug, Clone, PartialEq, Eq)]
enum SfuRoom {
    Channel(String),
    Dm(String),
    Hangout(String),
}

impl SfuRoom {
    /// The local voice seat key and `voice:leave` channel id: a channel id for
    /// server rooms, `dm:<id>` or `hangout:<id>` for direct rooms.
    fn seat_room(&self) -> String {
        match self {
            Self::Channel(id) => id.clone(),
            Self::Dm(id) => format!("dm:{id}"),
            Self::Hangout(id) => format!("hangout:{id}"),
        }
    }

    fn channel_id(&self) -> Option<&str> {
        match self {
            Self::Channel(id) => Some(id),
            _ => None,
        }
    }
}

fn valid_room_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '-')
}

fn timestamp_ms(value: Option<&Value>) -> u64 {
    match value {
        Some(Value::Number(number)) => number
            .as_u64()
            .or_else(|| {
                number
                    .as_f64()
                    .filter(|value| *value > 0.0)
                    .map(|value| value as u64)
            })
            .unwrap_or(0),
        Some(Value::String(text)) => text.trim().parse::<u64>().unwrap_or(0),
        _ => 0,
    }
}

/// LiveKit sends participant join times as `joinedAtMs`, with `joinedAt`
/// seconds on older servers. Zero means the payload has no usable time.
fn participant_left_cutoff(event: &Value) -> u64 {
    let Some(participant) = event.get("participant") else {
        return 0;
    };
    let millis = timestamp_ms(participant.get("joinedAtMs"));
    if millis > 0 {
        millis
    } else {
        let seconds = timestamp_ms(participant.get("joinedAt"));
        if seconds > 0 {
            seconds.saturating_mul(1000).saturating_add(999)
        } else {
            0
        }
    }
}

/// When LiveKit sent the webhook event (the room finish time), in ms.
/// `createdAt` is Unix seconds; `createdAtMs` is accepted when present.
fn event_created_cutoff(event: &Value) -> u64 {
    let millis = timestamp_ms(event.get("createdAtMs"));
    if millis > 0 {
        return millis;
    }
    let seconds = timestamp_ms(event.get("createdAt"));
    if seconds > 0 {
        seconds.saturating_mul(1000).saturating_add(999)
    } else {
        0
    }
}

/// Finish cutoff: the event send time, falling back to the room creation time
/// only when the event has no send time.
fn room_finished_cutoff(event: &Value) -> u64 {
    let finished = event_created_cutoff(event);
    if finished > 0 {
        return finished;
    }
    let Some(room) = event.get("room") else {
        return 0;
    };
    let millis = timestamp_ms(room.get("creationTimeMs"));
    if millis > 0 {
        millis
    } else {
        let seconds = timestamp_ms(room.get("creationTime"));
        if seconds > 0 {
            seconds.saturating_mul(1000).saturating_add(999)
        } else {
            0
        }
    }
}

fn parse_room(name: &str) -> Option<SfuRoom> {
    if let Some(id) = name.strip_prefix("channel:") {
        if !id.is_empty() && id.len() <= 200 {
            return Some(SfuRoom::Channel(id.to_string()));
        }
        return None;
    }
    if let Some(id) = name.strip_prefix("dm:") {
        if valid_room_id(id) {
            return Some(SfuRoom::Dm(id.to_string()));
        }
        return None;
    }
    if let Some(id) = name.strip_prefix("hangout:") {
        if valid_room_id(id) {
            return Some(SfuRoom::Hangout(id.to_string()));
        }
        return None;
    }
    None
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

async fn room_audience(state: &AppState, room: &SfuRoom, actor: Option<&str>) -> Vec<String> {
    match room {
        SfuRoom::Channel(id) => match channel_guild(state, id).await {
            Some(guild_id) => crate::realtime_bridge::channel_audience(state, id, &guild_id).await,
            None => Vec::new(),
        },
        SfuRoom::Dm(id) => {
            let Some(pool) = state.db.as_ref() else {
                return Vec::new();
            };
            let rows: Result<Vec<String>, sqlx::Error> = sqlx::query_scalar(
                "SELECT user_id FROM dm_members WHERE dm_id = $1
                 UNION SELECT user_a FROM dms WHERE id = $1 AND user_a IS NOT NULL
                 UNION SELECT user_b FROM dms WHERE id = $1 AND user_b IS NOT NULL",
            )
            .bind(id)
            .fetch_all(pool)
            .await;
            rows.unwrap_or_default()
        }
        SfuRoom::Hangout(id) => {
            let Some(pool) = state.db.as_ref() else {
                return Vec::new();
            };
            let actor = actor.unwrap_or("");
            let rows: Result<Vec<String>, sqlx::Error> = sqlx::query_scalar(
                "SELECT hm.user_id FROM hangout_members hm
                  WHERE hm.hangout_id = $1
                    AND ($2 = '' OR NOT EXISTS (
                      SELECT 1 FROM blocks b
                       WHERE (b.blocker_id = $2 AND b.blocked_id = hm.user_id)
                          OR (b.blocker_id = hm.user_id AND b.blocked_id = $2)
                    ))",
            )
            .bind(id)
            .bind(actor)
            .fetch_all(pool)
            .await;
            rows.unwrap_or_default()
        }
    }
}

fn announce_leave(state: &AppState, room_name: &str, audience: &[String], user_id: &str) {
    let payload = json!({
        "type": "voice:leave",
        "channelId": room_name,
        "userId": user_id,
    });
    let mut ids = audience.to_vec();
    if !ids.iter().any(|id| id == user_id) {
        ids.push(user_id.to_string());
    }
    if !ids.is_empty() {
        state.realtime_hub().send_to_users(&ids, &payload);
    }
}

fn evict_peer_seat(room_id: String, user_id: String, max_joined_at: u64) {
    let mut seat = json!({ "roomId": room_id, "userId": user_id });
    if max_joined_at > 0 {
        if let Some(object) = seat.as_object_mut() {
            object.insert("maxJoinedAt".to_string(), json!(max_joined_at));
        }
    }
    let seats = json!([seat]);
    tokio::spawn(async move {
        let _ = crate::bus_bridge::post_every_peer(
            "/internal/evict-voice-seats",
            &json!({ "seats": seats }),
            1_500,
            1,
        )
        .await;
    });
}

async fn seat_joined_at(state: &AppState, room_name: &str, user_id: &str) -> Option<u64> {
    let mut latest = state
        .realtime_hub()
        .voice()
        .seat(room_name, user_id)
        .map(|seat| seat.joined_at)
        .unwrap_or(0);
    let remote = tokio::time::timeout(
        Duration::from_millis(700),
        crate::bus_bridge::remote_voice_members(),
    )
    .await
    .unwrap_or_default();
    for entry in &remote {
        if entry.get("channelId").and_then(Value::as_str) == Some(room_name)
            && entry.get("userId").and_then(Value::as_str) == Some(user_id)
        {
            latest = latest.max(timestamp_ms(entry.get("joinedAt")));
        }
    }
    (latest > 0).then_some(latest)
}

async fn participant_left(state: &AppState, room: &SfuRoom, event: &Value) {
    let Some(user_id) = event
        .get("participant")
        .and_then(|participant| participant.get("identity"))
        .and_then(Value::as_str)
        .filter(|identity| !identity.is_empty())
    else {
        return;
    };
    let room_name = room.seat_room();
    let cutoff = participant_left_cutoff(event);
    if cutoff > 0 {
        if let Some(joined_at) = seat_joined_at(state, &room_name, user_id).await {
            if joined_at > cutoff {
                // The user is in a newer session for this room. Clear only older
                // copies here and on other machines and do not tell clients to leave.
                let removed_local = state
                    .realtime_hub()
                    .voice()
                    .leave_user_joined_before(&room_name, user_id, cutoff);
                crate::bus_bridge::forget_remote_voice();
                if removed_local {
                    crate::bus_bridge::note_voice_evictions(1);
                }
                evict_peer_seat(room_name, user_id.to_string(), cutoff);
                return;
            }
        }
    }
    let audience = room_audience(state, room, Some(user_id)).await;
    let had_seat = state.realtime_hub().voice().leave_room(&room_name, user_id);
    crate::bus_bridge::forget_remote_voice();
    if had_seat {
        crate::bus_bridge::note_voice_evictions(1);
    }
    announce_leave(state, &room_name, &audience, user_id);
    if let Some(channel_id) = room.channel_id() {
        if let Some(guild_id) = channel_guild(state, channel_id).await {
            crate::bus_bridge::evict_voice_peers(&guild_id, Some(user_id), Some(channel_id), None);
        }
    } else {
        evict_peer_seat(room_name, user_id.to_string(), cutoff);
    }
}

async fn room_finished(state: &AppState, room: &SfuRoom, event: &Value) {
    let room_name = room.seat_room();
    let channel_id = room.channel_id();
    let guild_id = match channel_id {
        Some(id) => channel_guild(state, id).await,
        None => None,
    };
    let cutoff = room_finished_cutoff(event);
    let base_audience = if matches!(room, SfuRoom::Hangout(_)) {
        Vec::new()
    } else {
        room_audience(state, room, None).await
    };
    let remote = tokio::time::timeout(
        Duration::from_millis(700),
        crate::bus_bridge::remote_voice_members(),
    )
    .await
    .unwrap_or_default();
    let mut users: Vec<String> = Vec::new();
    for entry in remote {
        if entry.get("channelId").and_then(Value::as_str) != Some(room_name.as_str()) {
            continue;
        }
        let Some(user_id) = entry.get("userId").and_then(Value::as_str) else {
            continue;
        };
        if cutoff > 0 {
            if let Some(joined_at) = entry.get("joinedAt").and_then(Value::as_u64) {
                if joined_at > cutoff {
                    continue;
                }
            }
        }
        if !users.iter().any(|id| id == user_id) {
            users.push(user_id.to_string());
        }
    }
    let local = state
        .realtime_hub()
        .voice()
        .leave_joined_before(&room_name, cutoff);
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
        // Hangout audiences are filtered per leaver so blocked members do not
        // receive presence events, like Node `announce`.
        let audience = if matches!(room, SfuRoom::Hangout(_)) {
            room_audience(state, room, Some(user_id)).await
        } else {
            base_audience.clone()
        };
        announce_leave(state, &room_name, &audience, user_id);
    }
    if users.is_empty() {
        return;
    }
    if cutoff > 0 {
        let seats: Vec<Value> = users
            .iter()
            .map(|user_id| {
                let mut seat = json!({ "roomId": room_name, "userId": user_id });
                if let Some(object) = seat.as_object_mut() {
                    object.insert("maxJoinedAt".to_string(), json!(cutoff));
                }
                seat
            })
            .collect();
        let payload = json!({ "seats": seats });
        tokio::spawn(async move {
            let _ = crate::bus_bridge::post_every_peer(
                "/internal/evict-voice-seats",
                &payload,
                1_500,
                1,
            )
            .await;
        });
    } else if let Some(channel_id) = channel_id {
        if let Some(guild_id) = guild_id.as_deref() {
            let channel_ids = vec![channel_id.to_string()];
            crate::bus_bridge::evict_voice_peers(guild_id, None, None, Some(&channel_ids));
        }
    } else {
        let seats: Vec<Value> = users
            .iter()
            .map(|user_id| json!({ "roomId": room_name, "userId": user_id }))
            .collect();
        let payload = json!({ "seats": seats });
        tokio::spawn(async move {
            let _ = crate::bus_bridge::post_every_peer(
                "/internal/evict-voice-seats",
                &payload,
                1_500,
                1,
            )
            .await;
        });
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
    let Some(room) = parse_room(room_name) else {
        return;
    };
    match event_name {
        "participant_left" => participant_left(state, &room, event).await,
        "room_finished" => room_finished(state, &room, event).await,
        _ => {}
    }
}

/// `POST /api/sfu/webhook`.
pub(crate) async fn receive(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let configs = sfu_configs_from_env();
    if configs.is_empty() {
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
    let now = now_ms();
    let verified = configs.iter().any(|config| {
        verify_sfu_webhook(
            &raw,
            authorization,
            &config.api_key,
            &config.api_secret,
            now,
        )
        .is_some()
    });
    if !verified {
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
