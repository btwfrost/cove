//! Password login, second factor and logout, ported from the live Node auth routes.

use crate::account::{
    custom_status, media_url, read_token, suspension_active, COOKIE_NAME, SESSION_MS,
    SESSION_SECONDS,
};
use crate::config::{desktop_version_of, version_older, DESKTOP_MINIMUM};
use crate::{now_ms, AppState};
use axum::extract::{ConnectInfo, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::Engine;
use cove_protocol::{ApiError, LoginResponse, OkResponse, PublicUser};
use hmac::{Hmac, Mac};
use sha1::Sha1;
use sha2::{Digest, Sha256};
use sqlx::postgres::PgRow;
use sqlx::{PgPool, Row};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{LazyLock, Mutex, OnceLock};
use std::time::Duration;
use uuid::Uuid;

const LOGIN_LIMIT: u32 = 25;
const TWOFA_LIMIT: u32 = 15;
const LIMIT_WINDOW_MS: u64 = 10 * 60 * 1000;
const DUMMY_PASSWORD: &str = "cove-timing-equaliser";
const PREHASH_PREFIX: &str = "sha256$";
const TURNSTILE_URL: &str = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const BASE32_ALPHABET: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const ACCOUNT_COLUMNS: &str =
    "id, username, display_name, password_hash, avatar_color, status, tag, \
     accent, bio, custom_status_text, custom_status_emoji, totp_enabled, avatar_media_id, \
     banner_media_id, background_media_id, is_bot, plan, email, email_verified, pending_email, \
     suspended_at, suspended_until, suspension_reason, totp_secret, recovery_codes";

#[derive(Debug, Clone, Copy)]
struct LimitWindow {
    count: u32,
    started_at: u64,
    window_ms: u64,
}

static RATE_WINDOWS: LazyLock<Mutex<HashMap<String, LimitWindow>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub(crate) async fn login(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<serde_json::Value>,
) -> Response {
    let now = now_ms();
    let ip = client_ip(&headers, Some(peer.ip().to_string()));
    if !login_allowed(&ip, now) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many attempts. Wait a few minutes.",
        );
    }

    let user_agent = headers
        .get(header::USER_AGENT)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("");
    if let Some(desktop) = desktop_version_of(user_agent) {
        if version_older(&desktop, DESKTOP_MINIMUM) {
            return error(
                StatusCode::UPGRADE_REQUIRED,
                &format!(
                    "This Cove is {desktop}. Update to {DESKTOP_MINIMUM} or newer to sign in: covevoice.com/download/standard"
                ),
            );
        }
    }

    let turnstile_token = string_field(&body, "turnstileToken");
    if !verify_turnstile(&turnstile_token, &ip).await {
        return error(
            StatusCode::BAD_REQUEST,
            "Please finish the bot check and try again.",
        );
    }

    let username = string_field(&body, "username").trim().to_lowercase();
    let password = truncate_password(&string_field(&body, "password"));
    let Some(pool) = state.db.as_ref() else {
        return error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Database is not available.",
        );
    };
    let row = match find_account(pool, &username).await {
        Ok(row) => row,
        Err(err) => {
            tracing::warn!(%err, "login account lookup failed");
            return error(StatusCode::SERVICE_UNAVAILABLE, "Could not sign in.");
        }
    };

    let stored_hash = match &row {
        Some(row) => row
            .try_get::<String, _>("password_hash")
            .unwrap_or_default(),
        None => dummy_hash(),
    };
    let valid = tokio::task::spawn_blocking(move || verify_password(&password, &stored_hash))
        .await
        .unwrap_or(false);
    let Some(row) = row else {
        return error(
            StatusCode::UNAUTHORIZED,
            "Wrong username, email, or password.",
        );
    };
    if !valid {
        return error(
            StatusCode::UNAUTHORIZED,
            "Wrong username, email, or password.",
        );
    }

    let now_i64 = now as i64;
    let suspended_at: Option<i64> = row.try_get("suspended_at").unwrap_or_default();
    let suspended_until: Option<i64> = row.try_get("suspended_until").unwrap_or_default();
    if suspension_active(suspended_at, suspended_until, now_i64) {
        let reason: Option<String> = row.try_get("suspension_reason").unwrap_or_default();
        return error(
            StatusCode::FORBIDDEN,
            &suspension_message(suspended_until, reason.as_deref(), now_i64),
        );
    }

    let email: Option<String> = row.try_get("email").unwrap_or_default();
    let email_verified: Option<bool> = row.try_get("email_verified").unwrap_or_default();
    if let Some(email) = email.filter(|value| !value.is_empty()) {
        if !email_verified.unwrap_or(false) {
            let username: String = row.try_get("username").unwrap_or_default();
            return ok_json(
                LoginResponse::VerifyEmail {
                    verify_email: true,
                    username,
                    email,
                },
                None,
            );
        }
    }

    let totp_enabled: Option<bool> = row.try_get("totp_enabled").unwrap_or_default();
    if totp_enabled.unwrap_or(false) {
        if let Err(error) = sqlx::query("DELETE FROM login_challenges WHERE expires_at < $1")
            .bind(now_i64)
            .execute(pool)
            .await
        {
            tracing::warn!(%error, "could not clear old login challenges");
        }
        let challenge = new_token();
        let user_id: String = row.try_get("id").unwrap_or_default();
        if let Err(err) = sqlx::query(
            "INSERT INTO login_challenges (token, user_id, expires_at) VALUES ($1, $2, $3)",
        )
        .bind(&challenge)
        .bind(&user_id)
        .bind(now_i64 + 5 * 60_000)
        .execute(pool)
        .await
        {
            tracing::warn!(%err, "could not create login challenge");
            return error(StatusCode::SERVICE_UNAVAILABLE, "Could not sign in.");
        }
        return ok_json(
            LoginResponse::TwoFactor {
                two_factor: true,
                challenge,
            },
            None,
        );
    }

    let user = match public_user(&row) {
        Ok(user) => user,
        Err(err) => {
            tracing::warn!(%err, "login account row could not be read");
            return error(StatusCode::SERVICE_UNAVAILABLE, "Could not sign in.");
        }
    };
    let user_id: String = row.try_get("id").unwrap_or_default();
    let device = device_label(&headers);
    let token = match create_session(pool, &user_id, &device, now_i64).await {
        Ok(token) => token,
        Err(err) => {
            tracing::warn!(%err, "could not create login session");
            return error(StatusCode::SERVICE_UNAVAILABLE, "Could not sign in.");
        }
    };
    ok_json(
        LoginResponse::User {
            user: Box::new(user),
        },
        Some(session_cookie(&token, secure_request(&headers))),
    )
}

pub(crate) async fn twofa(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<serde_json::Value>,
) -> Response {
    let now = now_ms();
    let ip = client_ip(&headers, Some(peer.ip().to_string()));
    if !twofa_allowed(&ip, now) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many attempts. Wait a few minutes.",
        );
    }
    let challenge = string_field(&body, "challenge");
    let code = string_field(&body, "code");
    let Some(pool) = state.db.as_ref() else {
        return error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Database is not available.",
        );
    };
    let user_id = if challenge.is_empty() {
        None
    } else {
        match sqlx::query_scalar::<_, String>(
            "SELECT user_id FROM login_challenges WHERE token = $1 AND expires_at > $2",
        )
        .bind(&challenge)
        .bind(now as i64)
        .fetch_optional(pool)
        .await
        {
            Ok(user_id) => user_id,
            Err(err) => {
                tracing::warn!(%err, "2FA challenge lookup failed");
                return error(StatusCode::SERVICE_UNAVAILABLE, "Could not sign in.");
            }
        }
    };
    let Some(user_id) = user_id else {
        return error(StatusCode::UNAUTHORIZED, "That sign-in expired. Try again.");
    };
    let row = match find_account_by_id(pool, &user_id).await {
        Ok(row) => row,
        Err(err) => {
            tracing::warn!(%err, "2FA account lookup failed");
            return error(StatusCode::SERVICE_UNAVAILABLE, "Could not sign in.");
        }
    };
    if let Some(row) = &row {
        let suspended_at: Option<i64> = row.try_get("suspended_at").unwrap_or_default();
        let suspended_until: Option<i64> = row.try_get("suspended_until").unwrap_or_default();
        if suspension_active(suspended_at, suspended_until, now as i64) {
            let _ = sqlx::query("DELETE FROM login_challenges WHERE token = $1")
                .bind(&challenge)
                .execute(pool)
                .await;
            let reason: Option<String> = row.try_get("suspension_reason").unwrap_or_default();
            return error(
                StatusCode::FORBIDDEN,
                &suspension_message(suspended_until, reason.as_deref(), now as i64),
            );
        }
    }
    let Some(row) = row else {
        return error(StatusCode::UNAUTHORIZED, "Wrong code.");
    };
    if !take_rate_limit(&format!("twofa-user:{user_id}"), 5, LIMIT_WINDOW_MS, now) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many attempts. Wait a few minutes.",
        );
    }
    let accepted = match verify_second_factor(pool, &row, &code, now as i64).await {
        Ok(accepted) => accepted,
        Err(err) => {
            tracing::warn!(%err, "2FA code check failed");
            return error(StatusCode::SERVICE_UNAVAILABLE, "Could not sign in.");
        }
    };
    if !accepted {
        return error(StatusCode::UNAUTHORIZED, "Wrong code.");
    }
    if let Err(err) = sqlx::query("DELETE FROM login_challenges WHERE token = $1")
        .bind(&challenge)
        .execute(pool)
        .await
    {
        tracing::warn!(%err, "2FA challenge delete failed");
        return error(StatusCode::SERVICE_UNAVAILABLE, "Could not sign in.");
    }
    let user = match public_user(&row) {
        Ok(user) => user,
        Err(err) => {
            tracing::warn!(%err, "2FA account row could not be read");
            return error(StatusCode::SERVICE_UNAVAILABLE, "Could not sign in.");
        }
    };
    let device = device_label(&headers);
    let token = match create_session(pool, &user_id, &device, now as i64).await {
        Ok(token) => token,
        Err(err) => {
            tracing::warn!(%err, "could not create 2FA session");
            return error(StatusCode::SERVICE_UNAVAILABLE, "Could not sign in.");
        }
    };
    ok_json(
        LoginResponse::User {
            user: Box::new(user),
        },
        Some(session_cookie(&token, secure_request(&headers))),
    )
}

pub(crate) async fn logout(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Some(token) = read_token(&headers) {
        let Some(pool) = state.db.as_ref() else {
            return error(
                StatusCode::SERVICE_UNAVAILABLE,
                "Database is not available.",
            );
        };
        if let Err(err) = sqlx::query("DELETE FROM sessions WHERE token = $1")
            .bind(&token)
            .execute(pool)
            .await
        {
            tracing::warn!(%err, "logout session delete failed");
            return error(StatusCode::SERVICE_UNAVAILABLE, "Could not sign out.");
        }
        state.realtime_hub().close_session(&token, "signed out");
        crate::bus_bridge::revoke_session_peers(&token);
    }
    let mut response = Json(OkResponse { ok: true }).into_response();
    if let Ok(value) = HeaderValue::from_str(&clear_cookie(secure_request(&headers))) {
        response.headers_mut().insert(header::SET_COOKIE, value);
    }
    response
}

fn ok_json(body: LoginResponse, cookie: Option<String>) -> Response {
    let mut response = Json(body).into_response();
    if let Some(cookie) = cookie {
        if let Ok(value) = HeaderValue::from_str(&cookie) {
            response.headers_mut().insert(header::SET_COOKIE, value);
        }
    }
    response
}

pub(crate) fn json_with_cookie(
    status: StatusCode,
    body: serde_json::Value,
    cookie: Option<String>,
) -> Response {
    let mut response = (status, Json(body)).into_response();
    if let Some(cookie) = cookie {
        if let Ok(value) = HeaderValue::from_str(&cookie) {
            response.headers_mut().insert(header::SET_COOKIE, value);
        }
    }
    response
}

pub(crate) fn error(status: StatusCode, message: &str) -> Response {
    (
        status,
        Json(ApiError {
            error: message.to_string(),
        }),
    )
        .into_response()
}

fn js_coerce(value: &serde_json::Value, null_as_empty: bool) -> String {
    match value {
        serde_json::Value::Null if null_as_empty => String::new(),
        serde_json::Value::Null => "null".to_string(),
        serde_json::Value::String(value) => value.clone(),
        serde_json::Value::Number(value) => value.to_string(),
        serde_json::Value::Bool(value) => value.to_string(),
        serde_json::Value::Array(values) => values
            .iter()
            .map(|item| js_coerce(item, true))
            .collect::<Vec<_>>()
            .join(","),
        serde_json::Value::Object(_) => "[object Object]".to_string(),
    }
}

pub(crate) fn string_field(body: &serde_json::Value, key: &str) -> String {
    match body.get(key) {
        None | Some(serde_json::Value::Null) => String::new(),
        Some(value) => js_coerce(value, false),
    }
}

fn controller_header(headers: &HeaderMap, name: &str) -> String {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_string()
}

const CLOUDFLARE_V4_RANGES: [(&str, u8); 15] = [
    ("173.245.48.0", 20),
    ("103.21.244.0", 22),
    ("103.22.200.0", 22),
    ("103.31.4.0", 22),
    ("141.101.64.0", 18),
    ("108.162.192.0", 18),
    ("190.93.240.0", 20),
    ("188.114.96.0", 20),
    ("197.234.240.0", 22),
    ("198.41.128.0", 17),
    ("162.158.0.0", 15),
    ("104.16.0.0", 13),
    ("104.24.0.0", 14),
    ("172.64.0.0", 13),
    ("131.0.72.0", 22),
];

const CLOUDFLARE_V6_RANGES: [(&str, u8); 7] = [
    ("2400:cb00::", 32),
    ("2606:4700::", 32),
    ("2803:f800::", 32),
    ("2405:b500::", 32),
    ("2405:8100::", 32),
    ("2a06:98c0::", 29),
    ("2c0f:f248::", 32),
];

fn is_cloudflare(address: &str) -> bool {
    let address = address.trim();
    let Ok(ip) = address.parse::<std::net::IpAddr>() else {
        return false;
    };
    match ip {
        std::net::IpAddr::V4(ip) => {
            let value = u32::from(ip);
            CLOUDFLARE_V4_RANGES.iter().any(|(network, bits)| {
                let Ok(network) = network.parse::<std::net::Ipv4Addr>() else {
                    return false;
                };
                let mask = if *bits == 0 {
                    0
                } else {
                    u32::MAX << (32 - u32::from(*bits))
                };
                (value & mask) == (u32::from(network) & mask)
            })
        }
        std::net::IpAddr::V6(ip) => {
            let value = u128::from(ip);
            CLOUDFLARE_V6_RANGES.iter().any(|(network, bits)| {
                let Ok(network) = network.parse::<std::net::Ipv6Addr>() else {
                    return false;
                };
                let mask = if *bits == 0 {
                    0
                } else {
                    u128::MAX << (128 - u32::from(*bits))
                };
                (value & mask) == (u128::from(network) & mask)
            })
        }
    }
}

fn trusted_proxy_peer(address: &str) -> bool {
    let Ok(ip) = address.trim().parse::<std::net::IpAddr>() else {
        return false;
    };
    match ip {
        std::net::IpAddr::V4(ip) => ip.is_loopback() || ip.is_private() || ip.is_link_local(),
        std::net::IpAddr::V6(ip) => {
            if ip.is_loopback() {
                return true;
            }
            if let Some(mapped) = ip.to_ipv4_mapped() {
                return mapped.is_loopback() || mapped.is_private() || mapped.is_link_local();
            }
            let first = ip.segments()[0];
            (first & 0xfe00) == 0xfc00 || (first & 0xffc0) == 0xfe80
        }
    }
}

fn env_present(name: &str) -> bool {
    std::env::var(name)
        .map(|value| !value.trim().is_empty())
        .unwrap_or(false)
}

fn on_fly() -> bool {
    env_present("FLY_ALLOC_ID") || env_present("FLY_MACHINE_ID") || env_present("FLY_APP_NAME")
}

pub(crate) fn client_ip_with(
    headers: &HeaderMap,
    socket_address: Option<String>,
    trust_forwarded: bool,
    on_fly: bool,
) -> String {
    let forwarded = controller_header(headers, "x-forwarded-for");
    let forwarded_first = forwarded
        .split(',')
        .map(str::trim)
        .find(|entry| !entry.is_empty())
        .map(str::to_string);
    let raw_peer = socket_address.unwrap_or_default();
    let fly_header = controller_header(headers, "fly-client-ip")
        .trim()
        .to_string();
    let fly_peer = if on_fly && trusted_proxy_peer(&raw_peer) {
        fly_header
    } else {
        String::new()
    };
    let peer = if !fly_peer.is_empty() {
        fly_peer.clone()
    } else {
        raw_peer
    };
    if is_cloudflare(&peer) {
        let cloudflare = controller_header(headers, "cf-connecting-ip")
            .trim()
            .to_string();
        if !cloudflare.is_empty() {
            return cloudflare;
        }
        if let Some(first) = forwarded_first {
            return first;
        }
        if !peer.is_empty() {
            return peer;
        }
        return "unknown".to_string();
    }
    if fly_peer.is_empty() && trust_forwarded {
        if let Some(first) = forwarded_first {
            return first;
        }
    }
    if !peer.is_empty() {
        return peer;
    }
    "unknown".to_string()
}

pub(crate) fn client_ip(headers: &HeaderMap, socket_address: Option<String>) -> String {
    let trust_forwarded = std::env::var("COVE_TRUST_FORWARDED").as_deref() == Ok("on");
    client_ip_with(headers, socket_address, trust_forwarded, on_fly())
}

pub(crate) fn take_rate_limit(key: &str, max: u32, window_ms: u64, now: u64) -> bool {
    let mut windows = RATE_WINDOWS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if windows.len() > 5000 {
        windows.retain(|_, entry| now.saturating_sub(entry.started_at) < entry.window_ms);
    }
    limit_take(&mut windows, key, max, window_ms, now)
}

fn window_wait_seconds(windows: &HashMap<String, LimitWindow>, key: &str, now: u64) -> u64 {
    let Some(entry) = windows.get(key) else {
        return 0;
    };
    let elapsed = now.saturating_sub(entry.started_at);
    if elapsed >= entry.window_ms {
        return 0;
    }
    ((entry.window_ms - elapsed).div_ceil(1000)).max(1)
}

fn window_remaining(windows: &HashMap<String, LimitWindow>, key: &str, max: u32) -> u32 {
    let count = windows.get(key).map(|entry| entry.count).unwrap_or(0);
    max.saturating_sub(count)
}

pub(crate) fn rate_wait_seconds(key: &str, now: u64) -> u64 {
    let windows = RATE_WINDOWS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    window_wait_seconds(&windows, key, now)
}

pub(crate) fn rate_remaining(key: &str, max: u32) -> u32 {
    let windows = RATE_WINDOWS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    window_remaining(&windows, key, max)
}

fn login_allowed(ip: &str, now: u64) -> bool {
    take_rate_limit(&format!("login:{ip}"), LOGIN_LIMIT, LIMIT_WINDOW_MS, now)
}

fn twofa_allowed(ip: &str, now: u64) -> bool {
    take_rate_limit(&format!("twofa:{ip}"), TWOFA_LIMIT, LIMIT_WINDOW_MS, now)
}

fn limit_take(
    windows: &mut HashMap<String, LimitWindow>,
    key: &str,
    max: u32,
    window_ms: u64,
    now: u64,
) -> bool {
    let entry = windows.entry(key.to_string()).or_insert(LimitWindow {
        count: 0,
        started_at: now,
        window_ms,
    });
    if now.saturating_sub(entry.started_at) >= entry.window_ms {
        entry.count = 0;
        entry.started_at = now;
        entry.window_ms = window_ms;
    }
    entry.count += 1;
    entry.count <= max
}

pub(crate) fn new_uuid() -> String {
    Uuid::new_v4().simple().to_string()
}

pub(crate) fn new_token() -> String {
    let mut bytes = [0u8; 32];
    bytes[..16].copy_from_slice(Uuid::new_v4().as_bytes());
    bytes[16..].copy_from_slice(Uuid::new_v4().as_bytes());
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

pub(crate) fn truncate_utf16(value: &str, max: usize) -> String {
    let units: Vec<u16> = value.encode_utf16().take(max).collect();
    String::from_utf16_lossy(&units)
}

pub(crate) fn truncate_password(value: &str) -> String {
    truncate_utf16(value, 200)
}

fn prepare_password(plain: &str) -> String {
    let digest = Sha256::digest(plain.as_bytes());
    base64::engine::general_purpose::STANDARD.encode(digest)
}

pub(crate) fn hash_password(plain: &str) -> Result<String, bcrypt::BcryptError> {
    let prepared = prepare_password(plain);
    Ok(format!("{PREHASH_PREFIX}{}", bcrypt::hash(prepared, 12)?))
}

pub(crate) fn verify_password(plain: &str, hash: &str) -> bool {
    match hash.strip_prefix(PREHASH_PREFIX) {
        Some(rest) => bcrypt::verify(prepare_password(plain), rest).unwrap_or(false),
        None => bcrypt::verify(plain, hash).unwrap_or(false),
    }
}

pub(crate) async fn verify_password_async(plain: String, hash: String) -> bool {
    tokio::task::spawn_blocking(move || verify_password(&plain, &hash))
        .await
        .unwrap_or(false)
}

pub(crate) async fn hash_password_async(plain: String) -> Option<String> {
    tokio::task::spawn_blocking(move || hash_password(&plain))
        .await
        .ok()
        .and_then(Result::ok)
}

pub(crate) fn warm_dummy_hash() {
    let _ = dummy_hash();
}

pub(crate) fn dummy_hash() -> String {
    static DUMMY: OnceLock<String> = OnceLock::new();
    DUMMY
        .get_or_init(|| {
            let prepared = prepare_password(DUMMY_PASSWORD);
            match bcrypt::hash(prepared, 12) {
                Ok(hash) => format!("{PREHASH_PREFIX}{hash}"),
                Err(_) => String::new(),
            }
        })
        .clone()
}

fn base32_decode(text: &str) -> Vec<u8> {
    let mut bits = 0u32;
    let mut value = 0u32;
    let mut bytes = Vec::new();
    for byte in text.bytes() {
        let upper = byte.to_ascii_uppercase();
        let Some(index) = BASE32_ALPHABET.iter().position(|entry| *entry == upper) else {
            continue;
        };
        value = (value << 5) | index as u32;
        bits += 5;
        if bits >= 8 {
            bytes.push(((value >> (bits - 8)) & 255) as u8);
            bits -= 8;
        }
    }
    bytes
}

fn base32_encode(bytes: &[u8]) -> String {
    let mut bits = 0u32;
    let mut value = 0u32;
    let mut out = String::new();
    for byte in bytes {
        value = (value << 8) | *byte as u32;
        bits += 8;
        while bits >= 5 {
            out.push(BASE32_ALPHABET[((value >> (bits - 5)) & 31) as usize] as char);
            bits -= 5;
        }
    }
    if bits > 0 {
        out.push(BASE32_ALPHABET[((value << (5 - bits)) & 31) as usize] as char);
    }
    out
}

fn random_bytes(count: usize) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(count);
    while bytes.len() < count {
        let uuid = Uuid::new_v4();
        let take = (count - bytes.len()).min(16);
        bytes.extend_from_slice(&uuid.as_bytes()[..take]);
    }
    bytes
}

pub(crate) fn new_totp_secret() -> String {
    base32_encode(&random_bytes(20))
}

pub(crate) fn new_recovery_codes() -> Vec<String> {
    const ALPHABET: &[u8; 32] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let bytes = random_bytes(8 * 10);
    (0..8)
        .map(|index| {
            let chars: Vec<char> = bytes[index * 10..index * 10 + 10]
                .iter()
                .map(|byte| ALPHABET[(*byte & 31) as usize] as char)
                .collect();
            format!(
                "{}-{}",
                chars[..5].iter().collect::<String>(),
                chars[5..].iter().collect::<String>()
            )
        })
        .collect()
}

fn encode_uri_component(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            )
        {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

pub(crate) fn otpauth_url(secret: &str, account: &str) -> String {
    let label = encode_uri_component(&format!("Cove:{account}"));
    format!("otpauth://totp/{label}?secret={secret}&issuer=Cove&algorithm=SHA1&digits=6&period=30")
}

fn totp_at(secret: &str, counter: u64) -> String {
    let key = base32_decode(secret);
    let Ok(mut mac) = Hmac::<Sha1>::new_from_slice(&key) else {
        return "000000".to_string();
    };
    mac.update(&counter.to_be_bytes());
    let digest = mac.finalize().into_bytes();
    let offset = (digest[digest.len() - 1] & 0x0f) as usize;
    let binary = (((digest[offset] & 0x7f) as u32) << 24)
        | ((digest[offset + 1] as u32) << 16)
        | ((digest[offset + 2] as u32) << 8)
        | digest[offset + 3] as u32;
    format!("{:06}", binary % 1_000_000)
}

pub(crate) fn constant_time_equal(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let mut diff = 0u8;
    for (a, b) in left.iter().zip(right.iter()) {
        diff |= a ^ b;
    }
    diff == 0
}

pub(crate) fn totp_matching_step(secret: &str, code: &str, at_ms: i64) -> Option<i64> {
    if secret.is_empty() {
        return None;
    }
    let shown: String = code.chars().filter(|ch| !ch.is_whitespace()).collect();
    if shown.len() != 6 || !shown.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let step = at_ms.div_euclid(1000) / 30;
    for offset in -1..=1 {
        let counter = (step + offset).max(0) as u64;
        let expected = totp_at(secret, counter);
        if constant_time_equal(expected.as_bytes(), shown.as_bytes()) {
            return Some(counter as i64);
        }
    }
    None
}

#[cfg(test)]
pub(crate) fn verify_totp(secret: &str, code: &str, at_ms: i64) -> bool {
    totp_matching_step(secret, code, at_ms).is_some()
}

pub(crate) fn sha256_hex(text: &str) -> String {
    let digest = Sha256::digest(text.as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub(crate) fn email_code_hash(user_id: &str, email: &str, code: &str) -> String {
    let address = email.trim().to_lowercase();
    sha256_hex(&format!("{user_id}:{address}:{code}"))
}

pub(crate) fn hash_recovery(code: &str) -> String {
    let cleaned: String = code
        .to_uppercase()
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .collect();
    sha256_hex(&cleaned)
}

pub(crate) async fn verify_second_factor(
    pool: &PgPool,
    row: &PgRow,
    code: &str,
    now: i64,
) -> Result<bool, sqlx::Error> {
    let secret: Option<String> = row.try_get("totp_secret")?;
    if let Some(secret) = secret {
        if let Some(step) = totp_matching_step(&secret, code, now) {
            let user_id: String = row.try_get("id")?;
            let accepted = sqlx::query(
                "UPDATE users SET totp_last_step = $1
                  WHERE id = $2 AND (totp_last_step IS NULL OR totp_last_step < $1)",
            )
            .bind(step)
            .bind(&user_id)
            .execute(pool)
            .await?;
            return Ok(accepted.rows_affected() > 0);
        }
    }
    let stored: Option<String> = row.try_get("recovery_codes")?;
    if stored.is_none() {
        return Ok(false);
    }
    let user_id: String = row.try_get("id")?;
    let mut tx = pool.begin().await?;
    let current = sqlx::query_scalar::<_, Option<String>>(
        "SELECT recovery_codes FROM users WHERE id = $1 FOR UPDATE",
    )
    .bind(&user_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(raw) = current.flatten() else {
        return Ok(false);
    };
    let mut list: Vec<String> = match serde_json::from_str::<serde_json::Value>(&raw) {
        Ok(serde_json::Value::Array(values)) => values
            .into_iter()
            .filter_map(|value| value.as_str().map(str::to_string))
            .collect(),
        _ => return Ok(false),
    };
    let wanted = hash_recovery(code);
    let Some(index) = list
        .iter()
        .position(|item| constant_time_equal(item.as_bytes(), wanted.as_bytes()))
    else {
        return Ok(false);
    };
    list.remove(index);
    let rest = serde_json::to_string(&list).unwrap_or_else(|_| "[]".to_string());
    sqlx::query("UPDATE users SET recovery_codes = $1 WHERE id = $2")
        .bind(rest)
        .bind(&user_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(true)
}

pub(crate) async fn verify_turnstile(token: &str, remote_ip: &str) -> bool {
    let secret = std::env::var("TURNSTILE_SECRET_KEY")
        .unwrap_or_default()
        .trim()
        .to_string();
    if secret.is_empty() {
        return true;
    }
    let override_url = std::env::var("TURNSTILE_VERIFY_URL")
        .unwrap_or_default()
        .trim()
        .to_string();
    let production = std::env::var("NODE_ENV").as_deref() == Ok("production");
    let url = if !override_url.is_empty() && !production {
        override_url
    } else {
        TURNSTILE_URL.to_string()
    };
    verify_turnstile_at(&secret, &url, token, remote_ip).await
}

async fn verify_turnstile_at(secret: &str, url: &str, token: &str, remote_ip: &str) -> bool {
    if token.is_empty() || token.len() > 4096 {
        return false;
    }
    let body = {
        let mut form = url::form_urlencoded::Serializer::new(String::new());
        form.append_pair("secret", secret);
        form.append_pair("response", token);
        if !remote_ip.is_empty() {
            form.append_pair("remoteip", remote_ip);
        }
        form.finish()
    };
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(6))
        .build()
    {
        Ok(client) => client,
        Err(_) => return false,
    };
    match client
        .post(url)
        .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
        .body(body)
        .send()
        .await
    {
        Ok(response) if response.status().is_success() => response
            .json::<serde_json::Value>()
            .await
            .ok()
            .and_then(|data| data.get("success").and_then(|value| value.as_bool()))
            .unwrap_or(false),
        _ => false,
    }
}

pub(crate) async fn find_account(
    pool: &PgPool,
    username: &str,
) -> Result<Option<PgRow>, sqlx::Error> {
    let sql = format!(
        "SELECT {ACCOUNT_COLUMNS} FROM users
          WHERE lower(username) = lower($1)
             OR (email IS NOT NULL AND lower(email) = lower($1))
          LIMIT 1"
    );
    sqlx::query(&sql).bind(username).fetch_optional(pool).await
}

pub(crate) async fn user_by_username(
    pool: &PgPool,
    username: &str,
) -> Result<Option<PgRow>, sqlx::Error> {
    let sql = format!("SELECT {ACCOUNT_COLUMNS} FROM users WHERE username = $1");
    sqlx::query(&sql).bind(username).fetch_optional(pool).await
}

pub(crate) async fn find_account_by_id(
    pool: &PgPool,
    id: &str,
) -> Result<Option<PgRow>, sqlx::Error> {
    let sql = format!("SELECT {ACCOUNT_COLUMNS} FROM users WHERE id = $1");
    sqlx::query(&sql).bind(id).fetch_optional(pool).await
}

pub(crate) struct AuthedAccount {
    pub token: String,
    pub user_id: String,
}

/// Resolve the signed-in account the same way Node `requireAuth` does.
pub(crate) async fn auth_account(
    pool: &PgPool,
    headers: &HeaderMap,
    now: u64,
) -> Result<AuthedAccount, Response> {
    let Some(token) = read_token(headers) else {
        return Err(error(StatusCode::UNAUTHORIZED, "You are signed out."));
    };
    let now_i64 = now as i64;
    let sql = format!(
        "SELECT {ACCOUNT_COLUMNS} FROM sessions s JOIN users u ON u.id = s.user_id
          WHERE s.token = $1 AND s.created_at > $2"
    );
    let row = match sqlx::query(&sql)
        .bind(&token)
        .bind(now_i64 - SESSION_MS)
        .fetch_optional(pool)
        .await
    {
        Ok(Some(row)) => row,
        Ok(None) => return Err(error(StatusCode::UNAUTHORIZED, "You are signed out.")),
        Err(db_error) => {
            // Node `requireAuth` catches a lookup failure and treats it as signed out.
            tracing::error!(%db_error, "could not load the signed-in account");
            return Err(error(StatusCode::UNAUTHORIZED, "You are signed out."));
        }
    };
    let suspended_at: Option<i64> = row.try_get("suspended_at").unwrap_or_default();
    let suspended_until: Option<i64> = row.try_get("suspended_until").unwrap_or_default();
    if suspension_active(suspended_at, suspended_until, now_i64) {
        return Err(error(StatusCode::UNAUTHORIZED, "You are signed out."));
    }
    let user_id: String = match row.try_get("id") {
        Ok(value) => value,
        Err(db_error) => {
            tracing::error!(%db_error, "signed-in account row has no id");
            return Err(error(StatusCode::UNAUTHORIZED, "You are signed out."));
        }
    };
    let _ =
        sqlx::query("UPDATE sessions SET last_seen_at = $1 WHERE token = $2 AND last_seen_at < $3")
            .bind(now_i64)
            .bind(&token)
            .bind(now_i64 - 60_000)
            .execute(pool)
            .await;
    Ok(AuthedAccount { token, user_id })
}

pub(crate) fn public_user(row: &PgRow) -> Result<PublicUser, sqlx::Error> {
    let plan: Option<String> = row.try_get("plan")?;
    let plan = match plan.as_deref() {
        Some("plus") | Some("pro") => plan.unwrap_or_else(|| "free".to_string()),
        _ => "free".to_string(),
    };
    let is_bot: Option<bool> = row.try_get("is_bot")?;
    let accent: Option<String> = row.try_get("accent")?;
    let bio: Option<String> = row.try_get("bio")?;
    let custom_status_text: Option<String> = row.try_get("custom_status_text")?;
    let custom_status_emoji: Option<String> = row.try_get("custom_status_emoji")?;
    Ok(PublicUser {
        id: row.try_get("id")?,
        username: row.try_get("username")?,
        display_name: row.try_get("display_name")?,
        avatar_color: row.try_get("avatar_color")?,
        status: row.try_get("status")?,
        tag: row.try_get("tag")?,
        accent,
        bio,
        custom_status: custom_status(custom_status_text, custom_status_emoji),
        avatar_url: media_url(row.try_get("avatar_media_id")?),
        banner_url: media_url(row.try_get("banner_media_id")?),
        background_url: media_url(row.try_get("background_media_id")?),
        is_bot: is_bot.unwrap_or(false),
        plan,
    })
}

pub(crate) async fn create_session(
    pool: &PgPool,
    user_id: &str,
    device: &str,
    now: i64,
) -> Result<String, sqlx::Error> {
    let token = new_token();
    let mut tx = pool.begin().await?;
    sqlx::query(
        "INSERT INTO sessions (token, user_id, created_at, device, last_seen_at)
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(&token)
    .bind(user_id)
    .bind(now)
    .bind(device)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "INSERT INTO login_events (id, user_id, device, created_at) VALUES ($1, $2, $3, $4)",
    )
    .bind(new_uuid())
    .bind(user_id)
    .bind(device)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    let _ = sqlx::query("DELETE FROM login_events WHERE user_id = $1 AND created_at < $2")
        .bind(user_id)
        .bind(now - 30 * 24 * 60 * 60_000)
        .execute(pool)
        .await;
    Ok(token)
}

pub(crate) fn device_label(headers: &HeaderMap) -> String {
    let ua = headers
        .get(header::USER_AGENT)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("");
    let lower = ua.to_ascii_lowercase();
    let browser = if ua.contains("Edg/") {
        "Edge"
    } else if lower.contains("covedesktop") || lower.contains("electron") {
        "Cove app"
    } else if ua.contains("Firefox/") {
        "Firefox"
    } else if ua.contains("Chrome/") {
        "Chrome"
    } else if ua.contains("Safari/") {
        "Safari"
    } else {
        "Browser"
    };
    let system = if ua.contains("Android") {
        "Android"
    } else if ua.contains("iPhone") || ua.contains("iPad") || ua.contains("iPod") {
        "iOS"
    } else if ua.contains("Windows") {
        "Windows"
    } else if ua.contains("Mac OS X") || ua.contains("Macintosh") {
        "macOS"
    } else if ua.contains("Linux") {
        "Linux"
    } else {
        "device"
    };
    format!("{browser} on {system}").chars().take(60).collect()
}

fn secure_from(headers: &HeaderMap, trusted: bool) -> bool {
    if !trusted {
        return false;
    }
    headers
        .get("x-forwarded-proto")
        .and_then(|value| value.to_str().ok())
        .map(|value| {
            value
                .split(',')
                .next()
                .unwrap_or("")
                .trim()
                .eq_ignore_ascii_case("https")
        })
        .unwrap_or(false)
}

pub(crate) fn secure_request(headers: &HeaderMap) -> bool {
    let trusted = std::env::var("TRUST_PROXY").as_deref() == Ok("true");
    secure_from(headers, trusted)
}

pub(crate) fn session_cookie(token: &str, secure: bool) -> String {
    let mut cookie =
        format!("{COOKIE_NAME}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={SESSION_SECONDS}");
    if secure {
        cookie.push_str("; Secure");
    }
    cookie
}

fn clear_cookie(secure: bool) -> String {
    format!(
        "{COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0{}",
        if secure { "; Secure" } else { "" }
    )
}

pub(crate) fn suspension_message(until: Option<i64>, reason: Option<&str>, now: i64) -> String {
    let reason = reason.unwrap_or("").trim();
    let when = match until {
        Some(value) if value > now => format!(" until {} UTC", utc_minute(value)),
        _ => String::new(),
    };
    let reason_part = if reason.is_empty() {
        String::new()
    } else {
        format!(" Reason: {reason}")
    };
    format!(
        "This account is suspended{when}.{reason_part} Contact the operator if you think this is a mistake."
    )
}

pub(crate) fn utc_day(ms: i64) -> String {
    let (year, month, day) = civil_from_days(ms.div_euclid(86_400_000));
    format!("{year:04}-{month:02}-{day:02}")
}

fn utc_minute(ms: i64) -> String {
    let minutes = ms.div_euclid(60_000);
    let days = minutes.div_euclid(1440);
    let rem = minutes.rem_euclid(1440);
    let (year, month, day) = civil_from_days(days);
    format!(
        "{year:04}-{month:02}-{day:02} {:02}:{:02}",
        rem / 60,
        rem % 60
    )
}

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let shifted = days + 719_468;
    let era = if shifted >= 0 {
        shifted
    } else {
        shifted - 146_096
    } / 146_097;
    let day_of_era = (shifted - era * 146_097) as u64;
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let year = year_of_era as i64 + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let mp = (5 * day_of_year + 2) / 153;
    let day = (day_of_year - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if month <= 2 { year + 1 } else { year }, month, day)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::routing::post;

    #[test]
    fn totp_setup_helpers_match_node_shapes() {
        let secret = new_totp_secret();
        assert_eq!(secret.len(), 32);
        assert!(secret
            .chars()
            .all(|ch| BASE32_ALPHABET.contains(&(ch as u8))));
        let codes = new_recovery_codes();
        assert_eq!(codes.len(), 8);
        for code in &codes {
            assert_eq!(code.len(), 11);
            assert_eq!(code.as_bytes()[5], b'-');
            assert!(code
                .chars()
                .filter(|ch| *ch != '-')
                .all(|ch| "ABCDEFGHJKLMNPQRSTUVWXYZ23456789".contains(ch)));
        }
        assert_eq!(
            otpauth_url("ABCDEF", "ada"),
            "otpauth://totp/Cove%3Aada?secret=ABCDEF&issuer=Cove&algorithm=SHA1&digits=6&period=30"
        );
    }
    use axum::Router;

    #[test]
    fn login_rate_limit_starts_a_new_window_after_the_old_one() {
        let mut windows = HashMap::new();
        assert!(limit_take(&mut windows, "ip", 2, LIMIT_WINDOW_MS, 1_000));
        assert!(limit_take(&mut windows, "ip", 2, LIMIT_WINDOW_MS, 1_001));
        assert!(!limit_take(&mut windows, "ip", 2, LIMIT_WINDOW_MS, 1_002));
        assert!(limit_take(
            &mut windows,
            "ip",
            2,
            LIMIT_WINDOW_MS,
            1_000 + LIMIT_WINDOW_MS
        ));
        assert!(limit_take(&mut windows, "other", 2, LIMIT_WINDOW_MS, 1_002));
        assert_eq!(window_remaining(&windows, "ip", 2), 1);
        assert_eq!(window_remaining(&windows, "missing", 5), 5);
        assert_eq!(
            window_wait_seconds(&windows, "ip", 1_000 + LIMIT_WINDOW_MS + 10_000),
            (LIMIT_WINDOW_MS - 10_000).div_ceil(1000)
        );
        assert_eq!(
            window_wait_seconds(&windows, "ip", 1_000 + 2 * LIMIT_WINDOW_MS),
            0
        );
        assert_eq!(window_wait_seconds(&windows, "missing", 1_002), 0);
    }

    #[test]
    fn device_labels_match_the_node_parser() {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::USER_AGENT,
            HeaderValue::from_static("Mozilla/5.0 (Windows NT 10.0) CoveDesktop/1.0.20"),
        );
        assert_eq!(device_label(&headers), "Cove app on Windows");
        headers.insert(
            header::USER_AGENT,
            HeaderValue::from_static("Mozilla/5.0 (Macintosh; Mac OS X) Firefox/120.0"),
        );
        assert_eq!(device_label(&headers), "Firefox on macOS");
        headers.insert(
            header::USER_AGENT,
            HeaderValue::from_static("Mozilla/5.0 Edg/120 Safari/537"),
        );
        assert_eq!(device_label(&headers), "Edge on device");
        headers.remove(header::USER_AGENT);
        assert_eq!(device_label(&headers), "Browser on device");
    }

    #[test]
    fn cookie_headers_match_node() {
        assert_eq!(
            session_cookie("abc", false),
            "cove_session=abc; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000"
        );
        assert_eq!(
            session_cookie("abc", true),
            "cove_session=abc; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000; Secure"
        );
        assert_eq!(
            clear_cookie(false),
            "cove_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0"
        );
        assert_eq!(
            clear_cookie(true),
            "cove_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure"
        );
    }

    #[test]
    fn secure_cookie_trust_follows_the_proxy_flag() {
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-proto", HeaderValue::from_static("https, http"));
        assert!(secure_from(&headers, true));
        assert!(!secure_from(&headers, false));
        headers.insert("x-forwarded-proto", HeaderValue::from_static("http"));
        assert!(!secure_from(&headers, true));
        headers.remove("x-forwarded-proto");
        assert!(!secure_from(&headers, true));
    }

    #[test]
    fn password_check_accepts_prehashed_and_legacy_bcrypt() {
        let legacy = bcrypt::hash("hunter2", 4).expect("legacy hash");
        assert!(verify_password("hunter2", &legacy));
        assert!(!verify_password("wrong", &legacy));
        let prehashed = format!(
            "sha256${}",
            bcrypt::hash(prepare_password("hunter2"), 4).expect("prehash")
        );
        assert!(verify_password("hunter2", &prehashed));
        assert!(!verify_password("wrong", &prehashed));
        assert!(!verify_password("hunter2", "not a bcrypt hash"));
    }

    #[test]
    fn password_truncation_matches_js_utf16_slice() {
        assert_eq!(truncate_password("short"), "short");
        let long = "a".repeat(250);
        assert_eq!(truncate_password(&long), "a".repeat(200));
        let emoji = format!("{}😀", "a".repeat(199));
        assert_eq!(
            truncate_password(&emoji),
            format!("{}\u{fffd}", "a".repeat(199))
        );
    }

    #[test]
    fn suspension_messages_match_node() {
        assert_eq!(
            suspension_message(Some(60_000), Some(" spam "), 0),
            "This account is suspended until 1970-01-01 00:01 UTC. Reason: spam Contact the operator if you think this is a mistake."
        );
        assert_eq!(
            suspension_message(None, None, 0),
            "This account is suspended. Contact the operator if you think this is a mistake."
        );
        assert_eq!(
            suspension_message(Some(60_000), Some("old"), 120_000),
            "This account is suspended. Reason: old Contact the operator if you think this is a mistake."
        );
    }

    #[test]
    fn client_ip_matches_the_node_proxy_trust_rules() {
        let mut headers = HeaderMap::new();
        assert_eq!(client_ip_with(&headers, None, false, false), "unknown");
        assert_eq!(
            client_ip_with(&headers, Some("203.0.113.50".to_string()), false, false),
            "203.0.113.50"
        );
        assert_eq!(
            client_ip_with(
                &headers,
                Some("::ffff:203.0.113.50".to_string()),
                false,
                false
            ),
            "::ffff:203.0.113.50"
        );
        headers.insert("fly-client-ip", HeaderValue::from_static("203.0.113.7"));
        headers.insert(
            "x-forwarded-for",
            HeaderValue::from_static("198.51.100.2, 10.0.0.1"),
        );
        headers.insert("cf-connecting-ip", HeaderValue::from_static("192.0.2.9"));
        // Off Fly, a local peer cannot spoof the Fly header.
        assert_eq!(
            client_ip_with(&headers, Some("127.0.0.1".to_string()), false, false),
            "127.0.0.1"
        );
        assert_eq!(
            client_ip_with(&headers, Some("127.0.0.1".to_string()), true, false),
            "198.51.100.2"
        );
        assert_eq!(
            client_ip_with(&headers, Some("127.0.0.1".to_string()), false, true),
            "203.0.113.7"
        );
        // A direct public client cannot choose its own visitor address.
        assert_eq!(
            client_ip_with(&headers, Some("203.0.113.50".to_string()), false, true),
            "203.0.113.50"
        );

        headers.insert("fly-client-ip", HeaderValue::from_static("173.245.48.10"));
        assert_eq!(
            client_ip_with(&headers, Some("127.0.0.1".to_string()), false, true),
            "192.0.2.9"
        );
        headers.remove("cf-connecting-ip");
        assert_eq!(
            client_ip_with(&headers, Some("127.0.0.1".to_string()), false, true),
            "198.51.100.2"
        );
        headers.insert("fly-client-ip", HeaderValue::from_static("2606:4700:10::1"));
        assert_eq!(
            client_ip_with(&headers, Some("127.0.0.1".to_string()), false, true),
            "198.51.100.2"
        );
        assert!(is_cloudflare("2400:cb00::1"));
        assert!(!is_cloudflare("2400:cb01::1"));
        assert!(!is_cloudflare("not-an-address"));
    }

    #[test]
    fn totp_matches_rfc_6238_vectors() {
        let secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
        for (seconds, code) in [
            (59_i64, "287082"),
            (1_111_111_109, "081804"),
            (1_111_111_111, "050471"),
            (1_234_567_890, "005924"),
            (2_000_000_000, "279037"),
            (20_000_000_000, "353130"),
        ] {
            assert_eq!(totp_at(secret, (seconds / 30) as u64), code);
            assert!(verify_totp(secret, code, seconds * 1000));
        }
        assert!(verify_totp(secret, " 287 082 ", 59_000));
        assert!(verify_totp(secret, "287082", 89_000));
        assert_eq!(totp_matching_step(secret, "287082", 59_000), Some(1));
        assert_eq!(totp_matching_step(secret, "287082", 89_000), Some(1));
        assert_eq!(totp_matching_step(secret, "000000", 59_000), None);
        assert!(!verify_totp(secret, "000000", 59_000));
        assert!(!verify_totp(secret, "12345", 59_000));
        assert!(!verify_totp("", "287082", 59_000));
    }

    #[test]
    fn recovery_code_hashing_matches_node() {
        assert_eq!(hash_recovery("abcde-fghij"), hash_recovery(" ABCDE fghij "));
        assert_eq!(hash_recovery("ABCDE-FGHIJ").len(), 64);
    }

    #[test]
    fn string_field_matches_javascript_string_rules() {
        let body = serde_json::json!({
            "s": "text",
            "n": 12,
            "b": true,
            "a": [1, "x", null, {"k": 2}, [3, 4]],
            "o": {"k": 1},
            "z": null
        });
        assert_eq!(string_field(&body, "s"), "text");
        assert_eq!(string_field(&body, "n"), "12");
        assert_eq!(string_field(&body, "b"), "true");
        assert_eq!(string_field(&body, "a"), "1,x,,[object Object],3,4");
        assert_eq!(string_field(&body, "o"), "[object Object]");
        assert_eq!(string_field(&body, "z"), "");
        assert_eq!(string_field(&body, "missing"), "");
    }

    async fn mock_turnstile(body: String) -> Json<serde_json::Value> {
        let success = body == "secret=test-secret&response=good-token&remoteip=203.0.113.5";
        Json(serde_json::json!({ "success": success }))
    }

    #[tokio::test]
    async fn turnstile_posts_the_form_and_fails_closed() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock turnstile");
        let address = listener.local_addr().expect("mock address");
        let server = tokio::spawn(async move {
            let router = Router::new().route("/siteverify", post(mock_turnstile));
            let _ = axum::serve(listener, router).await;
        });
        let url = format!("http://{address}/siteverify");
        assert!(verify_turnstile_at("test-secret", &url, "good-token", "203.0.113.5").await);
        assert!(!verify_turnstile_at("test-secret", &url, "bad-token", "203.0.113.5").await);
        assert!(!verify_turnstile_at("test-secret", &url, "", "203.0.113.5").await);
        assert!(!verify_turnstile_at("wrong-secret", &url, "good-token", "203.0.113.5").await);
        server.abort();
    }
}
