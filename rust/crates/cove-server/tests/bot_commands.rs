use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{header, Request, StatusCode};
use cove_server::{app, AppState};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use sqlx::postgres::{PgPool, PgPoolOptions};
use std::net::SocketAddr;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::mpsc::UnboundedReceiver;
use tower::ServiceExt;
use uuid::Uuid;

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_millis() as i64
}

async fn setup_db() -> Option<PgPool> {
    let Ok(url) = std::env::var("DATABASE_URL") else {
        eprintln!("DATABASE_URL is not set; skipping bot command tests");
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

struct User {
    id: String,
    token: String,
}

async fn seed_user(pool: &PgPool) -> User {
    let suffix = Uuid::new_v4().simple().to_string();
    let id = format!("rust-botcmd-{suffix}");
    let token = format!("botcmd-token-{suffix}");
    let at = now_ms();
    sqlx::query(
        "INSERT INTO users
           (id, username, display_name, password_hash, avatar_color, tag, status, created_at, is_bot)
         VALUES ($1, $2, 'Bot Command User', 'x', '#334455', '1234', 'online', $3, FALSE)",
    )
    .bind(&id)
    .bind(format!("bc{}", &suffix[..12]))
    .bind(at)
    .execute(pool)
    .await
    .expect("insert user");
    sqlx::query(
        "INSERT INTO sessions (token, user_id, created_at, device, last_seen_at)
         VALUES ($1, $2, $3, 'Test device', $4)",
    )
    .bind(&token)
    .bind(&id)
    .bind(at)
    .bind(at + 60_000)
    .execute(pool)
    .await
    .expect("insert session");
    User { id, token }
}

async fn send(
    state: &AppState,
    method: &str,
    uri: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .extension(ConnectInfo(SocketAddr::from(([203, 0, 113, 96], 40_004))));
    if let Some(token) = token {
        builder = builder.header(header::COOKIE, format!("cove_session={token}"));
    }
    let bytes = match body {
        Some(value) => {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
            serde_json::to_vec(&value).expect("JSON body")
        }
        None => Vec::new(),
    };
    let response = app(state.clone())
        .oneshot(builder.body(Body::from(bytes)).expect("request builds"))
        .await
        .expect("router answers");
    let status = response.status();
    let bytes = response
        .into_body()
        .collect()
        .await
        .expect("body reads")
        .to_bytes();
    let json = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, json)
}

async fn bot_send(
    state: &AppState,
    method: &str,
    uri: &str,
    bot_token: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .extension(ConnectInfo(SocketAddr::from(([203, 0, 113, 96], 40_005))))
        .header(header::AUTHORIZATION, format!("Bearer {bot_token}"));
    let bytes = match body {
        Some(value) => {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
            serde_json::to_vec(&value).expect("JSON body")
        }
        None => Vec::new(),
    };
    let response = app(state.clone())
        .oneshot(builder.body(Body::from(bytes)).expect("request builds"))
        .await
        .expect("router answers");
    let status = response.status();
    let bytes = response
        .into_body()
        .collect()
        .await
        .expect("body reads")
        .to_bytes();
    let json = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, json)
}

async fn next_frame(
    rx: &mut UnboundedReceiver<Value>,
    label: &str,
    predicate: impl Fn(&Value) -> bool,
) -> Value {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        let frame = tokio::time::timeout(remaining, rx.recv())
            .await
            .unwrap_or_else(|_| panic!("timed out waiting for {label}"))
            .unwrap_or_else(|| panic!("socket closed before {label}"));
        if predicate(&frame) {
            return frame;
        }
    }
}

async fn next_dispatch(
    rx: &mut UnboundedReceiver<Value>,
    event: &str,
    label: &str,
    predicate: impl Fn(&Value) -> bool,
) -> Value {
    next_frame(rx, label, |frame| {
        frame.get("type").and_then(Value::as_str) == Some("dispatch")
            && frame.get("event").and_then(Value::as_str) == Some(event)
            && frame.get("data").is_some_and(&predicate)
    })
    .await
}

#[tokio::test]
async fn bot_commands_components_and_modals_follow_node_contract() {
    let Some(pool) = setup_db().await else {
        return;
    };
    let owner = seed_user(&pool).await;
    let outsider = seed_user(&pool).await;
    let state = AppState::new("test", Some(pool.clone()), None);
    let at = now_ms();
    let guild_id = Uuid::new_v4().to_string();
    let channel_id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO guilds (id, name, icon_color, owner_id, created_at)
         VALUES ($1, 'Bot Guild', '#334455', $2, $3)",
    )
    .bind(&guild_id)
    .bind(&owner.id)
    .bind(at)
    .execute(&pool)
    .await
    .expect("insert guild");
    sqlx::query(
        "INSERT INTO guild_members (guild_id, user_id, role, joined_at)
         VALUES ($1, $2, 'owner', $3)",
    )
    .bind(&guild_id)
    .bind(&owner.id)
    .bind(at)
    .execute(&pool)
    .await
    .expect("insert owner membership");
    sqlx::query(
        "INSERT INTO channels (id, guild_id, name, type, position, created_at)
         VALUES ($1, $2, 'general', 'text', 0, $3)",
    )
    .bind(&channel_id)
    .bind(&guild_id)
    .bind(at)
    .execute(&pool)
    .await
    .expect("insert channel");

    let suffix = &Uuid::new_v4().simple().to_string()[..10];
    let (status, created_bot) = send(
        &state,
        "POST",
        "/api/bots",
        Some(&owner.token),
        Some(json!({
            "name": "Helper",
            "username": format!("helper{suffix}"),
            "scopes": "read,write",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create bot: {created_bot}");
    let bot_id = created_bot["bot"]["id"]
        .as_str()
        .expect("bot id")
        .to_string();
    let bot_token = created_bot["token"]
        .as_str()
        .expect("bot token")
        .to_string();
    sqlx::query("INSERT INTO guild_members (guild_id, user_id, role, joined_at) VALUES ($1, $2, 'member', $3)")
        .bind(&guild_id)
        .bind(&bot_id)
        .bind(at)
        .execute(&pool)
        .await
        .expect("add bot to guild");

    let (status, commands) = bot_send(
        &state,
        "PUT",
        "/api/bot/commands",
        &bot_token,
        Some(json!({
            "commands": [
                { "name": "ping", "description": "Replies with pong" },
                {
                    "name": "color",
                    "description": "Pick a colour",
                    "options": [
                        {
                            "name": "choice",
                            "description": "Colour",
                            "type": "string",
                            "required": true,
                            "choices": [
                                { "name": "Red", "value": "red" },
                                { "name": "Blue", "value": "blue" }
                            ]
                        },
                        {
                            "name": "item",
                            "description": "Item",
                            "type": "string",
                            "autocomplete": true
                        }
                    ]
                }
            ]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "register commands: {commands}");

    let (status, listed) = send(
        &state,
        "GET",
        &format!("/api/channels/{channel_id}/commands"),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let ping = listed["commands"]
        .as_array()
        .expect("command list")
        .iter()
        .find(|command| command["name"] == "ping")
        .expect("ping listed");
    assert_eq!(ping["description"], "Replies with pong");
    let color = listed["commands"]
        .as_array()
        .expect("command list")
        .iter()
        .find(|command| command["name"] == "color")
        .expect("color listed");
    assert_eq!(color["options"][0]["name"], "choice");
    assert_eq!(color["options"][1]["autocomplete"], true);

    // Offline bot: a registered slash command fails with 409 and is not posted.
    let (status, offline) = send(
        &state,
        "POST",
        &format!("/api/channels/{channel_id}/messages"),
        Some(&owner.token),
        Some(json!({ "content": "/ping hello" })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "offline: {offline}");
    assert_eq!(offline["error"], "That bot is offline right now.");

    let session_id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO bot_gateway_sessions (id, bot_id, created_at, expires_at)
         VALUES ($1, $2, $3, $4)",
    )
    .bind(&session_id)
    .bind(&bot_id)
    .bind(at)
    .bind(at + 60_000)
    .execute(&pool)
    .await
    .expect("insert gateway session");
    let (bot_tx, mut bot_rx) = tokio::sync::mpsc::unbounded_channel();
    let (owner_tx, mut owner_rx) = tokio::sync::mpsc::unbounded_channel();
    state.realtime_hub().register(&bot_id, bot_tx);
    state.realtime_hub().register(&owner.id, owner_tx);

    let (status, invoked) = send(
        &state,
        "POST",
        &format!("/api/channels/{channel_id}/messages"),
        Some(&owner.token),
        Some(json!({ "content": "/ping hello there" })),
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED, "slash: {invoked}");
    assert_eq!(invoked["pending"], true);
    let interaction_id = invoked["interaction"]["id"]
        .as_str()
        .expect("interaction id")
        .to_string();
    assert_eq!(invoked["interaction"]["commandName"], "ping");
    let dispatched = next_dispatch(
        &mut bot_rx,
        "INTERACTION_CREATE",
        "command dispatch",
        |data| data["id"] == interaction_id.as_str(),
    )
    .await;
    let data = &dispatched["data"];
    assert_eq!(data["commandName"], "ping");
    assert_eq!(data["options"], "hello there");
    assert_eq!(data["channelId"], channel_id);
    assert_eq!(data["channel"]["name"], "general");
    assert_eq!(data["user"]["id"], owner.id);
    assert!(
        dispatched["seq"].as_i64().is_some(),
        "dispatch has a sequence"
    );

    let (status, replied) = bot_send(
        &state,
        "POST",
        &format!("/api/bot/interactions/{interaction_id}/respond"),
        &bot_token,
        Some(json!({
            "content": "Pong from the bot",
            "embeds": [{ "title": "Pong card", "description": "Answered with an embed.", "color": "#5865f2" }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "respond: {replied}");
    assert_eq!(replied["message"]["authorId"], bot_id);
    assert_eq!(replied["message"]["content"], "Pong from the bot");
    assert_eq!(replied["message"]["embeds"][0]["title"], "Pong card");
    let created = next_frame(&mut owner_rx, "message:create", |frame| {
        frame.get("type").and_then(Value::as_str) == Some("message:create")
            && frame["message"]["content"] == "Pong from the bot"
    })
    .await;
    assert_eq!(created["author"]["id"], bot_id);
    assert_eq!(created["author"]["isBot"], true);
    let (status, again) = bot_send(
        &state,
        "POST",
        &format!("/api/bot/interactions/{interaction_id}/respond"),
        &bot_token,
        Some(json!({ "content": "Second answer" })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "second respond: {again}");
    let (status, history) = send(
        &state,
        "GET",
        &format!("/api/channels/{channel_id}/messages"),
        Some(&owner.token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let contents: Vec<&str> = history["messages"]
        .as_array()
        .expect("history")
        .iter()
        .filter_map(|message| message["content"].as_str())
        .collect();
    assert!(contents.contains(&"Pong from the bot"));
    assert!(
        !contents.contains(&"/ping hello there"),
        "slash text is not a message"
    );
    assert!(
        !contents.contains(&"/ping hello"),
        "offline slash text is not a message"
    );

    // Static choices and live autocomplete.
    let (status, static_choices) = send(
        &state,
        "POST",
        &format!("/api/channels/{channel_id}/commands/color/autocomplete"),
        Some(&owner.token),
        Some(json!({ "option": "choice", "query": "BL" })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "static autocomplete: {static_choices}"
    );
    assert_eq!(
        static_choices["choices"],
        json!([{ "name": "Blue", "value": "blue" }])
    );
    let live_state = state.clone();
    let live_token = owner.token.clone();
    let live_channel = channel_id.clone();
    let live = tokio::spawn(async move {
        send(
            &live_state,
            "POST",
            &format!("/api/channels/{live_channel}/commands/color/autocomplete"),
            Some(&live_token),
            Some(json!({ "option": "item", "query": "re" })),
        )
        .await
    });
    let auto_frame = next_dispatch(
        &mut bot_rx,
        "INTERACTION_AUTOCOMPLETE",
        "autocomplete",
        |data| data["commandName"] == "color",
    )
    .await;
    assert_eq!(auto_frame["data"]["optionName"], "item");
    assert_eq!(auto_frame["data"]["query"], "re");
    assert_eq!(auto_frame["data"]["user"]["id"], owner.id);
    let auto_id = auto_frame["data"]["id"]
        .as_str()
        .expect("autocomplete id")
        .to_string();
    let (status, auto_reply) = bot_send(
        &state,
        "POST",
        &format!("/api/bot/interactions/{auto_id}/autocomplete"),
        &bot_token,
        Some(json!({ "choices": [{ "name": "Red apple", "value": "red-apple" }] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "autocomplete reply: {auto_reply}");
    let (status, live_answer) = live.await.expect("autocomplete task");
    assert_eq!(status, StatusCode::OK, "live autocomplete: {live_answer}");
    assert_eq!(
        live_answer["choices"],
        json!([{ "name": "Red apple", "value": "red-apple" }])
    );
    let (status, auto_again) = bot_send(
        &state,
        "POST",
        &format!("/api/bot/interactions/{auto_id}/autocomplete"),
        &bot_token,
        Some(json!({ "choices": [] })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CONFLICT,
        "second autocomplete: {auto_again}"
    );

    // Required options, listed choices and a valid invocation.
    let (status, missing) = send(
        &state,
        "POST",
        &format!("/api/channels/{channel_id}/messages"),
        Some(&owner.token),
        Some(json!({ "content": "/color" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "missing option: {missing}");
    assert_eq!(missing["error"], "/color needs the choice option.");
    let (status, bad_choice) = send(
        &state,
        "POST",
        &format!("/api/channels/{channel_id}/messages"),
        Some(&owner.token),
        Some(json!({ "content": "/color purple" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "bad choice: {bad_choice}");
    assert_eq!(
        bad_choice["error"],
        "Option choice must be a listed choice."
    );
    let (status, good_choice) = send(
        &state,
        "POST",
        &format!("/api/channels/{channel_id}/messages"),
        Some(&owner.token),
        Some(json!({ "content": "/color blue" })),
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED, "good choice: {good_choice}");
    let choice_reply = bot_send(
        &state,
        "POST",
        &format!(
            "/api/bot/interactions/{}/respond",
            good_choice["interaction"]["id"].as_str().expect("id")
        ),
        &bot_token,
        Some(json!({ "content": "Blue it is" })),
    )
    .await;
    assert_eq!(
        choice_reply.0,
        StatusCode::CREATED,
        "choice reply: {}",
        choice_reply.1
    );

    // Components: disabled, select validation, button click and update in place.
    let (status, component_message) = bot_send(
        &state,
        "POST",
        &format!("/api/bot/channels/{channel_id}/messages"),
        &bot_token,
        Some(json!({
            "content": "Choose a colour",
            "components": [
                { "components": [
                    { "type": "button", "style": "success", "label": "Approve", "customId": "approve" },
                    { "type": "button", "style": "secondary", "label": "Off", "customId": "off", "disabled": true }
                ] },
                { "components": [{
                    "type": "select",
                    "customId": "pick",
                    "placeholder": "Pick a colour",
                    "options": [
                        { "label": "Red", "value": "red" },
                        { "label": "Blue", "value": "blue" }
                    ]
                }] }
            ]
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "component message: {component_message}"
    );
    let component_message_id = component_message["message"]["id"]
        .as_str()
        .expect("component message id")
        .to_string();
    let (status, disabled) = send(
        &state,
        "POST",
        &format!("/api/messages/{component_message_id}/interactions"),
        Some(&owner.token),
        Some(json!({ "customId": "off" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "disabled: {disabled}");
    assert_eq!(disabled["error"], "That component is disabled.");
    let (status, bad_pick) = send(
        &state,
        "POST",
        &format!("/api/messages/{component_message_id}/interactions"),
        Some(&owner.token),
        Some(json!({ "customId": "pick", "values": ["green"] })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "bad pick: {bad_pick}");
    assert_eq!(bad_pick["error"], "Pick a valid option.");
    let (status, unknown) = send(
        &state,
        "POST",
        &format!("/api/messages/{component_message_id}/interactions"),
        Some(&owner.token),
        Some(json!({ "customId": "missing" })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "unknown component: {unknown}"
    );
    let (status, button_click) = send(
        &state,
        "POST",
        &format!("/api/messages/{component_message_id}/interactions"),
        Some(&owner.token),
        Some(json!({ "customId": "approve" })),
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED, "button click: {button_click}");
    let button_id = button_click["interaction"]["id"]
        .as_str()
        .expect("button interaction id")
        .to_string();
    let button_event = next_dispatch(
        &mut bot_rx,
        "INTERACTION_CREATE",
        "button dispatch",
        |data| data["id"] == button_id.as_str(),
    )
    .await;
    assert_eq!(button_event["data"]["type"], "component");
    assert_eq!(button_event["data"]["customId"], "approve");
    assert_eq!(button_event["data"]["messageId"], component_message_id);
    assert_eq!(button_event["data"]["values"], json!([]));
    let (status, edited) = bot_send(
        &state,
        "POST",
        &format!("/api/bot/interactions/{button_id}/respond"),
        &bot_token,
        Some(json!({
            "content": "Approved by the bot",
            "updateMessage": true,
            "components": [
                { "components": [{ "type": "button", "style": "primary", "label": "Again", "customId": "again" }] }
            ]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "component update: {edited}");
    assert_eq!(edited["message"]["id"], component_message_id);
    assert_eq!(edited["message"]["content"], "Approved by the bot");
    assert_eq!(
        edited["message"]["components"][0]["components"][0]["customId"],
        "again"
    );
    assert!(edited["message"]["editedAt"].as_i64().is_some());
    let update_frame = next_frame(&mut owner_rx, "message:update", |frame| {
        frame.get("type").and_then(Value::as_str) == Some("message:update")
            && frame["message"]["content"] == "Approved by the bot"
    })
    .await;
    assert_eq!(update_frame["message"]["id"], component_message_id);

    // Modals: button opens a form, owner submits it, bot updates the message.
    let (status, modal_message) = bot_send(
        &state,
        "POST",
        &format!("/api/bot/channels/{channel_id}/messages"),
        &bot_token,
        Some(json!({
            "content": "Open the form",
            "components": [
                { "components": [{ "type": "button", "style": "primary", "label": "Open form", "customId": "open_form" }] }
            ]
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "modal message: {modal_message}"
    );
    let modal_message_id = modal_message["message"]["id"]
        .as_str()
        .expect("modal message id")
        .to_string();
    let (status, modal_click) = send(
        &state,
        "POST",
        &format!("/api/messages/{modal_message_id}/interactions"),
        Some(&owner.token),
        Some(json!({ "customId": "open_form" })),
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED, "modal click: {modal_click}");
    let modal_interaction_id = modal_click["interaction"]["id"]
        .as_str()
        .expect("modal interaction id")
        .to_string();
    let (status, bad_modal) = bot_send(
        &state,
        "POST",
        &format!("/api/bot/interactions/{modal_interaction_id}/respond"),
        &bot_token,
        Some(json!({
            "modal": {
                "customId": "form",
                "title": "",
                "components": [{ "components": [{ "type": "text", "customId": "note", "label": "Note" }] }]
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "bad modal: {bad_modal}");
    let (status, modal_open) = bot_send(
        &state,
        "POST",
        &format!("/api/bot/interactions/{modal_interaction_id}/respond"),
        &bot_token,
        Some(json!({
            "modal": {
                "customId": "form",
                "title": "Quick feedback",
                "components": [{
                    "components": [{
                        "type": "text",
                        "customId": "note",
                        "label": "Note",
                        "style": "paragraph",
                        "required": true,
                        "maxLength": 200
                    }]
                }]
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "modal respond: {modal_open}");
    assert_eq!(modal_open["modal"]["customId"], "form");
    let opened = next_frame(&mut owner_rx, "modal:open", |frame| {
        frame.get("type").and_then(Value::as_str) == Some("modal:open")
            && frame["interactionId"] == modal_interaction_id.as_str()
    })
    .await;
    assert_eq!(opened["title"], "Quick feedback");
    assert_eq!(opened["customId"], "form");
    assert_eq!(opened["channelId"], channel_id);
    assert_eq!(opened["messageId"], modal_message_id);
    assert_eq!(opened["components"][0]["components"][0]["customId"], "note");
    let (status, modal_again) = bot_send(
        &state,
        "POST",
        &format!("/api/bot/interactions/{modal_interaction_id}/respond"),
        &bot_token,
        Some(json!({
            "modal": {
                "customId": "form",
                "title": "Again",
                "components": [{ "components": [{ "type": "text", "customId": "x", "label": "X" }] }]
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "second modal: {modal_again}");
    let (status, missing_note) = send(
        &state,
        "POST",
        &format!("/api/interactions/{modal_interaction_id}/modal"),
        Some(&owner.token),
        Some(json!({ "values": { "note": "   " } })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "missing note: {missing_note}"
    );
    assert_eq!(missing_note["error"], "Note is required.");
    let (status, bad_values) = send(
        &state,
        "POST",
        &format!("/api/interactions/{modal_interaction_id}/modal"),
        Some(&owner.token),
        Some(json!({ "values": "not an object" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "bad values: {bad_values}");
    let (status, other_submit) = send(
        &state,
        "POST",
        &format!("/api/interactions/{modal_interaction_id}/modal"),
        Some(&outsider.token),
        Some(json!({ "values": { "note": "From someone else" } })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "other submit: {other_submit}"
    );
    let (status, modal_submit) = send(
        &state,
        "POST",
        &format!("/api/interactions/{modal_interaction_id}/modal"),
        Some(&owner.token),
        Some(json!({ "values": { "note": "Great bot" } })),
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED, "modal submit: {modal_submit}");
    let submit_id = modal_submit["interaction"]["id"]
        .as_str()
        .expect("modal submit id")
        .to_string();
    let submit_event = next_dispatch(&mut bot_rx, "INTERACTION_CREATE", "modal submit", |data| {
        data["id"] == submit_id.as_str()
    })
    .await;
    assert_eq!(submit_event["data"]["type"], "modal_submit");
    assert_eq!(submit_event["data"]["customId"], "form");
    assert_eq!(
        submit_event["data"]["values"],
        json!({ "note": "Great bot" })
    );
    assert_eq!(submit_event["data"]["messageId"], modal_message_id);
    assert_eq!(submit_event["data"]["parentId"], modal_interaction_id);
    let (status, duplicate_submit) = send(
        &state,
        "POST",
        &format!("/api/interactions/{modal_interaction_id}/modal"),
        Some(&owner.token),
        Some(json!({ "values": { "note": "Again" } })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CONFLICT,
        "duplicate submit: {duplicate_submit}"
    );
    let (status, modal_reply) = bot_send(
        &state,
        "POST",
        &format!("/api/bot/interactions/{submit_id}/respond"),
        &bot_token,
        Some(json!({ "content": "Thanks: Great bot", "updateMessage": true })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "modal update: {modal_reply}");
    assert_eq!(modal_reply["message"]["id"], modal_message_id);
    assert_eq!(modal_reply["message"]["content"], "Thanks: Great bot");

    let _ = sqlx::query("DELETE FROM guilds WHERE id = $1")
        .bind(&guild_id)
        .execute(&pool)
        .await;
    for user_id in [&owner.id, &outsider.id, &bot_id] {
        let _ = sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(user_id)
            .execute(&pool)
            .await;
    }
}
