use cove_server::prune_media_once;
use sqlx::postgres::{PgPool, PgPoolOptions};
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_millis() as i64
}

async fn setup_db() -> Option<PgPool> {
    let Ok(url) = std::env::var("DATABASE_URL") else {
        eprintln!("DATABASE_URL is not set; skipping media prune test");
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

async fn seed_user(pool: &PgPool, suffix: &str) -> String {
    let id = format!("rust-prune-{suffix}-{}", Uuid::new_v4().simple());
    sqlx::query(
        "INSERT INTO users
           (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
         VALUES ($1, $2, 'Prune User', 'x', '#112233', '1234', 'online', $3)",
    )
    .bind(&id)
    .bind(format!(
        "prune{}",
        &Uuid::new_v4().simple().to_string()[..10]
    ))
    .bind(now_ms())
    .execute(pool)
    .await
    .expect("insert user");
    id
}

async fn seed_media(pool: &PgPool, owner_id: &str, created_at: i64, url: Option<&str>) -> String {
    let id = Uuid::new_v4().to_string();
    let bytes: Option<Vec<u8>> = if url.is_some() {
        None
    } else {
        Some(vec![1, 2, 3, 4])
    };
    sqlx::query(
        "INSERT INTO media (id, owner_id, kind, mime, bytes, url, size, created_at)
         VALUES ($1, $2, 'message', 'image/png', $3, $4, 4, $5)",
    )
    .bind(&id)
    .bind(owner_id)
    .bind(bytes)
    .bind(url)
    .bind(created_at)
    .execute(pool)
    .await
    .expect("insert media");
    id
}

async fn exists(pool: &PgPool, id: &str) -> bool {
    sqlx::query_scalar::<_, i32>("SELECT 1 FROM media WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
        .expect("media lookup")
        .is_some()
}

#[tokio::test]
async fn prune_removes_only_old_unused_media_and_keeps_references() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let suffix = Uuid::new_v4().simple().to_string();
    let owner = seed_user(&pool, &suffix).await;
    let other = seed_user(&pool, &suffix).await;
    let now = now_ms();
    let old = now - 8 * 24 * 60 * 60 * 1000;
    let fresh = now - 24 * 60 * 60 * 1000;

    let unused = seed_media(&pool, &owner, old, None).await;
    let fresh_unused = seed_media(&pool, &owner, fresh, None).await;
    let message_media = seed_media(&pool, &owner, old, None).await;
    let message_list_media = seed_media(&pool, &owner, old, None).await;
    let dm_media = seed_media(&pool, &owner, old, None).await;
    let dm_list_media = seed_media(&pool, &owner, old, None).await;
    let avatar = seed_media(&pool, &owner, old, None).await;
    let banner = seed_media(&pool, &owner, old, None).await;
    let background = seed_media(&pool, &owner, old, None).await;
    let guild_icon = seed_media(&pool, &owner, old, None).await;
    let guild_banner = seed_media(&pool, &owner, old, None).await;
    let emoji = seed_media(&pool, &owner, old, None).await;
    let sticker = seed_media(&pool, &owner, old, None).await;
    let sound = seed_media(&pool, &owner, old, None).await;
    let valid_r2_unconfigured = seed_media(&pool, &owner, old, Some("media/missing")).await;
    let bad_r2_key = seed_media(&pool, &owner, old, Some("media/../bad")).await;

    let guild_id = Uuid::new_v4().to_string();
    let channel_id = Uuid::new_v4().to_string();
    let dm_id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO guilds (id, name, icon_color, owner_id, created_at)
         VALUES ($1, 'Prune Guild', '#112233', $2, $3)",
    )
    .bind(&guild_id)
    .bind(&owner)
    .bind(now)
    .execute(&pool)
    .await
    .expect("insert guild");
    sqlx::query(
        "INSERT INTO channels (id, guild_id, name, type, position, created_at)
         VALUES ($1, $2, 'general', 'text', 0, $3)",
    )
    .bind(&channel_id)
    .bind(&guild_id)
    .bind(now)
    .execute(&pool)
    .await
    .expect("insert channel");
    sqlx::query("INSERT INTO dms (id, user_a, user_b, created_at) VALUES ($1, $2, $3, $4)")
        .bind(&dm_id)
        .bind(&owner)
        .bind(&other)
        .bind(now)
        .execute(&pool)
        .await
        .expect("insert dm");
    for (media, list) in [
        (&message_media, None),
        (&message_list_media, Some(vec![message_list_media.clone()])),
    ] {
        sqlx::query(
            "INSERT INTO messages (id, channel_id, author_id, content, created_at, media_id, media_ids)
             VALUES ($1, $2, $3, '', $4, $5, $6)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&channel_id)
        .bind(&owner)
        .bind(now)
        .bind(if list.is_some() { None } else { Some(media.clone()) })
        .bind(list)
        .execute(&pool)
        .await
        .expect("insert message");
    }
    for (media, list) in [
        (&dm_media, None),
        (&dm_list_media, Some(vec![dm_list_media.clone()])),
    ] {
        sqlx::query(
            "INSERT INTO dm_messages (id, dm_id, author_id, content, created_at, media_id, media_ids)
             VALUES ($1, $2, $3, '', $4, $5, $6)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&dm_id)
        .bind(&owner)
        .bind(now)
        .bind(if list.is_some() { None } else { Some(media.clone()) })
        .bind(list)
        .execute(&pool)
        .await
        .expect("insert dm message");
    }
    sqlx::query(
        "UPDATE users SET avatar_media_id = $1, banner_media_id = $2, background_media_id = $3
          WHERE id = $4",
    )
    .bind(&avatar)
    .bind(&banner)
    .bind(&background)
    .bind(&owner)
    .execute(&pool)
    .await
    .expect("update user media");
    sqlx::query("UPDATE guilds SET icon_media_id = $1, banner_media_id = $2 WHERE id = $3")
        .bind(&guild_icon)
        .bind(&guild_banner)
        .bind(&guild_id)
        .execute(&pool)
        .await
        .expect("update guild media");
    for (table, media) in [
        ("guild_emojis", &emoji),
        ("guild_stickers", &sticker),
        ("guild_sounds", &sound),
    ] {
        sqlx::query(&format!(
            "INSERT INTO {table} (id, guild_id, name, media_id, created_at)
             VALUES ($1, $2, $3, $4, $5)"
        ))
        .bind(Uuid::new_v4().to_string())
        .bind(&guild_id)
        .bind(format!(
            "asset{}",
            &Uuid::new_v4().simple().to_string()[..6]
        ))
        .bind(media)
        .bind(now)
        .execute(&pool)
        .await
        .expect("insert guild asset");
    }

    let removed = prune_media_once(&pool, now as u64).await;
    assert_eq!(removed, 3, "old unused rows are removed");
    assert!(!exists(&pool, &unused).await);
    assert!(!exists(&pool, &valid_r2_unconfigured).await);
    // With R2 off, Node deleteObject returns false without checking the key, so
    // forgetMediaObject does not throw and the row is removed too.
    assert!(!exists(&pool, &bad_r2_key).await);
    for kept in [
        &fresh_unused,
        &message_media,
        &message_list_media,
        &dm_media,
        &dm_list_media,
        &avatar,
        &banner,
        &background,
        &guild_icon,
        &guild_banner,
        &emoji,
        &sticker,
        &sound,
    ] {
        assert!(exists(&pool, kept).await, "kept media {kept}");
    }

    let _ = sqlx::query("DELETE FROM users WHERE id = $1 OR id = $2")
        .bind(&owner)
        .bind(&other)
        .execute(&pool)
        .await;
}
