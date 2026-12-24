//! Forum tag helpers and forum routes, ported from Node `forums.mjs` and
//! `routes/messages/forums.mjs`. Realtime broadcasts stay in the Node hub.

use crate::access::{
    channel_access, channel_allows, channel_for, member_timeout, needs_screening, signed_user,
};
use crate::account::media_url;
use crate::auth::{error, truncate_utf16};
use crate::automod::enforce_automod;
use crate::guild::db_fail;
use crate::media::query_value;
use crate::messages::{
    deliver_mentions, is_bot_account, load_message, mentions_everyone, new_member_pause,
    shape_page, valid_requested_id, MessageRow,
};
use crate::perms;
use crate::util::{js_len, js_string_value, js_whitespace, message_text, plain_text};
use crate::{now_ms, AppState};
use axum::extract::{Path, RawQuery, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use sqlx::PgPool;
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

pub(crate) const FORUM_CHANNEL_TAGS_MAX: usize = 10;
const FORUM_TAG_MAX: usize = 24;
const FORUM_POST_TAGS_MAX: usize = 5;
const FORUM_FREE_TAGS_MAX: usize = 3;
const MAX_MESSAGE: usize = 4000;

/// Node `cleanForumTag`: one plain label with no markup characters.
pub(crate) fn clean_forum_tag(value: Option<&Value>) -> Result<String, String> {
    let raw = js_string_value(value);
    let mut spaced = String::new();
    for ch in raw.chars() {
        let code = ch as u32;
        if code <= 0x1f || code == 0x7f {
            spaced.push(' ');
        } else {
            spaced.push(ch);
        }
    }
    let mut text = String::new();
    let mut pending_space = false;
    for ch in spaced.chars() {
        if js_whitespace(ch) {
            if !text.is_empty() {
                pending_space = true;
            }
        } else {
            if pending_space {
                text.push(' ');
                pending_space = false;
            }
            text.push(ch);
        }
    }
    if text.is_empty() {
        return Err("A tag needs a name.".to_string());
    }
    if js_len(&text) > FORUM_TAG_MAX {
        return Err(format!("Tags must be {FORUM_TAG_MAX} characters or fewer."));
    }
    if text.contains(['<', '>', '`']) {
        return Err("Tags cannot use <, > or backticks.".to_string());
    }
    Ok(text)
}

/// Node `cleanChannelTags`: de-duplicated by lower case, at most ten.
pub(crate) fn clean_channel_tags(value: Option<&Value>) -> Result<Vec<String>, String> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    if value.is_null() {
        return Ok(Vec::new());
    }
    let Some(items) = value.as_array() else {
        return Err("Send a list of tags.".to_string());
    };
    if items.len() > FORUM_CHANNEL_TAGS_MAX {
        return Err(format!("A forum can hold {FORUM_CHANNEL_TAGS_MAX} tags."));
    }
    let mut seen = HashSet::new();
    let mut tags = Vec::new();
    for item in items {
        let tag = clean_forum_tag(Some(item))?;
        let key = tag.to_lowercase();
        if seen.insert(key) {
            tags.push(tag);
        }
    }
    Ok(tags)
}

/// Node `cleanPostTags`: posts must pick channel tags, or may add up to three
/// free tags when the channel has none.
pub(crate) fn clean_post_tags(
    value: Option<&Value>,
    channel_tags: &[String],
) -> Result<Vec<String>, String> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    if value.is_null() {
        return Ok(Vec::new());
    }
    let Some(items) = value.as_array() else {
        return Err("Send a list of tags.".to_string());
    };
    let mut canonical: HashMap<String, String> = HashMap::new();
    for tag in channel_tags {
        canonical.insert(tag.to_lowercase(), tag.clone());
    }
    let mut seen = HashSet::new();
    let mut tags = Vec::new();
    for item in items {
        let mut tag = clean_forum_tag(Some(item))?;
        if !canonical.is_empty() {
            match canonical.get(&tag.to_lowercase()) {
                Some(found) => tag = found.clone(),
                None => return Err(format!("“{tag}” is not a tag in this forum.")),
            }
        }
        let key = tag.to_lowercase();
        if seen.insert(key) {
            tags.push(tag);
            if tags.len() > FORUM_POST_TAGS_MAX {
                return Err(format!("Pick up to {FORUM_POST_TAGS_MAX} tags."));
            }
        }
    }
    if canonical.is_empty() && tags.len() > FORUM_FREE_TAGS_MAX {
        return Err(format!("Pick up to {FORUM_FREE_TAGS_MAX} tags."));
    }
    Ok(tags)
}

async fn channel_tags(pool: &PgPool, channel_id: &str) -> Result<Vec<String>, sqlx::Error> {
    let tags: Option<Vec<String>> =
        sqlx::query_scalar("SELECT forum_tags FROM channels WHERE id = $1")
            .bind(channel_id)
            .fetch_optional(pool)
            .await?;
    Ok(tags.unwrap_or_default())
}

struct PostMetaRow {
    id: String,
    username: String,
    display_name: String,
    avatar_color: String,
    avatar_media_id: Option<String>,
    is_bot: bool,
    shown_name: Option<String>,
    reply_count: i64,
    last_activity_at: i64,
}

async fn shape_posts(
    pool: &PgPool,
    rows: &[MessageRow],
    viewer_id: &str,
    at: u64,
) -> Result<Vec<Value>, sqlx::Error> {
    let mut shaped = shape_page(pool, rows, viewer_id, at).await?;
    if rows.is_empty() {
        return Ok(shaped);
    }
    let ids: Vec<String> = rows.iter().map(|row| row.id.clone()).collect();
    type MetaTuple = (
        String,
        String,
        String,
        String,
        Option<String>,
        bool,
        Option<String>,
        i32,
        i64,
    );
    let meta_rows: Vec<MetaTuple> = sqlx::query_as(
        "SELECT m.id, u.username, u.display_name, u.avatar_color, u.avatar_media_id,
                u.is_bot,
                COALESCE(NULLIF(gm.nickname, ''), u.display_name) AS shown_name,
                (SELECT count(*)::int FROM messages r WHERE r.parent_id = m.id) AS reply_count,
                COALESCE((SELECT max(r.created_at) FROM messages r WHERE r.parent_id = m.id),
                         m.created_at) AS last_activity_at
           FROM messages m
           JOIN users u ON u.id = m.author_id
           JOIN channels c ON c.id = m.channel_id
           LEFT JOIN guild_members gm ON gm.guild_id = c.guild_id AND gm.user_id = m.author_id
          WHERE m.id = ANY($1::text[])",
    )
    .bind(&ids)
    .fetch_all(pool)
    .await?;
    let metas: Vec<PostMetaRow> = meta_rows
        .into_iter()
        .map(
            |(
                id,
                username,
                display_name,
                avatar_color,
                avatar_media_id,
                is_bot,
                shown_name,
                reply_count,
                last_activity_at,
            )| PostMetaRow {
                id,
                username,
                display_name,
                avatar_color,
                avatar_media_id,
                is_bot,
                shown_name,
                reply_count: reply_count as i64,
                last_activity_at,
            },
        )
        .collect();
    let by_id: HashMap<String, PostMetaRow> =
        metas.into_iter().map(|row| (row.id.clone(), row)).collect();
    for (index, row) in rows.iter().enumerate() {
        let Some(meta) = by_id.get(&row.id) else {
            continue;
        };
        let Some(Value::Object(map)) = shaped.get_mut(index) else {
            continue;
        };
        map.insert("replyCount".to_string(), json!(meta.reply_count));
        let activity = if meta.last_activity_at != 0 {
            meta.last_activity_at
        } else if row.created_at != 0 {
            row.created_at
        } else {
            map.insert("lastActivityAt".to_string(), Value::Null);
            0
        };
        if activity != 0 {
            map.insert("lastActivityAt".to_string(), json!(activity));
        }
        map.insert(
            "author".to_string(),
            json!({
                "id": row.author_id,
                "username": meta.username,
                "displayName": meta.shown_name.clone().unwrap_or_else(|| meta.display_name.clone()),
                "avatarColor": meta.avatar_color,
                "avatarUrl": media_url(meta.avatar_media_id.clone()),
                "isBot": meta.is_bot,
            }),
        );
    }
    Ok(shaped)
}

async fn load_posts(pool: &PgPool, ids: &[String]) -> Result<Vec<MessageRow>, sqlx::Error> {
    let mut rows = Vec::with_capacity(ids.len());
    for id in ids {
        if let Some(row) = load_message(pool, id).await? {
            rows.push(row);
        }
    }
    Ok(rows)
}

async fn load_post(pool: &PgPool, id: &str) -> Result<Option<MessageRow>, sqlx::Error> {
    load_message(pool, id).await
}

fn clean_title(raw: &str) -> String {
    truncate_utf16(&plain_text(raw), 100)
}

/// GET `/api/channels/:channelId/forum-posts`.
pub(crate) async fn list_posts(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(channel_id): Path<String>,
    RawQuery(query): RawQuery,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let channel = match channel_for(&pool, &channel_id, &user_id).await {
        Ok(Some(channel)) if channel.kind == "forum" => channel,
        Ok(_) => return error(StatusCode::NOT_FOUND, "Channel not found."),
        Err(db_error) => return db_fail(db_error, "channel lookup"),
    };
    let query = query.unwrap_or_default();
    let sort = if query_value(&query, "sort").as_deref() == Some("new") {
        "new"
    } else {
        "active"
    };
    let tag = truncate_utf16(
        &plain_text(&query_value(&query, "tag").unwrap_or_default()),
        24,
    );
    let mut sql = String::from(
        "SELECT m.id FROM messages m
          WHERE m.channel_id = $1 AND m.parent_id IS NULL",
    );
    if !tag.is_empty() {
        sql.push_str(
            " AND EXISTS (SELECT 1 FROM unnest(m.forum_tags) AS t WHERE lower(t) = lower($2))",
        );
    }
    let order = if sort == "new" {
        "m.created_at DESC"
    } else {
        "COALESCE((SELECT max(r.created_at) FROM messages r WHERE r.parent_id = m.id), m.created_at) DESC, m.created_at DESC"
    };
    sql.push_str(&format!(
        " ORDER BY (m.forum_pinned_at IS NOT NULL) DESC, m.forum_pinned_at DESC NULLS LAST, {order} LIMIT 60"
    ));
    let mut request = sqlx::query_scalar::<_, String>(&sql).bind(&channel.id);
    if !tag.is_empty() {
        request = request.bind(&tag);
    }
    let ids = match request.fetch_all(&pool).await {
        Ok(ids) => ids,
        Err(db_error) => return db_fail(db_error, "forum post list"),
    };
    let rows = match load_posts(&pool, &ids).await {
        Ok(rows) => rows,
        Err(db_error) => return db_fail(db_error, "forum post rows"),
    };
    let posts = match shape_posts(&pool, &rows, &user_id, now_ms()).await {
        Ok(posts) => posts,
        Err(db_error) => return db_fail(db_error, "forum post shaping"),
    };
    let tags = match channel_tags(&pool, &channel.id).await {
        Ok(tags) => tags,
        Err(db_error) => return db_fail(db_error, "forum channel tags"),
    };
    Json(json!({
        "posts": posts,
        "tags": tags,
        "sort": sort,
        "tag": if tag.is_empty() { Value::Null } else { json!(tag) },
    }))
    .into_response()
}

/// POST `/api/channels/:channelId/forum-posts`.
pub(crate) async fn create_post(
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
        Ok(Some(channel)) if channel.kind == "forum" => channel,
        Ok(_) => return error(StatusCode::NOT_FOUND, "Channel not found."),
        Err(db_error) => return db_fail(db_error, "channel lookup"),
    };
    let at = now_ms();
    match member_timeout(&pool, &channel.guild_id, &user_id, at as i64).await {
        Ok(until) if until > at as i64 => {
            return error(StatusCode::FORBIDDEN, "You are timed out in this server.")
        }
        Ok(_) => {}
        Err(db_error) => return db_fail(db_error, "timeout lookup"),
    }
    match needs_screening(&pool, &channel.guild_id, &user_id).await {
        Ok(true) => {
            return error(
                StatusCode::FORBIDDEN,
                "Accept the server rules before posting.",
            )
        }
        Ok(false) => {}
        Err(db_error) => return db_fail(db_error, "screening lookup"),
    }
    let access = match channel_access(&pool, &channel.id, &channel.guild_id, &user_id).await {
        Ok(Some(access)) => access,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Channel not found."),
        Err(db_error) => return db_fail(db_error, "channel access"),
    };
    if !channel_allows(&access, "sendMessages") {
        return error(
            StatusCode::FORBIDDEN,
            perms::denied("sendMessages").unwrap_or("You cannot post in this server."),
        );
    }
    let title = clean_title(&js_string_value(body.get("title")));
    if js_len(&title) < 2 {
        return error(StatusCode::BAD_REQUEST, "Give the post a title.");
    }
    if title.contains(['<', '>', '`']) {
        return error(
            StatusCode::BAD_REQUEST,
            "Post titles cannot use <, > or backticks.",
        );
    }
    let content = message_text(body.get("content"));
    if content.is_empty() {
        return error(StatusCode::BAD_REQUEST, "Write something for the post.");
    }
    if js_len(&content) > MAX_MESSAGE {
        return error(StatusCode::BAD_REQUEST, "Message is too long.");
    }
    let channel_tag_list = match channel_tags(&pool, &channel.id).await {
        Ok(tags) => tags,
        Err(db_error) => return db_fail(db_error, "forum channel tags"),
    };
    let tags = match clean_post_tags(body.get("tags"), &channel_tag_list) {
        Ok(tags) => tags,
        Err(message) => return error(StatusCode::BAD_REQUEST, &message),
    };
    let is_bot = match is_bot_account(&pool, &user_id).await {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "bot lookup"),
    };
    match new_member_pause(&pool, &channel, &user_id, is_bot, at).await {
        Ok(true) => {
            return error(
                StatusCode::TOO_MANY_REQUESTS,
                "New members wait five seconds between messages.",
            )
        }
        Ok(false) => {}
        Err(db_error) => return db_fail(db_error, "new member pause"),
    }
    let combined = format!("{title}\n{content}");
    if mentions_everyone(&combined) && access.bits & 64 == 0 {
        return error(
            StatusCode::FORBIDDEN,
            "You cannot ping everyone in this server.",
        );
    }
    match enforce_automod(
        &state,
        &pool,
        &channel.guild_id,
        &channel.id,
        &user_id,
        is_bot,
        &combined,
        at,
    )
    .await
    {
        Ok(Some((status, message))) => return error(status, &message),
        Ok(None) => {}
        Err(db_error) => return db_fail(db_error, "AutoMod check"),
    }
    if !take_rate_limit_msg(&user_id, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let requested = js_string_value(body.get("id"));
    let id = if valid_requested_id(&requested) {
        requested
    } else {
        Uuid::new_v4().to_string()
    };
    let duplicate: Option<i32> = match sqlx::query_scalar("SELECT 1 FROM messages WHERE id = $1")
        .bind(&id)
        .fetch_optional(&pool)
        .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "post duplicate check"),
    };
    if duplicate.is_some() {
        return error(StatusCode::CONFLICT, "Post already sent.");
    }
    if channel.slowmode_seconds > 0 {
        let key = format!("slow:{user_id}:{}", channel.id);
        if !crate::auth::take_rate_limit(&key, 1, channel.slowmode_seconds as u64 * 1000, at) {
            let wait = crate::auth::rate_wait_seconds(&key, at);
            return error(
                StatusCode::TOO_MANY_REQUESTS,
                &format!("Slow mode: wait {wait} s."),
            );
        }
    }
    let time = now_ms();
    if let Err(db_error) = sqlx::query(
        "INSERT INTO messages
           (id, channel_id, author_id, content, parent_id, created_at, forum_title, forum_tags)
         VALUES ($1, $2, $3, $4, NULL, $5, $6, $7)",
    )
    .bind(&id)
    .bind(&channel.id)
    .bind(&user_id)
    .bind(&content)
    .bind(time as i64)
    .bind(&title)
    .bind(&tags)
    .execute(&pool)
    .await
    {
        return db_fail(db_error, "forum post insert");
    }
    crate::insights::bump_once(&pool, "first_message", &user_id, true).await;
    deliver_mentions(
        &state,
        &pool,
        &channel,
        &user_id,
        &id,
        &content,
        time as i64,
    )
    .await;
    let row = match load_message(&pool, &id).await {
        Ok(Some(row)) => row,
        Ok(None) => {
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Something went wrong on the server.",
            )
        }
        Err(db_error) => return db_fail(db_error, "forum post reload"),
    };
    let post = match shape_posts(&pool, &[row], &user_id, now_ms()).await {
        Ok(mut posts) => posts.pop().unwrap_or(Value::Null),
        Err(db_error) => return db_fail(db_error, "forum post shaping"),
    };
    (
        StatusCode::CREATED,
        Json(json!({ "post": post, "message": post })),
    )
        .into_response()
}

fn take_rate_limit_msg(user_id: &str, at: u64) -> bool {
    crate::auth::take_rate_limit(&format!("msg:{user_id}"), 12, 10_000, at)
}

/// PATCH `/api/messages/:messageId/forum-meta`.
pub(crate) async fn update_meta(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(message_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !crate::auth::take_rate_limit(&format!("forum-meta:{user_id}"), 40, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let row = match load_message(&pool, &message_id).await {
        Ok(Some(row)) => row,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Forum post not found."),
        Err(db_error) => return db_fail(db_error, "forum post lookup"),
    };
    let channel = match channel_for(&pool, &row.channel_id, &user_id).await {
        Ok(Some(channel)) if channel.kind == "forum" && row.parent_id.is_none() => channel,
        Ok(_) => return error(StatusCode::NOT_FOUND, "Forum post not found."),
        Err(db_error) => return db_fail(db_error, "channel lookup"),
    };
    let has_title = matches!(body.get("title"), Some(Value::String(_)));
    let has_tags = matches!(body.get("tags"), Some(Value::Array(_)));
    let wants_lock = matches!(body.get("locked"), Some(Value::Bool(_)));
    let wants_pin = matches!(body.get("pinned"), Some(Value::Bool(_)));
    if !has_title && !has_tags && !wants_lock && !wants_pin {
        return error(StatusCode::BAD_REQUEST, "Nothing to change.");
    }
    if has_title || has_tags {
        if row.author_id != user_id {
            return error(
                StatusCode::FORBIDDEN,
                "Only the author can change the post title or tags.",
            );
        }
        match member_timeout(&pool, &channel.guild_id, &user_id, at as i64).await {
            Ok(until) if until > at as i64 => {
                return error(StatusCode::FORBIDDEN, "You are timed out in this server.")
            }
            Ok(_) => {}
            Err(db_error) => return db_fail(db_error, "timeout lookup"),
        }
        let access = match channel_access(&pool, &channel.id, &channel.guild_id, &user_id).await {
            Ok(Some(access)) => access,
            Ok(None) => return error(StatusCode::NOT_FOUND, "Forum post not found."),
            Err(db_error) => return db_fail(db_error, "channel access"),
        };
        if !channel_allows(&access, "sendMessages") {
            return error(
                StatusCode::FORBIDDEN,
                perms::denied("sendMessages").unwrap_or("You cannot post in this server."),
            );
        }
    }
    if wants_lock {
        let access = match channel_access(&pool, &channel.id, &channel.guild_id, &user_id).await {
            Ok(Some(access)) => access,
            Ok(None) => return error(StatusCode::NOT_FOUND, "Forum post not found."),
            Err(db_error) => return db_fail(db_error, "channel access"),
        };
        if !channel_allows(&access, "manageMessages") {
            return error(
                StatusCode::FORBIDDEN,
                perms::denied("manageMessages").unwrap_or("You cannot manage messages here."),
            );
        }
    }
    if wants_pin {
        let access = match channel_access(&pool, &channel.id, &channel.guild_id, &user_id).await {
            Ok(Some(access)) => access,
            Ok(None) => return error(StatusCode::NOT_FOUND, "Forum post not found."),
            Err(db_error) => return db_fail(db_error, "channel access"),
        };
        if !channel_allows(&access, "pinMessages") {
            return error(
                StatusCode::FORBIDDEN,
                perms::denied("pinMessages").unwrap_or("You cannot pin messages here."),
            );
        }
    }
    let mut next_title: Option<String> = None;
    let mut next_tags: Option<Vec<String>> = None;
    if has_title {
        let title = clean_title(&js_string_value(body.get("title")));
        if js_len(&title) < 2 {
            return error(StatusCode::BAD_REQUEST, "Give the post a title.");
        }
        if title.contains(['<', '>', '`']) {
            return error(
                StatusCode::BAD_REQUEST,
                "Post titles cannot use <, > or backticks.",
            );
        }
        next_title = Some(title);
    }
    if has_tags {
        let channel_tag_list = match channel_tags(&pool, &channel.id).await {
            Ok(tags) => tags,
            Err(db_error) => return db_fail(db_error, "forum channel tags"),
        };
        match clean_post_tags(body.get("tags"), &channel_tag_list) {
            Ok(tags) => next_tags = Some(tags),
            Err(message) => return error(StatusCode::BAD_REQUEST, &message),
        }
    }
    if let Some(title) = &next_title {
        let is_bot = match is_bot_account(&pool, &user_id).await {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "bot lookup"),
        };
        let combined = format!("{title}\n{}", row.content);
        match enforce_automod(
            &state,
            &pool,
            &channel.guild_id,
            &channel.id,
            &user_id,
            is_bot,
            &combined,
            at,
        )
        .await
        {
            Ok(Some((status, message))) => return error(status, &message),
            Ok(None) => {}
            Err(db_error) => return db_fail(db_error, "AutoMod check"),
        }
    }
    if let Some(title) = &next_title {
        if let Err(db_error) = sqlx::query("UPDATE messages SET forum_title = $1 WHERE id = $2")
            .bind(title)
            .bind(&row.id)
            .execute(&pool)
            .await
        {
            return db_fail(db_error, "forum title update");
        }
    }
    if let Some(tags) = &next_tags {
        if let Err(db_error) = sqlx::query("UPDATE messages SET forum_tags = $1 WHERE id = $2")
            .bind(tags)
            .bind(&row.id)
            .execute(&pool)
            .await
        {
            return db_fail(db_error, "forum tags update");
        }
    }
    if wants_lock {
        let locked = matches!(body.get("locked"), Some(Value::Bool(true)));
        if let Err(db_error) = sqlx::query("UPDATE messages SET forum_locked = $1 WHERE id = $2")
            .bind(locked)
            .bind(&row.id)
            .execute(&pool)
            .await
        {
            return db_fail(db_error, "forum lock update");
        }
    }
    if wants_pin {
        let pinned = matches!(body.get("pinned"), Some(Value::Bool(true)));
        let value: Option<i64> = if pinned {
            Some(row.forum_pinned_at.unwrap_or(at as i64))
        } else {
            None
        };
        if let Err(db_error) = sqlx::query("UPDATE messages SET forum_pinned_at = $1 WHERE id = $2")
            .bind(value)
            .bind(&row.id)
            .execute(&pool)
            .await
        {
            return db_fail(db_error, "forum pin update");
        }
    }
    let updated = match load_post(&pool, &row.id).await {
        Ok(Some(row)) => row,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Forum post not found."),
        Err(db_error) => return db_fail(db_error, "forum post reload"),
    };
    let post = match shape_posts(&pool, &[updated], &user_id, now_ms()).await {
        Ok(mut posts) => posts.pop().unwrap_or(Value::Null),
        Err(db_error) => return db_fail(db_error, "forum post shaping"),
    };
    Json(json!({ "post": post })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn forum_tags_follow_node_rules() {
        assert_eq!(
            clean_forum_tag(Some(&json!("  Bug\tfix "))).unwrap(),
            "Bug fix"
        );
        assert_eq!(
            clean_forum_tag(Some(&json!("   "))).unwrap_err(),
            "A tag needs a name."
        );
        assert_eq!(
            clean_forum_tag(Some(&json!("a".repeat(25)))).unwrap_err(),
            "Tags must be 24 characters or fewer."
        );
        assert_eq!(
            clean_forum_tag(Some(&json!("bad<tag"))).unwrap_err(),
            "Tags cannot use <, > or backticks."
        );
        assert_eq!(clean_forum_tag(Some(&json!(5))).unwrap(), "5");
        assert_eq!(clean_channel_tags(None).unwrap(), Vec::<String>::new());
        assert_eq!(
            clean_channel_tags(Some(&json!(null))).unwrap(),
            Vec::<String>::new()
        );
        assert_eq!(
            clean_channel_tags(Some(&json!("tags"))).unwrap_err(),
            "Send a list of tags."
        );
        assert_eq!(
            clean_channel_tags(Some(&json!(["Help", "help", " News "]))).unwrap(),
            vec!["Help".to_string(), "News".to_string()]
        );
        let many: Vec<i32> = (0..11).collect();
        assert_eq!(
            clean_channel_tags(Some(&json!(many))).unwrap_err(),
            "A forum can hold 10 tags."
        );
    }

    #[test]
    fn post_tags_follow_node_rules() {
        let channel = vec!["Help".to_string(), "News".to_string()];
        assert_eq!(
            clean_post_tags(None, &channel).unwrap(),
            Vec::<String>::new()
        );
        assert_eq!(
            clean_post_tags(Some(&json!(["help", "HELP", "News"])), &channel).unwrap(),
            vec!["Help".to_string(), "News".to_string()]
        );
        assert_eq!(
            clean_post_tags(Some(&json!(["Other"])), &channel).unwrap_err(),
            "“Other” is not a tag in this forum."
        );
        assert_eq!(
            clean_post_tags(Some(&json!(["a", "b", "c", "d"])), &[]).unwrap_err(),
            "Pick up to 3 tags."
        );
        let six: Vec<String> = (0..6).map(|index| format!("t{index}")).collect();
        assert_eq!(
            clean_post_tags(Some(&json!(six)), &six).unwrap_err(),
            "Pick up to 5 tags."
        );
        assert_eq!(
            clean_post_tags(Some(&json!("Help")), &channel).unwrap_err(),
            "Send a list of tags."
        );
        let many_channel: Vec<String> = (0..5).map(|index| format!("t{index}")).collect();
        let all: Vec<String> = many_channel.clone();
        assert_eq!(
            clean_post_tags(Some(&json!(all)), &many_channel).unwrap(),
            many_channel
        );
    }
}
