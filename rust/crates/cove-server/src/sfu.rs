//! SFU join tokens, ported from Node `routes/sfu.mjs` and `sfu.mjs`.
//!
//! Live voice room seats come from the shared Rust realtime hub (`Hub::voice`),
//! which the realtime gateway fills on `voice:join` and stage actions, plus
//! the peer voice snapshot from the multi-region bus. Stage tokens check those
//! live speaker seats with Node's `sfuPublishPolicy`; voice channels always
//! publish.

use crate::access::{
    channel_access, is_blocked_either, member_timeout, needs_screening, signed_user,
    VIEW_CHANNEL_BIT,
};
use crate::auth::{error, take_rate_limit};
use crate::guild::db_fail;
use crate::util::js_len;
use crate::{now_ms, AppState};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::Engine;
use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const SFU_TOKEN_TTL_SECONDS: i64 = 2 * 60 * 60;
const SFU_MAX_STAGE_SPEAKERS: usize = 8;
const SFU_WEBHOOK_TOLERANCE_SECONDS: f64 = 10.0;

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct SfuConfig {
    pub enabled: bool,
    pub url: String,
    pub api_key: String,
    pub api_secret: String,
}

fn env_trim(name: &str) -> String {
    std::env::var(name).unwrap_or_default().trim().to_string()
}

/// Node `sfuConfig`: enabled only when URL, key and a 16+ char secret exist.
pub(crate) fn sfu_config_from(url: &str, api_key: &str, api_secret: &str) -> SfuConfig {
    let url = url.trim().trim_end_matches('/').to_string();
    let api_key = api_key.trim().to_string();
    let api_secret = api_secret.trim().to_string();
    if url.is_empty() || api_key.is_empty() || js_len(&api_secret) < 16 {
        return SfuConfig {
            enabled: false,
            url: String::new(),
            api_key: String::new(),
            api_secret: String::new(),
        };
    }
    SfuConfig {
        enabled: true,
        url,
        api_key,
        api_secret,
    }
}

fn region_suffix(region: &str) -> Option<String> {
    let text = region.trim().to_ascii_uppercase();
    if text.is_empty()
        || text.len() > 24
        || !text.bytes().all(|byte| {
            byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_' || byte == b'-'
        })
    {
        return None;
    }
    Some(text)
}

fn env_pick(name: &str, region: Option<&str>) -> String {
    if let Some(suffix) = region.and_then(region_suffix) {
        let scoped = std::env::var(format!("{name}_{suffix}"))
            .unwrap_or_default()
            .trim()
            .to_string();
        if !scoped.is_empty() {
            return scoped;
        }
    }
    env_trim(name)
}

/// Reads one region's SFU settings; missing regional values fall back to the
/// shared names, like Node `sfuConfig`.
pub(crate) fn sfu_config_for_region(region: Option<&str>) -> SfuConfig {
    sfu_config_from(
        &env_pick("SFU_URL", region),
        &env_pick("SFU_API_KEY", region),
        &env_pick("SFU_API_SECRET", region),
    )
}

/// Uses the machine's Fly region (`FLY_REGION`) when it has its own SFU URL.
pub(crate) fn sfu_config_from_env() -> SfuConfig {
    let region = std::env::var("FLY_REGION").unwrap_or_default();
    sfu_config_for_region(Some(&region))
}

/// Every enabled SFU configuration (shared plus each regional entry).
pub(crate) fn sfu_configs_from_env() -> Vec<SfuConfig> {
    let mut configs: Vec<SfuConfig> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut add = |config: SfuConfig| {
        if !config.enabled {
            return;
        }
        let key = format!(
            "{}\u{0}{}\u{0}{}",
            config.url, config.api_key, config.api_secret
        );
        if seen.insert(key) {
            configs.push(config);
        }
    };
    add(sfu_config_for_region(None));
    let mut regions: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    for (name, _) in std::env::vars() {
        let suffix = ["SFU_URL_", "SFU_API_KEY_", "SFU_API_SECRET_"]
            .iter()
            .find_map(|prefix| name.strip_prefix(prefix));
        if let Some(suffix) = suffix {
            if region_suffix(suffix).is_some() {
                regions.insert(suffix.to_string());
            }
        }
    }
    for region in regions {
        add(sfu_config_for_region(Some(&region)));
    }
    configs
}

/// DM, group and hangout calls use the SFU only when `SFU_DM=1`.
pub(crate) fn sfu_dm_enabled() -> bool {
    env_trim("SFU_DM") == "1"
}

fn sfu_server_api_enabled() -> bool {
    !matches!(
        env_trim("SFU_SERVER_API").to_ascii_lowercase().as_str(),
        "off" | "0" | "false"
    )
}

/// Converts a LiveKit URL (http, https, ws or wss) to its server API base.
pub(crate) fn sfu_api_base(raw: &str) -> Option<String> {
    let text = raw.trim();
    let converted = if let Some(rest) = text.strip_prefix("ws://") {
        format!("http://{rest}")
    } else if let Some(rest) = text.strip_prefix("wss://") {
        format!("https://{rest}")
    } else if text.starts_with("http://") || text.starts_with("https://") {
        text.to_string()
    } else {
        return None;
    };
    let parsed = url::Url::parse(&converted).ok()?;
    parsed.host_str()?;
    Some(parsed.as_str().trim_end_matches('/').to_string())
}

/// Short-lived LiveKit server API token for room admin or room delete.
pub(crate) fn sfu_admin_token(
    config: &SfuConfig,
    grant: &Value,
    now_ms: u64,
    ttl_seconds: i64,
) -> String {
    let issued_at = (now_ms as i64).div_euclid(1000);
    let expires_at = issued_at + ttl_seconds.clamp(30, 3600);
    let header = r#"{"alg":"HS256","typ":"JWT"}"#;
    let payload = format!(
        r#"{{"iss":{},"nbf":{},"iat":{},"exp":{},"video":{}}}"#,
        json_string(&config.api_key),
        issued_at - 5,
        issued_at,
        expires_at,
        grant
    );
    let head = b64url(header.as_bytes());
    let body = b64url(payload.as_bytes());
    let data = format!("{head}.{body}");
    format!("{data}.{}", sign(&data, &config.api_secret))
}

async fn sfu_rpc(config: &SfuConfig, method: &str, body: &Value, now_ms: u64) -> bool {
    if !config.enabled || !sfu_server_api_enabled() {
        return false;
    }
    let Some(base) = sfu_api_base(&config.url) else {
        return false;
    };
    let room = body.get("room").and_then(Value::as_str).unwrap_or("");
    let grant = if method == "DeleteRoom" {
        json!({ "roomCreate": true })
    } else {
        json!({ "roomAdmin": true, "room": room })
    };
    let token = sfu_admin_token(config, &grant, now_ms, 600);
    let client = match reqwest::Client::builder()
        .timeout(std::time::Duration::from_millis(2_500))
        .build()
    {
        Ok(client) => client,
        Err(error) => {
            tracing::warn!(%error, "sfu server API client failed");
            return false;
        }
    };
    let url = format!("{base}/twirp/livekit.RoomService/{method}");
    match client
        .post(&url)
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/json")
        .json(body)
        .send()
        .await
    {
        Ok(response) => {
            let status = response.status();
            // A 404 means the participant or room is already gone, which is done.
            let gone = status.as_u16() == 404;
            let ok = status.is_success() || gone;
            if !ok {
                tracing::warn!(method, %status, "sfu server API call failed");
            }
            ok
        }
        Err(error) => {
            tracing::warn!(method, %error, "sfu server API call failed");
            false
        }
    }
}

async fn for_each_sfu_config_rpc(method: &str, body: Value) -> Vec<bool> {
    let mut results = Vec::new();
    for config in sfu_configs_from_env() {
        results.push(sfu_rpc(&config, method, &body, now_ms()).await);
    }
    results
}

fn spawn_sfu_rpc(method: &'static str, body: Value) {
    if !sfu_server_api_enabled() {
        return;
    }
    tokio::spawn(async move {
        let _ = for_each_sfu_config_rpc(method, body).await;
    });
}

/// Voice seats use a bare channel id; LiveKit room names carry a kind prefix.
fn sfu_room_name(room: &str) -> String {
    if room.starts_with("channel:") || room.starts_with("dm:") || room.starts_with("hangout:") {
        room.to_string()
    } else {
        format!("channel:{room}")
    }
}

/// Tells every configured SFU that a stage participant may or may not publish.
pub(crate) fn spawn_update_sfu_participant(room: String, identity: String, can_publish: bool) {
    spawn_sfu_rpc(
        "UpdateParticipant",
        json!({
            "room": sfu_room_name(&room),
            "identity": identity,
            "permission": {
                "canSubscribe": true,
                "canPublish": can_publish,
                "canPublishData": false,
            },
        }),
    );
}

/// Removes a participant from the SFU room after a voice eviction or kick.
pub(crate) fn spawn_remove_sfu_participant(room: String, identity: String) {
    spawn_sfu_rpc(
        "RemoveParticipant",
        json!({ "room": sfu_room_name(&room), "identity": identity }),
    );
}

/// Closes a LiveKit room after its channel or server is deleted.
pub(crate) fn spawn_delete_sfu_room(room: String) {
    spawn_sfu_rpc("DeleteRoom", json!({ "room": sfu_room_name(&room) }));
}

/// Node `sfuPublishPolicy`: voice may publish; stage only seated speakers.
pub(crate) fn sfu_publish_policy(
    channel_type: &str,
    seats: &[Value],
    user_id: &str,
    max_speakers: usize,
) -> bool {
    if channel_type == "voice" {
        return true;
    }
    if channel_type != "stage" {
        return false;
    }
    let speakers: Vec<&Value> = seats
        .iter()
        .filter(|entry| entry.get("stageRole").and_then(Value::as_str) == Some("speaker"))
        .collect();
    speakers.len() <= max_speakers
        && speakers
            .iter()
            .any(|entry| entry.get("userId").and_then(Value::as_str) == Some(user_id))
}

fn b64url(bytes: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

fn json_string(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_string())
}

fn sign(data: &str, secret: &str) -> String {
    let Ok(mut mac) = Hmac::<Sha256>::new_from_slice(secret.as_bytes()) else {
        return String::new();
    };
    mac.update(data.as_bytes());
    b64url(&mac.finalize().into_bytes())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct MintedSfuToken {
    pub token: String,
    pub room: String,
    pub expires_at_ms: i64,
    pub can_publish: bool,
    pub url: String,
}

/// Node `mintSfuToken`. JSON key order follows Node so the signed token is
/// identical for the same inputs.
#[allow(clippy::too_many_arguments)]
pub(crate) fn mint_sfu_token(
    user_id: &str,
    display_name: &str,
    room: &str,
    can_publish: bool,
    metadata: &str,
    now_ms: u64,
    ttl_seconds: i64,
    config: &SfuConfig,
) -> Option<MintedSfuToken> {
    if !config.enabled {
        return None;
    }
    // Node `Math.floor(now / 1000)` floors milliseconds.
    let issued_at = (now_ms as i64).div_euclid(1000);
    let ttl = if ttl_seconds == 0 {
        SFU_TOKEN_TTL_SECONDS
    } else {
        ttl_seconds
    };
    let clamped = ttl.clamp(30, 24 * 3600);
    let expires_at = issued_at + clamped;
    let header = r#"{"alg":"HS256","typ":"JWT"}"#;
    let video = format!(
        r#"{{"room":{},"roomJoin":true,"canPublish":{},"canSubscribe":true,"canPublishData":false}}"#,
        json_string(room),
        if can_publish { "true" } else { "false" }
    );
    let payload = format!(
        r#"{{"iss":{},"sub":{},"name":{},"nbf":{},"iat":{},"exp":{},"metadata":{},"video":{}}}"#,
        json_string(&config.api_key),
        json_string(user_id),
        json_string(display_name),
        issued_at - 5,
        issued_at,
        expires_at,
        json_string(metadata),
        video
    );
    let head = b64url(header.as_bytes());
    let body = b64url(payload.as_bytes());
    let data = format!("{head}.{body}");
    let signature = sign(&data, &config.api_secret);
    Some(MintedSfuToken {
        token: format!("{data}.{signature}"),
        room: room.to_string(),
        expires_at_ms: expires_at * 1000,
        can_publish,
        url: config.url.clone(),
    })
}

#[cfg(test)]
pub(crate) fn verify_sfu_token(token: &str, secret: &str, now_ms: u64) -> Option<Value> {
    let parts: Vec<&str> = token.split('.').collect();
    if parts.len() != 3 {
        return None;
    }
    let expected = sign(&format!("{}.{}", parts[0], parts[1]), secret);
    if !crate::auth::constant_time_equal(parts[2].as_bytes(), expected.as_bytes()) {
        return None;
    }
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(parts[1])
        .ok()?;
    let payload: Value = serde_json::from_slice(&bytes).ok()?;
    let exp = payload.get("exp")?.as_f64()? * 1000.0;
    if exp <= now_ms as f64 {
        return None;
    }
    Some(payload)
}

/// Verifies a LiveKit webhook request. LiveKit puts a bare JWT (or a
/// Bearer-prefixed one behind a proxy) in Authorization: HS256 with the API
/// secret, `iss` = API key, an expiry, and `sha256` = standard base64 SHA-256
/// of the raw request body.
pub(crate) fn verify_sfu_webhook(
    raw_body: &[u8],
    authorization: Option<&str>,
    api_key: &str,
    api_secret: &str,
    now_ms: u64,
) -> Option<Value> {
    let raw_header = authorization?.trim();
    let token = if raw_header
        .as_bytes()
        .get(..7)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(b"Bearer "))
    {
        raw_header[7..].trim()
    } else {
        raw_header
    };
    if token.is_empty() {
        return None;
    }
    let parts: Vec<&str> = token.split('.').collect();
    if parts.len() != 3 {
        return None;
    }
    let header_bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(parts[0])
        .ok()?;
    let header: Value = serde_json::from_slice(&header_bytes).ok()?;
    if header.get("alg").and_then(Value::as_str) != Some("HS256") {
        return None;
    }
    let expected = sign(&format!("{}.{}", parts[0], parts[1]), api_secret);
    if !crate::auth::constant_time_equal(parts[2].as_bytes(), expected.as_bytes()) {
        return None;
    }
    let payload_bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(parts[1])
        .ok()?;
    let claims: Value = serde_json::from_slice(&payload_bytes).ok()?;
    if !claims.is_object() {
        return None;
    }
    if claims.get("iss").and_then(Value::as_str) != Some(api_key) {
        return None;
    }
    let now_seconds = now_ms as f64 / 1000.0;
    let exp = claims.get("exp").and_then(Value::as_f64)?;
    if !exp.is_finite() || exp + SFU_WEBHOOK_TOLERANCE_SECONDS < now_seconds {
        return None;
    }
    if let Some(nbf) = claims.get("nbf") {
        let nbf = nbf.as_f64()?;
        if !nbf.is_finite() || nbf > now_seconds + SFU_WEBHOOK_TOLERANCE_SECONDS {
            return None;
        }
    }
    let claimed_hash = claims.get("sha256").and_then(Value::as_str)?;
    if claimed_hash.is_empty() {
        return None;
    }
    let expected_hash = base64::engine::general_purpose::STANDARD.encode(Sha256::digest(raw_body));
    if !crate::auth::constant_time_equal(claimed_hash.as_bytes(), expected_hash.as_bytes()) {
        return None;
    }
    Some(claims)
}

async fn display_name_for(pool: &sqlx::PgPool, user_id: &str) -> Result<String, sqlx::Error> {
    let profile: Option<(String, String)> =
        sqlx::query_as("SELECT username, display_name FROM users WHERE id = $1")
            .bind(user_id)
            .fetch_optional(pool)
            .await?;
    let (username, display_name) = profile.unwrap_or_default();
    Ok(if !display_name.is_empty() {
        display_name
    } else if !username.is_empty() {
        username
    } else {
        user_id.to_string()
    })
}

async fn dm_call_allowed(
    pool: &sqlx::PgPool,
    dm_id: &str,
    user_id: &str,
) -> Result<bool, sqlx::Error> {
    type DmCallRow = (Option<String>, Option<String>, bool, String, bool);
    let row: Option<DmCallRow> = sqlx::query_as(
        "SELECT d.user_a, d.user_b, d.is_group, d.request_state,
                (d.user_a = $2 OR d.user_b = $2 OR EXISTS
                  (SELECT 1 FROM dm_members m WHERE m.dm_id = d.id AND m.user_id = $2))
           FROM dms d WHERE d.id = $1",
    )
    .bind(dm_id)
    .bind(user_id)
    .fetch_optional(pool)
    .await?;
    let Some((user_a, user_b, is_group, request_state, member)) = row else {
        return Ok(false);
    };
    if !member {
        return Ok(false);
    }
    if !is_group && request_state != "accepted" {
        return Ok(false);
    }
    if !is_group {
        let other = if user_a.as_deref() == Some(user_id) {
            user_b.as_deref()
        } else {
            user_a.as_deref()
        };
        if is_blocked_either(pool, user_id, other).await? {
            return Ok(false);
        }
    }
    Ok(true)
}

async fn hangout_call_allowed(
    pool: &sqlx::PgPool,
    hangout_id: &str,
    user_id: &str,
) -> Result<bool, sqlx::Error> {
    let member: Option<i32> =
        sqlx::query_scalar("SELECT 1 FROM hangout_members WHERE hangout_id = $1 AND user_id = $2")
            .bind(hangout_id)
            .bind(user_id)
            .fetch_optional(pool)
            .await?;
    if member.is_none() {
        return Ok(false);
    }
    let blocked: Option<i32> = sqlx::query_scalar(
        "SELECT 1 FROM hangout_members hm
           JOIN blocks b
             ON (b.blocker_id = $2 AND b.blocked_id = hm.user_id)
             OR (b.blocker_id = hm.user_id AND b.blocked_id = $2)
          WHERE hm.hangout_id = $1 AND hm.user_id <> $2 LIMIT 1",
    )
    .bind(hangout_id)
    .bind(user_id)
    .fetch_optional(pool)
    .await?;
    Ok(blocked.is_none())
}

/// POST `/api/channels/:channelId/voice/sfu-token`.
pub(crate) async fn sfu_token(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(channel_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let now = now_ms();
    if !take_rate_limit(&format!("sfu-token:{user_id}"), 60, 60_000, now) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let config = sfu_config_from_env();
    if !config.enabled {
        return error(
            StatusCode::SERVICE_UNAVAILABLE,
            "SFU voice is not configured on this server.",
        );
    }
    let channel: Option<(String, String, String)> =
        match sqlx::query_as("SELECT id, guild_id, type FROM channels WHERE id = $1")
            .bind(&channel_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "sfu channel lookup"),
        };
    let Some((channel_id, guild_id, channel_type)) = channel else {
        return error(StatusCode::NOT_FOUND, "Voice channel not found.");
    };
    if channel_type != "voice" && channel_type != "stage" {
        return error(StatusCode::NOT_FOUND, "Voice channel not found.");
    }
    let seen = match channel_access(&pool, &channel_id, &guild_id, &user_id).await {
        Ok(Some(access)) => access.bits & VIEW_CHANNEL_BIT != 0,
        Ok(None) => false,
        Err(db_error) => return db_fail(db_error, "sfu channel access"),
    };
    if !seen {
        return error(StatusCode::NOT_FOUND, "Voice channel not found.");
    }
    match needs_screening(&pool, &guild_id, &user_id).await {
        Ok(true) => {
            return error(
                StatusCode::FORBIDDEN,
                "Accept the server rules before joining voice.",
            )
        }
        Ok(false) => {}
        Err(db_error) => return db_fail(db_error, "sfu screening check"),
    }
    match member_timeout(&pool, &guild_id, &user_id, now as i64).await {
        Ok(until) if until > now as i64 => {
            return error(StatusCode::FORBIDDEN, "You are timed out in this server.")
        }
        Ok(_) => {}
        Err(db_error) => return db_fail(db_error, "sfu timeout check"),
    }
    let mut seats = if channel_type == "stage" {
        let mut merged = state.realtime_hub().voice_seats(&channel_id);
        for entry in crate::bus_bridge::remote_voice_members().await {
            if entry.get("channelId").and_then(Value::as_str) != Some(channel_id.as_str()) {
                continue;
            }
            let Some(seat_user) = entry.get("userId").and_then(Value::as_str) else {
                continue;
            };
            if merged
                .iter()
                .any(|seat| seat.get("userId").and_then(Value::as_str) == Some(seat_user))
            {
                continue;
            }
            merged.push(entry);
        }
        merged
    } else {
        Vec::new()
    };
    seats.retain(|seat| seat.get("channelId").and_then(Value::as_str) == Some(channel_id.as_str()));
    let can_publish = sfu_publish_policy(&channel_type, &seats, &user_id, SFU_MAX_STAGE_SPEAKERS);
    let room = format!("channel:{channel_id}");
    let display_name = match display_name_for(&pool, &user_id).await {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "sfu profile lookup"),
    };
    let role = if channel_type == "stage" {
        if can_publish {
            "speaker"
        } else {
            "listener"
        }
    } else {
        "speaker"
    };
    let metadata = format!(
        r#"{{"guildId":{},"channelId":{},"role":{},"displayName":{}}}"#,
        json_string(&guild_id),
        json_string(&channel_id),
        json_string(role),
        json_string(&display_name)
    );
    let Some(minted) = mint_sfu_token(
        &user_id,
        &display_name,
        &room,
        can_publish,
        &metadata,
        now,
        SFU_TOKEN_TTL_SECONDS,
        &config,
    ) else {
        return error(
            StatusCode::SERVICE_UNAVAILABLE,
            "SFU voice is not configured on this server.",
        );
    };
    (
        StatusCode::OK,
        Json(json!({
            "enabled": true,
            "token": minted.token,
            "room": minted.room,
            "expiresAt": minted.expires_at_ms,
            "canPublish": minted.can_publish,
            "url": minted.url,
        })),
    )
        .into_response()
}

async fn sfu_call_token(state: AppState, headers: HeaderMap, id: String, dm: bool) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let now = now_ms();
    if !take_rate_limit(&format!("sfu-token:{user_id}"), 60, 60_000, now) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let config = sfu_config_from_env();
    if !config.enabled {
        return error(
            StatusCode::SERVICE_UNAVAILABLE,
            "SFU voice is not configured on this server.",
        );
    }
    if !sfu_dm_enabled() {
        return error(
            StatusCode::SERVICE_UNAVAILABLE,
            "SFU calls are not enabled on this server.",
        );
    }
    let allowed = if dm {
        dm_call_allowed(&pool, &id, &user_id).await
    } else {
        hangout_call_allowed(&pool, &id, &user_id).await
    };
    match allowed {
        Ok(true) => {}
        Ok(false) => return error(StatusCode::NOT_FOUND, "Call not found."),
        Err(db_error) => return db_fail(db_error, "sfu call access check"),
    }
    let display_name = match display_name_for(&pool, &user_id).await {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "sfu profile lookup"),
    };
    let room = if dm {
        format!("dm:{id}")
    } else {
        format!("hangout:{id}")
    };
    let extra_key = if dm { "dmId" } else { "hangoutId" };
    let metadata = format!(
        r#"{{"{extra_key}":{},"channelId":{},"role":"speaker","displayName":{}}}"#,
        json_string(&id),
        json_string(&room),
        json_string(&display_name)
    );
    let Some(minted) = mint_sfu_token(
        &user_id,
        &display_name,
        &room,
        true,
        &metadata,
        now,
        SFU_TOKEN_TTL_SECONDS,
        &config,
    ) else {
        return error(
            StatusCode::SERVICE_UNAVAILABLE,
            "SFU voice is not configured on this server.",
        );
    };
    (
        StatusCode::OK,
        Json(json!({
            "enabled": true,
            "token": minted.token,
            "room": minted.room,
            "expiresAt": minted.expires_at_ms,
            "canPublish": minted.can_publish,
            "url": minted.url,
        })),
    )
        .into_response()
}

/// POST `/api/dms/:dmId/call/sfu-token`.
pub(crate) async fn sfu_dm_token(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(dm_id): Path<String>,
) -> Response {
    sfu_call_token(state, headers, dm_id, true).await
}

/// POST `/api/hangouts/:hangoutId/call/sfu-token`.
pub(crate) async fn sfu_hangout_token(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(hangout_id): Path<String>,
) -> Response {
    sfu_call_token(state, headers, hangout_id, false).await
}

pub(crate) fn routes() -> axum::Router<AppState> {
    use axum::routing::post;
    axum::Router::new()
        .route(
            "/api/channels/{channel_id}/voice/sfu-token",
            post(sfu_token),
        )
        .route("/api/dms/{dm_id}/call/sfu-token", post(sfu_dm_token))
        .route(
            "/api/hangouts/{hangout_id}/call/sfu-token",
            post(sfu_hangout_token),
        )
        .route("/api/sfu/webhook", post(crate::sfu_webhook::receive))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_matches_node_rules() {
        assert!(!sfu_config_from("", "key", "0123456789abcdef").enabled);
        assert!(!sfu_config_from("https://x", "", "0123456789abcdef").enabled);
        assert!(!sfu_config_from("https://x", "key", "short").enabled);
        assert!(!sfu_config_from("https://x", "key", "0123456789abcde ").enabled);
        let ready = sfu_config_from(" https://sfu.example/// ", " key ", " 0123456789abcdef ");
        assert!(ready.enabled);
        assert_eq!(ready.url, "https://sfu.example");
        assert_eq!(ready.api_key, "key");
        assert_eq!(ready.api_secret, "0123456789abcdef");
        // Secret length is measured in UTF-16 units like JavaScript.
        let sixteen_emoji = "😀".repeat(8);
        assert_eq!(js_len(&sixteen_emoji), 16);
        assert!(sfu_config_from("https://x", "key", &sixteen_emoji).enabled);
        let fifteen = "😀".repeat(7) + "a";
        assert_eq!(js_len(&fifteen), 15);
        assert!(!sfu_config_from("https://x", "key", &fifteen).enabled);
    }

    #[test]
    fn publish_policy_matches_node() {
        let seats = vec![
            json!({"userId": "a", "stageRole": "speaker"}),
            json!({"userId": "b", "stageRole": "listener"}),
        ];
        assert!(sfu_publish_policy("voice", &[], "anyone", 8));
        assert!(!sfu_publish_policy("text", &seats, "a", 8));
        assert!(sfu_publish_policy("stage", &seats, "a", 8));
        assert!(!sfu_publish_policy("stage", &seats, "b", 8));
        let many: Vec<Value> = (0..9)
            .map(|index| json!({"userId": format!("u{index}"), "stageRole": "speaker"}))
            .collect();
        assert!(!sfu_publish_policy("stage", &many, "u0", 8));
        let eight: Vec<Value> = (0..8)
            .map(|index| json!({"userId": format!("u{index}"), "stageRole": "speaker"}))
            .collect();
        assert!(sfu_publish_policy("stage", &eight, "u0", 8));
    }

    #[test]
    fn stage_publish_policy_reads_live_hub_seats() {
        use cove_realtime::{Hub, Seat};
        let hub = Hub::new();
        hub.voice().join(
            "stage-1",
            "speaker-1",
            Seat::stage("speaker", false, false, 10),
        );
        hub.voice().join(
            "stage-1",
            "listener-1",
            Seat::stage("listener", true, false, 11),
        );
        let seats = hub.voice_seats("stage-1");
        assert!(sfu_publish_policy("stage", &seats, "speaker-1", 8));
        assert!(!sfu_publish_policy("stage", &seats, "listener-1", 8));
        assert!(sfu_publish_policy("voice", &seats, "anyone", 8));
        hub.voice().update("stage-1", "listener-1", |seat| {
            seat.stage_role = Some("speaker".into())
        });
        let seats = hub.voice_seats("stage-1");
        assert!(sfu_publish_policy("stage", &seats, "listener-1", 8));
    }

    #[test]
    fn token_is_a_valid_hs256_jwt_like_node() {
        let config = sfu_config_from("https://sfu.example", "key-1", "0123456789abcdef");
        let metadata = r#"{"guildId":"g1","channelId":"c1","role":"speaker","displayName":"Ada"}"#;
        let minted = mint_sfu_token(
            "user-1",
            "Ada",
            "channel:c1",
            true,
            metadata,
            1_797_854_400_250,
            SFU_TOKEN_TTL_SECONDS,
            &config,
        )
        .expect("token");
        assert_eq!(minted.room, "channel:c1");
        assert_eq!(minted.url, "https://sfu.example");
        assert!(minted.can_publish);
        let issued = 1_797_854_400i64;
        assert_eq!(minted.expires_at_ms, (issued + 7200) * 1000);
        let decoded = verify_sfu_token(&minted.token, "0123456789abcdef", 1_797_854_400_250)
            .expect("valid token");
        assert_eq!(decoded["iss"], "key-1");
        assert_eq!(decoded["sub"], "user-1");
        assert_eq!(decoded["name"], "Ada");
        assert_eq!(decoded["nbf"], issued - 5);
        assert_eq!(decoded["iat"], issued);
        assert_eq!(decoded["exp"], issued + 7200);
        assert_eq!(decoded["metadata"], metadata);
        assert_eq!(decoded["video"]["room"], "channel:c1");
        assert_eq!(decoded["video"]["roomJoin"], true);
        assert_eq!(decoded["video"]["canPublish"], true);
        assert_eq!(decoded["video"]["canSubscribe"], true);
        assert_eq!(decoded["video"]["canPublishData"], false);
        // Header must match Node's exact bytes so the signature matches.
        let head = minted.token.split('.').next().unwrap();
        let header = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(head)
            .unwrap();
        assert_eq!(
            String::from_utf8(header).unwrap(),
            r#"{"alg":"HS256","typ":"JWT"}"#
        );
        // Tampered and expired tokens fail verification.
        let tampered = minted.token.replace("eyJ", "eyK");
        assert!(verify_sfu_token(&tampered, "0123456789abcdef", 1_797_854_400_250).is_none());
        assert!(verify_sfu_token(
            &minted.token,
            "0123456789abcdef",
            (issued + 7200) as u64 * 1000
        )
        .is_none());
        // TTL clamp rules match Node.
        let short = mint_sfu_token(
            "user-1",
            "Ada",
            "channel:c1",
            false,
            "{}",
            1_000_000,
            5,
            &config,
        )
        .unwrap();
        let short_payload = verify_sfu_token(&short.token, "0123456789abcdef", 1_000_000).unwrap();
        assert_eq!(short_payload["exp"], 1000 + 30);
        let long = mint_sfu_token(
            "user-1",
            "Ada",
            "channel:c1",
            false,
            "{}",
            1_000_000,
            999_999,
            &config,
        )
        .unwrap();
        let long_payload = verify_sfu_token(&long.token, "0123456789abcdef", 1_000_000).unwrap();
        assert_eq!(long_payload["exp"], 1000 + 24 * 3600);
        let zero = mint_sfu_token(
            "user-1",
            "Ada",
            "channel:c1",
            false,
            "{}",
            1_000_000,
            0,
            &config,
        )
        .unwrap();
        let zero_payload = verify_sfu_token(&zero.token, "0123456789abcdef", 1_000_000).unwrap();
        assert_eq!(zero_payload["exp"], 1000 + SFU_TOKEN_TTL_SECONDS);
        let disabled = sfu_config_from("", "", "");
        assert!(mint_sfu_token(
            "user-1",
            "Ada",
            "channel:c1",
            false,
            "{}",
            1_000_000,
            0,
            &disabled
        )
        .is_none());
    }

    fn env_lock() -> std::sync::MutexGuard<'static, ()> {
        static LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
        LOCK.get_or_init(|| std::sync::Mutex::new(()))
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn restore_env(saved: Vec<(&'static str, Option<String>)>) {
        for (name, value) in saved {
            match value {
                Some(value) => std::env::set_var(name, value),
                None => std::env::remove_var(name),
            }
        }
    }

    #[test]
    fn region_config_dm_flag_and_admin_token_match_node() {
        let _guard = env_lock();
        let names = [
            "SFU_URL",
            "SFU_URL_ZZREG",
            "SFU_API_KEY",
            "SFU_API_KEY_ZZREG",
            "SFU_API_SECRET",
            "SFU_API_SECRET_ZZREG",
            "FLY_REGION",
            "SFU_DM",
        ];
        let saved: Vec<(&'static str, Option<String>)> = names
            .iter()
            .map(|name| (*name, std::env::var(name).ok()))
            .collect();
        std::env::set_var("SFU_URL", "https://shared.example/");
        std::env::set_var("SFU_API_KEY", "shared-key");
        std::env::set_var("SFU_API_SECRET", "0123456789abcdef");
        std::env::set_var("SFU_URL_ZZREG", "https://region.example");
        std::env::set_var("SFU_API_KEY_ZZREG", "region-key");
        std::env::remove_var("SFU_API_SECRET_ZZREG");
        std::env::set_var("FLY_REGION", "zzreg");
        let local = sfu_config_from_env();
        assert!(local.enabled);
        assert_eq!(local.url, "https://region.example");
        assert_eq!(local.api_key, "region-key");
        assert_eq!(local.api_secret, "0123456789abcdef");
        let base = sfu_config_for_region(None);
        assert_eq!(base.url, "https://shared.example");
        let all = sfu_configs_from_env();
        assert!(all
            .iter()
            .any(|config| config.url == "https://shared.example"));
        assert!(all
            .iter()
            .any(|config| config.url == "https://region.example"));
        assert_eq!(region_suffix(" iad ").as_deref(), Some("IAD"));
        assert_eq!(region_suffix("bad/region"), None);
        assert_eq!(
            sfu_api_base("ws://127.0.0.1:7880/"),
            Some("http://127.0.0.1:7880".to_string())
        );
        assert_eq!(
            sfu_api_base("wss://sfu.example/"),
            Some("https://sfu.example".to_string())
        );
        assert_eq!(sfu_api_base("ftp://sfu.example"), None);
        assert_eq!(sfu_room_name("abc"), "channel:abc");
        assert_eq!(sfu_room_name("channel:abc"), "channel:abc");
        assert_eq!(sfu_room_name("dm:dm-1"), "dm:dm-1");
        assert_eq!(sfu_room_name("hangout:h-1"), "hangout:h-1");
        // A regional key/secret override without its own URL still adds a
        // usable SFU config from the shared URL.
        std::env::remove_var("SFU_API_KEY");
        std::env::remove_var("SFU_API_SECRET");
        std::env::remove_var("SFU_URL_ZZREG");
        std::env::set_var("SFU_API_KEY_ZZREG", "region-key");
        std::env::set_var("SFU_API_SECRET_ZZREG", "0123456789abcdef");
        let partial = sfu_configs_from_env();
        assert!(partial.iter().any(|config| {
            config.url == "https://shared.example"
                && config.api_key == "region-key"
                && config.api_secret == "0123456789abcdef"
        }));
        std::env::remove_var("SFU_API_KEY_ZZREG");
        std::env::remove_var("SFU_API_SECRET_ZZREG");
        std::env::set_var("SFU_API_KEY", "shared-key");
        std::env::set_var("SFU_API_SECRET", "0123456789abcdef");
        std::env::set_var("SFU_URL_ZZREG", "https://region.example");
        std::env::set_var("SFU_API_KEY_ZZREG", "region-key");
        std::env::remove_var("SFU_DM");
        assert!(!sfu_dm_enabled());
        std::env::set_var("SFU_DM", "1");
        assert!(sfu_dm_enabled());
        let config = sfu_config_from("https://x", "key", "0123456789abcdef");
        let token = sfu_admin_token(
            &config,
            &json!({ "roomAdmin": true, "room": "channel:c1" }),
            1_800_000_000_250,
            600,
        );
        let claims = verify_sfu_token(&token, "0123456789abcdef", 1_800_000_000_250).unwrap();
        assert_eq!(claims["iss"], "key");
        assert_eq!(claims["video"]["roomAdmin"], true);
        assert_eq!(claims["video"]["room"], "channel:c1");
        assert_eq!(
            claims["exp"].as_i64().unwrap() - claims["iat"].as_i64().unwrap(),
            600
        );
        restore_env(saved);
    }

    #[tokio::test]
    async fn sfu_rpc_posts_twirp_json_with_room_admin_token() {
        use axum::extract::OriginalUri;
        use axum::http::HeaderMap as TestHeaders;
        use axum::Json as TestJson;

        let saved = {
            let _guard = env_lock();
            let saved = vec![("SFU_SERVER_API", std::env::var("SFU_SERVER_API").ok())];
            std::env::remove_var("SFU_SERVER_API");
            saved
        };
        let seen: std::sync::Arc<std::sync::Mutex<Vec<(String, String, Value)>>> =
            std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let capture = seen.clone();
        let mock = axum::Router::new().route(
            "/twirp/livekit.RoomService/{method}",
            axum::routing::post(
                move |OriginalUri(uri): OriginalUri,
                      headers: TestHeaders,
                      body: TestJson<Value>| {
                    let capture = capture.clone();
                    async move {
                        let auth = headers
                            .get("authorization")
                            .and_then(|value| value.to_str().ok())
                            .unwrap_or("")
                            .to_string();
                        capture
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner())
                            .push((uri.path().to_string(), auth, body.0));
                        TestJson(json!({ "ok": true }))
                    }
                },
            ),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock sfu");
        let addr = listener.local_addr().expect("mock address");
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, mock).await;
        });
        let config = sfu_config_from(&format!("http://{addr}"), "test-key", "0123456789abcdef");
        let now = 1_800_000_000_250u64;
        let body = json!({
            "room": "channel:c1",
            "identity": "u1",
            "permission": { "canSubscribe": true, "canPublish": false, "canPublishData": false }
        });
        assert!(sfu_rpc(&config, "UpdateParticipant", &body, now).await);
        let calls = seen
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, "/twirp/livekit.RoomService/UpdateParticipant");
        let token = calls[0].1.strip_prefix("Bearer ").expect("bearer token");
        let claims = verify_sfu_token(token, "0123456789abcdef", now).expect("signed token");
        assert_eq!(claims["iss"], "test-key");
        assert_eq!(claims["video"]["roomAdmin"], true);
        assert_eq!(claims["video"]["room"], "channel:c1");
        assert_eq!(calls[0].2["room"], "channel:c1");
        assert_eq!(calls[0].2["identity"], "u1");
        assert_eq!(calls[0].2["permission"]["canPublish"], false);

        {
            let _guard = env_lock();
            std::env::set_var("SFU_SERVER_API", "off");
        }
        assert!(!sfu_rpc(&config, "DeleteRoom", &json!({ "room": "channel:c1" }), now).await);
        assert_eq!(
            seen.lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .len(),
            1,
            "the off switch must skip the request"
        );
        {
            let _guard = env_lock();
            restore_env(saved);
        }
        server.abort();
    }

    #[test]
    fn webhook_verification_matches_livekit_rules() {
        let body = br#"{"event":"participant_left"}"#;
        let now_seconds = 1_800_000_000i64;
        let secret = "0123456789abcdef";
        let make = |header: &str, claims: &Value| {
            let head = b64url(header.as_bytes());
            let payload = b64url(claims.to_string().as_bytes());
            let data = format!("{head}.{payload}");
            format!("{data}.{}", sign(&data, secret))
        };
        let claims = json!({
            "iss": "key",
            "nbf": now_seconds - 1,
            "exp": now_seconds + 300,
            "sha256": base64::engine::general_purpose::STANDARD.encode(Sha256::digest(body)),
        });
        let token = make(r#"{"alg":"HS256","typ":"JWT"}"#, &claims);
        let now_ms = now_seconds as u64 * 1000;
        assert!(verify_sfu_webhook(body, Some(&token), "key", secret, now_ms).is_some());
        assert!(verify_sfu_webhook(
            body,
            Some(&format!("Bearer {token}")),
            "key",
            secret,
            now_ms
        )
        .is_some());
        assert!(verify_sfu_webhook(body, Some(&token), "other-key", secret, now_ms).is_none());
        assert!(
            verify_sfu_webhook(body, Some(&token), "key", "wrong-secret-123", now_ms).is_none()
        );
        assert!(
            verify_sfu_webhook(br#"{"event":"other"}"#, Some(&token), "key", secret, now_ms)
                .is_none()
        );
        assert!(verify_sfu_webhook(
            body,
            Some(&token),
            "key",
            secret,
            (now_seconds + 400) as u64 * 1000
        )
        .is_none());
        let mut future = claims.clone();
        future["nbf"] = json!(now_seconds + 600);
        assert!(verify_sfu_webhook(
            body,
            Some(&make(r#"{"alg":"HS256","typ":"JWT"}"#, &future)),
            "key",
            secret,
            now_ms
        )
        .is_none());
        assert!(verify_sfu_webhook(
            body,
            Some(&make(r#"{"alg":"none"}"#, &claims)),
            "key",
            secret,
            now_ms
        )
        .is_none());
    }
}
