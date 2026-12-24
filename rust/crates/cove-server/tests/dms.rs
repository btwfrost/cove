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
        eprintln!("DATABASE_URL is not set; skipping dm tests");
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

async fn seed_user(pool: &PgPool) -> User {
    let suffix = Uuid::new_v4().simple().to_string();
    let id = Uuid::new_v4().to_string();
    let username = format!("dm{}", &suffix[..12]);
    let token = format!("dm-token-{suffix}");
    let at = now_ms();
    sqlx::query(
        "INSERT INTO users
           (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
         VALUES ($1, $2, 'Direct User', 'x', '#334455', '1234', 'online', $3)",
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

#[tokio::test]
async fn friends_direct_messages_groups_invites_and_missed_follow_node_rules() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let owner = seed_user(&pool).await;
    let member = seed_user(&pool).await;
    let admin = seed_user(&pool).await;
    let outsider = seed_user(&pool).await;
    let state = AppState::new("test", Some(pool.clone()), None);
    let (status, json) = send(
        &state,
        "POST",
        "/api/guilds",
        Some(&owner.token),
        Some(json!({ "name": "Direct Server" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    let guild_id = json["guild"]["id"].as_str().unwrap().to_string();
    for user in [&member, &admin] {
        sqlx::query(
            "INSERT INTO guild_members (guild_id, user_id, role, joined_at) VALUES ($1, $2, 'member', $3)",
        )
        .bind(&guild_id)
        .bind(&user.id)
        .bind(now_ms())
        .execute(&pool)
        .await
        .expect("insert member");
    }

    // Friends
    let (status, json) = send(
        &state,
        "POST",
        "/api/friends/request",
        Some(&owner.token),
        Some(json!({ "username": member.username })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    assert_eq!(json["request"]["user"]["id"], member.id.as_str());
    let (status, json) = send(
        &state,
        "POST",
        "/api/friends/accept",
        Some(&member.token),
        Some(json!({ "userId": owner.id })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["friend"]["id"], owner.id.as_str());
    let (status, json) = send(&state, "GET", "/api/friends", Some(&owner.token), None).await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["friends"].as_array().unwrap().len(), 1);
    let (status, json) = send(
        &state,
        "GET",
        &format!("/api/users/search?q={}", member.username),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["users"][0]["relation"], "friend");

    // Pending message request with a shared-server person who is not a friend
    let (status, json) = send(
        &state,
        "POST",
        "/api/dms",
        Some(&owner.token),
        Some(json!({ "userId": admin.id })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    assert_eq!(json["dm"]["requestState"], "pending");
    assert_eq!(json["dm"]["peer"]["id"], admin.id.as_str());
    let dm_id = json["dm"]["id"].as_str().unwrap().to_string();
    let (status, json) = send(
        &state,
        "POST",
        &format!("/api/dms/{dm_id}/messages"),
        Some(&owner.token),
        Some(json!({ "content": "Hi admin" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    let first_msg = json["message"]["id"].as_str().unwrap().to_string();
    let (status, json) = send(
        &state,
        "POST",
        &format!("/api/dms/{dm_id}/messages"),
        Some(&owner.token),
        Some(json!({ "content": "Again" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(
        json["error"],
        "Wait for them to accept your message request."
    );
    let (status, json) = send(&state, "GET", "/api/dms", Some(&admin.token), None).await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["dms"].as_array().unwrap().len(), 1);
    let (status, json) = send(
        &state,
        "POST",
        &format!("/api/dms/{dm_id}/accept"),
        Some(&admin.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["dm"]["requestState"], "accepted");
    assert_eq!(json["dm"]["requestedBy"], Value::Null);
    let (status, json) = send(
        &state,
        "POST",
        &format!("/api/dms/{dm_id}/messages"),
        Some(&admin.token),
        Some(json!({ "content": "Reply from admin" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    let reply_id = json["message"]["id"].as_str().unwrap().to_string();
    let (status, json) = send(
        &state,
        "PATCH",
        &format!("/api/dms/{dm_id}/messages/{reply_id}"),
        Some(&admin.token),
        Some(json!({ "content": "Edited reply" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["message"]["content"], "Edited reply");
    assert!(json["message"]["editedAt"].as_i64().is_some());
    let (status, _) = send(
        &state,
        "PATCH",
        &format!("/api/dms/{dm_id}/messages/{first_msg}"),
        Some(&admin.token),
        Some(json!({ "content": "Not mine" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, json) = send(
        &state,
        "GET",
        &format!("/api/dms/{dm_id}/messages"),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["messages"].as_array().unwrap().len(), 2);
    assert_eq!(json["hasMore"], false);
    let (status, _) = send(
        &state,
        "GET",
        &format!("/api/dms/{dm_id}/messages"),
        Some(&outsider.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, json) = send(
        &state,
        "POST",
        &format!("/api/dms/{dm_id}/read"),
        Some(&owner.token),
        Some(json!({ "at": now_ms() })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");

    // Missed calls on the pair
    let (status, json) = send(
        &state,
        "POST",
        &format!("/api/dms/{dm_id}/missed"),
        Some(&owner.token),
        Some(json!({ "callerId": admin.id })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    assert_eq!(json["missed"]["caller"]["id"], admin.id.as_str());
    assert_eq!(json["missed"]["caller"]["displayName"], "Direct User");
    let missed_id = json["missed"]["id"].as_str().unwrap().to_string();
    let (status, json) = send(
        &state,
        "GET",
        &format!("/api/dms/{dm_id}/missed"),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["missed"].as_array().unwrap().len(), 1);
    let (status, json) = send(
        &state,
        "DELETE",
        &format!("/api/dms/{dm_id}/missed/{missed_id}"),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["ok"], true);

    // Groups need accepted friendships: owner to admin
    let (status, _) = send(
        &state,
        "POST",
        "/api/friends/request",
        Some(&owner.token),
        Some(json!({ "username": admin.username })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let (status, _) = send(
        &state,
        "POST",
        "/api/friends/accept",
        Some(&admin.token),
        Some(json!({ "userId": owner.id })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, json) = send(
        &state,
        "POST",
        "/api/dms/group",
        Some(&owner.token),
        Some(json!({ "userIds": [member.id, admin.id], "name": "  Night   Crew " })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    assert_eq!(json["dm"]["isGroup"], true);
    assert_eq!(json["dm"]["name"], "Night Crew");
    assert_eq!(json["dm"]["members"].as_array().unwrap().len(), 3);
    let group_id = json["dm"]["id"].as_str().unwrap().to_string();
    let (status, json) = send(
        &state,
        "POST",
        &format!("/api/dms/{group_id}/messages"),
        Some(&owner.token),
        Some(json!({ "content": "Hello group" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    let (status, json) = send(
        &state,
        "POST",
        &format!("/api/dms/{group_id}/members"),
        Some(&owner.token),
        Some(json!({ "userId": member.id })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(json["error"], "They are already in this group.");
    let (status, json) = send(
        &state,
        "PATCH",
        &format!("/api/dms/{group_id}"),
        Some(&owner.token),
        Some(json!({ "name": "Renamed crew" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["dm"]["name"], "Renamed crew");
    let (status, json) = send(
        &state,
        "POST",
        &format!("/api/dms/{group_id}/decline-call"),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    let (status, json) = send(&state, "GET", "/api/dms", Some(&owner.token), None).await;
    assert_eq!(status, StatusCode::OK, "{json}");
    let groups: Vec<&Value> = json["dms"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|entry| entry["dm"]["isGroup"] == true)
        .collect();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["activeCall"], json!({ "count": 0 }));

    // Invite link lets a non-member join; revoking blocks new joins
    let (status, json) = send(
        &state,
        "POST",
        &format!("/api/dms/{group_id}/invite-link"),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    let code = json["link"]["code"].as_str().unwrap().to_string();
    assert_eq!(code.len(), 12);
    let (status, json) = send(
        &state,
        "POST",
        &format!("/api/dm-invite-links/{code}/join"),
        Some(&outsider.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["dm"]["members"].as_array().unwrap().len(), 4);
    let (status, json) = send(
        &state,
        "DELETE",
        &format!("/api/dms/{group_id}/invite-link"),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    let (status, _) = send(
        &state,
        "POST",
        &format!("/api/dm-invite-links/{code}/join"),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Blocking removes a person from groups and drops the friendship
    let (status, json) = send(
        &state,
        "POST",
        &format!("/api/blocks/{}", admin.id),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    let (status, _) = send(
        &state,
        "GET",
        &format!("/api/dms/{group_id}/messages"),
        Some(&admin.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let members: i32 = sqlx::query_scalar("SELECT count(*)::int FROM dm_members WHERE dm_id = $1")
        .bind(&group_id)
        .fetch_one(&pool)
        .await
        .expect("member count");
    assert_eq!(members, 3);
    let friends: i32 = sqlx::query_scalar(
        "SELECT count(*)::int FROM friendships
          WHERE (requester_id = $1 AND addressee_id = $2)
             OR (requester_id = $2 AND addressee_id = $1)",
    )
    .bind(&owner.id)
    .bind(&admin.id)
    .fetch_one(&pool)
    .await
    .expect("friend count");
    assert_eq!(friends, 0);

    cleanup(&pool, &[&owner, &member, &admin, &outsider]).await;
}
