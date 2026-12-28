use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{header, HeaderMap, Request, StatusCode};
use cove_server::{app, AppState};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use sqlx::postgres::{PgPool, PgPoolOptions};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
use tower::ServiceExt;
use uuid::Uuid;

static COUNTER: AtomicU64 = AtomicU64::new(0);

fn unique_suffix() -> String {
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
        eprintln!("DATABASE_URL is not set; skipping profile database test");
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

struct Seeded {
    id: String,
    token: String,
}

async fn seed_user(pool: &PgPool) -> Seeded {
    let suffix = unique_suffix();
    let id = format!("rust-profile-{suffix}");
    let token = format!("profile-token-{suffix}");
    let now = now_ms();
    sqlx::query(
        "INSERT INTO users
           (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
         VALUES ($1, $2, 'Original Name', 'x', '#112233', '4321', 'online', $3)",
    )
    .bind(&id)
    .bind(format!(
        "prof{}",
        &Uuid::new_v4().simple().to_string()[..12]
    ))
    .bind(now)
    .execute(pool)
    .await
    .expect("insert profile user");
    sqlx::query(
        "INSERT INTO sessions (token, user_id, created_at, device, last_seen_at)
         VALUES ($1, $2, $3, 'Test device', $4)",
    )
    .bind(&token)
    .bind(&id)
    .bind(now)
    .bind(now + 60_000)
    .execute(pool)
    .await
    .expect("insert profile session");
    Seeded { id, token }
}

async fn seed_media(pool: &PgPool, owner_id: &str, kind: &str, url: Option<&str>) -> String {
    let id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO media (id, owner_id, kind, mime, bytes, url, size, created_at)
         VALUES ($1, $2, $3, 'image/png', NULL, $4, 10, $5)",
    )
    .bind(&id)
    .bind(owner_id)
    .bind(kind)
    .bind(url)
    .bind(now_ms())
    .execute(pool)
    .await
    .expect("insert media");
    id
}

async fn seed_guild(pool: &PgPool, owner_id: &str, member_id: Option<&str>) -> String {
    let id = Uuid::new_v4().to_string();
    let now = now_ms();
    sqlx::query(
        "INSERT INTO guilds (id, name, icon_color, owner_id, created_at)
         VALUES ($1, 'Profile Guild', '#112233', $2, $3)",
    )
    .bind(&id)
    .bind(owner_id)
    .bind(now)
    .execute(pool)
    .await
    .expect("insert guild");
    if let Some(member) = member_id {
        sqlx::query(
            "INSERT INTO guild_members (guild_id, user_id, role, joined_at)
             VALUES ($1, $2, 'member', $3)",
        )
        .bind(&id)
        .bind(member)
        .bind(now)
        .execute(pool)
        .await
        .expect("insert guild member");
    }
    id
}

async fn request(
    state: AppState,
    method: &str,
    uri: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, HeaderMap, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .extension(ConnectInfo(SocketAddr::from(([203, 0, 113, 93], 40_000))));
    if body.is_some() {
        builder = builder.header(header::CONTENT_TYPE, "application/json");
    }
    let cookie = token.map(|token| format!("cove_session={token}"));
    if let Some(cookie) = cookie.as_deref() {
        builder = builder.header(header::COOKIE, cookie);
    }
    let body = match body {
        Some(body) => Body::from(body.to_string()),
        None => Body::empty(),
    };
    let response = app(state)
        .oneshot(builder.body(body).expect("request builds"))
        .await
        .expect("router answers");
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = response
        .into_body()
        .collect()
        .await
        .expect("body reads")
        .to_bytes();
    let json = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, headers, json)
}

async fn patch(state: AppState, token: Option<&str>, body: Value) -> (StatusCode, Value) {
    let (status, _, json) = request(state, "PATCH", "/api/me", token, Some(body)).await;
    (status, json)
}

async fn put(state: AppState, uri: &str, token: Option<&str>, body: Value) -> (StatusCode, Value) {
    let (status, _, json) = request(state, "PUT", uri, token, Some(body)).await;
    (status, json)
}

async fn cleanup(pool: &PgPool, ids: &[String]) {
    for id in ids {
        let _ = sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(id)
            .execute(pool)
            .await;
    }
}

#[tokio::test]
async fn profile_patch_updates_fields_custom_status_and_media() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let state = AppState::new("test", Some(pool.clone()), None);
    let user = seed_user(&pool).await;
    let other = seed_user(&pool).await;
    let cookie = Some(user.token.as_str());

    let avatar = seed_media(&pool, &user.id, "avatar", None).await;
    let banner = seed_media(&pool, &user.id, "banner", None).await;
    let background_one = seed_media(&pool, &user.id, "background", None).await;
    let background_two = seed_media(&pool, &user.id, "background", None).await;
    let wrong_kind = seed_media(&pool, &user.id, "banner", None).await;
    let other_avatar = seed_media(&pool, &other.id, "avatar", None).await;

    let (status, json) = patch(state.clone(), None, json!({"status": "dnd"})).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json["error"], "You are signed out.");

    let (status, json) = patch(state.clone(), cookie, json!({"displayName": "a"})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Display name must be at least 2 characters.");
    let stored_name: String = sqlx::query_scalar("SELECT display_name FROM users WHERE id = $1")
        .bind(&user.id)
        .fetch_one(&pool)
        .await
        .expect("display name");
    assert_eq!(stored_name, "Original Name");

    let (status, json) = patch(state.clone(), cookie, json!({"displayName": "nazi"})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        json["error"],
        "That display name is not allowed. Pick another one."
    );

    let (status, json) = patch(
        state.clone(),
        cookie,
        json!({"status": "away", "accent": "#000000", "bio": 42}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body: {json}");
    assert_eq!(json["user"]["status"], "online");
    assert_eq!(json["user"]["accent"], Value::Null);
    assert_eq!(json["user"]["bio"], Value::Null);
    assert_eq!(json["user"]["displayName"], "Original Name");

    let (status, json) = patch(
        state.clone(),
        cookie,
        json!({
            "displayName": "  New   Name  ",
            "status": "dnd",
            "accent": "#7c9cff",
            "bio": "  line one\n\t line two  ",
            "customStatusText": "  Heads\n down  ",
            "customStatusEmoji": " 🎧 ",
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body: {json}");
    let profile = &json["user"];
    assert_eq!(profile["displayName"], "New Name");
    assert_eq!(profile["status"], "dnd");
    assert_eq!(profile["accent"], "#7c9cff");
    assert_eq!(profile["bio"], "line one line two");
    assert_eq!(
        profile["customStatus"],
        json!({"text": "Heads down", "emoji": "🎧"})
    );
    let (display_name, status_value, accent, bio, status_text, status_emoji): (
        String,
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
    ) = sqlx::query_as(
        "SELECT display_name, status, accent, bio, custom_status_text, custom_status_emoji
         FROM users WHERE id = $1",
    )
    .bind(&user.id)
    .fetch_one(&pool)
    .await
    .expect("profile row");
    assert_eq!(display_name, "New Name");
    assert_eq!(status_value, "dnd");
    assert_eq!(accent.as_deref(), Some("#7c9cff"));
    assert_eq!(bio.as_deref(), Some("line one line two"));
    assert_eq!(status_text.as_deref(), Some("Heads down"));
    assert_eq!(status_emoji.as_deref(), Some("🎧"));

    let (status, json) = patch(state.clone(), cookie, json!({"customStatusEmoji": "🔥"})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        json["user"]["customStatus"],
        json!({"text": "Heads down", "emoji": "🔥"})
    );

    let (status, json) = patch(state.clone(), cookie, json!({"customStatusText": null})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        json["user"]["customStatus"],
        json!({"text": "", "emoji": "🔥"})
    );

    let (status, json) = patch(
        state.clone(),
        cookie,
        json!({"customStatusText": "", "customStatusEmoji": ""}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["user"]["customStatus"], Value::Null);

    let (status, json) = patch(state.clone(), cookie, json!({"avatarMediaId": "bad"})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "That image is not valid.");

    let (status, json) = patch(
        state.clone(),
        cookie,
        json!({"avatarMediaId": other_avatar}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "That image is not yours.");

    let (status, json) = patch(state.clone(), cookie, json!({"avatarMediaId": wrong_kind})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "That picture is not for this spot.");

    let (status, _) = patch(
        state.clone(),
        cookie,
        json!({
            "displayName": "Partial Name",
            "status": "idle",
            "avatarMediaId": other_avatar,
        }),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (stored_name, stored_status): (String, String) =
        sqlx::query_as("SELECT display_name, status FROM users WHERE id = $1")
            .bind(&user.id)
            .fetch_one(&pool)
            .await
            .expect("partial profile update");
    assert_eq!(stored_name, "Partial Name");
    assert_eq!(stored_status, "idle");

    let (status, json) = patch(
        state.clone(),
        cookie,
        json!({
            "avatarMediaId": avatar,
            "bannerMediaId": banner,
            "backgroundMediaId": background_one,
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body: {json}");
    assert_eq!(
        json["user"]["avatarUrl"],
        json!(format!("/api/media/{avatar}"))
    );
    assert_eq!(
        json["user"]["bannerUrl"],
        json!(format!("/api/media/{banner}"))
    );
    assert_eq!(
        json["user"]["backgroundUrl"],
        json!(format!("/api/media/{background_one}"))
    );

    let (status, _) = patch(
        state.clone(),
        cookie,
        json!({"backgroundMediaId": background_one}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let kept: i64 = sqlx::query_scalar("SELECT count(*) FROM media WHERE id = $1")
        .bind(&background_one)
        .fetch_one(&pool)
        .await
        .expect("same background kept");
    assert_eq!(kept, 1);

    let (status, json) = patch(
        state.clone(),
        cookie,
        json!({"backgroundMediaId": background_two}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body: {json}");
    assert_eq!(
        json["user"]["backgroundUrl"],
        json!(format!("/api/media/{background_two}"))
    );
    let removed: i64 = sqlx::query_scalar("SELECT count(*) FROM media WHERE id = $1")
        .bind(&background_one)
        .fetch_one(&pool)
        .await
        .expect("replaced background removed");
    assert_eq!(removed, 0);

    let (status, json) = patch(state.clone(), cookie, json!({"backgroundMediaId": null})).await;
    assert_eq!(status, StatusCode::OK, "body: {json}");
    assert_eq!(json["user"]["backgroundUrl"], Value::Null);
    let removed: i64 = sqlx::query_scalar("SELECT count(*) FROM media WHERE id = $1")
        .bind(&background_two)
        .fetch_one(&pool)
        .await
        .expect("cleared background removed");
    assert_eq!(removed, 0);

    let (status, json) = patch(state.clone(), cookie, json!({"avatarMediaId": ""})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["user"]["avatarUrl"], Value::Null);

    let (status, json) = patch(state.clone(), cookie, json!({"bannerMediaId": 123})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "That image is not valid.");

    cleanup(&pool, &[user.id, other.id]).await;
}

#[tokio::test]
async fn appearance_and_server_layout_validate_and_store() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let state = AppState::new("test", Some(pool.clone()), None);
    let user = seed_user(&pool).await;
    let other = seed_user(&pool).await;
    let cookie = Some(user.token.as_str());
    let guild_one = seed_guild(&pool, &user.id, Some(&user.id)).await;
    let guild_two = seed_guild(&pool, &user.id, Some(&user.id)).await;
    let guild_three = seed_guild(&pool, &user.id, None).await;
    let guild_four = seed_guild(&pool, &user.id, Some(&user.id)).await;

    let (status, json) = put(
        state.clone(),
        "/api/account/appearance",
        None,
        json!({"appearance": {"theme": "aurora"}}),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json["error"], "You are signed out.");
    let (status, json) = put(
        state.clone(),
        "/api/account/server-layout",
        None,
        json!({"serverLayout": {"items": []}}),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json["error"], "You are signed out.");

    for bad in [
        json!({}),
        json!({"appearance": null}),
        json!({"appearance": []}),
        json!({"appearance": "bad json"}),
    ] {
        let (status, json) = put(state.clone(), "/api/account/appearance", cookie, bad).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(json["error"], "That theme is not valid.");
    }

    let (status, json) = put(
        state.clone(),
        "/api/account/appearance",
        cookie,
        json!({
            "appearance": {
                "theme": "aurora",
                "customUrl": "https://Example.COM/Backdrop?x=1",
                "dim": 38.6,
            }
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body: {json}");
    assert_eq!(
        json,
        json!({"appearance": {
            "theme": "aurora",
            "icon": null,
            "customUrl": "https://example.com/Backdrop?x=1",
            "dim": 39,
        }})
    );
    let stored: Option<String> = sqlx::query_scalar("SELECT appearance FROM users WHERE id = $1")
        .bind(&user.id)
        .fetch_one(&pool)
        .await
        .expect("stored appearance");
    assert_eq!(
        stored.as_deref(),
        Some(
            r#"{"theme":"aurora","icon":null,"customUrl":"https://example.com/Backdrop?x=1","dim":39}"#
        )
    );

    let media_url = format!("/api/media/{}", Uuid::new_v4());
    let (status, json) = put(
        state.clone(),
        "/api/account/appearance",
        cookie,
        json!({
            "appearance": {
                "theme": "not-a-theme",
                "customUrl": media_url,
                "dim": "42.4",
            }
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        json["appearance"],
        json!({"theme": "midnight", "icon": null, "customUrl": media_url, "dim": 42})
    );
    let (status, json) = put(
        state.clone(),
        "/api/account/appearance",
        cookie,
        json!({"appearance": {"theme": "space", "customUrl": "http://x.test", "dim": null}}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        json["appearance"],
        json!({"theme": "space", "icon": null, "customUrl": "", "dim": 0})
    );
    let (status, json) = put(
        state.clone(),
        "/api/account/appearance",
        cookie,
        json!({"appearance": {"theme": "glass", "dim": "bad"}}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["appearance"]["dim"], 38);

    for bad in [
        json!({}),
        json!({"serverLayout": null}),
        json!({"serverLayout": []}),
        json!({"serverLayout": {}}),
        json!({"serverLayout": "string"}),
    ] {
        let (status, json) = put(state.clone(), "/api/account/server-layout", cookie, bad).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(json["error"], "That server layout is not valid.");
    }

    let folder_id = Uuid::new_v4().to_string();
    let (status, json) = put(
        state.clone(),
        "/api/account/server-layout",
        cookie,
        json!({
            "serverLayout": {
                "items": [
                    {"type": "guild", "id": guild_one},
                    {"type": "guild", "id": guild_one},
                    {"type": "guild", "id": guild_three},
                    {"type": "guild", "id": "bad"},
                    {
                        "type": "folder",
                        "id": folder_id,
                        "name": "  Team\n\t Folder  ",
                        "color": "#ABCDEF",
                        "guildIds": [guild_two, guild_one, guild_three]
                    },
                    {
                        "type": "folder",
                        "id": folder_id,
                        "name": "",
                        "color": "blue",
                        "guildIds": [guild_four]
                    },
                    {"type": "folder", "id": "123e4567-e89b-12d3-a456-426614174005", "name": "Empty", "guildIds": []},
                    null,
                    "text"
                ]
            }
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body: {json}");
    let items = json["serverLayout"]["items"]
        .as_array()
        .expect("layout items");
    assert_eq!(items.len(), 3);
    assert_eq!(items[0], json!({"type": "guild", "id": guild_one}));
    assert_eq!(
        items[1],
        json!({
            "type": "folder",
            "id": folder_id,
            "name": "Team Folder",
            "color": "#abcdef",
            "guildIds": [guild_two],
        })
    );
    assert_eq!(items[2]["type"], "folder");
    assert_ne!(items[2]["id"], json!(folder_id));
    assert!(Uuid::parse_str(items[2]["id"].as_str().expect("new folder id")).is_ok());
    assert_eq!(items[2]["name"], "Folder");
    assert_eq!(items[2]["color"], "#5865f2");
    assert_eq!(items[2]["guildIds"], json!([guild_four]));
    let stored: Option<String> =
        sqlx::query_scalar("SELECT server_layout FROM users WHERE id = $1")
            .bind(&user.id)
            .fetch_one(&pool)
            .await
            .expect("stored server layout");
    let stored_value: Value =
        serde_json::from_str(stored.as_deref().expect("layout json")).expect("layout parse");
    assert_eq!(stored_value, json["serverLayout"]);

    cleanup(&pool, &[user.id, other.id]).await;
}
