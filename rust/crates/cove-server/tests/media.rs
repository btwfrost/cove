use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{header, HeaderMap, Request, StatusCode};
use cove_server::{app, AppState};
use http_body_util::BodyExt;
use serde_json::Value;
use sqlx::postgres::{PgPool, PgPoolOptions};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
use tower::ServiceExt;
use uuid::Uuid;

static COUNTER: AtomicU64 = AtomicU64::new(0);
type StoredMediaRow = (
    String,
    String,
    Option<Vec<u8>>,
    Option<String>,
    i32,
    Option<String>,
);

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_millis() as i64
}

async fn setup_db() -> Option<PgPool> {
    let Ok(url) = std::env::var("DATABASE_URL") else {
        eprintln!("DATABASE_URL is not set; skipping media database test");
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

async fn seed_user(pool: &PgPool, plan: &str) -> Seeded {
    let suffix = format!(
        "{}{}",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::Relaxed)
    );
    let id = format!("rust-media-{suffix}-{}", Uuid::new_v4().simple());
    let token = format!("media-{}", Uuid::new_v4().simple());
    let now = now_ms();
    sqlx::query(
        "INSERT INTO users
           (id, username, display_name, password_hash, avatar_color, tag, status, created_at, plan)
         VALUES ($1, $2, 'Media User', 'x', '#112233', '1234', 'online', $3, $4)",
    )
    .bind(&id)
    .bind(format!("med{}", &Uuid::new_v4().simple().to_string()[..12]))
    .bind(now)
    .bind(plan)
    .execute(pool)
    .await
    .expect("insert media user");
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
    .expect("insert media session");
    Seeded { id, token }
}

fn png(width: u32, height: u32) -> Vec<u8> {
    let mut bytes = vec![0u8; 33];
    bytes[0..8].copy_from_slice(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]);
    bytes[12..16].copy_from_slice(b"IHDR");
    bytes[16..20].copy_from_slice(&width.to_be_bytes());
    bytes[20..24].copy_from_slice(&height.to_be_bytes());
    bytes
}

fn gif(width: u16, height: u16) -> Vec<u8> {
    let mut bytes = b"GIF89a".to_vec();
    bytes.extend_from_slice(&width.to_le_bytes());
    bytes.extend_from_slice(&height.to_le_bytes());
    bytes.extend_from_slice(&[0; 8]);
    bytes
}

fn mp4() -> Vec<u8> {
    let mut bytes = vec![0u8; 16];
    bytes[0..4].copy_from_slice(&12u32.to_be_bytes());
    bytes[4..8].copy_from_slice(b"ftyp");
    bytes[8..12].copy_from_slice(b"isom");
    bytes
}

fn wav(seconds: f64) -> Vec<u8> {
    let byte_rate = 8000u32;
    let data_bytes = (seconds * byte_rate as f64).round() as u32;
    let mut out = vec![0u8; 44 + data_bytes as usize];
    out[0..4].copy_from_slice(b"RIFF");
    out[4..8].copy_from_slice(&(36 + data_bytes).to_le_bytes());
    out[8..12].copy_from_slice(b"WAVE");
    out[12..16].copy_from_slice(b"fmt ");
    out[16..20].copy_from_slice(&16u32.to_le_bytes());
    out[20..22].copy_from_slice(&1u16.to_le_bytes());
    out[22..24].copy_from_slice(&1u16.to_le_bytes());
    out[24..28].copy_from_slice(&byte_rate.to_le_bytes());
    out[28..32].copy_from_slice(&byte_rate.to_le_bytes());
    out[32..34].copy_from_slice(&1u16.to_le_bytes());
    out[34..36].copy_from_slice(&8u16.to_le_bytes());
    out[36..40].copy_from_slice(b"data");
    out[40..44].copy_from_slice(&data_bytes.to_le_bytes());
    out
}

async fn raw_request(
    state: AppState,
    method: &str,
    uri: &str,
    token: Option<&str>,
    body: Vec<u8>,
    extra_headers: &[(&str, &str)],
) -> (StatusCode, HeaderMap, Vec<u8>) {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .extension(ConnectInfo(SocketAddr::from(([203, 0, 113, 94], 40_001))));
    if let Some(token) = token {
        builder = builder.header(header::COOKIE, format!("cove_session={token}"));
    }
    for (name, value) in extra_headers {
        builder = builder.header(*name, *value);
    }
    let response = app(state)
        .oneshot(builder.body(Body::from(body)).expect("request builds"))
        .await
        .expect("router answers");
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = response
        .into_body()
        .collect()
        .await
        .expect("body reads")
        .to_bytes()
        .to_vec();
    (status, headers, bytes)
}

async fn upload(
    state: AppState,
    token: Option<&str>,
    kind: &str,
    extra: &str,
    bytes: Vec<u8>,
) -> (StatusCode, Value) {
    let uri = format!("/api/media?kind={kind}{extra}");
    let (status, _, body) = raw_request(state, "POST", &uri, token, bytes, &[]).await;
    let json = serde_json::from_slice(&body).unwrap_or(Value::Null);
    (status, json)
}

async fn fetch(
    state: AppState,
    token: Option<&str>,
    id: &str,
    extra_headers: &[(&str, &str)],
) -> (StatusCode, HeaderMap, Vec<u8>) {
    let uri = format!("/api/media/{id}");
    raw_request(state, "GET", &uri, token, Vec::new(), extra_headers).await
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|value| value.to_str().ok())
}

async fn cleanup(pool: &PgPool, users: &[Seeded]) {
    for user in users {
        let _ = sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(&user.id)
            .execute(pool)
            .await;
    }
}

#[tokio::test]
async fn upload_and_serve_images_with_headers_ranges_and_pruning() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let state = AppState::new("test", Some(pool.clone()), None);
    let user = seed_user(&pool, "free").await;
    let other = seed_user(&pool, "free").await;
    let token = Some(user.token.as_str());

    let (status, json) = upload(state.clone(), None, "avatar", "", png(1, 1)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json["error"], "You are signed out.");

    let (status, json) = upload(state.clone(), token, "wrong", "", png(1, 1)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        json["error"],
        "Pick avatar, banner, icon, background, message, video, file, emoji, sticker or sound."
    );
    let (status, json) = upload(state.clone(), token, "avatar", "", Vec::new()).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Send a file.");
    let (status, json) = upload(state.clone(), token, "avatar", "", b"not an image".to_vec()).await;
    assert_eq!(status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    assert_eq!(json["error"], "Use a PNG, JPEG, WebP or GIF image.");

    let image = png(2, 3);
    let (status, json) = upload(state.clone(), token, "avatar", "", image.clone()).await;
    assert_eq!(status, StatusCode::CREATED, "body: {json}");
    let avatar_id = json["media"]["id"].as_str().expect("media id").to_string();
    assert_eq!(json["media"]["url"], format!("/api/media/{avatar_id}"));
    assert_eq!(json["media"]["mime"], "image/png");
    assert!(json["media"].get("name").is_none());
    assert!(json["media"].get("size").is_none());
    assert!(Uuid::parse_str(&avatar_id).is_ok());
    let row: StoredMediaRow =
        sqlx::query_as("SELECT owner_id, kind, bytes, url, size, name FROM media WHERE id = $1")
            .bind(&avatar_id)
            .fetch_one(&pool)
            .await
            .expect("avatar row");
    assert_eq!(row.0, user.id);
    assert_eq!(row.1, "avatar");
    assert_eq!(row.2.as_deref(), Some(image.as_slice()));
    assert_eq!(row.3, None);
    assert_eq!(row.4, image.len() as i32);
    assert_eq!(row.5, None);

    let (status, headers, body) = fetch(state.clone(), None, &avatar_id, &[]).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, image);
    assert_eq!(header_str(&headers, "content-type"), Some("image/png"));
    assert_eq!(
        header_str(&headers, "cache-control"),
        Some("public, max-age=31536000, immutable")
    );
    assert_eq!(header_str(&headers, "content-disposition"), Some("inline"));
    assert_eq!(
        header_str(&headers, "x-content-type-options"),
        Some("nosniff")
    );
    assert_eq!(
        header_str(&headers, "cross-origin-resource-policy"),
        Some("same-origin")
    );
    assert_eq!(header_str(&headers, "accept-ranges"), Some("bytes"));
    assert_eq!(
        header_str(&headers, "content-length"),
        Some(image.len().to_string().as_str())
    );

    let (status, headers, body) =
        fetch(state.clone(), None, &avatar_id, &[("range", "bytes=4-7")]).await;
    assert_eq!(status, StatusCode::PARTIAL_CONTENT);
    assert_eq!(body, image[4..=7]);
    assert_eq!(
        header_str(&headers, "content-range"),
        Some(format!("bytes 4-7/{}", image.len()).as_str())
    );
    assert_eq!(header_str(&headers, "content-length"), Some("4"));
    let (status, headers, body) =
        fetch(state.clone(), None, &avatar_id, &[("range", "bytes=-4")]).await;
    assert_eq!(status, StatusCode::PARTIAL_CONTENT);
    assert_eq!(body, image[image.len() - 4..]);
    assert_eq!(
        header_str(&headers, "content-range"),
        Some(
            format!(
                "bytes {}-{}/{}",
                image.len() - 4,
                image.len() - 1,
                image.len()
            )
            .as_str()
        )
    );
    let (status, headers, body) = fetch(
        state.clone(),
        None,
        &avatar_id,
        &[("range", "bytes=100-200")],
    )
    .await;
    assert_eq!(status, StatusCode::RANGE_NOT_SATISFIABLE);
    assert!(body.is_empty());
    assert_eq!(
        header_str(&headers, "content-range"),
        Some(format!("bytes */{}", image.len()).as_str())
    );
    let (status, headers, body) =
        fetch(state.clone(), None, &avatar_id, &[("range", "items=1-2")]).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, image);
    assert_eq!(header_str(&headers, "content-range"), None);

    let (status, headers, body) = fetch(state.clone(), None, "not-a-uuid", &[]).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(
        header_str(&headers, "content-type"),
        Some("application/json; charset=utf-8")
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["error"],
        "No such file."
    );
    let (status, _, body) = fetch(state.clone(), None, &Uuid::new_v4().to_string(), &[]).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["error"],
        "No such file."
    );

    let replacement = png(4, 5);
    let (status, json) = upload(state.clone(), token, "avatar", "", replacement.clone()).await;
    assert_eq!(status, StatusCode::CREATED);
    let new_id = json["media"]["id"].as_str().expect("new id").to_string();
    let old_count: i64 = sqlx::query_scalar("SELECT count(*) FROM media WHERE id = $1")
        .bind(&avatar_id)
        .fetch_one(&pool)
        .await
        .expect("old row count");
    assert_eq!(old_count, 0);
    let (status, json) = {
        let (status, _, body) = fetch(state.clone(), None, &avatar_id, &[]).await;
        (
            status,
            serde_json::from_slice::<Value>(&body).unwrap_or(Value::Null),
        )
    };
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "No such file.");
    let (status, _, body) = fetch(state.clone(), None, &new_id, &[]).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, replacement);

    let (status, first_icon) = upload(state.clone(), token, "icon", "", png(1, 1)).await;
    assert_eq!(status, StatusCode::CREATED);
    let icon_one = first_icon["media"]["id"].as_str().unwrap().to_string();
    let (status, second_icon) = upload(state.clone(), token, "icon", "", png(1, 1)).await;
    assert_eq!(status, StatusCode::CREATED);
    let icon_two = second_icon["media"]["id"].as_str().unwrap().to_string();
    let both: i64 = sqlx::query_scalar("SELECT count(*) FROM media WHERE id IN ($1, $2)")
        .bind(&icon_one)
        .bind(&icon_two)
        .fetch_one(&pool)
        .await
        .expect("icon rows");
    assert_eq!(both, 2);
    let (status, first_banner) = upload(state.clone(), token, "banner", "", png(1, 1)).await;
    assert_eq!(status, StatusCode::CREATED);
    let banner_one = first_banner["media"]["id"].as_str().unwrap().to_string();
    let (status, second_banner) = upload(state.clone(), token, "banner", "", png(1, 1)).await;
    assert_eq!(status, StatusCode::CREATED);
    let banner_two = second_banner["media"]["id"].as_str().unwrap().to_string();
    let old_banner: i64 = sqlx::query_scalar("SELECT count(*) FROM media WHERE id = $1")
        .bind(&banner_one)
        .fetch_one(&pool)
        .await
        .expect("old banner count");
    assert_eq!(old_banner, 0);
    let new_banner: i64 = sqlx::query_scalar("SELECT count(*) FROM media WHERE id = $1")
        .bind(&banner_two)
        .fetch_one(&pool)
        .await
        .expect("new banner count");
    assert_eq!(new_banner, 1);

    let (status, json) = upload(
        state.clone(),
        Some(other.token.as_str()),
        "avatar",
        "",
        png(1, 1),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert!(json["media"]["id"].is_string());
    cleanup(&pool, &[user, other]).await;
}

#[tokio::test]
async fn upload_other_kinds_validate_bytes_and_metadata() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let state = AppState::new("test", Some(pool.clone()), None);
    let user = seed_user(&pool, "free").await;
    let token = Some(user.token.as_str());

    let (status, json) = upload(state.clone(), token, "emoji", "", b"no".to_vec()).await;
    assert_eq!(status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    assert_eq!(json["error"], "Use a PNG, JPEG, WebP or GIF image.");
    let mut big_emoji = png(1, 1);
    big_emoji.resize(512 * 1024 + 1, 0);
    let (status, json) = upload(state.clone(), token, "emoji", "", big_emoji).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(json["error"], "Keep an emoji under 512 KB.");
    let (status, emoji) = upload(state.clone(), token, "emoji", "", gif(1, 1)).await;
    assert_eq!(status, StatusCode::CREATED, "body: {emoji}");
    assert_eq!(emoji["media"]["mime"], "image/gif");
    let emoji_id = emoji["media"]["id"].as_str().unwrap().to_string();
    let (status, _, body) = fetch(state.clone(), None, &emoji_id, &[]).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["error"],
        "No such file."
    );

    let (status, json) = upload(state.clone(), token, "sticker", "", b"no".to_vec()).await;
    assert_eq!(status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    assert_eq!(json["error"], "Use a PNG, JPEG, WebP or GIF picture.");
    let short_png = [0x89, b'P', b'N', b'G', 0, 0, 0, 0, 0, 0, 0, 0];
    let (status, json) = upload(state.clone(), token, "sticker", "", short_png.to_vec()).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "That sticker picture could not be read.");
    let (status, json) = upload(state.clone(), token, "sticker", "", png(513, 10)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Keep a sticker up to 512 by 512 pixels.");
    let (status, json) = upload(state.clone(), token, "sticker", "", png(512, 512)).await;
    assert_eq!(status, StatusCode::CREATED, "body: {json}");
    assert_eq!(json["media"]["mime"], "image/png");

    let (status, json) = upload(state.clone(), token, "sound", "", b"no".to_vec()).await;
    assert_eq!(status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    assert_eq!(
        json["error"],
        "Use an MP3, OGG, WAV, M4A, WebM or FLAC sound."
    );
    let (status, json) = upload(
        state.clone(),
        token,
        "sound",
        "",
        b"RIFF\x00\x00\x00\x00WAVEjunk".to_vec(),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        json["error"],
        "That sound could not be read. Use a short clip in a common audio format."
    );
    let (status, json) = upload(state.clone(), token, "sound", "", wav(11.0)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Keep sounds to 10 seconds or less.");
    let (status, json) = upload(state.clone(), token, "sound", "", wav(1.0)).await;
    assert_eq!(status, StatusCode::CREATED, "body: {json}");
    assert_eq!(json["media"]["mime"], "audio/wav");

    let (status, json) = upload(state.clone(), token, "video", "", b"no".to_vec()).await;
    assert_eq!(status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    assert_eq!(json["error"], "Use an MP4 or WebM video.");
    let (status, json) = upload(state.clone(), token, "video", "", mp4()).await;
    assert_eq!(status, StatusCode::CREATED, "body: {json}");
    assert_eq!(json["media"]["mime"], "video/mp4");
    let video_id = json["media"]["id"].as_str().unwrap().to_string();
    let (status, headers, body) = fetch(state.clone(), None, &video_id, &[]).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(
        header_str(&headers, "content-type"),
        Some("application/json; charset=utf-8")
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["error"],
        "Sign in first."
    );

    let (status, json) = upload(
        state.clone(),
        token,
        "file",
        "&name=%20%20dir%2Freport.txt%00%20%20",
        vec![1, 2, 3, 4, 5],
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "body: {json}");
    assert_eq!(json["media"]["mime"], "application/octet-stream");
    assert_eq!(json["media"]["name"], "dir report.txt");
    assert_eq!(json["media"]["size"], 5);
    let file_id = json["media"]["id"].as_str().unwrap().to_string();
    let stored_name: Option<String> = sqlx::query_scalar("SELECT name FROM media WHERE id = $1")
        .bind(&file_id)
        .fetch_one(&pool)
        .await
        .expect("file name");
    assert_eq!(stored_name.as_deref(), Some("dir report.txt"));
    let (status, _, body) = fetch(state.clone(), None, &file_id, &[]).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["error"],
        "Sign in first."
    );
    let (status, headers, body) = fetch(state.clone(), token, &file_id, &[]).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, vec![1, 2, 3, 4, 5]);
    assert_eq!(
        header_str(&headers, "content-disposition"),
        Some("attachment; filename=\"dir report.txt\"; filename*=UTF-8''dir%20report.txt")
    );
    assert_eq!(
        header_str(&headers, "cache-control"),
        Some("private, max-age=86400")
    );
    let (status, headers, body) =
        fetch(state.clone(), token, &file_id, &[("range", "bytes=1-2")]).await;
    assert_eq!(status, StatusCode::PARTIAL_CONTENT);
    assert_eq!(body, vec![2, 3]);
    assert_eq!(header_str(&headers, "content-range"), Some("bytes 1-2/5"));

    let (status, json) = upload(state.clone(), token, "video", "", Vec::new()).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Send a file.");
    let uri = "/api/media?kind=file";
    let over = format!("{}", 10 * 1024 * 1024 + 1);
    let (status, _, body) = raw_request(
        state.clone(),
        "POST",
        uri,
        token,
        Vec::new(),
        &[("content-length", over.as_str())],
    )
    .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["error"],
        "That file is too large. Keep it under 10 MB."
    );
    let uri = "/api/media?kind=video";
    let over = format!("{}", 8 * 1024 * 1024 + 1);
    let (status, _, body) = raw_request(
        state.clone(),
        "POST",
        uri,
        token,
        Vec::new(),
        &[("content-length", over.as_str())],
    )
    .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["error"],
        "That video is too large. Keep it under 8 MB."
    );
    cleanup(&pool, &[user]).await;
}

async fn insert_media(
    pool: &PgPool,
    owner_id: &str,
    kind: &str,
    mime: &str,
    bytes: Option<Vec<u8>>,
    url: Option<&str>,
) -> String {
    let id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO media (id, owner_id, kind, mime, bytes, url, size, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    )
    .bind(&id)
    .bind(owner_id)
    .bind(kind)
    .bind(mime)
    .bind(bytes.as_deref())
    .bind(url)
    .bind(bytes.as_ref().map_or(0, |value| value.len() as i32))
    .bind(now_ms())
    .execute(pool)
    .await
    .expect("insert media row");
    id
}

#[tokio::test]
async fn private_and_server_asset_reads_follow_channel_dm_and_guild_rules() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let state = AppState::new("test", Some(pool.clone()), None);
    let owner = seed_user(&pool, "free").await;
    let viewer = seed_user(&pool, "free").await;
    let outsider = seed_user(&pool, "free").await;
    let now = now_ms();
    let guild_id = Uuid::new_v4().to_string();
    let channel_id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO guilds (id, name, icon_color, owner_id, created_at)
         VALUES ($1, 'Media Guild', '#112233', $2, $3)",
    )
    .bind(&guild_id)
    .bind(&owner.id)
    .bind(now)
    .execute(&pool)
    .await
    .expect("guild");
    for (user_id, role) in [(&owner.id, "owner"), (&viewer.id, "member")] {
        sqlx::query(
            "INSERT INTO guild_members (guild_id, user_id, role, joined_at)
             VALUES ($1, $2, $3, $4)",
        )
        .bind(&guild_id)
        .bind(user_id)
        .bind(role)
        .bind(now)
        .execute(&pool)
        .await
        .expect("member");
    }
    sqlx::query(
        "INSERT INTO channels (id, guild_id, name, type, position, created_at)
         VALUES ($1, $2, 'general', 'text', 0, $3)",
    )
    .bind(&channel_id)
    .bind(&guild_id)
    .bind(now)
    .execute(&pool)
    .await
    .expect("channel");

    let message_bytes = vec![1, 2, 3, 4, 5, 6];
    let message_media = insert_media(
        &pool,
        &owner.id,
        "message",
        "image/png",
        Some(message_bytes.clone()),
        None,
    )
    .await;
    sqlx::query(
        "INSERT INTO messages (id, channel_id, author_id, content, created_at, media_id)
         VALUES ($1, $2, $3, '', $4, $5)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&channel_id)
    .bind(&owner.id)
    .bind(now)
    .bind(&message_media)
    .execute(&pool)
    .await
    .expect("message");

    let (status, _, body) = fetch(state.clone(), None, &message_media, &[]).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["error"],
        "Sign in first."
    );
    for token in [Some(owner.token.as_str()), Some(viewer.token.as_str())] {
        let (status, headers, body) = fetch(state.clone(), token, &message_media, &[]).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, message_bytes);
        assert_eq!(
            header_str(&headers, "cache-control"),
            Some("private, max-age=86400")
        );
    }
    let (status, _, body) = fetch(
        state.clone(),
        Some(outsider.token.as_str()),
        &message_media,
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["error"],
        "Not yours to see."
    );

    sqlx::query(
        "INSERT INTO channel_overrides (channel_id, role_id, allow, deny)
         VALUES ($1, 'member', 0, 128)",
    )
    .bind(&channel_id)
    .execute(&pool)
    .await
    .expect("deny override");
    let (status, _, _) = fetch(
        state.clone(),
        Some(viewer.token.as_str()),
        &message_media,
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _, _) = fetch(
        state.clone(),
        Some(owner.token.as_str()),
        &message_media,
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let role_id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO guild_roles (id, guild_id, name, color, permissions, position, created_at)
         VALUES ($1, $2, 'Viewer', '#9aa4b2', 0, 1, $3)",
    )
    .bind(&role_id)
    .bind(&guild_id)
    .bind(now)
    .execute(&pool)
    .await
    .expect("made role");
    sqlx::query("INSERT INTO guild_member_roles (guild_id, user_id, role_id) VALUES ($1, $2, $3)")
        .bind(&guild_id)
        .bind(&viewer.id)
        .bind(&role_id)
        .execute(&pool)
        .await
        .expect("member role");
    sqlx::query(
        "INSERT INTO channel_overrides (channel_id, role_id, allow, deny)
         VALUES ($1, $2, 128, 0)",
    )
    .bind(&channel_id)
    .bind(&role_id)
    .execute(&pool)
    .await
    .expect("allow override");
    let (status, _, body) = fetch(
        state.clone(),
        Some(viewer.token.as_str()),
        &message_media,
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, message_bytes);

    let dm_id = Uuid::new_v4().to_string();
    sqlx::query("INSERT INTO dms (id, user_a, user_b, created_at) VALUES ($1, $2, $3, $4)")
        .bind(&dm_id)
        .bind(&owner.id)
        .bind(&viewer.id)
        .bind(now)
        .execute(&pool)
        .await
        .expect("dm");
    let dm_media = insert_media(
        &pool,
        &owner.id,
        "message",
        "image/png",
        Some(vec![9, 8, 7]),
        None,
    )
    .await;
    sqlx::query(
        "INSERT INTO dm_messages (id, dm_id, author_id, content, created_at, media_id)
         VALUES ($1, $2, $3, '', $4, $5)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&dm_id)
    .bind(&owner.id)
    .bind(now)
    .bind(&dm_media)
    .execute(&pool)
    .await
    .expect("dm message");
    for token in [Some(owner.token.as_str()), Some(viewer.token.as_str())] {
        let (status, _, body) = fetch(state.clone(), token, &dm_media, &[]).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, vec![9, 8, 7]);
    }
    let (status, _, _) = fetch(state.clone(), Some(outsider.token.as_str()), &dm_media, &[]).await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let emoji_media = insert_media(
        &pool,
        &owner.id,
        "emoji",
        "image/png",
        Some(png(1, 1)),
        None,
    )
    .await;
    let emoji_row = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO guild_emojis (id, guild_id, name, media_id, created_at)
         VALUES ($1, $2, 'party', $3, $4)",
    )
    .bind(&emoji_row)
    .bind(&guild_id)
    .bind(&emoji_media)
    .bind(now)
    .execute(&pool)
    .await
    .expect("emoji");
    let (status, _, body) = fetch(state.clone(), None, &emoji_media, &[]).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["error"],
        "Sign in first."
    );
    let (status, headers, _) = fetch(
        state.clone(),
        Some(viewer.token.as_str()),
        &emoji_media,
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        header_str(&headers, "cache-control"),
        Some("private, max-age=86400")
    );
    let (status, _, _) = fetch(
        state.clone(),
        Some(outsider.token.as_str()),
        &emoji_media,
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    sqlx::query("DELETE FROM guild_emojis WHERE id = $1")
        .bind(&emoji_row)
        .execute(&pool)
        .await
        .expect("delete emoji");
    let (status, _, body) =
        fetch(state.clone(), Some(owner.token.as_str()), &emoji_media, &[]).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["error"],
        "No such file."
    );

    let sticker_media = insert_media(
        &pool,
        &owner.id,
        "sticker",
        "image/png",
        Some(png(10, 10)),
        None,
    )
    .await;
    sqlx::query(
        "INSERT INTO guild_stickers (id, guild_id, name, media_id, created_at)
         VALUES ($1, $2, 'wave', $3, $4)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&guild_id)
    .bind(&sticker_media)
    .bind(now)
    .execute(&pool)
    .await
    .expect("sticker");
    let (status, _, _) = fetch(
        state.clone(),
        Some(viewer.token.as_str()),
        &sticker_media,
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, _) = fetch(
        state.clone(),
        Some(outsider.token.as_str()),
        &sticker_media,
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let sound_media =
        insert_media(&pool, &owner.id, "sound", "audio/wav", Some(wav(1.0)), None).await;
    sqlx::query(
        "INSERT INTO guild_sounds (id, guild_id, name, media_id, created_at)
         VALUES ($1, $2, 'ding', $3, $4)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&guild_id)
    .bind(&sound_media)
    .bind(now)
    .execute(&pool)
    .await
    .expect("sound");
    let (status, _, _) = fetch(
        state.clone(),
        Some(viewer.token.as_str()),
        &sound_media,
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, _) = fetch(
        state.clone(),
        Some(outsider.token.as_str()),
        &sound_media,
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let r2_row = insert_media(
        &pool,
        &owner.id,
        "avatar",
        "image/png",
        None,
        Some("media/example-object"),
    )
    .await;
    let (status, _, body) = fetch(state.clone(), None, &r2_row, &[]).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["error"],
        "The picture store did not answer."
    );
    cleanup(&pool, &[owner, viewer, outsider]).await;
}

#[tokio::test]
async fn upload_plans_and_hourly_rate_limit_match_node() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let state = AppState::new("test", Some(pool.clone()), None);
    let free = seed_user(&pool, "free").await;
    let plus = seed_user(&pool, "plus").await;
    let pro = seed_user(&pool, "pro").await;
    let limited = seed_user(&pool, "pro").await;

    for (user, size, expected) in [
        (
            &free,
            20 * 1024 * 1024 + 1,
            "That file is too large. Keep it under 10 MB.",
        ),
        (
            &plus,
            20 * 1024 * 1024 + 1,
            "That file is too large. Keep it under 20 MB.",
        ),
        (
            &pro,
            30 * 1024 * 1024 + 1,
            "That file is too large. Keep it under 30 MB.",
        ),
    ] {
        let over = size.to_string();
        let (status, _, body) = raw_request(
            state.clone(),
            "POST",
            "/api/media?kind=file",
            Some(user.token.as_str()),
            Vec::new(),
            &[("content-length", over.as_str())],
        )
        .await;
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(
            serde_json::from_slice::<Value>(&body).unwrap()["error"],
            expected
        );
    }
    let (status, json) = upload(
        state.clone(),
        Some(plus.token.as_str()),
        "file",
        "&name=plus.bin",
        vec![7, 7, 7],
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "body: {json}");
    assert_eq!(json["media"]["name"], "plus.bin");

    let (status, json) = upload(
        state.clone(),
        Some(limited.token.as_str()),
        "avatar",
        "",
        png(1, 1),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let first_id = json["media"]["id"].as_str().unwrap().to_string();
    for index in 1..20 {
        let (status, json) = upload(
            state.clone(),
            Some(limited.token.as_str()),
            "avatar",
            "",
            png(1, 1),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "upload {index}: {json}");
    }
    let (status, json) = upload(
        state.clone(),
        Some(limited.token.as_str()),
        "avatar",
        "",
        png(1, 1),
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(json["error"], "Too many uploads. Try again later.");
    let old_count: i64 = sqlx::query_scalar("SELECT count(*) FROM media WHERE id = $1")
        .bind(&first_id)
        .fetch_one(&pool)
        .await
        .expect("old avatar count");
    assert_eq!(old_count, 0);
    let (status, json) = upload(
        state.clone(),
        Some(free.token.as_str()),
        "avatar",
        "",
        png(1, 1),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "other user is not limited: {json}"
    );
    cleanup(&pool, &[free, plus, pro, limited]).await;
}
