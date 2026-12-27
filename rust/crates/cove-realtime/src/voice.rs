//! Voice rooms, stage seats, calls and WebRTC relay, ported from Node
//! `server/rooms.mjs` and `server/realtime/{voiceHandlers,voiceAdmission,
//! roomAccess,callRing,voiceAccess,voicePermissions}.mjs`.
//!
//! Local room state lives on the shared [`crate::Hub`] so HTTP routes such as
//! SFU token minting can read the live stage seats. Multi-region peer voice
//! seats are included through [`crate::bus`], and joins take the same database
//! advisory locks as Node so one room is one room across machines.

use crate::hub::Hub;
use crate::{now_ms, suspension_active, AuthUser, RealtimeState};
use serde_json::{json, Value};
use sqlx::PgPool;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const MAX_PARTICIPANTS: usize = 8;
pub const MAX_STAGE_PARTICIPANTS: usize = 16;
pub const MAX_STAGE_SPEAKERS: usize = 8;
const VIEW_CHANNEL_BIT: i64 = 128;
const MANAGE_CHANNELS_BIT: i64 = 8;
const MEMBER_BASE_BITS: i64 = 1159;
const OWNER_ADMIN_BASE_BITS: i64 = 8191;

/// Generates a UUID-shaped id for missed-call rows without adding a crate.
fn missed_call_id() -> String {
    static SEQUENCE: AtomicU64 = AtomicU64::new(1);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos() as u64)
        .unwrap_or(0);
    let seq = SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id() as u64;
    let a = nanos as u32;
    let b = (nanos >> 32) as u16;
    let c = (seq as u16 & 0x0fff) | 0x4000;
    let d = ((pid as u16) & 0x3fff) | 0x8000;
    let e = seq.wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ nanos ^ pid;
    format!("{a:08x}-{b:04x}-{c:04x}-{d:04x}-{e:012x}")
}

#[derive(Debug, Clone)]
struct RingCallerView {
    id: String,
    username: String,
    display_name: String,
    avatar_color: String,
    avatar_url: Option<String>,
}

impl RingCallerView {
    fn from_auth(auth: &AuthUser) -> Self {
        let display_name = if auth.display_name.is_empty() {
            auth.username.clone()
        } else {
            auth.display_name.clone()
        };
        let avatar_color = if auth.avatar_color.is_empty() {
            "#5865f2".to_string()
        } else {
            auth.avatar_color.clone()
        };
        Self {
            id: auth.id.clone(),
            username: auth.username.clone(),
            display_name,
            avatar_color,
            avatar_url: auth.avatar_url.clone(),
        }
    }
}

struct ActiveRing {
    token: u64,
    answered: bool,
    targets: Vec<String>,
    since: u64,
    abort: tokio::task::AbortHandle,
}

static ACTIVE_RINGS: OnceLock<Mutex<HashMap<String, ActiveRing>>> = OnceLock::new();
static RING_TOKEN: AtomicU64 = AtomicU64::new(1);

fn active_rings() -> &'static Mutex<HashMap<String, ActiveRing>> {
    ACTIVE_RINGS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// A target joined the call, so a later caller hang-up is not a missed call.
fn mark_call_answered(room_id: &str, user_id: &str) {
    let prefix = format!("{room_id}:");
    let mut rings = active_rings()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    for (key, entry) in rings.iter_mut() {
        if key.starts_with(&prefix) && !key.ends_with(&format!(":{user_id}")) {
            entry.answered = true;
        }
    }
}

/// Records who joined a DM or group call so other machines can tell an
/// answered call from an unanswered ring. The first person in an empty room
/// starts a new call and moves the session start forward; joins at or after
/// that time prove the call was answered. Old joins stay behind the new start
/// time, so a rejoin never wipes proof of an answered call.
async fn note_dm_call_join(
    pool: &PgPool,
    room_id: &str,
    user_id: &str,
    joined_at: u64,
    first: bool,
) {
    let result: Result<(), sqlx::Error> = if first {
        async {
            let mut tx = pool.begin().await?;
            sqlx::query(
                "INSERT INTO dm_call_sessions (room_id, caller_id, started_at) VALUES ($1, $2, $3)
                 ON CONFLICT (room_id) DO UPDATE SET caller_id = EXCLUDED.caller_id, started_at = EXCLUDED.started_at",
            )
            .bind(room_id)
            .bind(user_id)
            .bind(joined_at as i64)
            .execute(&mut *tx)
            .await?;
            sqlx::query(
                "INSERT INTO dm_call_joins (room_id, user_id, joined_at) VALUES ($1, $2, $3)
                 ON CONFLICT (room_id, user_id) DO UPDATE SET joined_at = EXCLUDED.joined_at",
            )
            .bind(room_id)
            .bind(user_id)
            .bind(joined_at as i64)
            .execute(&mut *tx)
            .await?;
            tx.commit().await
        }
        .await
    } else {
        sqlx::query(
            "INSERT INTO dm_call_joins (room_id, user_id, joined_at) VALUES ($1, $2, $3)
             ON CONFLICT (room_id, user_id) DO UPDATE SET joined_at = EXCLUDED.joined_at",
        )
        .bind(room_id)
        .bind(user_id)
        .bind(joined_at as i64)
        .execute(pool)
        .await
        .map(|_| ())
    };
    if let Err(error) = result {
        tracing::warn!(%error, "call join record failed");
    }
}

/// Targets that have not joined this call yet. Joined targets answered it.
async fn unanswered_targets(pool: &PgPool, room_id: &str, targets: &[String]) -> Vec<String> {
    if targets.is_empty() {
        return Vec::new();
    }
    let joined: Vec<String> = sqlx::query_scalar(
        "SELECT j.user_id FROM dm_call_joins j
           JOIN dm_call_sessions s ON s.room_id = j.room_id
          WHERE j.room_id = $1 AND j.user_id = ANY($2::text[]) AND j.joined_at >= s.started_at",
    )
    .bind(room_id)
    .bind(targets)
    .fetch_all(pool)
    .await
    .unwrap_or_default();
    targets
        .iter()
        .filter(|id| !joined.contains(id))
        .cloned()
        .collect()
}

/// Stores one missed-call row for each target not already recorded since the
/// call started, then tells that person. Dedupe stops decline, cancel and the
/// 30 second timeout from writing the same missed call twice. A target who
/// joined this call answered it, so no missed-call row is written for them.
async fn record_missed_calls(
    pool: &PgPool,
    hub: &Hub,
    dm: &DmRow,
    targets: &[String],
    caller: &RingCallerView,
    since: u64,
) -> Vec<String> {
    let mut wanted: Vec<String> = Vec::new();
    for id in targets {
        if id != &caller.id && !wanted.contains(id) {
            wanted.push(id.clone());
        }
    }
    if wanted.is_empty() {
        return Vec::new();
    }
    let members: Vec<String> = sqlx::query_scalar(
        "SELECT user_id FROM dm_members WHERE dm_id = $1 AND user_id = ANY($2::text[])",
    )
    .bind(&dm.id)
    .bind(&wanted)
    .fetch_all(pool)
    .await
    .unwrap_or_default();
    let mut member_set: HashSet<String> = members.into_iter().collect();
    if let Some(id) = &dm.user_a {
        member_set.insert(id.clone());
    }
    if let Some(id) = &dm.user_b {
        member_set.insert(id.clone());
    }
    let missed_at = now_ms();
    // One transaction and a lock per target make the check and insert atomic.
    // A decline, caller hang-up and timeout can arrive together.
    let mut tx = match pool.begin().await {
        Ok(tx) => tx,
        Err(error) => {
            tracing::warn!(%error, "missed call transaction failed");
            return Vec::new();
        }
    };
    let mut recorded: Vec<(String, String)> = Vec::new();
    let room_id = format!("dm:{}", dm.id);
    for target_id in &wanted {
        if !member_set.contains(target_id) {
            continue;
        }
        let lock_key = format!("missed:{}:{}:{}", dm.id, target_id, caller.id);
        if let Err(error) = sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)")
            .bind(&lock_key)
            .execute(&mut *tx)
            .await
        {
            tracing::warn!(%error, "missed call lock failed");
            continue;
        }
        let joined: Option<i32> = sqlx::query_scalar(
            "SELECT 1 FROM dm_call_joins j
               JOIN dm_call_sessions s ON s.room_id = j.room_id
              WHERE j.room_id = $1 AND j.user_id = $2 AND j.joined_at >= s.started_at
              LIMIT 1",
        )
        .bind(&room_id)
        .bind(target_id)
        .fetch_optional(&mut *tx)
        .await
        .unwrap_or(None);
        if joined.is_some() {
            continue;
        }
        if since > 0 {
            let recent: Option<i32> = sqlx::query_scalar(
                "SELECT 1 FROM dm_missed_calls
                  WHERE dm_id = $1 AND user_id = $2 AND caller_id = $3 AND created_at >= $4
                  LIMIT 1",
            )
            .bind(&dm.id)
            .bind(target_id)
            .bind(&caller.id)
            .bind(since as i64)
            .fetch_optional(&mut *tx)
            .await
            .unwrap_or(None);
            if recent.is_some() {
                continue;
            }
        }
        let id = missed_call_id();
        if let Err(error) = sqlx::query(
            "INSERT INTO dm_missed_calls (id, dm_id, user_id, caller_id, created_at)
             VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(&id)
        .bind(&dm.id)
        .bind(target_id)
        .bind(&caller.id)
        .bind(missed_at as i64)
        .execute(&mut *tx)
        .await
        {
            tracing::warn!(%error, "missed call insert failed");
            continue;
        }
        let _ = sqlx::query("DELETE FROM dm_missed_calls WHERE user_id = $1 AND created_at < $2")
            .bind(target_id)
            .bind((missed_at as i64) - 7 * 24 * 60 * 60_000)
            .execute(&mut *tx)
            .await;
        recorded.push((id, target_id.clone()));
    }
    if let Err(error) = tx.commit().await {
        tracing::warn!(%error, "missed call commit failed");
        recorded.clear();
    }
    for (id, target_id) in &recorded {
        let event = json!({
            "type": "dm:missed",
            "dmId": dm.id,
            "group": dm.is_group,
            "missed": {
                "id": id,
                "dmId": dm.id,
                "createdAt": missed_at,
                "caller": {
                    "id": caller.id,
                    "username": caller.username,
                    "displayName": caller.display_name,
                    "avatarColor": caller.avatar_color,
                    "avatarUrl": caller.avatar_url,
                },
            },
        });
        hub.send_to_user(target_id, &event);
    }
    recorded.into_iter().map(|(id, _)| id).collect()
}

/// The caller left before the ring ran out. Record the missed call for every
/// target still absent and stop the ring timer.
async fn cancel_ring_on_leave(
    pool: &PgPool,
    hub: &Hub,
    room_id: &str,
    dm: &DmRow,
    caller: &RingCallerView,
    present: &[String],
) {
    let key = format!("{room_id}:{}", caller.id);
    let entry = active_rings()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(&key);
    let (targets, since) = if let Some(entry) = entry {
        entry.abort.abort();
        if entry.answered {
            return;
        }
        (entry.targets, entry.since)
    } else {
        // Another machine may hold the timer after a reconnect. The shared
        // session names the caller, so a callee who leaves last is not
        // mistaken for an unanswered caller.
        if dm.is_group || present.iter().any(|id| id != &caller.id) {
            return;
        }
        let session: Option<(String, i64)> =
            sqlx::query_as("SELECT caller_id, started_at FROM dm_call_sessions WHERE room_id = $1")
                .bind(room_id)
                .fetch_optional(pool)
                .await
                .unwrap_or(None);
        let Some((session_caller, started_at)) = session else {
            return;
        };
        if session_caller.as_str() != caller.id.as_str() {
            return;
        }
        let since = if started_at > 0 {
            started_at as u64
        } else {
            hub.voice()
                .seat(room_id, &caller.id)
                .map(|seat| seat.joined_at)
                .unwrap_or(0)
        };
        (dm.other_member(&caller.id).into_iter().collect(), since)
    };
    let absent: Vec<String> = targets
        .into_iter()
        .filter(|id| id != &caller.id && !present.contains(id))
        .collect();
    if absent.is_empty() {
        return;
    }
    record_missed_calls(pool, hub, dm, &absent, caller, since).await;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Seat {
    pub muted: bool,
    pub deafened: bool,
    pub joined_at: u64,
    pub stage_role: Option<String>,
    pub hand_raised: bool,
    pub hand_raised_at: Option<u64>,
}

impl Seat {
    pub fn voice(muted: bool, deafened: bool, joined_at: u64) -> Self {
        Self {
            muted,
            deafened,
            joined_at,
            stage_role: None,
            hand_raised: false,
            hand_raised_at: None,
        }
    }

    pub fn stage(role: &str, muted: bool, deafened: bool, joined_at: u64) -> Self {
        Self {
            muted,
            deafened,
            joined_at,
            stage_role: Some(role.to_string()),
            hand_raised: false,
            hand_raised_at: None,
        }
    }
}

#[derive(Default)]
struct VoiceInner {
    rooms: BTreeMap<String, Vec<(String, Seat)>>,
}

/// Raw notice handed to the server-side Web Push sender for an offline call
/// target. The realtime crate has no push dependency; the server registers a
/// hook on the shared [`VoiceStore`].
pub struct RingPushNotice {
    pub user_id: String,
    pub title: String,
    pub body: String,
    pub url: String,
    pub tag: String,
}

pub type RingPushHook = Arc<dyn Fn(RingPushNotice) + Send + Sync>;

/// Told when a stage moderator changes a seat's role; the server uses it to
/// update the chair's LiveKit publish permission.
pub type StageRoleHook = Arc<dyn Fn(&str, &str, bool) + Send + Sync>;

/// Told when a client leaves or disconnects from a voice seat; the server
/// uses it to remove the LiveKit participant, like Node `leaveRoom`.
pub type SeatLeaveHook = Arc<dyn Fn(&str, &str) + Send + Sync>;

/// In-memory voice and call seats per room, like Node `voiceRooms`.
#[derive(Default)]
pub struct VoiceStore {
    inner: Mutex<VoiceInner>,
    ring_push: Mutex<Option<RingPushHook>>,
    stage_role: Mutex<Option<StageRoleHook>>,
    seat_leave: Mutex<Option<SeatLeaveHook>>,
}

impl VoiceStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// Installs (or clears) the callback used for offline call-target pushes.
    pub fn set_ring_push_hook(&self, hook: Option<RingPushHook>) {
        *self
            .ring_push
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = hook;
    }

    /// Installs (or clears) the callback used for stage role changes.
    pub fn set_stage_role_hook(&self, hook: Option<StageRoleHook>) {
        *self
            .stage_role
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = hook;
    }

    /// Installs (or clears) the callback used when a client leaves a seat.
    pub fn set_seat_leave_hook(&self, hook: Option<SeatLeaveHook>) {
        *self
            .seat_leave
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = hook;
    }

    fn notify_stage_role(&self, room_id: &str, user_id: &str, can_publish: bool) {
        let hook = self
            .stage_role
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        if let Some(hook) = hook {
            hook(room_id, user_id, can_publish);
        }
    }

    fn notify_seat_leave(&self, room_id: &str, user_id: &str) {
        let hook = self
            .seat_leave
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        if let Some(hook) = hook {
            hook(room_id, user_id);
        }
    }

    fn notify_ring_push(&self, notice: RingPushNotice) {
        let hook = self
            .ring_push
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        if let Some(hook) = hook {
            hook(notice);
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, VoiceInner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Node `joinRoom`: adds or replaces the account's seat in one room.
    pub fn join(&self, room_id: &str, user_id: &str, seat: Seat) {
        let mut inner = self.lock();
        let room = inner.rooms.entry(room_id.to_string()).or_default();
        if let Some(existing) = room.iter_mut().find(|(id, _)| id == user_id) {
            existing.1 = seat;
        } else {
            room.push((user_id.to_string(), seat));
        }
    }

    /// Node `leaveRoom`: removes one seat and drops an empty room.
    pub fn leave_room(&self, room_id: &str, user_id: &str) -> bool {
        self.leave(room_id, user_id)
    }

    /// Removes seats in one room that joined at or before `max_joined_at`.
    /// A newer seat is kept, so a delayed SFU cleanup cannot evict a user who
    /// already rejoined the same room. Zero keeps the old clear-all behavior.
    pub fn leave_joined_before(&self, room_id: &str, max_joined_at: u64) -> Vec<String> {
        if max_joined_at == 0 {
            return self.clear_room(room_id);
        }
        let mut inner = self.lock();
        let Some(room) = inner.rooms.get_mut(room_id) else {
            return Vec::new();
        };
        let mut left = Vec::new();
        room.retain(|(user_id, seat)| {
            if seat.joined_at <= max_joined_at {
                left.push(user_id.clone());
                false
            } else {
                true
            }
        });
        if room.is_empty() {
            inner.rooms.remove(room_id);
        }
        left
    }

    /// Removes one user's seat only when it joined at or before the cutoff;
    /// zero removes the seat regardless. A newer seat stays.
    pub fn leave_user_joined_before(
        &self,
        room_id: &str,
        user_id: &str,
        max_joined_at: u64,
    ) -> bool {
        let mut inner = self.lock();
        let Some(room) = inner.rooms.get_mut(room_id) else {
            return false;
        };
        let before = room.len();
        room.retain(|(id, seat)| {
            !(id == user_id && (max_joined_at == 0 || seat.joined_at <= max_joined_at))
        });
        let removed = room.len() != before;
        if room.is_empty() {
            inner.rooms.remove(room_id);
        }
        removed
    }

    /// Removes one seat and drops an empty room.
    pub fn leave(&self, room_id: &str, user_id: &str) -> bool {
        let mut inner = self.lock();
        let Some(room) = inner.rooms.get_mut(room_id) else {
            return false;
        };
        let before = room.len();
        room.retain(|(id, _)| id != user_id);
        let removed = room.len() != before;
        if room.is_empty() {
            inner.rooms.remove(room_id);
        }
        removed
    }

    /// Changes one seat in place; false when the seat is gone.
    pub fn update<F: FnOnce(&mut Seat)>(&self, room_id: &str, user_id: &str, change: F) -> bool {
        let mut inner = self.lock();
        let Some(room) = inner.rooms.get_mut(room_id) else {
            return false;
        };
        let Some((_, seat)) = room.iter_mut().find(|(id, _)| id == user_id) else {
            return false;
        };
        change(seat);
        true
    }

    pub fn seat(&self, room_id: &str, user_id: &str) -> Option<Seat> {
        let inner = self.lock();
        inner
            .rooms
            .get(room_id)?
            .iter()
            .find(|(id, _)| id == user_id)
            .map(|(_, seat)| seat.clone())
    }

    /// Node `roomMembers`: accounts in one room in join order.
    pub fn room_members(&self, room_id: &str) -> Vec<String> {
        let inner = self.lock();
        inner
            .rooms
            .get(room_id)
            .map(|room| room.iter().map(|(id, _)| id.clone()).collect())
            .unwrap_or_default()
    }

    /// Node `leaveAllRooms`: returns the rooms the account left.
    pub fn leave_all(&self, user_id: &str) -> Vec<String> {
        let mut inner = self.lock();
        let mut left = Vec::new();
        for (room_id, room) in inner.rooms.iter_mut() {
            let before = room.len();
            room.retain(|(id, _)| id != user_id);
            if room.len() != before {
                left.push(room_id.clone());
            }
        }
        inner.rooms.retain(|_, room| !room.is_empty());
        left
    }

    /// Node `leaveChannelRooms`: empties one room and returns its accounts.
    pub fn clear_room(&self, room_id: &str) -> Vec<String> {
        let mut inner = self.lock();
        inner
            .rooms
            .remove(room_id)
            .map(|room| room.into_iter().map(|(id, _)| id).collect())
            .unwrap_or_default()
    }

    /// Node `roomSnapshot(includeJoinedAt)` for the local process.
    pub fn snapshot(&self, include_joined_at: bool) -> Vec<Value> {
        let inner = self.lock();
        let mut out = Vec::new();
        for (room_id, room) in &inner.rooms {
            for (user_id, seat) in room {
                out.push(seat_json(room_id, user_id, seat, include_joined_at));
            }
        }
        out
    }

    /// One room's seats with the same fields as `roomSnapshot`.
    pub fn seats(&self, room_id: &str) -> Vec<Value> {
        let inner = self.lock();
        inner
            .rooms
            .get(room_id)
            .map(|room| {
                room.iter()
                    .map(|(user_id, seat)| seat_json(room_id, user_id, seat, false))
                    .collect()
            })
            .unwrap_or_default()
    }
}

fn seat_json(room_id: &str, user_id: &str, seat: &Seat, include_joined_at: bool) -> Value {
    let mut value = json!({
        "channelId": room_id,
        "userId": user_id,
        "muted": seat.muted,
        "deafened": seat.deafened,
        "stageRole": seat.stage_role,
        "handRaised": seat.hand_raised,
        "handRaisedAt": seat.hand_raised_at,
    });
    if include_joined_at {
        if let Some(object) = value.as_object_mut() {
            object.insert("joinedAt".to_string(), json!(seat.joined_at));
        }
    }
    value
}

// ---------------------------------------------------------------------------
// Database rules
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct DmRow {
    id: String,
    user_a: Option<String>,
    user_b: Option<String>,
    is_group: bool,
    request_state: String,
}

impl DmRow {
    fn other_member(&self, user_id: &str) -> Option<String> {
        if self.is_group {
            return None;
        }
        if self.user_a.as_deref() == Some(user_id) {
            self.user_b.clone()
        } else {
            self.user_a.clone()
        }
    }
}

type DmTuple = (String, Option<String>, Option<String>, bool, String);

async fn dm_by_id(pool: &PgPool, id: &str) -> Result<Option<DmRow>, sqlx::Error> {
    let row: Option<DmTuple> =
        sqlx::query_as("SELECT id, user_a, user_b, is_group, request_state FROM dms WHERE id = $1")
            .bind(id)
            .fetch_optional(pool)
            .await?;
    Ok(
        row.map(|(id, user_a, user_b, is_group, request_state)| DmRow {
            id,
            user_a,
            user_b,
            is_group,
            request_state,
        }),
    )
}

async fn dm_for_user(
    pool: &PgPool,
    dm_id: &str,
    user_id: &str,
) -> Result<Option<DmRow>, sqlx::Error> {
    let row: Option<DmTuple> = sqlx::query_as(
        "SELECT d.id, d.user_a, d.user_b, d.is_group, d.request_state
           FROM dms d
          WHERE d.id = $1
            AND (d.user_a = $2 OR d.user_b = $2 OR EXISTS
              (SELECT 1 FROM dm_members m WHERE m.dm_id = d.id AND m.user_id = $2))",
    )
    .bind(dm_id)
    .bind(user_id)
    .fetch_optional(pool)
    .await?;
    Ok(
        row.map(|(id, user_a, user_b, is_group, request_state)| DmRow {
            id,
            user_a,
            user_b,
            is_group,
            request_state,
        }),
    )
}

async fn dm_member_ids(pool: &PgPool, dm_id: &str) -> Result<Vec<String>, sqlx::Error> {
    let rows: Vec<String> = sqlx::query_scalar(
        "SELECT user_id FROM dm_members WHERE dm_id = $1 ORDER BY joined_at, user_id",
    )
    .bind(dm_id)
    .fetch_all(pool)
    .await?;
    if !rows.is_empty() {
        return Ok(rows);
    }
    let Some(dm) = dm_by_id(pool, dm_id).await? else {
        return Ok(Vec::new());
    };
    Ok([dm.user_a, dm.user_b].into_iter().flatten().collect())
}

async fn blocked_either(pool: &PgPool, a: &str, b: &str) -> Result<bool, sqlx::Error> {
    let row: Option<i32> = sqlx::query_scalar(
        "SELECT 1 FROM blocks
          WHERE (blocker_id = $1 AND blocked_id = $2)
             OR (blocker_id = $2 AND blocked_id = $1)
          LIMIT 1",
    )
    .bind(a)
    .bind(b)
    .fetch_optional(pool)
    .await?;
    Ok(row.is_some())
}

async fn is_suspended(pool: &PgPool, user_id: &str) -> Result<bool, sqlx::Error> {
    let row: Option<(Option<i64>, Option<i64>)> =
        sqlx::query_as("SELECT suspended_at, suspended_until FROM users WHERE id = $1")
            .bind(user_id)
            .fetch_optional(pool)
            .await?;
    Ok(match row {
        Some((at, until)) => suspension_active(at, until, now_ms() as i64),
        None => true,
    })
}

async fn hangout_member(
    pool: &PgPool,
    hangout_id: &str,
    user_id: &str,
) -> Result<bool, sqlx::Error> {
    let row: Option<i32> =
        sqlx::query_scalar("SELECT 1 FROM hangout_members WHERE hangout_id = $1 AND user_id = $2")
            .bind(hangout_id)
            .bind(user_id)
            .fetch_optional(pool)
            .await?;
    Ok(row.is_some())
}

async fn hangout_blocked(
    pool: &PgPool,
    hangout_id: &str,
    user_id: &str,
) -> Result<bool, sqlx::Error> {
    let row: Option<i32> = sqlx::query_scalar(
        "SELECT 1
           FROM hangout_members hm
           JOIN blocks b
             ON (b.blocker_id = $2 AND b.blocked_id = hm.user_id)
             OR (b.blocker_id = hm.user_id AND b.blocked_id = $2)
          WHERE hm.hangout_id = $1 AND hm.user_id <> $2
          LIMIT 1",
    )
    .bind(hangout_id)
    .bind(user_id)
    .fetch_optional(pool)
    .await?;
    Ok(row.is_some())
}

async fn channel_voice_row(
    pool: &PgPool,
    room_id: &str,
) -> Result<Option<(String, String)>, sqlx::Error> {
    let row: Option<(String, String)> = sqlx::query_as(
        "SELECT guild_id, type FROM channels
          WHERE id = $1 AND type IN ('voice', 'stage')",
    )
    .bind(room_id)
    .fetch_optional(pool)
    .await?;
    Ok(row)
}

async fn channel_member_role(
    pool: &PgPool,
    guild_id: &str,
    user_id: &str,
) -> Result<Option<String>, sqlx::Error> {
    sqlx::query_scalar("SELECT role FROM guild_members WHERE guild_id = $1 AND user_id = $2")
        .bind(guild_id)
        .bind(user_id)
        .fetch_optional(pool)
        .await
}

fn apply_bits(bits: i64, allow: i64, deny: i64) -> i64 {
    (bits | allow) & !deny
}

async fn member_channel_bits(
    pool: &PgPool,
    channel_id: &str,
    guild_id: &str,
    user_id: &str,
) -> Result<Option<i64>, sqlx::Error> {
    let Some(role) = channel_member_role(pool, guild_id, user_id).await? else {
        return Ok(None);
    };
    if role == "owner" || role == "admin" {
        return Ok(Some(OWNER_ADMIN_BASE_BITS));
    }
    let mut bits = MEMBER_BASE_BITS;
    if let Some((allow, deny)) = sqlx::query_as::<_, (i32, i32)>(
        "SELECT allow, deny FROM channel_overrides WHERE channel_id = $1 AND role_id = $2",
    )
    .bind(channel_id)
    .bind(&role)
    .fetch_optional(pool)
    .await?
    {
        bits = apply_bits(bits, allow as i64, deny as i64);
    }
    let rows: Vec<(i32, i32)> = sqlx::query_as(
        "SELECT o.allow, o.deny
           FROM guild_member_roles mr
           JOIN guild_roles r ON r.id = mr.role_id AND r.guild_id = mr.guild_id
           JOIN channel_overrides o ON o.channel_id = $3 AND o.role_id = mr.role_id
          WHERE mr.guild_id = $1 AND mr.user_id = $2
          ORDER BY r.position ASC, r.created_at ASC",
    )
    .bind(guild_id)
    .bind(user_id)
    .bind(channel_id)
    .fetch_all(pool)
    .await?;
    for (allow, deny) in rows {
        bits = apply_bits(bits, allow as i64, deny as i64);
    }
    Ok(Some(bits))
}

async fn fresh_channel_view(
    pool: &PgPool,
    channel_id: &str,
    guild_id: &str,
    user_id: &str,
) -> Result<bool, sqlx::Error> {
    Ok(matches!(
        member_channel_bits(pool, channel_id, guild_id, user_id).await?,
        Some(bits) if bits & VIEW_CHANNEL_BIT != 0
    ))
}

async fn can_manage_channels(
    pool: &PgPool,
    channel_id: &str,
    guild_id: &str,
    user_id: &str,
) -> Result<bool, sqlx::Error> {
    Ok(matches!(
        member_channel_bits(pool, channel_id, guild_id, user_id).await?,
        Some(bits) if bits & MANAGE_CHANNELS_BIT != 0
    ))
}

async fn member_timed_out_now(
    pool: &PgPool,
    guild_id: &str,
    user_id: &str,
) -> Result<bool, sqlx::Error> {
    let row: Option<i64> =
        sqlx::query_scalar("SELECT until FROM guild_timeouts WHERE guild_id = $1 AND user_id = $2")
            .bind(guild_id)
            .bind(user_id)
            .fetch_optional(pool)
            .await?;
    Ok(row.unwrap_or(0) > now_ms() as i64)
}

#[derive(Clone)]
#[allow(dead_code)]
struct RoomContext {
    dm: Option<DmRow>,
    hangout_id: Option<String>,
    guild_id: Option<String>,
    channel_type: Option<String>,
    timeout: bool,
}

/// Node `roomContext`: who may be in a room right now, fresh from the database.
async fn room_context(pool: &PgPool, room_id: &str, user_id: &str) -> Option<RoomContext> {
    if is_suspended(pool, user_id).await.unwrap_or(true) {
        return None;
    }
    if let Some(dm_id) = room_id.strip_prefix("dm:") {
        let dm = dm_for_user(pool, dm_id, user_id).await.ok()??;
        if !dm.is_group && dm.request_state != "accepted" {
            return None;
        }
        if !dm.is_group {
            if let Some(peer) = dm.other_member(user_id) {
                if blocked_either(pool, user_id, &peer).await.unwrap_or(true) {
                    return None;
                }
            }
        }
        return Some(RoomContext {
            dm: Some(dm),
            hangout_id: None,
            guild_id: None,
            channel_type: None,
            timeout: false,
        });
    }
    if let Some(hangout_id) = room_id.strip_prefix("hangout:") {
        if !hangout_member(pool, hangout_id, user_id).await.ok()? {
            return None;
        }
        if hangout_blocked(pool, hangout_id, user_id)
            .await
            .unwrap_or(true)
        {
            return None;
        }
        return Some(RoomContext {
            dm: None,
            hangout_id: Some(hangout_id.to_string()),
            guild_id: None,
            channel_type: None,
            timeout: false,
        });
    }
    let (guild_id, channel_type) = channel_voice_row(pool, room_id).await.ok()??;
    if !fresh_channel_view(pool, room_id, &guild_id, user_id)
        .await
        .unwrap_or(false)
    {
        return None;
    }
    if member_timed_out_now(pool, &guild_id, user_id)
        .await
        .unwrap_or(false)
    {
        return Some(RoomContext {
            dm: None,
            hangout_id: None,
            guild_id: Some(guild_id),
            channel_type: Some(channel_type),
            timeout: true,
        });
    }
    Some(RoomContext {
        dm: None,
        hangout_id: None,
        guild_id: Some(guild_id),
        channel_type: Some(channel_type),
        timeout: false,
    })
}

struct VoiceAccess {
    cap: usize,
    is_stage: bool,
    dm: Option<DmRow>,
    member_ids: Vec<String>,
}

/// Access, capacity and DM data used by one admission decision, read on the
/// caller's transaction connection so it shares the advisory-lock window.
async fn fresh_room_access_tx(
    tx: &mut sqlx::PgConnection,
    room_id: &str,
    user_id: &str,
) -> Result<Option<VoiceAccess>, sqlx::Error> {
    if room_id.is_empty() || room_id.chars().count() > 200 {
        return Ok(None);
    }
    let suspended: Option<(Option<i64>, Option<i64>)> =
        sqlx::query_as("SELECT suspended_at, suspended_until FROM users WHERE id = $1")
            .bind(user_id)
            .fetch_optional(&mut *tx)
            .await?;
    if !matches!(suspended, Some((at, until)) if !suspension_active(at, until, now_ms() as i64)) {
        return Ok(None);
    }
    if let Some(dm_id) = room_id.strip_prefix("dm:") {
        let row: Option<DmTuple> = sqlx::query_as(
            "SELECT d.id, d.user_a, d.user_b, d.is_group, d.request_state
               FROM dms d
              WHERE d.id = $1
                AND (d.user_a = $2 OR d.user_b = $2 OR EXISTS
                  (SELECT 1 FROM dm_members m WHERE m.dm_id = d.id AND m.user_id = $2))",
        )
        .bind(dm_id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some((id, user_a, user_b, is_group, request_state)) = row else {
            return Ok(None);
        };
        let dm = DmRow {
            id,
            user_a,
            user_b,
            is_group,
            request_state,
        };
        if !dm.is_group && dm.request_state != "accepted" {
            return Ok(None);
        }
        if !dm.is_group {
            if let Some(peer) = dm.other_member(user_id) {
                let blocked: Option<i32> = sqlx::query_scalar(
                    "SELECT 1 FROM blocks
                      WHERE (blocker_id = $1 AND blocked_id = $2)
                         OR (blocker_id = $2 AND blocked_id = $1)
                      LIMIT 1",
                )
                .bind(user_id)
                .bind(&peer)
                .fetch_optional(&mut *tx)
                .await?;
                if blocked.is_some() {
                    return Ok(None);
                }
            }
        }
        let mut member_ids: Vec<String> = sqlx::query_scalar(
            "SELECT user_id FROM dm_members WHERE dm_id = $1 ORDER BY joined_at, user_id",
        )
        .bind(&dm.id)
        .fetch_all(&mut *tx)
        .await?;
        if member_ids.is_empty() {
            member_ids.extend([dm.user_a.clone(), dm.user_b.clone()].into_iter().flatten());
        }
        let cap = if dm.is_group {
            member_ids.len().clamp(2, 10)
        } else {
            2
        };
        return Ok(Some(VoiceAccess {
            cap,
            is_stage: false,
            dm: Some(dm),
            member_ids,
        }));
    }
    if let Some(hangout_id) = room_id.strip_prefix("hangout:") {
        let member: Option<i32> = sqlx::query_scalar(
            "SELECT 1 FROM hangout_members WHERE hangout_id = $1 AND user_id = $2",
        )
        .bind(hangout_id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await?;
        if member.is_none() {
            return Ok(None);
        }
        let blocked: Option<i32> = sqlx::query_scalar(
            "SELECT 1
               FROM hangout_members hm
               JOIN blocks b
                 ON (b.blocker_id = $2 AND b.blocked_id = hm.user_id)
                 OR (b.blocker_id = hm.user_id AND b.blocked_id = $2)
              WHERE hm.hangout_id = $1 AND hm.user_id <> $2
              LIMIT 1",
        )
        .bind(hangout_id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await?;
        if blocked.is_some() {
            return Ok(None);
        }
        return Ok(Some(VoiceAccess {
            cap: MAX_PARTICIPANTS,
            is_stage: false,
            dm: None,
            member_ids: Vec::new(),
        }));
    }
    let channel: Option<(String, String)> = sqlx::query_as(
        "SELECT guild_id, type FROM channels
          WHERE id = $1 AND type IN ('voice', 'stage')",
    )
    .bind(room_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((guild_id, channel_type)) = channel else {
        return Ok(None);
    };
    let role: Option<String> =
        sqlx::query_scalar("SELECT role FROM guild_members WHERE guild_id = $1 AND user_id = $2")
            .bind(&guild_id)
            .bind(user_id)
            .fetch_optional(&mut *tx)
            .await?;
    let Some(role) = role else {
        return Ok(None);
    };
    let bits = if role == "owner" || role == "admin" {
        OWNER_ADMIN_BASE_BITS
    } else {
        let mut bits = MEMBER_BASE_BITS;
        if let Some((allow, deny)) = sqlx::query_as::<_, (i32, i32)>(
            "SELECT allow, deny FROM channel_overrides WHERE channel_id = $1 AND role_id = $2",
        )
        .bind(room_id)
        .bind(&role)
        .fetch_optional(&mut *tx)
        .await?
        {
            bits = apply_bits(bits, allow as i64, deny as i64);
        }
        let rows: Vec<(i32, i32)> = sqlx::query_as(
            "SELECT o.allow, o.deny
               FROM guild_member_roles mr
               JOIN guild_roles r ON r.id = mr.role_id AND r.guild_id = mr.guild_id
               JOIN channel_overrides o ON o.channel_id = $3 AND o.role_id = mr.role_id
              WHERE mr.guild_id = $1 AND mr.user_id = $2
              ORDER BY r.position ASC, r.created_at ASC",
        )
        .bind(&guild_id)
        .bind(user_id)
        .bind(room_id)
        .fetch_all(&mut *tx)
        .await?;
        for (allow, deny) in rows {
            bits = apply_bits(bits, allow as i64, deny as i64);
        }
        bits
    };
    if bits & VIEW_CHANNEL_BIT == 0 {
        return Ok(None);
    }
    let timeout: Option<i64> =
        sqlx::query_scalar("SELECT until FROM guild_timeouts WHERE guild_id = $1 AND user_id = $2")
            .bind(&guild_id)
            .bind(user_id)
            .fetch_optional(&mut *tx)
            .await?;
    if timeout.unwrap_or(0) > now_ms() as i64 {
        return Ok(None);
    }
    let is_stage = channel_type == "stage";
    Ok(Some(VoiceAccess {
        cap: if is_stage {
            MAX_STAGE_PARTICIPANTS
        } else {
            MAX_PARTICIPANTS
        },
        is_stage,
        dm: None,
        member_ids: Vec::new(),
    }))
}

// ---------------------------------------------------------------------------
// Audiences and call state
// ---------------------------------------------------------------------------

async fn guild_members_who_see(
    pool: &PgPool,
    guild_id: &str,
    channel_id: &str,
) -> Result<Vec<String>, sqlx::Error> {
    let members: Vec<String> =
        sqlx::query_scalar("SELECT user_id FROM guild_members WHERE guild_id = $1")
            .bind(guild_id)
            .fetch_all(pool)
            .await?;
    let mut allowed = Vec::new();
    for member in members {
        if fresh_channel_view(pool, channel_id, guild_id, &member)
            .await
            .unwrap_or(false)
        {
            allowed.push(member);
        }
    }
    Ok(allowed)
}

async fn announce(
    pool: &PgPool,
    hub: &Hub,
    room_id: &str,
    payload: &Value,
    except_user_id: Option<&str>,
) {
    if let Some(dm_id) = room_id.strip_prefix("dm:") {
        let Ok(Some(dm)) = dm_by_id(pool, dm_id).await else {
            return;
        };
        let Ok(ids) = dm_member_ids(pool, &dm.id).await else {
            return;
        };
        for id in ids {
            if Some(id.as_str()) != except_user_id {
                hub.send_to_user(&id, payload);
            }
        }
        return;
    }
    if let Some(hangout_id) = room_id.strip_prefix("hangout:") {
        let actor = payload
            .get("userId")
            .and_then(Value::as_str)
            .or(except_user_id)
            .unwrap_or("")
            .to_string();
        let rows: Vec<(String,)> = if actor.is_empty() {
            sqlx::query_as("SELECT user_id FROM hangout_members WHERE hangout_id = $1")
                .bind(hangout_id)
                .fetch_all(pool)
                .await
                .unwrap_or_default()
        } else {
            sqlx::query_as(
                "SELECT hm.user_id FROM hangout_members hm
                  WHERE hm.hangout_id = $1
                    AND NOT EXISTS (
                      SELECT 1 FROM blocks b
                       WHERE (b.blocker_id = $2 AND b.blocked_id = hm.user_id)
                          OR (b.blocker_id = hm.user_id AND b.blocked_id = $2)
                    )",
            )
            .bind(hangout_id)
            .bind(&actor)
            .fetch_all(pool)
            .await
            .unwrap_or_default()
        };
        for (id,) in rows {
            if Some(id.as_str()) != except_user_id {
                hub.send_to_user(&id, payload);
            }
        }
        return;
    }
    let Ok(Some((guild_id, _))) = channel_voice_row(pool, room_id).await else {
        return;
    };
    if let Ok(allowed) = guild_members_who_see(pool, &guild_id, room_id).await {
        let ids: Vec<String> = allowed
            .into_iter()
            .filter(|id| Some(id.as_str()) != except_user_id)
            .collect();
        hub.send_to_users(&ids, payload);
    }
}

async fn end_call_if_empty(pool: &PgPool, hub: &Hub, room_id: &str, left_on_purpose: bool) {
    let Some(dm_id) = room_id.strip_prefix("dm:") else {
        return;
    };
    let Ok(Some(dm)) = dm_by_id(pool, dm_id).await else {
        return;
    };
    // A group call stays open while anyone is in the room. A one to one call
    // ends for both when either person deliberately leaves, so the other is not
    // left in it alone. A dropped socket keeps the room while the other person
    // is still there, so a reconnect inside the grace window can rejoin.
    let present = hub.voice_members_all(room_id).await.len();
    let keep_open = if dm.is_group {
        present > 0
    } else if left_on_purpose {
        present > 1
    } else {
        present > 0
    };
    if keep_open {
        return;
    }
    let Ok(ids) = dm_member_ids(pool, &dm.id).await else {
        return;
    };
    let payload = json!({ "type": "dm:call-end", "dmId": dm.id });
    for id in ids {
        hub.send_to_user(&id, &payload);
    }
}

async fn sync_call_active(pool: &PgPool, hub: &Hub, room_id: &str) {
    let Some(dm_id) = room_id.strip_prefix("dm:") else {
        return;
    };
    let Ok(Some(dm)) = dm_by_id(pool, dm_id).await else {
        return;
    };
    if !dm.is_group {
        return;
    }
    let count = hub.voice_members_all(room_id).await.len();
    let payload = json!({
        "type": "dm:call-active",
        "dmId": dm.id,
        "channelId": room_id,
        "active": count > 0,
        "count": count,
    });
    if let Ok(ids) = dm_member_ids(pool, &dm.id).await {
        for id in ids {
            hub.send_to_user(&id, &payload);
        }
    }
}

async fn ring_call_targets(
    state: &RealtimeState,
    room_id: &str,
    dm: &DmRow,
    targets: &[String],
    caller: &AuthUser,
) {
    let Some(pool) = state.db.clone() else {
        return;
    };
    let hub = state.hub.clone();
    let statuses: Vec<(String, String)> = if targets.is_empty() {
        Vec::new()
    } else {
        sqlx::query_as("SELECT id, status FROM users WHERE id = ANY($1::text[])")
            .bind(targets)
            .fetch_all(&pool)
            .await
            .unwrap_or_default()
    };
    let status_of = |id: &str| {
        statuses
            .iter()
            .find(|(target, _)| target == id)
            .map(|(_, status)| status.as_str())
    };
    // Group calls respect Do Not Disturb. A direct call always rings the one
    // person it is for, even when their status is Do Not Disturb.
    let quiet_dnd = dm.is_group;
    let at = now_ms();
    for target_id in targets {
        if quiet_dnd && status_of(target_id) == Some("dnd") {
            continue;
        }
        let event = json!({
            "type": "dm:call",
            "dmId": dm.id,
            "channelId": room_id,
            "group": dm.is_group,
            "from": {
                "id": caller.id,
                "displayName": caller.display_name,
                "avatarUrl": caller.avatar_url,
                "avatarColor": caller.avatar_color,
            },
            "at": at,
        });
        hub.send_to_user(target_id, &event);
        // A closed tab or phone still rings. A tab with an open socket
        // already shows the call card, so it does not get a second alert.
        if !hub.has_sockets(target_id) {
            let caller_name = if caller.display_name.is_empty() {
                caller.username.clone()
            } else {
                caller.display_name.clone()
            };
            hub.voice().notify_ring_push(RingPushNotice {
                user_id: target_id.clone(),
                title: "Incoming call".to_string(),
                body: format!("{caller_name} is calling you"),
                url: format!("/dm/{}", dm.id),
                tag: format!("call-{}", dm.id),
            });
        }
    }
    if targets.is_empty() {
        return;
    }
    let dm_id = dm.id.clone();
    let is_group = dm.is_group;
    let targets: Vec<String> = targets.to_vec();
    let caller_id = caller.id.clone();
    let ring_joined_at = hub
        .voice()
        .seat(room_id, &caller_id)
        .map(|seat| seat.joined_at)
        .unwrap_or(0);
    let room_id = room_id.to_string();
    let timeout_ms = state.ring_timeout_ms();
    let caller_view = RingCallerView::from_auth(caller);
    let ring_token = RING_TOKEN.fetch_add(1, Ordering::Relaxed);
    let ring_key = format!("{room_id}:{caller_id}");
    let task_ring_key = ring_key.clone();
    let task_room = room_id.clone();
    let task_dm = dm.clone();
    let task_targets = targets.clone();
    let task_caller_id = caller_id.clone();
    let task_caller = caller_view.clone();
    let task_pool = pool.clone();
    let task_hub = hub.clone();
    let task = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(timeout_ms)).await;
        if let Ok(mut rings) = active_rings().lock() {
            if rings
                .get(&task_ring_key)
                .is_some_and(|entry| entry.token == ring_token)
            {
                rings.remove(&task_ring_key);
            }
        }
        let present = task_hub.voice_members_all(&task_room).await;
        if present.is_empty() {
            return;
        }
        if ring_joined_at > 0 {
            let caller_now = task_hub
                .voice()
                .seat(&task_room, &task_caller_id)
                .map(|seat| seat.joined_at);
            if caller_now != Some(ring_joined_at) {
                return;
            }
        }
        let still_there: HashSet<&str> = present.iter().map(String::as_str).collect();
        let absent: Vec<String> = task_targets
            .iter()
            .filter(|id| !still_there.contains(id.as_str()))
            .cloned()
            .collect();
        if absent.is_empty() {
            return;
        }
        // A target who joined earlier answered the call. A socket drop after
        // the answer is not a missed call and must not end it as a timeout.
        let unanswered = unanswered_targets(&task_pool, &task_room, &absent).await;
        if unanswered.is_empty() {
            return;
        }
        record_missed_calls(
            &task_pool,
            &task_hub,
            &task_dm,
            &unanswered,
            &task_caller,
            ring_joined_at,
        )
        .await;
        if !is_group {
            let mut recipients: HashSet<String> =
                sqlx::query_scalar("SELECT user_id FROM dm_members WHERE dm_id = $1")
                    .bind(&dm_id)
                    .fetch_all(&task_pool)
                    .await
                    .unwrap_or_default()
                    .into_iter()
                    .collect();
            if let Ok(Some(dm_row)) = dm_by_id(&task_pool, &dm_id).await {
                if let Some(id) = dm_row.user_a {
                    recipients.insert(id);
                }
                if let Some(id) = dm_row.user_b {
                    recipients.insert(id);
                }
            }
            let end = json!({ "type": "dm:call-end", "dmId": dm_id, "timeout": true });
            for recipient in recipients {
                task_hub.send_to_user(&recipient, &end);
            }
        }
    });
    let abort = task.abort_handle();
    active_rings()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(
            ring_key,
            ActiveRing {
                token: ring_token,
                answered: false,
                targets,
                since: ring_joined_at,
                abort,
            },
        );
}

// ---------------------------------------------------------------------------
// Frame handlers
// ---------------------------------------------------------------------------

fn js_string(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Bool(flag)) => flag.to_string(),
        Some(Value::Number(number)) => number.to_string(),
        Some(other) => other.to_string(),
    }
}

fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(flag)) => *flag,
        Some(Value::Number(number)) => number.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        Some(Value::String(text)) => !text.is_empty(),
        Some(Value::Array(items)) => !items.is_empty(),
        Some(Value::Object(map)) => !map.is_empty(),
    }
}

async fn voice_error(hub: &Hub, user_id: &str, message: &str) {
    hub.send_to_user(
        user_id,
        &json!({ "type": "voice:error", "message": message }),
    );
}

async fn stage_error(hub: &Hub, user_id: &str, message: &str) {
    hub.send_to_user(
        user_id,
        &json!({ "type": "voice:stage-error", "message": message }),
    );
}

/// Handles one voice/call frame. Returns direct replies (normally empty:
/// events go through the shared hub, matching Node `sendToUser`).
pub(crate) async fn handle_frame(
    state: &RealtimeState,
    auth: &AuthUser,
    message: &Value,
    frame_type: &str,
) -> Vec<Value> {
    let Some(pool) = state.db.as_ref() else {
        return Vec::new();
    };
    match frame_type {
        "voice:join" => voice_join(state, pool, auth, message).await,
        "voice:leave" => voice_leave(state, pool, auth, message).await,
        "voice:state" => voice_state(state, pool, auth, message).await,
        "voice:soundboard" => voice_soundboard(state, pool, auth, message).await,
        "voice:stage" => {
            let room_id = js_string(message.get("channelId"));
            let lock = state.stage_lock_for(&room_id);
            let _guard = lock.lock().await;
            voice_stage(state, pool, auth, message).await
        }
        "rtc" => voice_rtc(state, pool, auth, message).await,
        _ => Vec::new(),
    }
}

/// Takes the same per-user and per-room advisory locks Node `admitVoice`
/// takes, so two machines cannot both install the last open seat.
async fn lock_voice_admission<'a>(
    pool: &'a PgPool,
    room_id: &str,
    user_id: &str,
) -> Result<sqlx::Transaction<'a, sqlx::Postgres>, sqlx::Error> {
    let mut tx = pool.begin().await?;
    sqlx::query("SET LOCAL lock_timeout = '5s'")
        .execute(&mut *tx)
        .await?;
    sqlx::query("SET LOCAL statement_timeout = '8s'")
        .execute(&mut *tx)
        .await?;
    sqlx::query("SET LOCAL idle_in_transaction_session_timeout = '10s'")
        .execute(&mut *tx)
        .await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('cove:voice-user:' || $1, 0))")
        .bind(user_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('cove:voice:' || $1, 0))")
        .bind(room_id)
        .execute(&mut *tx)
        .await?;
    Ok(tx)
}

async fn voice_join(
    state: &RealtimeState,
    pool: &PgPool,
    auth: &AuthUser,
    message: &Value,
) -> Vec<Value> {
    let hub = &state.hub;
    let user_id = &auth.id;
    let room_id = js_string(message.get("channelId"));
    if !state.limits.take(
        &format!("voice-join:{user_id}"),
        15,
        crate::MESSAGE_WINDOW_MS,
        now_ms(),
    ) {
        voice_error(hub, user_id, "Too many voice joins. Wait a moment.").await;
        return Vec::new();
    }
    if let Ok(Some((guild_id, _))) = channel_voice_row(pool, &room_id).await {
        if crate::needs_screening(pool, &guild_id, user_id)
            .await
            .unwrap_or(false)
        {
            voice_error(
                hub,
                user_id,
                "Accept the server rules before joining voice.",
            )
            .await;
            return Vec::new();
        }
        if member_timed_out_now(pool, &guild_id, user_id)
            .await
            .unwrap_or(false)
        {
            voice_error(hub, user_id, "You are timed out in this server.").await;
            return Vec::new();
        }
    }
    // Capture old local seats before waiting for the admission lock. A later
    // concurrent join on this machine must not be mistaken for an old seat.
    let prior_local_seats: Vec<(String, u64)> = hub
        .voice()
        .snapshot(true)
        .into_iter()
        .filter_map(|entry| {
            let entry_user = entry.get("userId").and_then(Value::as_str)?;
            let entry_channel = entry.get("channelId").and_then(Value::as_str)?;
            if entry_user == user_id && entry_channel != room_id {
                Some((
                    entry_channel.to_string(),
                    entry.get("joinedAt").and_then(Value::as_u64).unwrap_or(0),
                ))
            } else {
                None
            }
        })
        .collect();

    let mut tx = match lock_voice_admission(pool, &room_id, user_id).await {
        Ok(tx) => tx,
        Err(error) => {
            tracing::warn!(%error, "voice admission lock failed");
            voice_error(hub, user_id, "Voice is temporarily unavailable. Try again.").await;
            return Vec::new();
        }
    };
    // Re-read access on the transaction connection after taking the advisory
    // locks. A removal, block or timeout that committed while this join waited
    // must take effect, without needing a second pool connection.
    let access = match fresh_room_access_tx(&mut tx, &room_id, user_id).await {
        Ok(Some(access)) => access,
        Ok(None) => {
            let _ = tx.rollback().await;
            if room_id.starts_with("dm:") {
                voice_error(hub, user_id, "That call is not yours to join.").await;
            }
            return Vec::new();
        }
        Err(error) => {
            let _ = tx.rollback().await;
            tracing::warn!(%error, "voice admission lookup failed");
            voice_error(hub, user_id, "Voice is temporarily unavailable. Try again.").await;
            return Vec::new();
        }
    };
    // Fresh peer seats: a missing or malformed answer fails closed, because a
    // cached answer cannot safely decide the last open seat.
    let remote = match hub.bus().fresh_peer_members(&room_id, user_id).await {
        Some(remote) => remote,
        None => {
            let _ = tx.rollback().await;
            voice_error(hub, user_id, "Voice is temporarily unavailable. Try again.").await;
            return Vec::new();
        }
    };
    let mut admission_members: Vec<String> = Vec::new();
    let mut seen_members: HashSet<String> = HashSet::new();
    for id in hub
        .voice()
        .room_members(&room_id)
        .into_iter()
        .chain(remote.target.iter().cloned())
    {
        if seen_members.insert(id.clone()) {
            admission_members.push(id);
        }
    }
    let existing = admission_members
        .iter()
        .filter(|id| id.as_str() != user_id)
        .count();
    if existing >= access.cap {
        let _ = tx.rollback().await;
        let message = if let Some(dm) = &access.dm {
            if dm.is_group {
                "That call is full."
            } else {
                "That call already has two people."
            }
        } else if access.is_stage {
            "That stage is full."
        } else {
            "That voice room is full (8 people)."
        };
        voice_error(hub, user_id, message).await;
        return Vec::new();
    }

    let is_stage = access.is_stage;
    let mut stage_role: Option<String> = None;
    let mut join_muted = truthy(message.get("muted"));
    if is_stage {
        let first_speaker = existing == 0;
        stage_role = Some(if first_speaker { "speaker" } else { "listener" }.to_string());
        if !first_speaker {
            join_muted = true;
        }
    }
    let deafened = truthy(message.get("deafened"));
    let joined_at = now_ms();
    let previous_seat = hub.voice().seat(&room_id, user_id);
    let seat = Seat {
        muted: join_muted,
        deafened,
        joined_at,
        stage_role: stage_role.clone(),
        hand_raised: false,
        hand_raised_at: None,
    };
    hub.voice().join(&room_id, user_id, seat);
    let installed_seat = hub.voice().seat(&room_id, user_id);
    // Install the seat before COMMIT while the advisory locks are held, so the
    // next join in another region sees it in `/internal/voice`.
    if let Err(error) = tx.commit().await {
        if hub.voice().seat(&room_id, user_id).is_some()
            && hub.voice().seat(&room_id, user_id) == installed_seat
        {
            if let Some(previous) = previous_seat {
                hub.voice().join(&room_id, user_id, previous);
            } else {
                hub.voice().leave(&room_id, user_id);
            }
        }
        hub.bus().forget_remote_voice();
        tracing::warn!(%error, "voice admission commit failed");
        voice_error(hub, user_id, "Voice is temporarily unavailable. Try again.").await;
        return Vec::new();
    }
    hub.bus().forget_remote_voice();

    if !hub
        .voice()
        .room_members(&room_id)
        .iter()
        .any(|id| id == user_id)
        || !hub.has_sockets(user_id)
    {
        if !hub.has_sockets(user_id) {
            hub.voice().leave(&room_id, user_id);
            hub.bus().forget_remote_voice();
        }
        return Vec::new();
    }

    let mut removed_old_rooms = Vec::new();
    for (old_room, max_joined_at) in prior_local_seats {
        let Some(old_seat) = hub.voice().seat(&old_room, user_id) else {
            continue;
        };
        if max_joined_at > 0 && old_seat.joined_at > max_joined_at {
            continue;
        }
        if hub.voice().leave(&old_room, user_id) {
            hub.voice().notify_seat_leave(&old_room, user_id);
            removed_old_rooms.push(old_room);
        }
    }
    if !remote.old_seats.is_empty() {
        let seats: Vec<Value> = remote
            .old_seats
            .iter()
            .map(|(old_room, max)| {
                json!({ "roomId": old_room, "userId": user_id, "maxJoinedAt": max })
            })
            .collect();
        let response = hub
            .bus()
            .post_every_peer(
                "/internal/evict-voice-seats",
                &json!({ "seats": seats }),
                1_500,
                1,
            )
            .await;
        for result in response.results {
            if result.ok {
                removed_old_rooms.extend(result.removed);
            }
        }
        hub.bus().forget_remote_voice();
    }
    let mut old_rooms: Vec<String> = Vec::new();
    for room in removed_old_rooms {
        if !old_rooms.contains(&room) {
            old_rooms.push(room);
        }
    }
    for old_room in old_rooms {
        announce(
            pool,
            hub,
            &old_room,
            &json!({ "type": "voice:leave", "channelId": old_room, "userId": user_id }),
            None,
        )
        .await;
        end_call_if_empty(pool, hub, &old_room, true).await;
        sync_call_active(pool, hub, &old_room).await;
    }

    if !hub
        .voice()
        .room_members(&room_id)
        .iter()
        .any(|id| id == user_id)
        || !hub.has_sockets(user_id)
    {
        return Vec::new();
    }
    // Record the join before anyone else hears about it, so a quick hang-up or
    // timeout on another machine already sees the shared answer proof.
    if access.dm.is_some() {
        let joined_at = hub
            .voice()
            .seat(&room_id, user_id)
            .map(|seat| seat.joined_at)
            .unwrap_or_else(now_ms);
        note_dm_call_join(pool, &room_id, user_id, joined_at, existing == 0).await;
        mark_call_answered(&room_id, user_id);
    }
    let peers: Vec<String> = admission_members
        .iter()
        .filter(|id| id.as_str() != user_id)
        .cloned()
        .collect();
    let seat_rows: Vec<Value> = if is_stage {
        hub.voice_snapshot_all(false)
            .await
            .into_iter()
            .filter(|entry| {
                entry.get("channelId").and_then(Value::as_str) == Some(room_id.as_str())
                    && entry.get("userId").and_then(Value::as_str) != Some(user_id.as_str())
            })
            .filter_map(|entry| {
                Some(json!({
                    "userId": entry.get("userId")?.clone(),
                    "muted": entry.get("muted")?.clone(),
                    "deafened": entry.get("deafened")?.clone(),
                    "stageRole": entry.get("stageRole")?.clone(),
                    "handRaised": entry.get("handRaised")?.clone(),
                    "handRaisedAt": entry.get("handRaisedAt")?.clone(),
                }))
            })
            .collect()
    } else {
        Vec::new()
    };
    hub.send_to_user(
        user_id,
        &json!({
            "type": "voice:joined",
            "channelId": room_id,
            "peers": peers,
            "stageRole": stage_role,
            "seats": seat_rows,
        }),
    );
    announce(
        pool,
        hub,
        &room_id,
        &json!({
            "type": "voice:join",
            "channelId": room_id,
            "userId": user_id,
            "muted": join_muted,
            "deafened": deafened,
            "stageRole": stage_role,
            "handRaised": false,
            "handRaisedAt": null,
        }),
        Some(user_id),
    )
    .await;

    sync_call_active(pool, hub, &room_id).await;
    if let Some(dm) = access.dm {
        let room_now = hub.voice_members_all(&room_id).await;
        let targets: Vec<String> = if dm.is_group {
            if existing == 0 {
                access
                    .member_ids
                    .iter()
                    .filter(|id| id.as_str() != user_id && !room_now.contains(id))
                    .cloned()
                    .collect()
            } else {
                Vec::new()
            }
        } else {
            dm.other_member(user_id)
                .filter(|id| id != user_id && !room_now.contains(id))
                .into_iter()
                .collect()
        };
        if !targets.is_empty() {
            ring_call_targets(state, &room_id, &dm, &targets, auth).await;
        }
    }
    Vec::new()
}

async fn voice_leave(
    state: &RealtimeState,
    pool: &PgPool,
    auth: &AuthUser,
    message: &Value,
) -> Vec<Value> {
    let hub = &state.hub;
    let room_id = js_string(message.get("channelId"));
    let present = hub.voice_members_all(&room_id).await;
    if !present.contains(&auth.id) {
        return Vec::new();
    }
    if let Some(context) = room_context(pool, &room_id, &auth.id).await {
        if !context.timeout {
            if let Some(dm) = &context.dm {
                let caller = RingCallerView::from_auth(auth);
                cancel_ring_on_leave(pool, hub, &room_id, dm, &caller, &present).await;
            }
        }
    }
    if hub.voice().leave(&room_id, &auth.id) {
        hub.voice().notify_seat_leave(&room_id, &auth.id);
    }
    hub.bus().forget_remote_voice();
    announce(
        pool,
        hub,
        &room_id,
        &json!({ "type": "voice:leave", "channelId": room_id, "userId": auth.id }),
        None,
    )
    .await;
    end_call_if_empty(pool, hub, &room_id, true).await;
    sync_call_active(pool, hub, &room_id).await;
    Vec::new()
}

async fn voice_state(
    state: &RealtimeState,
    pool: &PgPool,
    auth: &AuthUser,
    message: &Value,
) -> Vec<Value> {
    let hub = &state.hub;
    let room_id = js_string(message.get("channelId"));
    let Some(context) = room_context(pool, &room_id, &auth.id).await else {
        return Vec::new();
    };
    if context.timeout {
        return Vec::new();
    }
    if !hub.voice_members_all(&room_id).await.contains(&auth.id) {
        return Vec::new();
    }
    let mut muted_patch = message.get("muted").and_then(Value::as_bool);
    let deafened_patch = message.get("deafened").and_then(Value::as_bool);
    if muted_patch == Some(false) {
        let role = match hub.voice().seat(&room_id, &auth.id) {
            Some(local) => local.stage_role,
            None => hub
                .voice_snapshot_all(false)
                .await
                .into_iter()
                .find(|entry| {
                    entry.get("channelId").and_then(Value::as_str) == Some(room_id.as_str())
                        && entry.get("userId").and_then(Value::as_str) == Some(auth.id.as_str())
                })
                .and_then(|entry| {
                    entry
                        .get("stageRole")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                }),
        };
        if role.as_deref() == Some("listener") {
            muted_patch = Some(true);
        }
    }
    if muted_patch.is_none() && deafened_patch.is_none() {
        return Vec::new();
    }
    hub.voice().update(&room_id, &auth.id, |seat| {
        if let Some(muted) = muted_patch {
            seat.muted = muted;
        }
        if let Some(deafened) = deafened_patch {
            seat.deafened = deafened;
        }
    });
    let mut payload = json!({
        "type": "voice:state",
        "channelId": room_id,
        "userId": auth.id,
    });
    if let Some(object) = payload.as_object_mut() {
        if let Some(muted) = muted_patch {
            object.insert("muted".to_string(), json!(muted));
        }
        if let Some(deafened) = deafened_patch {
            object.insert("deafened".to_string(), json!(deafened));
        }
    }
    announce(pool, hub, &room_id, &payload, Some(&auth.id)).await;
    Vec::new()
}

async fn voice_soundboard(
    state: &RealtimeState,
    pool: &PgPool,
    auth: &AuthUser,
    message: &Value,
) -> Vec<Value> {
    let hub = &state.hub;
    let user_id = &auth.id;
    let room_id = js_string(message.get("channelId"));
    let sound_id = js_string(message.get("soundId"));
    if room_id.is_empty() || sound_id.is_empty() {
        return Vec::new();
    }
    let Some(context) = room_context(pool, &room_id, user_id).await else {
        return Vec::new();
    };
    if context.timeout {
        return Vec::new();
    }
    let board_error =
        |message: &'static str| json!({ "type": "voice:soundboard-error", "message": message });
    let channel = match channel_voice_row(pool, &room_id).await {
        Ok(Some(channel)) => channel,
        _ => {
            hub.send_to_user(
                user_id,
                &board_error("The soundboard only works in server voice rooms and stages."),
            );
            return Vec::new();
        }
    };
    let members = hub.voice_members_all(&room_id).await;
    if !members.contains(user_id) {
        hub.send_to_user(user_id, &board_error("Join the voice room first."));
        return Vec::new();
    }
    let sound: Option<(String, String, String)> = sqlx::query_as(
        "SELECT id, name, media_id FROM guild_sounds WHERE id = $1 AND guild_id = $2",
    )
    .bind(&sound_id)
    .bind(&channel.0)
    .fetch_optional(pool)
    .await
    .ok()
    .flatten();
    let Some((id, name, media_id)) = sound else {
        hub.send_to_user(user_id, &board_error("That sound was removed."));
        return Vec::new();
    };
    if !state
        .limits
        .take(&format!("soundboard:{user_id}"), 1, 1500, now_ms())
    {
        return Vec::new();
    }
    let _ = sqlx::query("UPDATE guild_sounds SET uses = uses + 1 WHERE id = $1")
        .bind(&id)
        .execute(pool)
        .await;
    let user_name = if auth.display_name.is_empty() {
        if auth.username.is_empty() {
            "Someone".to_string()
        } else {
            auth.username.clone()
        }
    } else {
        auth.display_name.clone()
    };
    let payload = json!({
        "type": "voice:soundboard",
        "channelId": room_id,
        "userId": user_id,
        "userName": user_name,
        "sound": { "id": id, "name": name, "url": format!("/api/media/{media_id}") },
    });
    hub.send_to_users(&members, &payload);
    Vec::new()
}

fn apply_seat_patch(seat: &mut Seat, patch: &Value) {
    if let Some(role) = patch.get("stageRole").and_then(Value::as_str) {
        seat.stage_role = Some(role.to_string());
    }
    if let Some(raised) = patch.get("handRaised").and_then(Value::as_bool) {
        seat.hand_raised = raised;
    }
    if let Some(at) = patch.get("handRaisedAt") {
        if at.is_null() {
            seat.hand_raised_at = None;
        } else if let Some(ms) = at.as_u64() {
            seat.hand_raised_at = Some(ms);
        }
    }
    if let Some(muted) = patch.get("muted").and_then(Value::as_bool) {
        seat.muted = muted;
    }
}

/// Changes one seat here, or on the peer that holds it. Returns false when a
/// peer could not be reached or did not hold that seat, so the caller does not
/// announce a change that never happened.
async fn patch_seat(hub: &Hub, room_id: &str, target_id: &str, patch: Value) -> bool {
    if hub
        .voice()
        .room_members(room_id)
        .iter()
        .any(|id| id == target_id)
    {
        hub.voice().update(room_id, target_id, |seat| {
            apply_seat_patch(seat, &patch);
        });
        hub.bus().forget_remote_voice();
        return true;
    }
    let response = hub
        .bus()
        .post_every_peer(
            "/internal/voice-stage",
            &json!({ "channelId": room_id, "userId": target_id, "patch": patch }),
            1_500,
            1,
        )
        .await;
    hub.bus().forget_remote_voice();
    if response.results.is_empty() {
        return true;
    }
    let mut applied = false;
    for result in response.results {
        if !result.ok {
            return false;
        }
        if result
            .data
            .as_ref()
            .and_then(|data| data.get("ok"))
            .and_then(Value::as_bool)
            == Some(true)
        {
            applied = true;
        }
    }
    applied
}

async fn voice_stage(
    state: &RealtimeState,
    pool: &PgPool,
    auth: &AuthUser,
    message: &Value,
) -> Vec<Value> {
    let hub = &state.hub;
    let user_id = &auth.id;
    let room_id = js_string(message.get("channelId"));
    let action = js_string(message.get("action"));
    if room_id.is_empty() {
        return Vec::new();
    }
    let channel = match sqlx::query_as::<_, (String, String)>(
        "SELECT guild_id, type FROM channels WHERE id = $1",
    )
    .bind(&room_id)
    .fetch_optional(pool)
    .await
    {
        Ok(Some((guild_id, channel_type))) if channel_type == "stage" => (guild_id, channel_type),
        _ => {
            stage_error(hub, user_id, "That action only works in a stage channel.").await;
            return Vec::new();
        }
    };
    // A seat may have changed on another machine a moment ago. Drop the short
    // peer voice cache so a quick invite sees the listener who just joined.
    hub.bus().forget_remote_voice();
    let members = hub.voice_members_all(&room_id).await;
    if !members.contains(user_id) {
        stage_error(hub, user_id, "Join the stage first.").await;
        return Vec::new();
    }
    let Some(context) = room_context(pool, &room_id, user_id).await else {
        return Vec::new();
    };
    if context.timeout {
        return Vec::new();
    }
    if action == "hand" {
        let (own_role, own_raised, own_at) = match hub.voice().seat(&room_id, user_id) {
            Some(own) => (own.stage_role, own.hand_raised, own.hand_raised_at),
            None => {
                let seats = hub.voice_snapshot_all(false).await;
                let Some(entry) = seats.iter().find(|entry| {
                    entry.get("channelId").and_then(Value::as_str) == Some(room_id.as_str())
                        && entry.get("userId").and_then(Value::as_str) == Some(user_id.as_str())
                }) else {
                    return Vec::new();
                };
                (
                    entry
                        .get("stageRole")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    entry
                        .get("handRaised")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                    entry.get("handRaisedAt").and_then(Value::as_u64),
                )
            }
        };
        if own_role.as_deref().unwrap_or("listener") != "listener" {
            return Vec::new();
        }
        let raise = message.get("raise") != Some(&Value::Bool(false));
        let hand_at = if raise {
            match (own_raised, own_at) {
                (true, Some(at)) => Some(at),
                _ => Some(now_ms()),
            }
        } else {
            None
        };
        if !patch_seat(
            hub,
            &room_id,
            user_id,
            json!({ "handRaised": raise, "handRaisedAt": hand_at }),
        )
        .await
        {
            return Vec::new();
        }
        announce(
            pool,
            hub,
            &room_id,
            &json!({
                "type": "voice:stage",
                "channelId": room_id,
                "userId": user_id,
                "stageRole": "listener",
                "handRaised": raise,
                "handRaisedAt": hand_at,
            }),
            None,
        )
        .await;
        return Vec::new();
    }
    if action != "invite" && action != "audience" {
        return Vec::new();
    }
    if !can_manage_channels(pool, &room_id, &channel.0, user_id)
        .await
        .unwrap_or(false)
    {
        stage_error(hub, user_id, "Only moderators can move people on stage.").await;
        return Vec::new();
    }
    let target_id = js_string(message.get("targetId"));
    if target_id.is_empty() || !members.contains(&target_id) {
        stage_error(hub, user_id, "That person is not on stage.").await;
        return Vec::new();
    }
    let seats = hub.voice_snapshot_all(false).await;
    let in_stage: Vec<&Value> = seats
        .iter()
        .filter(|entry| entry.get("channelId").and_then(Value::as_str) == Some(room_id.as_str()))
        .collect();
    let Some(target) = in_stage
        .iter()
        .find(|entry| entry.get("userId").and_then(Value::as_str) == Some(target_id.as_str()))
    else {
        stage_error(hub, user_id, "That person is not on stage.").await;
        return Vec::new();
    };
    let target_role = target
        .get("stageRole")
        .and_then(Value::as_str)
        .unwrap_or("listener");
    if action == "invite" {
        if target_role == "speaker" {
            return Vec::new();
        }
        let speakers = in_stage
            .iter()
            .filter(|entry| entry.get("stageRole").and_then(Value::as_str) == Some("speaker"))
            .count();
        if speakers >= MAX_STAGE_SPEAKERS {
            stage_error(hub, user_id, "A stage can have up to 8 speakers.").await;
            return Vec::new();
        }
        if !patch_seat(
            hub,
            &room_id,
            &target_id,
            json!({ "stageRole": "speaker", "handRaised": false, "handRaisedAt": null }),
        )
        .await
        {
            stage_error(hub, user_id, "That person is no longer on stage.").await;
            return Vec::new();
        }
        announce(
            pool,
            hub,
            &room_id,
            &json!({
                "type": "voice:stage",
                "channelId": room_id,
                "userId": target_id,
                "stageRole": "speaker",
                "handRaised": false,
                "handRaisedAt": null,
            }),
            None,
        )
        .await;
        hub.voice().notify_stage_role(&room_id, &target_id, true);
        return Vec::new();
    }
    if target_role != "speaker" {
        return Vec::new();
    }
    if !patch_seat(
        hub,
        &room_id,
        &target_id,
        json!({ "stageRole": "listener", "handRaised": false, "handRaisedAt": null, "muted": true }),
    )
    .await
    {
        stage_error(hub, user_id, "That person is no longer on stage.").await;
        return Vec::new();
    }
    announce(
        pool,
        hub,
        &room_id,
        &json!({
            "type": "voice:stage",
            "channelId": room_id,
            "userId": target_id,
            "stageRole": "listener",
            "handRaised": false,
            "handRaisedAt": null,
            "muted": true,
        }),
        None,
    )
    .await;
    hub.voice().notify_stage_role(&room_id, &target_id, false);
    Vec::new()
}

async fn voice_rtc(
    state: &RealtimeState,
    pool: &PgPool,
    auth: &AuthUser,
    message: &Value,
) -> Vec<Value> {
    let hub = &state.hub;
    let to = js_string(message.get("to"));
    let room_id = js_string(message.get("channelId"));
    let Some(data) = message.get("data") else {
        return Vec::new();
    };
    if to.is_empty() || room_id.is_empty() || !truthy(Some(data)) {
        return Vec::new();
    }
    let Some(mine) = room_context(pool, &room_id, &auth.id).await else {
        return Vec::new();
    };
    let Some(theirs) = room_context(pool, &room_id, &to).await else {
        return Vec::new();
    };
    if mine.timeout || theirs.timeout {
        return Vec::new();
    }
    let members = hub.voice_members_all(&room_id).await;
    if !members.contains(&auth.id) || !members.contains(&to) {
        return Vec::new();
    }
    hub.send_to_user(
        &to,
        &json!({
            "type": "rtc",
            "from": auth.id,
            "channelId": room_id,
            "data": data,
        }),
    );
    Vec::new()
}

/// Node close cleanup: `leaveAllRooms`, then announce and update call state.
pub(crate) async fn leave_all_on_close(state: &RealtimeState, auth: &AuthUser) {
    let Some(pool) = state.db.as_ref() else {
        return;
    };
    let user_id = auth.id.as_str();
    // A reconnect can register its new socket before this close cleanup runs.
    // Do not clear seats that belong to the newer connection.
    if state.hub.has_sockets(user_id) {
        return;
    }
    // A caller who closes the app is hanging up. Capture the room seats
    // before the sockets leave, so an unanswered call records a missed call.
    let local_dm_rooms: Vec<String> = state
        .hub
        .voice()
        .snapshot(false)
        .into_iter()
        .filter(|entry| {
            entry.get("userId").and_then(Value::as_str) == Some(user_id)
                && entry
                    .get("channelId")
                    .and_then(Value::as_str)
                    .is_some_and(|room| room.starts_with("dm:"))
        })
        .filter_map(|entry| {
            entry
                .get("channelId")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .collect();
    let caller = RingCallerView::from_auth(auth);
    let mut dm_rooms = Vec::new();
    for room_id in local_dm_rooms {
        let present = state.hub.voice_members_all(&room_id).await;
        if let Some(context) = room_context(pool, &room_id, user_id).await {
            if !context.timeout {
                if let Some(dm) = context.dm {
                    dm_rooms.push((room_id, dm, present));
                }
            }
        }
    }
    // Cancel the ring while the caller's seat is still present, so the
    // fallback window can read its joined time even when the timer runs elsewhere.
    for (room_id, dm, present) in &dm_rooms {
        cancel_ring_on_leave(pool, &state.hub, room_id, dm, &caller, present).await;
    }
    let left = state.hub.voice().leave_all(user_id);
    if !left.is_empty() {
        state.hub.bus().forget_remote_voice();
    }
    for room_id in left {
        state.hub.voice().notify_seat_leave(&room_id, user_id);
        announce(
            pool,
            &state.hub,
            &room_id,
            &json!({ "type": "voice:leave", "channelId": room_id, "userId": user_id }),
            None,
        )
        .await;
        end_call_if_empty(pool, &state.hub, &room_id, false).await;
        sync_call_active(pool, &state.hub, &room_id).await;
    }
}

/// Voice and stage channels the account may see in one ready snapshot.
async fn visible_voice_channels(pool: &PgPool, user_id: &str) -> HashSet<String> {
    let guilds: Vec<String> =
        sqlx::query_scalar("SELECT guild_id FROM guild_members WHERE user_id = $1")
            .bind(user_id)
            .fetch_all(pool)
            .await
            .unwrap_or_default();
    let mut visible: HashSet<String> = HashSet::new();
    for guild_id in guilds {
        let rows: Vec<String> = sqlx::query_scalar(
            "SELECT id FROM channels WHERE guild_id = $1 AND type IN ('voice', 'stage')",
        )
        .bind(&guild_id)
        .fetch_all(pool)
        .await
        .unwrap_or_default();
        for id in rows {
            if fresh_channel_view(pool, &id, &guild_id, user_id)
                .await
                .unwrap_or(false)
            {
                visible.insert(id);
            }
        }
    }
    visible
}

/// Local seats the account may see in the `ready` frame.
pub(crate) async fn ready_voice_snapshot(pool: &PgPool, hub: &Hub, user_id: &str) -> Vec<Value> {
    let visible = visible_voice_channels(pool, user_id).await;
    hub.voice()
        .snapshot(false)
        .into_iter()
        .filter(|entry| {
            entry
                .get("channelId")
                .and_then(Value::as_str)
                .is_some_and(|id| visible.contains(id))
        })
        .collect()
}

/// Local plus remote seats, filtered to visible channels, for `ready:regions`.
pub(crate) async fn ready_regions_voice_snapshot(
    pool: &PgPool,
    hub: &Hub,
    user_id: &str,
) -> Vec<Value> {
    let visible = visible_voice_channels(pool, user_id).await;
    hub.voice_snapshot_all(false)
        .await
        .into_iter()
        .filter(|entry| {
            entry
                .get("channelId")
                .and_then(Value::as_str)
                .is_some_and(|id| visible.contains(id))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seat_store_tracks_join_update_leave_and_snapshot() {
        let store = VoiceStore::new();
        store.join("c1", "u1", Seat::stage("speaker", false, false, 100));
        store.join("c1", "u2", Seat::stage("listener", true, false, 110));
        store.update("c1", "u2", |seat| {
            seat.hand_raised = true;
            seat.hand_raised_at = Some(120);
        });
        let members = store.room_members("c1");
        assert_eq!(members, vec!["u1".to_string(), "u2".to_string()]);
        let seats = store.seats("c1");
        assert_eq!(seats.len(), 2);
        assert_eq!(seats[0]["stageRole"], "speaker");
        assert_eq!(seats[1]["handRaised"], true);
        assert_eq!(seats[1]["handRaisedAt"], 120);
        assert!(seats[0].get("joinedAt").is_none());
        let with_joined = store.snapshot(true);
        assert_eq!(with_joined[0]["joinedAt"], 100);
        assert!(!store.update("c1", "missing", |_| {}));
        assert!(!store.update("c1", "u3", |_| {}));
        assert!(store.leave("c1", "u1"));
        assert_eq!(store.room_members("c1"), vec!["u2".to_string()]);
        assert!(store.leave("c1", "u2"));
        assert!(store.room_members("c1").is_empty());
        assert!(store.seats("c1").is_empty());
    }

    #[test]
    fn leave_all_and_clear_room_return_left_rooms() {
        let store = VoiceStore::new();
        store.join("c1", "u1", Seat::voice(false, false, 1));
        store.join("c2", "u1", Seat::voice(false, false, 2));
        store.join("c2", "u2", Seat::voice(false, false, 3));
        let mut left = store.leave_all("u1");
        left.sort();
        assert_eq!(left, vec!["c1".to_string(), "c2".to_string()]);
        assert!(store.room_members("c1").is_empty());
        assert_eq!(store.room_members("c2"), vec!["u2".to_string()]);
        assert_eq!(store.clear_room("c2"), vec!["u2".to_string()]);
        assert!(store.room_members("c2").is_empty());
        assert!(store.clear_room("missing").is_empty());
        store.join("c3", "u3", Seat::voice(false, false, 4));
        store.join("c3", "u4", Seat::voice(false, false, 5));
        assert!(store.leave_room("c3", "u3"));
        assert!(!store.leave_room("c3", "u3"));
        assert_eq!(store.room_members("c3"), vec!["u4".to_string()]);
        assert!(store.leave_room("c3", "u4"));
        assert!(store.room_members("c3").is_empty());
    }

    #[test]
    fn seat_leave_hook_receives_leaves_and_can_be_cleared() {
        let store = VoiceStore::new();
        let seen: Arc<Mutex<Vec<(String, String)>>> = Arc::new(Mutex::new(Vec::new()));
        let sink = seen.clone();
        store.set_seat_leave_hook(Some(Arc::new(move |room_id, user_id| {
            sink.lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push((room_id.to_string(), user_id.to_string()));
        })));
        store.notify_seat_leave("channel:c1", "u1");
        assert_eq!(
            seen.lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .as_slice(),
            &[("channel:c1".to_string(), "u1".to_string())]
        );
        store.set_seat_leave_hook(None);
        store.notify_seat_leave("channel:c1", "u2");
        assert_eq!(
            seen.lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .len(),
            1
        );
    }

    #[test]
    fn rejoin_keeps_slot_and_replaces_state() {
        let store = VoiceStore::new();
        store.join("c1", "u1", Seat::stage("speaker", false, false, 1));
        store.join("c1", "u2", Seat::stage("listener", true, false, 2));
        store.join("c1", "u1", Seat::stage("listener", true, false, 3));
        assert_eq!(
            store.room_members("c1"),
            vec!["u1".to_string(), "u2".to_string()]
        );
        let seat = store.seat("c1", "u1").expect("seat");
        assert_eq!(seat.stage_role.as_deref(), Some("listener"));
        assert_eq!(seat.joined_at, 3);
    }

    #[test]
    fn ring_push_hook_receives_notice_and_can_be_cleared() {
        let store = VoiceStore::new();
        let seen: Arc<Mutex<Vec<(String, String, String)>>> = Arc::new(Mutex::new(Vec::new()));
        let sink = seen.clone();
        store.set_ring_push_hook(Some(Arc::new(move |notice| {
            sink.lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push((notice.user_id, notice.title, notice.tag));
        })));
        store.notify_ring_push(RingPushNotice {
            user_id: "u1".into(),
            title: "Incoming call".into(),
            body: "Ada is calling you".into(),
            url: "/dm/d1".into(),
            tag: "call-d1".into(),
        });
        {
            let items = seen.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            assert_eq!(
                items.as_slice(),
                &[(
                    "u1".to_string(),
                    "Incoming call".to_string(),
                    "call-d1".to_string()
                )]
            );
        }
        store.set_ring_push_hook(None);
        store.notify_ring_push(RingPushNotice {
            user_id: "u2".into(),
            title: "Incoming call".into(),
            body: "Ada is calling you".into(),
            url: "/dm/d1".into(),
            tag: "call-d1".into(),
        });
        assert_eq!(
            seen.lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .len(),
            1
        );
    }
}
