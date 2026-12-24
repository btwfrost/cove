//! Channel read markers, typing and message search, ported from Node
//! `routes/messages/activity.mjs` and `searchFilters.mjs`. Typing broadcasts
//! go through the local Rust hub.

use crate::access::{account_plan, channel_for, member_timeout, signed_user, viewable_channel_ids};
use crate::account::media_url;
use crate::auth::{error, take_rate_limit};
use crate::guild::db_fail;
use crate::media::query_value;
use crate::preferences::js_number;
use crate::util::{js_len, js_whitespace, plain_text};
use crate::{now_ms, AppState};
use axum::extract::{Path, RawQuery, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use sqlx::PgPool;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SearchQuery {
    pub text: String,
    pub from: Option<String>,
    pub has: Option<String>,
    pub before: Option<i64>,
    pub after: Option<i64>,
    pub in_channel: Option<String>,
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let yoe = year - era * 400;
    let shifted_month = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * shifted_month + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn is_leap_year(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
}

fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap_year(year) {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

fn parse_date(value: &str) -> Option<i64> {
    let bytes = value.as_bytes();
    if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return None;
    }
    if !bytes
        .iter()
        .enumerate()
        .all(|(index, byte)| index == 4 || index == 7 || byte.is_ascii_digit())
    {
        return None;
    }
    let year: i64 = value[0..4].parse().ok()?;
    let month: i64 = value[5..7].parse().ok()?;
    let day: i64 = value[8..10].parse().ok()?;
    // Date.UTC maps years 0..99 to 1900..1999, so the year check fails.
    if !(100..=9999).contains(&year) || !(1..=12).contains(&month) {
        return None;
    }
    if day < 1 || day > days_in_month(year, month) {
        return None;
    }
    Some(days_from_civil(year, month, day) * 86_400_000)
}

fn js_slice_from(token: &str, start: usize) -> String {
    let units: Vec<u16> = token.encode_utf16().skip(start).collect();
    String::from_utf16_lossy(&units)
}

/// Node `parseSearchQuery`: turns one plain query string into text and filters.
pub(crate) fn parse_search_query(raw: &str) -> Result<SearchQuery, String> {
    let mut tokens: Vec<String> = Vec::new();
    let mut current = String::new();
    for ch in raw.chars() {
        if js_whitespace(ch) {
            if !current.is_empty() {
                tokens.push(std::mem::take(&mut current));
            }
        } else {
            current.push(ch);
        }
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    let mut text: Vec<String> = Vec::new();
    let mut query = SearchQuery {
        text: String::new(),
        from: None,
        has: None,
        before: None,
        after: None,
        in_channel: None,
    };
    for token in tokens {
        let lower = token.to_lowercase();
        if lower.starts_with("from:") {
            let value = js_slice_from(&token, 5);
            let value = value.strip_prefix('@').unwrap_or(&value);
            let value = crate::util::js_trim(value).to_string();
            if value.is_empty() {
                return Err("Type a name after from:.".to_string());
            }
            query.from = Some(value);
            continue;
        }
        if lower.starts_with("has:") {
            let value = js_slice_from(&lower, 4);
            if !["image", "video", "file", "link"].contains(&value.as_str()) {
                return Err("Use has:image, has:video, has:file or has:link.".to_string());
            }
            query.has = Some(value);
            continue;
        }
        if lower.starts_with("before:") || lower.starts_with("after:") {
            let is_before = lower.starts_with("before:");
            let key_len = if is_before { 7 } else { 6 };
            let value = js_slice_from(&token, key_len);
            let Some(ms) = parse_date(&value) else {
                return Err("Use dates like 2026-01-31.".to_string());
            };
            if is_before {
                query.before = Some(ms);
            } else {
                query.after = Some(ms);
            }
            continue;
        }
        if lower.starts_with("in:") {
            let value = js_slice_from(&token, 3);
            let value = value.strip_prefix('#').unwrap_or(&value);
            let value = crate::util::js_trim(value).to_string();
            if value.is_empty() {
                return Err("Type a channel name after in:.".to_string());
            }
            query.in_channel = Some(value);
            continue;
        }
        text.push(token);
    }
    if let (Some(before), Some(after)) = (query.before, query.after) {
        if after >= before {
            return Err("The after date must be before the before date.".to_string());
        }
    }
    query.text = text.join(" ");
    Ok(query)
}

fn escape_like(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

enum Param {
    Text(String),
    Number(i64),
}

fn search_clauses(
    alias: &str,
    query: &SearchQuery,
    pattern: Option<&str>,
    since: i64,
    params: &mut Vec<Param>,
    start_index: usize,
) -> Vec<String> {
    let mut clauses = Vec::new();
    let next_index = |params: &mut Vec<Param>, offset: usize| params.len() + offset;
    if let Some(pattern) = pattern {
        params.push(Param::Text(pattern.to_string()));
        let index = next_index(params, start_index);
        clauses.push(format!("{alias}.content ILIKE ${index} ESCAPE '\\'"));
    }
    if since > 0 {
        params.push(Param::Number(since));
        let index = next_index(params, start_index);
        clauses.push(format!("{alias}.created_at > ${index}"));
    }
    if let Some(from) = &query.from {
        params.push(Param::Text(from.clone()));
        let index = next_index(params, start_index);
        clauses.push(format!(
            "(LOWER(u.username) = LOWER(${index}) OR LOWER(u.display_name) = LOWER(${index}))"
        ));
    }
    if let Some(before) = query.before {
        params.push(Param::Number(before));
        let index = next_index(params, start_index);
        clauses.push(format!("{alias}.created_at < ${index}"));
    }
    if let Some(after) = query.after {
        params.push(Param::Number(after));
        let index = next_index(params, start_index);
        clauses.push(format!("{alias}.created_at >= ${index}"));
    }
    if let Some(has) = &query.has {
        if has == "link" {
            clauses.push(format!("{alias}.content ~* 'https?://'"));
        } else {
            let match_media = format!(
                "(md.id = {alias}.media_id OR md.id = ANY(COALESCE({alias}.media_ids, ARRAY[]::text[])))"
            );
            let condition = if has == "image" {
                format!("EXISTS (SELECT 1 FROM media md WHERE {match_media} AND md.mime LIKE 'image/%')")
            } else if has == "video" {
                format!("EXISTS (SELECT 1 FROM media md WHERE {match_media} AND md.mime LIKE 'video/%')")
            } else {
                format!("EXISTS (SELECT 1 FROM media md WHERE {match_media} AND md.kind = 'file')")
            };
            clauses.push(condition);
        }
    }
    clauses
}

type FoundRow = (
    String,
    String,
    i64,
    String,
    Option<String>,
    Option<String>,
    Option<String>,
    String,
    String,
    String,
    String,
    Option<String>,
    Option<String>,
    Option<String>,
);

async fn fetch_search_rows(
    pool: &PgPool,
    sql: &str,
    leading_id: &str,
    params: &[Param],
) -> Result<Vec<FoundRow>, sqlx::Error> {
    let mut request = sqlx::query_as::<_, FoundRow>(sql).bind(leading_id);
    for param in params {
        request = match param {
            Param::Text(value) => request.bind(value),
            Param::Number(value) => request.bind(value),
        };
    }
    request.fetch_all(pool).await
}

async fn fetch_array_rows(
    pool: &PgPool,
    sql: &str,
    channel_ids: &[String],
    params: &[Param],
) -> Result<Vec<FoundRow>, sqlx::Error> {
    let mut request = sqlx::query_as::<_, FoundRow>(sql).bind(channel_ids);
    for param in params {
        request = match param {
            Param::Text(value) => request.bind(value),
            Param::Number(value) => request.bind(value),
        };
    }
    request.fetch_all(pool).await
}

fn found_result(row: FoundRow, include_channel_id: bool) -> (i64, Value) {
    let (
        id,
        content,
        created_at,
        target_id,
        target_name,
        guild_id,
        guild_name,
        author_id,
        username,
        display_name,
        avatar_color,
        avatar_media,
        shown_name,
        _extra,
    ) = row;
    (
        created_at,
        json!({
            "id": id,
            "channelId": if include_channel_id { json!(target_id) } else { Value::Null },
            "channelName": target_name,
            "guildId": if include_channel_id { json!(guild_id) } else { Value::Null },
            "guildName": if include_channel_id { json!(guild_name) } else { Value::Null },
            "dmId": if include_channel_id { Value::Null } else { json!(target_id) },
            "content": content,
            "createdAt": created_at,
            "author": {
                "id": author_id,
                "username": username,
                "displayName": shown_name.unwrap_or(display_name),
                "avatarColor": avatar_color,
                "avatarUrl": media_url(avatar_media),
            },
        }),
    )
}

const GUILD_SEARCH_COLUMNS: &str =
    "SELECT m.id, m.content, m.created_at, m.channel_id, c.name, g.id, g.name,
            u.id, u.username, u.display_name, u.avatar_color, u.avatar_media_id,
            COALESCE(NULLIF(gm.nickname, ''), u.display_name), NULL::text
       FROM messages m
       JOIN channels c ON c.id = m.channel_id
       JOIN guilds g ON g.id = c.guild_id
       JOIN users u ON u.id = m.author_id
       LEFT JOIN guild_members gm ON gm.guild_id = c.guild_id AND gm.user_id = m.author_id";

/// POST `/api/channels/:channelId/read`.
pub(crate) async fn read(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(channel_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let channel = match channel_for(&pool, &channel_id, &user_id).await {
        Ok(Some(channel)) => channel,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Channel not found."),
        Err(db_error) => return db_fail(db_error, "channel lookup"),
    };
    let at = match body.get("at").and_then(js_number) {
        Some(value) if value.is_finite() && value != 0.0 => value as i64,
        _ => now_ms() as i64,
    };
    if let Err(db_error) = sqlx::query(
        "INSERT INTO reads (user_id, channel_id, last_read_at) VALUES ($1, $2, $3)
         ON CONFLICT (user_id, channel_id) DO UPDATE SET last_read_at = excluded.last_read_at",
    )
    .bind(&user_id)
    .bind(&channel.id)
    .bind(at)
    .execute(&pool)
    .await
    {
        return db_fail(db_error, "read marker upsert");
    }
    Json(json!({ "ok": true })).into_response()
}

/// POST `/api/channels/:channelId/typing`.
pub(crate) async fn typing(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(channel_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("typing:{user_id}"), 90, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let channel = match channel_for(&pool, &channel_id, &user_id).await {
        Ok(Some(channel)) => channel,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Channel not found."),
        Err(db_error) => return db_fail(db_error, "channel lookup"),
    };
    match member_timeout(&pool, &channel.guild_id, &user_id, at as i64).await {
        Ok(until) if until > at as i64 => {
            return error(StatusCode::FORBIDDEN, "You are timed out in this server.")
        }
        Ok(_) => {}
        Err(db_error) => return db_fail(db_error, "timeout lookup"),
    }
    let display_name: String = match sqlx::query_scalar(
        "SELECT COALESCE(
                  NULLIF((SELECT nickname FROM guild_members WHERE guild_id = $1 AND user_id = $2), ''),
                  (SELECT display_name FROM users WHERE id = $2),
                  ''
                )",
    )
    .bind(&channel.guild_id)
    .bind(&user_id)
    .fetch_one(&pool)
    .await
    {
        Ok(name) => name,
        Err(db_error) => {
            tracing::warn!(%db_error, "typing display name lookup failed");
            String::new()
        }
    };
    crate::realtime_bridge::broadcast_channel(
        &state,
        &channel.id,
        &channel.guild_id,
        json!({
            "type": "typing",
            "channelId": channel.id,
            "userId": user_id,
            "displayName": display_name,
        }),
        Some(&user_id),
    )
    .await;
    Json(json!({ "ok": true })).into_response()
}

/// GET `/api/search/messages`.
pub(crate) async fn search_messages(
    State(state): State<AppState>,
    headers: HeaderMap,
    RawQuery(raw_query): RawQuery,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("messagesearch:{user_id}"), 30, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let raw_query = raw_query.unwrap_or_default();
    let raw_q = plain_text(&query_value(&raw_query, "q").unwrap_or_default());
    let capped = crate::auth::truncate_utf16(&raw_q, 200);
    let mut parsed = match parse_search_query(&capped) {
        Ok(parsed) => parsed,
        Err(message) => return error(StatusCode::BAD_REQUEST, &message),
    };
    let username: Option<String> =
        match sqlx::query_scalar("SELECT username FROM users WHERE id = $1")
            .bind(&user_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "username lookup"),
        };
    if let Some(from) = &parsed.from {
        if from.to_lowercase() == "me" {
            parsed.from = username;
        }
    }
    let q = parsed.text.clone();
    let has_filters = parsed.from.is_some()
        || parsed.has.is_some()
        || parsed.before.is_some()
        || parsed.after.is_some()
        || parsed.in_channel.is_some();
    if q.is_empty() && !has_filters {
        return error(StatusCode::BAD_REQUEST, "Type at least two letters.");
    }
    if !q.is_empty() && js_len(&q) < 2 && !has_filters {
        return error(StatusCode::BAD_REQUEST, "Type at least two letters.");
    }
    let pattern = if q.is_empty() {
        None
    } else {
        Some(format!("%{}%", escape_like(&q)))
    };
    let plan = match account_plan(&pool, &user_id).await {
        Ok(plan) => plan,
        Err(db_error) => return db_fail(db_error, "plan lookup"),
    };
    let plan_days: i64 = match plan.as_str() {
        "plus" => 1095,
        "pro" => 0,
        _ => 365,
    };
    let since = if plan_days > 0 {
        at as i64 - plan_days * 86_400_000
    } else {
        0
    };

    let asked_channel = query_value(&raw_query, "channelId")
        .unwrap_or_default()
        .trim()
        .to_string();
    let only_channel = if asked_channel.is_empty() {
        None
    } else {
        match channel_for(&pool, &asked_channel, &user_id).await {
            Ok(Some(channel)) => Some(channel),
            Ok(None) => return error(StatusCode::NOT_FOUND, "Channel not found."),
            Err(db_error) => return db_fail(db_error, "channel lookup"),
        }
    };
    if let (Some(channel), Some(inv)) = (&only_channel, &parsed.in_channel) {
        let name: Option<String> =
            match sqlx::query_scalar("SELECT name FROM channels WHERE id = $1")
                .bind(&channel.id)
                .fetch_optional(&pool)
                .await
            {
                Ok(value) => value,
                Err(db_error) => return db_fail(db_error, "channel name lookup"),
            };
        let name = name.unwrap_or_default();
        if channel.id != *inv && name.to_lowercase() != inv.to_lowercase() {
            return Json(json!({ "results": [], "channelId": channel.id })).into_response();
        }
    }

    if let Some(channel) = &only_channel {
        let mut params = Vec::new();
        let clauses = search_clauses("m", &parsed, pattern.as_deref(), since, &mut params, 1);
        let mut sql = format!("{GUILD_SEARCH_COLUMNS} WHERE m.channel_id = $1");
        if !clauses.is_empty() {
            sql.push_str(&format!(" AND {}", clauses.join(" AND ")));
        }
        sql.push_str(" ORDER BY m.created_at DESC LIMIT 30");
        let rows = match fetch_search_rows(&pool, &sql, &channel.id, &params).await {
            Ok(rows) => rows,
            Err(db_error) => return db_fail(db_error, "channel search"),
        };
        let results: Vec<Value> = rows
            .into_iter()
            .map(|row| found_result(row, true).1)
            .collect();
        return Json(json!({ "results": results, "channelId": channel.id })).into_response();
    }

    let memberships: Vec<String> =
        match sqlx::query_scalar("SELECT guild_id FROM guild_members WHERE user_id = $1")
            .bind(&user_id)
            .fetch_all(&pool)
            .await
        {
            Ok(rows) => rows,
            Err(db_error) => return db_fail(db_error, "membership lookup"),
        };
    let mut visible_ids: Vec<String> = Vec::new();
    for guild_id in memberships {
        let channel_ids: Vec<String> = match sqlx::query_scalar(
            "SELECT id FROM channels WHERE guild_id = $1 AND type = 'text'",
        )
        .bind(&guild_id)
        .fetch_all(&pool)
        .await
        {
            Ok(rows) => rows,
            Err(db_error) => return db_fail(db_error, "channel list"),
        };
        let seen = match viewable_channel_ids(&pool, &channel_ids, &guild_id, &user_id, None).await
        {
            Ok(seen) => seen,
            Err(db_error) => return db_fail(db_error, "viewable channels"),
        };
        for id in channel_ids {
            if seen.contains(&id) && !visible_ids.contains(&id) {
                visible_ids.push(id);
            }
        }
    }
    let mut channel_ids = visible_ids;
    if let Some(inv) = &parsed.in_channel {
        channel_ids = if channel_ids.is_empty() {
            Vec::new()
        } else {
            match sqlx::query_scalar(
                "SELECT id FROM channels WHERE id = ANY($1::text[])
                    AND (LOWER(name) = LOWER($2) OR id = $2)",
            )
            .bind(&channel_ids)
            .bind(inv)
            .fetch_all(&pool)
            .await
            {
                Ok(rows) => rows,
                Err(db_error) => return db_fail(db_error, "channel filter"),
            }
        };
    }

    let mut results: Vec<(i64, Value)> = Vec::new();
    if !channel_ids.is_empty() {
        let mut params = Vec::new();
        let clauses = search_clauses("m", &parsed, pattern.as_deref(), since, &mut params, 1);
        let mut sql = format!("{GUILD_SEARCH_COLUMNS} WHERE m.channel_id = ANY($1::text[])");
        if !clauses.is_empty() {
            sql.push_str(&format!(" AND {}", clauses.join(" AND ")));
        }
        sql.push_str(" ORDER BY m.created_at DESC LIMIT 60");
        let rows = match fetch_array_rows(&pool, &sql, &channel_ids, &params).await {
            Ok(rows) => rows,
            Err(db_error) => return db_fail(db_error, "guild search"),
        };
        for row in rows {
            results.push(found_result(row, true));
        }
    }

    if parsed.in_channel.is_none() {
        let mut params = Vec::new();
        let clauses = search_clauses("m", &parsed, pattern.as_deref(), since, &mut params, 1);
        let mut sql = String::from(
            "SELECT m.id, m.content, m.created_at, m.dm_id,
                    COALESCE(
                      NULLIF(d.name, ''),
                      CASE WHEN d.is_group THEN (
                        SELECT string_agg(u2.display_name, ', ' ORDER BY m2.joined_at)
                          FROM dm_members m2 JOIN users u2 ON u2.id = m2.user_id
                         WHERE m2.dm_id = d.id
                      ) ELSE p.display_name END,
                      'Group'
                    ),
                    NULL::text, NULL::text,
                    u.id, u.username, u.display_name, u.avatar_color, u.avatar_media_id,
                    NULL::text, p.username
               FROM dm_messages m
               JOIN dms d ON d.id = m.dm_id
               LEFT JOIN users p ON NOT d.is_group
                 AND p.id = CASE WHEN d.user_a = $1 THEN d.user_b ELSE d.user_a END
               JOIN users u ON u.id = m.author_id
              WHERE (EXISTS (SELECT 1 FROM dm_members dm WHERE dm.dm_id = d.id AND dm.user_id = $1)
                     OR d.user_a = $1 OR d.user_b = $1)
                AND (d.is_group OR d.request_state = 'accepted')",
        );
        if !clauses.is_empty() {
            sql.push_str(&format!(" AND {}", clauses.join(" AND ")));
        }
        sql.push_str(" ORDER BY m.created_at DESC LIMIT 30");
        let rows = match fetch_search_rows(&pool, &sql, &user_id, &params).await {
            Ok(rows) => rows,
            Err(db_error) => return db_fail(db_error, "dm search"),
        };
        for row in rows {
            let (created_at, value) = found_result(row, false);
            results.push((created_at, value));
        }
    }
    results.sort_by_key(|item| std::cmp::Reverse(item.0));
    let results: Vec<Value> = results
        .into_iter()
        .take(30)
        .map(|(_, value)| value)
        .collect();
    Json(json!({ "results": results })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn search_query_filters_follow_node() {
        let parsed =
            parse_search_query("hello from:@Ada has:image before:2026-01-31 in:#general").unwrap();
        assert_eq!(parsed.text, "hello");
        assert_eq!(parsed.from.as_deref(), Some("Ada"));
        assert_eq!(parsed.has.as_deref(), Some("image"));
        assert_eq!(parsed.in_channel.as_deref(), Some("general"));
        assert!(parsed.before.is_some());
        assert_eq!(
            parse_search_query("bad has:gif").unwrap_err(),
            "Use has:image, has:video, has:file or has:link."
        );
        assert_eq!(
            parse_search_query("from:").unwrap_err(),
            "Type a name after from:."
        );
        assert_eq!(
            parse_search_query("in:").unwrap_err(),
            "Type a channel name after in:."
        );
        assert_eq!(
            parse_search_query("before:2026-13-01").unwrap_err(),
            "Use dates like 2026-01-31."
        );
        assert_eq!(
            parse_search_query("after:2026-02-01 before:2026-01-01").unwrap_err(),
            "The after date must be before the before date."
        );
        assert_eq!(
            parse_search_query("  two   words ").unwrap().text,
            "two words"
        );
    }

    #[test]
    fn dates_and_like_escapes_match_node() {
        assert_eq!(parse_date("1970-01-01"), Some(0));
        assert_eq!(parse_date("2026-01-31"), Some(1_769_817_600_000));
        assert_eq!(parse_date("2024-02-29"), Some(1_709_164_800_000));
        assert_eq!(parse_date("2023-02-29"), None);
        assert_eq!(parse_date("0099-01-01"), None);
        assert_eq!(parse_date("2026-1-1"), None);
        assert_eq!(escape_like("a%b_c\\d"), "a\\%b\\_c\\\\d");
    }
}
