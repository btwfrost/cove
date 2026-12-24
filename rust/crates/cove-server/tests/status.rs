use axum::body::Body;
use axum::http::{Request, StatusCode};
use cove_server::{app, AppState};
use http_body_util::BodyExt;
use serde_json::Value;
use sqlx::postgres::PgPoolOptions;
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

fn keys(value: &Value) -> Vec<&str> {
    let mut keys: Vec<&str> = value
        .as_object()
        .expect("object")
        .keys()
        .map(String::as_str)
        .collect();
    keys.sort_unstable();
    keys
}

#[tokio::test]
async fn status_reports_node_fields_and_database_state() {
    let state = AppState::new("test-version", None, None);
    let (status, json) = get_json(state, "/api/status").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        keys(&json),
        vec![
            "checkedAt",
            "checkedServers",
            "countsAt",
            "data",
            "database",
            "email",
            "ok",
            "peerNetwork",
            "region",
            "regionName",
            "servers",
            "socket",
            "totalServers",
            "uptimeSeconds",
            "version",
            "voice",
            "voiceRooms",
        ]
    );
    assert_eq!(json["ok"], false);
    assert_eq!(json["version"], "test-version");
    assert_eq!(json["database"], "down");
    assert_eq!(json["data"], Value::Null);
    assert_eq!(json["countsAt"], Value::Null);
    assert!(json["checkedAt"].as_u64().is_some());
    assert!(json["uptimeSeconds"].as_u64().is_some());
    assert!(json["region"].is_string());
    assert!(json["regionName"].is_string());
    assert_eq!(json["voiceRooms"], 0);

    let servers = json["servers"].as_array().expect("servers array");
    assert_eq!(json["totalServers"], servers.len());
    let checked = servers
        .iter()
        .filter(|server| server["state"] != "unknown")
        .count();
    assert_eq!(json["checkedServers"], checked);
    for server in servers {
        assert_eq!(
            keys(server),
            vec!["blurb", "code", "here", "name", "rttMs", "state"]
        );
        assert!(server["code"].is_string());
        assert!(server["name"].is_string());
        assert!(server["blurb"].is_string());
        assert!(server["here"].is_boolean());
        assert!(matches!(
            server["state"].as_str(),
            Some("up" | "down" | "unknown")
        ));
        assert!(server["rttMs"].is_number() || server["rttMs"].is_null());
    }

    assert_eq!(keys(&json["socket"]), vec!["connections", "slowDownCloses"]);
    assert_eq!(json["socket"]["connections"], 0);
    assert_eq!(json["socket"]["slowDownCloses"], 0);
    assert_eq!(
        keys(&json["peerNetwork"]),
        vec!["answered", "configured", "enabled", "failed"]
    );
    assert_eq!(json["peerNetwork"]["enabled"], false);
    assert_eq!(json["peerNetwork"]["configured"], 0);
    assert_eq!(
        keys(&json["voice"]),
        vec![
            "drift",
            "duplicateEvents",
            "evictions",
            "localSeats",
            "peerErrors"
        ]
    );
    assert_eq!(json["voice"]["localSeats"], 0);
    assert_eq!(
        keys(&json["voice"]["drift"]),
        vec!["checkedAt", "staleSeats", "state"]
    );
    assert!(json["voice"]["drift"]["state"].is_string());
    assert_eq!(keys(&json["email"]), vec!["checkedAt", "lastSend", "state"]);
    assert!(json["email"]["state"].is_string());
    assert!(json["email"]["checkedAt"].as_u64().is_some());
}

#[tokio::test]
async fn invalid_database_url_reports_down() {
    let state = AppState::with_database_url("test-version", Some("not-a-valid-postgres-url"), None);
    let (status, json) = get_json(state, "/api/status").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["ok"], false);
    assert_eq!(json["database"], "down");
    assert_eq!(json["data"], Value::Null);
    assert_eq!(json["countsAt"], Value::Null);
}

#[tokio::test]
async fn status_counts_snapshot_and_servers_with_database() {
    let Ok(url) = std::env::var("DATABASE_URL") else {
        eprintln!("DATABASE_URL is not set; skipping status database test");
        return;
    };
    let pool = PgPoolOptions::new()
        .max_connections(2)
        .connect(&url)
        .await
        .expect("connect to the test database");
    cove_db::migrate(&pool)
        .await
        .expect("migrate the test database");
    let state = AppState::new("test-version", Some(pool), None);
    let (status, json) = get_json(state, "/api/status").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["database"], "up");
    assert!(json["ok"].as_bool().unwrap_or(false));
    assert!(json["countsAt"].as_u64().is_some());
    assert_eq!(keys(&json["data"]), vec!["guilds", "messages", "users"]);
    assert!(json["data"]["users"].as_i64().is_some());
    assert!(json["data"]["guilds"].as_i64().is_some());
    assert!(json["data"]["messages"].as_i64().is_some());
    for server in json["servers"].as_array().expect("servers") {
        if server["here"] == true {
            assert_eq!(server["state"], "up");
            assert_eq!(server["rttMs"], 0);
        }
    }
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
