use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{header, Request, StatusCode};
use base64::Engine;
use cove_server::{app, AppState};
use http_body_util::BodyExt;
use serde_json::Value;
use sqlx::postgres::{PgPool, PgPoolOptions};
use std::net::SocketAddr;
use std::time::{SystemTime, UNIX_EPOCH};
use tower::ServiceExt;
use uuid::Uuid;

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_millis() as i64
}

async fn setup_db() -> Option<PgPool> {
    let Ok(url) = std::env::var("DATABASE_URL") else {
        eprintln!("DATABASE_URL is not set; skipping SFU call tests");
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

struct User {
    id: String,
    token: String,
}

async fn seed_user(pool: &PgPool) -> User {
    let suffix = Uuid::new_v4().simple().to_string();
    let id = Uuid::new_v4().to_string();
    let token = format!("sfu-call-token-{suffix}");
    let at = now_ms();
    sqlx::query(
        "INSERT INTO users
           (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
         VALUES ($1, $2, 'Sfu Call User', 'x', '#334455', '1234', 'online', $3)",
    )
    .bind(&id)
    .bind(format!("sfu{}", &suffix[..10]))
    .bind(at)
    .execute(pool)
    .await
    .expect("insert user");
    sqlx::query(
        "INSERT INTO sessions (token, user_id, created_at, device, last_seen_at)
         VALUES ($1, $2, $3, 'Test device', $4)",
    )
    .bind(&token)
    .bind(&id)
    .bind(at)
    .bind(at + 60_000)
    .execute(pool)
    .await
    .expect("insert session");
    User { id, token }
}

async fn send(
    state: &AppState,
    method: &str,
    uri: &str,
    token: Option<&str>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .extension(ConnectInfo(SocketAddr::from(([203, 0, 113, 97], 40_006))));
    if let Some(token) = token {
        builder = builder.header(header::COOKIE, format!("cove_session={token}"));
    }
    let body = if method == "POST" {
        builder = builder.header(header::CONTENT_TYPE, "application/json");
        b"{}".to_vec()
    } else {
        Vec::new()
    };
    let response = app(state.clone())
        .oneshot(builder.body(Body::from(body)).expect("request builds"))
        .await
        .expect("router answers");
    let status = response.status();
    let bytes = response
        .into_body()
        .collect()
        .await
        .expect("body reads")
        .to_bytes();
    let json = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, json)
}

async fn get_page_csp(state: &AppState, uri: &str) -> String {
    let request = Request::builder()
        .method("GET")
        .uri(uri)
        .extension(ConnectInfo(SocketAddr::from(([203, 0, 113, 97], 40_006))))
        .body(Body::empty())
        .expect("request builds");
    let response = app(state.clone())
        .oneshot(request)
        .await
        .expect("router answers");
    response
        .headers()
        .get("content-security-policy")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_string()
}

fn claims(token: &str) -> Value {
    let body = token.split('.').nth(1).expect("jwt body");
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(body)
        .expect("jwt body decodes");
    serde_json::from_slice(&bytes).expect("jwt claims")
}

#[tokio::test]
async fn dm_and_hangout_call_tokens_follow_region_flag_and_access_rules() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let names = [
        "SFU_URL",
        "SFU_URL_IAD",
        "FLY_REGION",
        "SFU_API_KEY",
        "SFU_API_SECRET",
        "SFU_DM",
        "SFU_SERVER_API",
    ];
    let saved: Vec<(&'static str, Option<String>)> = names
        .iter()
        .map(|name| (*name, std::env::var(name).ok()))
        .collect();
    std::env::set_var("SFU_URL", "https://sfu.example");
    std::env::set_var("SFU_URL_IAD", "https://sfu-iad.example");
    std::env::set_var("FLY_REGION", "iad");
    std::env::set_var("SFU_API_KEY", "test-key");
    std::env::set_var("SFU_API_SECRET", "0123456789abcdef0123456789abcdef");
    std::env::set_var("SFU_DM", "1");
    std::env::set_var("SFU_SERVER_API", "off");

    let owner = seed_user(&pool).await;
    let member = seed_user(&pool).await;
    let outsider = seed_user(&pool).await;
    let state = AppState::new("test", Some(pool.clone()), None);
    let at = now_ms();

    // A page CSP allows both the shared and regional SFU origins in HTTP and
    // WebSocket form; an API answer keeps the base CSP.
    let csp = get_page_csp(&state, "/login").await;
    for source in [
        "https://sfu.example",
        "wss://sfu.example",
        "https://sfu-iad.example",
        "wss://sfu-iad.example",
    ] {
        assert!(csp.contains(source), "page CSP missing {source}: {csp}");
    }
    let api_csp = get_page_csp(&state, "/api/status").await;
    assert!(
        !api_csp.contains("sfu.example"),
        "API CSP changed: {api_csp}"
    );

    let dm_id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO dms
           (id, user_a, user_b, is_group, name, created_at, request_state, requested_by, requested_at)
         VALUES ($1, $2, $3, FALSE, NULL, $4, 'accepted', NULL, NULL)",
    )
    .bind(&dm_id)
    .bind(&owner.id)
    .bind(&member.id)
    .bind(at)
    .execute(&pool)
    .await
    .expect("insert dm");

    let (status, token) = send(
        &state,
        "POST",
        &format!("/api/dms/{dm_id}/call/sfu-token"),
        Some(&member.token),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{token}");
    assert_eq!(token["enabled"], true);
    assert_eq!(token["url"], "https://sfu-iad.example");
    assert_eq!(token["room"], format!("dm:{dm_id}"));
    assert_eq!(token["canPublish"], true);
    let payload = claims(token["token"].as_str().expect("token string"));
    assert_eq!(payload["iss"], "test-key");
    assert_eq!(payload["sub"], member.id);
    assert_eq!(payload["video"]["room"], format!("dm:{dm_id}"));
    assert_eq!(payload["video"]["roomJoin"], true);
    assert_eq!(payload["video"]["canPublish"], true);
    let metadata: Value = serde_json::from_str(payload["metadata"].as_str().expect("metadata"))
        .expect("metadata JSON");
    assert_eq!(metadata["dmId"], dm_id);
    assert_eq!(metadata["channelId"], format!("dm:{dm_id}"));
    assert_eq!(metadata["role"], "speaker");
    assert_eq!(metadata["displayName"], "Sfu Call User");

    let (status, refused) = send(
        &state,
        "POST",
        &format!("/api/dms/{dm_id}/call/sfu-token"),
        Some(&outsider.token),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{refused}");
    assert_eq!(refused["error"], "Call not found.");

    sqlx::query("UPDATE dms SET request_state = 'pending' WHERE id = $1")
        .bind(&dm_id)
        .execute(&pool)
        .await
        .expect("pending dm");
    let (status, pending) = send(
        &state,
        "POST",
        &format!("/api/dms/{dm_id}/call/sfu-token"),
        Some(&member.token),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{pending}");
    sqlx::query("UPDATE dms SET request_state = 'accepted' WHERE id = $1")
        .bind(&dm_id)
        .execute(&pool)
        .await
        .expect("accept dm");

    let hangout_id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO hangouts (id, name, owner_id, created_at) VALUES ($1, 'SFU Hangout', $2, $3)",
    )
    .bind(&hangout_id)
    .bind(&owner.id)
    .bind(at)
    .execute(&pool)
    .await
    .expect("insert hangout");
    for user_id in [&owner.id, &member.id] {
        sqlx::query(
            "INSERT INTO hangout_members (hangout_id, user_id, joined_at) VALUES ($1, $2, $3)",
        )
        .bind(&hangout_id)
        .bind(user_id)
        .bind(at)
        .execute(&pool)
        .await
        .expect("insert hangout member");
    }
    let (status, token) = send(
        &state,
        "POST",
        &format!("/api/hangouts/{hangout_id}/call/sfu-token"),
        Some(&member.token),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{token}");
    assert_eq!(token["room"], format!("hangout:{hangout_id}"));
    assert_eq!(token["canPublish"], true);
    let payload = claims(token["token"].as_str().expect("token string"));
    let metadata: Value = serde_json::from_str(payload["metadata"].as_str().expect("metadata"))
        .expect("metadata JSON");
    assert_eq!(metadata["hangoutId"], hangout_id);
    let (status, refused) = send(
        &state,
        "POST",
        &format!("/api/hangouts/{hangout_id}/call/sfu-token"),
        Some(&outsider.token),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{refused}");

    // Turning the flag off stops new SFU call tokens.
    std::env::remove_var("SFU_DM");
    let (status, disabled) = send(
        &state,
        "POST",
        &format!("/api/dms/{dm_id}/call/sfu-token"),
        Some(&member.token),
    )
    .await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{disabled}");
    assert_eq!(
        disabled["error"],
        "SFU calls are not enabled on this server."
    );

    for (name, value) in saved {
        match value {
            Some(value) => std::env::set_var(name, value),
            None => std::env::remove_var(name),
        }
    }
    for user in [&owner, &member, &outsider] {
        let _ = sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(&user.id)
            .execute(&pool)
            .await;
    }
}
