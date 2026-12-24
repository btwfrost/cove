//! Public bot directory and owner listing routes, ported from Node
//! `routes/botDirectory.mjs`.

use super::shared::listing_text;
use crate::access::signed_user;
use crate::account::media_url;
use crate::auth::{error, take_rate_limit};
use crate::guild::db_fail;
use crate::util::js_string_value;
use crate::{now_ms, AppState};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use sqlx::postgres::PgRow;
use sqlx::Row;

const MAX_DESCRIPTION: usize = 200;
const LISTING_COLUMNS: &str = "b.user_id, b.description, b.listed,
  u.username, u.display_name, u.avatar_color, u.avatar_media_id";

fn listing(row: &PgRow) -> Result<Value, sqlx::Error> {
    let description: Option<String> = row.try_get("description")?;
    let avatar_media_id: Option<String> = row.try_get("avatar_media_id")?;
    let listed: bool = row.try_get("listed")?;
    Ok(json!({
        "id": row.try_get::<String, _>("user_id")?,
        "username": row.try_get::<String, _>("username")?,
        "displayName": row.try_get::<String, _>("display_name")?,
        "description": description.unwrap_or_default(),
        "avatarUrl": media_url(avatar_media_id),
        "listed": listed,
    }))
}

/// GET `/api/bots/directory` (public).
pub(crate) async fn directory_public(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db.clone() else {
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not load the bot directory.",
        );
    };
    let sql = format!(
        "SELECT {LISTING_COLUMNS}
           FROM bots b JOIN users u ON u.id = b.user_id
          WHERE b.listed = TRUE
          ORDER BY b.created_at DESC
          LIMIT 60"
    );
    let done = async {
        let rows = sqlx::query(&sql).fetch_all(&pool).await?;
        let mut bots = Vec::with_capacity(rows.len());
        for row in &rows {
            bots.push(listing(row)?);
        }
        Ok::<Value, sqlx::Error>(json!({ "bots": bots }))
    }
    .await;
    match done {
        Ok(value) => Json(value).into_response(),
        Err(_) => error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not load the bot directory.",
        ),
    }
}

/// GET `/api/bots/listing`.
pub(crate) async fn list_listings(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let sql = format!(
        "SELECT {LISTING_COLUMNS}
           FROM bots b JOIN users u ON u.id = b.user_id
          WHERE b.owner_id = $1
          ORDER BY b.created_at"
    );
    let done = async {
        let rows = sqlx::query(&sql).bind(&user_id).fetch_all(&pool).await?;
        let mut listings = Vec::with_capacity(rows.len());
        for row in &rows {
            listings.push(listing(row)?);
        }
        Ok::<Value, sqlx::Error>(json!({ "listings": listings }))
    }
    .await;
    match done {
        Ok(value) => Json(value).into_response(),
        Err(db_error) => db_fail(db_error, "bot listings lookup"),
    }
}

/// PATCH `/api/bots/:id/listing`.
pub(crate) async fn update_listing(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(bot_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("bot-listing:{user_id}"), 20, 60 * 60_000, at) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many changes. Try again later.",
        );
    }
    let sql = format!(
        "SELECT {LISTING_COLUMNS}
           FROM bots b JOIN users u ON u.id = b.user_id
          WHERE b.user_id = $1 AND b.owner_id = $2"
    );
    let done = async {
        let row = sqlx::query(&sql)
            .bind(&bot_id)
            .bind(&user_id)
            .fetch_optional(&pool)
            .await?;
        let Some(row) = row else {
            return Ok(Err(error(StatusCode::NOT_FOUND, "No such bot.")));
        };
        let current_listed: bool = row.try_get("listed")?;
        let current_description: Option<String> = row.try_get("description")?;
        let listed = match body.get("listed") {
            Some(Value::Bool(flag)) => *flag,
            _ => current_listed,
        };
        let description = if body.get("description").is_some() {
            listing_text(&js_string_value(body.get("description")), MAX_DESCRIPTION)
        } else {
            listing_text(&current_description.unwrap_or_default(), MAX_DESCRIPTION)
        };
        if listed && description.is_empty() {
            return Ok(Err(error(
                StatusCode::BAD_REQUEST,
                "Write a short description before you list this bot.",
            )));
        }
        let stored = if description.is_empty() {
            None
        } else {
            Some(description.clone())
        };
        let bot_user_id: String = row.try_get("user_id")?;
        sqlx::query("UPDATE bots SET listed = $1, description = $2 WHERE user_id = $3")
            .bind(listed)
            .bind(&stored)
            .bind(&bot_user_id)
            .execute(&pool)
            .await?;
        let avatar_media_id: Option<String> = row.try_get("avatar_media_id")?;
        Ok(Ok(Json(json!({
            "bot": {
                "id": bot_user_id,
                "username": row.try_get::<String, _>("username")?,
                "displayName": row.try_get::<String, _>("display_name")?,
                "description": description,
                "avatarUrl": media_url(avatar_media_id),
                "listed": listed,
            }
        }))
        .into_response()))
    }
    .await;
    match done {
        Ok(Ok(response)) => response,
        Ok(Err(response)) => response,
        Err(db_error) => db_fail(db_error, "bot listing update"),
    }
}
