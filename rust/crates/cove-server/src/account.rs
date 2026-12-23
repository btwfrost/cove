//! Signed-in account lookup, ported from the live Node `/api/me` route.

use crate::{now_ms, AppState};
use axum::extract::State;
use axum::http::{header, HeaderMap, StatusCode};
use axum::Json;
use cove_protocol::{AccountUser, ApiError, CustomStatus, MeResponse};
use sqlx::{PgPool, Row};

pub(crate) const COOKIE_NAME: &str = "cove_session";
pub(crate) const SESSION_SECONDS: i64 = 30 * 24 * 60 * 60;
pub(crate) const SESSION_MS: i64 = SESSION_SECONDS * 1000;

pub(crate) async fn me(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<MeResponse>, (StatusCode, Json<ApiError>)> {
    let Some(token) = read_token(&headers) else {
        return Err(signed_out());
    };
    let Some(pool) = state.db.as_ref() else {
        return Err(database_unavailable());
    };
    match load_account(pool, &token, now_ms() as i64).await {
        Ok(Some(user)) => Ok(Json(MeResponse { user })),
        Ok(None) => Err(signed_out()),
        Err(error) => {
            tracing::warn!(%error, "account lookup failed");
            Err((
                StatusCode::SERVICE_UNAVAILABLE,
                Json(ApiError {
                    error: "Could not read the account.".to_string(),
                }),
            ))
        }
    }
}

fn signed_out() -> (StatusCode, Json<ApiError>) {
    (
        StatusCode::UNAUTHORIZED,
        Json(ApiError {
            error: "You are signed out.".to_string(),
        }),
    )
}

fn database_unavailable() -> (StatusCode, Json<ApiError>) {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        Json(ApiError {
            error: "Database is not available.".to_string(),
        }),
    )
}

/// Reads the session cookie with the same shape rules and percent decoding as
/// the Node server. A broken cookie must read as signed out, never an error.
pub(crate) fn read_token(headers: &HeaderMap) -> Option<String> {
    for value in headers.get_all(header::COOKIE) {
        let Ok(raw) = value.to_str() else {
            continue;
        };
        for part in raw.split(';') {
            let Some((name, value)) = part.split_once('=') else {
                continue;
            };
            if name.trim() == COOKIE_NAME {
                let decoded = decode_cookie_value(value.trim())?;
                return valid_token(&decoded).then_some(decoded);
            }
        }
    }
    None
}

fn decode_cookie_value(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            if index + 2 >= bytes.len() {
                return None;
            }
            let high = hex_value(bytes[index + 1])?;
            let low = hex_value(bytes[index + 2])?;
            out.push(high * 16 + low);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn valid_token(token: &str) -> bool {
    !token.is_empty()
        && token.len() <= 200
        && token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'~' | b'-'))
}

pub(crate) fn suspension_active(
    suspended_at: Option<i64>,
    suspended_until: Option<i64>,
    now: i64,
) -> bool {
    match suspended_at {
        Some(at) if at != 0 => match suspended_until {
            None => true,
            Some(until) => until > now,
        },
        _ => false,
    }
}

pub(crate) fn media_url(id: Option<String>) -> Option<String> {
    id.filter(|value| !value.is_empty())
        .map(|value| format!("/api/media/{value}"))
}

pub(crate) fn custom_status(text: Option<String>, emoji: Option<String>) -> Option<CustomStatus> {
    let text = text.unwrap_or_default();
    let emoji = emoji.unwrap_or_default();
    if text.is_empty() && emoji.is_empty() {
        return None;
    }
    Some(CustomStatus {
        text,
        emoji: (!emoji.is_empty()).then_some(emoji),
    })
}

async fn load_account(
    pool: &PgPool,
    token: &str,
    now: i64,
) -> Result<Option<AccountUser>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT u.id, u.username, u.display_name, u.avatar_color, u.status, u.tag,
                u.accent, u.bio, u.custom_status_text, u.custom_status_emoji,
                u.totp_enabled, u.avatar_media_id, u.banner_media_id,
                u.background_media_id,
                u.email, u.email_verified, u.pending_email, u.plan,
                u.plan_renews_at, u.stripe_customer_id, u.stripe_subscription_id,
                u.onboarding_dismissed_at,
                u.suspended_at, u.suspended_until
           FROM sessions s JOIN users u ON u.id = s.user_id
          WHERE s.token = $1 AND s.created_at > $2",
    )
    .bind(token)
    .bind(now - SESSION_MS)
    .fetch_optional(pool)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };

    let suspended_at: Option<i64> = row.try_get("suspended_at")?;
    let suspended_until: Option<i64> = row.try_get("suspended_until")?;
    if suspension_active(suspended_at, suspended_until, now) {
        return Ok(None);
    }

    let totp_enabled: Option<bool> = row.try_get("totp_enabled")?;
    let email_verified: Option<bool> = row.try_get("email_verified")?;
    let plan: Option<String> = row.try_get("plan")?;
    let plan_renews_at: Option<i64> = row.try_get("plan_renews_at")?;
    let onboarding_dismissed_at: Option<i64> = row.try_get("onboarding_dismissed_at")?;
    let custom_status_text: Option<String> = row.try_get("custom_status_text")?;
    let custom_status_emoji: Option<String> = row.try_get("custom_status_emoji")?;

    let user = AccountUser {
        id: row.try_get("id")?,
        username: row.try_get("username")?,
        display_name: row.try_get("display_name")?,
        avatar_color: row.try_get("avatar_color")?,
        status: row.try_get("status")?,
        tag: row.try_get("tag")?,
        accent: row.try_get("accent")?,
        bio: row.try_get("bio")?,
        custom_status: custom_status(custom_status_text, custom_status_emoji),
        avatar_url: media_url(row.try_get("avatar_media_id")?),
        banner_url: media_url(row.try_get("banner_media_id")?),
        background_url: media_url(row.try_get("background_media_id")?),
        two_factor_enabled: totp_enabled.unwrap_or(false),
        email: row.try_get("email")?,
        plan: plan.unwrap_or_else(|| "free".to_string()),
        plan_renews_at: plan_renews_at.filter(|value| *value != 0),
        stripe_customer_id: row.try_get("stripe_customer_id")?,
        stripe_subscription_id: row.try_get("stripe_subscription_id")?,
        onboarding_dismissed: onboarding_dismissed_at.is_some_and(|value| value != 0),
        email_verified: email_verified.unwrap_or(false),
        pending_email: row.try_get("pending_email")?,
    };

    // Touch the session at most once a minute, like the Node server.
    let touched = sqlx::query(
        "UPDATE sessions SET last_seen_at = $1
          WHERE token = $2 AND last_seen_at < $3",
    )
    .bind(now)
    .bind(token)
    .bind(now - 60_000)
    .execute(pool)
    .await;
    if let Err(error) = touched {
        tracing::warn!(%error, "session last_seen_at update failed");
    }

    Ok(Some(user))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    #[test]
    fn cookie_reading_matches_the_node_rules() {
        let mut headers = HeaderMap::new();
        assert_eq!(read_token(&headers), None);
        headers.insert(
            header::COOKIE,
            HeaderValue::from_static("theme=dark; cove_session=tok.123_~-"),
        );
        assert_eq!(read_token(&headers).as_deref(), Some("tok.123_~-"));
        headers.insert(
            header::COOKIE,
            HeaderValue::from_static("cove_session=tok%2Eencoded"),
        );
        assert_eq!(read_token(&headers).as_deref(), Some("tok.encoded"));
        headers.insert(header::COOKIE, HeaderValue::from_static("cove_session=%"));
        assert_eq!(read_token(&headers), None);
        headers.insert(
            header::COOKIE,
            HeaderValue::from_static("cove_session=bad%20token"),
        );
        assert_eq!(read_token(&headers), None);
        headers.insert(
            header::COOKIE,
            HeaderValue::try_from(format!("cove_session={}", "a".repeat(201))).expect("header"),
        );
        assert_eq!(read_token(&headers), None);
    }

    #[test]
    fn suspension_rules_match_node() {
        let now = 1_000_000;
        assert!(!suspension_active(None, None, now));
        assert!(!suspension_active(Some(0), None, now));
        assert!(suspension_active(Some(now - 1), None, now));
        assert!(suspension_active(Some(now - 1), Some(now + 1), now));
        assert!(!suspension_active(Some(now - 1), Some(now), now));
    }

    #[test]
    fn custom_status_matches_node() {
        assert_eq!(custom_status(None, None), None);
        assert_eq!(
            custom_status(Some(" ".into()), Some(String::new())),
            Some(CustomStatus {
                text: " ".into(),
                emoji: None
            })
        );
        assert_eq!(
            custom_status(Some(String::new()), Some("🎧".into())),
            Some(CustomStatus {
                text: String::new(),
                emoji: Some("🎧".into())
            })
        );
    }
}
