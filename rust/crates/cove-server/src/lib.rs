//! Rust slice of the Cove server.
//!
//! Phase 0 routes: status, health and the Web Push public key. Phase 1/2
//! slice: public config and the signed-in `/api/me` account lookup, with a
//! real PostgreSQL check when `DATABASE_URL` is set. The rest of the API still
//! lives in the Node service until the rewrite phases pass their gates.

mod access;
mod account;
mod activity;
mod assets;
mod auth;
mod automod;
mod billing;
mod bootstrap;
mod bots;
mod bus_bridge;
mod channels;
mod config;
mod discord_import;
mod dm;
mod drafts;
mod email_invites;
mod forums;
mod forwarding;
mod gif;
mod guild;
mod guild_extras;
mod hangouts;
mod insights;
mod internal;
mod invites;
mod link_preview;
mod mail;
mod media;
mod media_prune;
mod members;
mod messages;
mod middleware;
mod moderation;
mod names;
mod notifications;
mod perms;
mod polls;
mod preferences;
mod privacy;
mod profile;
mod push;
mod r2;
mod realtime_bridge;
mod recovery;
mod register;
mod renewals;
mod roles;
mod rtc;
mod saved;
mod scheduled;
mod sessions;
mod sfu;
mod stripe_webhook;
mod turnstile_embed;
mod two_factor;
mod user_profile;
mod util;
mod webhooks;
mod workers;

use axum::{
    extract::State,
    routing::{delete, get, patch, post, put},
    Json, Router,
};
use cove_protocol::{HealthResponse, PushKeyResponse};
use serde_json::{json, Value};
use sqlx::postgres::{PgPool, PgPoolOptions};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub use media_prune::{prune_media_once, spawn_media_prune};
pub use workers::spawn_workers;

/// Shared state for the HTTP routes.
#[derive(Clone)]
pub struct AppState {
    pub version: String,
    pub started: Instant,
    pub db: Option<PgPool>,
    database_configured: bool,
    pub vapid_public_key: Option<String>,
    push_enabled: bool,
    realtime_hub: std::sync::Arc<cove_realtime::Hub>,
}

impl AppState {
    pub fn new(
        version: impl Into<String>,
        db: Option<PgPool>,
        vapid_public_key: Option<String>,
    ) -> Self {
        let database_configured = db.is_some();
        let realtime_hub = std::sync::Arc::new(cove_realtime::Hub::new());
        if let Some(pool) = db.clone() {
            let push_pool = pool.clone();
            realtime_hub
                .voice()
                .set_ring_push_hook(Some(std::sync::Arc::new(move |notice| {
                    let pool = push_pool.clone();
                    tokio::spawn(async move {
                        crate::push::notify_user(
                            &pool,
                            &notice.user_id,
                            crate::push::PushNotice {
                                title: notice.title,
                                body: notice.body,
                                url: notice.url,
                                tag: notice.tag,
                            },
                        )
                        .await;
                    });
                })));
        }
        Self {
            version: version.into(),
            started: Instant::now(),
            db,
            database_configured,
            vapid_public_key,
            push_enabled: false,
            realtime_hub,
        }
    }

    /// The local socket hub shared by `/ws` and HTTP route broadcasts.
    pub fn realtime_hub(&self) -> std::sync::Arc<cove_realtime::Hub> {
        self.realtime_hub.clone()
    }

    /// Turns push on only when a public key and a private key are both set,
    /// like Node `pushEnabled()`.
    pub fn with_push_private_key(mut self, vapid_private_key: Option<&str>) -> Self {
        self.push_enabled = self.vapid_public_key.is_some()
            && vapid_private_key.is_some_and(|value| !value.trim().is_empty());
        self
    }

    /// Builds state from an optional database URL. A URL that cannot be parsed
    /// counts as a configured database that is down, never as "not configured".
    pub fn with_database_url(
        version: impl Into<String>,
        database_url: Option<&str>,
        vapid_public_key: Option<String>,
    ) -> Self {
        let url = database_url
            .map(str::trim)
            .filter(|value| !value.is_empty());
        let Some(url) = url else {
            return Self::new(version, None, vapid_public_key);
        };
        match PgPoolOptions::new()
            .max_connections(2)
            .acquire_timeout(Duration::from_secs(2))
            .connect_lazy(url)
        {
            Ok(pool) => Self::new(version, Some(pool), vapid_public_key),
            Err(error) => {
                tracing::warn!(%error, "invalid DATABASE_URL; database is marked down");
                let mut state = Self::new(version, None, vapid_public_key);
                state.database_configured = true;
                state
            }
        }
    }

    /// Reads settings from the same environment names the Node service uses.
    pub fn from_env() -> Self {
        let version = std::env::var("COVE_RUST_VERSION")
            .ok()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string());

        let database_url = std::env::var("DATABASE_URL")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());

        let vapid_public_key = std::env::var("VAPID_PUBLIC_KEY")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let vapid_private_key = std::env::var("VAPID_PRIVATE_KEY")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());

        // Node builds the dummy bcrypt hash at startup so a first unknown
        // recovery request spends the same one hash as a known account.
        crate::auth::warm_dummy_hash();
        // Node only turns push on when both VAPID keys are set.
        Self::with_database_url(version, database_url.as_deref(), vapid_public_key)
            .with_push_private_key(vapid_private_key.as_deref())
    }

    /// True when both VAPID keys are configured, like Node `pushEnabled()`.
    pub fn push_enabled(&self) -> bool {
        self.push_enabled
    }

    /// True when a database URL was provided, even if it could not be parsed.
    pub fn database_configured(&self) -> bool {
        self.database_configured
    }

    /// Checks the database for `/api/status`.
    pub async fn database_state(&self) -> &'static str {
        if !self.database_configured {
            return "not_configured";
        }
        let Some(pool) = &self.db else {
            return "down";
        };
        match tokio::time::timeout(
            Duration::from_secs(2),
            sqlx::query_scalar::<_, i32>("SELECT 1").fetch_one(pool),
        )
        .await
        {
            Ok(Ok(_)) => "up",
            _ => "down",
        }
    }
}

pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

async fn status(State(state): State<AppState>) -> Json<Value> {
    let database = state.database_state().await;
    let region = std::env::var("FLY_REGION")
        .ok()
        .filter(|value| !value.trim().is_empty());
    let bus = state.realtime_hub().bus().stats();
    let bus_on = bus.get("on").and_then(Value::as_bool).unwrap_or(false);
    let configured = if bus_on {
        bus.get("peers").and_then(Value::as_u64).unwrap_or(0)
    } else {
        0
    };
    let peers = if bus_on {
        tokio::time::timeout(
            Duration::from_millis(1_800),
            cove_realtime::bus::peer_health(),
        )
        .await
        .unwrap_or_default()
    } else {
        Vec::new()
    };
    let mut answered_ids = std::collections::HashSet::new();
    for (index, peer) in peers.iter().enumerate() {
        if peer.get("ok") != Some(&Value::Bool(true)) {
            continue;
        }
        let id = peer
            .get("machineId")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("peer-{index}"));
        answered_ids.insert(id);
    }
    let answered = (answered_ids.len() as u64).min(configured);
    let hub = state.realtime_hub();
    let seats = hub.voice_snapshot();
    let rooms: std::collections::HashSet<String> = seats
        .iter()
        .filter_map(|seat| seat.get("channelId").and_then(Value::as_str))
        .map(str::to_string)
        .collect();
    let drift = hub.bus().last_drift();
    Json(json!({
        "ok": database != "down",
        "version": state.version,
        "region": region,
        "regionName": null,
        "uptimeSeconds": state.started.elapsed().as_secs(),
        "database": database,
        "socket": { "connections": hub.online_user_count() },
        "voiceRooms": rooms.len(),
        "peerNetwork": {
            "enabled": bus_on,
            "configured": configured,
            "answered": answered,
            "failed": configured.saturating_sub(answered),
        },
        "voice": {
            "localSeats": seats.len(),
            "evictions": bus.get("voiceEvictions").cloned().unwrap_or(json!(0)),
            "peerErrors": bus.get("peerFailures").cloned().unwrap_or(json!(0)),
            "duplicateEvents": bus.get("duplicateEvents").cloned().unwrap_or(json!(0)),
            "drift": drift.to_json(),
        },
        "checkedAt": now_ms(),
    }))
}

async fn health() -> Json<HealthResponse> {
    Json(HealthResponse { ok: true })
}

async fn push_key(State(state): State<AppState>) -> Json<PushKeyResponse> {
    let enabled = state.push_enabled();
    Json(PushKeyResponse {
        enabled,
        public_key: if enabled {
            state.vapid_public_key.clone()
        } else {
            None
        },
    })
}

/// Builds the Rust router.
pub fn app(state: AppState) -> Router {
    let realtime_hub = state.realtime_hub();
    let realtime_db = state.db.clone();
    let api = Router::new()
        .route("/api/status", get(status))
        .route("/api/health", get(health))
        .route("/api/push/key", get(push_key))
        .route("/api/push/subscribe", post(push::subscribe))
        .route("/api/push/unsubscribe", post(push::unsubscribe))
        .route("/api/rtc-config", get(rtc::rtc_config))
        .route("/api/drafts", get(drafts::list).put(drafts::save))
        .route(
            "/api/scheduled",
            get(scheduled::list).post(scheduled::create),
        )
        .route("/api/scheduled/{id}", delete(scheduled::delete))
        .route("/api/guilds", post(guild::create))
        .route(
            "/api/guilds/{guild_id}",
            patch(guild::update).delete(guild::delete),
        )
        .route(
            "/api/guilds/{guild_id}/admin-2fa",
            get(guild::get_admin_2fa).patch(guild::set_admin_2fa),
        )
        .route("/api/guilds/{guild_id}/leave", post(guild::leave))
        .route(
            "/api/guilds/{guild_id}/roles",
            get(roles::list).post(roles::create),
        )
        .route("/api/guilds/{guild_id}/roles/order", put(roles::order))
        .route(
            "/api/guilds/{guild_id}/roles/{role_id}",
            patch(roles::update).delete(roles::delete),
        )
        .route(
            "/api/guilds/{guild_id}/members/{user_id}/roles",
            put(roles::set_member_roles),
        )
        .route("/api/guilds/{guild_id}/invite", post(invites::share))
        .route(
            "/api/guilds/{guild_id}/invites",
            post(invites::create_limited),
        )
        .route(
            "/api/invites/{code}",
            get(invites::preview).post(invites::join),
        )
        .route(
            "/api/guilds/{guild_id}/members/{user_id}/nickname",
            patch(members::set_nickname),
        )
        .route(
            "/api/guilds/{guild_id}/members/{user_id}",
            patch(members::set_role).delete(members::kick),
        )
        .route(
            "/api/guilds/{guild_id}/members/{user_id}/timeout",
            patch(members::timeout),
        )
        .route("/api/guilds/{guild_id}/bans", get(members::list_bans))
        .route(
            "/api/guilds/{guild_id}/bans/{user_id}",
            put(members::ban).delete(members::unban),
        )
        .route("/api/guilds/{guild_id}/audit", get(members::audit))
        .route("/api/guilds/{guild_id}/transfer", post(members::transfer))
        .route("/api/messages/{message_id}/poll/vote", post(polls::vote))
        .route("/api/channels/{channel_id}/polls", post(polls::create))
        .route(
            "/api/channels/{channel_id}/forum-posts",
            get(forums::list_posts).post(forums::create_post),
        )
        .route(
            "/api/messages/{message_id}/forum-meta",
            patch(forums::update_meta),
        )
        .route("/api/channels/{channel_id}/read", post(activity::read))
        .route("/api/channels/{channel_id}/typing", post(activity::typing))
        .route("/api/search/messages", get(activity::search_messages))
        .route("/api/saved", get(saved::list))
        .route(
            "/api/messages/{message_id}/save",
            put(saved::save_channel).delete(saved::unsave_channel),
        )
        .route(
            "/api/dm-messages/{message_id}/save",
            put(saved::save_dm).delete(saved::unsave_dm),
        )
        .route(
            "/api/guilds/{guild_id}/automod",
            get(automod::list_rules).post(automod::create_rule),
        )
        .route(
            "/api/guilds/{guild_id}/automod/{rule_id}",
            patch(automod::update_rule).delete(automod::delete_rule),
        )
        .route(
            "/api/guilds/{guild_id}/emojis",
            get(assets::list_emojis).post(assets::create_emoji),
        )
        .route(
            "/api/guilds/{guild_id}/emojis/order",
            put(assets::order_emojis),
        )
        .route(
            "/api/guilds/{guild_id}/emojis/{emoji_id}",
            patch(assets::update_emoji).delete(assets::delete_emoji),
        )
        .route(
            "/api/guilds/{guild_id}/stickers",
            get(assets::list_stickers).post(assets::create_sticker),
        )
        .route(
            "/api/guilds/{guild_id}/stickers/{sticker_id}",
            patch(assets::update_sticker).delete(assets::delete_sticker),
        )
        .route(
            "/api/guilds/{guild_id}/sounds",
            get(assets::list_sounds).post(assets::create_sound),
        )
        .route(
            "/api/guilds/{guild_id}/sounds/{sound_id}",
            patch(assets::update_sound).delete(assets::delete_sound),
        )
        .route(
            "/api/notification-prefs",
            get(notifications::list_prefs)
                .put(notifications::set_pref)
                .delete(notifications::delete_pref),
        )
        .route("/api/mentions", get(notifications::list_mentions))
        .route("/api/mentions/read", post(notifications::read_mentions))
        .route("/api/replies", get(notifications::list_replies))
        .route("/api/replies/read", post(notifications::read_replies))
        .route("/api/friends", get(dm::friends))
        .route("/api/friends/request", post(dm::friend_request))
        .route("/api/friends/accept", post(dm::friend_accept))
        .route("/api/friends/decline", post(dm::friend_decline))
        .route("/api/friends/{user_id}", delete(dm::friend_delete))
        .route("/api/blocks", get(dm::blocks))
        .route(
            "/api/blocks/{user_id}",
            post(dm::block_user).delete(dm::unblock_user),
        )
        .route("/api/users/search", get(dm::user_search))
        .route("/api/dms", get(dm::list_dms).post(dm::open_conversation))
        .route("/api/dms/group", post(dm::create_group))
        .route("/api/dms/{dm_id}", patch(dm::rename_group))
        .route("/api/dms/{dm_id}/accept", post(dm::accept_request))
        .route("/api/dms/{dm_id}/decline", post(dm::decline_request))
        .route(
            "/api/dms/{dm_id}/messages",
            get(dm::list_messages).post(dm::send_message),
        )
        .route(
            "/api/dms/{dm_id}/messages/{message_id}",
            patch(dm::edit_message).delete(dm::delete_message),
        )
        .route("/api/dms/{dm_id}/read", post(dm::read_dm))
        .route("/api/dms/{dm_id}/typing", post(dm::typing_dm))
        .route("/api/dms/{dm_id}/members", post(dm::add_group_members))
        .route(
            "/api/dms/{dm_id}/members/{user_id}",
            delete(dm::remove_member),
        )
        .route("/api/dms/{dm_id}/invites", post(dm::create_invite))
        .route("/api/dm-invites", get(dm::list_invites))
        .route(
            "/api/dm-invites/{invite_id}/accept",
            post(dm::accept_invite),
        )
        .route(
            "/api/dm-invites/{invite_id}/decline",
            post(dm::decline_invite),
        )
        .route(
            "/api/dms/{dm_id}/notify",
            get(dm::get_notify).put(dm::set_notify),
        )
        .route(
            "/api/dms/{dm_id}/invite-link",
            get(dm::get_invite_link)
                .post(dm::create_invite_link)
                .delete(dm::revoke_invite_link),
        )
        .route(
            "/api/dm-invite-links/{code}/join",
            post(dm::join_invite_link),
        )
        .route("/api/dms/{dm_id}/decline-call", post(dm::decline_call))
        .route(
            "/api/dms/{dm_id}/missed",
            get(dm::list_missed).post(dm::add_missed),
        )
        .route(
            "/api/dms/{dm_id}/missed/{missed_id}",
            delete(dm::delete_missed),
        )
        .route(
            "/api/channels/{channel_id}/messages",
            get(messages::list).post(messages::send),
        )
        .route("/api/channels/{channel_id}/access", get(messages::access))
        .route(
            "/api/channels/{channel_id}/reaction-roles",
            get(messages::channel_reaction_roles),
        )
        .route("/api/channels/{channel_id}/pins", get(messages::pins))
        .route(
            "/api/messages/{message_id}",
            patch(messages::edit).delete(messages::delete),
        )
        .route("/api/messages/{message_id}/replies", get(messages::replies))
        .route(
            "/api/messages/{message_id}/reactions",
            post(messages::react),
        )
        .route(
            "/api/messages/{message_id}/reaction-roles",
            get(messages::message_reaction_roles).put(messages::set_reaction_role),
        )
        .route(
            "/api/messages/{message_id}/reaction-roles/{emoji}",
            delete(messages::delete_reaction_role),
        )
        .route(
            "/api/messages/{message_id}/pin",
            put(messages::pin).delete(messages::unpin),
        )
        .route(
            "/api/guilds/{guild_id}/categories",
            post(channels::create_category),
        )
        .route(
            "/api/categories/{category_id}",
            patch(channels::update_category).delete(channels::delete_category),
        )
        .route(
            "/api/guilds/{guild_id}/channels",
            post(channels::create_channel),
        )
        .route(
            "/api/channels/{channel_id}",
            patch(channels::update_channel).delete(channels::delete_channel),
        )
        .route(
            "/api/channels/{channel_id}/permissions",
            get(channels::get_permissions).put(channels::put_permissions),
        )
        .route("/api/config", get(config::config))
        .route("/api/me", get(account::me).patch(user_profile::patch_me))
        .route("/api/media", post(media::upload))
        .route("/api/media/{id}", get(media::serve))
        .route("/api/account/appearance", put(preferences::save_appearance))
        .route(
            "/api/account/server-layout",
            put(preferences::save_server_layout),
        )
        .route("/api/auth/login", post(auth::login))
        .route("/api/auth/2fa", post(auth::twofa))
        .route("/api/auth/logout", post(auth::logout))
        .route("/api/auth/register", post(register::register))
        .route("/api/auth/verify-email", post(register::verify_email))
        .route("/api/auth/resend-code", post(register::resend_code))
        .route("/api/auth/forgot-password", post(recovery::forgot_password))
        .route("/api/auth/reset-password", post(recovery::reset_password))
        .route("/api/auth/recovery", post(recovery::recovery))
        .route("/api/names/policy", get(names::policy))
        .route("/api/2fa/setup", post(two_factor::setup))
        .route("/api/2fa/enable", post(two_factor::enable))
        .route("/api/2fa/disable", post(two_factor::disable))
        .route(
            "/api/me/onboarding/dismiss",
            post(profile::onboarding_dismiss),
        )
        .route(
            "/api/me/email",
            post(profile::change_email).delete(profile::delete_email),
        )
        .route("/api/me/email/resend", post(profile::resend_email))
        .route("/api/me/email/verify", post(profile::verify_email_change))
        .route("/api/me/password", post(profile::change_password))
        .route(
            "/api/me/recovery-codes",
            get(profile::recovery_codes_status).post(profile::new_recovery_codes),
        )
        .route("/api/limits", get(profile::limits))
        .route("/api/invites/shared", post(profile::mark_invite_shared))
        .route(
            "/api/account/sessions",
            get(sessions::list).delete(sessions::revoke_others),
        )
        .route("/api/account/sessions/{id}", delete(sessions::revoke_one))
        .merge(bootstrap::routes())
        .merge(guild_extras::routes())
        .merge(moderation::routes())
        .merge(bots::routes())
        .merge(privacy::routes())
        .merge(insights::routes())
        .merge(link_preview::routes())
        .merge(forwarding::routes())
        .merge(sfu::routes())
        .merge(webhooks::routes())
        .merge(email_invites::routes())
        .merge(billing::routes())
        .merge(hangouts::routes())
        .merge(turnstile_embed::routes())
        .merge(internal::routes())
        .merge(discord_import::routes())
        .merge(stripe_webhook::routes())
        .with_state(state);
    let trust_forwarded = std::env::var("COVE_TRUST_FORWARDED").ok().as_deref() == Some("on");
    let realtime_state =
        cove_realtime::RealtimeState::new(realtime_db, std::env::var("SITE_ORIGIN").ok())
            .with_hub(realtime_hub)
            .with_trust_forwarded(trust_forwarded);
    let realtime = cove_realtime::router(realtime_state);
    api.merge(realtime)
        .merge(cove_web::router())
        .layer(axum::middleware::from_fn(middleware::api_json_body))
        .layer(axum::middleware::from_fn(middleware::no_store))
        .layer(axum::middleware::from_fn(middleware::origin_guard))
        .layer(axum::middleware::from_fn(middleware::api_rate_limit))
        .layer(axum::middleware::from_fn(middleware::security_headers))
}
