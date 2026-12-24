//! Web Push subscription routes, notice payload helpers and encrypted delivery,
//! ported from the Node `push.mjs` handlers and the `web-push` package.
//!
//! Delivery follows RFC 8291 (`aes128gcm`, ECDH P-256 + HKDF-SHA256 +
//! AES-128-GCM) and RFC 8292 (VAPID ES256). Invalid stored endpoints are
//! removed; a 404 or 410 from the push service removes the subscription too.

use crate::auth::truncate_utf16;
use crate::auth::{auth_account, client_ip, error, take_rate_limit};
use crate::now_ms;
use crate::AppState;
use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes128Gcm, Nonce};
use axum::body::to_bytes;
use axum::extract::{Request, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::Engine;
use hkdf::Hkdf;
use p256::ecdsa::signature::Signer;
use p256::ecdsa::SigningKey;
use p256::elliptic_curve::sec1::ToEncodedPoint;
use p256::{PublicKey, SecretKey};
use rand::RngCore;
use serde_json::{json, Value};
use sha2::Sha256;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use tokio::task::JoinSet;
use url::Url;
use uuid::Uuid;

const MAX_PER_ACCOUNT: i64 = 10;
const SUBSCRIBE_MAX_PER_HOUR: u32 = 20;
const SUBSCRIBE_WINDOW_MS: u64 = 60 * 60 * 1000;
const PUSH_TTL_SECONDS: u32 = 300;
const PUSH_TIMEOUT_MS: u64 = 5000;
const VAPID_DEFAULT_SUBJECT: &str = "mailto:hello@covevoice.com";
const VAPID_EXPIRATION_SECONDS: i64 = 12 * 60 * 60;
const RECORD_SIZE: usize = 4096;
const PUSH_HOSTS: [&str; 7] = [
    "fcm.googleapis.com",
    "android.googleapis.com",
    "updates.push.services.mozilla.com",
    "push.services.mozilla.com",
    "notify.windows.com",
    "push.apple.com",
    "web.push.apple.com",
];

fn push_endpoint(value: &str) -> Option<String> {
    let url = Url::parse(value).ok()?;
    if url.scheme() != "https" {
        return None;
    }
    let host = url.host_str()?.to_ascii_lowercase();
    let allowed = PUSH_HOSTS
        .iter()
        .any(|allowed| host == *allowed || host.ends_with(&format!(".{allowed}")));
    if !allowed {
        return None;
    }
    Some(url.to_string())
}

fn short_text(value: Option<&Value>, limit: usize) -> String {
    match value {
        Some(Value::String(text)) => truncate_utf16(text, limit),
        _ => String::new(),
    }
}

async fn signed_in(pool: &sqlx::PgPool, headers: &HeaderMap) -> Result<String, Response> {
    auth_account(pool, headers, now_ms())
        .await
        .map(|account| account.user_id)
}

/// POST `/api/push/subscribe`.
pub(crate) async fn subscribe(State(state): State<AppState>, request: Request) -> Response {
    let peer = request
        .extensions()
        .get::<axum::extract::ConnectInfo<SocketAddr>>()
        .map(|info| info.0.ip().to_string());
    let headers = request.headers().clone();
    let Some(pool) = state.db.as_ref() else {
        return error(StatusCode::UNAUTHORIZED, "You are signed out.");
    };
    let user_id = match signed_in(pool, &headers).await {
        Ok(user_id) => user_id,
        Err(response) => return response,
    };
    if !state.push_enabled() {
        return error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Notices are off on this server.",
        );
    }
    let at = now_ms();
    let ip = client_ip(&headers, peer);
    if !take_rate_limit(
        &format!("push:{ip}"),
        SUBSCRIBE_MAX_PER_HOUR,
        SUBSCRIBE_WINDOW_MS,
        at,
    ) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many tries. Wait an hour.",
        );
    }
    let body = match to_bytes(request.into_body(), 256 * 1024).await {
        Ok(bytes) => serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null),
        Err(_) => return error(StatusCode::BAD_REQUEST, "That subscription is not valid."),
    };
    let endpoint_raw = short_text(body.get("endpoint"), 500);
    let p256dh = short_text(body.pointer("/keys/p256dh"), 200);
    let auth = short_text(body.pointer("/keys/auth"), 100);
    let Some(endpoint) = push_endpoint(&endpoint_raw) else {
        return error(StatusCode::BAD_REQUEST, "That subscription is not valid.");
    };
    if p256dh.is_empty() || auth.is_empty() {
        return error(StatusCode::BAD_REQUEST, "That subscription is not valid.");
    }
    let mine: Result<Option<i64>, sqlx::Error> = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM push_subscriptions WHERE user_id = $1 AND endpoint <> $2",
    )
    .bind(&user_id)
    .bind(&endpoint)
    .fetch_optional(pool)
    .await;
    let mine = match mine {
        Ok(count) => count.unwrap_or(0),
        Err(db_error) => {
            tracing::error!(%db_error, "push subscription count failed");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not save that device.",
            );
        }
    };
    if mine >= MAX_PER_ACCOUNT {
        return error(
            StatusCode::BAD_REQUEST,
            "Ten devices is the limit. Remove one first.",
        );
    }
    let saved = sqlx::query(
        "INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (endpoint) DO UPDATE
           SET p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth
         WHERE push_subscriptions.user_id = EXCLUDED.user_id",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&user_id)
    .bind(&endpoint)
    .bind(&p256dh)
    .bind(&auth)
    .bind(at as i64)
    .execute(pool)
    .await;
    if let Err(db_error) = saved {
        tracing::error!(%db_error, "push subscription save failed");
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not save that device.",
        );
    }
    Json(json!({ "ok": true })).into_response()
}

/// POST `/api/push/unsubscribe`.
pub(crate) async fn unsubscribe(State(state): State<AppState>, request: Request) -> Response {
    let headers = request.headers().clone();
    let Some(pool) = state.db.as_ref() else {
        return error(StatusCode::UNAUTHORIZED, "You are signed out.");
    };
    let user_id = match signed_in(pool, &headers).await {
        Ok(user_id) => user_id,
        Err(response) => return response,
    };
    let body = match to_bytes(request.into_body(), 256 * 1024).await {
        Ok(bytes) => serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null),
        Err(_) => return error(StatusCode::BAD_REQUEST, "Which device?"),
    };
    let endpoint = short_text(body.get("endpoint"), 500);
    if endpoint.is_empty() {
        return error(StatusCode::BAD_REQUEST, "Which device?");
    }
    if let Err(db_error) =
        sqlx::query("DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2")
            .bind(&user_id)
            .bind(&endpoint)
            .execute(pool)
            .await
    {
        tracing::error!(%db_error, "push unsubscribe failed");
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not remove that device.",
        );
    }
    Json(json!({ "ok": true })).into_response()
}

/// One phone/browser notice, matching the fields Node `notifyUser` accepts.
#[derive(Debug, Clone)]
pub(crate) struct PushNotice {
    pub title: String,
    pub body: String,
    pub url: String,
    pub tag: String,
}

/// Node `notifyUser` payload JSON: fixed fallbacks and UTF-16 limits.
pub(crate) fn notice_payload(notice: &PushNotice) -> String {
    let title = {
        let cut = truncate_utf16(&notice.title, 80);
        if cut.is_empty() {
            "Cove".to_string()
        } else {
            cut
        }
    };
    let body = truncate_utf16(&notice.body, 160);
    let url = {
        let cut = truncate_utf16(&notice.url, 300);
        if cut.is_empty() {
            "/".to_string()
        } else {
            cut
        }
    };
    let tag = {
        let cut = truncate_utf16(&notice.tag, 60);
        if cut.is_empty() {
            "cove".to_string()
        } else {
            cut
        }
    };
    serde_json::to_string(&json!({
        "title": title,
        "body": body,
        "url": url,
        "tag": tag,
    }))
    .unwrap_or_default()
}

#[derive(Debug, Clone)]
struct VapidConfig {
    public_key: String,
    private_key: String,
    subject: String,
}

impl VapidConfig {
    fn from_parts(public_key: &str, private_key: &str, subject: Option<&str>) -> Option<Self> {
        let public_key = public_key.trim().to_string();
        let private_key = private_key.trim().to_string();
        if public_key.is_empty() || private_key.is_empty() {
            return None;
        }
        let public_bytes = decode_b64url(&public_key)?;
        let private_bytes = decode_b64url(&private_key)?;
        if public_bytes.len() != 65 || private_bytes.len() != 32 {
            return None;
        }
        PublicKey::from_sec1_bytes(&public_bytes).ok()?;
        SigningKey::from_slice(&private_bytes).ok()?;
        let subject = subject
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or(VAPID_DEFAULT_SUBJECT)
            .to_string();
        Some(Self {
            public_key,
            private_key,
            subject,
        })
    }
}

fn vapid_config() -> Option<VapidConfig> {
    let public_key = std::env::var("VAPID_PUBLIC_KEY").unwrap_or_default();
    let private_key = std::env::var("VAPID_PRIVATE_KEY").unwrap_or_default();
    let subject = std::env::var("VAPID_SUBJECT").ok();
    VapidConfig::from_parts(&public_key, &private_key, subject.as_deref())
}

fn decode_b64url(value: &str) -> Option<Vec<u8>> {
    base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(value.trim().trim_end_matches('='))
        .ok()
}

fn b64url(bytes: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

/// Builds the Node `web-push` Authorization header: `vapid t=<jwt>, k=<key>`.
fn vapid_authorization(config: &VapidConfig, endpoint: &str, now: u64) -> Option<String> {
    let url = Url::parse(endpoint).ok()?;
    let audience = url.origin().ascii_serialization();
    let issued = (now / 1000) as i64;
    let header = r#"{"typ":"JWT","alg":"ES256"}"#;
    let payload = serde_json::to_string(&json!({
        "aud": audience,
        "exp": issued + VAPID_EXPIRATION_SECONDS,
        "sub": config.subject,
    }))
    .ok()?;
    let signing_input = format!(
        "{}.{}",
        b64url(header.as_bytes()),
        b64url(payload.as_bytes())
    );
    let private_bytes = decode_b64url(&config.private_key)?;
    let signing_key = SigningKey::from_slice(&private_bytes).ok()?;
    let signature: p256::ecdsa::Signature = signing_key.sign(signing_input.as_bytes());
    Some(format!(
        "vapid t={}.{}, k={}",
        signing_input,
        b64url(&signature.to_bytes()),
        config.public_key
    ))
}

fn random_bytes<const N: usize>() -> [u8; N] {
    let mut bytes = [0u8; N];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    bytes
}

fn encrypted_push_with(
    p256dh: &str,
    auth: &str,
    plaintext: &[u8],
    salt: &[u8; 16],
    ephemeral_private: &[u8; 32],
) -> Result<Vec<u8>, String> {
    let ua_bytes = decode_b64url(p256dh).ok_or("bad p256dh")?;
    if ua_bytes.len() != 65 {
        return Err("bad p256dh length".to_string());
    }
    let ua_public = PublicKey::from_sec1_bytes(&ua_bytes).map_err(|_| "bad p256dh key")?;
    let auth_bytes = decode_b64url(auth).ok_or("bad auth")?;
    if auth_bytes.len() < 16 {
        return Err("bad auth length".to_string());
    }
    let local_secret = SecretKey::from_slice(ephemeral_private).map_err(|_| "bad local key")?;
    let local_public = local_secret.public_key().to_encoded_point(false);
    let local_public_bytes = local_public.as_bytes();
    if local_public_bytes.len() != 65 {
        return Err("bad local public key".to_string());
    }
    let shared =
        p256::ecdh::diffie_hellman(local_secret.to_nonzero_scalar(), ua_public.as_affine());
    let shared_secret = shared.raw_secret_bytes();

    let mut key_info = Vec::with_capacity(18 + 65 + 65);
    key_info.extend_from_slice(b"WebPush: info\0");
    key_info.extend_from_slice(&ua_bytes);
    key_info.extend_from_slice(local_public_bytes);
    let mut ikm = [0u8; 32];
    Hkdf::<Sha256>::new(Some(&auth_bytes), shared_secret.as_slice())
        .expand(&key_info, &mut ikm)
        .map_err(|_| "hkdf ikm")?;
    let hk = Hkdf::<Sha256>::new(Some(salt), &ikm);
    let mut cek = [0u8; 16];
    hk.expand(b"Content-Encoding: aes128gcm\0", &mut cek)
        .map_err(|_| "hkdf cek")?;
    let mut nonce_base = [0u8; 12];
    hk.expand(b"Content-Encoding: nonce\0", &mut nonce_base)
        .map_err(|_| "hkdf nonce")?;

    let cipher = Aes128Gcm::new_from_slice(&cek).map_err(|_| "aes key")?;
    let mut out = Vec::with_capacity(86 + plaintext.len() + 17);
    out.extend_from_slice(salt);
    out.extend_from_slice(&(RECORD_SIZE as u32).to_be_bytes());
    out.push(65u8);
    out.extend_from_slice(local_public_bytes);

    // RFC 8188: record payload includes one padding delimiter byte. A
    // non-final record ends with 0x01, the final record with 0x02.
    let max_data = RECORD_SIZE - 16 - 1;
    let mut chunks: Vec<&[u8]> = plaintext.chunks(max_data.max(1)).collect();
    if chunks.is_empty() {
        chunks.push(&[]);
    }
    for (index, chunk) in chunks.iter().enumerate() {
        let last = index + 1 == chunks.len();
        let mut record = Vec::with_capacity(chunk.len() + 1);
        record.extend_from_slice(chunk);
        record.push(if last { 0x02 } else { 0x01 });
        let mut nonce = nonce_base;
        let seq = (index as u64).to_be_bytes();
        for (slot, byte) in nonce[4..].iter_mut().zip(seq) {
            *slot ^= byte;
        }
        let sealed = cipher
            .encrypt(Nonce::from_slice(&nonce), record.as_ref())
            .map_err(|_| "aes encrypt")?;
        out.extend_from_slice(&sealed);
    }
    Ok(out)
}

fn encrypted_push(p256dh: &str, auth: &str, plaintext: &[u8]) -> Result<Vec<u8>, String> {
    let salt = random_bytes::<16>();
    let mut ephemeral = random_bytes::<32>();
    loop {
        match encrypted_push_with(p256dh, auth, plaintext, &salt, &ephemeral) {
            Ok(body) => return Ok(body),
            Err(error) if error == "bad local key" => {
                rand::rngs::OsRng.fill_bytes(&mut ephemeral);
            }
            Err(error) => return Err(error),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PushOutcome {
    Sent,
    Gone,
    Failed,
}

async fn send_push(
    client: &reqwest::Client,
    config: &VapidConfig,
    endpoint: &str,
    p256dh: &str,
    auth: &str,
    payload: &str,
    now: u64,
) -> PushOutcome {
    let Ok(body) = encrypted_push(p256dh, auth, payload.as_bytes()) else {
        return PushOutcome::Failed;
    };
    let Some(authorization) = vapid_authorization(config, endpoint, now) else {
        return PushOutcome::Failed;
    };
    let response = client
        .post(endpoint)
        .timeout(Duration::from_millis(PUSH_TIMEOUT_MS))
        .header("TTL", PUSH_TTL_SECONDS.to_string())
        .header("Urgency", "normal")
        .header("Content-Type", "application/octet-stream")
        .header("Content-Encoding", "aes128gcm")
        .header("Authorization", authorization)
        .body(body)
        .send()
        .await;
    match response {
        Ok(response) if response.status().is_success() => PushOutcome::Sent,
        Ok(response)
            if response.status() == StatusCode::NOT_FOUND
                || response.status() == StatusCode::GONE =>
        {
            PushOutcome::Gone
        }
        _ => PushOutcome::Failed,
    }
}

#[allow(clippy::too_many_arguments)]
async fn deliver_rows(
    pool: &sqlx::PgPool,
    rows: Vec<(String, String, String)>,
    client: reqwest::Client,
    config: VapidConfig,
    payload: Arc<String>,
    now: u64,
    allow_any_endpoint: bool,
) -> usize {
    let mut tasks = JoinSet::new();
    for (raw_endpoint, p256dh, auth) in rows {
        let endpoint = if allow_any_endpoint {
            Some(raw_endpoint.clone())
        } else {
            push_endpoint(&raw_endpoint)
        };
        let Some(endpoint) = endpoint else {
            let _ = sqlx::query("DELETE FROM push_subscriptions WHERE endpoint = $1")
                .bind(&raw_endpoint)
                .execute(pool)
                .await;
            continue;
        };
        let client = client.clone();
        let config = config.clone();
        let payload = payload.clone();
        tasks.spawn(async move {
            let outcome =
                send_push(&client, &config, &endpoint, &p256dh, &auth, &payload, now).await;
            (outcome, raw_endpoint)
        });
    }
    let mut sent = 0usize;
    while let Some(joined) = tasks.join_next().await {
        let Ok((outcome, endpoint)) = joined else {
            continue;
        };
        match outcome {
            PushOutcome::Sent => sent += 1,
            PushOutcome::Gone => {
                let _ = sqlx::query("DELETE FROM push_subscriptions WHERE endpoint = $1")
                    .bind(&endpoint)
                    .execute(pool)
                    .await;
            }
            PushOutcome::Failed => {}
        }
    }
    sent
}

/// Node `notifyUser`: sends one encrypted notice to every device of one
/// person. Never throws. Invalid or gone subscriptions are removed.
pub(crate) async fn notify_user(pool: &sqlx::PgPool, user_id: &str, notice: PushNotice) -> usize {
    let Some(config) = vapid_config() else {
        return 0;
    };
    if user_id.is_empty() {
        return 0;
    }
    let rows: Vec<(String, String, String)> = match sqlx::query_as(
        "SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = $1",
    )
    .bind(user_id)
    .fetch_all(pool)
    .await
    {
        Ok(rows) => rows,
        Err(_) => return 0,
    };
    if rows.is_empty() {
        return 0;
    }
    let Ok(client) = reqwest::Client::builder()
        .timeout(Duration::from_millis(PUSH_TIMEOUT_MS))
        .build()
    else {
        return 0;
    };
    deliver_rows(
        pool,
        rows,
        client,
        config,
        Arc::new(notice_payload(&notice)),
        now_ms(),
        false,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderMap as AxumHeaderMap;
    use axum::routing::any;
    use axum::Router;
    use p256::ecdsa::signature::Verifier;
    use p256::ecdsa::{Signature, VerifyingKey};
    use std::sync::Mutex;

    fn test_keys() -> (VapidConfig, String, String) {
        let secret = SecretKey::from_slice(&[0x33u8; 32]).expect("secret");
        let public = secret.public_key().to_encoded_point(false);
        let public_key = b64url(public.as_bytes());
        let private_key = b64url(&[0x33u8; 32]);
        let config =
            VapidConfig::from_parts(&public_key, &private_key, Some("mailto:test@example.com"))
                .expect("vapid config");
        (config, public_key, private_key)
    }

    fn decrypt_fixture(body: &[u8], ua_private: &[u8; 32], auth: &str) -> Result<Vec<u8>, String> {
        if body.len() < 86 {
            return Err("short body".to_string());
        }
        let salt = &body[..16];
        let rs = u32::from_be_bytes([body[16], body[17], body[18], body[19]]) as usize;
        let idlen = body[20] as usize;
        if idlen != 65 || body.len() < 21 + idlen {
            return Err("bad header".to_string());
        }
        let as_public = &body[21..21 + idlen];
        let ciphertext = &body[21 + idlen..];
        let ua_secret = SecretKey::from_slice(ua_private).map_err(|_| "bad ua key")?;
        let ua_public = ua_secret
            .public_key()
            .to_encoded_point(false)
            .as_bytes()
            .to_vec();
        let peer_public = PublicKey::from_sec1_bytes(as_public).map_err(|_| "bad peer key")?;
        let shared =
            p256::ecdh::diffie_hellman(ua_secret.to_nonzero_scalar(), peer_public.as_affine());
        let auth_bytes = decode_b64url(auth).ok_or("bad auth")?;
        let mut key_info = Vec::new();
        key_info.extend_from_slice(b"WebPush: info\0");
        key_info.extend_from_slice(&ua_public);
        key_info.extend_from_slice(as_public);
        let mut ikm = [0u8; 32];
        Hkdf::<Sha256>::new(Some(&auth_bytes), shared.raw_secret_bytes().as_slice())
            .expand(&key_info, &mut ikm)
            .map_err(|_| "ikm")?;
        let hk = Hkdf::<Sha256>::new(Some(salt), &ikm);
        let mut cek = [0u8; 16];
        hk.expand(b"Content-Encoding: aes128gcm\0", &mut cek)
            .map_err(|_| "cek")?;
        let mut nonce_base = [0u8; 12];
        hk.expand(b"Content-Encoding: nonce\0", &mut nonce_base)
            .map_err(|_| "nonce")?;
        let cipher = Aes128Gcm::new_from_slice(&cek).map_err(|_| "key")?;
        let max_record = rs.max(17);
        let mut out = Vec::new();
        let mut offset = 0usize;
        let mut index = 0usize;
        loop {
            if offset + 16 > ciphertext.len() {
                return Err("short record".to_string());
            }
            let take = (ciphertext.len() - offset).min(max_record);
            let record = &ciphertext[offset..offset + take];
            offset += take;
            let mut nonce = nonce_base;
            let seq = (index as u64).to_be_bytes();
            for (slot, byte) in nonce[4..].iter_mut().zip(seq) {
                *slot ^= byte;
            }
            let opened = cipher
                .decrypt(Nonce::from_slice(&nonce), record)
                .map_err(|_| "decrypt")?;
            let (delimiter, data) = opened.split_last().ok_or("empty record")?;
            if *delimiter == 0x02 {
                out.extend_from_slice(data);
                break;
            }
            if *delimiter != 0x01 {
                return Err("bad delimiter".to_string());
            }
            out.extend_from_slice(data);
            index += 1;
            if offset >= ciphertext.len() {
                return Err("missing final record".to_string());
            }
        }
        Ok(out)
    }

    fn verify_vapid_header(
        authorization: &str,
        config: &VapidConfig,
        now: u64,
        expected_audience: &str,
    ) -> Value {
        let rest = authorization
            .strip_prefix("vapid t=")
            .expect("vapid scheme");
        let (token, key_part) = rest.split_once(", k=").expect("key part");
        assert_eq!(key_part, config.public_key);
        let parts: Vec<&str> = token.split('.').collect();
        assert_eq!(parts.len(), 3);
        let header: Value = serde_json::from_slice(
            &base64::engine::general_purpose::URL_SAFE_NO_PAD
                .decode(parts[0])
                .expect("header"),
        )
        .expect("header JSON");
        assert_eq!(header["typ"], "JWT");
        assert_eq!(header["alg"], "ES256");
        let payload: Value = serde_json::from_slice(
            &base64::engine::general_purpose::URL_SAFE_NO_PAD
                .decode(parts[1])
                .expect("payload"),
        )
        .expect("payload JSON");
        let signed = format!("{}.{}", parts[0], parts[1]);
        let signature_bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(parts[2])
            .expect("signature");
        let signature = Signature::from_slice(&signature_bytes).expect("raw signature");
        let public_bytes = decode_b64url(&config.public_key).expect("public");
        let verifying = VerifyingKey::from_sec1_bytes(&public_bytes).expect("verifying key");
        verifying
            .verify(signed.as_bytes(), &signature)
            .expect("valid ES256 signature");
        assert_eq!(payload["aud"], expected_audience);
        assert_eq!(payload["sub"], config.subject);
        assert_eq!(
            payload["exp"].as_i64().expect("exp"),
            (now / 1000) as i64 + VAPID_EXPIRATION_SECONDS
        );
        payload
    }

    #[test]
    fn endpoints_match_the_node_allowlist() {
        assert_eq!(
            push_endpoint("https://fcm.googleapis.com/fcm/send/abc"),
            Some("https://fcm.googleapis.com/fcm/send/abc".to_string())
        );
        assert_eq!(
            push_endpoint("https://foo.push.apple.com/x"),
            Some("https://foo.push.apple.com/x".to_string())
        );
        assert_eq!(
            push_endpoint("https://fcm.googleapis.com"),
            Some("https://fcm.googleapis.com/".to_string())
        );
        assert_eq!(push_endpoint("http://fcm.googleapis.com/x"), None);
        assert_eq!(
            push_endpoint("https://fcm.googleapis.com.evil.test/x"),
            None
        );
        assert_eq!(push_endpoint("https://evil-fcm.googleapis.com/x"), None);
        assert_eq!(push_endpoint("not a url"), None);
        assert_eq!(push_endpoint(""), None);
    }

    #[test]
    fn notice_payload_uses_node_fallbacks_and_utf16_limits() {
        let payload: Value = serde_json::from_str(&notice_payload(&PushNotice {
            title: String::new(),
            body: "😀".repeat(100),
            url: String::new(),
            tag: String::new(),
        }))
        .expect("payload JSON");
        assert_eq!(payload["title"], "Cove");
        assert_eq!(payload["url"], "/");
        assert_eq!(payload["tag"], "cove");
        let body = payload["body"].as_str().unwrap_or_default();
        assert_eq!(body.encode_utf16().count(), 160);
        let custom: Value = serde_json::from_str(&notice_payload(&PushNotice {
            title: "A title".into(),
            body: "hello".into(),
            url: "/dm/1".into(),
            tag: "dm-1".into(),
        }))
        .expect("payload JSON");
        assert_eq!(custom["title"], "A title");
        assert_eq!(custom["body"], "hello");
        assert_eq!(custom["url"], "/dm/1");
        assert_eq!(custom["tag"], "dm-1");
    }

    #[test]
    fn short_text_uses_utf16_slicing() {
        assert_eq!(short_text(Some(&json!("abc")), 2), "ab");
        assert_eq!(short_text(Some(&json!(12)), 10), "");
        assert_eq!(short_text(None, 10), "");
    }

    #[test]
    fn vapid_jwt_is_es256_with_node_claims_and_header() {
        let (config, public_key, _) = test_keys();
        let now = 1_800_000_000_000u64;
        let authorization =
            vapid_authorization(&config, "https://fcm.googleapis.com/fcm/send/a", now)
                .expect("authorization");
        assert!(authorization.starts_with("vapid t="));
        assert_eq!(public_key.len(), 87);
        let payload =
            verify_vapid_header(&authorization, &config, now, "https://fcm.googleapis.com");
        assert_eq!(payload["sub"], "mailto:test@example.com");
        let default = VapidConfig::from_parts(&public_key, &b64url(&[0x33u8; 32]), None)
            .expect("default subject");
        assert_eq!(default.subject, "mailto:hello@covevoice.com");
        // A port in the endpoint stays in the audience, like Node URL.host.
        let with_port = vapid_authorization(&config, "https://push.example:8443/x", now)
            .expect("port audience");
        let parts: Vec<&str> = with_port
            .strip_prefix("vapid t=")
            .and_then(|rest| rest.split_once(", k="))
            .map(|(token, _)| token.split('.').collect())
            .unwrap_or_default();
        let body: Value = serde_json::from_slice(
            &base64::engine::general_purpose::URL_SAFE_NO_PAD
                .decode(parts[1])
                .expect("payload"),
        )
        .expect("json");
        assert_eq!(body["aud"], "https://push.example:8443");
    }

    #[test]
    fn encryption_matches_node_http_ece_fixture_and_decrypts() {
        // Generated with Node `http_ece.encrypt` (the engine inside `web-push`):
        // UA private key = 0x11 * 32, ephemeral private key = 0x22 * 32,
        // auth = 0xaa * 16, salt = 0xbb * 16, plaintext below.
        let ua_public = "BAIX5hfwtkQ5KCePlpmeaaI6TywVK99tbN9m5bgCgtTtGUp968uXcS0t2jyoWqh2Wlb0X8dYWZZS8ol8ZTBuV5Q";
        let auth = "qqqqqqqqqqqqqqqqqqqqqg";
        let salt = [0xbbu8; 16];
        let ephemeral = [0x22u8; 32];
        let plaintext = br#"{"title":"A title","body":"hello","url":"/dm/1","tag":"dm-1"}"#;
        let expected = decode_b64url(
            "u7u7u7u7u7u7u7u7u7u7uwAAEABBBNZak5d8qj0bCBhS_1ennkZfFmBXcwS66tUF3TpIWJzzUBheiVNy32Ih6joTdVfkc_3bZ1XwW9UHw8Uz_OnJEoWW4UaJ2xoJ4agQjErIYVT1TEdESyTjnExygVvTa5mjTdK0_tELge3CsVrcZoOqqr_Srxdy8fiGxyd3yaeCQnG3mO0FL4_CkZGSmqRPU4U",
        )
        .expect("expected ciphertext");
        let body = encrypted_push_with(ua_public, auth, plaintext, &salt, &ephemeral)
            .expect("our encryption");
        assert_eq!(body, expected);
        assert_eq!(&body[..16], &salt);
        assert_eq!(&body[16..20], &4096u32.to_be_bytes());
        assert_eq!(body[20], 65);
        let decrypted = decrypt_fixture(&body, &[0x11u8; 32], auth).expect("decrypt our body");
        assert_eq!(decrypted, plaintext);
        let decrypted_expected =
            decrypt_fixture(&expected, &[0x11u8; 32], auth).expect("decrypt Node body");
        assert_eq!(decrypted_expected, plaintext);
    }

    #[test]
    fn multi_record_payload_round_trips() {
        let secret = SecretKey::from_slice(&[0x44u8; 32]).expect("ua key");
        let ua_private = [0x44u8; 32];
        let ua_public = b64url(secret.public_key().to_encoded_point(false).as_bytes());
        let auth = b64url(&[0x55u8; 16]);
        let salt = random_bytes::<16>();
        let ephemeral = [0x66u8; 32];
        let plaintext = vec![b'x'; 9000];
        let body =
            encrypted_push_with(&ua_public, &auth, &plaintext, &salt, &ephemeral).expect("encrypt");
        let opens = decrypt_fixture(&body, &ua_private, &auth).expect("decrypt");
        assert_eq!(opens, plaintext);
        // Bad keys fail without panicking.
        assert!(encrypted_push_with("not-a-key", &auth, b"hi", &salt, &ephemeral).is_err());
        assert!(encrypted_push_with(&ua_public, "c2hvcnQ", b"hi", &salt, &ephemeral).is_err());
    }

    type CapturedRequests = Arc<Mutex<Vec<(String, AxumHeaderMap, Vec<u8>)>>>;

    #[derive(Clone, Default)]
    struct Captured {
        requests: CapturedRequests,
    }

    async fn start_mock_push(
        response: StatusCode,
    ) -> (String, Captured, tokio::task::JoinHandle<()>) {
        let capture = Captured::default();
        let state = capture.clone();
        let app = Router::new()
            .fallback(any(
                move |axum::extract::State(capture): axum::extract::State<Captured>,
                      request: axum::extract::Request| async move {
                    let path = request.uri().path().to_string();
                    let headers = request.headers().clone();
                    let body = axum::body::to_bytes(request.into_body(), 256 * 1024)
                        .await
                        .unwrap_or_default()
                        .to_vec();
                    capture
                        .requests
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                        .push((path.clone(), headers, body));
                    if path == "/gone" {
                        StatusCode::GONE
                    } else if path == "/missing" {
                        StatusCode::NOT_FOUND
                    } else if path == "/fail" {
                        StatusCode::INTERNAL_SERVER_ERROR
                    } else {
                        response
                    }
                },
            ))
            .with_state(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock");
        let addr = listener.local_addr().expect("addr");
        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        (format!("http://{addr}"), capture, handle)
    }

    async fn db_pool() -> Option<sqlx::PgPool> {
        let Ok(url) = std::env::var("DATABASE_URL") else {
            eprintln!("DATABASE_URL is not set; skipping push database test");
            return None;
        };
        let pool = sqlx::postgres::PgPoolOptions::new()
            .max_connections(3)
            .connect(&url)
            .await
            .expect("connect to the test database");
        cove_db::migrate(&pool)
            .await
            .expect("migrate test database");
        Some(pool)
    }

    #[tokio::test]
    async fn send_push_sets_node_headers_and_encrypts_payload() {
        let (config, _, _) = test_keys();
        let (base, capture, handle) = start_mock_push(StatusCode::CREATED).await;
        let ua_private = [0x11u8; 32];
        let ua_secret = SecretKey::from_slice(&ua_private).expect("ua key");
        let ua_public = b64url(ua_secret.public_key().to_encoded_point(false).as_bytes());
        let auth = b64url(&[0xaa; 16]);
        let client = reqwest::Client::new();
        let now = 1_800_000_000_000u64;
        let payload = r#"{"title":"A title","body":"hello","url":"/dm/1","tag":"dm-1"}"#;
        let outcome = send_push(
            &client,
            &config,
            &format!("{base}/ok"),
            &ua_public,
            &auth,
            payload,
            now,
        )
        .await;
        assert_eq!(outcome, PushOutcome::Sent);
        let requests = capture
            .requests
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        assert_eq!(requests.len(), 1);
        let (path, headers, body) = &requests[0];
        assert_eq!(path, "/ok");
        assert_eq!(
            headers.get("ttl").and_then(|v| v.to_str().ok()),
            Some("300")
        );
        assert_eq!(
            headers.get("urgency").and_then(|v| v.to_str().ok()),
            Some("normal")
        );
        assert_eq!(
            headers.get("content-type").and_then(|v| v.to_str().ok()),
            Some("application/octet-stream")
        );
        assert_eq!(
            headers
                .get("content-encoding")
                .and_then(|v| v.to_str().ok()),
            Some("aes128gcm")
        );
        let authorization = headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .expect("authorization");
        verify_vapid_header(authorization, &config, now, &base);
        let decrypted = decrypt_fixture(body, &ua_private, &auth).expect("decrypt request");
        assert_eq!(String::from_utf8(decrypted).unwrap(), payload);

        for (path, expected) in [
            ("/gone", PushOutcome::Gone),
            ("/missing", PushOutcome::Gone),
            ("/fail", PushOutcome::Failed),
        ] {
            let outcome = send_push(
                &client,
                &config,
                &format!("{base}{path}"),
                &ua_public,
                &auth,
                payload,
                now,
            )
            .await;
            assert_eq!(outcome, expected, "path {path}");
        }
        handle.abort();
    }

    #[tokio::test]
    async fn deliver_rows_retries_nothing_and_removes_gone_subscriptions() {
        let Some(pool) = db_pool().await else {
            return;
        };
        let (base, _capture, handle) = start_mock_push(StatusCode::CREATED).await;
        let (config, _, _) = test_keys();
        let suffix = Uuid::new_v4().simple().to_string();
        let user_id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO users
               (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
             VALUES ($1, $2, 'Push Test', 'x', '#334455', '1234', 'online', $3)",
        )
        .bind(&user_id)
        .bind(format!("push_{}", &suffix[..12]))
        .bind(now_ms() as i64)
        .execute(&pool)
        .await
        .expect("insert user");
        let ua_secret = SecretKey::from_slice(&[0x77u8; 32]).expect("ua key");
        let ua_public = b64url(ua_secret.public_key().to_encoded_point(false).as_bytes());
        let auth = b64url(&[0x88u8; 16]);
        let ok_endpoint = format!("{base}/ok?u={suffix}");
        let gone_endpoint = format!("{base}/gone?u={suffix}");
        for endpoint in [&ok_endpoint, &gone_endpoint] {
            sqlx::query(
                "INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at)
                 VALUES ($1, $2, $3, $4, $5, $6)",
            )
            .bind(Uuid::new_v4().to_string())
            .bind(&user_id)
            .bind(endpoint)
            .bind(&ua_public)
            .bind(&auth)
            .bind(now_ms() as i64)
            .execute(&pool)
            .await
            .expect("insert subscription");
        }
        let rows: Vec<(String, String, String)> = sqlx::query_as(
            "SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = $1",
        )
        .bind(&user_id)
        .fetch_all(&pool)
        .await
        .expect("read subscriptions");
        let sent = deliver_rows(
            &pool,
            rows,
            reqwest::Client::new(),
            config,
            Arc::new(r#"{"title":"Cove"}"#.to_string()),
            now_ms(),
            true,
        )
        .await;
        assert_eq!(sent, 1);
        let endpoints: Vec<String> =
            sqlx::query_scalar("SELECT endpoint FROM push_subscriptions WHERE user_id = $1")
                .bind(&user_id)
                .fetch_all(&pool)
                .await
                .expect("remaining subscriptions");
        assert_eq!(endpoints, vec![ok_endpoint]);
        sqlx::query("DELETE FROM push_subscriptions WHERE user_id = $1")
            .bind(&user_id)
            .execute(&pool)
            .await
            .ok();
        sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(&user_id)
            .execute(&pool)
            .await
            .ok();
        handle.abort();
    }
}
