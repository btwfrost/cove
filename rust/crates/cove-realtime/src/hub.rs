//! Socket registry, presence and voice snapshots, ported from Node `hub.mjs`
//! and `rooms.mjs`. Every send also forwards to peers through [`crate::bus`],
//! and local-only delivery is used for events that arrived from a peer.

use crate::bus::{self, Bus};
use crate::voice::VoiceStore;
use serde_json::{json, Value};
use sqlx::PgPool;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::Mutex;
use tokio::sync::{mpsc::Sender, watch};

struct SocketEntry {
    sender: Sender<Value>,
    closer: Option<watch::Sender<Option<(u16, String)>>>,
    token: Option<String>,
    is_bot: bool,
}

#[derive(Default)]
struct HubInner {
    sockets: HashMap<String, HashMap<u64, SocketEntry>>,
    presence: HashMap<String, String>,
    next_id: u64,
}

/// Control value understood by the socket task before it reaches the wire.
pub(crate) const CLOSE_CONTROL: &str = "__cove_close__";

pub(crate) fn close_control(code: u16, reason: &str) -> Value {
    json!({ CLOSE_CONTROL: { "code": code, "reason": reason } })
}

/// Tracks open sockets per account, their presence and local delivery.
pub struct Hub {
    inner: Mutex<HubInner>,
    voice: VoiceStore,
    bus: std::sync::Arc<Bus>,
}

impl Default for Hub {
    fn default() -> Self {
        Self::new()
    }
}

impl Hub {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(HubInner::default()),
            voice: VoiceStore::new(),
            bus: bus::global().clone(),
        }
    }

    /// Builds a hub on a specific bus, for tests with fake peers.
    pub fn with_bus(bus: std::sync::Arc<Bus>) -> Self {
        Self {
            inner: Mutex::new(HubInner::default()),
            voice: VoiceStore::new(),
            bus,
        }
    }

    pub fn bus(&self) -> &std::sync::Arc<Bus> {
        &self.bus
    }

    /// Local voice and call seats, shared with HTTP routes such as SFU tokens.
    pub fn voice(&self) -> &VoiceStore {
        &self.voice
    }

    /// Voice seats in one room, in Node `roomSnapshot` field order.
    pub fn voice_seats(&self, room_id: &str) -> Vec<Value> {
        self.voice.seats(room_id)
    }

    /// Local voice and call seats across all rooms, without `joinedAt`.
    pub fn voice_snapshot(&self) -> Vec<Value> {
        self.voice.snapshot(false)
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HubInner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Adds one socket. The bool is true when it is the account's first one.
    pub fn register(&self, user_id: &str, sender: Sender<Value>) -> (u64, bool) {
        self.register_with(user_id, sender, None, false)
    }

    /// Adds one socket and remembers which session token opened it.
    pub fn register_with_token(
        &self,
        user_id: &str,
        sender: Sender<Value>,
        token: Option<String>,
    ) -> (u64, bool) {
        self.register_with(user_id, sender, token, false)
    }

    /// Adds one socket with the session token and bot flag used by the hub
    /// delivery path (bot sockets speak the gateway protocol).
    pub fn register_with(
        &self,
        user_id: &str,
        sender: Sender<Value>,
        token: Option<String>,
        is_bot: bool,
    ) -> (u64, bool) {
        self.register_entry(user_id, sender, None, token, is_bot)
    }

    /// Registers a socket with a separate close signal that cannot be lost
    /// when its bounded message queue is full.
    pub fn register_with_close(
        &self,
        user_id: &str,
        sender: Sender<Value>,
        token: Option<String>,
        is_bot: bool,
        closer: watch::Sender<Option<(u16, String)>>,
    ) -> (u64, bool) {
        self.register_entry(user_id, sender, Some(closer), token, is_bot)
    }

    fn register_entry(
        &self,
        user_id: &str,
        sender: Sender<Value>,
        closer: Option<watch::Sender<Option<(u16, String)>>>,
        token: Option<String>,
        is_bot: bool,
    ) -> (u64, bool) {
        let mut inner = self.lock();
        inner.next_id += 1;
        let id = inner.next_id;
        let set = inner.sockets.entry(user_id.to_string()).or_default();
        let first = set.is_empty();
        set.insert(
            id,
            SocketEntry {
                sender,
                closer,
                token,
                is_bot,
            },
        );
        (id, first)
    }

    fn signal_close(entry: &SocketEntry, control: &Value, reason: &str) -> bool {
        if let Some(closer) = &entry.closer {
            if !closer.is_closed() {
                closer.send_replace(Some((4401, reason.to_string())));
                return true;
            }
            return false;
        }
        entry.sender.try_send(control.clone()).is_ok()
    }

    /// Node `closeUserSockets`: asks every socket of one account to close with
    /// code 4401 and the given reason. Returns how many sockets were signalled.
    pub fn close_user(&self, user_id: &str, reason: &str) -> usize {
        self.close_user_keep(user_id, reason, None)
    }

    /// Like `close_user`, but leaves sockets opened by `keep_token` open (the
    /// browser or device that changed the password keeps its session).
    pub fn close_user_keep(&self, user_id: &str, reason: &str, keep_token: Option<&str>) -> usize {
        let inner = self.lock();
        let Some(set) = inner.sockets.get(user_id) else {
            return 0;
        };
        let keep = keep_token.filter(|token| !token.is_empty());
        let control = close_control(4401, reason);
        let mut closed = 0;
        for entry in set.values() {
            if keep.is_some() && entry.token.as_deref() == keep {
                continue;
            }
            if Self::signal_close(entry, &control, reason) {
                closed += 1;
            }
        }
        closed
    }

    /// Node `closeSessionSockets`: closes only sockets opened by one session.
    pub fn close_session(&self, token: &str, reason: &str) -> usize {
        if token.is_empty() {
            return 0;
        }
        let inner = self.lock();
        let control = close_control(4401, reason);
        let mut closed = 0;
        for set in inner.sockets.values() {
            for entry in set.values() {
                if entry.token.as_deref() == Some(token)
                    && Self::signal_close(entry, &control, reason)
                {
                    closed += 1;
                }
            }
        }
        closed
    }

    /// Removes one socket. The bool is true when it was the account's last one.
    pub fn unregister(&self, user_id: &str, connection_id: u64) -> bool {
        let mut inner = self.lock();
        let Some(set) = inner.sockets.get_mut(user_id) else {
            return true;
        };
        set.remove(&connection_id);
        if set.is_empty() {
            inner.sockets.remove(user_id);
            inner.presence.remove(user_id);
            true
        } else {
            false
        }
    }

    pub fn has_sockets(&self, user_id: &str) -> bool {
        self.lock().sockets.contains_key(user_id)
    }

    pub fn online_user_count(&self) -> usize {
        self.lock().sockets.len()
    }

    /// Everyone with a socket on this machine, for `/internal/online`.
    pub fn local_online_ids(&self) -> Vec<String> {
        self.lock().sockets.keys().cloned().collect()
    }

    /// Sets the custom presence while a socket is open.
    pub fn set_presence(&self, user_id: &str, status: &str) {
        self.lock()
            .presence
            .insert(user_id.to_string(), status.to_string());
    }

    /// Node `getPresence`: saved custom status, else online when connected.
    pub fn get_presence(&self, user_id: &str) -> String {
        let inner = self.lock();
        if let Some(status) = inner.presence.get(user_id) {
            return status.clone();
        }
        if inner.sockets.contains_key(user_id) {
            "online".to_string()
        } else {
            "offline".to_string()
        }
    }

    /// Node `presenceSnapshot`: local online users from the given id list.
    pub fn presence_snapshot(&self, user_ids: &[String], at: u64) -> Vec<Value> {
        let inner = self.lock();
        user_ids
            .iter()
            .filter(|id| inner.sockets.contains_key(*id))
            .map(|id| {
                let status = inner
                    .presence
                    .get(id)
                    .cloned()
                    .unwrap_or_else(|| "online".to_string());
                json!({ "userId": id, "status": status, "at": at, "stale": false })
            })
            .collect()
    }

    fn deliver_on(inner: &HubInner, ids: &[String], payload: &Value, skip: Option<u64>) -> usize {
        let mut sent = 0;
        let mut seen: Vec<&str> = Vec::new();
        for id in ids {
            if seen.contains(&id.as_str()) {
                continue;
            }
            seen.push(id.as_str());
            let Some(set) = inner.sockets.get(id) else {
                continue;
            };
            for (connection_id, entry) in set {
                if Some(*connection_id) == skip {
                    continue;
                }
                // Node `hub.mjs` send(): a bot socket speaks the gateway
                // protocol, not the browser event names. This runs on local
                // delivery and on events forwarded from other machines.
                let out = if entry.is_bot && !crate::bot::is_gateway_frame(payload) {
                    match crate::bot::gateway_frame_for(payload) {
                        Some(frame) => frame,
                        None => continue,
                    }
                } else {
                    payload.clone()
                };
                if entry.sender.try_send(out).is_ok() {
                    sent += 1;
                }
            }
        }
        sent
    }

    fn should_forward(payload: &Value) -> bool {
        payload.get(CLOSE_CONTROL).is_none()
    }

    /// Local delivery only, for events forwarded from another machine.
    pub fn deliver_local(&self, user_ids: &[String], payload: &Value) -> usize {
        let inner = self.lock();
        Self::deliver_on(&inner, user_ids, payload, None)
    }

    /// Sends one payload to every socket of one account and forwards it to
    /// peers, matching Node `sendToUser`.
    pub fn send_to_user(&self, user_id: &str, payload: &Value) -> usize {
        let sent = self.deliver_local(&[user_id.to_string()], payload);
        if Self::should_forward(payload) {
            self.bus.forward_event(&[user_id.to_string()], payload);
        }
        sent
    }

    /// Sends one payload to every socket of each listed account and forwards
    /// it to peers, matching Node `sendToUsers`.
    pub fn send_to_users(&self, user_ids: &[String], payload: &Value) -> usize {
        let sent = self.deliver_local(user_ids, payload);
        if Self::should_forward(payload) {
            self.bus.forward_event(user_ids, payload);
        }
        sent
    }

    /// Sends to all sockets except one connection (used for typing echoes).
    /// The event still goes to peers so the sender's other devices see it.
    pub fn send_to_users_except(
        &self,
        user_ids: &[String],
        payload: &Value,
        connection_id: u64,
    ) -> usize {
        let sent = {
            let inner = self.lock();
            Self::deliver_on(&inner, user_ids, payload, Some(connection_id))
        };
        if Self::should_forward(payload) {
            self.bus.forward_event(user_ids, payload);
        }
        sent
    }

    /// Node `onlineSnapshot`: local presence plus remote online accounts from
    /// the peer presence cache. Remote accounts cannot report a custom status,
    /// so they show as online, with `stale` set for a kept answer.
    pub async fn online_snapshot(&self, user_ids: &[String]) -> Vec<Value> {
        let at = crate::now_ms();
        let mut out = self.presence_snapshot(user_ids, at);
        if !self.bus.is_on() {
            return out;
        }
        let local: HashSet<String> = out
            .iter()
            .filter_map(|entry| entry.get("userId").and_then(Value::as_str))
            .map(str::to_string)
            .collect();
        let remote = self.bus.remote_online_ids().await;
        for id in user_ids {
            if local.contains(id) {
                continue;
            }
            if let Some(seen) = remote.get(id) {
                out.push(json!({
                    "userId": id,
                    "status": "online",
                    "at": seen.at,
                    "stale": seen.stale,
                }));
            }
        }
        out
    }

    /// Node `roomMembersAll`: local seats in one room plus peer seats.
    pub async fn voice_members_all(&self, room_id: &str) -> Vec<String> {
        let mut ids = self.voice.room_members(room_id);
        let mut seen: HashSet<String> = ids.iter().cloned().collect();
        if self.bus.is_on() {
            for entry in self.bus.remote_voice_members().await {
                if entry.get("channelId").and_then(Value::as_str) != Some(room_id) {
                    continue;
                }
                if let Some(user_id) = entry.get("userId").and_then(Value::as_str) {
                    if seen.insert(user_id.to_string()) {
                        ids.push(user_id.to_string());
                    }
                }
            }
        }
        ids
    }

    /// Node `roomSnapshotAll`: local seats first, then peer seats, with one
    /// entry per person per room.
    pub async fn voice_snapshot_all(&self, include_joined_at: bool) -> Vec<Value> {
        let mut out = self.voice.snapshot(include_joined_at);
        if !self.bus.is_on() {
            return out;
        }
        let mut seen: HashSet<(String, String)> = HashSet::new();
        for entry in &out {
            if let (Some(room), Some(user)) = (
                entry.get("channelId").and_then(Value::as_str),
                entry.get("userId").and_then(Value::as_str),
            ) {
                seen.insert((room.to_string(), user.to_string()));
            }
        }
        for entry in self.bus.remote_voice_members().await {
            let Some(room) = entry.get("channelId").and_then(Value::as_str) else {
                continue;
            };
            let Some(user) = entry.get("userId").and_then(Value::as_str) else {
                continue;
            };
            if seen.insert((room.to_string(), user.to_string())) {
                out.push(entry);
            }
        }
        out
    }

    /// Runs one complete drift check, using this hub's local seats and sockets.
    pub async fn check_voice_drift(&self) -> bus::VoiceDrift {
        self.bus.check_voice_drift(self).await
    }

    /// Starts the background drift monitor once the bus is on.
    pub fn start_voice_monitor(self: &std::sync::Arc<Self>) -> bool {
        self.bus.start_voice_monitor(self.clone())
    }

    /// Counters for the status page: local seats, evictions, peer errors,
    /// duplicate events and the last drift check.
    pub fn voice_health(&self) -> Value {
        let stats = self.bus.stats();
        json!({
            "localSeats": self.voice.snapshot(false).len(),
            "evictions": stats["voiceEvictions"],
            "peerErrors": stats["peerFailures"],
            "duplicateEvents": stats["duplicateEvents"],
            "drift": self.bus.last_drift().to_json(),
        })
    }

    /// Node `/internal/evict-voice-seats`: removes named local seats, with an
    /// optional `maxJoinedAt` guard so a delayed cleanup cannot remove a newer
    /// join. Returns `(left, removedRooms)`.
    pub fn evict_voice_seats(&self, seats: &[Value]) -> (usize, Vec<String>) {
        let mut left = 0;
        let mut removed: BTreeSet<String> = BTreeSet::new();
        for item in seats {
            let Some(room_id) = item.get("roomId").and_then(Value::as_str) else {
                continue;
            };
            let Some(user_id) = item.get("userId").and_then(Value::as_str) else {
                continue;
            };
            let Some(seat) = self.voice.seat(room_id, user_id) else {
                continue;
            };
            let max = item
                .get("maxJoinedAt")
                .and_then(Value::as_f64)
                .filter(|value| value.is_finite() && *value > 0.0)
                .map(|value| value as u64)
                .unwrap_or(0);
            if max > 0 && seat.joined_at > max {
                continue;
            }
            if self.voice.leave(room_id, user_id) {
                removed.insert(room_id.to_string());
                left += 1;
            }
        }
        if left > 0 {
            self.bus.note_voice_evictions(left);
            self.bus.forget_remote_voice();
        }
        (left, removed.into_iter().collect())
    }

    /// Node `/internal/evict-dm-voice`: clears only the named seats in one DM
    /// or group call room.
    pub fn evict_dm_voice(&self, room_id: &str, user_ids: &[String]) -> usize {
        let mut left = 0;
        let mut seen: HashSet<&str> = HashSet::new();
        for user_id in user_ids {
            if !seen.insert(user_id.as_str()) {
                continue;
            }
            if self.voice.room_members(room_id).contains(user_id)
                && self.voice.leave(room_id, user_id)
            {
                left += 1;
            }
        }
        if left > 0 {
            self.bus.note_voice_evictions(left);
            self.bus.forget_remote_voice();
        }
        left
    }

    /// Node `/internal/voice-stage`: applies a stage patch to a local seat,
    /// keeping the seat rules (a listener is always muted, a hand is never
    /// raised by a speaker). Returns false when the seat is not here.
    pub fn apply_voice_stage_patch(&self, room_id: &str, user_id: &str, patch: &Value) -> bool {
        let Some(seat) = self.voice.seat(room_id, user_id) else {
            return false;
        };
        let stage_role = patch
            .get("stageRole")
            .and_then(Value::as_str)
            .filter(|role| *role == "speaker" || *role == "listener")
            .map(str::to_string);
        let mut hand_raised = patch.get("handRaised").and_then(Value::as_bool);
        let mut muted = patch.get("muted").and_then(Value::as_bool);
        if stage_role.as_deref() == Some("listener") {
            muted = Some(true);
            hand_raised = Some(false);
        } else if stage_role.as_deref() == Some("speaker") {
            hand_raised = Some(false);
        }
        let effective_role = stage_role
            .as_deref()
            .or(seat.stage_role.as_deref())
            .unwrap_or("listener");
        if muted == Some(false) && effective_role == "listener" {
            muted = Some(true);
        }
        self.voice.update(room_id, user_id, |seat| {
            if let Some(role) = stage_role {
                seat.stage_role = Some(role);
            }
            if let Some(raised) = hand_raised {
                seat.hand_raised = raised;
            }
            if let Some(value) = muted {
                seat.muted = value;
            }
        });
        self.bus.forget_remote_voice();
        true
    }

    /// Node `/internal/evict-voice`: clears local seats for one server.
    /// `channel_ids` (even an empty list), `channel_id` and `user_id` narrow
    /// the eviction in the same order Node does.
    pub async fn evict_voice_guild(
        &self,
        pool: &PgPool,
        guild_id: &str,
        user_id: Option<&str>,
        channel_id: Option<&str>,
        channel_ids: Option<&[String]>,
    ) -> usize {
        let mut left = 0;
        if let Some(channels) = channel_ids {
            for id in channels {
                left += self.voice.clear_room(id).len();
            }
        } else if let Some(channel) = channel_id {
            if let Some(user) = user_id {
                if self.voice.room_members(channel).iter().any(|id| id == user)
                    && self.voice.leave(channel, user)
                {
                    left = 1;
                }
            } else {
                left = self.voice.clear_room(channel).len();
            }
        } else {
            let rooms: Vec<String> = sqlx::query_scalar(
                "SELECT id FROM channels
                  WHERE guild_id = $1 AND type IN ('voice', 'stage')",
            )
            .bind(guild_id)
            .fetch_all(pool)
            .await
            .unwrap_or_default();
            if let Some(user) = user_id {
                for room in rooms {
                    if self.voice.room_members(&room).iter().any(|id| id == user)
                        && self.voice.leave(&room, user)
                    {
                        left += 1;
                    }
                }
            } else {
                for room in rooms {
                    left += self.voice.clear_room(&room).len();
                }
            }
        }
        if left > 0 {
            self.bus.note_voice_evictions(left);
            self.bus.forget_remote_voice();
        }
        left
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::mpsc;

    #[test]
    fn register_and_last_socket_drive_presence() {
        let hub = Hub::new();
        let (tx, _rx) = mpsc::channel(64);
        let (first_id, first) = hub.register("u1", tx);
        assert!(first);
        assert!(hub.has_sockets("u1"));
        assert_eq!(hub.get_presence("u1"), "online");
        let (tx2, _rx2) = mpsc::channel(64);
        let (second_id, second) = hub.register("u1", tx2);
        assert!(!second);
        hub.set_presence("u1", "dnd");
        assert_eq!(hub.get_presence("u1"), "dnd");
        assert!(!hub.unregister("u1", first_id));
        assert_eq!(hub.get_presence("u1"), "dnd");
        assert!(hub.unregister("u1", second_id));
        assert_eq!(hub.get_presence("u1"), "offline");
    }

    #[test]
    fn delivery_reaches_every_socket_of_the_target() {
        let hub = Hub::new();
        let (tx1, mut rx1) = mpsc::channel(64);
        let (tx2, mut rx2) = mpsc::channel(64);
        hub.register("u1", tx1);
        hub.register("u1", tx2);
        let payload = json!({ "type": "presence", "userId": "u1", "status": "online" });
        assert_eq!(hub.send_to_user("u1", &payload), 2);
        assert_eq!(rx1.try_recv().expect("first socket"), payload);
        assert_eq!(rx2.try_recv().expect("second socket"), payload);
    }

    #[test]
    fn snapshot_only_lists_local_online_users() {
        let hub = Hub::new();
        let (tx, _rx) = mpsc::channel(64);
        hub.register("u1", tx);
        let ids = vec!["u1".to_string(), "u2".to_string()];
        let snapshot = hub.presence_snapshot(&ids, 500);
        assert_eq!(snapshot.len(), 1);
        assert_eq!(snapshot[0]["userId"], "u1");
        assert_eq!(snapshot[0]["status"], "online");
        assert_eq!(snapshot[0]["at"], 500);
        assert_eq!(snapshot[0]["stale"], false);
    }

    #[test]
    fn bot_sockets_receive_only_gateway_frames() {
        let hub = Hub::new();
        let (tx, mut rx) = mpsc::channel(64);
        hub.register_with("bot1", tx, None, true);

        let create = json!({
            "type": "message:create",
            "message": { "id": "m1", "channelId": "c1", "content": "hi" },
            "author": { "id": "u1", "username": "alice" },
        });
        assert_eq!(hub.send_to_user("bot1", &create), 1);
        let frame = rx.try_recv().expect("dispatch frame");
        assert_eq!(frame["type"], "dispatch");
        assert_eq!(frame["event"], "MESSAGE_CREATE");
        assert_eq!(frame["data"]["id"], "m1");

        assert_eq!(
            hub.send_to_user("bot1", &json!({"type": "presence", "userId": "u1"})),
            0
        );
        assert!(rx.try_recv().is_err(), "ignored browser event is dropped");

        let dispatch =
            json!({"type": "dispatch", "event": "MESSAGE_CREATE", "data": {"id": "m2"}, "seq": 4});
        assert_eq!(hub.send_to_user("bot1", &dispatch), 1);
        assert_eq!(rx.try_recv().expect("gateway frame as-is"), dispatch);

        let ready = json!({"type": "ready", "now": 1});
        assert_eq!(hub.send_to_user("bot1", &ready), 1);
        assert_eq!(rx.try_recv().expect("ready as-is"), ready);
    }

    #[test]
    fn close_signal_bypasses_a_full_bounded_queue() {
        let hub = Hub::new();
        let (tx, mut rx) = mpsc::channel(1);
        let (closer, mut close_rx) = watch::channel(None);
        hub.register_with_close("u1", tx, None, false, closer);
        let payload = json!({"type": "presence", "userId": "u1", "status": "online"});
        assert_eq!(hub.send_to_user("u1", &payload), 1);
        assert_eq!(hub.send_to_user("u1", &payload), 0, "queue is full");
        assert_eq!(hub.close_user("u1", "account deleted"), 1);
        assert_eq!(
            close_rx.borrow_and_update().clone(),
            Some((4401, "account deleted".to_string()))
        );
        assert_eq!(rx.try_recv().expect("queued message"), payload);
        assert!(close_rx.has_changed().is_ok());
    }

    #[test]
    fn close_user_signals_every_socket_and_close_session_limits_by_token() {
        let hub = Hub::new();
        let (tx1, mut rx1) = mpsc::channel(64);
        let (tx2, mut rx2) = mpsc::channel(64);
        let (tx3, mut rx3) = mpsc::channel(64);
        hub.register_with_token("u1", tx1, Some("token-a".to_string()));
        hub.register_with_token("u1", tx2, Some("token-b".to_string()));
        hub.register_with_token("u2", tx3, Some("token-a".to_string()));
        assert_eq!(hub.close_user("u1", "account deleted"), 2);
        for rx in [&mut rx1, &mut rx2] {
            let value = rx.try_recv().expect("close control");
            assert_eq!(value[CLOSE_CONTROL]["code"], 4401);
            assert_eq!(value[CLOSE_CONTROL]["reason"], "account deleted");
        }
        assert!(rx3.try_recv().is_err());
        assert_eq!(hub.close_session("token-a", "account suspended"), 2);
        assert_eq!(
            rx3.try_recv().expect("session close")[CLOSE_CONTROL]["reason"],
            "account suspended"
        );
        assert!(rx1.try_recv().is_ok());
        assert_eq!(hub.close_session("", "x"), 0);
        assert_eq!(hub.close_user("missing", "x"), 0);
    }
}
