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
use std::time::{SystemTime, UNIX_EPOCH};
use tower::ServiceExt;

const PASSWORD: &str = "RustPass!42";
const TWO_FACTOR_SECRET: &str = "JBSWY3DPEHPK3PXP";
const TEST_PEER: [u8; 4] = [203, 0, 113, 90];

fn unique_suffix() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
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

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_millis() as i64
}

async fn setup_db() -> Option<PgPool> {
    let Ok(url) = std::env::var("DATABASE_URL") else {
        eprintln!("DATABASE_URL is not set; skipping auth database test");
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

fn password_hash(plain: &str) -> String {
    let prepared =
        base64::engine::general_purpose::STANDARD.encode(Sha256::digest(plain.as_bytes()));
    format!(
        "sha256${}",
        bcrypt::hash(prepared, 4).expect("hash the test password")
    )
}

async fn seed_login_user(
    pool: &PgPool,
    suffix: &str,
    username: &str,
    email: &str,
    password_hash: &str,
    now: i64,
) -> String {
    let id = format!("rust-login-{suffix}");
    sqlx::query(
        "INSERT INTO users
           (id, username, display_name, password_hash, avatar_color, tag, status, created_at,
            accent, bio, custom_status_text, custom_status_emoji, avatar_media_id,
            banner_media_id, background_media_id, email, email_verified, plan, is_bot)
         VALUES
           ($1, $2, 'Rust Login', $3, '#112233', '9876', 'idle', $4,
            '#ff00aa', 'Compare Node and Rust', 'Heads down', '🎧', 'avatar-1',
            NULL, 'bg-2', $5, TRUE, 'pro', FALSE)",
    )
    .bind(&id)
    .bind(username)
    .bind(password_hash)
    .bind(now)
    .bind(email)
    .execute(pool)
    .await
    .expect("insert login user");
    id
}

async fn post_json(
    state: AppState,
    uri: &str,
    body: Option<Value>,
    headers: &[(&str, &str)],
) -> (StatusCode, HeaderMap, Value) {
    post_json_from(state, uri, body, headers, TEST_PEER).await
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

fn base32_decode(text: &str) -> Vec<u8> {
    const ALPHABET: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let mut bits = 0u32;
    let mut value = 0u32;
    let mut bytes = Vec::new();
    for byte in text.bytes() {
        let Some(index) = ALPHABET
            .iter()
            .position(|entry| *entry == byte.to_ascii_uppercase())
        else {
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

fn totp_now(secret: &str) -> String {
    let step = (SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_millis() as u64)
        / 1000
        / 30;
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

#[tokio::test]
async fn login_creates_a_session_and_logout_removes_it() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let suffix = unique_suffix();
    let username = format!("rust_login_{suffix}");
    let email = format!("{username}@example.test");
    let hash = password_hash(PASSWORD);
    let id = seed_login_user(&pool, &suffix, &username, &email, &hash, now_ms()).await;
    let state = AppState::new("test", Some(pool.clone()), None);

    let (status, headers, json) = post_json(
        state.clone(),
        "/api/auth/login",
        Some(json!({
            "username": format!("  {}  ", username.to_uppercase()),
            "password": PASSWORD
        })),
        &[(
            "user-agent",
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) CoveDesktop/1.0.20",
        )],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        json,
        json!({
            "user": {
                "id": id,
                "username": username,
                "displayName": "Rust Login",
                "avatarColor": "#112233",
                "status": "idle",
                "tag": "9876",
                "accent": "#ff00aa",
                "bio": "Compare Node and Rust",
                "customStatus": { "text": "Heads down", "emoji": "🎧" },
                "avatarUrl": "/api/media/avatar-1",
                "bannerUrl": null,
                "backgroundUrl": "/api/media/bg-2",
                "isBot": false,
                "plan": "pro"
            }
        })
    );
    let cookie = set_cookie(&headers).expect("login sets the session cookie");
    let attrs: Vec<&str> = cookie.split(';').skip(1).map(str::trim).collect();
    assert_eq!(
        attrs,
        vec!["Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=2592000"]
    );
    let token = cookie_token(&cookie);
    assert!(token.len() > 20, "the session token is long");

    let (device, created_at): (String, i64) =
        sqlx::query_as("SELECT device, created_at FROM sessions WHERE token = $1")
            .bind(&token)
            .fetch_one(&pool)
            .await
            .expect("session row exists");
    assert_eq!(device, "Cove app on Windows");
    assert!(created_at > 0);
    let (event_device,): (String,) = sqlx::query_as(
        "SELECT device FROM login_events WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1",
    )
    .bind(&id)
    .fetch_one(&pool)
    .await
    .expect("login event exists");
    assert_eq!(event_device, "Cove app on Windows");

    let (status, me) = {
        let response = app(state.clone())
            .oneshot(
                Request::builder()
                    .uri("/api/me")
                    .header(header::COOKIE, &cookie)
                    .body(Body::empty())
                    .expect("me request builds"),
            )
            .await
            .expect("router answers");
        let status = response.status();
        let bytes = response
            .into_body()
            .collect()
            .await
            .expect("me reads")
            .to_bytes();
        (
            status,
            serde_json::from_slice::<Value>(&bytes).expect("me JSON"),
        )
    };
    assert_eq!(status, StatusCode::OK);
    assert_eq!(me["user"]["id"], json!(id));
    assert_eq!(me["user"]["username"], json!(username));

    let (status, headers, json) = post_json(
        state.clone(),
        "/api/auth/logout",
        None,
        &[("cookie", &cookie)],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, json!({ "ok": true }));
    assert_eq!(
        set_cookie(&headers).as_deref(),
        Some("cove_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0")
    );
    let sessions: i64 = sqlx::query_scalar("SELECT count(*) FROM sessions WHERE token = $1")
        .bind(&token)
        .fetch_one(&pool)
        .await
        .expect("session count");
    assert_eq!(sessions, 0);

    let (status, _, json) = post_json(
        state.clone(),
        "/api/auth/logout",
        None,
        &[("cookie", &cookie)],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, json!({ "ok": true }));

    let (status, _, json) = post_json(state.clone(), "/api/auth/logout", None, &[]).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, json!({ "ok": true }));

    let response = app(state)
        .oneshot(
            Request::builder()
                .uri("/api/me")
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .expect("signed out me request builds"),
        )
        .await
        .expect("router answers");
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    let bytes = response
        .into_body()
        .collect()
        .await
        .expect("body reads")
        .to_bytes();
    let json: Value = serde_json::from_slice(&bytes).expect("error JSON");
    assert_eq!(json, json!({ "error": "You are signed out." }));

    sqlx::query("DELETE FROM users WHERE id = $1")
        .bind(&id)
        .execute(&pool)
        .await
        .expect("remove test user");
}

#[tokio::test]
async fn login_errors_and_special_branches_match_node() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let suffix = unique_suffix();
    let now = now_ms();
    let hash = password_hash(PASSWORD);
    let verified_username = format!("rust_verified_{suffix}");
    let suspended_username = format!("rust_suspended_{suffix}");
    let unverified_username = format!("rust_unverified_{suffix}");
    let two_factor_username = format!("rust_twofactor_{suffix}");
    let mut ids = Vec::new();
    for (name, username) in [
        ("verified", &verified_username),
        ("suspended", &suspended_username),
        ("unverified", &unverified_username),
        ("twofactor", &two_factor_username),
    ] {
        ids.push(
            seed_login_user(
                &pool,
                &format!("{suffix}_{name}"),
                username,
                &format!("{username}@example.test"),
                &hash,
                now,
            )
            .await,
        );
    }
    let state = AppState::new("test", Some(pool.clone()), None);

    let (status, headers, json) = post_json(
        state.clone(),
        "/api/auth/login",
        Some(json!({ "username": format!("nobody_{suffix}"), "password": PASSWORD })),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(
        json,
        json!({ "error": "Wrong username, email, or password." })
    );
    assert!(set_cookie(&headers).is_none());

    let (status, headers, json) = post_json(
        state.clone(),
        "/api/auth/login",
        Some(json!({ "username": verified_username, "password": "wrong-password" })),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(
        json,
        json!({ "error": "Wrong username, email, or password." })
    );
    assert!(set_cookie(&headers).is_none());

    let (status, headers, json) = post_json(
        state.clone(),
        "/api/auth/login",
        Some(json!({
            "username": format!("{}@example.test", verified_username),
            "password": PASSWORD
        })),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["user"]["username"], json!(verified_username));
    assert!(set_cookie(&headers).is_some());

    sqlx::query("UPDATE users SET email_verified = FALSE WHERE id = $1")
        .bind(&ids[2])
        .execute(&pool)
        .await
        .expect("mark test email unverified");
    let (status, headers, json) = post_json(
        state.clone(),
        "/api/auth/login",
        Some(json!({ "username": unverified_username, "password": PASSWORD })),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        json,
        json!({
            "verifyEmail": true,
            "username": unverified_username,
            "email": format!("{unverified_username}@example.test")
        })
    );
    assert!(set_cookie(&headers).is_none());
    let challenges: i64 =
        sqlx::query_scalar("SELECT count(*) FROM login_challenges WHERE user_id = $1")
            .bind(&ids[2])
            .fetch_one(&pool)
            .await
            .expect("challenge count for unverified user");
    assert_eq!(challenges, 0);

    sqlx::query(
        "UPDATE users
            SET suspended_at = $2, suspended_until = NULL, suspension_reason = 'spam'
          WHERE id = $1",
    )
    .bind(&ids[1])
    .bind(now - 1_000)
    .execute(&pool)
    .await
    .expect("suspend test user");
    let (status, headers, json) = post_json(
        state.clone(),
        "/api/auth/login",
        Some(json!({ "username": suspended_username, "password": PASSWORD })),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(
        json,
        json!({
            "error": "This account is suspended. Reason: spam Contact the operator if you think this is a mistake."
        })
    );
    assert!(set_cookie(&headers).is_none());

    sqlx::query("UPDATE users SET totp_enabled = TRUE, totp_secret = $2 WHERE id = $1")
        .bind(&ids[3])
        .bind(TWO_FACTOR_SECRET)
        .execute(&pool)
        .await
        .expect("enable 2FA on test user");
    let (status, headers, json) = post_json(
        state.clone(),
        "/api/auth/login",
        Some(json!({ "username": two_factor_username, "password": PASSWORD })),
        &[(
            "user-agent",
            "Mozilla/5.0 (Windows NT 10.0) CoveDesktop/1.0.20",
        )],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["twoFactor"], true);
    let challenge = json["challenge"].as_str().expect("challenge string");
    assert!(challenge.len() > 20);
    assert!(set_cookie(&headers).is_none());
    let (challenge_user, expires_at): (String, i64) =
        sqlx::query_as("SELECT user_id, expires_at FROM login_challenges WHERE token = $1")
            .bind(challenge)
            .fetch_one(&pool)
            .await
            .expect("challenge row exists");
    assert_eq!(challenge_user, ids[3]);
    assert!(expires_at > now + 4 * 60_000);
    assert!(expires_at <= now + 6 * 60_000);

    let (status, headers, json) = post_json(
        state.clone(),
        "/api/auth/2fa",
        Some(json!({ "challenge": challenge, "code": "000000" })),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json, json!({ "error": "Wrong code." }));
    assert!(set_cookie(&headers).is_none());
    let remaining: i64 =
        sqlx::query_scalar("SELECT count(*) FROM login_challenges WHERE token = $1")
            .bind(challenge)
            .fetch_one(&pool)
            .await
            .expect("challenge count");
    assert_eq!(remaining, 1, "a wrong code keeps the challenge");

    let code = totp_now(TWO_FACTOR_SECRET);
    let (status, headers, json) = post_json(
        state.clone(),
        "/api/auth/2fa",
        Some(json!({ "challenge": challenge, "code": code })),
        &[(
            "user-agent",
            "Mozilla/5.0 (Windows NT 10.0) CoveDesktop/1.0.20",
        )],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["user"]["id"], json!(ids[3]));
    assert_eq!(json["user"]["username"], json!(two_factor_username));
    let cookie = set_cookie(&headers).expect("2FA login sets a cookie");
    assert!(cookie.starts_with("cove_session="));
    let token = cookie_token(&cookie);
    let sessions: i64 = sqlx::query_scalar("SELECT count(*) FROM sessions WHERE token = $1")
        .bind(&token)
        .fetch_one(&pool)
        .await
        .expect("2FA session count");
    assert_eq!(sessions, 1);
    let challenges: i64 =
        sqlx::query_scalar("SELECT count(*) FROM login_challenges WHERE user_id = $1")
            .bind(&ids[3])
            .fetch_one(&pool)
            .await
            .expect("2FA challenge cleanup count");
    assert_eq!(challenges, 0);

    let expired_challenge = format!("expired-{suffix}");
    sqlx::query("INSERT INTO login_challenges (token, user_id, expires_at) VALUES ($1, $2, $3)")
        .bind(&expired_challenge)
        .bind(&ids[3])
        .bind(now - 1_000)
        .execute(&pool)
        .await
        .expect("insert expired challenge");
    let (status, headers, json) = post_json(
        state.clone(),
        "/api/auth/2fa",
        Some(json!({ "challenge": expired_challenge, "code": totp_now(TWO_FACTOR_SECRET) })),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json, json!({ "error": "That sign-in expired. Try again." }));
    assert!(set_cookie(&headers).is_none());

    let (status, _, json) = post_json(
        state.clone(),
        "/api/auth/login",
        Some(json!({ "username": two_factor_username, "password": PASSWORD })),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let suspended_challenge = json["challenge"].as_str().expect("second challenge string");
    sqlx::query(
        "UPDATE users
            SET suspended_at = $2, suspended_until = NULL, suspension_reason = 'spam'
          WHERE id = $1",
    )
    .bind(&ids[3])
    .bind(now - 1_000)
    .execute(&pool)
    .await
    .expect("suspend 2FA test user");
    let (status, headers, json) = post_json(
        state.clone(),
        "/api/auth/2fa",
        Some(json!({
            "challenge": suspended_challenge,
            "code": totp_now(TWO_FACTOR_SECRET)
        })),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(
        json,
        json!({
            "error": "This account is suspended. Reason: spam Contact the operator if you think this is a mistake."
        })
    );
    assert!(set_cookie(&headers).is_none());
    let remaining: i64 =
        sqlx::query_scalar("SELECT count(*) FROM login_challenges WHERE token = $1")
            .bind(suspended_challenge)
            .fetch_one(&pool)
            .await
            .expect("suspended challenge count");
    assert_eq!(remaining, 0);

    let (status, headers, json) = post_json(
        state.clone(),
        "/api/auth/login",
        Some(json!({ "username": verified_username, "password": "wrong-password" })),
        &[("user-agent", "Mozilla/5.0 CoveDesktop/1.0.10 Windows")],
    )
    .await;
    assert_eq!(status, StatusCode::UPGRADE_REQUIRED);
    assert_eq!(
        json,
        json!({
            "error": "This Cove is 1.0.10. Update to 1.0.11 or newer to sign in: covevoice.com/download/standard"
        })
    );
    assert!(set_cookie(&headers).is_none());

    sqlx::query("DELETE FROM users WHERE id = ANY($1)")
        .bind(&ids)
        .execute(&pool)
        .await
        .expect("remove test users");
}

#[tokio::test]
async fn twofa_accepts_a_single_use_recovery_code() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let suffix = unique_suffix();
    let username = format!("rust_recovery_{suffix}");
    let hash = password_hash(PASSWORD);
    let id = seed_login_user(
        &pool,
        &suffix,
        &username,
        &format!("{username}@example.test"),
        &hash,
        now_ms(),
    )
    .await;
    let recovery_code = "ABCDE-FGHIJ";
    let stored = json!([recovery_hash(recovery_code)]).to_string();
    sqlx::query(
        "UPDATE users
            SET totp_enabled = TRUE, totp_secret = $2, recovery_codes = $3
          WHERE id = $1",
    )
    .bind(&id)
    .bind(TWO_FACTOR_SECRET)
    .bind(&stored)
    .execute(&pool)
    .await
    .expect("set recovery codes");
    let state = AppState::new("test", Some(pool.clone()), None);

    let (status, _, json) = post_json(
        state.clone(),
        "/api/auth/login",
        Some(json!({ "username": username, "password": PASSWORD })),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let challenge = json["challenge"].as_str().expect("challenge string");
    let (status, headers, json) = post_json(
        state.clone(),
        "/api/auth/2fa",
        Some(json!({ "challenge": challenge, "code": "ZZZZZ-ZZZZZ" })),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json, json!({ "error": "Wrong code." }));
    assert!(set_cookie(&headers).is_none());
    let (stored_after_bad,): (Option<String>,) =
        sqlx::query_as("SELECT recovery_codes FROM users WHERE id = $1")
            .bind(&id)
            .fetch_one(&pool)
            .await
            .expect("recovery codes row");
    assert_eq!(stored_after_bad.as_deref(), Some(stored.as_str()));

    let (status, headers, json) = post_json(
        state.clone(),
        "/api/auth/2fa",
        Some(json!({ "challenge": challenge, "code": "abcde fghij" })),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["user"]["username"], json!(username));
    assert!(set_cookie(&headers).is_some());
    let (stored_after_good,): (Option<String>,) =
        sqlx::query_as("SELECT recovery_codes FROM users WHERE id = $1")
            .bind(&id)
            .fetch_one(&pool)
            .await
            .expect("recovery codes row after use");
    assert_eq!(stored_after_good.as_deref(), Some("[]"));

    let (status, _, json) = post_json(
        state.clone(),
        "/api/auth/login",
        Some(json!({ "username": username, "password": PASSWORD })),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let second_challenge = json["challenge"].as_str().expect("second challenge");
    let (status, headers, json) = post_json(
        state,
        "/api/auth/2fa",
        Some(json!({ "challenge": second_challenge, "code": recovery_code })),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json, json!({ "error": "Wrong code." }));
    assert!(set_cookie(&headers).is_none());

    sqlx::query("DELETE FROM users WHERE id = $1")
        .bind(&id)
        .execute(&pool)
        .await
        .expect("remove recovery test user");
}

#[tokio::test]
async fn login_route_refuses_after_twenty_five_attempts_for_one_address() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let suffix = unique_suffix();
    let username = format!("rust_limit_{suffix}");
    let hash = password_hash(PASSWORD);
    let id = seed_login_user(
        &pool,
        &suffix,
        &username,
        &format!("{username}@example.test"),
        &hash,
        now_ms(),
    )
    .await;
    let state = AppState::new("test", Some(pool.clone()), None);
    let peer = [198, 51, 100, 77];
    for attempt in 0..25 {
        let (status, _, json) = post_json_from(
            state.clone(),
            "/api/auth/login",
            Some(json!({ "username": username, "password": "wrong-password" })),
            &[],
            peer,
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "attempt {attempt}");
        assert_eq!(
            json,
            json!({ "error": "Wrong username, email, or password." })
        );
    }
    let (status, headers, json) = post_json_from(
        state.clone(),
        "/api/auth/login",
        Some(json!({ "username": username, "password": PASSWORD })),
        &[],
        peer,
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(
        json,
        json!({ "error": "Too many attempts. Wait a few minutes." })
    );
    assert!(set_cookie(&headers).is_none());

    let (status, headers, json) = post_json_from(
        state,
        "/api/auth/login",
        Some(json!({ "username": username, "password": PASSWORD })),
        &[],
        [198, 51, 100, 78],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["user"]["username"], json!(username));
    assert!(set_cookie(&headers).is_some());

    sqlx::query("DELETE FROM users WHERE id = $1")
        .bind(&id)
        .execute(&pool)
        .await
        .expect("remove rate limit test user");
}

#[tokio::test]
async fn login_and_logout_need_a_database_only_when_a_session_is_involved() {
    let state = AppState::new("test", None, None);
    let (status, _, json) = post_json(
        state.clone(),
        "/api/auth/login",
        Some(json!({ "username": "ada", "password": PASSWORD })),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(json, json!({ "error": "Database is not available." }));

    let (status, headers, json) = post_json(state.clone(), "/api/auth/logout", None, &[]).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, json!({ "ok": true }));
    assert_eq!(
        set_cookie(&headers).as_deref(),
        Some("cove_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0")
    );

    let (status, _, json) = post_json(
        state,
        "/api/auth/logout",
        None,
        &[("cookie", "cove_session=valid-token")],
    )
    .await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(json, json!({ "error": "Database is not available." }));
}
