//! Public `/api/status` answer, ported from Node `server/status.mjs` and
//! `server/regions.mjs`.
//!
//! The answer is cached for five seconds like Node. Database row counts are a
//! snapshot taken once (warmed at router build when a database is configured),
//! so polling the page does not keep a free database awake. Region names,
//! blurbs and the configured region list follow Node's static tables.

use crate::{now_ms, AppState};
use axum::extract::State;
use axum::Json;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::time::Duration;

const STATUS_CACHE_MS: u64 = 5_000;
const PEER_TIMEOUT_MS: u64 = 1_800;
const EMAIL_TIMEOUT_MS: u64 = 3_000;
const COUNTS_TIMEOUT: Duration = Duration::from_secs(2);

const REGION_NAMES: &[(&str, &str)] = &[
    ("lhr", "London"),
    ("iad", "Virginia"),
    ("ewr", "New Jersey"),
    ("ord", "Chicago"),
    ("dfw", "Dallas"),
    ("lax", "Los Angeles"),
    ("sjc", "San Jose"),
    ("sea", "Seattle"),
    ("mia", "Miami"),
    ("phx", "Phoenix"),
    ("yyz", "Toronto"),
    ("fra", "Frankfurt"),
    ("ams", "Amsterdam"),
    ("cdg", "Paris"),
    ("mad", "Madrid"),
    ("arn", "Stockholm"),
    ("otp", "Bucharest"),
    ("waw", "Warsaw"),
    ("sin", "Singapore"),
    ("nrt", "Tokyo"),
    ("hkg", "Hong Kong"),
    ("syd", "Sydney"),
    ("bom", "Mumbai"),
    ("gru", "São Paulo"),
    ("gig", "Rio de Janeiro"),
    ("bog", "Bogotá"),
    ("scl", "Santiago"),
    ("qro", "Querétaro"),
    ("jnb", "Johannesburg"),
];

const REGION_BLURBS: &[(&str, &str)] = &[
    ("lhr", "Europe, the Middle East and Africa"),
    ("fra", "Europe, the Middle East and Africa"),
    ("ams", "Europe, the Middle East and Africa"),
    ("cdg", "Europe, the Middle East and Africa"),
    ("mad", "Europe, the Middle East and Africa"),
    ("arn", "Europe, the Middle East and Africa"),
    ("otp", "Europe, the Middle East and Africa"),
    ("waw", "Europe, the Middle East and Africa"),
    ("iad", "North and South America"),
    ("ewr", "North and South America"),
    ("ord", "North and South America"),
    ("dfw", "North and South America"),
    ("lax", "North and South America"),
    ("sjc", "North and South America"),
    ("sea", "North and South America"),
    ("mia", "North and South America"),
    ("phx", "North and South America"),
    ("yyz", "North and South America"),
    ("gru", "North and South America"),
    ("gig", "North and South America"),
    ("bog", "North and South America"),
    ("scl", "North and South America"),
    ("qro", "North and South America"),
    ("sin", "Asia and Oceania"),
    ("nrt", "Asia and Oceania"),
    ("hkg", "Asia and Oceania"),
    ("syd", "Asia and Oceania"),
    ("bom", "Asia and Oceania"),
    ("jnb", "Africa"),
];

/// Node `clean` in `regions.mjs`: trim, lowercase, safe characters, 12 max.
pub(crate) fn clean_region(raw: &str) -> String {
    raw.trim()
        .to_lowercase()
        .chars()
        .filter(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || *ch == '-')
        .take(12)
        .collect()
}

/// Node `regionName`: known place name, else uppercase code.
pub(crate) fn region_name(code: &str) -> String {
    let key = clean_region(code);
    if key.is_empty() {
        return String::new();
    }
    REGION_NAMES
        .iter()
        .find(|(name, _)| *name == key)
        .map(|(_, label)| (*label).to_string())
        .unwrap_or_else(|| key.to_uppercase())
}

/// Node `regionBlurb`: the area a place serves, in plain words.
pub(crate) fn region_blurb(code: &str) -> String {
    let key = clean_region(code);
    REGION_BLURBS
        .iter()
        .find(|(name, _)| *name == key)
        .map(|(_, label)| (*label).to_string())
        .unwrap_or_else(|| "A machine near you".to_string())
}

/// Node `REGION_CODES`: split, clean, drop empties, keep order and remove
/// duplicates. Defaults to `lhr,iad,sin` only when `COVE_REGIONS` is unset.
pub(crate) fn region_codes_from(raw: Option<&str>) -> Vec<String> {
    let source = raw.unwrap_or("lhr,iad,sin");
    let mut seen = HashSet::new();
    let mut codes = Vec::new();
    for part in source.split(',') {
        let code = clean_region(part);
        if !code.is_empty() && seen.insert(code.clone()) {
            codes.push(code);
        }
    }
    codes
}

fn env_region_codes() -> Vec<String> {
    let raw = std::env::var("COVE_REGIONS").ok();
    region_codes_from(raw.as_deref())
}

fn own_region() -> String {
    clean_region(&std::env::var("FLY_REGION").unwrap_or_default())
}

type CountsSnapshot = (Option<Value>, Option<u64>);
type CountsCache = Option<CountsSnapshot>;

fn counts_lock(state: &AppState) -> std::sync::MutexGuard<'_, CountsCache> {
    state
        .status_counts
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

async fn count_rows(state: &AppState) -> CountsSnapshot {
    let Some(pool) = state.db.as_ref() else {
        return (None, None);
    };
    if !state.database_configured() {
        return (None, None);
    }
    let query = sqlx::query_as::<_, (i64, i64, i64)>(
        "SELECT (SELECT count(*) FROM users)::bigint,
                (SELECT count(*) FROM guilds)::bigint,
                (SELECT count(*) FROM messages)::bigint",
    )
    .fetch_one(pool);
    match tokio::time::timeout(COUNTS_TIMEOUT, query).await {
        Ok(Ok((users, guilds, messages))) => (
            Some(json!({
                "users": users,
                "guilds": guilds,
                "messages": messages,
            })),
            Some(now_ms()),
        ),
        Ok(Err(error)) => {
            tracing::warn!(%error, "status counts query failed");
            (None, None)
        }
        Err(_) => {
            tracing::warn!("status counts query timed out");
            (None, None)
        }
    }
}

/// Takes the one database snapshot used by `/api/status`, like Node
/// `warmStatusCounts`. Safe to call more than once; the first result stays.
pub(crate) async fn warm_counts(state: &AppState) {
    if !state.database_configured() {
        return;
    }
    if counts_lock(state).is_some() {
        return;
    }
    let snapshot = count_rows(state).await;
    let mut cache = counts_lock(state);
    if cache.is_none() {
        *cache = Some(snapshot);
    }
}

fn status_cache_lock(state: &AppState) -> std::sync::MutexGuard<'_, Option<(u64, Value)>> {
    state
        .status_cache
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

async fn build_status(state: &AppState) -> Value {
    if state.database_configured() {
        let missing = counts_lock(state).is_none();
        if missing {
            warm_counts(state).await;
        }
    }
    let (data, counts_at) = counts_lock(state).clone().unwrap_or((None, None));
    // Node reports "down" (and ok: false) when no counts snapshot exists,
    // including when DATABASE_URL is unset.
    let database = if data.is_some() { "up" } else { "down" };

    let bus = state.realtime_hub().bus().stats();
    let bus_on = bus.get("on").and_then(Value::as_bool).unwrap_or(false);
    let configured = if bus_on {
        bus.get("peers").and_then(Value::as_u64).unwrap_or(0)
    } else {
        0
    };
    let peers = if bus_on {
        tokio::time::timeout(
            Duration::from_millis(PEER_TIMEOUT_MS),
            cove_realtime::bus::peer_health(),
        )
        .await
        .unwrap_or_default()
    } else {
        Vec::new()
    };
    let mut answered_ids = HashSet::new();
    for (index, peer) in peers.iter().enumerate() {
        if peer.get("ok") != Some(&Value::Bool(true)) {
            continue;
        }
        let id = peer
            .get("machineId")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("peer-{index}"));
        answered_ids.insert(id);
    }
    let answered_peers = answered_ids.len() as u64;
    let peer_network = json!({
        "enabled": bus_on,
        "configured": configured,
        "answered": configured.min(answered_peers),
        "failed": configured.saturating_sub(answered_peers),
    });

    let own = own_region();
    let codes = env_region_codes();
    let mut servers = Vec::with_capacity(codes.len());
    let mut checked_servers = 0usize;
    for code in &codes {
        let here = *code == own;
        let (server_state, rtt) = if here {
            (if database == "down" { "down" } else { "up" }, json!(0))
        } else if let Some(peer) = peers.iter().find(|peer| {
            peer.get("ok") == Some(&Value::Bool(true))
                && peer.get("region").and_then(Value::as_str) == Some(code.as_str())
        }) {
            ("up", peer.get("ms").cloned().unwrap_or_else(|| json!(0)))
        } else {
            ("unknown", Value::Null)
        };
        if server_state != "unknown" {
            checked_servers += 1;
        }
        servers.push(json!({
            "code": code,
            "name": region_name(code),
            "here": here,
            "blurb": region_blurb(code),
            "state": server_state,
            "rttMs": rtt,
        }));
    }

    let hub = state.realtime_hub();
    let seats = hub.voice_snapshot();
    let rooms: HashSet<String> = seats
        .iter()
        .filter_map(|seat| seat.get("channelId").and_then(Value::as_str))
        .map(str::to_string)
        .collect();
    let (connections, slow_down_closes) = state
        .realtime_limits
        .get()
        .map(|limits| (limits.connection_count(), limits.slow_down_close_count()))
        .unwrap_or((0, 0));

    let email = match tokio::time::timeout(
        Duration::from_millis(EMAIL_TIMEOUT_MS),
        crate::mail::mail_health(true, None),
    )
    .await
    {
        Ok(value) => value,
        Err(_) => crate::mail::mail_health_fallback(),
    };
    let email_state = email
        .get("state")
        .and_then(Value::as_str)
        .unwrap_or("error");
    let email_broken = email_state != "ok" && email_state != "off";

    let drift = hub.bus().last_drift();
    let checked_at = now_ms();
    json!({
        "ok": database != "down" && !email_broken,
        "version": state.version,
        "region": own,
        "regionName": region_name(&own),
        "servers": servers,
        "checkedServers": checked_servers,
        "totalServers": codes.len(),
        "uptimeSeconds": (state.started.elapsed().as_millis() as f64 / 1000.0).round() as u64,
        "database": database,
        "data": data,
        "countsAt": counts_at,
        "socket": {
            "connections": connections,
            "slowDownCloses": slow_down_closes,
        },
        "voiceRooms": rooms.len(),
        "peerNetwork": peer_network,
        "voice": {
            "localSeats": seats.len(),
            "evictions": bus.get("voiceEvictions").cloned().unwrap_or_else(|| json!(0)),
            "peerErrors": bus.get("peerFailures").cloned().unwrap_or_else(|| json!(0)),
            "duplicateEvents": bus.get("duplicateEvents").cloned().unwrap_or_else(|| json!(0)),
            "drift": drift.to_json(),
        },
        "email": email,
        "checkedAt": checked_at,
    })
}

/// `GET /api/status`, like Node `statusHandler` with the five-second cache.
pub(crate) async fn status(State(state): State<AppState>) -> Json<Value> {
    let now = now_ms();
    {
        let cache = status_cache_lock(&state);
        if let Some((at, body)) = cache.as_ref() {
            if now.saturating_sub(*at) < STATUS_CACHE_MS {
                return Json(body.clone());
            }
        }
    }
    let body = build_status(&state).await;
    *status_cache_lock(&state) = Some((now_ms(), body.clone()));
    Json(body)
}

/// Fills the count snapshot and status cache once when the router starts.
pub(crate) fn spawn_warm_status(state: &AppState) {
    if !state.database_configured() {
        return;
    }
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return;
    };
    let state = state.clone();
    handle.spawn(async move {
        warm_counts(&state).await;
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn regions_follow_node_tables() {
        assert_eq!(clean_region(" SJc-1 "), "sjc-1");
        assert_eq!(region_name("iad"), "Virginia");
        assert_eq!(region_name("xyz"), "XYZ");
        assert_eq!(region_name(""), "");
        assert_eq!(region_blurb("sjc"), "North and South America");
        assert_eq!(region_blurb("unknown"), "A machine near you");
        assert_eq!(
            region_codes_from(Some(" IAD,sjc,iad,,bad!code,toolongregioncode ")),
            vec!["iad", "sjc", "badcode", "toolongregio"]
        );
        assert_eq!(region_codes_from(None), vec!["lhr", "iad", "sin"]);
        assert!(region_codes_from(Some("")).is_empty());
    }
}
