//! Standalone preview server for the Rust web UI.
//!
//! Run with `cargo run -p cove-web`, then open <http://127.0.0.1:3000/>.

use std::net::SocketAddr;

use tokio::net::TcpListener;

#[tokio::main]
async fn main() {
    let host = std::env::var("HOST").unwrap_or_else(|_| "127.0.0.1".to_string());
    let port = std::env::var("COVE_WEB_PORT")
        .or_else(|_| std::env::var("PORT"))
        .ok()
        .and_then(|value| value.parse::<u16>().ok())
        .unwrap_or(3000);
    let address = format!("{host}:{port}");
    let listener = TcpListener::bind(&address)
        .await
        .unwrap_or_else(|error| panic!("could not bind {address}: {error}"));
    eprintln!("cove-web preview listening on http://{address}");
    if let Err(error) = axum::serve(
        listener,
        cove_web::router().into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async {
        let _ = tokio::signal::ctrl_c().await;
    })
    .await
    {
        eprintln!("cove-web stopped with an error: {error}");
        std::process::exit(1);
    }
}
