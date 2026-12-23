//! Rust slice of the Cove server.
//!
//! Phase 0 routes: status, health and the Web Push public key. Phase 1/2
//! slice: public config and the signed-in `/api/me` account lookup, with a
//! real PostgreSQL check when `DATABASE_URL` is set. The rest of the API still
//! lives in the Node service until the rewrite phases pass their gates.

mod access;
mod account;
mod auth;
mod automod;
mod channels;
mod config;
mod drafts;
mod forums;
mod gif;
mod guild;
mod invites;
mod mail;
mod media;
mod media_prune;
mod members;
mod messages;
mod middleware;
mod names;
mod perms;
mod preferences;
mod profile;
mod push;
mod r2;
mod recovery;
mod register;
mod roles;
mod rtc;
mod scheduled;
mod sessions;
mod two_factor;
mod user_profile;
mod util;

use axum::{
    extract::State,
    routing::{delete, get, patch, post, put},
    Json, Router,
};
use cove_protocol::{HealthResponse, PushKeyResponse, StatusResponse};
use sqlx::postgres::{PgPool, PgPoolOptions};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub use media_prune::{prune_media_once, spawn_media_prune};

/// Shared state for the HTTP routes.
#[derive(Clone)]
pub struct AppState {
    pub version: String,
    pub started: Instant,
    pub db: Option<PgPool>,
    database_configured: bool,
    pub vapid_public_key: Option<String>,
    push_enabled: bool,
}

impl AppState {
    pub fn new(
        version: impl Into<String>,
        db: Option<PgPool>,
        vapid_public_key: Option<String>,
    ) -> Self {
        let database_configured = db.is_some();
        Self {
            version: version.into(),
            started: Instant::now(),
            db,
            database_configured,
            vapid_public_key,
            push_enabled: false,
        }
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

async fn status(State(state): State<AppState>) -> Json<StatusResponse> {
    let database = state.database_state().await;
    Json(StatusResponse {
        ok: database != "down",
        version: state.version.clone(),
        region: std::env::var("FLY_REGION")
            .ok()
            .filter(|value| !value.trim().is_empty()),
        region_name: None,
        uptime_seconds: state.started.elapsed().as_secs(),
        database: database.to_string(),
        checked_at: now_ms(),
    })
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
    Router::new()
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
        .layer(axum::middleware::from_fn(middleware::api_json_body))
        .layer(axum::middleware::from_fn(middleware::no_store))
        .layer(axum::middleware::from_fn(middleware::origin_guard))
        .layer(axum::middleware::from_fn(middleware::api_rate_limit))
        .layer(axum::middleware::from_fn(middleware::security_headers))
        .with_state(state)
}
