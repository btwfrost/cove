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

    if std::env::args().skip(1).any(|arg| arg == "--healthcheck") {
        use std::io::{Read, Write};
        let address = format!("127.0.0.1:{port}");
        let healthy = std::net::TcpStream::connect(&address)
            .ok()
            .and_then(|mut stream| {
                stream
                    .set_read_timeout(Some(std::time::Duration::from_secs(3)))
                    .ok()?;
                stream
                    .write_all(
                        b"GET /api/health HTTP/1.0\r\nHost: localhost\r\nConnection: close\r\n\r\n",
                    )
                    .ok()?;
                let mut response = [0u8; 64];
                let read = stream.read(&mut response).ok()?;
                let text = String::from_utf8_lossy(&response[..read]);
                Some(text.starts_with("HTTP/1.1 200") || text.starts_with("HTTP/1.0 200"))
            })
            .unwrap_or(false);
        std::process::exit(if healthy { 0 } else { 1 });
    }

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
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut signal) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            signal.recv().await;
        } else {
            std::future::pending::<()>().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
    tracing::info!("shutting down");
}
