//! OAuth2 bot install routes, ported from Node `routes/botOAuth.mjs`.

use super::shared::{may_manage, new_oauth_access_token, parse_redirect_uris, random_b64};
use crate::access::signed_user;
use crate::account::media_url;
use crate::auth::{error, sha256_hex, take_rate_limit};
use crate::guild::db_fail;
use crate::media::query_value;
use crate::util::{js_len, js_string_value, js_trim};
use crate::{now_ms, AppState};
use axum::extract::{ConnectInfo, RawQuery, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::Engine as _;
use serde_json::{json, Value};
use sqlx::postgres::PgPool;
use sqlx::Row;
use std::net::SocketAddr;
use url::Url;

const INSTALL_SCOPES: [&str; 2] = ["bot", "commands"];
const CODE_TTL_MS: i64 = 10 * 60_000;
const TOKEN_TTL_MS: i64 = 30 * 24 * 60 * 60_000;

struct OAuthInput {
    client_id: Option<Value>,
    redirect_uri: Option<Value>,
    response_type: Option<Value>,
    scopes: Option<Value>,
    state: Option<Value>,
    guild_id: Option<Value>,
}

fn alias<'a>(primary: Option<&'a Value>, fallback: Option<&'a Value>) -> Option<&'a Value> {
    match primary {
        Some(value) if !value.is_null() => Some(value),
        _ => fallback.filter(|value| !value.is_null()),
    }
}

fn body_alias(body: &Value, camel: &str, snake: &str) -> Option<Value> {
    alias(body.get(camel), body.get(snake)).cloned()
}

fn query_alias(query: &str, primary: &str, fallback: &str) -> Option<Value> {
    query_value(query, primary)
        .or_else(|| query_value(query, fallback))
        .map(Value::String)
}

struct OAuthBot {
    user_id: String,
    scopes: String,
    redirect_uris: Value,
    username: String,
    display_name: Option<String>,
    avatar_media_id: Option<String>,
    bio: Option<String>,
}

struct Checked {
    bot: OAuthBot,
    scopes: Vec<String>,
    redirect_uri: String,
    state: String,
    guild_id: Option<String>,
    guilds: Vec<Value>,
}

fn parse_scopes(raw: Option<&Value>) -> Result<Vec<String>, String> {
    let items: Vec<String> = match raw {
        None | Some(Value::Null) => vec!["bot".to_string()],
        Some(Value::String(text)) if text.is_empty() => vec!["bot".to_string()],
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| js_string_value(Some(item)))
            .collect(),
        Some(Value::String(text)) => text
            .split(|ch: char| ch.is_whitespace() || ch == ',')
            .map(str::to_string)
            .collect(),
        Some(other) => js_string_value(Some(other))
            .split(|ch: char| ch.is_whitespace() || ch == ',')
            .map(str::to_string)
            .collect(),
    };
    let mut scopes: Vec<String> = Vec::new();
    for item in items {
        let name = js_trim(&item).to_lowercase();
        if name.is_empty() {
            continue;
        }
        if !INSTALL_SCOPES.contains(&name.as_str()) {
            return Err(format!(
                "Unknown scope: {name}. Use bot and optionally commands."
            ));
        }
        if !scopes.contains(&name) {
            scopes.push(name);
        }
    }
    if scopes.is_empty() {
        return Err("Pick a scope: bot.".to_string());
    }
    if !scopes.iter().any(|name| name == "bot") {
        return Err("The bot scope is required to install a bot.".to_string());
    }
    Ok(scopes)
}

fn scopes_of(raw: &str) -> Vec<String> {
    let mut list: Vec<String> = raw
        .split(',')
        .map(|one| one.trim().to_string())
        .filter(|one| one == "read" || one == "write")
        .collect();
    if list.is_empty() {
        list = vec!["read".to_string(), "write".to_string()];
    }
    list
}

async fn validate(
    pool: &PgPool,
    user_id: &str,
    input: OAuthInput,
) -> Result<Checked, (StatusCode, String)> {
    let client_id = js_trim(&js_string_value(input.client_id.as_ref())).to_string();
    if client_id.is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            "Pick a bot with client_id.".to_string(),
        ));
    }
    let row = sqlx::query(
        "SELECT b.user_id, b.owner_id, b.scopes, b.client_secret_hash, b.redirect_uris,
                u.username, u.display_name, u.avatar_media_id, u.bio
           FROM bots b JOIN users u ON u.id = b.user_id AND u.is_bot = TRUE
          WHERE b.user_id = $1",
    )
    .bind(&client_id)
    .fetch_optional(pool)
    .await
    .map_err(|db_error| {
        tracing::error!(%db_error, "bot oauth lookup");
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Something went wrong on the server.".to_string(),
        )
    })?;
    let Some(row) = row else {
        return Err((StatusCode::NOT_FOUND, "No such bot.".to_string()));
    };
    let bot = OAuthBot {
        user_id: row.try_get("user_id").map_err(internal)?,
        scopes: row
            .try_get::<Option<String>, _>("scopes")
            .map_err(internal)?
            .unwrap_or_default(),
        redirect_uris: row
            .try_get("redirect_uris")
            .unwrap_or(Value::Array(Vec::new())),
        username: row.try_get("username").map_err(internal)?,
        display_name: row.try_get("display_name").map_err(internal)?,
        avatar_media_id: row.try_get("avatar_media_id").map_err(internal)?,
        bio: row.try_get("bio").map_err(internal)?,
    };
    let _ = row.try_get::<String, _>("owner_id");
    let response_type = match &input.response_type {
        Some(value) if !value.is_null() => js_string_value(Some(value)),
        _ => "code".to_string(),
    };
    if response_type != "code" {
        return Err((
            StatusCode::BAD_REQUEST,
            "Only response_type=code is supported.".to_string(),
        ));
    }
    let scopes = parse_scopes(input.scopes.as_ref())
        .map_err(|message| (StatusCode::BAD_REQUEST, message))?;
    let redirect_uri = js_trim(&js_string_value(input.redirect_uri.as_ref())).to_string();
    if redirect_uri.is_empty() {
        return Err((StatusCode::BAD_REQUEST, "Pick a redirect_uri.".to_string()));
    }
    let registered = parse_redirect_uris(&bot.redirect_uris);
    if !registered.iter().any(|one| one == &redirect_uri) {
        return Err((
            StatusCode::BAD_REQUEST,
            "That redirect_uri is not registered for this bot.".to_string(),
        ));
    }
    let state = match &input.state {
        Some(Value::String(text)) => {
            if js_len(text) > 300 {
                return Err((
                    StatusCode::BAD_REQUEST,
                    "state must be text up to 300 characters.".to_string(),
                ));
            }
            text.clone()
        }
        Some(Value::Null) | None => String::new(),
        Some(_) => {
            return Err((
                StatusCode::BAD_REQUEST,
                "state must be text up to 300 characters.".to_string(),
            ))
        }
    };
    let guild_id = match &input.guild_id {
        Some(Value::String(text)) => Some(js_trim(text).to_string()).filter(|id| !id.is_empty()),
        None | Some(Value::Null) => None,
        Some(_) => return Err((StatusCode::BAD_REQUEST, "Bad server id.".to_string())),
    };
    let rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT g.id, g.name FROM guilds g JOIN guild_members m ON m.guild_id = g.id
          WHERE m.user_id = $1 AND m.role IN ('owner','admin') ORDER BY g.name",
    )
    .bind(user_id)
    .fetch_all(pool)
    .await
    .map_err(|db_error| {
        tracing::error!(%db_error, "oauth manage guilds");
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Something went wrong on the server.".to_string(),
        )
    })?;
    let guilds: Vec<Value> = rows
        .iter()
        .map(|(id, name)| json!({ "id": id, "name": name }))
        .collect();
    if let Some(wanted) = &guild_id {
        if !rows.iter().any(|(id, _)| id == wanted) {
            return Err((
                StatusCode::FORBIDDEN,
                "You cannot manage that server.".to_string(),
            ));
        }
    }
    Ok(Checked {
        bot,
        scopes,
        redirect_uri,
        state,
        guild_id,
        guilds,
    })
}

fn internal(_: sqlx::Error) -> (StatusCode, String) {
    (
        StatusCode::INTERNAL_SERVER_ERROR,
        "Something went wrong on the server.".to_string(),
    )
}

fn bot_summary(bot: &OAuthBot) -> Value {
    json!({
        "id": bot.user_id,
        "username": bot.username,
        "displayName": bot.display_name.clone().unwrap_or_else(|| bot.username.clone()),
        "avatarUrl": media_url(bot.avatar_media_id.clone()),
        "bio": bot.bio,
        "scopes": scopes_of(&bot.scopes),
    })
}

fn fail((status, message): (StatusCode, String)) -> Response {
    error(status, &message)
}

/// GET `/api/oauth2/authorize`.
pub(crate) async fn authorize_info(
    State(state): State<AppState>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let query = query.as_deref().unwrap_or("");
    let input = OAuthInput {
        client_id: query_alias(query, "client_id", "clientId"),
        redirect_uri: query_alias(query, "redirect_uri", "redirectUri"),
        response_type: query_alias(query, "response_type", "responseType"),
        scopes: query_alias(query, "scope", "scopes"),
        state: query_alias(query, "state", "state"),
        guild_id: query_alias(query, "guild_id", "guildId"),
    };
    match validate(&pool, &user_id, input).await {
        Ok(checked) => Json(json!({
            "bot": bot_summary(&checked.bot),
            "scopes": checked.scopes,
            "redirectUri": checked.redirect_uri,
            "state": checked.state,
            "guildId": checked.guild_id,
            "guilds": checked.guilds,
        }))
        .into_response(),
        Err(failure) => fail(failure),
    }
}

/// POST `/api/oauth2/authorize`.
pub(crate) async fn authorize(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("oauth-authorize:{user_id}"), 30, 10 * 60_000, at) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many bot installs. Try again later.",
        );
    }
    let input = OAuthInput {
        client_id: body_alias(&body, "clientId", "client_id"),
        redirect_uri: body_alias(&body, "redirectUri", "redirect_uri"),
        response_type: body_alias(&body, "responseType", "response_type"),
        scopes: alias(body.get("scopes"), body.get("scope")).cloned(),
        state: body.get("state").cloned(),
        guild_id: body_alias(&body, "guildId", "guild_id"),
    };
    let checked = match validate(&pool, &user_id, input).await {
        Ok(checked) => checked,
        Err(failure) => return fail(failure),
    };
    let Some(guild_id) = checked.guild_id.clone() else {
        return error(StatusCode::BAD_REQUEST, "Pick a server to add the bot.");
    };
    match may_manage(&pool, &guild_id, &user_id).await {
        Ok(Ok(_)) => {}
        Ok(Err(response)) => return response,
        Err(response) => return response,
    }
    let bot_id = checked.bot.user_id.clone();
    let done = async {
        let existing: Option<i32> =
            sqlx::query_scalar("SELECT 1 FROM guild_members WHERE guild_id = $1 AND user_id = $2")
                .bind(&guild_id)
                .bind(&bot_id)
                .fetch_optional(&pool)
                .await?;
        let existing = existing.is_some();
        if !existing {
            sqlx::query(
                "INSERT INTO guild_members (guild_id, user_id, role, joined_at)
                 VALUES ($1, $2, 'member', $3) ON CONFLICT DO NOTHING",
            )
            .bind(&guild_id)
            .bind(&bot_id)
            .bind(at as i64)
            .execute(&pool)
            .await?;
        }
        let _ = sqlx::query("DELETE FROM bot_oauth_codes WHERE expires_at < $1")
            .bind(at as i64)
            .execute(&pool)
            .await;
        let code = format!("cove_oc_{}", random_b64(32));
        sqlx::query(
            "INSERT INTO bot_oauth_codes
               (code_hash, bot_id, user_id, guild_id, redirect_uri, scopes, created_at, expires_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
        )
        .bind(sha256_hex(&code))
        .bind(&bot_id)
        .bind(&user_id)
        .bind(&guild_id)
        .bind(&checked.redirect_uri)
        .bind(checked.scopes.join(" "))
        .bind(at as i64)
        .bind(at as i64 + CODE_TTL_MS)
        .execute(&pool)
        .await?;
        let mut url = match Url::parse(&checked.redirect_uri) {
            Ok(url) => url,
            Err(_) => {
                return Ok::<Result<Value, Response>, sqlx::Error>(Err(error(
                    StatusCode::BAD_REQUEST,
                    "That redirect URI is not valid.",
                )))
            }
        };
        url.query_pairs_mut().append_pair("code", &code);
        if !checked.state.is_empty() {
            url.query_pairs_mut().append_pair("state", &checked.state);
        }
        Ok(Ok(json!({
            "ok": true,
            "redirectUrl": url.to_string(),
            "botId": bot_id,
            "guildId": guild_id,
            "scopes": checked.scopes,
            "alreadyInstalled": existing,
        })))
    }
    .await;
    match done {
        Ok(Ok(value)) => Json(value).into_response(),
        Ok(Err(response)) => response,
        Err(db_error) => db_fail(db_error, "oauth authorize"),
    }
}

fn parse_basic(header: &str) -> Option<(String, String)> {
    let lower = header.get(..5)?.to_ascii_lowercase();
    if lower != "basic" {
        return None;
    }
    let rest = header.get(5..)?;
    if !rest.starts_with(char::is_whitespace) {
        return None;
    }
    let token = rest.trim_start();
    if token.is_empty() || token.chars().any(char::is_whitespace) {
        return None;
    }
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(token)
        .ok()?;
    let text = String::from_utf8(decoded).ok()?;
    let split = text.find(':')?;
    if split == 0 {
        return None;
    }
    Some((text[..split].to_string(), text[split + 1..].to_string()))
}

/// POST `/api/oauth2/token`.
pub(crate) async fn token(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let Some(pool) = state.db.clone() else {
        return error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Database is not available.",
        );
    };
    let at = now_ms();
    let address = peer.ip().to_string();
    if !take_rate_limit(&format!("oauth-token:{address}"), 120, 60_000, at) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many token requests. Try again later.",
        );
    }
    let mut client_id = match body.get("client_id") {
        Some(Value::String(text)) => text.clone(),
        _ => String::new(),
    };
    let mut client_secret = match body.get("client_secret") {
        Some(Value::String(text)) => text.clone(),
        _ => String::new(),
    };
    if client_id.is_empty() || client_secret.is_empty() {
        if let Some(authorization) = headers
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
        {
            if let Some((id, secret)) = parse_basic(authorization) {
                if client_id.is_empty() {
                    client_id = id;
                }
                if client_secret.is_empty() {
                    client_secret = secret;
                }
            }
        }
    }
    if client_id.is_empty() || client_secret.is_empty() {
        return error(StatusCode::UNAUTHORIZED, "Bad client credentials.");
    }
    let bot = match sqlx::query(
        "SELECT b.user_id, b.scopes, b.client_secret_hash
           FROM bots b JOIN users u ON u.id = b.user_id AND u.is_bot = TRUE
          WHERE b.user_id = $1",
    )
    .bind(&client_id)
    .fetch_optional(&pool)
    .await
    {
        Ok(Some(row)) => {
            let stored: Option<String> = row.try_get("client_secret_hash").ok().flatten();
            let scopes: Option<String> = row.try_get("scopes").ok().flatten();
            stored.map(|stored| (stored, scopes.unwrap_or_default()))
        }
        Ok(None) => None,
        Err(db_error) => {
            tracing::error!(%db_error, "oauth token lookup");
            None
        }
    };
    let Some((stored_hash, bot_scopes_raw)) = bot else {
        return error(StatusCode::UNAUTHORIZED, "Bad client credentials.");
    };
    if sha256_hex(&client_secret) != stored_hash {
        return error(StatusCode::UNAUTHORIZED, "Bad client credentials.");
    }
    let grant_type = js_string_value(body.get("grant_type"));
    if grant_type != "authorization_code" {
        return error(
            StatusCode::BAD_REQUEST,
            "Use grant_type=authorization_code.",
        );
    }
    let code = match body.get("code") {
        Some(Value::String(text)) => js_trim(text).to_string(),
        _ => String::new(),
    };
    let redirect_uri = match body.get("redirect_uri") {
        Some(Value::String(text)) => js_trim(text).to_string(),
        _ => String::new(),
    };
    if code.is_empty() || redirect_uri.is_empty() {
        return error(StatusCode::BAD_REQUEST, "Send code and redirect_uri.");
    }
    let code_hash = sha256_hex(&code);
    let done = async {
        let row = sqlx::query(
            "SELECT c.bot_id, c.redirect_uri, c.scopes, c.expires_at, c.used_at,
                    b.scopes AS bot_scopes
               FROM bot_oauth_codes c JOIN bots b ON b.user_id = c.bot_id
              WHERE c.code_hash = $1",
        )
        .bind(&code_hash)
        .fetch_optional(&pool)
        .await?;
        let Some(row) = row else {
            return Ok(Err(error(
                StatusCode::BAD_REQUEST,
                "That code is not valid.",
            )));
        };
        let bot_id: String = row.try_get("bot_id")?;
        let registered_redirect: String = row.try_get("redirect_uri")?;
        if bot_id != client_id || registered_redirect != redirect_uri {
            return Ok(Err(error(
                StatusCode::BAD_REQUEST,
                "That code is not valid.",
            )));
        }
        let used_at: Option<i64> = row.try_get("used_at")?;
        if used_at.is_some() {
            return Ok(Err(error(
                StatusCode::BAD_REQUEST,
                "That code was already used.",
            )));
        }
        let expires_at: i64 = row.try_get("expires_at")?;
        if expires_at <= at as i64 {
            return Ok(Err(error(StatusCode::GONE, "That code has expired.")));
        }
        let code_scopes: Option<String> = row.try_get("scopes").ok().flatten();
        let _ = bot_scopes_raw;
        let access_token = new_oauth_access_token();
        let api_scopes = scopes_of(&code_scopes.unwrap_or_default());
        let mut tx = pool.begin().await?;
        let claimed = sqlx::query(
            "UPDATE bot_oauth_codes SET used_at = $1
              WHERE code_hash = $2 AND used_at IS NULL AND expires_at > $1
              RETURNING code_hash",
        )
        .bind(at as i64)
        .bind(&code_hash)
        .fetch_optional(&mut *tx)
        .await?;
        if claimed.is_none() {
            return Ok(Err(error(
                StatusCode::BAD_REQUEST,
                "That code was already used.",
            )));
        }
        sqlx::query(
            "INSERT INTO bot_oauth_tokens (token_hash, bot_id, scopes, created_at, expires_at)
             VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(sha256_hex(&access_token))
        .bind(&client_id)
        .bind(api_scopes.join(","))
        .bind(at as i64)
        .bind(at as i64 + TOKEN_TTL_MS)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        let scope_value = row.try_get::<String, _>("scopes")?;
        Ok(Ok(Json(json!({
            "access_token": access_token,
            "token_type": "Bearer",
            "expires_in": TOKEN_TTL_MS / 1000,
            "scope": scope_value,
        }))
        .into_response()))
    }
    .await;
    match done {
        Ok(Ok(response)) => response,
        Ok(Err(response)) => response,
        Err(db_error) => db_fail(db_error, "oauth token"),
    }
}
