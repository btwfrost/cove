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
        eprintln!("DATABASE_URL is not set; skipping guild tests");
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

async fn seed_user(pool: &PgPool, bot: bool) -> User {
    let suffix = Uuid::new_v4().simple().to_string();
    let id = format!("rust-guild-{suffix}");
    let token = format!("guild-token-{suffix}");
    let at = now_ms();
    sqlx::query(
        "INSERT INTO users
           (id, username, display_name, password_hash, avatar_color, tag, status, created_at, is_bot)
         VALUES ($1, $2, 'Guild User', 'x', '#112233', '1234', 'online', $3, $4)",
    )
    .bind(&id)
    .bind(format!("gu{}", &suffix[..12]))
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
async fn guild_create_update_delete_and_leave_follow_node_rules() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let owner = seed_user(&pool, false).await;
    let member = seed_user(&pool, false).await;
    let outsider = seed_user(&pool, false).await;
    let state = AppState::new("test", Some(pool.clone()), None);

    let (status, json) = send(
        &state,
        "POST",
        "/api/guilds",
        None,
        Some(json!({ "name": "Test Server" })),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json["error"], "You are signed out.");

    let (status, json) = send(
        &state,
        "POST",
        "/api/guilds",
        Some(&owner.token),
        Some(json!({ "name": "a" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Give the server a name (2 letters or more).");

    let (status, json) = send(
        &state,
        "POST",
        "/api/guilds",
        Some(&owner.token),
        Some(json!({ "name": "  Test  Server ", "iconColor": "#AABBCC" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    let guild = json["guild"].clone();
    assert_eq!(guild["name"], "Test Server");
    assert_eq!(guild["iconColor"], "#AABBCC");
    assert_eq!(guild["ownerId"], owner.id);
    assert_eq!(guild["role"], "owner");
    assert_eq!(guild["iconUrl"], Value::Null);
    assert_eq!(guild["bannerUrl"], Value::Null);
    assert_eq!(guild["welcomeMessage"], "");
    assert_eq!(guild["listed"], false);
    assert_eq!(guild["directoryTags"], json!([]));
    assert_eq!(guild["screeningRequired"], false);
    assert_eq!(guild["reviewPending"], false);
    let channel_names: Vec<&str> = guild["channels"]
        .as_array()
        .unwrap()
        .iter()
        .map(|channel| channel["name"].as_str().unwrap())
        .collect();
    assert_eq!(channel_names, vec!["welcome", "general", "Lounge"]);
    assert_eq!(guild["channels"][0]["type"], "text");
    assert_eq!(
        guild["channels"][0]["topic"],
        "New members appear here. Say hello."
    );
    assert_eq!(guild["channels"][2]["type"], "voice");
    assert_eq!(guild["welcomeChannelId"], guild["channels"][0]["id"]);
    let welcome_id = guild["welcomeChannelId"].as_str().unwrap().to_string();
    let invite_code = guild["inviteCode"].as_str().unwrap();
    assert_eq!(invite_code.len(), 16);
    assert!(invite_code.chars().all(|ch| ch.is_ascii_hexdigit()));
    let roles = guild["roles"].as_array().unwrap();
    assert_eq!(roles.len(), 3);
    assert_eq!(roles[0]["id"], "owner");
    assert_eq!(roles[0]["name"], "Owner");
    assert_eq!(roles[0]["memberCount"], 1);
    assert_eq!(roles[0]["position"], 300);
    assert_eq!(roles[0]["permissions"].as_array().unwrap().len(), 13);
    assert_eq!(roles[1]["id"], "admin");
    assert_eq!(roles[1]["memberCount"], 0);
    assert_eq!(roles[2]["id"], "member");
    assert_eq!(
        roles[2]["permissions"],
        json!([
            "sendMessages",
            "addReactions",
            "createInvites",
            "viewChannel",
            "createPolls"
        ])
    );
    assert_eq!(guild["members"][0]["id"], owner.id);
    assert_eq!(guild["members"][0]["role"], "owner");
    assert_eq!(guild["members"][0]["nickname"], Value::Null);
    assert_eq!(guild["members"][0]["roleIds"], json!([]));
    let guild_id = guild["id"].as_str().unwrap().to_string();

    // A missing icon color uses the Node seed colour, and names stay cleaned.
    let (status, json) = send(
        &state,
        "POST",
        "/api/guilds",
        Some(&owner.token),
        Some(json!({ "name": "Alpha" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    assert_eq!(json["guild"]["iconColor"], "#ffb27d");

    // The free plan allows five owned servers.
    for index in 0..3 {
        let (status, json) = send(
            &state,
            "POST",
            "/api/guilds",
            Some(&owner.token),
            Some(json!({ "name": format!("Plan {index}") })),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{json}");
    }
    let (status, json) = send(
        &state,
        "POST",
        "/api/guilds",
        Some(&owner.token),
        Some(json!({ "name": "Plan 4" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        json["error"],
        "Your plan allows 5 servers. Delete one or upgrade to make another."
    );

    add_member(&pool, &guild_id, &member.id, "member").await;

    let (status, json) = send(
        &state,
        "PATCH",
        &format!("/api/guilds/{guild_id}"),
        Some(&outsider.token),
        Some(json!({ "name": "Nope" })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "Server not found.");

    let (status, json) = send(
        &state,
        "PATCH",
        &format!("/api/guilds/{guild_id}"),
        Some(&member.token),
        Some(json!({ "name": "Nope" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(json["error"], "Only admins can change server settings.");

    let (status, json) = send(
        &state,
        "PATCH",
        &format!("/api/guilds/{guild_id}"),
        Some(&owner.token),
        Some(json!({
            "name": "  New   Name ",
            "iconColor": "#112233",
            "welcomeMessage": "  Hi   there ",
            "welcomeChannelId": welcome_id,
            "requireAdmin2fa": true
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["guild"]["name"], "New Name");
    assert_eq!(json["guild"]["iconColor"], "#112233");
    assert_eq!(json["guild"]["welcomeMessage"], "Hi there");
    assert_eq!(json["guild"]["welcomeChannelId"], welcome_id);

    let (status, json) = send(
        &state,
        "GET",
        &format!("/api/guilds/{guild_id}/admin-2fa"),
        Some(&member.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(json["error"], "Only admins can change server settings.");

    // Make the member an admin without two-factor; the new rule blocks them.
    sqlx::query("UPDATE guild_members SET role = 'admin' WHERE guild_id = $1 AND user_id = $2")
        .bind(&guild_id)
        .bind(&member.id)
        .execute(&pool)
        .await
        .expect("promote admin");
    let (status, json) = send(
        &state,
        "GET",
        &format!("/api/guilds/{guild_id}/admin-2fa"),
        Some(&member.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, json!({ "requireAdmin2fa": true }));
    let (status, json) = send(
        &state,
        "PATCH",
        &format!("/api/guilds/{guild_id}"),
        Some(&member.token),
        Some(json!({ "name": "Blocked" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(
        json["error"],
        "This server asks admins to turn on two-factor sign-in first. Account, then Security."
    );
    let (status, json) = send(
        &state,
        "PATCH",
        &format!("/api/guilds/{guild_id}/admin-2fa"),
        Some(&member.token),
        Some(json!({ "require": false })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(json["error"], "Only the owner can change this rule.");
    sqlx::query("UPDATE guild_members SET role = 'member' WHERE guild_id = $1 AND user_id = $2")
        .bind(&guild_id)
        .bind(&member.id)
        .execute(&pool)
        .await
        .expect("demote member");

    let (status, json) = send(
        &state,
        "PATCH",
        &format!("/api/guilds/{guild_id}"),
        Some(&owner.token),
        Some(json!({ "name": 5 })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Give the server a name (2 letters or more).");

    let (status, json) = send(
        &state,
        "PATCH",
        &format!("/api/guilds/{guild_id}"),
        Some(&owner.token),
        Some(json!({ "welcomeChannelId": Uuid::new_v4().to_string() })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Pick a text channel in this server.");
    let (status, json) = send(
        &state,
        "PATCH",
        &format!("/api/guilds/{guild_id}"),
        Some(&owner.token),
        Some(json!({ "welcomeChannelId": 5 })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "That welcome channel is not valid.");

    let icon_id = Uuid::new_v4().to_string();
    let banner_id = Uuid::new_v4().to_string();
    for (id, kind) in [(&icon_id, "icon"), (&banner_id, "server-banner")] {
        sqlx::query(
            "INSERT INTO media (id, owner_id, kind, mime, size, created_at)
             VALUES ($1, $2, $3, 'image/png', 10, $4)",
        )
        .bind(id)
        .bind(&owner.id)
        .bind(kind)
        .bind(now_ms())
        .execute(&pool)
        .await
        .expect("insert media");
    }
    let (status, json) = send(
        &state,
        "PATCH",
        &format!("/api/guilds/{guild_id}"),
        Some(&owner.token),
        Some(json!({ "iconMediaId": "not-a-uuid" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "That image is not valid.");
    let (status, json) = send(
        &state,
        "PATCH",
        &format!("/api/guilds/{guild_id}"),
        Some(&owner.token),
        Some(json!({ "iconMediaId": banner_id })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "That image is not a server icon.");
    let (status, json) = send(
        &state,
        "PATCH",
        &format!("/api/guilds/{guild_id}"),
        Some(&owner.token),
        Some(json!({ "iconMediaId": icon_id, "bannerMediaId": banner_id })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["guild"]["iconUrl"], format!("/api/media/{icon_id}"));
    assert_eq!(
        json["guild"]["bannerUrl"],
        format!("/api/media/{banner_id}")
    );
    let (status, json) = send(
        &state,
        "PATCH",
        &format!("/api/guilds/{guild_id}"),
        Some(&owner.token),
        Some(json!({ "iconMediaId": null, "bannerMediaId": "", "welcomeChannelId": null, "welcomeMessage": 5 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["guild"]["iconUrl"], Value::Null);
    assert_eq!(json["guild"]["bannerUrl"], Value::Null);
    assert_eq!(json["guild"]["welcomeChannelId"], Value::Null);
    assert_eq!(json["guild"]["welcomeMessage"], "");

    let (status, json) = send(
        &state,
        "PATCH",
        &format!("/api/guilds/{guild_id}/admin-2fa"),
        Some(&owner.token),
        Some(json!({ "require": false })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, json!({ "ok": true, "requireAdmin2fa": false }));

    let (status, json) = send(
        &state,
        "DELETE",
        &format!("/api/guilds/{}", Uuid::new_v4()),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "Server not found.");
    let (status, json) = send(
        &state,
        "DELETE",
        &format!("/api/guilds/{guild_id}"),
        Some(&member.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(json["error"], "Only the owner can delete this server.");
    let (status, json) = send(
        &state,
        "DELETE",
        &format!("/api/guilds/{guild_id}"),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, json!({ "ok": true }));
    let remaining: Option<String> = sqlx::query_scalar("SELECT id FROM guilds WHERE id = $1")
        .bind(&guild_id)
        .fetch_optional(&pool)
        .await
        .expect("guild lookup");
    assert!(remaining.is_none());

    // Owner leave hands the server to the next person; the last person
    // closing the server removes it.
    let guild = create_guild(&state, &owner.token, "Leave Server").await;
    let leave_id = guild["id"].as_str().unwrap().to_string();
    add_member(&pool, &leave_id, &member.id, "member").await;
    let bot = seed_user(&pool, true).await;
    add_member(&pool, &leave_id, &bot.id, "member").await;
    let (status, json) = send(
        &state,
        "POST",
        &format!("/api/guilds/{leave_id}/leave"),
        Some(&outsider.token),
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "Server not found.");
    let (status, json) = send(
        &state,
        "POST",
        &format!("/api/guilds/{leave_id}/leave"),
        Some(&owner.token),
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, json!({ "ok": true }));
    let row: Option<(String, String)> = sqlx::query_as(
        "SELECT g.owner_id, m.role FROM guilds g
           JOIN guild_members m ON m.guild_id = g.id AND m.user_id = $2
          WHERE g.id = $1",
    )
    .bind(&leave_id)
    .bind(&member.id)
    .fetch_optional(&pool)
    .await
    .expect("guild owner lookup");
    assert_eq!(row, Some((member.id.clone(), "owner".to_string())));
    let old_owner: Option<String> = sqlx::query_scalar(
        "SELECT user_id FROM guild_members WHERE guild_id = $1 AND user_id = $2",
    )
    .bind(&leave_id)
    .bind(&owner.id)
    .fetch_optional(&pool)
    .await
    .expect("old owner lookup");
    assert!(old_owner.is_none());
    let (status, _) = send(
        &state,
        "POST",
        &format!("/api/guilds/{leave_id}/leave"),
        Some(&member.token),
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let remaining: Option<String> = sqlx::query_scalar("SELECT id FROM guilds WHERE id = $1")
        .bind(&leave_id)
        .fetch_optional(&pool)
        .await
        .expect("guild lookup");
    assert!(remaining.is_none());

    cleanup(&pool, &[&owner, &member, &outsider, &bot]).await;
}

#[tokio::test]
async fn role_routes_follow_node_rules() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let owner = seed_user(&pool, false).await;
    let member = seed_user(&pool, false).await;
    let bot = seed_user(&pool, true).await;
    let outsider = seed_user(&pool, false).await;
    let state = AppState::new("test", Some(pool.clone()), None);
    let guild = create_guild(&state, &owner.token, "Role Server").await;
    let guild_id = guild["id"].as_str().unwrap().to_string();
    add_member(&pool, &guild_id, &member.id, "member").await;
    add_member(&pool, &guild_id, &bot.id, "member").await;

    let roles_path = format!("/api/guilds/{guild_id}/roles");
    let (status, _) = send(&state, "GET", &roles_path, None, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, json) = send(&state, "GET", &roles_path, Some(&outsider.token), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "Server not found.");
    let (status, json) = send(&state, "GET", &roles_path, Some(&member.token), None).await;
    assert_eq!(status, StatusCode::OK);
    let listed = json["roles"].as_array().unwrap();
    assert_eq!(listed.len(), 3);
    assert_eq!(listed[2]["memberCount"], 2);

    let (status, json) = send(
        &state,
        "POST",
        &roles_path,
        Some(&member.token),
        Some(json!({ "name": "Mods" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(json["error"], "Only the owner can change roles.");

    let (status, json) = send(
        &state,
        "POST",
        &roles_path,
        Some(&owner.token),
        Some(json!({ "name": "   " })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Give the role a name.");
    let (status, json) = send(
        &state,
        "POST",
        &roles_path,
        Some(&owner.token),
        Some(json!({ "name": "Mods", "permissions": "sendMessages" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "A made role cannot have that value.");
    let (status, json) = send(
        &state,
        "POST",
        &roles_path,
        Some(&owner.token),
        Some(json!({ "name": "Mods", "permissions": ["manageGuild"] })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "A made role cannot have “manageGuild”.");

    let (status, json) = send(
        &state,
        "POST",
        &roles_path,
        Some(&owner.token),
        Some(json!({
            "name": " Mods ",
            "color": "#ABCDEF",
            "permissions": ["sendMessages", "manageMessages", "sendMessages"],
            "hoist": true
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    let role = json["role"].clone();
    assert!(Uuid::parse_str(role["id"].as_str().unwrap()).is_ok());
    assert_eq!(role["name"], "Mods");
    assert_eq!(role["color"], "#abcdef");
    assert_eq!(
        role["permissions"],
        json!(["sendMessages", "manageMessages"])
    );
    assert_eq!(role["position"], 110);
    assert_eq!(role["hoist"], true);
    assert_eq!(role["memberCount"], 0);
    let role_one = role["id"].as_str().unwrap().to_string();

    let (status, json) = send(
        &state,
        "POST",
        &roles_path,
        Some(&owner.token),
        Some(json!({ "name": "Helpers", "color": "blue", "hoist": "yes" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    assert_eq!(json["role"]["color"], "#9aa4b2");
    assert_eq!(json["role"]["position"], 120);
    assert_eq!(json["role"]["hoist"], false);
    let role_two = json["role"]["id"].as_str().unwrap().to_string();

    let order_path = format!("{roles_path}/order");
    let (status, json) = send(
        &state,
        "PUT",
        &order_path,
        Some(&owner.token),
        Some(json!({ "ids": "nope" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Send the role order.");
    let (status, json) = send(
        &state,
        "PUT",
        &order_path,
        Some(&owner.token),
        Some(json!({ "ids": [role_one] })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Send every made role once.");
    let (status, json) = send(
        &state,
        "PUT",
        &order_path,
        Some(&owner.token),
        Some(json!({ "ids": [role_two, role_one, role_two] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json, json!({ "ok": true, "ids": [role_two, role_one] }));
    let positions: Vec<(String, i32)> = sqlx::query_as(
        "SELECT id, position FROM guild_roles WHERE guild_id = $1 ORDER BY position DESC",
    )
    .bind(&guild_id)
    .fetch_all(&pool)
    .await
    .expect("role positions");
    assert_eq!(
        positions,
        vec![(role_two.clone(), 20), (role_one.clone(), 10)]
    );
    let (status, json) = send(&state, "GET", &roles_path, Some(&owner.token), None).await;
    assert_eq!(status, StatusCode::OK);
    let ids: Vec<&str> = json["roles"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, vec!["owner", "admin", "member", &role_two, &role_one]);

    let missing = Uuid::new_v4().to_string();
    let (status, json) = send(
        &state,
        "PATCH",
        &format!("{roles_path}/{missing}"),
        Some(&owner.token),
        Some(json!({ "name": "Staff" })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "That role is not in this server.");

    let (status, json) = send(
        &state,
        "PATCH",
        &format!("{roles_path}/{role_one}"),
        Some(&owner.token),
        Some(json!({ "name": null })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Give the role a name.");
    let (status, json) = send(
        &state,
        "PATCH",
        &format!("{roles_path}/{role_one}"),
        Some(&owner.token),
        Some(json!({
            "name": " Crew ",
            "color": "bad",
            "permissions": ["addReactions"]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(
        json["role"],
        json!({
            "id": role_one,
            "name": "Crew",
            "color": "#9aa4b2",
            "permissions": ["addReactions"],
            "position": 10,
            "hoist": true,
            "memberCount": 0,
        })
    );
    let (status, json) = send(
        &state,
        "PATCH",
        &format!("{roles_path}/{role_two}"),
        Some(&owner.token),
        Some(json!({ "hoist": true, "permissions": ["createPolls"] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["role"]["hoist"], true);
    assert_eq!(json["role"]["permissions"], json!(["createPolls"]));
    let (status, json) = send(
        &state,
        "PATCH",
        &format!("{roles_path}/{role_two}"),
        Some(&owner.token),
        Some(json!({ "name": "Helpers Two" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    // Omitting permissions keeps the stored bits, re-read as names.
    assert_eq!(json["role"]["permissions"], json!(["createPolls"]));
    assert_eq!(json["role"]["hoist"], true);

    let member_roles_path = format!("/api/guilds/{guild_id}/members/{}/roles", member.id);
    let (status, json) = send(
        &state,
        "PUT",
        &member_roles_path,
        Some(&member.token),
        Some(json!({ "roleIds": [role_one] })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(json["error"], "Only the owner can change roles.");
    let outsider_path = format!("/api/guilds/{guild_id}/members/{}/roles", outsider.id);
    let (status, json) = send(
        &state,
        "PUT",
        &outsider_path,
        Some(&owner.token),
        Some(json!({ "roleIds": [role_one] })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "That person is not in this server.");
    let (status, json) = send(
        &state,
        "PUT",
        &member_roles_path,
        Some(&owner.token),
        Some(json!({ "roleIds": role_one })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Send a list of role ids.");
    let too_many: Vec<String> = (0..21).map(|_| Uuid::new_v4().to_string()).collect();
    let (status, json) = send(
        &state,
        "PUT",
        &member_roles_path,
        Some(&owner.token),
        Some(json!({ "roleIds": too_many })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Too many roles for one person.");
    let bot_path = format!("/api/guilds/{guild_id}/members/{}/roles", bot.id);
    let (status, json) = send(
        &state,
        "PUT",
        &bot_path,
        Some(&owner.token),
        Some(json!({ "roleIds": [role_one] })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "A bot cannot be given a role.");
    let (status, json) = send(
        &state,
        "PUT",
        &member_roles_path,
        Some(&owner.token),
        Some(json!({ "roleIds": [missing] })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "That role is not in this server.");
    let (status, json) = send(
        &state,
        "PUT",
        &member_roles_path,
        Some(&owner.token),
        Some(json!({ "roleIds": [role_one, role_two, role_one] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json, json!({ "ok": true, "roleIds": [role_one, role_two] }));
    let assigned: Vec<String> = sqlx::query_scalar(
        "SELECT role_id FROM guild_member_roles WHERE guild_id = $1 AND user_id = $2 ORDER BY role_id",
    )
    .bind(&guild_id)
    .bind(&member.id)
    .fetch_all(&pool)
    .await
    .expect("member roles");
    assert_eq!(assigned.len(), 2);
    let (status, json) = send(&state, "GET", &roles_path, Some(&owner.token), None).await;
    assert_eq!(status, StatusCode::OK);
    let listed = json["roles"].as_array().unwrap();
    let one = listed
        .iter()
        .find(|entry| entry["id"] == role_one.as_str())
        .unwrap();
    assert_eq!(one["memberCount"], 1);
    let two = listed
        .iter()
        .find(|entry| entry["id"] == role_two.as_str())
        .unwrap();
    assert_eq!(two["memberCount"], 1);

    let (status, json) = send(
        &state,
        "DELETE",
        &format!("{roles_path}/{missing}"),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "That role is not in this server.");
    let (status, json) = send(
        &state,
        "DELETE",
        &format!("{roles_path}/{role_one}"),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, json!({ "ok": true }));
    let left: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM guild_member_roles WHERE guild_id = $1 AND role_id = $2",
    )
    .bind(&guild_id)
    .bind(&role_one)
    .fetch_one(&pool)
    .await
    .expect("role assignments");
    assert_eq!(left, 0);

    // A server holds at most twenty made roles.
    for index in 0..19 {
        sqlx::query(
            "INSERT INTO guild_roles
               (id, guild_id, name, color, permissions, position, hoist, created_at)
             VALUES ($1, $2, $3, '#9aa4b2', 0, $4, false, $5)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&guild_id)
        .bind(format!("Extra {index}"))
        .bind(200 + index)
        .bind(now_ms())
        .execute(&pool)
        .await
        .expect("insert role");
    }
    let (status, json) = send(
        &state,
        "POST",
        &roles_path,
        Some(&owner.token),
        Some(json!({ "name": "One More" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "A server can have 20 made roles.");

    let actions: Vec<String> = sqlx::query_scalar(
        "SELECT action FROM guild_audit WHERE guild_id = $1 ORDER BY created_at, action",
    )
    .bind(&guild_id)
    .fetch_all(&pool)
    .await
    .expect("audit actions");
    for action in [
        "role_create",
        "role_order",
        "role_edit",
        "roles_update",
        "role_delete",
    ] {
        assert!(
            actions.iter().any(|entry| entry == action),
            "missing audit action {action}: {actions:?}"
        );
    }
    let order_note: Option<String> = sqlx::query_scalar(
        "SELECT note FROM guild_audit WHERE guild_id = $1 AND action = 'role_order'",
    )
    .bind(&guild_id)
    .fetch_optional(&pool)
    .await
    .expect("role order audit");
    assert_eq!(order_note.as_deref(), Some("2 made roles"));

    cleanup(&pool, &[&owner, &member, &bot, &outsider]).await;
}

#[tokio::test]
async fn category_channel_and_override_routes_follow_node_rules() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let owner = seed_user(&pool, false).await;
    let member = seed_user(&pool, false).await;
    let outsider = seed_user(&pool, false).await;
    let state = AppState::new("test", Some(pool.clone()), None);
    let guild = create_guild(&state, &owner.token, "Channel Server").await;
    let guild_id = guild["id"].as_str().unwrap().to_string();
    add_member(&pool, &guild_id, &member.id, "member").await;

    let categories_path = format!("/api/guilds/{guild_id}/categories");
    let (status, _) = send(&state, "POST", &categories_path, None, Some(json!({}))).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, json) = send(
        &state,
        "POST",
        &categories_path,
        Some(&member.token),
        Some(json!({ "name": "Text" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(json["error"], "Only admins can change channels.");
    let (status, json) = send(
        &state,
        "POST",
        &categories_path,
        Some(&owner.token),
        Some(json!({ "name": "   " })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Give the category a name.");
    let (status, json) = send(
        &state,
        "POST",
        &categories_path,
        Some(&owner.token),
        Some(json!({ "name": "  Text  " })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    let category_id = json["category"]["id"].as_str().unwrap().to_string();
    assert_eq!(
        json["category"],
        json!({ "id": category_id, "name": "Text", "position": 1 })
    );
    let (status, json) = send(
        &state,
        "POST",
        &categories_path,
        Some(&owner.token),
        Some(json!({ "name": "Later" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    assert_eq!(json["category"]["position"], 2);

    let (status, json) = send(
        &state,
        "PATCH",
        &format!("/api/categories/{category_id}"),
        Some(&owner.token),
        Some(json!({ "name": "Voice", "position": 3.9 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(
        json["category"],
        json!({ "id": category_id, "name": "Voice", "position": 3 })
    );
    let (status, json) = send(
        &state,
        "PATCH",
        &format!("/api/categories/{category_id}"),
        Some(&owner.token),
        Some(json!({ "name": "  ", "position": -1 })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Give the category a name.");
    let (status, json) = send(
        &state,
        "PATCH",
        &format!("/api/categories/{category_id}"),
        Some(&owner.token),
        Some(json!({ "position": "bad" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["category"]["position"], 3);
    let (status, json) = send(
        &state,
        "PATCH",
        &format!("/api/categories/{}", Uuid::new_v4()),
        Some(&owner.token),
        Some(json!({ "name": "Nope" })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "Category not found.");

    let channels_path = format!("/api/guilds/{guild_id}/channels");
    let (status, json) = send(
        &state,
        "POST",
        &channels_path,
        Some(&member.token),
        Some(json!({ "name": "chat" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(json["error"], "Only admins can change channels.");
    let (status, json) = send(
        &state,
        "POST",
        &channels_path,
        Some(&owner.token),
        Some(json!({ "name": "!!!" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Channel needs a name.");

    let (status, json) = send(
        &state,
        "POST",
        &channels_path,
        Some(&owner.token),
        Some(json!({
            "name": "  Chat  Room! ",
            "categoryId": category_id,
            "forumTags": ["ignored"]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    assert_eq!(
        json["channel"],
        json!({
            "id": json["channel"]["id"],
            "name": "chat-room",
            "type": "text",
            "topic": "",
            "categoryId": category_id,
            "forumTags": [],
            "position": 3,
        })
    );
    let chat_id = json["channel"]["id"].as_str().unwrap().to_string();
    assert!(Uuid::parse_str(&chat_id).is_ok());

    let (status, json) = send(
        &state,
        "POST",
        &channels_path,
        Some(&owner.token),
        Some(json!({ "name": "  Gaming  Voice ", "type": "voice" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    assert_eq!(json["channel"]["name"], "Gaming Voice");
    assert_eq!(json["channel"]["type"], "voice");
    assert_eq!(json["channel"]["categoryId"], Value::Null);
    let voice_id = json["channel"]["id"].as_str().unwrap().to_string();

    let (status, json) = send(
        &state,
        "POST",
        &channels_path,
        Some(&owner.token),
        Some(json!({ "name": "Stage One", "type": "stage" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    assert_eq!(json["channel"]["type"], "stage");

    let (status, json) = send(
        &state,
        "POST",
        &channels_path,
        Some(&owner.token),
        Some(json!({
            "name": "Help Forum",
            "type": "forum",
            "forumTags": ["Help", "help", " News "]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    assert_eq!(json["channel"]["type"], "forum");
    assert_eq!(json["channel"]["forumTags"], json!(["Help", "News"]));
    let forum_id = json["channel"]["id"].as_str().unwrap().to_string();
    let (status, json) = send(
        &state,
        "POST",
        &channels_path,
        Some(&owner.token),
        Some(json!({ "name": "Bad Forum", "type": "forum", "forumTags": "Help" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Send a list of tags.");
    let (status, json) = send(
        &state,
        "POST",
        &channels_path,
        Some(&owner.token),
        Some(json!({ "name": "Long Tag", "type": "forum", "forumTags": ["a".repeat(25)] })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Tags must be 24 characters or fewer.");
    let (status, json) = send(
        &state,
        "POST",
        &channels_path,
        Some(&owner.token),
        Some(json!({ "name": "Bad Category", "categoryId": Uuid::new_v4().to_string() })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "That category is not here.");
    let (status, json) = send(
        &state,
        "POST",
        &channels_path,
        Some(&owner.token),
        Some(json!({ "name": "Loose", "categoryId": "not-a-uuid" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    assert_eq!(json["channel"]["categoryId"], Value::Null);

    let (status, json) = send(
        &state,
        "PATCH",
        &format!("/api/channels/{chat_id}"),
        Some(&member.token),
        Some(json!({ "name": "No" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(json["error"], "Only admins can change channels.");
    let (status, json) = send(
        &state,
        "PATCH",
        &format!("/api/channels/{}", Uuid::new_v4()),
        Some(&owner.token),
        Some(json!({ "name": "Nope" })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "Channel not found.");
    let (status, json) = send(
        &state,
        "PATCH",
        &format!("/api/channels/{chat_id}"),
        Some(&owner.token),
        Some(json!({ "name": 5 })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Channel needs a name.");

    // Name and topic save before the forum tag check fails, like Node.
    let (status, json) = send(
        &state,
        "PATCH",
        &format!("/api/channels/{chat_id}"),
        Some(&owner.token),
        Some(json!({ "name": "New Chat", "topic": "  Topic  here  ", "forumTags": [] })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Only forums have post tags.");
    let row: (String, Option<String>) =
        sqlx::query_as("SELECT name, topic FROM channels WHERE id = $1")
            .bind(&chat_id)
            .fetch_one(&pool)
            .await
            .expect("channel row");
    assert_eq!(
        row,
        ("new-chat".to_string(), Some("Topic here".to_string()))
    );

    let (status, json) = send(
        &state,
        "PATCH",
        &format!("/api/channels/{forum_id}"),
        Some(&owner.token),
        Some(json!({
            "name": "Forum Two",
            "topic": " Notes ",
            "forumTags": ["A", "B", "a"]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["channel"]["name"], "forum-two");
    assert_eq!(json["channel"]["topic"], "Notes");
    assert_eq!(json["channel"]["forumTags"], json!(["A", "B"]));
    let (status, json) = send(
        &state,
        "PATCH",
        &format!("/api/channels/{forum_id}"),
        Some(&owner.token),
        Some(json!({ "forumTags": null })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["channel"]["forumTags"], json!([]));

    let (status, json) = send(
        &state,
        "PATCH",
        &format!("/api/channels/{chat_id}"),
        Some(&owner.token),
        Some(json!({ "categoryId": "bad" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "That category is not valid.");
    let (status, json) = send(
        &state,
        "PATCH",
        &format!("/api/channels/{chat_id}"),
        Some(&owner.token),
        Some(json!({ "categoryId": Uuid::new_v4().to_string() })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "That category is not here.");
    let (status, json) = send(
        &state,
        "PATCH",
        &format!("/api/channels/{chat_id}"),
        Some(&owner.token),
        Some(json!({ "categoryId": null })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["channel"]["categoryId"], Value::Null);

    // Channel permission overrides.
    let permissions_path = format!("/api/channels/{chat_id}/permissions");
    let (status, json) = send(&state, "GET", &permissions_path, Some(&member.token), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["overrides"], json!([]));
    assert_eq!(
        json["me"],
        json!({
            "bits": 1159,
            "permissions": ["sendMessages", "addReactions", "createInvites", "viewChannel", "createPolls"]
        })
    );
    let (status, json) = send(
        &state,
        "GET",
        &permissions_path,
        Some(&outsider.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "Channel not found.");

    let (status, json) = send(
        &state,
        "PUT",
        &permissions_path,
        Some(&member.token),
        Some(json!({ "roleId": "member", "allow": [] })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(json["error"], "Only admins can change channels.");
    let (status, json) = send(
        &state,
        "PUT",
        &permissions_path,
        Some(&owner.token),
        Some(json!({ "roleId": "admin", "allow": [] })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Admins always keep access to every channel.");
    let (status, json) = send(
        &state,
        "PUT",
        &permissions_path,
        Some(&owner.token),
        Some(json!({ "roleId": "missing-role", "allow": [] })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "That role is not in this server.");

    let override_role = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO guild_roles
           (id, guild_id, name, color, permissions, position, hoist, created_at)
         VALUES ($1, $2, 'Readers', '#9aa4b2', 0, 110, false, $3)",
    )
    .bind(&override_role)
    .bind(&guild_id)
    .bind(now_ms())
    .execute(&pool)
    .await
    .expect("insert override role");
    let (status, json) = send(
        &state,
        "PUT",
        &permissions_path,
        Some(&owner.token),
        Some(json!({
            "roleId": override_role,
            "allow": ["sendMessages", "manageGuild", "sendMessages"],
            "deny": ["viewChannel", "bogus"]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(
        json["override"],
        json!({
            "roleId": override_role,
            "allow": ["sendMessages", "sendMessages"],
            "deny": ["viewChannel"],
        })
    );
    let saved: (i32, i32) = sqlx::query_as(
        "SELECT allow, deny FROM channel_overrides WHERE channel_id = $1 AND role_id = $2",
    )
    .bind(&chat_id)
    .bind(&override_role)
    .fetch_one(&pool)
    .await
    .expect("override row");
    assert_eq!(saved, (1, 128));
    let (status, json) = send(&state, "GET", &permissions_path, Some(&member.token), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        json["overrides"],
        json!([{ "roleId": override_role, "allow": ["sendMessages"], "deny": ["viewChannel"] }])
    );
    // Give the member the role: the made-role override removes viewChannel.
    sqlx::query("INSERT INTO guild_member_roles (guild_id, user_id, role_id) VALUES ($1, $2, $3)")
        .bind(&guild_id)
        .bind(&member.id)
        .bind(&override_role)
        .execute(&pool)
        .await
        .expect("assign role");
    let (status, json) = send(&state, "GET", &permissions_path, Some(&member.token), None).await;
    // The channel is now hidden, so the view check answers like a missing one.
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "Channel not found.");

    // Clearing an override with empty lists removes the row.
    let (status, json) = send(
        &state,
        "PUT",
        &permissions_path,
        Some(&owner.token),
        Some(json!({ "roleId": "member", "allow": [], "deny": [] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(
        json["override"],
        json!({ "roleId": "member", "allow": [], "deny": [] })
    );
    let (status, json) = send(
        &state,
        "PUT",
        &permissions_path,
        Some(&owner.token),
        Some(json!({ "roleId": override_role, "allow": [], "deny": [] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    let cleared: Option<(i32, i32)> = sqlx::query_as(
        "SELECT allow, deny FROM channel_overrides WHERE channel_id = $1 AND role_id = $2",
    )
    .bind(&chat_id)
    .bind(&override_role)
    .fetch_optional(&pool)
    .await
    .expect("override lookup");
    assert!(cleared.is_none());

    // Deleting a category clears its channel links.
    sqlx::query("UPDATE channels SET category_id = $1 WHERE id = $2")
        .bind(&category_id)
        .bind(&chat_id)
        .execute(&pool)
        .await
        .expect("restore category link");
    let (status, json) = send(
        &state,
        "DELETE",
        &format!("/api/categories/{category_id}"),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, json!({ "ok": true }));
    let linked: Option<String> =
        sqlx::query_scalar("SELECT category_id FROM channels WHERE id = $1")
            .bind(&chat_id)
            .fetch_one(&pool)
            .await
            .expect("channel category");
    assert!(linked.is_none());

    // Deleting a channel moves events that pointed at it to a plain note.
    let event_id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO guild_events
           (id, guild_id, channel_id, created_by, title, description, location, starts_at, ends_at, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'Game night', '', '', 1000, 2000, 1000, 1000)",
    )
    .bind(&event_id)
    .bind(&guild_id)
    .bind(&voice_id)
    .bind(&owner.id)
    .execute(&pool)
    .await
    .expect("insert event");
    let (status, json) = send(
        &state,
        "DELETE",
        &format!("/api/channels/{voice_id}"),
        Some(&member.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(json["error"], "Only admins can change channels.");
    let (status, json) = send(
        &state,
        "DELETE",
        &format!("/api/channels/{voice_id}"),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, json!({ "ok": true }));
    let moved: (Option<String>, String) =
        sqlx::query_as("SELECT channel_id, location FROM guild_events WHERE id = $1")
            .bind(&event_id)
            .fetch_one(&pool)
            .await
            .expect("event lookup");
    assert_eq!(moved, (None, "Removed channel".to_string()));

    // The last text channel stays.
    let text_ids: Vec<String> = sqlx::query_scalar(
        "SELECT id FROM channels WHERE guild_id = $1 AND type = 'text' AND id <> $2",
    )
    .bind(&guild_id)
    .bind(&chat_id)
    .fetch_all(&pool)
    .await
    .expect("text channels");
    for id in &text_ids {
        let (status, json) = send(
            &state,
            "DELETE",
            &format!("/api/channels/{id}"),
            Some(&owner.token),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{json}");
    }
    let (status, json) = send(
        &state,
        "DELETE",
        &format!("/api/channels/{chat_id}"),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Keep at least one text channel.");

    // The owner's two-factor rule blocks an admin without two-factor.
    let admin = seed_user(&pool, false).await;
    add_member(&pool, &guild_id, &admin.id, "admin").await;
    let (status, _) = send(
        &state,
        "PATCH",
        &format!("/api/guilds/{guild_id}/admin-2fa"),
        Some(&owner.token),
        Some(json!({ "require": true })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, json) = send(
        &state,
        "POST",
        &channels_path,
        Some(&admin.token),
        Some(json!({ "name": "blocked" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(
        json["error"],
        "This server asks admins to turn on two-factor sign-in first. Account, then Security."
    );
    sqlx::query("UPDATE users SET totp_enabled = TRUE WHERE id = $1")
        .bind(&admin.id)
        .execute(&pool)
        .await
        .expect("enable totp");
    let (status, json) = send(
        &state,
        "POST",
        &channels_path,
        Some(&admin.token),
        Some(json!({ "name": "allowed" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");

    let actions: Vec<String> =
        sqlx::query_scalar("SELECT action FROM guild_audit WHERE guild_id = $1")
            .bind(&guild_id)
            .fetch_all(&pool)
            .await
            .expect("audit actions");
    for action in ["channel_create", "channel_delete"] {
        assert!(actions.iter().any(|entry| entry == action), "{actions:?}");
    }

    cleanup(&pool, &[&owner, &member, &outsider, &admin]).await;
}
