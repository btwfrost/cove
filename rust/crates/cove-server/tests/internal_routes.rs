use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use cove_server::{app, AppState};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tower::ServiceExt;

const SECRET: &str = "0123456789abcdef";
const MACHINE: &str = "machine-test-1";

async fn call(
    state: &AppState,
    method: Method,
    uri: &str,
    headers: &[(&str, &str)],
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    for (name, value) in headers {
        builder = builder.header(*name, *value);
    }
    let body = match body {
        Some(value) => {
            builder = builder.header("content-type", "application/json");
            Body::from(value.to_string())
        }
        None => Body::empty(),
    };
    let response = app(state.clone())
        .oneshot(builder.body(body).expect("request builds"))
        .await
        .expect("router answers");
    let status = response.status();
    let bytes = response
        .into_body()
        .collect()
        .await
        .expect("body reads")
        .to_bytes();
    let json = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap_or(Value::Null)
    };
    (status, json)
}

fn auth_headers() -> Vec<(&'static str, &'static str)> {
    vec![("x-cove-bus", SECRET)]
}

/// One sequential test keeps the process-wide env and cached bus config
/// deterministic.
#[tokio::test]
async fn internal_peer_routes_match_node_auth_validation_and_local_state() {
    std::env::set_var("COVE_BUS_SECRET", SECRET);
    std::env::set_var("COVE_PEERS", "http://127.0.0.1:9");
    std::env::set_var("FLY_MACHINE_ID", MACHINE);
    std::env::set_var("FLY_REGION", "iad");
    let state = AppState::new("test-version", None, None);

    // Auth: bus secret required, proxy traffic refused, everything else 404.
    let (status, body) = call(&state, Method::GET, "/internal/online", &[], None).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "missing secret");
    assert_eq!(body, Value::Null);
    let (status, _) = call(
        &state,
        Method::GET,
        "/internal/online",
        &[("x-cove-bus", "wrong-secret-value")],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "wrong secret");
    let (status, _) = call(
        &state,
        Method::GET,
        "/internal/online",
        &[("x-cove-bus", SECRET), ("fly-client-ip", "203.0.113.9")],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "proxied request refused");

    // Online, voice and health snapshots read the local hub.
    let (tx_a, mut rx_a) = tokio::sync::mpsc::unbounded_channel();
    let (tx_b, _rx_b) = tokio::sync::mpsc::unbounded_channel();
    let (tx_keep, mut rx_keep) = tokio::sync::mpsc::unbounded_channel();
    let (tx_drop, mut rx_drop) = tokio::sync::mpsc::unbounded_channel();
    let (tx_other, mut rx_other) = tokio::sync::mpsc::unbounded_channel();
    state.realtime_hub().register("u1", tx_a);
    state.realtime_hub().register("u2", tx_b);
    state
        .realtime_hub()
        .register_with_token("u3", tx_keep, Some("keep-token".to_string()));
    state
        .realtime_hub()
        .register_with_token("u3", tx_drop, Some("other-token".to_string()));
    state
        .realtime_hub()
        .register_with_token("u4", tx_other, Some("other-token".to_string()));

    let (status, body) = call(
        &state,
        Method::GET,
        "/internal/online",
        &auth_headers(),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let online: Vec<&str> = body["userIds"]
        .as_array()
        .expect("online ids")
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(online.contains(&"u1") && online.contains(&"u3"));

    let room = "voice-room-1";
    state
        .realtime_hub()
        .voice()
        .join(room, "u1", cove_realtime::Seat::voice(false, false, 100));
    let (status, body) = call(
        &state,
        Method::GET,
        "/internal/voice",
        &auth_headers(),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["members"][0]["channelId"], room);
    assert_eq!(body["members"][0]["userId"], "u1");
    assert_eq!(body["members"][0]["joinedAt"], 100);

    let (status, body) = call(
        &state,
        Method::GET,
        "/internal/voice-health",
        &auth_headers(),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["machineId"], MACHINE);
    assert_eq!(body["members"][0]["userId"], "u1");
    assert!(body["members"][0].get("joinedAt").is_none());
    assert!(body["onlineIds"]
        .as_array()
        .is_some_and(|ids| !ids.is_empty()));

    let (status, body) = call(
        &state,
        Method::GET,
        "/internal/health",
        &auth_headers(),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["ok"], true);
    assert_eq!(body["region"], "iad");
    assert_eq!(body["machineId"], MACHINE);
    assert!(body["uptimeSeconds"].is_u64());

    // Bus event delivery: local only, drops own machine and duplicate ids.
    let event_id = "event-test-1";
    let payload = json!({ "type": "message:create", "message": { "id": "m1" } });
    let (status, _) = call(
        &state,
        Method::POST,
        "/internal/bus",
        &auth_headers(),
        Some(json!({
            "eventId": event_id,
            "from": "peer-machine",
            "userIds": ["u1"],
            "payload": payload,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(rx_a.try_recv().expect("delivered payload"), payload);
    let (status, _) = call(
        &state,
        Method::POST,
        "/internal/bus",
        &auth_headers(),
        Some(json!({
            "eventId": event_id,
            "from": "peer-machine",
            "userIds": ["u1"],
            "payload": payload,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(rx_a.try_recv().is_err(), "duplicate event id is dropped");
    let (status, _) = call(
        &state,
        Method::POST,
        "/internal/bus",
        &auth_headers(),
        Some(json!({
            "eventId": "event-test-self",
            "from": MACHINE,
            "userIds": ["u1"],
            "payload": payload,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(rx_a.try_recv().is_err(), "own event is dropped");
    let (status, body) = call(
        &state,
        Method::POST,
        "/internal/bus",
        &auth_headers(),
        Some(json!({ "userIds": "bad", "payload": payload })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body, json!({ "error": "bad event" }));

    // Revoke routes close the matching local sockets.
    let (status, body) = call(
        &state,
        Method::POST,
        "/internal/revoke-user",
        &auth_headers(),
        Some(json!({ "userId": "u3", "keepToken": "keep-token" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["closed"], 1);
    assert!(
        rx_keep.try_recv().is_err(),
        "the kept session socket stays open"
    );
    assert!(rx_drop.try_recv().is_ok(), "other session socket closes");
    let (status, body) = call(
        &state,
        Method::POST,
        "/internal/revoke-user",
        &auth_headers(),
        Some(json!({ "userId": "u4" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["closed"], 1);
    let close = rx_other.try_recv().expect("close control");
    assert_eq!(close["__cove_close__"]["code"], 4401);
    let (status, body) = call(
        &state,
        Method::POST,
        "/internal/revoke-user",
        &auth_headers(),
        Some(json!({ "userId": "" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body, json!({ "error": "bad user" }));

    let (tx_b2, mut rx_b2) = tokio::sync::mpsc::unbounded_channel();
    state
        .realtime_hub()
        .register_with_token("u5", tx_b2, Some("session-token".to_string()));
    let (status, body) = call(
        &state,
        Method::POST,
        "/internal/revoke-session",
        &auth_headers(),
        Some(json!({ "token": "session-token" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["closed"], 1);
    assert!(rx_b2.try_recv().is_ok());
    let (status, body) = call(
        &state,
        Method::POST,
        "/internal/revoke-session",
        &auth_headers(),
        Some(json!({ "token": "" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body, json!({ "error": "bad session" }));

    // Voice eviction routes.
    let room2 = "voice-room-2";
    let dm_room = "dm:1234-abcd";
    state
        .realtime_hub()
        .voice()
        .join(room2, "u1", cove_realtime::Seat::voice(false, false, 200));
    state
        .realtime_hub()
        .voice()
        .join(room2, "u2", cove_realtime::Seat::voice(false, false, 210));
    state
        .realtime_hub()
        .voice()
        .join(dm_room, "u1", cove_realtime::Seat::voice(false, false, 220));

    let (status, body) = call(
        &state,
        Method::POST,
        "/internal/evict-voice",
        &auth_headers(),
        Some(json!({ "guildId": "g1", "channelId": room2, "userId": "u1" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["left"], 1);
    assert_eq!(
        state.realtime_hub().voice().room_members(room2),
        vec!["u2".to_string()]
    );

    let (status, body) = call(
        &state,
        Method::POST,
        "/internal/evict-voice",
        &auth_headers(),
        Some(json!({ "guildId": "g1", "channelIds": [room, room2] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["left"], 2);
    assert!(state.realtime_hub().voice().room_members(room).is_empty());
    assert!(state.realtime_hub().voice().room_members(room2).is_empty());

    let (status, body) = call(
        &state,
        Method::POST,
        "/internal/evict-voice",
        &auth_headers(),
        Some(json!({ "guildId": "g1", "channelIds": null })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body, json!({ "error": "bad voice eviction" }));

    let (status, body) = call(
        &state,
        Method::POST,
        "/internal/evict-dm-voice",
        &auth_headers(),
        Some(json!({ "roomId": dm_room, "userIds": ["u1", "u1"] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["left"], 1);
    assert!(state
        .realtime_hub()
        .voice()
        .room_members(dm_room)
        .is_empty());
    let (status, body) = call(
        &state,
        Method::POST,
        "/internal/evict-dm-voice",
        &auth_headers(),
        Some(json!({ "roomId": "bad-room", "userIds": ["u1"] })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body, json!({ "error": "bad voice eviction" }));

    // Stage patch normalizes seat rules.
    let stage = "stage-room";
    state.realtime_hub().voice().join(
        stage,
        "u2",
        cove_realtime::Seat::stage("listener", true, false, 300),
    );
    let (status, body) = call(
        &state,
        Method::POST,
        "/internal/voice-stage",
        &auth_headers(),
        Some(json!({
            "channelId": stage,
            "userId": "u2",
            "patch": { "stageRole": "speaker", "handRaised": true },
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, json!({ "ok": true }));
    let seat = state
        .realtime_hub()
        .voice()
        .seat(stage, "u2")
        .expect("seat");
    assert_eq!(seat.stage_role.as_deref(), Some("speaker"));
    assert!(!seat.hand_raised, "a speaker never keeps a raised hand");
    let (status, body) = call(
        &state,
        Method::POST,
        "/internal/voice-stage",
        &auth_headers(),
        Some(json!({
            "channelId": stage,
            "userId": "u2",
            "patch": { "stageRole": "listener", "muted": false },
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, json!({ "ok": true }));
    let seat = state
        .realtime_hub()
        .voice()
        .seat(stage, "u2")
        .expect("seat");
    assert_eq!(seat.stage_role.as_deref(), Some("listener"));
    assert!(seat.muted, "a listener is always muted");
    let (status, body) = call(
        &state,
        Method::POST,
        "/internal/voice-stage",
        &auth_headers(),
        Some(json!({ "channelId": stage, "userId": "missing", "patch": {} })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, json!({ "ok": false }));
    let (status, body) = call(
        &state,
        Method::POST,
        "/internal/voice-stage",
        &auth_headers(),
        Some(json!({ "channelId": stage, "userId": "u2", "patch": "bad" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body, json!({ "error": "bad voice stage update" }));

    // Seat eviction respects the joinedAt guard and reports rooms once.
    let (status, body) = call(
        &state,
        Method::POST,
        "/internal/evict-voice-seats",
        &auth_headers(),
        Some(json!({ "seats": [{ "roomId": stage, "userId": "u2", "maxJoinedAt": 250 }] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["left"], 0, "newer seat is kept");
    assert_eq!(
        state.realtime_hub().voice().room_members(stage),
        vec!["u2".to_string()]
    );
    let seats = vec![
        json!({ "roomId": stage, "userId": "u2", "maxJoinedAt": 350 }),
        json!({ "roomId": stage, "userId": "u2", "maxJoinedAt": 350 }),
    ];
    let (status, body) = call(
        &state,
        Method::POST,
        "/internal/evict-voice-seats",
        &auth_headers(),
        Some(json!({ "seats": seats })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["left"], 1);
    assert_eq!(body["removed"], json!([stage]));
    assert!(state.realtime_hub().voice().room_members(stage).is_empty());
    let (status, body) = call(
        &state,
        Method::POST,
        "/internal/evict-voice-seats",
        &auth_headers(),
        Some(json!({ "seats": [{ "roomId": stage, "userId": "u2", "maxJoinedAt": "bad" }] })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body, json!({ "error": "bad voice eviction" }));

    let (status, body) = call(
        &state,
        Method::POST,
        "/internal/forget",
        &auth_headers(),
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(body, Value::Null);
}
