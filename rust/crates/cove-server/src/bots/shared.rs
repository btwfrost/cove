//! Shared bot helpers, ported from Node `server/bots.mjs`,
//! `server/botIntents.mjs` and `server/routes/bots/shared.mjs`.

use crate::access::Access;
use crate::account::media_url;
use crate::auth::{sha256_hex, truncate_utf16};
use crate::guild::{require_admin_2fa, require_guild};
use crate::names::clean_display_name;
use crate::preferences::is_uuid;
use crate::util::{js_len, js_string_value, js_trim, plain_text};
use axum::http::StatusCode;
use axum::response::Response;
use base64::Engine as _;
use serde_json::{json, Value};
use sqlx::postgres::{PgPool, PgRow};
use sqlx::Row;
use std::collections::HashSet;
use url::Url;
use uuid::Uuid;

pub(crate) const BOT_ACTIVITY_MS: u64 = 60_000;
pub(crate) const MAX_CONTENT: usize = 4000;
pub(crate) const MAX_IMAGE: usize = 10 * 1024 * 1024;
const TOKEN_PREFIX: &str = "cove_";

pub(crate) const BOT_COLUMNS: &str = "u.id, b.user_id, b.owner_id, b.created_at, b.scopes, \
b.intents, b.client_secret_hash, b.redirect_uris, u.username, u.display_name, u.avatar_color, \
u.tag, u.status, u.bio, u.avatar_media_id, u.banner_media_id";

const RESERVED: [&str; 15] = [
    "admin",
    "administrator",
    "cove",
    "support",
    "mod",
    "moderator",
    "system",
    "hunter",
    "grant",
    "owner",
    "staff",
    "team",
    "official",
    "covevoice",
    "operator",
];

#[derive(Debug, Clone)]
pub(crate) struct BotRow {
    pub id: String,
    pub user_id: String,
    pub owner_id: String,
    pub created_at: i64,
    pub scopes: String,
    pub intents: Option<i32>,
    pub client_secret_hash: Option<String>,
    pub redirect_uris: Value,
    pub username: String,
    pub display_name: String,
    pub avatar_color: String,
    pub tag: String,
    pub status: String,
    pub bio: Option<String>,
    pub avatar_media_id: Option<String>,
    pub banner_media_id: Option<String>,
    pub token_scopes: Option<String>,
    pub owner_suspended_at: Option<i64>,
    pub owner_suspended_until: Option<i64>,
}

pub(crate) fn bot_from_row(row: &PgRow) -> Result<BotRow, sqlx::Error> {
    Ok(BotRow {
        id: row.try_get("id")?,
        user_id: row.try_get("user_id")?,
        owner_id: row.try_get("owner_id")?,
        created_at: row.try_get("created_at")?,
        scopes: row
            .try_get::<Option<String>, _>("scopes")?
            .unwrap_or_default(),
        intents: row.try_get("intents").ok().flatten(),
        client_secret_hash: row.try_get("client_secret_hash")?,
        redirect_uris: row
            .try_get("redirect_uris")
            .unwrap_or(Value::Array(Vec::new())),
        username: row.try_get("username")?,
        display_name: row.try_get("display_name")?,
        avatar_color: row.try_get("avatar_color")?,
        tag: row.try_get("tag")?,
        status: row.try_get("status").ok().flatten().unwrap_or_default(),
        bio: row.try_get("bio")?,
        avatar_media_id: row.try_get("avatar_media_id")?,
        banner_media_id: row.try_get("banner_media_id")?,
        token_scopes: row.try_get("token_scopes").ok().flatten(),
        owner_suspended_at: row.try_get("owner_suspended_at").ok().flatten(),
        owner_suspended_until: row.try_get("owner_suspended_until").ok().flatten(),
    })
}

pub(crate) fn random_bytes(count: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(count);
    while out.len() < count {
        out.extend_from_slice(Uuid::new_v4().as_bytes());
    }
    out.truncate(count);
    out
}

pub(crate) fn random_b64(count: usize) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(random_bytes(count))
}

pub(crate) fn new_bot_token() -> String {
    format!("{TOKEN_PREFIX}{}", random_b64(32))
}

pub(crate) fn new_client_secret() -> String {
    format!("cove_cs_{}", random_b64(32))
}

pub(crate) fn new_oauth_access_token() -> String {
    format!("cove_oa_{}", random_b64(32))
}

pub(crate) fn hash_bot_token(token: &str) -> String {
    sha256_hex(token)
}

pub(crate) fn hash_client_secret(secret: &str) -> String {
    sha256_hex(secret)
}

pub(crate) fn token_shape_ok(token: &str) -> bool {
    let Some(rest) = token.strip_prefix(TOKEN_PREFIX) else {
        return false;
    };
    rest.len() >= 30
        && rest
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Node `botScopes(row)`.
pub(crate) fn bot_scopes(row: &BotRow) -> Vec<String> {
    let raw = row
        .token_scopes
        .as_deref()
        .or(if row.scopes.is_empty() {
            None
        } else {
            Some(row.scopes.as_str())
        })
        .unwrap_or("read,write");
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

pub(crate) fn has_scope(row: &BotRow, scope: &str) -> bool {
    bot_scopes(row).iter().any(|entry| entry == scope)
}

/// Node `normalizeIntents(value)`.
pub(crate) fn normalize_intents(value: Option<i32>) -> i32 {
    match value {
        Some(number) if number >= 0 => number & 3,
        _ => 3,
    }
}

pub(crate) fn intent_names(value: i32) -> Vec<&'static str> {
    let intents = normalize_intents(Some(value));
    let mut names = Vec::new();
    if intents & 1 != 0 {
        names.push("messages");
    }
    if intents & 2 != 0 {
        names.push("interactions");
    }
    names
}

pub(crate) fn sanitize_intents(value: Option<&Value>) -> Result<i32, &'static str> {
    let Some(value) = value else {
        return Err("Intents must be a whole number bitmask.");
    };
    if matches!(value, Value::Bool(_) | Value::Null) || value.as_str() == Some("") {
        return Err("Intents must be a whole number bitmask.");
    }
    let number = match value {
        Value::Number(number) => number.as_f64(),
        Value::String(text) => text.trim().parse::<f64>().ok(),
        _ => None,
    };
    let Some(number) = number else {
        return Err("Intents must be a whole number bitmask.");
    };
    if !number.is_finite()
        || number.fract() != 0.0
        || number < 0.0
        || number > 3.0
        || (number as i64 as f64 - number).abs() > f64::EPSILON
    {
        return Err("Intents must be a bitmask of 0 to 3: messages (1) and interactions (2).");
    }
    Ok(number as i32 & 3)
}

/// Node `text(value, max)` in `routes/bots/shared.mjs`.
pub(crate) fn bot_text(value: Option<&Value>, max: usize) -> String {
    let Some(Value::String(raw)) = value else {
        return String::new();
    };
    let cleaned: String = raw.chars().filter(|ch| !is_removed_control(*ch)).collect();
    truncate_utf16(js_trim(&cleaned), max)
}

/// Node `text(value, max)` in `routes/botDirectory.mjs` (collapses spaces).
pub(crate) fn listing_text(value: &str, max: usize) -> String {
    truncate_utf16(&plain_text(value), max)
}

fn is_removed_control(ch: char) -> bool {
    matches!(ch as u32, 0..=8 | 0x0b | 0x0c | 0x0e..=0x1f | 0x7f)
}

pub(crate) fn json_text(value: &Value) -> String {
    js_string_value(Some(value))
}

pub(crate) fn clean_username_shape(username: &str) -> bool {
    let bytes = username.as_bytes();
    if bytes.len() < 3 || bytes.len() > 24 {
        return false;
    }
    let first = bytes[0];
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return false;
    }
    bytes[1..].iter().all(|byte| {
        byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'.' | b'_' | b'-')
    })
}

/// Node `looksOfficial(value)`.
pub(crate) fn looks_official(value: &str) -> bool {
    let mut words = String::new();
    let mut last_space = true;
    for ch in value.to_lowercase().chars() {
        if ch.is_ascii_lowercase() || ch.is_ascii_digit() {
            words.push(ch);
            last_space = false;
        } else if !last_space {
            words.push(' ');
            last_space = true;
        }
    }
    let words = words.trim();
    if words.is_empty() {
        return false;
    }
    if words.starts_with("cove") {
        return true;
    }
    words.split(' ').any(|word| RESERVED.contains(&word))
}

/// Node `parseRedirectUris(value)`.
pub(crate) fn parse_redirect_uris(value: &Value) -> Vec<String> {
    let list = match value {
        Value::String(raw) => match serde_json::from_str::<Value>(raw) {
            Ok(parsed) => parsed,
            Err(_) => return Vec::new(),
        },
        other => other.clone(),
    };
    let Value::Array(items) = list else {
        return Vec::new();
    };
    items
        .into_iter()
        .filter_map(|item| match item {
            Value::String(text) => Some(text),
            _ => None,
        })
        .collect()
}

/// Node `cleanRedirectUris(value)`.
pub(crate) fn clean_redirect_uris(value: Option<&Value>) -> Result<Vec<String>, String> {
    let Some(Value::Array(items)) = value else {
        return Err("Send a list of redirect URIs.".to_string());
    };
    if items.len() > 5 {
        return Err("Use at most 5 redirect URIs.".to_string());
    }
    let mut out: Vec<String> = Vec::new();
    for raw in items {
        let Value::String(raw) = raw else {
            return Err("Each redirect URI must be text.".to_string());
        };
        let trimmed = js_trim(raw);
        if trimmed.is_empty() || js_len(trimmed) > 512 {
            return Err("Each redirect URI must be 1 to 512 characters.".to_string());
        }
        let Ok(parsed) = Url::parse(trimmed) else {
            return Err(format!("That redirect URI is not valid: {trimmed}"));
        };
        if !parsed.username().is_empty() || parsed.password().is_some() {
            return Err("A redirect URI cannot include a username or password.".to_string());
        }
        let host = parsed.host_str().unwrap_or("");
        let unbracketed = host.trim_start_matches('[').trim_end_matches(']');
        let local = matches!(host, "localhost" | "127.0.0.1" | "[::1]") || unbracketed == "::1";
        if parsed.scheme() != "https" && !(parsed.scheme() == "http" && local) {
            return Err(
                "Use an https redirect URI (http is allowed for localhost only).".to_string(),
            );
        }
        if parsed.fragment().is_some() {
            return Err("A redirect URI cannot include a # fragment.".to_string());
        }
        let clean = parsed.to_string();
        if !out.contains(&clean) {
            out.push(clean);
        }
    }
    Ok(out)
}

/// Node `cleanScopes(value)`.
pub(crate) fn clean_scopes(value: Option<&Value>) -> Vec<String> {
    let wanted: Vec<String> = match value {
        None | Some(Value::Null) => return vec!["read".to_string(), "write".to_string()],
        Some(Value::Array(items)) => items.iter().map(json_text).collect(),
        Some(other) => json_text(other).split(',').map(str::to_string).collect(),
    };
    let set: HashSet<String> = wanted
        .into_iter()
        .map(|one| js_trim(&one).to_string())
        .collect();
    ["read", "write"]
        .into_iter()
        .filter(|name| set.contains(*name))
        .map(str::to_string)
        .collect()
}

pub(crate) fn scope_string(scopes: &[String]) -> String {
    scopes.join(",")
}

/// Node `botPayload(row)`.
pub(crate) fn bot_payload(row: &BotRow) -> Value {
    let status = if row.status == "invisible" || row.status.is_empty() {
        "online"
    } else {
        row.status.as_str()
    };
    json!({
        "id": row.id,
        "username": row.username,
        "displayName": row.display_name,
        "avatarColor": row.avatar_color,
        "avatarUrl": media_url(row.avatar_media_id.clone()),
        "bannerUrl": media_url(row.banner_media_id.clone()),
        "bio": row.bio,
        "status": status,
        "tag": row.tag,
        "isBot": true,
        "scopes": bot_scopes(row),
        "intents": normalize_intents(row.intents),
    })
}

/// Node `botView(row)`.
pub(crate) fn bot_view(row: &BotRow) -> Value {
    let mut value = bot_payload(row);
    if let Value::Object(map) = &mut value {
        map.insert("ownerId".to_string(), json!(row.owner_id));
        map.insert("createdAt".to_string(), json!(row.created_at));
        map.insert("servers".to_string(), json!([]));
        map.insert(
            "oauth".to_string(),
            json!({
                "clientId": row.user_id,
                "redirectUris": parse_redirect_uris(&row.redirect_uris),
                "hasSecret": row.client_secret_hash.as_deref().is_some_and(|v| !v.is_empty()),
            }),
        );
    }
    value
}

pub(crate) async fn servers_for(pool: &PgPool, bot_id: &str) -> Result<Vec<Value>, sqlx::Error> {
    let rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT g.id, g.name FROM guild_members m JOIN guilds g ON g.id = m.guild_id
          WHERE m.user_id = $1 ORDER BY g.name",
    )
    .bind(bot_id)
    .fetch_all(pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(id, name)| json!({ "id": id, "name": name }))
        .collect())
}

pub(crate) async fn own_bot(
    pool: &PgPool,
    bot_id: &str,
    owner_id: &str,
) -> Result<Option<BotRow>, sqlx::Error> {
    let sql = format!(
        "SELECT {BOT_COLUMNS} FROM bots b JOIN users u ON u.id = b.user_id
          WHERE b.user_id = $1 AND b.owner_id = $2"
    );
    let row = sqlx::query(&sql)
        .bind(bot_id)
        .bind(owner_id)
        .fetch_optional(pool)
        .await?;
    row.as_ref().map(bot_from_row).transpose()
}

pub(crate) async fn bot_by_id(pool: &PgPool, bot_id: &str) -> Result<Option<BotRow>, sqlx::Error> {
    let sql = format!(
        "SELECT {BOT_COLUMNS} FROM bots b JOIN users u ON u.id = b.user_id WHERE b.user_id = $1"
    );
    let row = sqlx::query(&sql).bind(bot_id).fetch_optional(pool).await?;
    row.as_ref().map(bot_from_row).transpose()
}

/// Node `botFromRequest(req)`.
pub(crate) async fn bot_from_request(
    pool: &PgPool,
    headers: &axum::http::HeaderMap,
    now: u64,
) -> Result<Option<BotRow>, sqlx::Error> {
    let header = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("");
    let Some(rest) = header.strip_prefix("Bearer") else {
        return Ok(None);
    };
    if rest.is_empty() || !rest.starts_with(char::is_whitespace) {
        return Ok(None);
    }
    let token = rest.trim_start();
    if token.is_empty() || token.chars().any(char::is_whitespace) || !token_shape_ok(token) {
        return Ok(None);
    }
    let hash = hash_bot_token(token);
    let sql = format!(
        "SELECT {BOT_COLUMNS},
                COALESCE(t.scopes, b.scopes) AS token_scopes,
                u.suspended_at, u.suspended_until,
                owner.suspended_at AS owner_suspended_at,
                owner.suspended_until AS owner_suspended_until
           FROM bots b
           JOIN users u ON u.id = b.user_id
           JOIN users owner ON owner.id = b.owner_id
           LEFT JOIN bot_oauth_tokens t
             ON t.bot_id = b.user_id AND t.token_hash = $1 AND t.expires_at > $2
          WHERE (b.token_hash = $1 OR t.token_hash IS NOT NULL) AND u.is_bot = TRUE"
    );
    let row = sqlx::query(&sql)
        .bind(&hash)
        .bind(now as i64)
        .fetch_optional(pool)
        .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let bot = bot_from_row(&row)?;
    let suspended_at: Option<i64> = row.try_get("suspended_at")?;
    let suspended_until: Option<i64> = row.try_get("suspended_until")?;
    if crate::account::suspension_active(suspended_at, suspended_until, now as i64) {
        return Ok(None);
    }
    if crate::account::suspension_active(
        bot.owner_suspended_at,
        bot.owner_suspended_until,
        now as i64,
    ) {
        return Ok(None);
    }
    Ok(Some(bot))
}

/// Node `mayManage(guildId, user)`.
pub(crate) async fn may_manage(
    pool: &PgPool,
    guild_id: &str,
    user_id: &str,
) -> Result<Result<Access, Response>, Response> {
    let access = match require_guild(pool, guild_id, user_id, "manageGuild").await {
        Ok(access) => access,
        Err(response) => return Ok(Err(response)),
    };
    if let Err(response) = require_admin_2fa(pool, guild_id, user_id, &access).await {
        return Ok(Err(response));
    }
    Ok(Ok(access))
}

pub(crate) struct EditBotError {
    pub status: StatusCode,
    pub message: String,
}

/// Node `editBotProfile(bot, body, owners)`.
pub(crate) async fn edit_bot_profile(
    pool: &PgPool,
    bot: &BotRow,
    body: &Value,
    owners: &[&str],
) -> Result<Result<BotRow, EditBotError>, sqlx::Error> {
    let mut sets: Vec<String> = Vec::new();
    let mut binds: Vec<Option<String>> = Vec::new();
    let set = |column: &str,
               value: Option<String>,
               sets: &mut Vec<String>,
               binds: &mut Vec<Option<String>>| {
        binds.push(value);
        sets.push(format!("{column} = ${}", binds.len()));
    };
    let fail = |status: StatusCode, message: &str| EditBotError {
        status,
        message: message.to_string(),
    };

    if let Some(value) = body.get("displayName") {
        let raw = json_text(value);
        let checked = match clean_display_name(&raw) {
            Ok(value) => value,
            Err(message) => return Ok(Err(fail(StatusCode::BAD_REQUEST, &message))),
        };
        if looks_official(&checked) {
            return Ok(Err(fail(
                StatusCode::BAD_REQUEST,
                "That name looks official. Pick another.",
            )));
        }
        set("display_name", Some(checked), &mut sets, &mut binds);
    }
    if let Some(Value::String(raw)) = body.get("bio") {
        let cleaned = bot_text(Some(&Value::String(raw.clone())), 190);
        set(
            "bio",
            if cleaned.is_empty() {
                None
            } else {
                Some(cleaned)
            },
            &mut sets,
            &mut binds,
        );
    }

    struct MediaCheck {
        id: String,
        kind: &'static str,
        allowed: [&'static str; 2],
    }
    let mut media: Vec<MediaCheck> = Vec::new();
    for (field, column, kind, allowed) in [
        (
            "avatarMediaId",
            "avatar_media_id",
            "avatar",
            ["avatar", "bot-avatar"],
        ),
        (
            "bannerMediaId",
            "banner_media_id",
            "banner",
            ["banner", "bot-banner"],
        ),
    ] {
        let Some(value) = body.get(field) else {
            continue;
        };
        if value.is_null() || value.as_str() == Some("") {
            set(column, None, &mut sets, &mut binds);
            continue;
        }
        let Some(id) = value.as_str() else {
            return Ok(Err(fail(
                StatusCode::BAD_REQUEST,
                "That image is not valid.",
            )));
        };
        if !is_uuid(id) {
            return Ok(Err(fail(
                StatusCode::BAD_REQUEST,
                "That image is not valid.",
            )));
        }
        set(column, Some(id.to_string()), &mut sets, &mut binds);
        media.push(MediaCheck {
            id: id.to_string(),
            kind,
            allowed,
        });
    }
    if sets.is_empty() {
        return Ok(Err(fail(
            StatusCode::BAD_REQUEST,
            "Change something first.",
        )));
    }
    if !media.is_empty() {
        let ids: Vec<String> = media.iter().map(|entry| entry.id.clone()).collect();
        let owner_list: Vec<String> = owners.iter().map(|one| one.to_string()).collect();
        let rows: Vec<(String, String)> = sqlx::query_as(
            "SELECT id, kind FROM media WHERE id = ANY($1::text[]) AND owner_id = ANY($2::text[])",
        )
        .bind(&ids)
        .bind(&owner_list)
        .fetch_all(pool)
        .await?;
        for entry in &media {
            let Some((_, found)) = rows.iter().find(|(id, _)| id == &entry.id) else {
                return Ok(Err(fail(
                    StatusCode::BAD_REQUEST,
                    "That image is not yours.",
                )));
            };
            if !entry.allowed.contains(&found.as_str()) {
                return Ok(Err(fail(
                    StatusCode::BAD_REQUEST,
                    &format!("That image is not a bot {}.", entry.kind),
                )));
            }
        }
    }
    let bot_id = if bot.user_id.is_empty() {
        bot.id.clone()
    } else {
        bot.user_id.clone()
    };
    let sql = format!(
        "UPDATE users SET {} WHERE id = ${} AND is_bot = TRUE",
        sets.join(", "),
        binds.len() + 1
    );
    let mut query = sqlx::query(&sql);
    for value in &binds {
        query = query.bind(value);
    }
    query.bind(&bot_id).execute(pool).await?;
    match bot_by_id(pool, &bot_id).await? {
        Some(row) => Ok(Ok(row)),
        None => Ok(Err(fail(StatusCode::NOT_FOUND, "No such bot."))),
    }
}

/// Node `announceBotProfile` sends socket events only; the Rust hub is not
/// ported, so there is nothing to send here.
pub(crate) fn announce_bot_profile(_row: &BotRow) {}
