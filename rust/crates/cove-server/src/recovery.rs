//! Forgot-password, reset-password and recovery-code sign-in, ported from Node.

use crate::auth::{
    client_ip, constant_time_equal, dummy_hash, email_code_hash, error, find_account,
    hash_password, hash_recovery, string_field, take_rate_limit, truncate_utf16, verify_password,
};
use crate::mail::{debug_mail_enabled, password_changed_email, password_reset_email, send_mail};
use crate::util::{
    clean_verification_code, js_len, js_trim, random_six_digit_code, valid_six_digit_code,
};
use crate::{now_ms, AppState};
use axum::extract::{ConnectInfo, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use sqlx::{PgPool, Row};
use std::net::SocketAddr;

enum PasswordChangeError {
    InvalidRecovery,
    Db(sqlx::Error),
}

async fn change_password_and_revoke(
    pool: &PgPool,
    user_id: &str,
    next_hash: &str,
    consume_recovery_hash: Option<&str>,
) -> Result<Vec<String>, PasswordChangeError> {
    let mut tx = pool.begin().await.map_err(PasswordChangeError::Db)?;
    if let Some(consume) = consume_recovery_hash {
        let deleted =
            sqlx::query("DELETE FROM account_recovery_codes WHERE user_id = $1 AND code_hash = $2")
                .bind(user_id)
                .bind(consume)
                .execute(&mut *tx)
                .await
                .map_err(PasswordChangeError::Db)?;
        if deleted.rows_affected() != 1 {
            return Err(PasswordChangeError::InvalidRecovery);
        }
    }
    sqlx::query("UPDATE users SET password_hash = $1 WHERE id = $2")
        .bind(next_hash)
        .bind(user_id)
        .execute(&mut *tx)
        .await
        .map_err(PasswordChangeError::Db)?;
    let tokens: Vec<String> = sqlx::query_scalar("SELECT token FROM sessions WHERE user_id = $1")
        .bind(user_id)
        .fetch_all(&mut *tx)
        .await
        .map_err(PasswordChangeError::Db)?;
    sqlx::query("DELETE FROM sessions WHERE user_id = $1")
        .bind(user_id)
        .execute(&mut *tx)
        .await
        .map_err(PasswordChangeError::Db)?;
    sqlx::query("DELETE FROM login_challenges WHERE user_id = $1")
        .bind(user_id)
        .execute(&mut *tx)
        .await
        .map_err(PasswordChangeError::Db)?;
    sqlx::query("DELETE FROM password_resets WHERE user_id = $1")
        .bind(user_id)
        .execute(&mut *tx)
        .await
        .map_err(PasswordChangeError::Db)?;
    sqlx::query("DELETE FROM account_recovery_codes WHERE user_id = $1")
        .bind(user_id)
        .execute(&mut *tx)
        .await
        .map_err(PasswordChangeError::Db)?;
    tx.commit().await.map_err(PasswordChangeError::Db)?;
    Ok(tokens)
}

pub(crate) fn spawn_password_changed_notice(pool: PgPool, email: String) {
    tokio::spawn(async move {
        let notice = password_changed_email();
        let sent = send_mail(Some(&pool), &email, "Your Cove password changed", &notice).await;
        if !sent.ok {
            tracing::error!(
                error = sent.error.as_deref().unwrap_or("unknown"),
                "password change notice was not sent"
            );
        }
    });
}

pub(crate) async fn forgot_password(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<serde_json::Value>,
) -> Response {
    let Some(pool) = state.db.as_ref() else {
        return error(
            StatusCode::SERVICE_UNAVAILABLE,
            "The database is not ready.",
        );
    };
    let now = now_ms();
    let ip = client_ip(&headers, Some(peer.ip().to_string()));
    if !take_rate_limit(&format!("forgot:{ip}"), 10, 15 * 60_000, now) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many tries. Wait a few minutes.",
        );
    }
    let raw_identifier = string_field(&body, "identifier");
    let identifier = truncate_utf16(js_trim(&raw_identifier), 254);
    let mut debug_code: Option<String> = None;
    if !identifier.is_empty() {
        match find_account(pool, &identifier).await {
            Ok(Some(row)) => {
                let id: String = row.try_get("id").unwrap_or_default();
                let email: Option<String> = row.try_get("email").unwrap_or_default();
                let verified: Option<bool> = row.try_get("email_verified").unwrap_or_default();
                if let Some(email) = email.filter(|value| !value.is_empty()) {
                    if verified == Some(true)
                        && take_rate_limit(&format!("forgot-user:{id}"), 3, 15 * 60_000, now)
                    {
                        let code = random_six_digit_code();
                        let sent_at = now as i64;
                        let hash = email_code_hash(&id, &email, &code);
                        if let Err(db_error) =
                            sqlx::query("DELETE FROM password_resets WHERE expires_at < $1")
                                .bind(sent_at)
                                .execute(pool)
                                .await
                        {
                            tracing::error!(%db_error, "expired password reset delete failed");
                            return error(
                                StatusCode::INTERNAL_SERVER_ERROR,
                                "Could not send the reset code. Try again.",
                            );
                        }
                        if let Err(db_error) = sqlx::query(
                            "INSERT INTO password_resets (user_id, code_hash, expires_at, attempts, sent_at)
                             VALUES ($1, $2, $3, 0, $4)
                             ON CONFLICT (user_id) DO UPDATE
                             SET code_hash = EXCLUDED.code_hash,
                                 expires_at = EXCLUDED.expires_at,
                                 attempts = 0,
                                 sent_at = EXCLUDED.sent_at",
                        )
                        .bind(&id)
                        .bind(&hash)
                        .bind(sent_at + 15 * 60_000)
                        .bind(sent_at)
                        .execute(pool)
                        .await
                        {
                            tracing::error!(%db_error, "password reset save failed");
                            return error(
                                StatusCode::INTERNAL_SERVER_ERROR,
                                "Could not send the reset code. Try again.",
                            );
                        }
                        if debug_mail_enabled() {
                            debug_code = Some(code.clone());
                        }
                        let mail = password_reset_email(&code);
                        let sent =
                            send_mail(Some(pool), &email, "Reset your Cove password", &mail).await;
                        if !sent.ok {
                            tracing::error!(
                                error = sent.error.as_deref().unwrap_or("unknown"),
                                "password reset was not sent"
                            );
                        }
                    }
                }
            }
            Ok(None) => {}
            Err(db_error) => {
                tracing::error!(%db_error, "forgot account lookup failed");
                return error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Could not send the reset code. Try again.",
                );
            }
        }
    }
    let mut payload = serde_json::Map::new();
    payload.insert("ok".into(), serde_json::Value::Bool(true));
    payload.insert(
        "message".into(),
        serde_json::Value::String(
            "If that account has a verified email, a reset code is on its way.".to_string(),
        ),
    );
    if let Some(code) = debug_code {
        payload.insert("debugCode".into(), serde_json::Value::String(code));
    }
    (StatusCode::OK, Json(serde_json::Value::Object(payload))).into_response()
}

pub(crate) async fn reset_password(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<serde_json::Value>,
) -> Response {
    let Some(pool) = state.db.as_ref() else {
        return error(
            StatusCode::SERVICE_UNAVAILABLE,
            "The database is not ready.",
        );
    };
    let now = now_ms();
    let ip = client_ip(&headers, Some(peer.ip().to_string()));
    if !take_rate_limit(&format!("reset:{ip}"), 15, 15 * 60_000, now) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many tries. Wait a few minutes.",
        );
    }
    let raw_identifier = string_field(&body, "identifier");
    let identifier = truncate_utf16(js_trim(&raw_identifier), 254);
    let code = clean_verification_code(&string_field(&body, "code"));
    let password = string_field(&body, "password");
    if !valid_six_digit_code(&code) {
        return error(StatusCode::BAD_REQUEST, "Type the 6-digit code.");
    }
    if js_len(&password) < 8 {
        return error(
            StatusCode::BAD_REQUEST,
            "Password must be at least 8 characters.",
        );
    }
    if js_len(&password) > 200 {
        return error(StatusCode::BAD_REQUEST, "Password is too long.");
    }
    let row = match find_account(pool, &identifier).await {
        Ok(row) => row,
        Err(db_error) => {
            tracing::error!(%db_error, "reset account lookup failed");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not change the password. Try again.",
            );
        }
    };
    let Some(row) = row else {
        return error(
            StatusCode::BAD_REQUEST,
            "That code did not work or it expired.",
        );
    };
    let id: String = row.try_get("id").unwrap_or_default();
    let email: Option<String> = row.try_get("email").unwrap_or_default();
    let saved = match sqlx::query_as::<_, (String, i64, i32)>(
        "SELECT code_hash, expires_at, attempts FROM password_resets WHERE user_id = $1",
    )
    .bind(&id)
    .fetch_optional(pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => {
            tracing::error!(%db_error, "password reset lookup failed");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not change the password. Try again.",
            );
        }
    };
    let Some((saved_hash, expires_at, attempts)) = saved else {
        return error(
            StatusCode::BAD_REQUEST,
            "That code did not work or it expired.",
        );
    };
    if expires_at < now_ms() as i64 {
        return error(
            StatusCode::BAD_REQUEST,
            "That code did not work or it expired.",
        );
    }
    if attempts >= 6 {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many wrong codes. Ask for a new one.",
        );
    }
    let reserved = match sqlx::query_scalar::<_, i32>(
        "UPDATE password_resets SET attempts = attempts + 1
          WHERE user_id = $1 AND attempts < 6 RETURNING attempts",
    )
    .bind(&id)
    .fetch_optional(pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => {
            tracing::error!(%db_error, "password reset attempt update failed");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not change the password. Try again.",
            );
        }
    };
    if reserved.is_none() {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many wrong codes. Ask for a new one.",
        );
    }
    let given = email_code_hash(&id, email.as_deref().unwrap_or(""), &code);
    if !constant_time_equal(given.as_bytes(), saved_hash.as_bytes()) {
        return error(StatusCode::BAD_REQUEST, "That code did not work.");
    }
    let password_for_hash = password.clone();
    let next_hash =
        match tokio::task::spawn_blocking(move || hash_password(&password_for_hash)).await {
            Ok(Ok(value)) => value,
            _ => {
                return error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Could not change the password. Try again.",
                )
            }
        };
    match change_password_and_revoke(pool, &id, &next_hash, None).await {
        Ok(_tokens) => {
            state.realtime_hub().close_user(&id, "password changed");
            crate::bus_bridge::revoke_user_peers(&id, None);
        }
        Err(PasswordChangeError::Db(db_error)) => {
            tracing::error!(%db_error, "password reset transaction failed");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not change the password. Try again.",
            );
        }
        Err(PasswordChangeError::InvalidRecovery) => {
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not change the password. Try again.",
            );
        }
    }
    if let Some(email) = email.filter(|value| !value.is_empty()) {
        spawn_password_changed_notice(pool.clone(), email);
    }
    (
        StatusCode::OK,
        Json(serde_json::json!({
            "ok": true,
            "message": "Your password is changed. Sign in with the new one.",
        })),
    )
        .into_response()
}

pub(crate) async fn recovery(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<serde_json::Value>,
) -> Response {
    let Some(pool) = state.db.as_ref() else {
        return error(
            StatusCode::SERVICE_UNAVAILABLE,
            "The database is not ready.",
        );
    };
    let now = now_ms();
    let ip = client_ip(&headers, Some(peer.ip().to_string()));
    if !take_rate_limit(&format!("account-recovery:{ip}"), 10, 15 * 60_000, now) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many tries. Wait a few minutes.",
        );
    }
    let raw_identifier = string_field(&body, "identifier");
    let identifier = truncate_utf16(js_trim(&raw_identifier), 254);
    let raw_code = string_field(&body, "code");
    let code = truncate_utf16(js_trim(&raw_code), 64);
    let password = string_field(&body, "password");
    if js_len(&password) < 8 {
        return error(
            StatusCode::BAD_REQUEST,
            "Password must be at least 8 characters.",
        );
    }
    if js_len(&password) > 200 {
        return error(StatusCode::BAD_REQUEST, "Password is too long.");
    }
    let row = match find_account(pool, &identifier).await {
        Ok(row) => row,
        Err(db_error) => {
            tracing::error!(%db_error, "recovery account lookup failed");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not change the password. Try again.",
            );
        }
    };
    let Some(row) = row else {
        let password_for_check = password.clone();
        let _ = tokio::task::spawn_blocking(move || {
            let hash = dummy_hash();
            verify_password(&password_for_check, &hash)
        })
        .await;
        return error(
            StatusCode::BAD_REQUEST,
            "That username or recovery code did not work.",
        );
    };
    let id: String = row.try_get("id").unwrap_or_default();
    let email: Option<String> = row.try_get("email").unwrap_or_default();
    let verified: Option<bool> = row.try_get("email_verified").unwrap_or_default();
    let two_factor: Option<bool> = row.try_get("totp_enabled").unwrap_or_default();
    let password_for_hash = password.clone();
    let next_hash =
        match tokio::task::spawn_blocking(move || hash_password(&password_for_hash)).await {
            Ok(Ok(value)) => value,
            _ => {
                return error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Could not change the password. Try again.",
                )
            }
        };
    let consume = hash_recovery(&code);
    match change_password_and_revoke(pool, &id, &next_hash, Some(&consume)).await {
        Ok(_tokens) => {
            state.realtime_hub().close_user(&id, "password recovered");
            crate::bus_bridge::revoke_user_peers(&id, None);
        }
        Err(PasswordChangeError::InvalidRecovery) => {
            return error(
                StatusCode::BAD_REQUEST,
                "That username or recovery code did not work.",
            );
        }
        Err(PasswordChangeError::Db(db_error)) => {
            tracing::error!(%db_error, "recovery transaction failed");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not change the password. Try again.",
            );
        }
    }
    if let Some(email) = email.filter(|value| !value.is_empty()) {
        if verified == Some(true) {
            spawn_password_changed_notice(pool.clone(), email);
        }
    }
    (
        StatusCode::OK,
        Json(serde_json::json!({
            "ok": true,
            "message": "Your password is changed. Sign in with the new one.",
            "twoFactorRequired": two_factor.unwrap_or(false),
        })),
    )
        .into_response()
}
