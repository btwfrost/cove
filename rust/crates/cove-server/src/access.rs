//! Shared channel permission and conversation checks, ported from Node
//! `perms.mjs`, `api/channels.mjs`, `api/members.mjs`, `dm.mjs`,
//! `screening.mjs` and `friends.mjs` (only the parts the account routes need).

use crate::auth::{auth_account, error};
use crate::now_ms;
use crate::perms;
use crate::AppState;
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use sqlx::PgPool;
use std::collections::{HashMap, HashSet};

pub(crate) const VIEW_CHANNEL_BIT: i64 = 128;
pub(crate) const SEND_MESSAGES_BIT: i64 = 1;
pub(crate) const MENTION_EVERYONE_BIT: i64 = 64;

#[derive(Debug, Clone)]
pub(crate) struct Access {
    pub role: String,
    pub bits: i64,
}

#[derive(Debug, Clone)]
pub(crate) struct Channel {
    pub id: String,
    pub guild_id: String,
    pub kind: String,
    pub slowmode_seconds: i32,
}

#[derive(Debug, Clone)]
pub(crate) struct Dm {
    pub user_a: Option<String>,
    pub user_b: Option<String>,
    pub is_group: bool,
    pub request_state: String,
}

type DmRow = (Option<String>, Option<String>, bool, String);

/// Resolve the signed-in account and its database pool, or the Node 401 answer.
pub(crate) async fn signed_user(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<(PgPool, String), Response> {
    let Some(pool) = state.db.clone() else {
        return Err(error(StatusCode::UNAUTHORIZED, "You are signed out."));
    };
    let account = auth_account(&pool, headers, now_ms()).await?;
    Ok((pool, account.user_id))
}

pub(crate) async fn permissions_for(
    pool: &PgPool,
    guild_id: &str,
    user_id: &str,
) -> Result<Option<Access>, sqlx::Error> {
    let row: Option<(String, Option<i64>)> = sqlx::query_as(
        "SELECT gm.role,
                COALESCE((
                  SELECT bit_or(r.permissions)::bigint
                    FROM guild_member_roles mr
                    JOIN guild_roles r ON r.id = mr.role_id AND r.guild_id = mr.guild_id
                   WHERE mr.guild_id = gm.guild_id AND mr.user_id = gm.user_id
                ), 0) AS extra
           FROM guild_members gm
          WHERE gm.guild_id = $1 AND gm.user_id = $2",
    )
    .bind(guild_id)
    .bind(user_id)
    .fetch_optional(pool)
    .await?;
    let Some((role, extra)) = row else {
        return Ok(None);
    };
    Ok(Some(Access {
        bits: perms::base_bits(&role) | extra.unwrap_or(0),
        role,
    }))
}

/// Node `guildAccess`: membership plus one permission, or the Node
/// status and message.
pub(crate) async fn guild_access(
    pool: &PgPool,
    guild_id: &str,
    user_id: &str,
    permission: &str,
) -> Result<Result<Access, (StatusCode, &'static str)>, sqlx::Error> {
    let Some(mine) = permissions_for(pool, guild_id, user_id).await? else {
        return Ok(Err((StatusCode::NOT_FOUND, "Server not found.")));
    };
    let allowed = match perms::permission_bit(permission) {
        Some(bit) => mine.bits & bit != 0,
        None => perms::role_has_permission(&mine.role, permission),
    };
    if !allowed {
        return Ok(Err((
            StatusCode::FORBIDDEN,
            perms::denied(permission).unwrap_or("You cannot do that."),
        )));
    }
    Ok(Ok(mine))
}

/// The Node `adminNeedsTwoFactor` rule: when the owner turns the rule on, an
/// admin or made-role holder without two-factor sign-in is blocked.
pub(crate) async fn admin_needs_two_factor(
    pool: &PgPool,
    guild_id: &str,
    access: &Access,
    totp_enabled: bool,
) -> Result<Option<&'static str>, sqlx::Error> {
    if totp_enabled || access.role == perms::ROLE_OWNER {
        return Ok(None);
    }
    let elevated = access.role == perms::ROLE_ADMIN || (access.bits & perms::TWO_FACTOR_BITS) != 0;
    if !elevated {
        return Ok(None);
    }
    let required: Option<bool> =
        sqlx::query_scalar("SELECT require_admin_2fa FROM guilds WHERE id = $1")
            .bind(guild_id)
            .fetch_optional(pool)
            .await?;
    if required.unwrap_or(false) {
        Ok(Some(
            "This server asks admins to turn on two-factor sign-in first. Account, then Security.",
        ))
    } else {
        Ok(None)
    }
}

pub(crate) async fn account_totp_enabled(
    pool: &PgPool,
    user_id: &str,
) -> Result<bool, sqlx::Error> {
    let row: Option<bool> = sqlx::query_scalar("SELECT totp_enabled FROM users WHERE id = $1")
        .bind(user_id)
        .fetch_optional(pool)
        .await?;
    Ok(row.unwrap_or(false))
}

pub(crate) async fn account_plan(pool: &PgPool, user_id: &str) -> Result<String, sqlx::Error> {
    let row: Option<String> = sqlx::query_scalar("SELECT plan FROM users WHERE id = $1")
        .bind(user_id)
        .fetch_optional(pool)
        .await?;
    Ok(row.unwrap_or_else(|| "free".to_string()))
}

/// Node `viewableChannelIds`: the channels this member can see, in one pass.
pub(crate) async fn viewable_channel_ids(
    pool: &PgPool,
    ids: &[String],
    guild_id: &str,
    user_id: &str,
    known: Option<&Access>,
) -> Result<HashSet<String>, sqlx::Error> {
    let mut unique: Vec<String> = Vec::new();
    let mut seen = HashSet::new();
    for id in ids {
        if !id.is_empty() && seen.insert(id.clone()) {
            unique.push(id.clone());
        }
    }
    if unique.is_empty() {
        return Ok(HashSet::new());
    }
    let owned = match known {
        Some(access) => Some(access.clone()),
        None => permissions_for(pool, guild_id, user_id).await?,
    };
    let Some(mine) = owned else {
        return Ok(HashSet::new());
    };
    if mine.role == perms::ROLE_OWNER || mine.role == perms::ROLE_ADMIN {
        return Ok(unique.into_iter().collect());
    }
    let rows: Vec<(String, i32, i32)> = sqlx::query_as(
        "SELECT o.channel_id, o.allow, o.deny
           FROM channel_overrides o
           LEFT JOIN guild_roles r ON r.id = o.role_id AND r.guild_id = $3
          WHERE o.channel_id = ANY($1::text[])
            AND (o.role_id = $2
              OR o.role_id IN (
                SELECT role_id FROM guild_member_roles WHERE guild_id = $3 AND user_id = $4
              ))
          ORDER BY o.channel_id,
            CASE WHEN o.role_id = $2 THEN 0 ELSE 1 END,
            r.position ASC, r.created_at ASC",
    )
    .bind(&unique)
    .bind(&mine.role)
    .bind(guild_id)
    .bind(user_id)
    .fetch_all(pool)
    .await?;
    let mut started: HashMap<String, i64> = unique.into_iter().map(|id| (id, mine.bits)).collect();
    for (channel_id, allow, deny) in rows {
        if let Some(bits) = started.get_mut(&channel_id) {
            *bits = (*bits | allow as i64) & !(deny as i64);
        }
    }
    Ok(started
        .into_iter()
        .filter(|(_, bits)| bits & VIEW_CHANNEL_BIT != 0)
        .map(|(id, _)| id)
        .collect())
}

/// Channel permission bits after base overrides and made-role overrides.
pub(crate) async fn channel_access(
    pool: &PgPool,
    channel_id: &str,
    guild_id: &str,
    user_id: &str,
) -> Result<Option<Access>, sqlx::Error> {
    let Some(mut access) = permissions_for(pool, guild_id, user_id).await? else {
        return Ok(None);
    };
    if access.role == "owner" || access.role == "admin" {
        return Ok(Some(access));
    }
    if let Some((allow, deny)) = sqlx::query_as::<_, (i32, i32)>(
        "SELECT allow, deny FROM channel_overrides WHERE channel_id = $1 AND role_id = $2",
    )
    .bind(channel_id)
    .bind(&access.role)
    .fetch_optional(pool)
    .await?
    {
        access.bits = (access.bits | allow as i64) & !(deny as i64);
    }
    let rows: Vec<(i32, i32)> = sqlx::query_as(
        "SELECT o.allow, o.deny
           FROM guild_member_roles mr
           JOIN guild_roles r ON r.id = mr.role_id AND r.guild_id = mr.guild_id
           JOIN channel_overrides o ON o.channel_id = $3 AND o.role_id = mr.role_id
          WHERE mr.guild_id = $1 AND mr.user_id = $2
          ORDER BY r.position ASC, r.created_at ASC",
    )
    .bind(guild_id)
    .bind(user_id)
    .bind(channel_id)
    .fetch_all(pool)
    .await?;
    for (allow, deny) in rows {
        access.bits = (access.bits | allow as i64) & !(deny as i64);
    }
    Ok(Some(access))
}

/// The channel when this user is a guild member and can view it.
pub(crate) async fn channel_for(
    pool: &PgPool,
    channel_id: &str,
    user_id: &str,
) -> Result<Option<Channel>, sqlx::Error> {
    let row: Option<(String, String, String, i32)> = sqlx::query_as(
        "SELECT c.id, c.guild_id, c.type, c.slowmode_seconds
           FROM channels c
           JOIN guild_members m ON m.guild_id = c.guild_id
          WHERE c.id = $1 AND m.user_id = $2",
    )
    .bind(channel_id)
    .bind(user_id)
    .fetch_optional(pool)
    .await?;
    let Some((id, guild_id, kind, slowmode_seconds)) = row else {
        return Ok(None);
    };
    let access = channel_access(pool, &id, &guild_id, user_id).await?;
    match access {
        Some(access) if access.bits & VIEW_CHANNEL_BIT != 0 => Ok(Some(Channel {
            id,
            guild_id,
            kind,
            slowmode_seconds,
        })),
        _ => Ok(None),
    }
}

/// True when the channel permission bit is present in this access answer.
pub(crate) fn channel_allows(access: &Access, permission: &str) -> bool {
    match perms::permission_bit(permission) {
        Some(bit) => access.bits & bit != 0,
        None => perms::role_has_permission(&access.role, permission),
    }
}

pub(crate) async fn member_timeout(
    pool: &PgPool,
    guild_id: &str,
    user_id: &str,
    at: i64,
) -> Result<i64, sqlx::Error> {
    let row: Option<i64> = sqlx::query_scalar(
        "SELECT until FROM guild_timeouts
          WHERE guild_id = $1 AND user_id = $2 AND until > $3",
    )
    .bind(guild_id)
    .bind(user_id)
    .bind(at)
    .fetch_optional(pool)
    .await?;
    Ok(row.unwrap_or(0))
}

pub(crate) async fn needs_screening(
    pool: &PgPool,
    guild_id: &str,
    user_id: &str,
) -> Result<bool, sqlx::Error> {
    let row: Option<(bool, String, bool, bool)> = sqlx::query_as(
        "SELECT g.screening_enabled, m.role, m.pending_review,
                EXISTS (
                  SELECT 1 FROM guild_rule_acceptances a
                   WHERE a.guild_id = g.id AND a.user_id = m.user_id
                ) AS accepted
           FROM guilds g
           JOIN guild_members m ON m.guild_id = g.id AND m.user_id = $2
          WHERE g.id = $1",
    )
    .bind(guild_id)
    .bind(user_id)
    .fetch_optional(pool)
    .await?;
    Ok(row.is_some_and(|(enabled, role, pending, accepted)| {
        role == "member" && (pending || (enabled && !accepted))
    }))
}

pub(crate) async fn dm_for_user(
    pool: &PgPool,
    dm_id: &str,
    user_id: &str,
) -> Result<Option<Dm>, sqlx::Error> {
    let row: Option<DmRow> = sqlx::query_as(
        "SELECT d.user_a, d.user_b, d.is_group, d.request_state
           FROM dms d
          WHERE d.id = $1
            AND (d.user_a = $2 OR d.user_b = $2
              OR EXISTS (SELECT 1 FROM dm_members m WHERE m.dm_id = d.id AND m.user_id = $2))",
    )
    .bind(dm_id)
    .bind(user_id)
    .fetch_optional(pool)
    .await?;
    Ok(row.map(|(user_a, user_b, is_group, request_state)| Dm {
        user_a,
        user_b,
        is_group,
        request_state,
    }))
}

pub(crate) fn other_member(dm: &Dm, user_id: &str) -> Option<String> {
    if dm.is_group {
        return None;
    }
    if dm.user_a.as_deref() == Some(user_id) {
        dm.user_b.clone()
    } else {
        dm.user_a.clone()
    }
}

pub(crate) async fn is_blocked_either(
    pool: &PgPool,
    a: &str,
    b: Option<&str>,
) -> Result<bool, sqlx::Error> {
    let Some(b) = b else {
        return Ok(false);
    };
    if a == b {
        return Ok(false);
    }
    let row: Option<i32> = sqlx::query_scalar(
        "SELECT 1 FROM blocks
          WHERE (blocker_id = $1 AND blocked_id = $2)
             OR (blocker_id = $2 AND blocked_id = $1)
          LIMIT 1",
    )
    .bind(a)
    .bind(b)
    .fetch_optional(pool)
    .await?;
    Ok(row.is_some())
}
