//! Direct messages, groups, friends, blocks, invites and missed calls,
//! ported from Node `dm.mjs`, `friends.mjs` and `routes/dms/*`. Message,
//! typing and read events go through the local Rust hub; voice rooms, call
//! signalling and push delivery stay in Node.

use crate::access::{is_blocked_either, signed_user};
use crate::account::media_url;
use crate::auth::{error, public_user, take_rate_limit, truncate_utf16};
use crate::gif::fetch_gif;
use crate::guild::db_fail;
use crate::media::{query_value, save_gif_media};
use crate::preferences::{is_uuid, js_number, number_from_string};
use crate::util::{js_len, js_string_value, js_trim, message_text, plain_text};
use crate::{now_ms, AppState};
use axum::extract::{Path, RawQuery, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::Engine as _;
use serde_json::{json, Map, Value};
use sqlx::{PgConnection, PgPool, Row};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

const GROUP_MAX: usize = 10;
const MAX_MESSAGE: usize = 4000;

#[derive(Debug, Clone)]
struct DmRow {
    id: String,
    user_a: Option<String>,
    user_b: Option<String>,
    is_group: bool,
    name: Option<String>,
    request_state: String,
    requested_by: Option<String>,
    requested_at: Option<i64>,
}

fn dm_from_row(row: &sqlx::postgres::PgRow) -> Result<DmRow, sqlx::Error> {
    Ok(DmRow {
        id: row.try_get("id")?,
        user_a: row.try_get("user_a")?,
        user_b: row.try_get("user_b")?,
        is_group: row.try_get("is_group")?,
        name: row.try_get("name")?,
        request_state: row.try_get("request_state")?,
        requested_by: row.try_get("requested_by")?,
        requested_at: row.try_get("requested_at")?,
    })
}

async fn dm_by_id(pool: &PgPool, id: &str) -> Result<Option<DmRow>, sqlx::Error> {
    let row = sqlx::query("SELECT * FROM dms WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await?;
    row.as_ref().map(dm_from_row).transpose()
}

async fn dm_for_user(
    pool: &PgPool,
    dm_id: &str,
    user_id: &str,
) -> Result<Option<DmRow>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT d.* FROM dms d
          WHERE d.id = $1
            AND (d.user_a = $2 OR d.user_b = $2
              OR EXISTS (SELECT 1 FROM dm_members m WHERE m.dm_id = d.id AND m.user_id = $2))",
    )
    .bind(dm_id)
    .bind(user_id)
    .fetch_optional(pool)
    .await?;
    row.as_ref().map(dm_from_row).transpose()
}

fn ordered_pair(a: &str, b: &str) -> (String, String) {
    if a < b {
        (a.to_string(), b.to_string())
    } else {
        (b.to_string(), a.to_string())
    }
}

async fn dm_between(pool: &PgPool, a: &str, b: &str) -> Result<Option<DmRow>, sqlx::Error> {
    let (user_a, user_b) = ordered_pair(a, b);
    let row =
        sqlx::query("SELECT * FROM dms WHERE user_a = $1 AND user_b = $2 AND is_group = FALSE")
            .bind(&user_a)
            .bind(&user_b)
            .fetch_optional(pool)
            .await?;
    row.as_ref().map(dm_from_row).transpose()
}

fn other_member(dm: &DmRow, user_id: &str) -> Option<String> {
    if dm.is_group {
        return None;
    }
    if dm.user_a.as_deref() == Some(user_id) {
        dm.user_b.clone()
    } else {
        dm.user_a.clone()
    }
}

async fn dm_member_ids(pool: &PgPool, dm_id: &str) -> Result<Vec<String>, sqlx::Error> {
    let rows: Vec<String> = sqlx::query_scalar(
        "SELECT user_id FROM dm_members WHERE dm_id = $1 ORDER BY joined_at, user_id",
    )
    .bind(dm_id)
    .fetch_all(pool)
    .await?;
    if !rows.is_empty() {
        return Ok(rows);
    }
    let Some(dm) = dm_by_id(pool, dm_id).await? else {
        return Ok(Vec::new());
    };
    Ok([dm.user_a, dm.user_b].into_iter().flatten().collect())
}

async fn open_dm(
    pool: &PgPool,
    a: &str,
    b: &str,
    requester: Option<&str>,
) -> Result<DmRow, sqlx::Error> {
    if let Some(existing) = dm_between(pool, a, b).await? {
        return Ok(existing);
    }
    let id = Uuid::new_v4().to_string();
    let (user_a, user_b) = ordered_pair(a, b);
    let at = now_ms() as i64;
    let request_state = if requester.is_some() {
        "pending"
    } else {
        "accepted"
    };
    let requested_at = requester.map(|_| at);
    sqlx::query(
        "INSERT INTO dms (id, user_a, user_b, is_group, name, created_at, request_state, requested_by, requested_at)
         VALUES ($1, $2, $3, FALSE, NULL, $4, $5, $6, $7)",
    )
    .bind(&id)
    .bind(&user_a)
    .bind(&user_b)
    .bind(at)
    .bind(request_state)
    .bind(requester)
    .bind(requested_at)
    .execute(pool)
    .await?;
    for member in [&user_a, &user_b] {
        sqlx::query(
            "INSERT INTO dm_members (dm_id, user_id, joined_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
        )
        .bind(&id)
        .bind(member)
        .bind(at)
        .execute(pool)
        .await?;
    }
    dm_by_id(pool, &id).await?.ok_or(sqlx::Error::RowNotFound)
}

async fn public_user_json(row: &sqlx::postgres::PgRow) -> Result<Value, sqlx::Error> {
    Ok(serde_json::to_value(public_user(row)?).unwrap_or(Value::Null))
}

async fn display_name_of(pool: &PgPool, user_id: &str) -> String {
    sqlx::query_scalar("SELECT display_name FROM users WHERE id = $1")
        .bind(user_id)
        .fetch_optional(pool)
        .await
        .ok()
        .flatten()
        .unwrap_or_default()
}

async fn user_json(pool: &PgPool, id: &str) -> Result<Option<Value>, sqlx::Error> {
    let row = sqlx::query("SELECT * FROM users WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await?;
    match row {
        Some(row) => Ok(Some(public_user_json(&row).await?)),
        None => Ok(None),
    }
}

async fn users_map(pool: &PgPool, ids: &[String]) -> Result<HashMap<String, Value>, sqlx::Error> {
    let mut unique: Vec<String> = Vec::new();
    for id in ids {
        if !unique.contains(id) {
            unique.push(id.clone());
        }
    }
    let mut map = HashMap::new();
    if unique.is_empty() {
        return Ok(map);
    }
    let rows = sqlx::query("SELECT * FROM users WHERE id = ANY($1::text[])")
        .bind(&unique)
        .fetch_all(pool)
        .await?;
    for row in rows {
        let id: String = row.try_get("id")?;
        map.insert(id, public_user_json(&row).await?);
    }
    Ok(map)
}

async fn dm_members_json(pool: &PgPool, dm: &DmRow) -> Result<Vec<Value>, sqlx::Error> {
    let rows = sqlx::query(
        "SELECT u.* FROM dm_members m
           JOIN users u ON u.id = m.user_id
          WHERE m.dm_id = $1
          ORDER BY m.joined_at, u.display_name",
    )
    .bind(&dm.id)
    .fetch_all(pool)
    .await?;
    if !rows.is_empty() {
        let mut members = Vec::with_capacity(rows.len());
        for row in rows {
            members.push(public_user_json(&row).await?);
        }
        return Ok(members);
    }
    let ids: Vec<String> = [dm.user_a.clone(), dm.user_b.clone()]
        .into_iter()
        .flatten()
        .collect();
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let rows = sqlx::query("SELECT * FROM users WHERE id = ANY($1::text[])")
        .bind(&ids)
        .fetch_all(pool)
        .await?;
    let mut members = Vec::with_capacity(rows.len());
    for row in rows {
        members.push(public_user_json(&row).await?);
    }
    Ok(members)
}

fn media_ids_of(media_id: Option<&String>, media_ids: Option<&Vec<String>>) -> Vec<String> {
    match media_ids {
        Some(ids) if !ids.is_empty() => ids.clone(),
        _ => media_id.cloned().into_iter().collect(),
    }
}

async fn media_map(pool: &PgPool, ids: &[String]) -> Result<HashMap<String, Value>, sqlx::Error> {
    let mut unique: Vec<String> = Vec::new();
    for id in ids {
        if !id.is_empty() && !unique.contains(id) {
            unique.push(id.clone());
        }
    }
    let mut map = HashMap::new();
    if unique.is_empty() {
        return Ok(map);
    }
    let rows: Vec<(String, String, Option<String>, i32)> =
        sqlx::query_as("SELECT id, mime, name, size FROM media WHERE id = ANY($1::text[])")
            .bind(&unique)
            .fetch_all(pool)
            .await?;
    for (id, mime, name, size) in rows {
        let kind = if mime.starts_with("video/") {
            "video"
        } else if mime.starts_with("image/") {
            "image"
        } else {
            "file"
        };
        map.insert(
            id.clone(),
            json!({
                "url": media_url(Some(id)),
                "type": kind,
                "name": name,
                "size": size,
            }),
        );
    }
    Ok(map)
}

fn media_items(ids: &[String], map: &HashMap<String, Value>) -> Vec<Value> {
    ids.iter().filter_map(|id| map.get(id).cloned()).collect()
}

struct DmMessageRow {
    id: String,
    dm_id: String,
    author_id: String,
    content: String,
    created_at: i64,
    edited_at: Option<i64>,
    media_id: Option<String>,
    media_ids: Option<Vec<String>>,
}

fn dm_message_from_row(row: &sqlx::postgres::PgRow) -> Result<DmMessageRow, sqlx::Error> {
    Ok(DmMessageRow {
        id: row.try_get("id")?,
        dm_id: row.try_get("dm_id")?,
        author_id: row.try_get("author_id")?,
        content: row.try_get("content")?,
        created_at: row.try_get("created_at")?,
        edited_at: row.try_get("edited_at")?,
        media_id: row.try_get("media_id")?,
        media_ids: row.try_get("media_ids")?,
    })
}

fn shape_dm_message(row: &DmMessageRow, items: Vec<Value>, author: Option<Value>) -> Value {
    let first = items.first().cloned().unwrap_or(Value::Null);
    json!({
        "id": row.id,
        "dmId": row.dm_id,
        "authorId": row.author_id,
        "author": author.unwrap_or(Value::Null),
        "content": row.content,
        "createdAt": row.created_at,
        "editedAt": row.edited_at,
        "attachments": items,
        "mediaUrl": first.get("url").cloned().unwrap_or(Value::Null),
        "mediaType": first.get("type").cloned().unwrap_or(Value::Null),
        "mediaName": first.get("name").cloned().unwrap_or(Value::Null),
        "mediaSize": first.get("size").cloned().unwrap_or(Value::Null),
    })
}

async fn dm_payload(pool: &PgPool, dm: &DmRow, viewer_id: &str) -> Result<Value, sqlx::Error> {
    let last_read: Option<i64> =
        sqlx::query_scalar("SELECT last_read_at FROM dm_reads WHERE dm_id = $1 AND user_id = $2")
            .bind(&dm.id)
            .bind(viewer_id)
            .fetch_optional(pool)
            .await?;
    let last_row =
        sqlx::query("SELECT * FROM dm_messages WHERE dm_id = $1 ORDER BY created_at DESC LIMIT 1")
            .bind(&dm.id)
            .fetch_optional(pool)
            .await?;
    let last = last_row.as_ref().map(dm_message_from_row).transpose()?;
    let unread: Option<i32> = sqlx::query_scalar(
        "SELECT COUNT(*)::int FROM dm_messages
          WHERE dm_id = $1 AND author_id <> $2
            AND created_at > COALESCE(
              (SELECT last_read_at FROM dm_reads WHERE dm_id = $1 AND user_id = $2), 0)",
    )
    .bind(&dm.id)
    .bind(viewer_id)
    .fetch_one(pool)
    .await?;
    let unread = i64::from(unread.unwrap_or(0));
    let last_read_at = last_read.unwrap_or(0);
    let last_message = match &last {
        Some(row) => {
            let ids = media_ids_of(row.media_id.as_ref(), row.media_ids.as_ref());
            let map = media_map(pool, &ids).await?;
            let author = user_json(pool, &row.author_id).await?;
            Some(shape_dm_message(row, media_items(&ids, &map), author))
        }
        None => None,
    };
    let pending = !dm.is_group && dm.request_state == "pending";
    let base = json!({
        "id": dm.id,
        "isGroup": dm.is_group,
        "name": if dm.is_group { json!(dm.name) } else { Value::Null },
        "lastReadAt": last_read_at,
        "requestState": if pending { "pending" } else { "accepted" },
        "requestedBy": if pending { json!(dm.requested_by) } else { Value::Null },
        "requestedAt": if pending { json!(dm.requested_at.filter(|value| *value != 0)) } else { Value::Null },
        "lastMessage": last_message,
    });
    if dm.is_group {
        let members = dm_members_json(pool, dm).await?;
        let mut map = match base {
            Value::Object(map) => map,
            _ => Map::new(),
        };
        map.insert("peer".to_string(), Value::Null);
        map.insert("members".to_string(), Value::Array(members));
        return Ok(json!({ "dm": Value::Object(map), "unread": unread }));
    }
    let peer_id = other_member(dm, viewer_id);
    let peer = match peer_id {
        Some(id) => user_json(pool, &id).await?.unwrap_or(Value::Null),
        None => Value::Null,
    };
    let mut map = match base {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    map.insert("peer".to_string(), peer);
    Ok(json!({
        "dm": Value::Object(map),
        "unread": if pending { 0 } else { unread },
    }))
}

async fn dm_list(pool: &PgPool, user_id: &str) -> Result<Vec<Value>, sqlx::Error> {
    let rows = sqlx::query(
        "SELECT d.id, d.is_group, d.name, d.request_state, d.requested_by, d.requested_at,
                p.id AS peer_id,
                COALESCE(r.last_read_at, 0) AS last_read_at,
                lm.id AS last_message_id, lm.author_id AS last_author_id,
                lm.content AS last_content, lm.created_at AS last_created_at,
                lm.edited_at AS last_edited_at, lm.media_id AS last_media_id,
                lm.media_ids AS last_media_ids,
                COALESCE(un.n, 0) AS unread
           FROM dms d
           LEFT JOIN users p ON NOT d.is_group
             AND p.id = CASE WHEN d.user_a = $1 THEN d.user_b ELSE d.user_a END
           LEFT JOIN dm_reads r ON r.dm_id = d.id AND r.user_id = $1
           LEFT JOIN LATERAL (
             SELECT m.id, m.author_id, m.content, m.created_at, m.edited_at, m.media_id, m.media_ids
               FROM dm_messages m WHERE m.dm_id = d.id ORDER BY m.created_at DESC LIMIT 1
           ) lm ON TRUE
           LEFT JOIN LATERAL (
             SELECT count(*)::int AS n FROM dm_messages m
              WHERE m.dm_id = d.id AND m.author_id <> $1 AND m.created_at > COALESCE(r.last_read_at, 0)
                AND (d.is_group OR d.request_state = 'accepted')
           ) un ON TRUE
          WHERE (EXISTS (SELECT 1 FROM dm_members m WHERE m.dm_id = d.id AND m.user_id = $1)
                 OR d.user_a = $1 OR d.user_b = $1)
            AND (d.is_group OR d.request_state = 'accepted' OR lm.id IS NOT NULL)
            AND (d.is_group OR (p.id IS NOT NULL AND NOT EXISTS (
              SELECT 1 FROM blocks b
               WHERE (b.blocker_id = $1 AND b.blocked_id = p.id)
                  OR (b.blocked_id = $1 AND b.blocker_id = p.id)
            )))
          ORDER BY COALESCE(lm.created_at, d.created_at) DESC
          LIMIT 100",
    )
    .bind(user_id)
    .fetch_all(pool)
    .await?;

    let mut peer_ids: Vec<String> = Vec::new();
    let mut author_ids: Vec<String> = Vec::new();
    let mut media_ids: Vec<String> = Vec::new();
    let mut group_ids: Vec<String> = Vec::new();
    let mut parsed_rows: Vec<DmListRow> = Vec::with_capacity(rows.len());
    for row in &rows {
        let is_group: bool = row.try_get("is_group")?;
        let dm_id: String = row.try_get("id")?;
        let peer_id: Option<String> = row.try_get("peer_id")?;
        let last_message_id: Option<String> = row.try_get("last_message_id")?;
        let last_author_id: Option<String> = row.try_get("last_author_id")?;
        let last_media_id: Option<String> = row.try_get("last_media_id")?;
        let last_media_ids: Option<Vec<String>> = row.try_get("last_media_ids")?;
        if let Some(id) = &peer_id {
            peer_ids.push(id.clone());
        }
        if let Some(id) = &last_author_id {
            author_ids.push(id.clone());
        }
        if last_message_id.is_some() {
            media_ids.extend(media_ids_of(
                last_media_id.as_ref(),
                last_media_ids.as_ref(),
            ));
        }
        if is_group {
            group_ids.push(dm_id.clone());
        }
        parsed_rows.push(DmListRow {
            dm_id,
            is_group,
            name: row.try_get("name")?,
            request_state: row.try_get("request_state")?,
            requested_by: row.try_get("requested_by")?,
            requested_at: row.try_get("requested_at")?,
            peer_id,
            last_read_at: row.try_get("last_read_at")?,
            last_message_id,
            last_author_id,
            last_content: row.try_get("last_content")?,
            last_created_at: row.try_get("last_created_at")?,
            last_edited_at: row.try_get("last_edited_at")?,
            last_media_id,
            last_media_ids,
            unread: i64::from(row.try_get::<i32, _>("unread")?),
        });
    }
    let peers = users_map(pool, &peer_ids).await?;
    let authors = users_map(pool, &author_ids).await?;
    let media = media_map(pool, &media_ids).await?;
    let mut group_members: HashMap<String, Vec<Value>> = HashMap::new();
    if !group_ids.is_empty() {
        let member_rows = sqlx::query(
            "SELECT m.dm_id, u.* FROM dm_members m
               JOIN users u ON u.id = m.user_id
              WHERE m.dm_id = ANY($1::text[])
              ORDER BY m.joined_at, u.display_name",
        )
        .bind(&group_ids)
        .fetch_all(pool)
        .await?;
        for row in member_rows {
            let dm_id: String = row.try_get("dm_id")?;
            let person = public_user_json(&row).await?;
            group_members.entry(dm_id).or_default().push(person);
        }
    }

    let mut entries = Vec::with_capacity(parsed_rows.len());
    for row in parsed_rows {
        let last_message = match &row.last_message_id {
            Some(last_id) => {
                let ids = media_ids_of(row.last_media_id.as_ref(), row.last_media_ids.as_ref());
                let message_row = DmMessageRow {
                    id: last_id.clone(),
                    dm_id: row.dm_id.clone(),
                    author_id: row.last_author_id.clone().unwrap_or_default(),
                    content: row.last_content.clone().unwrap_or_default(),
                    created_at: row.last_created_at.unwrap_or(0),
                    edited_at: row.last_edited_at,
                    media_id: row.last_media_id.clone(),
                    media_ids: row.last_media_ids.clone(),
                };
                let author = row
                    .last_author_id
                    .as_ref()
                    .and_then(|id| authors.get(id).cloned());
                Some(shape_dm_message(
                    &message_row,
                    media_items(&ids, &media),
                    author,
                ))
            }
            None => None,
        };
        let pending = !row.is_group && row.request_state == "pending";
        let base = json!({
            "id": row.dm_id,
            "isGroup": row.is_group,
            "name": if row.is_group { json!(row.name) } else { Value::Null },
            "lastReadAt": row.last_read_at,
            "requestState": if pending { "pending" } else { "accepted" },
            "requestedBy": if pending { json!(row.requested_by) } else { Value::Null },
            "requestedAt": if pending { json!(row.requested_at.filter(|value| *value != 0)) } else { Value::Null },
            "lastMessage": last_message,
        });
        let dm = if row.is_group {
            let mut map = match base {
                Value::Object(map) => map,
                _ => Map::new(),
            };
            map.insert("peer".to_string(), Value::Null);
            map.insert(
                "members".to_string(),
                Value::Array(group_members.get(&row.dm_id).cloned().unwrap_or_default()),
            );
            Value::Object(map)
        } else {
            let mut map = match base {
                Value::Object(map) => map,
                _ => Map::new(),
            };
            map.insert(
                "peer".to_string(),
                row.peer_id
                    .as_ref()
                    .and_then(|id| peers.get(id).cloned())
                    .unwrap_or(Value::Null),
            );
            Value::Object(map)
        };
        entries.push(json!({ "dm": dm, "unread": row.unread }));
    }
    Ok(entries)
}

struct DmListRow {
    dm_id: String,
    is_group: bool,
    name: Option<String>,
    request_state: String,
    requested_by: Option<String>,
    requested_at: Option<i64>,
    peer_id: Option<String>,
    last_read_at: i64,
    last_message_id: Option<String>,
    last_author_id: Option<String>,
    last_content: Option<String>,
    last_created_at: Option<i64>,
    last_edited_at: Option<i64>,
    last_media_id: Option<String>,
    last_media_ids: Option<Vec<String>>,
    unread: i64,
}

async fn recent_dm_messages(
    pool: &PgPool,
    dm_id: &str,
    before: f64,
    limit: i64,
) -> Result<Vec<Value>, sqlx::Error> {
    let rows = if before.is_finite() && before > 0.0 {
        sqlx::query(
            "SELECT * FROM dm_messages WHERE dm_id = $1 AND created_at < $2::double precision
              ORDER BY created_at DESC LIMIT $3",
        )
        .bind(dm_id)
        .bind(before)
        .bind(limit)
        .fetch_all(pool)
        .await?
    } else {
        sqlx::query("SELECT * FROM dm_messages WHERE dm_id = $1 ORDER BY created_at DESC LIMIT $2")
            .bind(dm_id)
            .bind(limit)
            .fetch_all(pool)
            .await?
    };
    let mut parsed: Vec<DmMessageRow> = Vec::with_capacity(rows.len());
    for row in &rows {
        parsed.push(dm_message_from_row(row)?);
    }
    parsed.reverse();
    let mut ids: Vec<String> = Vec::new();
    let mut author_ids: Vec<String> = Vec::new();
    for row in &parsed {
        ids.extend(media_ids_of(row.media_id.as_ref(), row.media_ids.as_ref()));
        author_ids.push(row.author_id.clone());
    }
    let media = media_map(pool, &ids).await?;
    let authors = users_map(pool, &author_ids).await?;
    Ok(parsed
        .into_iter()
        .map(|row| {
            let row_ids = media_ids_of(row.media_id.as_ref(), row.media_ids.as_ref());
            let author = authors.get(&row.author_id).cloned();
            shape_dm_message(&row, media_items(&row_ids, &media), author)
        })
        .collect())
}

fn are_friends_query(a: &str, b: &str) -> bool {
    a != b
}

async fn are_friends(pool: &PgPool, a: &str, b: &str) -> Result<bool, sqlx::Error> {
    if !are_friends_query(a, b) {
        return Ok(false);
    }
    let row: Option<(String,)> = sqlx::query_as(
        "SELECT status FROM friendships
          WHERE (requester_id = $1 AND addressee_id = $2)
             OR (requester_id = $2 AND addressee_id = $1)",
    )
    .bind(a)
    .bind(b)
    .fetch_optional(pool)
    .await?;
    Ok(row.is_some_and(|(status,)| status == "accepted"))
}

async fn relation_for(
    pool: &PgPool,
    viewer_id: &str,
    other_id: &str,
) -> Result<&'static str, sqlx::Error> {
    if viewer_id == other_id {
        return Ok("self");
    }
    let row: Option<(String, String)> = sqlx::query_as(
        "SELECT status, requester_id FROM friendships
          WHERE (requester_id = $1 AND addressee_id = $2)
             OR (requester_id = $2 AND addressee_id = $1)",
    )
    .bind(viewer_id)
    .bind(other_id)
    .fetch_optional(pool)
    .await?;
    Ok(match row {
        None => "none",
        Some((status, _)) if status == "accepted" => "friend",
        Some((_, requester)) if requester == viewer_id => "outgoing",
        Some(_) => "incoming",
    })
}

async fn lock_users(conn: &mut PgConnection, ids: &[String]) -> Result<(), sqlx::Error> {
    let mut unique: Vec<String> = ids
        .iter()
        .filter(|id| !id.is_empty())
        .cloned()
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    unique.sort();
    if unique.is_empty() {
        return Ok(());
    }
    sqlx::query("SELECT id FROM users WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE")
        .bind(&unique)
        .execute(conn)
        .await?;
    Ok(())
}

enum GroupError {
    NotFound(&'static str),
    Db(sqlx::Error),
}

impl From<sqlx::Error> for GroupError {
    fn from(error: sqlx::Error) -> Self {
        GroupError::Db(error)
    }
}

impl GroupError {
    fn into_response(self) -> Response {
        match self {
            GroupError::NotFound(message) => error(StatusCode::NOT_FOUND, message),
            GroupError::Db(db_error) => db_fail(db_error, "group query"),
        }
    }
}

struct GroupRemoval {
    gone: bool,
    remaining: Vec<String>,
}

async fn remove_group_member_tx(
    conn: &mut PgConnection,
    dm_id: &str,
    target_id: &str,
    require_user: Option<&str>,
    ignore_missing: bool,
) -> Result<Option<GroupRemoval>, GroupError> {
    let row: Option<(bool,)> = sqlx::query_as("SELECT is_group FROM dms WHERE id = $1 FOR UPDATE")
        .bind(dm_id)
        .fetch_optional(&mut *conn)
        .await?;
    let Some((is_group,)) = row.filter(|(is_group,)| *is_group) else {
        if ignore_missing {
            return Ok(None);
        }
        return Err(GroupError::NotFound("Conversation not found."));
    };
    let _ = is_group;
    let ids: Vec<String> = sqlx::query_scalar(
        "SELECT user_id FROM dm_members WHERE dm_id = $1 ORDER BY joined_at, user_id",
    )
    .bind(dm_id)
    .fetch_all(&mut *conn)
    .await?;
    if let Some(required) = require_user {
        if !ids.iter().any(|id| id == required) {
            return Err(GroupError::NotFound("Conversation not found."));
        }
    }
    if !ids.iter().any(|id| id == target_id) {
        if ignore_missing {
            return Ok(None);
        }
        return Err(GroupError::NotFound("They are not in this group."));
    }
    let remaining: Vec<String> = ids.into_iter().filter(|id| id != target_id).collect();
    sqlx::query("DELETE FROM dm_members WHERE dm_id = $1 AND user_id = $2")
        .bind(dm_id)
        .bind(target_id)
        .execute(&mut *conn)
        .await?;
    sqlx::query("DELETE FROM dm_reads WHERE dm_id = $1 AND user_id = $2")
        .bind(dm_id)
        .bind(target_id)
        .execute(&mut *conn)
        .await?;
    let gone = remaining.len() < 2;
    if gone {
        sqlx::query("DELETE FROM dms WHERE id = $1")
            .bind(dm_id)
            .execute(&mut *conn)
            .await?;
    }
    Ok(Some(GroupRemoval { gone, remaining }))
}

enum JoinError {
    Http(StatusCode, &'static str),
    Db(sqlx::Error),
}

impl From<sqlx::Error> for JoinError {
    fn from(error: sqlx::Error) -> Self {
        JoinError::Db(error)
    }
}

impl JoinError {
    fn into_response(self) -> Response {
        match self {
            JoinError::Http(status, message) => error(status, message),
            JoinError::Db(db_error) => db_fail(db_error, "group join"),
        }
    }
}

async fn accept_group_join(
    conn: &mut PgConnection,
    dm_id: &str,
    user_id: &str,
) -> Result<bool, JoinError> {
    let row: Option<(bool,)> = sqlx::query_as("SELECT is_group FROM dms WHERE id = $1 FOR UPDATE")
        .bind(dm_id)
        .fetch_optional(&mut *conn)
        .await?;
    if !row.is_some_and(|(is_group,)| is_group) {
        return Err(JoinError::Http(
            StatusCode::NOT_FOUND,
            "That group is gone.",
        ));
    }
    let ids: Vec<String> = sqlx::query_scalar(
        "SELECT user_id FROM dm_members WHERE dm_id = $1 ORDER BY joined_at, user_id",
    )
    .bind(dm_id)
    .fetch_all(&mut *conn)
    .await?;
    sqlx::query("DELETE FROM dm_group_invites WHERE dm_id = $1 AND invitee_id = $2")
        .bind(dm_id)
        .bind(user_id)
        .execute(&mut *conn)
        .await?;
    if ids.iter().any(|id| id == user_id) {
        return Ok(false);
    }
    if ids.len() >= GROUP_MAX {
        return Err(JoinError::Http(StatusCode::CONFLICT, "That group is full."));
    }
    if !ids.is_empty() {
        let blocked: Option<i32> = sqlx::query_scalar(
            "SELECT 1 FROM blocks
              WHERE (blocker_id = $1 AND blocked_id = ANY($2::text[]))
                 OR (blocked_id = $1 AND blocker_id = ANY($2::text[]))
              LIMIT 1",
        )
        .bind(user_id)
        .bind(&ids)
        .fetch_optional(&mut *conn)
        .await?;
        if blocked.is_some() {
            return Err(JoinError::Http(
                StatusCode::FORBIDDEN,
                "You cannot join this group.",
            ));
        }
    }
    let at = now_ms() as i64;
    sqlx::query(
        "INSERT INTO dm_members (dm_id, user_id, joined_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
    )
    .bind(dm_id)
    .bind(user_id)
    .bind(at)
    .execute(&mut *conn)
    .await?;
    sqlx::query(
        "INSERT INTO dm_reads (dm_id, user_id, last_read_at) VALUES ($1, $2, $3)
         ON CONFLICT (dm_id, user_id) DO NOTHING",
    )
    .bind(dm_id)
    .bind(user_id)
    .bind(at)
    .execute(&mut *conn)
    .await?;
    Ok(true)
}

/* -------------------------------------------------------------- social */

/// GET `/api/friends`.
pub(crate) async fn friends(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let ids: Vec<String> = match sqlx::query_scalar(
        "SELECT CASE WHEN requester_id = $1 THEN addressee_id ELSE requester_id END AS id
           FROM friendships
          WHERE status = 'accepted' AND (requester_id = $1 OR addressee_id = $1)",
    )
    .bind(&user_id)
    .fetch_all(&pool)
    .await
    {
        Ok(rows) => rows,
        Err(db_error) => return db_fail(db_error, "friend list"),
    };
    let friend_rows = if ids.is_empty() {
        Vec::new()
    } else {
        match sqlx::query("SELECT * FROM users WHERE id = ANY($1::text[]) ORDER BY display_name")
            .bind(&ids)
            .fetch_all(&pool)
            .await
        {
            Ok(rows) => rows,
            Err(db_error) => return db_fail(db_error, "friend rows"),
        }
    };
    let mut friend_list = Vec::with_capacity(friend_rows.len());
    for row in &friend_rows {
        match public_user_json(row).await {
            Ok(value) => friend_list.push(value),
            Err(db_error) => return db_fail(db_error, "friend shape"),
        }
    }
    let incoming_rows = match sqlx::query(
        "SELECT f.created_at AS requested_at, u.*
           FROM friendships f JOIN users u ON u.id = f.requester_id
          WHERE f.addressee_id = $1 AND f.status = 'pending'
          ORDER BY f.created_at DESC",
    )
    .bind(&user_id)
    .fetch_all(&pool)
    .await
    {
        Ok(rows) => rows,
        Err(db_error) => return db_fail(db_error, "incoming requests"),
    };
    let outgoing_rows = match sqlx::query(
        "SELECT f.created_at AS requested_at, u.*
           FROM friendships f JOIN users u ON u.id = f.addressee_id
          WHERE f.requester_id = $1 AND f.status = 'pending'
          ORDER BY f.created_at DESC",
    )
    .bind(&user_id)
    .fetch_all(&pool)
    .await
    {
        Ok(rows) => rows,
        Err(db_error) => return db_fail(db_error, "outgoing requests"),
    };
    let mut incoming = Vec::new();
    for row in &incoming_rows {
        let at: i64 = match row.try_get("requested_at") {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "incoming time"),
        };
        let user = match public_user_json(row).await {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "incoming user"),
        };
        incoming.push(json!({ "user": user, "at": at }));
    }
    let mut outgoing = Vec::new();
    for row in &outgoing_rows {
        let at: i64 = match row.try_get("requested_at") {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "outgoing time"),
        };
        let user = match public_user_json(row).await {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "outgoing user"),
        };
        outgoing.push(json!({ "user": user, "at": at }));
    }
    Json(json!({ "friends": friend_list, "incoming": incoming, "outgoing": outgoing }))
        .into_response()
}

/// GET `/api/blocks`.
pub(crate) async fn blocks(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let rows = match sqlx::query(
        "SELECT b.created_at AS blocked_at, u.*
           FROM blocks b JOIN users u ON u.id = b.blocked_id
          WHERE b.blocker_id = $1
          ORDER BY b.created_at DESC",
    )
    .bind(&user_id)
    .fetch_all(&pool)
    .await
    {
        Ok(rows) => rows,
        Err(db_error) => return db_fail(db_error, "block list"),
    };
    let mut blocked = Vec::with_capacity(rows.len());
    for row in &rows {
        let at: i64 = match row.try_get("blocked_at") {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "block time"),
        };
        let user = match public_user_json(row).await {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "block user"),
        };
        blocked.push(json!({ "user": user, "at": at }));
    }
    Json(json!({ "blocked": blocked })).into_response()
}

/// POST `/api/blocks/:userId`.
pub(crate) async fn block_user(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(target_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if target_id.is_empty() {
        return error(StatusCode::BAD_REQUEST, "Pick someone.");
    }
    if target_id == user_id {
        return error(StatusCode::BAD_REQUEST, "You cannot block yourself.");
    }
    let exists: Option<String> = match sqlx::query_scalar("SELECT id FROM users WHERE id = $1")
        .bind(&target_id)
        .fetch_optional(&pool)
        .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "block target lookup"),
    };
    if exists.is_none() {
        return error(StatusCode::NOT_FOUND, "No such person.");
    }
    let at = now_ms() as i64;
    let mut outcomes: Vec<(String, GroupRemoval)> = Vec::new();
    let done: Result<(), sqlx::Error> = async {
        let mut tx = pool.begin().await?;
        lock_users(&mut tx, &[user_id.clone(), target_id.clone()]).await?;
        sqlx::query(
            "INSERT INTO blocks (blocker_id, blocked_id, created_at) VALUES ($1, $2, $3)
             ON CONFLICT DO NOTHING",
        )
        .bind(&user_id)
        .bind(&target_id)
        .bind(at)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "DELETE FROM friendships
              WHERE (requester_id = $1 AND addressee_id = $2)
                 OR (requester_id = $2 AND addressee_id = $1)",
        )
        .bind(&user_id)
        .bind(&target_id)
        .execute(&mut *tx)
        .await?;
        let groups: Vec<String> = sqlx::query_scalar(
            "SELECT d.id FROM dms d
              WHERE d.is_group = TRUE
                AND EXISTS (SELECT 1 FROM dm_members m WHERE m.dm_id = d.id AND m.user_id = $1)
              ORDER BY d.id",
        )
        .bind(&user_id)
        .fetch_all(&mut *tx)
        .await?;
        for group_id in groups {
            if let Some(outcome) =
                remove_group_member_tx(&mut tx, &group_id, &target_id, None, true)
                    .await
                    .map_err(|group_error| match group_error {
                        GroupError::Db(db_error) => db_error,
                        GroupError::NotFound(_) => sqlx::Error::RowNotFound,
                    })?
            {
                outcomes.push((group_id, outcome));
            }
        }
        tx.commit().await?;
        Ok(())
    }
    .await;
    if let Err(db_error) = done {
        return db_fail(db_error, "block transaction");
    }
    for (dm_id, outcome) in &outcomes {
        publish_group_removal(&state, &pool, dm_id, &target_id, outcome).await;
    }
    // A block must stop a call that is already ringing or open, not only
    // future messages.
    let call: Result<Option<String>, sqlx::Error> = sqlx::query_scalar(
        "SELECT id FROM dms
          WHERE is_group = FALSE
            AND ((user_a = $1 AND user_b = $2) OR (user_a = $2 AND user_b = $1))",
    )
    .bind(&user_id)
    .bind(&target_id)
    .fetch_optional(&pool)
    .await;
    let call = match call {
        Ok(call) => call,
        Err(db_error) => return db_fail(db_error, "block call lookup"),
    };
    if let Some(call_id) = call {
        let seats = vec![user_id.clone(), target_id.clone()];
        crate::realtime_bridge::clear_dm_voice(&state, &call_id, &seats).await;
        for id in [&user_id, &target_id] {
            crate::realtime_bridge::send_to_user(
                &state,
                id,
                &json!({ "type": "dm:call-end", "dmId": call_id }),
            );
        }
    }
    let me = user_json(&pool, &user_id)
        .await
        .ok()
        .flatten()
        .unwrap_or(Value::Null);
    crate::realtime_bridge::send_to_user(
        &state,
        &user_id,
        &json!({ "type": "friend:remove", "user": me, "peer": me }),
    );
    Json(json!({ "ok": true })).into_response()
}

/// DELETE `/api/blocks/:userId`.
pub(crate) async fn unblock_user(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(target_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Err(db_error) =
        sqlx::query("DELETE FROM blocks WHERE blocker_id = $1 AND blocked_id = $2")
            .bind(&user_id)
            .bind(&target_id)
            .execute(&pool)
            .await
    {
        return db_fail(db_error, "block delete");
    }
    Json(json!({ "ok": true })).into_response()
}

/// POST `/api/friends/request`.
pub(crate) async fn friend_request(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("friend:{user_id}"), 30, 60 * 60_000, at) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many requests. Try again later.",
        );
    }
    let username = js_trim(&js_string_value(body.get("username")))
        .to_lowercase()
        .to_string();
    if username.is_empty() {
        return error(StatusCode::BAD_REQUEST, "Type a username.");
    }
    let target = match sqlx::query("SELECT * FROM users WHERE username = $1")
        .bind(&username)
        .fetch_optional(&pool)
        .await
    {
        Ok(Some(row)) => row,
        Ok(None) => return error(StatusCode::NOT_FOUND, "No one has that username."),
        Err(db_error) => return db_fail(db_error, "friend target lookup"),
    };
    let target_id: String = match target.try_get("id") {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "friend target id"),
    };
    if target_id == user_id {
        return error(StatusCode::BAD_REQUEST, "That is you.");
    }
    match is_blocked_either(&pool, &user_id, Some(&target_id)).await {
        Ok(true) => {
            return error(
                StatusCode::FORBIDDEN,
                "You cannot send a request to this person.",
            )
        }
        Ok(false) => {}
        Err(db_error) => return db_fail(db_error, "friend block lookup"),
    }
    let existing: Option<(String, String)> = match sqlx::query_as(
        "SELECT status, requester_id FROM friendships
          WHERE (requester_id = $1 AND addressee_id = $2)
             OR (requester_id = $2 AND addressee_id = $1)",
    )
    .bind(&user_id)
    .bind(&target_id)
    .fetch_optional(&pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "friend existing lookup"),
    };
    if let Some((status, requester_id)) = existing {
        if status == "accepted" {
            return error(StatusCode::CONFLICT, "You are already friends.");
        }
        if requester_id == user_id {
            return error(StatusCode::CONFLICT, "You already asked.");
        }
        return error(
            StatusCode::CONFLICT,
            "They asked you first. Accept it in your friend list.",
        );
    }
    if let Err(db_error) = sqlx::query(
        "INSERT INTO friendships (id, requester_id, addressee_id, status, created_at)
         VALUES ($1, $2, $3, 'pending', $4)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&user_id)
    .bind(&target_id)
    .bind(at as i64)
    .execute(&pool)
    .await
    {
        return db_fail(db_error, "friend request insert");
    }
    let user = match public_user_json(&target).await {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "friend target shape"),
    };
    (
        StatusCode::CREATED,
        Json(json!({ "user": user, "request": { "user": user } })),
    )
        .into_response()
}

/// POST `/api/friends/accept`.
pub(crate) async fn friend_accept(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let target_id = js_string_value(body.get("userId"));
    let row: Option<(String,)> = match sqlx::query_as(
        "SELECT id FROM friendships
          WHERE requester_id = $1 AND addressee_id = $2 AND status = 'pending'",
    )
    .bind(&target_id)
    .bind(&user_id)
    .fetch_optional(&pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "friend accept lookup"),
    };
    let Some((id,)) = row else {
        return error(StatusCode::NOT_FOUND, "That request is gone.");
    };
    if let Err(db_error) = sqlx::query("UPDATE friendships SET status = 'accepted' WHERE id = $1")
        .bind(&id)
        .execute(&pool)
        .await
    {
        return db_fail(db_error, "friend accept update");
    }
    let friend = match user_json(&pool, &target_id).await {
        Ok(value) => value.unwrap_or(Value::Null),
        Err(db_error) => return db_fail(db_error, "friend accept user"),
    };
    Json(json!({ "ok": true, "friend": friend })).into_response()
}

/// POST `/api/friends/decline`.
pub(crate) async fn friend_decline(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let target_id = js_string_value(body.get("userId"));
    let result = sqlx::query(
        "DELETE FROM friendships
          WHERE requester_id = $1 AND addressee_id = $2 AND status = 'pending'",
    )
    .bind(&target_id)
    .bind(&user_id)
    .execute(&pool)
    .await;
    match result {
        Ok(done) if done.rows_affected() == 0 => {
            error(StatusCode::NOT_FOUND, "That request is gone.")
        }
        Ok(_) => Json(json!({ "ok": true })).into_response(),
        Err(db_error) => db_fail(db_error, "friend decline delete"),
    }
}

/// DELETE `/api/friends/:userId`.
pub(crate) async fn friend_delete(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(target_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let result = sqlx::query(
        "DELETE FROM friendships
          WHERE (requester_id = $1 AND addressee_id = $2)
             OR (requester_id = $2 AND addressee_id = $1)",
    )
    .bind(&user_id)
    .bind(&target_id)
    .execute(&pool)
    .await;
    match result {
        Ok(done) if done.rows_affected() == 0 => {
            error(StatusCode::NOT_FOUND, "You are not friends.")
        }
        Ok(_) => Json(json!({ "ok": true })).into_response(),
        Err(db_error) => db_fail(db_error, "friend delete"),
    }
}

/// GET `/api/users/search`.
pub(crate) async fn user_search(
    State(state): State<AppState>,
    headers: HeaderMap,
    RawQuery(raw_query): RawQuery,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("search:{user_id}"), 90, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let raw_query = raw_query.unwrap_or_default();
    let q = crate::auth::truncate_utf16(
        &plain_text(&query_value(&raw_query, "q").unwrap_or_default()),
        40,
    );
    if js_len(&q) < 2 {
        return Json(json!({ "users": [] })).into_response();
    }
    let mut escaped = String::with_capacity(q.len());
    for ch in q.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            escaped.push('\\');
        }
        escaped.push(ch);
    }
    let pattern = format!("%{escaped}%");
    let rows = match sqlx::query(
        "SELECT * FROM users
          WHERE username ILIKE $1 ESCAPE '\\' OR display_name ILIKE $1 ESCAPE '\\'
          ORDER BY username
          LIMIT 10",
    )
    .bind(&pattern)
    .fetch_all(&pool)
    .await
    {
        Ok(rows) => rows,
        Err(db_error) => return db_fail(db_error, "user search"),
    };
    let mut users = Vec::with_capacity(rows.len());
    for row in &rows {
        let id: String = match row.try_get("id") {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "search user id"),
        };
        let mut user = match public_user_json(row).await {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "search user shape"),
        };
        let relation = match relation_for(&pool, &user_id, &id).await {
            Ok(relation) => relation,
            Err(db_error) => return db_fail(db_error, "search relation"),
        };
        if let Value::Object(map) = &mut user {
            map.insert("relation".to_string(), json!(relation));
        }
        users.push(user);
    }
    Json(json!({ "users": users })).into_response()
}

/* --------------------------------------------------------- conversations */

/// GET `/api/dms`.
pub(crate) async fn list_dms(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let mut entries = match dm_list(&pool, &user_id).await {
        Ok(entries) => entries,
        Err(db_error) => return db_fail(db_error, "dm list"),
    };
    for entry in &mut entries {
        let is_group = entry
            .get("dm")
            .and_then(|dm| dm.get("isGroup"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if is_group {
            if let Value::Object(map) = entry {
                map.insert("activeCall".to_string(), json!({ "count": 0 }));
            }
        }
    }
    Json(json!({ "dms": entries })).into_response()
}

/// POST `/api/dms`.
pub(crate) async fn open_conversation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let peer_id = js_string_value(body.get("userId"));
    if peer_id.is_empty() {
        return error(StatusCode::BAD_REQUEST, "Pick someone.");
    }
    if peer_id == user_id {
        return error(StatusCode::BAD_REQUEST, "You cannot message yourself.");
    }
    let peer: Option<(String,)> = match sqlx::query_as("SELECT id FROM users WHERE id = $1")
        .bind(&peer_id)
        .fetch_optional(&pool)
        .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "dm peer lookup"),
    };
    if peer.is_none() {
        return error(StatusCode::NOT_FOUND, "No such person.");
    }
    match is_blocked_either(&pool, &user_id, Some(&peer_id)).await {
        Ok(true) => return error(StatusCode::FORBIDDEN, "You cannot message this person."),
        Ok(false) => {}
        Err(db_error) => return db_fail(db_error, "dm block lookup"),
    }
    let friends = match are_friends(&pool, &user_id, &peer_id).await {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "dm friendship lookup"),
    };
    let existing: Option<DmRow> = match sqlx::query(
        "SELECT * FROM dms WHERE is_group = FALSE
          AND ((user_a = $1 AND user_b = $2) OR (user_a = $2 AND user_b = $1))",
    )
    .bind(&user_id)
    .bind(&peer_id)
    .fetch_optional(&pool)
    .await
    {
        Ok(row) => match row {
            Some(row) => match dm_from_row(&row) {
                Ok(dm) => Some(dm),
                Err(db_error) => return db_fail(db_error, "dm row"),
            },
            None => None,
        },
        Err(db_error) => return db_fail(db_error, "dm existing lookup"),
    };
    if let Some(existing) = existing {
        let chosen = if existing.request_state == "pending" && friends {
            let accepted: Option<DmRow> = match sqlx::query(
                "UPDATE dms SET request_state = 'accepted', requested_by = NULL, requested_at = NULL
                  WHERE id = $1 AND request_state = 'pending' RETURNING *",
            )
            .bind(&existing.id)
            .fetch_optional(&pool)
            .await
            {
                Ok(row) => match row {
                    Some(row) => match dm_from_row(&row) {
                        Ok(dm) => Some(dm),
                        Err(db_error) => return db_fail(db_error, "dm row"),
                    },
                    None => None,
                },
                Err(db_error) => return db_fail(db_error, "dm accept update"),
            };
            accepted.unwrap_or(existing)
        } else {
            existing
        };
        return match dm_payload(&pool, &chosen, &user_id).await {
            Ok(payload) => (StatusCode::CREATED, Json(payload)).into_response(),
            Err(db_error) => db_fail(db_error, "dm payload"),
        };
    }
    if !friends {
        let denied: Option<i32> = match sqlx::query_scalar(
            "SELECT 1 FROM dm_request_denials WHERE requester_id = $1 AND recipient_id = $2",
        )
        .bind(&user_id)
        .bind(&peer_id)
        .fetch_optional(&pool)
        .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "dm denial lookup"),
        };
        if denied.is_some() {
            return error(
                StatusCode::FORBIDDEN,
                "You cannot send a message request to this person.",
            );
        }
        let shared: Option<i32> = match sqlx::query_scalar(
            "SELECT 1
               FROM guild_members a
               JOIN guild_members b ON b.guild_id = a.guild_id
              WHERE a.user_id = $1 AND b.user_id = $2
              LIMIT 1",
        )
        .bind(&user_id)
        .bind(&peer_id)
        .fetch_optional(&pool)
        .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "dm shared guild lookup"),
        };
        if shared.is_none() {
            return error(
                StatusCode::FORBIDDEN,
                "You can only message friends or people in your servers.",
            );
        }
        let at = now_ms();
        if !take_rate_limit(&format!("dm-request:{user_id}"), 20, 60 * 60_000, at) {
            return error(
                StatusCode::TOO_MANY_REQUESTS,
                "Too many message requests. Wait a moment.",
            );
        }
        let dm = match open_dm(&pool, &user_id, &peer_id, Some(&user_id)).await {
            Ok(dm) => dm,
            Err(db_error) => return db_fail(db_error, "dm open request"),
        };
        return match dm_payload(&pool, &dm, &user_id).await {
            Ok(payload) => (StatusCode::CREATED, Json(payload)).into_response(),
            Err(db_error) => db_fail(db_error, "dm payload"),
        };
    }
    let dm = match open_dm(&pool, &user_id, &peer_id, None).await {
        Ok(dm) => dm,
        Err(db_error) => return db_fail(db_error, "dm open"),
    };
    match dm_payload(&pool, &dm, &user_id).await {
        Ok(payload) => (StatusCode::CREATED, Json(payload)).into_response(),
        Err(db_error) => db_fail(db_error, "dm payload"),
    }
}

/// POST `/api/dms/:dmId/accept`.
pub(crate) async fn accept_request(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(dm_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let dm: Option<DmRow> =
        match sqlx::query("SELECT * FROM dms WHERE id = $1 AND is_group = FALSE")
            .bind(&dm_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(row) => match row {
                Some(row) => match dm_from_row(&row) {
                    Ok(dm) => Some(dm),
                    Err(db_error) => return db_fail(db_error, "dm row"),
                },
                None => None,
            },
            Err(db_error) => return db_fail(db_error, "dm request lookup"),
        };
    let Some(dm) = dm else {
        return error(StatusCode::NOT_FOUND, "Message request not found.");
    };
    if dm.request_state != "pending" {
        return error(StatusCode::NOT_FOUND, "Message request not found.");
    }
    if dm.user_a.as_deref() != Some(&user_id) && dm.user_b.as_deref() != Some(&user_id) {
        return error(StatusCode::NOT_FOUND, "Message request not found.");
    }
    if dm.requested_by.as_deref() == Some(&user_id) {
        return error(
            StatusCode::FORBIDDEN,
            "Only the person who received the request can accept it.",
        );
    }
    let accepted: Option<DmRow> = match sqlx::query(
        "UPDATE dms SET request_state = 'accepted', requested_by = NULL, requested_at = NULL
          WHERE id = $1 AND request_state = 'pending' RETURNING *",
    )
    .bind(&dm.id)
    .fetch_optional(&pool)
    .await
    {
        Ok(row) => match row {
            Some(row) => match dm_from_row(&row) {
                Ok(dm) => Some(dm),
                Err(db_error) => return db_fail(db_error, "dm row"),
            },
            None => None,
        },
        Err(db_error) => return db_fail(db_error, "dm accept update"),
    };
    let Some(accepted) = accepted else {
        return error(StatusCode::NOT_FOUND, "Message request not found.");
    };
    match dm_payload(&pool, &accepted, &user_id).await {
        Ok(payload) => Json(payload).into_response(),
        Err(db_error) => db_fail(db_error, "dm payload"),
    }
}

/// POST `/api/dms/:dmId/decline`.
pub(crate) async fn decline_request(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(dm_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let outcome: Result<Result<Option<String>, (StatusCode, &'static str)>, sqlx::Error> = async {
        let mut tx = pool.begin().await?;
        let row = sqlx::query("SELECT * FROM dms WHERE id = $1 AND is_group = FALSE FOR UPDATE")
            .bind(&dm_id)
            .fetch_optional(&mut *tx)
            .await?;
        let Some(row) = row else {
            return Ok(Err((StatusCode::NOT_FOUND, "Message request not found.")));
        };
        let dm = dm_from_row(&row)?;
        if dm.request_state != "pending"
            || (dm.user_a.as_deref() != Some(&user_id) && dm.user_b.as_deref() != Some(&user_id))
        {
            return Ok(Err((StatusCode::NOT_FOUND, "Message request not found.")));
        }
        if dm.requested_by.as_deref() == Some(&user_id) {
            return Ok(Err((
                StatusCode::FORBIDDEN,
                "Only the person who received the request can decline it.",
            )));
        }
        if let Some(requester) = &dm.requested_by {
            sqlx::query(
                "INSERT INTO dm_request_denials (requester_id, recipient_id, created_at)
                 VALUES ($1, $2, $3)
                 ON CONFLICT (requester_id, recipient_id) DO UPDATE SET created_at = EXCLUDED.created_at",
            )
            .bind(requester)
            .bind(&user_id)
            .bind(now_ms() as i64)
            .execute(&mut *tx)
            .await?;
        }
        let requester = dm.requested_by.clone();
        sqlx::query("DELETE FROM dms WHERE id = $1")
            .bind(&dm.id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(Ok(requester))
    }
    .await;
    match outcome {
        Ok(Ok(requester)) => {
            let event = json!({
                "type": "dm:removed",
                "dmId": dm_id,
                "reason": "request-declined",
                "silent": true,
            });
            if let Some(requester) = requester {
                crate::realtime_bridge::send_to_user(&state, &requester, &event);
            }
            crate::realtime_bridge::send_to_user(&state, &user_id, &event);
            Json(json!({ "ok": true })).into_response()
        }
        Ok(Err((status, message))) => error(status, message),
        Err(db_error) => db_fail(db_error, "dm decline transaction"),
    }
}

/* --------------------------------------------------------- dm messages */

/// GET `/api/dms/:dmId/messages`.
pub(crate) async fn list_messages(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(dm_id): Path<String>,
    RawQuery(query): RawQuery,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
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
    let limit = limit_value.clamp(1.0, 100.0) as i64;
    let dm = match dm_for_user(&pool, &dm_id, &user_id).await {
        Ok(Some(dm)) => dm,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Conversation not found."),
        Err(db_error) => return db_fail(db_error, "dm lookup"),
    };
    let messages = match recent_dm_messages(&pool, &dm.id, before, limit).await {
        Ok(messages) => messages,
        Err(db_error) => return db_fail(db_error, "dm message list"),
    };
    let has_more = messages.len() as i64 == limit;
    Json(json!({ "messages": messages, "hasMore": has_more })).into_response()
}

/// POST `/api/dms/:dmId/messages`.
pub(crate) async fn send_message(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(dm_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let mut dm = match dm_for_user(&pool, &dm_id, &user_id).await {
        Ok(Some(dm)) => dm,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Conversation not found."),
        Err(db_error) => return db_fail(db_error, "dm lookup"),
    };
    if !dm.is_group {
        let peer = other_member(&dm, &user_id);
        match is_blocked_either(&pool, &user_id, peer.as_deref()).await {
            Ok(true) => return error(StatusCode::FORBIDDEN, "You cannot message this person."),
            Ok(false) => {}
            Err(db_error) => return db_fail(db_error, "dm block lookup"),
        }
    }
    let pending_request = !dm.is_group && dm.request_state == "pending";
    let recipient_replying =
        pending_request && dm.requested_by.as_deref() != Some(user_id.as_str());
    if pending_request && !recipient_replying {
        let first: Option<i32> = match sqlx::query_scalar(
            "SELECT 1 FROM dm_messages WHERE dm_id = $1 AND author_id = $2 LIMIT 1",
        )
        .bind(&dm.id)
        .bind(&user_id)
        .fetch_optional(&pool)
        .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "dm first message lookup"),
        };
        if first.is_some() {
            return error(
                StatusCode::FORBIDDEN,
                "Wait for them to accept your message request.",
            );
        }
    }
    let at = now_ms();
    if !take_rate_limit(&format!("dm:{user_id}"), 12, 10_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let content = message_text(body.get("content"));
    let raw_ids: Vec<Value> = match body.get("mediaIds") {
        Some(Value::Array(items)) => items.clone(),
        _ => match body.get("mediaId") {
            Some(value) if crate::util::js_truthy(Some(value)) => vec![value.clone()],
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
                Err(db_error) => return db_fail(db_error, "dm media owner lookup"),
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
                Err(db_error) => return db_fail(db_error, "dm media lookup"),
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
    if content.is_empty() && media_id.is_none() && gif_in.is_empty() {
        return error(StatusCode::BAD_REQUEST, "Message is empty.");
    }
    if js_len(&content) > MAX_MESSAGE {
        return error(StatusCode::BAD_REQUEST, "Message is too long.");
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
            save_gif_media(&pool, &gif_id, &user_id, &mime, &bytes, saved_at).await
        {
            tracing::error!(%db_error, "dm gif media save failed");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Something went wrong on the server.",
            );
        }
        media_ids.push(gif_id);
        media_id = media_ids.first().cloned();
    }
    let requested = js_string_value(body.get("id"));
    let id = if crate::messages::valid_requested_id(&requested) {
        requested
    } else {
        Uuid::new_v4().to_string()
    };
    let duplicate: Option<i32> = match sqlx::query_scalar("SELECT 1 FROM dm_messages WHERE id = $1")
        .bind(&id)
        .fetch_optional(&pool)
        .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "dm duplicate check"),
    };
    if duplicate.is_some() {
        return error(StatusCode::CONFLICT, "Message already sent.");
    }
    if recipient_replying {
        let accepted: Option<DmRow> = match sqlx::query(
            "UPDATE dms SET request_state = 'accepted', requested_by = NULL, requested_at = NULL
              WHERE id = $1 AND request_state = 'pending' RETURNING *",
        )
        .bind(&dm.id)
        .fetch_optional(&pool)
        .await
        {
            Ok(row) => match row {
                Some(row) => match dm_from_row(&row) {
                    Ok(dm) => Some(dm),
                    Err(db_error) => return db_fail(db_error, "dm row"),
                },
                None => None,
            },
            Err(db_error) => return db_fail(db_error, "dm accept update"),
        };
        let Some(accepted) = accepted else {
            return error(StatusCode::NOT_FOUND, "Conversation not found.");
        };
        dm = accepted;
    }
    let time = now_ms();
    if let Err(db_error) = sqlx::query(
        "INSERT INTO dm_messages (id, dm_id, author_id, content, created_at, media_id, media_ids)
         VALUES ($1, $2, $3, $4, $5, $6, $7)",
    )
    .bind(&id)
    .bind(&dm.id)
    .bind(&user_id)
    .bind(&content)
    .bind(time as i64)
    .bind(&media_id)
    .bind(&media_ids)
    .execute(&pool)
    .await
    {
        return db_fail(db_error, "dm message insert");
    }
    crate::insights::bump_once(&pool, "first_message", &user_id, true).await;
    let author = match user_json(&pool, &user_id).await {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "dm author lookup"),
    };
    let author_value = author.unwrap_or(Value::Null);
    let display_name = author_value
        .get("displayName")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let sender_name = if display_name.is_empty() {
        author_value
            .get("username")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .unwrap_or("Someone")
            .to_string()
    } else {
        display_name.clone()
    };
    let push_body = truncate_utf16(&content, 80);
    let lower_content = content.to_lowercase();
    let map = match media_map(&pool, &media_ids).await {
        Ok(map) => map,
        Err(db_error) => return db_fail(db_error, "dm media map"),
    };
    let row = DmMessageRow {
        id,
        dm_id: dm.id.clone(),
        author_id: user_id.clone(),
        content,
        created_at: time as i64,
        edited_at: None,
        media_id,
        media_ids: Some(media_ids.clone()),
    };
    let message = shape_dm_message(
        &row,
        media_items(&media_ids, &map),
        Some(author_value.clone()),
    );
    if recipient_replying {
        if let Ok(member_ids) = dm_member_ids(&pool, &dm.id).await {
            for member_id in member_ids {
                if let Ok(view) = dm_payload(&pool, &dm, &member_id).await {
                    crate::realtime_bridge::send_to_user(
                        &state,
                        &member_id,
                        &json!({
                            "type": "dm:change",
                            "dmId": dm.id,
                            "dm": view.get("dm").cloned().unwrap_or(Value::Null),
                            "unread": view.get("unread").cloned().unwrap_or(json!(0)),
                        }),
                    );
                }
            }
        }
    }
    let typing_stop = json!({
        "type": "dm:typing",
        "dmId": dm.id,
        "userId": user_id,
        "displayName": display_name,
        "stop": true,
    });
    if dm.is_group {
        if let Ok(member_ids) = dm_member_ids(&pool, &dm.id).await {
            for member_id in member_ids {
                if member_id != user_id {
                    crate::realtime_bridge::send_to_user(&state, &member_id, &typing_stop);
                }
            }
        }
        let prefs: HashMap<String, (String, bool)> = sqlx::query_as::<_, (String, String, bool)>(
            "SELECT user_id, level, sound FROM dm_notify_prefs WHERE dm_id = $1",
        )
        .bind(&dm.id)
        .fetch_all(&pool)
        .await
        .map(|rows| {
            rows.into_iter()
                .map(|(id, level, sound)| (id, (level, sound)))
                .collect()
        })
        .unwrap_or_default();
        let member_ids = dm_member_ids(&pool, &dm.id).await.unwrap_or_default();
        let people: HashMap<String, (String, String)> =
            sqlx::query_as::<_, (String, String, String)>(
                "SELECT id, username, display_name FROM users WHERE id = ANY($1::text[])",
            )
            .bind(&member_ids)
            .fetch_all(&pool)
            .await
            .map(|rows| {
                rows.into_iter()
                    .map(|(id, username, display_name)| (id, (username, display_name)))
                    .collect()
            })
            .unwrap_or_default();
        for member_id in member_ids {
            let Ok(view) = dm_payload(&pool, &dm, &member_id).await else {
                continue;
            };
            let (level, sound) = prefs
                .get(&member_id)
                .cloned()
                .unwrap_or_else(|| ("all".to_string(), true));
            let mentioned = people
                .get(&member_id)
                .is_some_and(|(username, display_name)| {
                    !lower_content.is_empty()
                        && (lower_content.contains(&format!("@{}", username.to_lowercase()))
                            || lower_content.contains(&format!("@{}", display_name.to_lowercase())))
                });
            let muted = level == "none";
            let silent = muted || !sound || (level == "mentions" && !mentioned);
            let push_wanted = !muted && sound && (level != "mentions" || mentioned);
            crate::realtime_bridge::send_to_user(
                &state,
                &member_id,
                &json!({
                    "type": "dm:create",
                    "dmId": dm.id,
                    "message": &message,
                    "author": &author_value,
                    "dm": view.get("dm").cloned().unwrap_or(Value::Null),
                    "unread": view.get("unread").cloned().unwrap_or(json!(0)),
                    "silent": silent,
                }),
            );
            if member_id != user_id && push_wanted && !state.realtime_hub().has_sockets(&member_id)
            {
                let title = match dm.name.as_deref().filter(|value| !value.is_empty()) {
                    Some(name) => format!("{sender_name} · {name}"),
                    None => sender_name.clone(),
                };
                let notice = crate::push::PushNotice {
                    title,
                    body: push_body.clone(),
                    url: format!("/dm/{}", dm.id),
                    tag: format!("dm-{}", dm.id),
                };
                let pool = pool.clone();
                let target = member_id.clone();
                tokio::spawn(async move {
                    crate::push::notify_user(&pool, &target, notice).await;
                });
            }
        }
    } else {
        let base = json!({
            "type": "dm:create",
            "dmId": dm.id,
            "message": &message,
            "author": &author_value,
        });
        crate::realtime_bridge::send_to_user(&state, &user_id, &base);
        if let Some(peer_id) = other_member(&dm, &user_id) {
            if dm.request_state == "pending" {
                if let Ok(view) = dm_payload(&pool, &dm, &peer_id).await {
                    crate::realtime_bridge::send_to_user(
                        &state,
                        &peer_id,
                        &json!({
                            "type": "dm:create",
                            "dmId": dm.id,
                            "message": &message,
                            "author": &author_value,
                            "dm": view.get("dm").cloned().unwrap_or(Value::Null),
                            "unread": 0,
                            "silent": true,
                            "request": true,
                        }),
                    );
                }
            } else {
                crate::realtime_bridge::send_to_user(&state, &peer_id, &base);
                if !state.realtime_hub().has_sockets(&peer_id) {
                    let notice = crate::push::PushNotice {
                        title: sender_name.clone(),
                        body: push_body.clone(),
                        url: format!("/dm/{}", dm.id),
                        tag: format!("dm-{}", dm.id),
                    };
                    let pool = pool.clone();
                    let target = peer_id.clone();
                    tokio::spawn(async move {
                        crate::push::notify_user(&pool, &target, notice).await;
                    });
                }
            }
        }
    }
    (StatusCode::CREATED, Json(json!({ "message": message }))).into_response()
}

/// PATCH `/api/dms/:dmId/messages/:messageId`.
pub(crate) async fn edit_message(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((dm_id, message_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let dm = match dm_for_user(&pool, &dm_id, &user_id).await {
        Ok(Some(dm)) => dm,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Conversation not found."),
        Err(db_error) => return db_fail(db_error, "dm lookup"),
    };
    let existing = match sqlx::query("SELECT * FROM dm_messages WHERE id = $1 AND dm_id = $2")
        .bind(&message_id)
        .bind(&dm.id)
        .fetch_optional(&pool)
        .await
    {
        Ok(Some(row)) => match dm_message_from_row(&row) {
            Ok(message) => message,
            Err(db_error) => return db_fail(db_error, "dm message row"),
        },
        Ok(None) => return error(StatusCode::NOT_FOUND, "Message not found."),
        Err(db_error) => return db_fail(db_error, "dm message lookup"),
    };
    if existing.author_id != user_id {
        return error(
            StatusCode::FORBIDDEN,
            "You can only edit your own messages.",
        );
    }
    let content = message_text(body.get("content"));
    if content.is_empty() {
        return error(StatusCode::BAD_REQUEST, "Message is empty.");
    }
    if js_len(&content) > MAX_MESSAGE {
        return error(StatusCode::BAD_REQUEST, "Message is too long.");
    }
    let edited = now_ms() as i64;
    if let Err(db_error) =
        sqlx::query("UPDATE dm_messages SET content = $1, edited_at = $2 WHERE id = $3")
            .bind(&content)
            .bind(edited)
            .bind(&existing.id)
            .execute(&pool)
            .await
    {
        return db_fail(db_error, "dm message edit");
    }
    let ids = media_ids_of(existing.media_id.as_ref(), existing.media_ids.as_ref());
    let map = match media_map(&pool, &ids).await {
        Ok(map) => map,
        Err(db_error) => return db_fail(db_error, "dm media map"),
    };
    let author = match user_json(&pool, &user_id).await {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "dm author lookup"),
    };
    let row = DmMessageRow {
        id: existing.id.clone(),
        dm_id: dm.id.clone(),
        author_id: user_id.clone(),
        content,
        created_at: existing.created_at,
        edited_at: Some(edited),
        media_id: existing.media_id.clone(),
        media_ids: existing.media_ids.clone(),
    };
    let message = shape_dm_message(&row, media_items(&ids, &map), author);
    let payload = json!({"type": "dm:update", "dmId": dm.id, "message": &message});
    crate::realtime_bridge::send_to_user(&state, &user_id, &payload);
    if dm.is_group {
        if let Ok(member_ids) = dm_member_ids(&pool, &dm.id).await {
            for member_id in member_ids {
                if member_id != user_id {
                    crate::realtime_bridge::send_to_user(&state, &member_id, &payload);
                }
            }
        }
    } else if let Some(peer_id) = other_member(&dm, &user_id) {
        if !is_blocked_either(&pool, &user_id, Some(&peer_id))
            .await
            .unwrap_or(true)
        {
            crate::realtime_bridge::send_to_user(&state, &peer_id, &payload);
        }
    }
    Json(json!({ "message": message })).into_response()
}

/// DELETE `/api/dms/:dmId/messages/:messageId`.
pub(crate) async fn delete_message(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((dm_id, message_id)): Path<(String, String)>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let dm = match dm_for_user(&pool, &dm_id, &user_id).await {
        Ok(Some(dm)) => dm,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Conversation not found."),
        Err(db_error) => return db_fail(db_error, "dm lookup"),
    };
    let existing: Option<(String, String)> =
        match sqlx::query_as("SELECT id, author_id FROM dm_messages WHERE id = $1 AND dm_id = $2")
            .bind(&message_id)
            .bind(&dm.id)
            .fetch_optional(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "dm message lookup"),
        };
    let Some((id, author_id)) = existing else {
        return error(StatusCode::NOT_FOUND, "Message not found.");
    };
    if author_id != user_id {
        return error(
            StatusCode::FORBIDDEN,
            "You can only delete your own messages.",
        );
    }
    if !dm.is_group && dm.request_state == "pending" {
        return error(
            StatusCode::FORBIDDEN,
            "Wait for them to accept your message request.",
        );
    }
    if let Err(db_error) = sqlx::query("DELETE FROM dm_messages WHERE id = $1")
        .bind(&id)
        .execute(&pool)
        .await
    {
        return db_fail(db_error, "dm message delete");
    }
    if dm.is_group {
        if let Ok(member_ids) = dm_member_ids(&pool, &dm.id).await {
            for member_id in member_ids {
                let unread = match dm_payload(&pool, &dm, &member_id).await {
                    Ok(view) => view.get("unread").cloned().unwrap_or(json!(0)),
                    Err(_) => json!(0),
                };
                crate::realtime_bridge::send_to_user(
                    &state,
                    &member_id,
                    &json!({
                        "type": "dm:delete",
                        "dmId": dm.id,
                        "messageId": id,
                        "authorId": author_id,
                        "unread": unread,
                    }),
                );
            }
        }
    } else {
        let peer_id = other_member(&dm, &user_id);
        let unread = match &peer_id {
            Some(peer_id) => match dm_payload(&pool, &dm, peer_id).await {
                Ok(view) => view.get("unread").cloned().unwrap_or(json!(0)),
                Err(_) => json!(0),
            },
            None => json!(0),
        };
        let payload = json!({
            "type": "dm:delete",
            "dmId": dm.id,
            "messageId": id,
            "authorId": author_id,
            "unread": unread,
        });
        crate::realtime_bridge::send_to_user(&state, &user_id, &payload);
        if let Some(peer_id) = peer_id {
            if !is_blocked_either(&pool, &user_id, Some(&peer_id))
                .await
                .unwrap_or(true)
            {
                crate::realtime_bridge::send_to_user(&state, &peer_id, &payload);
            }
        }
    }
    Json(json!({ "ok": true })).into_response()
}

/// POST `/api/dms/:dmId/read`.
pub(crate) async fn read_dm(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(dm_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let dm = match dm_for_user(&pool, &dm_id, &user_id).await {
        Ok(Some(dm)) => dm,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Conversation not found."),
        Err(db_error) => return db_fail(db_error, "dm lookup"),
    };
    let now = now_ms();
    let chosen = match body.get("at").and_then(js_number) {
        Some(value) if value.is_finite() && value != 0.0 => value.min(now as f64),
        _ => now as f64,
    };
    if let Err(db_error) = sqlx::query(
        "INSERT INTO dm_reads (dm_id, user_id, last_read_at) VALUES ($1, $2, $3)
         ON CONFLICT (dm_id, user_id) DO UPDATE SET last_read_at = excluded.last_read_at",
    )
    .bind(&dm.id)
    .bind(&user_id)
    .bind(chosen as i64)
    .execute(&pool)
    .await
    {
        return db_fail(db_error, "dm read upsert");
    }
    if !dm.is_group {
        if let Some(peer_id) = other_member(&dm, &user_id) {
            if !is_blocked_either(&pool, &user_id, Some(&peer_id))
                .await
                .unwrap_or(true)
            {
                let at_json = if chosen.fract() == 0.0 {
                    json!(chosen as i64)
                } else {
                    json!(chosen)
                };
                crate::realtime_bridge::send_to_user(
                    &state,
                    &peer_id,
                    &json!({
                        "type": "dm:read",
                        "dmId": dm.id,
                        "userId": user_id,
                        "at": at_json,
                    }),
                );
            }
        }
    }
    Json(json!({ "ok": true })).into_response()
}

/// POST `/api/dms/:dmId/typing`.
pub(crate) async fn typing_dm(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(dm_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("dm-typing:{user_id}"), 90, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let dm = match dm_for_user(&pool, &dm_id, &user_id).await {
        Ok(Some(dm)) => dm,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Conversation not found."),
        Err(db_error) => return db_fail(db_error, "dm lookup"),
    };
    if !dm.is_group {
        let peer = other_member(&dm, &user_id);
        match is_blocked_either(&pool, &user_id, peer.as_deref()).await {
            Ok(true) => return error(StatusCode::FORBIDDEN, "You cannot message this person."),
            Ok(false) => {}
            Err(db_error) => return db_fail(db_error, "dm block lookup"),
        }
        if dm.request_state == "pending" {
            return error(
                StatusCode::FORBIDDEN,
                "Wait for them to accept your message request.",
            );
        }
    }
    let display_name = display_name_of(&pool, &user_id).await;
    let recipients: Vec<String> = if dm.is_group {
        dm_member_ids(&pool, &dm.id)
            .await
            .unwrap_or_default()
            .into_iter()
            .filter(|member_id| member_id != &user_id)
            .collect()
    } else {
        other_member(&dm, &user_id).into_iter().collect()
    };
    let payload = json!({
        "type": "dm:typing",
        "dmId": dm.id,
        "userId": user_id,
        "displayName": display_name,
    });
    for member_id in recipients {
        crate::realtime_bridge::send_to_user(&state, &member_id, &payload);
    }
    Json(json!({ "ok": true })).into_response()
}

/* --------------------------------------------------------------- groups */

fn group_name(raw: &str) -> Option<String> {
    let cleaned = crate::auth::truncate_utf16(&plain_text(raw), 100);
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

/// POST `/api/dms/group`.
pub(crate) async fn create_group(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("dm-group:{user_id}"), 20, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let raw: Vec<Value> = match body.get("userIds") {
        Some(Value::Array(items)) => items.clone(),
        _ => Vec::new(),
    };
    let mut user_ids: Vec<String> = Vec::new();
    for value in &raw {
        let id = js_string_value(Some(value));
        if !id.is_empty() && !user_ids.contains(&id) {
            user_ids.push(id);
        }
    }
    if user_ids.contains(&user_id) {
        return error(StatusCode::BAD_REQUEST, "You cannot add yourself.");
    }
    if user_ids.len() < 2 {
        return error(StatusCode::BAD_REQUEST, "Pick at least two friends.");
    }
    if user_ids.len() > GROUP_MAX - 1 {
        return error(
            StatusCode::BAD_REQUEST,
            "Group messages hold up to 10 people.",
        );
    }
    let raw_name = js_trim(&js_string_value(body.get("name"))).to_string();
    if js_len(&raw_name) > 100 {
        return error(
            StatusCode::BAD_REQUEST,
            "Group names stay under 100 characters.",
        );
    }
    let name = group_name(&raw_name);
    for target_id in &user_ids {
        if !is_uuid(target_id) {
            return error(
                StatusCode::BAD_REQUEST,
                "Pick people from your friend list.",
            );
        }
        let exists: Option<String> = match sqlx::query_scalar("SELECT id FROM users WHERE id = $1")
            .bind(target_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "group target lookup"),
        };
        if exists.is_none() {
            return error(StatusCode::NOT_FOUND, "No such person.");
        }
        match is_blocked_either(&pool, &user_id, Some(target_id)).await {
            Ok(true) => return error(StatusCode::FORBIDDEN, "You cannot add someone you blocked."),
            Ok(false) => {}
            Err(db_error) => return db_fail(db_error, "group block lookup"),
        }
        match are_friends(&pool, &user_id, target_id).await {
            Ok(true) => {}
            Ok(false) => {
                return error(
                    StatusCode::FORBIDDEN,
                    "You can only add friends to a group.",
                )
            }
            Err(db_error) => return db_fail(db_error, "group friend lookup"),
        }
    }
    let id = Uuid::new_v4().to_string();
    let member_count = 1 + user_ids.len();
    let mut members = vec![user_id.clone()];
    members.extend(user_ids.clone());
    let at_i = at as i64;
    let created: Result<(), GroupError> = async {
        let mut tx = pool.begin().await?;
        lock_users(&mut tx, &members).await?;
        let blocked: Option<i32> = sqlx::query_scalar(
            "SELECT 1 FROM blocks
              WHERE blocker_id = ANY($1::text[]) AND blocked_id = ANY($1::text[])
              LIMIT 1",
        )
        .bind(&members)
        .fetch_optional(&mut *tx)
        .await?;
        if blocked.is_some() {
            return Err(GroupError::NotFound(
                "You cannot add people who have blocked each other.",
            ));
        }
        sqlx::query(
            "INSERT INTO dms (id, user_a, user_b, is_group, name, created_at)
             VALUES ($1, NULL, NULL, TRUE, $2, $3)",
        )
        .bind(&id)
        .bind(&name)
        .bind(at_i)
        .execute(&mut *tx)
        .await?;
        for (index, member) in members.iter().enumerate().take(member_count) {
            sqlx::query(
                "INSERT INTO dm_members (dm_id, user_id, joined_at) VALUES ($1, $2, $3)
                 ON CONFLICT DO NOTHING",
            )
            .bind(&id)
            .bind(member)
            .bind(at_i + index as i64)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(())
    }
    .await;
    if let Err(group_error) = created {
        return match group_error {
            GroupError::NotFound(message) => error(StatusCode::FORBIDDEN, message),
            GroupError::Db(db_error) => db_fail(db_error, "group create"),
        };
    }
    let dm = match dm_by_id(&pool, &id).await {
        Ok(Some(dm)) => dm,
        Ok(None) => {
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not create the group.",
            )
        }
        Err(db_error) => return db_fail(db_error, "group reload"),
    };
    let creator_name = display_name_of(&pool, &user_id).await;
    let added_body = match dm.name.as_deref().filter(|value| !value.is_empty()) {
        Some(name) => format!("Added you to {name}."),
        None => "Started a group message with you.".to_string(),
    };
    for target in &user_ids {
        if state.realtime_hub().has_sockets(target) {
            continue;
        }
        let notice = crate::push::PushNotice {
            title: creator_name.clone(),
            body: added_body.clone(),
            url: format!("/dm/{}", dm.id),
            tag: format!("dm-{}", dm.id),
        };
        let pool = pool.clone();
        let target = target.clone();
        tokio::spawn(async move {
            crate::push::notify_user(&pool, &target, notice).await;
        });
    }
    match dm_payload(&pool, &dm, &user_id).await {
        Ok(payload) => (StatusCode::CREATED, Json(payload)).into_response(),
        Err(db_error) => db_fail(db_error, "group payload"),
    }
}

/// PATCH `/api/dms/:dmId`.
pub(crate) async fn rename_group(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(dm_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let dm = match dm_for_user(&pool, &dm_id, &user_id).await {
        Ok(Some(dm)) => dm,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Conversation not found."),
        Err(db_error) => return db_fail(db_error, "dm lookup"),
    };
    if !dm.is_group {
        return error(StatusCode::BAD_REQUEST, "Only group messages can be named.");
    }
    let raw_name = js_trim(&js_string_value(body.get("name"))).to_string();
    if js_len(&raw_name) > 100 {
        return error(
            StatusCode::BAD_REQUEST,
            "Group names stay under 100 characters.",
        );
    }
    let name = group_name(&raw_name);
    if let Err(db_error) = sqlx::query("UPDATE dms SET name = $1 WHERE id = $2")
        .bind(&name)
        .bind(&dm.id)
        .execute(&pool)
        .await
    {
        return db_fail(db_error, "group rename");
    }
    let Some(updated) = (match dm_by_id(&pool, &dm.id).await {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "group reload"),
    }) else {
        return error(StatusCode::NOT_FOUND, "Conversation not found.");
    };
    match dm_payload(&pool, &updated, &user_id).await {
        Ok(payload) => Json(payload).into_response(),
        Err(db_error) => db_fail(db_error, "group payload"),
    }
}

/// POST `/api/dms/{dmId}/members`.
pub(crate) async fn add_group_members(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(dm_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("dm-add:{user_id}"), 60, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let dm = match dm_for_user(&pool, &dm_id, &user_id).await {
        Ok(Some(dm)) => dm,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Conversation not found."),
        Err(db_error) => return db_fail(db_error, "dm lookup"),
    };
    if !dm.is_group && dm.request_state == "pending" {
        return error(
            StatusCode::BAD_REQUEST,
            "Accept this message request before adding people.",
        );
    }
    let raw: Vec<Value> = match body.get("userIds") {
        Some(Value::Array(items)) => items.clone(),
        _ => match body.get("userId") {
            Some(value) if crate::util::js_truthy(Some(value)) => vec![value.clone()],
            _ => Vec::new(),
        },
    };
    let mut candidates: Vec<String> = Vec::new();
    for value in &raw {
        let id = js_string_value(Some(value));
        if !id.is_empty() && id != user_id && !candidates.contains(&id) {
            candidates.push(id);
        }
    }
    if candidates.is_empty() {
        return error(StatusCode::BAD_REQUEST, "Pick someone to add.");
    }
    let current = match dm_member_ids(&pool, &dm.id).await {
        Ok(ids) => ids,
        Err(db_error) => return db_fail(db_error, "group member list"),
    };
    let fresh: Vec<String> = candidates
        .into_iter()
        .filter(|id| !current.contains(id))
        .collect();
    if fresh.is_empty() {
        return error(StatusCode::CONFLICT, "They are already in this group.");
    }
    if current.len() + fresh.len() > GROUP_MAX {
        return error(
            StatusCode::BAD_REQUEST,
            "Group messages hold up to 10 people.",
        );
    }
    for target_id in &fresh {
        if !is_uuid(target_id) {
            return error(
                StatusCode::BAD_REQUEST,
                "Pick people from your friend list.",
            );
        }
        let exists: Option<String> = match sqlx::query_scalar("SELECT id FROM users WHERE id = $1")
            .bind(target_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "group target lookup"),
        };
        if exists.is_none() {
            return error(StatusCode::NOT_FOUND, "No such person.");
        }
        match is_blocked_either(&pool, &user_id, Some(target_id)).await {
            Ok(true) => return error(StatusCode::FORBIDDEN, "You cannot add someone you blocked."),
            Ok(false) => {}
            Err(db_error) => return db_fail(db_error, "group block lookup"),
        }
        match are_friends(&pool, &user_id, target_id).await {
            Ok(true) => {}
            Ok(false) => {
                return error(
                    StatusCode::FORBIDDEN,
                    "You can only add friends to a group.",
                )
            }
            Err(db_error) => return db_fail(db_error, "group friend lookup"),
        }
        for member_id in &current {
            match is_blocked_either(&pool, target_id, Some(member_id)).await {
                Ok(true) => {
                    return error(
                        StatusCode::FORBIDDEN,
                        "Someone in this group has blocked that person.",
                    )
                }
                Ok(false) => {}
                Err(db_error) => return db_fail(db_error, "group pair block lookup"),
            }
        }
    }
    let at_i = at as i64;
    let added: Result<Vec<String>, GroupError> = async {
        let mut tx = pool.begin().await?;
        let mut all_ids = current.clone();
        all_ids.extend(fresh.iter().cloned());
        lock_users(&mut tx, &all_ids).await?;
        let row = sqlx::query("SELECT * FROM dms WHERE id = $1 FOR UPDATE")
            .bind(&dm.id)
            .fetch_optional(&mut *tx)
            .await?;
        let Some(row) = row else {
            return Err(GroupError::NotFound("Conversation not found."));
        };
        let locked_dm = dm_from_row(&row)?;
        let existing_rows: Vec<String> = sqlx::query_scalar(
            "SELECT user_id FROM dm_members WHERE dm_id = $1 ORDER BY joined_at, user_id",
        )
        .bind(&dm.id)
        .fetch_all(&mut *tx)
        .await?;
        let locked_ids: Vec<String> = if existing_rows.is_empty() {
            [locked_dm.user_a.clone(), locked_dm.user_b.clone()]
                .into_iter()
                .flatten()
                .collect()
        } else {
            existing_rows
        };
        let to_add: Vec<String> = fresh
            .iter()
            .filter(|id| !locked_ids.contains(id))
            .cloned()
            .collect();
        if to_add.is_empty() {
            return Err(GroupError::NotFound("They are already in this group."));
        }
        if locked_ids.len() + to_add.len() > GROUP_MAX {
            return Err(GroupError::NotFound("Group messages hold up to 10 people."));
        }
        for add_id in &to_add {
            let blocked: Option<i32> = sqlx::query_scalar(
                "SELECT 1 FROM blocks
                  WHERE (blocker_id = ANY($1::text[]) AND blocked_id = $2)
                     OR (blocked_id = ANY($1::text[]) AND blocker_id = $2)
                  LIMIT 1",
            )
            .bind(&locked_ids)
            .bind(add_id)
            .fetch_optional(&mut *tx)
            .await?;
            if blocked.is_some() {
                return Err(GroupError::NotFound(
                    "Someone in this group has blocked that person.",
                ));
            }
        }
        if !locked_dm.is_group {
            let pair: Vec<&String> = [locked_dm.user_a.as_ref(), locked_dm.user_b.as_ref()]
                .into_iter()
                .flatten()
                .collect();
            if pair.len() == 2 {
                let blocked: Option<i32> = sqlx::query_scalar(
                    "SELECT 1 FROM blocks
                      WHERE (blocker_id = $1 AND blocked_id = $2)
                         OR (blocker_id = $2 AND blocked_id = $1)
                      LIMIT 1",
                )
                .bind(pair[0])
                .bind(pair[1])
                .fetch_optional(&mut *tx)
                .await?;
                if blocked.is_some() {
                    return Err(GroupError::NotFound(
                        "You cannot add people to this conversation.",
                    ));
                }
            }
            for (index, id) in locked_ids.iter().enumerate() {
                sqlx::query(
                    "INSERT INTO dm_members (dm_id, user_id, joined_at) VALUES ($1, $2, $3)
                     ON CONFLICT DO NOTHING",
                )
                .bind(&dm.id)
                .bind(id)
                .bind(at_i - locked_ids.len() as i64 + index as i64)
                .execute(&mut *tx)
                .await?;
            }
            sqlx::query(
                "UPDATE dms SET is_group = TRUE, user_a = NULL, user_b = NULL WHERE id = $1",
            )
            .bind(&dm.id)
            .execute(&mut *tx)
            .await?;
        }
        for (index, add_id) in to_add.iter().enumerate() {
            sqlx::query(
                "INSERT INTO dm_members (dm_id, user_id, joined_at) VALUES ($1, $2, $3)
                 ON CONFLICT DO NOTHING",
            )
            .bind(&dm.id)
            .bind(add_id)
            .bind(at_i + index as i64)
            .execute(&mut *tx)
            .await?;
            sqlx::query(
                "INSERT INTO dm_reads (dm_id, user_id, last_read_at) VALUES ($1, $2, $3)
                 ON CONFLICT (dm_id, user_id) DO NOTHING",
            )
            .bind(&dm.id)
            .bind(add_id)
            .bind(at_i)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(to_add)
    }
    .await;
    if let Err(group_error) = added {
        return match group_error {
            GroupError::NotFound(message) => {
                let status = if message.contains("up to") {
                    StatusCode::BAD_REQUEST
                } else {
                    StatusCode::FORBIDDEN
                };
                error(status, message)
            }
            GroupError::Db(db_error) => db_fail(db_error, "group add members"),
        };
    }
    let updated = match dm_by_id(&pool, &dm.id).await {
        Ok(Some(updated)) => updated,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Conversation not found."),
        Err(db_error) => return db_fail(db_error, "group reload"),
    };
    let adder_name = display_name_of(&pool, &user_id).await;
    let added_body = match updated.name.as_deref().filter(|value| !value.is_empty()) {
        Some(name) => format!("Added you to {name}."),
        None => "Added you to a group message.".to_string(),
    };
    for target in &fresh {
        if state.realtime_hub().has_sockets(target) {
            continue;
        }
        let notice = crate::push::PushNotice {
            title: adder_name.clone(),
            body: added_body.clone(),
            url: format!("/dm/{}", updated.id),
            tag: format!("dm-{}", updated.id),
        };
        let pool = pool.clone();
        let target = target.clone();
        tokio::spawn(async move {
            crate::push::notify_user(&pool, &target, notice).await;
        });
    }
    match dm_payload(&pool, &updated, &user_id).await {
        Ok(payload) => Json(payload).into_response(),
        Err(db_error) => db_fail(db_error, "group payload"),
    }
}

/// Sends each member their own view of a renamed or reshaped group.
async fn broadcast_dm_change(state: &AppState, pool: &PgPool, dm: &DmRow) {
    let Ok(member_ids) = dm_member_ids(pool, &dm.id).await else {
        return;
    };
    for member_id in member_ids {
        if let Ok(view) = dm_payload(pool, dm, &member_id).await {
            crate::realtime_bridge::send_to_user(
                state,
                &member_id,
                &json!({
                    "type": "dm:change",
                    "dmId": dm.id,
                    "dm": view.get("dm").cloned().unwrap_or(Value::Null),
                    "unread": view.get("unread").cloned().unwrap_or(json!(0)),
                }),
            );
        }
    }
}

/// Node `publishGroupRemoval`: tells the removed person, clears their call
/// seat on every machine, and tells the rest of the group what changed.
async fn publish_group_removal(
    state: &AppState,
    pool: &PgPool,
    dm_id: &str,
    target_id: &str,
    outcome: &GroupRemoval,
) -> Option<DmRow> {
    crate::realtime_bridge::send_to_user(
        state,
        target_id,
        &json!({ "type": "dm:removed", "dmId": dm_id }),
    );
    crate::realtime_bridge::remove_from_dm_call(
        state,
        dm_id,
        target_id,
        &outcome.remaining,
        outcome.gone,
    )
    .await;
    if outcome.gone {
        for id in &outcome.remaining {
            crate::realtime_bridge::send_to_user(
                state,
                id,
                &json!({ "type": "dm:removed", "dmId": dm_id }),
            );
        }
        return None;
    }
    let updated = dm_by_id(pool, dm_id).await.ok().flatten()?;
    broadcast_dm_change(state, pool, &updated).await;
    Some(updated)
}

/// DELETE `/api/dms/:dmId/members/:userId`.
pub(crate) async fn remove_member(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((dm_id, target_id)): Path<(String, String)>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let dm = match dm_for_user(&pool, &dm_id, &user_id).await {
        Ok(Some(dm)) => dm,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Conversation not found."),
        Err(db_error) => return db_fail(db_error, "dm lookup"),
    };
    if !dm.is_group {
        return error(
            StatusCode::BAD_REQUEST,
            "Only group messages can remove people.",
        );
    }
    if target_id.is_empty() {
        return error(StatusCode::NOT_FOUND, "They are not in this group.");
    }
    let outcome: Result<Option<GroupRemoval>, GroupError> = async {
        let mut tx = pool.begin().await?;
        let outcome =
            remove_group_member_tx(&mut tx, &dm.id, &target_id, Some(&user_id), false).await?;
        tx.commit().await?;
        Ok(outcome)
    }
    .await;
    let outcome = match outcome {
        Ok(Some(outcome)) => outcome,
        Ok(None) => return error(StatusCode::NOT_FOUND, "They are not in this group."),
        Err(group_error) => return group_error.into_response(),
    };
    let updated = publish_group_removal(&state, &pool, &dm.id, &target_id, &outcome).await;
    if target_id == user_id || outcome.gone {
        return Json(json!({ "ok": true })).into_response();
    }
    let Some(updated) = updated else {
        return Json(json!({ "ok": true })).into_response();
    };
    match dm_payload(&pool, &updated, &user_id).await {
        Ok(payload) => Json(payload).into_response(),
        Err(db_error) => db_fail(db_error, "group payload"),
    }
}

/// POST `/api/dms/:dmId/decline-call`.
pub(crate) async fn decline_call(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(dm_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let dm = match dm_for_user(&pool, &dm_id, &user_id).await {
        Ok(Some(dm)) => dm,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Conversation not found."),
        Err(db_error) => return db_fail(db_error, "dm lookup"),
    };
    // Ignoring a ring is a missed call. Record it once while a caller is
    // still in the room, using the caller seat start so the 30 second timeout
    // or a caller hang-up cannot add a duplicate row later.
    let room_id = format!("dm:{}", dm.id);
    let present = crate::realtime_bridge::room_members_all(&state, &room_id).await;
    if !present.iter().any(|id| id == &user_id) {
        let caller_id = if dm.is_group {
            present.iter().find(|id| *id != &user_id).cloned()
        } else {
            other_member(&dm, &user_id)
                .or_else(|| present.iter().find(|id| *id != &user_id).cloned())
        };
        if let Some(caller_id) = caller_id {
            if present.iter().any(|id| id == &caller_id) {
                if let Ok(Some(caller)) = user_json(&pool, &caller_id).await {
                    let since = state
                        .realtime_hub()
                        .voice_snapshot_all(true)
                        .await
                        .into_iter()
                        .find(|entry| {
                            entry.get("channelId").and_then(Value::as_str) == Some(room_id.as_str())
                                && entry.get("userId").and_then(Value::as_str)
                                    == Some(caller_id.as_str())
                        })
                        .and_then(|entry| entry.get("joinedAt").and_then(Value::as_i64))
                        .unwrap_or(0);
                    let at = now_ms();
                    let lock_key = format!("missed:{}:{}:{}", dm.id, user_id, caller_id);
                    // The person joined this call, so it was answered. A stale
                    // decline must not add a missed-call row, even when the
                    // join happened on another machine.
                    let joined: Option<i32> = sqlx::query_scalar(
                        "SELECT 1 FROM dm_call_joins j
                           JOIN dm_call_sessions s ON s.room_id = j.room_id
                          WHERE j.room_id = $1 AND j.user_id = $2 AND j.joined_at >= s.started_at
                          LIMIT 1",
                    )
                    .bind(&room_id)
                    .bind(&user_id)
                    .fetch_optional(&pool)
                    .await
                    .unwrap_or(None);
                    if joined.is_none() {
                        if let Ok(mut tx) = pool.begin().await {
                            let locked =
                                sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)")
                                    .bind(&lock_key)
                                    .execute(&mut *tx)
                                    .await
                                    .is_ok();
                            if locked {
                                let recent: Option<i32> = if since > 0 {
                                    sqlx::query_scalar(
                                    "SELECT 1 FROM dm_missed_calls
                                      WHERE dm_id = $1 AND user_id = $2 AND caller_id = $3 AND created_at >= $4
                                      LIMIT 1",
                                )
                                .bind(&dm.id)
                                .bind(&user_id)
                                .bind(&caller_id)
                                .bind(since)
                                .fetch_optional(&mut *tx)
                                .await
                                .unwrap_or(None)
                                } else {
                                    None
                                };
                                if recent.is_none() {
                                    let id = Uuid::new_v4().to_string();
                                    let inserted = sqlx::query(
                                    "INSERT INTO dm_missed_calls (id, dm_id, user_id, caller_id, created_at)
                                     VALUES ($1, $2, $3, $4, $5)",
                                )
                                .bind(&id)
                                .bind(&dm.id)
                                .bind(&user_id)
                                .bind(&caller_id)
                                .bind(at as i64)
                                .execute(&mut *tx)
                                .await;
                                    if inserted.is_ok() {
                                        let _ = sqlx::query(
                                        "DELETE FROM dm_missed_calls WHERE user_id = $1 AND created_at < $2",
                                    )
                                    .bind(&user_id)
                                    .bind((at as i64) - 7 * 24 * 60 * 60_000)
                                    .execute(&mut *tx)
                                    .await;
                                        if tx.commit().await.is_ok() {
                                            crate::realtime_bridge::send_to_user(
                                                &state,
                                                &user_id,
                                                &json!({
                                                    "type": "dm:missed",
                                                    "dmId": dm.id,
                                                    "group": dm.is_group,
                                                    "missed": {
                                                        "id": id,
                                                        "dmId": dm.id,
                                                        "createdAt": at,
                                                        "caller": caller,
                                                    },
                                                }),
                                            );
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    if dm.is_group {
        crate::realtime_bridge::send_to_user(
            &state,
            &user_id,
            &json!({ "type": "dm:call-end", "dmId": dm.id }),
        );
        return Json(json!({ "ok": true })).into_response();
    }
    let member_ids = match dm_member_ids(&pool, &dm.id).await {
        Ok(ids) => ids,
        Err(db_error) => return db_fail(db_error, "dm member lookup"),
    };
    for id in member_ids {
        crate::realtime_bridge::send_to_user(
            &state,
            &id,
            &json!({ "type": "dm:call-end", "dmId": dm.id }),
        );
    }
    Json(json!({ "ok": true })).into_response()
}

/* --------------------------------------------------------------- invites */

async fn dm_notify_for(pool: &PgPool, dm_id: &str, user_id: &str) -> Result<Value, sqlx::Error> {
    let row: Option<(String, bool)> = sqlx::query_as(
        "SELECT level, sound FROM dm_notify_prefs WHERE dm_id = $1 AND user_id = $2",
    )
    .bind(dm_id)
    .bind(user_id)
    .fetch_optional(pool)
    .await?;
    Ok(match row {
        Some((level, sound)) => json!({ "level": level, "sound": sound }),
        None => json!({ "level": "all", "sound": true }),
    })
}

/// GET `/api/dms/:dmId/notify`.
pub(crate) async fn get_notify(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(dm_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let dm = match dm_for_user(&pool, &dm_id, &user_id).await {
        Ok(Some(dm)) if dm.is_group => dm,
        Ok(_) => return error(StatusCode::NOT_FOUND, "Group not found."),
        Err(db_error) => return db_fail(db_error, "dm lookup"),
    };
    match dm_notify_for(&pool, &dm.id, &user_id).await {
        Ok(value) => Json(value).into_response(),
        Err(db_error) => db_fail(db_error, "dm notify lookup"),
    }
}

/// PUT `/api/dms/:dmId/notify`.
pub(crate) async fn set_notify(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(dm_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("dm-notify:{user_id}"), 60, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let dm = match dm_for_user(&pool, &dm_id, &user_id).await {
        Ok(Some(dm)) if dm.is_group => dm,
        Ok(_) => return error(StatusCode::NOT_FOUND, "Group not found."),
        Err(db_error) => return db_fail(db_error, "dm lookup"),
    };
    let level = js_string_value(body.get("level"));
    if !["all", "mentions", "none"].contains(&level.as_str()) {
        return error(
            StatusCode::BAD_REQUEST,
            "Pick all notices, mentions only, or muted.",
        );
    }
    let sound = body.get("sound") != Some(&Value::Bool(false));
    if let Err(db_error) = sqlx::query(
        "INSERT INTO dm_notify_prefs (dm_id, user_id, level, sound)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (dm_id, user_id) DO UPDATE SET level = EXCLUDED.level, sound = EXCLUDED.sound",
    )
    .bind(&dm.id)
    .bind(&user_id)
    .bind(&level)
    .bind(sound)
    .execute(&pool)
    .await
    {
        return db_fail(db_error, "dm notify save");
    }
    Json(json!({ "ok": true, "level": level, "sound": sound })).into_response()
}

/// GET `/api/dm-invites`.
pub(crate) async fn list_invites(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let rows = match sqlx::query(
        "SELECT i.id AS invite_id, i.dm_id, i.created_at, d.name AS group_name,
                u.id AS inviter_id, u.username AS inviter_username,
                u.display_name AS inviter_name, u.avatar_color AS inviter_color,
                u.avatar_media_id AS inviter_avatar
           FROM dm_group_invites i
           JOIN dms d ON d.id = i.dm_id AND d.is_group = TRUE
           JOIN users u ON u.id = i.inviter_id
          WHERE i.invitee_id = $1
          ORDER BY i.created_at DESC LIMIT 30",
    )
    .bind(&user_id)
    .fetch_all(&pool)
    .await
    {
        Ok(rows) => rows,
        Err(db_error) => return db_fail(db_error, "dm invite list"),
    };
    let mut invites = Vec::with_capacity(rows.len());
    for row in &rows {
        let id: String = match row.try_get("invite_id") {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "dm invite id"),
        };
        let dm_id: String = match row.try_get("dm_id") {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "dm invite dm"),
        };
        let group_name: Option<String> = match row.try_get("group_name") {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "dm invite name"),
        };
        let created_at: i64 = match row.try_get("created_at") {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "dm invite time"),
        };
        let inviter_id: Option<String> = match row.try_get("inviter_id") {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "dm invite inviter id"),
        };
        let inviter = match inviter_id {
            Some(inviter_id) => {
                let username: Option<String> = row.try_get("inviter_username").unwrap_or(None);
                let name: Option<String> = row.try_get("inviter_name").unwrap_or(None);
                let color: Option<String> = row.try_get("inviter_color").unwrap_or(None);
                let avatar: Option<String> = row.try_get("inviter_avatar").unwrap_or(None);
                json!({
                    "id": inviter_id,
                    "username": username,
                    "displayName": name,
                    "avatarColor": color,
                    "avatarUrl": media_url(avatar),
                })
            }
            None => Value::Null,
        };
        invites.push(json!({
            "id": id,
            "dmId": dm_id,
            "groupName": group_name,
            "createdAt": created_at,
            "inviter": inviter,
        }));
    }
    Json(json!({ "invites": invites })).into_response()
}

/// POST `/api/dms/:dmId/invites`.
pub(crate) async fn create_invite(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(dm_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("dm-invite:{user_id}"), 30, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let dm = match dm_for_user(&pool, &dm_id, &user_id).await {
        Ok(Some(dm)) => dm,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Conversation not found."),
        Err(db_error) => return db_fail(db_error, "dm lookup"),
    };
    if !dm.is_group {
        return error(StatusCode::BAD_REQUEST, "Only groups take invitations.");
    }
    let raw_user = match body.get("userId") {
        Some(Value::Null) | None => match body.get("userIds").and_then(Value::as_array) {
            Some(items) => items.first().cloned().unwrap_or(Value::Null),
            None => Value::Null,
        },
        Some(value) => value.clone(),
    };
    let target_id = js_trim(&js_string_value(Some(&raw_user))).to_string();
    if !is_uuid(&target_id) {
        return error(
            StatusCode::BAD_REQUEST,
            "Pick someone from your friend list.",
        );
    }
    if target_id == user_id {
        return error(StatusCode::BAD_REQUEST, "You are already in the group.");
    }
    let exists: Option<String> = match sqlx::query_scalar("SELECT id FROM users WHERE id = $1")
        .bind(&target_id)
        .fetch_optional(&pool)
        .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "invite target lookup"),
    };
    if exists.is_none() {
        return error(StatusCode::NOT_FOUND, "No such person.");
    }
    let current = match dm_member_ids(&pool, &dm.id).await {
        Ok(ids) => ids,
        Err(db_error) => return db_fail(db_error, "group member list"),
    };
    if current.contains(&target_id) {
        return error(StatusCode::CONFLICT, "They are already in this group.");
    }
    if current.len() >= GROUP_MAX {
        return error(
            StatusCode::BAD_REQUEST,
            "Group messages hold up to 10 people.",
        );
    }
    match is_blocked_either(&pool, &user_id, Some(&target_id)).await {
        Ok(true) => {
            return error(
                StatusCode::FORBIDDEN,
                "You cannot invite someone you blocked.",
            )
        }
        Ok(false) => {}
        Err(db_error) => return db_fail(db_error, "invite block lookup"),
    }
    match are_friends(&pool, &user_id, &target_id).await {
        Ok(true) => {}
        Ok(false) => {
            return error(
                StatusCode::FORBIDDEN,
                "You can only invite friends to a group.",
            )
        }
        Err(db_error) => return db_fail(db_error, "invite friend lookup"),
    }
    for member_id in &current {
        match is_blocked_either(&pool, &target_id, Some(member_id)).await {
            Ok(true) => {
                return error(
                    StatusCode::FORBIDDEN,
                    "Someone in this group has blocked that person.",
                )
            }
            Ok(false) => {}
            Err(db_error) => return db_fail(db_error, "invite pair block lookup"),
        }
    }
    let id = Uuid::new_v4().to_string();
    let at_i = at as i64;
    if let Err(db_error) = sqlx::query(
        "INSERT INTO dm_group_invites (id, dm_id, inviter_id, invitee_id, created_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (dm_id, invitee_id) DO UPDATE
           SET id = EXCLUDED.id, inviter_id = EXCLUDED.inviter_id, created_at = EXCLUDED.created_at",
    )
    .bind(&id)
    .bind(&dm.id)
    .bind(&user_id)
    .bind(&target_id)
    .bind(at_i)
    .execute(&pool)
    .await
    {
        return db_fail(db_error, "invite insert");
    }
    let inviter = match user_json(&pool, &user_id).await {
        Ok(value) => value.unwrap_or(Value::Null),
        Err(db_error) => return db_fail(db_error, "invite inviter lookup"),
    };
    let inviter_name = inviter
        .get("displayName")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .or_else(|| inviter.get("username").and_then(Value::as_str))
        .unwrap_or("Someone")
        .to_string();
    let invite = json!({
        "id": id,
        "dmId": dm.id,
        "groupName": dm.name,
        "createdAt": at_i,
        "inviter": inviter,
    });
    crate::realtime_bridge::send_to_user(
        &state,
        &target_id,
        &json!({ "type": "dm:invite", "invite": &invite }),
    );
    if !state.realtime_hub().has_sockets(&target_id) {
        let body = match dm.name.as_deref().filter(|value| !value.is_empty()) {
            Some(name) => format!("Invited you to {name}."),
            None => "Invited you to a group.".to_string(),
        };
        let notice = crate::push::PushNotice {
            title: inviter_name,
            body,
            url: "/dm".to_string(),
            tag: format!("dm-invite-{id}"),
        };
        let pool = pool.clone();
        let target = target_id.clone();
        tokio::spawn(async move {
            crate::push::notify_user(&pool, &target, notice).await;
        });
    }
    (
        StatusCode::CREATED,
        Json(json!({ "ok": true, "inviteId": id, "invite": invite })),
    )
        .into_response()
}

/// POST `/api/dm-invites/:id/accept`.
pub(crate) async fn accept_invite(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(invite_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let invite: Option<(String, String)> = match sqlx::query_as(
        "SELECT dm_id, inviter_id FROM dm_group_invites WHERE id = $1 AND invitee_id = $2",
    )
    .bind(&invite_id)
    .bind(&user_id)
    .fetch_optional(&pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "invite lookup"),
    };
    let Some((dm_id, inviter_id)) = invite else {
        return error(StatusCode::NOT_FOUND, "That invitation is gone.");
    };
    let outcome: Result<(), JoinError> = async {
        let mut tx = pool.begin().await?;
        lock_users(&mut tx, &[user_id.clone(), inviter_id.clone()]).await?;
        let locked: Option<String> = sqlx::query_scalar(
            "SELECT id FROM dm_group_invites WHERE id = $1 AND invitee_id = $2 FOR UPDATE",
        )
        .bind(&invite_id)
        .bind(&user_id)
        .fetch_optional(&mut *tx)
        .await?;
        if locked.is_none() {
            return Err(JoinError::Http(
                StatusCode::NOT_FOUND,
                "That invitation is gone.",
            ));
        }
        accept_group_join(&mut tx, &dm_id, &user_id).await?;
        sqlx::query("DELETE FROM dm_group_invites WHERE dm_id = $1 AND invitee_id = $2")
            .bind(&dm_id)
            .bind(&user_id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }
    .await;
    if let Err(join_error) = outcome {
        return join_error.into_response();
    }
    let Some(updated) = (match dm_by_id(&pool, &dm_id).await {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "group reload"),
    }) else {
        return error(StatusCode::NOT_FOUND, "That group is gone.");
    };
    match dm_payload(&pool, &updated, &user_id).await {
        Ok(payload) => Json(payload).into_response(),
        Err(db_error) => db_fail(db_error, "group payload"),
    }
}

/// POST `/api/dm-invites/:id/decline`.
pub(crate) async fn decline_invite(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(invite_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let removed: Option<(String,)> = match sqlx::query_as(
        "DELETE FROM dm_group_invites WHERE id = $1 AND invitee_id = $2 RETURNING dm_id",
    )
    .bind(&invite_id)
    .bind(&user_id)
    .fetch_optional(&pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "invite decline"),
    };
    if removed.is_none() {
        return error(StatusCode::NOT_FOUND, "That invitation is gone.");
    }
    Json(json!({ "ok": true })).into_response()
}

/// GET `/api/dms/:dmId/invite-link`.
pub(crate) async fn get_invite_link(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(dm_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let dm = match dm_for_user(&pool, &dm_id, &user_id).await {
        Ok(Some(dm)) if dm.is_group => dm,
        Ok(_) => return error(StatusCode::NOT_FOUND, "Group not found."),
        Err(db_error) => return db_fail(db_error, "dm lookup"),
    };
    let code: Option<String> = match sqlx::query_scalar(
        "SELECT code FROM dm_invite_links WHERE dm_id = $1 AND revoked_at IS NULL",
    )
    .bind(&dm.id)
    .fetch_optional(&pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "invite link lookup"),
    };
    let link = match code {
        Some(code) => json!({ "code": code, "path": format!("/dm-invite/{code}") }),
        None => Value::Null,
    };
    Json(json!({ "link": link })).into_response()
}

/// POST `/api/dms/:dmId/invite-link`.
pub(crate) async fn create_invite_link(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(dm_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("dm-link:{user_id}"), 20, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let dm = match dm_for_user(&pool, &dm_id, &user_id).await {
        Ok(Some(dm)) if dm.is_group => dm,
        Ok(_) => return error(StatusCode::NOT_FOUND, "Group not found."),
        Err(db_error) => return db_fail(db_error, "dm lookup"),
    };
    let random = Uuid::new_v4();
    let code = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&random.as_bytes()[..9]);
    if let Err(db_error) = sqlx::query(
        "INSERT INTO dm_invite_links (dm_id, code, created_by, created_at, revoked_at)
         VALUES ($1, $2, $3, $4, NULL)
         ON CONFLICT (dm_id) DO UPDATE SET code = EXCLUDED.code, created_by = EXCLUDED.created_by,
           created_at = EXCLUDED.created_at, revoked_at = NULL",
    )
    .bind(&dm.id)
    .bind(&code)
    .bind(&user_id)
    .bind(at as i64)
    .execute(&pool)
    .await
    {
        return db_fail(db_error, "invite link save");
    }
    (
        StatusCode::CREATED,
        Json(json!({ "link": { "code": code, "path": format!("/dm-invite/{code}") } })),
    )
        .into_response()
}

/// DELETE `/api/dms/:dmId/invite-link`.
pub(crate) async fn revoke_invite_link(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(dm_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let dm = match dm_for_user(&pool, &dm_id, &user_id).await {
        Ok(Some(dm)) if dm.is_group => dm,
        Ok(_) => return error(StatusCode::NOT_FOUND, "Group not found."),
        Err(db_error) => return db_fail(db_error, "dm lookup"),
    };
    if let Err(db_error) = sqlx::query(
        "UPDATE dm_invite_links SET revoked_at = $1
          WHERE dm_id = $2 AND revoked_at IS NULL",
    )
    .bind(now_ms() as i64)
    .bind(&dm.id)
    .execute(&pool)
    .await
    {
        return db_fail(db_error, "invite link revoke");
    }
    Json(json!({ "ok": true })).into_response()
}

/// POST `/api/dm-invite-links/:code/join`.
pub(crate) async fn join_invite_link(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(code): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("dm-link-join:{user_id}"), 20, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let code = code.trim().to_string();
    let row: Option<(String, String)> = match sqlx::query_as(
        "SELECT l.dm_id, l.created_by FROM dm_invite_links l
           JOIN dms d ON d.id = l.dm_id AND d.is_group = TRUE
          WHERE l.code = $1 AND l.revoked_at IS NULL",
    )
    .bind(&code)
    .fetch_optional(&pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "invite link join lookup"),
    };
    let Some((dm_id, created_by)) = row else {
        return error(StatusCode::NOT_FOUND, "That invite link is not active.");
    };
    let outcome: Result<(), JoinError> = async {
        let mut tx = pool.begin().await?;
        lock_users(&mut tx, &[user_id.clone(), created_by.clone()]).await?;
        accept_group_join(&mut tx, &dm_id, &user_id).await?;
        tx.commit().await?;
        Ok(())
    }
    .await;
    if let Err(join_error) = outcome {
        return join_error.into_response();
    }
    let Some(updated) = (match dm_by_id(&pool, &dm_id).await {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "group reload"),
    }) else {
        return error(StatusCode::NOT_FOUND, "That group is gone.");
    };
    match dm_payload(&pool, &updated, &user_id).await {
        Ok(payload) => Json(payload).into_response(),
        Err(db_error) => db_fail(db_error, "group payload"),
    }
}

/* ---------------------------------------------------------------- missed */

fn missed_view(row: &sqlx::postgres::PgRow) -> Result<Value, sqlx::Error> {
    let id: String = row.try_get("id")?;
    let dm_id: String = row.try_get("dm_id")?;
    let created_at: i64 = row.try_get("created_at")?;
    let caller_id: String = row.try_get("caller_id")?;
    let username: Option<String> = row.try_get("username")?;
    let display_name: Option<String> = row.try_get("display_name")?;
    let avatar_color: Option<String> = row.try_get("avatar_color")?;
    let avatar_media: Option<String> = row.try_get("avatar_media")?;
    Ok(json!({
        "id": id,
        "dmId": dm_id,
        "createdAt": created_at,
        "caller": {
            "id": caller_id,
            "username": username,
            "displayName": display_name.unwrap_or_else(|| "Someone".to_string()),
            "avatarColor": avatar_color.unwrap_or_else(|| "#5865f2".to_string()),
            "avatarUrl": media_url(avatar_media),
        },
    }))
}

/// GET `/api/dms/:dmId/missed`.
pub(crate) async fn list_missed(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(dm_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let dm = match dm_for_user(&pool, &dm_id, &user_id).await {
        Ok(Some(dm)) => dm,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Conversation not found."),
        Err(db_error) => return db_fail(db_error, "dm lookup"),
    };
    let rows = match sqlx::query(
        "SELECT m.*, u.username, u.display_name, u.avatar_color,
                u.avatar_media_id AS avatar_media
           FROM dm_missed_calls m
           LEFT JOIN users u ON u.id = m.caller_id
          WHERE m.dm_id = $1 AND m.user_id = $2
          ORDER BY m.created_at DESC LIMIT 5",
    )
    .bind(&dm.id)
    .bind(&user_id)
    .fetch_all(&pool)
    .await
    {
        Ok(rows) => rows,
        Err(db_error) => return db_fail(db_error, "missed call list"),
    };
    let mut missed = Vec::with_capacity(rows.len());
    for row in &rows {
        match missed_view(row) {
            Ok(value) => missed.push(value),
            Err(db_error) => return db_fail(db_error, "missed call shape"),
        }
    }
    Json(json!({ "missed": missed })).into_response()
}

/// POST `/api/dms/:dmId/missed`.
pub(crate) async fn add_missed(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(dm_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("dm-missed:{user_id}"), 30, 60_000, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let dm = match dm_for_user(&pool, &dm_id, &user_id).await {
        Ok(Some(dm)) => dm,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Conversation not found."),
        Err(db_error) => return db_fail(db_error, "dm lookup"),
    };
    let caller_id = js_string_value(body.get("callerId"));
    let caller: Option<String> = match sqlx::query_scalar("SELECT id FROM users WHERE id = $1")
        .bind(&caller_id)
        .fetch_optional(&pool)
        .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "missed caller lookup"),
    };
    if caller.is_none() {
        return error(StatusCode::NOT_FOUND, "No such person.");
    }
    if caller_id == user_id {
        return error(StatusCode::BAD_REQUEST, "You cannot miss your own call.");
    }
    let member: Option<i32> =
        match sqlx::query_scalar("SELECT 1 FROM dm_members WHERE dm_id = $1 AND user_id = $2")
            .bind(&dm.id)
            .bind(&caller_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "missed caller member lookup"),
        };
    if member.is_none() {
        return error(
            StatusCode::BAD_REQUEST,
            "That person is not in this conversation.",
        );
    }
    let id = Uuid::new_v4().to_string();
    let at_i = at as i64;
    if let Err(db_error) = sqlx::query(
        "INSERT INTO dm_missed_calls (id, dm_id, user_id, caller_id, created_at)
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(&id)
    .bind(&dm.id)
    .bind(&user_id)
    .bind(&caller_id)
    .bind(at_i)
    .execute(&pool)
    .await
    {
        return db_fail(db_error, "missed call insert");
    }
    if let Err(db_error) =
        sqlx::query("DELETE FROM dm_missed_calls WHERE user_id = $1 AND created_at < $2")
            .bind(&user_id)
            .bind(at_i - 7 * 24 * 60 * 60_000)
            .execute(&pool)
            .await
    {
        return db_fail(db_error, "missed call cleanup");
    }
    let row = match sqlx::query(
        "SELECT m.*, u.username, u.display_name, u.avatar_color,
                u.avatar_media_id AS avatar_media
           FROM dm_missed_calls m LEFT JOIN users u ON u.id = m.caller_id
          WHERE m.id = $1",
    )
    .bind(&id)
    .fetch_optional(&pool)
    .await
    {
        Ok(Some(row)) => row,
        Ok(None) => {
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not save the missed call.",
            )
        }
        Err(db_error) => return db_fail(db_error, "missed call reload"),
    };
    match missed_view(&row) {
        Ok(view) => (StatusCode::CREATED, Json(json!({ "missed": view }))).into_response(),
        Err(db_error) => db_fail(db_error, "missed call shape"),
    }
}

/// DELETE `/api/dms/:dmId/missed/:missedId`.
pub(crate) async fn delete_missed(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((dm_id, missed_id)): Path<(String, String)>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let dm = match dm_for_user(&pool, &dm_id, &user_id).await {
        Ok(Some(dm)) => dm,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Conversation not found."),
        Err(db_error) => return db_fail(db_error, "dm lookup"),
    };
    if let Err(db_error) =
        sqlx::query("DELETE FROM dm_missed_calls WHERE id = $1 AND dm_id = $2 AND user_id = $3")
            .bind(&missed_id)
            .bind(&dm.id)
            .bind(&user_id)
            .execute(&pool)
            .await
    {
        return db_fail(db_error, "missed call delete");
    }
    Json(json!({ "ok": true })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn media_ids_prefer_the_list_then_the_first_field() {
        let first = "first".to_string();
        let list = vec!["a".to_string(), "b".to_string()];
        assert_eq!(media_ids_of(Some(&first), Some(&list)), list);
        assert_eq!(
            media_ids_of(Some(&first), Some(&Vec::new())),
            vec!["first".to_string()]
        );
        assert_eq!(media_ids_of(Some(&first), None), vec!["first".to_string()]);
        assert!(media_ids_of(None, None).is_empty());
    }

    #[test]
    fn group_names_follow_node() {
        assert_eq!(
            group_name("  Game   night "),
            Some("Game night".to_string())
        );
        assert_eq!(group_name("   "), None);
        assert_eq!(group_name(""), None);
    }

    #[test]
    fn ordered_pairs_sort_ids() {
        assert_eq!(ordered_pair("b", "a"), ("a".to_string(), "b".to_string()));
        assert_eq!(ordered_pair("a", "b"), ("a".to_string(), "b".to_string()));
    }
}
