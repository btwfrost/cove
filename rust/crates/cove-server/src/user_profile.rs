//! Profile field edits, ported from Node `PATCH /api/me`.

use crate::auth::{auth_account, error, find_account_by_id, public_user};
use crate::names::clean_display_name;
use crate::preferences::{clean_custom_status_emoji, clean_custom_status_text, is_uuid};
use crate::register::AVATAR_COLORS;
use crate::util::{clean_text, js_string_value, js_trim, json_body};
use crate::{now_ms, AppState};
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Map, Value};
use sqlx::Row;

const MEDIA_FIELDS: [(&str, &str, &str); 3] = [
    ("avatarMediaId", "avatar_media_id", "avatar"),
    ("bannerMediaId", "banner_media_id", "banner"),
    ("backgroundMediaId", "background_media_id", "background"),
];

fn update_failed(db_error: sqlx::Error, what: &str) -> Response {
    tracing::error!(%db_error, what, "could not update profile");
    error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "Could not update the profile.",
    )
}

pub(crate) async fn patch_me(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let body = match json_body(&headers, &body) {
        Ok(body) => body,
        Err(response) => return response,
    };
    let Some(pool) = state.db.as_ref() else {
        return error(
            StatusCode::SERVICE_UNAVAILABLE,
            "The database is not ready.",
        );
    };
    let now = now_ms();
    let authed = match auth_account(pool, &headers, now).await {
        Ok(authed) => authed,
        Err(response) => return response,
    };
    let empty = Map::new();
    let body_map = body.as_object().unwrap_or(&empty);

    let display_raw = js_string_value(body_map.get("displayName"));
    if !js_trim(&display_raw).is_empty() {
        let Some(Value::String(raw_display)) = body_map.get("displayName") else {
            return error(StatusCode::BAD_REQUEST, "Give a display name.");
        };
        let display_name = match clean_display_name(raw_display) {
            Ok(value) => value,
            Err(message) => return error(StatusCode::BAD_REQUEST, &message),
        };
        if let Err(db_error) = sqlx::query("UPDATE users SET display_name = $1 WHERE id = $2")
            .bind(&display_name)
            .bind(&authed.user_id)
            .execute(pool)
            .await
        {
            return update_failed(db_error, "display name");
        }
    }

    let status = js_string_value(body_map.get("status"));
    if matches!(status.as_str(), "online" | "idle" | "dnd" | "invisible") {
        if let Err(db_error) = sqlx::query("UPDATE users SET status = $1 WHERE id = $2")
            .bind(&status)
            .bind(&authed.user_id)
            .execute(pool)
            .await
        {
            return update_failed(db_error, "status");
        }
    }

    let accent = js_string_value(body_map.get("accent"));
    if AVATAR_COLORS.contains(&accent.as_str()) {
        if let Err(db_error) = sqlx::query("UPDATE users SET accent = $1 WHERE id = $2")
            .bind(&accent)
            .bind(&authed.user_id)
            .execute(pool)
            .await
        {
            return update_failed(db_error, "accent");
        }
    }

    if let Some(Value::String(raw_bio)) = body_map.get("bio") {
        let cleaned = clean_text(raw_bio, 190);
        let bio = if cleaned.is_empty() {
            None
        } else {
            Some(cleaned)
        };
        if let Err(db_error) = sqlx::query("UPDATE users SET bio = $1 WHERE id = $2")
            .bind(bio)
            .bind(&authed.user_id)
            .execute(pool)
            .await
        {
            return update_failed(db_error, "bio");
        }
    }

    let has_custom_text = body_map.contains_key("customStatusText");
    let has_custom_emoji = body_map.contains_key("customStatusEmoji");
    if has_custom_text || has_custom_emoji {
        let before = match sqlx::query(
            "SELECT custom_status_text, custom_status_emoji FROM users WHERE id = $1",
        )
        .bind(&authed.user_id)
        .fetch_optional(pool)
        .await
        {
            Ok(row) => row,
            Err(db_error) => return update_failed(db_error, "custom status lookup"),
        };
        let before_text: Option<String> = before
            .as_ref()
            .and_then(|row| row.try_get::<Option<String>, _>("custom_status_text").ok())
            .flatten();
        let before_emoji: Option<String> = before
            .as_ref()
            .and_then(|row| row.try_get::<Option<String>, _>("custom_status_emoji").ok())
            .flatten();
        let text = if has_custom_text {
            match body_map.get("customStatusText") {
                Some(Value::String(raw)) => clean_custom_status_text(raw),
                _ => String::new(),
            }
        } else {
            before_text
                .as_deref()
                .map(clean_custom_status_text)
                .unwrap_or_default()
        };
        let emoji = if has_custom_emoji {
            match body_map.get("customStatusEmoji") {
                Some(Value::String(raw)) => clean_custom_status_emoji(raw),
                _ => String::new(),
            }
        } else {
            before_emoji
                .as_deref()
                .map(clean_custom_status_emoji)
                .unwrap_or_default()
        };
        let stored_text = (!text.is_empty()).then_some(text);
        let stored_emoji = (!emoji.is_empty()).then_some(emoji);
        if let Err(db_error) = sqlx::query(
            "UPDATE users SET custom_status_text = $1, custom_status_emoji = $2 WHERE id = $3",
        )
        .bind(stored_text)
        .bind(stored_emoji)
        .bind(&authed.user_id)
        .execute(pool)
        .await
        {
            return update_failed(db_error, "custom status");
        }
    }

    for (field, column, wanted) in MEDIA_FIELDS {
        if !body_map.contains_key(field) {
            continue;
        }
        let before_id: Option<String> =
            match sqlx::query(&format!("SELECT {column} AS id FROM users WHERE id = $1"))
                .bind(&authed.user_id)
                .fetch_optional(pool)
                .await
            {
                Ok(Some(row)) => row.try_get("id").unwrap_or_default(),
                Ok(None) => None,
                Err(db_error) => return update_failed(db_error, "media field lookup"),
            };
        let value = body_map.get(field).unwrap_or(&Value::Null);
        if value.is_null() || value.as_str() == Some("") {
            if let Err(db_error) =
                sqlx::query(&format!("UPDATE users SET {column} = NULL WHERE id = $1"))
                    .bind(&authed.user_id)
                    .execute(pool)
                    .await
            {
                return update_failed(db_error, "media field clear");
            }
        } else {
            let Some(media_id) = value.as_str() else {
                return error(StatusCode::BAD_REQUEST, "That image is not valid.");
            };
            if !is_uuid(media_id) {
                return error(StatusCode::BAD_REQUEST, "That image is not valid.");
            }
            let owns =
                sqlx::query_scalar::<_, i32>("SELECT 1 FROM media WHERE id = $1 AND owner_id = $2")
                    .bind(media_id)
                    .bind(&authed.user_id)
                    .fetch_optional(pool)
                    .await;
            match owns {
                Ok(Some(_)) => {}
                Ok(None) => return error(StatusCode::BAD_REQUEST, "That image is not yours."),
                Err(db_error) => return update_failed(db_error, "media ownership"),
            }
            let kind: Option<String> =
                match sqlx::query_scalar("SELECT kind FROM media WHERE id = $1 AND owner_id = $2")
                    .bind(media_id)
                    .bind(&authed.user_id)
                    .fetch_optional(pool)
                    .await
                {
                    Ok(kind) => kind,
                    Err(db_error) => return update_failed(db_error, "media kind"),
                };
            if kind.as_deref() != Some(wanted) {
                return error(
                    StatusCode::BAD_REQUEST,
                    "That picture is not for this spot.",
                );
            }
            if let Err(db_error) =
                sqlx::query(&format!("UPDATE users SET {column} = $1 WHERE id = $2"))
                    .bind(media_id)
                    .bind(&authed.user_id)
                    .execute(pool)
                    .await
            {
                return update_failed(db_error, "media field update");
            }
        }

        if field == "backgroundMediaId" {
            if let Some(old_id) = before_id.filter(|id| !id.is_empty()) {
                let replaced = match value {
                    Value::Null => true,
                    Value::String(new_id) => old_id.as_str() != new_id,
                    _ => true,
                };
                if replaced {
                    let old = sqlx::query_as::<_, (String, Option<String>)>(
                        "SELECT id, url FROM media
                          WHERE id = $1 AND owner_id = $2 AND kind = 'background'",
                    )
                    .bind(&old_id)
                    .bind(&authed.user_id)
                    .fetch_optional(pool)
                    .await;
                    match old {
                        Ok(Some((old_media_id, url))) => {
                            match crate::r2::forget_media_object(url.as_deref()).await {
                                Ok(()) => {
                                    if let Err(db_error) =
                                        sqlx::query("DELETE FROM media WHERE id = $1")
                                            .bind(&old_media_id)
                                            .execute(pool)
                                            .await
                                    {
                                        tracing::warn!(%db_error, "background media row delete failed");
                                    }
                                }
                                Err(error) => {
                                    tracing::warn!(%error, "background media object delete failed");
                                }
                            }
                        }
                        Ok(None) => {}
                        Err(db_error) => {
                            tracing::warn!(%db_error, "background media lookup failed");
                        }
                    }
                }
            }
        }
    }

    let row = match find_account_by_id(pool, &authed.user_id).await {
        Ok(Some(row)) => row,
        Ok(None) => return error(StatusCode::UNAUTHORIZED, "You are signed out."),
        Err(db_error) => return update_failed(db_error, "final account lookup"),
    };
    let user = match public_user(&row) {
        Ok(user) => user,
        Err(db_error) => return update_failed(db_error, "public user"),
    };
    let payload = json!({"type": "user:update", "user": &user});
    crate::realtime_bridge::send_to_peers(&state, &authed.user_id, &payload).await;
    crate::realtime_bridge::send_to_user(&state, &authed.user_id, &payload);
    (StatusCode::OK, Json(json!({"user": user}))).into_response()
}
