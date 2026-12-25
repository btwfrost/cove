//! Account security and profile settings, ported from Node account routes.

use crate::auth::{
    auth_account, constant_time_equal, email_code_hash, error, find_account_by_id,
    hash_password_async, hash_recovery, new_recovery_codes as generate_recovery_codes, public_user,
    string_field, take_rate_limit, truncate_password, verify_password_async, verify_second_factor,
};
use crate::mail::{debug_mail_enabled, email_changed_email, send_mail};
use crate::recovery::spawn_password_changed_notice;
use crate::register::{send_email_code, valid_email};
use crate::util::{clean_verification_code, js_len, js_trim, valid_six_digit_code};
use crate::{now_ms, AppState};
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Map, Value};
use sqlx::{PgPool, Row};

pub(crate) async fn onboarding_dismiss(
    State(state): State<AppState>,
    headers: HeaderMap,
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
    if let Err(db_error) =
        sqlx::query("UPDATE users SET onboarding_dismissed_at = $1 WHERE id = $2")
            .bind(now as i64)
            .bind(&authed.user_id)
            .execute(pool)
            .await
    {
        tracing::error!(%db_error, "could not dismiss onboarding");
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not update the account.",
        );
    }
    (StatusCode::OK, Json(json!({"ok": true}))).into_response()
}

pub(crate) async fn change_email(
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
        &format!("email-change:{}", authed.user_id),
        5,
        15 * 60_000,
        now,
    ) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many email changes. Wait a few minutes.",
        );
    }
    let row = match find_account_by_id(pool, &authed.user_id).await {
        Ok(Some(row)) => row,
        Ok(None) => return error(StatusCode::UNAUTHORIZED, "You are signed out."),
        Err(db_error) => {
            tracing::error!(%db_error, "could not load account for email change");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not change the email.",
            );
        }
    };
    let hash: String = row.try_get("password_hash").unwrap_or_default();
    let password = string_field(&body, "password");
    if !verify_password_async(truncate_password(&password), hash).await {
        return error(StatusCode::UNAUTHORIZED, "Wrong password.");
    }
    let raw_email = string_field(&body, "email");
    let email = js_trim(&raw_email).to_lowercase();
    if !valid_email(&email) || js_len(&email) > 254 {
        return error(StatusCode::BAD_REQUEST, "Enter a real email address.");
    }
    let old_email: Option<String> = row.try_get("email").unwrap_or_default();
    let old_verified: Option<bool> = row.try_get("email_verified").unwrap_or_default();
    if old_verified.unwrap_or(false)
        && old_email
            .as_deref()
            .is_some_and(|value| !value.is_empty() && value.to_lowercase() == email)
    {
        return error(StatusCode::BAD_REQUEST, "That is already your email.");
    }
    let taken =
        sqlx::query_scalar::<_, i32>("SELECT 1 FROM users WHERE lower(email) = $1 AND id <> $2")
            .bind(&email)
            .bind(&authed.user_id)
            .fetch_optional(pool)
            .await;
    match taken {
        Ok(Some(_)) => return error(StatusCode::CONFLICT, "That email is already used."),
        Ok(None) => {}
        Err(db_error) => {
            tracing::error!(%db_error, "email uniqueness check failed");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not change the email.",
            );
        }
    }
    if row
        .try_get::<Option<bool>, _>("totp_enabled")
        .unwrap_or_default()
        .unwrap_or(false)
    {
        let code = string_field(&body, "code");
        if code.is_empty() {
            return error(StatusCode::BAD_REQUEST, "Type your authenticator code.");
        }
        match verify_second_factor(pool, &row, &code, now as i64).await {
            Ok(true) => {}
            Ok(false) => {
                return error(
                    StatusCode::UNAUTHORIZED,
                    "That authenticator code is wrong.",
                )
            }
            Err(db_error) => {
                tracing::error!(%db_error, "second factor check failed");
                return error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Could not change the email.",
                );
            }
        }
    }
    if let Err(db_error) = sqlx::query("UPDATE users SET pending_email = $1 WHERE id = $2")
        .bind(&email)
        .bind(&authed.user_id)
        .execute(pool)
        .await
    {
        tracing::error!(%db_error, "could not store pending email");
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not change the email.",
        );
    }
    let sent = match send_email_code(pool, &authed.user_id, &email, now).await {
        Ok(sent) => sent,
        Err(db_error) => {
            tracing::error!(%db_error, "could not store email change code");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not change the email.",
            );
        }
    };
    if !sent.ok {
        let _ = sqlx::query("UPDATE users SET pending_email = NULL WHERE id = $1")
            .bind(&authed.user_id)
            .execute(pool)
            .await;
        return error(
            StatusCode::BAD_GATEWAY,
            "We could not send the email. Try again in a minute.",
        );
    }
    let mut payload = json!({"ok": true, "pendingEmail": email});
    if debug_mail_enabled() {
        payload["debugCode"] = json!(sent.code);
    }
    (StatusCode::OK, Json(payload)).into_response()
}

pub(crate) async fn resend_email(State(state): State<AppState>, headers: HeaderMap) -> Response {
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
    let row = match find_account_by_id(pool, &authed.user_id).await {
        Ok(Some(row)) => row,
        Ok(None) => return error(StatusCode::UNAUTHORIZED, "You are signed out."),
        Err(db_error) => {
            tracing::error!(%db_error, "could not load account for email resend");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not send the email.",
            );
        }
    };
    let Some(pending_email) = row
        .try_get::<Option<String>, _>("pending_email")
        .unwrap_or_default()
        .filter(|value| !value.is_empty())
    else {
        return error(StatusCode::BAD_REQUEST, "Start with a new address first.");
    };
    if !take_rate_limit(
        &format!("email-resend:{}", authed.user_id),
        3,
        10 * 60_000,
        now,
    ) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Wait a few minutes before asking for another code.",
        );
    }
    let sent = match send_email_code(pool, &authed.user_id, &pending_email, now).await {
        Ok(sent) => sent,
        Err(db_error) => {
            tracing::error!(%db_error, "could not store email resend code");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not send the email.",
            );
        }
    };
    if !sent.ok {
        return error(
            StatusCode::BAD_GATEWAY,
            "We could not send the email. Try again in a minute.",
        );
    }
    let mut payload = json!({"ok": true, "pendingEmail": pending_email});
    if debug_mail_enabled() {
        payload["debugCode"] = json!(sent.code);
    }
    (StatusCode::OK, Json(payload)).into_response()
}

pub(crate) async fn delete_email(State(state): State<AppState>, headers: HeaderMap) -> Response {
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
    if let Err(db_error) = sqlx::query("UPDATE users SET pending_email = NULL WHERE id = $1")
        .bind(&authed.user_id)
        .execute(pool)
        .await
    {
        tracing::error!(%db_error, "could not clear pending email");
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not remove the pending email.",
        );
    }
    if let Err(db_error) = sqlx::query("DELETE FROM email_codes WHERE user_id = $1")
        .bind(&authed.user_id)
        .execute(pool)
        .await
    {
        tracing::error!(%db_error, "could not clear email codes");
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not remove the pending email.",
        );
    }
    (StatusCode::OK, Json(json!({"ok": true}))).into_response()
}

fn spawn_email_changed_notice(pool: PgPool, old_email: String, new_email: String) {
    tokio::spawn(async move {
        let notice = email_changed_email(&old_email, &new_email);
        let sent = send_mail(Some(&pool), &old_email, "Your Cove email changed", &notice).await;
        if !sent.ok {
            tracing::error!(
                error = sent.error.as_deref().unwrap_or("unknown"),
                "email change notice was not sent"
            );
        }
    });
}

pub(crate) async fn verify_email_change(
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
        &format!("email-verify:{}", authed.user_id),
        20,
        10 * 60_000,
        now,
    ) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many tries. Wait a few minutes.",
        );
    }
    let raw_code = string_field(&body, "code");
    let code = clean_verification_code(&raw_code);
    if !valid_six_digit_code(&code) {
        return error(StatusCode::BAD_REQUEST, "Type the 6-digit code.");
    }
    let row = match find_account_by_id(pool, &authed.user_id).await {
        Ok(Some(row)) => row,
        Ok(None) => return error(StatusCode::UNAUTHORIZED, "You are signed out."),
        Err(db_error) => {
            tracing::error!(%db_error, "could not load account for email verify");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not verify the email.",
            );
        }
    };
    let Some(pending_email) = row
        .try_get::<Option<String>, _>("pending_email")
        .unwrap_or_default()
        .filter(|value| !value.is_empty())
    else {
        return error(StatusCode::BAD_REQUEST, "Start with a new address first.");
    };
    let saved = match sqlx::query_as::<_, (String, Vec<String>, i64, i32)>(
        "SELECT code_hash, COALESCE(extra_hashes, ARRAY[]::TEXT[]), expires_at, attempts
         FROM email_codes WHERE user_id = $1",
    )
    .bind(&authed.user_id)
    .fetch_optional(pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => {
            tracing::error!(%db_error, "email change code lookup failed");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not verify the email.",
            );
        }
    };
    let Some((saved_hash, extra_hashes, expires_at, attempts)) = saved else {
        return error(
            StatusCode::BAD_REQUEST,
            "That code expired. Send a new one.",
        );
    };
    let now_fresh = now_ms() as i64;
    if expires_at < now_fresh {
        return error(
            StatusCode::BAD_REQUEST,
            "That code expired. Send a new one.",
        );
    }
    if attempts >= 6 {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many wrong codes. Send a new one.",
        );
    }
    let reserved = match sqlx::query_scalar::<_, i32>(
        "UPDATE email_codes SET attempts = attempts + 1
          WHERE user_id = $1 AND attempts < 6 RETURNING attempts",
    )
    .bind(&authed.user_id)
    .fetch_optional(pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => {
            tracing::error!(%db_error, "email change attempt update failed");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not verify the email.",
            );
        }
    };
    if reserved.is_none() {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many wrong codes. Send a new one.",
        );
    }
    let given = email_code_hash(&authed.user_id, &pending_email, &code);
    let good = std::iter::once(saved_hash)
        .chain(extra_hashes)
        .any(|want| constant_time_equal(given.as_bytes(), want.as_bytes()));
    if !good {
        return error(StatusCode::BAD_REQUEST, "That code did not work.");
    }
    let email = pending_email.to_lowercase();
    let taken =
        sqlx::query_scalar::<_, i32>("SELECT 1 FROM users WHERE lower(email) = $1 AND id <> $2")
            .bind(&email)
            .bind(&authed.user_id)
            .fetch_optional(pool)
            .await;
    match taken {
        Ok(Some(_)) => {
            if let Err(db_error) =
                sqlx::query("UPDATE users SET pending_email = NULL WHERE id = $1")
                    .bind(&authed.user_id)
                    .execute(pool)
                    .await
            {
                tracing::error!(%db_error, "could not clear taken pending email");
            }
            return error(
                StatusCode::CONFLICT,
                "That email was just used by another account.",
            );
        }
        Ok(None) => {}
        Err(db_error) => {
            tracing::error!(%db_error, "email change uniqueness check failed");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not verify the email.",
            );
        }
    }
    let mut tx = match pool.begin().await {
        Ok(tx) => tx,
        Err(db_error) => {
            tracing::error!(%db_error, "could not start email change transaction");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not verify the email.",
            );
        }
    };
    let updated = async {
        sqlx::query(
            "UPDATE users SET email = $1, email_verified = TRUE, pending_email = NULL WHERE id = $2",
        )
        .bind(&email)
        .bind(&authed.user_id)
        .execute(&mut *tx)
        .await?;
        sqlx::query("DELETE FROM email_codes WHERE user_id = $1")
            .bind(&authed.user_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM password_resets WHERE user_id = $1")
            .bind(&authed.user_id)
            .execute(&mut *tx)
            .await?;
        Ok::<(), sqlx::Error>(())
    }
    .await;
    if let Err(db_error) = updated {
        tracing::error!(%db_error, "email change transaction failed");
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not verify the email.",
        );
    }
    if let Err(db_error) = tx.commit().await {
        tracing::error!(%db_error, "email change commit failed");
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not verify the email.",
        );
    }
    let old_email: Option<String> = row.try_get("email").unwrap_or_default();
    let old_verified: Option<bool> = row.try_get("email_verified").unwrap_or_default();
    if old_verified.unwrap_or(false) {
        if let Some(old_email) = old_email.filter(|value| !value.is_empty()) {
            spawn_email_changed_notice(pool.clone(), old_email, email.clone());
        }
    }
    let mut user = match public_user(&row) {
        Ok(public) => match serde_json::to_value(public) {
            Ok(Value::Object(map)) => map,
            _ => Map::new(),
        },
        Err(db_error) => {
            tracing::error!(%db_error, "could not build public user for email change");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not verify the email.",
            );
        }
    };
    user.insert("email".to_string(), json!(email));
    user.insert("emailVerified".to_string(), json!(true));
    user.insert("pendingEmail".to_string(), Value::Null);
    (StatusCode::OK, Json(json!({ "user": Value::Object(user) }))).into_response()
}

pub(crate) async fn change_password(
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
        &format!("password-change:{}", authed.user_id),
        8,
        15 * 60_000,
        now,
    ) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many tries. Wait a few minutes.",
        );
    }
    let row = match find_account_by_id(pool, &authed.user_id).await {
        Ok(Some(row)) => row,
        Ok(None) => return error(StatusCode::UNAUTHORIZED, "You are signed out."),
        Err(db_error) => {
            tracing::error!(%db_error, "could not load account for password change");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not change the password. Try again.",
            );
        }
    };
    let hash: String = row.try_get("password_hash").unwrap_or_default();
    let current = string_field(&body, "currentPassword");
    let next = string_field(&body, "newPassword");
    if !verify_password_async(truncate_password(&current), hash.clone()).await {
        return error(StatusCode::UNAUTHORIZED, "Wrong current password.");
    }
    if js_len(&next) < 8 {
        return error(
            StatusCode::BAD_REQUEST,
            "The new password must be at least 8 characters.",
        );
    }
    if js_len(&next) > 200 {
        return error(StatusCode::BAD_REQUEST, "The new password is too long.");
    }
    if verify_password_async(next.clone(), hash).await {
        return error(
            StatusCode::BAD_REQUEST,
            "Pick a password you have not used here.",
        );
    }
    if row
        .try_get::<Option<bool>, _>("totp_enabled")
        .unwrap_or_default()
        .unwrap_or(false)
    {
        let code = string_field(&body, "code");
        if code.is_empty() {
            return error(StatusCode::BAD_REQUEST, "Type your authenticator code.");
        }
        match verify_second_factor(pool, &row, &code, now as i64).await {
            Ok(true) => {}
            Ok(false) => {
                return error(
                    StatusCode::UNAUTHORIZED,
                    "That authenticator code is wrong.",
                )
            }
            Err(db_error) => {
                tracing::error!(%db_error, "second factor check failed");
                return error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Could not change the password. Try again.",
                );
            }
        }
    }
    let Some(new_hash) = hash_password_async(next).await else {
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not change the password. Try again.",
        );
    };
    let other_tokens: Vec<String> =
        match sqlx::query_scalar("SELECT token FROM sessions WHERE user_id = $1 AND token <> $2")
            .bind(&authed.user_id)
            .bind(&authed.token)
            .fetch_all(pool)
            .await
        {
            Ok(tokens) => tokens,
            Err(db_error) => {
                tracing::error!(%db_error, "could not list sessions for password change");
                return error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Could not change the password. Try again.",
                );
            }
        };
    let mut tx = match pool.begin().await {
        Ok(tx) => tx,
        Err(db_error) => {
            tracing::error!(%db_error, "could not start password change transaction");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not change the password. Try again.",
            );
        }
    };
    let updated = async {
        sqlx::query("UPDATE users SET password_hash = $1 WHERE id = $2")
            .bind(&new_hash)
            .bind(&authed.user_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM sessions WHERE user_id = $1 AND token <> $2")
            .bind(&authed.user_id)
            .bind(&authed.token)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM login_challenges WHERE user_id = $1")
            .bind(&authed.user_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM password_resets WHERE user_id = $1")
            .bind(&authed.user_id)
            .execute(&mut *tx)
            .await?;
        Ok::<(), sqlx::Error>(())
    }
    .await;
    if let Err(db_error) = updated {
        tracing::error!(%db_error, "password change transaction failed");
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not change the password. Try again.",
        );
    }
    if let Err(db_error) = tx.commit().await {
        tracing::error!(%db_error, "password change commit failed");
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not change the password. Try again.",
        );
    }
    for token in &other_tokens {
        state
            .realtime_hub()
            .close_session(token, "password changed");
    }
    // Also close any socket of this account that does not carry a session
    // token, while keeping the device that made the change signed in.
    crate::bus_bridge::close_user_keep_token(
        &state,
        &authed.user_id,
        "password changed",
        &authed.token,
    );
    crate::bus_bridge::revoke_user_peers(&authed.user_id, Some(&authed.token));
    let email: Option<String> = row.try_get("email").unwrap_or_default();
    let verified: Option<bool> = row.try_get("email_verified").unwrap_or_default();
    if verified.unwrap_or(false) {
        if let Some(email) = email.filter(|value| !value.is_empty()) {
            spawn_password_changed_notice(pool.clone(), email);
        }
    }
    (StatusCode::OK, Json(json!({"ok": true}))).into_response()
}

pub(crate) async fn recovery_codes_status(
    State(state): State<AppState>,
    headers: HeaderMap,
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
    let status = match sqlx::query_as::<_, (i64, Option<i64>)>(
        "SELECT COUNT(*), MAX(created_at) FROM account_recovery_codes WHERE user_id = $1",
    )
    .bind(&authed.user_id)
    .fetch_one(pool)
    .await
    {
        Ok(status) => status,
        Err(db_error) => {
            tracing::error!(%db_error, "could not read account recovery code status");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not read the recovery codes.",
            );
        }
    };
    (
        StatusCode::OK,
        Json(json!({"count": status.0, "createdAt": status.1})),
    )
        .into_response()
}

pub(crate) async fn new_recovery_codes(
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
        &format!("recovery-codes:{}", authed.user_id),
        5,
        15 * 60_000,
        now,
    ) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many tries. Wait a few minutes.",
        );
    }
    let row = match find_account_by_id(pool, &authed.user_id).await {
        Ok(Some(row)) => row,
        Ok(None) => return error(StatusCode::UNAUTHORIZED, "You are signed out."),
        Err(db_error) => {
            tracing::error!(%db_error, "could not load account for recovery codes");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not make recovery codes.",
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
        let code = string_field(&body, "code");
        if code.is_empty() {
            return error(StatusCode::BAD_REQUEST, "Type your authenticator code.");
        }
        match verify_second_factor(pool, &row, &code, now as i64).await {
            Ok(true) => {}
            Ok(false) => {
                return error(
                    StatusCode::UNAUTHORIZED,
                    "That authenticator code is wrong.",
                )
            }
            Err(db_error) => {
                tracing::error!(%db_error, "second factor check failed");
                return error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Could not make recovery codes.",
                );
            }
        }
    }
    let codes = generate_recovery_codes();
    let created_at = now as i64;
    let mut tx = match pool.begin().await {
        Ok(tx) => tx,
        Err(db_error) => {
            tracing::error!(%db_error, "could not start recovery codes transaction");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not make recovery codes.",
            );
        }
    };
    let saved = async {
        sqlx::query("DELETE FROM account_recovery_codes WHERE user_id = $1")
            .bind(&authed.user_id)
            .execute(&mut *tx)
            .await?;
        for code in &codes {
            sqlx::query(
                "INSERT INTO account_recovery_codes (user_id, code_hash, created_at) VALUES ($1, $2, $3)",
            )
            .bind(&authed.user_id)
            .bind(hash_recovery(code))
            .bind(created_at)
            .execute(&mut *tx)
            .await?;
        }
        Ok::<(), sqlx::Error>(())
    }
    .await;
    if let Err(db_error) = saved {
        tracing::error!(%db_error, "could not store recovery codes");
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not make recovery codes.",
        );
    }
    if let Err(db_error) = tx.commit().await {
        tracing::error!(%db_error, "could not commit recovery codes");
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not make recovery codes.",
        );
    }
    (
        StatusCode::OK,
        Json(json!({"codes": codes, "createdAt": created_at})),
    )
        .into_response()
}

pub(crate) async fn mark_invite_shared(
    State(state): State<AppState>,
    headers: HeaderMap,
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
    let at = now as i64;
    if let Err(db_error) = sqlx::query(
        "UPDATE users SET invite_shared_at = COALESCE(invite_shared_at, $1) WHERE id = $2",
    )
    .bind(at)
    .bind(&authed.user_id)
    .execute(pool)
    .await
    {
        tracing::error!(%db_error, "could not record invite share");
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not update the account.",
        );
    }
    (StatusCode::OK, Json(json!({"ok": true, "at": at}))).into_response()
}

fn limit_window(id: &str, label: &str, used: i64, limit: i64, period: &str) -> Value {
    json!({
        "id": id,
        "label": label,
        "used": used.clamp(0, limit),
        "limit": limit,
        "period": period,
    })
}

pub(crate) async fn limits(State(state): State<AppState>, headers: HeaderMap) -> Response {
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
    let at = now as i64;
    let reports = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM reports WHERE reporter_id = $1 AND created_at > $2",
    )
    .bind(&authed.user_id)
    .bind(at - 60 * 60_000)
    .fetch_one(pool)
    .await;
    let contact = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM contact_messages WHERE user_id = $1 AND created_at > $2",
    )
    .bind(&authed.user_id)
    .bind(at - 24 * 60 * 60_000)
    .fetch_one(pool)
    .await;
    let media = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM media WHERE owner_id = $1 AND created_at > $2",
    )
    .bind(&authed.user_id)
    .bind(at - 60 * 60_000)
    .fetch_one(pool)
    .await;
    let messages = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM messages WHERE author_id = $1 AND created_at > $2",
    )
    .bind(&authed.user_id)
    .bind(at - 60_000)
    .fetch_one(pool)
    .await;
    let (reports, contact, media, messages) = match (reports, contact, media, messages) {
        (Ok(r), Ok(c), Ok(m), Ok(msg)) => (r, c, m, msg),
        _ => {
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not read the limits.",
            );
        }
    };
    (
        StatusCode::OK,
        Json(json!({
            "windows": [
                limit_window("messages", "Messages sent", messages, 72, "minute"),
                limit_window("reports", "Reports sent", reports, 5, "hour"),
                limit_window("media", "Pictures and files uploaded", media, 20, "hour"),
                limit_window("contact", "Messages to the operator", contact, 3, "day"),
            ]
        })),
    )
        .into_response()
}
