use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{header, HeaderMap, Request, StatusCode};
use base64::Engine;
use cove_server::{app, AppState};
use hmac::{Hmac, Mac};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use sha1::Sha1;
use sha2::{Digest, Sha256};
use sqlx::postgres::{PgPool, PgPoolOptions};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};
use tower::ServiceExt;

const PASSWORD: &str = "RustStage3!Pass";
const TWO_FACTOR_SECRET: &str = "JBSWY3DPEHPK3PXP";
const TEST_PEER: [u8; 4] = [203, 0, 113, 92];
static ENV_LOCK: Mutex<()> = Mutex::new(());
static COUNTER: AtomicU64 = AtomicU64::new(0);

fn unique_suffix() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    format!(
        "{}_{}_{}",
        std::process::id(),
        nanos,
        COUNTER.fetch_add(1, Ordering::Relaxed)
    )
}

fn short_name(prefix: &str) -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos() as u64;
    let counter = COUNTER.fetch_add(1, Ordering::Relaxed) as u32;
    format!(
        "{prefix}_{:08x}{:04x}",
        (nanos & 0xffff_ffff) as u32,
        counter & 0xffff
    )
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_millis() as i64
}

struct EnvGuard {
    _lock: MutexGuard<'static, ()>,
    saved: Vec<(&'static str, Option<String>)>,
}

impl EnvGuard {
    fn new(overrides: &[(&'static str, Option<&str>)]) -> Self {
        let lock = ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let names = [
            "COVE_EMAIL_DEBUG",
            "BREVO_API_KEY",
            "MAIL_FROM",
            "MAIL_FROM_NAME",
            "SITE_ORIGIN",
            "SUPPORT_EMAIL",
        ];
        let mut saved = Vec::new();
        for name in names {
            saved.push((name, std::env::var(name).ok()));
        }
        for name in names {
            let wanted = overrides
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| *value)
                .unwrap_or(None);
            match wanted {
                Some(value) => std::env::set_var(name, value),
                None => std::env::remove_var(name),
            }
        }
        Self { _lock: lock, saved }
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        for (name, value) in &self.saved {
            match value {
                Some(value) => std::env::set_var(name, value),
                None => std::env::remove_var(name),
            }
        }
    }
}

async fn setup_db() -> Option<PgPool> {
    let Ok(url) = std::env::var("DATABASE_URL") else {
        eprintln!("DATABASE_URL is not set; skipping settings database test");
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

fn legacy_hash(password: &str) -> String {
    bcrypt::hash(password, 4).expect("hash the test password")
}

fn prehashed_password(plain: &str, hash: &str) -> bool {
    let prepared =
        base64::engine::general_purpose::STANDARD.encode(Sha256::digest(plain.as_bytes()));
    let Some(rest) = hash.strip_prefix("sha256$") else {
        return false;
    };
    bcrypt::verify(prepared, rest).unwrap_or(false)
}

fn base32_decode(text: &str) -> Vec<u8> {
    const ALPHABET: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let mut bits = 0u32;
    let mut value = 0u32;
    let mut bytes = Vec::new();
    for byte in text.bytes() {
        let upper = byte.to_ascii_uppercase();
        let Some(index) = ALPHABET.iter().position(|entry| *entry == upper) else {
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

fn totp_for_step(secret: &str, step: u64) -> String {
    let mut mac = Hmac::<Sha1>::new_from_slice(&base32_decode(secret)).expect("hmac key");
    mac.update(&step.to_be_bytes());
    let digest = mac.finalize().into_bytes();
    let offset = (digest[digest.len() - 1] & 0x0f) as usize;
    let binary = (((digest[offset] & 0x7f) as u32) << 24)
        | ((digest[offset + 1] as u32) << 16)
        | ((digest[offset + 2] as u32) << 8)
        | digest[offset + 3] as u32;
    format!("{:06}", binary % 1_000_000)
}

fn totp_step_now() -> u64 {
    (SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_millis() as u64)
        / 1000
        / 30
}

fn totp_now(secret: &str) -> String {
    totp_for_step(secret, totp_step_now())
}

fn totp_next(secret: &str) -> String {
    totp_for_step(secret, totp_step_now() + 1)
}

fn recovery_hash(code: &str) -> String {
    let cleaned: String = code
        .to_uppercase()
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .collect();
    Sha256::digest(cleaned.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn session_id(token: &str) -> String {
    Sha256::digest(token.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>()
        .chars()
        .take(16)
        .collect()
}

struct Seeded {
    id: String,
    username: String,
    token: String,
}

async fn seed_user(
    pool: &PgPool,
    prefix: &str,
    email: Option<(&str, bool)>,
    totp: Option<(&str, bool)>,
) -> Seeded {
    let suffix = unique_suffix();
    let username = short_name(prefix);
    let id = format!("rust-settings-{suffix}");
    let (email, verified) = match email {
        Some((email, verified)) => (Some(email.to_string()), verified),
        None => (None, false),
    };
    let (secret, enabled) = match totp {
        Some((secret, enabled)) => (Some(secret.to_string()), enabled),
        None => (None, false),
    };
    sqlx::query(
        "INSERT INTO users
           (id, username, display_name, password_hash, avatar_color, tag, status, created_at,
            email, email_verified, totp_secret, totp_enabled)
         VALUES ($1, $2, 'Rust Settings', $3, '#112233', '4321', 'online', $4, $5, $6, $7, $8)",
    )
    .bind(&id)
    .bind(&username)
    .bind(legacy_hash(PASSWORD))
    .bind(now_ms())
    .bind(email)
    .bind(verified)
    .bind(secret)
    .bind(enabled)
    .execute(pool)
    .await
    .expect("insert settings user");
    let token = format!("token-{suffix}");
    sqlx::query(
        "INSERT INTO sessions (token, user_id, created_at, device, last_seen_at)
         VALUES ($1, $2, $3, 'Test device', $3)",
    )
    .bind(&token)
    .bind(&id)
    .bind(now_ms())
    .execute(pool)
    .await
    .expect("insert settings session");
    Seeded {
        id,
        username,
        token,
    }
}

async fn seed_session(
    pool: &PgPool,
    user_id: &str,
    token: &str,
    created_at: i64,
    device: &str,
    last_seen_at: i64,
) {
    sqlx::query(
        "INSERT INTO sessions (token, user_id, created_at, device, last_seen_at)
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(token)
    .bind(user_id)
    .bind(created_at)
    .bind(device)
    .bind(last_seen_at)
    .execute(pool)
    .await
    .expect("insert session");
}

async fn request(
    state: AppState,
    method: &str,
    uri: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, HeaderMap, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .extension(ConnectInfo(SocketAddr::from((TEST_PEER, 40_000))));
    if body.is_some() {
        builder = builder.header(header::CONTENT_TYPE, "application/json");
    }
    let cookie = token.map(|token| format!("cove_session={token}"));
    if let Some(cookie) = cookie.as_deref() {
        builder = builder.header(header::COOKIE, cookie);
    }
    let body = match body {
        Some(body) => Body::from(body.to_string()),
        None => Body::empty(),
    };
    let response = app(state)
        .oneshot(builder.body(body).expect("request builds"))
        .await
        .expect("router answers");
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = response
        .into_body()
        .collect()
        .await
        .expect("body reads")
        .to_bytes();
    let json = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, headers, json)
}

async fn post(
    state: AppState,
    uri: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let (status, _, json) = request(state, "POST", uri, token, body).await;
    (status, json)
}

async fn cleanup(pool: &PgPool, ids: &[String]) {
    for id in ids {
        let _ = sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(id)
            .execute(pool)
            .await;
    }
}

#[tokio::test]
async fn two_factor_setup_enable_disable_and_recovery_codes() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let state = AppState::new("test", Some(pool.clone()), None);
    let user = seed_user(&pool, "tfa", None, None).await;
    let cookie = user.token.as_str();

    let (status, json) = post(
        state.clone(),
        "/api/2fa/setup",
        None,
        Some(json!({"password": PASSWORD})),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json["error"], "You are signed out.");

    let (status, json) = post(
        state.clone(),
        "/api/2fa/setup",
        Some(cookie),
        Some(json!({"password": "wrong"})),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json["error"], "Wrong password.");

    let (status, json) = post(
        state.clone(),
        "/api/2fa/setup",
        Some(cookie),
        Some(json!({"password": PASSWORD})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body: {json}");
    let secret = json["secret"].as_str().expect("secret").to_string();
    assert_eq!(secret.len(), 32);
    assert!(secret
        .chars()
        .all(|ch| "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".contains(ch)));
    assert_eq!(
        json["otpauthUrl"],
        json!(format!(
            "otpauth://totp/Cove%3A{}?secret={}&issuer=Cove&algorithm=SHA1&digits=6&period=30",
            user.username, secret
        ))
    );
    let codes: Vec<String> = json["recoveryCodes"]
        .as_array()
        .expect("codes")
        .iter()
        .map(|value| value.as_str().expect("code").to_string())
        .collect();
    assert_eq!(codes.len(), 8);
    for code in &codes {
        assert_eq!(code.len(), 11);
        assert_eq!(code.as_bytes()[5], b'-');
    }
    let (stored_secret, stored_enabled, stored_codes): (Option<String>, bool, Option<String>) =
        sqlx::query_as("SELECT totp_secret, totp_enabled, recovery_codes FROM users WHERE id = $1")
            .bind(&user.id)
            .fetch_one(&pool)
            .await
            .expect("2FA setup row");
    assert_eq!(stored_secret.as_deref(), Some(secret.as_str()));
    assert!(!stored_enabled);
    let stored_hashes: Vec<String> =
        serde_json::from_str(stored_codes.as_deref().expect("recovery codes json"))
            .expect("hashed codes parse");
    assert_eq!(stored_hashes.len(), 8);
    for (code, hash) in codes.iter().zip(&stored_hashes) {
        assert_eq!(hash, &recovery_hash(code));
    }

    let (status, json) = post(
        state.clone(),
        "/api/2fa/enable",
        Some(cookie),
        Some(json!({"code": "000000"})),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "That code is wrong.");

    let (status, json) = post(
        state.clone(),
        "/api/2fa/enable",
        Some(cookie),
        Some(json!({"code": totp_now(&secret)})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, json!({"ok": true, "twoFactorEnabled": true}));
    let enabled: bool = sqlx::query_scalar("SELECT totp_enabled FROM users WHERE id = $1")
        .bind(&user.id)
        .fetch_one(&pool)
        .await
        .expect("totp_enabled");
    assert!(enabled);

    let (status, json) = post(
        state.clone(),
        "/api/2fa/setup",
        Some(cookie),
        Some(json!({"password": PASSWORD})),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(json["error"], "Two-factor is already on.");

    let (status, json) = post(
        state.clone(),
        "/api/2fa/disable",
        Some(cookie),
        Some(json!({"password": "wrong", "code": totp_now(&secret)})),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json["error"], "Wrong password.");

    let (status, json) = post(
        state.clone(),
        "/api/2fa/disable",
        Some(cookie),
        Some(json!({"password": PASSWORD, "code": "000000"})),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "That code is wrong.");

    let (status, json) = post(
        state.clone(),
        "/api/2fa/disable",
        Some(cookie),
        Some(json!({"password": PASSWORD, "code": codes[0]})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, json!({"ok": true, "twoFactorEnabled": false}));
    let (stored_secret, stored_enabled, stored_codes): (Option<String>, bool, Option<String>) =
        sqlx::query_as("SELECT totp_secret, totp_enabled, recovery_codes FROM users WHERE id = $1")
            .bind(&user.id)
            .fetch_one(&pool)
            .await
            .expect("2FA cleared row");
    assert_eq!(stored_secret, None);
    assert!(!stored_enabled);
    assert_eq!(stored_codes, None);

    cleanup(&pool, &[user.id]).await;
}

#[tokio::test]
async fn email_change_sends_codes_and_verifies_new_address() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let _env = EnvGuard::new(&[("COVE_EMAIL_DEBUG", Some("1"))]);
    let state = AppState::new("test", Some(pool.clone()), None);
    let suffix = unique_suffix();
    let old_email = format!("old-{suffix}@example.test");
    let new_email = format!("new-{suffix}@example.test");
    let taken_email = format!("taken-{suffix}@example.test");
    let user = seed_user(&pool, "eml", Some((&old_email, true)), None).await;
    let other = seed_user(&pool, "eml", Some((&taken_email, true)), None).await;
    let mut ids = vec![user.id.clone(), other.id.clone()];
    let cookie = user.token.as_str();

    let (status, json) = post(
        state.clone(),
        "/api/me/email",
        Some(cookie),
        Some(json!({"password": PASSWORD, "email": new_email})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body: {json}");
    assert_eq!(json["ok"], true);
    assert_eq!(json["pendingEmail"], json!(new_email));
    let first_code = json["debugCode"].as_str().expect("debug code").to_string();
    assert_eq!(first_code.len(), 6);
    assert!(first_code.bytes().all(|byte| byte.is_ascii_digit()));

    let pending: Option<String> =
        sqlx::query_scalar("SELECT pending_email FROM users WHERE id = $1")
            .bind(&user.id)
            .fetch_one(&pool)
            .await
            .expect("pending email");
    assert_eq!(pending.as_deref(), Some(new_email.as_str()));
    let still_old: Option<String> = sqlx::query_scalar("SELECT email FROM users WHERE id = $1")
        .bind(&user.id)
        .fetch_one(&pool)
        .await
        .expect("old email");
    assert_eq!(still_old.as_deref(), Some(old_email.as_str()));

    let (status, json) = post(state.clone(), "/api/me/email/resend", Some(cookie), None).await;
    assert_eq!(status, StatusCode::OK, "body: {json}");
    assert_eq!(json["pendingEmail"], json!(new_email));
    let code = json["debugCode"].as_str().expect("resend code").to_string();

    let (status, json) = post(
        state.clone(),
        "/api/me/email/verify",
        Some(cookie),
        Some(json!({"code": "abc"})),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Type the 6-digit code.");

    let wrong_code = if code == "999999" { "999998" } else { "999999" };
    let (status, json) = post(
        state.clone(),
        "/api/me/email/verify",
        Some(cookie),
        Some(json!({"code": wrong_code})),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "That code did not work.");
    let attempts: i32 = sqlx::query_scalar("SELECT attempts FROM email_codes WHERE user_id = $1")
        .bind(&user.id)
        .fetch_one(&pool)
        .await
        .expect("attempts");
    assert_eq!(attempts, 1);

    sqlx::query(
        "INSERT INTO password_resets (user_id, code_hash, expires_at, attempts, sent_at)
         VALUES ($1, 'old-reset', $2, 0, $3)
         ON CONFLICT (user_id) DO NOTHING",
    )
    .bind(&user.id)
    .bind(now_ms() + 60_000)
    .bind(now_ms())
    .execute(&pool)
    .await
    .expect("seed password reset");

    let (status, json) = post(
        state.clone(),
        "/api/me/email/verify",
        Some(cookie),
        Some(json!({"code": code})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body: {json}");
    assert_eq!(json["user"]["email"], json!(new_email));
    assert_eq!(json["user"]["emailVerified"], true);
    assert_eq!(json["user"]["pendingEmail"], Value::Null);
    let (stored_email, verified, pending): (Option<String>, bool, Option<String>) =
        sqlx::query_as("SELECT email, email_verified, pending_email FROM users WHERE id = $1")
            .bind(&user.id)
            .fetch_one(&pool)
            .await
            .expect("verified email row");
    assert_eq!(stored_email.as_deref(), Some(new_email.as_str()));
    assert!(verified);
    assert_eq!(pending, None);
    let codes: i64 = sqlx::query_scalar("SELECT count(*) FROM email_codes WHERE user_id = $1")
        .bind(&user.id)
        .fetch_one(&pool)
        .await
        .expect("email code count");
    assert_eq!(codes, 0);
    let resets: i64 = sqlx::query_scalar("SELECT count(*) FROM password_resets WHERE user_id = $1")
        .bind(&user.id)
        .fetch_one(&pool)
        .await
        .expect("reset count");
    assert_eq!(resets, 0);

    // Validation errors each count toward the email change limit, so use a
    // second account for the remaining cases.
    let validation = seed_user(&pool, "eml", Some((&old_email, true)), None).await;
    ids.push(validation.id.clone());
    let vcookie = validation.token.as_str();
    let (status, json) = post(
        state.clone(),
        "/api/me/email",
        Some(vcookie),
        Some(json!({"password": "wrong", "email": "x@example.test"})),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json["error"], "Wrong password.");
    let (status, json) = post(
        state.clone(),
        "/api/me/email",
        Some(vcookie),
        Some(json!({"password": PASSWORD, "email": "not-an-email"})),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Enter a real email address.");
    let (status, json) = post(
        state.clone(),
        "/api/me/email",
        Some(vcookie),
        Some(json!({"password": PASSWORD, "email": old_email.to_uppercase()})),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "That is already your email.");
    let (status, json) = post(
        state.clone(),
        "/api/me/email",
        Some(vcookie),
        Some(json!({"password": PASSWORD, "email": taken_email})),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(json["error"], "That email is already used.");

    // A pending email that another account takes is rejected at verify time.
    let race_email = format!("race-{suffix}@example.test");
    let (status, json) = post(
        state.clone(),
        "/api/me/email",
        Some(vcookie),
        Some(json!({"password": PASSWORD, "email": race_email})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body: {json}");
    let race_code = json["debugCode"].as_str().expect("race code").to_string();
    sqlx::query("UPDATE users SET email = $1 WHERE id = $2")
        .bind(&race_email)
        .bind(&other.id)
        .execute(&pool)
        .await
        .expect("other takes the email");
    let (status, json) = post(
        state.clone(),
        "/api/me/email/verify",
        Some(vcookie),
        Some(json!({"code": race_code})),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(
        json["error"],
        "That email was just used by another account."
    );
    let pending: Option<String> =
        sqlx::query_scalar("SELECT pending_email FROM users WHERE id = $1")
            .bind(&validation.id)
            .fetch_one(&pool)
            .await
            .expect("cleared pending");
    assert_eq!(pending, None);

    // A pending address can be removed.
    let delete_user = seed_user(&pool, "eml", None, None).await;
    ids.push(delete_user.id.clone());
    let delete_email = format!("delete-{suffix}@example.test");
    let (status, _) = post(
        state.clone(),
        "/api/me/email",
        Some(&delete_user.token),
        Some(json!({"password": PASSWORD, "email": delete_email})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, json) = request(
        state.clone(),
        "DELETE",
        "/api/me/email",
        Some(&delete_user.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["ok"], true);
    let (pending, codes): (Option<String>, i64) = sqlx::query_as(
        "SELECT pending_email, (SELECT count(*) FROM email_codes WHERE user_id = users.id)
         FROM users WHERE id = $1",
    )
    .bind(&delete_user.id)
    .fetch_one(&pool)
    .await
    .expect("pending removed");
    assert_eq!(pending, None);
    assert_eq!(codes, 0);

    // Changing the recovery address needs the authenticator when 2FA is on.
    let twofa = seed_user(
        &pool,
        "eml",
        Some((&format!("twofa-old-{suffix}@example.test"), true)),
        Some((TWO_FACTOR_SECRET, true)),
    )
    .await;
    ids.push(twofa.id.clone());
    let target = format!("twofa-new-{suffix}@example.test");
    let (status, json) = post(
        state.clone(),
        "/api/me/email",
        Some(&twofa.token),
        Some(json!({"password": PASSWORD, "email": target})),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Type your authenticator code.");
    let (status, json) = post(
        state.clone(),
        "/api/me/email",
        Some(&twofa.token),
        Some(json!({"password": PASSWORD, "email": target, "code": "000000"})),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json["error"], "That authenticator code is wrong.");
    let (status, json) = post(
        state.clone(),
        "/api/me/email",
        Some(&twofa.token),
        Some(json!({
            "password": PASSWORD,
            "email": target,
            "code": totp_now(TWO_FACTOR_SECRET),
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body: {json}");
    assert_eq!(json["pendingEmail"], json!(target));

    cleanup(&pool, &ids).await;
}

#[tokio::test]
async fn password_change_keeps_current_session_and_requires_second_factor() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let _env = EnvGuard::new(&[("COVE_EMAIL_DEBUG", Some("1"))]);
    let state = AppState::new("test", Some(pool.clone()), None);
    let suffix = unique_suffix();
    let email = format!("pw-{suffix}@example.test");
    let user = seed_user(&pool, "pwd", Some((&email, true)), None).await;
    let other_session = format!("other-{suffix}");
    seed_session(&pool, &user.id, &other_session, now_ms(), "Other", now_ms()).await;
    sqlx::query("INSERT INTO login_challenges (token, user_id, expires_at) VALUES ($1, $2, $3)")
        .bind(format!("challenge-{suffix}"))
        .bind(&user.id)
        .bind(now_ms() + 60_000)
        .execute(&pool)
        .await
        .expect("seed login challenge");
    sqlx::query(
        "INSERT INTO password_resets (user_id, code_hash, expires_at, attempts, sent_at)
         VALUES ($1, 'reset-hash', $2, 0, $3)",
    )
    .bind(&user.id)
    .bind(now_ms() + 60_000)
    .bind(now_ms())
    .execute(&pool)
    .await
    .expect("seed password reset");
    sqlx::query(
        "INSERT INTO account_recovery_codes (user_id, code_hash, created_at) VALUES ($1, 'keep-me', $2)",
    )
    .bind(&user.id)
    .bind(now_ms())
    .execute(&pool)
    .await
    .expect("seed account recovery code");
    let cookie = user.token.as_str();
    let new_password = "RustStage3!NewPass";

    let (status, json) = post(
        state.clone(),
        "/api/me/password",
        Some(cookie),
        Some(json!({"currentPassword": "wrong", "newPassword": new_password})),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json["error"], "Wrong current password.");

    let (status, json) = post(
        state.clone(),
        "/api/me/password",
        Some(cookie),
        Some(json!({"currentPassword": PASSWORD, "newPassword": "short"})),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        json["error"],
        "The new password must be at least 8 characters."
    );

    let (status, json) = post(
        state.clone(),
        "/api/me/password",
        Some(cookie),
        Some(json!({"currentPassword": PASSWORD, "newPassword": "a".repeat(201)})),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "The new password is too long.");

    let (status, json) = post(
        state.clone(),
        "/api/me/password",
        Some(cookie),
        Some(json!({"currentPassword": PASSWORD, "newPassword": PASSWORD})),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Pick a password you have not used here.");

    let (status, json) = post(
        state.clone(),
        "/api/me/password",
        Some(cookie),
        Some(json!({"currentPassword": PASSWORD, "newPassword": new_password})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body: {json}");
    assert_eq!(json, json!({"ok": true}));
    let stored_hash: String = sqlx::query_scalar("SELECT password_hash FROM users WHERE id = $1")
        .bind(&user.id)
        .fetch_one(&pool)
        .await
        .expect("password hash");
    assert!(stored_hash.starts_with("sha256$"));
    assert!(prehashed_password(new_password, &stored_hash));
    assert!(!prehashed_password(PASSWORD, &stored_hash));
    let current_left: i64 =
        sqlx::query_scalar("SELECT count(*) FROM sessions WHERE token = $1 AND user_id = $2")
            .bind(&user.token)
            .bind(&user.id)
            .fetch_one(&pool)
            .await
            .expect("current session count");
    assert_eq!(current_left, 1);
    let other_left: i64 = sqlx::query_scalar("SELECT count(*) FROM sessions WHERE token = $1")
        .bind(&other_session)
        .fetch_one(&pool)
        .await
        .expect("other session count");
    assert_eq!(other_left, 0);
    let challenges: i64 =
        sqlx::query_scalar("SELECT count(*) FROM login_challenges WHERE user_id = $1")
            .bind(&user.id)
            .fetch_one(&pool)
            .await
            .expect("challenge count");
    assert_eq!(challenges, 0);
    let resets: i64 = sqlx::query_scalar("SELECT count(*) FROM password_resets WHERE user_id = $1")
        .bind(&user.id)
        .fetch_one(&pool)
        .await
        .expect("reset count");
    assert_eq!(resets, 0);
    let recovery_codes: i64 =
        sqlx::query_scalar("SELECT count(*) FROM account_recovery_codes WHERE user_id = $1")
            .bind(&user.id)
            .fetch_one(&pool)
            .await
            .expect("recovery code count");
    assert_eq!(recovery_codes, 1);

    let twofa = seed_user(
        &pool,
        "pwd",
        Some((&format!("pw2fa-{suffix}@example.test"), true)),
        Some((TWO_FACTOR_SECRET, true)),
    )
    .await;
    let twofa_new = "RustStage3!TwoFaPass";
    let (status, json) = post(
        state.clone(),
        "/api/me/password",
        Some(&twofa.token),
        Some(json!({"currentPassword": PASSWORD, "newPassword": twofa_new})),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Type your authenticator code.");
    let (status, json) = post(
        state.clone(),
        "/api/me/password",
        Some(&twofa.token),
        Some(json!({"currentPassword": PASSWORD, "newPassword": twofa_new, "code": "000000"})),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json["error"], "That authenticator code is wrong.");
    let (status, json) = post(
        state.clone(),
        "/api/me/password",
        Some(&twofa.token),
        Some(json!({
            "currentPassword": PASSWORD,
            "newPassword": twofa_new,
            "code": totp_now(TWO_FACTOR_SECRET),
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body: {json}");
    assert_eq!(json, json!({"ok": true}));
    let stored_hash: String = sqlx::query_scalar("SELECT password_hash FROM users WHERE id = $1")
        .bind(&twofa.id)
        .fetch_one(&pool)
        .await
        .expect("2FA password hash");
    assert!(prehashed_password(twofa_new, &stored_hash));

    cleanup(&pool, &[user.id, twofa.id]).await;
}

#[tokio::test]
async fn recovery_codes_replace_existing_set_and_require_second_factor() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let state = AppState::new("test", Some(pool.clone()), None);
    let suffix = unique_suffix();
    let email = format!("rec-{suffix}@example.test");
    let user = seed_user(
        &pool,
        "rec",
        Some((&email, true)),
        Some((TWO_FACTOR_SECRET, true)),
    )
    .await;
    let old_created = now_ms() - 5_000;
    sqlx::query(
        "INSERT INTO account_recovery_codes (user_id, code_hash, created_at) VALUES ($1, 'old-code', $2)",
    )
    .bind(&user.id)
    .bind(old_created)
    .execute(&pool)
    .await
    .expect("seed old recovery code");
    let cookie = user.token.as_str();

    let (status, _, json) = request(
        state.clone(),
        "GET",
        "/api/me/recovery-codes",
        Some(cookie),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, json!({"count": 1, "createdAt": old_created}));

    let (status, json) = post(
        state.clone(),
        "/api/me/recovery-codes",
        Some(cookie),
        Some(json!({"password": "wrong", "code": totp_now(TWO_FACTOR_SECRET)})),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json["error"], "Wrong password.");

    let (status, json) = post(
        state.clone(),
        "/api/me/recovery-codes",
        Some(cookie),
        Some(json!({"password": PASSWORD})),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Type your authenticator code.");

    let (status, json) = post(
        state.clone(),
        "/api/me/recovery-codes",
        Some(cookie),
        Some(json!({"password": PASSWORD, "code": "000000"})),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json["error"], "That authenticator code is wrong.");

    let first_code = totp_now(TWO_FACTOR_SECRET);
    let (status, json) = post(
        state.clone(),
        "/api/me/recovery-codes",
        Some(cookie),
        Some(json!({"password": PASSWORD, "code": &first_code})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body: {json}");
    let codes: Vec<String> = json["codes"]
        .as_array()
        .expect("codes")
        .iter()
        .map(|value| value.as_str().expect("code").to_string())
        .collect();
    assert_eq!(codes.len(), 8);
    let created_at = json["createdAt"].as_i64().expect("createdAt");
    assert!(created_at > old_created);
    let rows: Vec<(String, i64)> = sqlx::query_as(
        "SELECT code_hash, created_at FROM account_recovery_codes WHERE user_id = $1 ORDER BY code_hash",
    )
    .bind(&user.id)
    .fetch_all(&pool)
    .await
    .expect("new recovery codes");
    assert_eq!(rows.len(), 8);
    for row in &rows {
        assert_eq!(row.1, created_at);
    }
    let mut expected: Vec<String> = codes.iter().map(|code| recovery_hash(code)).collect();
    expected.sort();
    let mut stored: Vec<String> = rows.into_iter().map(|row| row.0).collect();
    stored.sort();
    assert_eq!(stored, expected);

    let (status, _, json) = request(
        state.clone(),
        "GET",
        "/api/me/recovery-codes",
        Some(cookie),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, json!({"count": 8, "createdAt": created_at}));

    let (status, json) = post(
        state.clone(),
        "/api/me/recovery-codes",
        Some(cookie),
        Some(json!({"password": PASSWORD, "code": totp_next(TWO_FACTOR_SECRET)})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body: {json}");
    let count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM account_recovery_codes WHERE user_id = $1")
            .bind(&user.id)
            .fetch_one(&pool)
            .await
            .expect("replacement count");
    assert_eq!(count, 8);

    cleanup(&pool, &[user.id]).await;
}

#[tokio::test]
async fn totp_code_is_single_use() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let state = AppState::new("test", Some(pool.clone()), None);
    let user = seed_user(
        &pool,
        "once",
        Some((&format!("once-{}@example.test", unique_suffix()), true)),
        Some((TWO_FACTOR_SECRET, true)),
    )
    .await;
    let code = totp_now(TWO_FACTOR_SECRET);
    let (status, json) = post(
        state.clone(),
        "/api/me/recovery-codes",
        Some(&user.token),
        Some(json!({"password": PASSWORD, "code": &code})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body: {json}");
    let (status, json) = post(
        state,
        "/api/me/recovery-codes",
        Some(&user.token),
        Some(json!({"password": PASSWORD, "code": &code})),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json["error"], "That authenticator code is wrong.");
    cleanup(&pool, &[user.id]).await;
}

#[tokio::test]
async fn sessions_lists_logins_and_revokes_devices() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let state = AppState::new("test", Some(pool.clone()), None);
    let user = seed_user(&pool, "ses", None, None).await;
    let now = now_ms();
    let suffix = unique_suffix();
    let other_one = format!("device-one-{suffix}");
    let other_two = format!("device-two-{suffix}");
    let expired = format!("device-expired-{suffix}");
    seed_session(
        &pool,
        &user.id,
        &other_one,
        now - 1_000,
        "Firefox on Linux",
        now - 500,
    )
    .await;
    seed_session(&pool, &user.id, &other_two, now - 2_000, "", 0).await;
    seed_session(
        &pool,
        &user.id,
        &expired,
        now - 31 * 24 * 60 * 60_000,
        "Old phone",
        now - 31 * 24 * 60 * 60_000,
    )
    .await;
    sqlx::query(
        "INSERT INTO login_events (id, user_id, device, created_at) VALUES ($1, $2, 'Firefox on Linux', $3)",
    )
    .bind(format!("login-one-{suffix}"))
    .bind(&user.id)
    .bind(now - 500)
    .execute(&pool)
    .await
    .expect("seed login event one");
    sqlx::query(
        "INSERT INTO login_events (id, user_id, device, created_at) VALUES ($1, $2, '', $3)",
    )
    .bind(format!("login-two-{suffix}"))
    .bind(&user.id)
    .bind(now - 1_500)
    .execute(&pool)
    .await
    .expect("seed login event two");
    let cookie = user.token.as_str();

    let (status, _, json) =
        request(state.clone(), "GET", "/api/account/sessions", None, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json["error"], "You are signed out.");

    let (status, _, json) = request(
        state.clone(),
        "GET",
        "/api/account/sessions",
        Some(cookie),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body: {json}");
    let sessions = json["sessions"].as_array().expect("sessions");
    assert_eq!(sessions.len(), 3);
    let current_id = session_id(&user.token);
    assert_eq!(sessions[0]["id"], json!(session_id(&user.token)));
    assert_eq!(sessions[0]["current"], true);
    assert_eq!(sessions[0]["device"], "Test device");
    assert_eq!(sessions[1]["id"], json!(session_id(&other_one)));
    assert_eq!(sessions[1]["current"], false);
    assert_eq!(sessions[1]["device"], "Firefox on Linux");
    assert_eq!(sessions[1]["lastSeenAt"], json!(now - 500));
    assert_eq!(sessions[2]["id"], json!(session_id(&other_two)));
    assert_eq!(sessions[2]["device"], "Unknown device");
    assert_eq!(sessions[2]["lastSeenAt"], json!(now - 2_000));
    let logins = json["logins"].as_array().expect("logins");
    assert_eq!(logins.len(), 2);
    assert_eq!(logins[0]["device"], "Firefox on Linux");
    assert_eq!(logins[0]["at"], json!(now - 500));
    assert_eq!(logins[1]["device"], "Unknown device");
    assert_eq!(logins[1]["at"], json!(now - 1_500));

    let (status, _, json) = request(
        state.clone(),
        "DELETE",
        &format!("/api/account/sessions/{current_id}"),
        Some(cookie),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Use Sign out to end this device.");
    let (status, _, json) = request(
        state.clone(),
        "DELETE",
        "/api/account/sessions/deadbeefdeadbeef",
        Some(cookie),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "That device is not signed in.");

    let other_one_id = session_id(&other_one);
    let (status, _, json) = request(
        state.clone(),
        "DELETE",
        &format!("/api/account/sessions/{other_one_id}"),
        Some(cookie),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, json!({"ok": true}));
    let left: i64 = sqlx::query_scalar("SELECT count(*) FROM sessions WHERE token = $1")
        .bind(&other_one)
        .fetch_one(&pool)
        .await
        .expect("revoked session count");
    assert_eq!(left, 0);

    let (status, _, json) = request(
        state.clone(),
        "DELETE",
        "/api/account/sessions",
        Some(cookie),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, json!({"ok": true, "signedOut": 2}));
    let tokens: Vec<String> = sqlx::query_scalar("SELECT token FROM sessions WHERE user_id = $1")
        .bind(&user.id)
        .fetch_all(&pool)
        .await
        .expect("remaining sessions");
    assert_eq!(tokens, vec![user.token.clone()]);

    cleanup(&pool, &[user.id]).await;
}

#[tokio::test]
async fn onboarding_invite_shared_and_limits_match_node() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let state = AppState::new("test", Some(pool.clone()), None);
    let user = seed_user(&pool, "lim", None, None).await;
    let cookie = user.token.as_str();

    let (status, json) = post(
        state.clone(),
        "/api/me/onboarding/dismiss",
        Some(cookie),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, json!({"ok": true}));
    let dismissed: Option<i64> =
        sqlx::query_scalar("SELECT onboarding_dismissed_at FROM users WHERE id = $1")
            .bind(&user.id)
            .fetch_one(&pool)
            .await
            .expect("onboarding timestamp");
    assert!(dismissed.is_some());

    sqlx::query("UPDATE users SET invite_shared_at = 12345 WHERE id = $1")
        .bind(&user.id)
        .execute(&pool)
        .await
        .expect("seed invite_shared_at");
    let (status, json) = post(state.clone(), "/api/invites/shared", Some(cookie), None).await;
    assert_eq!(status, StatusCode::OK, "body: {json}");
    assert_eq!(json["ok"], true);
    let returned_at = json["at"].as_i64().expect("at");
    assert!(returned_at > 12345);
    let stored_at: Option<i64> =
        sqlx::query_scalar("SELECT invite_shared_at FROM users WHERE id = $1")
            .bind(&user.id)
            .fetch_one(&pool)
            .await
            .expect("invite_shared_at");
    assert_eq!(stored_at, Some(12345));

    // Seed usage rows for the four windows. Old rows must not count.
    let now = now_ms();
    for index in 0..6 {
        sqlx::query(
            "INSERT INTO reports (id, reporter_id, reason, created_at) VALUES ($1, $2, 'test', $3)",
        )
        .bind(format!("report-{index}-{}-{}", user.id, unique_suffix()))
        .bind(&user.id)
        .bind(now - 1_000)
        .execute(&pool)
        .await
        .expect("seed report");
    }
    sqlx::query(
        "INSERT INTO reports (id, reporter_id, reason, created_at) VALUES ($1, $2, 'old', $3)",
    )
    .bind(format!("report-old-{}", unique_suffix()))
    .bind(&user.id)
    .bind(now - 2 * 60 * 60_000)
    .execute(&pool)
    .await
    .expect("seed old report");
    for index in 0..25 {
        sqlx::query(
            "INSERT INTO media (id, owner_id, kind, mime, size, created_at)
             VALUES ($1, $2, 'image', 'image/png', 10, $3)",
        )
        .bind(format!("media-{index}-{}", unique_suffix()))
        .bind(&user.id)
        .bind(now - 1_000)
        .execute(&pool)
        .await
        .expect("seed media");
    }
    sqlx::query(
        "INSERT INTO contact_messages (id, user_id, topic, message, created_at)
         VALUES ($1, $2, 'help', 'Hello', $3)",
    )
    .bind(format!("contact-{}", unique_suffix()))
    .bind(&user.id)
    .bind(now - 1_000)
    .execute(&pool)
    .await
    .expect("seed contact message");

    let (status, _, json) = request(state.clone(), "GET", "/api/limits", None, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json["error"], "You are signed out.");

    let (status, _, json) = request(state.clone(), "GET", "/api/limits", Some(cookie), None).await;
    assert_eq!(status, StatusCode::OK, "body: {json}");
    assert_eq!(
        json,
        json!({
            "windows": [
                {"id": "messages", "label": "Messages sent", "used": 0, "limit": 72, "period": "minute"},
                {"id": "reports", "label": "Reports sent", "used": 5, "limit": 5, "period": "hour"},
                {"id": "media", "label": "Pictures and files uploaded", "used": 20, "limit": 20, "period": "hour"},
                {"id": "contact", "label": "Messages to the operator", "used": 1, "limit": 3, "period": "day"}
            ]
        })
    );

    cleanup(&pool, &[user.id]).await;
}

#[tokio::test]
async fn recovery_codes_work_as_second_factor_and_are_consumed() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let _env = EnvGuard::new(&[("COVE_EMAIL_DEBUG", Some("1"))]);
    let state = AppState::new("test", Some(pool.clone()), None);
    let suffix = unique_suffix();
    let old_email = format!("recovery-old-{suffix}@example.test");
    let user = seed_user(
        &pool,
        "raf",
        Some((&old_email, true)),
        Some((TWO_FACTOR_SECRET, true)),
    )
    .await;
    let recovery = ["AAAAA-BBBBB", "CCCCC-DDDDD", "EEEEE-FFFFF", "GGGGG-HHHHH"];
    let hashes: Vec<String> = recovery.iter().map(|code| recovery_hash(code)).collect();
    sqlx::query("UPDATE users SET recovery_codes = $1 WHERE id = $2")
        .bind(serde_json::to_string(&hashes).expect("recovery json"))
        .bind(&user.id)
        .execute(&pool)
        .await
        .expect("seed authenticator recovery codes");
    let cookie = user.token.as_str();

    let new_email = format!("recovery-new-{suffix}@example.test");
    let (status, json) = post(
        state.clone(),
        "/api/me/email",
        Some(cookie),
        Some(json!({
            "password": PASSWORD,
            "email": new_email,
            "code": recovery[0],
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body: {json}");
    let stored: Option<String> =
        sqlx::query_scalar("SELECT recovery_codes FROM users WHERE id = $1")
            .bind(&user.id)
            .fetch_one(&pool)
            .await
            .expect("recovery codes after email change");
    let left: Vec<String> = serde_json::from_str(stored.as_deref().expect("recovery json"))
        .expect("remaining codes parse");
    assert_eq!(left, hashes[1..]);

    let new_password = "RustStage3!Recovery";
    let (status, json) = post(
        state.clone(),
        "/api/me/password",
        Some(cookie),
        Some(json!({
            "currentPassword": PASSWORD,
            "newPassword": new_password,
            "code": recovery[1],
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body: {json}");
    let stored: Option<String> =
        sqlx::query_scalar("SELECT recovery_codes FROM users WHERE id = $1")
            .bind(&user.id)
            .fetch_one(&pool)
            .await
            .expect("recovery codes after password change");
    let left: Vec<String> = serde_json::from_str(stored.as_deref().expect("recovery json"))
        .expect("remaining codes parse");
    assert_eq!(left, hashes[2..]);

    let (status, json) = post(
        state.clone(),
        "/api/me/recovery-codes",
        Some(cookie),
        Some(json!({
            "password": new_password,
            "code": recovery[2],
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body: {json}");
    assert_eq!(json["codes"].as_array().map(Vec::len), Some(8));
    let stored: Option<String> =
        sqlx::query_scalar("SELECT recovery_codes FROM users WHERE id = $1")
            .bind(&user.id)
            .fetch_one(&pool)
            .await
            .expect("recovery codes after replacement");
    let left: Vec<String> = serde_json::from_str(stored.as_deref().expect("recovery json"))
        .expect("remaining codes parse");
    assert_eq!(left, hashes[3..]);
    let account_codes: i64 =
        sqlx::query_scalar("SELECT count(*) FROM account_recovery_codes WHERE user_id = $1")
            .bind(&user.id)
            .fetch_one(&pool)
            .await
            .expect("account recovery code count");
    assert_eq!(account_codes, 8);

    let (status, json) = post(
        state.clone(),
        "/api/2fa/disable",
        Some(cookie),
        Some(json!({
            "password": new_password,
            "code": recovery[3],
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body: {json}");
    assert_eq!(json, json!({"ok": true, "twoFactorEnabled": false}));
    let (secret, enabled, codes): (Option<String>, bool, Option<String>) =
        sqlx::query_as("SELECT totp_secret, totp_enabled, recovery_codes FROM users WHERE id = $1")
            .bind(&user.id)
            .fetch_one(&pool)
            .await
            .expect("2FA disabled row");
    assert_eq!(secret, None);
    assert!(!enabled);
    assert_eq!(codes, None);

    cleanup(&pool, &[user.id]).await;
}

#[tokio::test]
async fn email_change_verify_rejects_expired_and_capped_codes() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let _env = EnvGuard::new(&[("COVE_EMAIL_DEBUG", Some("1"))]);
    let state = AppState::new("test", Some(pool.clone()), None);
    let suffix = unique_suffix();
    let old_email = format!("expiry-old-{suffix}@example.test");
    let user = seed_user(&pool, "exv", Some((&old_email, true)), None).await;
    let cookie = user.token.as_str();
    let new_email = format!("expiry-new-{suffix}@example.test");
    let (status, json) = post(
        state.clone(),
        "/api/me/email",
        Some(cookie),
        Some(json!({"password": PASSWORD, "email": new_email})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body: {json}");
    let code = json["debugCode"].as_str().expect("debug code").to_string();

    sqlx::query("UPDATE email_codes SET expires_at = $1 WHERE user_id = $2")
        .bind(now_ms() - 1_000)
        .bind(&user.id)
        .execute(&pool)
        .await
        .expect("expire code");
    let (status, json) = post(
        state.clone(),
        "/api/me/email/verify",
        Some(cookie),
        Some(json!({"code": code})),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "That code expired. Send a new one.");
    let pending: Option<String> =
        sqlx::query_scalar("SELECT pending_email FROM users WHERE id = $1")
            .bind(&user.id)
            .fetch_one(&pool)
            .await
            .expect("pending after expiry");
    assert_eq!(pending.as_deref(), Some(new_email.as_str()));

    sqlx::query("UPDATE email_codes SET expires_at = $1, attempts = 6 WHERE user_id = $2")
        .bind(now_ms() + 60_000)
        .bind(&user.id)
        .execute(&pool)
        .await
        .expect("cap attempts");
    let (status, json) = post(
        state.clone(),
        "/api/me/email/verify",
        Some(cookie),
        Some(json!({"code": code})),
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(json["error"], "Too many wrong codes. Send a new one.");
    let pending: Option<String> =
        sqlx::query_scalar("SELECT pending_email FROM users WHERE id = $1")
            .bind(&user.id)
            .fetch_one(&pool)
            .await
            .expect("pending after attempt cap");
    assert_eq!(pending.as_deref(), Some(new_email.as_str()));

    cleanup(&pool, &[user.id]).await;
}

#[tokio::test]
async fn account_security_routes_enforce_rate_limits() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let state = AppState::new("test", Some(pool.clone()), None);
    let suffix = unique_suffix();
    let email = format!("limit-{suffix}@example.test");
    let user = seed_user(&pool, "rlm", Some((&email, true)), None).await;
    let cookie = user.token.as_str();

    for _ in 0..5 {
        let (status, json) = post(
            state.clone(),
            "/api/me/recovery-codes",
            Some(cookie),
            Some(json!({"password": "wrong", "code": "000000"})),
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert_eq!(json["error"], "Wrong password.");
    }
    let (status, json) = post(
        state.clone(),
        "/api/me/recovery-codes",
        Some(cookie),
        Some(json!({"password": "wrong", "code": "000000"})),
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(json["error"], "Too many tries. Wait a few minutes.");

    for _ in 0..5 {
        let (status, json) = post(
            state.clone(),
            "/api/me/email",
            Some(cookie),
            Some(json!({"password": PASSWORD, "email": "not-an-email"})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(json["error"], "Enter a real email address.");
    }
    let (status, json) = post(
        state.clone(),
        "/api/me/email",
        Some(cookie),
        Some(json!({"password": PASSWORD, "email": "not-an-email"})),
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(json["error"], "Too many email changes. Wait a few minutes.");

    for _ in 0..15 {
        let (status, json) = post(
            state.clone(),
            "/api/2fa/enable",
            Some(cookie),
            Some(json!({"code": "000000"})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(json["error"], "Start the setup again.");
    }
    let (status, json) = post(
        state.clone(),
        "/api/2fa/enable",
        Some(cookie),
        Some(json!({"code": "000000"})),
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(json["error"], "Too many attempts. Wait a while.");

    cleanup(&pool, &[user.id]).await;
}
