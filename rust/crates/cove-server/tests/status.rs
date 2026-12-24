use axum::body::Body;
use axum::http::{Request, StatusCode};
use cove_server::{app, AppState};
use http_body_util::BodyExt;
use serde_json::Value;
use tower::ServiceExt;

async fn get_json(state: AppState, uri: &str) -> (StatusCode, Value) {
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
    let json = serde_json::from_slice(&bytes).expect("body is JSON");
    (status, json)
}

#[tokio::test]
async fn status_reports_version_and_database_state() {
    let state = AppState::new("test-version", None, None);
    let (status, json) = get_json(state, "/api/status").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["ok"], true);
    assert_eq!(json["version"], "test-version");
    assert_eq!(json["database"], "not_configured");
    assert!(json["checkedAt"].as_u64().is_some());
    assert!(json["uptimeSeconds"].as_u64().is_some());
    assert_eq!(json["peerNetwork"]["enabled"], false);
    assert_eq!(json["peerNetwork"]["configured"], 0);
    assert_eq!(json["voice"]["localSeats"], 0);
    assert!(json["voice"]["drift"]["state"].is_string());
}

#[tokio::test]
async fn invalid_database_url_reports_down_not_unconfigured() {
    let state = AppState::with_database_url("test-version", Some("not-a-valid-postgres-url"), None);
    let (status, json) = get_json(state, "/api/status").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["ok"], false);
    assert_eq!(json["database"], "down");
}

#[tokio::test]
async fn health_answers_ok() {
    let state = AppState::new("test-version", None, None);
    let (status, json) = get_json(state, "/api/health").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json, serde_json::json!({ "ok": true }));
}

#[tokio::test]
async fn push_key_shows_when_push_is_configured() {
    let off = AppState::new("test-version", None, None);
    let (status, json) = get_json(off, "/api/push/key").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        json,
        serde_json::json!({ "enabled": false, "publicKey": null })
    );

    let public_only = AppState::new("test-version", None, Some("public-test-key".to_string()));
    let (status, json) = get_json(public_only, "/api/push/key").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        json,
        serde_json::json!({ "enabled": false, "publicKey": null })
    );

    let on = AppState::new("test-version", None, Some("public-test-key".to_string()))
        .with_push_private_key(Some("private-test-key"));
    let (status, json) = get_json(on, "/api/push/key").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        json,
        serde_json::json!({ "enabled": true, "publicKey": "public-test-key" })
    );
}
