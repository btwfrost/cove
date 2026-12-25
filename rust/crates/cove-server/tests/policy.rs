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

const TWO_FACTOR_MESSAGE: &str =
    "This server asks admins to turn on two-factor sign-in first. Account, then Security.";

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_millis() as i64
}

async fn setup_db() -> Option<PgPool> {
    let Ok(url) = std::env::var("DATABASE_URL") else {
        eprintln!("DATABASE_URL is not set; skipping policy tests");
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

async fn seed_user(pool: &PgPool, totp_enabled: bool) -> User {
    let suffix = Uuid::new_v4().simple().to_string();
    let id = format!("rust-policy-{suffix}");
    let token = format!("policy-token-{suffix}");
    let at = now_ms();
    sqlx::query(
        "INSERT INTO users
           (id, username, display_name, password_hash, avatar_color, tag, status, created_at, totp_enabled)
         VALUES ($1, $2, 'Policy User', 'x', '#112233', '1234', 'online', $3, $4)",
    )
    .bind(&id)
    .bind(format!("po{}", &suffix[..12]))
    .bind(at)
    .bind(totp_enabled)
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

async fn seed_guild(pool: &PgPool, owner_id: &str) -> String {
    let id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO guilds (id, name, icon_color, owner_id, created_at)
         VALUES ($1, 'Policy Guild', '#5865f2', $2, $3)",
    )
    .bind(&id)
    .bind(owner_id)
    .bind(now_ms())
    .execute(pool)
    .await
    .expect("insert guild");
    add_member(pool, &id, owner_id, "owner").await;
    id
}

async fn add_member(pool: &PgPool, guild_id: &str, user_id: &str, role: &str) {
    sqlx::query(
        "INSERT INTO guild_members (guild_id, user_id, role, joined_at)
         VALUES ($1, $2, $3, $4)",
    )
    .bind(guild_id)
    .bind(user_id)
    .bind(role)
    .bind(now_ms())
    .execute(pool)
    .await
    .expect("insert member");
}

async fn seed_channel(pool: &PgPool, guild_id: &str) -> String {
    let id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO channels (id, guild_id, name, type, topic, position, created_at)
         VALUES ($1, $2, 'general', 'text', '', 0, $3)",
    )
    .bind(&id)
    .bind(guild_id)
    .bind(now_ms())
    .execute(pool)
    .await
    .expect("insert channel");
    id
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
        .extension(ConnectInfo(SocketAddr::from(([203, 0, 113, 95], 40_002))));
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
async fn slowmode_routes_follow_node_policy() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let owner = seed_user(&pool, false).await;
    let admin = seed_user(&pool, false).await;
    let totp_admin = seed_user(&pool, true).await;
    let member = seed_user(&pool, false).await;
    let outsider = seed_user(&pool, false).await;
    let state = AppState::new("test", Some(pool.clone()), None);
    let guild_id = seed_guild(&pool, &owner.id).await;
    add_member(&pool, &guild_id, &admin.id, "admin").await;
    add_member(&pool, &guild_id, &totp_admin.id, "admin").await;
    add_member(&pool, &guild_id, &member.id, "member").await;
    let channel_id = seed_channel(&pool, &guild_id).await;
    let slow_uri = format!("/api/channels/{channel_id}/slowmode");
    let missing_uri = format!("/api/channels/{}/slowmode", Uuid::new_v4());

    // Missing or invalid sessions get the policy module's sign-in message.
    let (status, json) = send(&state, "GET", &slow_uri, None, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json["error"], "Sign in first.");
    let (status, json) = send(
        &state,
        "PATCH",
        &slow_uri,
        None,
        Some(json!({ "seconds": 5 })),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json["error"], "Sign in first.");

    // Read: missing, outsider and hidden channels read as "No such channel.".
    let (status, json) = send(&state, "GET", &missing_uri, Some(&owner.token), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "No such channel.");
    let (status, json) = send(&state, "GET", &slow_uri, Some(&outsider.token), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "No such channel.");
    let (status, json) = send(&state, "GET", &slow_uri, Some(&member.token), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, json!({ "slowmodeSeconds": 0 }));
    sqlx::query(
        "INSERT INTO channel_overrides (channel_id, role_id, allow, deny)
         VALUES ($1, 'member', 0, 128)",
    )
    .bind(&channel_id)
    .execute(&pool)
    .await
    .expect("insert member override");
    let (status, json) = send(&state, "GET", &slow_uri, Some(&member.token), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "No such channel.");
    let (status, json) = send(&state, "GET", &slow_uri, Some(&owner.token), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, json!({ "slowmodeSeconds": 0 }));

    // Write: channel lookup, guild permission and validation order.
    let (status, json) = send(
        &state,
        "PATCH",
        &missing_uri,
        Some(&owner.token),
        Some(json!({ "seconds": 5 })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "No such channel.");
    let (status, json) = send(
        &state,
        "PATCH",
        &slow_uri,
        Some(&outsider.token),
        Some(json!({ "seconds": 5 })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "Server not found.");
    let (status, json) = send(
        &state,
        "PATCH",
        &slow_uri,
        Some(&member.token),
        Some(json!({ "seconds": 5 })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(json["error"], "Only admins can change channels.");
    for body in [
        json!({}),
        json!({ "seconds": 7 }),
        json!({ "seconds": "7" }),
        json!({ "seconds": [5, 10] }),
    ] {
        let (status, json) = send(&state, "PATCH", &slow_uri, Some(&owner.token), Some(body)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(json["error"], "Pick 0, 5, 10, 30 or 60 seconds.");
    }

    // JavaScript Number() coercion: strings, null and empty arrays are accepted.
    for (body, expected) in [
        (json!({ "seconds": "5" }), 5),
        (json!({ "seconds": null }), 0),
        (json!({ "seconds": [] }), 0),
        (json!({ "seconds": 30 }), 30),
    ] {
        let (status, json) = send(&state, "PATCH", &slow_uri, Some(&owner.token), Some(body)).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(json, json!({ "ok": true, "seconds": expected }));
        let stored: Option<i32> =
            sqlx::query_scalar("SELECT slowmode_seconds FROM channels WHERE id = $1")
                .bind(&channel_id)
                .fetch_one(&pool)
                .await
                .expect("read slow mode");
        assert_eq!(stored, Some(expected));
        let (status, json) = send(&state, "GET", &slow_uri, Some(&owner.token), None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(json, json!({ "slowmodeSeconds": expected }));
    }

    // The admin two-factor rule blocks admins without TOTP; the owner is exempt.
    sqlx::query("UPDATE guilds SET require_admin_2fa = true WHERE id = $1")
        .bind(&guild_id)
        .execute(&pool)
        .await
        .expect("enable admin 2FA rule");
    let (status, json) = send(
        &state,
        "PATCH",
        &slow_uri,
        Some(&admin.token),
        Some(json!({ "seconds": 10 })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(json["error"], TWO_FACTOR_MESSAGE);
    let (status, json) = send(
        &state,
        "PATCH",
        &slow_uri,
        Some(&totp_admin.token),
        Some(json!({ "seconds": 10 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, json!({ "ok": true, "seconds": 10 }));
    let (status, json) = send(
        &state,
        "PATCH",
        &slow_uri,
        Some(&owner.token),
        Some(json!({ "seconds": 60 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, json!({ "ok": true, "seconds": 60 }));

    cleanup(&pool, &[&owner, &admin, &totp_admin, &member, &outsider]).await;
}

#[tokio::test]
async fn retention_routes_follow_node_policy() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let owner = seed_user(&pool, false).await;
    let admin = seed_user(&pool, false).await;
    let totp_admin = seed_user(&pool, true).await;
    let member = seed_user(&pool, false).await;
    let outsider = seed_user(&pool, false).await;
    let state = AppState::new("test", Some(pool.clone()), None);
    let guild_id = seed_guild(&pool, &owner.id).await;
    add_member(&pool, &guild_id, &admin.id, "admin").await;
    add_member(&pool, &guild_id, &totp_admin.id, "admin").await;
    add_member(&pool, &guild_id, &member.id, "member").await;
    let retention_uri = format!("/api/guilds/{guild_id}/retention");
    let missing_uri = format!("/api/guilds/{}/retention", Uuid::new_v4());

    let (status, json) = send(&state, "GET", &retention_uri, None, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json["error"], "Sign in first.");
    let (status, json) = send(
        &state,
        "PATCH",
        &retention_uri,
        None,
        Some(json!({ "days": 30 })),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json["error"], "Sign in first.");

    // Any non-member, including one asking about a missing server, gets 403.
    for (uri, token) in [
        (&retention_uri, &outsider.token),
        (&missing_uri, &owner.token),
    ] {
        let (status, json) = send(&state, "GET", uri, Some(token), None).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(json["error"], "Not your server.");
    }
    let (status, json) = send(&state, "GET", &retention_uri, Some(&member.token), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, json!({ "retentionDays": 0 }));

    let (status, json) = send(
        &state,
        "PATCH",
        &missing_uri,
        Some(&owner.token),
        Some(json!({ "days": 30 })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "Server not found.");
    let (status, json) = send(
        &state,
        "PATCH",
        &retention_uri,
        Some(&outsider.token),
        Some(json!({ "days": 30 })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "Server not found.");
    let (status, json) = send(
        &state,
        "PATCH",
        &retention_uri,
        Some(&member.token),
        Some(json!({ "days": 30 })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(json["error"], "Only admins can change server settings.");
    for body in [
        json!({}),
        json!({ "days": 7 }),
        json!({ "days": "7" }),
        json!({ "days": [30, 90] }),
    ] {
        let (status, json) = send(
            &state,
            "PATCH",
            &retention_uri,
            Some(&owner.token),
            Some(body),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(json["error"], "Pick off, 30, 90 or 365 days.");
    }

    let (status, json) = send(
        &state,
        "PATCH",
        &retention_uri,
        Some(&owner.token),
        Some(json!({ "days": "30" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, json!({ "ok": true, "days": 30 }));
    let stored: Option<i32> = sqlx::query_scalar("SELECT retention_days FROM guilds WHERE id = $1")
        .bind(&guild_id)
        .fetch_one(&pool)
        .await
        .expect("read retention");
    assert_eq!(stored, Some(30));
    let (status, json) = send(&state, "GET", &retention_uri, Some(&member.token), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, json!({ "retentionDays": 30 }));

    // 0 and null both mean "off" and store NULL.
    for body in [json!({ "days": 0 }), json!({ "days": null })] {
        let (status, json) = send(
            &state,
            "PATCH",
            &retention_uri,
            Some(&owner.token),
            Some(body),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(json, json!({ "ok": true, "days": 0 }));
        let stored: Option<i32> =
            sqlx::query_scalar("SELECT retention_days FROM guilds WHERE id = $1")
                .bind(&guild_id)
                .fetch_one(&pool)
                .await
                .expect("read cleared retention");
        assert_eq!(stored, None);
    }

    // The admin two-factor rule blocks admins without TOTP; the owner is exempt.
    sqlx::query("UPDATE guilds SET require_admin_2fa = true WHERE id = $1")
        .bind(&guild_id)
        .execute(&pool)
        .await
        .expect("enable admin 2FA rule");
    let (status, json) = send(
        &state,
        "PATCH",
        &retention_uri,
        Some(&admin.token),
        Some(json!({ "days": 90 })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(json["error"], TWO_FACTOR_MESSAGE);
    let (status, json) = send(
        &state,
        "PATCH",
        &retention_uri,
        Some(&totp_admin.token),
        Some(json!({ "days": 365 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, json!({ "ok": true, "days": 365 }));
    let (status, json) = send(
        &state,
        "PATCH",
        &retention_uri,
        Some(&owner.token),
        Some(json!({ "days": 90 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, json!({ "ok": true, "days": 90 }));
    let (status, json) = send(&state, "GET", &retention_uri, Some(&owner.token), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, json!({ "retentionDays": 90 }));

    cleanup(&pool, &[&owner, &admin, &totp_admin, &member, &outsider]).await;
}
