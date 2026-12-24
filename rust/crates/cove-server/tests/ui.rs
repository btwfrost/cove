use axum::body::Body;
use axum::http::{Request, StatusCode};
use axum::routing::get as axum_get;
use axum::Router;
use cove_server::{app, AppState};
use http_body_util::BodyExt;
use tower::ServiceExt;

async fn get(state: AppState, uri: &str) -> (StatusCode, String) {
    let response = app(state)
        .oneshot(
            Request::builder()
                .uri(uri)
                .body(Body::empty())
                .expect("request builds"),
        )
        .await
        .expect("router answers");
    let status = response.status();
    let bytes = response
        .into_body()
        .collect()
        .await
        .expect("body reads")
        .to_bytes();
    (status, String::from_utf8_lossy(&bytes).into_owned())
}

#[tokio::test]
async fn cove_web_router_works_alone() {
    let response = cove_web::router()
        .oneshot(
            Request::builder()
                .uri("/login")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let merged = Router::new()
        .route("/api/status", axum_get(|| async { "ok" }))
        .merge(cove_web::router());
    let response = merged
        .oneshot(
            Request::builder()
                .uri("/login")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
}

#[tokio::test]
async fn rust_web_ui_routes_are_served_by_the_api_app() {
    let state = AppState::new("test-version", None, None);
    for uri in [
        "/",
        "/app",
        "/login",
        "/register",
        "/verify-email",
        "/forgot-password",
        "/reset-password",
        "/assets/app.css",
        "/assets/app.js",
    ] {
        let (status, body) = get(state.clone(), uri).await;
        assert_eq!(status, StatusCode::OK, "{uri} returned {status}");
        assert!(!body.is_empty(), "{uri} was empty");
    }
    let (_, login) = get(state.clone(), "/login").await;
    assert!(login.contains("data-auth-mode=\"login\""));
    let (_, app) = get(state, "/app").await;
    assert!(app.contains("data-cove-app"));
}
