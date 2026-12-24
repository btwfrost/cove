use cove_server::{app, AppState};
use std::net::SocketAddr;
use tokio::net::TcpListener;
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    tracing_subscriber::fmt().with_env_filter(filter).init();

    let host = std::env::var("HOST").unwrap_or_else(|_| "127.0.0.1".to_string());
    let port = std::env::var("COVE_PORT")
        .or_else(|_| std::env::var("PORT"))
        .ok()
        .and_then(|value| value.parse::<u16>().ok())
        .unwrap_or(8787);

    let state = AppState::from_env();
    if state.database_configured() {
        let Some(pool) = state.db.as_ref() else {
            eprintln!("cove-server stopped: DATABASE_URL is not a valid PostgreSQL URL");
            std::process::exit(1);
        };
        match cove_db::migrate(pool).await {
            Ok(applied) => tracing::info!(applied, "database migrations checked"),
            Err(error) => {
                eprintln!("cove-server stopped: database migration failed: {error}");
                std::process::exit(1);
            }
        }
    }
    if let Some(pool) = state.db.clone() {
        cove_server::spawn_media_prune(pool);
    }
    cove_server::spawn_workers(state.clone());
    // Start the private voice drift check when the multi-region bus is on.
    cove_realtime::bus::start_voice_monitor(state.realtime_hub());
    let address = format!("{host}:{port}");
    let listener = TcpListener::bind(&address)
        .await
        .unwrap_or_else(|error| panic!("could not bind {address}: {error}"));

    tracing::info!(
        version = %state.version,
        database = state.db.is_some(),
        push = state.push_enabled(),
        "cove-server listening on http://{address}"
    );

    if let Err(error) = axum::serve(
        listener,
        app(state).into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await
    {
        eprintln!("cove-server stopped with an error: {error}");
        std::process::exit(1);
    }
}

async fn shutdown_signal() {
    let _ = tokio::signal::ctrl_c().await;
    tracing::info!("shutting down");
}
