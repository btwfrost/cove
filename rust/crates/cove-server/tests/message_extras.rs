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
        eprintln!("DATABASE_URL is not set; skipping message extras tests");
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
    let username = format!("ex{}", &suffix[..12]);
    let token = format!("extra-token-{suffix}");
    let at = now_ms();
    sqlx::query(
        "INSERT INTO users
           (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
         VALUES ($1, $2, 'Extras User', 'x', '#334455', '1234', 'online', $3)",
    )
    .bind(&id)
    .bind(&username)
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
    let _ = username;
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
        .extension(ConnectInfo(SocketAddr::from(([203, 0, 113, 95], 40_003))));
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
async fn polls_forums_activity_search_and_saved_follow_node_rules() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let owner = seed_user(&pool).await;
    let member = seed_user(&pool).await;
    let outsider = seed_user(&pool).await;
    let state = AppState::new("test", Some(pool.clone()), None);
    let (status, json) = send(
        &state,
        "POST",
        "/api/guilds",
        Some(&owner.token),
        Some(json!({ "name": "Extras Server" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    let guild_id = json["guild"]["id"].as_str().unwrap().to_string();
    let general_id = json["guild"]["channels"][1]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let at = now_ms();
    sqlx::query(
        "INSERT INTO guild_members (guild_id, user_id, role, joined_at) VALUES ($1, $2, 'member', $3)",
    )
    .bind(&guild_id)
    .bind(&member.id)
    .bind(at)
    .execute(&pool)
    .await
    .expect("insert member");
    let forum_id = Uuid::new_v4().to_string();
    let hidden_id = Uuid::new_v4().to_string();
    let tags = vec!["Help".to_string(), "News".to_string()];
    sqlx::query(
        "INSERT INTO channels (id, guild_id, name, type, topic, position, forum_tags, created_at)
         VALUES ($1, $2, 'forum', 'forum', '', 10, $3, $4)",
    )
    .bind(&forum_id)
    .bind(&guild_id)
    .bind(&tags)
    .bind(at)
    .execute(&pool)
    .await
    .expect("insert forum");
    sqlx::query(
        "INSERT INTO channels (id, guild_id, name, type, topic, position, created_at)
         VALUES ($1, $2, 'hidden', 'text', '', 11, $3)",
    )
    .bind(&hidden_id)
    .bind(&guild_id)
    .bind(at)
    .execute(&pool)
    .await
    .expect("insert hidden");
    sqlx::query(
        "INSERT INTO channel_overrides (channel_id, role_id, allow, deny) VALUES ($1, 'member', 0, 128)",
    )
    .bind(&hidden_id)
    .execute(&pool)
    .await
    .expect("insert override");
    let seeded_msg = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO messages (id, channel_id, author_id, content, created_at)
         VALUES ($1, $2, $3, 'findme link https://example.com/one', $4)",
    )
    .bind(&seeded_msg)
    .bind(&general_id)
    .bind(&member.id)
    .bind(at - 1_000)
    .execute(&pool)
    .await
    .expect("seed message");

    // Polls
    let (status, json) = send(
        &state,
        "POST",
        &format!("/api/channels/{general_id}/polls"),
        Some(&owner.token),
        Some(json!({ "question": "  Best  snack? ", "options": ["Chips", { "text": "Fruit" }], "durationHours": 1 })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    assert_eq!(json["message"]["content"], "Best  snack?");
    assert_eq!(json["message"]["poll"]["totalVotes"], 0);
    assert_eq!(json["message"]["poll"]["options"][0]["text"], "Chips");
    let poll_msg = json["message"]["id"].as_str().unwrap().to_string();
    let (status, json) = send(
        &state,
        "POST",
        &format!("/api/messages/{poll_msg}/poll/vote"),
        Some(&member.token),
        Some(json!({ "optionIndex": 1 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["message"]["poll"]["myVote"], 1);
    assert_eq!(json["message"]["poll"]["totalVotes"], 1);
    let (status, json) = send(
        &state,
        "POST",
        &format!("/api/messages/{poll_msg}/poll/vote"),
        Some(&member.token),
        Some(json!({ "optionIndex": 1, "remove": true })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["message"]["poll"]["totalVotes"], 0);
    let (status, json) = send(
        &state,
        "POST",
        &format!("/api/messages/{poll_msg}/poll/vote"),
        Some(&member.token),
        Some(json!({ "optionIndex": 9 })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Pick an answer.");
    let (status, json) = send(
        &state,
        "POST",
        &format!("/api/channels/{general_id}/polls"),
        Some(&owner.token),
        Some(json!({ "question": "Q", "options": ["only one"] })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Add 2 to 10 answers.");

    // Forums
    let (status, json) = send(
        &state,
        "POST",
        &format!("/api/channels/{forum_id}/forum-posts"),
        Some(&owner.token),
        Some(json!({ "title": "  First   post ", "content": " Body here ", "tags": ["help"] })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    let post_id = json["post"]["id"].as_str().unwrap().to_string();
    assert_eq!(json["post"]["id"], json["message"]["id"]);
    assert_eq!(json["post"]["forumTitle"], "First post");
    assert_eq!(json["post"]["forumTags"], json!(["Help"]));
    let (status, json) = send(
        &state,
        "PATCH",
        &format!("/api/messages/{post_id}/forum-meta"),
        Some(&owner.token),
        Some(json!({ "title": "Renamed post", "locked": true, "pinned": true })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["post"]["forumTitle"], "Renamed post");
    assert_eq!(json["post"]["forumLocked"], true);
    let (status, json) = send(
        &state,
        "GET",
        &format!("/api/channels/{forum_id}/forum-posts?sort=new&tag=help"),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["posts"].as_array().unwrap().len(), 1);
    assert_eq!(json["tags"], json!(["Help", "News"]));
    let (status, json) = send(
        &state,
        "PATCH",
        &format!("/api/messages/{post_id}/forum-meta"),
        Some(&member.token),
        Some(json!({ "locked": false })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(json["error"].as_str().unwrap().contains("manage messages"));
    let (status, _) = send(
        &state,
        "POST",
        &format!("/api/channels/{forum_id}/forum-posts"),
        Some(&member.token),
        Some(json!({ "title": "Bad tags", "content": "Body", "tags": ["Nope"] })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Read and typing
    let (status, json) = send(
        &state,
        "POST",
        &format!("/api/channels/{general_id}/read"),
        Some(&member.token),
        Some(json!({ "at": 123_456_789 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["ok"], true);
    let read_at: Option<i64> =
        sqlx::query_scalar("SELECT last_read_at FROM reads WHERE user_id = $1 AND channel_id = $2")
            .bind(&member.id)
            .bind(&general_id)
            .fetch_optional(&pool)
            .await
            .expect("read row");
    assert_eq!(read_at, Some(123_456_789));
    let (status, json) = send(
        &state,
        "POST",
        &format!("/api/channels/{general_id}/typing"),
        Some(&member.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    let (status, _) = send(
        &state,
        "POST",
        &format!("/api/channels/{hidden_id}/typing"),
        Some(&member.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Search
    let (status, json) = send(
        &state,
        "GET",
        "/api/search/messages?q=findme",
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["results"].as_array().unwrap().len(), 1);
    assert_eq!(
        json["results"][0]["id"],
        seeded_msg.as_str(),
        "search finds the seeded message"
    );
    let (status, json) = send(
        &state,
        "GET",
        "/api/search/messages?q=has%3Alink",
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert!(!json["results"].as_array().unwrap().is_empty());
    let (status, json) = send(
        &state,
        "GET",
        &format!("/api/search/messages?q=findme&channelId={hidden_id}"),
        Some(&member.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "Channel not found.");

    // Saved messages, including a DM message
    let pair = if owner.id < member.id {
        (&owner.id, &member.id)
    } else {
        (&member.id, &owner.id)
    };
    let dm_id = Uuid::new_v4().to_string();
    let dm_msg = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO dms (id, user_a, user_b, is_group, created_at) VALUES ($1, $2, $3, FALSE, $4)",
    )
    .bind(&dm_id)
    .bind(pair.0)
    .bind(pair.1)
    .bind(at)
    .execute(&pool)
    .await
    .expect("insert dm");
    sqlx::query(
        "INSERT INTO dm_members (dm_id, user_id, joined_at) VALUES ($1, $2, $3), ($1, $4, $5)",
    )
    .bind(&dm_id)
    .bind(pair.0)
    .bind(at)
    .bind(pair.1)
    .bind(at + 1)
    .execute(&pool)
    .await
    .expect("insert dm members");
    sqlx::query(
        "INSERT INTO dm_messages (id, dm_id, author_id, content, created_at) VALUES ($1, $2, $3, 'Saved dm body', $4)",
    )
    .bind(&dm_msg)
    .bind(&dm_id)
    .bind(&member.id)
    .bind(at)
    .execute(&pool)
    .await
    .expect("insert dm message");
    let (status, json) = send(
        &state,
        "PUT",
        &format!("/api/messages/{seeded_msg}/save"),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["alreadySaved"], false);
    assert!(json["savedAt"].as_i64().is_some());
    let (status, json) = send(
        &state,
        "PUT",
        &format!("/api/messages/{seeded_msg}/save"),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["alreadySaved"], true);
    let (status, json) = send(
        &state,
        "PUT",
        &format!("/api/dm-messages/{dm_msg}/save"),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["alreadySaved"], false);
    let (status, json) = send(&state, "GET", "/api/saved", Some(&owner.token), None).await;
    assert_eq!(status, StatusCode::OK, "{json}");
    let saved = json["saved"].as_array().unwrap();
    assert_eq!(saved.len(), 2);
    assert!(saved.iter().any(|entry| entry["dmId"] == dm_id.as_str()));
    assert!(saved
        .iter()
        .any(|entry| entry["channelId"] == general_id.as_str()));
    let (status, _) = send(
        &state,
        "PUT",
        &format!("/api/messages/{seeded_msg}/save"),
        Some(&outsider.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, json) = send(
        &state,
        "DELETE",
        &format!("/api/messages/{seeded_msg}/save"),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    let (status, json) = send(
        &state,
        "DELETE",
        &format!("/api/dm-messages/{dm_msg}/save"),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    let (status, json) = send(&state, "GET", "/api/saved", Some(&owner.token), None).await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["saved"], json!([]));

    cleanup(&pool, &[&owner, &member, &outsider]).await;
}
