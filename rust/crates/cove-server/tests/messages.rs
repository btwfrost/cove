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
        eprintln!("DATABASE_URL is not set; skipping message tests");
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
    username: String,
    token: String,
}

async fn seed_user(pool: &PgPool, bot: bool) -> User {
    let suffix = Uuid::new_v4().simple().to_string();
    let id = format!("rust-msg-{suffix}");
    let username = format!("ms{}", &suffix[..12]);
    let token = format!("msg-token-{suffix}");
    let at = now_ms();
    sqlx::query(
        "INSERT INTO users
           (id, username, display_name, password_hash, avatar_color, tag, status, created_at, is_bot)
         VALUES ($1, $2, 'Message User', 'x', '#334455', '1234', 'online', $3, $4)",
    )
    .bind(&id)
    .bind(&username)
    .bind(at)
    .bind(bot)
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
    User {
        id,
        username,
        token,
    }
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

async fn seed_media(pool: &PgPool, owner_id: &str, kind: &str, mime: &str) -> String {
    let id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO media (id, owner_id, kind, mime, size, created_at)
         VALUES ($1, $2, $3, $4, 10, $5)",
    )
    .bind(&id)
    .bind(owner_id)
    .bind(kind)
    .bind(mime)
    .bind(now_ms() + 1)
    .execute(pool)
    .await
    .expect("insert media");
    id
}

#[allow(clippy::too_many_arguments)]
async fn seed_rule(
    pool: &PgPool,
    guild_id: &str,
    owner_id: &str,
    name: &str,
    words: &str,
    action: &str,
    timeout_minutes: Option<i32>,
    created_at: i64,
) {
    sqlx::query(
        "INSERT INTO guild_automod_rules
           (id, guild_id, name, kind, words, threshold, action, timeout_minutes, enabled, created_by, created_at)
         VALUES ($1, $2, $3, 'keyword', $4, 5, $5, $6, TRUE, $7, $8)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(guild_id)
    .bind(name)
    .bind(words)
    .bind(action)
    .bind(timeout_minutes)
    .bind(owner_id)
    .bind(created_at)
    .execute(pool)
    .await
    .expect("insert automod rule");
}

#[tokio::test]
async fn message_send_edit_reply_and_automod_follow_node_rules() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let owner = seed_user(&pool, false).await;
    let member = seed_user(&pool, false).await;
    let admin = seed_user(&pool, false).await;
    let outsider = seed_user(&pool, false).await;
    let state = AppState::new("test", Some(pool.clone()), None);
    let (status, json) = send(
        &state,
        "POST",
        "/api/guilds",
        Some(&owner.token),
        Some(json!({ "name": "Message Server" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    let guild = json["guild"].clone();
    let guild_id = guild["id"].as_str().unwrap().to_string();
    let general_id = guild["channels"][1]["id"].as_str().unwrap().to_string();
    assert_eq!(guild["channels"][1]["name"], "general");
    for (user, role) in [(&member, "member"), (&admin, "admin")] {
        sqlx::query(
            "INSERT INTO guild_members (guild_id, user_id, role, joined_at) VALUES ($1, $2, $3, $4)",
        )
        .bind(&guild_id)
        .bind(&user.id)
        .bind(role)
        .bind(now_ms() + 1)
        .execute(&pool)
        .await
        .expect("insert member");
    }
    let messages_path = format!("/api/channels/{general_id}/messages");
    let msg_path = |id: &str| format!("/api/messages/{id}");

    let (status, json) = send(&state, "GET", &messages_path, Some(&member.token), None).await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["messages"], json!([]));
    assert_eq!(json["canSend"], true);
    assert_eq!(json["canPin"], false);
    let (status, json) = send(
        &state,
        "POST",
        &messages_path,
        None,
        Some(json!({ "content": "Hi" })),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json["error"], "You are signed out.");
    let (status, json) = send(
        &state,
        "POST",
        &messages_path,
        Some(&outsider.token),
        Some(json!({ "content": "Hi" })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "Channel not found.");

    let emoji_media = seed_media(&pool, &owner.id, "emoji", "image/png").await;
    let emoji_id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO guild_emojis (id, guild_id, name, media_id, created_by, created_at, position)
         VALUES ($1, $2, 'wave', $3, $4, $5, 0)",
    )
    .bind(&emoji_id)
    .bind(&guild_id)
    .bind(&emoji_media)
    .bind(&owner.id)
    .bind(now_ms())
    .execute(&pool)
    .await
    .expect("insert emoji");
    let image_id = seed_media(&pool, &member.id, "message", "image/png").await;

    let (status, json) = send(
        &state,
        "POST",
        &messages_path,
        Some(&member.token),
        Some(json!({ "content": "Hello :wave:" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    let message = json["message"].clone();
    assert_eq!(message["content"], "Hello :wave:");
    assert_eq!(message["pinned"], false);
    assert_eq!(message["replyCount"], 0);
    assert_eq!(message["reactions"], json!({}));
    let msg_one = message["id"].as_str().unwrap().to_string();
    let (status, json) = send(
        &state,
        "POST",
        &messages_path,
        Some(&owner.token),
        Some(json!({ "content": "Owner says hi" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    let msg_owner = json["message"]["id"].as_str().unwrap().to_string();
    let (status, json) = send(
        &state,
        "POST",
        &messages_path,
        Some(&admin.token),
        Some(json!({ "content": "Admin says hi" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    let msg_admin = json["message"]["id"].as_str().unwrap().to_string();
    let (status, json) = send(
        &state,
        "POST",
        &messages_path,
        Some(&member.token),
        Some(json!({ "mediaIds": [image_id] })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    let msg_image = json["message"]["id"].as_str().unwrap().to_string();
    assert_eq!(json["message"]["mediaType"], "image");
    assert_eq!(
        json["message"]["mediaUrl"],
        format!("/api/media/{image_id}")
    );
    assert_eq!(json["message"]["attachments"][0]["type"], "image");

    let (status, json) = send(
        &state,
        "POST",
        &messages_path,
        Some(&member.token),
        Some(json!({ "content": "A reply", "replyTo": msg_owner })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    let msg_reply = json["message"]["id"].as_str().unwrap().to_string();
    assert_eq!(json["message"]["content"], "A reply");
    assert_eq!(json["message"]["replyTo"]["id"], msg_owner.as_str());
    assert_eq!(json["message"]["replyTo"]["authorName"], "Message User");
    assert_eq!(json["message"]["replyTo"]["content"], "Owner says hi");
    let alerts: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM reply_alerts WHERE message_id = $1 AND parent_id = $2 AND user_id = $3",
    )
    .bind(&msg_reply)
    .bind(&msg_owner)
    .bind(&owner.id)
    .fetch_one(&pool)
    .await
    .expect("reply alerts");
    assert_eq!(alerts, 1);
    let (status, json) = send(
        &state,
        "GET",
        &format!("{}/replies", msg_path(&msg_owner)),
        Some(&member.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["replies"].as_array().unwrap().len(), 1);
    assert_eq!(json["parent"]["replyCount"], 1);

    let (status, json) = send(
        &state,
        "POST",
        &messages_path,
        Some(&member.token),
        Some(json!({ "content": format!("@{} hi", owner.username) })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    let msg_mention = json["message"]["id"].as_str().unwrap().to_string();
    let mentions: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM mentions WHERE message_id = $1 AND user_id = $2")
            .bind(&msg_mention)
            .bind(&owner.id)
            .fetch_one(&pool)
            .await
            .expect("mentions");
    assert_eq!(mentions, 1);
    let emoji_uses: i32 = sqlx::query_scalar("SELECT uses FROM guild_emojis WHERE id = $1")
        .bind(&emoji_id)
        .fetch_one(&pool)
        .await
        .expect("emoji uses");
    assert_eq!(emoji_uses, 1);

    seed_rule(
        &pool,
        &guild_id,
        &owner.id,
        "Bad word",
        "bad",
        "block",
        None,
        now_ms() + 2,
    )
    .await;
    seed_rule(
        &pool,
        &guild_id,
        &owner.id,
        "Cool down",
        "pause",
        "timeout",
        Some(60),
        now_ms() + 3,
    )
    .await;
    let (status, json) = send(
        &state,
        "POST",
        &messages_path,
        Some(&member.token),
        Some(json!({ "content": "bad thing" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(json["error"], "AutoMod blocked this message: Bad word.");
    let (status, json) = send(
        &state,
        "POST",
        &messages_path,
        Some(&owner.token),
        Some(json!({ "content": "bad thing" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    let (status, json) = send(
        &state,
        "POST",
        &messages_path,
        Some(&member.token),
        Some(json!({ "content": "pause now" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(
        json["error"],
        "AutoMod timed you out for 60 minutes: Cool down."
    );
    let timeout_row: Option<(i64, Option<String>)> = sqlx::query_as(
        "SELECT until, moderator_id FROM guild_timeouts WHERE guild_id = $1 AND user_id = $2",
    )
    .bind(&guild_id)
    .bind(&member.id)
    .fetch_optional(&pool)
    .await
    .expect("timeout row");
    let (until, moderator) = timeout_row.expect("timeout inserted");
    assert!(until > now_ms() + 59 * 60_000);
    assert_eq!(moderator, None);
    let (status, json) = send(
        &state,
        "POST",
        &messages_path,
        Some(&member.token),
        Some(json!({ "content": "still here" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(json["error"], "You are timed out in this server.");
    sqlx::query("DELETE FROM guild_timeouts WHERE guild_id = $1 AND user_id = $2")
        .bind(&guild_id)
        .bind(&member.id)
        .execute(&pool)
        .await
        .expect("clear timeout");

    let (status, json) = send(
        &state,
        "PATCH",
        &msg_path(&msg_one),
        Some(&member.token),
        Some(json!({ "content": "  New   words  " })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["message"]["content"], "New   words");
    assert!(json["message"]["editedAt"].as_i64().is_some());
    let (status, json) = send(
        &state,
        "PATCH",
        &msg_path(&msg_one),
        Some(&member.token),
        Some(json!({ "content": "   " })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Message is empty.");
    let (status, json) = send(
        &state,
        "PATCH",
        &msg_path(&msg_owner),
        Some(&member.token),
        Some(json!({ "content": "Nope" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(json["error"], "You can only edit your own messages.");

    let (status, _) = send(
        &state,
        "DELETE",
        &msg_path(&msg_image),
        Some(&member.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, json) = send(
        &state,
        "DELETE",
        &msg_path(&msg_owner),
        Some(&admin.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(json["error"], "The owner’s messages cannot be deleted.");
    let (status, _) = send(
        &state,
        "DELETE",
        &msg_path(&msg_admin),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, json) = send(
        &state,
        "GET",
        &format!("{}?limit=100", messages_path),
        Some(&member.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["messages"].as_array().unwrap().len(), 5);
    assert!(!json["messages"]
        .as_array()
        .unwrap()
        .iter()
        .any(|entry| entry["id"] == msg_admin.as_str()));

    cleanup(&pool, &[&owner, &member, &admin, &outsider]).await;
}

#[tokio::test]
async fn message_reactions_reaction_roles_and_pins_follow_node_rules() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let owner = seed_user(&pool, false).await;
    let member = seed_user(&pool, false).await;
    let admin = seed_user(&pool, false).await;
    let state = AppState::new("test", Some(pool.clone()), None);
    let (status, json) = send(
        &state,
        "POST",
        "/api/guilds",
        Some(&owner.token),
        Some(json!({ "name": "Pin Server" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    let guild = json["guild"].clone();
    let guild_id = guild["id"].as_str().unwrap().to_string();
    let general_id = guild["channels"][1]["id"].as_str().unwrap().to_string();
    for (user, role) in [(&member, "member"), (&admin, "admin")] {
        sqlx::query(
            "INSERT INTO guild_members (guild_id, user_id, role, joined_at) VALUES ($1, $2, $3, $4)",
        )
        .bind(&guild_id)
        .bind(&user.id)
        .bind(role)
        .bind(now_ms() + 1)
        .execute(&pool)
        .await
        .expect("insert member");
    }
    let messages_path = format!("/api/channels/{general_id}/messages");
    let (status, json) = send(
        &state,
        "POST",
        &messages_path,
        Some(&owner.token),
        Some(json!({ "content": "Pin me" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    let message_id = json["message"]["id"].as_str().unwrap().to_string();
    let msg_path = format!("/api/messages/{message_id}");

    let (status, json) = send(
        &state,
        "POST",
        &format!("{msg_path}/reactions"),
        Some(&member.token),
        Some(json!({ "emoji": "👍" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["role"], Value::Null);
    assert_eq!(json["granted"], false);
    assert_eq!(
        json["message"]["reactions"]["👍"].as_array().unwrap().len(),
        1
    );
    let (status, json) = send(
        &state,
        "POST",
        &format!("{msg_path}/reactions"),
        Some(&member.token),
        Some(json!({ "emoji": "👍" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["message"]["reactions"], json!({}));
    let (status, json) = send(
        &state,
        "POST",
        &format!("{msg_path}/reactions"),
        Some(&member.token),
        Some(json!({ "emoji": "" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Pick an emoji.");

    let role_id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO guild_roles (id, guild_id, name, color, permissions, position, hoist, created_at)
         VALUES ($1, $2, 'Mods', '#abc123', 5, 110, false, $3)",
    )
    .bind(&role_id)
    .bind(&guild_id)
    .bind(now_ms())
    .execute(&pool)
    .await
    .expect("insert role");
    let (status, json) = send(
        &state,
        "PUT",
        &format!("{msg_path}/reaction-roles"),
        Some(&member.token),
        Some(json!({ "emoji": "🎉", "roleId": role_id })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(json["error"], "Only the owner can change roles.");
    let (status, json) = send(
        &state,
        "PUT",
        &format!("{msg_path}/reaction-roles"),
        Some(&owner.token),
        Some(json!({ "emoji": "🎉", "roleId": role_id })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["role"]["name"], "Mods");
    assert_eq!(json["role"]["color"], "#abc123");
    assert_eq!(json["role"]["permissions"], 5);
    assert_eq!(json["role"]["position"], 110);
    let (status, json) = send(
        &state,
        "GET",
        &format!("/api/channels/{general_id}/reaction-roles"),
        Some(&member.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["roles"].as_array().unwrap().len(), 1);
    assert_eq!(json["roles"][0]["emoji"], "🎉");
    assert_eq!(json["roles"][0]["roleName"], "Mods");
    let (status, json) = send(
        &state,
        "POST",
        &format!("{msg_path}/reactions"),
        Some(&member.token),
        Some(json!({ "emoji": "🎉" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["granted"], true);
    assert_eq!(json["role"], json!({ "id": role_id, "name": "Mods" }));
    let role_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM guild_member_roles WHERE guild_id = $1 AND user_id = $2 AND role_id = $3",
    )
    .bind(&guild_id)
    .bind(&member.id)
    .bind(&role_id)
    .fetch_one(&pool)
    .await
    .expect("member role");
    assert_eq!(role_count, 1);
    let (status, json) = send(
        &state,
        "POST",
        &format!("{msg_path}/reactions"),
        Some(&member.token),
        Some(json!({ "emoji": "🎉" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["granted"], false);
    let role_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM guild_member_roles WHERE guild_id = $1 AND user_id = $2 AND role_id = $3",
    )
    .bind(&guild_id)
    .bind(&member.id)
    .bind(&role_id)
    .fetch_one(&pool)
    .await
    .expect("member role");
    assert_eq!(role_count, 0);
    let encoded: String = "%F0%9F%8E%89".to_string();
    let (status, json) = send(
        &state,
        "DELETE",
        &format!("{msg_path}/reaction-roles/{encoded}"),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    let (status, json) = send(
        &state,
        "GET",
        &format!("{msg_path}/reaction-roles"),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["roles"], json!([]));

    let (status, json) = send(
        &state,
        "PUT",
        &format!("{msg_path}/pin"),
        Some(&member.token),
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(json["error"], "You cannot pin messages here.");
    let (status, json) = send(
        &state,
        "PUT",
        &format!("{msg_path}/pin"),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["message"]["pinned"], true);
    let (status, json) = send(
        &state,
        "GET",
        &format!("/api/channels/{general_id}/pins"),
        Some(&member.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["pins"].as_array().unwrap().len(), 1);
    assert_eq!(json["pins"][0]["content"], "Pin me");
    assert_eq!(json["pins"][0]["authorName"], "Message User");
    let (status, json) = send(
        &state,
        "DELETE",
        &format!("{msg_path}/pin"),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    let (status, json) = send(
        &state,
        "GET",
        &format!("/api/channels/{general_id}/pins"),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["pins"], json!([]));

    cleanup(&pool, &[&owner, &member, &admin]).await;
}
