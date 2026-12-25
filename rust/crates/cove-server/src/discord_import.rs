//! Discord server import, ported from Node `server/routes/discordImport/**`.
//! The owner's bot token is used for one request and is never stored or logged.

use crate::access::signed_user;
use crate::auth::{error, take_rate_limit, truncate_utf16};
use crate::guild::{db_fail, guild_payload, pick_color};
use crate::media::image_mime;
use crate::names::{clean_channel_name, clean_guild_name, clean_role_name, clean_voice_name};
use crate::preferences::js_number;
use crate::register::create_guild_for;
use crate::util::{js_len, js_string_value, js_trim, js_truthy, js_whitespace};
use crate::{now_ms, AppState};
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use serde::Serialize;
use serde_json::{json, Value};
use sqlx::PgPool;
use std::time::Duration;
use uuid::Uuid;

const MAX_ROLES: usize = 20;
const MAX_EMOJIS: usize = 50;
const EMOJI_MAX_BYTES: usize = 512 * 1024;
const ICON_MAX_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone)]
struct ImportError {
    status: StatusCode,
    message: String,
}

impl ImportError {
    fn new(status: u16, message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY),
            message: message.into(),
        }
    }
}

fn import_failed() -> ImportError {
    ImportError::new(500, "Could not finish the Discord import.")
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Category {
    name: String,
    position: f64,
}

#[derive(Debug, Clone, Serialize)]
struct Channel {
    name: String,
    #[serde(rename = "type")]
    kind: String,
    topic: String,
    position: f64,
    slowmode: f64,
    #[serde(rename = "categoryIndex")]
    category_index: Option<usize>,
}

#[derive(Debug, Clone, Serialize)]
struct Role {
    name: String,
    color: String,
    position: f64,
    hoist: bool,
}

#[derive(Debug, Clone, Serialize)]
struct Emoji {
    name: String,
    url: String,
}

#[derive(Debug, Clone, Serialize)]
struct Counts {
    categories: usize,
    channels: usize,
    roles: usize,
    emojis: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Preview {
    guild_id: String,
    name: String,
    icon_url: Option<String>,
    categories: Vec<Category>,
    channels: Vec<Channel>,
    roles: Vec<Role>,
    emojis: Vec<Emoji>,
    warnings: Vec<String>,
    counts: Counts,
}

fn trim_one_slash(value: String) -> String {
    match value.strip_suffix('/') {
        Some(trimmed) => trimmed.to_string(),
        None => value,
    }
}

fn discord_api() -> String {
    let raw = std::env::var("DISCORD_API_BASE").unwrap_or_default();
    let base = if raw.is_empty() {
        "https://discord.com/api/v10".to_string()
    } else {
        raw
    };
    trim_one_slash(base)
}

fn discord_media() -> String {
    let raw = std::env::var("DISCORD_MEDIA_BASE").unwrap_or_default();
    let base = if raw.is_empty() {
        "https://cdn.discordapp.com".to_string()
    } else {
        raw
    };
    trim_one_slash(base)
}

fn valid_guild_id(value: &str) -> bool {
    (17..=20).contains(&value.len()) && value.bytes().all(|byte| byte.is_ascii_digit())
}

fn valid_token(value: &str) -> bool {
    (20..=200).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

fn number_value(value: Option<&Value>) -> f64 {
    match value {
        None => f64::NAN,
        Some(value) => js_number(value).unwrap_or(f64::NAN),
    }
}

fn strict_num(value: Option<&Value>) -> Option<f64> {
    match value {
        Some(Value::Number(number)) => number.as_f64(),
        _ => None,
    }
}

fn num_or_zero(value: Option<&Value>) -> f64 {
    let number = number_value(value);
    if number.is_finite() && number != 0.0 {
        number
    } else {
        0.0
    }
}

fn template_string(value: Option<&Value>) -> String {
    match value {
        None => "undefined".to_string(),
        Some(Value::Null) => "null".to_string(),
        Some(value) => js_string_value(Some(value)),
    }
}

fn hex_color(value: Option<&Value>) -> String {
    let number = number_value(value);
    if !number.is_finite() || number.fract() != 0.0 || number <= 0.0 {
        return "#9aa4b2".to_string();
    }
    let raw = format!("{:x}", number as u64);
    let padded = if raw.len() < 6 {
        format!("{raw:0>6}")
    } else {
        raw
    };
    let tail = &padded[padded.len() - 6..];
    format!("#{tail}")
}

fn clean_emoji_name(value: Option<&Value>) -> Option<String> {
    let raw = js_string_value(value).to_lowercase();
    let mut out = String::new();
    let mut pending_underscore = false;
    for ch in raw.chars() {
        if ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '_' {
            if pending_underscore && !out.is_empty() && ch != '_' {
                out.push('_');
            }
            pending_underscore = false;
            if ch == '_' {
                pending_underscore = true;
            } else {
                out.push(ch);
            }
        } else {
            pending_underscore = true;
        }
    }
    let cleaned = js_trim(&out);
    let capped = truncate_utf16(cleaned, 24);
    let length = js_len(&capped);
    if !(2..=24).contains(&length) {
        return None;
    }
    if capped
        .bytes()
        .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
    {
        Some(capped)
    } else {
        None
    }
}

fn emoji_url(id: &str, animated: bool) -> String {
    let extension = if animated { "gif" } else { "png" };
    format!("{}/emojis/{id}.{extension}?size=64", discord_media())
}

fn valid_emoji_url(value: &str, media_base: &str) -> bool {
    let Ok(url) = url::Url::parse(value) else {
        return false;
    };
    let Ok(expected) = url::Url::parse(media_base) else {
        return false;
    };
    if url.origin() != expected.origin() || url.query() != Some("size=64") {
        return false;
    }
    let Some(rest) = url.path().strip_prefix("/emojis/") else {
        return false;
    };
    let Some(stem) = rest
        .strip_suffix(".png")
        .or_else(|| rest.strip_suffix(".gif"))
    else {
        return false;
    };
    (17..=20).contains(&stem.len()) && stem.bytes().all(|byte| byte.is_ascii_digit())
}

fn topic_text(value: Option<&Value>) -> String {
    let raw = js_string_value(value);
    let mut collapsed = String::new();
    let mut in_space = false;
    for ch in raw.chars() {
        if js_whitespace(ch) {
            if !in_space {
                collapsed.push(' ');
                in_space = true;
            }
        } else {
            collapsed.push(ch);
            in_space = false;
        }
    }
    truncate_utf16(js_trim(&collapsed), 200)
}

const MAX_DISCORD_JSON_BYTES: usize = 8 * 1024 * 1024;

async fn discord_get(path: &str, token: &str) -> Result<Value, ImportError> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| ImportError::new(502, "Discord did not answer the import request."))?;
    let response = match client
        .get(format!("{}{}", discord_api(), path))
        .header("authorization", format!("Bot {token}"))
        .header("accept", "application/json")
        .header("user-agent", "CoveImport/1")
        .send()
        .await
    {
        Ok(response) => response,
        Err(err) if err.is_timeout() => {
            return Err(ImportError::new(504, "Discord took too long to answer."));
        }
        Err(err) => return Err(ImportError::new(502, err.to_string())),
    };
    let status = response.status();
    match status.as_u16() {
        401 => {
            return Err(ImportError::new(
                400,
                "Discord rejected the bot token. Check it and try again.",
            ));
        }
        403 => {
            return Err(ImportError::new(
                400,
                "The bot cannot see that server. Add it to the server first.",
            ));
        }
        404 => {
            return Err(ImportError::new(
                400,
                "Discord did not find that server for this bot.",
            ));
        }
        429 => {
            return Err(ImportError::new(
                429,
                "Discord is rate limiting the import. Wait a minute and try again.",
            ));
        }
        _ => {}
    }
    if !status.is_success() {
        return Err(ImportError::new(
            502,
            "Discord did not answer the import request.",
        ));
    }
    let mut response = response;
    if response
        .content_length()
        .is_some_and(|length| length > MAX_DISCORD_JSON_BYTES as u64)
    {
        return Err(ImportError::new(
            502,
            "Discord did not answer the import request.",
        ));
    }
    let mut bytes = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                if bytes.len().saturating_add(chunk.len()) > MAX_DISCORD_JSON_BYTES {
                    return Err(ImportError::new(
                        502,
                        "Discord did not answer the import request.",
                    ));
                }
                bytes.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            Err(_) => {
                return Err(ImportError::new(
                    502,
                    "Discord did not answer the import request.",
                ))
            }
        }
    }
    serde_json::from_slice(&bytes)
        .map_err(|_| ImportError::new(502, "Discord did not answer the import request."))
}

async fn preview_discord(
    guild_id: Option<&Value>,
    token: Option<&Value>,
) -> Result<Preview, ImportError> {
    let guild_id = js_string_value(guild_id);
    let token = js_string_value(token);
    if !valid_guild_id(&guild_id) {
        return Err(ImportError::new(
            400,
            "Enter the Discord server ID (17 to 20 digits).",
        ));
    }
    if !valid_token(&token) {
        return Err(ImportError::new(400, "Enter a valid Discord bot token."));
    }

    let guild = discord_get(&format!("/guilds/{guild_id}"), &token).await?;
    let raw_channels = discord_get(&format!("/guilds/{guild_id}/channels"), &token).await?;
    let raw_roles = discord_get(&format!("/guilds/{guild_id}/roles"), &token).await?;
    let raw_emojis = match discord_get(&format!("/guilds/{guild_id}/emojis"), &token).await {
        Ok(Value::Null) | Err(_) => None,
        Ok(value) => Some(value),
    };
    let (Some(channel_rows), Some(role_rows)) = (raw_channels.as_array(), raw_roles.as_array())
    else {
        return Err(ImportError::new(502, "Discord sent an unexpected answer."));
    };

    let mut warnings: Vec<String> = Vec::new();

    let mut category_rows: Vec<&Value> = channel_rows
        .iter()
        .filter(|row| strict_num(row.get("type")) == Some(4.0))
        .collect();
    category_rows.sort_by(|left, right| {
        num_or_zero(left.get("position"))
            .partial_cmp(&num_or_zero(right.get("position")))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let mut categories: Vec<Category> = Vec::new();
    let mut category_index: std::collections::HashMap<String, usize> =
        std::collections::HashMap::new();
    for row in category_rows {
        let raw_name = js_string_value(row.get("name"));
        match clean_channel_name(&raw_name) {
            Ok(name) => {
                if let Some(id) = row.get("id") {
                    category_index.insert(js_string_value(Some(id)), categories.len());
                }
                categories.push(Category {
                    name,
                    position: num_or_zero(row.get("position")),
                });
            }
            Err(_) => warnings.push(format!(
                "Skipped category “{raw_name}”: that name is not allowed."
            )),
        }
    }

    let mut channel_items: Vec<&Value> = channel_rows
        .iter()
        .filter(|row| strict_num(row.get("type")) != Some(4.0))
        .collect();
    channel_items.sort_by(|left, right| {
        num_or_zero(left.get("position"))
            .partial_cmp(&num_or_zero(right.get("position")))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let mut channels: Vec<Channel> = Vec::new();
    for row in channel_items {
        let kind_number = strict_num(row.get("type"));
        let kind = match kind_number {
            Some(value) if value == 0.0 || value == 5.0 => Some("text"),
            Some(value) if value == 2.0 || value == 13.0 => Some("voice"),
            _ => None,
        };
        let Some(kind) = kind else {
            if kind_number == Some(15.0) {
                warnings.push(format!(
                    "Skipped forum “{}”: forums are not in Cove.",
                    template_string(row.get("name"))
                ));
            }
            continue;
        };
        let raw_name = js_string_value(row.get("name"));
        let checked = if kind == "voice" {
            clean_voice_name(&raw_name)
        } else {
            clean_channel_name(&raw_name)
        };
        let name = match checked {
            Ok(name) => name,
            Err(_) => {
                warnings.push(format!(
                    "Skipped channel “{raw_name}”: that name is not allowed."
                ));
                continue;
            }
        };
        let parent_index = match row.get("parent_id") {
            Some(parent) if js_truthy(Some(parent)) => {
                category_index.get(&js_string_value(Some(parent))).copied()
            }
            _ => None,
        };
        let slow_raw = num_or_zero(row.get("rate_limit_per_user"));
        let slowmode = slow_raw.clamp(0.0, 3600.0);
        channels.push(Channel {
            name,
            kind: kind.to_string(),
            topic: topic_text(row.get("topic")),
            position: num_or_zero(row.get("position")),
            slowmode,
            category_index: parent_index,
        });
    }
    if !channels.iter().any(|channel| channel.kind == "text") {
        channels.push(Channel {
            name: "general".to_string(),
            kind: "text".to_string(),
            topic: String::new(),
            position: 0.0,
            slowmode: 0.0,
            category_index: None,
        });
        warnings.push("No text channel could be copied, so Cove added #general.".to_string());
    }

    let mut role_items: Vec<&Value> = role_rows.iter().collect();
    role_items.sort_by(|left, right| {
        num_or_zero(right.get("position"))
            .partial_cmp(&num_or_zero(left.get("position")))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let mut roles: Vec<Role> = Vec::new();
    for row in role_items {
        if template_string(row.get("id")) == guild_id {
            continue;
        }
        let raw_name = js_string_value(row.get("name"));
        let mut checked = clean_role_name(&raw_name);
        if checked.is_err() {
            let fallback_raw = format!("{} (Discord)", truncate_utf16(&raw_name, 24));
            match clean_role_name(&fallback_raw) {
                Ok(fallback) => {
                    warnings.push(format!("Renamed role “{raw_name}” to “{fallback}”."));
                    checked = Ok(fallback);
                }
                Err(_) => {
                    warnings.push(format!(
                        "Skipped role “{raw_name}”: that name is not allowed."
                    ));
                    continue;
                }
            }
        }
        if roles.len() >= MAX_ROLES {
            warnings.push(format!(
                "Kept the top {MAX_ROLES} roles. Cove allows 20 custom roles."
            ));
            break;
        }
        roles.push(Role {
            name: checked.unwrap_or_default(),
            color: hex_color(row.get("color")),
            position: num_or_zero(row.get("position")),
            hoist: row.get("hoist") == Some(&Value::Bool(true)),
        });
    }
    if roles.iter().any(|role| {
        let name = role.name.to_lowercase();
        name == "member" || name == "admin"
    }) {
        warnings
            .push("Roles called Member or Admin may overlap with Cove built-in roles.".to_string());
    }

    let mut emojis: Vec<Emoji> = Vec::new();
    match raw_emojis {
        None => warnings
            .push("Custom emoji could not be read. The bot needs Manage Expressions.".to_string()),
        Some(value) => {
            let rows = value.as_array().cloned().unwrap_or_default();
            let media_base = discord_media();
            for row in rows {
                if emojis.len() >= MAX_EMOJIS {
                    warnings.push(format!("Kept the first {MAX_EMOJIS} custom emoji."));
                    break;
                }
                let Some(name) = clean_emoji_name(row.get("name")) else {
                    warnings.push(format!(
                        "Skipped emoji “{}”: that name is not allowed.",
                        js_string_value(row.get("name"))
                    ));
                    continue;
                };
                if emojis.iter().any(|emoji| emoji.name == name) {
                    warnings.push(format!("Skipped a second emoji called “{name}”."));
                    continue;
                }
                let id = js_string_value(row.get("id"));
                if !valid_guild_id(&id) {
                    continue;
                }
                let url = emoji_url(&id, js_truthy(row.get("animated")));
                if !valid_emoji_url(&url, &media_base) {
                    continue;
                }
                emojis.push(Emoji { name, url });
            }
        }
    }

    let name = clean_guild_name(&js_string_value(guild.get("name")))
        .unwrap_or_else(|_| "Imported from Discord".to_string());
    let icon_value = guild.get("icon");
    let icon_text = js_string_value(icon_value);
    let icon_lower = icon_text.to_lowercase();
    let icon_ok = js_truthy(icon_value) && icon_hash_ok(&icon_lower);
    let icon_url = if icon_ok {
        Some(format!(
            "{}/icons/{guild_id}/{icon_text}.png?size=256",
            discord_media()
        ))
    } else {
        None
    };

    let counts = Counts {
        categories: categories.len(),
        channels: channels.len(),
        roles: roles.len(),
        emojis: emojis.len(),
    };
    warnings
        .push("Members are not copied. Invite them to the new Cove server yourself.".to_string());
    warnings.push("Old messages are not copied in this first release.".to_string());
    warnings.push("Discord role permissions are not copied. Check each role in Cove.".to_string());

    Ok(Preview {
        guild_id,
        name,
        icon_url,
        categories,
        channels,
        roles,
        emojis,
        warnings,
        counts,
    })
}

fn icon_hash_ok(lower: &str) -> bool {
    let rest = lower.strip_prefix("a_").unwrap_or(lower);
    rest.len() == 32 && rest.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn plan_max_guilds(plan: &str) -> i64 {
    match plan {
        "plus" => 10,
        "pro" => 25,
        _ => 5,
    }
}

async fn save_import_media(
    pool: &PgPool,
    id: &str,
    owner_id: &str,
    kind: &str,
    mime: &str,
    bytes: &[u8],
    created_at: u64,
) -> Result<(), String> {
    if let Some(config) = crate::r2::R2Config::from_env() {
        let key = format!("media/{id}");
        crate::r2::put_object_with(&config, &key, bytes, mime, 15_000)
            .await
            .map_err(|error| error.to_string())?;
        let result = sqlx::query(
            "INSERT INTO media (id, owner_id, kind, mime, bytes, url, size, created_at, name)
             VALUES ($1, $2, $3, $4, NULL, $5, $6, $7, $8)",
        )
        .bind(id)
        .bind(owner_id)
        .bind(kind)
        .bind(mime)
        .bind(&key)
        .bind(bytes.len() as i32)
        .bind(created_at as i64)
        .bind(None::<&str>)
        .execute(pool)
        .await;
        return match result {
            Ok(_) => Ok(()),
            Err(db_error) => {
                let _ = crate::r2::delete_object_with(&config, &key, 10_000).await;
                Err(db_error.to_string())
            }
        };
    }
    sqlx::query(
        "INSERT INTO media (id, owner_id, kind, mime, bytes, size, created_at, name)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    )
    .bind(id)
    .bind(owner_id)
    .bind(kind)
    .bind(mime)
    .bind(bytes)
    .bind(bytes.len() as i32)
    .bind(created_at as i64)
    .bind(None::<&str>)
    .execute(pool)
    .await
    .map(|_| ())
    .map_err(|db_error| db_error.to_string())
}

async fn fetch_bytes(url: &str, accept: &str, limit: usize) -> Result<Vec<u8>, ()> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(8))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| ())?;
    let response = client
        .get(url)
        .header("accept", accept)
        .header("user-agent", "CoveImport/1")
        .send()
        .await
        .map_err(|_| ())?;
    if !response.status().is_success() {
        return Err(());
    }
    if response
        .content_length()
        .is_some_and(|length| length > limit as u64)
    {
        return Err(());
    }
    let mut response = response;
    let mut bytes = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                if bytes.len().saturating_add(chunk.len()) > limit {
                    return Err(());
                }
                bytes.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            Err(_) => return Err(()),
        }
    }
    if bytes.is_empty() {
        return Err(());
    }
    Ok(bytes)
}

async fn copy_emoji(
    pool: &PgPool,
    user_id: &str,
    guild_id: &str,
    emoji: &Emoji,
    position: usize,
) -> Result<(), String> {
    let bytes = fetch_bytes(&emoji.url, "image/png,image/gif", EMOJI_MAX_BYTES)
        .await
        .map_err(|_| "emoji fetch failed".to_string())?;
    let Some(mime) = image_mime(&bytes) else {
        return Err("not a picture".to_string());
    };
    let media_id = Uuid::new_v4().to_string();
    let at = now_ms();
    save_import_media(pool, &media_id, user_id, "emoji", mime, &bytes, at).await?;
    sqlx::query(
        "INSERT INTO guild_emojis (id, guild_id, name, media_id, created_by, created_at, position)
         VALUES ($1, $2, $3, $4, $5, $6, $7)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(guild_id)
    .bind(&emoji.name)
    .bind(&media_id)
    .bind(user_id)
    .bind(at as i64)
    .bind(position as i32)
    .execute(pool)
    .await
    .map(|_| ())
    .map_err(|db_error| db_error.to_string())
}

async fn import_discord(
    pool: &PgPool,
    user_id: &str,
    guild_id: Option<&Value>,
    token: Option<&Value>,
) -> Result<(Preview, String), ImportError> {
    let mut structure = preview_discord(guild_id, token).await?;
    let plan: Option<String> =
        sqlx::query_scalar("SELECT COALESCE(plan, 'free') FROM users WHERE id = $1")
            .bind(user_id)
            .fetch_optional(pool)
            .await
            .map_err(|_| import_failed())?;
    let max_servers = plan_max_guilds(plan.as_deref().unwrap_or("free"));
    let owned: Option<i32> =
        sqlx::query_scalar("SELECT count(*)::int AS n FROM guilds WHERE owner_id = $1")
            .bind(user_id)
            .fetch_optional(pool)
            .await
            .map_err(|_| import_failed())?;
    if i64::from(owned.unwrap_or(0)) >= max_servers {
        return Err(ImportError::new(
            400,
            format!(
                "Your plan allows {max_servers} servers. Delete one or upgrade to import another."
            ),
        ));
    }

    let cove_guild_id = create_guild_for(
        pool,
        user_id,
        &structure.name,
        pick_color(&structure.guild_id),
    )
    .await
    .map_err(|_| import_failed())?;

    let write_result: Result<(), sqlx::Error> = async {
        let mut tx = pool.begin().await?;
        sqlx::query("DELETE FROM channels WHERE guild_id = $1")
            .bind(&cove_guild_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM channel_categories WHERE guild_id = $1")
            .bind(&cove_guild_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM guild_roles WHERE guild_id = $1")
            .bind(&cove_guild_id)
            .execute(&mut *tx)
            .await?;

        let mut category_ids: Vec<String> = Vec::new();
        for category in &structure.categories {
            let category_id = Uuid::new_v4().to_string();
            category_ids.push(category_id.clone());
            sqlx::query(
                "INSERT INTO channel_categories (id, guild_id, name, position, created_at)
                 VALUES ($1, $2, $3, $4, $5)",
            )
            .bind(&category_id)
            .bind(&cove_guild_id)
            .bind(&category.name)
            .bind(category.position as i32)
            .bind(now_ms() as i64)
            .execute(&mut *tx)
            .await?;
        }

        let mut welcome_id: Option<String> = None;
        let mut first_text_id: Option<String> = None;
        for channel in &structure.channels {
            let channel_id = Uuid::new_v4().to_string();
            let category_id = channel
                .category_index
                .and_then(|index| category_ids.get(index).cloned());
            sqlx::query(
                "INSERT INTO channels
                   (id, guild_id, name, type, topic, position, slowmode_seconds, category_id, created_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
            )
            .bind(&channel_id)
            .bind(&cove_guild_id)
            .bind(&channel.name)
            .bind(&channel.kind)
            .bind(&channel.topic)
            .bind(channel.position as i32)
            .bind(channel.slowmode as i32)
            .bind(&category_id)
            .bind(now_ms() as i64)
            .execute(&mut *tx)
            .await?;
            if channel.kind == "text" {
                if channel.name.to_lowercase() == "welcome" {
                    welcome_id = Some(channel_id.clone());
                }
                if first_text_id.is_none() {
                    first_text_id = Some(channel_id);
                }
            }
        }
        if first_text_id.is_none() {
            let fallback_id = Uuid::new_v4().to_string();
            sqlx::query(
                "INSERT INTO channels (id, guild_id, name, type, topic, position, created_at)
                 VALUES ($1, $2, 'general', 'text', '', 0, $3)",
            )
            .bind(&fallback_id)
            .bind(&cove_guild_id)
            .bind(now_ms() as i64)
            .execute(&mut *tx)
            .await?;
            first_text_id = Some(fallback_id);
        }
        let welcome_channel = welcome_id.or(first_text_id);
        sqlx::query("UPDATE guilds SET welcome_channel_id = $1 WHERE id = $2")
            .bind(&welcome_channel)
            .bind(&cove_guild_id)
            .execute(&mut *tx)
            .await?;
        for role in &structure.roles {
            sqlx::query(
                "INSERT INTO guild_roles
                   (id, guild_id, name, color, permissions, position, hoist, created_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
            )
            .bind(Uuid::new_v4().to_string())
            .bind(&cove_guild_id)
            .bind(&role.name)
            .bind(&role.color)
            .bind(0i32)
            .bind(role.position as i32)
            .bind(role.hoist)
            .bind(now_ms() as i64)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await
    }
    .await;
    if write_result.is_err() {
        let _ = sqlx::query("DELETE FROM guilds WHERE id = $1")
            .bind(&cove_guild_id)
            .execute(pool)
            .await;
        return Err(import_failed());
    }

    let mut warnings = structure.warnings.clone();
    let mut emoji_count = 0usize;
    for (index, emoji) in structure.emojis.iter().enumerate() {
        match copy_emoji(pool, user_id, &cove_guild_id, emoji, index + 1).await {
            Ok(()) => emoji_count += 1,
            Err(_) => warnings.push(format!("The emoji “{}” could not be copied.", emoji.name)),
        }
    }
    if emoji_count > 0 {
        warnings.push(format!(
            "{emoji_count} custom emoji copied. They are in Server settings → Emoji."
        ));
    }
    if let Some(icon_url) = structure.icon_url.clone() {
        let icon_result: Result<(), ()> = async {
            let bytes =
                fetch_bytes(&icon_url, "image/png,image/jpeg,image/webp", ICON_MAX_BYTES).await?;
            let mime = image_mime(&bytes).ok_or(())?;
            let media_id = Uuid::new_v4().to_string();
            let at = now_ms();
            save_import_media(pool, &media_id, user_id, "icon", mime, &bytes, at)
                .await
                .map_err(|_| ())?;
            sqlx::query("UPDATE guilds SET icon_media_id = $1 WHERE id = $2")
                .bind(&media_id)
                .bind(&cove_guild_id)
                .execute(pool)
                .await
                .map_err(|_| ())?;
            Ok(())
        }
        .await;
        if icon_result.is_err() {
            warnings.push(
                "The server icon could not be copied. Add one in the server settings.".to_string(),
            );
        }
    }
    structure.warnings = warnings;
    Ok((structure, cove_guild_id))
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/import/discord/preview", post(preview_route))
        .route("/api/import/discord", post(import_route))
}

async fn preview_route(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let _ = pool;
    let at = now_ms();
    if !take_rate_limit(&format!("discord-preview:{user_id}"), 10, 60_000, at) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many previews. Wait a minute.",
        );
    }
    match preview_discord(body.get("guildId"), body.get("token")).await {
        Ok(preview) => Json(json!({ "preview": preview })).into_response(),
        Err(err) => error(err.status, &err.message),
    }
}

async fn import_route(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("discord-import:{user_id}"), 3, 60_000, at) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many imports. Wait a minute.",
        );
    }
    let (structure, guild_id) =
        match import_discord(&pool, &user_id, body.get("guildId"), body.get("token")).await {
            Ok(value) => value,
            Err(err) => {
                if err.status == StatusCode::INTERNAL_SERVER_ERROR {
                    tracing::error!(message = %err.message, "discord import failed");
                }
                return error(err.status, &err.message);
            }
        };
    let guild = match guild_payload(&pool, &guild_id, &user_id).await {
        Ok(Some(guild)) => guild,
        Ok(None) => {
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not finish the Discord import.",
            )
        }
        Err(db_error) => return db_fail(db_error, "discord import guild payload"),
    };
    let counts = structure.counts;
    let warnings = structure.warnings;
    (
        StatusCode::CREATED,
        Json(json!({ "guild": guild, "counts": counts, "warnings": warnings })),
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validation_matches_node_patterns() {
        assert!(valid_guild_id("123456789012345678"));
        assert!(valid_guild_id("12345678901234567890"));
        assert!(!valid_guild_id("12345678901234567a"));
        assert!(!valid_guild_id("1234567890123456"));
        assert!(valid_token("bot.token.for.a.test.server"));
        assert!(!valid_token("short"));
        assert!(!valid_token("has space in the token value"));
        assert!(valid_emoji_url(
            "https://cdn.discordapp.com/emojis/123456789012345678.png?size=64",
            "https://cdn.discordapp.com"
        ));
        assert!(!valid_emoji_url(
            "https://cdn.discordapp.com/emojis/123456789012345678.png?size=128",
            "https://cdn.discordapp.com"
        ));
        assert!(!valid_emoji_url(
            "https://evil.test/emojis/123456789012345678.png?size=64",
            "https://cdn.discordapp.com"
        ));
    }

    #[test]
    fn helpers_match_node_cleaning_and_colors() {
        assert_eq!(
            clean_emoji_name(Some(&json!("Party Parrot!"))),
            Some("party_parrot".to_string())
        );
        assert_eq!(clean_emoji_name(Some(&json!("a"))), None);
        assert_eq!(
            clean_emoji_name(Some(&json!("hello.world"))),
            Some("hello_world".to_string())
        );
        assert_eq!(hex_color(Some(&json!(0x3ee0bb))), "#3ee0bb");
        assert_eq!(hex_color(Some(&json!(0))), "#9aa4b2");
        assert_eq!(hex_color(Some(&json!("12"))), "#00000c");
        assert_eq!(hex_color(Some(&json!(255))), "#0000ff");
        assert_eq!(num_or_zero(Some(&json!(null))), 0.0);
        assert_eq!(num_or_zero(Some(&json!("5"))), 5.0);
        assert_eq!(num_or_zero(Some(&json!(-2))), -2.0);
        assert_eq!(
            topic_text(Some(&json!("  hello \n  world  "))),
            "hello world"
        );
        assert_eq!(topic_text(Some(&json!(null))), "");
        assert_eq!(plan_max_guilds("plus"), 10);
        assert_eq!(plan_max_guilds("other"), 5);
    }
}
