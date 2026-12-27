//! End-to-end voice room, stage, call ring, missed-call and WebRTC relay paths.

use cove_realtime::{router, Hub, RealtimeState};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use sqlx::postgres::PgPoolOptions;
use sqlx::PgPool;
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

async fn test_pool() -> Option<PgPool> {
    let Ok(url) = std::env::var("DATABASE_URL") else {
        eprintln!("DATABASE_URL is not set; skipping cove-realtime voice path test");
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

async fn connect(address: SocketAddr, token: &str) -> Ws {
    let cookie = format!("cove_session={token}");
    let mut request = format!("ws://{address}/ws")
        .into_client_request()
        .expect("websocket request");
    request.headers_mut().insert(
        HeaderName::from_static("cookie"),
        HeaderValue::from_str(&cookie).expect("cookie header"),
    );
    let (socket, _) = connect_async(request).await.expect("websocket connect");
    socket
}

async fn next_json(ws: &mut Ws) -> Value {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let left = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(!left.is_zero(), "timed out waiting for a JSON frame");
        match tokio::time::timeout(left, ws.next()).await {
            Ok(Some(Ok(Message::Text(text)))) => {
                return serde_json::from_str(&text).expect("JSON frame");
            }
            Ok(Some(Ok(Message::Ping(_) | Message::Pong(_)))) => {}
            Ok(Some(Ok(other))) => panic!("unexpected frame: {other:?}"),
            Ok(Some(Err(error))) => panic!("socket error: {error}"),
            Ok(None) => panic!("connection ended"),
            Err(_) => panic!("timed out waiting for a frame"),
        }
    }
}

async fn wait_for_type(ws: &mut Ws, kind: &str) -> Value {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(6);
    loop {
        let left = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(!left.is_zero(), "timed out waiting for {kind}");
        match tokio::time::timeout(left, ws.next()).await {
            Ok(Some(Ok(Message::Text(text)))) => {
                let value: Value = serde_json::from_str(&text).expect("JSON frame");
                if value.get("type").and_then(Value::as_str) == Some(kind) {
                    return value;
                }
            }
            Ok(Some(Ok(Message::Ping(_) | Message::Pong(_)))) => {}
            Ok(Some(Ok(other))) => panic!("unexpected frame while waiting for {kind}: {other:?}"),
            Ok(Some(Err(error))) => panic!("socket error while waiting for {kind}: {error}"),
            Ok(None) => panic!("connection ended before {kind}"),
            Err(_) => panic!("timed out waiting for {kind}"),
        }
    }
}

async fn insert_user(pool: &PgPool, label: &str, now: i64) -> (String, String) {
    let suffix = Uuid::new_v4().simple().to_string();
    let short = &suffix[..10];
    let id = Uuid::new_v4().to_string();
    let token = format!("voice-{label}-{short}-{}", &suffix[10..18]);
    let display = match label {
        "a" => "Voice Alice",
        "b" => "Voice Bob",
        _ => "Voice User",
    };
    let color = if label == "a" { "#112233" } else { "#445566" };
    sqlx::query(
        "INSERT INTO users
           (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
         VALUES ($1, $2, $3, 'x', $4, '1234', 'online', $5)",
    )
    .bind(&id)
    .bind(format!("v{label}{short}"))
    .bind(display)
    .bind(color)
    .bind(now)
    .execute(pool)
    .await
    .expect("insert voice user");
    sqlx::query(
        "INSERT INTO sessions (token, user_id, created_at, device, last_seen_at)
         VALUES ($1, $2, $3, 'voice test', $3)",
    )
    .bind(&token)
    .bind(&id)
    .bind(now)
    .execute(pool)
    .await
    .expect("insert voice session");
    (id, token)
}

async fn open_ready(address: SocketAddr, token: &str) -> Ws {
    let mut ws = connect(address, token).await;
    let ready = next_json(&mut ws).await;
    assert_eq!(ready["type"], "ready");
    ws
}

#[tokio::test]
async fn voice_room_and_stage_paths_match_node_protocol() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let now = now_ms();
    let (user_id, user_token) = insert_user(&pool, "a", now).await;
    let (peer_id, peer_token) = insert_user(&pool, "b", now).await;
    let guild_id = Uuid::new_v4().to_string();
    let voice_id = Uuid::new_v4().to_string();
    let stage_id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO guilds (id, name, icon_color, owner_id, created_at)
         VALUES ($1, 'Voice Guild', '#334455', $2, $3)",
    )
    .bind(&guild_id)
    .bind(&user_id)
    .bind(now)
    .execute(&pool)
    .await
    .expect("insert voice guild");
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
        .expect("insert voice member");
    }
    for (id, name, kind) in [(&voice_id, "Lounge", "voice"), (&stage_id, "Hall", "stage")] {
        sqlx::query(
            "INSERT INTO channels (id, guild_id, name, type, topic, position, created_at)
             VALUES ($1, $2, $3, $4, '', 0, $5)",
        )
        .bind(id)
        .bind(&guild_id)
        .bind(name)
        .bind(kind)
        .bind(now)
        .execute(&pool)
        .await
        .expect("insert voice channel");
    }

    let hub = Arc::new(Hub::new());
    let state = RealtimeState::new(Some(pool.clone()), None).with_hub(hub.clone());
    let address = serve(state.clone()).await;
    let mut user = open_ready(address, &user_token).await;
    let mut peer = open_ready(address, &peer_token).await;

    // First join in a voice channel.
    user.send(Message::Text(
        json!({
            "type": "voice:join",
            "channelId": voice_id,
            "muted": false,
            "deafened": false,
        })
        .to_string()
        .into(),
    ))
    .await
    .expect("voice join");
    let joined = wait_for_type(&mut user, "voice:joined").await;
    assert_eq!(joined["channelId"], voice_id);
    assert_eq!(joined["stageRole"], Value::Null);
    assert_eq!(joined["peers"], json!([]));
    assert_eq!(joined["seats"], json!([]));
    let join_event = wait_for_type(&mut peer, "voice:join").await;
    assert_eq!(join_event["userId"], user_id);
    assert_eq!(join_event["muted"], false);
    assert_eq!(join_event["stageRole"], Value::Null);

    peer.send(Message::Text(
        json!({
            "type": "voice:join",
            "channelId": voice_id,
            "muted": true,
            "deafened": false,
        })
        .to_string()
        .into(),
    ))
    .await
    .expect("peer voice join");
    let peer_joined = wait_for_type(&mut peer, "voice:joined").await;
    assert_eq!(peer_joined["peers"], json!([user_id]));
    let user_join_peer = wait_for_type(&mut user, "voice:join").await;
    assert_eq!(user_join_peer["userId"], peer_id);
    assert_eq!(user_join_peer["muted"], true);

    // State update reaches the other person and keeps patch fields.
    user.send(Message::Text(
        json!({
            "type": "voice:state",
            "channelId": voice_id,
            "muted": true,
            "deafened": false,
        })
        .to_string()
        .into(),
    ))
    .await
    .expect("voice state");
    let state_event = wait_for_type(&mut peer, "voice:state").await;
    assert_eq!(state_event["userId"], user_id);
    assert_eq!(state_event["muted"], true);
    assert_eq!(state_event["deafened"], false);

    // WebRTC relay reaches a peer in the same room.
    user.send(Message::Text(
        json!({
            "type": "rtc",
            "to": peer_id,
            "channelId": voice_id,
            "data": { "kind": "offer", "sdp": "v=0-test" },
        })
        .to_string()
        .into(),
    ))
    .await
    .expect("rtc offer");
    let rtc = wait_for_type(&mut peer, "rtc").await;
    assert_eq!(rtc["from"], user_id);
    assert_eq!(rtc["channelId"], voice_id);
    assert_eq!(rtc["data"]["kind"], "offer");
    assert_eq!(rtc["data"]["sdp"], "v=0-test");

    // Stage join: first person speaks, later joiners listen and cannot unmute.
    peer.send(Message::Text(
        json!({ "type": "voice:stage", "channelId": stage_id, "action": "hand", "raise": true })
            .to_string()
            .into(),
    ))
    .await
    .expect("stage before join");
    let not_joined = wait_for_type(&mut peer, "voice:stage-error").await;
    assert_eq!(not_joined["message"], "Join the stage first.");

    user.send(Message::Text(
        json!({ "type": "voice:join", "channelId": stage_id, "muted": false })
            .to_string()
            .into(),
    ))
    .await
    .expect("stage join");
    let stage_joined = wait_for_type(&mut user, "voice:joined").await;
    assert_eq!(stage_joined["stageRole"], "speaker");
    let stage_join_event = wait_for_type(&mut peer, "voice:join").await;
    assert_eq!(stage_join_event["stageRole"], "speaker");
    assert_eq!(stage_join_event["channelId"], stage_id);

    peer.send(Message::Text(
        json!({ "type": "voice:join", "channelId": stage_id, "muted": false })
            .to_string()
            .into(),
    ))
    .await
    .expect("peer stage join");
    let peer_stage = wait_for_type(&mut peer, "voice:joined").await;
    assert_eq!(peer_stage["stageRole"], "listener");
    assert_eq!(peer_stage["peers"], json!([user_id]));
    let seat = peer_stage["seats"]
        .as_array()
        .expect("seats array")
        .iter()
        .find(|entry| entry["userId"] == user_id)
        .expect("speaker seat");
    assert_eq!(seat["stageRole"], "speaker");
    // Moving to the stage removes the old voice seat and tells the room.
    let left_voice = wait_for_type(&mut user, "voice:leave").await;
    assert_eq!(left_voice["channelId"], voice_id);
    assert_eq!(left_voice["userId"], peer_id);
    let peer_stage_join = wait_for_type(&mut user, "voice:join").await;
    assert_eq!(peer_stage_join["stageRole"], "listener");
    assert_eq!(peer_stage_join["muted"], true);

    // A stage listener cannot unmute.
    peer.send(Message::Text(
        json!({ "type": "voice:state", "channelId": stage_id, "muted": false })
            .to_string()
            .into(),
    ))
    .await
    .expect("listener unmute attempt");
    let muted = wait_for_type(&mut user, "voice:state").await;
    assert_eq!(muted["userId"], peer_id);
    assert_eq!(muted["muted"], true);

    // Hand raise, invite to speak, move back to audience.
    peer.send(Message::Text(
        json!({ "type": "voice:stage", "channelId": stage_id, "action": "hand", "raise": true })
            .to_string()
            .into(),
    ))
    .await
    .expect("hand raise");
    let hand = wait_for_type(&mut user, "voice:stage").await;
    assert_eq!(hand["userId"], peer_id);
    assert_eq!(hand["stageRole"], "listener");
    assert_eq!(hand["handRaised"], true);
    assert!(hand["handRaisedAt"].as_u64().is_some());
    let peer_hand = wait_for_type(&mut peer, "voice:stage").await;
    assert_eq!(peer_hand["userId"], peer_id);
    assert_eq!(peer_hand["handRaised"], true);

    user.send(Message::Text(
        json!({
            "type": "voice:stage",
            "channelId": stage_id,
            "action": "invite",
            "targetId": peer_id,
        })
        .to_string()
        .into(),
    ))
    .await
    .expect("stage invite");
    let promoted = wait_for_type(&mut peer, "voice:stage").await;
    assert_eq!(promoted["userId"], peer_id);
    assert_eq!(promoted["stageRole"], "speaker");
    assert_eq!(promoted["handRaised"], false);

    user.send(Message::Text(
        json!({
            "type": "voice:stage",
            "channelId": stage_id,
            "action": "audience",
            "targetId": peer_id,
        })
        .to_string()
        .into(),
    ))
    .await
    .expect("stage audience");
    let demoted = wait_for_type(&mut peer, "voice:stage").await;
    assert_eq!(demoted["stageRole"], "listener");
    assert_eq!(demoted["muted"], true);

    // A member cannot move stage seats.
    peer.send(Message::Text(
        json!({
            "type": "voice:stage",
            "channelId": stage_id,
            "action": "invite",
            "targetId": user_id,
        })
        .to_string()
        .into(),
    ))
    .await
    .expect("member stage action");
    let denied = wait_for_type(&mut peer, "voice:stage-error").await;
    assert_eq!(
        denied["message"],
        "Only moderators can move people on stage."
    );

    // Leaving the stage and closing the socket clean up seats.
    peer.send(Message::Text(
        json!({ "type": "voice:leave", "channelId": stage_id })
            .to_string()
            .into(),
    ))
    .await
    .expect("stage leave");
    let left_stage = wait_for_type(&mut user, "voice:leave").await;
    assert_eq!(left_stage["channelId"], stage_id);
    assert_eq!(left_stage["userId"], peer_id);
    let peer_self_left = wait_for_type(&mut peer, "voice:leave").await;
    assert_eq!(peer_self_left["channelId"], stage_id);
    assert_eq!(peer_self_left["userId"], peer_id);
    user.close(None).await.expect("close user socket");
    let closed_left = wait_for_type(&mut peer, "voice:leave").await;
    assert_eq!(closed_left["channelId"], stage_id);
    assert_eq!(closed_left["userId"], user_id);
    assert!(hub.voice_seats(&stage_id).is_empty());

    for id in [&user_id, &peer_id] {
        let _ = sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(id)
            .execute(&pool)
            .await;
    }
}

async fn insert_dm(pool: &PgPool, user_a: &str, user_b: &str, is_group: bool, now: i64) -> String {
    let dm_id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO dms (id, user_a, user_b, is_group, name, created_at, request_state)
         VALUES ($1, $2, $3, $4, NULL, $5, 'accepted')",
    )
    .bind(&dm_id)
    .bind(user_a)
    .bind(user_b)
    .bind(is_group)
    .bind(now)
    .execute(pool)
    .await
    .expect("insert test dm");
    for id in [user_a, user_b] {
        sqlx::query(
            "INSERT INTO dm_members (dm_id, user_id, joined_at) VALUES ($1, $2, $3)
             ON CONFLICT DO NOTHING",
        )
        .bind(&dm_id)
        .bind(id)
        .bind(now)
        .execute(pool)
        .await
        .expect("insert dm member");
    }
    dm_id
}

#[tokio::test]
async fn dm_call_join_answer_relay_and_leave_paths() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let now = now_ms();
    let (a_id, a_token) = insert_user(&pool, "a", now).await;
    let (b_id, b_token) = insert_user(&pool, "b", now).await;
    let dm_id = insert_dm(&pool, &a_id, &b_id, false, now).await;
    let room_id = format!("dm:{dm_id}");

    let hub = Arc::new(Hub::new());
    let state = RealtimeState::new(Some(pool.clone()), None)
        .with_hub(hub.clone())
        .with_ring_timeout_ms(5_000);
    let address = serve(state).await;
    let mut a = open_ready(address, &a_token).await;
    let mut b = open_ready(address, &b_token).await;

    a.send(Message::Text(
        json!({ "type": "voice:join", "channelId": room_id, "muted": false, "deafened": false })
            .to_string()
            .into(),
    ))
    .await
    .expect("call join");
    let a_joined = wait_for_type(&mut a, "voice:joined").await;
    assert_eq!(a_joined["channelId"], room_id);
    assert_eq!(a_joined["peers"], json!([]));

    let ring = wait_for_type(&mut b, "dm:call").await;
    assert_eq!(ring["dmId"], dm_id);
    assert_eq!(ring["channelId"], room_id);
    assert_eq!(ring["from"]["id"], a_id);
    assert_eq!(ring["from"]["displayName"], "Voice Alice");
    assert_eq!(ring["from"]["avatarColor"], "#112233");
    assert!(ring["at"].as_u64().is_some());

    // Signaling to someone who has not joined the room is dropped.
    b.send(Message::Text(
        json!({
            "type": "rtc",
            "to": a_id,
            "channelId": room_id,
            "data": { "kind": "answer", "sdp": "early" },
        })
        .to_string()
        .into(),
    ))
    .await
    .expect("early rtc");
    a.send(Message::Text(json!({ "type": "ping" }).to_string().into()))
        .await
        .expect("ping barrier");
    let barrier = next_json(&mut a).await;
    assert_eq!(barrier["type"], "pong");

    // The callee joins and the two exchange WebRTC frames.
    b.send(Message::Text(
        json!({ "type": "voice:join", "channelId": room_id, "muted": false, "deafened": false })
            .to_string()
            .into(),
    ))
    .await
    .expect("callee join");
    let b_joined = wait_for_type(&mut b, "voice:joined").await;
    assert_eq!(b_joined["peers"], json!([a_id]));
    let a_join_b = wait_for_type(&mut a, "voice:join").await;
    assert_eq!(a_join_b["userId"], b_id);

    b.send(Message::Text(
        json!({
            "type": "rtc",
            "to": a_id,
            "channelId": room_id,
            "data": { "kind": "answer", "sdp": "v=0-test" },
        })
        .to_string()
        .into(),
    ))
    .await
    .expect("rtc answer");
    let answer = wait_for_type(&mut a, "rtc").await;
    assert_eq!(answer["from"], b_id);
    assert_eq!(answer["data"]["kind"], "answer");

    // A deliberate leave ends a one-to-one call for both people at once.
    a.send(Message::Text(
        json!({ "type": "voice:leave", "channelId": room_id })
            .to_string()
            .into(),
    ))
    .await
    .expect("a leave");
    let a_left = wait_for_type(&mut b, "voice:leave").await;
    assert_eq!(a_left["userId"], a_id);
    assert_eq!(a_left["channelId"], room_id);
    let ended = wait_for_type(&mut a, "dm:call-end").await;
    assert_eq!(ended["dmId"], dm_id);
    assert!(ended.get("timeout").is_none());
    let ended_b = wait_for_type(&mut b, "dm:call-end").await;
    assert_eq!(ended_b["dmId"], dm_id);
    assert!(ended_b.get("timeout").is_none());
    // The callee's client closes its call after the end event and leaves the room.
    b.send(Message::Text(
        json!({ "type": "voice:leave", "channelId": room_id })
            .to_string()
            .into(),
    ))
    .await
    .expect("b leave");
    b.send(Message::Text(json!({ "type": "ping" }).to_string().into()))
        .await
        .expect("ping barrier");
    assert_eq!(wait_for_type(&mut b, "pong").await["type"], "pong");
    assert!(hub.voice_seats(&room_id).is_empty());
    let missed: i64 =
        sqlx::query_scalar("SELECT COUNT(*)::bigint FROM dm_missed_calls WHERE dm_id = $1")
            .bind(&dm_id)
            .fetch_one(&pool)
            .await
            .expect("missed call count");
    assert_eq!(missed, 0, "an answered call is not a missed call");

    for id in [&a_id, &b_id] {
        let _ = sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(id)
            .execute(&pool)
            .await;
    }
}

#[tokio::test]
async fn answered_call_callee_hangup_is_not_missed() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let now = now_ms();
    let (a_id, a_token) = insert_user(&pool, "a", now).await;
    let (b_id, b_token) = insert_user(&pool, "b", now).await;
    let dm_id = insert_dm(&pool, &a_id, &b_id, false, now).await;
    let room_id = format!("dm:{dm_id}");

    let hub = Arc::new(Hub::new());
    let state = RealtimeState::new(Some(pool.clone()), None)
        .with_hub(hub.clone())
        .with_ring_timeout_ms(30_000);
    let address = serve(state).await;
    let mut a = open_ready(address, &a_token).await;
    let mut b = open_ready(address, &b_token).await;

    a.send(Message::Text(
        json!({ "type": "voice:join", "channelId": room_id, "muted": false, "deafened": false })
            .to_string()
            .into(),
    ))
    .await
    .expect("caller join");
    let _ = wait_for_type(&mut a, "voice:joined").await;
    let _ = wait_for_type(&mut b, "dm:call").await;
    b.send(Message::Text(
        json!({ "type": "voice:join", "channelId": room_id, "muted": false, "deafened": false })
            .to_string()
            .into(),
    ))
    .await
    .expect("callee join");
    let _ = wait_for_type(&mut b, "voice:joined").await;
    let _ = wait_for_type(&mut a, "voice:join").await;

    // The callee answers, then hangs up first. The caller leaves after the
    // call-end event. No missed-call row may be stored for either person.
    b.send(Message::Text(
        json!({ "type": "voice:leave", "channelId": room_id })
            .to_string()
            .into(),
    ))
    .await
    .expect("callee leave");
    let _ = wait_for_type(&mut a, "dm:call-end").await;
    let _ = wait_for_type(&mut b, "dm:call-end").await;
    a.send(Message::Text(
        json!({ "type": "voice:leave", "channelId": room_id })
            .to_string()
            .into(),
    ))
    .await
    .expect("caller leave");
    tokio::time::sleep(Duration::from_millis(250)).await;

    let missed: i64 =
        sqlx::query_scalar("SELECT COUNT(*)::bigint FROM dm_missed_calls WHERE dm_id = $1")
            .bind(&dm_id)
            .fetch_one(&pool)
            .await
            .expect("missed call count");
    assert_eq!(
        missed, 0,
        "a callee hang-up after answering is not a missed call"
    );
    let session_caller: Option<String> =
        sqlx::query_scalar("SELECT caller_id FROM dm_call_sessions WHERE room_id = $1")
            .bind(&room_id)
            .fetch_optional(&pool)
            .await
            .expect("call session");
    assert_eq!(session_caller.as_deref(), Some(a_id.as_str()));
    let join_count: i64 =
        sqlx::query_scalar("SELECT COUNT(*)::bigint FROM dm_call_joins WHERE room_id = $1")
            .bind(&room_id)
            .fetch_one(&pool)
            .await
            .expect("call joins");
    assert_eq!(
        join_count, 2,
        "both people are recorded in the answered call"
    );

    let _ = sqlx::query("DELETE FROM dm_missed_calls WHERE dm_id = $1")
        .bind(&dm_id)
        .execute(&pool)
        .await;
    for id in [&a_id, &b_id] {
        let _ = sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(id)
            .execute(&pool)
            .await;
    }
}

#[tokio::test]
async fn direct_call_rings_a_do_not_disturb_user() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let now = now_ms();
    let (a_id, a_token) = insert_user(&pool, "a", now).await;
    let (b_id, b_token) = insert_user(&pool, "b", now).await;
    sqlx::query("UPDATE users SET status = 'dnd' WHERE id = $1")
        .bind(&b_id)
        .execute(&pool)
        .await
        .expect("set callee dnd");
    let dm_id = insert_dm(&pool, &a_id, &b_id, false, now).await;
    let room_id = format!("dm:{dm_id}");

    let hub = Arc::new(Hub::new());
    let state = RealtimeState::new(Some(pool.clone()), None)
        .with_hub(hub.clone())
        .with_ring_timeout_ms(1_000);
    let address = serve(state).await;
    let mut a = open_ready(address, &a_token).await;
    let mut b = open_ready(address, &b_token).await;

    a.send(Message::Text(
        json!({ "type": "voice:join", "channelId": room_id, "muted": false, "deafened": false })
            .to_string()
            .into(),
    ))
    .await
    .expect("call join");
    assert_eq!(
        wait_for_type(&mut a, "voice:joined").await["channelId"],
        room_id
    );
    let ring = wait_for_type(&mut b, "dm:call").await;
    assert_eq!(ring["dmId"], dm_id, "a direct call reaches a DND user");
    assert_eq!(ring["group"], false);
    assert_eq!(ring["from"]["id"], a_id);

    a.send(Message::Text(
        json!({ "type": "voice:leave", "channelId": room_id })
            .to_string()
            .into(),
    ))
    .await
    .expect("caller leave");
    assert_eq!(wait_for_type(&mut b, "dm:call-end").await["dmId"], dm_id);
    a.close(None).await.expect("close caller");
    b.close(None).await.expect("close callee");

    let _ = sqlx::query("DELETE FROM dm_missed_calls WHERE dm_id = $1")
        .bind(&dm_id)
        .execute(&pool)
        .await;
    let _ = sqlx::query("DELETE FROM dms WHERE id = $1")
        .bind(&dm_id)
        .execute(&pool)
        .await;
    for id in [&a_id, &b_id] {
        let _ = sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(id)
            .execute(&pool)
            .await;
    }
}

#[tokio::test]
async fn direct_call_stays_open_when_a_socket_drops_while_the_other_stays() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let now = now_ms();
    let (a_id, a_token) = insert_user(&pool, "a", now).await;
    let (b_id, b_token) = insert_user(&pool, "b", now).await;
    let dm_id = insert_dm(&pool, &a_id, &b_id, false, now).await;
    let room_id = format!("dm:{dm_id}");

    let hub = Arc::new(Hub::new());
    let state = RealtimeState::new(Some(pool.clone()), None)
        .with_hub(hub.clone())
        .with_ring_timeout_ms(5_000);
    let address = serve(state).await;
    let mut a = open_ready(address, &a_token).await;
    let mut b = open_ready(address, &b_token).await;

    a.send(Message::Text(
        json!({ "type": "voice:join", "channelId": room_id, "muted": false, "deafened": false })
            .to_string()
            .into(),
    ))
    .await
    .expect("call join");
    assert_eq!(
        wait_for_type(&mut a, "voice:joined").await["channelId"],
        room_id
    );
    assert_eq!(wait_for_type(&mut b, "dm:call").await["dmId"], dm_id);
    b.send(Message::Text(
        json!({ "type": "voice:join", "channelId": room_id, "muted": false, "deafened": false })
            .to_string()
            .into(),
    ))
    .await
    .expect("callee join");
    assert_eq!(
        wait_for_type(&mut b, "voice:joined").await["peers"],
        json!([a_id])
    );
    assert_eq!(wait_for_type(&mut a, "voice:join").await["userId"], b_id);

    // A short socket drop removes A's seat but keeps the call while B is seated.
    a.close(None).await.expect("close caller socket");
    let left = wait_for_type(&mut b, "voice:leave").await;
    assert_eq!(left["userId"], a_id);
    assert_eq!(hub.voice_seats(&room_id).len(), 1);
    // Let the close cleanup finish before the barrier so a wrong call-end frame
    // cannot arrive after the pong and slip past this check.
    tokio::time::sleep(Duration::from_millis(300)).await;
    b.send(Message::Text(json!({ "type": "ping" }).to_string().into()))
        .await
        .expect("ping barrier");
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let left_time = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(!left_time.is_zero(), "timed out waiting for pong");
        match tokio::time::timeout(left_time, b.next()).await {
            Ok(Some(Ok(Message::Text(text)))) => {
                let value: Value = serde_json::from_str(&text).expect("JSON frame");
                let kind = value.get("type").and_then(Value::as_str);
                assert_ne!(kind, Some("dm:call-end"), "a socket drop ended the call");
                if kind == Some("pong") {
                    break;
                }
            }
            Ok(Some(Ok(Message::Ping(_) | Message::Pong(_)))) => {}
            Ok(Some(Ok(other))) => panic!("unexpected frame: {other:?}"),
            Ok(Some(Err(error))) => panic!("socket error: {error}"),
            Ok(None) => panic!("connection ended"),
            Err(_) => panic!("timed out waiting for pong"),
        }
    }

    // When the last seated person leaves, the empty direct call ends.
    b.send(Message::Text(
        json!({ "type": "voice:leave", "channelId": room_id })
            .to_string()
            .into(),
    ))
    .await
    .expect("b leave");
    let ended = wait_for_type(&mut b, "dm:call-end").await;
    assert_eq!(ended["dmId"], dm_id);
    assert!(hub.voice_seats(&room_id).is_empty());

    for id in [&a_id, &b_id] {
        let _ = sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(id)
            .execute(&pool)
            .await;
    }
}

#[tokio::test]
async fn unanswered_call_records_missed_call_and_ends_both_sides() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let now = now_ms();
    let (a_id, a_token) = insert_user(&pool, "a", now).await;
    let (b_id, b_token) = insert_user(&pool, "b", now).await;
    let dm_id = insert_dm(&pool, &a_id, &b_id, false, now).await;
    let room_id = format!("dm:{dm_id}");

    let hub = Arc::new(Hub::new());
    let state = RealtimeState::new(Some(pool.clone()), None)
        .with_hub(hub.clone())
        .with_ring_timeout_ms(300);
    let address = serve(state).await;
    let mut a = open_ready(address, &a_token).await;
    let mut b = open_ready(address, &b_token).await;

    a.send(Message::Text(
        json!({ "type": "voice:join", "channelId": room_id, "muted": false, "deafened": false })
            .to_string()
            .into(),
    ))
    .await
    .expect("call join");
    assert_eq!(
        wait_for_type(&mut a, "voice:joined").await["channelId"],
        room_id
    );
    let ring = wait_for_type(&mut b, "dm:call").await;
    assert_eq!(ring["dmId"], dm_id);

    let missed = wait_for_type(&mut b, "dm:missed").await;
    assert_eq!(missed["dmId"], dm_id);
    assert_eq!(missed["group"], false);
    assert_eq!(missed["missed"]["dmId"], dm_id);
    assert_eq!(missed["missed"]["caller"]["id"], a_id);
    assert_eq!(missed["missed"]["caller"]["displayName"], "Voice Alice");
    assert_eq!(missed["missed"]["caller"]["avatarColor"], "#112233");
    let a_end = wait_for_type(&mut a, "dm:call-end").await;
    assert_eq!(a_end["dmId"], dm_id);
    assert_eq!(a_end["timeout"], true);
    let b_end = wait_for_type(&mut b, "dm:call-end").await;
    assert_eq!(b_end["dmId"], dm_id);
    assert_eq!(b_end["timeout"], true);

    let count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*)::bigint FROM dm_missed_calls
          WHERE dm_id = $1 AND user_id = $2 AND caller_id = $3",
    )
    .bind(&dm_id)
    .bind(&b_id)
    .bind(&a_id)
    .fetch_one(&pool)
    .await
    .expect("missed call row");
    assert_eq!(count, 1);

    a.close(None).await.expect("close caller");
    b.close(None).await.expect("close callee");
    let _ = sqlx::query("DELETE FROM dm_missed_calls WHERE dm_id = $1")
        .bind(&dm_id)
        .execute(&pool)
        .await;
    let _ = sqlx::query("DELETE FROM dms WHERE id = $1")
        .bind(&dm_id)
        .execute(&pool)
        .await;
    for id in [&a_id, &b_id] {
        let _ = sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(id)
            .execute(&pool)
            .await;
    }
}
