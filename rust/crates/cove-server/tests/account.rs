use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use cove_server::{app, AppState};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use sqlx::postgres::{PgPool, PgPoolOptions};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
use tower::ServiceExt;

async fn get_json(
    state: AppState,
    uri: &str,
    cookie: Option<&str>,
    user_agent: Option<&str>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder().uri(uri);
    if let Some(cookie) = cookie {
        builder = builder.header(header::COOKIE, cookie);
    }
    if let Some(user_agent) = user_agent {
        builder = builder.header(header::USER_AGENT, user_agent);
    }
    let response = app(state)
        .oneshot(builder.body(Body::empty()).expect("request builds"))
        .await
        .expect("router answers");
    let status = response.status();
    let bytes = response
        .into_body()
        .collect()
        .await
        .expect("body reads")
        .to_bytes();
    let json = serde_json::from_slice(&bytes).expect("body is JSON");
    (status, json)
}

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
        eprintln!("DATABASE_URL is not set; skipping account database test");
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

async fn seed_user(
    pool: &PgPool,
    suffix: &str,
    created_at: i64,
    suspended_at: Option<i64>,
    suspended_until: Option<i64>,
) -> (String, String) {
    let id = format!("rust-user-{suffix}");
    let username = format!("rust_{suffix}");
    let token = format!("rust-token-{suffix}");
    sqlx::query(
        "INSERT INTO users
           (id, username, display_name, password_hash, avatar_color, tag, status, created_at,
            suspended_at, suspended_until)
         VALUES ($1, $2, 'Rust Test', 'x', '#123456', '4321', 'online', $3, $4, $5)",
    )
    .bind(&id)
    .bind(&username)
    .bind(created_at)
    .bind(suspended_at)
    .bind(suspended_until)
    .execute(pool)
    .await
    .expect("insert test user");
    sqlx::query(
        "INSERT INTO sessions (token, user_id, created_at, device, last_seen_at)
         VALUES ($1, $2, $3, 'test', 0)",
    )
    .bind(&token)
    .bind(&id)
    .bind(created_at)
    .execute(pool)
    .await
    .expect("insert test session");
    (id, token)
}

async fn remove_user(pool: &PgPool, id: &str) {
    sqlx::query("DELETE FROM users WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await
        .expect("remove test user");
}

#[tokio::test]
async fn config_route_has_the_node_contract() {
    let state = AppState::new("test", None, None);
    let (status, json) = get_json(
        state.clone(),
        "/api/config",
        None,
        Some("Mozilla/5.0 CoveDesktop/1.0.10 Windows"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let object = json.as_object().expect("config is an object");
    assert_eq!(object.len(), 11);
    let versions: serde_json::Value =
        serde_json::from_str(include_str!("../../../../version.json"))
            .expect("version.json parses");
    assert!(json["turnstileSiteKey"].is_string());
    assert!(json["siteOrigin"].is_null() || json["siteOrigin"].is_string());
    assert!(json["supportEmail"].is_string());
    assert!(json["operatorName"].is_string());
    assert!(json["emailSignup"].is_boolean());
    assert_eq!(json["desktopVersion"], versions["desktop"]);
    assert_eq!(json["desktopMinimum"], "1.0.11");
    assert_eq!(json["downloadUrl"], "/download/windows");
    assert_eq!(json["rustDesktopVersion"], versions["rustDesktop"]);
    assert_eq!(json["rustDownloadUrl"], "/download/rust");
    assert_eq!(json["desktopOutdated"], true);

    let (_, current) = get_json(
        state,
        "/api/config",
        None,
        Some("Mozilla/5.0 CoveDesktop/1.0.11 Windows"),
    )
    .await;
    assert_eq!(current["desktopOutdated"], false);
}

#[tokio::test]
async fn me_rejects_signed_out_and_missing_database() {
    let state = AppState::new("test", None, None);
    let (status, json) = get_json(state.clone(), "/api/me", None, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json, json!({ "error": "You are signed out." }));

    let (status, json) = get_json(state.clone(), "/api/me", Some("cove_session=%"), None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json, json!({ "error": "You are signed out." }));

    let (status, json) = get_json(state, "/api/me", Some("cove_session=valid-token"), None).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(json, json!({ "error": "Database is not available." }));
}

#[tokio::test]
async fn me_returns_the_account_shape_for_a_live_session() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let suffix = unique_suffix();
    let (id, token) = seed_user(&pool, &suffix, now_ms(), None, None).await;
    let email = format!("{suffix}@example.test");
    sqlx::query(
        "UPDATE users
            SET display_name = 'Rust Ada', avatar_color = '#112233', status = 'idle',
                tag = '9876', accent = '#ff00aa', bio = 'Hello from Rust',
                custom_status_text = 'Heads down', custom_status_emoji = '🎧',
                totp_enabled = TRUE, avatar_media_id = 'avatar-1', banner_media_id = NULL,
                background_media_id = 'bg-2', email = $2, email_verified = TRUE,
                pending_email = NULL, plan = 'pro', plan_renews_at = $3,
                stripe_customer_id = 'cus_rust', stripe_subscription_id = 'sub_rust',
                onboarding_dismissed_at = $3
          WHERE id = $1",
    )
    .bind(&id)
    .bind(&email)
    .bind(1_700_000_000_000_i64)
    .execute(&pool)
    .await
    .expect("set rich profile fields");

    let state = AppState::new("test", Some(pool.clone()), None);
    let (status, json) = get_json(
        state,
        "/api/me",
        Some(&format!("theme=dark; cove_session={token}")),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        json,
        json!({
            "user": {
                "id": id,
                "username": format!("rust_{suffix}"),
                "displayName": "Rust Ada",
                "avatarColor": "#112233",
                "status": "idle",
                "tag": "9876",
                "accent": "#ff00aa",
                "bio": "Hello from Rust",
                "customStatus": { "text": "Heads down", "emoji": "🎧" },
                "avatarUrl": "/api/media/avatar-1",
                "bannerUrl": null,
                "backgroundUrl": "/api/media/bg-2",
                "twoFactorEnabled": true,
                "email": email,
                "plan": "pro",
                "planRenewsAt": 1_700_000_000_000_i64,
                "stripeCustomerId": "cus_rust",
                "stripeSubscriptionId": "sub_rust",
                "onboardingDismissed": true,
                "emailVerified": true,
                "pendingEmail": null
            }
        })
    );

    let last_seen: i64 = sqlx::query_scalar("SELECT last_seen_at FROM sessions WHERE token = $1")
        .bind(&token)
        .fetch_one(&pool)
        .await
        .expect("session row remains");
    assert!(last_seen > 0, "active session was touched");

    remove_user(&pool, &id).await;
}

#[tokio::test]
async fn me_rejects_expired_suspended_and_unknown_sessions() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let suffix = unique_suffix();
    let now = now_ms();
    let state = AppState::new("test", Some(pool.clone()), None);

    let (status, json) = get_json(
        state.clone(),
        "/api/me",
        Some("cove_session=no-such-token"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json, json!({ "error": "You are signed out." }));

    let (expired_id, expired_token) = seed_user(
        &pool,
        &format!("{suffix}_expired"),
        now - 31 * 24 * 60 * 60 * 1000,
        None,
        None,
    )
    .await;
    let (status, _) = get_json(
        state.clone(),
        "/api/me",
        Some(&format!("cove_session={expired_token}")),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    remove_user(&pool, &expired_id).await;

    let (suspended_id, suspended_token) = seed_user(
        &pool,
        &format!("{suffix}_suspended"),
        now,
        Some(now - 1_000),
        None,
    )
    .await;
    let (status, _) = get_json(
        state.clone(),
        "/api/me",
        Some(&format!("cove_session={suspended_token}")),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    remove_user(&pool, &suspended_id).await;

    let (past_id, past_token) = seed_user(
        &pool,
        &format!("{suffix}_past"),
        now,
        Some(now - 2_000),
        Some(now - 1_000),
    )
    .await;
    let (status, _) = get_json(
        state,
        "/api/me",
        Some(&format!("cove_session={past_token}")),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    remove_user(&pool, &past_id).await;
}
