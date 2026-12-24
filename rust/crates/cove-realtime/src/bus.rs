//! Multi-region bus between Cove machines, ported from Node `server/bus.mjs`,
//! `server/voiceMonitor.mjs`, and the private peer routes they call.
//!
//! Each machine holds only its own sockets and voice seats. `forward_event`
//! posts events to every configured peer over the private network and the
//! receiver delivers them to local sockets only. With `COVE_BUS_SECRET` short
//! or `COVE_PEERS` empty the bus is off and every call returns at once.
//!
//! This module also owns the remote presence and voice caches, peer health,
//! `post_every_peer` for recovery and eviction routes, and the voice drift
//! tracker. The server crate exposes the private `/internal/*` HTTP routes and
//! calls these functions.

use crate::hub::Hub;
use futures_util::future::join_all;
use futures_util::stream::{FuturesUnordered, StreamExt};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};
use tokio::sync::Notify;
use uuid::Uuid;

const MAX_BODY: usize = 90_000;
const MAX_QUEUE: usize = 400;
const MAX_PENDING: usize = 500;
const MAX_INFLIGHT: usize = 4;
const EVENT_CHUNK: usize = 1_000;
const MAX_TRIES: u32 = 11;
const EVENT_TIMEOUT_MS: u64 = 1_500;
const RETRY_MS: [u64; 10] = [
    500, 1_500, 3_000, 5_000, 8_000, 15_000, 30_000, 60_000, 120_000, 300_000,
];
const MAX_AGE_MS: u64 = 10 * 60_000;
const ONLINE_MS: u64 = 5_000;
const VOICE_MS: u64 = 700;
const KEEP_GOOD_MS: u64 = 30_000;
const HEALTH_MS: u64 = 5_000;
const SEEN_MAX: usize = 20_000;
const FORGET_DEBOUNCE_MS: u64 = 50;

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

/// Node `clean` in `regions.mjs`: lowercase, safe characters, 12 max.
pub fn clean_region(code: &str) -> String {
    code.trim()
        .to_lowercase()
        .chars()
        .filter(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || *ch == '-')
        .take(12)
        .collect()
}

/// Node `PEERS` validation: `^https?://[^\s]+$` after trimming trailing `/`.
fn valid_peer_url(peer: &str) -> bool {
    let Some(rest) = peer
        .strip_prefix("http://")
        .or_else(|| peer.strip_prefix("https://"))
    else {
        return false;
    };
    !rest.is_empty() && !rest.chars().any(char::is_whitespace)
}

fn parse_peers(raw: &str) -> (Vec<String>, Vec<String>) {
    let all: Vec<String> = raw
        .split(',')
        .map(|one| one.trim().trim_end_matches('/').to_string())
        .filter(|one| !one.is_empty())
        .collect();
    let valid = all
        .iter()
        .filter(|one| valid_peer_url(one))
        .cloned()
        .collect();
    (all, valid)
}

fn current_machine_id() -> String {
    std::env::var("FLY_MACHINE_ID")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| format!("local-{}", Uuid::new_v4()))
}

#[derive(Default)]
struct Counters {
    sent: AtomicU64,
    failed: AtomicU64,
    dropped: AtomicU64,
    retried: AtomicU64,
    peer_failures: AtomicU64,
    duplicate_events: AtomicU64,
    voice_evictions: AtomicU64,
}

#[derive(Clone)]
struct Job {
    peer: String,
    url: String,
    body: String,
    tries: u32,
    first_at: u64,
}

#[derive(Default)]
struct QueueState {
    queue: VecDeque<Job>,
    waiting: HashMap<String, Vec<(u64, Job)>>,
    waiting_count: usize,
}

struct OnlineCache {
    at: u64,
    ids: HashMap<String, RemotePresence>,
}

#[derive(Clone)]
struct LastOnline {
    at: u64,
    ids: Vec<String>,
}

struct VoiceCache {
    at: u64,
    members: Vec<Value>,
}

#[derive(Clone)]
struct LastVoice {
    at: u64,
    members: Vec<Value>,
}

struct HealthCache {
    at: u64,
    value: Vec<Value>,
}

#[derive(Default)]
struct SeenState {
    set: HashSet<String>,
    order: VecDeque<String>,
}

/// One remote presence answer with the time it was true and whether it comes
/// from a kept answer after a failed peer check.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemotePresence {
    pub at: u64,
    pub stale: bool,
}

/// What one account may do in one room, used by fresh multi-region admission.
#[derive(Debug, Clone)]
pub struct PeerMembers {
    pub target: Vec<String>,
    pub old_seats: Vec<(String, u64)>,
}

/// Validated per-machine health snapshot for the drift check.
#[derive(Debug, Clone, Default)]
pub struct PeerVoiceHealth {
    pub expected: usize,
    pub snapshots: Vec<Option<Value>>,
}

impl PeerVoiceHealth {
    pub fn to_json(&self) -> Value {
        json!({ "expected": self.expected, "snapshots": self.snapshots })
    }
}

/// Result of one `post_every_peer` call.
#[derive(Debug, Clone)]
pub struct PeerResult {
    pub peer: String,
    pub ok: bool,
    pub data: Option<Value>,
    pub closed: u64,
    pub left: u64,
    pub removed: Vec<String>,
    pub error: Option<String>,
}

impl PeerResult {
    pub fn to_json(&self) -> Value {
        if self.ok {
            json!({
                "peer": self.peer,
                "ok": true,
                "data": self.data.clone().unwrap_or_else(|| json!({})),
                "closed": self.closed,
                "left": self.left,
                "removed": self.removed,
            })
        } else {
            json!({
                "peer": self.peer,
                "ok": false,
                "error": self.error.clone().unwrap_or_else(|| "no answer".to_string()),
            })
        }
    }
}

/// Answer from `post_every_peer`.
#[derive(Debug, Clone)]
pub struct PeerBatch {
    pub on: bool,
    pub results: Vec<PeerResult>,
}

impl PeerBatch {
    pub fn to_json(&self) -> Value {
        json!({
            "on": self.on,
            "results": self.results.iter().map(PeerResult::to_json).collect::<Vec<_>>(),
        })
    }
}

/// Drift state from the voice monitor.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VoiceDrift {
    pub state: &'static str,
    pub stale_seats: Option<usize>,
    pub checked_at: Option<u64>,
}

impl VoiceDrift {
    pub fn to_json(&self) -> Value {
        json!({
            "state": self.state,
            "staleSeats": self.stale_seats,
            "checkedAt": self.checked_at,
        })
    }
}

/// Node `createVoiceDriftTracker`: a seat with no local socket in two complete
/// samples is stale. Any missing, invalid, or duplicate peer answer resets the
/// confirmation and reports unknown.
pub struct DriftTracker {
    confirm_ms: u64,
    suspect_since: HashMap<(String, String, String), u64>,
}

impl DriftTracker {
    pub fn new(confirm_ms: u64) -> Self {
        Self {
            confirm_ms,
            suspect_since: HashMap::new(),
        }
    }

    pub fn check(&mut self, local: &Value, peers: &PeerVoiceHealth, at: u64) -> VoiceDrift {
        let unknown = || VoiceDrift {
            state: "unknown",
            stale_seats: None,
            checked_at: None,
        };
        if peers.snapshots.len() != peers.expected || peers.snapshots.iter().any(Option::is_none) {
            self.suspect_since.clear();
            return unknown();
        }
        let mut machines: Vec<&Value> = Vec::with_capacity(peers.snapshots.len() + 1);
        machines.push(local);
        machines.extend(peers.snapshots.iter().flatten());
        let mut names: HashSet<String> = HashSet::new();
        for machine in &machines {
            let Some(object) = machine.as_object() else {
                self.suspect_since.clear();
                return unknown();
            };
            let Some(machine_id) = object.get("machineId").and_then(Value::as_str) else {
                self.suspect_since.clear();
                return unknown();
            };
            if machine_id.is_empty() || !names.insert(machine_id.to_string()) {
                self.suspect_since.clear();
                return unknown();
            }
            let Some(members) = object.get("members").and_then(Value::as_array) else {
                self.suspect_since.clear();
                return unknown();
            };
            let Some(online) = object.get("onlineIds").and_then(Value::as_array) else {
                self.suspect_since.clear();
                return unknown();
            };
            if !online.iter().all(Value::is_string)
                || !members.iter().all(|entry| {
                    entry.get("channelId").and_then(Value::as_str).is_some()
                        && entry.get("userId").and_then(Value::as_str).is_some()
                })
            {
                self.suspect_since.clear();
                return unknown();
            }
        }
        let mut next: HashMap<(String, String, String), u64> = HashMap::new();
        for machine in &machines {
            let machine_id = machine
                .get("machineId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let online: HashSet<&str> = machine
                .get("onlineIds")
                .and_then(Value::as_array)
                .map(|items| items.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default();
            for member in machine
                .get("members")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                let channel_id = member
                    .get("channelId")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let user_id = member
                    .get("userId")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                if online.contains(user_id.as_str()) {
                    continue;
                }
                let key = (machine_id.clone(), channel_id, user_id);
                let first_seen = self.suspect_since.get(&key).copied().unwrap_or(at);
                next.insert(key, first_seen);
            }
        }
        self.suspect_since = next;
        let stale = self
            .suspect_since
            .values()
            .filter(|first| at.saturating_sub(**first) >= self.confirm_ms)
            .count();
        VoiceDrift {
            state: if stale > 0 { "drift" } else { "clear" },
            stale_seats: Some(stale),
            checked_at: None,
        }
    }
}

/// Shared multi-region bus state. The crate keeps one process-wide instance
/// read from the environment; tests can build their own and pass it to
/// [`Hub::with_bus`].
pub struct Bus {
    me: OnceLock<Weak<Bus>>,
    on: bool,
    secret: String,
    peers: Vec<String>,
    fresh_peers: Vec<String>,
    machine_id: String,
    region: String,
    started: Instant,
    client: reqwest::Client,
    notified_at: Mutex<HashMap<String, u64>>,
    counters: Counters,
    queue: Mutex<QueueState>,
    notify: Notify,
    worker_running: AtomicBool,
    retry_seq: AtomicU64,
    online_cache: Mutex<OnlineCache>,
    last_good_online: Mutex<HashMap<String, LastOnline>>,
    voice_cache: Mutex<VoiceCache>,
    last_good_voice: Mutex<HashMap<String, LastVoice>>,
    health_cache: Mutex<Option<HealthCache>>,
    last_forget: Mutex<u64>,
    seen: Mutex<SeenState>,
    drift: Mutex<DriftTracker>,
    last_drift: Mutex<VoiceDrift>,
    drift_warned: AtomicBool,
    monitor_started: AtomicBool,
}

impl Bus {
    fn new_arc(config: BusConfig) -> Arc<Self> {
        let (fresh_peers, peers) = parse_peers(&config.peers_csv);
        let secret = config.secret.trim().to_string();
        let on = secret.chars().count() >= 16 && !peers.is_empty();
        let machine_id = config.machine_id.trim().to_string();
        let machine_id = if machine_id.is_empty() {
            current_machine_id()
        } else {
            machine_id
        };
        let client = reqwest::Client::builder().build().unwrap_or_default();
        let bus = Arc::new(Self {
            me: OnceLock::new(),
            on,
            secret,
            peers,
            fresh_peers,
            machine_id,
            region: clean_region(&config.region),
            started: Instant::now(),
            client,
            notified_at: Mutex::new(HashMap::new()),
            counters: Counters::default(),
            queue: Mutex::new(QueueState::default()),
            notify: Notify::new(),
            worker_running: AtomicBool::new(false),
            retry_seq: AtomicU64::new(1),
            online_cache: Mutex::new(OnlineCache {
                at: 0,
                ids: HashMap::new(),
            }),
            last_good_online: Mutex::new(HashMap::new()),
            voice_cache: Mutex::new(VoiceCache {
                at: 0,
                members: Vec::new(),
            }),
            last_good_voice: Mutex::new(HashMap::new()),
            health_cache: Mutex::new(None),
            last_forget: Mutex::new(0),
            seen: Mutex::new(SeenState::default()),
            drift: Mutex::new(DriftTracker::new(45_000)),
            last_drift: Mutex::new(VoiceDrift {
                state: "off",
                stale_seats: None,
                checked_at: None,
            }),
            drift_warned: AtomicBool::new(false),
            monitor_started: AtomicBool::new(false),
        });
        let _ = bus.me.set(Arc::downgrade(&bus));
        bus
    }

    /// Builds a bus from explicit values. Empty `machine_id` picks a fresh
    /// local id, like Node does without `FLY_MACHINE_ID`.
    pub fn new(secret: &str, peers_csv: &str, machine_id: &str, region: &str) -> Arc<Self> {
        Self::new_arc(BusConfig {
            secret: secret.to_string(),
            peers_csv: peers_csv.to_string(),
            machine_id: machine_id.to_string(),
            region: region.to_string(),
        })
    }

    fn arc(&self) -> Option<Arc<Bus>> {
        self.me.get().and_then(Weak::upgrade)
    }

    /// Reads `COVE_BUS_SECRET`, `COVE_PEERS`, `FLY_MACHINE_ID` and `FLY_REGION`.
    pub fn from_env() -> Arc<Self> {
        Self::new_arc(BusConfig {
            secret: std::env::var("COVE_BUS_SECRET").unwrap_or_default(),
            peers_csv: std::env::var("COVE_PEERS").unwrap_or_default(),
            machine_id: std::env::var("FLY_MACHINE_ID").unwrap_or_default(),
            region: std::env::var("FLY_REGION").unwrap_or_default(),
        })
    }

    /// True when the shared secret is at least 16 characters and at least one
    /// peer URL is valid.
    pub fn is_on(&self) -> bool {
        self.on
    }

    pub fn machine_id(&self) -> &str {
        &self.machine_id
    }

    pub fn region(&self) -> &str {
        &self.region
    }

    pub fn uptime_seconds(&self) -> u64 {
        self.started.elapsed().as_secs()
    }

    pub fn peer_count(&self) -> usize {
        self.peers.len()
    }

    /// Constant-time shared secret comparison. A zero-length secret never
    /// matches, like Node `busSecretMatches`.
    pub fn secret_matches(&self, given: &str) -> bool {
        let want = self.secret.as_bytes();
        let given = given.as_bytes();
        if want.is_empty() || given.len() != want.len() {
            return false;
        }
        let mut difference = 0u8;
        for (a, b) in given.iter().zip(want.iter()) {
            difference |= a ^ b;
        }
        difference == 0
    }

    /// Node `/internal` middleware: bus must be on, no `fly-client-ip` proxy
    /// header, and the shared secret must match. Anything else is a 404.
    pub fn internal_authorized(
        &self,
        bus_header: Option<&str>,
        fly_client_ip: Option<&str>,
    ) -> bool {
        if !self.on {
            return false;
        }
        if fly_client_ip.is_some_and(|value| !value.is_empty()) {
            return false;
        }
        self.secret_matches(bus_header.unwrap_or(""))
    }

    fn next_seq(&self) -> u64 {
        self.retry_seq.fetch_add(1, Ordering::Relaxed)
    }

    fn note_peer_failure(&self, call: &str, peer: &str, reason: &str) {
        self.counters.peer_failures.fetch_add(1, Ordering::Relaxed);
        let key = format!("{call} {peer}");
        let now = now_ms();
        let mut warned = self
            .notified_at
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if now.saturating_sub(*warned.get(&key).unwrap_or(&0)) < 60_000 {
            return;
        }
        warned.insert(key, now);
        drop(warned);
        tracing::warn!(peer = %peer, reason = %reason, "[bus] {call} failed");
    }

    fn warn_drop(&self, message: &str) {
        let dropped = self.counters.dropped.fetch_add(1, Ordering::Relaxed) + 1;
        if dropped % 100 == 1 {
            tracing::warn!("{message}");
        }
    }

    fn next_retry_ms(tries: u32) -> u64 {
        let index = tries.saturating_sub(1) as usize;
        RETRY_MS[index.min(RETRY_MS.len() - 1)]
    }

    /// Posts one event body to every peer, respecting the body, queue and
    /// pending limits. Returns immediately; delivery runs on a worker task.
    pub fn post(&self, path: &str, body: &Value) {
        if !self.on {
            return;
        }
        let Ok(text) = serde_json::to_string(body) else {
            return;
        };
        if text.chars().count() > MAX_BODY {
            self.warn_drop("[bus] event too large, dropped");
            return;
        }
        let first_at = now_ms();
        {
            let mut queue = self
                .queue
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if queue.queue.len() + self.peers.len() > MAX_QUEUE {
                drop(queue);
                self.warn_drop("[bus] queue full, dropped an event");
                return;
            }
            for peer in &self.peers {
                queue.queue.push_back(Job {
                    peer: peer.clone(),
                    url: format!("{peer}{path}"),
                    body: text.clone(),
                    tries: 0,
                    first_at,
                });
            }
        }
        self.ensure_worker();
    }

    fn ensure_worker(&self) {
        if !self.on {
            return;
        }
        if self
            .worker_running
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        let Some(arc) = self.arc() else {
            self.worker_running.store(false, Ordering::Release);
            return;
        };
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            self.worker_running.store(false, Ordering::Release);
            return;
        };
        handle.spawn(async move { run_worker(arc).await });
    }

    async fn send_job(client: &reqwest::Client, secret: &str, job: &Job) -> bool {
        let response = client
            .post(&job.url)
            .header("content-type", "application/json")
            .header("x-cove-bus", secret)
            .body(job.body.clone())
            .timeout(Duration::from_millis(EVENT_TIMEOUT_MS))
            .send()
            .await;
        matches!(response, Ok(response) if response.status().is_success())
    }

    fn finish_job(self: &Arc<Self>, job: Job, ok: bool) {
        if ok {
            self.counters.sent.fetch_add(1, Ordering::Relaxed);
            self.wake_peer(&job.peer);
            return;
        }
        self.counters.peer_failures.fetch_add(1, Ordering::Relaxed);
        if job.tries + 1 < MAX_TRIES {
            let mut next = job;
            next.tries += 1;
            self.schedule_retry(next);
            return;
        }
        self.counters.failed.fetch_add(1, Ordering::Relaxed);
        self.note_peer_failure(
            "event",
            &job.url,
            &format!("gave up after {MAX_TRIES} tries"),
        );
    }

    fn schedule_retry(self: &Arc<Self>, job: Job) {
        let delay = Self::next_retry_ms(job.tries);
        let seq = self.next_seq();
        {
            let mut queue = self
                .queue
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if queue.queue.len() + queue.waiting_count >= MAX_PENDING {
                drop(queue);
                self.warn_drop("[bus] too many pending events, dropped a retry");
                return;
            }
            self.counters.retried.fetch_add(1, Ordering::Relaxed);
            queue.waiting_count += 1;
            queue
                .waiting
                .entry(job.peer.clone())
                .or_default()
                .push((seq, job));
        }
        let Some(arc) = self.arc() else {
            return;
        };
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let peer = peer_for_retry(&arc, seq);
        handle.spawn(async move {
            tokio::time::sleep(Duration::from_millis(delay)).await;
            if let Some(peer) = peer {
                arc.move_waiting_to_queue(&peer, Some(seq));
            }
        });
    }

    fn wake_peer(&self, peer: &str) {
        let moved = {
            let mut queue = self
                .queue
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let entries = queue.waiting.remove(peer).unwrap_or_default();
            queue.waiting_count = queue.waiting_count.saturating_sub(entries.len());
            let mut moved = false;
            for (_, job) in entries {
                if now_ms().saturating_sub(job.first_at) > MAX_AGE_MS {
                    self.counters.failed.fetch_add(1, Ordering::Relaxed);
                    continue;
                }
                if queue.queue.len() >= MAX_QUEUE {
                    self.counters.dropped.fetch_add(1, Ordering::Relaxed);
                    continue;
                }
                queue.queue.push_back(job);
                moved = true;
            }
            moved
        };
        if moved {
            self.ensure_worker();
        }
    }

    fn move_waiting_to_queue(self: &Arc<Self>, peer: &str, seq: Option<u64>) {
        let mut moved = false;
        {
            let mut queue = self
                .queue
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let removed = {
                let Some(entries) = queue.waiting.get_mut(peer) else {
                    return;
                };
                let index = match seq {
                    Some(wanted) => entries.iter().position(|(id, _)| *id == wanted),
                    None => (!entries.is_empty()).then_some(0),
                };
                index.map(|index| entries.remove(index).1)
            };
            let Some(job) = removed else {
                return;
            };
            queue.waiting_count = queue.waiting_count.saturating_sub(1);
            if queue.waiting.get(peer).is_some_and(Vec::is_empty) {
                queue.waiting.remove(peer);
            }
            if now_ms().saturating_sub(job.first_at) > MAX_AGE_MS {
                self.counters.failed.fetch_add(1, Ordering::Relaxed);
                if seq.is_some() {
                    self.note_peer_failure("event", &job.url, "older than ten minutes, dropped");
                }
            } else if queue.queue.len() >= MAX_QUEUE {
                self.counters.dropped.fetch_add(1, Ordering::Relaxed);
            } else {
                queue.queue.push_back(job);
                moved = true;
            }
        }
        if moved {
            self.ensure_worker();
        }
    }

    /// Node `forwardEvent`: sends one payload to the given accounts on every
    /// other machine. The event id lets a receiver drop retried copies, and the
    /// audience is split into 1,000-id chunks to stay under the body limit.
    pub fn forward_event(&self, user_ids: &[String], payload: &Value) {
        if !self.on {
            return;
        }
        let mut seen: HashSet<&str> = HashSet::new();
        let ids: Vec<&str> = user_ids
            .iter()
            .map(String::as_str)
            .filter(|id| !id.is_empty() && seen.insert(id))
            .collect();
        if ids.is_empty() {
            return;
        }
        for chunk in ids.chunks(EVENT_CHUNK) {
            self.post(
                "/internal/bus",
                &json!({
                    "eventId": Uuid::new_v4().to_string(),
                    "from": self.machine_id,
                    "userIds": chunk,
                    "payload": payload,
                }),
            );
        }
    }

    /// Tells every other machine that cached permissions are stale. One change
    /// can finish two events, so close calls within 50 ms share one post.
    pub fn forward_forget(&self) {
        if !self.on {
            return;
        }
        let now = now_ms();
        {
            let mut last = self
                .last_forget
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if now.saturating_sub(*last) < FORGET_DEBOUNCE_MS {
                return;
            }
            *last = now;
        }
        self.post("/internal/forget", &json!({ "at": now }));
    }

    /// Returns true the first time an event id is seen. Invalid ids are always
    /// treated as new, like Node `firstTime`.
    pub fn first_time(&self, event_id: Option<&str>) -> bool {
        let Some(id) = event_id else {
            return true;
        };
        if id.is_empty() || id.chars().count() > 64 {
            return true;
        }
        let mut seen = self
            .seen
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if seen.set.contains(id) {
            return false;
        }
        seen.set.insert(id.to_string());
        seen.order.push_back(id.to_string());
        if seen.set.len() > SEEN_MAX {
            if let Some(oldest) = seen.order.pop_front() {
                seen.set.remove(&oldest);
            }
        }
        true
    }

    /// Node `deliverLocal`: delivers a forwarded event to local sockets only.
    /// The event id is deduplicated first, so a retried or bounced copy is
    /// dropped instead of shown twice.
    pub fn deliver_local(
        &self,
        hub: &Hub,
        event_id: Option<&str>,
        user_ids: &[String],
        payload: &Value,
    ) -> usize {
        if !self.first_time(event_id) {
            self.note_duplicate_event();
            return 0;
        }
        hub.deliver_local(user_ids, payload)
    }

    pub fn note_duplicate_event(&self) {
        self.counters
            .duplicate_events
            .fetch_add(1, Ordering::Relaxed);
    }

    pub fn note_voice_evictions(&self, count: usize) {
        if count > 0 {
            self.counters
                .voice_evictions
                .fetch_add(count as u64, Ordering::Relaxed);
        }
    }

    /// Remote presence cache (5 s) with last-good answers kept for 30 s.
    pub async fn remote_online_ids(&self) -> HashMap<String, RemotePresence> {
        if !self.on {
            return HashMap::new();
        }
        let now = now_ms();
        {
            let cache = self
                .online_cache
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if now.saturating_sub(cache.at) < ONLINE_MS {
                return cache.ids.clone();
            }
        }
        let answers = join_all(self.peers.iter().map(|peer| async move {
            let url = format!("{peer}/internal/online");
            let response = self
                .client
                .get(&url)
                .header("x-cove-bus", &self.secret)
                .timeout(Duration::from_millis(EVENT_TIMEOUT_MS))
                .send()
                .await;
            match response {
                Ok(response) if response.status().is_success() => {
                    match response.json::<Value>().await {
                        Ok(data) => {
                            let list: Vec<String> = data
                                .get("userIds")
                                .and_then(Value::as_array)
                                .into_iter()
                                .flatten()
                                .filter_map(Value::as_str)
                                .map(str::to_string)
                                .collect();
                            self.last_good_online
                                .lock()
                                .unwrap_or_else(|poisoned| poisoned.into_inner())
                                .insert(
                                    peer.clone(),
                                    LastOnline {
                                        at: now,
                                        ids: list.clone(),
                                    },
                                );
                            self.wake_peer(peer);
                            Some(list)
                        }
                        Err(_) => {
                            self.note_peer_failure("online", peer, "bad json");
                            None
                        }
                    }
                }
                Ok(response) => {
                    let status = response.status().as_u16();
                    self.note_peer_failure("online", peer, &format!("status {status}"));
                    None
                }
                Err(error) => {
                    self.note_peer_failure("online", peer, &failure_reason(&error));
                    None
                }
            }
        }))
        .await;
        let mut ids = HashMap::new();
        let mut missed = true;
        for (index, answer) in answers.into_iter().enumerate() {
            let Some(peer) = self.peers.get(index) else {
                continue;
            };
            if let Some(list) = answer {
                missed = false;
                for id in list {
                    ids.insert(
                        id,
                        RemotePresence {
                            at: now,
                            stale: false,
                        },
                    );
                }
                continue;
            }
            let good = self
                .last_good_online
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .get(peer)
                .cloned();
            if let Some(good) = good.filter(|good| now.saturating_sub(good.at) <= KEEP_GOOD_MS) {
                for id in good.ids {
                    ids.insert(
                        id,
                        RemotePresence {
                            at: good.at,
                            stale: true,
                        },
                    );
                }
            }
        }
        // A total miss is cached only for a second so the next ask retries and
        // a returning peer wakes its waiting events quickly.
        let cached_at = if missed {
            now.saturating_sub(ONLINE_MS - 1_000)
        } else {
            now
        };
        let mut cache = self
            .online_cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        cache.at = cached_at;
        cache.ids = ids.clone();
        ids
    }

    /// Drops the cached peer presence, for tests and fast reconnects.
    pub fn forget_remote_online(&self) {
        let mut cache = self
            .online_cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        cache.at = 0;
        cache.ids.clear();
    }

    /// Remote voice seats, cached for 700 ms with last-good kept for 30 s.
    pub async fn remote_voice_members(&self) -> Vec<Value> {
        if !self.on {
            return Vec::new();
        }
        let now = now_ms();
        {
            let cache = self
                .voice_cache
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if now.saturating_sub(cache.at) < VOICE_MS {
                return cache.members.clone();
            }
        }
        let answers = join_all(self.peers.iter().map(|peer| async move {
            let url = format!("{peer}/internal/voice");
            let response = self
                .client
                .get(&url)
                .header("x-cove-bus", &self.secret)
                .timeout(Duration::from_millis(EVENT_TIMEOUT_MS))
                .send()
                .await;
            match response {
                Ok(response) if response.status().is_success() => {
                    match response.json::<Value>().await {
                        Ok(data) => {
                            let Some(list) = data.get("members").and_then(Value::as_array) else {
                                self.note_peer_failure("voice", peer, "bad members");
                                return None;
                            };
                            let clean: Vec<Value> = list
                                .iter()
                                .filter(|entry| {
                                    entry.get("channelId").and_then(Value::as_str).is_some()
                                        && entry.get("userId").and_then(Value::as_str).is_some()
                                })
                                .cloned()
                                .collect();
                            self.last_good_voice
                                .lock()
                                .unwrap_or_else(|poisoned| poisoned.into_inner())
                                .insert(
                                    peer.clone(),
                                    LastVoice {
                                        at: now,
                                        members: clean.clone(),
                                    },
                                );
                            self.wake_peer(peer);
                            Some(clean)
                        }
                        Err(_) => {
                            self.note_peer_failure("voice", peer, "bad json");
                            None
                        }
                    }
                }
                Ok(response) => {
                    let status = response.status().as_u16();
                    self.note_peer_failure("voice", peer, &format!("status {status}"));
                    None
                }
                Err(error) => {
                    self.note_peer_failure("voice", peer, &failure_reason(&error));
                    None
                }
            }
        }))
        .await;
        let mut members = Vec::new();
        for (index, answer) in answers.into_iter().enumerate() {
            let Some(peer) = self.peers.get(index) else {
                continue;
            };
            if let Some(list) = answer {
                members.extend(list);
                continue;
            }
            let good = self
                .last_good_voice
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .get(peer)
                .cloned();
            if let Some(good) = good.filter(|good| now.saturating_sub(good.at) <= KEEP_GOOD_MS) {
                members.extend(good.members);
            }
        }
        let mut cache = self
            .voice_cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        cache.at = now;
        cache.members = members.clone();
        members
    }

    /// Makes the next room question ask peers again.
    pub fn forget_remote_voice(&self) {
        let mut cache = self
            .voice_cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        cache.at = 0;
        cache.members.clear();
    }

    /// Node `freshPeerMembers`: asks every peer for its current seats while a
    /// voice join holds the admission lock. Any missing or malformed answer
    /// returns `None` so the join fails closed with "temporarily unavailable".
    pub async fn fresh_peer_members(&self, room_id: &str, user_id: &str) -> Option<PeerMembers> {
        if self.fresh_peers.is_empty() {
            return Some(PeerMembers {
                target: Vec::new(),
                old_seats: Vec::new(),
            });
        }
        if self.secret.chars().count() < 16
            || self.fresh_peers.iter().any(|peer| !valid_peer_url(peer))
        {
            return None;
        }
        let answers = join_all(self.fresh_peers.iter().map(|peer| async move {
            let url = format!("{peer}/internal/voice");
            let response = self
                .client
                .get(&url)
                .header("x-cove-bus", &self.secret)
                .timeout(Duration::from_millis(4_000))
                .send()
                .await
                .ok()?;
            if !response.status().is_success() {
                return None;
            }
            let body = response.json::<Value>().await.ok()?;
            let members = body.get("members")?.as_array()?;
            if members.iter().any(|entry| {
                entry.get("channelId").and_then(Value::as_str).is_none()
                    || entry.get("userId").and_then(Value::as_str).is_none()
            }) {
                return None;
            }
            Some(members.clone())
        }))
        .await;
        let mut entries = Vec::new();
        for answer in answers {
            entries.extend(answer?);
        }
        let mut old_by_room: HashMap<String, u64> = HashMap::new();
        let mut target = Vec::new();
        for entry in &entries {
            let Some(entry_room) = entry.get("channelId").and_then(Value::as_str) else {
                continue;
            };
            let Some(entry_user) = entry.get("userId").and_then(Value::as_str) else {
                continue;
            };
            if entry_user == user_id && entry_room != room_id {
                let stamp = entry
                    .get("joinedAt")
                    .and_then(Value::as_f64)
                    .filter(|value| value.is_finite() && *value > 0.0)
                    .map(|value| value as u64)
                    .unwrap_or(0);
                old_by_room
                    .entry(entry_room.to_string())
                    .and_modify(|current| *current = (*current).max(stamp))
                    .or_insert(stamp);
            }
            if entry_room == room_id {
                if let Some(entry_user) = entry.get("userId").and_then(Value::as_str) {
                    target.push(entry_user.to_string());
                }
            }
        }
        Some(PeerMembers {
            target,
            old_seats: old_by_room.into_iter().collect(),
        })
    }

    /// Node `peerHealth`: asks each peer for its region and machine id. There
    /// is no kept answer: a miss is reported as not healthy.
    pub async fn peer_health(&self) -> Vec<Value> {
        if !self.on {
            return Vec::new();
        }
        let now = now_ms();
        {
            let cache = self
                .health_cache
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(cache) = cache.as_ref() {
                if now.saturating_sub(cache.at) < HEALTH_MS {
                    return cache.value.clone();
                }
            }
        }
        let value = join_all(self.peers.iter().map(|peer| async move {
            let started = Instant::now();
            let url = format!("{peer}/internal/health");
            let response = self
                .client
                .get(&url)
                .header("x-cove-bus", &self.secret)
                .timeout(Duration::from_millis(EVENT_TIMEOUT_MS))
                .send()
                .await;
            let elapsed = started.elapsed().as_millis() as u64;
            match response {
                Ok(response) if response.status().is_success() => {
                    match response.json::<Value>().await {
                        Ok(data) => {
                            self.wake_peer(peer);
                            json!({
                                "ok": true,
                                "region": data.get("region").and_then(Value::as_str).unwrap_or(""),
                                "machineId": data.get("machineId").and_then(Value::as_str).unwrap_or(""),
                                "ms": elapsed,
                            })
                        }
                        Err(_) => {
                            self.note_peer_failure("health", peer, "bad json");
                            json!({ "ok": false, "region": "", "machineId": "", "ms": elapsed })
                        }
                    }
                }
                Ok(response) => {
                    let status = response.status().as_u16();
                    self.note_peer_failure("health", peer, &format!("status {status}"));
                    json!({ "ok": false, "region": "", "machineId": "", "ms": elapsed })
                }
                Err(error) => {
                    self.note_peer_failure("health", peer, &failure_reason(&error));
                    json!({ "ok": false, "region": "", "machineId": "", "ms": elapsed })
                }
            }
        }))
        .await;
        let mut cache = self
            .health_cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *cache = Some(HealthCache {
            at: now_ms(),
            value: value.clone(),
        });
        value
    }

    /// Node `postEveryPeer`: calls one private route on every peer and waits
    /// for the answers. Used by recovery and eviction routes that must know
    /// each machine acted.
    pub async fn post_every_peer(
        &self,
        path: &str,
        body: &Value,
        timeout_ms: u64,
        tries: u32,
    ) -> PeerBatch {
        if !self.on {
            return PeerBatch {
                on: false,
                results: Vec::new(),
            };
        }
        let payload = serde_json::to_string(body).unwrap_or_else(|_| "{}".to_string());
        let results = join_all(self.peers.iter().map(|peer| {
            let payload = payload.clone();
            let path = path.to_string();
            async move {
                let url = format!("{peer}{path}");
                let mut last = "no answer".to_string();
                for attempt in 1..=tries.max(1) {
                    let response = self
                        .client
                        .post(&url)
                        .header("content-type", "application/json")
                        .header("x-cove-bus", &self.secret)
                        .body(payload.clone())
                        .timeout(Duration::from_millis(timeout_ms.max(1)))
                        .send()
                        .await;
                    match response {
                        Ok(response) => {
                            let status = response.status();
                            let data = response.json::<Value>().await.unwrap_or_else(|_| json!({}));
                            if status.is_success() {
                                let closed = data
                                    .get("closed")
                                    .and_then(Value::as_f64)
                                    .filter(|value| *value > 0.0)
                                    .map(|value| value as u64)
                                    .unwrap_or(0);
                                let left = data
                                    .get("left")
                                    .and_then(Value::as_f64)
                                    .filter(|value| *value > 0.0)
                                    .map(|value| value as u64)
                                    .unwrap_or(0);
                                let removed = data
                                    .get("removed")
                                    .and_then(Value::as_array)
                                    .map(|items| {
                                        items
                                            .iter()
                                            .filter_map(Value::as_str)
                                            .map(str::to_string)
                                            .collect()
                                    })
                                    .unwrap_or_default();
                                return PeerResult {
                                    peer: peer.clone(),
                                    ok: true,
                                    data: Some(data),
                                    closed,
                                    left,
                                    removed,
                                    error: None,
                                };
                            }
                            last = format!("status {}", status.as_u16());
                        }
                        Err(error) => last = failure_reason(&error),
                    }
                    if attempt < tries.max(1) {
                        tokio::time::sleep(Duration::from_millis(250)).await;
                    }
                }
                self.note_peer_failure("revoke", peer, &last);
                PeerResult {
                    peer: peer.clone(),
                    ok: false,
                    data: None,
                    closed: 0,
                    left: 0,
                    removed: Vec::new(),
                    error: Some(last),
                }
            }
        }))
        .await;
        PeerBatch { on: true, results }
    }

    /// Node `peerVoiceHealth`: one private probe of each peer's own seats and
    /// sockets. A missing or malformed answer stays `None` (unknown), never an
    /// empty machine.
    pub async fn peer_voice_health(&self) -> PeerVoiceHealth {
        if !self.on {
            return PeerVoiceHealth::default();
        }
        let snapshots = join_all(self.peers.iter().map(|peer| async move {
            let url = format!("{peer}/internal/voice-health");
            let response = self
                .client
                .get(&url)
                .header("x-cove-bus", &self.secret)
                .timeout(Duration::from_millis(5_000))
                .send()
                .await;
            let data = match response {
                Ok(response) if response.status().is_success() => {
                    match response.json::<Value>().await {
                        Ok(data) => data,
                        Err(_) => {
                            self.note_peer_failure("voice-health", peer, "invalid snapshot");
                            return None;
                        }
                    }
                }
                Ok(response) => {
                    let status = response.status().as_u16();
                    self.note_peer_failure("voice-health", peer, &format!("status {status}"));
                    return None;
                }
                Err(error) => {
                    self.note_peer_failure("voice-health", peer, &failure_reason(&error));
                    return None;
                }
            };
            let Some(machine_id) = data
                .get("machineId")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
            else {
                self.note_peer_failure("voice-health", peer, "invalid snapshot");
                return None;
            };
            let Some(members) = data.get("members").and_then(Value::as_array) else {
                self.note_peer_failure("voice-health", peer, "invalid snapshot");
                return None;
            };
            let Some(online) = data.get("onlineIds").and_then(Value::as_array) else {
                self.note_peer_failure("voice-health", peer, "invalid snapshot");
                return None;
            };
            if !members.iter().all(|entry| {
                entry.get("channelId").and_then(Value::as_str).is_some()
                    && entry.get("userId").and_then(Value::as_str).is_some()
            }) || !online.iter().all(Value::is_string)
            {
                self.note_peer_failure("voice-health", peer, "invalid snapshot");
                return None;
            }
            self.wake_peer(peer);
            Some(json!({
                "machineId": machine_id,
                "members": members,
                "onlineIds": online,
            }))
        }))
        .await;
        let own = snapshots
            .iter()
            .filter(|snapshot| {
                snapshot
                    .as_ref()
                    .and_then(|value| value.get("machineId"))
                    .and_then(Value::as_str)
                    == Some(self.machine_id.as_str())
            })
            .count();
        let peers: Vec<Option<Value>> = snapshots
            .into_iter()
            .filter(|snapshot| {
                snapshot
                    .as_ref()
                    .and_then(|value| value.get("machineId"))
                    .and_then(Value::as_str)
                    != Some(self.machine_id.as_str())
            })
            .collect();
        PeerVoiceHealth {
            expected: self.peers.len().saturating_sub(own),
            snapshots: peers,
        }
    }

    /// Runs one complete drift check using the hub's local snapshot.
    pub async fn check_voice_drift(&self, hub: &Hub) -> VoiceDrift {
        if !self.on {
            return self
                .last_drift
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .clone();
        }
        let peers = self.peer_voice_health().await;
        let local = json!({
            "machineId": self.machine_id,
            "members": hub.voice().snapshot(false),
            "onlineIds": hub.local_online_ids(),
        });
        let at = now_ms();
        let mut drift = self
            .drift
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .check(&local, &peers, at);
        drift.checked_at = Some(at);
        if drift.state == "drift" && !self.drift_warned.swap(true, Ordering::AcqRel) {
            tracing::warn!(
                stale = drift.stale_seats.unwrap_or(0),
                "[voice] {count} seat(s) have no local socket in two checks",
                count = drift.stale_seats.unwrap_or(0)
            );
        } else if drift.state == "clear" {
            self.drift_warned.store(false, Ordering::Release);
        }
        *self
            .last_drift
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = drift.clone();
        drift
    }

    /// Runs the background drift monitor: first check after 10 seconds, then
    /// every 60 seconds. Only the first caller on a process starts it.
    pub fn start_voice_monitor(&self, hub: Arc<Hub>) -> bool {
        if !self.on || self.monitor_started.swap(true, Ordering::AcqRel) {
            return false;
        }
        let Some(arc) = self.arc() else {
            self.monitor_started.store(false, Ordering::Release);
            return false;
        };
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            self.monitor_started.store(false, Ordering::Release);
            return false;
        };
        handle.spawn(async move {
            tokio::time::sleep(Duration::from_secs(10)).await;
            let _ = arc.check_voice_drift(&hub).await;
            loop {
                tokio::time::sleep(Duration::from_secs(60)).await;
                let _ = arc.check_voice_drift(&hub).await;
            }
        });
        true
    }

    pub fn last_drift(&self) -> VoiceDrift {
        self.last_drift
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// Bus counters for the status page and health answers.
    pub fn stats(&self) -> Value {
        let queue = self
            .queue
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        json!({
            "on": self.on,
            "peers": self.peers.len(),
            "queued": queue.queue.len(),
            "sent": self.counters.sent.load(Ordering::Relaxed),
            "failed": self.counters.failed.load(Ordering::Relaxed),
            "dropped": self.counters.dropped.load(Ordering::Relaxed),
            "retried": self.counters.retried.load(Ordering::Relaxed),
            "peerFailures": self.counters.peer_failures.load(Ordering::Relaxed),
            "duplicateEvents": self.counters.duplicate_events.load(Ordering::Relaxed),
            "voiceEvictions": self.counters.voice_evictions.load(Ordering::Relaxed),
        })
    }
}

struct BusConfig {
    secret: String,
    peers_csv: String,
    machine_id: String,
    region: String,
}

async fn run_worker(bus: Arc<Bus>) {
    let mut inflight: FuturesUnordered<BoxFutureBool> = FuturesUnordered::new();
    loop {
        while inflight.len() < MAX_INFLIGHT {
            let next = {
                let mut queue = bus
                    .queue
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                queue.queue.pop_front()
            };
            let Some(job) = next else {
                break;
            };
            let client = bus.client.clone();
            let secret = bus.secret.clone();
            inflight.push(Box::pin(async move {
                let ok = Bus::send_job(&client, &secret, &job).await;
                (job, ok)
            }));
        }
        if inflight.is_empty() {
            let queue = bus
                .queue
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if queue.queue.is_empty() {
                bus.worker_running.store(false, Ordering::Release);
                return;
            }
            continue;
        }
        tokio::select! {
            result = inflight.next() => {
                if let Some((job, ok)) = result {
                    bus.finish_job(job, ok);
                }
            }
            _ = bus.notify.notified() => {}
        }
    }
}

type BoxFutureBool =
    std::pin::Pin<Box<dyn std::future::Future<Output = (Job, bool)> + Send + 'static>>;

fn peer_for_retry(bus: &Arc<Bus>, seq: u64) -> Option<String> {
    let queue = bus
        .queue
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    queue.waiting.iter().find_map(|(peer, entries)| {
        entries
            .iter()
            .any(|(id, _)| *id == seq)
            .then(|| peer.clone())
    })
}

fn failure_reason(error: &reqwest::Error) -> String {
    if error.is_timeout() {
        "no answer in time".to_string()
    } else {
        "failed".to_string()
    }
}

static GLOBAL: OnceLock<Arc<Bus>> = OnceLock::new();

/// The process-wide bus read from the environment on first use.
pub fn global() -> &'static Arc<Bus> {
    GLOBAL.get_or_init(Bus::from_env)
}

pub fn bus_on() -> bool {
    global().is_on()
}

pub fn machine_id() -> &'static str {
    global().machine_id()
}

pub fn region() -> &'static str {
    global().region()
}

pub fn internal_authorized(bus_header: Option<&str>, fly_client_ip: Option<&str>) -> bool {
    global().internal_authorized(bus_header, fly_client_ip)
}

pub fn forward_event(user_ids: &[String], payload: &Value) {
    global().forward_event(user_ids, payload);
}

pub fn forward_forget() {
    global().forward_forget();
}

pub fn first_time(event_id: Option<&str>) -> bool {
    global().first_time(event_id)
}

pub fn deliver_local(
    hub: &Hub,
    event_id: Option<&str>,
    user_ids: &[String],
    payload: &Value,
) -> usize {
    global().deliver_local(hub, event_id, user_ids, payload)
}

pub fn forget_remote_online() {
    global().forget_remote_online();
}

pub fn forget_remote_voice() {
    global().forget_remote_voice();
}

pub fn note_duplicate_event() {
    global().note_duplicate_event();
}

pub fn note_voice_evictions(count: usize) {
    global().note_voice_evictions(count);
}

pub async fn remote_online_ids() -> HashMap<String, RemotePresence> {
    global().remote_online_ids().await
}

pub async fn remote_voice_members() -> Vec<Value> {
    global().remote_voice_members().await
}

pub async fn peer_health() -> Vec<Value> {
    global().peer_health().await
}

pub async fn post_every_peer(path: &str, body: &Value, timeout_ms: u64, tries: u32) -> PeerBatch {
    global()
        .post_every_peer(path, body, timeout_ms, tries)
        .await
}

pub async fn peer_voice_health() -> PeerVoiceHealth {
    global().peer_voice_health().await
}

pub fn peer_count() -> usize {
    global().peer_count()
}

pub fn bus_stats() -> Value {
    global().stats()
}

pub fn uptime_seconds() -> u64 {
    global().uptime_seconds()
}

pub fn start_voice_monitor(hub: Arc<Hub>) -> bool {
    global().start_voice_monitor(hub)
}

pub fn last_drift() -> VoiceDrift {
    global().last_drift()
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::extract::State;
    use axum::http::HeaderMap;
    use axum::response::IntoResponse;
    use axum::routing::{get, post};
    use axum::Router;
    use std::sync::atomic::AtomicU64;
    use tokio::net::TcpListener;

    #[test]
    fn auth_is_constant_time_and_requires_secret_and_valid_peer() {
        let bus = Bus::new("0123456789abcdef", "http://127.0.0.1:1", "m1", "iad");
        assert!(bus.is_on());
        assert!(bus.secret_matches("0123456789abcdef"));
        assert!(!bus.secret_matches("0123456789abcde"));
        assert!(!bus.secret_matches("0123456789abcdeg"));
        assert!(bus.internal_authorized(Some("0123456789abcdef"), None));
        assert!(!bus.internal_authorized(Some("0123456789abcdef"), Some("1.2.3.4")));
        assert!(!bus.internal_authorized(None, None));
        assert!(!Bus::new("short", "http://127.0.0.1:1", "m", "").is_on());
        assert!(!Bus::new("0123456789abcdef", "not-a-url", "m", "").is_on());
        assert!(!Bus::new("0123456789abcdef", "http://bad peer", "m", "").is_on());
        assert_eq!(clean_region(" SJc-1!!"), "sjc-1");
    }

    #[test]
    fn seen_dedupe_is_bounded_and_ignores_bad_ids() {
        let bus = Bus::new("", "", "m", "");
        assert!(bus.first_time(Some("a")));
        assert!(!bus.first_time(Some("a")));
        assert!(bus.first_time(None));
        assert!(bus.first_time(Some("")));
        assert!(bus.first_time(Some(&"x".repeat(65))));
    }

    #[test]
    fn drift_tracker_matches_node_rules() {
        let sample = |machine: &str, members: Value, online: Value| json!({ "machineId": machine, "members": members, "onlineIds": online });
        let seat = |channel: &str, user: &str| json!({ "channelId": channel, "userId": user });
        let mut track = DriftTracker::new(100);
        let local = sample("a", json!([seat("room", "alice")]), json!(["alice"]));
        let peer = sample(
            "b",
            json!([seat("room", "bob"), seat("other", "carol")]),
            json!(["bob", "carol"]),
        );
        let result = track.check(
            &local,
            &PeerVoiceHealth {
                expected: 1,
                snapshots: vec![Some(peer.clone())],
            },
            0,
        );
        assert_eq!(result.state, "clear");
        assert_eq!(result.stale_seats, Some(0));

        let empty = sample("a", json!([]), json!([]));
        let ghost = sample(
            "b",
            json!([seat("private-room", "private-user")]),
            json!([]),
        );
        let mut track = DriftTracker::new(100);
        let peers = PeerVoiceHealth {
            expected: 1,
            snapshots: vec![Some(ghost.clone())],
        };
        assert_eq!(track.check(&empty, &peers, 0).state, "clear");
        let warning = track.check(&empty, &peers, 100);
        assert_eq!(warning.state, "drift");
        assert_eq!(warning.stale_seats, Some(1));
        assert!(!warning.to_json().to_string().contains("private"));
        let clear_peers = PeerVoiceHealth {
            expected: 1,
            snapshots: vec![Some(sample("b", json!([]), json!([])))],
        };
        assert_eq!(track.check(&empty, &clear_peers, 200).state, "clear");

        let mut track = DriftTracker::new(100);
        assert_eq!(track.check(&empty, &peers, 0).state, "clear");
        assert_eq!(
            track
                .check(
                    &empty,
                    &PeerVoiceHealth {
                        expected: 1,
                        snapshots: vec![None],
                    },
                    200
                )
                .state,
            "unknown"
        );
        assert_eq!(track.check(&empty, &peers, 300).state, "clear");
        assert_eq!(
            track
                .check(
                    &empty,
                    &PeerVoiceHealth {
                        expected: 1,
                        snapshots: vec![Some(empty.clone())],
                    },
                    500
                )
                .state,
            "unknown"
        );
        assert_eq!(
            track
                .check(
                    &empty,
                    &PeerVoiceHealth {
                        expected: 2,
                        snapshots: vec![Some(peer.clone()), Some(peer)],
                    },
                    600
                )
                .state,
            "unknown"
        );
    }

    #[derive(Clone, Default)]
    struct FakePeer {
        online: Arc<Mutex<Vec<String>>>,
        voice: Arc<Mutex<Vec<Value>>>,
        fail_next: Arc<AtomicU64>,
        posts: Arc<Mutex<Vec<Value>>>,
        revoke: bool,
    }

    fn should_fail(peer: &FakePeer) -> bool {
        loop {
            let left = peer.fail_next.load(Ordering::Acquire);
            if left == 0 {
                return false;
            }
            if peer
                .fail_next
                .compare_exchange(left, left - 1, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
            {
                return true;
            }
        }
    }

    async fn serve_fake(peer: FakePeer) -> String {
        let app = Router::new()
            .route(
                "/internal/online",
                get(|State(peer): State<FakePeer>| async move {
                    if should_fail(&peer) {
                        return (axum::http::StatusCode::SERVICE_UNAVAILABLE, "").into_response();
                    }
                    axum::Json(json!({ "userIds": peer.online.lock().unwrap().clone() }))
                        .into_response()
                }),
            )
            .route(
                "/internal/voice",
                get(|State(peer): State<FakePeer>| async move {
                    if should_fail(&peer) {
                        return (axum::http::StatusCode::SERVICE_UNAVAILABLE, "").into_response();
                    }
                    axum::Json(json!({ "members": peer.voice.lock().unwrap().clone() }))
                        .into_response()
                }),
            )
            .route(
                "/internal/health",
                get(|State(peer): State<FakePeer>| async move {
                    if should_fail(&peer) {
                        return (axum::http::StatusCode::SERVICE_UNAVAILABLE, "").into_response();
                    }
                    axum::Json(json!({
                        "ok": true, "region": "sjc", "machineId": "m2", "uptimeSeconds": 9
                    }))
                    .into_response()
                }),
            )
            .route(
                "/internal/voice-health",
                get(|State(peer): State<FakePeer>| async move {
                    if should_fail(&peer) {
                        return (axum::http::StatusCode::SERVICE_UNAVAILABLE, "").into_response();
                    }
                    axum::Json(json!({
                        "machineId": "m2",
                        "members": peer.voice.lock().unwrap().clone(),
                        "onlineIds": peer.online.lock().unwrap().clone(),
                    }))
                    .into_response()
                }),
            )
            .route(
                "/internal/bus",
                post(
                    |State(peer): State<FakePeer>,
                     headers: HeaderMap,
                     axum::Json(body): axum::Json<Value>| async move {
                        if should_fail(&peer) {
                            return axum::http::StatusCode::SERVICE_UNAVAILABLE.into_response();
                        }
                        let expected = "0123456789abcdef";
                        if headers.get("x-cove-bus").and_then(|v| v.to_str().ok()) != Some(expected)
                        {
                            return axum::http::StatusCode::NOT_FOUND.into_response();
                        }
                        peer.posts.lock().unwrap().push(body);
                        axum::http::StatusCode::NO_CONTENT.into_response()
                    },
                ),
            )
            .route(
                "/internal/revoke-user",
                post(|State(peer): State<FakePeer>| async move {
                    if peer.revoke {
                        axum::Json(json!({ "closed": 2 }))
                    } else {
                        axum::Json(json!({ "closed": 1, "left": 3, "removed": ["room-a"] }))
                    }
                }),
            )
            .with_state(peer);
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind fake peer");
        let address = listener.local_addr().expect("fake peer address");
        tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve fake peer");
        });
        format!("http://{address}")
    }

    #[tokio::test]
    async fn forward_event_posts_signed_body_with_id_and_from() {
        let peer_state = FakePeer::default();
        let url = serve_fake(peer_state.clone()).await;
        let bus = Bus::new("0123456789abcdef", &url, "machine-a", "iad");
        bus.forward_event(
            &["u1".to_string(), "u1".to_string(), "u2".to_string()],
            &json!({ "type": "message:create", "message": { "id": "m1" } }),
        );
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        loop {
            if !peer_state.posts.lock().unwrap().is_empty() {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "forwarded event did not arrive"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let posts = peer_state.posts.lock().unwrap().clone();
        assert_eq!(posts.len(), 1);
        assert_eq!(posts[0]["from"], "machine-a");
        assert_eq!(posts[0]["userIds"], json!(["u1", "u2"]));
        assert!(posts[0]["eventId"]
            .as_str()
            .is_some_and(|id| id.len() <= 64));
        assert_eq!(posts[0]["payload"]["type"], "message:create");
        assert!(bus.stats()["sent"].as_u64().is_some());
    }

    #[tokio::test]
    async fn remote_caches_keep_last_good_and_forget() {
        let peer_state = FakePeer::default();
        *peer_state.online.lock().unwrap() = vec!["u1".to_string()];
        *peer_state.voice.lock().unwrap() = vec![json!({
            "channelId": "c1", "userId": "u1", "joinedAt": 12
        })];
        let url = serve_fake(peer_state.clone()).await;
        let bus = Bus::new("0123456789abcdef", &url, "machine-a", "iad");
        let online = bus.remote_online_ids().await;
        assert_eq!(
            online.get("u1"),
            Some(&RemotePresence {
                at: online["u1"].at,
                stale: false
            })
        );
        let voice = bus.remote_voice_members().await;
        assert_eq!(voice.len(), 1);
        assert_eq!(voice[0]["userId"], "u1");

        // A failed peer check keeps the last good answer, marked stale/kept.
        bus.forget_remote_online();
        bus.forget_remote_voice();
        peer_state.fail_next.store(1, Ordering::Relaxed);
        let kept = bus.remote_online_ids().await;
        assert!(kept["u1"].stale);
        assert_eq!(kept["u1"].at, online["u1"].at);
    }

    #[tokio::test]
    async fn post_every_peer_and_health_and_fresh_members() {
        let peer_state = FakePeer::default();
        *peer_state.voice.lock().unwrap() = vec![json!({
            "channelId": "room-a", "userId": "u1", "joinedAt": 50
        })];
        let url = serve_fake(peer_state.clone()).await;
        let bus = Bus::new("0123456789abcdef", &url, "machine-a", "iad");
        let batch = bus
            .post_every_peer("/internal/revoke-user", &json!({ "userId": "u1" }), 1000, 2)
            .await;
        assert!(batch.on);
        assert_eq!(batch.results.len(), 1);
        assert!(batch.results[0].ok);
        assert_eq!(batch.results[0].closed, 1);
        assert_eq!(batch.results[0].left, 3);
        assert_eq!(batch.results[0].removed, vec!["room-a".to_string()]);

        let health = bus.peer_health().await;
        assert_eq!(health[0]["ok"], true);
        assert_eq!(health[0]["region"], "sjc");
        assert_eq!(health[0]["machineId"], "m2");

        let fresh = bus
            .fresh_peer_members("room-b", "u1")
            .await
            .expect("members");
        assert_eq!(fresh.target, Vec::<String>::new());
        assert_eq!(fresh.old_seats, vec![("room-a".to_string(), 50)]);
        let fresh_target = bus
            .fresh_peer_members("room-a", "u2")
            .await
            .expect("members");
        assert_eq!(fresh_target.target, vec!["u1".to_string()]);

        let drift = bus.peer_voice_health().await;
        assert_eq!(drift.expected, 1);
        assert_eq!(
            drift.snapshots[0].as_ref().unwrap()["members"][0]["userId"],
            "u1"
        );

        // An invalid seat entry makes the whole peer answer unknown.
        *peer_state.voice.lock().unwrap() = vec![json!({ "channelId": 5 })];
        assert!(bus.fresh_peer_members("room-b", "u1").await.is_none());
        let broken = bus.peer_voice_health().await;
        assert!(broken.snapshots[0].is_none());
    }

    #[tokio::test]
    async fn short_outage_retries_with_same_event_id_and_wakes() {
        let peer_state = FakePeer::default();
        peer_state.fail_next.store(30, Ordering::Relaxed);
        let url = serve_fake(peer_state.clone()).await;
        let bus = Bus::new("0123456789abcdef", &url, "machine-a", "iad");
        bus.forward_event(&["u1".to_string()], &json!({ "type": "ping" }));
        // After the first attempt fails, the peer comes back and a real online
        // call wakes the waiting retry at once.
        tokio::time::sleep(Duration::from_millis(250)).await;
        peer_state.fail_next.store(0, Ordering::Relaxed);
        let _ = bus.remote_online_ids().await;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        loop {
            if !peer_state.posts.lock().unwrap().is_empty() {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "woken retry did not arrive"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let posts = peer_state.posts.lock().unwrap().clone();
        assert_eq!(posts.len(), 1);
        assert!(bus.stats()["retried"].as_u64().unwrap_or(0) >= 1);
        assert_eq!(bus.stats()["failed"], 0);
    }

    #[tokio::test]
    async fn hub_combines_remote_presence_voice_and_eviction_helpers() {
        let peer_state = FakePeer::default();
        *peer_state.online.lock().unwrap() = vec!["remote-u".to_string()];
        *peer_state.voice.lock().unwrap() = vec![json!({
            "channelId": "room-a",
            "userId": "remote-u",
            "muted": false,
            "deafened": false,
            "stageRole": "listener",
            "handRaised": false,
            "handRaisedAt": null
        })];
        let url = serve_fake(peer_state.clone()).await;
        let bus = Bus::new("0123456789abcdef", &url, "machine-a", "iad");
        let hub = Hub::with_bus(bus.clone());
        hub.voice().join(
            "room-a",
            "local-u",
            crate::Seat::stage("speaker", false, false, 100),
        );
        let (tx_a, mut rx_a) = tokio::sync::mpsc::unbounded_channel();
        let (tx_b, mut rx_b) = tokio::sync::mpsc::unbounded_channel();
        hub.register_with_token("local-u", tx_a, Some("token-a".to_string()));
        hub.register_with_token("local-u", tx_b, Some("token-b".to_string()));

        let online = hub
            .online_snapshot(&["local-u".to_string(), "remote-u".to_string()])
            .await;
        assert!(online.iter().any(|entry| entry["userId"] == "local-u"));
        assert!(online.iter().any(|entry| entry["userId"] == "remote-u"
            && entry["status"] == "online"
            && entry["stale"] == false));
        let members = hub.voice_members_all("room-a").await;
        assert!(members.contains(&"local-u".to_string()));
        assert!(members.contains(&"remote-u".to_string()));
        let snapshot = hub.voice_snapshot_all(false).await;
        assert_eq!(snapshot.len(), 2);

        // Forwarded delivery stops at the local hub; a normal send forwards once.
        let payload = json!({ "type": "test", "value": 1 });
        assert_eq!(hub.deliver_local(&["local-u".to_string()], &payload), 2);
        assert!(peer_state.posts.lock().unwrap().is_empty());
        hub.send_to_user("local-u", &payload);
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while peer_state.posts.lock().unwrap().is_empty() {
            assert!(
                tokio::time::Instant::now() < deadline,
                "forward did not arrive"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(peer_state.posts.lock().unwrap().len(), 1);

        while rx_a.try_recv().is_ok() {}
        while rx_b.try_recv().is_ok() {}
        // Closing one session keeps the socket with keepToken open.
        assert_eq!(
            hub.close_user_keep("local-u", "changed password", Some("token-a")),
            1
        );
        assert!(rx_a.try_recv().is_err());
        let control = rx_b.try_recv().expect("close control");
        assert_eq!(control[crate::hub::CLOSE_CONTROL]["code"], 4401);

        // maxJoinedAt protects a newer seat.
        let old = json!({ "roomId": "room-a", "userId": "local-u", "maxJoinedAt": 50 });
        assert_eq!(hub.evict_voice_seats(&[old]), (0, Vec::new()));
        let fresh = json!({ "roomId": "room-a", "userId": "local-u", "maxJoinedAt": 200 });
        let (left, removed) = hub.evict_voice_seats(&[fresh]);
        assert_eq!(left, 1);
        assert_eq!(removed, vec!["room-a".to_string()]);
        assert_eq!(bus.stats()["voiceEvictions"], 1);

        // Stage patches keep listeners muted and hands lowered.
        hub.voice().join(
            "room-a",
            "listener-u",
            crate::Seat::stage("listener", true, false, 300),
        );
        assert!(hub.apply_voice_stage_patch(
            "room-a",
            "listener-u",
            &json!({ "stageRole": "speaker", "handRaised": true, "muted": false })
        ));
        let seat = hub.voice().seat("room-a", "listener-u").expect("seat");
        assert_eq!(seat.stage_role.as_deref(), Some("speaker"));
        assert!(!seat.hand_raised);
        assert!(!seat.muted);
        assert!(hub.apply_voice_stage_patch("room-a", "listener-u", &json!({ "muted": false })));
        hub.voice().update("room-a", "listener-u", |seat| {
            seat.stage_role = Some("listener".to_string());
        });
        assert!(hub.apply_voice_stage_patch("room-a", "listener-u", &json!({ "muted": false })));
        assert!(hub.voice().seat("room-a", "listener-u").unwrap().muted);
        assert!(!hub.apply_voice_stage_patch("room-a", "missing", &json!({})));

        let health = hub.voice_health();
        assert_eq!(health["localSeats"], 1);
        assert_eq!(health["drift"]["state"], "off");
    }
}
