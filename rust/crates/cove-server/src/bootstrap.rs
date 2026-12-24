//! First-load bootstrap route, ported from Node `routes/account/bootstrap.mjs`.
//! Metrics counters (`bump`/`bumpOnce`) and realtime notices stay in Node.

use crate::access::signed_user;
use crate::account::{custom_status, media_url};
use crate::auth::error;
use crate::guild::{db_fail, guild_payload};
use crate::media::query_value;
use crate::messages::initial_channel_page;
use crate::preferences::{clean_appearance, clean_server_layout, is_uuid};
use crate::{now_ms, AppState};
use axum::extract::{RawQuery, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde_json::{json, Map, Value};
use sqlx::{PgPool, Row};
use std::collections::HashSet;

const INITIAL_PAGE_LIMIT: i64 = 50;

pub(crate) fn routes() -> Router<AppState> {
    Router::new().route("/api/bootstrap", get(bootstrap))
}

/// Which channel page travels with the first-load answer.
fn pick_page_target(
    guilds: &[Value],
    requested_channel: Option<&str>,
    wants_page: bool,
) -> Option<(String, String)> {
    if !wants_page {
        return None;
    }
    let mut requested_known = false;
    if let Some(requested) = requested_channel {
        for guild in guilds {
            let Some(channels) = guild.get("channels").and_then(Value::as_array) else {
                continue;
            };
            let Some(channel) = channels
                .iter()
                .find(|channel| channel.get("id").and_then(Value::as_str) == Some(requested))
            else {
                continue;
            };
            requested_known = true;
            if channel.get("type").and_then(Value::as_str) == Some("text") {
                let guild_id = guild.get("id").and_then(Value::as_str).unwrap_or_default();
                return Some((requested.to_string(), guild_id.to_string()));
            }
            break;
        }
    }
    if !requested_known {
        for guild in guilds {
            let Some(channels) = guild.get("channels").and_then(Value::as_array) else {
                continue;
            };
            if let Some(channel) = channels
                .iter()
                .find(|channel| channel.get("type").and_then(Value::as_str) == Some("text"))
            {
                if let Some(channel_id) = channel.get("id").and_then(Value::as_str) {
                    let guild_id = guild.get("id").and_then(Value::as_str).unwrap_or_default();
                    return Some((channel_id.to_string(), guild_id.to_string()));
                }
            }
        }
    }
    None
}

fn operator_name() -> String {
    std::env::var("OPERATOR_USERNAME")
        .ok()
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "hunter".to_string())
        .to_lowercase()
}

fn non_zero(value: Option<i64>) -> bool {
    value.is_some_and(|number| number != 0)
}

struct BootstrapAccount {
    username: String,
    display_name: String,
    avatar_color: String,
    status: String,
    tag: String,
    accent: Option<String>,
    bio: Option<String>,
    custom_status_text: Option<String>,
    custom_status_emoji: Option<String>,
    totp_enabled: Option<bool>,
    avatar_media_id: Option<String>,
    banner_media_id: Option<String>,
    background_media_id: Option<String>,
    email: Option<String>,
    plan: Option<String>,
    plan_renews_at: Option<i64>,
    onboarding_dismissed_at: Option<i64>,
    created_at: Option<i64>,
    invite_shared_at: Option<i64>,
    appearance: Option<String>,
    server_layout: Option<String>,
    sent: bool,
}

async fn load_bootstrap_account(
    pool: &PgPool,
    user_id: &str,
) -> Result<Option<BootstrapAccount>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT username, display_name, avatar_color, status, tag, accent, bio,
                custom_status_text, custom_status_emoji, totp_enabled,
                avatar_media_id, banner_media_id, background_media_id,
                email, plan, plan_renews_at, onboarding_dismissed_at,
                created_at, invite_shared_at, appearance, server_layout,
                (EXISTS (SELECT 1 FROM messages WHERE author_id = users.id)
                 OR EXISTS (SELECT 1 FROM dm_messages WHERE author_id = users.id)) AS sent
           FROM users WHERE id = $1",
    )
    .bind(user_id)
    .fetch_optional(pool)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    Ok(Some(BootstrapAccount {
        username: row.try_get("username")?,
        display_name: row.try_get("display_name")?,
        avatar_color: row.try_get("avatar_color")?,
        status: row.try_get("status")?,
        tag: row.try_get("tag")?,
        accent: row.try_get("accent")?,
        bio: row.try_get("bio")?,
        custom_status_text: row.try_get("custom_status_text")?,
        custom_status_emoji: row.try_get("custom_status_emoji")?,
        totp_enabled: row.try_get("totp_enabled")?,
        avatar_media_id: row.try_get("avatar_media_id")?,
        banner_media_id: row.try_get("banner_media_id")?,
        background_media_id: row.try_get("background_media_id")?,
        email: row.try_get("email")?,
        plan: row.try_get("plan")?,
        plan_renews_at: row.try_get("plan_renews_at")?,
        onboarding_dismissed_at: row.try_get("onboarding_dismissed_at")?,
        created_at: row.try_get("created_at")?,
        invite_shared_at: row.try_get("invite_shared_at")?,
        appearance: row.try_get("appearance")?,
        server_layout: row.try_get("server_layout")?,
        sent: row.try_get("sent")?,
    }))
}

/// GET `/api/bootstrap`.
pub(crate) async fn bootstrap(
    State(state): State<AppState>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let raw_query = query.unwrap_or_default();
    let at = now_ms();

    // Every read below mirrors one branch of the Node `Promise.all`.
    let guild_ids: Vec<String> = match sqlx::query_scalar(
        "SELECT guild_id FROM guild_members WHERE user_id = $1 ORDER BY joined_at",
    )
    .bind(&user_id)
    .fetch_all(&pool)
    .await
    {
        Ok(rows) => rows,
        Err(db_error) => return db_fail(db_error, "bootstrap guild list"),
    };
    let mut guilds: Vec<Value> = Vec::new();
    for guild_id in &guild_ids {
        match guild_payload(&pool, guild_id, &user_id).await {
            Ok(Some(guild)) => guilds.push(guild),
            Ok(None) => {}
            Err(db_error) => return db_fail(db_error, "bootstrap guild payload"),
        }
    }
    let read_rows: Vec<(String, i64)> =
        match sqlx::query_as("SELECT channel_id, last_read_at FROM reads WHERE user_id = $1")
            .bind(&user_id)
            .fetch_all(&pool)
            .await
        {
            Ok(rows) => rows,
            Err(db_error) => return db_fail(db_error, "bootstrap reads"),
        };
    let pref_rows: Vec<(String, String, String, Option<i64>)> = match sqlx::query_as(
        "SELECT guild_id, channel_id, level, expires_at FROM notification_prefs
          WHERE user_id = $1 AND (expires_at IS NULL OR expires_at > $2)",
    )
    .bind(&user_id)
    .bind(at as i64)
    .fetch_all(&pool)
    .await
    {
        Ok(rows) => rows,
        Err(db_error) => return db_fail(db_error, "bootstrap notification prefs"),
    };
    let account = match load_bootstrap_account(&pool, &user_id).await {
        Ok(Some(account)) => account,
        Ok(None) => return error(StatusCode::UNAUTHORIZED, "You are signed out."),
        Err(db_error) => return db_fail(db_error, "bootstrap account"),
    };
    {
        let today = crate::auth::utc_day(at as i64);
        let key = crate::insights::once_key(&[user_id.as_str(), today.as_str()]);
        let pool_for_metrics = pool.clone();
        let created = account.created_at.unwrap_or(0);
        tokio::spawn(async move {
            let first_today =
                crate::insights::bump_once_first(&pool_for_metrics, "active", &key, false).await;
            if first_today && created > 0 && crate::auth::utc_day(created) < today {
                crate::insights::bump(&pool_for_metrics, "return", 1).await;
            }
        });
    }
    let saved_rows: Vec<String> =
        match sqlx::query_scalar("SELECT message_id FROM saved_messages WHERE user_id = $1")
            .bind(&user_id)
            .fetch_all(&pool)
            .await
        {
            Ok(rows) => rows,
            Err(db_error) => return db_fail(db_error, "bootstrap saved messages"),
        };
    let saved_dm_rows: Vec<String> =
        match sqlx::query_scalar("SELECT dm_message_id FROM saved_dm_messages WHERE user_id = $1")
            .bind(&user_id)
            .fetch_all(&pool)
            .await
        {
            Ok(rows) => rows,
            Err(db_error) => return db_fail(db_error, "bootstrap saved dm messages"),
        };

    let mut channel_ids: Vec<String> = Vec::new();
    let mut visible_channels: HashSet<String> = HashSet::new();
    for guild in &guilds {
        let Some(channels) = guild.get("channels").and_then(Value::as_array) else {
            continue;
        };
        for channel in channels {
            if let Some(id) = channel.get("id").and_then(Value::as_str) {
                if visible_channels.insert(id.to_string()) {
                    channel_ids.push(id.to_string());
                }
            }
        }
    }

    let mut read_state = Map::new();
    for (channel_id, last_read_at) in read_rows {
        if visible_channels.contains(&channel_id) {
            read_state.insert(channel_id, json!(last_read_at));
        }
    }

    let requested_channel = query_value(&raw_query, "channel").filter(|value| is_uuid(value));
    let wants_page = query_value(&raw_query, "messages").unwrap_or_default() != "0";
    let page_target = pick_page_target(&guilds, requested_channel.as_deref(), wants_page);

    let mut channel_meta = Map::new();
    if !channel_ids.is_empty() {
        match sqlx::query_as::<_, (String, Option<i64>)>(
            "SELECT channel_id, MAX(created_at) AS last FROM messages
              WHERE channel_id = ANY($1::text[]) GROUP BY channel_id",
        )
        .bind(&channel_ids)
        .fetch_all(&pool)
        .await
        {
            Ok(rows) => {
                for (channel_id, last) in rows {
                    channel_meta.insert(channel_id, json!(last));
                }
            }
            Err(db_error) => return db_fail(db_error, "bootstrap channel meta"),
        }
    }

    let initial_messages: Value = match page_target {
        Some((channel_id, guild_id)) => {
            match initial_channel_page(&pool, &channel_id, &guild_id, &user_id, INITIAL_PAGE_LIMIT)
                .await
            {
                Ok(page) => page,
                Err(db_error) => {
                    // A broken first page must not stop the rest of the app.
                    tracing::error!(%db_error, "bootstrap initial channel page");
                    Value::Null
                }
            }
        }
        None => Value::Null,
    };

    let mut pref_guilds = Map::new();
    let mut pref_channels = Map::new();
    let mut pref_expires = Map::new();
    for (guild_id, channel_id, level, expires_at) in pref_rows {
        if !guilds
            .iter()
            .any(|guild| guild.get("id").and_then(Value::as_str) == Some(guild_id.as_str()))
        {
            continue;
        }
        let key = if channel_id.is_empty() {
            guild_id.clone()
        } else {
            channel_id.clone()
        };
        if !channel_id.is_empty() {
            if !visible_channels.contains(&channel_id) {
                continue;
            }
            pref_channels.insert(channel_id, json!(level));
        } else {
            pref_guilds.insert(guild_id, json!(level));
        }
        if let Some(expires_at) = expires_at {
            pref_expires.insert(key, json!(expires_at));
        }
    }

    let operator = operator_name();
    let user = json!({
        "id": user_id,
        "username": account.username,
        "displayName": account.display_name,
        "avatarColor": account.avatar_color,
        "status": account.status,
        "tag": account.tag,
        "accent": account.accent,
        "bio": account.bio,
        "customStatus": custom_status(
            account.custom_status_text.clone(),
            account.custom_status_emoji.clone(),
        ),
        "avatarUrl": media_url(account.avatar_media_id.clone()),
        "bannerUrl": media_url(account.banner_media_id.clone()),
        "backgroundUrl": media_url(account.background_media_id.clone()),
        "twoFactorEnabled": account.totp_enabled.unwrap_or(false),
        "email": account.email,
        "plan": account.plan.clone().unwrap_or_else(|| "free".to_string()),
        "planRenewsAt": account.plan_renews_at.filter(|value| *value != 0),
        "onboardingDismissed": non_zero(account.onboarding_dismissed_at),
        "joinedAt": account.created_at,
        "hasSentMessage": account.sent,
        "hasInvited": non_zero(account.invite_shared_at),
        "isOperator": account.username == operator,
    });

    let mut saved_ids: Vec<String> = saved_rows;
    saved_ids.extend(saved_dm_rows);

    let visible_guilds: HashSet<String> = guilds
        .iter()
        .filter_map(|guild| guild.get("id").and_then(Value::as_str))
        .map(str::to_string)
        .collect();
    let appearance_value = account
        .appearance
        .as_ref()
        .map(|text| Value::String(text.clone()));
    let appearance = clean_appearance(appearance_value.as_ref())
        .and_then(|value| serde_json::to_value(value).ok())
        .unwrap_or(Value::Null);
    let layout_value = account
        .server_layout
        .as_ref()
        .map(|text| Value::String(text.clone()));
    let server_layout = clean_server_layout(layout_value.as_ref(), &visible_guilds)
        .and_then(|value| serde_json::to_value(value).ok())
        .unwrap_or(Value::Null);
    let site_origin = std::env::var("SITE_ORIGIN")
        .ok()
        .filter(|value| !value.is_empty());

    Json(json!({
        "user": user,
        "guilds": guilds,
        "readState": read_state,
        "channelMeta": channel_meta,
        "initialMessages": initial_messages,
        "notificationPrefs": {
            "guilds": pref_guilds,
            "channels": pref_channels,
            "expires": pref_expires,
        },
        "savedIds": saved_ids,
        "appearance": appearance,
        "serverLayout": server_layout,
        "siteOrigin": site_origin,
    }))
    .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn guild(id: &str, channels: Value) -> Value {
        json!({ "id": id, "channels": channels })
    }

    #[test]
    fn page_target_follows_node_selection() {
        let guilds = vec![
            guild("g1", json!([{ "id": "v1", "type": "voice" }])),
            guild(
                "g2",
                json!([
                    { "id": "v2", "type": "voice" },
                    { "id": "t2", "type": "text" },
                    { "id": "f2", "type": "forum" }
                ]),
            ),
        ];
        // No hint picks the first text channel in guild order.
        assert_eq!(
            pick_page_target(&guilds, None, true),
            Some(("t2".to_string(), "g2".to_string()))
        );
        // `messages=0` skips the page.
        assert_eq!(pick_page_target(&guilds, None, false), None);
        // A known text channel is used.
        assert_eq!(
            pick_page_target(&guilds, Some("t2"), true),
            Some(("t2".to_string(), "g2".to_string()))
        );
        // A known non-text channel falls back to no page, not the default.
        assert_eq!(pick_page_target(&guilds, Some("f2"), true), None);
        // An unknown/hidden link falls back to the default first text channel.
        assert_eq!(
            pick_page_target(&guilds, Some("hidden"), true),
            Some(("t2".to_string(), "g2".to_string()))
        );
        // No text channels at all sends no page.
        let voice_only = vec![guild("g1", json!([{ "id": "v1", "type": "voice" }]))];
        assert_eq!(pick_page_target(&voice_only, None, true), None);
    }

    #[test]
    fn operator_name_defaults_to_hunter() {
        // The environment is shared across tests, so this only checks the
        // fallback shape when OPERATOR_USERNAME is empty or unset.
        if std::env::var("OPERATOR_USERNAME").is_err() {
            assert_eq!(operator_name(), "hunter");
        }
    }
}
