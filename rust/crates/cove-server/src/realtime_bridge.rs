//! Local realtime delivery for HTTP route writes, matching Node `hub.mjs`
//! audience rules. Bot channel events become sequenced gateway dispatches for
//! bots (including bots connected to other machines through the bus).

use crate::access::{channel_access, VIEW_CHANNEL_BIT};
use crate::bus_bridge;
use crate::AppState;
use serde_json::{json, Value};
use sqlx::PgPool;

/// Sends one payload to every open socket of one account.
pub(crate) fn send_to_user(state: &AppState, user_id: &str, payload: &Value) {
    state.realtime_hub().send_to_user(user_id, payload);
}

/// Sends one payload to every open socket of each account.
pub(crate) fn send_to_users(state: &AppState, user_ids: &[String], payload: &Value) {
    state.realtime_hub().send_to_users(user_ids, payload);
}

/// Node `sendToPeers`: shared-server members, accepted friends and DM peers,
/// minus either direction of a block.
pub(crate) async fn send_to_peers(state: &AppState, user_id: &str, payload: &Value) {
    let Some(pool) = state.db.as_ref() else {
        return;
    };
    match cove_realtime::audience_of(pool, user_id).await {
        Ok(ids) => {
            state.realtime_hub().send_to_users(&ids, payload);
        }
        Err(error) => tracing::warn!(%error, "realtime peer broadcast lookup failed"),
    }
}

/// Captures the current server members before a delete removes the rows.
pub(crate) async fn guild_members(state: &AppState, guild_id: &str) -> Vec<String> {
    let Some(pool) = state.db.as_ref() else {
        return Vec::new();
    };
    match guild_member_ids(pool, guild_id).await {
        Ok(ids) => ids,
        Err(error) => {
            tracing::warn!(%error, "realtime guild member lookup failed");
            Vec::new()
        }
    }
}

/// Node `broadcastGuild`: every server member except the excluded account.
pub(crate) async fn broadcast_guild(
    state: &AppState,
    guild_id: &str,
    payload: Value,
    except_user_id: Option<&str>,
) {
    let Some(pool) = state.db.as_ref() else {
        return;
    };
    match guild_member_ids(pool, guild_id).await {
        Ok(ids) => {
            let ids: Vec<String> = ids
                .into_iter()
                .filter(|id| Some(id.as_str()) != except_user_id)
                .collect();
            state.realtime_hub().send_to_users(&ids, &payload);
        }
        Err(error) => tracing::warn!(%error, "realtime guild broadcast lookup failed"),
    }
}

/// Node `broadcastChannel`: server members who may view the channel, minus
/// the excluded account. A hidden channel never leaks an event.
pub(crate) async fn broadcast_channel(
    state: &AppState,
    channel_id: &str,
    guild_id: &str,
    payload: Value,
    except_user_id: Option<&str>,
) {
    let Some(pool) = state.db.as_ref() else {
        return;
    };
    match channel_recipients(pool, channel_id, guild_id, except_user_id).await {
        Ok(ids) => {
            let frame = cove_realtime::bot::gateway_frame_for(&payload);
            let mut bot_ids: Vec<String> = Vec::new();
            if frame.is_some() {
                match sqlx::query_scalar::<_, String>(
                    "SELECT id FROM users WHERE id = ANY($1::text[]) AND is_bot = TRUE",
                )
                .bind(&ids)
                .fetch_all(pool)
                .await
                {
                    Ok(found) => bot_ids = found,
                    Err(error) => tracing::warn!(%error, "bot recipient lookup failed"),
                }
            }
            if let Some(frame) = frame.as_ref().filter(|_| !bot_ids.is_empty()) {
                let event = frame.get("event").and_then(Value::as_str).unwrap_or("");
                let data = frame.get("data").cloned().unwrap_or_else(|| json!({}));
                let key = cove_realtime::bot::dedupe_key_for_frame(frame);
                match cove_realtime::bot::record_bot_dispatch(
                    pool,
                    &bot_ids,
                    event,
                    &data,
                    key.as_deref(),
                )
                .await
                {
                    Ok(entries) => {
                        for entry in entries {
                            state
                                .realtime_hub()
                                .send_to_user(&entry.bot_id, &entry.frame);
                        }
                    }
                    Err(error) => tracing::warn!(%error, "bot dispatch record failed"),
                }
            }
            let non_bots: Vec<String> = ids
                .into_iter()
                .filter(|id| !bot_ids.iter().any(|bot| bot == id))
                .collect();
            if !non_bots.is_empty() {
                state.realtime_hub().send_to_users(&non_bots, &payload);
            }
        }
        Err(error) => tracing::warn!(%error, "realtime channel broadcast lookup failed"),
    }
}

async fn guild_member_ids(pool: &PgPool, guild_id: &str) -> Result<Vec<String>, sqlx::Error> {
    sqlx::query_scalar("SELECT user_id FROM guild_members WHERE guild_id = $1")
        .bind(guild_id)
        .fetch_all(pool)
        .await
}

/* ------------------------------------------------------- voice cleanup */

/// Current viewers of one channel, read before a room or server is deleted.
pub(crate) async fn channel_audience(
    state: &AppState,
    channel_id: &str,
    guild_id: &str,
) -> Vec<String> {
    let Some(pool) = state.db.as_ref() else {
        return Vec::new();
    };
    match channel_recipients(pool, channel_id, guild_id, None).await {
        Ok(ids) => ids,
        Err(error) => {
            tracing::warn!(%error, "voice audience lookup failed");
            Vec::new()
        }
    }
}

/// Channel ids of every voice and stage room in one server.
pub(crate) async fn guild_voice_room_ids(
    pool: &PgPool,
    guild_id: &str,
) -> Result<Vec<String>, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT id FROM channels
          WHERE guild_id = $1 AND type IN ('voice', 'stage')
          ORDER BY id",
    )
    .bind(guild_id)
    .fetch_all(pool)
    .await
}

/// One voice room's occupants and viewers, captured before rows are removed.
#[derive(Debug, Clone)]
pub(crate) struct VoiceRoomCapture {
    pub room_id: String,
    pub audience: Vec<String>,
    pub occupants: Vec<String>,
}

fn add_remote_occupants(occupants: &mut Vec<String>, remote: &[Value], room_id: &str) {
    for entry in remote {
        if entry.get("channelId").and_then(Value::as_str) != Some(room_id) {
            continue;
        }
        let Some(user_id) = entry.get("userId").and_then(Value::as_str) else {
            continue;
        };
        if !occupants.iter().any(|id| id == user_id) {
            occupants.push(user_id.to_string());
        }
    }
}

/// Captures one room's viewers and seats (here and on other machines) before
/// a change, like Node `guildVoiceEntries`.
pub(crate) async fn capture_voice_channel(
    state: &AppState,
    room_id: &str,
    guild_id: &str,
) -> VoiceRoomCapture {
    bus_bridge::forget_remote_voice();
    let remote = bus_bridge::remote_voice_members().await;
    let audience = channel_audience(state, room_id, guild_id).await;
    let mut occupants = state.realtime_hub().voice().room_members(room_id);
    add_remote_occupants(&mut occupants, &remote, room_id);
    VoiceRoomCapture {
        room_id: room_id.to_string(),
        audience,
        occupants,
    }
}

/// Captures every voice and stage room in a server before it is deleted,
/// including seats held on other machines.
pub(crate) async fn capture_guild_voice(
    state: &AppState,
    pool: &PgPool,
    guild_id: &str,
) -> Vec<VoiceRoomCapture> {
    let rooms = match guild_voice_room_ids(pool, guild_id).await {
        Ok(rooms) => rooms,
        Err(error) => {
            tracing::warn!(%error, "voice room lookup failed");
            return Vec::new();
        }
    };
    bus_bridge::forget_remote_voice();
    let remote = bus_bridge::remote_voice_members().await;
    let mut captured = Vec::with_capacity(rooms.len());
    for room_id in rooms {
        let audience = channel_audience(state, &room_id, guild_id).await;
        let mut occupants = state.realtime_hub().voice().room_members(&room_id);
        add_remote_occupants(&mut occupants, &remote, &room_id);
        captured.push(VoiceRoomCapture {
            room_id,
            audience,
            occupants,
        });
    }
    captured
}

fn announce_voice_leave(state: &AppState, capture: &VoiceRoomCapture, user_id: &str) {
    let payload = json!({
        "type": "voice:leave",
        "channelId": capture.room_id,
        "userId": user_id,
    });
    let viewers: Vec<String> = capture
        .audience
        .iter()
        .filter(|id| id.as_str() != user_id)
        .cloned()
        .collect();
    if !viewers.is_empty() {
        state.realtime_hub().send_to_users(&viewers, &payload);
    }
    state.realtime_hub().send_to_user(user_id, &payload);
}

/// Empties one captured room and tells its occupants and viewers.
pub(crate) fn clear_voice_channel(state: &AppState, capture: &VoiceRoomCapture) {
    let removed = state.realtime_hub().voice().clear_room(&capture.room_id);
    let removed_count = removed.len();
    let mut people = capture.occupants.clone();
    for user_id in removed {
        if !people.iter().any(|id| id == &user_id) {
            people.push(user_id);
        }
    }
    for user_id in people {
        announce_voice_leave(state, capture, &user_id);
    }
    crate::sfu::spawn_delete_sfu_room(capture.room_id.clone());
    bus_bridge::note_voice_evictions(removed_count);
}

/// Everyone in one room on this machine and the other machines, with no
/// duplicate account per room, like Node `roomMembersAll`.
pub(crate) async fn room_members_all(state: &AppState, room_id: &str) -> Vec<String> {
    let mut ids = state.realtime_hub().voice().room_members(room_id);
    for entry in bus_bridge::remote_voice_members().await {
        if entry.get("channelId").and_then(Value::as_str) != Some(room_id) {
            continue;
        }
        let Some(user_id) = entry.get("userId").and_then(Value::as_str) else {
            continue;
        };
        if !ids.iter().any(|id| id == user_id) {
            ids.push(user_id.to_string());
        }
    }
    ids
}

/// Clears named seats in a DM room here and on every peer, even when the DM
/// row is already gone, like Node `clearDmVoice`.
pub(crate) async fn clear_dm_voice(state: &AppState, dm_id: &str, user_ids: &[String]) {
    let room_id = format!("dm:{dm_id}");
    let mut ids: Vec<String> = Vec::new();
    for user_id in user_ids {
        if !ids.iter().any(|id| id == user_id) {
            ids.push(user_id.clone());
        }
    }
    for user_id in &ids {
        if state.realtime_hub().voice().leave(&room_id, user_id) {
            crate::sfu::spawn_remove_sfu_participant(room_id.clone(), user_id.clone());
        }
    }
    let _ = bus_bridge::post_every_peer(
        "/internal/evict-dm-voice",
        &json!({ "roomId": room_id, "userIds": ids }),
        2_500,
        2,
    )
    .await;
    bus_bridge::forget_remote_voice();
}

/// Takes a removed person out of any DM/group call the conversation still
/// holds and tells the remaining people what changed, like Node
/// `removeFromDmCall`.
pub(crate) async fn remove_from_dm_call(
    state: &AppState,
    dm_id: &str,
    target_id: &str,
    remaining: &[String],
    gone: bool,
) {
    let room_id = format!("dm:{dm_id}");
    bus_bridge::forget_remote_voice();
    let before = room_members_all(state, &room_id).await;
    let mut removed: Vec<String> = Vec::new();
    if gone {
        for id in std::iter::once(target_id).chain(remaining.iter().map(String::as_str)) {
            if !removed.iter().any(|entry| entry == id) {
                removed.push(id.to_string());
            }
        }
    } else {
        removed.push(target_id.to_string());
    }
    clear_dm_voice(state, dm_id, &removed).await;
    if !before.iter().any(|id| removed.contains(id)) {
        return;
    }
    let mut audience: Vec<String> = vec![target_id.to_string()];
    for id in remaining {
        if !audience.iter().any(|entry| entry == id) {
            audience.push(id.clone());
        }
    }
    for user_id in &removed {
        if !before.iter().any(|id| id == user_id) {
            continue;
        }
        let payload = json!({
            "type": "voice:leave",
            "channelId": room_id,
            "userId": user_id,
        });
        for id in &audience {
            send_to_user(state, id, &payload);
        }
    }
    let count = if gone {
        0
    } else {
        room_members_all(state, &room_id)
            .await
            .iter()
            .filter(|id| !removed.contains(id))
            .count()
    };
    if count == 0 {
        let payload = json!({ "type": "dm:call-end", "dmId": dm_id });
        for id in &audience {
            send_to_user(state, id, &payload);
        }
    } else {
        for id in remaining {
            send_to_user(
                state,
                id,
                &json!({
                    "type": "dm:call-active",
                    "dmId": dm_id,
                    "channelId": room_id,
                    "active": true,
                    "count": count,
                }),
            );
        }
    }
}

/// Empties every captured room after a server is deleted.
pub(crate) fn clear_captured_guild(state: &AppState, captures: &[VoiceRoomCapture]) {
    for capture in captures {
        clear_voice_channel(state, capture);
    }
}

/// Removes one person's seats from captured rooms only. Other servers' calls
/// and direct calls stay open. Returns the number of seats removed.
pub(crate) fn leave_user_captured(
    state: &AppState,
    captures: &[VoiceRoomCapture],
    user_id: &str,
) -> usize {
    let mut left = 0;
    for capture in captures {
        let seated = capture.occupants.iter().any(|id| id == user_id)
            || state
                .realtime_hub()
                .voice()
                .room_members(&capture.room_id)
                .iter()
                .any(|id| id == user_id);
        if !seated {
            continue;
        }
        if state
            .realtime_hub()
            .voice()
            .leave(&capture.room_id, user_id)
        {
            crate::sfu::spawn_remove_sfu_participant(capture.room_id.clone(), user_id.to_string());
            left += 1;
        }
        // A seat held on another machine is cleared by the peer eviction
        // call, but its client still needs the leave event from the action's
        // origin, like Node's captured entries.
        announce_voice_leave(state, capture, user_id);
    }
    bus_bridge::note_voice_evictions(left);
    left
}

/// Rechecks live seats after a permission or membership change. Seats whose
/// member can no longer view the channel are removed on this machine and on
/// every peer. `channel_id` limits the check to one room and `user_id` to one
/// person; both are optional.
pub(crate) async fn evict_denied_voice(
    state: &AppState,
    pool: &PgPool,
    guild_id: &str,
    channel_id: Option<&str>,
    user_id: Option<&str>,
) -> usize {
    let rooms: Vec<String> = match channel_id {
        Some(id) => vec![id.to_string()],
        None => match guild_voice_room_ids(pool, guild_id).await {
            Ok(rooms) => rooms,
            Err(error) => {
                tracing::warn!(%error, "voice room lookup failed");
                return 0;
            }
        },
    };
    bus_bridge::forget_remote_voice();
    let remote = bus_bridge::remote_voice_members().await;
    let mut evicted = 0;
    let mut denied_seats: Vec<Value> = Vec::new();
    for room_id in rooms {
        let mut candidates: Vec<String> = state
            .realtime_hub()
            .voice()
            .room_members(&room_id)
            .into_iter()
            .filter(|id| user_id.is_none_or(|wanted| wanted == id))
            .collect();
        for entry in &remote {
            if entry.get("channelId").and_then(Value::as_str) != Some(room_id.as_str()) {
                continue;
            }
            let Some(remote_user) = entry.get("userId").and_then(Value::as_str) else {
                continue;
            };
            if let Some(wanted) = user_id {
                if wanted != remote_user {
                    continue;
                }
            }
            if !candidates.iter().any(|id| id == remote_user) {
                candidates.push(remote_user.to_string());
            }
        }
        if candidates.is_empty() {
            continue;
        }
        let mut denied = Vec::new();
        for candidate in candidates {
            let allowed = match channel_access(pool, &room_id, guild_id, &candidate).await {
                Ok(Some(access)) => access.bits & VIEW_CHANNEL_BIT != 0,
                Ok(None) => false,
                Err(error) => {
                    tracing::warn!(%error, "voice access recheck failed");
                    true
                }
            };
            if !allowed {
                denied.push(candidate);
            }
        }
        if denied.is_empty() {
            continue;
        }
        let capture = VoiceRoomCapture {
            room_id: room_id.clone(),
            audience: channel_audience(state, &room_id, guild_id).await,
            occupants: Vec::new(),
        };
        for candidate in denied {
            if state.realtime_hub().voice().leave(&room_id, &candidate) {
                crate::sfu::spawn_remove_sfu_participant(room_id.clone(), candidate.clone());
                evicted += 1;
            }
            // Only current viewers may hear a hidden room event. The person
            // losing access gets their own event even though they cannot view
            // it any more.
            announce_voice_leave(state, &capture, &candidate);
            denied_seats.push(json!({ "roomId": room_id, "userId": candidate }));
        }
    }
    if !denied_seats.is_empty() {
        let _ = bus_bridge::post_every_peer(
            "/internal/evict-voice-seats",
            &json!({ "seats": denied_seats }),
            1_500,
            1,
        )
        .await;
        bus_bridge::forget_remote_voice();
    }
    bus_bridge::note_voice_evictions(evicted);
    evicted
}

/// Removes one person's seats from every voice and stage room in one server,
/// even when they can still view the channel (for example after a timeout),
/// and clears that person's seats on the other machines too.
pub(crate) async fn evict_user_from_guild_voice(
    state: &AppState,
    pool: &PgPool,
    guild_id: &str,
    user_id: &str,
) -> usize {
    let captured = capture_guild_voice(state, pool, guild_id).await;
    let left = leave_user_captured(state, &captured, user_id);
    bus_bridge::evict_voice_peers(guild_id, Some(user_id), None, None);
    left
}

async fn channel_recipients(
    pool: &PgPool,
    channel_id: &str,
    guild_id: &str,
    except_user_id: Option<&str>,
) -> Result<Vec<String>, sqlx::Error> {
    let members = guild_member_ids(pool, guild_id).await?;
    let mut allowed = Vec::new();
    for member in members {
        if Some(member.as_str()) == except_user_id {
            continue;
        }
        if cove_realtime::can_view_channel(pool, channel_id, guild_id, &member).await? {
            allowed.push(member);
        }
    }
    Ok(allowed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn broadcast_helpers_need_only_a_shared_hub_without_db() {
        let state = AppState::new("test", None, None);
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        state.realtime_hub().register("u1", tx);
        send_to_user(&state, "u1", &serde_json::json!({ "type": "ping" }));
        assert_eq!(
            rx.try_recv().expect("payload"),
            serde_json::json!({ "type": "ping" })
        );
        let other = AppState::new("test", None, None);
        assert_eq!(other.realtime_hub().online_user_count(), 0);
    }

    #[tokio::test]
    async fn channel_broadcast_reaches_viewers_except_sender() {
        let Ok(url) = std::env::var("DATABASE_URL") else {
            eprintln!("DATABASE_URL is not set; skipping realtime_bridge database test");
            return;
        };
        let pool = sqlx::postgres::PgPoolOptions::new()
            .max_connections(2)
            .connect(&url)
            .await
            .expect("connect to the test database");
        cove_db::migrate(&pool)
            .await
            .expect("migrate test database");
        let suffix = uuid::Uuid::new_v4().simple().to_string();
        let short = &suffix[..12];
        let owner_id = uuid::Uuid::new_v4().to_string();
        let member_id = uuid::Uuid::new_v4().to_string();
        let guild_id = uuid::Uuid::new_v4().to_string();
        let channel_id = uuid::Uuid::new_v4().to_string();
        let now = crate::now_ms() as i64;
        for (id, label) in [(&owner_id, "o"), (&member_id, "m")] {
            sqlx::query(
                "INSERT INTO users
                   (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
                 VALUES ($1, $2, 'Bridge User', 'x', '#334455', '1234', 'online', $3)",
            )
            .bind(id)
            .bind(format!("br{label}{short}"))
            .bind(now)
            .execute(&pool)
            .await
            .expect("insert user");
        }
        sqlx::query(
            "INSERT INTO guilds (id, name, icon_color, owner_id, created_at)
             VALUES ($1, 'Bridge Guild', '#445566', $2, $3)",
        )
        .bind(&guild_id)
        .bind(&owner_id)
        .bind(now)
        .execute(&pool)
        .await
        .expect("insert guild");
        for (id, role) in [(&owner_id, "owner"), (&member_id, "member")] {
            sqlx::query(
                "INSERT INTO guild_members (guild_id, user_id, role, joined_at)
                 VALUES ($1, $2, $3, $4)",
            )
            .bind(&guild_id)
            .bind(id)
            .bind(role)
            .bind(now)
            .execute(&pool)
            .await
            .expect("insert member");
        }
        sqlx::query(
            "INSERT INTO channels (id, guild_id, name, type, topic, position, created_at)
             VALUES ($1, $2, 'general', 'text', '', 0, $3)",
        )
        .bind(&channel_id)
        .bind(&guild_id)
        .bind(now)
        .execute(&pool)
        .await
        .expect("insert channel");

        let state = AppState::new("test", Some(pool), None);
        let (owner_tx, mut owner_rx) = tokio::sync::mpsc::unbounded_channel();
        let (member_tx, mut member_rx) = tokio::sync::mpsc::unbounded_channel();
        state.realtime_hub().register(&owner_id, owner_tx);
        state.realtime_hub().register(&member_id, member_tx);
        let payload = serde_json::json!({
            "type": "message:create",
            "message": { "id": "m1", "channelId": channel_id },
        });
        broadcast_channel(
            &state,
            &channel_id,
            &guild_id,
            payload.clone(),
            Some(&owner_id),
        )
        .await;
        assert!(owner_rx.try_recv().is_err(), "sender is excluded");
        assert_eq!(
            member_rx.try_recv().expect("member payload"),
            payload,
            "viewing member receives the channel event"
        );
    }

    async fn cleanup_state() -> Option<(PgPool, AppState)> {
        let Ok(url) = std::env::var("DATABASE_URL") else {
            eprintln!("DATABASE_URL is not set; skipping voice cleanup database test");
            return None;
        };
        let pool = sqlx::postgres::PgPoolOptions::new()
            .max_connections(4)
            .connect(&url)
            .await
            .expect("connect to the test database");
        cove_db::migrate(&pool)
            .await
            .expect("migrate test database");
        let state = AppState::new("test", Some(pool.clone()), None);
        Some((pool, state))
    }

    async fn add_user(pool: &PgPool, label: &str, now: i64) -> String {
        let id = uuid::Uuid::new_v4().to_string();
        let short = &id[..12];
        sqlx::query(
            "INSERT INTO users
               (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
             VALUES ($1, $2, 'Voice Cleanup', 'x', '#334455', '1234', 'online', $3)",
        )
        .bind(&id)
        .bind(format!("vc{label}{short}"))
        .bind(now)
        .execute(pool)
        .await
        .expect("insert user");
        id
    }

    async fn add_guild(pool: &PgPool, owner_id: &str, now: i64) -> String {
        let id = uuid::Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO guilds (id, name, icon_color, owner_id, created_at)
             VALUES ($1, 'Voice Cleanup Guild', '#445566', $2, $3)",
        )
        .bind(&id)
        .bind(owner_id)
        .bind(now)
        .execute(pool)
        .await
        .expect("insert guild");
        id
    }

    async fn add_member(pool: &PgPool, guild_id: &str, user_id: &str, role: &str, now: i64) {
        sqlx::query(
            "INSERT INTO guild_members (guild_id, user_id, role, joined_at)
             VALUES ($1, $2, $3, $4)",
        )
        .bind(guild_id)
        .bind(user_id)
        .bind(role)
        .bind(now)
        .execute(pool)
        .await
        .expect("insert guild member");
    }

    async fn add_channel(pool: &PgPool, guild_id: &str, kind: &str, now: i64) -> String {
        let id = uuid::Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO channels (id, guild_id, name, type, topic, position, created_at)
             VALUES ($1, $2, 'room', $3, '', 0, $4)",
        )
        .bind(&id)
        .bind(guild_id)
        .bind(kind)
        .bind(now)
        .execute(pool)
        .await
        .expect("insert channel");
        id
    }

    fn watch(state: &AppState, user_id: &str) -> tokio::sync::mpsc::UnboundedReceiver<Value> {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        state.realtime_hub().register(user_id, tx);
        rx
    }

    fn take_all(rx: &mut tokio::sync::mpsc::UnboundedReceiver<Value>) -> Vec<Value> {
        let mut out = Vec::new();
        while let Ok(value) = rx.try_recv() {
            out.push(value);
        }
        out
    }

    fn seat() -> cove_realtime::Seat {
        cove_realtime::Seat::voice(false, false, 1)
    }

    fn voice_leaves(events: &[Value], channel_id: &str) -> Vec<String> {
        events
            .iter()
            .filter(|event| {
                event["type"] == "voice:leave" && event["channelId"].as_str() == Some(channel_id)
            })
            .filter_map(|event| event["userId"].as_str().map(str::to_string))
            .collect()
    }

    #[tokio::test]
    async fn deleting_a_voice_channel_clears_seats_and_respects_hidden_audience() {
        let Some((pool, state)) = cleanup_state().await else {
            return;
        };
        let now = crate::now_ms() as i64;
        let owner = add_user(&pool, "o", now).await;
        let member = add_user(&pool, "m", now).await;
        let lurker = add_user(&pool, "l", now).await;
        let guild = add_guild(&pool, &owner, now).await;
        add_member(&pool, &guild, &owner, "owner", now).await;
        add_member(&pool, &guild, &member, "member", now).await;
        add_member(&pool, &guild, &lurker, "member", now).await;
        let room = add_channel(&pool, &guild, "voice", now).await;
        state.realtime_hub().voice().join(&room, &owner, seat());
        state.realtime_hub().voice().join(&room, &member, seat());
        let mut owner_rx = watch(&state, &owner);
        let mut member_rx = watch(&state, &member);
        let mut lurker_rx = watch(&state, &lurker);
        // Member cannot view the room; lurker cannot view it either.
        sqlx::query(
            "INSERT INTO channel_overrides (channel_id, role_id, allow, deny)
             VALUES ($1, 'member', 0, 128)",
        )
        .bind(&room)
        .execute(&pool)
        .await
        .expect("insert override");
        let capture = capture_voice_channel(&state, &room, &guild).await;
        assert_eq!(capture.audience, vec![owner.clone()]);
        assert_eq!(capture.occupants.len(), 2);
        sqlx::query("DELETE FROM channels WHERE id = $1")
            .bind(&room)
            .execute(&pool)
            .await
            .expect("delete channel");
        clear_voice_channel(&state, &capture);
        assert!(state.realtime_hub().voice().seats(&room).is_empty());
        let owner_events = take_all(&mut owner_rx);
        let member_events = take_all(&mut member_rx);
        let owner_leaves = voice_leaves(&owner_events, &room);
        assert_eq!(owner_leaves.len(), 2);
        assert!(owner_leaves.contains(&owner));
        assert!(owner_leaves.contains(&member));
        assert_eq!(voice_leaves(&member_events, &room), vec![member.clone()]);
        assert!(
            take_all(&mut lurker_rx).is_empty(),
            "hidden room events must not reach a non-viewer"
        );
    }

    #[tokio::test]
    async fn permission_deny_evicts_only_the_denied_seat() {
        let Some((pool, state)) = cleanup_state().await else {
            return;
        };
        let now = crate::now_ms() as i64;
        let owner = add_user(&pool, "o", now).await;
        let member = add_user(&pool, "m", now).await;
        let guild = add_guild(&pool, &owner, now).await;
        add_member(&pool, &guild, &owner, "owner", now).await;
        add_member(&pool, &guild, &member, "member", now).await;
        let room = add_channel(&pool, &guild, "voice", now).await;
        state.realtime_hub().voice().join(&room, &owner, seat());
        state.realtime_hub().voice().join(&room, &member, seat());
        let mut owner_rx = watch(&state, &owner);
        let mut member_rx = watch(&state, &member);
        sqlx::query(
            "INSERT INTO channel_overrides (channel_id, role_id, allow, deny)
             VALUES ($1, 'member', 0, 128)",
        )
        .bind(&room)
        .execute(&pool)
        .await
        .expect("insert override");
        let evicted = evict_denied_voice(&state, &pool, &guild, Some(&room), None).await;
        assert_eq!(evicted, 1);
        assert_eq!(
            state.realtime_hub().voice().room_members(&room),
            vec![owner.clone()]
        );
        assert_eq!(
            voice_leaves(&take_all(&mut member_rx), &room),
            vec![member.clone()]
        );
        assert_eq!(
            voice_leaves(&take_all(&mut owner_rx), &room),
            vec![member.clone()]
        );
    }

    #[tokio::test]
    async fn kick_leave_and_timeout_clear_only_that_guilds_seats() {
        let Some((pool, state)) = cleanup_state().await else {
            return;
        };
        let now = crate::now_ms() as i64;
        let owner = add_user(&pool, "o", now).await;
        let member = add_user(&pool, "m", now).await;
        let guild = add_guild(&pool, &owner, now).await;
        add_member(&pool, &guild, &owner, "owner", now).await;
        add_member(&pool, &guild, &member, "member", now).await;
        let room = add_channel(&pool, &guild, "voice", now).await;
        let other_guild = add_guild(&pool, &member, now).await;
        add_member(&pool, &other_guild, &member, "owner", now).await;
        let other_room = add_channel(&pool, &other_guild, "voice", now).await;
        let dm_room = format!("dm:{}", uuid::Uuid::new_v4());
        for target in [&room, &other_room, &dm_room] {
            state.realtime_hub().voice().join(target, &member, seat());
        }
        let mut member_rx = watch(&state, &member);
        let mut owner_rx = watch(&state, &owner);
        let captures = capture_guild_voice(&state, &pool, &guild).await;
        assert_eq!(captures.len(), 1);
        let left = leave_user_captured(&state, &captures, &member);
        assert_eq!(left, 1);
        assert!(state.realtime_hub().voice().room_members(&room).is_empty());
        assert!(state
            .realtime_hub()
            .voice()
            .room_members(&other_room)
            .contains(&member));
        assert!(state
            .realtime_hub()
            .voice()
            .room_members(&dm_room)
            .contains(&member));
        assert_eq!(
            voice_leaves(&take_all(&mut member_rx), &room),
            vec![member.clone()]
        );
        assert_eq!(
            voice_leaves(&take_all(&mut owner_rx), &room),
            vec![member.clone()]
        );
        // The timeout path removes the user even though they can still view.
        state.realtime_hub().voice().join(&room, &member, seat());
        let removed = evict_user_from_guild_voice(&state, &pool, &guild, &member).await;
        assert_eq!(removed, 1);
        assert!(state.realtime_hub().voice().room_members(&room).is_empty());
        assert!(state
            .realtime_hub()
            .voice()
            .room_members(&other_room)
            .contains(&member));
        assert!(state
            .realtime_hub()
            .voice()
            .room_members(&dm_room)
            .contains(&member));
    }

    #[tokio::test]
    async fn deleting_a_guild_clears_every_voice_room_but_not_other_guilds() {
        let Some((pool, state)) = cleanup_state().await else {
            return;
        };
        let now = crate::now_ms() as i64;
        let owner = add_user(&pool, "o", now).await;
        let member = add_user(&pool, "m", now).await;
        let guild = add_guild(&pool, &owner, now).await;
        add_member(&pool, &guild, &owner, "owner", now).await;
        add_member(&pool, &guild, &member, "member", now).await;
        let voice = add_channel(&pool, &guild, "voice", now).await;
        let stage = add_channel(&pool, &guild, "stage", now).await;
        let other_guild = add_guild(&pool, &member, now).await;
        add_member(&pool, &other_guild, &member, "owner", now).await;
        let kept = add_channel(&pool, &other_guild, "voice", now).await;
        state.realtime_hub().voice().join(&voice, &owner, seat());
        state.realtime_hub().voice().join(&stage, &member, seat());
        state.realtime_hub().voice().join(&kept, &member, seat());
        let mut owner_rx = watch(&state, &owner);
        let mut member_rx = watch(&state, &member);
        let captures = capture_guild_voice(&state, &pool, &guild).await;
        assert_eq!(captures.len(), 2);
        sqlx::query("DELETE FROM guilds WHERE id = $1")
            .bind(&guild)
            .execute(&pool)
            .await
            .expect("delete guild");
        clear_captured_guild(&state, &captures);
        assert!(state.realtime_hub().voice().seats(&voice).is_empty());
        assert!(state.realtime_hub().voice().seats(&stage).is_empty());
        assert_eq!(
            state.realtime_hub().voice().room_members(&kept),
            vec![member.clone()]
        );
        let owner_events = take_all(&mut owner_rx);
        assert_eq!(voice_leaves(&owner_events, &voice), vec![owner.clone()]);
        assert_eq!(voice_leaves(&owner_events, &stage), vec![member.clone()]);
        let member_events = take_all(&mut member_rx);
        assert_eq!(voice_leaves(&member_events, &voice), vec![owner]);
        assert_eq!(voice_leaves(&member_events, &stage), vec![member]);
        assert!(voice_leaves(&member_events, &kept).is_empty());
    }

    #[tokio::test]
    async fn channel_broadcast_records_bot_dispatch_with_sequence_and_dedupe() {
        let Some((pool, state)) = cleanup_state().await else {
            return;
        };
        let now = crate::now_ms() as i64;
        let owner = add_user(&pool, "o", now).await;
        let bot_user = add_user(&pool, "b", now).await;
        sqlx::query("UPDATE users SET is_bot = TRUE WHERE id = $1")
            .bind(&bot_user)
            .execute(&pool)
            .await
            .expect("mark bot user");
        sqlx::query(
            "INSERT INTO bots (user_id, owner_id, token_hash, created_at, scopes, intents)
             VALUES ($1, $2, 'unused-hash', $3, 'read,write', 3)",
        )
        .bind(&bot_user)
        .bind(&owner)
        .bind(now)
        .execute(&pool)
        .await
        .expect("insert bot row");
        let guild = add_guild(&pool, &owner, now).await;
        add_member(&pool, &guild, &owner, "owner", now).await;
        add_member(&pool, &guild, &bot_user, "member", now).await;
        let channel = add_channel(&pool, &guild, "text", now).await;
        cove_realtime::bot::create_bot_session(&pool, &bot_user, crate::now_ms())
            .await
            .expect("create bot session");

        let mut owner_rx = watch(&state, &owner);
        let (bot_tx, mut bot_rx) = tokio::sync::mpsc::unbounded_channel();
        state
            .realtime_hub()
            .register_with(&bot_user, bot_tx, None, true);
        let payload = serde_json::json!({
            "type": "message:create",
            "message": {
                "id": "m-bot-1",
                "channelId": channel,
                "content": "hello bot",
                "createdAt": now,
            },
            "author": { "id": owner, "username": "owner" },
        });
        broadcast_channel(&state, &channel, &guild, payload.clone(), None).await;
        assert_eq!(
            owner_rx.try_recv().expect("human payload"),
            payload,
            "people receive the browser event"
        );
        let dispatch = bot_rx.try_recv().expect("bot dispatch");
        assert_eq!(dispatch["type"], "dispatch");
        assert_eq!(dispatch["event"], "MESSAGE_CREATE");
        assert_eq!(dispatch["data"]["id"], "m-bot-1");
        let first_seq = dispatch["seq"].as_i64().expect("sequence number");

        // The same message id is not recorded or sent twice.
        broadcast_channel(&state, &channel, &guild, payload.clone(), None).await;
        assert!(owner_rx.try_recv().is_ok());
        assert!(bot_rx.try_recv().is_err(), "dedupe skips the bot event");
        let stored: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM bot_gateway_events
              WHERE bot_id = $1 AND dedupe_key = 'MESSAGE_CREATE:m-bot-1'",
        )
        .bind(&bot_user)
        .fetch_one(&pool)
        .await
        .expect("count bot events");
        assert_eq!(stored, 1);

        // Updates carry their own state and are never deduplicated.
        let update = serde_json::json!({
            "type": "message:update",
            "message": {
                "id": "m-bot-1",
                "channelId": channel,
                "content": "edited",
                "editedAt": now + 1,
            },
        });
        for _ in 0..2 {
            broadcast_channel(&state, &channel, &guild, update.clone(), None).await;
            assert!(owner_rx.try_recv().is_ok());
            let frame = bot_rx.try_recv().expect("update dispatch");
            assert_eq!(frame["event"], "MESSAGE_UPDATE");
            assert_eq!(frame["data"]["content"], "edited");
            assert!(frame["seq"].as_i64().expect("seq") > first_seq);
        }

        // Deletes key on the message id mapped from `messageId`.
        let delete = serde_json::json!({
            "type": "message:delete",
            "messageId": "m-bot-1",
            "channelId": channel,
        });
        broadcast_channel(&state, &channel, &guild, delete, None).await;
        assert!(owner_rx.try_recv().is_ok());
        let frame = bot_rx.try_recv().expect("delete dispatch");
        assert_eq!(frame["event"], "MESSAGE_DELETE");
        assert_eq!(frame["data"]["id"], "m-bot-1");
    }
}
