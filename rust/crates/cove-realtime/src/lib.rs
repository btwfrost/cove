//! Rust realtime WebSocket gateway slice, ported from the live Node service.
//!
//! This crate starts the Rust replacement for Node `server/realtime.mjs` and
//! `server/realtime/*`: `/ws` upgrade, Origin check, per-IP handshake budget,
//! session cookie and bot token authentication, per-user and per-IP socket
//! caps, the 25-second ping heartbeat with session revalidation, local socket
//! registry and presence, `ready` snapshot, `heartbeat`, `ping`, `status` and
//! `typing` frames, and close cleanup. HTTP routes in `cove-server` broadcast
//! through the same `Hub` (see `cove_server::realtime_bridge`). Voice rooms,
//! stage seats, soundboard, WebRTC relay and DM/group/hangout call rings live
//! in `voice.rs` and share their seats through the same hub. `bus.rs` forwards
//! events, presence and voice questions to peer machines, keeps the remote
//! presence/voice caches and health probes, and runs the voice drift monitor.
//! The bot gateway (`bot:ready`, `resume`, durable dispatches and replay) lives
//! in `bot.rs` and shares the same `/ws` socket and hub.

mod auth;
pub mod bot;
pub mod bus;
mod hub;
mod limits;
mod voice;

pub use auth::{
    authenticate_socket, bot_by_token, bot_token_shape, client_ip, cookie_token, hash_bot_token,
    is_cloudflare, origin_allowed, query_token, suspension_active, user_by_token, AuthError,
    AuthUser, SESSION_MS,
};
pub use bus::{
    bus_on, clean_region, deliver_local, first_time, forget_remote_online, forget_remote_voice,
    forward_event, forward_forget, global as global_bus, internal_authorized, last_drift,
    machine_id, note_duplicate_event, note_voice_evictions, peer_count, peer_health,
    peer_voice_health, post_every_peer, region, remote_online_ids, remote_voice_members,
    start_voice_monitor, uptime_seconds, Bus, DriftTracker, PeerBatch, PeerMembers, PeerResult,
    PeerVoiceHealth, RemotePresence, VoiceDrift,
};
pub use hub::Hub;
pub use limits::{
    js_string_or_empty, FrameVerdict, Limits, SocketSlot, SocketWindow, HANDSHAKE_LIMIT,
    HANDSHAKE_WINDOW_MS, MAX_MESSAGES_PER_WINDOW, MAX_RTC_PER_WINDOW, MAX_SOCKETS_PER_IP,
    MAX_SOCKETS_PER_USER, MESSAGE_WINDOW_MS, RING_TIMEOUT_MS,
};
pub use voice::{Seat, VoiceStore};

use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, FromRequestParts, State};
use axum::http::request::Parts;
use axum::http::{HeaderMap, Uri};
use axum::response::Response;
use axum::routing::get;
use axum::Router;
use futures_util::stream::SplitSink;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use sqlx::postgres::{PgPool, PgPoolOptions};
use std::collections::{HashMap, HashSet};
use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::mpsc;
use tokio::time::interval;

const MAX_PAYLOAD_BYTES: usize = 64 * 1024;
const OUTBOUND_QUEUE: usize = 256;
const VIEW_CHANNEL_BIT: i64 = 128;
const DEFAULT_HEARTBEAT_MS: u64 = 25_000;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn ring_timeout_from_env() -> u64 {
    std::env::var("COVE_RING_TIMEOUT_MS")
        .ok()
        .and_then(|value| value.trim().parse::<f64>().ok())
        .filter(|value| value.is_finite() && *value != 0.0)
        .map(|value| (value as u64).max(100))
        .unwrap_or(RING_TIMEOUT_MS)
}

/// Shared state for the realtime router.
#[derive(Clone)]
pub struct RealtimeState {
    db: Option<PgPool>,
    site_origin: Option<String>,
    trust_forwarded: bool,
    heartbeat_ms: u64,
    ring_timeout_ms: u64,
    hub: Arc<Hub>,
    limits: Arc<Limits>,
    stage_locks: Arc<std::sync::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>>,
}

impl RealtimeState {
    /// Builds state with an optional database pool, like the Node process
    /// with or without `DATABASE_URL`.
    pub fn new(db: Option<PgPool>, site_origin: Option<String>) -> Self {
        Self {
            db,
            site_origin: site_origin
                .map(|value| value.trim().trim_end_matches('/').to_string())
                .filter(|value| !value.is_empty()),
            trust_forwarded: false,
            heartbeat_ms: DEFAULT_HEARTBEAT_MS,
            ring_timeout_ms: ring_timeout_from_env(),
            hub: Arc::new(Hub::new()),
            limits: Arc::new(Limits::new()),
            stage_locks: Arc::new(std::sync::Mutex::new(HashMap::new())),
        }
    }

    /// One lock per stage room, so a slow peer call in one room does not
    /// serialize stage actions in every other room.
    pub(crate) fn stage_lock_for(&self, room_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self
            .stage_locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if locks.len() > 512 {
            locks.retain(|_, lock| Arc::strong_count(lock) > 1);
        }
        locks
            .entry(room_id.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    /// Reads `DATABASE_URL`, `SITE_ORIGIN` and `COVE_TRUST_FORWARDED` with the
    /// same names the Node service uses. A bad URL leaves the socket auth
    /// signed out, never a startup failure.
    pub fn from_env() -> Self {
        let database_url = std::env::var("DATABASE_URL")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let db = database_url.and_then(|url| {
            PgPoolOptions::new()
                .max_connections(4)
                .connect_lazy(&url)
                .map_err(|error| {
                    tracing::warn!(%error, "invalid DATABASE_URL for realtime");
                    error
                })
                .ok()
        });
        let site_origin = std::env::var("SITE_ORIGIN").ok();
        let trust_forwarded = std::env::var("COVE_TRUST_FORWARDED").ok().as_deref() == Some("on");
        Self::new(db, site_origin).with_trust_forwarded(trust_forwarded)
    }

    pub fn with_trust_forwarded(mut self, trust: bool) -> Self {
        self.trust_forwarded = trust;
        self
    }

    /// Shares one hub with HTTP route handlers so writes reach open sockets.
    pub fn with_hub(mut self, hub: Arc<Hub>) -> Self {
        self.hub = hub;
        self
    }

    /// Test seam for the ping interval; production uses 25 seconds.
    pub fn with_heartbeat_ms(mut self, heartbeat_ms: u64) -> Self {
        self.heartbeat_ms = heartbeat_ms.max(1);
        self
    }

    /// Test seam for the call ring timeout; production reads
    /// `COVE_RING_TIMEOUT_MS` (default 30 seconds, minimum 100 ms).
    pub fn with_ring_timeout_ms(mut self, ring_timeout_ms: u64) -> Self {
        self.ring_timeout_ms = ring_timeout_ms.max(100);
        self
    }

    pub(crate) fn ring_timeout_ms(&self) -> u64 {
        self.ring_timeout_ms
    }

    pub fn hub(&self) -> Arc<Hub> {
        self.hub.clone()
    }

    pub fn limits(&self) -> Arc<Limits> {
        self.limits.clone()
    }

    pub fn db(&self) -> Option<&PgPool> {
        self.db.as_ref()
    }

    pub fn site_origin(&self) -> Option<&str> {
        self.site_origin.as_deref()
    }

    /// Open sockets across every client, for the status page.
    pub fn connection_count(&self) -> usize {
        self.limits.connection_count()
    }

    /// Sockets closed because one client sent frames too fast.
    pub fn slow_down_close_count(&self) -> u64 {
        self.limits.slow_down_close_count()
    }

    /// Node `getPresence` for one account.
    pub fn presence_of(&self, user_id: &str) -> String {
        self.hub.get_presence(user_id)
    }
}

/// Route group for hosts that keep `RealtimeState` as their router state.
pub fn ws_router() -> Router<RealtimeState> {
    Router::new().route("/ws", get(ws_handler))
}

/// Ready-to-serve router with state applied (`GET /ws`).
pub fn router(state: RealtimeState) -> Router {
    ws_router().with_state(state)
}

fn close_upgrade(ws: WebSocketUpgrade, code: u16, reason: &'static str) -> Response {
    ws.on_upgrade(move |mut socket| async move {
        let _ = socket
            .send(Message::Close(Some(CloseFrame {
                code,
                reason: reason.into(),
            })))
            .await;
    })
}

/// Reads the socket peer address when the server was started with connect
/// info. Tests and proxies without one fall back to the header rules.
struct PeerAddress(Option<String>);

impl<S: Send + Sync> FromRequestParts<S> for PeerAddress {
    type Rejection = Infallible;

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        let address = parts
            .extensions
            .get::<ConnectInfo<SocketAddr>>()
            .map(|ConnectInfo(addr)| addr.ip().to_string());
        Ok(PeerAddress(address))
    }
}

async fn ws_handler(
    State(state): State<RealtimeState>,
    headers: HeaderMap,
    uri: Uri,
    PeerAddress(socket_address): PeerAddress,
    ws: WebSocketUpgrade,
) -> Response {
    if !origin_allowed(&headers, state.site_origin.as_deref()) {
        return close_upgrade(ws, 4403, "origin not allowed");
    }
    let now = now_ms();
    let ip = client_ip(&headers, socket_address.as_deref(), state.trust_forwarded);
    if !state.limits.take(
        &format!("ws-handshake:{ip}"),
        HANDSHAKE_LIMIT,
        HANDSHAKE_WINDOW_MS,
        now,
    ) {
        return close_upgrade(ws, 1013, "Too many attempts");
    }
    let Some(pool) = state.db.clone() else {
        return close_upgrade(ws, 4401, "signed out");
    };
    let auth = match authenticate_socket(&pool, &headers, &uri, now as i64).await {
        Ok(user) => user,
        Err(failure) => return close_upgrade(ws, failure.code, failure.reason),
    };
    let Some(slot) = state.limits.try_reserve_socket(&auth.id, &ip) else {
        return close_upgrade(ws, 1013, "Too many connections");
    };
    let ws = ws.max_message_size(MAX_PAYLOAD_BYTES);
    ws.on_upgrade(move |socket| async move {
        run_socket(state, socket, auth, slot).await;
    })
}

async fn send_json(sink: &mut SplitSink<WebSocket, Message>, payload: &Value) -> bool {
    matches!(
        tokio::time::timeout(
            Duration::from_secs(5),
            sink.send(Message::Text(payload.to_string().into())),
        )
        .await,
        Ok(Ok(()))
    )
}

async fn send_socket_close(sink: &mut SplitSink<WebSocket, Message>, code: u16, reason: &str) {
    let _ = tokio::time::timeout(
        Duration::from_secs(2),
        sink.send(Message::Close(Some(CloseFrame {
            code,
            reason: reason.to_string().into(),
        }))),
    )
    .await;
}

/// Node `audienceOf`: shared-server members, accepted friends and DM peers,
/// minus either direction of a block.
pub async fn audience_of(pool: &PgPool, user_id: &str) -> Result<Vec<String>, sqlx::Error> {
    let mut ids: HashSet<String> = HashSet::new();
    let guild_peers: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT other.user_id
           FROM guild_members mine
           JOIN guild_members other ON other.guild_id = mine.guild_id
          WHERE mine.user_id = $1 AND other.user_id <> $1",
    )
    .bind(user_id)
    .fetch_all(pool)
    .await?;
    ids.extend(guild_peers);
    let friends: Vec<String> = sqlx::query_scalar(
        "SELECT CASE WHEN requester_id = $1 THEN addressee_id ELSE requester_id END
           FROM friendships
          WHERE status = 'accepted' AND (requester_id = $1 OR addressee_id = $1)",
    )
    .bind(user_id)
    .fetch_all(pool)
    .await?;
    ids.extend(friends);
    let dm_peers: Vec<Option<String>> = sqlx::query_scalar(
        "SELECT CASE WHEN user_a = $1 THEN user_b ELSE user_a END AS id
           FROM dms WHERE user_a = $1 OR user_b = $1
         UNION
         SELECT other.user_id AS id
           FROM dm_members mine
           JOIN dm_members other ON other.dm_id = mine.dm_id AND other.user_id <> mine.user_id
          WHERE mine.user_id = $1",
    )
    .bind(user_id)
    .fetch_all(pool)
    .await?;
    for peer in dm_peers.into_iter().flatten() {
        ids.insert(peer);
    }
    ids.remove(user_id);
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let candidates: Vec<String> = ids.into_iter().collect();
    sqlx::query_scalar(
        "SELECT u.id FROM users u
          WHERE u.id = ANY($1::text[])
            AND NOT EXISTS (
              SELECT 1 FROM blocks b
               WHERE (b.blocker_id = $2 AND b.blocked_id = u.id)
                  OR (b.blocker_id = u.id AND b.blocked_id = $2)
            )",
    )
    .bind(&candidates)
    .bind(user_id)
    .fetch_all(pool)
    .await
}

async fn guild_member_ids(pool: &PgPool, guild_id: &str) -> Result<Vec<String>, sqlx::Error> {
    sqlx::query_scalar("SELECT user_id FROM guild_members WHERE guild_id = $1")
        .bind(guild_id)
        .fetch_all(pool)
        .await
}

async fn member_role(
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

/// Channel `viewChannel` check for the socket typing guard. Owner and admin
/// pass; a member starts with the base view bit and follows the base-role and
/// made-role channel overrides in the Node order.
pub async fn can_view_channel(
    pool: &PgPool,
    channel_id: &str,
    guild_id: &str,
    user_id: &str,
) -> Result<bool, sqlx::Error> {
    let Some(role) = member_role(pool, guild_id, user_id).await? else {
        return Ok(false);
    };
    if role == "owner" || role == "admin" {
        return Ok(true);
    }
    let mut allowed = true;
    if let Some((allow, deny)) = sqlx::query_as::<_, (i32, i32)>(
        "SELECT allow, deny FROM channel_overrides WHERE channel_id = $1 AND role_id = $2",
    )
    .bind(channel_id)
    .bind(&role)
    .fetch_optional(pool)
    .await?
    {
        apply_view_override(&mut allowed, allow, deny);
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
        apply_view_override(&mut allowed, allow, deny);
    }
    Ok(allowed)
}

fn apply_view_override(allowed: &mut bool, allow: i32, deny: i32) {
    if (allow as i64) & VIEW_CHANNEL_BIT != 0 {
        *allowed = true;
    }
    if (deny as i64) & VIEW_CHANNEL_BIT != 0 {
        *allowed = false;
    }
}

async fn needs_screening(
    pool: &PgPool,
    guild_id: &str,
    user_id: &str,
) -> Result<bool, sqlx::Error> {
    let row: Option<(bool, String, bool, bool)> = sqlx::query_as(
        "SELECT g.screening_enabled, m.role, m.pending_review,
                EXISTS (
                  SELECT 1 FROM guild_rule_acceptances a
                   WHERE a.guild_id = g.id AND a.user_id = m.user_id
                ) AS accepted
           FROM guilds g
           JOIN guild_members m ON m.guild_id = g.id AND m.user_id = $2
          WHERE g.id = $1",
    )
    .bind(guild_id)
    .bind(user_id)
    .fetch_optional(pool)
    .await?;
    Ok(row.is_some_and(|(enabled, role, pending, accepted)| {
        role == "member" && (pending || (enabled && !accepted))
    }))
}

async fn member_timed_out(
    pool: &PgPool,
    guild_id: &str,
    user_id: &str,
    at: i64,
) -> Result<bool, sqlx::Error> {
    let row: Option<i32> = sqlx::query_scalar(
        "SELECT 1 FROM guild_timeouts
          WHERE guild_id = $1 AND user_id = $2 AND until > $3",
    )
    .bind(guild_id)
    .bind(user_id)
    .bind(at)
    .fetch_optional(pool)
    .await?;
    Ok(row.is_some())
}

/// Applies one parsed client frame; returns direct replies for this socket.
async fn handle_frame(
    state: &RealtimeState,
    auth: &AuthUser,
    message: &Value,
    frame_type: &str,
) -> Vec<Value> {
    let now = now_ms();
    match frame_type {
        "heartbeat" => vec![json!({ "type": "heartbeat:ack", "now": now })],
        "ping" => vec![json!({ "type": "pong", "at": now })],
        "status" => {
            let Some(status) = message.get("status").and_then(Value::as_str) else {
                return Vec::new();
            };
            if !["online", "idle", "dnd", "invisible"].contains(&status) {
                return Vec::new();
            }
            state.hub.set_presence(&auth.id, status);
            if let Some(pool) = &state.db {
                if let Err(error) = sqlx::query("UPDATE users SET status = $1 WHERE id = $2")
                    .bind(status)
                    .bind(&auth.id)
                    .execute(pool)
                    .await
                {
                    tracing::warn!(%error, "realtime status update failed");
                }
                if let Ok(peers) = audience_of(pool, &auth.id).await {
                    let event = json!({
                        "type": "presence",
                        "userId": auth.id,
                        "status": status,
                        "at": now,
                    });
                    state.hub.send_to_users(&peers, &event);
                }
            }
            Vec::new()
        }
        "typing" => {
            let channel_id = js_string_or_empty(message.get("channelId"));
            if channel_id.is_empty() {
                return Vec::new();
            }
            let Some(pool) = &state.db else {
                return Vec::new();
            };
            let done = async {
                let guild_id: Option<String> =
                    sqlx::query_scalar("SELECT guild_id FROM channels WHERE id = $1")
                        .bind(&channel_id)
                        .fetch_optional(pool)
                        .await?;
                let Some(guild_id) = guild_id else {
                    return Ok::<(), sqlx::Error>(());
                };
                if member_role(pool, &guild_id, &auth.id).await?.is_none() {
                    return Ok(());
                }
                if member_timed_out(pool, &guild_id, &auth.id, now as i64).await? {
                    return Ok(());
                }
                if !can_view_channel(pool, &channel_id, &guild_id, &auth.id).await? {
                    return Ok(());
                }
                if needs_screening(pool, &guild_id, &auth.id).await? {
                    return Ok(());
                }
                let members = guild_member_ids(pool, &guild_id).await?;
                let mut allowed = Vec::new();
                for member in members {
                    if member == auth.id {
                        continue;
                    }
                    if can_view_channel(pool, &channel_id, &guild_id, &member).await? {
                        allowed.push(member);
                    }
                }
                let event = json!({
                    "type": "typing",
                    "channelId": channel_id,
                    "userId": auth.id,
                    "displayName": auth.display_name,
                });
                state.hub.send_to_users(&allowed, &event);
                Ok(())
            }
            .await;
            if let Err(error) = done {
                tracing::warn!(%error, "realtime typing lookup failed");
            }
            Vec::new()
        }
        "voice:join" | "voice:leave" | "voice:state" | "voice:soundboard" | "voice:stage"
        | "rtc" => voice::handle_frame(state, auth, message, frame_type).await,
        _ => Vec::new(),
    }
}

async fn run_socket(state: RealtimeState, socket: WebSocket, auth: AuthUser, _slot: SocketSlot) {
    let user_id = auth.id.clone();
    let opened_at = now_ms();
    let (tx, mut rx) = mpsc::channel::<Value>(OUTBOUND_QUEUE);
    let (close_tx, mut close_rx) = tokio::sync::watch::channel::<Option<(u16, String)>>(None);
    let (connection_id, first) = state.hub.register_with_close(
        &user_id,
        tx.clone(),
        auth.token.clone(),
        auth.is_bot,
        close_tx,
    );
    if first {
        state
            .hub
            .set_presence(&user_id, if auth.is_bot { "online" } else { &auth.status });
    }

    let (mut sink, mut stream) = socket.split();
    let peers = match &state.db {
        Some(pool) => audience_of(pool, &user_id).await.unwrap_or_default(),
        None => Vec::new(),
    };

    // Local state goes out first, like Node `connection.mjs`.
    let ready_voice = match &state.db {
        Some(pool) => voice::ready_voice_snapshot(pool, &state.hub, &user_id).await,
        None => Vec::new(),
    };
    let ready = json!({
        "type": "ready",
        "now": opened_at,
        "presences": state.hub.presence_snapshot(&peers, opened_at),
        "voice": ready_voice,
    });
    let alive = send_json(&mut sink, &ready).await;
    // Bots get `bot:ready` after `ready`, like Node `connection.mjs`. A failed
    // session save still sends a null session id and leaves the socket open.
    let mut bot_session_id: Option<String> = None;
    let mut alive = alive;
    if alive && auth.is_bot {
        if let Some(pool) = &state.db {
            match bot::bot_ready_payload(pool, &auth, now_ms()).await {
                Ok((session_id, payload)) => {
                    bot_session_id = session_id;
                    alive = send_json(&mut sink, &payload).await;
                }
                Err(error) => tracing::warn!(%error, "bot ready lookup failed"),
            }
        }
    }
    // The local frame goes first. The same view with other regions' people
    // and voice seats follows when the peers answer, like Node `ready:regions`.
    if alive && state.hub.bus().is_on() {
        if let Some(pool) = state.db.clone() {
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                let hub = state.hub.clone();
                let region_tx = tx.clone();
                let region_user = user_id.clone();
                let region_peers = peers.clone();
                handle.spawn(async move {
                    let presences = hub.online_snapshot(&region_peers).await;
                    let voice =
                        voice::ready_regions_voice_snapshot(&pool, &hub, &region_user).await;
                    let _ = region_tx
                        .send(json!({
                            "type": "ready:regions",
                            "now": now_ms(),
                            "presences": presences,
                            "voice": voice,
                        }))
                        .await;
                });
            }
        }
    }
    if alive && first {
        let event = json!({
            "type": "presence",
            "userId": user_id,
            "status": state.hub.get_presence(&user_id),
            "at": opened_at,
        });
        state.hub.send_to_users(&peers, &event);
    }

    let mut frames = SocketWindow::new(opened_at);
    let mut heartbeat = interval(Duration::from_millis(state.heartbeat_ms));
    heartbeat.tick().await;
    let mut tick_count: u64 = 0;

    if alive {
        loop {
            tokio::select! {
                incoming = stream.next() => {
                    let outcome = match incoming {
                        Some(Ok(Message::Text(text))) => {
                            process_raw(
                                &state,
                                &auth,
                                &text,
                                &mut frames,
                                bot_session_id.as_deref(),
                            )
                            .await
                        }
                        Some(Ok(Message::Binary(bytes))) => match String::from_utf8(bytes.to_vec()) {
                            Ok(text) => {
                                process_raw(
                                    &state,
                                    &auth,
                                    &text,
                                    &mut frames,
                                    bot_session_id.as_deref(),
                                )
                                .await
                            }
                            Err(_) => RawOutcome::default(),
                        },
                        Some(Ok(Message::Close(_))) | None => break,
                        Some(Ok(_)) => RawOutcome::default(),
                        Some(Err(_)) => break,
                    };
                    if outcome.slow_down {
                        send_socket_close(&mut sink, 1008, "Slow down").await;
                        break;
                    }
                    let mut sent = true;
                    for reply in outcome.replies {
                        if !send_json(&mut sink, &reply).await {
                            sent = false;
                            break;
                        }
                    }
                    if !sent {
                        break;
                    }
                    if let Some((code, reason)) = outcome.close {
                        send_socket_close(&mut sink, code, &reason).await;
                        break;
                    }
                }
                Some(outbound) = rx.recv() => {
                    if let Some(control) = outbound.get(hub::CLOSE_CONTROL) {
                        let code = control
                            .get("code")
                            .and_then(Value::as_u64)
                            .unwrap_or(4401) as u16;
                        let reason = control
                            .get("reason")
                            .and_then(Value::as_str)
                            .unwrap_or("session revoked");
                        send_socket_close(&mut sink, code, reason).await;
                        break;
                    }
                    if !send_json(&mut sink, &outbound).await {
                        break;
                    }
                }
                changed = close_rx.changed() => {
                    if changed.is_ok() {
                        let signal = close_rx.borrow_and_update().clone();
                        if let Some((code, reason)) = signal {
                            send_socket_close(&mut sink, code, &reason).await;
                        }
                    }
                    break;
                }
                _ = heartbeat.tick() => {
                    tick_count += 1;
                    let ping = tokio::time::timeout(
                        Duration::from_secs(5),
                        sink.send(Message::Ping(Vec::new().into())),
                    )
                    .await;
                    if !matches!(ping, Ok(Ok(()))) {
                        break;
                    }
                    // Every sixth beat (about every 2.5 minutes) checks that the
                    // session still exists, like Node `realtime.mjs`.
                    if tick_count.is_multiple_of(6) {
                        let now = now_ms() as i64;
                        if auth.is_bot {
                            if let Some(pool) = &state.db {
                                let valid = match bot_session_id.as_deref() {
                                    Some(session_id) => sqlx::query_scalar::<_, i32>(
                                        "SELECT 1 FROM bot_gateway_sessions s
                                           JOIN bots b ON b.user_id = s.bot_id
                                           JOIN users bot ON bot.id = b.user_id
                                           JOIN users owner ON owner.id = b.owner_id
                                          WHERE s.id = $1 AND s.bot_id = $2 AND s.expires_at > $3
                                            AND (b.token_hash = $4 OR EXISTS (
                                              SELECT 1 FROM bot_oauth_tokens t
                                               WHERE t.bot_id = b.user_id
                                                 AND t.token_hash = $4
                                                 AND t.expires_at > $3
                                            ))
                                            AND NOT (bot.suspended_at IS NOT NULL
                                              AND (bot.suspended_until IS NULL OR bot.suspended_until > $3))
                                            AND NOT (owner.suspended_at IS NOT NULL
                                              AND (owner.suspended_until IS NULL OR owner.suspended_until > $3))",
                                    )
                                    .bind(session_id)
                                    .bind(&auth.id)
                                    .bind(now)
                                    .bind(auth.bot_token_hash.as_deref().unwrap_or(""))
                                    .fetch_optional(pool)
                                    .await
                                    .ok()
                                    .flatten()
                                    .is_some(),
                                    None => false,
                                };
                                if !valid {
                                    send_socket_close(&mut sink, 4401, "session revoked").await;
                                    break;
                                }
                            }
                        } else if let (Some(pool), Some(token)) = (&state.db, &auth.token) {
                            if user_by_token(pool, token, now).await.ok().flatten().is_none() {
                                send_socket_close(&mut sink, 4401, "signed out").await;
                                break;
                            }
                        }
                    }
                }
            }
        }
    }

    let last = state.hub.unregister(&user_id, connection_id);
    if last {
        voice::leave_all_on_close(&state, &auth).await;
    }
    if last && !auth.is_bot {
        let left_at = now_ms();
        state.hub.set_presence(&user_id, "offline");
        if let Some(pool) = &state.db {
            if let Err(error) = sqlx::query("UPDATE users SET last_seen = $1 WHERE id = $2")
                .bind(left_at as i64)
                .bind(&user_id)
                .execute(pool)
                .await
            {
                tracing::warn!(%error, "realtime last_seen update failed");
            }
        }
        if !peers.is_empty() {
            let event = json!({
                "type": "presence",
                "userId": user_id,
                "status": "offline",
                "at": left_at,
            });
            state.hub.send_to_users(&peers, &event);
        }
    }
}

#[derive(Default)]
struct RawOutcome {
    slow_down: bool,
    replies: Vec<Value>,
    close: Option<(u16, String)>,
}

/// Parses one raw frame, applies the per-socket budget and returns the direct
/// replies for this socket. A slow-down outcome closes the socket.
async fn process_raw(
    state: &RealtimeState,
    auth: &AuthUser,
    raw: &str,
    frames: &mut SocketWindow,
    bot_session: Option<&str>,
) -> RawOutcome {
    let now = now_ms();
    let parsed = serde_json::from_str::<Value>(raw);
    let frame_type = parsed
        .as_ref()
        .ok()
        .and_then(|message| message.get("type").and_then(Value::as_str))
        .map(str::to_string);
    if frame_type.is_none() {
        return match frames.check("invalid", now) {
            FrameVerdict::SlowDown => {
                state.limits.note_slow_down_close();
                tracing::warn!(user_id = %auth.id, "realtime slow down close");
                RawOutcome {
                    slow_down: true,
                    ..RawOutcome::default()
                }
            }
            _ => RawOutcome::default(),
        };
    }
    let frame_type = frame_type.as_deref().unwrap_or("");
    let verdict = frames.check(frame_type, now);
    if matches!(verdict, FrameVerdict::SlowDown) {
        state.limits.note_slow_down_close();
        tracing::warn!(user_id = %auth.id, "realtime slow down close");
        return RawOutcome {
            slow_down: true,
            ..RawOutcome::default()
        };
    }
    let Ok(message) = parsed else {
        return RawOutcome::default();
    };
    if auth.is_bot && frame_type != "heartbeat" && frame_type != "resume" {
        return RawOutcome::default();
    }
    match verdict {
        FrameVerdict::Allow => {
            if frame_type == "resume" {
                if !auth.is_bot {
                    return RawOutcome::default();
                }
                let outcome =
                    bot::resume_bot_gateway(state.db.as_ref(), &auth.id, &message, now_ms()).await;
                return RawOutcome {
                    slow_down: false,
                    replies: outcome.frames,
                    close: outcome.close.then(|| (4009, "Invalid session".to_string())),
                };
            }
            if frame_type == "heartbeat" && auth.is_bot {
                if let (Some(pool), Some(session_id)) = (&state.db, bot_session) {
                    bot::touch_bot_session(pool, Some(session_id), now_ms()).await;
                }
            }
            RawOutcome {
                slow_down: false,
                replies: handle_frame(state, auth, &message, frame_type).await,
                close: None,
            }
        }
        FrameVerdict::DropFrame => RawOutcome::default(),
        FrameVerdict::SlowDown => {
            state.limits.note_slow_down_close();
            tracing::warn!(user_id = %auth.id, "realtime slow down close");
            RawOutcome {
                slow_down: true,
                replies: Vec::new(),
                close: None,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn test_pool() -> Option<PgPool> {
        let Ok(url) = std::env::var("DATABASE_URL") else {
            eprintln!("DATABASE_URL is not set; skipping cove-realtime database tests");
            return None;
        };
        let pool = PgPoolOptions::new()
            .max_connections(2)
            .connect(&url)
            .await
            .expect("connect to the test database");
        cove_db::migrate(&pool)
            .await
            .expect("migrate the test database");
        Some(pool)
    }

    #[tokio::test]
    async fn session_auth_presence_and_audience_follow_node() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let suffix = uuid::Uuid::new_v4().simple().to_string();
        let user_id = uuid::Uuid::new_v4().to_string();
        let peer_id = uuid::Uuid::new_v4().to_string();
        let outsider_id = uuid::Uuid::new_v4().to_string();
        let blocked_id = uuid::Uuid::new_v4().to_string();
        let token = format!("rt-token-{suffix}");
        let now = now_ms() as i64;
        for (id, label) in [
            (&user_id, "a"),
            (&peer_id, "b"),
            (&outsider_id, "c"),
            (&blocked_id, "d"),
        ] {
            sqlx::query(
                "INSERT INTO users
                   (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
                 VALUES ($1, $2, 'Realtime User', 'x', '#334455', '1234', 'online', $3)",
            )
            .bind(id)
            .bind(format!("rt{label}{}", &suffix[..12]))
            .bind(now)
            .execute(&pool)
            .await
            .expect("insert user");
        }
        sqlx::query(
            "INSERT INTO sessions (token, user_id, created_at, device, last_seen_at)
             VALUES ($1, $2, $3, 'Realtime test', $4)",
        )
        .bind(&token)
        .bind(&user_id)
        .bind(now)
        .bind(now)
        .execute(&pool)
        .await
        .expect("insert session");

        let user = user_by_token(&pool, &token, now)
            .await
            .expect("lookup")
            .expect("live session");
        assert_eq!(user.id, user_id);
        assert_eq!(user.display_name, "Realtime User");
        assert!(!user.is_bot);
        assert_eq!(user.avatar_url, None);
        assert!(user_by_token(&pool, &token, now + SESSION_MS + 1)
            .await
            .expect("lookup")
            .is_none());

        // Shared guild makes peer and blocked visible to audienceOf.
        let guild_id = uuid::Uuid::new_v4().to_string();
        sqlx::query("INSERT INTO guilds (id, name, icon_color, owner_id, created_at) VALUES ($1, 'RT', '#445566', $2, $3)")
            .bind(&guild_id)
            .bind(&user_id)
            .bind(now)
            .execute(&pool)
            .await
            .expect("insert guild");
        for member in [&user_id, &peer_id, &blocked_id] {
            sqlx::query(
                "INSERT INTO guild_members (guild_id, user_id, role, joined_at) VALUES ($1, $2, 'member', $3)",
            )
            .bind(&guild_id)
            .bind(member)
            .bind(now)
            .execute(&pool)
            .await
            .expect("insert member");
        }
        sqlx::query("INSERT INTO blocks (blocker_id, blocked_id, created_at) VALUES ($1, $2, $3)")
            .bind(&blocked_id)
            .bind(&user_id)
            .bind(now)
            .execute(&pool)
            .await
            .expect("insert block");
        let mut audience = audience_of(&pool, &user_id).await.expect("audience");
        audience.sort();
        let mut expected = vec![peer_id.clone()];
        expected.sort();
        assert_eq!(
            audience, expected,
            "blocked member is hidden; outsider is not a peer"
        );
        assert!(!audience.contains(&outsider_id));

        // Hidden channel override denies the base member view bit.
        let channel_id = uuid::Uuid::new_v4().to_string();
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
        assert!(can_view_channel(&pool, &channel_id, &guild_id, &user_id)
            .await
            .expect("view"));
        sqlx::query(
            "INSERT INTO channel_overrides (channel_id, role_id, allow, deny) VALUES ($1, 'member', 0, 128)",
        )
        .bind(&channel_id)
        .execute(&pool)
        .await
        .expect("insert override");
        assert!(!can_view_channel(&pool, &channel_id, &guild_id, &user_id)
            .await
            .expect("view"));

        // Suspended session is refused by socket auth.
        sqlx::query("UPDATE users SET suspended_at = $1 WHERE id = $2")
            .bind(now)
            .bind(&user_id)
            .execute(&pool)
            .await
            .expect("suspend");
        assert!(user_by_token(&pool, &token, now)
            .await
            .expect("lookup")
            .is_none());

        let state = RealtimeState::new(Some(pool.clone()), None);
        assert_eq!(state.connection_count(), 0);
        assert_eq!(state.presence_of(&user_id), "offline");

        for id in [&user_id, &peer_id, &outsider_id, &blocked_id] {
            let _ = sqlx::query("DELETE FROM users WHERE id = $1")
                .bind(id)
                .execute(&pool)
                .await;
        }
    }
}
