//! Local realtime delivery for HTTP route writes, matching Node `hub.mjs`
//! audience rules. Multi-region forwarding and bot gateway frames stay out of
//! this bridge.

use crate::AppState;
use serde_json::Value;
use sqlx::PgPool;

/// Sends one payload to every open socket of one account.
pub(crate) fn send_to_user(state: &AppState, user_id: &str, payload: &Value) {
    state.realtime_hub().send_to_user(user_id, payload);
}

/// Sends one payload to every open socket of each account.
pub(crate) fn send_to_users(state: &AppState, user_ids: &[String], payload: &Value) {
    state.realtime_hub().send_to_users(user_ids, payload);
}

/// Node `sendToPeers`: shared-server members, accepted friends and DM peers,
/// minus either direction of a block.
pub(crate) async fn send_to_peers(state: &AppState, user_id: &str, payload: &Value) {
    let Some(pool) = state.db.as_ref() else {
        return;
    };
    match cove_realtime::audience_of(pool, user_id).await {
        Ok(ids) => {
            state.realtime_hub().send_to_users(&ids, payload);
        }
        Err(error) => tracing::warn!(%error, "realtime peer broadcast lookup failed"),
    }
}

/// Captures the current server members before a delete removes the rows.
pub(crate) async fn guild_members(state: &AppState, guild_id: &str) -> Vec<String> {
    let Some(pool) = state.db.as_ref() else {
        return Vec::new();
    };
    match guild_member_ids(pool, guild_id).await {
        Ok(ids) => ids,
        Err(error) => {
            tracing::warn!(%error, "realtime guild member lookup failed");
            Vec::new()
        }
    }
}

/// Node `broadcastGuild`: every server member except the excluded account.
pub(crate) async fn broadcast_guild(
    state: &AppState,
    guild_id: &str,
    payload: Value,
    except_user_id: Option<&str>,
) {
    let Some(pool) = state.db.as_ref() else {
        return;
    };
    match guild_member_ids(pool, guild_id).await {
        Ok(ids) => {
            let ids: Vec<String> = ids
                .into_iter()
                .filter(|id| Some(id.as_str()) != except_user_id)
                .collect();
            state.realtime_hub().send_to_users(&ids, &payload);
        }
        Err(error) => tracing::warn!(%error, "realtime guild broadcast lookup failed"),
    }
}

/// Node `broadcastChannel`: server members who may view the channel, minus
/// the excluded account. A hidden channel never leaks an event.
pub(crate) async fn broadcast_channel(
    state: &AppState,
    channel_id: &str,
    guild_id: &str,
    payload: Value,
    except_user_id: Option<&str>,
) {
    let Some(pool) = state.db.as_ref() else {
        return;
    };
    match channel_recipients(pool, channel_id, guild_id, except_user_id).await {
        Ok(ids) => {
            state.realtime_hub().send_to_users(&ids, &payload);
        }
        Err(error) => tracing::warn!(%error, "realtime channel broadcast lookup failed"),
    }
}

async fn guild_member_ids(pool: &PgPool, guild_id: &str) -> Result<Vec<String>, sqlx::Error> {
    sqlx::query_scalar("SELECT user_id FROM guild_members WHERE guild_id = $1")
        .bind(guild_id)
        .fetch_all(pool)
        .await
}

async fn channel_recipients(
    pool: &PgPool,
    channel_id: &str,
    guild_id: &str,
    except_user_id: Option<&str>,
) -> Result<Vec<String>, sqlx::Error> {
    let members = guild_member_ids(pool, guild_id).await?;
    let mut allowed = Vec::new();
    for member in members {
        if Some(member.as_str()) == except_user_id {
            continue;
        }
        if cove_realtime::can_view_channel(pool, channel_id, guild_id, &member).await? {
            allowed.push(member);
        }
    }
    Ok(allowed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn broadcast_helpers_need_only_a_shared_hub_without_db() {
        let state = AppState::new("test", None, None);
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        state.realtime_hub().register("u1", tx);
        send_to_user(&state, "u1", &serde_json::json!({ "type": "ping" }));
        assert_eq!(
            rx.try_recv().expect("payload"),
            serde_json::json!({ "type": "ping" })
        );
        let other = AppState::new("test", None, None);
        assert_eq!(other.realtime_hub().online_user_count(), 0);
    }

    #[tokio::test]
    async fn channel_broadcast_reaches_viewers_except_sender() {
        let Ok(url) = std::env::var("DATABASE_URL") else {
            eprintln!("DATABASE_URL is not set; skipping realtime_bridge database test");
            return;
        };
        let pool = sqlx::postgres::PgPoolOptions::new()
            .max_connections(2)
            .connect(&url)
            .await
            .expect("connect to the test database");
        cove_db::migrate(&pool)
            .await
            .expect("migrate test database");
        let suffix = uuid::Uuid::new_v4().simple().to_string();
        let short = &suffix[..12];
        let owner_id = uuid::Uuid::new_v4().to_string();
        let member_id = uuid::Uuid::new_v4().to_string();
        let guild_id = uuid::Uuid::new_v4().to_string();
        let channel_id = uuid::Uuid::new_v4().to_string();
        let now = crate::now_ms() as i64;
        for (id, label) in [(&owner_id, "o"), (&member_id, "m")] {
            sqlx::query(
                "INSERT INTO users
                   (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
                 VALUES ($1, $2, 'Bridge User', 'x', '#334455', '1234', 'online', $3)",
            )
            .bind(id)
            .bind(format!("br{label}{short}"))
            .bind(now)
            .execute(&pool)
            .await
            .expect("insert user");
        }
        sqlx::query(
            "INSERT INTO guilds (id, name, icon_color, owner_id, created_at)
             VALUES ($1, 'Bridge Guild', '#445566', $2, $3)",
        )
        .bind(&guild_id)
        .bind(&owner_id)
        .bind(now)
        .execute(&pool)
        .await
        .expect("insert guild");
        for (id, role) in [(&owner_id, "owner"), (&member_id, "member")] {
            sqlx::query(
                "INSERT INTO guild_members (guild_id, user_id, role, joined_at)
                 VALUES ($1, $2, $3, $4)",
            )
            .bind(&guild_id)
            .bind(id)
            .bind(role)
            .bind(now)
            .execute(&pool)
            .await
            .expect("insert member");
        }
        sqlx::query(
            "INSERT INTO channels (id, guild_id, name, type, topic, position, created_at)
             VALUES ($1, $2, 'general', 'text', '', 0, $3)",
        )
        .bind(&channel_id)
        .bind(&guild_id)
        .bind(now)
        .execute(&pool)
        .await
        .expect("insert channel");

        let state = AppState::new("test", Some(pool), None);
        let (owner_tx, mut owner_rx) = tokio::sync::mpsc::unbounded_channel();
        let (member_tx, mut member_rx) = tokio::sync::mpsc::unbounded_channel();
        state.realtime_hub().register(&owner_id, owner_tx);
        state.realtime_hub().register(&member_id, member_tx);
        let payload = serde_json::json!({
            "type": "message:create",
            "message": { "id": "m1", "channelId": channel_id },
        });
        broadcast_channel(
            &state,
            &channel_id,
            &guild_id,
            payload.clone(),
            Some(&owner_id),
        )
        .await;
        assert!(owner_rx.try_recv().is_err(), "sender is excluded");
        assert_eq!(
            member_rx.try_recv().expect("member payload"),
            payload,
            "viewing member receives the channel event"
        );
    }
}
