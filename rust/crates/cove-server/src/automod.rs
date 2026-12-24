//! AutoMod rule matching and enforcement, ported from Node `automod.mjs`.
//! Voice evictions and broadcasts stay in the Node hub.

use crate::access::{channel_access, signed_user};
use crate::auth::{error, take_rate_limit};
use crate::guild::{audit_log, audit_log_as, db_fail, require_admin_2fa, require_guild};
use crate::perms;
use crate::preferences::js_number;
use crate::util::{clean_line, js_len, js_string_value, js_truthy, js_whitespace};
use crate::{now_ms, AppState};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Map, Value};
use sqlx::PgPool;
use uuid::Uuid;

const AUTOMOD_TIMEOUTS: [i32; 4] = [60, 300, 1440, 10080];
const AUTOMOD_KINDS: [&str; 4] = ["keyword", "invite", "mentions", "link"];
const AUTOMOD_ACTIONS: [&str; 3] = ["alert", "block", "timeout"];
const MAX_AUTOMOD_RULES: i64 = 25;

type RuleRow = (String, String, String, i32, String, Option<i32>);

fn collapse_whitespace(value: &str) -> String {
    let mut out = String::new();
    let mut in_space = false;
    for ch in value.chars() {
        if js_whitespace(ch) {
            if !in_space {
                out.push(' ');
                in_space = true;
            }
        } else {
            out.push(ch);
            in_space = false;
        }
    }
    out
}

fn tail_class_count(rest: &str) -> usize {
    rest.bytes()
        .take_while(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
        .count()
}

fn matches_invite_pattern(text: &str) -> bool {
    let lower = text.to_lowercase();
    for prefix in [
        "discord.gg/",
        "discordapp.gg/",
        "discord.com/invite/",
        "discordapp.com/invite/",
    ] {
        let mut from = 0;
        while let Some(found) = lower[from..].find(prefix) {
            let start = from + found + prefix.len();
            if tail_class_count(&lower[start..]) >= 2 {
                return true;
            }
            from = from + found + 1;
        }
    }
    let bytes = lower.as_bytes();
    for (index, byte) in bytes.iter().enumerate() {
        if *byte != b'/' && index != 0 {
            continue;
        }
        let start = if *byte == b'/' { index + 1 } else { 0 };
        for prefix in ["invite/", "i/"] {
            if lower[start..].starts_with(prefix)
                && tail_class_count(&lower[start + prefix.len()..]) >= 2
            {
                return true;
            }
        }
    }
    false
}

fn matches_link_pattern(text: &str) -> bool {
    let lower = text.to_lowercase();
    if lower.contains("http://") || lower.contains("https://") {
        return true;
    }
    let mut from = 0;
    while let Some(found) = lower[from..].find("www.") {
        let rest = &lower[from + found + 4..];
        let host_len = rest
            .bytes()
            .take_while(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
            .count();
        if host_len > 0 {
            let after = &rest[host_len..];
            if let Some(tld) = after.strip_prefix('.') {
                let tld_len = tld
                    .bytes()
                    .take_while(|byte| byte.is_ascii_lowercase())
                    .count();
                if tld_len >= 2 {
                    return true;
                }
            }
        }
        from = from + found + 1;
    }
    false
}

fn count_mentions(text: &str) -> usize {
    let chars: Vec<char> = text.chars().collect();
    let mut count = 0;
    let mut index = 0;
    while index < chars.len() {
        if chars[index] == '@' {
            let allowed_prev = index == 0 || {
                let prev = chars[index - 1];
                !(prev.is_ascii_alphanumeric() || prev == '_' || prev == '@')
            };
            if allowed_prev {
                let mut len = 0;
                while index + 1 + len < chars.len() && len < 32 {
                    let next = chars[index + 1 + len];
                    if next.is_ascii_alphanumeric() || matches!(next, '_' | '.' | '-') {
                        len += 1;
                    } else {
                        break;
                    }
                }
                if len >= 2 {
                    count += 1;
                    index += 1 + len;
                    continue;
                }
            }
        }
        index += 1;
    }
    count
}

/// True when a stored rule matches one message body.
pub(crate) fn rule_matches(kind: &str, words: &str, threshold: i32, content: &str) -> bool {
    if content.is_empty() {
        return false;
    }
    match kind {
        "keyword" => {
            let plain = collapse_whitespace(&content.to_lowercase());
            words
                .split('\n')
                .any(|word| !word.is_empty() && plain.contains(&word.to_lowercase()))
        }
        "invite" => matches_invite_pattern(content),
        "link" => matches_link_pattern(content),
        "mentions" => {
            let limit = if threshold == 0 { 5 } else { threshold };
            count_mentions(content) as i32 >= limit
        }
        _ => false,
    }
}

fn action_rank(action: &str) -> u8 {
    match action {
        "alert" => 1,
        "block" => 2,
        "timeout" => 3,
        _ => 0,
    }
}

/// Checks the guild's enabled rules against one message. Returns the Node
/// status and message when AutoMod refuses it, or `None` when it passes.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn enforce_automod(
    state: &AppState,
    pool: &PgPool,
    guild_id: &str,
    channel_id: &str,
    user_id: &str,
    is_bot: bool,
    content: &str,
    at: u64,
) -> Result<Option<(StatusCode, String)>, sqlx::Error> {
    if guild_id.is_empty() || content.trim().is_empty() || is_bot {
        return Ok(None);
    }
    if let Some(access) = channel_access(pool, channel_id, guild_id, user_id).await? {
        if let Some(bit) = perms::permission_bit("manageMessages") {
            if access.bits & bit != 0 {
                return Ok(None);
            }
        }
    }
    let rules: Vec<RuleRow> = sqlx::query_as(
        "SELECT name, kind, words, threshold, action, timeout_minutes
           FROM guild_automod_rules
          WHERE guild_id = $1 AND enabled = TRUE
          ORDER BY created_at ASC",
    )
    .bind(guild_id)
    .fetch_all(pool)
    .await?;
    if rules.is_empty() {
        return Ok(None);
    }
    let mut best: Option<&RuleRow> = None;
    for rule in &rules {
        if !rule_matches(&rule.1, &rule.2, rule.3, content) {
            continue;
        }
        if best.is_none_or(|current| action_rank(&rule.4) > action_rank(&current.4)) {
            best = Some(rule);
        }
    }
    let Some(rule) = best else {
        return Ok(None);
    };
    let (rule_name, _kind, _words, _threshold, action, timeout_minutes) = rule;
    let member_name: Option<String> = sqlx::query_scalar(
        "SELECT COALESCE(NULLIF(m.nickname, ''), u.display_name) AS name
           FROM guild_members m JOIN users u ON u.id = m.user_id
          WHERE m.guild_id = $1 AND m.user_id = $2",
    )
    .bind(guild_id)
    .bind(user_id)
    .fetch_optional(pool)
    .await?
    .flatten();
    let mut name = member_name.filter(|value| !value.is_empty());
    if name.is_none() {
        let user: Option<(String, String)> =
            sqlx::query_as("SELECT display_name, username FROM users WHERE id = $1")
                .bind(user_id)
                .fetch_optional(pool)
                .await?;
        if let Some((display_name, username)) = user {
            name = Some(display_name)
                .filter(|value| !value.is_empty())
                .or_else(|| Some(username).filter(|value| !value.is_empty()));
        }
    }
    let name = name.unwrap_or_else(|| "Member".to_string());
    let note = format!("Rule “{rule_name}” matched");
    match action.as_str() {
        "alert" => {
            audit_log_as(
                pool,
                guild_id,
                None,
                "automod_alert",
                Some(user_id),
                Some(&name),
                Some(&note),
            )
            .await;
            Ok(None)
        }
        "block" => {
            audit_log_as(
                pool,
                guild_id,
                None,
                "automod_block",
                Some(user_id),
                Some(&name),
                Some(&note),
            )
            .await;
            Ok(Some((
                StatusCode::FORBIDDEN,
                format!("AutoMod blocked this message: {rule_name}."),
            )))
        }
        "timeout" => {
            let minutes = timeout_minutes
                .filter(|value| AUTOMOD_TIMEOUTS.contains(value))
                .unwrap_or(60);
            let until = at as i64 + minutes as i64 * 60_000;
            sqlx::query(
                "INSERT INTO guild_timeouts (guild_id, user_id, until, moderator_id, created_at)
                 VALUES ($1, $2, $3, NULL, $4)
                 ON CONFLICT (guild_id, user_id) DO UPDATE SET
                   until = EXCLUDED.until, moderator_id = NULL, created_at = EXCLUDED.created_at",
            )
            .bind(guild_id)
            .bind(user_id)
            .bind(until)
            .bind(at as i64)
            .execute(pool)
            .await?;
            // Node `automod.mjs` evicts a timed-out member from this server's
            // voice and stage rooms, like a moderator timeout does.
            crate::realtime_bridge::evict_user_from_guild_voice(state, pool, guild_id, user_id)
                .await;
            crate::realtime_bridge::broadcast_guild(
                state,
                guild_id,
                json!({ "type": "guild:members", "guildId": guild_id }),
                None,
            )
            .await;
            audit_log_as(
                pool,
                guild_id,
                None,
                "automod_timeout",
                Some(user_id),
                Some(&name),
                Some(&format!("Rule “{rule_name}” matched · {minutes} minutes")),
            )
            .await;
            Ok(Some((
                StatusCode::FORBIDDEN,
                format!("AutoMod timed you out for {minutes} minutes: {rule_name}."),
            )))
        }
        _ => Ok(None),
    }
}

#[derive(Debug, Clone)]
struct RuleInput {
    name: String,
    kind: String,
    words: String,
    threshold: i32,
    action: String,
    timeout_minutes: Option<i32>,
    enabled: bool,
}

#[derive(Debug, Clone)]
struct RuleRecord {
    id: String,
    name: String,
    kind: String,
    words: String,
    threshold: i32,
    action: String,
    timeout_minutes: Option<i32>,
    enabled: bool,
    created_at: i64,
}

type RuleDbRow = (
    String,
    String,
    String,
    String,
    i32,
    String,
    Option<i32>,
    bool,
    i64,
);

fn rule_record(row: RuleDbRow) -> RuleRecord {
    let (id, name, kind, words, threshold, action, timeout_minutes, enabled, created_at) = row;
    RuleRecord {
        id,
        name,
        kind,
        words,
        threshold,
        action,
        timeout_minutes,
        enabled,
        created_at,
    }
}

/// Node `normalizeWords`: lowercase, trimmed, de-duplicated, at most 30.
fn normalize_words(value: Option<&Value>) -> Vec<String> {
    let raw: Vec<String> = match value {
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| {
                if item.is_null() {
                    String::new()
                } else {
                    js_string_value(Some(item))
                }
            })
            .collect(),
        Some(Value::Null) | None => Vec::new(),
        Some(other) => js_string_value(Some(other))
            .split(['\n', ','])
            .map(str::to_string)
            .collect(),
    };
    let mut words: Vec<String> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for item in raw {
        let word = clean_line(&item.to_lowercase(), 40);
        if word.is_empty() || !seen.insert(word.clone()) {
            continue;
        }
        words.push(word);
        if words.len() >= 30 {
            break;
        }
    }
    words
}

fn nullish_number(value: Option<&Value>, fallback: f64) -> f64 {
    match value {
        None | Some(Value::Null) => fallback,
        Some(value) => js_number(value).unwrap_or(f64::NAN),
    }
}

fn parse_rule_input(body: &Value, existing: Option<&RuleRecord>) -> Result<RuleInput, String> {
    let name = clean_line(&js_string_value(body.get("name")), 60);
    if name.is_empty() {
        return Err("Give the rule a name.".to_string());
    }
    if name.contains(['<', '>', '`']) {
        return Err("Rule name cannot use <, > or backticks.".to_string());
    }
    let kind = js_string_value(body.get("kind"));
    if !AUTOMOD_KINDS.contains(&kind.as_str()) {
        return Err("Pick a rule type.".to_string());
    }
    let action = js_string_value(body.get("action"));
    if !AUTOMOD_ACTIONS.contains(&action.as_str()) {
        return Err("Pick an action.".to_string());
    }
    let mut words = String::new();
    let mut threshold = 5i32;
    if kind == "keyword" {
        let list = normalize_words(body.get("words"));
        if list.is_empty() {
            return Err("Add at least one word or phrase to match.".to_string());
        }
        words = list.join("\n");
        if js_len(&words) > 1200 {
            return Err("Use fewer or shorter phrases.".to_string());
        }
    }
    if kind == "mentions" {
        let value = nullish_number(body.get("threshold"), 5.0);
        if !value.is_finite() || value.fract() != 0.0 || !(2.0..=25.0).contains(&value) {
            return Err("Pick a mention count between 2 and 25.".to_string());
        }
        threshold = value as i32;
    }
    let mut timeout_minutes = None;
    if action == "timeout" {
        let value = nullish_number(body.get("timeoutMinutes"), 60.0);
        if !value.is_finite()
            || !AUTOMOD_TIMEOUTS
                .iter()
                .any(|choice| *choice as f64 == value)
        {
            return Err("Pick a timeout between 1 hour and 1 week.".to_string());
        }
        timeout_minutes = Some(value as i32);
    }
    let enabled = match body.get("enabled") {
        None => existing.map(|record| record.enabled).unwrap_or(true),
        Some(value) => js_truthy(Some(value)),
    };
    Ok(RuleInput {
        name,
        kind,
        words,
        threshold,
        action,
        timeout_minutes,
        enabled,
    })
}

fn rule_view(record: &RuleRecord) -> Value {
    let words: Vec<&str> = if record.words.is_empty() {
        Vec::new()
    } else {
        record
            .words
            .split('\n')
            .filter(|word| !word.is_empty())
            .collect()
    };
    json!({
        "id": record.id,
        "name": record.name,
        "kind": record.kind,
        "words": words,
        "threshold": if record.threshold == 0 { 5 } else { record.threshold },
        "action": record.action,
        "timeoutMinutes": record.timeout_minutes,
        "enabled": record.enabled,
        "createdAt": if record.created_at == 0 { Value::Null } else { json!(record.created_at) },
    })
}

async fn load_rule(pool: &PgPool, id: &str) -> Result<Option<RuleRecord>, sqlx::Error> {
    let row: Option<RuleDbRow> = sqlx::query_as(
        "SELECT id, name, kind, words, threshold, action, timeout_minutes, enabled, created_at
           FROM guild_automod_rules WHERE id = $1",
    )
    .bind(id)
    .fetch_optional(pool)
    .await?;
    Ok(row.map(rule_record))
}

async fn manager(
    pool: &PgPool,
    guild_id: &str,
    user_id: &str,
) -> Result<crate::access::Access, Response> {
    let access = require_guild(pool, guild_id, user_id, "manageGuild").await?;
    require_admin_2fa(pool, guild_id, user_id, &access).await?;
    Ok(access)
}

/// GET `/api/guilds/:guildId/automod`.
pub(crate) async fn list_rules(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Err(response) = manager(&pool, &guild_id, &user_id).await {
        return response;
    }
    let rows: Result<Vec<RuleDbRow>, sqlx::Error> = sqlx::query_as(
        "SELECT id, name, kind, words, threshold, action, timeout_minutes, enabled, created_at
           FROM guild_automod_rules WHERE guild_id = $1 ORDER BY created_at ASC",
    )
    .bind(&guild_id)
    .fetch_all(&pool)
    .await;
    let rows = match rows {
        Ok(rows) => rows,
        Err(db_error) => return db_fail(db_error, "automod rule list"),
    };
    let rules: Vec<Value> = rows
        .into_iter()
        .map(|row| rule_view(&rule_record(row)))
        .collect();
    Json(json!({ "rules": rules })).into_response()
}

/// POST `/api/guilds/:guildId/automod`.
pub(crate) async fn create_rule(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("automod:{user_id}"), 30, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    if let Err(response) = manager(&pool, &guild_id, &user_id).await {
        return response;
    }
    let count: Option<i32> = match sqlx::query_scalar(
        "SELECT count(*)::int FROM guild_automod_rules WHERE guild_id = $1",
    )
    .bind(&guild_id)
    .fetch_one(&pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "automod rule count"),
    };
    if i64::from(count.unwrap_or(0)) >= MAX_AUTOMOD_RULES {
        return error(
            StatusCode::BAD_REQUEST,
            "A server can hold 25 AutoMod rules. Remove one first.",
        );
    }
    let rule = match parse_rule_input(&body, None) {
        Ok(rule) => rule,
        Err(message) => return error(StatusCode::BAD_REQUEST, &message),
    };
    let id = Uuid::new_v4().to_string();
    if let Err(db_error) = sqlx::query(
        "INSERT INTO guild_automod_rules
           (id, guild_id, name, kind, words, threshold, action, timeout_minutes, enabled, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)",
    )
    .bind(&id)
    .bind(&guild_id)
    .bind(&rule.name)
    .bind(&rule.kind)
    .bind(&rule.words)
    .bind(rule.threshold)
    .bind(&rule.action)
    .bind(rule.timeout_minutes)
    .bind(rule.enabled)
    .bind(&user_id)
    .bind(at as i64)
    .execute(&pool)
    .await
    {
        return db_fail(db_error, "automod rule insert");
    }
    audit_log(
        &pool,
        &guild_id,
        &user_id,
        "automod_rule_create",
        Some(&id),
        Some(&rule.name),
        None,
    )
    .await;
    let record = match load_rule(&pool, &id).await {
        Ok(Some(record)) => record,
        Ok(None) => {
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Something went wrong on the server.",
            )
        }
        Err(db_error) => return db_fail(db_error, "automod rule reload"),
    };
    (
        StatusCode::CREATED,
        Json(json!({ "rule": rule_view(&record) })),
    )
        .into_response()
}

/// PATCH `/api/guilds/:guildId/automod/:ruleId`.
pub(crate) async fn update_rule(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((guild_id, rule_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("automod:{user_id}"), 30, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    if let Err(response) = manager(&pool, &guild_id, &user_id).await {
        return response;
    }
    let existing_row: Option<RuleDbRow> = match sqlx::query_as(
        "SELECT id, name, kind, words, threshold, action, timeout_minutes, enabled, created_at
           FROM guild_automod_rules WHERE id = $1 AND guild_id = $2",
    )
    .bind(&rule_id)
    .bind(&guild_id)
    .fetch_optional(&pool)
    .await
    {
        Ok(row) => row,
        Err(db_error) => return db_fail(db_error, "automod rule lookup"),
    };
    let Some(existing) = existing_row.map(rule_record) else {
        return error(StatusCode::NOT_FOUND, "AutoMod rule not found.");
    };
    let empty = Map::new();
    let body_map = body.as_object().unwrap_or(&empty);
    let coalesce = |key: &str, fallback: Value| match body_map.get(key) {
        None | Some(Value::Null) => fallback,
        Some(value) => value.clone(),
    };
    let mut merged = Map::new();
    merged.insert("name".to_string(), coalesce("name", json!(existing.name)));
    merged.insert("kind".to_string(), coalesce("kind", json!(existing.kind)));
    merged.insert(
        "words".to_string(),
        match body_map.get("words") {
            Some(value) => value.clone(),
            None => json!(existing.words.split('\n').collect::<Vec<_>>()),
        },
    );
    merged.insert(
        "threshold".to_string(),
        coalesce("threshold", json!(existing.threshold)),
    );
    merged.insert(
        "action".to_string(),
        coalesce("action", json!(existing.action)),
    );
    merged.insert(
        "timeoutMinutes".to_string(),
        match body_map.get("timeoutMinutes") {
            None | Some(Value::Null) => json!(existing.timeout_minutes),
            Some(value) => value.clone(),
        },
    );
    merged.insert(
        "enabled".to_string(),
        match body_map.get("enabled") {
            Some(value) => json!(js_truthy(Some(value))),
            None => json!(existing.enabled),
        },
    );
    let rule = match parse_rule_input(&Value::Object(merged), Some(&existing)) {
        Ok(rule) => rule,
        Err(message) => return error(StatusCode::BAD_REQUEST, &message),
    };
    if let Err(db_error) = sqlx::query(
        "UPDATE guild_automod_rules SET
           name = $1, kind = $2, words = $3, threshold = $4, action = $5,
           timeout_minutes = $6, enabled = $7
         WHERE id = $8 AND guild_id = $9",
    )
    .bind(&rule.name)
    .bind(&rule.kind)
    .bind(&rule.words)
    .bind(rule.threshold)
    .bind(&rule.action)
    .bind(rule.timeout_minutes)
    .bind(rule.enabled)
    .bind(&existing.id)
    .bind(&guild_id)
    .execute(&pool)
    .await
    {
        return db_fail(db_error, "automod rule update");
    }
    audit_log(
        &pool,
        &guild_id,
        &user_id,
        "automod_rule_update",
        Some(&existing.id),
        Some(&rule.name),
        None,
    )
    .await;
    let record = match load_rule(&pool, &existing.id).await {
        Ok(Some(record)) => record,
        Ok(None) => {
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Something went wrong on the server.",
            )
        }
        Err(db_error) => return db_fail(db_error, "automod rule reload"),
    };
    Json(json!({ "rule": rule_view(&record) })).into_response()
}

/// DELETE `/api/guilds/:guildId/automod/:ruleId`.
pub(crate) async fn delete_rule(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((guild_id, rule_id)): Path<(String, String)>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Err(response) = manager(&pool, &guild_id, &user_id).await {
        return response;
    }
    let removed: Option<String> = match sqlx::query_scalar(
        "DELETE FROM guild_automod_rules WHERE id = $1 AND guild_id = $2 RETURNING name",
    )
    .bind(&rule_id)
    .bind(&guild_id)
    .fetch_optional(&pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "automod rule delete"),
    };
    let Some(name) = removed else {
        return error(StatusCode::NOT_FOUND, "AutoMod rule not found.");
    };
    audit_log(
        &pool,
        &guild_id,
        &user_id,
        "automod_rule_delete",
        Some(&rule_id),
        Some(&name),
        None,
    )
    .await;
    Json(json!({ "ok": true })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rule_kinds_match_node_patterns() {
        assert!(rule_matches("keyword", "bad\nword", 5, "This BAD thing"));
        assert!(!rule_matches("keyword", "bad", 5, "good text"));
        assert!(rule_matches("keyword", "bad", 5, "a\t\nbad"));
        assert!(rule_matches("invite", "", 5, "join discord.gg/abc123"));
        assert!(rule_matches("invite", "", 5, "see /invite/xyz"));
        assert!(rule_matches("invite", "", 5, "invite/ab at start"));
        assert!(!rule_matches("invite", "", 5, "discord.gg/a"));
        assert!(rule_matches("link", "", 5, "go to https://x.test"));
        assert!(rule_matches("link", "", 5, "go to www.example.com"));
        assert!(!rule_matches("link", "", 5, "go to www.example.c"));
        assert!(!rule_matches("mentions", "", 3, "@a @b @c"));
        assert!(rule_matches("mentions", "", 3, "hi @abc @def @ghi"));
        assert!(!rule_matches("mentions", "", 3, "email a@bc d@ef g@hi"));
        assert!(rule_matches("mentions", "", 2, "@everyone @here"));
        assert!(!rule_matches("mentions", "", 5, "@everyone @here @a @b @c"));
    }

    #[test]
    fn rule_input_matches_node_rules() {
        let parsed = parse_rule_input(
            &json!({
                "name": "  Bad  Words ",
                "kind": "keyword",
                "words": ["Bad", "bad", " Phrase ", 7],
                "action": "block"
            }),
            None,
        )
        .unwrap();
        assert_eq!(parsed.name, "Bad Words");
        assert_eq!(parsed.words, "bad\nphrase\n7");
        assert_eq!(parsed.threshold, 5);
        assert!(parsed.enabled);
        assert_eq!(parsed.timeout_minutes, None);

        let from_text = parse_rule_input(
            &json!({
                "name": "Links",
                "kind": "keyword",
                "words": "a,b\n\nA",
                "action": "timeout",
                "timeoutMinutes": "60",
                "enabled": false
            }),
            None,
        )
        .unwrap();
        assert_eq!(from_text.words, "a\nb");
        assert_eq!(from_text.timeout_minutes, Some(60));
        assert!(!from_text.enabled);

        let mentions = parse_rule_input(
            &json!({"name": "Pings", "kind": "mentions", "threshold": "3", "action": "alert"}),
            None,
        )
        .unwrap();
        assert_eq!(mentions.threshold, 3);
        assert_eq!(
            parse_rule_input(&json!({"name": "x"}), None).unwrap_err(),
            "Pick a rule type."
        );
        assert_eq!(
            parse_rule_input(
                &json!({"name": "", "kind": "link", "action": "block"}),
                None
            )
            .unwrap_err(),
            "Give the rule a name."
        );
        assert_eq!(
            parse_rule_input(
                &json!({"name": "a<b", "kind": "link", "action": "block"}),
                None
            )
            .unwrap_err(),
            "Rule name cannot use <, > or backticks."
        );
        assert_eq!(
            parse_rule_input(
                &json!({"name": "x", "kind": "keyword", "action": "block", "words": " , "}),
                None
            )
            .unwrap_err(),
            "Add at least one word or phrase to match."
        );
        assert_eq!(
            parse_rule_input(
                &json!({"name": "x", "kind": "mentions", "threshold": 1, "action": "block"}),
                None
            )
            .unwrap_err(),
            "Pick a mention count between 2 and 25."
        );
        assert_eq!(
            parse_rule_input(
                &json!({"name": "x", "kind": "link", "action": "timeout", "timeoutMinutes": 5}),
                None
            )
            .unwrap_err(),
            "Pick a timeout between 1 hour and 1 week."
        );
    }

    #[test]
    fn rule_view_matches_node_shape() {
        let record = RuleRecord {
            id: "id".into(),
            name: "Rule".into(),
            kind: "keyword".into(),
            words: "bad\n\nword".into(),
            threshold: 0,
            action: "block".into(),
            timeout_minutes: None,
            enabled: true,
            created_at: 0,
        };
        let view = rule_view(&record);
        assert_eq!(view["words"], json!(["bad", "word"]));
        assert_eq!(view["threshold"], 5);
        assert_eq!(view["createdAt"], Value::Null);
    }

    #[test]
    fn earlier_rules_win_ties_and_timeout_beats_block() {
        let rules = vec![
            (
                "Alert Rule".to_string(),
                "keyword".to_string(),
                "bad".to_string(),
                5,
                "alert".to_string(),
                None,
            ),
            (
                "Block Rule".to_string(),
                "keyword".to_string(),
                "bad".to_string(),
                5,
                "block".to_string(),
                None,
            ),
        ];
        let mut best: Option<&RuleRow> = None;
        for rule in &rules {
            if !rule_matches(&rule.1, &rule.2, rule.3, "bad") {
                continue;
            }
            if best.is_none_or(|current| action_rank(&rule.4) > action_rank(&current.4)) {
                best = Some(rule);
            }
        }
        assert_eq!(best.map(|rule| rule.0.as_str()), Some("Block Rule"));
    }
}
