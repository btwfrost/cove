//! SFU join tokens, ported from Node `routes/sfu.mjs` and `sfu.mjs`.
//!
//! Live voice room seats come from the shared Rust realtime hub (`Hub::voice`),
//! which the realtime gateway fills on `voice:join` and stage actions, plus
//! the peer voice snapshot from the multi-region bus. Stage tokens check those
//! live speaker seats with Node's `sfuPublishPolicy`; voice channels always
//! publish.

use crate::access::{
    channel_access, member_timeout, needs_screening, signed_user, VIEW_CHANNEL_BIT,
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

pub(crate) fn sfu_config_from_env() -> SfuConfig {
    sfu_config_from(
        &env_trim("SFU_URL"),
        &env_trim("SFU_API_KEY"),
        &env_trim("SFU_API_SECRET"),
    )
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
    let profile: Option<(String, String)> =
        match sqlx::query_as("SELECT username, display_name FROM users WHERE id = $1")
            .bind(&user_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "sfu profile lookup"),
        };
    let (username, display_name) = profile.unwrap_or_default();
    let display_name = if !display_name.is_empty() {
        display_name
    } else if !username.is_empty() {
        username
    } else {
        user_id.clone()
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

pub(crate) fn routes() -> axum::Router<AppState> {
    use axum::routing::post;
    axum::Router::new()
        .route(
            "/api/channels/{channel_id}/voice/sfu-token",
            post(sfu_token),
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
