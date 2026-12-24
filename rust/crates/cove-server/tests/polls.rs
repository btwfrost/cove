use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{header, Request, StatusCode};
use cove_server::{app, AppState};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use sqlx::postgres::{PgPool, PgPoolOptions};
use std::net::SocketAddr;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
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
        eprintln!("DATABASE_URL is not set; skipping poll tests");
        return None;
    };
    let pool = PgPoolOptions::new()
        .max_connections(3)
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
    let id = format!("rust-poll-{suffix}");
    let token = format!("poll-token-{suffix}");
    let at = now_ms();
    sqlx::query(
        "INSERT INTO users
           (id, username, display_name, password_hash, avatar_color, tag, status, created_at, is_bot)
         VALUES ($1, $2, 'Poll User', 'x', '#334455', '1234', 'online', $3, FALSE)",
    )
    .bind(&id)
    .bind(format!("pl{}", &suffix[..12]))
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
        .extension(ConnectInfo(SocketAddr::from(([203, 0, 113, 94], 40_002))));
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

async fn next_frame(
    rx: &mut tokio::sync::mpsc::UnboundedReceiver<Value>,
    label: &str,
    predicate: impl Fn(&Value) -> bool,
) -> Value {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        let frame = tokio::time::timeout(remaining, rx.recv())
            .await
            .unwrap_or_else(|_| panic!("timed out waiting for {label}"))
            .unwrap_or_else(|| panic!("socket closed before {label}"));
        if predicate(&frame) {
            return frame;
        }
    }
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
async fn poll_create_and_vote_broadcast_public_counts_and_private_vote() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let owner = seed_user(&pool).await;
    let member = seed_user(&pool).await;
    let state = AppState::new("test", Some(pool.clone()), None);
    let (status, json) = send(
        &state,
        "POST",
        "/api/guilds",
        Some(&owner.token),
        Some(json!({ "name": "Poll Server" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    let guild = json["guild"].clone();
    let guild_id = guild["id"].as_str().expect("guild id").to_string();
    let general_id = guild["channels"][1]["id"]
        .as_str()
        .expect("general channel")
        .to_string();
    sqlx::query(
        "INSERT INTO guild_members (guild_id, user_id, role, joined_at) VALUES ($1, $2, 'member', $3)",
    )
    .bind(&guild_id)
    .bind(&member.id)
    .bind(now_ms() + 1)
    .execute(&pool)
    .await
    .expect("insert member");

    let (owner_tx, mut owner_rx) = tokio::sync::mpsc::unbounded_channel();
    let (member_tx, mut member_rx) = tokio::sync::mpsc::unbounded_channel();
    state.realtime_hub().register(&owner.id, owner_tx);
    state.realtime_hub().register(&member.id, member_tx);

    let (status, created) = send(
        &state,
        "POST",
        &format!("/api/channels/{general_id}/polls"),
        Some(&owner.token),
        Some(json!({
            "question": "Best color?",
            "options": ["Blue", "Green"],
            "durationHours": 24
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    let message_id = created["message"]["id"]
        .as_str()
        .expect("poll message id")
        .to_string();
    assert_eq!(created["message"]["poll"]["question"], "Best color?");
    assert_eq!(created["message"]["poll"]["options"][0]["text"], "Blue");
    assert_eq!(created["message"]["poll"]["myVote"], Value::Null);

    let owner_created = next_frame(&mut owner_rx, "owner poll create", |frame| {
        frame.get("type").and_then(Value::as_str) == Some("message:create")
            && frame["message"]["id"] == message_id.as_str()
    })
    .await;
    assert_eq!(owner_created["author"]["id"], owner.id.as_str());
    assert_eq!(owner_created["message"]["poll"]["totalVotes"], 0);
    let member_created = next_frame(&mut member_rx, "member poll create", |frame| {
        frame.get("type").and_then(Value::as_str) == Some("message:create")
            && frame["message"]["id"] == message_id.as_str()
    })
    .await;
    assert_eq!(member_created["message"]["poll"]["question"], "Best color?");

    // Member votes for Blue. Everyone sees the updated counts without myVote;
    // the member's own socket also gets the private event with myVote.
    let (status, voted) = send(
        &state,
        "POST",
        &format!("/api/messages/{message_id}/poll/vote"),
        Some(&member.token),
        Some(json!({ "optionIndex": 0, "remove": false })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{voted}");
    assert_eq!(voted["message"]["poll"]["myVote"], 0);
    assert_eq!(voted["message"]["poll"]["totalVotes"], 1);
    assert_eq!(voted["message"]["poll"]["options"][0]["votes"], 1);

    let member_public = next_frame(&mut member_rx, "member public vote update", |frame| {
        frame.get("type").and_then(Value::as_str) == Some("message:update")
            && frame["message"]["id"] == message_id.as_str()
            && frame["message"]["poll"].get("myVote").is_none()
    })
    .await;
    assert_eq!(member_public["message"]["poll"]["totalVotes"], 1);
    assert_eq!(member_public["message"]["poll"]["options"][0]["votes"], 1);
    let member_private = next_frame(&mut member_rx, "member private vote update", |frame| {
        frame.get("type").and_then(Value::as_str) == Some("message:update")
            && frame["message"]["id"] == message_id.as_str()
            && frame["message"]["poll"]["myVote"] == 0
    })
    .await;
    assert_eq!(member_private["message"]["poll"]["totalVotes"], 1);

    // Owner sees the public update with counts but not the member's choice.
    let owner_public = next_frame(&mut owner_rx, "owner public vote update", |frame| {
        frame.get("type").and_then(Value::as_str) == Some("message:update")
            && frame["message"]["id"] == message_id.as_str()
    })
    .await;
    assert!(owner_public["message"]["poll"].get("myVote").is_none());
    assert_eq!(owner_public["message"]["poll"]["totalVotes"], 1);
    assert_eq!(owner_public["message"]["poll"]["options"][0]["votes"], 1);

    // Owner votes Green and gets their own private myVote; member sees no choice.
    let (status, owner_voted) = send(
        &state,
        "POST",
        &format!("/api/messages/{message_id}/poll/vote"),
        Some(&owner.token),
        Some(json!({ "optionIndex": 1, "remove": false })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{owner_voted}");
    assert_eq!(owner_voted["message"]["poll"]["myVote"], 1);
    let owner_private = next_frame(&mut owner_rx, "owner private vote update", |frame| {
        frame.get("type").and_then(Value::as_str) == Some("message:update")
            && frame["message"]["id"] == message_id.as_str()
            && frame["message"]["poll"]["myVote"] == 1
    })
    .await;
    assert_eq!(owner_private["message"]["poll"]["totalVotes"], 2);
    let member_public_again = next_frame(&mut member_rx, "member second public update", |frame| {
        frame.get("type").and_then(Value::as_str) == Some("message:update")
            && frame["message"]["id"] == message_id.as_str()
            && frame["message"]["poll"].get("myVote").is_none()
    })
    .await;
    assert_eq!(member_public_again["message"]["poll"]["totalVotes"], 2);

    cleanup(&pool, &[&owner, &member]).await;
}
