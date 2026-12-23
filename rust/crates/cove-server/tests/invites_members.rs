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
        eprintln!("DATABASE_URL is not set; skipping invite and member tests");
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
    let id = format!("rust-mod-{suffix}");
    let username = format!("mu{}", &suffix[..12]);
    let token = format!("mod-token-{suffix}");
    let at = now_ms();
    sqlx::query(
        "INSERT INTO users
           (id, username, display_name, password_hash, avatar_color, tag, status, created_at, is_bot)
         VALUES ($1, $2, 'Mod User', 'x', '#112233', '1234', 'online', $3, $4)",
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

async fn add_member(pool: &PgPool, guild_id: &str, user_id: &str, role: &str) {
    sqlx::query(
        "INSERT INTO guild_members (guild_id, user_id, role, joined_at)
         VALUES ($1, $2, $3, $4)",
    )
    .bind(guild_id)
    .bind(user_id)
    .bind(role)
    .bind(now_ms() + 1)
    .execute(pool)
    .await
    .expect("insert member");
}

async fn create_guild(state: &AppState, token: &str, name: &str) -> Value {
    let (status, json) = send(
        state,
        "POST",
        "/api/guilds",
        Some(token),
        Some(json!({ "name": name })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    json["guild"].clone()
}

#[tokio::test]
async fn invite_routes_follow_node_rules() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let owner = seed_user(&pool, false).await;
    let member = seed_user(&pool, false).await;
    let outsider = seed_user(&pool, false).await;
    let state = AppState::new("test", Some(pool.clone()), None);
    let guild = create_guild(&state, &owner.token, "Invite Server").await;
    let guild_id = guild["id"].as_str().unwrap().to_string();
    let welcome_id = guild["welcomeChannelId"].as_str().unwrap().to_string();
    let code = guild["inviteCode"].as_str().unwrap().to_string();
    add_member(&pool, &guild_id, &member.id, "member").await;

    let share_path = format!("/api/guilds/{guild_id}/invite");
    let (status, json) = send(
        &state,
        "POST",
        &share_path,
        Some(&member.token),
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["code"], code);

    let (status, json) = send(
        &state,
        "POST",
        &share_path,
        Some(&member.token),
        Some(json!({ "rotate": true })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(json["error"], "Only admins can change server settings.");

    let preview_path = format!("/api/invites/{code}");
    let (status, json) = send(&state, "GET", &preview_path, Some(&outsider.token), None).await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["guild"]["memberCount"], 2);
    assert_eq!(json["alreadyMember"], false);
    assert_eq!(json["banned"], false);

    let (status, json) = send(
        &state,
        "POST",
        &preview_path,
        Some(&outsider.token),
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["guild"]["role"], "member");
    let rows: Vec<(String,)> =
        sqlx::query_as("SELECT content FROM messages WHERE channel_id = $1 AND author_id = $2")
            .bind(&welcome_id)
            .bind(&outsider.id)
            .fetch_all(&pool)
            .await
            .expect("welcome messages");
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].0, "joined the server. Say hello!");

    let limited_path = format!("/api/guilds/{guild_id}/invites");
    let (status, json) = send(
        &state,
        "POST",
        &limited_path,
        Some(&owner.token),
        Some(json!({ "maxUses": 1.5 })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Use a limit from 0 to 1000.");
    let (status, json) = send(
        &state,
        "POST",
        &limited_path,
        Some(&owner.token),
        Some(json!({ "maxUses": 1, "expiresInHours": 1 })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    assert_eq!(json["invite"]["maxUses"], 1);
    assert_eq!(json["invite"]["uses"], 0);
    assert!(json["invite"]["expiresAt"].as_i64().is_some());
    let one_code = json["invite"]["code"].as_str().unwrap().to_string();

    let second = seed_user(&pool, false).await;
    let one_path = format!("/api/invites/{one_code}");
    let (status, _) = send(
        &state,
        "POST",
        &one_path,
        Some(&second.token),
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, json) = send(&state, "GET", &one_path, Some(&member.token), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "That invite has reached its use limit.");
    let (status, json) = send(
        &state,
        "POST",
        &one_path,
        Some(&member.token),
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "That invite has reached its use limit.");

    let rotated = send(
        &state,
        "POST",
        &share_path,
        Some(&owner.token),
        Some(json!({ "rotate": true })),
    )
    .await;
    assert_eq!(rotated.0, StatusCode::OK, "{}", rotated.1);
    assert_ne!(rotated.1["code"], code);
    let (status, json) = send(&state, "GET", &preview_path, Some(&member.token), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "That invite is not valid.");

    let uses: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM invite_uses WHERE code = $1")
        .bind(&one_code)
        .fetch_one(&pool)
        .await
        .expect("invite uses");
    assert_eq!(uses, 1);
    let _ = outsider.username;
    cleanup(&pool, &[&owner, &member, &outsider, &second]).await;
}

#[tokio::test]
async fn member_moderation_routes_follow_node_rules() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let owner = seed_user(&pool, false).await;
    let member = seed_user(&pool, false).await;
    let admin = seed_user(&pool, false).await;
    let bot = seed_user(&pool, true).await;
    let outsider = seed_user(&pool, false).await;
    let state = AppState::new("test", Some(pool.clone()), None);
    let guild = create_guild(&state, &owner.token, "Mod Server").await;
    let guild_id = guild["id"].as_str().unwrap().to_string();
    add_member(&pool, &guild_id, &member.id, "member").await;
    add_member(&pool, &guild_id, &admin.id, "admin").await;
    add_member(&pool, &guild_id, &bot.id, "member").await;
    let member_base = format!("/api/guilds/{guild_id}/members/{}", member.id);
    let bot_base = format!("/api/guilds/{guild_id}/members/{}", bot.id);

    let (status, json) = send(
        &state,
        "PATCH",
        &format!("{member_base}/nickname"),
        Some(&member.token),
        Some(json!({ "nickname": "  Ada  " })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["nickname"], "Ada");
    assert_eq!(json["member"]["displayName"], "Ada");
    let (status, json) = send(
        &state,
        "PATCH",
        &format!("/api/guilds/{guild_id}/members/{}/nickname", owner.id),
        Some(&admin.token),
        Some(json!({ "nickname": "Boss" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(
        json["error"],
        "Only the owner can change their own nickname."
    );
    let (status, json) = send(
        &state,
        "PATCH",
        &format!("{member_base}/nickname"),
        Some(&owner.token),
        Some(json!({ "nickname": null })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["nickname"], Value::Null);
    assert_eq!(json["member"]["displayName"], "Mod User");

    let (status, json) = send(
        &state,
        "PATCH",
        &member_base,
        Some(&owner.token),
        Some(json!({ "role": "admin" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["member"]["role"], "admin");
    let (status, json) = send(
        &state,
        "PATCH",
        &bot_base,
        Some(&owner.token),
        Some(json!({ "role": "admin" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        json["error"],
        "A bot cannot be an admin. Keep bots as members."
    );
    let (status, json) = send(
        &state,
        "PATCH",
        &format!("/api/guilds/{guild_id}/members/{}/timeout", member.id),
        Some(&owner.token),
        Some(json!({ "minutes": 60, "reason": "  Cool   down  " })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert!(json["timeoutUntil"].as_i64().is_some());
    let note: Option<String> = sqlx::query_scalar(
        "SELECT note FROM guild_audit WHERE guild_id = $1 AND action = 'timeout'",
    )
    .bind(&guild_id)
    .fetch_one(&pool)
    .await
    .expect("timeout audit");
    assert_eq!(note.as_deref(), Some("Cool down"));
    let (status, json) = send(
        &state,
        "PATCH",
        &format!("/api/guilds/{guild_id}/members/{}/timeout", member.id),
        Some(&owner.token),
        Some(json!({ "minutes": 0 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["timeoutUntil"], Value::Null);

    sqlx::query("INSERT INTO guild_roles (id, guild_id, name, color, permissions, position, hoist, created_at) VALUES ($1, $2, 'Helpers', '#9aa4b2', 0, 110, false, $3)")
        .bind(Uuid::new_v4().to_string())
        .bind(&guild_id)
        .bind(now_ms())
        .execute(&pool)
        .await
        .expect("insert role");
    let helper_role: String =
        sqlx::query_scalar("SELECT id FROM guild_roles WHERE guild_id = $1 LIMIT 1")
            .bind(&guild_id)
            .fetch_one(&pool)
            .await
            .expect("role id");
    sqlx::query("INSERT INTO guild_member_roles (guild_id, user_id, role_id) VALUES ($1, $2, $3)")
        .bind(&guild_id)
        .bind(&bot.id)
        .bind(&helper_role)
        .execute(&pool)
        .await
        .expect("assign bot role");
    let (status, _) = send(&state, "DELETE", &bot_base, Some(&admin.token), None).await;
    assert_eq!(status, StatusCode::OK);
    let left: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM guild_member_roles WHERE guild_id = $1 AND user_id = $2",
    )
    .bind(&guild_id)
    .bind(&bot.id)
    .fetch_one(&pool)
    .await
    .expect("bot roles");
    assert_eq!(left, 0);

    add_member(&pool, &guild_id, &bot.id, "member").await;
    let ban_path = format!("/api/guilds/{guild_id}/bans/{}", bot.id);
    let (status, json) = send(
        &state,
        "PUT",
        &ban_path,
        Some(&admin.token),
        Some(json!({ "reason": "  Spam   link  " })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    let (status, json) = send(
        &state,
        "GET",
        &format!("/api/guilds/{guild_id}/bans"),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["bans"][0]["reason"], "Spam link");
    assert_eq!(json["bans"][0]["bannedBy"], "Mod User");
    let (status, _) = send(&state, "DELETE", &ban_path, Some(&admin.token), None).await;
    assert_eq!(status, StatusCode::OK);
    let (status, json) = send(&state, "DELETE", &ban_path, Some(&admin.token), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "That person is not banned.");

    add_member(&pool, &guild_id, &bot.id, "member").await;
    let transfer_path = format!("/api/guilds/{guild_id}/transfer");
    let (status, json) = send(
        &state,
        "POST",
        &transfer_path,
        Some(&owner.token),
        Some(json!({ "userId": admin.id })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["guild"]["ownerId"], admin.id);
    assert_eq!(json["guild"]["role"], "admin");
    let (status, json) = send(
        &state,
        "POST",
        &transfer_path,
        Some(&admin.token),
        Some(json!({ "userId": owner.id })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["guild"]["ownerId"], owner.id);

    let (status, json) = send(
        &state,
        "GET",
        &format!("/api/guilds/{guild_id}/audit"),
        Some(&bot.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(json["error"], "Only admins can change server settings.");
    let (status, json) = send(
        &state,
        "GET",
        &format!("/api/guilds/{guild_id}/audit"),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    let actions: Vec<String> = json["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["action"].as_str().unwrap().to_string())
        .collect();
    for action in [
        "nickname_update",
        "role_update",
        "kick",
        "timeout",
        "timeout_clear",
        "ban",
        "unban",
        "transfer",
    ] {
        assert!(
            actions.iter().any(|entry| entry == action),
            "missing {action}"
        );
    }
    let outsider_ban = send(
        &state,
        "PUT",
        &format!("/api/guilds/{guild_id}/bans/{}", outsider.id),
        Some(&owner.token),
        Some(json!({ "reason": "Nope" })),
    )
    .await;
    assert_eq!(outsider_ban.0, StatusCode::NOT_FOUND);
    let self_role = send(
        &state,
        "PATCH",
        &format!("/api/guilds/{guild_id}/members/{}/timeout", owner.id),
        Some(&owner.token),
        Some(json!({ "minutes": 60 })),
    )
    .await;
    assert_eq!(self_role.1["error"], "You cannot moderate yourself.");
    cleanup(&pool, &[&owner, &member, &admin, &bot, &outsider]).await;
}
