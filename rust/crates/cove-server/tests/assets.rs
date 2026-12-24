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
        eprintln!("DATABASE_URL is not set; skipping asset tests");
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
    let username = format!("as{}", &suffix[..12]);
    let token = format!("asset-token-{suffix}");
    let at = now_ms();
    sqlx::query(
        "INSERT INTO users
           (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
         VALUES ($1, $2, 'Asset User', 'x', '#334455', '1234', 'online', $3)",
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

async fn media_count(pool: &PgPool, id: &str) -> i32 {
    sqlx::query_scalar("SELECT count(*)::int FROM media WHERE id = $1")
        .bind(id)
        .fetch_one(pool)
        .await
        .expect("media count")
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
async fn automod_and_server_assets_follow_node_rules() {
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
        Some(json!({ "name": "Asset Server" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    let guild_id = json["guild"]["id"].as_str().unwrap().to_string();
    sqlx::query(
        "INSERT INTO guild_members (guild_id, user_id, role, joined_at) VALUES ($1, $2, 'member', $3)",
    )
    .bind(&guild_id)
    .bind(&member.id)
    .bind(now_ms())
    .execute(&pool)
    .await
    .expect("insert member");
    let autmod = format!("/api/guilds/{guild_id}/automod");
    let emojis = format!("/api/guilds/{guild_id}/emojis");
    let stickers = format!("/api/guilds/{guild_id}/stickers");
    let sounds = format!("/api/guilds/{guild_id}/sounds");

    // AutoMod rules
    let (status, json) = send(
        &state,
        "POST",
        &autmod,
        Some(&member.token),
        Some(json!({ "name": "Nope", "kind": "link", "action": "block" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{json}");
    assert!(json["error"].is_string());
    let (status, json) = send(
        &state,
        "POST",
        &autmod,
        Some(&owner.token),
        Some(json!({ "name": "Bad words", "kind": "keyword", "words": ["Bad", "bad", " Worse "], "action": "block" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    assert_eq!(json["rule"]["words"], json!(["bad", "worse"]));
    assert_eq!(json["rule"]["threshold"], 5);
    assert_eq!(json["rule"]["enabled"], true);
    let rule_id = json["rule"]["id"].as_str().unwrap().to_string();
    let (status, json) = send(
        &state,
        "PATCH",
        &format!("{autmod}/{rule_id}"),
        Some(&owner.token),
        Some(json!({ "name": "Renamed rule", "action": "timeout", "timeoutMinutes": 1440 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["rule"]["name"], "Renamed rule");
    assert_eq!(json["rule"]["timeoutMinutes"], 1440);
    let (status, json) = send(&state, "GET", &autmod, Some(&owner.token), None).await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["rules"].as_array().unwrap().len(), 1);
    let (status, json) = send(
        &state,
        "DELETE",
        &format!("{autmod}/{rule_id}"),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["ok"], true);
    let (status, _) = send(
        &state,
        "DELETE",
        &format!("{autmod}/{rule_id}"),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let actions: Vec<String> = sqlx::query_scalar(
        "SELECT action FROM guild_audit WHERE guild_id = $1 ORDER BY created_at ASC",
    )
    .bind(&guild_id)
    .fetch_all(&pool)
    .await
    .expect("audit rows");
    assert_eq!(
        actions,
        vec![
            "automod_rule_create".to_string(),
            "automod_rule_update".to_string(),
            "automod_rule_delete".to_string()
        ]
    );

    // Emojis
    let wave_media = seed_media(&pool, &owner.id, "emoji", "image/png").await;
    let wave_id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO guild_emojis (id, guild_id, name, media_id, created_by, created_at, position)
         VALUES ($1, $2, 'wave', $3, $4, $5, 0)",
    )
    .bind(&wave_id)
    .bind(&guild_id)
    .bind(&wave_media)
    .bind(&owner.id)
    .bind(now_ms())
    .execute(&pool)
    .await
    .expect("insert emoji");
    let emoji_media = seed_media(&pool, &owner.id, "emoji", "image/png").await;
    let emoji_audio = seed_media(&pool, &owner.id, "emoji", "audio/mpeg").await;
    let (status, _) = send(
        &state,
        "POST",
        &emojis,
        Some(&owner.token),
        Some(json!({ "name": "party_time", "mediaId": emoji_audio })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, json) = send(
        &state,
        "POST",
        &emojis,
        Some(&owner.token),
        Some(json!({ "name": " Party_Time ", "mediaId": emoji_media })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    assert_eq!(json["emoji"]["name"], "party_time");
    let emoji_id = json["emoji"]["id"].as_str().unwrap().to_string();
    let (status, _) = send(
        &state,
        "POST",
        &emojis,
        Some(&owner.token),
        Some(json!({ "name": "wave", "mediaId": emoji_media })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (status, json) = send(
        &state,
        "PATCH",
        &format!("{emojis}/{emoji_id}"),
        Some(&owner.token),
        Some(json!({ "name": "wave_2" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["name"], "wave_2");
    let (status, json) = send(
        &state,
        "PUT",
        &format!("{emojis}/order"),
        Some(&owner.token),
        Some(json!({ "ids": [emoji_id, wave_id] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    let positions: Vec<(String, i32)> = sqlx::query_as(
        "SELECT id, position FROM guild_emojis WHERE guild_id = $1 ORDER BY position",
    )
    .bind(&guild_id)
    .fetch_all(&pool)
    .await
    .expect("emoji order");
    assert_eq!(positions[0], (emoji_id.clone(), 1));
    assert_eq!(positions[1], (wave_id.clone(), 2));
    let (status, json) = send(
        &state,
        "DELETE",
        &format!("{emojis}/{emoji_id}"),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(media_count(&pool, &emoji_media).await, 0);
    let (status, _) = send(
        &state,
        "DELETE",
        &format!("{emojis}/{emoji_id}"),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Stickers
    let sticker_media = seed_media(&pool, &owner.id, "sticker", "image/png").await;
    let sticker_audio = seed_media(&pool, &owner.id, "sticker", "audio/mpeg").await;
    let (status, _) = send(
        &state,
        "POST",
        &stickers,
        Some(&owner.token),
        Some(json!({ "name": "bad_sticker", "mediaId": sticker_audio })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, json) = send(
        &state,
        "POST",
        &stickers,
        Some(&owner.token),
        Some(json!({ "name": "Game_Night", "description": "  Game   night\nfun ", "mediaId": sticker_media })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    assert_eq!(json["sticker"]["description"], "Game night fun");
    let sticker_id = json["sticker"]["id"].as_str().unwrap().to_string();
    let (status, json) = send(
        &state,
        "PATCH",
        &format!("{stickers}/{sticker_id}"),
        Some(&owner.token),
        Some(json!({ "description": "New desc" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["sticker"]["name"], "game_night");
    assert_eq!(json["sticker"]["description"], "New desc");
    let (status, _) = send(
        &state,
        "DELETE",
        &format!("{stickers}/{sticker_id}"),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(media_count(&pool, &sticker_media).await, 0);

    // Sounds
    let sound_media = seed_media(&pool, &owner.id, "sound", "audio/mpeg").await;
    let sound_image = seed_media(&pool, &owner.id, "sound", "image/png").await;
    let (status, _) = send(
        &state,
        "POST",
        &sounds,
        Some(&owner.token),
        Some(json!({ "name": "bad sound", "mediaId": sound_image })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, json) = send(
        &state,
        "POST",
        &sounds,
        Some(&owner.token),
        Some(json!({ "name": "  Air   Horn ", "mediaId": sound_media })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{json}");
    assert_eq!(json["sound"]["name"], "air horn");
    let sound_id = json["sound"]["id"].as_str().unwrap().to_string();
    let (status, json) = send(
        &state,
        "PATCH",
        &format!("{sounds}/{sound_id}"),
        Some(&owner.token),
        Some(json!({ "name": "Air_Horn-2" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["sound"]["name"], "air_horn-2");
    let (status, _) = send(
        &state,
        "DELETE",
        &format!("{sounds}/{sound_id}"),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(media_count(&pool, &sound_media).await, 0);
    let sticker_audit: Vec<String> = sqlx::query_scalar(
        "SELECT action FROM guild_audit WHERE guild_id = $1 AND action LIKE 'sticker_%' ORDER BY created_at",
    )
    .bind(&guild_id)
    .fetch_all(&pool)
    .await
    .expect("sticker audit");
    assert_eq!(
        sticker_audit,
        vec![
            "sticker_create".to_string(),
            "sticker_update".to_string(),
            "sticker_delete".to_string()
        ]
    );
    cleanup(&pool, &[&owner, &member]).await;
}
