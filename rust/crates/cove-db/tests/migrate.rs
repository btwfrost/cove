use sqlx::postgres::PgPoolOptions;

// Same SHA-256 that Node records for server/migrations/0001_baseline.sql.
const BASELINE_CHECKSUM: &str = "6806910874c50c29e5e76fb1de3b7d77ee1899fc6dd63662c94b6c32e89b4f2f";

#[tokio::test]
async fn migrations_match_the_node_schema_tracking() {
    let Ok(url) = std::env::var("DATABASE_URL") else {
        eprintln!("DATABASE_URL is not set; skipping database migration test");
        return;
    };
    let pool = PgPoolOptions::new()
        .max_connections(2)
        .connect(&url)
        .await
        .expect("connect to the test database");

    let first = cove_db::migrate(&pool).await.expect("first migrate");
    if first > 0 {
        assert_eq!(first as usize, cove_db::migration_count());
    }
    let second = cove_db::migrate(&pool).await.expect("second migrate");
    assert_eq!(second, 0, "a second migrate applies nothing");

    let recorded: i64 = sqlx::query_scalar("SELECT count(*) FROM schema_migrations")
        .fetch_one(&pool)
        .await
        .expect("read schema_migrations");
    assert_eq!(recorded as usize, cove_db::migration_count());

    let users: i64 = sqlx::query_scalar("SELECT count(*) FROM users")
        .fetch_one(&pool)
        .await
        .expect("users table exists");
    assert!(users >= 0);

    let guards: Vec<String> = sqlx::query_scalar(
        "SELECT column_name FROM information_schema.columns
          WHERE table_name = 'users'
            AND column_name IN ('totp_last_step', 'stripe_subscription_event_at')
          ORDER BY column_name",
    )
    .fetch_all(&pool)
    .await
    .expect("migration 0014 columns exist");
    assert_eq!(
        guards,
        vec!["stripe_subscription_event_at", "totp_last_step"]
    );
    let guard_checksum: String =
        sqlx::query_scalar("SELECT checksum FROM schema_migrations WHERE version = '0014'")
            .fetch_one(&pool)
            .await
            .expect("migration 0014 record exists");
    assert_eq!(guard_checksum.len(), 64);

    let baseline: String =
        sqlx::query_scalar("SELECT checksum FROM schema_migrations WHERE version = '0001'")
            .fetch_one(&pool)
            .await
            .expect("baseline checksum exists");
    assert_eq!(baseline, BASELINE_CHECKSUM, "checksum matches Node's hash");

    // An edited already-applied migration must stop the runner.
    sqlx::query("UPDATE schema_migrations SET checksum = $1 WHERE version = '0001'")
        .bind("0".repeat(64))
        .execute(&pool)
        .await
        .expect("tamper checksum");
    let changed = cove_db::migrate(&pool)
        .await
        .expect_err("an edited migration must fail");
    assert!(
        changed.to_string().contains("changed after it was applied"),
        "unexpected error: {changed}"
    );
    sqlx::query("UPDATE schema_migrations SET checksum = $1 WHERE version = '0001'")
        .bind(&baseline)
        .execute(&pool)
        .await
        .expect("restore checksum");

    // Older rows with no checksum get the current SHA-256 filled in.
    sqlx::query("UPDATE schema_migrations SET checksum = NULL WHERE version = '0001'")
        .execute(&pool)
        .await
        .expect("clear checksum");
    let backfilled = cove_db::migrate(&pool).await.expect("checksum backfill");
    assert_eq!(backfilled, 0);
    let restored: String =
        sqlx::query_scalar("SELECT checksum FROM schema_migrations WHERE version = '0001'")
            .fetch_one(&pool)
            .await
            .expect("restored checksum");
    assert_eq!(restored, BASELINE_CHECKSUM);
    let missing: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM schema_migrations WHERE checksum IS NULL OR length(checksum) <> 64",
    )
    .fetch_one(&pool)
    .await
    .expect("checksum column exists");
    assert_eq!(missing, 0, "every migration has a SHA-256 checksum");
}
