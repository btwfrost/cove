//! Bot developer, token, directory and OAuth HTTP routes.
//!
//! Ported from Node `server/routes/bots.mjs`, `botDirectory.mjs`,
//! `botOAuth.mjs`, `bots/token.mjs`, `botCommands.mjs` and `components.mjs`.

pub(crate) mod commands;
mod developer;
mod directory;
mod oauth;
mod shared;
mod token;

use crate::AppState;
use axum::routing::{get, patch, post, put};
use axum::Router;

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/bots",
            get(developer::list_bots).post(developer::create_bot),
        )
        .route("/api/bots/directory", get(directory::directory_public))
        .route("/api/bots/listing", get(directory::list_listings))
        .route(
            "/api/bots/{id}",
            patch(developer::update_bot).delete(developer::delete_bot),
        )
        .route("/api/bots/{id}/listing", patch(directory::update_listing))
        .route("/api/bots/{id}/token", post(developer::rotate_token))
        .route("/api/bots/{id}/oauth", patch(developer::update_oauth))
        .route("/api/bots/{id}/secret", post(developer::rotate_secret))
        .route("/api/bots/{id}/intents", patch(developer::update_intents))
        .route("/api/bots/{id}/servers", post(developer::add_server))
        .route(
            "/api/bots/{id}/servers/{guild_id}",
            axum::routing::delete(developer::remove_server),
        )
        .route(
            "/api/oauth2/authorize",
            get(oauth::authorize_info).post(oauth::authorize),
        )
        .route("/api/oauth2/token", post(oauth::token))
        .route("/api/bot/me", get(token::me).patch(token::patch_me))
        .route(
            "/api/bot/commands",
            get(token::list_commands).put(token::put_commands),
        )
        .route("/api/bot/intents", put(token::put_intents))
        .route("/api/bot/interactions/{id}/respond", post(token::respond))
        .route(
            "/api/bot/interactions/{id}/autocomplete",
            post(token::autocomplete),
        )
        .route("/api/bot/media", post(token::upload_media))
        .route("/api/bot/guilds", get(token::list_guilds))
        .route(
            "/api/bot/guilds/{guild_id}/channels",
            get(token::list_channels),
        )
        .route(
            "/api/bot/channels/{channel_id}/messages",
            get(token::list_messages).post(token::send_message),
        )
        .route("/api/channels/{channel_id}/commands", get(commands::list))
        .route(
            "/api/channels/{channel_id}/commands/{name}/autocomplete",
            post(commands::autocomplete),
        )
        .route(
            "/api/messages/{message_id}/interactions",
            post(commands::component),
        )
        .route(
            "/api/interactions/{interaction_id}/modal",
            post(commands::modal),
        )
}
