use axum::body::Body;
use axum::http::{Request, StatusCode};
use base64::Engine;
use cove_realtime::Seat;
use cove_server::{app, AppState};
use hmac::{Hmac, Mac};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::time::{SystemTime, UNIX_EPOCH};
use tower::ServiceExt;

type HmacSha256 = Hmac<Sha256>;

const KEY: &str = "devkey";
const SECRET: &str = "0123456789abcdef0123456789abcdef";

fn now_seconds() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0)
}

fn b64url(bytes: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

fn webhook_token(raw: &[u8], overrides: Value) -> String {
    let now = now_seconds();
    let header = b64url(br#"{"alg":"HS256","typ":"JWT"}"#);
    let mut claims = json!({
        "iss": KEY,
        "nbf": now - 1,
        "exp": now + 300,
        "sha256": base64::engine::general_purpose::STANDARD.encode(Sha256::digest(raw)),
    });
    if let (Some(target), Value::Object(extra)) = (claims.as_object_mut(), overrides) {
        for (key, value) in extra {
            target.insert(key, value);
        }
    }
    let body = b64url(serde_json::to_string(&claims).unwrap().as_bytes());
    let data = format!("{header}.{body}");
    let mut mac = HmacSha256::new_from_slice(SECRET.as_bytes()).unwrap();
    mac.update(data.as_bytes());
    let signature = b64url(&mac.finalize().into_bytes());
    format!("{data}.{signature}")
}

async fn post_webhook(
    state: &AppState,
    raw: &[u8],
    authorization: Option<&str>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method("POST")
        .uri("/api/sfu/webhook")
        .header("content-type", "application/webhook+json");
    if let Some(authorization) = authorization {
        builder = builder.header("authorization", authorization);
    }
    let response = app(state.clone())
        .oneshot(builder.body(Body::from(raw.to_vec())).unwrap())
        .await
        .expect("router answers");
    let status = response.status();
    let bytes = response
        .into_body()
        .collect()
        .await
        .expect("body reads")
        .to_bytes();
    let value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, value)
}

#[tokio::test]
async fn sfu_webhook_checks_signature_and_cleans_up_voice_seats() {
    let old_env = [
        ("SFU_URL", std::env::var("SFU_URL").ok()),
        ("SFU_API_KEY", std::env::var("SFU_API_KEY").ok()),
        ("SFU_API_SECRET", std::env::var("SFU_API_SECRET").ok()),
    ];
    std::env::remove_var("SFU_URL");
    std::env::remove_var("SFU_API_KEY");
    std::env::remove_var("SFU_API_SECRET");
    let state = AppState::new("test-version", None, None);
    let body = br#"{"event":"participant_left","room":{"name":"channel:room-1"},"participant":{"identity":"user-1"}}"#;

    let (status, value) = post_webhook(&state, body, Some("anything")).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        value["error"],
        "SFU voice is not configured on this server."
    );

    std::env::set_var("SFU_URL", "http://127.0.0.1:7880");
    std::env::set_var("SFU_API_KEY", KEY);
    std::env::set_var("SFU_API_SECRET", SECRET);

    let (status, value) = post_webhook(&state, body, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(value["error"], "Bad SFU webhook signature.");

    let token = webhook_token(body, json!({}));
    let (status, _) = post_webhook(&state, br#"{"event":"participant_left"}"#, Some(&token)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "body hash must match");

    let expired = webhook_token(body, json!({ "exp": now_seconds() - 60 }));
    let (status, _) = post_webhook(&state, body, Some(&expired)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let bad_json = br#"{"event":"participant_left","id":"bad-json""#;
    let bad_token = webhook_token(bad_json, json!({}));
    let (status, _) = post_webhook(&state, bad_json, Some(&bad_token)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // participant_left removes one local seat and sends voice:leave to it.
    let hub = state.realtime_hub();
    hub.voice()
        .join("room-1", "user-1", Seat::voice(true, false, 1));
    hub.voice()
        .join("room-1", "user-2", Seat::voice(false, false, 2));
    let (tx_one, mut rx_one) = tokio::sync::mpsc::channel(64);
    let (tx_two, _rx_two) = tokio::sync::mpsc::channel(64);
    hub.register("user-1", tx_one);
    hub.register("user-2", tx_two);
    let left = br#"{"event":"participant_left","id":"evt-left-1","room":{"name":"channel:room-1"},"participant":{"identity":"user-1"}}"#;
    let left_token = webhook_token(left, json!({}));
    let (status, value) = post_webhook(&state, left, Some(&left_token)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(value, json!({ "ok": true }));
    assert_eq!(hub.voice().room_members("room-1"), vec!["user-2"]);
    let event = rx_one.try_recv().expect("target gets voice:leave");
    assert_eq!(event["type"], "voice:leave");
    assert_eq!(event["channelId"], "room-1");
    assert_eq!(event["userId"], "user-1");

    // A duplicate event id is acknowledged without acting again.
    hub.voice()
        .join("room-1", "user-1", Seat::voice(true, false, 3));
    let (status, value) = post_webhook(&state, left, Some(&webhook_token(left, json!({})))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(value, json!({ "ok": true }));
    let members = hub.voice().room_members("room-1");
    assert_eq!(
        members.len(),
        2,
        "duplicate event id must not remove the rejoined seat"
    );
    assert!(members.iter().any(|id| id == "user-1"));
    assert!(members.iter().any(|id| id == "user-2"));

    // A DM call room name `dm:<id>` cleans up its own seat key and sends the
    // leave event to the participant.
    hub.voice()
        .join("dm:dm-webhook-1", "user-3", Seat::voice(true, false, 4));
    let (tx_three, mut rx_three) = tokio::sync::mpsc::channel(64);
    hub.register("user-3", tx_three);
    let dm_left = br#"{"event":"participant_left","id":"evt-dm-left-1","room":{"name":"dm:dm-webhook-1"},"participant":{"identity":"user-3"}}"#;
    let (status, value) =
        post_webhook(&state, dm_left, Some(&webhook_token(dm_left, json!({})))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(value, json!({ "ok": true }));
    assert!(hub.voice().room_members("dm:dm-webhook-1").is_empty());
    let dm_event = rx_three
        .try_recv()
        .expect("DM participant gets voice:leave");
    assert_eq!(dm_event["type"], "voice:leave");
    assert_eq!(dm_event["channelId"], "dm:dm-webhook-1");
    assert_eq!(dm_event["userId"], "user-3");

    // room_finished clears every local seat in the room.
    let finished =
        br#"{"event":"room_finished","id":"evt-finished-1","room":{"name":"channel:room-1"}}"#;
    let (status, value) =
        post_webhook(&state, finished, Some(&webhook_token(finished, json!({})))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(value, json!({ "ok": true }));
    assert!(hub.voice().room_members("room-1").is_empty());

    // A delayed SFU cleanup never evicts a seat that joined the same room
    // again after the old SFU participant or room started.
    let joined_ms = now_seconds() as u64 * 1000;
    hub.voice().join(
        "room-stale",
        "user-rejoined",
        Seat::voice(true, false, joined_ms),
    );
    let (tx_rejoin, mut rx_rejoin) = tokio::sync::mpsc::channel(64);
    hub.register("user-rejoined", tx_rejoin);
    let stale_left = json!({
        "event": "participant_left",
        "id": "evt-left-stale",
        "room": { "name": "channel:room-stale" },
        "participant": {
            "identity": "user-rejoined",
            "joinedAtMs": joined_ms.saturating_sub(60_000),
        },
    });
    let stale_left = serde_json::to_vec(&stale_left).unwrap();
    let (status, _) = post_webhook(
        &state,
        &stale_left,
        Some(&webhook_token(&stale_left, json!({}))),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        hub.voice().room_members("room-stale"),
        vec!["user-rejoined"]
    );
    assert!(
        rx_rejoin.try_recv().is_err(),
        "a stale leave must not tell the newer seat to leave"
    );
    let stale_finished = json!({
        "event": "room_finished",
        "id": "evt-finished-stale",
        "createdAt": now_seconds().saturating_sub(60) as u64,
        "room": {
            "name": "channel:room-stale",
            "creationTimeMs": joined_ms.saturating_sub(120_000),
        },
    });
    let stale_finished = serde_json::to_vec(&stale_finished).unwrap();
    let (status, _) = post_webhook(
        &state,
        &stale_finished,
        Some(&webhook_token(&stale_finished, json!({}))),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        hub.voice().room_members("room-stale"),
        vec!["user-rejoined"]
    );
    assert!(
        rx_rejoin.try_recv().is_err(),
        "a stale room finish must not tell the newer seat to leave"
    );
    // The room was created before the participant joined; the finish event
    // time still clears their seat when the old room ends.
    let fresh_finished = json!({
        "event": "room_finished",
        "id": "evt-finished-fresh",
        "createdAt": now_seconds() as u64,
        "room": {
            "name": "channel:room-stale",
            "creationTimeMs": joined_ms.saturating_sub(120_000),
        },
    });
    let fresh_finished = serde_json::to_vec(&fresh_finished).unwrap();
    let (status, _) = post_webhook(
        &state,
        &fresh_finished,
        Some(&webhook_token(&fresh_finished, json!({}))),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(hub.voice().room_members("room-stale").is_empty());
    assert_eq!(
        rx_rejoin.try_recv().expect("fresh finish sends leave")["type"],
        "voice:leave"
    );

    // A signed unknown event is acknowledged.
    let other =
        br#"{"event":"participant_joined","id":"evt-joined-1","room":{"name":"channel:room-1"}}"#;
    let (status, value) = post_webhook(&state, other, Some(&webhook_token(other, json!({})))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(value, json!({ "ok": true }));

    for (name, value) in old_env {
        match value {
            Some(value) => std::env::set_var(name, value),
            None => std::env::remove_var(name),
        }
    }
}
