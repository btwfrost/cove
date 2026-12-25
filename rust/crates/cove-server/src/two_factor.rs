//! Two-factor setup, enable and disable, ported from Node account routes.

use crate::auth::{
    auth_account, error, find_account_by_id, hash_recovery, new_recovery_codes, new_totp_secret,
    otpauth_url, string_field, take_rate_limit, truncate_password, verify_password_async,
    verify_second_factor,
};
use crate::{now_ms, AppState};
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use sqlx::Row;

pub(crate) async fn setup(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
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
    if !take_rate_limit(
        &format!("2fa-setup:{}", authed.user_id),
        10,
        15 * 60_000,
        now,
    ) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many attempts. Wait a while.",
        );
    }
    let row = match find_account_by_id(pool, &authed.user_id).await {
        Ok(Some(row)) => row,
        Ok(None) => return error(StatusCode::UNAUTHORIZED, "Wrong password."),
        Err(db_error) => {
            tracing::error!(%db_error, "could not load account for 2FA setup");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not start two-factor setup.",
            );
        }
    };
    let hash: String = row.try_get("password_hash").unwrap_or_default();
    let password = string_field(&body, "password");
    if !verify_password_async(truncate_password(&password), hash).await {
        return error(StatusCode::UNAUTHORIZED, "Wrong password.");
    }
    if row
        .try_get::<Option<bool>, _>("totp_enabled")
        .unwrap_or_default()
        .unwrap_or(false)
    {
        return error(StatusCode::CONFLICT, "Two-factor is already on.");
    }
    let secret = new_totp_secret();
    let codes = new_recovery_codes();
    let username: String = row.try_get("username").unwrap_or_default();
    let hashes: Vec<String> = codes.iter().map(|code| hash_recovery(code)).collect();
    let recovery_json = serde_json::to_string(&hashes).unwrap_or_else(|_| "[]".to_string());
    if let Err(db_error) = sqlx::query(
        "UPDATE users
            SET totp_secret = $1, totp_enabled = false, recovery_codes = $2, totp_last_step = NULL
          WHERE id = $3",
    )
    .bind(&secret)
    .bind(&recovery_json)
    .bind(&authed.user_id)
    .execute(pool)
    .await
    {
        tracing::error!(%db_error, "could not store 2FA setup");
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not start two-factor setup.",
        );
    }
    (
        StatusCode::OK,
        Json(json!({
            "secret": secret,
            "otpauthUrl": otpauth_url(&secret, &username),
            "recoveryCodes": codes,
        })),
    )
        .into_response()
}

pub(crate) async fn enable(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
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
    if !take_rate_limit(
        &format!("2fa-enable:{}", authed.user_id),
        15,
        15 * 60_000,
        now,
    ) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many attempts. Wait a while.",
        );
    }
    let secret = match find_account_by_id(pool, &authed.user_id).await {
        Ok(Some(row)) => row
            .try_get::<Option<String>, _>("totp_secret")
            .unwrap_or_default()
            .filter(|value| !value.is_empty()),
        Ok(None) => None,
        Err(db_error) => {
            tracing::error!(%db_error, "could not load account for 2FA enable");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not turn two-factor on.",
            );
        }
    };
    let Some(secret) = secret else {
        return error(StatusCode::BAD_REQUEST, "Start the setup again.");
    };
    let code = string_field(&body, "code");
    let Some(step) = crate::auth::totp_matching_step(&secret, &code, now as i64) else {
        return error(StatusCode::BAD_REQUEST, "That code is wrong.");
    };
    if let Err(db_error) = sqlx::query(
        "UPDATE users
            SET totp_enabled = true,
                totp_last_step = GREATEST(COALESCE(totp_last_step, 0), $2::bigint)
          WHERE id = $1",
    )
    .bind(&authed.user_id)
    .bind(step)
    .execute(pool)
    .await
    {
        tracing::error!(%db_error, "could not enable 2FA");
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not turn two-factor on.",
        );
    }
    (
        StatusCode::OK,
        Json(json!({"ok": true, "twoFactorEnabled": true})),
    )
        .into_response()
}

pub(crate) async fn disable(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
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
    if !take_rate_limit(
        &format!("2fa-disable:{}", authed.user_id),
        15,
        15 * 60_000,
        now,
    ) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many attempts. Wait a while.",
        );
    }
    let row = match find_account_by_id(pool, &authed.user_id).await {
        Ok(Some(row)) => row,
        Ok(None) => return error(StatusCode::UNAUTHORIZED, "You are signed out."),
        Err(db_error) => {
            tracing::error!(%db_error, "could not load account for 2FA disable");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not turn two-factor off.",
            );
        }
    };
    let hash: String = row.try_get("password_hash").unwrap_or_default();
    let password = string_field(&body, "password");
    if !verify_password_async(truncate_password(&password), hash).await {
        return error(StatusCode::UNAUTHORIZED, "Wrong password.");
    }
    let code = string_field(&body, "code");
    match verify_second_factor(pool, &row, &code, now as i64).await {
        Ok(true) => {}
        Ok(false) => return error(StatusCode::BAD_REQUEST, "That code is wrong."),
        Err(db_error) => {
            tracing::error!(%db_error, "could not check the second factor");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not turn two-factor off.",
            );
        }
    }
    if let Err(db_error) = sqlx::query(
        "UPDATE users SET totp_enabled = false, totp_secret = NULL, recovery_codes = NULL WHERE id = $1",
    )
    .bind(&authed.user_id)
    .execute(pool)
    .await
    {
        tracing::error!(%db_error, "could not disable 2FA");
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not turn two-factor off.",
        );
    }
    (
        StatusCode::OK,
        Json(json!({"ok": true, "twoFactorEnabled": false})),
    )
        .into_response()
}
