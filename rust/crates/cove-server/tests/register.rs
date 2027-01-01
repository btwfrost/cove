use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{header, HeaderMap, Request, StatusCode};
use bcrypt::verify as bcrypt_verify;
use cove_server::{app, AppState};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::postgres::{PgPool, PgPoolOptions};
use sqlx::Row;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};
use tower::ServiceExt;

const PASSWORD: &str = "RustStage2!Pass";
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
            "ALLOW_SIGNUP",
            "OPERATOR_USERNAME",
            "SITE_ORIGIN",
            "SUPPORT_EMAIL",
            "TURNSTILE_SECRET_KEY",
            "TRUST_PROXY",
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
        eprintln!("DATABASE_URL is not set; skipping register database test");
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

async fn post_json_from(
    state: AppState,
    uri: &str,
    body: Option<Value>,
    headers: &[(&str, &str)],
    peer: [u8; 4],
) -> (StatusCode, HeaderMap, Value) {
    let mut builder = Request::builder()
        .method("POST")
        .uri(uri)
        .extension(ConnectInfo(SocketAddr::from((peer, 40_000))));
    if body.is_some() {
        builder = builder.header(header::CONTENT_TYPE, "application/json");
    }
    let has_header = |wanted: &str| {
        headers
            .iter()
            .any(|(name, _)| name.eq_ignore_ascii_case(wanted))
    };
    if !has_header("host") {
        builder = builder.header(header::HOST, "chat.example.test");
    }
    if !has_header("origin") {
        builder = builder.header(header::ORIGIN, "http://chat.example.test");
    }
    for (name, value) in headers {
        builder = builder.header(*name, *value);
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

fn set_cookie(headers: &HeaderMap) -> Option<String> {
    headers
        .get(header::SET_COOKIE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string)
}

fn cookie_token(cookie: &str) -> String {
    cookie
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .trim_start_matches("cove_session=")
        .to_string()
}

fn legacy_hash(password: &str) -> String {
    bcrypt::hash(password, 4).expect("hash the test password")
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

async fn cleanup(pool: &PgPool, ids: &[String]) {
    for id in ids {
        let _ = sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(id)
            .execute(pool)
            .await;
    }
}

#[tokio::test]
async fn register_without_email_creates_account_guild_and_session() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let _env = EnvGuard::new(&[]);
    let state = AppState::new("test", Some(pool.clone()), None);
    let username = short_name("rreg");
    let peer = [203, 0, 113, 91];

    let response = post_json_from(
        state.clone(),
        "/api/auth/register",
        Some(json!({
            "username": username,
            "displayName": "Rust New",
            "password": PASSWORD,
        })),
        &[(
            "user-agent",
            "Mozilla/5.0 (Windows NT 10.0) CoveDesktop/1.0.20",
        )],
        peer,
    )
    .await;
    assert_eq!(response.0, StatusCode::CREATED, "body: {}", response.2);
    let user = &response.2["user"];
    assert_eq!(user["username"], json!(username));
    assert_eq!(user["displayName"], json!("Rust New"));
    assert_eq!(user["status"], json!("online"));
    assert_eq!(user["email"], Value::Null);
    assert!(user["avatarColor"].as_str().unwrap_or("").starts_with('#'));
    assert!(user["tag"].as_str().unwrap_or("").len() == 4);
    let id = user["id"].as_str().expect("user id").to_string();
    let cookie = set_cookie(&response.1).expect("session cookie");
    let token = cookie_token(&cookie);
    assert!(cookie.contains("HttpOnly"));
    assert!(token.len() > 20);

    let (stored_status, email, verified, password_hash): (String, Option<String>, bool, String) =
        sqlx::query_as(
            "SELECT status, email, email_verified, password_hash FROM users WHERE id = $1",
        )
        .bind(&id)
        .fetch_one(&pool)
        .await
        .expect("registered user exists");
    assert_eq!(stored_status, "online");
    assert_eq!(email, None);
    assert!(!verified);
    assert!(password_hash.starts_with("sha256$"));

    let sessions: i64 = sqlx::query_scalar("SELECT count(*) FROM sessions WHERE user_id = $1")
        .bind(&id)
        .fetch_one(&pool)
        .await
        .expect("session count");
    assert_eq!(sessions, 1);
    let (device,): (String,) = sqlx::query_as("SELECT device FROM sessions WHERE token = $1")
        .bind(&token)
        .fetch_one(&pool)
        .await
        .expect("session device");
    assert_eq!(device, "Cove app on Windows");
    let events: i64 = sqlx::query_scalar("SELECT count(*) FROM login_events WHERE user_id = $1")
        .bind(&id)
        .fetch_one(&pool)
        .await
        .expect("login event count");
    assert_eq!(events, 1);

    let guild = sqlx::query(
        "SELECT g.id, g.name, g.icon_color, g.welcome_channel_id, gm.role
         FROM guilds g JOIN guild_members gm ON gm.guild_id = g.id
         WHERE g.owner_id = $1 AND gm.user_id = $1",
    )
    .bind(&id)
    .fetch_one(&pool)
    .await
    .expect("default guild exists");
    assert_eq!(guild.get::<String, _>("name"), "Rust New's Cove");
    assert!(guild.get::<String, _>("icon_color").starts_with('#'));
    assert_eq!(guild.get::<String, _>("role"), "owner");
    let guild_id: String = guild.get("id");
    let welcome_id: Option<String> = guild.get("welcome_channel_id");
    let channels: Vec<(String, String, String, Option<String>, i32)> = sqlx::query_as(
        "SELECT id, name, type, topic, position FROM channels WHERE guild_id = $1 ORDER BY position",
    )
    .bind(&guild_id)
    .fetch_all(&pool)
    .await
    .expect("default channels exist");
    assert_eq!(channels.len(), 3);
    assert_eq!(
        (
            channels[0].1.as_str(),
            channels[0].2.as_str(),
            channels[0].3.as_deref(),
            channels[0].4
        ),
        (
            "welcome",
            "text",
            Some("New members appear here. Say hello."),
            0
        )
    );
    assert_eq!(welcome_id.as_deref(), Some(channels[0].0.as_str()));
    assert_eq!(
        (
            channels[1].1.as_str(),
            channels[1].2.as_str(),
            channels[1].4
        ),
        ("general", "text", 1)
    );
    assert_eq!(
        (
            channels[2].1.as_str(),
            channels[2].2.as_str(),
            channels[2].4
        ),
        ("Lounge", "voice", 2)
    );
    let invite: String = sqlx::query_scalar("SELECT code FROM invites WHERE guild_id = $1")
        .bind(&guild_id)
        .fetch_one(&pool)
        .await
        .expect("default invite exists");
    assert_eq!(invite.len(), 16);
    assert!(invite.chars().all(|ch| ch.is_ascii_hexdigit()));

    let duplicate = post_json_from(
        state.clone(),
        "/api/auth/register",
        Some(json!({
            "username": username,
            "displayName": "Other",
            "password": PASSWORD,
        })),
        &[],
        peer,
    )
    .await;
    assert_eq!(duplicate.0, StatusCode::CONFLICT);
    assert_eq!(duplicate.2, json!({ "error": "That username is taken." }));

    let reserved = post_json_from(
        state.clone(),
        "/api/auth/register",
        Some(json!({
            "username": "hunter",
            "password": PASSWORD,
        })),
        &[],
        peer,
    )
    .await;
    assert_eq!(reserved.0, StatusCode::CONFLICT);
    assert_eq!(reserved.2, json!({ "error": "That username is taken." }));

    let bad_username = post_json_from(
        state.clone(),
        "/api/auth/register",
        Some(json!({
            "username": "bad name",
            "password": PASSWORD,
        })),
        &[],
        peer,
    )
    .await;
    assert_eq!(bad_username.0, StatusCode::BAD_REQUEST);
    assert_eq!(
        bad_username.2,
        json!({ "error": "Username may use letters, numbers, dots, dashes and underscores." })
    );

    let bad_password = post_json_from(
        state.clone(),
        "/api/auth/register",
        Some(json!({
            "username": short_name("rshort"),
            "password": "short",
        })),
        &[],
        peer,
    )
    .await;
    assert_eq!(bad_password.0, StatusCode::BAD_REQUEST);
    assert_eq!(
        bad_password.2,
        json!({ "error": "Password must be at least 8 characters." })
    );

    let closed = {
        std::env::set_var("ALLOW_SIGNUP", "false");
        let response = post_json_from(
            state.clone(),
            "/api/auth/register",
            Some(json!({
                "username": short_name("rclosed"),
                "password": PASSWORD,
            })),
            &[],
            peer,
        )
        .await;
        std::env::remove_var("ALLOW_SIGNUP");
        response
    };
    assert_eq!(closed.0, StatusCode::FORBIDDEN);
    assert_eq!(
        closed.2,
        json!({ "error": "Sign-ups are closed on this Cove." })
    );

    cleanup(&pool, &[id]).await;
}

#[tokio::test]
async fn email_signup_verify_resend_and_two_factor_branch() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let _env = EnvGuard::new(&[("COVE_EMAIL_DEBUG", Some("1"))]);
    let state = AppState::new("test", Some(pool.clone()), None);
    let suffix = unique_suffix();
    let peer = [203, 0, 113, 92];
    let username = short_name("rmail");
    let email = format!("{username}@example.test");
    let mut ids = Vec::new();

    let (status, headers, body) = post_json_from(
        state.clone(),
        "/api/auth/register",
        Some(json!({
            "username": username,
            "displayName": "Mail User",
            "email": format!("  {}  ", email.to_uppercase()),
            "password": PASSWORD,
        })),
        &[],
        peer,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "body: {body}");
    assert_eq!(body["verify"], json!(true));
    assert_eq!(body["username"], json!(username));
    assert_eq!(body["email"], json!(email));
    let code = body["debugCode"].as_str().expect("debug code").to_string();
    assert_eq!(code.len(), 6);
    assert!(code.chars().all(|ch| ch.is_ascii_digit()));
    assert!(set_cookie(&headers).is_none());
    let (id,): (String,) = sqlx::query_as("SELECT id FROM users WHERE username = $1")
        .bind(&username)
        .fetch_one(&pool)
        .await
        .expect("pending user exists");
    ids.push(id.clone());
    let verified: bool = sqlx::query_scalar("SELECT email_verified FROM users WHERE id = $1")
        .bind(&id)
        .fetch_one(&pool)
        .await
        .expect("email verified flag");
    assert!(!verified);
    let guilds: i64 = sqlx::query_scalar("SELECT count(*) FROM guilds WHERE owner_id = $1")
        .bind(&id)
        .fetch_one(&pool)
        .await
        .expect("guild count");
    assert_eq!(guilds, 0);

    let bad = post_json_from(
        state.clone(),
        "/api/auth/verify-email",
        Some(json!({ "username": username.to_uppercase(), "code": "000000" })),
        &[],
        peer,
    )
    .await;
    assert_eq!(bad.0, StatusCode::BAD_REQUEST);
    assert_eq!(bad.2, json!({ "error": "That code did not work." }));
    let attempts: i32 = sqlx::query_scalar("SELECT attempts FROM email_codes WHERE user_id = $1")
        .bind(&id)
        .fetch_one(&pool)
        .await
        .expect("email code attempts");
    assert_eq!(attempts, 1);

    let bad_shape = post_json_from(
        state.clone(),
        "/api/auth/verify-email",
        Some(json!({ "username": username, "code": "12 34" })),
        &[],
        peer,
    )
    .await;
    assert_eq!(bad_shape.0, StatusCode::BAD_REQUEST);
    assert_eq!(bad_shape.2, json!({ "error": "Type the 6-digit code." }));

    let spaced_code = format!("{} {}", &code[..3], &code[3..]);
    let ok = post_json_from(
        state.clone(),
        "/api/auth/verify-email",
        Some(json!({ "username": username, "code": spaced_code })),
        &[],
        peer,
    )
    .await;
    assert_eq!(ok.0, StatusCode::OK, "body: {}", ok.2);
    assert_eq!(ok.2["user"]["username"], json!(username));
    assert_eq!(ok.2["user"]["email"], json!(email));
    assert_eq!(ok.2["user"]["emailVerified"], json!(true));
    assert_eq!(ok.2["user"]["displayName"], json!("Mail User"));
    assert_eq!(ok.2["user"]["plan"], json!("free"));
    let cookie = set_cookie(&ok.1).expect("session cookie");
    assert!(cookie_token(&cookie).len() > 20);
    let verified: bool = sqlx::query_scalar("SELECT email_verified FROM users WHERE id = $1")
        .bind(&id)
        .fetch_one(&pool)
        .await
        .expect("email verified flag");
    assert!(verified);
    let saved_codes: i64 =
        sqlx::query_scalar("SELECT count(*) FROM email_codes WHERE user_id = $1")
            .bind(&id)
            .fetch_one(&pool)
            .await
            .expect("email code count");
    assert_eq!(saved_codes, 0);
    let guild_name: String = sqlx::query_scalar("SELECT name FROM guilds WHERE owner_id = $1")
        .bind(&id)
        .fetch_one(&pool)
        .await
        .expect("default guild exists");
    assert_eq!(guild_name, "Mail User's Cove");

    let again = post_json_from(
        state.clone(),
        "/api/auth/verify-email",
        Some(json!({ "username": username, "code": code })),
        &[],
        peer,
    )
    .await;
    assert_eq!(again.0, StatusCode::BAD_REQUEST);
    assert_eq!(
        again.2,
        json!({ "error": "This email is already verified. Sign in." })
    );

    // A second pending account checks resend, old-code fallback and the 2FA branch.
    let second_username = short_name("rmail2");
    let second_email = format!("{second_username}@example.test");
    let (status, _, body) = post_json_from(
        state.clone(),
        "/api/auth/register",
        Some(json!({
            "username": second_username,
            "displayName": "Second Mail",
            "email": second_email,
            "password": PASSWORD,
        })),
        &[],
        [203, 0, 113, 93],
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let first_code = body["debugCode"].as_str().expect("first code").to_string();
    let (second_id,): (String,) = sqlx::query_as("SELECT id FROM users WHERE username = $1")
        .bind(&second_username)
        .fetch_one(&pool)
        .await
        .expect("second user exists");
    ids.push(second_id.clone());

    let resend = post_json_from(
        state.clone(),
        "/api/auth/resend-code",
        Some(json!({ "username": second_username })),
        &[],
        [203, 0, 113, 93],
    )
    .await;
    assert_eq!(resend.0, StatusCode::OK, "body: {}", resend.2);
    assert_eq!(resend.2["ok"], json!(true));
    let second_code = resend.2["debugCode"]
        .as_str()
        .expect("resend code")
        .to_string();
    assert_ne!(first_code, second_code);
    let extras: Vec<String> =
        sqlx::query_scalar("SELECT extra_hashes FROM email_codes WHERE user_id = $1")
            .bind(&second_id)
            .fetch_one(&pool)
            .await
            .expect("extra hashes");
    assert_eq!(extras.len(), 1);

    let unknown_resend = post_json_from(
        state.clone(),
        "/api/auth/resend-code",
        Some(json!({ "username": format!("nobody_{suffix}") })),
        &[],
        [203, 0, 113, 93],
    )
    .await;
    assert_eq!(unknown_resend.0, StatusCode::OK);
    assert_eq!(unknown_resend.2, json!({ "ok": true }));

    let (status, headers, body) = post_json_from(
        state.clone(),
        "/api/auth/verify-email",
        Some(json!({ "username": second_username, "code": first_code })),
        &[],
        [203, 0, 113, 93],
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body: {body}");
    assert!(set_cookie(&headers).is_some());

    let third_username = short_name("rmail3");
    let third_email = format!("{third_username}@example.test");
    let (status, _, body) = post_json_from(
        state.clone(),
        "/api/auth/register",
        Some(json!({
            "username": third_username,
            "email": third_email,
            "password": PASSWORD,
        })),
        &[],
        [203, 0, 113, 94],
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let third_code = body["debugCode"].as_str().expect("third code").to_string();
    let (third_id,): (String,) = sqlx::query_as("SELECT id FROM users WHERE username = $1")
        .bind(&third_username)
        .fetch_one(&pool)
        .await
        .expect("third user exists");
    ids.push(third_id.clone());
    sqlx::query(
        "UPDATE users SET totp_enabled = TRUE, totp_secret = 'JBSWY3DPEHPK3PXP' WHERE id = $1",
    )
    .bind(&third_id)
    .execute(&pool)
    .await
    .expect("enable 2FA");
    let response = post_json_from(
        state.clone(),
        "/api/auth/verify-email",
        Some(json!({ "username": third_username, "code": third_code })),
        &[],
        [203, 0, 113, 94],
    )
    .await;
    assert_eq!(response.0, StatusCode::OK, "body: {}", response.2);
    assert_eq!(response.2["twoFactor"], json!(true));
    assert!(response.2["challenge"].as_str().unwrap_or("").len() > 20);
    assert!(set_cookie(&response.1).is_none());
    let challenge_exists: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM login_challenges WHERE user_id = $1)")
            .bind(&third_id)
            .fetch_one(&pool)
            .await
            .expect("challenge exists");
    assert!(challenge_exists);

    // Invalid email and closed signup checks in email mode.
    let bad_email = post_json_from(
        state.clone(),
        "/api/auth/register",
        Some(json!({
            "username": short_name("rbad"),
            "email": "not-an-email",
            "password": PASSWORD,
        })),
        &[],
        [203, 0, 113, 95],
    )
    .await;
    assert_eq!(bad_email.0, StatusCode::BAD_REQUEST);
    assert_eq!(
        bad_email.2,
        json!({ "error": "Enter a real email address." })
    );

    let taken_email = post_json_from(
        state.clone(),
        "/api/auth/register",
        Some(json!({
            "username": short_name("rtaken"),
            "email": email,
            "password": PASSWORD,
        })),
        &[],
        [203, 0, 113, 95],
    )
    .await;
    assert_eq!(taken_email.0, StatusCode::CONFLICT);
    assert_eq!(
        taken_email.2,
        json!({ "error": "That email is already used." })
    );

    cleanup(&pool, &ids).await;
}

#[tokio::test]
async fn forgot_reset_and_recovery_code_change_passwords() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let _env = EnvGuard::new(&[("COVE_EMAIL_DEBUG", Some("1"))]);
    let state = AppState::new("test", Some(pool.clone()), None);
    let suffix = unique_suffix();
    let peer = [203, 0, 113, 96];
    let username = short_name("rreset");
    let email = format!("{username}@example.test");
    let id = format!("rust-reset-{suffix}");
    let now = now_ms();
    sqlx::query(
        "INSERT INTO users
           (id, username, display_name, password_hash, avatar_color, tag, status, created_at,
            email, email_verified)
         VALUES ($1, $2, 'Reset User', $3, '#112233', '1234', 'online', $4, $5, TRUE)",
    )
    .bind(&id)
    .bind(&username)
    .bind(legacy_hash(PASSWORD))
    .bind(now)
    .bind(&email)
    .execute(&pool)
    .await
    .expect("insert reset user");
    let old_session = format!("rust-reset-session-{suffix}");
    sqlx::query(
        "INSERT INTO sessions (token, user_id, created_at, device, last_seen_at)
         VALUES ($1, $2, $3, 'test', 0)",
    )
    .bind(&old_session)
    .bind(&id)
    .bind(now)
    .execute(&pool)
    .await
    .expect("insert old session");
    sqlx::query("INSERT INTO login_challenges (token, user_id, expires_at) VALUES ($1, $2, $3)")
        .bind(format!("challenge-{suffix}"))
        .bind(&id)
        .bind(now + 300_000)
        .execute(&pool)
        .await
        .expect("insert old challenge");
    sqlx::query(
        "INSERT INTO account_recovery_codes (user_id, code_hash, created_at) VALUES ($1, $2, $3)",
    )
    .bind(&id)
    .bind(recovery_hash("AAAA-BBBB-CCCC"))
    .bind(now)
    .execute(&pool)
    .await
    .expect("insert old recovery code");

    let forgot = post_json_from(
        state.clone(),
        "/api/auth/forgot-password",
        Some(json!({ "identifier": username })),
        &[],
        peer,
    )
    .await;
    assert_eq!(forgot.0, StatusCode::OK, "body: {}", forgot.2);
    assert_eq!(forgot.2["ok"], json!(true));
    assert_eq!(
        forgot.2["message"],
        json!("If that account has a verified email, a reset code is on its way.")
    );
    let reset_code = forgot.2["debugCode"]
        .as_str()
        .expect("reset debug code")
        .to_string();
    assert_eq!(reset_code.len(), 6);

    let unknown_forgot = post_json_from(
        state.clone(),
        "/api/auth/forgot-password",
        Some(json!({ "identifier": format!("nobody_{suffix}") })),
        &[],
        [203, 0, 113, 97],
    )
    .await;
    assert_eq!(unknown_forgot.0, StatusCode::OK);
    assert_eq!(unknown_forgot.2["ok"], json!(true));
    assert!(unknown_forgot.2.get("debugCode").is_none());

    let wrong_reset = post_json_from(
        state.clone(),
        "/api/auth/reset-password",
        Some(json!({
            "identifier": email,
            "code": "000000",
            "password": "NewResetPass!99",
        })),
        &[],
        peer,
    )
    .await;
    assert_eq!(wrong_reset.0, StatusCode::BAD_REQUEST);
    assert_eq!(wrong_reset.2, json!({ "error": "That code did not work." }));
    let attempts: i32 =
        sqlx::query_scalar("SELECT attempts FROM password_resets WHERE user_id = $1")
            .bind(&id)
            .fetch_one(&pool)
            .await
            .expect("reset attempts");
    assert_eq!(attempts, 1);

    let short_reset = post_json_from(
        state.clone(),
        "/api/auth/reset-password",
        Some(json!({ "identifier": email, "code": reset_code, "password": "short" })),
        &[],
        peer,
    )
    .await;
    assert_eq!(short_reset.0, StatusCode::BAD_REQUEST);
    assert_eq!(
        short_reset.2,
        json!({ "error": "Password must be at least 8 characters." })
    );

    let reset = post_json_from(
        state.clone(),
        "/api/auth/reset-password",
        Some(json!({
            "identifier": email,
            "code": reset_code,
            "password": "NewResetPass!99",
        })),
        &[],
        peer,
    )
    .await;
    assert_eq!(reset.0, StatusCode::OK, "body: {}", reset.2);
    assert_eq!(
        reset.2,
        json!({
            "ok": true,
            "message": "Your password is changed. Sign in with the new one.",
        })
    );
    let new_hash: String = sqlx::query_scalar("SELECT password_hash FROM users WHERE id = $1")
        .bind(&id)
        .fetch_one(&pool)
        .await
        .expect("new password hash");
    assert!(new_hash.starts_with("sha256$"));
    assert!(bcrypt_verify(
        base64_hash_input("NewResetPass!99"),
        new_hash.trim_start_matches("sha256$")
    )
    .unwrap_or(false));
    let sessions: i64 = sqlx::query_scalar("SELECT count(*) FROM sessions WHERE user_id = $1")
        .bind(&id)
        .fetch_one(&pool)
        .await
        .expect("sessions cleared");
    assert_eq!(sessions, 0);
    let remaining = |table: &'static str| {
        let pool = pool.clone();
        let id = id.clone();
        async move {
            sqlx::query_scalar::<_, i64>(&format!(
                "SELECT count(*) FROM {table} WHERE user_id = $1"
            ))
            .bind(id)
            .fetch_one(&pool)
            .await
            .expect("count rows")
        }
    };
    assert_eq!(remaining("login_challenges").await, 0);
    assert_eq!(remaining("password_resets").await, 0);
    assert_eq!(remaining("account_recovery_codes").await, 0);

    let login = post_json_from(
        state.clone(),
        "/api/auth/login",
        Some(json!({ "username": username, "password": "NewResetPass!99" })),
        &[],
        peer,
    )
    .await;
    assert_eq!(login.0, StatusCode::OK, "body: {}", login.2);
    let old_login = post_json_from(
        state.clone(),
        "/api/auth/login",
        Some(json!({ "username": username, "password": PASSWORD })),
        &[],
        peer,
    )
    .await;
    assert_eq!(old_login.0, StatusCode::UNAUTHORIZED);

    // Recovery code sign-in on a second account.
    let recovery_user = short_name("rrec");
    let recovery_id = format!("rust-recover-{suffix}");
    let recovery_code = "WXYZ-1234-ABCD";
    sqlx::query(
        "INSERT INTO users
           (id, username, display_name, password_hash, avatar_color, tag, status, created_at,
            email, email_verified, totp_enabled, totp_secret)
         VALUES ($1, $2, 'Recover User', $3, '#223344', '5678', 'online', $4,
                 $5, TRUE, TRUE, 'JBSWY3DPEHPK3PXP')",
    )
    .bind(&recovery_id)
    .bind(&recovery_user)
    .bind(legacy_hash(PASSWORD))
    .bind(now)
    .bind(format!("{recovery_user}@example.test"))
    .execute(&pool)
    .await
    .expect("insert recovery user");
    sqlx::query(
        "INSERT INTO account_recovery_codes (user_id, code_hash, created_at) VALUES ($1, $2, $3)",
    )
    .bind(&recovery_id)
    .bind(recovery_hash(recovery_code))
    .bind(now)
    .execute(&pool)
    .await
    .expect("insert recovery code");
    sqlx::query(
        "INSERT INTO sessions (token, user_id, created_at, device, last_seen_at)
         VALUES ($1, $2, $3, 'test', 0)",
    )
    .bind(format!("recovery-session-{suffix}"))
    .bind(&recovery_id)
    .bind(now)
    .execute(&pool)
    .await
    .expect("insert recovery session");

    let wrong_recovery = post_json_from(
        state.clone(),
        "/api/auth/recovery",
        Some(json!({
            "identifier": recovery_user,
            "code": "WRONG-CODE",
            "password": "RecoveryPass!99",
        })),
        &[],
        [203, 0, 113, 98],
    )
    .await;
    assert_eq!(wrong_recovery.0, StatusCode::BAD_REQUEST);
    assert_eq!(
        wrong_recovery.2,
        json!({ "error": "That username or recovery code did not work." })
    );
    let still_codes: i64 =
        sqlx::query_scalar("SELECT count(*) FROM account_recovery_codes WHERE user_id = $1")
            .bind(&recovery_id)
            .fetch_one(&pool)
            .await
            .expect("codes remain");
    assert_eq!(still_codes, 1);

    let recovered = post_json_from(
        state.clone(),
        "/api/auth/recovery",
        Some(json!({
            "identifier": recovery_user,
            "code": "wxyz 1234 abcd",
            "password": "RecoveryPass!99",
        })),
        &[],
        [203, 0, 113, 98],
    )
    .await;
    assert_eq!(recovered.0, StatusCode::OK, "body: {}", recovered.2);
    assert_eq!(
        recovered.2,
        json!({
            "ok": true,
            "message": "Your password is changed. Sign in with the new one.",
            "twoFactorRequired": true,
        })
    );
    let recovery_sessions: i64 =
        sqlx::query_scalar("SELECT count(*) FROM sessions WHERE user_id = $1")
            .bind(&recovery_id)
            .fetch_one(&pool)
            .await
            .expect("recovery sessions cleared");
    assert_eq!(recovery_sessions, 0);
    let recovery_codes: i64 =
        sqlx::query_scalar("SELECT count(*) FROM account_recovery_codes WHERE user_id = $1")
            .bind(&recovery_id)
            .fetch_one(&pool)
            .await
            .expect("recovery codes cleared");
    assert_eq!(recovery_codes, 0);
    let (totp_enabled, recovery_hash_new): (bool, String) =
        sqlx::query_as("SELECT totp_enabled, password_hash FROM users WHERE id = $1")
            .bind(&recovery_id)
            .fetch_one(&pool)
            .await
            .expect("recovery user after reset");
    assert!(totp_enabled, "two-factor stays on after recovery");
    assert!(recovery_hash_new.starts_with("sha256$"));

    let reuse = post_json_from(
        state.clone(),
        "/api/auth/recovery",
        Some(json!({
            "identifier": recovery_user,
            "code": recovery_code,
            "password": "AnotherPass!99",
        })),
        &[],
        [203, 0, 113, 98],
    )
    .await;
    assert_eq!(reuse.0, StatusCode::BAD_REQUEST);
    assert_eq!(
        reuse.2,
        json!({ "error": "That username or recovery code did not work." })
    );

    let unknown = post_json_from(
        state.clone(),
        "/api/auth/recovery",
        Some(json!({
            "identifier": format!("nobody_{suffix}"),
            "code": "ANY-CODE",
            "password": "AnotherPass!99",
        })),
        &[],
        [203, 0, 113, 99],
    )
    .await;
    assert_eq!(unknown.0, StatusCode::BAD_REQUEST);
    assert_eq!(
        unknown.2,
        json!({ "error": "That username or recovery code did not work." })
    );

    cleanup(&pool, &[id, recovery_id]).await;
}

#[tokio::test]
async fn verify_reset_and_forgot_edge_branches_are_refused_or_limited() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let _env = EnvGuard::new(&[("COVE_EMAIL_DEBUG", Some("1"))]);
    let state = AppState::new("test", Some(pool.clone()), None);
    let suffix = unique_suffix();
    let now = now_ms();
    let peer = [203, 0, 113, 100];
    let mut ids = Vec::new();
    let email_message = "If that account has a verified email, a reset code is on its way.";

    // Expired email code.
    let expired_user = short_name("rexp");
    let expired_id = format!("rust-edge-expired-{suffix}");
    sqlx::query(
        "INSERT INTO users
           (id, username, display_name, password_hash, avatar_color, tag, status, created_at,
            email, email_verified)
         VALUES ($1, $2, 'Expired User', 'x', '#112233', '1111', 'online', $3, $4, FALSE)",
    )
    .bind(&expired_id)
    .bind(&expired_user)
    .bind(now)
    .bind(format!("{expired_user}@example.test"))
    .execute(&pool)
    .await
    .expect("insert expired user");
    ids.push(expired_id.clone());
    sqlx::query(
        "INSERT INTO email_codes (user_id, code_hash, expires_at, attempts, sent_at)
         VALUES ($1, 'unused', $2, 0, $3)",
    )
    .bind(&expired_id)
    .bind(now - 1_000)
    .bind(now - 600_000)
    .execute(&pool)
    .await
    .expect("insert expired email code");
    let expired = post_json_from(
        state.clone(),
        "/api/auth/verify-email",
        Some(json!({ "username": expired_user, "code": "123456" })),
        &[],
        peer,
    )
    .await;
    assert_eq!(expired.0, StatusCode::BAD_REQUEST);
    assert_eq!(
        expired.2,
        json!({ "error": "That code expired. Send a new one." })
    );

    // Too many wrong email codes.
    let capped_user = short_name("rcap");
    let capped_id = format!("rust-edge-capped-{suffix}");
    sqlx::query(
        "INSERT INTO users
           (id, username, display_name, password_hash, avatar_color, tag, status, created_at,
            email, email_verified)
         VALUES ($1, $2, 'Capped User', 'x', '#112233', '2222', 'online', $3, $4, FALSE)",
    )
    .bind(&capped_id)
    .bind(&capped_user)
    .bind(now)
    .bind(format!("{capped_user}@example.test"))
    .execute(&pool)
    .await
    .expect("insert capped user");
    ids.push(capped_id.clone());
    sqlx::query(
        "INSERT INTO email_codes (user_id, code_hash, expires_at, attempts, sent_at)
         VALUES ($1, 'unused', $2, 6, $3)",
    )
    .bind(&capped_id)
    .bind(now + 600_000)
    .bind(now)
    .execute(&pool)
    .await
    .expect("insert capped email code");
    let capped = post_json_from(
        state.clone(),
        "/api/auth/verify-email",
        Some(json!({ "username": capped_user, "code": "123456" })),
        &[],
        peer,
    )
    .await;
    assert_eq!(capped.0, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(
        capped.2,
        json!({ "error": "Too many wrong codes. Send a new one." })
    );

    // A suspended pending account.
    let suspended_user = short_name("rsus");
    let suspended_id = format!("rust-edge-suspended-{suffix}");
    sqlx::query(
        "INSERT INTO users
           (id, username, display_name, password_hash, avatar_color, tag, status, created_at,
            email, email_verified, suspended_at, suspension_reason)
         VALUES ($1, $2, 'Suspended User', 'x', '#112233', '3333', 'online', $3, $4, FALSE, $5, 'spam')",
    )
    .bind(&suspended_id)
    .bind(&suspended_user)
    .bind(now)
    .bind(format!("{suspended_user}@example.test"))
    .bind(now - 1_000)
    .execute(&pool)
    .await
    .expect("insert suspended user");
    ids.push(suspended_id);
    let suspended = post_json_from(
        state.clone(),
        "/api/auth/verify-email",
        Some(json!({ "username": suspended_user, "code": "123456" })),
        &[],
        peer,
    )
    .await;
    assert_eq!(suspended.0, StatusCode::FORBIDDEN);
    assert_eq!(
        suspended.2,
        json!({ "error": "This account is suspended. Reason: spam Contact the operator if you think this is a mistake." })
    );

    // An unverified email cannot receive a reset code.
    let unverified_user = short_name("runv");
    let unverified_id = format!("rust-edge-unverified-{suffix}");
    sqlx::query(
        "INSERT INTO users
           (id, username, display_name, password_hash, avatar_color, tag, status, created_at,
            email, email_verified)
         VALUES ($1, $2, 'Unverified User', 'x', '#112233', '4444', 'online', $3, $4, FALSE)",
    )
    .bind(&unverified_id)
    .bind(&unverified_user)
    .bind(now)
    .bind(format!("{unverified_user}@example.test"))
    .execute(&pool)
    .await
    .expect("insert unverified user");
    ids.push(unverified_id.clone());
    let unverified = post_json_from(
        state.clone(),
        "/api/auth/forgot-password",
        Some(json!({ "identifier": unverified_user })),
        &[],
        peer,
    )
    .await;
    assert_eq!(unverified.0, StatusCode::OK);
    assert_eq!(unverified.2["ok"], json!(true));
    assert_eq!(unverified.2["message"], json!(email_message));
    assert!(unverified.2.get("debugCode").is_none());
    let reset_rows: i64 =
        sqlx::query_scalar("SELECT count(*) FROM password_resets WHERE user_id = $1")
            .bind(&unverified_id)
            .fetch_one(&pool)
            .await
            .expect("unverified reset rows");
    assert_eq!(reset_rows, 0);

    // Three reset codes per account in the window; the fourth is silent.
    let limited_user = short_name("rlim");
    let limited_id = format!("rust-edge-limited-{suffix}");
    sqlx::query(
        "INSERT INTO users
           (id, username, display_name, password_hash, avatar_color, tag, status, created_at,
            email, email_verified)
         VALUES ($1, $2, 'Limited User', 'x', '#112233', '5555', 'online', $3, $4, TRUE)",
    )
    .bind(&limited_id)
    .bind(&limited_user)
    .bind(now)
    .bind(format!("{limited_user}@example.test"))
    .execute(&pool)
    .await
    .expect("insert limited user");
    ids.push(limited_id.clone());
    for attempt in 0..3 {
        let response = post_json_from(
            state.clone(),
            "/api/auth/forgot-password",
            Some(json!({ "identifier": limited_user })),
            &[],
            peer,
        )
        .await;
        assert_eq!(response.0, StatusCode::OK, "forgot attempt {attempt}");
        assert_eq!(response.2["message"], json!(email_message));
        assert!(response.2["debugCode"].as_str().unwrap_or("").len() == 6);
    }
    let limited = post_json_from(
        state.clone(),
        "/api/auth/forgot-password",
        Some(json!({ "identifier": limited_user })),
        &[],
        peer,
    )
    .await;
    assert_eq!(limited.0, StatusCode::OK);
    assert_eq!(limited.2["ok"], json!(true));
    assert!(limited.2.get("debugCode").is_none());

    // Expired and attempt-capped password reset rows.
    let reset_expired_user = short_name("rrex");
    let reset_expired_id = format!("rust-edge-reset-expired-{suffix}");
    let reset_capped_user = short_name("rrcp");
    let reset_capped_id = format!("rust-edge-reset-capped-{suffix}");
    for (id, username) in [
        (&reset_expired_id, &reset_expired_user),
        (&reset_capped_id, &reset_capped_user),
    ] {
        sqlx::query(
            "INSERT INTO users
               (id, username, display_name, password_hash, avatar_color, tag, status, created_at,
                email, email_verified)
             VALUES ($1, $2, 'Reset Edge', 'x', '#112233', '6666', 'online', $3, $4, TRUE)",
        )
        .bind(id)
        .bind(username)
        .bind(now)
        .bind(format!("{username}@example.test"))
        .execute(&pool)
        .await
        .expect("insert reset edge user");
        ids.push(id.clone());
    }
    sqlx::query(
        "INSERT INTO password_resets (user_id, code_hash, expires_at, attempts, sent_at)
         VALUES ($1, 'unused', $2, 0, $3)",
    )
    .bind(&reset_expired_id)
    .bind(now - 1_000)
    .bind(now - 900_000)
    .execute(&pool)
    .await
    .expect("insert expired password reset");
    sqlx::query(
        "INSERT INTO password_resets (user_id, code_hash, expires_at, attempts, sent_at)
         VALUES ($1, 'unused', $2, 6, $3)",
    )
    .bind(&reset_capped_id)
    .bind(now + 900_000)
    .bind(now)
    .execute(&pool)
    .await
    .expect("insert capped password reset");
    let reset_expired = post_json_from(
        state.clone(),
        "/api/auth/reset-password",
        Some(json!({
            "identifier": reset_expired_user,
            "code": "123456",
            "password": "EdgeResetPass!1",
        })),
        &[],
        peer,
    )
    .await;
    assert_eq!(reset_expired.0, StatusCode::BAD_REQUEST);
    assert_eq!(
        reset_expired.2,
        json!({ "error": "That code did not work or it expired." })
    );
    let reset_capped = post_json_from(
        state.clone(),
        "/api/auth/reset-password",
        Some(json!({
            "identifier": reset_capped_user,
            "code": "123456",
            "password": "EdgeResetPass!1",
        })),
        &[],
        peer,
    )
    .await;
    assert_eq!(reset_capped.0, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(
        reset_capped.2,
        json!({ "error": "Too many wrong codes. Ask for a new one." })
    );

    cleanup(&pool, &ids).await;
}

fn base64_hash_input(password: &str) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(Sha256::digest(password.as_bytes()))
}
