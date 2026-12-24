//! Private routes for the other machines of this app, ported from Node
//! `server/internal.mjs`.
//!
//! They answer only when the bus is on, the shared secret matches in constant
//! time, and the request did not come through the public proxy
//! (`fly-client-ip` is added by Fly to internet traffic). Anything else gets
//! the same empty 404 as a missing path.

use crate::bus_bridge;
use crate::AppState;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use std::collections::HashSet;

const EVICT_SEATS_MAX: usize = 500;

fn not_found() -> Response {
    StatusCode::NOT_FOUND.into_response()
}

/// Node internal router guard: bus on, no public proxy header, secret matches.
fn allowed(headers: &HeaderMap) -> bool {
    bus_bridge::internal_authorized(headers)
}

fn clean_region() -> String {
    clean_region_value(&std::env::var("FLY_REGION").unwrap_or_default())
}

fn clean_region_value(raw: &str) -> String {
    raw.trim()
        .to_lowercase()
        .chars()
        .filter(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || *ch == '-')
        .take(12)
        .collect()
}

/// Adds the private peer routes. They live outside `/api` so the browser
/// cross-site guard and public API limits do not apply, like Node.
pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/internal/bus", post(bus_event))
        .route("/internal/online", get(online))
        .route("/internal/voice", get(voice))
        .route("/internal/voice-health", get(voice_health))
        .route("/internal/health", get(health))
        .route("/internal/forget", post(forget))
        .route("/internal/revoke-user", post(revoke_user))
        .route("/internal/revoke-session", post(revoke_session))
        .route("/internal/evict-voice", post(evict_voice))
        .route("/internal/evict-dm-voice", post(evict_dm_voice))
        .route("/internal/voice-stage", post(voice_stage))
        .route("/internal/evict-voice-seats", post(evict_voice_seats))
}

async fn bus_event(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if !allowed(&headers) {
        return not_found();
    }
    let Some(ids) = body.get("userIds").and_then(Value::as_array) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "bad event" })),
        )
            .into_response();
    };
    let Some(payload) = body.get("payload").filter(|value| value.is_object()) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "bad event" })),
        )
            .into_response();
    };
    let clean: Vec<String> = ids
        .iter()
        .filter_map(Value::as_str)
        .take(5_000)
        .map(str::to_string)
        .collect();
    let from = body.get("from").and_then(Value::as_str);
    if from == Some(bus_bridge::machine_id().as_str()) {
        return StatusCode::NO_CONTENT.into_response();
    }
    let event_id = body.get("eventId").and_then(Value::as_str);
    // Deliver only: a forwarded event must never be forwarded again. The bus
    // deduplicates the event id and counts duplicates.
    bus_bridge::deliver_local(&state, event_id, &clean, payload);
    StatusCode::NO_CONTENT.into_response()
}

async fn online(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if !allowed(&headers) {
        return not_found();
    }
    let user_ids = bus_bridge::local_online_ids(&state);
    Json(json!({ "userIds": user_ids })).into_response()
}

async fn voice(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if !allowed(&headers) {
        return not_found();
    }
    let members = state.realtime_hub().voice().snapshot(true);
    Json(json!({ "members": members })).into_response()
}

async fn voice_health(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if !allowed(&headers) {
        return not_found();
    }
    let members = state.realtime_hub().voice().snapshot(false);
    let online_ids = bus_bridge::local_online_ids(&state);
    Json(json!({
        "machineId": bus_bridge::machine_id(),
        "members": members,
        "onlineIds": online_ids,
    }))
    .into_response()
}

async fn health(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if !allowed(&headers) {
        return not_found();
    }
    Json(json!({
        "ok": true,
        "region": clean_region(),
        "machineId": bus_bridge::machine_id(),
        "uptimeSeconds": rounded_uptime(&state),
    }))
    .into_response()
}

fn rounded_uptime(state: &AppState) -> u64 {
    // Node uses Math.round((Date.now() - startedAt) / 1000).
    let elapsed = state.started.elapsed();
    let millis = elapsed.as_millis() as u64;
    (millis + 500) / 1_000
}

async fn forget(headers: HeaderMap) -> Response {
    if !allowed(&headers) {
        return not_found();
    }
    // Rust re-reads permissions from PostgreSQL per request, so there is no
    // local permission cache to clear here.
    StatusCode::NO_CONTENT.into_response()
}

fn string_body(body: &Value, key: &str) -> String {
    body.get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

async fn revoke_user(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if !allowed(&headers) {
        return not_found();
    }
    let user_id = string_body(&body, "userId");
    if user_id.is_empty() || user_id.len() > 64 {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "bad user" })),
        )
            .into_response();
    }
    let keep_token = string_body(&body, "keepToken");
    let keep_token: String = keep_token.chars().take(200).collect();
    let closed =
        bus_bridge::close_user_keep_token(&state, &user_id, "session revoked", &keep_token);
    Json(json!({ "closed": closed })).into_response()
}

async fn revoke_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if !allowed(&headers) {
        return not_found();
    }
    let token = string_body(&body, "token");
    if token.is_empty() || token.len() > 200 {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "bad session" })),
        )
            .into_response();
    }
    let closed = state.realtime_hub().close_session(&token, "signed out");
    Json(json!({ "closed": closed })).into_response()
}

async fn evict_voice(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if !allowed(&headers) {
        return not_found();
    }
    let bad = || {
        (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "bad voice eviction" })),
        )
            .into_response()
    };
    let Some(guild_id) = body
        .get("guildId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty() && value.len() <= 64)
        .map(str::to_string)
    else {
        return bad();
    };
    let raw_user = body.get("userId");
    let user_id = match raw_user {
        None | Some(Value::Null) => None,
        Some(Value::String(value)) if !value.is_empty() && value.len() <= 64 => Some(value.clone()),
        _ => return bad(),
    };
    let raw_channel = body.get("channelId");
    let channel_id = match raw_channel {
        None | Some(Value::Null) => None,
        Some(Value::String(value)) if !value.is_empty() && value.len() <= 64 => Some(value.clone()),
        _ => return bad(),
    };
    let raw_channel_ids = body.get("channelIds");
    let has_channel_ids = raw_channel_ids.is_some();
    let channel_ids: Vec<String> = match raw_channel_ids {
        None => Vec::new(),
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(Value::as_str)
            .filter(|value| !value.is_empty() && value.len() <= 64)
            .take(1_000)
            .map(str::to_string)
            .collect(),
        Some(_) => return bad(),
    };

    let hub = state.realtime_hub();
    let voice = hub.voice();
    let mut left = 0usize;
    if has_channel_ids {
        for id in &channel_ids {
            let removed = voice.clear_room(id);
            if !removed.is_empty() {
                left += removed.len();
                crate::sfu::spawn_delete_sfu_room(id.clone());
            }
        }
    } else if let (Some(channel_id), Some(user_id)) = (&channel_id, &user_id) {
        if voice
            .room_members(channel_id)
            .iter()
            .any(|id| id == user_id)
            && voice.leave(channel_id, user_id)
        {
            crate::sfu::spawn_remove_sfu_participant(channel_id.clone(), user_id.clone());
            left = 1;
        }
    } else if let Some(channel_id) = &channel_id {
        let removed = voice.clear_room(channel_id);
        if !removed.is_empty() {
            left = removed.len();
            crate::sfu::spawn_delete_sfu_room(channel_id.clone());
        }
    } else if let Some(user_id) = &user_id {
        // Leave this account's seats in this server's rooms only.
        if let Some(pool) = state.db.as_ref() {
            if let Ok(rooms) = crate::realtime_bridge::guild_voice_room_ids(pool, &guild_id).await {
                for room_id in rooms {
                    if voice.room_members(&room_id).iter().any(|id| id == user_id)
                        && voice.leave(&room_id, user_id)
                    {
                        crate::sfu::spawn_remove_sfu_participant(room_id.clone(), user_id.clone());
                        left += 1;
                    }
                }
            }
        }
    } else if let Some(pool) = state.db.as_ref() {
        if let Ok(rooms) = crate::realtime_bridge::guild_voice_room_ids(pool, &guild_id).await {
            for room_id in rooms {
                let removed = voice.clear_room(&room_id);
                if !removed.is_empty() {
                    left += removed.len();
                    crate::sfu::spawn_delete_sfu_room(room_id.clone());
                }
            }
        }
    }
    bus_bridge::note_voice_evictions(left);
    Json(json!({ "left": left })).into_response()
}

fn valid_dm_room(room_id: &str) -> bool {
    let Some(rest) = room_id.strip_prefix("dm:") else {
        return false;
    };
    !rest.is_empty()
        && rest.len() <= 64
        && rest
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-')
}

async fn evict_dm_voice(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if !allowed(&headers) {
        return not_found();
    }
    let room_id = string_body(&body, "roomId");
    let raw_users = body.get("userIds").and_then(Value::as_array);
    let valid_users = raw_users.is_some_and(|items| {
        items.len() <= 10
            && items.iter().all(|item| {
                item.as_str()
                    .is_some_and(|value| !value.is_empty() && value.len() <= 64)
            })
    });
    if !valid_dm_room(&room_id) || !valid_users {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "bad voice eviction" })),
        )
            .into_response();
    }
    let hub = state.realtime_hub();
    let mut seen = HashSet::new();
    let mut left = 0usize;
    for user_id in raw_users.into_iter().flatten().filter_map(Value::as_str) {
        if !seen.insert(user_id) {
            continue;
        }
        if hub
            .voice()
            .room_members(&room_id)
            .iter()
            .any(|id| id == user_id)
            && hub.voice().leave(&room_id, user_id)
        {
            crate::sfu::spawn_remove_sfu_participant(room_id.clone(), user_id.to_string());
            left += 1;
        }
    }
    bus_bridge::note_voice_evictions(left);
    Json(json!({ "left": left })).into_response()
}

async fn voice_stage(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if !allowed(&headers) {
        return not_found();
    }
    let channel_id = string_body(&body, "channelId");
    let user_id = string_body(&body, "userId");
    let Some(patch) = body.get("patch").filter(|value| value.is_object()) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "bad voice stage update" })),
        )
            .into_response();
    };
    if channel_id.is_empty() || channel_id.len() > 200 || user_id.is_empty() || user_id.len() > 64 {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "bad voice stage update" })),
        )
            .into_response();
    }
    let hub = state.realtime_hub();
    let Some(seat) = hub.voice().seat(&channel_id, &user_id) else {
        return Json(json!({ "ok": false })).into_response();
    };
    let patched_role = patch
        .get("stageRole")
        .and_then(Value::as_str)
        .filter(|value| *value == "speaker" || *value == "listener")
        .map(str::to_string);
    let patched_hand = patch.get("handRaised").and_then(Value::as_bool);
    let mut patched_muted = patch.get("muted").and_then(Value::as_bool);
    let mut patched_hand = patched_hand;
    // The seat rules hold on this machine too: a listener is always muted and
    // a speaker never keeps a raised hand.
    if patched_role.as_deref() == Some("listener") {
        patched_muted = Some(true);
        patched_hand = Some(false);
    } else if patched_role.as_deref() == Some("speaker") {
        patched_hand = Some(false);
    }
    if patched_muted == Some(false)
        && patched_role.as_deref().or(seat.stage_role.as_deref()) == Some("listener")
    {
        patched_muted = Some(true);
    }
    let role_changed = patched_role.clone();
    hub.voice().update(&channel_id, &user_id, |seat| {
        if let Some(role) = patched_role {
            seat.stage_role = Some(role);
        }
        if let Some(hand) = patched_hand {
            seat.hand_raised = hand;
        }
        if let Some(muted) = patched_muted {
            seat.muted = muted;
        }
    });
    if let Some(role) = role_changed {
        crate::sfu::spawn_update_sfu_participant(
            channel_id.clone(),
            user_id.clone(),
            role == "speaker",
        );
    }
    Json(json!({ "ok": true })).into_response()
}

async fn evict_voice_seats(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if !allowed(&headers) {
        return not_found();
    }
    let bad = || {
        (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "bad voice eviction" })),
        )
            .into_response()
    };
    let Some(seats) = body.get("seats").and_then(Value::as_array) else {
        return bad();
    };
    if seats.is_empty() || seats.len() > EVICT_SEATS_MAX {
        return bad();
    }
    let mut parsed: Vec<(String, String, f64)> = Vec::with_capacity(seats.len());
    for item in seats {
        let Some(room_id) = item
            .get("roomId")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty() && value.len() <= 200)
        else {
            return bad();
        };
        let Some(user_id) = item
            .get("userId")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty() && value.len() <= 64)
        else {
            return bad();
        };
        let max_joined_at = match item.get("maxJoinedAt") {
            None | Some(Value::Null) => 0.0,
            Some(Value::Number(number)) => match number.as_f64() {
                Some(value) if value.is_finite() => value,
                _ => return bad(),
            },
            Some(_) => return bad(),
        };
        parsed.push((room_id.to_string(), user_id.to_string(), max_joined_at));
    }
    let hub = state.realtime_hub();
    let mut left = 0usize;
    let mut removed: Vec<String> = Vec::new();
    for (room_id, user_id, max) in parsed {
        let Some(seat) = hub.voice().seat(&room_id, &user_id) else {
            continue;
        };
        if max > 0.0 && seat.joined_at as f64 > max {
            continue;
        }
        if hub.voice().leave(&room_id, &user_id) {
            crate::sfu::spawn_remove_sfu_participant(room_id.clone(), user_id.clone());
            if !removed.iter().any(|id| id == &room_id) {
                removed.push(room_id);
            }
            left += 1;
        }
    }
    bus_bridge::note_voice_evictions(left);
    Json(json!({ "left": left, "removed": removed })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dm_room_validation_matches_node_pattern() {
        assert!(valid_dm_room("dm:1234-abcd"));
        assert!(!valid_dm_room("dm:"));
        assert!(!valid_dm_room("channel:1"));
        assert!(!valid_dm_room("dm:bad/slash"));
        assert!(!valid_dm_room(&format!("dm:{}", "a".repeat(65))));
    }

    fn clean_region_value(raw: &str) -> String {
        raw.trim()
            .to_lowercase()
            .chars()
            .filter(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || *ch == '-')
            .take(12)
            .collect()
    }

    #[test]
    fn region_clean_matches_node() {
        assert_eq!(clean_region_value(" IAD "), "iad");
        assert_eq!(clean_region_value("sjc!"), "sjc");
        assert_eq!(clean_region_value("verylongregioncode"), "verylongregi");
    }
}
