//! Account appearance and server-layout cleaners and routes, ported from Node.

use crate::auth::{auth_account, error, take_rate_limit};
use crate::util::{clean_text, js_len, js_string_value, js_trim, js_whitespace, json_body};
use crate::{now_ms, AppState};
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashSet;
use url::Url;
use uuid::Uuid;

const THEMES: [&str; 10] = [
    "midnight", "space", "aurora", "sunset", "ocean", "ember", "forest", "candy", "mono", "glass",
];
const DEFAULT_THEME: &str = "midnight";
const DEFAULT_DIM: i64 = 38;
const MAX_DIM: i64 = 80;
const MAX_BACKGROUND_URL: usize = 2048;
const MAX_FOLDER_NAME: usize = 36;
const MAX_LAYOUT_ENTRIES: usize = 300;
const MAX_FOLDERS: usize = 60;
const MAX_FOLDER_MEMBERS: usize = 100;
const DEFAULT_FOLDER_COLOR: &str = "#5865f2";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct Appearance {
    pub theme: String,
    pub icon: Option<String>,
    #[serde(rename = "customUrl")]
    pub custom_url: String,
    pub dim: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct Layout {
    pub items: Vec<LayoutItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub(crate) enum LayoutItem {
    Guild(GuildItem),
    Folder(FolderItem),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct GuildItem {
    #[serde(rename = "type")]
    pub kind: String,
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct FolderItem {
    #[serde(rename = "type")]
    pub kind: String,
    pub id: String,
    pub name: String,
    pub color: String,
    #[serde(rename = "guildIds")]
    pub guild_ids: Vec<String>,
}

pub(crate) fn number_from_string(raw: &str) -> Option<f64> {
    let text = js_trim(raw);
    if text.is_empty() {
        return Some(0.0);
    }
    if text == "Infinity" || text == "+Infinity" {
        return Some(f64::INFINITY);
    }
    if text == "-Infinity" {
        return Some(f64::NEG_INFINITY);
    }
    let lower = text.to_ascii_lowercase();
    for (prefix, radix) in [("0x", 16), ("0b", 2), ("0o", 8)] {
        if let Some(digits) = lower.strip_prefix(prefix) {
            if digits.is_empty() || !digits.chars().all(|ch| ch.is_digit(radix)) {
                return None;
            }
            return u128::from_str_radix(digits, radix)
                .ok()
                .map(|value| value as f64);
        }
    }
    let mut chars = text.chars().peekable();
    if matches!(chars.peek(), Some('+') | Some('-')) {
        chars.next();
    }
    let mut digits = 0usize;
    while matches!(chars.peek(), Some(ch) if ch.is_ascii_digit()) {
        chars.next();
        digits += 1;
    }
    if matches!(chars.peek(), Some('.')) {
        chars.next();
        while matches!(chars.peek(), Some(ch) if ch.is_ascii_digit()) {
            chars.next();
            digits += 1;
        }
    }
    if matches!(chars.peek(), Some('e') | Some('E')) {
        chars.next();
        if matches!(chars.peek(), Some('+') | Some('-')) {
            chars.next();
        }
        let mut exponent_digits = 0usize;
        while matches!(chars.peek(), Some(ch) if ch.is_ascii_digit()) {
            chars.next();
            exponent_digits += 1;
        }
        if exponent_digits == 0 {
            return None;
        }
    }
    if chars.next().is_some() || digits == 0 {
        return None;
    }
    text.parse::<f64>().ok()
}

pub(crate) fn js_number(value: &Value) -> Option<f64> {
    match value {
        Value::Null => Some(0.0),
        Value::Bool(flag) => Some(if *flag { 1.0 } else { 0.0 }),
        Value::Number(number) => number.as_f64(),
        Value::String(text) => number_from_string(text),
        Value::Array(items) => match items.as_slice() {
            [] => Some(0.0),
            [single] => js_number(single),
            _ => None,
        },
        Value::Object(_) => None,
    }
}

fn parse_row(value: Option<&Value>) -> Option<Value> {
    match value {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => {
            if text.is_empty() {
                None
            } else {
                serde_json::from_str::<Value>(text).ok()
            }
        }
        Some(other) => Some(other.clone()),
    }
}

pub(crate) fn is_uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (index, byte) in bytes.iter().enumerate() {
        if matches!(index, 8 | 13 | 18 | 23) {
            if *byte != b'-' {
                return false;
            }
        } else if !byte.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

fn is_media_url(value: &str) -> bool {
    value.strip_prefix("/api/media/").is_some_and(is_uuid)
}

fn is_hex_color(value: &str) -> bool {
    value.len() == 7
        && value.starts_with('#')
        && value.bytes().skip(1).all(|byte| byte.is_ascii_hexdigit())
}

pub(crate) fn clean_background_url(value: Option<&Value>) -> String {
    let raw = js_string_value(value);
    let cleaned = js_trim(&raw);
    if cleaned.is_empty() || js_len(cleaned) > MAX_BACKGROUND_URL {
        return String::new();
    }
    if is_media_url(cleaned) {
        return cleaned.to_string();
    }
    let Ok(url) = Url::parse(cleaned) else {
        return String::new();
    };
    if url.scheme() != "https" {
        return String::new();
    }
    let href = url.as_str();
    if href
        .chars()
        .any(|ch| matches!(ch, '"' | '\'' | '(' | ')' | '\\') || js_whitespace(ch))
    {
        return String::new();
    }
    href.to_string()
}

pub(crate) fn clean_appearance(value: Option<&Value>) -> Option<Appearance> {
    let raw = parse_row(value)?;
    let Value::Object(map) = raw else {
        return None;
    };
    let theme = match map.get("theme") {
        Some(Value::String(theme)) if THEMES.contains(&theme.as_str()) => theme.clone(),
        _ => DEFAULT_THEME.to_string(),
    };
    let icon = match map.get("icon") {
        Some(Value::String(icon)) if THEMES.contains(&icon.as_str()) => Some(icon.clone()),
        _ => None,
    };
    let custom_url = clean_background_url(map.get("customUrl"));
    let dim = match map.get("dim").map(js_number) {
        Some(Some(number)) if number.is_finite() => (number.round() as i64).clamp(0, MAX_DIM),
        _ => DEFAULT_DIM,
    };
    Some(Appearance {
        theme,
        icon,
        custom_url,
        dim,
    })
}

fn clean_folder_name(value: Option<&Value>) -> String {
    let raw = js_string_value(value);
    let mut out = String::new();
    let mut pending_space = false;
    for ch in raw.chars() {
        let code = ch as u32;
        let replaced = code <= 0x1f || code == 0x7f || js_whitespace(ch);
        if replaced {
            if !out.is_empty() {
                pending_space = true;
            }
            continue;
        }
        if pending_space {
            out.push(' ');
            pending_space = false;
        }
        out.push(ch);
    }
    let capped = crate::auth::truncate_utf16(&out, MAX_FOLDER_NAME);
    if capped.is_empty() {
        "Folder".to_string()
    } else {
        capped
    }
}

pub(crate) fn clean_custom_status_text(value: &str) -> String {
    clean_text(value, 128)
}

pub(crate) fn clean_custom_status_emoji(value: &str) -> String {
    let cleaned: String = value
        .chars()
        .filter(|ch| {
            let code = *ch as u32;
            !matches!(code, 0..=8 | 0x0b | 0x0c | 0x0e..=0x1f | 0x7f)
        })
        .collect();
    js_trim(&cleaned).chars().take(16).collect()
}

pub(crate) fn clean_server_layout(
    value: Option<&Value>,
    allowed: &HashSet<String>,
) -> Option<Layout> {
    let raw = parse_row(value)?;
    let Value::Object(raw_map) = raw else {
        return None;
    };
    let items = raw_map.get("items")?.as_array()?;
    let mut seen_guilds: HashSet<String> = HashSet::new();
    let mut seen_folders: HashSet<String> = HashSet::new();
    let mut result: Vec<LayoutItem> = Vec::new();
    let mut folders = 0usize;
    for entry in items.iter().take(MAX_LAYOUT_ENTRIES) {
        let Some(entry) = entry.as_object() else {
            continue;
        };
        match entry.get("type").and_then(Value::as_str) {
            Some("guild") => {
                let id = js_string_value(entry.get("id"));
                if !is_uuid(&id) || seen_guilds.contains(&id) || !allowed.contains(&id) {
                    continue;
                }
                seen_guilds.insert(id.clone());
                result.push(LayoutItem::Guild(GuildItem {
                    kind: "guild".to_string(),
                    id,
                }));
            }
            Some("folder") => {
                if folders >= MAX_FOLDERS {
                    continue;
                }
                let mut id = js_string_value(entry.get("id"));
                if !is_uuid(&id) || seen_folders.contains(&id) {
                    id = Uuid::new_v4().to_string();
                }
                seen_folders.insert(id.clone());
                let mut folder_guilds: Vec<String> = Vec::new();
                if let Some(Value::Array(members)) = entry.get("guildIds") {
                    for member in members.iter().take(MAX_FOLDER_MEMBERS) {
                        let guild_id = js_string_value(Some(member));
                        if !is_uuid(&guild_id)
                            || seen_guilds.contains(&guild_id)
                            || !allowed.contains(&guild_id)
                        {
                            continue;
                        }
                        seen_guilds.insert(guild_id.clone());
                        folder_guilds.push(guild_id);
                    }
                }
                if folder_guilds.is_empty() {
                    continue;
                }
                folders += 1;
                let color_raw = js_string_value(entry.get("color"));
                let color = if is_hex_color(&color_raw) {
                    color_raw.to_ascii_lowercase()
                } else {
                    DEFAULT_FOLDER_COLOR.to_string()
                };
                result.push(LayoutItem::Folder(FolderItem {
                    kind: "folder".to_string(),
                    id,
                    name: clean_folder_name(entry.get("name")),
                    color,
                    guild_ids: folder_guilds,
                }));
            }
            _ => {}
        }
    }
    Some(Layout { items: result })
}

pub(crate) async fn save_appearance(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let body = match json_body(&headers, &body) {
        Ok(body) => body,
        Err(response) => return response,
    };
    let Some(pool) = state.db.as_ref() else {
        return error(
            StatusCode::SERVICE_UNAVAILABLE,
            "The database is not ready.",
        );
    };
    let now = now_ms();
    let authed = match auth_account(pool, &headers, now).await {
        Ok(authed) => authed,
        Err(response) => return response,
    };
    if !take_rate_limit(&format!("appearance:{}", authed.user_id), 120, 60_000, now) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let Some(appearance) = clean_appearance(body.get("appearance")) else {
        return error(StatusCode::BAD_REQUEST, "That theme is not valid.");
    };
    let serialized = match serde_json::to_string(&appearance) {
        Ok(value) => value,
        Err(_) => return error(StatusCode::BAD_REQUEST, "That theme is not valid."),
    };
    if let Err(db_error) = sqlx::query("UPDATE users SET appearance = $1 WHERE id = $2")
        .bind(&serialized)
        .bind(&authed.user_id)
        .execute(pool)
        .await
    {
        tracing::error!(%db_error, "could not store appearance");
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not save your appearance.",
        );
    }
    (StatusCode::OK, Json(json!({"appearance": appearance}))).into_response()
}

pub(crate) async fn save_server_layout(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let body = match json_body(&headers, &body) {
        Ok(body) => body,
        Err(response) => return response,
    };
    let Some(pool) = state.db.as_ref() else {
        return error(
            StatusCode::SERVICE_UNAVAILABLE,
            "The database is not ready.",
        );
    };
    let now = now_ms();
    let authed = match auth_account(pool, &headers, now).await {
        Ok(authed) => authed,
        Err(response) => return response,
    };
    if !take_rate_limit(
        &format!("server-layout:{}", authed.user_id),
        120,
        60_000,
        now,
    ) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let Value::Object(body_map) = &body else {
        return error(StatusCode::BAD_REQUEST, "That server layout is not valid.");
    };
    match body_map.get("serverLayout") {
        Some(Value::Object(_)) | Some(Value::Array(_)) => {}
        _ => return error(StatusCode::BAD_REQUEST, "That server layout is not valid."),
    }
    let rows = match sqlx::query_scalar::<_, String>(
        "SELECT guild_id FROM guild_members WHERE user_id = $1",
    )
    .bind(&authed.user_id)
    .fetch_all(pool)
    .await
    {
        Ok(rows) => rows,
        Err(db_error) => {
            tracing::error!(%db_error, "could not load guild memberships for layout");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not save the server layout.",
            );
        }
    };
    let allowed: HashSet<String> = rows.into_iter().collect();
    let Some(layout) = clean_server_layout(body_map.get("serverLayout"), &allowed) else {
        return error(StatusCode::BAD_REQUEST, "That server layout is not valid.");
    };
    let serialized = match serde_json::to_string(&layout) {
        Ok(value) => value,
        Err(_) => return error(StatusCode::BAD_REQUEST, "That server layout is not valid."),
    };
    if let Err(db_error) = sqlx::query("UPDATE users SET server_layout = $1 WHERE id = $2")
        .bind(&serialized)
        .bind(&authed.user_id)
        .execute(pool)
        .await
    {
        tracing::error!(%db_error, "could not store server layout");
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not save the server layout.",
        );
    }
    (StatusCode::OK, Json(json!({"serverLayout": layout}))).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn allowed(ids: &[&str]) -> HashSet<String> {
        ids.iter().map(|id| (*id).to_string()).collect()
    }

    #[test]
    fn appearance_cleans_theme_url_and_dimension() {
        let cleaned = clean_appearance(Some(&json!({
            "theme": "aurora",
            "customUrl": "https://Example.COM/path",
            "dim": 42.6,
        })))
        .expect("appearance");
        assert_eq!(
            cleaned,
            Appearance {
                theme: "aurora".to_string(),
                icon: None,
                custom_url: "https://example.com/path".to_string(),
                dim: 43,
            }
        );
        let picked_icon = clean_appearance(Some(&json!({"theme": "aurora", "icon": "ocean"})))
            .expect("appearance with icon");
        assert_eq!(picked_icon.icon.as_deref(), Some("ocean"));
        let bad_icon = clean_appearance(Some(&json!({"icon": "unknown"}))).expect("appearance");
        assert_eq!(bad_icon.icon, None);
        assert_eq!(
            clean_appearance(Some(
                &json!({"theme": "unknown", "customUrl": "http://x.test"})
            )),
            Some(Appearance {
                theme: "midnight".to_string(),
                icon: None,
                custom_url: String::new(),
                dim: 38,
            })
        );
        assert_eq!(
            clean_appearance(Some(&json!({"dim": "12.4"}))).map(|value| value.dim),
            Some(12)
        );
        assert_eq!(
            clean_appearance(Some(&json!({"dim": null}))).map(|value| value.dim),
            Some(0)
        );
        assert_eq!(
            clean_appearance(Some(&json!({"dim": "bad"}))).map(|value| value.dim),
            Some(38)
        );
        assert_eq!(
            clean_appearance(Some(&json!({"dim": 500}))).map(|value| value.dim),
            Some(80)
        );
        assert_eq!(
            clean_appearance(Some(
                &json!({"customUrl": "/api/media/123e4567-e89b-12d3-a456-426614174000"})
            ))
            .map(|value| value.custom_url),
            Some("/api/media/123e4567-e89b-12d3-a456-426614174000".to_string())
        );
        let uuid = "123e4567-e89b-12d3-a456-426614174000";
        let from_string =
            format!("{{\"theme\":\"space\",\"customUrl\":\"/api/media/{uuid}\",\"dim\":7}}");
        assert_eq!(
            clean_appearance(Some(&Value::String(from_string))).map(|value| value.theme),
            Some("space".to_string())
        );
        assert_eq!(clean_appearance(None), None);
        assert_eq!(clean_appearance(Some(&json!([]))), None);
        assert_eq!(clean_appearance(Some(&json!("bad json"))), None);
    }

    #[test]
    fn server_layout_filters_guilds_and_cleans_folders() {
        let g1 = "123e4567-e89b-12d3-a456-426614174001";
        let g2 = "123e4567-e89b-12d3-a456-426614174002";
        let g3 = "123e4567-e89b-12d3-a456-426614174003";
        let folder = "123e4567-e89b-12d3-a456-426614174004";
        let g4 = "123e4567-e89b-12d3-a456-426614174006";
        let layout = clean_server_layout(
            Some(&json!({
                "items": [
                    {"type": "guild", "id": g1},
                    {"type": "guild", "id": g1},
                    {"type": "guild", "id": g3},
                    {"type": "guild", "id": "bad"},
                    {"type": "guild", "id": uptr(g1)},
                    {"type": "folder", "id": folder, "name": "  Work\n\t folder  ", "color": "#ABCDEF", "guildIds": [g2, g1, g3, "bad"]},
                    {"type": "folder", "id": folder, "name": "\u{0}", "color": "red", "guildIds": [g4]},
                    {"type": "folder", "id": "123e4567-e89b-12d3-a456-426614174005", "name": "Empty", "guildIds": []},
                    null,
                    "text"
                ]
            })),
            &allowed(&[g1, g2, g4]),
        )
        .expect("layout");
        assert_eq!(layout.items.len(), 3);
        let LayoutItem::Guild(first) = &layout.items[0] else {
            panic!("first item must be a guild");
        };
        assert_eq!(first.id, g1);
        let LayoutItem::Folder(folder_item) = &layout.items[1] else {
            panic!("second item must be a folder");
        };
        assert_eq!(folder_item.id, folder);
        assert_eq!(folder_item.name, "Work folder");
        assert_eq!(folder_item.color, "#abcdef");
        assert_eq!(folder_item.guild_ids, vec![g2.to_string()]);
        let LayoutItem::Folder(duplicate) = &layout.items[2] else {
            panic!("third item must be a folder");
        };
        assert_ne!(duplicate.id, folder);
        assert!(is_uuid(&duplicate.id));
        assert_eq!(duplicate.name, "Folder");
        assert_eq!(duplicate.color, "#5865f2");
        assert_eq!(duplicate.guild_ids, vec![g4.to_string()]);
        let cap_guilds: Vec<String> = (0..400)
            .map(|index| format!("00000000-0000-4000-8000-{index:012x}"))
            .collect();
        let cap_allowed: HashSet<String> = cap_guilds.iter().cloned().collect();
        let too_many: Vec<Value> = cap_guilds
            .iter()
            .take(62)
            .map(|guild| json!({"type": "folder", "guildIds": [guild]}))
            .collect();
        let capped = clean_server_layout(Some(&json!({"items": too_many})), &cap_allowed)
            .expect("capped folders");
        assert_eq!(capped.items.len(), MAX_FOLDERS);
        let too_many_entries: Vec<Value> = cap_guilds
            .iter()
            .take(301)
            .map(|guild| json!({"type": "guild", "id": guild}))
            .collect();
        let entry_capped =
            clean_server_layout(Some(&json!({"items": too_many_entries})), &cap_allowed)
                .expect("capped entries");
        assert_eq!(entry_capped.items.len(), MAX_LAYOUT_ENTRIES);
        let folder_members: Vec<Value> = cap_guilds.iter().take(105).map(|g| json!(g)).collect();
        let member_capped = clean_server_layout(
            Some(&json!({"items": [{"type": "folder", "guildIds": folder_members}]})),
            &cap_allowed,
        )
        .expect("capped members");
        let LayoutItem::Folder(member_folder) = &member_capped.items[0] else {
            panic!("member folder");
        };
        assert_eq!(member_folder.guild_ids.len(), MAX_FOLDER_MEMBERS);
        let long_name = format!("{} extra", "a".repeat(40));
        assert_eq!(
            clean_folder_name(Some(&Value::String(long_name))),
            "a".repeat(36)
        );
        assert_eq!(clean_folder_name(Some(&json!(1.0))), "1");
        assert_eq!(clean_folder_name(Some(&json!(-0.0))), "0");
        assert_eq!(
            clean_folder_name(Some(&json!(12345678901234567890u64))),
            "12345678901234567000"
        );
        assert_eq!(clean_folder_name(Some(&json!("a\u{85}b"))), "a\u{85}b");
        let empty_name = clean_folder_name(Some(&json!(null)));
        assert_eq!(empty_name, "Folder");
        assert_eq!(clean_server_layout(Some(&json!({})), &allowed(&[g1])), None);
        assert_eq!(clean_server_layout(Some(&json!([])), &allowed(&[g1])), None);
    }

    fn uptr(value: &str) -> String {
        value.to_ascii_uppercase()
    }

    #[test]
    fn custom_status_cleaning_matches_node() {
        assert_eq!(clean_custom_status_text("  a\n\t b  "), "a b");
        assert_eq!(clean_custom_status_text("a\u{85}b"), "a\u{85}b");
        assert_eq!(
            clean_custom_status_text(&"x".repeat(140)).chars().count(),
            128
        );
        assert_eq!(clean_custom_status_emoji("  🎧  "), "🎧");
        assert_eq!(clean_custom_status_emoji("a\u{0}b"), "ab");
        let family = "👨‍👩‍👧‍👦";
        assert_eq!(clean_custom_status_emoji(family).chars().count(), 7);
        assert_eq!(js_string_value(Some(&json!(null))), "");
        assert_eq!(js_string_value(Some(&json!(false))), "false");
        assert_eq!(js_string_value(Some(&json!(["a", null, 2]))), "a,,2");
        assert_eq!(js_string_value(Some(&json!({"a": 1}))), "[object Object]");
    }
}
