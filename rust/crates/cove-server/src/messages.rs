//! Channel messages, reactions, reaction roles and pins, ported from Node
//! `routes/messages/*`, `messagePage.mjs`, `channelDelivery.mjs` and
//! `api/messages.mjs`. Channel realtime broadcasts run through the local Rust
//! hub and mention pushes use the shared Web Push helper; bot slash commands
//! and metrics counters stay in Node.

use crate::access::{
    channel_access, channel_allows, channel_for, is_blocked_either, member_timeout,
    needs_screening, signed_user, Access, MENTION_EVERYONE_BIT, VIEW_CHANNEL_BIT,
};
use crate::account::media_url;
use crate::auth::{error, public_user, rate_wait_seconds, take_rate_limit, truncate_utf16};
use crate::automod::enforce_automod;
use crate::gif::{fetch_gif, is_gif_url};
use crate::guild::{db_fail, require_admin_2fa, require_guild};
use crate::media::query_value;
use crate::perms;
use crate::preferences::{is_uuid, number_from_string};
use crate::util::{js_len, js_string_exact, js_string_value, js_trim, js_truthy, message_text};
use crate::{now_ms, AppState};
use axum::extract::{Path, RawQuery, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Map, Value};
use sqlx::{PgPool, Row};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

const MAX_MESSAGE: usize = 4000;
const MAX_PINS: i64 = 50;

const MESSAGE_COLUMNS: &str = "id, channel_id, author_id, content, created_at, edited_at, \
media_id, media_ids, parent_id, forum_title, forum_tags, forum_locked, forum_pinned_at, \
sticker_id, embeds::text AS embeds_text, components::text AS components_text, webhook_name, \
webhook_avatar_url, forwarded_from::text AS forwarded_text";

#[derive(Debug, Clone)]
pub(crate) struct MessageRow {
    pub(crate) id: String,
    pub(crate) channel_id: String,
    pub(crate) author_id: String,
    pub(crate) content: String,
    pub(crate) created_at: i64,
    pub(crate) edited_at: Option<i64>,
    pub(crate) media_id: Option<String>,
    pub(crate) media_ids: Option<Vec<String>>,
    pub(crate) parent_id: Option<String>,
    pub(crate) forum_title: Option<String>,
    pub(crate) forum_tags: Option<Vec<String>>,
    pub(crate) forum_locked: bool,
    pub(crate) forum_pinned_at: Option<i64>,
    pub(crate) sticker_id: Option<String>,
    pub(crate) embeds_text: Option<String>,
    pub(crate) components_text: Option<String>,
    pub(crate) webhook_name: Option<String>,
    pub(crate) webhook_avatar_url: Option<String>,
    pub(crate) forwarded_text: Option<String>,
}

fn message_row(row: &sqlx::postgres::PgRow) -> Result<MessageRow, sqlx::Error> {
    Ok(MessageRow {
        id: row.try_get("id")?,
        channel_id: row.try_get("channel_id")?,
        author_id: row.try_get("author_id")?,
        content: row.try_get("content")?,
        created_at: row.try_get("created_at")?,
        edited_at: row.try_get("edited_at")?,
        media_id: row.try_get("media_id")?,
        media_ids: row.try_get("media_ids")?,
        parent_id: row.try_get("parent_id")?,
        forum_title: row.try_get("forum_title")?,
        forum_tags: row.try_get("forum_tags")?,
        forum_locked: row.try_get("forum_locked")?,
        forum_pinned_at: row.try_get("forum_pinned_at")?,
        sticker_id: row.try_get("sticker_id")?,
        embeds_text: row.try_get("embeds_text")?,
        components_text: row.try_get("components_text")?,
        webhook_name: row.try_get("webhook_name")?,
        webhook_avatar_url: row.try_get("webhook_avatar_url")?,
        forwarded_text: row.try_get("forwarded_text")?,
    })
}

pub(crate) async fn load_message(
    pool: &PgPool,
    id: &str,
) -> Result<Option<MessageRow>, sqlx::Error> {
    let sql = format!("SELECT {MESSAGE_COLUMNS} FROM messages WHERE id = $1");
    let row = sqlx::query(&sql).bind(id).fetch_optional(pool).await?;
    row.as_ref().map(message_row).transpose()
}

#[derive(Clone)]
struct MediaMeta {
    mime: String,
    name: Option<String>,
    size: i32,
}

async fn fetch_media_metas(
    pool: &PgPool,
    rows: &[MessageRow],
) -> Result<HashMap<String, MediaMeta>, sqlx::Error> {
    let mut unique: Vec<String> = Vec::new();
    for row in rows {
        let list: Vec<String> = match &row.media_ids {
            Some(ids) if !ids.is_empty() => ids.clone(),
            _ => row.media_id.iter().cloned().collect(),
        };
        for id in list {
            if !unique.contains(&id) {
                unique.push(id);
            }
        }
    }
    if unique.is_empty() {
        return Ok(HashMap::new());
    }
    let rows: Vec<(String, String, Option<String>, i32)> =
        sqlx::query_as("SELECT id, mime, name, size FROM media WHERE id = ANY($1::text[])")
            .bind(&unique)
            .fetch_all(pool)
            .await?;
    Ok(rows
        .into_iter()
        .map(|(id, mime, name, size)| (id, MediaMeta { mime, name, size }))
        .collect())
}

struct RowMedia {
    items: Vec<Value>,
    mime: Option<&'static str>,
    name: Option<String>,
    size: Option<i32>,
}

fn row_media(row: &MessageRow, metas: &HashMap<String, MediaMeta>) -> RowMedia {
    let list: Vec<String> = match &row.media_ids {
        Some(ids) if !ids.is_empty() => ids.clone(),
        _ => row.media_id.iter().cloned().collect(),
    };
    let mut items = Vec::new();
    let mut first_type: Option<&'static str> = None;
    let mut name: Option<String> = None;
    let mut size: Option<i32> = None;
    for id in list {
        let Some(meta) = metas.get(&id) else {
            continue;
        };
        let kind = if meta.mime.starts_with("video/") {
            "video"
        } else if meta.mime.starts_with("image/") {
            "image"
        } else {
            "file"
        };
        if first_type.is_none() {
            first_type = Some(kind);
            name = meta.name.clone();
            size = Some(meta.size);
        }
        items.push(json!({
            "url": media_url(Some(id)),
            "type": kind,
            "name": meta.name,
            "size": meta.size,
        }));
    }
    let mime = first_type.map(|kind| match kind {
        "video" => "video/",
        "image" => "image/",
        _ => "file/",
    });
    RowMedia {
        items,
        mime,
        name,
        size,
    }
}

fn media_kind(mime: &str) -> &'static str {
    if mime.starts_with("video/") {
        "video"
    } else if mime.starts_with("image/") {
        "image"
    } else {
        "file"
    }
}

fn parse_json_array(text: Option<&str>) -> Vec<Value> {
    match text.and_then(|value| serde_json::from_str::<Value>(value).ok()) {
        Some(Value::Array(items)) => items,
        _ => Vec::new(),
    }
}

fn shape_message(
    row: &MessageRow,
    media: &RowMedia,
    reactions: Value,
    reply_to: Value,
    reply_count: i64,
    pinned: bool,
) -> Value {
    let embeds = parse_json_array(row.embeds_text.as_deref());
    let components = parse_json_array(row.components_text.as_deref());
    let forwarded = row
        .forwarded_text
        .as_deref()
        .and_then(|value| serde_json::from_str::<Value>(value).ok())
        .unwrap_or(Value::Null);
    let webhook = match &row.webhook_name {
        Some(name) => json!({ "name": name, "avatarUrl": row.webhook_avatar_url }),
        None => Value::Null,
    };
    let media_type = row
        .media_id
        .as_ref()
        .map(|_| media.mime.map(media_kind).unwrap_or("file"));
    let attachments = if !media.items.is_empty() {
        media.items.clone()
    } else if let Some(media_id) = &row.media_id {
        let kind = media.mime.map(media_kind).unwrap_or("file");
        vec![json!({
            "url": media_url(Some(media_id.clone())),
            "type": kind,
            "name": media.name,
            "size": media.size,
        })]
    } else {
        Vec::new()
    };
    json!({
        "id": row.id,
        "channelId": row.channel_id,
        "authorId": row.author_id,
        "content": row.content,
        "createdAt": row.created_at,
        "editedAt": row.edited_at,
        "reactions": reactions,
        "replyTo": reply_to,
        "replyCount": reply_count,
        "pinned": pinned,
        "stickerId": row.sticker_id,
        "forumTitle": row.forum_title,
        "forumTags": row.forum_tags.clone().unwrap_or_default(),
        "forumLocked": row.forum_locked,
        "forumPinnedAt": row.forum_pinned_at,
        "attachments": attachments,
        "mediaUrl": media_url(row.media_id.clone()),
        "mediaType": media_type,
        "mediaName": media.name,
        "mediaSize": media.size,
        "embeds": embeds,
        "components": components,
        "webhook": webhook,
        "forwardedFrom": forwarded,
    })
}

async fn reactions_for(
    pool: &PgPool,
    ids: &[String],
) -> Result<HashMap<String, Value>, sqlx::Error> {
    let mut map: HashMap<String, Vec<(String, String)>> = HashMap::new();
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let rows: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT message_id, user_id, emoji FROM reactions WHERE message_id = ANY($1::text[])",
    )
    .bind(ids)
    .fetch_all(pool)
    .await?;
    for (message_id, user_id, emoji) in rows {
        map.entry(message_id).or_default().push((emoji, user_id));
    }
    let mut shaped = HashMap::new();
    for (message_id, entries) in map {
        let mut grouped: Map<String, Value> = Map::new();
        for (emoji, user_id) in entries {
            let list = grouped
                .entry(emoji)
                .or_insert_with(|| Value::Array(Vec::new()));
            if let Value::Array(items) = list {
                items.push(Value::String(user_id));
            }
        }
        shaped.insert(message_id, Value::Object(grouped));
    }
    Ok(shaped)
}

struct ReplyInfo {
    parents: HashMap<String, Value>,
    counts: HashMap<String, i64>,
    pinned: HashSet<String>,
}

impl ReplyInfo {
    fn reply_to(&self, row: &MessageRow) -> Value {
        match &row.parent_id {
            Some(parent_id) => self.parents.get(parent_id).cloned().unwrap_or(Value::Null),
            None => Value::Null,
        }
    }

    fn reply_count(&self, row: &MessageRow) -> i64 {
        self.counts.get(&row.id).copied().unwrap_or(0)
    }

    fn pinned(&self, row: &MessageRow) -> bool {
        self.pinned.contains(&row.id)
    }
}

async fn reply_info_for(pool: &PgPool, rows: &[MessageRow]) -> Result<ReplyInfo, sqlx::Error> {
    let ids: Vec<String> = rows.iter().map(|row| row.id.clone()).collect();
    let mut parent_ids: Vec<String> = Vec::new();
    for row in rows {
        if let Some(parent_id) = &row.parent_id {
            if !parent_id.is_empty() && !parent_ids.contains(parent_id) {
                parent_ids.push(parent_id.clone());
            }
        }
    }
    let mut parents = HashMap::new();
    if !parent_ids.is_empty() {
        let found: Vec<(String, String, Option<String>, Option<String>)> = sqlx::query_as(
            "SELECT m.id, m.content, m.sticker_id,
                    COALESCE(NULLIF(gm.nickname, ''), u.display_name) AS display_name
               FROM messages m
               JOIN users u ON u.id = m.author_id
               JOIN channels c ON c.id = m.channel_id
               LEFT JOIN guild_members gm
                 ON gm.guild_id = c.guild_id AND gm.user_id = m.author_id
              WHERE m.id = ANY($1::text[])",
        )
        .bind(&parent_ids)
        .fetch_all(pool)
        .await?;
        for (id, content, sticker_id, display_name) in found {
            let text = if content.is_empty() {
                if sticker_id.is_some() {
                    "Sticker".to_string()
                } else {
                    String::new()
                }
            } else {
                content
            };
            parents.insert(
                id.clone(),
                json!({
                    "id": id,
                    "authorName": display_name,
                    "content": truncate_utf16(&text, 80),
                }),
            );
        }
    }
    let mut counts = HashMap::new();
    let mut pinned = HashSet::new();
    if !ids.is_empty() {
        let meta: Vec<(String, i32, bool)> = sqlx::query_as(
            "SELECT m.id,
                    (SELECT count(*)::int FROM messages r WHERE r.parent_id = m.id) AS replies,
                    (p.message_id IS NOT NULL) AS pinned
               FROM messages m
               LEFT JOIN message_pins p ON p.message_id = m.id
              WHERE m.id = ANY($1::text[])",
        )
        .bind(&ids)
        .fetch_all(pool)
        .await?;
        for (id, replies, is_pinned) in meta {
            counts.insert(id.clone(), replies as i64);
            if is_pinned {
                pinned.insert(id);
            }
        }
    }
    Ok(ReplyInfo {
        parents,
        counts,
        pinned,
    })
}

pub(crate) async fn polls_for(
    pool: &PgPool,
    ids: &[String],
    viewer_id: &str,
    at: u64,
) -> Result<HashMap<String, Value>, sqlx::Error> {
    let mut map = HashMap::new();
    if ids.is_empty() {
        return Ok(map);
    }
    let rows: Vec<(String, String, Option<String>, Option<i64>)> = sqlx::query_as(
        "SELECT message_id, question, options::text, expires_at
           FROM polls WHERE message_id = ANY($1::text[])",
    )
    .bind(ids)
    .fetch_all(pool)
    .await?;
    if rows.is_empty() {
        return Ok(map);
    }
    let poll_ids: Vec<String> = rows.iter().map(|row| row.0.clone()).collect();
    let counts: Vec<(String, i32, i32)> = sqlx::query_as(
        "SELECT message_id, option_index, count(*)::int AS n
           FROM poll_votes WHERE message_id = ANY($1::text[])
          GROUP BY message_id, option_index",
    )
    .bind(&poll_ids)
    .fetch_all(pool)
    .await?;
    let mine: Vec<(String, i32)> = if viewer_id.is_empty() {
        Vec::new()
    } else {
        sqlx::query_as(
            "SELECT message_id, option_index FROM poll_votes
              WHERE message_id = ANY($1::text[]) AND user_id = $2",
        )
        .bind(&poll_ids)
        .bind(viewer_id)
        .fetch_all(pool)
        .await?
    };
    let mut count_map: HashMap<(String, i32), i64> = HashMap::new();
    for (message_id, index, n) in counts {
        count_map.insert((message_id, index), n as i64);
    }
    let mine_map: HashMap<String, i32> = mine.into_iter().collect();
    for (message_id, question, options_text, expires_at) in rows {
        let raw_options = match options_text
            .as_deref()
            .and_then(|value| serde_json::from_str::<Value>(value).ok())
        {
            Some(Value::Array(items)) => items,
            _ => Vec::new(),
        };
        let mut total_votes: i64 = 0;
        let options: Vec<Value> = raw_options
            .iter()
            .enumerate()
            .map(|(index, item)| {
                let votes = count_map
                    .get(&(message_id.clone(), index as i32))
                    .copied()
                    .unwrap_or(0);
                total_votes += votes;
                json!({ "text": js_string_exact(item), "votes": votes })
            })
            .collect();
        let expires = expires_at;
        let closed = expires.is_some_and(|value| value <= at as i64);
        map.insert(
            message_id.clone(),
            json!({
                "question": question,
                "options": options,
                "totalVotes": total_votes,
                "myVote": mine_map.get(&message_id).copied(),
                "expiresAt": expires,
                "closed": closed,
            }),
        );
    }
    Ok(map)
}

pub(crate) async fn shape_single(
    pool: &PgPool,
    row: &MessageRow,
    pinned_override: Option<bool>,
) -> Result<Value, sqlx::Error> {
    let rows = std::slice::from_ref(row);
    let metas = fetch_media_metas(pool, rows).await?;
    let ids = vec![row.id.clone()];
    let reactions = reactions_for(pool, &ids).await?;
    let info = reply_info_for(pool, rows).await?;
    let media = row_media(row, &metas);
    let pinned = pinned_override.unwrap_or_else(|| info.pinned(row));
    Ok(shape_message(
        row,
        &media,
        reactions.get(&row.id).cloned().unwrap_or_else(|| json!({})),
        info.reply_to(row),
        info.reply_count(row),
        pinned,
    ))
}

pub(crate) async fn shape_page(
    pool: &PgPool,
    rows: &[MessageRow],
    viewer_id: &str,
    at: u64,
) -> Result<Vec<Value>, sqlx::Error> {
    let metas = fetch_media_metas(pool, rows).await?;
    let ids: Vec<String> = rows.iter().map(|row| row.id.clone()).collect();
    let reactions = reactions_for(pool, &ids).await?;
    let info = reply_info_for(pool, rows).await?;
    let polls = polls_for(pool, &ids, viewer_id, at).await?;
    let mut messages = Vec::with_capacity(rows.len());
    for row in rows {
        let media = row_media(row, &metas);
        let mut message = shape_message(
            row,
            &media,
            reactions.get(&row.id).cloned().unwrap_or_else(|| json!({})),
            info.reply_to(row),
            info.reply_count(row),
            info.pinned(row),
        );
        if let Some(poll) = polls.get(&row.id) {
            if let Value::Object(map) = &mut message {
                map.insert("poll".to_string(), poll.clone());
            }
        }
        messages.push(message);
    }
    Ok(messages)
}

/// Newest page of one channel for `GET /api/bootstrap`, shaped like
/// `GET /api/channels/:channelId/messages`. Mirrors Node `shapeChannelPage`.
pub(crate) async fn initial_channel_page(
    pool: &PgPool,
    channel_id: &str,
    guild_id: &str,
    user_id: &str,
    limit: i64,
) -> Result<Value, sqlx::Error> {
    let sql = format!(
        "SELECT {MESSAGE_COLUMNS} FROM messages
          WHERE channel_id = $1 ORDER BY created_at DESC LIMIT $2"
    );
    let raw = sqlx::query(&sql)
        .bind(channel_id)
        .bind(limit)
        .fetch_all(pool)
        .await?;
    let mut rows: Vec<MessageRow> = raw.iter().map(message_row).collect::<Result<_, _>>()?;
    rows.reverse();
    let at = now_ms();
    let messages = shape_page(pool, &rows, user_id, at).await?;
    let channel = crate::access::Channel {
        id: channel_id.to_string(),
        guild_id: guild_id.to_string(),
        kind: "text".to_string(),
        slowmode_seconds: 0,
    };
    let flags = channel_flags(pool, &channel, user_id).await?;
    let mut out = Map::new();
    out.insert("channelId".to_string(), json!(channel_id));
    out.insert("messages".to_string(), Value::Array(messages));
    out.insert("hasMore".to_string(), json!(rows.len() as i64 == limit));
    if let Value::Object(map) = flags {
        for (key, value) in map {
            out.insert(key, value);
        }
    }
    Ok(Value::Object(out))
}

async fn channel_flags(
    pool: &PgPool,
    channel: &crate::access::Channel,
    user_id: &str,
) -> Result<Value, sqlx::Error> {
    let access = channel_access(pool, &channel.id, &channel.guild_id, user_id).await?;
    let allows = |permission: &str| {
        access
            .as_ref()
            .is_some_and(|value| channel_allows(value, permission))
    };
    let can_send = allows("sendMessages");
    let can_poll = can_send && allows("createPolls");
    let can_pin = allows("pinMessages");
    let can_manage = allows("manageMessages");
    Ok(json!({
        "canSend": can_send,
        "canCreatePolls": can_poll,
        "canPin": can_pin,
        "canManageMessages": can_manage,
    }))
}

async fn require_channel_permission(
    pool: &PgPool,
    channel: &crate::access::Channel,
    user_id: &str,
    permission: &str,
) -> Result<Access, Response> {
    match channel_access(pool, &channel.id, &channel.guild_id, user_id).await {
        Ok(Some(access)) if channel_allows(&access, permission) => Ok(access),
        Ok(Some(_)) => Err(error(
            StatusCode::FORBIDDEN,
            perms::denied(permission).unwrap_or("You cannot do that here."),
        )),
        Ok(None) => Err(error(
            StatusCode::FORBIDDEN,
            perms::denied(permission).unwrap_or("You cannot do that here."),
        )),
        Err(db_error) => Err(db_fail(db_error, "channel access")),
    }
}

pub(crate) fn mentions_everyone(content: &str) -> bool {
    let lower = content.to_ascii_lowercase();
    for token in ["@everyone", "@here"] {
        let mut from = 0;
        while let Some(found) = lower[from..].find(token) {
            let end = from + found + token.len();
            let next = lower[end..].chars().next();
            if next.is_none_or(|ch| !(ch.is_ascii_alphanumeric() || ch == '_')) {
                return true;
            }
            from = end;
        }
    }
    false
}

fn used_emoji_names(content: &str) -> Vec<String> {
    let chars: Vec<char> = content.chars().collect();
    let mut names: Vec<String> = Vec::new();
    let mut index = 0;
    while index < chars.len() {
        if chars[index] == ':' {
            let mut len = 0;
            while index + 1 + len < chars.len() && len < 24 {
                let ch = chars[index + 1 + len];
                if ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '_' {
                    len += 1;
                } else {
                    break;
                }
            }
            if len >= 2 && index + 1 + len < chars.len() && chars[index + 1 + len] == ':' {
                let name: String = chars[index + 1..index + 1 + len].iter().collect();
                if !names.contains(&name) {
                    names.push(name);
                }
                index += 1 + len + 1;
                continue;
            }
        }
        index += 1;
    }
    names
}

fn mention_handles(content: &str) -> Vec<String> {
    let chars: Vec<char> = content.chars().collect();
    let mut handles: Vec<String> = Vec::new();
    for index in 0..chars.len() {
        if chars[index] != '@' {
            continue;
        }
        let mut len = 0;
        while index + 1 + len < chars.len() && len < 32 {
            let ch = chars[index + 1 + len];
            if ch.is_ascii_alphanumeric() || matches!(ch, '_' | '.' | '-') {
                len += 1;
            } else {
                break;
            }
        }
        if len >= 2 {
            let handle: String = chars[index + 1..index + 1 + len]
                .iter()
                .collect::<String>()
                .to_lowercase();
            if handle != "everyone" && handle != "here" && !handles.contains(&handle) {
                handles.push(handle);
            }
        }
    }
    handles
}

pub(crate) fn valid_requested_id(value: &str) -> bool {
    (8..=64).contains(&value.len())
        && value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-')
}

pub(crate) async fn is_bot_account(pool: &PgPool, user_id: &str) -> Result<bool, sqlx::Error> {
    let row: Option<bool> = sqlx::query_scalar("SELECT is_bot FROM users WHERE id = $1")
        .bind(user_id)
        .fetch_optional(pool)
        .await?;
    Ok(row.unwrap_or(false))
}

/// Node `newMemberPause`: new members of a public server wait five seconds.
pub(crate) async fn new_member_pause(
    pool: &PgPool,
    channel: &crate::access::Channel,
    user_id: &str,
    is_bot: bool,
    at: u64,
) -> Result<bool, sqlx::Error> {
    if is_bot {
        return Ok(false);
    }
    let joined: Option<(i64, String, bool)> = sqlx::query_as(
        "SELECT gm.joined_at, gm.role, g.listed
           FROM guild_members gm JOIN guilds g ON g.id = gm.guild_id
          WHERE gm.guild_id = $1 AND gm.user_id = $2",
    )
    .bind(&channel.guild_id)
    .bind(user_id)
    .fetch_optional(pool)
    .await?;
    let Some((joined_at, role, listed)) = joined else {
        return Ok(false);
    };
    if !(listed && role == perms::ROLE_MEMBER && at as i64 - joined_at < 15 * 60_000) {
        return Ok(false);
    }
    Ok(!take_rate_limit(
        &format!("new-member:{user_id}:{}", channel.guild_id),
        1,
        5000,
        at,
    ))
}

/// GET `/api/channels/:channelId/messages`.
pub(crate) async fn list(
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
        Ok(Some(channel)) => channel,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Channel not found."),
        Err(db_error) => return db_fail(db_error, "channel lookup"),
    };
    let query = query.unwrap_or_default();
    let before = query_value(&query, "before")
        .map(|raw| number_from_string(&raw).unwrap_or(f64::NAN))
        .unwrap_or(f64::NAN);
    let limit_raw = query_value(&query, "limit")
        .map(|raw| number_from_string(&raw).unwrap_or(f64::NAN))
        .unwrap_or(f64::NAN);
    let limit_value = if limit_raw.is_nan() || limit_raw == 0.0 {
        50.0
    } else {
        limit_raw
    };
    let limit_f = limit_value.clamp(1.0, 100.0);
    let limit = limit_f as i64;
    let rows: Result<Vec<MessageRow>, sqlx::Error> = if before.is_finite() && before > 0.0 {
        let sql = format!(
            "SELECT {MESSAGE_COLUMNS} FROM messages
              WHERE channel_id = $1 AND created_at < $2::double precision
              ORDER BY created_at DESC LIMIT $3"
        );
        let raw = sqlx::query(&sql)
            .bind(&channel.id)
            .bind(before)
            .bind(limit)
            .fetch_all(&pool)
            .await;
        match raw {
            Ok(rows) => rows.iter().map(message_row).collect(),
            Err(db_error) => Err(db_error),
        }
    } else {
        let sql = format!(
            "SELECT {MESSAGE_COLUMNS} FROM messages
              WHERE channel_id = $1 ORDER BY created_at DESC LIMIT $2"
        );
        let raw = sqlx::query(&sql)
            .bind(&channel.id)
            .bind(limit)
            .fetch_all(&pool)
            .await;
        match raw {
            Ok(rows) => rows.iter().map(message_row).collect(),
            Err(db_error) => Err(db_error),
        }
    };
    let mut rows = match rows {
        Ok(rows) => rows,
        Err(db_error) => return db_fail(db_error, "message page"),
    };
    rows.reverse();
    let at = now_ms();
    let messages = match shape_page(&pool, &rows, &user_id, at).await {
        Ok(messages) => messages,
        Err(db_error) => return db_fail(db_error, "message shaping"),
    };
    let flags = match channel_flags(&pool, &channel, &user_id).await {
        Ok(flags) => flags,
        Err(db_error) => return db_fail(db_error, "channel flags"),
    };
    let has_more = rows.len() as i64 == limit;
    let mut out = Map::new();
    out.insert("messages".to_string(), Value::Array(messages));
    out.insert("hasMore".to_string(), json!(has_more));
    if let Value::Object(map) = flags {
        for (key, value) in map {
            out.insert(key, value);
        }
    }
    Json(Value::Object(out)).into_response()
}

/// GET `/api/channels/:channelId/access`.
pub(crate) async fn access(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(channel_id): Path<String>,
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
    match channel_flags(&pool, &channel, &user_id).await {
        Ok(flags) => Json(flags).into_response(),
        Err(db_error) => db_fail(db_error, "channel flags"),
    }
}

/// GET `/api/messages/:messageId/replies`.
pub(crate) async fn replies(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(message_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let row = match load_message(&pool, &message_id).await {
        Ok(Some(row)) => row,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Message not found."),
        Err(db_error) => return db_fail(db_error, "message lookup"),
    };
    match channel_for(&pool, &row.channel_id, &user_id).await {
        Ok(Some(_)) => {}
        Ok(None) => return error(StatusCode::NOT_FOUND, "Message not found."),
        Err(db_error) => return db_fail(db_error, "channel lookup"),
    }
    let sql = format!(
        "SELECT {MESSAGE_COLUMNS} FROM messages
          WHERE parent_id = $1 ORDER BY created_at ASC LIMIT 100"
    );
    let reply_rows: Result<Vec<MessageRow>, sqlx::Error> =
        match sqlx::query(&sql).bind(&row.id).fetch_all(&pool).await {
            Ok(rows) => rows.iter().map(message_row).collect(),
            Err(db_error) => Err(db_error),
        };
    let reply_rows = match reply_rows {
        Ok(rows) => rows,
        Err(db_error) => return db_fail(db_error, "reply lookup"),
    };
    let mut all_rows = Vec::with_capacity(reply_rows.len() + 1);
    all_rows.push(row);
    all_rows.extend(reply_rows.iter().cloned());
    let shaped = match shape_page(&pool, &all_rows, &user_id, now_ms()).await {
        Ok(shaped) => shaped,
        Err(db_error) => return db_fail(db_error, "reply shaping"),
    };
    let mut iter = shaped.into_iter();
    let parent = iter.next().unwrap_or(Value::Null);
    let replies: Vec<Value> = iter.collect();
    Json(json!({ "parent": parent, "replies": replies })).into_response()
}

/// POST `/api/channels/:channelId/messages`.
pub(crate) async fn send(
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
    if channel.kind != "text" && channel.kind != "forum" {
        return error(
            StatusCode::BAD_REQUEST,
            "You can only write in text or forum channels.",
        );
    }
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
    let reply_to_requested = js_trim(&js_string_value(body.get("replyTo"))).to_string();
    if channel.kind == "forum" && reply_to_requested.is_empty() {
        return error(StatusCode::BAD_REQUEST, "Open a forum post to reply.");
    }
    let content = message_text(body.get("content"));
    if js_len(&content) > MAX_MESSAGE {
        return error(StatusCode::BAD_REQUEST, "Message is too long.");
    }
    let raw_ids: Vec<Value> = match body.get("mediaIds") {
        Some(Value::Array(items)) => items.clone(),
        _ => match body.get("mediaId") {
            Some(value) if js_truthy(Some(value)) => vec![value.clone()],
            _ => Vec::new(),
        },
    };
    if raw_ids.len() > 5 {
        return error(StatusCode::BAD_REQUEST, "Send no more than five files.");
    }
    let mut media_ids: Vec<String> = Vec::new();
    for value in &raw_ids {
        let media_in = js_string_value(Some(value));
        if !is_uuid(&media_in) {
            return error(StatusCode::BAD_REQUEST, "That file is not valid.");
        }
        if media_ids.contains(&media_in) {
            continue;
        }
        let owned: Option<i32> =
            match sqlx::query_scalar("SELECT 1 FROM media WHERE id = $1 AND owner_id = $2")
                .bind(&media_in)
                .bind(&user_id)
                .fetch_optional(&pool)
                .await
            {
                Ok(value) => value,
                Err(db_error) => return db_fail(db_error, "media owner lookup"),
            };
        if owned.is_none() {
            return error(StatusCode::BAD_REQUEST, "That file is not yours.");
        }
        let media: Option<(String, String)> =
            match sqlx::query_as("SELECT mime, kind FROM media WHERE id = $1")
                .bind(&media_in)
                .fetch_optional(&pool)
                .await
            {
                Ok(value) => value,
                Err(db_error) => return db_fail(db_error, "media lookup"),
            };
        let (mime, kind) = media.unwrap_or_else(|| (String::new(), String::new()));
        let is_file = kind == "file";
        if !is_file && !mime.starts_with("image/") && !mime.starts_with("video/") {
            return error(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "That upload cannot go in a message.",
            );
        }
        media_ids.push(media_in);
    }
    let mut media_id = media_ids.first().cloned();
    let gif_in = js_trim(&js_string_value(body.get("gif"))).to_string();
    let sticker_in = js_trim(&js_string_value(body.get("stickerId"))).to_string();
    let mut sticker_id: Option<String> = None;
    if !sticker_in.is_empty() {
        if !is_uuid(&sticker_in) {
            return error(StatusCode::BAD_REQUEST, "That sticker is not valid.");
        }
        if channel.guild_id.is_empty() {
            return error(
                StatusCode::BAD_REQUEST,
                "Stickers only work in server channels.",
            );
        }
        if !content.is_empty() || !media_ids.is_empty() || !gif_in.is_empty() {
            return error(StatusCode::BAD_REQUEST, "Send a sticker on its own.");
        }
        let sticker: Option<(String, String)> = match sqlx::query_as(
            "SELECT id, media_id FROM guild_stickers WHERE id = $1 AND guild_id = $2",
        )
        .bind(&sticker_in)
        .bind(&channel.guild_id)
        .fetch_optional(&pool)
        .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "sticker lookup"),
        };
        let Some((found_id, sticker_media_id)) = sticker else {
            return error(
                StatusCode::BAD_REQUEST,
                "That sticker is not in this server.",
            );
        };
        sticker_id = Some(found_id);
        media_id = Some(sticker_media_id.clone());
        media_ids.push(sticker_media_id);
    }
    if content.is_empty() && media_id.is_none() && gif_in.is_empty() {
        return error(StatusCode::BAD_REQUEST, "Message is empty.");
    }
    let access = match require_channel_permission(&pool, &channel, &user_id, "sendMessages").await {
        Ok(access) => access,
        Err(response) => return response,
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
    if mentions_everyone(&content) && access.bits & MENTION_EVERYONE_BIT == 0 {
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
        &content,
        at,
    )
    .await
    {
        Ok(Some((status, message))) => return error(status, &message),
        Ok(None) => {}
        Err(db_error) => return db_fail(db_error, "automod check"),
    }
    if !take_rate_limit(&format!("msg:{user_id}"), 12, 10_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    // A slash command goes to the bot that registered it, not into chat. A
    // command with files, a sticker or a reply stays a normal message.
    if let Some((command_name, command_options)) = crate::bots::commands::parse_slash(&content) {
        if reply_to_requested.is_empty()
            && media_ids.is_empty()
            && gif_in.is_empty()
            && sticker_id.is_none()
        {
            match crate::bots::commands::invoke_for_message(
                &state,
                &pool,
                &channel,
                &user_id,
                &command_name,
                &command_options,
                at,
            )
            .await
            {
                Ok(Ok(None)) => {}
                Ok(Ok(Some(payload))) => {
                    return (StatusCode::ACCEPTED, Json(payload)).into_response()
                }
                Ok(Err((status, message))) => return error(status, &message),
                Err(db_error) => return db_fail(db_error, "bot slash command"),
            }
        }
    }

    let requested = js_string_value(body.get("id"));
    let id = if valid_requested_id(&requested) {
        requested
    } else {
        Uuid::new_v4().to_string()
    };
    let existing: Option<i32> = match sqlx::query_scalar("SELECT 1 FROM messages WHERE id = $1")
        .bind(&id)
        .fetch_optional(&pool)
        .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "message duplicate lookup"),
    };
    if existing.is_some() {
        return error(StatusCode::CONFLICT, "Message already sent.");
    }
    let mut parent_id: Option<String> = None;
    let mut parent_author_id: Option<String> = None;
    if !reply_to_requested.is_empty() {
        type ParentRow = (
            String,
            String,
            String,
            String,
            Option<String>,
            bool,
            Option<String>,
        );
        let parent: Option<ParentRow> = match sqlx::query_as(
            "SELECT id, channel_id, content, author_id, parent_id, forum_locked, sticker_id
               FROM messages WHERE id = $1",
        )
        .bind(&reply_to_requested)
        .fetch_optional(&pool)
        .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "parent lookup"),
        };
        let Some((
            parent_id_value,
            parent_channel,
            _parent_content,
            parent_author,
            parent_parent,
            parent_locked,
            _parent_sticker,
        )) = parent
        else {
            return error(
                StatusCode::BAD_REQUEST,
                "You can only reply to a message in this channel.",
            );
        };
        if parent_channel != channel.id {
            return error(
                StatusCode::BAD_REQUEST,
                "You can only reply to a message in this channel.",
            );
        }
        if channel.kind == "forum" {
            if parent_parent.is_some() {
                return error(
                    StatusCode::BAD_REQUEST,
                    "Replies go to a forum post, not another reply.",
                );
            }
            if parent_locked {
                return error(StatusCode::FORBIDDEN, "This forum post is locked.");
            }
        }
        parent_id = Some(parent_id_value);
        parent_author_id = Some(parent_author);
    }
    if !gif_in.is_empty() && media_id.is_none() && !is_gif_url(&gif_in) {
        return error(StatusCode::BAD_REQUEST, "That GIF link is not from Giphy.");
    }
    if channel.slowmode_seconds > 0 {
        let key = format!("slow:{user_id}:{}", channel.id);
        if !take_rate_limit(&key, 1, channel.slowmode_seconds as u64 * 1000, at) {
            let wait = rate_wait_seconds(&key, at);
            return error(
                StatusCode::TOO_MANY_REQUESTS,
                &format!("Slow mode: wait {wait} s."),
            );
        }
    }
    if !gif_in.is_empty() && media_id.is_none() {
        if !take_rate_limit(&format!("gifmsg:{user_id}"), 8, 60_000, at) {
            return error(
                StatusCode::TOO_MANY_REQUESTS,
                "Too many GIFs. Wait a moment.",
            );
        }
        let (mime, bytes) = match fetch_gif(&gif_in).await {
            Ok(value) => value,
            Err((status, message)) => return error(status, message),
        };
        let gif_id = Uuid::new_v4().to_string();
        let saved_at = now_ms();
        if let Err(db_error) =
            crate::media::save_gif_media(&pool, &gif_id, &user_id, &mime, &bytes, saved_at).await
        {
            tracing::error!(%db_error, "gif media save failed");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Something went wrong on the server.",
            );
        }
        media_ids.push(gif_id);
        media_id = media_ids.first().cloned();
    }
    let time = now_ms();
    if let Err(db_error) = sqlx::query(
        "INSERT INTO messages (id, channel_id, author_id, content, parent_id, created_at, media_id, media_ids, sticker_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
    )
    .bind(&id)
    .bind(&channel.id)
    .bind(&user_id)
    .bind(&content)
    .bind(&parent_id)
    .bind(time as i64)
    .bind(&media_id)
    .bind(&media_ids)
    .bind(&sticker_id)
    .execute(&pool)
    .await
    {
        return db_fail(db_error, "message insert");
    }
    crate::insights::bump_once(&pool, "first_message", &user_id, true).await;
    if let (Some(pid), Some(pauthor)) = (&parent_id, &parent_author_id) {
        if pauthor != &user_id {
            let view_ok = match channel_access(&pool, &channel.id, &channel.guild_id, pauthor).await
            {
                Ok(Some(access)) => access.bits & VIEW_CHANNEL_BIT != 0,
                _ => false,
            };
            let blocked = match is_blocked_either(&pool, pauthor, Some(&user_id)).await {
                Ok(value) => value,
                Err(db_error) => {
                    tracing::warn!(%db_error, "reply alert block lookup failed");
                    true
                }
            };
            if view_ok && !blocked {
                let alert_id = Uuid::new_v4().to_string();
                if let Err(db_error) = sqlx::query(
                    "INSERT INTO reply_alerts
                       (id, user_id, message_id, parent_id, channel_id, guild_id, author_id, created_at)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
                )
                .bind(&alert_id)
                .bind(pauthor)
                .bind(&id)
                .bind(pid)
                .bind(&channel.id)
                .bind(&channel.guild_id)
                .bind(&user_id)
                .bind(time as i64)
                .execute(&pool)
                .await
                {
                    tracing::warn!(%db_error, "reply alert insert failed");
                }
            }
        }
    }
    let emoji_names = used_emoji_names(&content);
    if !emoji_names.is_empty() {
        if let Err(db_error) = sqlx::query(
            "UPDATE guild_emojis SET uses = uses + 1
              WHERE guild_id = $1 AND name = ANY($2::text[])",
        )
        .bind(&channel.guild_id)
        .bind(&emoji_names)
        .execute(&pool)
        .await
        {
            tracing::warn!(%db_error, "emoji use count failed");
        }
    }
    if let Some(sid) = &sticker_id {
        if let Err(db_error) =
            sqlx::query("UPDATE guild_stickers SET uses = uses + 1 WHERE id = $1")
                .bind(sid)
                .execute(&pool)
                .await
        {
            tracing::warn!(%db_error, "sticker use count failed");
        }
    }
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
    let fresh = match load_message(&pool, &id).await {
        Ok(Some(row)) => row,
        Ok(None) => {
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Something went wrong on the server.",
            )
        }
        Err(db_error) => return db_fail(db_error, "message reload"),
    };
    let message = match shape_single(&pool, &fresh, Some(false)).await {
        Ok(message) => message,
        Err(db_error) => return db_fail(db_error, "message shaping"),
    };
    let author = match sqlx::query("SELECT * FROM users WHERE id = $1")
        .bind(&user_id)
        .fetch_optional(&pool)
        .await
    {
        Ok(Some(row)) => public_user(&row)
            .ok()
            .and_then(|user| serde_json::to_value(user).ok())
            .unwrap_or(Value::Null),
        Ok(None) => Value::Null,
        Err(db_error) => {
            tracing::warn!(%db_error, "message author lookup for broadcast failed");
            Value::Null
        }
    };
    let payload = json!({
        "type": "message:create",
        "message": &message,
        "author": author,
    });
    crate::realtime_bridge::broadcast_channel(
        &state,
        &channel.id,
        &channel.guild_id,
        payload,
        None,
    )
    .await;
    (StatusCode::CREATED, Json(json!({ "message": message }))).into_response()
}

/// Node `notificationLevel`: channel row wins over server row, expired rows
/// are ignored, and no active row means `all`.
async fn notification_level(
    pool: &PgPool,
    user_id: &str,
    guild_id: &str,
    channel_id: &str,
    at: i64,
) -> String {
    if user_id.is_empty() || guild_id.is_empty() {
        return "all".to_string();
    }
    let rows: Vec<(String, String, Option<i64>)> = sqlx::query_as(
        "SELECT channel_id, level, expires_at FROM notification_prefs
          WHERE user_id = $1 AND guild_id = $2",
    )
    .bind(user_id)
    .bind(guild_id)
    .fetch_all(pool)
    .await
    .unwrap_or_default();
    pick_notification_level(&rows, channel_id, at)
}

fn pick_notification_level(
    rows: &[(String, String, Option<i64>)],
    channel_id: &str,
    at: i64,
) -> String {
    let active = |expires_at: Option<i64>| expires_at.is_none_or(|value| value > at);
    if let Some((_, level, expires_at)) = rows.iter().find(|(id, _, _)| id == channel_id) {
        if active(*expires_at) {
            return level.clone();
        }
    }
    if let Some((_, level, expires_at)) = rows.iter().find(|(id, _, _)| id.is_empty()) {
        if active(*expires_at) {
            return level.clone();
        }
    }
    "all".to_string()
}

/// Node `deliverChannelMentions`: writes inbox mention rows and pushes to
/// mentioned people who have no open socket.
pub(crate) async fn deliver_mentions(
    state: &AppState,
    pool: &PgPool,
    channel: &crate::access::Channel,
    author_id: &str,
    message_id: &str,
    content: &str,
    at: i64,
) {
    let handles = mention_handles(content);
    if handles.is_empty() {
        return;
    }
    let author_name: String = match sqlx::query_as::<_, (String, String)>(
        "SELECT username, display_name FROM users WHERE id = $1",
    )
    .bind(author_id)
    .fetch_optional(pool)
    .await
    {
        Ok(Some((username, display_name))) => {
            if display_name.is_empty() {
                username
            } else {
                display_name
            }
        }
        _ => "Someone".to_string(),
    };
    let push_body = if content.is_empty() {
        "Sent a file.".to_string()
    } else {
        truncate_utf16(content, 80)
    };
    let candidates: Vec<String> = match sqlx::query_scalar(
        "SELECT u.id
           FROM guild_members gm
           JOIN users u ON u.id = gm.user_id
          WHERE gm.guild_id = $1
            AND (lower(u.username) = ANY($2)
              OR lower(COALESCE(gm.nickname, '')) = ANY($2)
              OR lower(u.display_name) = ANY($2))
            AND u.id <> $3
            AND NOT EXISTS (
              SELECT 1 FROM blocks b
               WHERE (b.blocker_id = u.id AND b.blocked_id = $3)
                  OR (b.blocker_id = $3 AND b.blocked_id = u.id)
            )",
    )
    .bind(&channel.guild_id)
    .bind(&handles)
    .bind(author_id)
    .fetch_all(pool)
    .await
    {
        Ok(ids) => ids,
        Err(db_error) => {
            tracing::warn!(%db_error, "mention candidates failed");
            return;
        }
    };
    for person in candidates {
        let can_view = match channel_access(pool, &channel.id, &channel.guild_id, &person).await {
            Ok(Some(access)) => access.bits & VIEW_CHANNEL_BIT != 0,
            _ => false,
        };
        if !can_view {
            continue;
        }
        let row_id = Uuid::new_v4().to_string();
        if let Err(db_error) = sqlx::query(
            "INSERT INTO mentions (id, user_id, message_id, channel_id, guild_id, author_id, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (id) DO NOTHING",
        )
        .bind(&row_id)
        .bind(&person)
        .bind(message_id)
        .bind(&channel.id)
        .bind(&channel.guild_id)
        .bind(author_id)
        .bind(at)
        .execute(pool)
        .await
        {
            tracing::warn!(%db_error, "mention row failed");
        }
        if notification_level(pool, &person, &channel.guild_id, &channel.id, at).await == "none" {
            continue;
        }
        if state.realtime_hub().has_sockets(&person) {
            continue;
        }
        let notice = crate::push::PushNotice {
            title: author_name.clone(),
            body: push_body.clone(),
            url: format!("/g/{}/{}", channel.guild_id, channel.id),
            tag: format!("mention-{message_id}"),
        };
        let pool = pool.clone();
        let target = person.clone();
        tokio::spawn(async move {
            let sent = crate::push::notify_user(&pool, &target, notice).await;
            tracing::info!(user_id = %target, sent, "mention push");
        });
    }
}

/// PATCH `/api/messages/:messageId`.
pub(crate) async fn edit(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(message_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let mut row = match load_message(&pool, &message_id).await {
        Ok(Some(row)) => row,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Message not found."),
        Err(db_error) => return db_fail(db_error, "message lookup"),
    };
    if row.author_id != user_id {
        return error(
            StatusCode::FORBIDDEN,
            "You can only edit your own messages.",
        );
    }
    let channel = match channel_for(&pool, &row.channel_id, &user_id).await {
        Ok(Some(channel)) => channel,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Message not found."),
        Err(db_error) => return db_fail(db_error, "channel lookup"),
    };
    let poll: Option<i32> = match sqlx::query_scalar("SELECT 1 FROM polls WHERE message_id = $1")
        .bind(&row.id)
        .fetch_optional(&pool)
        .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "poll lookup"),
    };
    if poll.is_some() {
        return error(StatusCode::BAD_REQUEST, "Polls cannot be edited.");
    }
    let access = match channel_access(&pool, &channel.id, &channel.guild_id, &user_id).await {
        Ok(Some(access)) if channel_allows(&access, "sendMessages") => access,
        Ok(_) => return error(StatusCode::FORBIDDEN, "You cannot send messages here."),
        Err(db_error) => return db_fail(db_error, "channel access"),
    };
    let at = now_ms();
    match member_timeout(&pool, &channel.guild_id, &user_id, at as i64).await {
        Ok(until) if until > at as i64 => {
            return error(StatusCode::FORBIDDEN, "You are timed out in this server.")
        }
        Ok(_) => {}
        Err(db_error) => return db_fail(db_error, "timeout lookup"),
    }
    if !channel.guild_id.is_empty() {
        match needs_screening(&pool, &channel.guild_id, &user_id).await {
            Ok(true) => {
                return error(
                    StatusCode::FORBIDDEN,
                    "Accept the server rules before editing messages.",
                )
            }
            Ok(false) => {}
            Err(db_error) => return db_fail(db_error, "screening lookup"),
        }
    }
    if channel.kind == "forum" {
        if let Some(parent_id) = &row.parent_id {
            let locked: Option<bool> =
                match sqlx::query_scalar("SELECT forum_locked FROM messages WHERE id = $1")
                    .bind(parent_id)
                    .fetch_optional(&pool)
                    .await
                {
                    Ok(value) => value,
                    Err(db_error) => return db_fail(db_error, "forum lock lookup"),
                };
            if locked.unwrap_or(false) {
                return error(StatusCode::FORBIDDEN, "This forum post is locked.");
            }
        }
    }
    let content = message_text(body.get("content"));
    if content.is_empty() {
        return error(StatusCode::BAD_REQUEST, "Message is empty.");
    }
    if js_len(&content) > MAX_MESSAGE {
        return error(StatusCode::BAD_REQUEST, "Message is too long.");
    }
    if mentions_everyone(&content) && access.bits & MENTION_EVERYONE_BIT == 0 {
        return error(
            StatusCode::FORBIDDEN,
            "You cannot ping everyone in this server.",
        );
    }
    let is_bot = match is_bot_account(&pool, &user_id).await {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "bot lookup"),
    };
    match enforce_automod(
        &state,
        &pool,
        &channel.guild_id,
        &channel.id,
        &user_id,
        is_bot,
        &content,
        at,
    )
    .await
    {
        Ok(Some((status, message))) => return error(status, &message),
        Ok(None) => {}
        Err(db_error) => return db_fail(db_error, "automod check"),
    }
    let edited = now_ms() as i64;
    if let Err(db_error) =
        sqlx::query("UPDATE messages SET content = $1, edited_at = $2 WHERE id = $3")
            .bind(&content)
            .bind(edited)
            .bind(&row.id)
            .execute(&pool)
            .await
    {
        return db_fail(db_error, "message edit");
    }
    row.content = content;
    row.edited_at = Some(edited);
    let message = match shape_single(&pool, &row, None).await {
        Ok(message) => message,
        Err(db_error) => return db_fail(db_error, "message shaping"),
    };
    crate::realtime_bridge::broadcast_channel(
        &state,
        &channel.id,
        &channel.guild_id,
        json!({ "type": "message:update", "message": &message }),
        None,
    )
    .await;
    Json(json!({ "message": message })).into_response()
}

struct Rank {
    role: String,
    top: i32,
}

async fn member_rank(
    pool: &PgPool,
    guild_id: &str,
    user_id: &str,
) -> Result<Option<Rank>, sqlx::Error> {
    let row: Option<(String, Option<i32>)> = sqlx::query_as(
        "SELECT gm.role,
                COALESCE((
                  SELECT MAX(r.position)
                    FROM guild_member_roles mr
                    JOIN guild_roles r ON r.id = mr.role_id AND r.guild_id = mr.guild_id
                   WHERE mr.guild_id = gm.guild_id AND mr.user_id = gm.user_id
                ), 0) AS top_role
           FROM guild_members gm
          WHERE gm.guild_id = $1 AND gm.user_id = $2",
    )
    .bind(guild_id)
    .bind(user_id)
    .fetch_optional(pool)
    .await?;
    Ok(row.map(|(role, top)| Rank {
        role,
        top: top.unwrap_or(0),
    }))
}

fn outranks(actor: &Rank, target: &Rank) -> bool {
    let base = |role: &str| match role {
        "owner" => 3,
        "admin" => 2,
        _ => 1,
    };
    let mine = base(&actor.role);
    let theirs = base(&target.role);
    if mine != theirs {
        return mine > theirs;
    }
    mine == 1 && actor.top > target.top
}

/// DELETE `/api/messages/:messageId`.
pub(crate) async fn delete(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(message_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let row = match load_message(&pool, &message_id).await {
        Ok(Some(row)) => row,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Message not found."),
        Err(db_error) => return db_fail(db_error, "message lookup"),
    };
    let channel = match channel_for(&pool, &row.channel_id, &user_id).await {
        Ok(Some(channel)) => channel,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Message not found."),
        Err(db_error) => return db_fail(db_error, "channel lookup"),
    };
    let is_own = row.author_id == user_id;
    if !is_own {
        let access = match channel_access(&pool, &channel.id, &channel.guild_id, &user_id).await {
            Ok(Some(access)) if channel_allows(&access, "manageMessages") => access,
            Ok(_) => return error(StatusCode::FORBIDDEN, "You cannot delete this message."),
            Err(db_error) => return db_fail(db_error, "channel access"),
        };
        if let Err(response) = require_admin_2fa(&pool, &channel.guild_id, &user_id, &access).await
        {
            return response;
        }
        let actor = match member_rank(&pool, &channel.guild_id, &user_id).await {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "actor rank lookup"),
        };
        let target = match member_rank(&pool, &channel.guild_id, &row.author_id).await {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "target rank lookup"),
        };
        if let Some(target) = target {
            let ranks_above = actor.as_ref().is_some_and(|actor| outranks(actor, &target));
            if !ranks_above {
                if target.role == "owner" {
                    return error(
                        StatusCode::FORBIDDEN,
                        "The owner’s messages cannot be deleted.",
                    );
                }
                return error(
                    StatusCode::FORBIDDEN,
                    "You cannot delete a message from someone with an equal or higher role.",
                );
            }
        }
    }
    if let Err(db_error) = sqlx::query("DELETE FROM messages WHERE id = $1")
        .bind(&row.id)
        .execute(&pool)
        .await
    {
        return db_fail(db_error, "message delete");
    }
    let latest_at: i64 = match sqlx::query_scalar(
        "SELECT COALESCE(max(created_at), 0) FROM messages WHERE channel_id = $1",
    )
    .bind(&row.channel_id)
    .fetch_one(&pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => {
            tracing::warn!(%db_error, "message delete latest lookup failed");
            0
        }
    };
    crate::realtime_bridge::broadcast_channel(
        &state,
        &row.channel_id,
        &channel.guild_id,
        json!({
            "type": "message:delete",
            "messageId": row.id,
            "channelId": row.channel_id,
            "latestAt": latest_at,
        }),
        None,
    )
    .await;
    Json(json!({ "ok": true })).into_response()
}

/// POST `/api/messages/:messageId/reactions`.
pub(crate) async fn react(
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
    if !take_rate_limit(&format!("react:{user_id}"), 60, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let row = match load_message(&pool, &message_id).await {
        Ok(Some(row)) => row,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Message not found."),
        Err(db_error) => return db_fail(db_error, "message lookup"),
    };
    let channel = match channel_for(&pool, &row.channel_id, &user_id).await {
        Ok(Some(channel)) => channel,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Message not found."),
        Err(db_error) => return db_fail(db_error, "channel lookup"),
    };
    match member_timeout(&pool, &channel.guild_id, &user_id, at as i64).await {
        Ok(until) if until > at as i64 => {
            return error(StatusCode::FORBIDDEN, "You are timed out in this server.")
        }
        Ok(_) => {}
        Err(db_error) => return db_fail(db_error, "timeout lookup"),
    }
    if !channel.guild_id.is_empty() {
        match needs_screening(&pool, &channel.guild_id, &user_id).await {
            Ok(true) => {
                return error(
                    StatusCode::FORBIDDEN,
                    "Accept the server rules before reacting.",
                )
            }
            Ok(false) => {}
            Err(db_error) => return db_fail(db_error, "screening lookup"),
        }
    }
    if let Err(response) =
        require_channel_permission(&pool, &channel, &user_id, "addReactions").await
    {
        return response;
    }
    let emoji = truncate_utf16(&js_string_value(body.get("emoji")), 8);
    if emoji.is_empty() {
        return error(StatusCode::BAD_REQUEST, "Pick an emoji.");
    }
    let existing: Option<i32> = match sqlx::query_scalar(
        "SELECT 1 FROM reactions WHERE message_id = $1 AND user_id = $2 AND emoji = $3",
    )
    .bind(&row.id)
    .bind(&user_id)
    .bind(&emoji)
    .fetch_optional(&pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "reaction lookup"),
    };
    let was_existing = existing.is_some();
    let changed = if was_existing {
        sqlx::query("DELETE FROM reactions WHERE message_id = $1 AND user_id = $2 AND emoji = $3")
            .bind(&row.id)
            .bind(&user_id)
            .bind(&emoji)
            .execute(&pool)
            .await
    } else {
        sqlx::query(
            "INSERT INTO reactions (message_id, user_id, emoji, created_at)
             VALUES ($1, $2, $3, $4)",
        )
        .bind(&row.id)
        .bind(&user_id)
        .bind(&emoji)
        .bind(at as i64)
        .execute(&pool)
        .await
    };
    if let Err(db_error) = changed {
        return db_fail(db_error, "reaction toggle");
    }
    let config: Option<(String, String)> = match sqlx::query_as(
        "SELECT r.id, r.name
           FROM reaction_roles rr
           JOIN guild_roles r ON r.id = rr.role_id AND r.guild_id = rr.guild_id
          WHERE rr.message_id = $1 AND rr.emoji = $2 AND rr.guild_id = $3",
    )
    .bind(&row.id)
    .bind(&emoji)
    .bind(&channel.guild_id)
    .fetch_optional(&pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "reaction role lookup"),
    };
    if let Some((role_id, _role_name)) = &config {
        let role_change = if was_existing {
            sqlx::query(
                "DELETE FROM guild_member_roles WHERE guild_id = $1 AND user_id = $2 AND role_id = $3",
            )
            .bind(&channel.guild_id)
            .bind(&user_id)
            .bind(role_id)
            .execute(&pool)
            .await
        } else {
            sqlx::query(
                "INSERT INTO guild_member_roles (guild_id, user_id, role_id)
                 VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
            )
            .bind(&channel.guild_id)
            .bind(&user_id)
            .bind(role_id)
            .execute(&pool)
            .await
        };
        if let Err(db_error) = role_change {
            return db_fail(db_error, "reaction role change");
        }
    }
    let message = match shape_single(&pool, &row, None).await {
        Ok(message) => message,
        Err(db_error) => return db_fail(db_error, "message shaping"),
    };
    crate::realtime_bridge::broadcast_channel(
        &state,
        &channel.id,
        &channel.guild_id,
        json!({ "type": "message:update", "message": &message }),
        None,
    )
    .await;
    if config.is_some() {
        crate::realtime_bridge::broadcast_guild(
            &state,
            &channel.guild_id,
            json!({
                "type": "guild:members",
                "guildId": channel.guild_id,
                "roleChange": true,
                "userId": user_id,
            }),
            None,
        )
        .await;
    }
    let role = match &config {
        Some((id, name)) => json!({ "id": id, "name": name }),
        None => Value::Null,
    };
    let granted = config.is_some() && !was_existing;
    Json(json!({ "message": message, "role": role, "granted": granted })).into_response()
}

type ReactionRoleRow = (String, String, String, String, String);

fn reaction_role_shape(row: &ReactionRoleRow) -> Value {
    json!({
        "messageId": row.0,
        "emoji": row.1,
        "roleId": row.2,
        "roleName": row.3,
        "roleColor": row.4,
    })
}

/// GET `/api/channels/:channelId/reaction-roles`.
pub(crate) async fn channel_reaction_roles(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(channel_id): Path<String>,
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
    let rows: Result<Vec<ReactionRoleRow>, sqlx::Error> = sqlx::query_as(
        "SELECT rr.message_id, rr.emoji, rr.role_id, r.name, r.color
               FROM reaction_roles rr
               JOIN guild_roles r ON r.id = rr.role_id
               JOIN messages m ON m.id = rr.message_id
              WHERE rr.guild_id = $1 AND m.channel_id = $2
              ORDER BY m.created_at ASC",
    )
    .bind(&channel.guild_id)
    .bind(&channel.id)
    .fetch_all(&pool)
    .await;
    let rows = match rows {
        Ok(rows) => rows,
        Err(db_error) => return db_fail(db_error, "reaction role list"),
    };
    let roles: Vec<Value> = rows.iter().map(reaction_role_shape).collect();
    Json(json!({ "roles": roles })).into_response()
}

/// GET `/api/messages/:messageId/reaction-roles`.
pub(crate) async fn message_reaction_roles(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(message_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let row = match load_message(&pool, &message_id).await {
        Ok(Some(row)) => row,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Message not found."),
        Err(db_error) => return db_fail(db_error, "message lookup"),
    };
    let channel = match channel_for(&pool, &row.channel_id, &user_id).await {
        Ok(Some(channel)) => channel,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Message not found."),
        Err(db_error) => return db_fail(db_error, "channel lookup"),
    };
    let rows: Result<Vec<ReactionRoleRow>, sqlx::Error> = sqlx::query_as(
        "SELECT rr.message_id, rr.emoji, rr.role_id, r.name, r.color
               FROM reaction_roles rr
               JOIN guild_roles r ON r.id = rr.role_id
              WHERE rr.message_id = $1 AND rr.guild_id = $2",
    )
    .bind(&row.id)
    .bind(&channel.guild_id)
    .fetch_all(&pool)
    .await;
    let rows = match rows {
        Ok(rows) => rows,
        Err(db_error) => return db_fail(db_error, "reaction role list"),
    };
    let roles: Vec<Value> = rows.iter().map(reaction_role_shape).collect();
    Json(json!({ "roles": roles })).into_response()
}

/// PUT `/api/messages/:messageId/reaction-roles`.
pub(crate) async fn set_reaction_role(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(message_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let row = match load_message(&pool, &message_id).await {
        Ok(Some(row)) => row,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Message not found."),
        Err(db_error) => return db_fail(db_error, "message lookup"),
    };
    let channel = match channel_for(&pool, &row.channel_id, &user_id).await {
        Ok(Some(channel)) => channel,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Message not found."),
        Err(db_error) => return db_fail(db_error, "channel lookup"),
    };
    if let Err(response) = require_guild(&pool, &channel.guild_id, &user_id, "manageRoles").await {
        return response;
    }
    let emoji = truncate_utf16(js_trim(&js_string_value(body.get("emoji"))), 8);
    if emoji.is_empty() {
        return error(StatusCode::BAD_REQUEST, "Pick an emoji.");
    }
    let role_id = js_string_value(body.get("roleId"));
    let role: Option<(String, String, String, i32, i32)> = match sqlx::query_as(
        "SELECT id, name, color, permissions, position
           FROM guild_roles WHERE id = $1 AND guild_id = $2",
    )
    .bind(&role_id)
    .bind(&channel.guild_id)
    .fetch_optional(&pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "role lookup"),
    };
    let Some((role_id, name, color, permissions, position)) = role else {
        return error(StatusCode::NOT_FOUND, "That role is not in this server.");
    };
    let saved = async {
        sqlx::query(
            "INSERT INTO reaction_roles (message_id, guild_id, emoji, role_id, created_at)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (message_id, emoji)
             DO UPDATE SET role_id = EXCLUDED.role_id, guild_id = EXCLUDED.guild_id",
        )
        .bind(&row.id)
        .bind(&channel.guild_id)
        .bind(&emoji)
        .bind(&role_id)
        .bind(now_ms() as i64)
        .execute(&pool)
        .await?;
        sqlx::query(
            "INSERT INTO reactions (message_id, user_id, emoji, created_at)
             VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
        )
        .bind(&row.id)
        .bind(&user_id)
        .bind(&emoji)
        .bind(now_ms() as i64)
        .execute(&pool)
        .await?;
        Ok::<(), sqlx::Error>(())
    }
    .await;
    if let Err(db_error) = saved {
        return db_fail(db_error, "reaction role save");
    }
    Json(json!({
        "ok": true,
        "role": {
            "id": role_id,
            "name": name,
            "color": color,
            "permissions": permissions,
            "position": position,
        },
    }))
    .into_response()
}

/// DELETE `/api/messages/:messageId/reaction-roles/:emoji`.
pub(crate) async fn delete_reaction_role(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((message_id, emoji)): Path<(String, String)>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let row = match load_message(&pool, &message_id).await {
        Ok(Some(row)) => row,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Message not found."),
        Err(db_error) => return db_fail(db_error, "message lookup"),
    };
    let channel = match channel_for(&pool, &row.channel_id, &user_id).await {
        Ok(Some(channel)) => channel,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Message not found."),
        Err(db_error) => return db_fail(db_error, "channel lookup"),
    };
    if let Err(response) = require_guild(&pool, &channel.guild_id, &user_id, "manageRoles").await {
        return response;
    }
    let emoji = truncate_utf16(&emoji, 8);
    if let Err(db_error) =
        sqlx::query("DELETE FROM reaction_roles WHERE message_id = $1 AND emoji = $2")
            .bind(&row.id)
            .bind(&emoji)
            .execute(&pool)
            .await
    {
        return db_fail(db_error, "reaction role delete");
    }
    Json(json!({ "ok": true })).into_response()
}

/// GET `/api/channels/:channelId/pins`.
pub(crate) async fn pins(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(channel_id): Path<String>,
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
    if channel.kind != "text" {
        return error(StatusCode::NOT_FOUND, "Channel not found.");
    }
    let sql = "SELECT m.id, m.channel_id, m.author_id, m.content, m.created_at, m.edited_at,
                m.media_id, m.media_ids, m.parent_id, m.forum_title, m.forum_tags,
                m.forum_locked, m.forum_pinned_at, m.sticker_id,
                m.embeds::text AS embeds_text, m.components::text AS components_text,
                m.webhook_name, m.webhook_avatar_url, m.forwarded_from::text AS forwarded_text,
                p.pinned_at,
                u.display_name AS author_display_name,
                u.avatar_color AS author_avatar_color,
                u.avatar_media_id AS author_avatar_media_id
           FROM message_pins p
           JOIN messages m ON m.id = p.message_id
           JOIN users u ON u.id = m.author_id
          WHERE p.channel_id = $1
          ORDER BY p.pinned_at DESC
          LIMIT $2";
    let raw_rows = match sqlx::query(sql)
        .bind(&channel.id)
        .bind(MAX_PINS)
        .fetch_all(&pool)
        .await
    {
        Ok(rows) => rows,
        Err(db_error) => return db_fail(db_error, "pin list"),
    };
    let mut extracted = Vec::new();
    for raw in &raw_rows {
        let message = match message_row(raw) {
            Ok(message) => message,
            Err(db_error) => return db_fail(db_error, "pin row"),
        };
        let pinned_at: i64 = match raw.try_get("pinned_at") {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "pin time"),
        };
        let author_display_name: String = match raw.try_get("author_display_name") {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "pin author name"),
        };
        let author_color: String = match raw.try_get("author_avatar_color") {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "pin author color"),
        };
        let author_avatar: Option<String> = match raw.try_get("author_avatar_media_id") {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "pin author avatar"),
        };
        extracted.push((
            message,
            pinned_at,
            author_display_name,
            author_color,
            author_avatar,
        ));
    }
    let messages: Vec<MessageRow> = extracted.iter().map(|entry| entry.0.clone()).collect();
    let metas = match fetch_media_metas(&pool, &messages).await {
        Ok(metas) => metas,
        Err(db_error) => return db_fail(db_error, "pin media"),
    };
    let mut pins: Vec<Value> = Vec::new();
    for (message, pinned_at, author_name, author_color, author_avatar) in extracted {
        let media = row_media(&message, &metas);
        let media_type = message
            .media_id
            .as_ref()
            .map(|_| media.mime.map(media_kind).unwrap_or("file"));
        pins.push(json!({
            "id": message.id,
            "channelId": message.channel_id,
            "authorId": message.author_id,
            "authorName": author_name,
            "authorColor": author_color,
            "authorAvatarUrl": media_url(author_avatar),
            "content": message.content,
            "createdAt": message.created_at,
            "pinnedAt": pinned_at,
            "mediaUrl": media_url(message.media_id.clone()),
            "mediaType": media_type,
            "mediaName": media.name,
            "mediaSize": media.size,
            "attachments": media.items,
        }));
    }
    Json(json!({ "pins": pins })).into_response()
}

/// PUT `/api/messages/:messageId/pin`.
pub(crate) async fn pin(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(message_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("pin:{user_id}"), 30, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let row = match load_message(&pool, &message_id).await {
        Ok(Some(row)) => row,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Message not found."),
        Err(db_error) => return db_fail(db_error, "message lookup"),
    };
    let channel = match channel_for(&pool, &row.channel_id, &user_id).await {
        Ok(Some(channel)) => channel,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Message not found."),
        Err(db_error) => return db_fail(db_error, "channel lookup"),
    };
    if channel.kind != "text" {
        return error(StatusCode::NOT_FOUND, "Message not found.");
    }
    if row.parent_id.is_some() {
        return error(
            StatusCode::BAD_REQUEST,
            "Pin a message in the channel, not a thread reply.",
        );
    }
    if let Err(response) =
        require_channel_permission(&pool, &channel, &user_id, "pinMessages").await
    {
        return response;
    }
    let existing: Option<i32> =
        match sqlx::query_scalar("SELECT 1 FROM message_pins WHERE message_id = $1")
            .bind(&row.id)
            .fetch_optional(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "pin lookup"),
        };
    if existing.is_none() {
        let count: i64 =
            match sqlx::query_scalar("SELECT count(*) FROM message_pins WHERE channel_id = $1")
                .bind(&channel.id)
                .fetch_one(&pool)
                .await
            {
                Ok(value) => value,
                Err(db_error) => return db_fail(db_error, "pin count"),
            };
        if count >= MAX_PINS {
            return error(
                StatusCode::BAD_REQUEST,
                "A channel can hold 50 pins. Remove one first.",
            );
        }
        if let Err(db_error) = sqlx::query(
            "INSERT INTO message_pins (message_id, channel_id, pinned_by, pinned_at)
             VALUES ($1, $2, $3, $4)",
        )
        .bind(&row.id)
        .bind(&channel.id)
        .bind(&user_id)
        .bind(at as i64)
        .execute(&pool)
        .await
        {
            return db_fail(db_error, "pin insert");
        }
        crate::realtime_bridge::broadcast_channel(
            &state,
            &channel.id,
            &channel.guild_id,
            json!({
                "type": "message:pin",
                "channelId": channel.id,
                "messageId": row.id,
                "pinned": true,
            }),
            None,
        )
        .await;
    }
    let message = match shape_single(&pool, &row, Some(true)).await {
        Ok(message) => message,
        Err(db_error) => return db_fail(db_error, "message shaping"),
    };
    Json(json!({ "message": message })).into_response()
}

/// DELETE `/api/messages/:messageId/pin`.
pub(crate) async fn unpin(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(message_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("pin:{user_id}"), 30, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let row = match load_message(&pool, &message_id).await {
        Ok(Some(row)) => row,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Message not found."),
        Err(db_error) => return db_fail(db_error, "message lookup"),
    };
    let channel = match channel_for(&pool, &row.channel_id, &user_id).await {
        Ok(Some(channel)) => channel,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Message not found."),
        Err(db_error) => return db_fail(db_error, "channel lookup"),
    };
    if channel.kind != "text" {
        return error(StatusCode::NOT_FOUND, "Message not found.");
    }
    if let Err(response) =
        require_channel_permission(&pool, &channel, &user_id, "pinMessages").await
    {
        return response;
    }
    let removed = match sqlx::query("DELETE FROM message_pins WHERE message_id = $1")
        .bind(&row.id)
        .execute(&pool)
        .await
    {
        Ok(result) => result.rows_affected(),
        Err(db_error) => return db_fail(db_error, "pin delete"),
    };
    if removed > 0 {
        crate::realtime_bridge::broadcast_channel(
            &state,
            &channel.id,
            &channel.guild_id,
            json!({
                "type": "message:pin",
                "channelId": channel.id,
                "messageId": row.id,
                "pinned": false,
            }),
            None,
        )
        .await;
    }
    Json(json!({ "ok": true })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn message_helper_rules_match_node() {
        assert!(valid_requested_id("abcdefgh"));
        assert!(valid_requested_id("A1-b2-c3-d4"));
        assert!(!valid_requested_id("short"));
        assert!(!valid_requested_id("abcdefgh!"));
        assert!(!valid_requested_id(&"a".repeat(65)));
        assert!(mentions_everyone("hi @everyone"));
        assert!(mentions_everyone("@here now"));
        assert!(mentions_everyone("hi @EVERYONE!"));
        assert!(!mentions_everyone("@everyone2"));
        assert!(!mentions_everyone("@here_x"));
        assert_eq!(
            used_emoji_names("hi :smile: and :smile: and :party_time: and :x: and ::ok:"),
            vec![
                "smile".to_string(),
                "party_time".to_string(),
                "ok".to_string()
            ]
        );
        assert_eq!(
            mention_handles("hi @Ada @ada @everyone @bob-1 and mail a@bc"),
            vec!["ada".to_string(), "bob-1".to_string(), "bc".to_string()]
        );
    }

    #[test]
    fn notification_level_channel_row_wins_and_expiry_falls_back() {
        let rows = vec![
            (String::new(), "none".to_string(), None),
            ("c1".to_string(), "mentions".to_string(), Some(200)),
            ("c2".to_string(), "none".to_string(), Some(50)),
        ];
        assert_eq!(pick_notification_level(&rows, "c1", 100), "mentions");
        // Expired channel row falls back to the server-level row.
        assert_eq!(pick_notification_level(&rows, "c1", 300), "none");
        assert_eq!(pick_notification_level(&rows, "c2", 100), "none");
        assert_eq!(pick_notification_level(&rows, "c3", 100), "none");
        let empty: Vec<(String, String, Option<i64>)> = Vec::new();
        assert_eq!(pick_notification_level(&empty, "c1", 100), "all");
    }

    #[test]
    fn rank_hierarchy_matches_node() {
        let rank = |role: &str, top: i32| Rank {
            role: role.to_string(),
            top,
        };
        assert!(outranks(&rank("owner", 0), &rank("admin", 500)));
        assert!(outranks(&rank("admin", 0), &rank("member", 500)));
        assert!(!outranks(&rank("admin", 500), &rank("admin", 0)));
        assert!(outranks(&rank("member", 110), &rank("member", 100)));
        assert!(!outranks(&rank("member", 100), &rank("member", 100)));
    }
}
