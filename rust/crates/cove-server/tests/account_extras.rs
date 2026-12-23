use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{header, Request, StatusCode};
use cove_server::{app, AppState};
use http_body_util::BodyExt;
use serde_json::{json, Value};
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
        eprintln!("DATABASE_URL is not set; skipping account extras test");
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
    let id = format!("rust-extra-{suffix}");
    let token = format!("extra-token-{suffix}");
    let at = now_ms();
    sqlx::query(
        "INSERT INTO users
           (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
         VALUES ($1, $2, 'Extra User', 'x', '#112233', '1234', 'online', $3)",
    )
    .bind(&id)
    .bind(format!("ext{}", &suffix[..12]))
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
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .extension(ConnectInfo(SocketAddr::from(([203, 0, 113, 94], 40_001))));
    if let Some(token) = token {
        builder = builder.header(header::COOKIE, format!("cove_session={token}"));
    }
    let bytes = match body {
        Some(value) => {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
            serde_json::to_vec(&value).expect("JSON body")
        }
        None => Vec::new(),
    };
    let response = app(state.clone())
        .oneshot(builder.body(Body::from(bytes)).expect("request builds"))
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

async fn cleanup(pool: &PgPool, users: &[&User]) {
    for user in users {
        let _ = sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(&user.id)
            .execute(pool)
            .await;
    }
}

#[tokio::test]
async fn push_subscriptions_follow_node_rules() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let user = seed_user(&pool).await;
    let other = seed_user(&pool).await;
    let disabled = AppState::new("test", Some(pool.clone()), None);
    let enabled = AppState::new(
        "test",
        Some(pool.clone()),
        Some("test-public-key".to_string()),
    )
    .with_push_private_key(Some("test-private-key"));
    let endpoint = format!("https://fcm.googleapis.com/fcm/send/{}", Uuid::new_v4());

    let (status, json) = send(&disabled, "GET", "/api/push/key", None, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, json!({ "enabled": false, "publicKey": null }));
    let public_only = AppState::new(
        "test",
        Some(pool.clone()),
        Some("test-public-key".to_string()),
    );
    let (status, json) = send(&public_only, "GET", "/api/push/key", None, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, json!({ "enabled": false, "publicKey": null }));
    let (status, json) = send(&disabled, "GET", "/api/rtc-config", None, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json["error"], "You are signed out.");
    let (status, json) = send(&disabled, "GET", "/api/rtc-config", Some(&user.token), None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(json["iceServers"].is_array());
    assert!(json["provider"].is_string());
    let (status, json) = send(
        &disabled,
        "POST",
        "/api/push/subscribe",
        Some(&user.token),
        Some(json!({ "endpoint": endpoint, "keys": { "p256dh": "p", "auth": "a" } })),
    )
    .await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(json["error"], "Notices are off on this server.");

    let (status, json) = send(&enabled, "GET", "/api/push/key", None, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        json,
        json!({ "enabled": true, "publicKey": "test-public-key" })
    );
    let (status, json) = send(
        &enabled,
        "POST",
        "/api/push/subscribe",
        None,
        Some(json!({ "endpoint": endpoint })),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json["error"], "You are signed out.");

    for bad in [
        json!({}),
        json!({ "endpoint": "http://fcm.googleapis.com/x", "keys": { "p256dh": "p", "auth": "a" } }),
        json!({ "endpoint": "https://fcm.googleapis.com.evil.test/x", "keys": { "p256dh": "p", "auth": "a" } }),
        json!({ "endpoint": endpoint }),
    ] {
        let (status, json) = send(
            &enabled,
            "POST",
            "/api/push/subscribe",
            Some(&user.token),
            Some(bad),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(json["error"], "That subscription is not valid.");
    }

    let (status, json) = send(
        &enabled,
        "POST",
        "/api/push/subscribe",
        Some(&user.token),
        Some(json!({ "endpoint": endpoint, "keys": { "p256dh": "p", "auth": "a" } })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, json!({ "ok": true }));
    let (status, json) = send(
        &enabled,
        "POST",
        "/api/push/subscribe",
        Some(&user.token),
        Some(json!({ "endpoint": endpoint, "keys": { "p256dh": "p2", "auth": "a2" } })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, json!({ "ok": true }));
    let rows: Vec<(String, String)> =
        sqlx::query_as("SELECT p256dh, auth FROM push_subscriptions WHERE user_id = $1")
            .bind(&user.id)
            .fetch_all(&pool)
            .await
            .expect("read push rows");
    assert_eq!(rows, vec![("p2".to_string(), "a2".to_string())]);

    for _ in 0..9 {
        sqlx::query(
            "INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at)
             VALUES ($1, $2, $3, 'p', 'a', $4)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&user.id)
        .bind(format!(
            "https://fcm.googleapis.com/fcm/send/cap-{}",
            Uuid::new_v4()
        ))
        .bind(now_ms())
        .execute(&pool)
        .await
        .expect("insert device");
    }
    let (status, json) = send(
        &enabled,
        "POST",
        "/api/push/subscribe",
        Some(&user.token),
        Some(json!({
            "endpoint": format!("https://fcm.googleapis.com/fcm/send/{}", Uuid::new_v4()),
            "keys": { "p256dh": "p", "auth": "a" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Ten devices is the limit. Remove one first.");

    let (status, json) = send(
        &enabled,
        "POST",
        "/api/push/unsubscribe",
        Some(&other.token),
        Some(json!({ "endpoint": endpoint })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, json!({ "ok": true }));
    let (status, json) = send(
        &enabled,
        "POST",
        "/api/push/unsubscribe",
        Some(&user.token),
        Some(json!({ "endpoint": endpoint })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, json!({ "ok": true }));
    let count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM push_subscriptions WHERE endpoint = $1")
            .bind(&endpoint)
            .fetch_one(&pool)
            .await
            .expect("count endpoint");
    assert_eq!(count, 0);

    cleanup(&pool, &[&user, &other]).await;
}

#[tokio::test]
async fn drafts_and_scheduled_cover_permissions_and_storage() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let user = seed_user(&pool).await;
    let peer = seed_user(&pool).await;
    let outsider = seed_user(&pool).await;
    let pending_peer = seed_user(&pool).await;
    let state = AppState::new("test", Some(pool.clone()), None);
    let at = now_ms();
    let guild_id = Uuid::new_v4().to_string();
    let text_id = Uuid::new_v4().to_string();
    let hidden_id = Uuid::new_v4().to_string();
    let dm_id = Uuid::new_v4().to_string();
    let pending_dm_id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO guilds (id, name, icon_color, owner_id, created_at)
         VALUES ($1, 'Extras Guild', '#334455', $2, $3)",
    )
    .bind(&guild_id)
    .bind(&user.id)
    .bind(at)
    .execute(&pool)
    .await
    .expect("insert guild");
    for member in [&user, &peer] {
        sqlx::query(
            "INSERT INTO guild_members (guild_id, user_id, role, joined_at)
             VALUES ($1, $2, 'member', $3)",
        )
        .bind(&guild_id)
        .bind(&member.id)
        .bind(at)
        .execute(&pool)
        .await
        .expect("insert member");
    }
    for (id, name) in [(&text_id, "general"), (&hidden_id, "secret")] {
        sqlx::query(
            "INSERT INTO channels (id, guild_id, name, type, position, created_at)
             VALUES ($1, $2, $3, 'text', 0, $4)",
        )
        .bind(id)
        .bind(&guild_id)
        .bind(name)
        .bind(at)
        .execute(&pool)
        .await
        .expect("insert channel");
    }
    sqlx::query(
        "INSERT INTO channel_overrides (channel_id, role_id, allow, deny) VALUES ($1, 'member', 0, 128)",
    )
    .bind(&hidden_id)
    .execute(&pool)
    .await
    .expect("insert override");
    for (id, other, request_state) in [
        (&dm_id, &peer.id, "accepted"),
        (&pending_dm_id, &pending_peer.id, "pending"),
    ] {
        sqlx::query(
            "INSERT INTO dms (id, user_a, user_b, is_group, name, created_at, request_state, requested_by, requested_at)
             VALUES ($1, $2, $3, FALSE, NULL, $4, $5, $6, $7)",
        )
        .bind(id)
        .bind(&user.id)
        .bind(other)
        .bind(at)
        .bind(request_state)
        .bind(if request_state == "pending" {
            Some(&user.id)
        } else {
            None
        })
        .bind(if request_state == "pending" {
            Some(at)
        } else {
            None
        })
        .execute(&pool)
        .await
        .expect("insert DM");
        for member in [&user.id, other] {
            sqlx::query("INSERT INTO dm_members (dm_id, user_id, joined_at) VALUES ($1, $2, $3)")
                .bind(id)
                .bind(member)
                .bind(at)
                .execute(&pool)
                .await
                .expect("insert DM member");
        }
    }

    let (status, json) = send(&state, "GET", "/api/drafts", None, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json["error"], "You are signed out.");

    let scope = format!("channel:{text_id}");
    let (status, json) = send(
        &state,
        "PUT",
        "/api/drafts",
        Some(&user.token),
        Some(json!({ "scope": scope, "content": "  hello\nworld  " })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["ok"], true);
    assert_eq!(json["saved"], true);
    assert!(json["updatedAt"].is_i64());
    let stored: (String, String) = sqlx::query_as(
        "SELECT scope, content FROM message_drafts WHERE user_id = $1 AND scope = $2",
    )
    .bind(&user.id)
    .bind(&scope)
    .fetch_one(&pool)
    .await
    .expect("read draft");
    assert_eq!(stored, (scope.clone(), "  hello\nworld  ".to_string()));
    let (status, json) = send(&state, "GET", "/api/drafts", Some(&user.token), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["drafts"].as_array().map(Vec::len), Some(1));
    assert_eq!(json["drafts"][0]["content"], "  hello\nworld  ");
    let (status, json) = send(
        &state,
        "PUT",
        "/api/drafts",
        Some(&user.token),
        Some(json!({ "scope": scope, "content": " \n\t " })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, json!({ "ok": true, "saved": false }));
    let (status, json) = send(
        &state,
        "PUT",
        "/api/drafts",
        Some(&user.token),
        Some(json!({ "scope": format!("channel:{hidden_id}"), "content": "x" })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "Channel not found.");
    let (status, json) = send(
        &state,
        "PUT",
        "/api/drafts",
        Some(&outsider.token),
        Some(json!({ "scope": format!("dm:{dm_id}"), "content": "x" })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "Conversation not found.");
    let (status, json) = send(
        &state,
        "PUT",
        "/api/drafts",
        Some(&user.token),
        Some(json!({ "scope": "server:12345678", "content": "x" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "That draft is not valid.");

    let send_at = at + 3_600_000;
    let (status, json) = send(
        &state,
        "POST",
        "/api/scheduled",
        Some(&user.token),
        Some(json!({ "scope": "channel", "targetId": text_id, "content": "  Plan  ", "sendAt": send_at })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(json["scheduled"]["content"], "Plan");
    assert_eq!(json["scheduled"]["channelName"], "general");
    assert_eq!(json["scheduled"]["sendAt"], send_at);
    let scheduled_id = json["scheduled"]["id"].as_str().expect("scheduled id");
    let (status, json) = send(&state, "GET", "/api/scheduled", Some(&user.token), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["scheduled"].as_array().map(Vec::len), Some(1));
    let (status, json) = send(
        &state,
        "DELETE",
        &format!("/api/scheduled/{scheduled_id}"),
        Some(&outsider.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "That scheduled message is gone.");
    let (status, json) = send(
        &state,
        "DELETE",
        &format!("/api/scheduled/{scheduled_id}"),
        Some(&user.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, json!({ "ok": true }));

    let (status, json) = send(
        &state,
        "POST",
        "/api/scheduled",
        Some(&user.token),
        Some(
            json!({ "scope": "dm", "targetId": pending_dm_id, "content": "x", "sendAt": send_at }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(
        json["error"],
        "Wait for them to accept your message request."
    );

    let (status, json) = send(
        &state,
        "POST",
        "/api/scheduled",
        Some(&user.token),
        Some(json!({ "scope": "channel", "targetId": text_id, "content": "Hi @everyone", "sendAt": send_at })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(json["error"], "You cannot ping everyone in this server.");

    sqlx::query("UPDATE guilds SET screening_enabled = TRUE WHERE id = $1")
        .bind(&guild_id)
        .execute(&pool)
        .await
        .expect("enable screening");
    let (status, json) = send(
        &state,
        "POST",
        "/api/scheduled",
        Some(&user.token),
        Some(json!({ "scope": "channel", "targetId": text_id, "content": "x", "sendAt": send_at })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(
        json["error"],
        "Accept the server rules before scheduling messages."
    );
    sqlx::query("UPDATE guilds SET screening_enabled = FALSE WHERE id = $1")
        .bind(&guild_id)
        .execute(&pool)
        .await
        .expect("disable screening");

    sqlx::query(
        "INSERT INTO guild_timeouts (guild_id, user_id, until, moderator_id, created_at)
         VALUES ($1, $2, $3, NULL, $4)",
    )
    .bind(&guild_id)
    .bind(&user.id)
    .bind(at + 600_000)
    .bind(at)
    .execute(&pool)
    .await
    .expect("insert timeout");
    let (status, json) = send(
        &state,
        "POST",
        "/api/scheduled",
        Some(&user.token),
        Some(json!({ "scope": "channel", "targetId": text_id, "content": "x", "sendAt": send_at })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(json["error"], "You are timed out in this server.");
    sqlx::query("DELETE FROM guild_timeouts WHERE guild_id = $1 AND user_id = $2")
        .bind(&guild_id)
        .bind(&user.id)
        .execute(&pool)
        .await
        .expect("delete timeout");

    sqlx::query("INSERT INTO blocks (blocker_id, blocked_id, created_at) VALUES ($1, $2, $3)")
        .bind(&peer.id)
        .bind(&user.id)
        .bind(at)
        .execute(&pool)
        .await
        .expect("insert block");
    let (status, json) = send(
        &state,
        "POST",
        "/api/scheduled",
        Some(&user.token),
        Some(json!({ "scope": "dm", "targetId": dm_id, "content": "x", "sendAt": send_at })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(json["error"], "You cannot message this person.");

    let (status, json) = send(
        &state,
        "POST",
        "/api/scheduled",
        Some(&user.token),
        Some(json!({ "scope": "dm", "targetId": dm_id, "content": "x", "sendAt": at + 100 })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        json["error"],
        "Pick a time between 1 second and 30 days from now."
    );

    cleanup(&pool, &[&user, &peer, &outsider, &pending_peer]).await;
}

#[tokio::test]
async fn draft_and_scheduled_rate_limits_match_node() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let user = seed_user(&pool).await;
    let state = AppState::new("test", Some(pool.clone()), None);
    let bad_draft = json!({ "scope": "bad", "content": "x" });
    for _ in 0..240 {
        let (status, json) = send(
            &state,
            "PUT",
            "/api/drafts",
            Some(&user.token),
            Some(bad_draft.clone()),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(json["error"], "That draft is not valid.");
    }
    let (status, json) = send(
        &state,
        "PUT",
        "/api/drafts",
        Some(&user.token),
        Some(bad_draft),
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(json["error"], "Slow down a moment.");

    for _ in 0..30 {
        let (status, json) = send(
            &state,
            "POST",
            "/api/scheduled",
            Some(&user.token),
            Some(json!({})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(json["error"], "Pick a conversation.");
    }
    let (status, json) = send(
        &state,
        "POST",
        "/api/scheduled",
        Some(&user.token),
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(json["error"], "Slow down a moment.");

    cleanup(&pool, &[&user]).await;
}
