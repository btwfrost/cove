//! Bot token API, ported from Node `routes/bots/token.mjs` and the HTTP parts
//! of `botCommands.mjs`. Gateway dispatch and socket broadcasts stay in Node.

use super::developer::touch_bot_activity;
use super::shared::{
    bot_from_request, bot_payload, bot_text, edit_bot_profile, has_scope, intent_names,
    sanitize_intents, servers_for, BotRow, MAX_CONTENT, MAX_IMAGE,
};
use crate::access::{channel_access, channel_allows, viewable_channel_ids, MENTION_EVERYONE_BIT};
use crate::auth::{error, public_user, take_rate_limit, truncate_utf16};
use crate::guild::db_fail;
use crate::media::{image_mime, query_value};
use crate::messages::{load_message, shape_single, MessageRow};
use crate::util::{js_len, js_string_value, js_trim, js_truthy};
use crate::{now_ms, AppState};
use axum::body::Bytes;
use axum::extract::{Path, RawQuery, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Map, Value};
use sqlx::postgres::PgPool;
use sqlx::Row;
use std::collections::HashSet;
use url::Url;
use uuid::Uuid;

pub(super) const INTERACTION_TTL_MS: i64 = 15 * 60_000;
const MAX_BOT_COMMANDS: usize = 25;
const MAX_COMMAND_OPTIONS: usize = 10;

async fn bot_auth(
    state: &AppState,
    headers: &HeaderMap,
    scope: &str,
) -> Result<(PgPool, BotRow), Response> {
    let Some(pool) = state.db.clone() else {
        return Err(error(StatusCode::UNAUTHORIZED, "Bad bot token."));
    };
    let at = now_ms();
    let bot = match bot_from_request(&pool, headers, at).await {
        Ok(Some(bot)) => bot,
        _ => return Err(error(StatusCode::UNAUTHORIZED, "Bad bot token.")),
    };
    touch_bot_activity(&pool, &bot.id, at);
    if !has_scope(&bot, scope) {
        return Err(error(
            StatusCode::FORBIDDEN,
            &format!("This bot token does not have the {scope} scope."),
        ));
    }
    Ok((pool, bot))
}

fn db_json(result: Result<Value, sqlx::Error>, what: &str) -> Response {
    match result {
        Ok(value) => Json(value).into_response(),
        Err(db_error) => db_fail(db_error, what),
    }
}

fn controls_to_space(value: &str) -> String {
    value
        .chars()
        .map(|ch| {
            if matches!(ch as u32, 0..=8 | 0x0b | 0x0c | 0x0e..=0x1f | 0x7f) {
                ' '
            } else {
                ch
            }
        })
        .collect()
}

pub(super) fn command_clean(value: Option<&Value>, max: usize) -> String {
    let raw = js_string_value(value);
    truncate_utf16(js_trim(&controls_to_space(&raw)), max)
}

fn clean_block(value: Option<&Value>, max: usize) -> String {
    let raw = js_string_value(value).replace("\r\n", "\n");
    let replaced: String = raw
        .chars()
        .map(|ch| {
            if matches!(ch as u32, 0..=8 | 0x0b | 0x0c | 0x0e..=0x1f | 0x7f) {
                ' '
            } else {
                ch
            }
        })
        .collect();
    truncate_utf16(js_trim(&replaced), max)
}

fn clean_url(value: Option<&Value>, max: usize) -> Option<String> {
    let raw = js_trim(&js_string_value(value)).to_string();
    if raw.is_empty() || js_len(&raw) > max {
        return None;
    }
    let parsed = Url::parse(&raw).ok()?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return None;
    }
    Some(parsed.to_string())
}

fn clean_color(value: Option<&Value>) -> Option<String> {
    if let Some(Value::Number(number)) = value {
        if let Some(as_int) = number.as_i64() {
            if (0..=0xffffff).contains(&as_int) && number.as_u64() == Some(as_int as u64) {
                return Some(format!("#{as_int:06x}"));
            }
        }
    }
    let raw = js_trim(&js_string_value(value))
        .trim_start_matches('#')
        .to_string();
    if raw.len() == 6 && raw.chars().all(|ch| ch.is_ascii_hexdigit()) {
        return Some(format!("#{}", raw.to_lowercase()));
    }
    None
}

fn sanitize_embeds(input: Option<&Value>) -> Result<Vec<Value>, String> {
    let Some(input) = input else {
        return Ok(Vec::new());
    };
    if input.is_null() {
        return Ok(Vec::new());
    }
    let Some(items) = input.as_array() else {
        return Err("Embeds must be a list.".to_string());
    };
    if items.len() > 10 {
        return Err("A message can have up to 10 embeds.".to_string());
    }
    let mut embeds = Vec::new();
    let mut total_text = 0usize;
    for raw in items {
        let Some(obj) = raw.as_object() else {
            return Err("Each embed must be an object.".to_string());
        };
        let mut embed = Map::new();
        let title = bot_text(obj.get("title"), 256);
        if !title.is_empty() {
            total_text += js_len(&title);
            embed.insert("title".to_string(), json!(title));
        }
        let description = clean_block(obj.get("description"), 4096);
        if !description.is_empty() {
            total_text += js_len(&description);
            embed.insert("description".to_string(), json!(description));
        }
        if let Some(url) = clean_url(obj.get("url"), 2048) {
            embed.insert("url".to_string(), json!(url));
        }
        if let Some(color) = clean_color(obj.get("color")) {
            embed.insert("color".to_string(), json!(color));
        }
        if let Some(Value::Object(author_raw)) = obj.get("author") {
            let name = bot_text(author_raw.get("name"), 256);
            if !name.is_empty() {
                let mut author = Map::new();
                author.insert("name".to_string(), json!(name.clone()));
                if let Some(url) = clean_url(author_raw.get("url"), 2048) {
                    author.insert("url".to_string(), json!(url));
                }
                let icon_raw = author_raw
                    .get("icon_url")
                    .filter(|value| !value.is_null())
                    .or_else(|| author_raw.get("iconUrl"));
                if let Some(icon) = clean_url(icon_raw, 512) {
                    author.insert("iconUrl".to_string(), json!(icon));
                }
                embed.insert("author".to_string(), Value::Object(author));
                total_text += js_len(&name);
            }
        }
        if let Some(Value::Object(footer_raw)) = obj.get("footer") {
            let text = bot_text(footer_raw.get("text"), 2048);
            if !text.is_empty() {
                let mut footer = Map::new();
                footer.insert("text".to_string(), json!(text.clone()));
                let icon_raw = footer_raw
                    .get("icon_url")
                    .filter(|value| !value.is_null())
                    .or_else(|| footer_raw.get("iconUrl"));
                if let Some(icon) = clean_url(icon_raw, 512) {
                    footer.insert("iconUrl".to_string(), json!(icon));
                }
                embed.insert("footer".to_string(), Value::Object(footer));
                total_text += js_len(&text);
            }
        }
        let image = obj
            .get("image")
            .and_then(|value| {
                if value.is_object() {
                    value.get("url")
                } else {
                    Some(value)
                }
            })
            .filter(|value| !value.is_null());
        if let Some(image) = clean_url(image, 2048) {
            embed.insert("image".to_string(), json!(image));
        }
        let thumbnail = obj
            .get("thumbnail")
            .and_then(|value| {
                if value.is_object() {
                    value.get("url")
                } else {
                    Some(value)
                }
            })
            .filter(|value| !value.is_null());
        if let Some(thumbnail) = clean_url(thumbnail, 2048) {
            embed.insert("thumbnail".to_string(), json!(thumbnail));
        }
        if let Some(Value::Array(fields_raw)) = obj.get("fields") {
            if fields_raw.len() > 25 {
                return Err("An embed can have up to 25 fields.".to_string());
            }
            let mut fields = Vec::new();
            for field in fields_raw {
                let Some(field) = field.as_object() else {
                    continue;
                };
                let name = bot_text(field.get("name"), 256);
                let value = clean_block(field.get("value"), 1024);
                if name.is_empty() || value.is_empty() {
                    continue;
                }
                total_text += js_len(&name) + js_len(&value);
                fields.push(json!({
                    "name": name,
                    "value": value,
                    "inline": js_truthy(field.get("inline")),
                }));
            }
            if !fields.is_empty() {
                embed.insert("fields".to_string(), json!(fields));
            }
        }
        let has_content = embed.contains_key("title")
            || embed.contains_key("description")
            || embed.contains_key("fields")
            || embed.contains_key("image")
            || embed.contains_key("author")
            || embed.contains_key("footer");
        if has_content {
            embeds.push(Value::Object(embed));
        }
        if total_text > 6000 {
            return Err("The embed text is too long. Keep it under 6000 characters.".to_string());
        }
    }
    Ok(embeds)
}

fn safe_link(value: Option<&Value>) -> Option<String> {
    let text = js_trim(&js_string_value(value)).to_string();
    if text.is_empty() || js_len(&text) > 512 {
        return None;
    }
    let parsed = Url::parse(&text).ok()?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return None;
    }
    Some(parsed.to_string())
}

fn clean_component_text(value: Option<&Value>, max: usize) -> String {
    let raw = js_string_value(value);
    let replaced = controls_to_space(&raw);
    truncate_utf16(js_trim(&replaced), max)
}

fn sanitize_button(input: &Value, seen: &mut HashSet<String>) -> Result<Value, String> {
    let style = match input.get("style") {
        Some(Value::Number(number)) => match number.as_i64() {
            Some(1) => "primary",
            Some(2) => "secondary",
            Some(3) => "success",
            Some(4) => "danger",
            Some(5) => "link",
            _ => "",
        },
        Some(Value::String(text)) => text.as_str(),
        _ => "",
    };
    let style = match style {
        "primary" | "secondary" | "success" | "danger" | "link" => style,
        _ => {
            return Err(
                "Use a button style: primary, secondary, success, danger or link.".to_string(),
            )
        }
    };
    let label = clean_component_text(input.get("label"), 80);
    if label.is_empty() {
        return Err("Give every button a label of 1 to 80 characters.".to_string());
    }
    let mut button = json!({
        "type": "button",
        "style": style,
        "label": label,
        "disabled": js_truthy(input.get("disabled")),
    });
    let map = button.as_object_mut().expect("button object");
    if style == "link" {
        let raw = input
            .get("url")
            .filter(|value| !value.is_null())
            .or_else(|| input.get("link"));
        let Some(url) = safe_link(raw) else {
            return Err("A link button needs an http or https address.".to_string());
        };
        map.insert("url".to_string(), json!(url));
        return Ok(button);
    }
    let custom_id_raw = input
        .get("customId")
        .filter(|value| !value.is_null())
        .or_else(|| input.get("custom_id"));
    let custom_id = clean_component_text(custom_id_raw, 100);
    if custom_id.is_empty() {
        return Err("Give every button a customId of 1 to 100 characters.".to_string());
    }
    if !seen.insert(custom_id.clone()) {
        return Err(format!("The customId \"{custom_id}\" is used twice."));
    }
    map.insert("customId".to_string(), json!(custom_id));
    Ok(button)
}

fn sanitize_select(input: &Value, seen: &mut HashSet<String>) -> Result<Value, String> {
    let custom_id_raw = input
        .get("customId")
        .filter(|value| !value.is_null())
        .or_else(|| input.get("custom_id"));
    let custom_id = clean_component_text(custom_id_raw, 100);
    if custom_id.is_empty() {
        return Err("Give the select a customId of 1 to 100 characters.".to_string());
    }
    if !seen.insert(custom_id.clone()) {
        return Err(format!("The customId \"{custom_id}\" is used twice."));
    }
    let Some(raw) = input.get("options").and_then(Value::as_array) else {
        return Err("A select needs 1 to 25 options.".to_string());
    };
    if raw.is_empty() || raw.len() > 25 {
        return Err("A select needs 1 to 25 options.".to_string());
    }
    let mut options = Vec::new();
    let mut values = HashSet::new();
    for item in raw {
        let label = clean_component_text(item.get("label"), 100);
        let value = clean_component_text(item.get("value"), 100);
        if label.is_empty() || value.is_empty() {
            return Err("Every select option needs a label and a value.".to_string());
        }
        if !values.insert(value.clone()) {
            return Err(format!("The select value \"{value}\" is listed twice."));
        }
        let mut option = Map::new();
        option.insert("label".to_string(), json!(label));
        option.insert("value".to_string(), json!(value));
        let description = clean_component_text(item.get("description"), 100);
        if !description.is_empty() {
            option.insert("description".to_string(), json!(description));
        }
        if js_truthy(item.get("default")) {
            option.insert("default".to_string(), json!(true));
        }
        options.push(Value::Object(option));
    }
    let min_raw = input
        .get("minValues")
        .filter(|value| !value.is_null())
        .or_else(|| input.get("min_values"));
    let max_raw = input
        .get("maxValues")
        .filter(|value| !value.is_null())
        .or_else(|| input.get("max_values"));
    let parse_int = |value: Option<&Value>, default: i64| -> Option<i64> {
        let Some(value) = value else {
            return Some(default);
        };
        let number = match value {
            Value::Number(number) => number.as_f64()?,
            Value::String(text) => text.parse::<f64>().ok()?,
            Value::Bool(flag) => Some(if *flag { 1.0 } else { 0.0 })?,
            _ => return None,
        };
        if !number.is_finite() || number.fract() != 0.0 {
            return None;
        }
        Some(number as i64)
    };
    let Some(min_values) = parse_int(min_raw, 1) else {
        return Err("Select minValues and maxValues must be whole numbers.".to_string());
    };
    let Some(max_values) = parse_int(max_raw, 1) else {
        return Err("Select minValues and maxValues must be whole numbers.".to_string());
    };
    if min_values < 0
        || max_values < 1
        || min_values > max_values
        || max_values > options.len() as i64
    {
        return Err("Select minValues and maxValues do not fit the option count.".to_string());
    }
    let mut select = json!({
        "type": "select",
        "customId": custom_id,
        "options": options,
        "minValues": min_values,
        "maxValues": max_values,
        "disabled": js_truthy(input.get("disabled")),
    });
    let placeholder = clean_component_text(input.get("placeholder"), 150);
    if !placeholder.is_empty() {
        select
            .as_object_mut()
            .expect("select object")
            .insert("placeholder".to_string(), json!(placeholder));
    }
    Ok(select)
}

pub(super) fn sanitize_components(input: Option<&Value>) -> Result<Vec<Value>, String> {
    let Some(input) = input else {
        return Ok(Vec::new());
    };
    if input.is_null() {
        return Ok(Vec::new());
    }
    let Some(items) = input.as_array() else {
        return Err("Components must be a list of action rows.".to_string());
    };
    if items.len() > 5 {
        return Err("Use up to 5 component rows.".to_string());
    }
    let mut rows = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for row in items {
        let Some(row_items) = row.get("components").and_then(Value::as_array) else {
            return Err("Each row needs 1 to 5 components.".to_string());
        };
        if row_items.is_empty() || row_items.len() > 5 {
            return Err("Each row needs 1 to 5 components.".to_string());
        }
        let has_select = row_items.iter().any(|item| {
            matches!(item.get("type"), Some(Value::String(text)) if text == "select")
                || matches!(item.get("type"), Some(Value::Number(number)) if number.as_i64() == Some(3))
        });
        if has_select {
            if row_items.len() != 1 {
                return Err("A select menu must be alone in its row.".to_string());
            }
            let select = sanitize_select(&row_items[0], &mut seen)?;
            rows.push(json!({ "components": [select] }));
            continue;
        }
        let mut buttons = Vec::new();
        for item in row_items {
            match item.get("type") {
                None | Some(Value::Null) => {}
                Some(Value::String(text)) if text == "button" => {}
                Some(Value::Number(number)) if number.as_i64() == Some(2) => {}
                _ => return Err("A row holds buttons or one select menu.".to_string()),
            }
            buttons.push(sanitize_button(item, &mut seen)?);
        }
        rows.push(json!({ "components": buttons }));
    }
    Ok(rows)
}

fn modal_int(value: Option<&Value>, fallback: i64, max: i64) -> Option<i64> {
    let Some(value) = value else {
        return Some(fallback);
    };
    if value.is_null() {
        return Some(fallback);
    }
    let number = match value {
        Value::Number(number) => number.as_f64()?,
        Value::String(text) => text.trim().parse::<f64>().ok()?,
        Value::Bool(flag) => {
            if *flag {
                1.0
            } else {
                0.0
            }
        }
        _ => return None,
    };
    if !number.is_finite() || number.fract() != 0.0 || number < 0.0 || number > max as f64 {
        return None;
    }
    Some(number as i64)
}

pub(super) fn sanitize_modal(input: &Value) -> Result<Value, String> {
    let Some(obj) = input.as_object() else {
        return Err("A modal must be an object with a customId, title and components.".to_string());
    };
    let custom_id_raw = obj
        .get("customId")
        .filter(|value| !value.is_null())
        .or_else(|| obj.get("custom_id"));
    let custom_id = clean_component_text(custom_id_raw, 100);
    if custom_id.is_empty() {
        return Err("Give the modal a customId of 1 to 100 characters.".to_string());
    }
    let title = clean_component_text(obj.get("title"), 45);
    if title.is_empty() {
        return Err("Give the modal a title of 1 to 45 characters.".to_string());
    }
    let Some(raw_rows) = obj.get("components").and_then(Value::as_array) else {
        return Err("A modal needs 1 to 5 component rows.".to_string());
    };
    if raw_rows.is_empty() || raw_rows.len() > 5 {
        return Err("A modal needs 1 to 5 component rows.".to_string());
    }
    let mut seen: HashSet<String> = HashSet::new();
    let mut rows = Vec::new();
    let mut inputs = 0usize;
    for raw_row in raw_rows {
        let raw_items: Vec<&Value> = match raw_row.get("components").and_then(Value::as_array) {
            Some(items) => items.iter().collect(),
            None => vec![raw_row],
        };
        if raw_items.len() != 1 {
            return Err("Each modal row holds one text input.".to_string());
        }
        let Some(item) = raw_items[0].as_object() else {
            return Err("Each modal row holds one text input.".to_string());
        };
        if let Some(kind) = item.get("type") {
            if !kind.is_null() && kind.as_str() != Some("text") && kind.as_i64() != Some(4) {
                return Err("A modal only accepts text inputs.".to_string());
            }
        }
        inputs += 1;
        if inputs > 5 {
            return Err("A modal can hold up to 5 text inputs.".to_string());
        }
        let input_id_raw = item
            .get("customId")
            .filter(|value| !value.is_null())
            .or_else(|| item.get("custom_id"));
        let input_id = clean_component_text(input_id_raw, 100);
        if input_id.is_empty() {
            return Err("Give every text input a customId of 1 to 100 characters.".to_string());
        }
        if !seen.insert(input_id.clone()) {
            return Err(format!("The customId \"{input_id}\" is used twice."));
        }
        let label = clean_component_text(item.get("label"), 45);
        if label.is_empty() {
            return Err("Give every text input a label of 1 to 45 characters.".to_string());
        }
        let style = match item.get("style") {
            None | Some(Value::Null) => "short",
            Some(Value::String(text)) if text.is_empty() => "short",
            Some(Value::Number(number)) => match number.as_i64() {
                Some(1) => "short",
                Some(2) => "paragraph",
                _ => "bad",
            },
            Some(Value::String(text)) => text.as_str(),
            _ => "bad",
        };
        if style != "short" && style != "paragraph" {
            return Err("Use a text input style: short or paragraph.".to_string());
        }
        let placeholder = clean_component_text(item.get("placeholder"), 100);
        let value = clean_component_text(item.get("value"), 4000);
        let required = match item.get("required") {
            None => true,
            Some(other) => js_truthy(Some(other)),
        };
        let Some(min_length) = modal_int(item.get("minLength"), 0, 4000) else {
            return Err("minLength must be a whole number from 0 to 4000.".to_string());
        };
        let Some(max_length) = modal_int(item.get("maxLength"), 4000, 4000) else {
            return Err("maxLength must be a whole number from 1 to 4000.".to_string());
        };
        if max_length < 1 {
            return Err("maxLength must be a whole number from 1 to 4000.".to_string());
        }
        if min_length > max_length {
            return Err("minLength cannot be more than maxLength.".to_string());
        }
        if js_len(&value) as i64 > max_length {
            return Err(format!("The starting value for \"{label}\" is too long."));
        }
        rows.push(json!({
            "components": [{
                "type": "text",
                "customId": input_id,
                "label": label,
                "style": style,
                "placeholder": placeholder,
                "value": value,
                "required": required,
                "minLength": min_length,
                "maxLength": max_length,
            }]
        }));
    }
    Ok(json!({ "customId": custom_id, "title": title, "components": rows }))
}

fn parse_stored_options(raw: Option<&Value>) -> Vec<Value> {
    match raw {
        Some(Value::Array(items)) => items.clone(),
        Some(Value::String(text)) => match serde_json::from_str::<Value>(text) {
            Ok(Value::Array(items)) => items,
            _ => Vec::new(),
        },
        _ => Vec::new(),
    }
}

fn command_name_ok(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 32
        && name.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_' || byte == b'-'
        })
}

fn sanitize_command_options(input: Option<&Value>) -> Result<Vec<Value>, String> {
    let Some(input) = input else {
        return Ok(Vec::new());
    };
    if input.is_null() {
        return Ok(Vec::new());
    }
    let Some(items) = input.as_array() else {
        return Err("Options must be a list.".to_string());
    };
    if items.len() > MAX_COMMAND_OPTIONS {
        return Err("A command can have up to 10 options.".to_string());
    }
    let mut options = Vec::new();
    let mut names: HashSet<String> = HashSet::new();
    for item in items {
        let item_obj = item.as_object();
        let field = |name: &str| -> Option<&Value> { item_obj.and_then(|map| map.get(name)) };
        let name = js_trim(&js_string_value(field("name"))).to_lowercase();
        if !command_name_ok(&name) {
            return Err(
                "Option names use 1 to 32 lowercase letters, numbers, dashes or underscores."
                    .to_string(),
            );
        }
        if !names.insert(name.clone()) {
            return Err(format!("The option \"{name}\" is listed twice."));
        }
        let description = command_clean(field("description"), 100);
        if description.is_empty() {
            return Err(format!("Give the option \"{name}\" a short description."));
        }
        let option_type = match field("type") {
            None | Some(Value::Null) => "string".to_string(),
            Some(Value::String(text)) => text.clone(),
            Some(_) => return Err("Option types are string, integer or boolean.".to_string()),
        };
        if !["string", "integer", "boolean"].contains(&option_type.as_str()) {
            return Err("Option types are string, integer or boolean.".to_string());
        }
        let required = js_truthy(field("required"));
        let autocomplete = js_truthy(field("autocomplete"));
        let raw_choices = field("choices");
        if let Some(choices) = raw_choices {
            if !choices.is_null() && !choices.is_array() {
                return Err("Choices must be a list.".to_string());
            }
        }
        let choices_list = raw_choices.and_then(Value::as_array);
        if choices_list.is_some_and(|list| list.len() > 25) {
            return Err("An option can have up to 25 choices.".to_string());
        }
        let has_choices = choices_list.is_some_and(|list| !list.is_empty());
        if has_choices && autocomplete {
            return Err("An option cannot have both choices and autocomplete.".to_string());
        }
        if (autocomplete || has_choices) && option_type == "boolean" {
            return Err("Boolean options cannot have choices or autocomplete.".to_string());
        }
        let mut option = Map::new();
        option.insert("name".to_string(), json!(name));
        option.insert("description".to_string(), json!(description));
        option.insert("type".to_string(), json!(option_type));
        option.insert("required".to_string(), json!(required));
        if has_choices {
            let mut choices = Vec::new();
            for choice in choices_list.expect("choices") {
                let label = command_clean(choice.get("name"), 100);
                if label.is_empty() {
                    return Err("Every choice needs a name.".to_string());
                }
                let value = if option_type == "integer" {
                    let raw = choice.get("value");
                    let integer = raw
                        .and_then(Value::as_f64)
                        .filter(|number| number.is_finite() && number.fract() == 0.0);
                    if integer.is_none() {
                        return Err("Integer option choices must use whole numbers.".to_string());
                    }
                    raw.cloned().unwrap_or(Value::Null)
                } else {
                    let value = command_clean(choice.get("value"), 100);
                    if value.is_empty() {
                        return Err("Every choice needs a value.".to_string());
                    }
                    json!(value)
                };
                choices.push(json!({ "name": label, "value": value }));
            }
            option.insert("choices".to_string(), json!(choices));
        }
        if autocomplete {
            option.insert("autocomplete".to_string(), json!(true));
        }
        options.push(Value::Object(option));
    }
    Ok(options)
}

pub(super) fn sanitize_autocomplete_choices(input: Option<&Value>) -> Result<Vec<Value>, String> {
    let Some(Value::Array(items)) = input else {
        return Err("Send a list of choices.".to_string());
    };
    if items.len() > 25 {
        return Err("Send up to 25 choices.".to_string());
    }
    let mut choices = Vec::new();
    for item in items {
        let name = command_clean(item.get("name"), 100);
        if name.is_empty() {
            return Err("Every choice needs a name.".to_string());
        }
        let raw = item.get("value");
        let value = match raw {
            Some(Value::Number(number)) if number.as_f64().is_some_and(f64::is_finite) => {
                Value::Number(number.clone())
            }
            _ => {
                let cleaned = command_clean(raw, 100);
                if cleaned.is_empty() {
                    return Err("Every choice needs a value.".to_string());
                }
                json!(cleaned)
            }
        };
        choices.push(json!({ "name": name, "value": value }));
    }
    Ok(choices)
}

/// GET `/api/bot/me`.
pub(crate) async fn me(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let (pool, bot) = match bot_auth(&state, &headers, "read").await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let done = async {
        let guilds = servers_for(&pool, &bot.id).await?;
        Ok::<Value, sqlx::Error>(json!({ "bot": bot_payload(&bot), "guilds": guilds }))
    }
    .await;
    db_json(done, "bot me")
}

/// GET `/api/bot/commands`.
pub(crate) async fn list_commands(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let (pool, bot) = match bot_auth(&state, &headers, "read").await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let done = async {
        let rows = sqlx::query(
            "SELECT name, description, options FROM bot_commands WHERE bot_id = $1 ORDER BY name ASC",
        )
        .bind(&bot.id)
        .fetch_all(&pool)
        .await?;
        let mut commands = Vec::new();
        for row in rows {
            commands.push(json!({
                "name": row.try_get::<String, _>("name")?,
                "description": row.try_get::<String, _>("description")?,
                "options": parse_stored_options(row.try_get::<Value, _>("options").ok().as_ref()),
            }));
        }
        Ok::<Value, sqlx::Error>(json!({ "commands": commands }))
    }
    .await;
    db_json(done, "bot commands list")
}

/// PUT `/api/bot/commands`.
pub(crate) async fn put_commands(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let (pool, bot) = match bot_auth(&state, &headers, "write").await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("bot-commands:{}", bot.id), 20, 60_000, at) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many command changes. Try again in a minute.",
        );
    }
    let Some(input) = body.get("commands").and_then(Value::as_array) else {
        return error(StatusCode::BAD_REQUEST, "List up to 25 commands.");
    };
    if input.len() > MAX_BOT_COMMANDS {
        return error(StatusCode::BAD_REQUEST, "List up to 25 commands.");
    }
    let mut commands: Vec<Value> = Vec::new();
    let mut names: HashSet<String> = HashSet::new();
    for item in input {
        let name = js_trim(&js_string_value(item.get("name"))).to_lowercase();
        if !command_name_ok(&name) {
            return error(
                StatusCode::BAD_REQUEST,
                "Command names use 1 to 32 lowercase letters, numbers, dashes or underscores.",
            );
        }
        if !names.insert(name.clone()) {
            return error(
                StatusCode::BAD_REQUEST,
                &format!("The command /{name} is listed twice."),
            );
        }
        let description = bot_text(item.get("description"), 100);
        if description.is_empty() {
            return error(
                StatusCode::BAD_REQUEST,
                &format!("Give /{name} a short description."),
            );
        }
        let options = match sanitize_command_options(item.get("options")) {
            Ok(options) => options,
            Err(message) => return error(StatusCode::BAD_REQUEST, &message),
        };
        commands.push(json!({
            "name": name,
            "description": description,
            "options": options,
        }));
    }
    let done = async {
        let mut tx = pool.begin().await?;
        sqlx::query("DELETE FROM bot_commands WHERE bot_id = $1")
            .bind(&bot.id)
            .execute(&mut *tx)
            .await?;
        for command in &commands {
            sqlx::query(
                "INSERT INTO bot_commands (id, bot_id, name, description, options, created_at)
                 VALUES ($1, $2, $3, $4, $5::jsonb, $6)",
            )
            .bind(Uuid::new_v4().to_string())
            .bind(&bot.id)
            .bind(command["name"].as_str().unwrap_or(""))
            .bind(command["description"].as_str().unwrap_or(""))
            .bind(command["options"].to_string())
            .bind(at as i64)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok::<Value, sqlx::Error>(json!({ "commands": commands }))
    }
    .await;
    db_json(done, "bot commands save")
}

/// PUT `/api/bot/intents`.
pub(crate) async fn put_intents(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let (pool, bot) = match bot_auth(&state, &headers, "write").await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("bot-intents:{}", bot.id), 20, 60_000, at) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many intent changes. Try again in a minute.",
        );
    }
    let intents = match sanitize_intents(body.get("intents")) {
        Ok(value) => value,
        Err(message) => return error(StatusCode::BAD_REQUEST, message),
    };
    let done = async {
        sqlx::query("UPDATE bots SET intents = $1 WHERE user_id = $2")
            .bind(intents)
            .bind(&bot.id)
            .execute(&pool)
            .await?;
        Ok::<Value, sqlx::Error>(json!({ "intents": intents, "names": intent_names(intents) }))
    }
    .await;
    db_json(done, "bot intents save")
}

/// PATCH `/api/bot/me`.
pub(crate) async fn patch_me(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let (pool, bot) = match bot_auth(&state, &headers, "write").await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("bot-self-profile:{}", bot.id), 30, 60_000, at) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many profile changes. Try again in a minute.",
        );
    }
    let done = async {
        match edit_bot_profile(
            &pool,
            &bot,
            &body,
            &[bot.owner_id.as_str(), bot.id.as_str()],
        )
        .await?
        {
            Ok(updated) => {
                super::shared::announce_bot_profile(&updated);
                Ok(Ok(
                    Json(json!({ "bot": bot_payload(&updated) })).into_response()
                ))
            }
            Err(failure) => Ok(Err(error(failure.status, &failure.message))),
        }
    }
    .await;
    match done {
        Ok(Ok(response)) => response,
        Ok(Err(response)) => response,
        Err(db_error) => db_fail(db_error, "bot self profile"),
    }
}

/// POST `/api/bot/media`.
pub(crate) async fn upload_media(
    State(state): State<AppState>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
    body: Bytes,
) -> Response {
    let (pool, bot) = match bot_auth(&state, &headers, "write").await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("bot-media:{}", bot.id), 20, 60 * 60_000, at) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many uploads. Try again later.",
        );
    }
    let kind = query_value(query.as_deref().unwrap_or(""), "kind").unwrap_or_default();
    if kind != "bot-avatar" && kind != "bot-banner" {
        return error(StatusCode::BAD_REQUEST, "Pick bot-avatar or bot-banner.");
    }
    if body.is_empty() {
        return error(StatusCode::BAD_REQUEST, "Send a file.");
    }
    if body.len() > MAX_IMAGE {
        return error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "That image is too large. Keep it under 10 MB.",
        );
    }
    let Some(mime) = image_mime(&body) else {
        return error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "Use a PNG, JPEG, WebP or GIF image.",
        );
    };
    let id = Uuid::new_v4().to_string();
    if let Err(error_text) =
        crate::media::save_bot_media(&pool, &id, &bot.id, &kind, mime, &body, at).await
    {
        tracing::error!(error = %error_text, "bot media storage failed");
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Something went wrong on the server.",
        );
    }
    (
        StatusCode::CREATED,
        Json(json!({
            "media": { "id": id, "url": format!("/api/media/{id}"), "mime": mime }
        })),
    )
        .into_response()
}

/// GET `/api/bot/guilds`.
pub(crate) async fn list_guilds(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let (pool, bot) = match bot_auth(&state, &headers, "read").await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let done = async {
        let guilds = servers_for(&pool, &bot.id).await?;
        Ok::<Value, sqlx::Error>(json!({ "guilds": guilds }))
    }
    .await;
    db_json(done, "bot guilds")
}

async fn may_view_guild(pool: &PgPool, guild_id: &str, bot_id: &str) -> Result<bool, sqlx::Error> {
    let member: Option<i32> =
        sqlx::query_scalar("SELECT 1 FROM guild_members WHERE guild_id = $1 AND user_id = $2")
            .bind(guild_id)
            .bind(bot_id)
            .fetch_optional(pool)
            .await?;
    Ok(member.is_some())
}

/// GET `/api/bot/guilds/:guildId/channels`.
pub(crate) async fn list_channels(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
) -> Response {
    let (pool, bot) = match bot_auth(&state, &headers, "read").await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let done = async {
        if !may_view_guild(&pool, &guild_id, &bot.id).await? {
            return Ok(Err(error(StatusCode::NOT_FOUND, "No such server.")));
        }
        let rows: Vec<(String, String, String, Option<String>)> = sqlx::query_as(
            "SELECT id, name, type, topic FROM channels
              WHERE guild_id = $1 AND type = 'text' ORDER BY position, created_at",
        )
        .bind(&guild_id)
        .fetch_all(&pool)
        .await?;
        let ids: Vec<String> = rows.iter().map(|(id, _, _, _)| id.clone()).collect();
        let visible = viewable_channel_ids(&pool, &ids, &guild_id, &bot.id, None).await?;
        let channels: Vec<Value> = rows
            .into_iter()
            .filter(|(id, _, _, _)| visible.contains(id))
            .map(|(id, name, _, topic)| {
                json!({ "id": id, "name": name, "topic": topic.unwrap_or_default() })
            })
            .collect();
        Ok(Ok(json!({ "channels": channels })))
    }
    .await;
    match done {
        Ok(Ok(value)) => Json(value).into_response(),
        Ok(Err(response)) => response,
        Err(db_error) => db_fail(db_error, "bot channels"),
    }
}

fn parse_array_column(raw: Option<String>) -> Vec<Value> {
    match raw {
        Some(text) => match serde_json::from_str::<Value>(&text) {
            Ok(Value::Array(items)) => items,
            _ => Vec::new(),
        },
        None => Vec::new(),
    }
}

/// GET `/api/bot/channels/:channelId/messages`.
pub(crate) async fn list_messages(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(channel_id): Path<String>,
    RawQuery(query): RawQuery,
) -> Response {
    let (pool, bot) = match bot_auth(&state, &headers, "read").await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let after = query_value(query.as_deref().unwrap_or(""), "after")
        .map(
            |raw| match crate::preferences::js_number(&Value::String(raw)) {
                Some(number) if number != 0.0 => number,
                _ => 0.0,
            },
        )
        .unwrap_or(0.0);
    let done = async {
        let channel = sqlx::query("SELECT id, guild_id, type FROM channels WHERE id = $1")
            .bind(&channel_id)
            .fetch_optional(&pool)
            .await?;
        let Some(channel) = channel else {
            return Ok(Err(error(StatusCode::NOT_FOUND, "No such channel.")));
        };
        let guild_id: String = channel.try_get("guild_id")?;
        let kind: String = channel.try_get("type")?;
        if kind != "text" || !may_view_guild(&pool, &guild_id, &bot.id).await? {
            return Ok(Err(error(StatusCode::NOT_FOUND, "No such channel.")));
        }
        let access = channel_access(&pool, &channel_id, &guild_id, &bot.id).await?;
        if !access
            .as_ref()
            .is_some_and(|access| channel_allows(access, "viewChannel"))
        {
            return Ok(Err(error(
                StatusCode::FORBIDDEN,
                "The bot cannot read that channel.",
            )));
        }
        let rows = sqlx::query(
            "SELECT m.id, m.channel_id, m.author_id, m.content, m.created_at,
                    m.embeds::text AS embeds_text, m.components::text AS components_text,
                    u.display_name
               FROM messages m JOIN users u ON u.id = m.author_id
              WHERE m.channel_id = $1 AND m.created_at > $2
              ORDER BY m.created_at ASC LIMIT 50",
        )
        .bind(&channel_id)
        .bind(after)
        .fetch_all(&pool)
        .await?;
        let mut messages = Vec::new();
        for row in rows {
            messages.push(json!({
                "id": row.try_get::<String, _>("id")?,
                "channelId": row.try_get::<String, _>("channel_id")?,
                "authorId": row.try_get::<String, _>("author_id")?,
                "authorName": row.try_get::<String, _>("display_name")?,
                "content": row.try_get::<String, _>("content")?,
                "embeds": parse_array_column(row.try_get("embeds_text").ok().flatten()),
                "components": parse_array_column(row.try_get("components_text").ok().flatten()),
                "createdAt": row.try_get::<i64, _>("created_at")?,
            }));
        }
        Ok(Ok(json!({ "messages": messages })))
    }
    .await;
    match done {
        Ok(Ok(value)) => Json(value).into_response(),
        Ok(Err(response)) => response,
        Err(db_error) => db_fail(db_error, "bot messages list"),
    }
}

async fn timed_out_for_bot(
    pool: &PgPool,
    guild_id: &str,
    bot: &BotRow,
    at: i64,
) -> Result<bool, sqlx::Error> {
    let row: Option<i32> = sqlx::query_scalar(
        "SELECT 1 FROM guild_timeouts
          WHERE guild_id = $1 AND user_id IN ($2, $3) AND until > $4 LIMIT 1",
    )
    .bind(guild_id)
    .bind(&bot.id)
    .bind(&bot.owner_id)
    .bind(at)
    .fetch_optional(pool)
    .await?;
    Ok(row.is_some())
}

fn fresh_message_row(
    id: &str,
    channel_id: &str,
    author_id: &str,
    content: &str,
    created_at: i64,
    embeds: &str,
    components: &str,
) -> MessageRow {
    MessageRow {
        id: id.to_string(),
        channel_id: channel_id.to_string(),
        author_id: author_id.to_string(),
        content: content.to_string(),
        created_at,
        edited_at: None,
        media_id: None,
        media_ids: None,
        parent_id: None,
        forum_title: None,
        forum_tags: None,
        forum_locked: false,
        forum_pinned_at: None,
        sticker_id: None,
        embeds_text: Some(embeds.to_string()),
        components_text: Some(components.to_string()),
        webhook_name: None,
        webhook_avatar_url: None,
        forwarded_text: None,
    }
}

/// POST `/api/bot/channels/:channelId/messages`.
pub(crate) async fn send_message(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(channel_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, bot) = match bot_auth(&state, &headers, "write").await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let content = bot_text(body.get("content"), MAX_CONTENT);
    let embeds = match sanitize_embeds(body.get("embeds")) {
        Ok(embeds) => embeds,
        Err(message) => return error(StatusCode::BAD_REQUEST, &message),
    };
    let components = match sanitize_components(body.get("components")) {
        Ok(components) => components,
        Err(message) => return error(StatusCode::BAD_REQUEST, &message),
    };
    if content.is_empty() && embeds.is_empty() && components.is_empty() {
        return error(
            StatusCode::BAD_REQUEST,
            "Write a message, add an embed or add components.",
        );
    }
    let at = now_ms();
    if !take_rate_limit(&format!("bot-send:{}", bot.id), 30, 10_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down.");
    }
    let done = async {
        let channel = sqlx::query("SELECT id, guild_id, type FROM channels WHERE id = $1")
            .bind(&channel_id)
            .fetch_optional(&pool)
            .await?;
        let Some(channel) = channel else {
            return Ok(Err(error(StatusCode::NOT_FOUND, "No such channel.")));
        };
        let guild_id: String = channel.try_get("guild_id")?;
        let kind: String = channel.try_get("type")?;
        if kind != "text" || !may_view_guild(&pool, &guild_id, &bot.id).await? {
            return Ok(Err(error(StatusCode::NOT_FOUND, "No such channel.")));
        }
        let access = channel_access(&pool, &channel_id, &guild_id, &bot.id).await?;
        let Some(access) = access.filter(|access| channel_allows(access, "sendMessages")) else {
            return Ok(Err(error(
                StatusCode::FORBIDDEN,
                "The bot cannot write in that channel.",
            )));
        };
        let mentions_all = {
            let lower = content.to_ascii_lowercase();
            lower.contains("@everyone") || lower.contains("@here")
        };
        if mentions_all && access.bits & MENTION_EVERYONE_BIT == 0 {
            return Ok(Err(error(
                StatusCode::FORBIDDEN,
                "This bot cannot ping everyone in this server.",
            )));
        }
        if timed_out_for_bot(&pool, &guild_id, &bot, at as i64).await? {
            return Ok(Err(error(
                StatusCode::FORBIDDEN,
                "This bot is timed out in that server.",
            )));
        }
        let id = Uuid::new_v4().to_string();
        let embeds_text = Value::Array(embeds.clone()).to_string();
        let components_text = Value::Array(components.clone()).to_string();
        sqlx::query(
            "INSERT INTO messages (id, channel_id, author_id, content, created_at, embeds, components)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)",
        )
        .bind(&id)
        .bind(&channel_id)
        .bind(&bot.id)
        .bind(&content)
        .bind(at as i64)
        .bind(&embeds_text)
        .bind(&components_text)
        .execute(&pool)
        .await?;
        let row = fresh_message_row(
            &id,
            &channel_id,
            &bot.id,
            &content,
            at as i64,
            &embeds_text,
            &components_text,
        );
        let message = match shape_single(&pool, &row, None).await {
            Ok(message) => message,
            Err(db_error) => return Err(db_error),
        };
        let author = match sqlx::query("SELECT * FROM users WHERE id = $1")
            .bind(&bot.id)
            .fetch_optional(&pool)
            .await
        {
            Ok(Some(user)) => public_user(&user)
                .ok()
                .and_then(|user| serde_json::to_value(user).ok())
                .unwrap_or(Value::Null),
            Ok(None) => Value::Null,
            Err(db_error) => {
                tracing::warn!(%db_error, "bot message author lookup for broadcast failed");
                Value::Null
            }
        };
        crate::realtime_bridge::broadcast_channel(
            &state,
            &channel_id,
            &guild_id,
            json!({
                "type": "message:create",
                "message": &message,
                "author": author,
            }),
            None,
        )
        .await;
        Ok(Ok(json!({ "message": message })))
    }
    .await;
    match done {
        Ok(Ok(value)) => (StatusCode::CREATED, Json(value)).into_response(),
        Ok(Err(response)) => response,
        Err(db_error) => db_fail(db_error, "bot message send"),
    }
}

/// POST `/api/bot/interactions/:id/autocomplete`.
pub(crate) async fn autocomplete(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(interaction_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, bot) = match bot_auth(&state, &headers, "write").await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    let done = async {
        let row = sqlx::query(
            "SELECT id, responded_at, created_at FROM bot_interactions
              WHERE id = $1 AND bot_id = $2 AND kind = 'autocomplete'",
        )
        .bind(&interaction_id)
        .bind(&bot.id)
        .fetch_optional(&pool)
        .await?;
        let Some(row) = row else {
            return Ok(Err(error(StatusCode::NOT_FOUND, "No such interaction.")));
        };
        let responded_at: Option<i64> = row.try_get("responded_at")?;
        if responded_at.is_some() {
            return Ok(Err(error(
                StatusCode::CONFLICT,
                "This interaction already got a response.",
            )));
        }
        let created_at: i64 = row.try_get("created_at")?;
        if at as i64 - created_at > INTERACTION_TTL_MS {
            return Ok(Err(error(
                StatusCode::GONE,
                "This interaction has expired.",
            )));
        }
        let choices = match sanitize_autocomplete_choices(body.get("choices")) {
            Ok(choices) => choices,
            Err(message) => return Ok(Err(error(StatusCode::BAD_REQUEST, &message))),
        };
        let updated = sqlx::query(
            "UPDATE bot_interactions
                SET autocomplete = $1::jsonb, responded_at = $2
              WHERE id = $3 AND responded_at IS NULL",
        )
        .bind(Value::Array(choices.clone()).to_string())
        .bind(at as i64)
        .bind(&interaction_id)
        .execute(&pool)
        .await?;
        if updated.rows_affected() == 0 {
            return Ok(Err(error(
                StatusCode::CONFLICT,
                "This interaction already got a response.",
            )));
        }
        Ok(Ok(json!({ "choices": choices })))
    }
    .await;
    match done {
        Ok(Ok(value)) => Json(value).into_response(),
        Ok(Err(response)) => response,
        Err(db_error) => db_fail(db_error, "bot autocomplete"),
    }
}

/// POST `/api/bot/interactions/:id/respond`.
pub(crate) async fn respond(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(interaction_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, bot) = match bot_auth(&state, &headers, "write").await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let content = truncate_utf16(js_trim(&js_string_value(body.get("content"))), MAX_CONTENT);
    let embeds = match sanitize_embeds(body.get("embeds")) {
        Ok(embeds) => embeds,
        Err(message) => return error(StatusCode::BAD_REQUEST, &message),
    };
    let components = match sanitize_components(body.get("components")) {
        Ok(components) => components,
        Err(message) => return error(StatusCode::BAD_REQUEST, &message),
    };
    let modal_value = body.get("modal").filter(|value| !value.is_null());
    let update_message = body.get("updateMessage") == Some(&Value::Bool(true));
    let clean_modal = if let Some(modal) = modal_value {
        if !content.is_empty() || !embeds.is_empty() || !components.is_empty() || update_message {
            return error(
                StatusCode::BAD_REQUEST,
                "Send a modal or a message response, not both.",
            );
        }
        match sanitize_modal(modal) {
            Ok(clean) => Some(clean),
            Err(message) => return error(StatusCode::BAD_REQUEST, &message),
        }
    } else {
        if content.is_empty() && embeds.is_empty() && components.is_empty() {
            return error(
                StatusCode::BAD_REQUEST,
                "Write a message, add an embed or add components.",
            );
        }
        None
    };
    let at = now_ms();
    if !take_rate_limit(&format!("bot-respond:{}", bot.id), 30, 10_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down.");
    }
    let done = async {
        let row = sqlx::query(
            "SELECT id, kind, channel_id, message_id, user_id, created_at, responded_at, guild_id
               FROM bot_interactions WHERE id = $1 AND bot_id = $2",
        )
        .bind(&interaction_id)
        .bind(&bot.id)
        .fetch_optional(&pool)
        .await?;
        let Some(row) = row else {
            return Ok(Err(error(StatusCode::NOT_FOUND, "No such interaction.")));
        };
        let responded_at: Option<i64> = row.try_get("responded_at")?;
        if responded_at.is_some() {
            return Ok(Err(error(
                StatusCode::CONFLICT,
                "This interaction already got a response.",
            )));
        }
        let created_at: i64 = row.try_get("created_at")?;
        let time = at as i64;
        if time - created_at > INTERACTION_TTL_MS {
            return Ok(Err(error(StatusCode::GONE, "This interaction has expired.")));
        }
        let kind: String = row.try_get("kind").unwrap_or_else(|_| "command".to_string());
        if let Some(modal) = &clean_modal {
            if kind != "command" && kind != "component" {
                return Ok(Err(error(
                    StatusCode::BAD_REQUEST,
                    "A modal can only answer a command or component interaction.",
                )));
            }
            let claimed = sqlx::query(
                "UPDATE bot_interactions
                    SET response = 'modal', responded_at = $1, modal = $2::jsonb
                  WHERE id = $3 AND responded_at IS NULL",
            )
            .bind(time)
            .bind(modal.to_string())
            .bind(&interaction_id)
            .execute(&pool)
            .await?;
            if claimed.rows_affected() == 0 {
                return Ok(Err(error(
                    StatusCode::CONFLICT,
                    "This interaction already got a response.",
                )));
            }
            let target_user: String = row.try_get("user_id")?;
            let row_channel: Option<String> = row.try_get("channel_id")?;
            let row_guild: Option<String> = row.try_get("guild_id")?;
            let row_message: Option<String> = row.try_get("message_id")?;
            crate::realtime_bridge::send_to_user(
                &state,
                &target_user,
                &json!({
                    "type": "modal:open",
                    "interactionId": interaction_id,
                    "customId": modal["customId"],
                    "title": modal["title"],
                    "components": modal["components"],
                    "channelId": row_channel,
                    "guildId": row_guild,
                    "messageId": row_message,
                }),
            );
            return Ok(Ok((
                StatusCode::OK,
                json!({ "modal": { "customId": modal["customId"], "title": modal["title"] } }),
            )));
        }
        let channel_id: Option<String> = row.try_get("channel_id")?;
        let message_id: Option<String> = row.try_get("message_id")?;
        let Some(channel_id) = channel_id else {
            return Ok(Err(error(StatusCode::NOT_FOUND, "No such channel.")));
        };
        let channel = sqlx::query("SELECT id, guild_id, type FROM channels WHERE id = $1")
            .bind(&channel_id)
            .fetch_optional(&pool)
            .await?;
        let Some(channel) = channel else {
            return Ok(Err(error(StatusCode::NOT_FOUND, "No such channel.")));
        };
        let guild_id: String = channel.try_get("guild_id")?;
        let channel_type: String = channel.try_get("type")?;
        if channel_type != "text" || !may_view_guild(&pool, &guild_id, &bot.id).await? {
            return Ok(Err(error(StatusCode::NOT_FOUND, "No such channel.")));
        }
        let access = channel_access(&pool, &channel_id, &guild_id, &bot.id).await?;
        let Some(access) = access.filter(|access| channel_allows(access, "sendMessages")) else {
            return Ok(Err(error(
                StatusCode::FORBIDDEN,
                "The bot cannot write in that channel.",
            )));
        };
        let mentions_all = {
            let lower = content.to_ascii_lowercase();
            lower.contains("@everyone") || lower.contains("@here")
        };
        if mentions_all && access.bits & MENTION_EVERYONE_BIT == 0 {
            return Ok(Err(error(
                StatusCode::FORBIDDEN,
                "This bot cannot ping everyone in this server.",
            )));
        }
        if timed_out_for_bot(&pool, &guild_id, &bot, time).await? {
            return Ok(Err(error(
                StatusCode::FORBIDDEN,
                "This bot is timed out in that server.",
            )));
        }
        let embeds_text = Value::Array(embeds.clone()).to_string();
        let components_text = Value::Array(components.clone()).to_string();
        if update_message {
            let Some(message_id) = message_id else {
                return Ok(Err(error(
                    StatusCode::BAD_REQUEST,
                    "This interaction has no message to update.",
                )));
            };
            let mut tx = pool.begin().await?;
            let claimed = sqlx::query(
                "UPDATE bot_interactions
                    SET response = $1, responded_at = $2
                  WHERE id = $3 AND responded_at IS NULL
                  RETURNING id",
            )
            .bind(&content)
            .bind(time)
            .bind(&interaction_id)
            .fetch_optional(&mut *tx)
            .await?;
            if claimed.is_none() {
                tx.rollback().await?;
                return Ok(Err(error(
                    StatusCode::CONFLICT,
                    "This interaction already got a response.",
                )));
            }
            let updated = sqlx::query(
                "UPDATE messages
                    SET content = $1, embeds = $2::jsonb, components = $3::jsonb, edited_at = $4
                  WHERE id = $5 AND author_id = $6
                  RETURNING id",
            )
            .bind(&content)
            .bind(&embeds_text)
            .bind(&components_text)
            .bind(time)
            .bind(&message_id)
            .bind(&bot.id)
            .fetch_optional(&mut *tx)
            .await?;
            if updated.is_none() {
                tx.rollback().await?;
                return Ok(Err(error(StatusCode::NOT_FOUND, "No such message.")));
            }
            tx.commit().await?;
            let row = match load_message(&pool, &message_id).await {
                Ok(Some(row)) => row,
                Ok(None) => return Ok(Err(error(StatusCode::NOT_FOUND, "No such message."))),
                Err(db_error) => return Err(db_error),
            };
            let message = shape_single(&pool, &row, None).await?;
            crate::realtime_bridge::broadcast_channel(
                &state,
                &channel_id,
                &guild_id,
                json!({ "type": "message:update", "message": message.clone() }),
                None,
            )
            .await;
            return Ok(Ok((StatusCode::OK, json!({ "message": message }))));
        }
        let id = Uuid::new_v4().to_string();
        let mut tx = pool.begin().await?;
        let claimed = sqlx::query(
            "UPDATE bot_interactions
                SET response = $1, responded_at = $2
              WHERE id = $3 AND responded_at IS NULL
              RETURNING id",
        )
        .bind(&content)
        .bind(time)
        .bind(&interaction_id)
        .fetch_optional(&mut *tx)
        .await?;
        if claimed.is_none() {
            tx.rollback().await?;
            return Ok(Err(error(
                StatusCode::CONFLICT,
                "This interaction already got a response.",
            )));
        }
        sqlx::query(
            "INSERT INTO messages (id, channel_id, author_id, content, created_at, embeds, components)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)",
        )
        .bind(&id)
        .bind(&channel_id)
        .bind(&bot.id)
        .bind(&content)
        .bind(time)
        .bind(&embeds_text)
        .bind(&components_text)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        let row = fresh_message_row(
            &id,
            &channel_id,
            &bot.id,
            &content,
            time,
            &embeds_text,
            &components_text,
        );
        let message = shape_single(&pool, &row, None).await?;
        let author = match sqlx::query("SELECT * FROM users WHERE id = $1")
            .bind(&bot.id)
            .fetch_optional(&pool)
            .await?
        {
            Some(user_row) => public_user(&user_row)
                .ok()
                .and_then(|user| serde_json::to_value(user).ok())
                .unwrap_or(Value::Null),
            None => Value::Null,
        };
        crate::realtime_bridge::broadcast_channel(
            &state,
            &channel_id,
            &guild_id,
            json!({ "type": "message:create", "message": message.clone(), "author": author }),
            None,
        )
        .await;
        Ok(Ok((StatusCode::CREATED, json!({ "message": message }))))
    }
    .await;
    match done {
        Ok(Ok((status, value))) => (status, Json(value)).into_response(),
        Ok(Err(response)) => response,
        Err(db_error) => db_fail(db_error, "bot interaction respond"),
    }
}
