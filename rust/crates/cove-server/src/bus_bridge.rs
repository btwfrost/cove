//! Thin server-side adapter over the `cove-realtime` multi-region bus.
//!
//! The socket/event queue, peer caches, retries, health probes and drift
//! tracker live in `cove_realtime::bus`; this module only adds the HTTP-side
//! helpers used by the private `/internal/*` routes and the cleanup hooks.

use crate::AppState;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

pub(crate) use cove_realtime::bus::PeerBatch;

pub(crate) fn bus_on() -> bool {
    cove_realtime::bus::bus_on()
}

pub(crate) fn machine_id() -> String {
    cove_realtime::bus::machine_id().to_string()
}

pub(crate) fn internal_authorized(headers: &axum::http::HeaderMap) -> bool {
    let bus_header = headers
        .get("x-cove-bus")
        .and_then(|value| value.to_str().ok());
    let fly_ip = headers
        .get("fly-client-ip")
        .and_then(|value| value.to_str().ok());
    cove_realtime::bus::internal_authorized(bus_header, fly_ip)
}

/// Local-only delivery for an event that came from another machine. The bus
/// deduplicates the event id first, like Node `deliverLocal`.
pub(crate) fn deliver_local(
    state: &AppState,
    event_id: Option<&str>,
    user_ids: &[String],
    payload: &Value,
) -> usize {
    cove_realtime::bus::deliver_local(&state.realtime_hub(), event_id, user_ids, payload)
}

/// Accounts with a socket on this machine.
pub(crate) fn local_online_ids(state: &AppState) -> Vec<String> {
    state.realtime_hub().local_online_ids()
}

/// Closes one account's sockets on this machine, keeping the given session
/// token open (used when the device that changed the password stays signed in).
pub(crate) fn close_user_keep_token(
    state: &AppState,
    user_id: &str,
    reason: &str,
    keep_token: &str,
) -> usize {
    state.realtime_hub().close_user_keep(
        user_id,
        reason,
        if keep_token.is_empty() {
            None
        } else {
            Some(keep_token)
        },
    )
}

pub(crate) fn remote_voice_members() -> impl std::future::Future<Output = Vec<Value>> {
    cove_realtime::bus::remote_voice_members()
}

pub(crate) fn forget_remote_voice() {
    cove_realtime::bus::forget_remote_voice();
}

pub(crate) fn note_voice_evictions(count: usize) {
    cove_realtime::bus::note_voice_evictions(count);
}

pub(crate) async fn post_every_peer(
    path: &str,
    body: &Value,
    timeout_ms: u64,
    tries: u32,
) -> PeerBatch {
    cove_realtime::bus::post_every_peer(path, body, timeout_ms, tries).await
}

/// Fire-and-forget voice eviction on peers.
pub(crate) fn evict_voice_peers(
    guild_id: &str,
    user_id: Option<&str>,
    channel_id: Option<&str>,
    channel_ids: Option<&[String]>,
) {
    if !bus_on() {
        return;
    }
    let mut body = serde_json::Map::new();
    body.insert("guildId".to_string(), json!(guild_id));
    if let Some(user_id) = user_id {
        body.insert("userId".to_string(), json!(user_id));
    }
    if let Some(channel_id) = channel_id {
        body.insert("channelId".to_string(), json!(channel_id));
    }
    if let Some(channel_ids) = channel_ids {
        body.insert("channelIds".to_string(), json!(channel_ids));
    }
    let payload = Value::Object(body);
    tokio::spawn(async move {
        let _ = post_every_peer("/internal/evict-voice", &payload, 2_500, 2).await;
    });
}

/// Fire-and-forget session revoke on peers.
pub(crate) fn revoke_session_peers(token: &str) {
    if !bus_on() {
        return;
    }
    let token = token.to_string();
    tokio::spawn(async move {
        let _ = post_every_peer(
            "/internal/revoke-session",
            &json!({ "token": token }),
            2_500,
            2,
        )
        .await;
    });
}

/// Fire-and-forget session revokes with at most four peer calls at once, like
/// Node's suspended-account cleanup for a long device list.
pub(crate) fn revoke_sessions_peers(tokens: Vec<String>) {
    if !bus_on() || tokens.is_empty() {
        return;
    }
    let queue = Arc::new(Mutex::new(VecDeque::from(tokens)));
    tokio::spawn(async move {
        for _ in 0..4 {
            let queue = queue.clone();
            tokio::spawn(async move {
                loop {
                    let next = queue
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                        .pop_front();
                    let Some(token) = next else {
                        break;
                    };
                    let _ = post_every_peer(
                        "/internal/revoke-session",
                        &json!({ "token": token }),
                        2_500,
                        2,
                    )
                    .await;
                }
            });
        }
    });
}

/// Fire-and-forget account revoke on peers.
pub(crate) fn revoke_user_peers(user_id: &str, keep_token: Option<&str>) {
    if !bus_on() {
        return;
    }
    let mut body = json!({ "userId": user_id });
    if let Some(keep_token) = keep_token {
        body["keepToken"] = json!(keep_token);
    }
    tokio::spawn(async move {
        let _ = post_every_peer("/internal/revoke-user", &body, 2_500, 2).await;
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_machine_id_is_stable() {
        assert_eq!(machine_id(), machine_id());
        assert!(!machine_id().is_empty());
    }
}
