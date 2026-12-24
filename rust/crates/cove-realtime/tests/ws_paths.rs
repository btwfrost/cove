//! End-to-end `/ws` path tests: Origin refusal, signed-out close, cookie auth,
//! `ready`, heartbeat, ping, typing, presence, shared-hub delivery and close.

use cove_realtime::{router, Hub, RealtimeState};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use sqlx::postgres::PgPoolOptions;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::{HeaderName, HeaderValue};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};
use uuid::Uuid;

type Ws = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

async fn test_pool() -> Option<sqlx::PgPool> {
    let Ok(url) = std::env::var("DATABASE_URL") else {
        eprintln!("DATABASE_URL is not set; skipping cove-realtime websocket path test");
        return None;
    };
    let pool = PgPoolOptions::new()
        .max_connections(3)
        .connect(&url)
        .await
        .expect("connect to the test database");
    cove_db::migrate(&pool)
        .await
        .expect("migrate the test database");
    Some(pool)
}

async fn serve(state: RealtimeState) -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind test listener");
    let address = listener.local_addr().expect("listener address");
    let app = router(state);
    tokio::spawn(async move {
        axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .expect("serve realtime test app");
    });
    address
}

async fn connect(address: SocketAddr, headers: &[(&str, &str)]) -> Ws {
    let mut request = format!("ws://{address}/ws")
        .into_client_request()
        .expect("websocket request");
    for (name, value) in headers {
        request.headers_mut().insert(
            HeaderName::from_bytes(name.as_bytes()).expect("header name"),
            HeaderValue::from_str(value).expect("header value"),
        );
    }
    let (socket, _) = connect_async(request).await.expect("websocket connect");
    socket
}

async fn recv_message(ws: &mut Ws, wait: Duration) -> Option<Message> {
    match tokio::time::timeout(wait, ws.next()).await {
        Ok(Some(Ok(message))) => Some(message),
        _ => None,
    }
}

async fn next_json(ws: &mut Ws) -> Value {
    let message = recv_message(ws, Duration::from_secs(5))
        .await
        .expect("frame before timeout");
    match message {
        Message::Text(text) => serde_json::from_str(&text).expect("JSON frame"),
        other => panic!("unexpected frame: {other:?}"),
    }
}

async fn wait_for_type(ws: &mut Ws, kind: &str) -> Value {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let left = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(!left.is_zero(), "timed out waiting for {kind}");
        let message = recv_message(ws, left)
            .await
            .unwrap_or_else(|| panic!("connection ended before {kind}"));
        match message {
            Message::Text(text) => {
                let value: Value = serde_json::from_str(&text).expect("JSON frame");
                if value.get("type").and_then(Value::as_str) == Some(kind) {
                    return value;
                }
            }
            Message::Ping(_) | Message::Pong(_) => {}
            other => panic!("unexpected frame while waiting for {kind}: {other:?}"),
        }
    }
}

async fn expect_close(ws: &mut Ws, code: u16) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let left = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(!left.is_zero(), "timed out waiting for close {code}");
        let Some(message) = recv_message(ws, left).await else {
            panic!("connection ended without close frame {code}");
        };
        match message {
            Message::Close(Some(frame)) => {
                assert_eq!(u16::from(frame.code), code);
                return;
            }
            Message::Close(None) => panic!("close frame without code, wanted {code}"),
            Message::Ping(_) | Message::Pong(_) => {}
            other => panic!("unexpected frame before close {code}: {other:?}"),
        }
    }
}

#[tokio::test]
async fn origin_and_signed_out_paths_close_with_node_codes() {
    let address = serve(RealtimeState::new(None, None)).await;

    let mut bad_origin = connect(address, &[("origin", "http://evil.test")]).await;
    expect_close(&mut bad_origin, 4403).await;

    let mut signed_out = connect(address, &[]).await;
    expect_close(&mut signed_out, 4401).await;
}

#[tokio::test]
async fn session_socket_paths_and_shared_hub_delivery() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let suffix = Uuid::new_v4().simple().to_string();
    let short = &suffix[..12];
    let user_id = Uuid::new_v4().to_string();
    let peer_id = Uuid::new_v4().to_string();
    let guild_id = Uuid::new_v4().to_string();
    let channel_id = Uuid::new_v4().to_string();
    let token = format!("ws-token-user-{short}");
    let peer_token = format!("ws-token-peer-{short}");
    let now = now_ms();
    for (id, label) in [(&user_id, "a"), (&peer_id, "b")] {
        sqlx::query(
            "INSERT INTO users
               (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
             VALUES ($1, $2, $3, 'x', '#334455', '1234', 'online', $4)",
        )
        .bind(id)
        .bind(format!("ws{label}{short}"))
        .bind(format!("WS User {label}"))
        .bind(now)
        .execute(&pool)
        .await
        .expect("insert user");
    }
    for (token, id) in [(&token, &user_id), (&peer_token, &peer_id)] {
        sqlx::query(
            "INSERT INTO sessions (token, user_id, created_at, device, last_seen_at)
             VALUES ($1, $2, $3, 'WS path test', $3)",
        )
        .bind(token)
        .bind(id)
        .bind(now)
        .execute(&pool)
        .await
        .expect("insert session");
    }
    sqlx::query(
        "INSERT INTO guilds (id, name, icon_color, owner_id, created_at)
         VALUES ($1, 'WS Guild', '#445566', $2, $3)",
    )
    .bind(&guild_id)
    .bind(&user_id)
    .bind(now)
    .execute(&pool)
    .await
    .expect("insert guild");
    for (id, role) in [(&user_id, "owner"), (&peer_id, "member")] {
        sqlx::query(
            "INSERT INTO guild_members (guild_id, user_id, role, joined_at)
             VALUES ($1, $2, $3, $4)",
        )
        .bind(&guild_id)
        .bind(id)
        .bind(role)
        .bind(now)
        .execute(&pool)
        .await
        .expect("insert member");
    }
    sqlx::query(
        "INSERT INTO channels (id, guild_id, name, type, topic, position, created_at)
         VALUES ($1, $2, 'general', 'text', '', 0, $3)",
    )
    .bind(&channel_id)
    .bind(&guild_id)
    .bind(now)
    .execute(&pool)
    .await
    .expect("insert channel");

    let hub = Arc::new(Hub::new());
    let state = RealtimeState::new(Some(pool.clone()), None).with_hub(hub.clone());
    let address = serve(state.clone()).await;

    let peer_cookie = format!("cove_session={peer_token}");
    let mut peer = connect(address, &[("cookie", peer_cookie.as_str())]).await;
    let peer_ready = next_json(&mut peer).await;
    assert_eq!(peer_ready["type"], "ready");
    assert!(peer_ready["voice"].is_array());

    let cookie = format!("cove_session={token}");
    let mut user = connect(address, &[("cookie", cookie.as_str())]).await;
    let ready = next_json(&mut user).await;
    assert_eq!(ready["type"], "ready");
    assert!(ready["now"].is_number());
    assert!(ready["voice"].is_array());
    assert!(
        ready["presences"]
            .as_array()
            .expect("presences array")
            .iter()
            .any(|entry| entry["userId"] == peer_id),
        "ready snapshot lists the online peer"
    );
    let online = wait_for_type(&mut peer, "presence").await;
    assert_eq!(online["userId"], user_id);
    assert_eq!(online["status"], "online");

    user.send(Message::Text(
        json!({ "type": "heartbeat" }).to_string().into(),
    ))
    .await
    .expect("heartbeat");
    let ack = next_json(&mut user).await;
    assert_eq!(ack["type"], "heartbeat:ack");
    assert!(ack["now"].is_number());

    user.send(Message::Text(json!({ "type": "ping" }).to_string().into()))
        .await
        .expect("ping");
    let pong = next_json(&mut user).await;
    assert_eq!(pong["type"], "pong");
    assert!(pong["at"].is_number());

    user.send(Message::Text(
        json!({ "type": "typing", "channelId": channel_id })
            .to_string()
            .into(),
    ))
    .await
    .expect("typing");
    let typing = wait_for_type(&mut peer, "typing").await;
    assert_eq!(typing["channelId"], channel_id);
    assert_eq!(typing["userId"], user_id);
    assert_eq!(typing["displayName"], "WS User a");

    user.send(Message::Text(
        json!({ "type": "status", "status": "dnd" })
            .to_string()
            .into(),
    ))
    .await
    .expect("status");
    let status = wait_for_type(&mut peer, "presence").await;
    assert_eq!(status["userId"], user_id);
    assert_eq!(status["status"], "dnd");
    assert_eq!(state.presence_of(&user_id), "dnd");
    let stored: String = sqlx::query_scalar("SELECT status FROM users WHERE id = $1")
        .bind(&user_id)
        .fetch_one(&pool)
        .await
        .expect("stored status");
    assert_eq!(stored, "dnd");

    // The same hub handle serves HTTP route broadcasts and `/ws` sockets.
    hub.send_to_users(
        &[user_id.clone(), peer_id.clone()],
        &json!({
            "type": "message:create",
            "message": { "id": "m-broadcast", "channelId": channel_id },
            "author": { "id": user_id },
        }),
    );
    let user_frame = next_json(&mut user).await;
    assert_eq!(user_frame["type"], "message:create");
    assert_eq!(user_frame["message"]["id"], "m-broadcast");
    let peer_frame = next_json(&mut peer).await;
    assert_eq!(peer_frame["type"], "message:create");
    assert_eq!(peer_frame["message"]["id"], "m-broadcast");

    user.close(None).await.expect("close user socket");
    let offline = wait_for_type(&mut peer, "presence").await;
    assert_eq!(offline["userId"], user_id);
    assert_eq!(offline["status"], "offline");

    let mut invalid = connect(address, &[("cookie", "cove_session=ws-invalid-token")]).await;
    expect_close(&mut invalid, 4401).await;
}

async fn expect_close_with_reason(ws: &mut Ws, code: u16, reason: &str) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let left = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(
            !left.is_zero(),
            "timed out waiting for close {code} {reason}"
        );
        let Some(message) = recv_message(ws, left).await else {
            panic!("connection ended without close frame {code}");
        };
        match message {
            Message::Close(Some(frame)) => {
                assert_eq!(u16::from(frame.code), code);
                assert_eq!(frame.reason.as_str(), reason);
                return;
            }
            Message::Close(None) => panic!("close frame without code, wanted {code}"),
            Message::Ping(_) | Message::Pong(_) => {}
            other => panic!("unexpected frame before close {code}: {other:?}"),
        }
    }
}

#[tokio::test]
async fn hub_close_session_and_close_user_end_sockets_with_4401() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let suffix = Uuid::new_v4().simple().to_string();
    let short = &suffix[..12];
    let user_id = Uuid::new_v4().to_string();
    let token_a = format!("ws-close-a-{short}");
    let token_b = format!("ws-close-b-{short}");
    let now = now_ms();
    sqlx::query(
        "INSERT INTO users
           (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
         VALUES ($1, $2, 'Close User', 'x', '#334455', '1234', 'online', $3)",
    )
    .bind(&user_id)
    .bind(format!("wc{short}"))
    .bind(now)
    .execute(&pool)
    .await
    .expect("insert close user");
    for token in [&token_a, &token_b] {
        sqlx::query(
            "INSERT INTO sessions (token, user_id, created_at, device, last_seen_at)
             VALUES ($1, $2, $3, 'WS close test', $3)",
        )
        .bind(token)
        .bind(&user_id)
        .bind(now)
        .execute(&pool)
        .await
        .expect("insert close session");
    }
    let hub = Arc::new(Hub::new());
    let state = RealtimeState::new(Some(pool), None).with_hub(hub.clone());
    let address = serve(state).await;
    let cookie_a = format!("cove_session={token_a}");
    let cookie_b = format!("cove_session={token_b}");
    let mut socket_a = connect(address, &[("cookie", cookie_a.as_str())]).await;
    assert_eq!(next_json(&mut socket_a).await["type"], "ready");
    let mut socket_b = connect(address, &[("cookie", cookie_b.as_str())]).await;
    assert_eq!(next_json(&mut socket_b).await["type"], "ready");

    assert_eq!(hub.close_session(&token_a, "account suspended"), 1);
    expect_close_with_reason(&mut socket_a, 4401, "account suspended").await;
    assert!(
        recv_message(&mut socket_b, Duration::from_millis(150))
            .await
            .is_none(),
        "another session stays open"
    );

    assert_eq!(hub.close_user(&user_id, "account deleted"), 1);
    expect_close_with_reason(&mut socket_b, 4401, "account deleted").await;
}
