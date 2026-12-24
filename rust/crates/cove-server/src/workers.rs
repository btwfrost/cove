//! Background workers ported from Node `scheduled.mjs`, `renewals.mjs`,
//! `index.mjs` session purge and `policy.mjs` message retention. Push notice
//! delivery is limited to validation/cleanup in `push.rs`; encrypted Web Push
//! send needs crypto crates that are not direct dependencies.

use crate::access::{
    channel_access, channel_allows, channel_for, dm_for_user, is_blocked_either, member_timeout,
    needs_screening, other_member,
};
use crate::auth::{public_user, rate_wait_seconds, take_rate_limit, truncate_utf16};
use crate::insights::bump_once;
use crate::push::{notify_user, PushNotice};
use crate::realtime_bridge::{broadcast_channel, send_to_user};
use crate::{now_ms, AppState};
use serde_json::{json, Map, Value};
use sqlx::postgres::PgRow;
use sqlx::{PgPool, Row};
use std::collections::HashMap;
use std::time::Duration;
use uuid::Uuid;

const DAY_MS: i64 = 24 * 60 * 60 * 1000;
const MAX_DUE_PER_TICK: usize = 20;

type ClaimedRow = (String, String, String, String, String, i64, i64);

#[derive(Debug, Clone)]
struct ScheduledItem {
    id: String,
    user_id: String,
    scope: String,
    target_id: String,
    content: String,
    created_at: i64,
}

#[derive(Debug, Clone)]
struct DmInfo {
    id: String,
    name: Option<String>,
    is_group: bool,
    request_state: String,
    requested_by: Option<String>,
    requested_at: Option<i64>,
    user_a: Option<String>,
    user_b: Option<String>,
}

fn suspension_active(row: &PgRow, at: u64) -> bool {
    let suspended_at: Option<i64> = row.try_get("suspended_at").unwrap_or(None);
    if suspended_at.is_none_or(|value| value == 0) {
        return false;
    }
    let until: Option<i64> = row.try_get("suspended_until").unwrap_or(None);
    match until {
        None => true,
        Some(value) => value > at as i64,
    }
}

fn is_bot_row(row: &PgRow) -> bool {
    row.try_get::<Option<bool>, _>("is_bot")
        .ok()
        .flatten()
        .unwrap_or(false)
}

fn display_name_of(row: &PgRow) -> String {
    let display: String = row.try_get("display_name").unwrap_or_default();
    if !display.is_empty() {
        return display;
    }
    row.try_get("username").unwrap_or_default()
}

fn user_json_row(row: &PgRow) -> Result<Value, sqlx::Error> {
    Ok(serde_json::to_value(public_user(row)?).unwrap_or(Value::Null))
}

async fn user_json(pool: &PgPool, id: &str) -> Result<Value, sqlx::Error> {
    let row = sqlx::query("SELECT * FROM users WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await?;
    match row {
        Some(row) => user_json_row(&row),
        None => Ok(Value::Null),
    }
}

fn mentions_everyone(content: &str) -> bool {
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

fn message_shape(
    id: &str,
    channel_id: &str,
    author_id: &str,
    content: &str,
    created_at: i64,
) -> Value {
    json!({
        "id": id,
        "channelId": channel_id,
        "authorId": author_id,
        "content": content,
        "createdAt": created_at,
        "editedAt": null,
        "reactions": {},
        "replyTo": null,
        "replyCount": 0,
        "pinned": false,
        "attachments": [],
        "mediaUrl": null,
        "mediaType": null,
        "mediaName": null,
        "mediaSize": null,
    })
}

fn dm_message_shape(
    id: &str,
    dm_id: &str,
    author_id: &str,
    content: &str,
    created_at: i64,
    author: &Value,
) -> Value {
    json!({
        "id": id,
        "dmId": dm_id,
        "authorId": author_id,
        "author": author,
        "content": content,
        "createdAt": created_at,
        "editedAt": null,
        "attachments": [],
        "mediaUrl": null,
        "mediaType": null,
        "mediaName": null,
        "mediaSize": null,
    })
}

async fn defer_scheduled(
    pool: &PgPool,
    item: &ScheduledItem,
    delay_ms: i64,
    now: u64,
) -> Result<(), sqlx::Error> {
    let send_at = now as i64 + delay_ms.max(250);
    sqlx::query(
        "INSERT INTO scheduled_messages (id, user_id, scope, target_id, content, send_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (id) DO NOTHING",
    )
    .bind(&item.id)
    .bind(&item.user_id)
    .bind(&item.scope)
    .bind(&item.target_id)
    .bind(&item.content)
    .bind(send_at)
    .bind(item.created_at)
    .execute(pool)
    .await?;
    Ok(())
}

/// True when the message must be deferred or dropped because a channel guard
/// is still open. Mirrors Node `deferForChannelGuard`.
async fn defer_for_channel_guard(
    pool: &PgPool,
    item: &ScheduledItem,
    channel: &crate::access::Channel,
    is_bot: bool,
    now: u64,
) -> Result<bool, sqlx::Error> {
    if member_timeout(pool, &channel.guild_id, &item.user_id, now as i64).await? > now as i64 {
        return Ok(true);
    }
    let Some(send) = channel_access(pool, &channel.id, &channel.guild_id, &item.user_id).await?
    else {
        return Ok(true);
    };
    if !channel_allows(&send, "sendMessages") {
        return Ok(true);
    }
    if mentions_everyone(&item.content) && !channel_allows(&send, "mentionEveryone") {
        tracing::warn!(id = %item.id, "scheduled message dropped: author cannot ping everyone");
        return Ok(true);
    }
    if crate::messages::new_member_pause(pool, channel, &item.user_id, is_bot, now).await? {
        let key = format!("new-member:{}:{}", item.user_id, channel.guild_id);
        let wait = rate_wait_seconds(&key, now).max(1);
        defer_scheduled(pool, item, wait as i64 * 1000, now).await?;
        return Ok(true);
    }
    if channel.slowmode_seconds > 0 {
        let key = format!("slow:{}:{}", item.user_id, channel.id);
        if !take_rate_limit(&key, 1, channel.slowmode_seconds as u64 * 1000, now) {
            let wait = rate_wait_seconds(&key, now).max(1);
            defer_scheduled(pool, item, wait as i64 * 1000, now).await?;
            return Ok(true);
        }
    }
    Ok(false)
}

async fn deliver_channel_scheduled(
    state: &AppState,
    pool: &PgPool,
    item: &ScheduledItem,
    user_row: &PgRow,
    now: u64,
) -> Result<(), sqlx::Error> {
    let Some(channel) = channel_for(pool, &item.target_id, &item.user_id).await? else {
        return Ok(());
    };
    if channel.kind != "text" {
        return Ok(());
    }
    let Some(send) = channel_access(pool, &channel.id, &channel.guild_id, &item.user_id).await?
    else {
        return Ok(());
    };
    if !channel_allows(&send, "sendMessages") {
        return Ok(());
    }
    if needs_screening(pool, &channel.guild_id, &item.user_id).await? {
        tracing::warn!(id = %item.id, "scheduled message dropped: member has not accepted the current rules");
        return Ok(());
    }
    let is_bot = is_bot_row(user_row);
    if let Some((_status, error)) = crate::automod::enforce_automod(
        pool,
        &channel.guild_id,
        &channel.id,
        &item.user_id,
        is_bot,
        &item.content,
        now,
    )
    .await?
    {
        tracing::warn!(id = %item.id, %error, "scheduled message dropped by AutoMod");
        return Ok(());
    }
    if defer_for_channel_guard(pool, item, &channel, is_bot, now).await? {
        return Ok(());
    }
    let id = Uuid::new_v4().to_string();
    let at = now as i64;
    sqlx::query(
        "INSERT INTO messages (id, channel_id, author_id, content, created_at)
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(&id)
    .bind(&channel.id)
    .bind(&item.user_id)
    .bind(&item.content)
    .bind(at)
    .execute(pool)
    .await?;
    bump_once(pool, "first_message", &item.user_id, true).await;
    let author = user_json_row(user_row)?;
    let payload = json!({
        "type": "message:create",
        "message": message_shape(&id, &channel.id, &item.user_id, &item.content, at),
        "author": author,
    });
    broadcast_channel(state, &channel.id, &channel.guild_id, payload, None).await;
    crate::messages::deliver_mentions(pool, &channel, &item.user_id, &id, &item.content, at).await;
    Ok(())
}

async fn dm_info(pool: &PgPool, dm_id: &str) -> Result<Option<DmInfo>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT id, name, is_group, request_state, requested_by, requested_at, user_a, user_b
           FROM dms WHERE id = $1",
    )
    .bind(dm_id)
    .fetch_optional(pool)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    Ok(Some(DmInfo {
        id: row.try_get("id")?,
        name: row.try_get("name")?,
        is_group: row.try_get("is_group")?,
        request_state: row.try_get("request_state")?,
        requested_by: row.try_get("requested_by")?,
        requested_at: row.try_get("requested_at")?,
        user_a: row.try_get("user_a")?,
        user_b: row.try_get("user_b")?,
    }))
}

fn info_other_member(info: &DmInfo, user_id: &str) -> Option<String> {
    if info.is_group {
        return None;
    }
    if info.user_a.as_deref() == Some(user_id) {
        info.user_b.clone()
    } else {
        info.user_a.clone()
    }
}

async fn dm_member_ids(pool: &PgPool, info: &DmInfo) -> Result<Vec<String>, sqlx::Error> {
    let rows: Vec<String> = sqlx::query_scalar(
        "SELECT user_id FROM dm_members WHERE dm_id = $1 ORDER BY joined_at, user_id",
    )
    .bind(&info.id)
    .fetch_all(pool)
    .await?;
    if !rows.is_empty() {
        return Ok(rows);
    }
    Ok([info.user_a.clone(), info.user_b.clone()]
        .into_iter()
        .flatten()
        .collect())
}

async fn dm_members_json(pool: &PgPool, info: &DmInfo) -> Result<Vec<Value>, sqlx::Error> {
    let rows = sqlx::query(
        "SELECT u.* FROM dm_members m
           JOIN users u ON u.id = m.user_id
          WHERE m.dm_id = $1
          ORDER BY m.joined_at, u.display_name",
    )
    .bind(&info.id)
    .fetch_all(pool)
    .await?;
    if !rows.is_empty() {
        let mut members = Vec::with_capacity(rows.len());
        for row in rows {
            members.push(user_json_row(&row)?);
        }
        return Ok(members);
    }
    let ids: Vec<String> = [info.user_a.clone(), info.user_b.clone()]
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
        members.push(user_json_row(&row)?);
    }
    Ok(members)
}

/// Node `dmPayload` for a viewer; the newest message is passed in because the
/// scheduled worker just stored it.
async fn dm_view_for(
    pool: &PgPool,
    info: &DmInfo,
    viewer_id: &str,
    last_message: &Value,
) -> Result<(Value, i64), sqlx::Error> {
    let last_read: Option<i64> =
        sqlx::query_scalar("SELECT last_read_at FROM dm_reads WHERE dm_id = $1 AND user_id = $2")
            .bind(&info.id)
            .bind(viewer_id)
            .fetch_optional(pool)
            .await?;
    let last_read = last_read.unwrap_or(0);
    let unread: i64 = sqlx::query_scalar(
        "SELECT COUNT(*)::bigint FROM dm_messages
          WHERE dm_id = $1 AND author_id <> $2 AND created_at > $3",
    )
    .bind(&info.id)
    .bind(viewer_id)
    .bind(last_read)
    .fetch_one(pool)
    .await?;
    let pending = !info.is_group && info.request_state == "pending";
    let base = json!({
        "id": info.id,
        "isGroup": info.is_group,
        "name": if info.is_group { json!(info.name) } else { Value::Null },
        "lastReadAt": last_read,
        "requestState": if pending { "pending" } else { "accepted" },
        "requestedBy": if pending { json!(info.requested_by) } else { Value::Null },
        "requestedAt": if pending { json!(info.requested_at.filter(|value| *value != 0)) } else { Value::Null },
        "lastMessage": last_message,
    });
    let mut map = match base {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    if info.is_group {
        let members = dm_members_json(pool, info).await?;
        map.insert("peer".to_string(), Value::Null);
        map.insert("members".to_string(), Value::Array(members));
        return Ok((Value::Object(map), unread));
    }
    let peer_id = info_other_member(info, viewer_id);
    let peer = match peer_id {
        Some(id) => user_json(pool, &id).await?,
        None => Value::Null,
    };
    map.insert("peer".to_string(), peer);
    Ok((Value::Object(map), if pending { 0 } else { unread }))
}

async fn deliver_dm_scheduled(
    state: &AppState,
    pool: &PgPool,
    item: &ScheduledItem,
    user_row: &PgRow,
    now: u64,
) -> Result<(), sqlx::Error> {
    let Some(dm) = dm_for_user(pool, &item.target_id, &item.user_id).await? else {
        return Ok(());
    };
    if !dm.is_group {
        if dm.request_state != "accepted" {
            return Ok(());
        }
        let Some(peer_id) = other_member(&dm, &item.user_id) else {
            return Ok(());
        };
        if is_blocked_either(pool, &item.user_id, Some(peer_id.as_str())).await? {
            return Ok(());
        }
    }
    let id = Uuid::new_v4().to_string();
    let at = now as i64;
    sqlx::query(
        "INSERT INTO dm_messages (id, dm_id, author_id, content, created_at)
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(&id)
    .bind(&item.target_id)
    .bind(&item.user_id)
    .bind(&item.content)
    .bind(at)
    .execute(pool)
    .await?;
    bump_once(pool, "first_message", &item.user_id, true).await;
    let author = user_json_row(user_row)?;
    let message = dm_message_shape(
        &id,
        &item.target_id,
        &item.user_id,
        &item.content,
        at,
        &author,
    );
    let sender_name = display_name_of(user_row);
    let push_body = truncate_utf16(&item.content, 80);
    if dm.is_group {
        deliver_group_dm(
            state,
            pool,
            item,
            &sender_name,
            &push_body,
            &message,
            &author,
        )
        .await?;
    } else {
        let payload = json!({
            "type": "dm:create",
            "dmId": item.target_id,
            "message": message,
            "author": author,
        });
        send_to_user(state, &item.user_id, &payload);
        let Some(peer_id) = other_member(&dm, &item.user_id) else {
            return Ok(());
        };
        send_to_user(state, &peer_id, &payload);
        if !state.realtime_hub().has_sockets(&peer_id) {
            notify_user(
                pool,
                &peer_id,
                PushNotice {
                    title: sender_name,
                    body: push_body,
                    url: format!("/dm/{}", item.target_id),
                    tag: format!("dm-{}", item.target_id),
                },
            )
            .await;
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn deliver_group_dm(
    state: &AppState,
    pool: &PgPool,
    item: &ScheduledItem,
    sender_name: &str,
    push_body: &str,
    message: &Value,
    author: &Value,
) -> Result<(), sqlx::Error> {
    let Some(info) = dm_info(pool, &item.target_id).await? else {
        return Ok(());
    };
    let member_ids = dm_member_ids(pool, &info).await?;
    let prefs: HashMap<String, (String, bool)> = sqlx::query_as::<_, (String, String, bool)>(
        "SELECT user_id, level, sound FROM dm_notify_prefs WHERE dm_id = $1",
    )
    .bind(&item.target_id)
    .fetch_all(pool)
    .await?
    .into_iter()
    .map(|(user_id, level, sound)| (user_id, (level, sound)))
    .collect();
    let people: HashMap<String, (String, String)> = if member_ids.is_empty() {
        HashMap::new()
    } else {
        sqlx::query_as::<_, (String, String, String)>(
            "SELECT id, username, display_name FROM users WHERE id = ANY($1::text[])",
        )
        .bind(&member_ids)
        .fetch_all(pool)
        .await?
        .into_iter()
        .map(|(id, username, display_name)| (id, (username, display_name)))
        .collect()
    };
    let lower = item.content.to_lowercase();
    for member_id in &member_ids {
        let (dm_view, unread) = dm_view_for(pool, &info, member_id, message).await?;
        let (level, sound) = prefs
            .get(member_id)
            .cloned()
            .unwrap_or_else(|| ("all".to_string(), true));
        let mentioned = people
            .get(member_id)
            .is_some_and(|(username, display_name)| {
                !lower.is_empty()
                    && (lower.contains(&format!("@{}", username.to_lowercase()))
                        || lower.contains(&format!("@{}", display_name.to_lowercase())))
            });
        let muted = level == "none";
        let silent = muted || !sound || (level == "mentions" && !mentioned);
        let push_wanted = !muted && sound && (level != "mentions" || mentioned);
        let payload = json!({
            "type": "dm:create",
            "dmId": item.target_id,
            "message": message,
            "author": author,
            "dm": dm_view,
            "unread": unread,
            "silent": silent,
        });
        send_to_user(state, member_id, &payload);
        if member_id != &item.user_id && push_wanted && !state.realtime_hub().has_sockets(member_id)
        {
            let title = match &info.name {
                Some(name) if !name.is_empty() => format!("{sender_name} · {name}"),
                _ => sender_name.to_string(),
            };
            notify_user(
                pool,
                member_id,
                PushNotice {
                    title,
                    body: push_body.to_string(),
                    url: format!("/dm/{}", item.target_id),
                    tag: format!("dm-{}", item.target_id),
                },
            )
            .await;
        }
    }
    Ok(())
}

/// Node `deliverDue`: claims due rows atomically and delivers up to 20 per
/// tick. Returns the number of due rows processed.
pub(crate) async fn deliver_due_scheduled(state: &AppState, now: u64) -> usize {
    let Some(pool) = state.db.clone() else {
        return 0;
    };
    let mut processed = 0usize;
    for _ in 0..MAX_DUE_PER_TICK {
        let claimed: Result<Option<ClaimedRow>, sqlx::Error> = sqlx::query_as(
            "DELETE FROM scheduled_messages
                  WHERE id = (
                    SELECT id FROM scheduled_messages
                     WHERE send_at <= $1
                     ORDER BY send_at ASC
                     LIMIT 1
                     FOR UPDATE SKIP LOCKED
                  )
                  RETURNING id, user_id, scope, target_id, content, send_at, created_at",
        )
        .bind(now as i64)
        .fetch_optional(&pool)
        .await;
        let claimed = match claimed {
            Ok(Some((id, user_id, scope, target_id, content, _send_at, created_at))) => {
                ScheduledItem {
                    id,
                    user_id,
                    scope,
                    target_id,
                    content,
                    created_at,
                }
            }
            Ok(None) => break,
            Err(db_error) => {
                tracing::warn!(%db_error, "scheduled claim failed");
                break;
            }
        };
        processed += 1;
        let user_row = match sqlx::query("SELECT * FROM users WHERE id = $1")
            .bind(&claimed.user_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(Some(row)) => row,
            Ok(None) => continue,
            Err(db_error) => {
                tracing::warn!(%db_error, "scheduled user lookup failed");
                continue;
            }
        };
        if suspension_active(&user_row, now) {
            continue;
        }
        let result = if claimed.scope == "channel" {
            deliver_channel_scheduled(state, &pool, &claimed, &user_row, now).await
        } else if claimed.scope == "dm" {
            deliver_dm_scheduled(state, &pool, &claimed, &user_row, now).await
        } else {
            Ok(())
        };
        if let Err(db_error) = result {
            tracing::warn!(%db_error, id = %claimed.id, "scheduled delivery failed");
        }
    }
    processed
}

/// Node `purgeSessions`: deletes expired session rows.
pub(crate) async fn purge_sessions(pool: &PgPool, now: u64) -> Result<u64, sqlx::Error> {
    let result = sqlx::query("DELETE FROM sessions WHERE created_at < $1")
        .bind(now as i64 - crate::account::SESSION_MS)
        .execute(pool)
        .await?;
    Ok(result.rows_affected())
}

/// Node `policy.mjs` `prune`: deletes old messages in servers with a
/// retention window after unhooking fresh replies from old parents.
pub(crate) async fn prune_retention(pool: &PgPool, now: u64) -> Result<u64, sqlx::Error> {
    let guilds: Vec<(String, Option<i32>)> =
        sqlx::query_as("SELECT id, retention_days FROM guilds WHERE retention_days IS NOT NULL")
            .fetch_all(pool)
            .await?;
    let mut removed = 0u64;
    for (guild_id, days) in guilds {
        let Some(days) = days else {
            continue;
        };
        if days < 1 {
            continue;
        }
        let cutoff = now as i64 - days as i64 * DAY_MS;
        sqlx::query(
            "UPDATE messages SET parent_id = NULL
              WHERE parent_id IN (
                SELECT id FROM messages
                 WHERE created_at < $1
                   AND channel_id IN (SELECT id FROM channels WHERE guild_id = $2)
              )",
        )
        .bind(cutoff)
        .bind(&guild_id)
        .execute(pool)
        .await?;
        let result = sqlx::query(
            "DELETE FROM messages
              WHERE created_at < $1
                AND channel_id IN (SELECT id FROM channels WHERE guild_id = $2)",
        )
        .bind(cutoff)
        .bind(&guild_id)
        .execute(pool)
        .await?;
        removed += result.rows_affected();
    }
    Ok(removed)
}

async fn scheduled_tick(state: &AppState) {
    let now = now_ms();
    deliver_due_scheduled(state, now).await;
}

async fn renewal_tick(pool: &PgPool) {
    let run = crate::renewals::run_renewal_reminders(pool, now_ms() as i64).await;
    if !run.off && run.due > 0 {
        tracing::debug!(due = run.due, sent = run.sent, "renewal reminder tick");
    }
}

async fn session_tick(pool: &PgPool) {
    if let Err(db_error) = purge_sessions(pool, now_ms()).await {
        tracing::warn!(%db_error, "session purge failed");
    }
}

async fn retention_tick(pool: &PgPool) {
    if let Err(db_error) = prune_retention(pool, now_ms()).await {
        tracing::warn!(%db_error, "retention prune failed");
    }
}

/// Starts the background workers Node starts at boot: scheduled messages
/// (every 2s), renewal reminders (first after 90s, then every 6h), session
/// purge (now, then hourly) and message retention (now, then hourly). Media
/// prune stays its own `spawn_media_prune` task.
pub fn spawn_workers(state: AppState) {
    if state.db.is_none() {
        return;
    }
    let pool = state.db.clone().unwrap_or_else(|| unreachable!());
    let scheduled_state = state.clone();
    tokio::spawn(async move {
        loop {
            scheduled_tick(&scheduled_state).await;
            tokio::time::sleep(Duration::from_millis(2000)).await;
        }
    });
    let renewal_pool = pool.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(90_000)).await;
        loop {
            renewal_tick(&renewal_pool).await;
            tokio::time::sleep(Duration::from_millis(6 * 60 * 60 * 1000)).await;
        }
    });
    let session_pool = pool.clone();
    tokio::spawn(async move {
        loop {
            session_tick(&session_pool).await;
            tokio::time::sleep(Duration::from_millis(60 * 60 * 1000)).await;
        }
    });
    let retention_pool = pool;
    tokio::spawn(async move {
        loop {
            retention_tick(&retention_pool).await;
            tokio::time::sleep(Duration::from_millis(60 * 60 * 1000)).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::postgres::PgPoolOptions;

    #[test]
    fn scheduled_helpers_match_node_shapes() {
        assert!(mentions_everyone("hi @everyone"));
        assert!(mentions_everyone("@here now"));
        assert!(mentions_everyone("hi @EVERYONE!"));
        assert!(!mentions_everyone("@everyone2"));
        assert!(!mentions_everyone("@here_x"));
        assert!(!mentions_everyone("@everybody"));
        let shape = message_shape("m1", "c1", "u1", "hello", 123);
        assert_eq!(shape["id"], "m1");
        assert_eq!(shape["channelId"], "c1");
        assert_eq!(shape["createdAt"], 123);
        assert_eq!(shape["reactions"], json!({}));
        assert_eq!(shape["attachments"], json!([]));
        assert_eq!(shape["mediaUrl"], Value::Null);
    }

    async fn test_pool() -> Option<PgPool> {
        let Ok(url) = std::env::var("DATABASE_URL") else {
            eprintln!("DATABASE_URL is not set; skipping workers database test");
            return None;
        };
        let pool = PgPoolOptions::new()
            .max_connections(2)
            .connect(&url)
            .await
            .expect("connect to the test database");
        cove_db::migrate(&pool)
            .await
            .expect("migrate the test database");
        Some(pool)
    }

    async fn seed_user(pool: &PgPool, prefix: &str) -> String {
        let id = Uuid::new_v4().to_string();
        let username = format!("{prefix}{}", &id[..8]);
        sqlx::query(
            "INSERT INTO users (id, username, display_name, password_hash, avatar_color, tag, created_at)
             VALUES ($1, $2, $3, 'x', '#123456', '0001', 1)",
        )
        .bind(&id)
        .bind(&username)
        .bind(format!("Worker {prefix}"))
        .execute(pool)
        .await
        .expect("seed user");
        id
    }

    #[tokio::test]
    async fn scheduled_channel_and_dm_delivery_matches_due_rows() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let author = seed_user(&pool, "wa").await;
        let peer = seed_user(&pool, "wp").await;
        let guild_id = Uuid::new_v4().to_string();
        let channel_id = Uuid::new_v4().to_string();
        let dm_id = Uuid::new_v4().to_string();
        let now = now_ms();
        sqlx::query(
            "INSERT INTO guilds (id, name, icon_color, owner_id, listed, created_at)
             VALUES ($1, 'Worker Guild', '#123456', $2, FALSE, 1)",
        )
        .bind(&guild_id)
        .bind(&author)
        .execute(&pool)
        .await
        .expect("seed guild");
        sqlx::query(
            "INSERT INTO guild_members (guild_id, user_id, role, joined_at)
             VALUES ($1, $2, 'owner', $3)",
        )
        .bind(&guild_id)
        .bind(&author)
        .bind(now as i64 - 60_000)
        .execute(&pool)
        .await
        .expect("seed membership");
        sqlx::query(
            "INSERT INTO channels (id, guild_id, name, type, created_at)
             VALUES ($1, $2, 'general', 'text', 1)",
        )
        .bind(&channel_id)
        .bind(&guild_id)
        .execute(&pool)
        .await
        .expect("seed channel");
        sqlx::query(
            "INSERT INTO dms (id, user_a, user_b, is_group, created_at)
             VALUES ($1, $2, $3, FALSE, 1)",
        )
        .bind(&dm_id)
        .bind(&author)
        .bind(&peer)
        .execute(&pool)
        .await
        .expect("seed dm");
        for member in [&author, &peer] {
            sqlx::query("INSERT INTO dm_members (dm_id, user_id, joined_at) VALUES ($1, $2, 1)")
                .bind(&dm_id)
                .bind(member)
                .execute(&pool)
                .await
                .expect("seed dm member");
        }
        let channel_item = Uuid::new_v4().to_string();
        let dm_item = Uuid::new_v4().to_string();
        let future_item = Uuid::new_v4().to_string();
        for (id, scope, target, content, send_at) in [
            (
                &channel_item,
                "channel",
                &channel_id,
                "later in channel",
                now as i64 - 1000,
            ),
            (&dm_item, "dm", &dm_id, "later in dm", now as i64 - 500),
            (
                &future_item,
                "channel",
                &channel_id,
                "not due",
                now as i64 + 60_000,
            ),
        ] {
            sqlx::query(
                "INSERT INTO scheduled_messages (id, user_id, scope, target_id, content, send_at, created_at)
                 VALUES ($1, $2, $3, $4, $5, $6, 1)",
            )
            .bind(id)
            .bind(&author)
            .bind(scope)
            .bind(target)
            .bind(content)
            .bind(send_at)
            .execute(&pool)
            .await
            .expect("seed scheduled");
        }

        let state = AppState::new("test", Some(pool.clone()), None);
        let processed = deliver_due_scheduled(&state, now).await;
        assert_eq!(processed, 2);

        let channel_message: Option<String> =
            sqlx::query_scalar("SELECT content FROM messages WHERE channel_id = $1")
                .bind(&channel_id)
                .fetch_optional(&pool)
                .await
                .expect("read channel message");
        assert_eq!(channel_message.as_deref(), Some("later in channel"));
        let dm_message: Option<String> =
            sqlx::query_scalar("SELECT content FROM dm_messages WHERE dm_id = $1")
                .bind(&dm_id)
                .fetch_optional(&pool)
                .await
                .expect("read dm message");
        assert_eq!(dm_message.as_deref(), Some("later in dm"));
        let remaining: Vec<String> =
            sqlx::query_scalar("SELECT id FROM scheduled_messages WHERE user_id = $1")
                .bind(&author)
                .fetch_all(&pool)
                .await
                .expect("read remaining scheduled");
        assert_eq!(remaining, vec![future_item]);

        let _ = sqlx::query("DELETE FROM guilds WHERE id = $1")
            .bind(&guild_id)
            .execute(&pool)
            .await;
        let _ = sqlx::query("DELETE FROM dms WHERE id = $1")
            .bind(&dm_id)
            .execute(&pool)
            .await;
        let _ = sqlx::query("DELETE FROM users WHERE id = ANY($1::text[])")
            .bind(vec![author, peer])
            .execute(&pool)
            .await;
    }

    #[tokio::test]
    async fn session_purge_and_retention_prune_remove_old_rows() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let author = seed_user(&pool, "ws").await;
        let guild_id = Uuid::new_v4().to_string();
        let channel_id = Uuid::new_v4().to_string();
        let old_message = Uuid::new_v4().to_string();
        let new_message = Uuid::new_v4().to_string();
        let old_token = Uuid::new_v4().to_string();
        let now = now_ms();
        sqlx::query(
            "INSERT INTO guilds (id, name, icon_color, owner_id, retention_days, created_at)
             VALUES ($1, 'Retention Guild', '#123456', $2, 30, 1)",
        )
        .bind(&guild_id)
        .bind(&author)
        .execute(&pool)
        .await
        .expect("seed retention guild");
        sqlx::query(
            "INSERT INTO channels (id, guild_id, name, type, created_at)
             VALUES ($1, $2, 'general', 'text', 1)",
        )
        .bind(&channel_id)
        .bind(&guild_id)
        .execute(&pool)
        .await
        .expect("seed retention channel");
        for (id, content, created_at) in [
            (&old_message, "old", now as i64 - 31 * DAY_MS),
            (&new_message, "fresh", now as i64),
        ] {
            sqlx::query(
                "INSERT INTO messages (id, channel_id, author_id, content, created_at)
                 VALUES ($1, $2, $3, $4, $5)",
            )
            .bind(id)
            .bind(&channel_id)
            .bind(&author)
            .bind(content)
            .bind(created_at)
            .execute(&pool)
            .await
            .expect("seed message");
        }
        sqlx::query("INSERT INTO sessions (token, user_id, created_at) VALUES ($1, $2, $3)")
            .bind(&old_token)
            .bind(&author)
            .bind(now as i64 - crate::account::SESSION_MS - 1000)
            .execute(&pool)
            .await
            .expect("seed old session");

        let removed_sessions = purge_sessions(&pool, now).await.expect("purge sessions");
        assert!(removed_sessions >= 1);
        let old_session: Option<i32> =
            sqlx::query_scalar("SELECT 1 FROM sessions WHERE token = $1")
                .bind(&old_token)
                .fetch_optional(&pool)
                .await
                .expect("read session");
        assert!(old_session.is_none());

        let removed_messages = prune_retention(&pool, now).await.expect("prune retention");
        assert!(removed_messages >= 1);
        let left: Vec<String> =
            sqlx::query_scalar("SELECT id FROM messages WHERE channel_id = $1 ORDER BY created_at")
                .bind(&channel_id)
                .fetch_all(&pool)
                .await
                .expect("read remaining messages");
        assert_eq!(left, vec![new_message]);

        let _ = sqlx::query("DELETE FROM guilds WHERE id = $1")
            .bind(&guild_id)
            .execute(&pool)
            .await;
        let _ = sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(&author)
            .execute(&pool)
            .await;
    }
}
