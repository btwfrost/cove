//! End-to-end bot gateway path tests: bot:ready, heartbeat, frame conversion,
//! durable dispatch, resume replay, intents and invalid resume close.

use cove_realtime::{bot, hash_bot_token, router, Hub, RealtimeState};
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
        eprintln!("DATABASE_URL is not set; skipping bot gateway path test");
        return None;
    };
    let pool = PgPoolOptions::new()
        .max_connections(4)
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

async fn connect_bot(address: SocketAddr, token: &str) -> Ws {
    let mut request = format!("ws://{address}/ws")
        .into_client_request()
        .expect("websocket request");
    request.headers_mut().insert(
        HeaderName::from_static("authorization"),
        HeaderValue::from_str(&format!("Bearer {token}")).expect("header value"),
    );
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

async fn expect_close_with_reason(ws: &mut Ws, code: u16, reason: &str) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let left = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(
            !left.is_zero(),
            "timed out waiting for close {code} {reason}"
        );
        let Some(message) = recv_message(ws, left).await else {
            panic!("connection ended without close frame {code} {reason}");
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

struct BotFixture {
    pool: sqlx::PgPool,
    hub: Arc<Hub>,
    state: RealtimeState,
    owner_id: String,
    bot_id: String,
    token: String,
    guild_id: String,
    channel_id: String,
}

async fn fixture(intents: i32) -> Option<BotFixture> {
    let pool = test_pool().await?;
    let suffix = Uuid::new_v4().simple().to_string();
    let short = &suffix[..12];
    let owner_id = Uuid::new_v4().to_string();
    let bot_id = Uuid::new_v4().to_string();
    let guild_id = Uuid::new_v4().to_string();
    let channel_id = Uuid::new_v4().to_string();
    let token = format!("cove_bot_{suffix}");
    let now = now_ms();
    for (id, label, display, is_bot) in [
        (&owner_id, "o", "Bot Owner", false),
        (&bot_id, "b", "Gateway Bot", true),
    ] {
        sqlx::query(
            "INSERT INTO users
               (id, username, display_name, password_hash, avatar_color, tag, status, created_at, is_bot)
             VALUES ($1, $2, $3, 'x', '#334455', '1234', 'online', $4, $5)",
        )
        .bind(id)
        .bind(format!("bt{label}{short}"))
        .bind(display)
        .bind(now)
        .bind(is_bot)
        .execute(&pool)
        .await
        .expect("insert bot fixture user");
    }
    sqlx::query(
        "INSERT INTO bots (user_id, owner_id, token_hash, created_at, scopes, intents)
         VALUES ($1, $2, $3, $4, 'read,write', $5)",
    )
    .bind(&bot_id)
    .bind(&owner_id)
    .bind(hash_bot_token(&token))
    .bind(now)
    .bind(intents)
    .execute(&pool)
    .await
    .expect("insert bot row");
    sqlx::query(
        "INSERT INTO guilds (id, name, icon_color, owner_id, created_at)
         VALUES ($1, 'Bot Guild', '#445566', $2, $3)",
    )
    .bind(&guild_id)
    .bind(&owner_id)
    .bind(now)
    .execute(&pool)
    .await
    .expect("insert guild");
    for (id, role) in [(&owner_id, "owner"), (&bot_id, "member")] {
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
    Some(BotFixture {
        pool,
        hub,
        state,
        owner_id,
        bot_id,
        token,
        guild_id,
        channel_id,
    })
}

#[tokio::test]
async fn bot_ready_dispatch_heartbeat_and_resume_paths() {
    let Some(fx) = fixture(3).await else {
        return;
    };
    let address = serve(fx.state.clone()).await;
    let mut ws = connect_bot(address, &fx.token).await;
    let ready = next_json(&mut ws).await;
    assert_eq!(ready["type"], "ready");
    let bot_ready = next_json(&mut ws).await;
    assert_eq!(bot_ready["type"], "bot:ready", "{bot_ready}");
    let session_id = bot_ready["sessionId"]
        .as_str()
        .expect("session id")
        .to_string();
    assert_eq!(bot_ready["bot"]["id"], fx.bot_id);
    assert!(bot_ready["bot"]["username"]
        .as_str()
        .is_some_and(|name| !name.is_empty()));
    assert_eq!(bot_ready["bot"]["displayName"], "Gateway Bot");
    assert_eq!(bot_ready["bot"]["isBot"], true);
    assert_eq!(bot_ready["intents"], 3);
    assert!(
        bot_ready["guilds"]
            .as_array()
            .expect("guilds array")
            .iter()
            .any(|guild| guild.as_str() == Some(fx.guild_id.as_str())),
        "bot:ready lists its guild"
    );
    let session_row: (String, i64, i64) =
        sqlx::query_as("SELECT id, created_at, expires_at FROM bot_gateway_sessions WHERE id = $1")
            .bind(&session_id)
            .fetch_one(&fx.pool)
            .await
            .expect("stored bot session");
    assert_eq!(session_row.0, session_id);
    assert!(session_row.1 > 0 && session_row.2 > session_row.1);

    // Only heartbeat and resume are accepted from a bot socket.
    ws.send(Message::Text(
        json!({ "type": "status", "status": "dnd" })
            .to_string()
            .into(),
    ))
    .await
    .expect("send ignored frame");
    sqlx::query("UPDATE bot_gateway_sessions SET expires_at = $1 WHERE id = $2")
        .bind(now_ms() + 5_000)
        .bind(&session_id)
        .execute(&fx.pool)
        .await
        .expect("shorten session");
    ws.send(Message::Text(
        json!({ "type": "heartbeat" }).to_string().into(),
    ))
    .await
    .expect("send heartbeat");
    let ack = next_json(&mut ws).await;
    assert_eq!(ack["type"], "heartbeat:ack");
    let touched: i64 =
        sqlx::query_scalar("SELECT expires_at FROM bot_gateway_sessions WHERE id = $1")
            .bind(&session_id)
            .fetch_one(&fx.pool)
            .await
            .expect("touched session");
    assert!(touched > now_ms() + 60_000, "heartbeat extends the session");

    // A normal browser message event is converted for the bot socket.
    let message = json!({
        "type": "message:create",
        "message": {
            "id": "m-bot-1",
            "channelId": fx.channel_id,
            "content": "hello bot",
            "createdAt": now_ms(),
            "attachments": [{"id": "att-1"}],
            "replyTo": {"id": "m-parent"},
        },
        "author": {
            "id": fx.owner_id,
            "username": "owner",
            "displayName": "Bot Owner",
            "isBot": false,
        },
    });
    fx.hub
        .send_to_users(std::slice::from_ref(&fx.bot_id), &message);
    let dispatch = wait_for_type(&mut ws, "dispatch").await;
    assert_eq!(dispatch["event"], "MESSAGE_CREATE");
    assert_eq!(dispatch["data"]["id"], "m-bot-1");
    assert_eq!(dispatch["data"]["content"], "hello bot");
    assert_eq!(dispatch["data"]["author"]["id"], fx.owner_id);
    assert_eq!(dispatch["data"]["replyTo"], "m-parent");
    assert_eq!(dispatch["data"]["attachments"][0]["id"], "att-1");
    assert_eq!(dispatch["data"]["webhook"], Value::Null);

    // Ignored browser events never reach the bot.
    fx.hub.send_to_users(
        std::slice::from_ref(&fx.bot_id),
        &json!({"type": "presence", "userId": fx.owner_id, "status": "online"}),
    );
    assert!(
        recv_message(&mut ws, Duration::from_millis(150))
            .await
            .is_none(),
        "presence is dropped for a bot socket"
    );

    // Close, record a missed event while offline, then resume the old session.
    ws.close(None).await.expect("close bot socket");
    tokio::time::sleep(Duration::from_millis(150)).await;
    let missed = bot::record_bot_dispatch(
        &fx.pool,
        std::slice::from_ref(&fx.bot_id),
        "MESSAGE_CREATE",
        &json!({"id": "missed-1", "channelId": fx.channel_id, "content": "missed"}),
        Some("MESSAGE_CREATE:missed-1"),
    )
    .await
    .expect("record missed dispatch");
    assert_eq!(missed.len(), 1);
    assert!(missed[0].frame["seq"].as_i64().is_some());

    let mut resumed_ws = connect_bot(address, &fx.token).await;
    assert_eq!(next_json(&mut resumed_ws).await["type"], "ready");
    let second_ready = next_json(&mut resumed_ws).await;
    assert_eq!(second_ready["type"], "bot:ready");
    let second_session = second_ready["sessionId"]
        .as_str()
        .expect("new session")
        .to_string();
    assert_ne!(second_session, session_id);
    resumed_ws
        .send(Message::Text(
            json!({ "type": "resume", "sessionId": session_id, "seq": 0 })
                .to_string()
                .into(),
        ))
        .await
        .expect("send resume");
    let replayed = wait_for_type(&mut resumed_ws, "dispatch").await;
    assert_eq!(replayed["event"], "MESSAGE_CREATE");
    assert_eq!(replayed["data"]["id"], "missed-1");
    assert!(replayed["seq"].as_i64().is_some());
    let resumed = wait_for_type(&mut resumed_ws, "resumed").await;
    assert_eq!(resumed["sessionId"], session_id);

    // send_bot_event records and sends INTERACTION_CREATE through the hub.
    let sent = bot::send_bot_event(
        &fx.pool,
        &fx.hub,
        &fx.bot_id,
        "INTERACTION_CREATE",
        json!({"id": "interaction-1", "channelId": fx.channel_id}),
        Some("INTERACTION_CREATE:interaction-1"),
    )
    .await;
    assert_eq!(sent, 1);
    let interaction = wait_for_type(&mut resumed_ws, "dispatch").await;
    assert_eq!(interaction["event"], "INTERACTION_CREATE");
    assert_eq!(interaction["data"]["id"], "interaction-1");
    assert!(interaction["seq"].as_i64().is_some());
    let duplicate = bot::send_bot_event(
        &fx.pool,
        &fx.hub,
        &fx.bot_id,
        "INTERACTION_CREATE",
        json!({"id": "interaction-1", "channelId": fx.channel_id}),
        Some("INTERACTION_CREATE:interaction-1"),
    )
    .await;
    assert_eq!(duplicate, 0, "dedupe key suppresses the second event");
    assert!(
        recv_message(&mut resumed_ws, Duration::from_millis(150))
            .await
            .is_none(),
        "no duplicate dispatch arrives"
    );

    // An unknown session sends resume-failed and closes with 4009.
    resumed_ws
        .send(Message::Text(
            json!({ "type": "resume", "sessionId": "not-a-session", "seq": 0 })
                .to_string()
                .into(),
        ))
        .await
        .expect("send bad resume");
    let failed = wait_for_type(&mut resumed_ws, "resume-failed").await;
    assert_eq!(failed["reason"], "Invalid session");
    expect_close_with_reason(&mut resumed_ws, 4009, "Invalid session").await;
}

#[tokio::test]
async fn bot_dispatch_without_session_is_unsequenced_and_intents_filter_replay() {
    let Some(fx) = fixture(3).await else {
        return;
    };
    // No session exists yet, so the frame is delivered without persistence.
    let plain = bot::record_bot_dispatch(
        &fx.pool,
        std::slice::from_ref(&fx.bot_id),
        "MESSAGE_CREATE",
        &json!({"id": "plain-1", "channelId": fx.channel_id}),
        Some("MESSAGE_CREATE:plain-1"),
    )
    .await
    .expect("record without session");
    assert_eq!(plain.len(), 1);
    assert!(plain[0].frame.get("seq").is_none());
    let stored: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM bot_gateway_events WHERE bot_id = $1")
            .bind(&fx.bot_id)
            .fetch_one(&fx.pool)
            .await
            .expect("count events");
    assert_eq!(stored, 0, "no session means no stored event");

    let address = serve(fx.state.clone()).await;
    let mut ws = connect_bot(address, &fx.token).await;
    assert_eq!(next_json(&mut ws).await["type"], "ready");
    let bot_ready = next_json(&mut ws).await;
    let session_id = bot_ready["sessionId"]
        .as_str()
        .expect("session id")
        .to_string();
    ws.close(None).await.expect("close bot socket");
    tokio::time::sleep(Duration::from_millis(150)).await;

    for (event, data, key) in [
        (
            "MESSAGE_CREATE",
            json!({"id": "filter-msg", "channelId": fx.channel_id}),
            Some("MESSAGE_CREATE:filter-msg"),
        ),
        (
            "INTERACTION_CREATE",
            json!({"id": "filter-int", "channelId": fx.channel_id}),
            Some("INTERACTION_CREATE:filter-int"),
        ),
    ] {
        let recorded = bot::record_bot_dispatch(
            &fx.pool,
            std::slice::from_ref(&fx.bot_id),
            event,
            &data,
            key,
        )
        .await
        .expect("record filtered event");
        assert_eq!(recorded.len(), 1);
    }

    // Turn off interaction intents; new interaction events are dropped and
    // replay only returns the message event.
    sqlx::query("UPDATE bots SET intents = 1 WHERE user_id = $1")
        .bind(&fx.bot_id)
        .execute(&fx.pool)
        .await
        .expect("update intents");
    let dropped = bot::record_bot_dispatch(
        &fx.pool,
        std::slice::from_ref(&fx.bot_id),
        "INTERACTION_CREATE",
        &json!({"id": "filter-int-2", "channelId": fx.channel_id}),
        Some("INTERACTION_CREATE:filter-int-2"),
    )
    .await
    .expect("record disabled intent");
    assert!(dropped.is_empty(), "interaction intent is off");

    let mut ws = connect_bot(address, &fx.token).await;
    assert_eq!(next_json(&mut ws).await["type"], "ready");
    let ready_again = next_json(&mut ws).await;
    assert_eq!(ready_again["intents"], 1);
    ws.send(Message::Text(
        json!({ "type": "resume", "sessionId": session_id, "seq": 0 })
            .to_string()
            .into(),
    ))
    .await
    .expect("send resume");
    let replayed = wait_for_type(&mut ws, "dispatch").await;
    assert_eq!(replayed["event"], "MESSAGE_CREATE");
    assert_eq!(replayed["data"]["id"], "filter-msg");
    let resumed = wait_for_type(&mut ws, "resumed").await;
    assert_eq!(resumed["sessionId"], session_id);
    assert!(
        recv_message(&mut ws, Duration::from_millis(150))
            .await
            .is_none(),
        "interaction replay is filtered by intents"
    );
}

#[tokio::test]
async fn bot_resume_over_replay_limit_fails_with_reason() {
    let Some(fx) = fixture(3).await else {
        return;
    };
    let address = serve(fx.state.clone()).await;
    let mut ws = connect_bot(address, &fx.token).await;
    assert_eq!(next_json(&mut ws).await["type"], "ready");
    let bot_ready = next_json(&mut ws).await;
    let session_id = bot_ready["sessionId"]
        .as_str()
        .expect("session id")
        .to_string();
    let created_at: i64 =
        sqlx::query_scalar("SELECT created_at FROM bot_gateway_sessions WHERE id = $1")
            .bind(&session_id)
            .fetch_one(&fx.pool)
            .await
            .expect("session created_at");
    ws.close(None).await.expect("close bot socket");
    tokio::time::sleep(Duration::from_millis(150)).await;
    sqlx::query(
        "INSERT INTO bot_gateway_events (bot_id, dedupe_key, frame, created_at)
         SELECT $1, NULL,
                jsonb_build_object(
                  'type', 'dispatch',
                  'event', 'MESSAGE_CREATE',
                  'data', jsonb_build_object('id', 'many-' || g, 'channelId', $3),
                  'seq', g
                ),
                $2
           FROM generate_series(1, 501) AS g",
    )
    .bind(&fx.bot_id)
    .bind(created_at)
    .bind(&fx.channel_id)
    .execute(&fx.pool)
    .await
    .expect("insert 501 replay events");

    let mut ws = connect_bot(address, &fx.token).await;
    assert_eq!(next_json(&mut ws).await["type"], "ready");
    assert_eq!(next_json(&mut ws).await["type"], "bot:ready");
    ws.send(Message::Text(
        json!({ "type": "resume", "sessionId": session_id, "seq": 0 })
            .to_string()
            .into(),
    ))
    .await
    .expect("send resume");
    let failed = wait_for_type(&mut ws, "resume-failed").await;
    assert_eq!(failed["reason"], "Too many missed events");
    expect_close_with_reason(&mut ws, 4009, "Invalid session").await;
}
