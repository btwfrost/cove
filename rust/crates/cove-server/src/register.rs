//! Sign-up, email verification and code resend, ported from Node.

use crate::account::suspension_active;
use crate::auth::{
    client_ip, constant_time_equal, create_session, device_label, email_code_hash, error,
    hash_password, json_with_cookie, new_token, public_user, secure_request, session_cookie,
    string_field, suspension_message, take_rate_limit, user_by_username, utc_day, verify_turnstile,
};
use crate::mail::{debug_mail_enabled, email_signup_on, send_mail, verification_email};
use crate::names::{clean_display_name, clean_username};
use crate::util::{
    clean_verification_code, js_len, js_trim, js_whitespace, random_six_digit_code,
    valid_six_digit_code,
};
use crate::{now_ms, AppState};
use axum::extract::{ConnectInfo, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use sqlx::{PgPool, Row};
use std::net::SocketAddr;
use uuid::Uuid;

pub(crate) const AVATAR_COLORS: [&str; 17] = [
    "#5865f2", "#7c9cff", "#f7a3ff", "#ffb86b", "#ff7a8a", "#9fe870", "#8cd9ff", "#c6a4ff",
    "#8fc8ff", "#62ffd0", "#ffb27d", "#38d9ff", "#ff9a5c", "#8ee06a", "#ff77d1", "#cbd5e1",
    "#9ed8ff",
];

fn pick_color(seed: &str) -> &'static str {
    let sum: u32 = seed.encode_utf16().map(u32::from).sum();
    AVATAR_COLORS[(sum as usize) % AVATAR_COLORS.len()]
}

fn random_u32() -> u32 {
    let bytes: [u8; 4] = Uuid::new_v4().as_bytes()[..4].try_into().unwrap_or([0; 4]);
    u32::from_le_bytes(bytes)
}

fn random_tag() -> String {
    format!("{}", 1000 + random_u32() % 9000)
}

pub(crate) fn valid_email(value: &str) -> bool {
    if value.chars().any(js_whitespace) {
        return false;
    }
    let mut parts = value.split('@');
    let Some(local) = parts.next() else {
        return false;
    };
    let Some(domain) = parts.next() else {
        return false;
    };
    if parts.next().is_some() || local.is_empty() || domain.is_empty() {
        return false;
    }
    domain.char_indices().any(|(index, ch)| {
        ch == '.'
            && domain[..index].chars().count() >= 1
            && domain[index + 1..].chars().count() >= 2
    })
}

pub(crate) struct SentCode {
    pub ok: bool,
    pub code: String,
    pub error: Option<String>,
}

pub(crate) async fn send_email_code(
    pool: &PgPool,
    user_id: &str,
    email: &str,
    now: u64,
) -> Result<SentCode, sqlx::Error> {
    let code = random_six_digit_code();
    let hash = email_code_hash(user_id, email, &code);
    let now = now as i64;
    sqlx::query(
        "INSERT INTO email_codes (user_id, code_hash, expires_at, attempts, sent_at, extra_hashes)
         VALUES ($1, $2, $3, 0, $4, ARRAY[]::TEXT[])
         ON CONFLICT (user_id) DO UPDATE SET
           extra_hashes = (ARRAY[email_codes.code_hash] || email_codes.extra_hashes)[1:4],
           code_hash = EXCLUDED.code_hash,
           expires_at = EXCLUDED.expires_at,
           attempts = 0,
           sent_at = EXCLUDED.sent_at",
    )
    .bind(user_id)
    .bind(&hash)
    .bind(now + 10 * 60_000)
    .bind(now)
    .execute(pool)
    .await?;
    if debug_mail_enabled() {
        println!("[mail] debug code for {email}: {code}");
        return Ok(SentCode {
            ok: true,
            code,
            error: None,
        });
    }
    let body = verification_email(&code);
    let sent = send_mail(Some(pool), email, "Your Cove code", &body).await;
    Ok(SentCode {
        ok: sent.ok,
        code,
        error: sent.error,
    })
}

pub(crate) async fn create_guild_for(
    pool: &PgPool,
    user_id: &str,
    name: &str,
    icon_color: &str,
) -> Result<String, sqlx::Error> {
    let id = Uuid::new_v4().to_string();
    let time = now_ms() as i64;
    let mut tx = pool.begin().await?;
    sqlx::query(
        "INSERT INTO guilds (id, name, icon_color, owner_id, created_at)
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(&id)
    .bind(name)
    .bind(icon_color)
    .bind(user_id)
    .bind(time)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "INSERT INTO guild_members (guild_id, user_id, role, joined_at)
         VALUES ($1, $2, 'owner', $3)",
    )
    .bind(&id)
    .bind(user_id)
    .bind(time)
    .execute(&mut *tx)
    .await?;
    let welcome_id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO channels (id, guild_id, name, type, topic, position, created_at)
         VALUES ($1, $2, 'welcome', 'text', 'New members appear here. Say hello.', 0, $3)",
    )
    .bind(&welcome_id)
    .bind(&id)
    .bind(time)
    .execute(&mut *tx)
    .await?;
    sqlx::query("UPDATE guilds SET welcome_channel_id = $1 WHERE id = $2")
        .bind(&welcome_id)
        .bind(&id)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "INSERT INTO channels (id, guild_id, name, type, topic, position, created_at)
         VALUES ($1, $2, 'general', 'text', '', 1, $3)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&id)
    .bind(time)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "INSERT INTO channels (id, guild_id, name, type, topic, position, created_at)
         VALUES ($1, $2, 'Lounge', 'voice', '', 2, $3)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&id)
    .bind(time)
    .execute(&mut *tx)
    .await?;
    let invite_seed = Uuid::new_v4().simple().to_string();
    let invite_code = invite_seed[..16].to_string();
    sqlx::query(
        "INSERT INTO invites (code, guild_id, created_by, created_at)
         VALUES ($1, $2, $3, $4)",
    )
    .bind(invite_code)
    .bind(&id)
    .bind(user_id)
    .bind(time)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(id)
}

pub(crate) async fn register(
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
    if !take_rate_limit(&format!("reg:{ip}"), 10, 60 * 60_000, now) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many accounts from here. Try later.",
        );
    }
    if std::env::var("ALLOW_SIGNUP").as_deref() == Ok("false") {
        return error(StatusCode::FORBIDDEN, "Sign-ups are closed on this Cove.");
    }
    if !verify_turnstile(&string_field(&body, "turnstileToken"), &ip).await {
        return error(
            StatusCode::BAD_REQUEST,
            "Please finish the bot check and try again.",
        );
    }

    let operator = match std::env::var("OPERATOR_USERNAME") {
        Ok(value) if !value.is_empty() => value.to_lowercase(),
        _ => "hunter".to_string(),
    };
    let checked_username = clean_username(&string_field(&body, "username"));
    if let Ok(ref username) = checked_username {
        if username == &operator {
            return error(StatusCode::CONFLICT, "That username is taken.");
        }
    }
    let username = match checked_username {
        Ok(value) => value,
        Err(message) => return error(StatusCode::BAD_REQUEST, &message),
    };
    let raw_display = string_field(&body, "displayName");
    let wanted = js_trim(&raw_display).to_string();
    let display_name = if wanted.is_empty() {
        username.clone()
    } else {
        match clean_display_name(&wanted) {
            Ok(value) => value,
            Err(message) => return error(StatusCode::BAD_REQUEST, &message),
        }
    };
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

    let exists = sqlx::query_scalar::<_, i32>("SELECT 1 FROM users WHERE username = $1")
        .bind(&username)
        .fetch_optional(pool)
        .await;
    match exists {
        Ok(Some(_)) => return error(StatusCode::CONFLICT, "That username is taken."),
        Ok(None) => {}
        Err(db_error) => {
            tracing::error!(%db_error, "username check failed");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not create the account.",
            );
        }
    }

    let wants_email = email_signup_on();
    let raw_email = string_field(&body, "email");
    let email = js_trim(&raw_email).to_lowercase();
    if wants_email {
        if !valid_email(&email) || js_len(&email) > 254 {
            return error(StatusCode::BAD_REQUEST, "Enter a real email address.");
        }
        let taken = sqlx::query_scalar::<_, i32>(
            "SELECT 1 FROM users WHERE lower(email) = $1 AND email IS NOT NULL",
        )
        .bind(&email)
        .fetch_optional(pool)
        .await;
        match taken {
            Ok(Some(_)) => return error(StatusCode::CONFLICT, "That email is already used."),
            Ok(None) => {}
            Err(db_error) => {
                tracing::error!(%db_error, "email check failed");
                return error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Could not create the account.",
                );
            }
        }
    }

    let password_for_hash = password.clone();
    let password_hash =
        match tokio::task::spawn_blocking(move || hash_password(&password_for_hash)).await {
            Ok(Ok(value)) => value,
            _ => {
                return error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Could not create the account.",
                )
            }
        };

    let user_id = Uuid::new_v4().to_string();
    let avatar_color = pick_color(&username);
    let tag = random_tag();
    let stored_email: Option<String> = if wants_email {
        Some(email.clone())
    } else {
        None
    };
    let inserted = sqlx::query(
        "INSERT INTO users (id, username, display_name, password_hash, avatar_color, tag, status, created_at, email, email_verified)
         VALUES ($1, $2, $3, $4, $5, $6, 'online', $7, $8, FALSE)",
    )
    .bind(&user_id)
    .bind(&username)
    .bind(&display_name)
    .bind(&password_hash)
    .bind(avatar_color)
    .bind(&tag)
    .bind(now as i64)
    .bind(&stored_email)
    .execute(pool)
    .await;
    if let Err(db_error) = inserted {
        let unique = db_error
            .as_database_error()
            .and_then(|inner| inner.code())
            .as_deref()
            == Some("23505");
        if unique {
            return error(StatusCode::CONFLICT, "That username is taken.");
        }
        tracing::error!(%db_error, "user insert failed");
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not create the account.",
        );
    }

    let day = utc_day(now as i64);
    let _ = sqlx::query(
        "INSERT INTO metrics_daily (day, name, count) VALUES ($1, 'signup', 1)
         ON CONFLICT (day, name) DO UPDATE SET count = metrics_daily.count + 1",
    )
    .bind(day)
    .execute(pool)
    .await;

    let created = serde_json::json!({
        "id": user_id,
        "username": username,
        "displayName": display_name,
        "avatarColor": avatar_color,
        "tag": tag,
        "status": "online",
        "email": stored_email,
    });

    if !wants_email {
        if let Err(db_error) = create_guild_for(
            pool,
            &user_id,
            &format!("{display_name}'s Cove"),
            pick_color(&user_id),
        )
        .await
        {
            tracing::error!(%db_error, "default guild failed");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not create the account.",
            );
        }
        let token =
            match create_session(pool, &user_id, &device_label(&headers), now_ms() as i64).await {
                Ok(token) => token,
                Err(db_error) => {
                    tracing::error!(%db_error, "session insert failed");
                    return error(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "Could not create the account.",
                    );
                }
            };
        let cookie = session_cookie(&token, secure_request(&headers));
        return json_with_cookie(
            StatusCode::CREATED,
            serde_json::json!({ "user": created }),
            Some(cookie),
        );
    }

    let sent = match send_email_code(pool, &user_id, &email, now).await {
        Ok(sent) => sent,
        Err(db_error) => {
            tracing::error!(%db_error, "could not save sign-up email code");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not create the account.",
            );
        }
    };
    if !sent.ok {
        let _ = sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(&user_id)
            .execute(pool)
            .await;
        return error(
            StatusCode::BAD_GATEWAY,
            "We could not send the email. Try again in a minute.",
        );
    }
    let mut payload = serde_json::Map::new();
    payload.insert("verify".into(), serde_json::Value::Bool(true));
    payload.insert("username".into(), serde_json::Value::String(username));
    payload.insert("email".into(), serde_json::Value::String(email));
    if debug_mail_enabled() {
        payload.insert("debugCode".into(), serde_json::Value::String(sent.code));
    }
    json_with_cookie(
        StatusCode::CREATED,
        serde_json::Value::Object(payload),
        None,
    )
}

pub(crate) async fn verify_email(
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
    if !take_rate_limit(&format!("verify:{ip}"), 20, 10 * 60_000, now) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many tries. Wait a few minutes.",
        );
    }
    let raw_username = string_field(&body, "username");
    let username = js_trim(&raw_username).to_lowercase();
    let code = clean_verification_code(&string_field(&body, "code"));
    if !valid_six_digit_code(&code) {
        return error(StatusCode::BAD_REQUEST, "Type the 6-digit code.");
    }
    let row = match user_by_username(pool, &username).await {
        Ok(Some(row)) => row,
        Ok(None) => return error(StatusCode::BAD_REQUEST, "That code did not work."),
        Err(db_error) => {
            tracing::error!(%db_error, "verify user lookup failed");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not verify the code.",
            );
        }
    };
    let id: String = row.try_get("id").unwrap_or_default();
    let email: Option<String> = row.try_get("email").unwrap_or_default();
    let Some(email) = email.filter(|value| !value.is_empty()) else {
        return error(StatusCode::BAD_REQUEST, "That code did not work.");
    };
    let suspended_at: Option<i64> = row.try_get("suspended_at").unwrap_or_default();
    let suspended_until: Option<i64> = row.try_get("suspended_until").unwrap_or_default();
    let suspension_reason: Option<String> = row.try_get("suspension_reason").unwrap_or_default();
    let now_i64 = now as i64;
    if suspension_active(suspended_at, suspended_until, now_i64) {
        return error(
            StatusCode::FORBIDDEN,
            &suspension_message(suspended_until, suspension_reason.as_deref(), now_i64),
        );
    }
    let already_verified: Option<bool> = row.try_get("email_verified").unwrap_or_default();
    if already_verified.unwrap_or(false) {
        return error(
            StatusCode::BAD_REQUEST,
            "This email is already verified. Sign in.",
        );
    }
    let saved = match sqlx::query_as::<_, (String, Vec<String>, i64, i32)>(
        "SELECT code_hash, COALESCE(extra_hashes, ARRAY[]::TEXT[]), expires_at, attempts
         FROM email_codes WHERE user_id = $1",
    )
    .bind(&id)
    .fetch_optional(pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => {
            tracing::error!(%db_error, "email code lookup failed");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not verify the code.",
            );
        }
    };
    let Some((saved_hash, extra_hashes, expires_at, attempts)) = saved else {
        return error(
            StatusCode::BAD_REQUEST,
            "That code expired. Send a new one.",
        );
    };
    if expires_at < now_ms() as i64 {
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
    .bind(&id)
    .fetch_optional(pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => {
            tracing::error!(%db_error, "email code attempt update failed");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not verify the code.",
            );
        }
    };
    if reserved.is_none() {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many wrong codes. Send a new one.",
        );
    }
    let given = email_code_hash(&id, &email, &code);
    let good = std::iter::once(saved_hash)
        .chain(extra_hashes)
        .any(|want| constant_time_equal(given.as_bytes(), want.as_bytes()));
    if !good {
        return error(StatusCode::BAD_REQUEST, "That code did not work.");
    }
    if let Err(db_error) = sqlx::query("UPDATE users SET email_verified = TRUE WHERE id = $1")
        .bind(&id)
        .execute(pool)
        .await
    {
        tracing::error!(%db_error, "email verify update failed");
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not verify the code.",
        );
    }
    if let Err(db_error) = sqlx::query("DELETE FROM email_codes WHERE user_id = $1")
        .bind(&id)
        .execute(pool)
        .await
    {
        tracing::error!(%db_error, "email code delete failed");
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not verify the code.",
        );
    }

    let totp_enabled: Option<bool> = row.try_get("totp_enabled").unwrap_or_default();
    if totp_enabled.unwrap_or(false) {
        if let Err(db_error) = sqlx::query("DELETE FROM login_challenges WHERE expires_at < $1")
            .bind(now_i64)
            .execute(pool)
            .await
        {
            tracing::error!(%db_error, "expired challenge delete failed");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not verify the code.",
            );
        }
        let challenge = new_token();
        if let Err(db_error) = sqlx::query(
            "INSERT INTO login_challenges (token, user_id, expires_at) VALUES ($1, $2, $3)",
        )
        .bind(&challenge)
        .bind(&id)
        .bind(now_i64 + 5 * 60_000)
        .execute(pool)
        .await
        {
            tracing::error!(%db_error, "challenge insert failed");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not verify the code.",
            );
        }
        return (
            StatusCode::OK,
            Json(serde_json::json!({ "twoFactor": true, "challenge": challenge })),
        )
            .into_response();
    }

    let has_guild =
        sqlx::query_scalar::<_, i32>("SELECT 1 FROM guild_members WHERE user_id = $1 LIMIT 1")
            .bind(&id)
            .fetch_optional(pool)
            .await;
    let has_guild = match has_guild {
        Ok(value) => value.is_some(),
        Err(db_error) => {
            tracing::error!(%db_error, "guild lookup failed");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not verify the code.",
            );
        }
    };
    if !has_guild {
        let display_name: String = row.try_get("display_name").unwrap_or_default();
        if let Err(db_error) = create_guild_for(
            pool,
            &id,
            &format!("{display_name}'s Cove"),
            pick_color(&id),
        )
        .await
        {
            tracing::error!(%db_error, "default guild failed");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not verify the code.",
            );
        }
    }
    let token = match create_session(pool, &id, &device_label(&headers), now_ms() as i64).await {
        Ok(token) => token,
        Err(db_error) => {
            tracing::error!(%db_error, "session insert failed");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not verify the code.",
            );
        }
    };
    let cookie = session_cookie(&token, secure_request(&headers));
    let mut user = match public_user(&row) {
        Ok(user) => serde_json::to_value(user).unwrap_or_else(|_| serde_json::json!({})),
        Err(db_error) => {
            tracing::error!(%db_error, "public user build failed");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not verify the code.",
            );
        }
    };
    if let Some(object) = user.as_object_mut() {
        object.insert("email".into(), serde_json::Value::String(email));
        object.insert("emailVerified".into(), serde_json::Value::Bool(true));
    }
    json_with_cookie(
        StatusCode::OK,
        serde_json::json!({ "user": user }),
        Some(cookie),
    )
}

pub(crate) async fn resend_code(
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
    if !take_rate_limit(&format!("resend-ip:{ip}"), 15, 10 * 60_000, now) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many tries. Wait a few minutes.",
        );
    }
    let raw_username = string_field(&body, "username");
    let username = js_trim(&raw_username).to_lowercase();
    let mut debug_code: Option<String> = None;
    let row = match user_by_username(pool, &username).await {
        Ok(row) => row,
        Err(db_error) => {
            tracing::error!(%db_error, "resend account lookup failed");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not send a new code.",
            );
        }
    };
    if let Some(row) = row {
        let id: String = row.try_get("id").unwrap_or_default();
        let email: Option<String> = row.try_get("email").unwrap_or_default();
        let verified: Option<bool> = row.try_get("email_verified").unwrap_or_default();
        if let Some(email) = email.filter(|value| !value.is_empty()) {
            if !verified.unwrap_or(false)
                && take_rate_limit(&format!("resend:{id}"), 3, 10 * 60_000, now)
            {
                let sent = match send_email_code(pool, &id, &email, now).await {
                    Ok(sent) => sent,
                    Err(db_error) => {
                        tracing::error!(%db_error, "could not save resent email code");
                        return error(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            "Could not send a new code.",
                        );
                    }
                };
                if !sent.ok {
                    tracing::error!(
                        error = sent.error.as_deref().unwrap_or("unknown"),
                        "sign-up code was not resent"
                    );
                }
                if sent.ok && debug_mail_enabled() {
                    debug_code = Some(sent.code);
                }
            }
        }
    }
    let mut payload = serde_json::Map::new();
    payload.insert("ok".into(), serde_json::Value::Bool(true));
    if let Some(code) = debug_code {
        payload.insert("debugCode".into(), serde_json::Value::String(code));
    }
    (StatusCode::OK, Json(serde_json::Value::Object(payload))).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn email_and_code_shape_follow_the_node_regexes() {
        assert!(valid_email("person@example.com"));
        assert!(valid_email("a@b..cd"));
        assert!(valid_email("a@b..c"));
        assert!(!valid_email("person@example.c"));
        assert!(!valid_email("a@.bc"));
        assert!(!valid_email("person@example"));
        assert!(!valid_email("person@@example.com"));
        assert!(!valid_email("per son@example.com"));
        assert!(!valid_email("a\u{feff}@b.cd"));
        assert!(valid_six_digit_code("012345"));
        assert!(!valid_six_digit_code("12345"));
        assert!(!valid_six_digit_code("12a456"));
        assert_eq!(clean_verification_code(" 12 34\t56 "), "123456");
    }

    #[test]
    fn color_choice_matches_the_node_palette_rule() {
        assert_eq!(
            pick_color("ada"),
            AVATAR_COLORS[(b'a' as usize + b'd' as usize + b'a' as usize) % 17]
        );
        assert_eq!(AVATAR_COLORS.len(), 17);
    }
}
