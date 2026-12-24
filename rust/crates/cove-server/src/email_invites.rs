//! Email invitations, ported from Node `server/routes/emailInvites.mjs`.
//!
//! Metrics counters, realtime broadcasts, presence and permission-cache clears
//! stay in Node.

use crate::access::signed_user;
use crate::auth::{auth_account, error, take_rate_limit, truncate_utf16};
use crate::guild::{audit_log, db_fail, guild_payload, require_admin_2fa, require_guild};
use crate::mail::{mail_configured, send_mail, MailBody};
use crate::register::valid_email;
use crate::util::{js_len, js_string_value, js_trim};
use crate::{now_ms, AppState};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use sqlx::{PgPool, Row};
use uuid::Uuid;

const MAX_PENDING: i64 = 20;
const HOUR_MS: u64 = 60 * 60_000;

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/guilds/{guild_id}/email-invites",
            get(list_invites).post(create_invite),
        )
        .route(
            "/api/guilds/{guild_id}/email-invites/{id}",
            delete(delete_invite),
        )
        .route("/api/invite-email/{code}", get(preview_invite))
        .route("/api/invite-email/{code}/accept", post(accept_invite))
}

fn invite_code_valid(code: &str) -> bool {
    (16..=64).contains(&code.len()) && code.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// Node `crypto.randomBytes(12).toString('hex')`.
fn new_invite_code() -> String {
    let first = Uuid::new_v4();
    let second = Uuid::new_v4();
    let mut code = String::with_capacity(24);
    for byte in first
        .as_bytes()
        .iter()
        .chain(second.as_bytes().iter())
        .take(12)
    {
        code.push_str(&format!("{byte:02x}"));
    }
    code
}

fn shape_invite(id: &str, email: &str, created_at: i64, accepted_at: Option<i64>) -> Value {
    json!({
        "id": id,
        "email": email,
        "createdAt": created_at,
        "acceptedAt": accepted_at.filter(|value| *value != 0),
    })
}

async fn membership(pool: &PgPool, guild_id: &str, user_id: &str) -> Result<bool, sqlx::Error> {
    let found: Option<i32> =
        sqlx::query_scalar("SELECT 1 FROM guild_members WHERE guild_id = $1 AND user_id = $2")
            .bind(guild_id)
            .bind(user_id)
            .fetch_optional(pool)
            .await?;
    Ok(found.is_some())
}

/* ---------- invitation email (Node server/mailInvite.mjs) ---------- */

fn public_origin() -> String {
    let configured = match std::env::var("SITE_ORIGIN") {
        Ok(value) => js_trim(&value).to_string(),
        Err(_) => String::new(),
    };
    let trimmed = configured.trim_end_matches('/');
    if trimmed.is_empty() {
        "https://covevoice.com".to_string()
    } else {
        trimmed.to_string()
    }
}

fn escape_html(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

fn invite_email(guild_name: &str, inviter: &str, code: &str) -> MailBody {
    let origin = public_origin();
    let link = format!("{origin}/invite/{code}");
    let safe_name = escape_html(guild_name);
    let safe_from = escape_html(inviter);
    let safe_link = escape_html(&link);
    let text = [
        format!("{inviter} invited you to {guild_name} on Cove."),
        String::new(),
        format!("Join here: {link}"),
        String::new(),
        "The link works once. A free account is needed; the same account works in the browser and the Windows app."
            .to_string(),
        String::new(),
        "If you were not expecting this, ignore the email.".to_string(),
        format!("Privacy: {origin}/privacy"),
    ]
    .join("\n");
    let html = format!(
        r#"<!doctype html><html><body style="margin:0;background:#080b11;color:#e8eef7;font-family:system-ui,-apple-system,Segoe UI,sans-serif;padding:32px">
    <div style="max-width:460px;margin:0 auto;background:#0b0f16;border:1px solid #1a2230;border-radius:16px;padding:28px">
      <p style="margin:0 0 18px;font-size:13px;letter-spacing:.18em;color:#5865f2">COVE</p>
      <h1 style="margin:0 0 10px;font-size:22px">You are invited to {safe_name}</h1>
      <p style="margin:0 0 20px;color:#a3b2c7;font-size:14px">{safe_from} invited you to a server on Cove.<br />Text channels, direct messages and voice rooms in one small app.</p>
      <p style="margin:0 0 22px">
        <a href="{safe_link}" style="display:inline-block;background:#5865f2;color:#ffffff;font-weight:600;font-size:14px;text-decoration:none;border-radius:999px;padding:11px 20px">Join {safe_name}</a>
      </p>
      <p style="margin:0 0 14px;color:#80848e;font-size:12px">The link works once. A free account is needed; the same account works in the browser and the Windows app.</p>
      <p style="margin:0;color:#80848e;font-size:12px">If you were not expecting this, ignore the email. <a href="{origin}/privacy" style="color:#5865f2">Privacy</a></p>
    </div>
  </body></html>"#
    );
    MailBody { text, html }
}

/// Node `announceJoin`: the welcome message written when someone joins.
async fn announce_join(pool: &PgPool, guild_id: &str, user_id: &str) -> Result<(), sqlx::Error> {
    let guild = sqlx::query("SELECT welcome_channel_id, welcome_message FROM guilds WHERE id = $1")
        .bind(guild_id)
        .fetch_optional(pool)
        .await?;
    let Some(guild) = guild else {
        return Ok(());
    };
    let welcome_channel_id: Option<String> = guild.try_get("welcome_channel_id")?;
    let welcome_message: Option<String> = guild.try_get("welcome_message")?;
    let mut channel_id: Option<String> = None;
    if let Some(wanted) = welcome_channel_id.filter(|value| !value.is_empty()) {
        channel_id = sqlx::query_scalar(
            "SELECT id FROM channels WHERE id = $1 AND guild_id = $2 AND type = 'text'",
        )
        .bind(&wanted)
        .bind(guild_id)
        .fetch_optional(pool)
        .await?;
    }
    if channel_id.is_none() {
        channel_id = sqlx::query_scalar(
            "SELECT id FROM channels
              WHERE guild_id = $1 AND type = 'text'
              ORDER BY (lower(name) = 'welcome') DESC, (lower(name) = 'general') DESC, position ASC
              LIMIT 1",
        )
        .bind(guild_id)
        .fetch_optional(pool)
        .await?;
    }
    let Some(channel_id) = channel_id else {
        return Ok(());
    };
    let exists: Option<String> = sqlx::query_scalar("SELECT id FROM users WHERE id = $1")
        .bind(user_id)
        .fetch_optional(pool)
        .await?;
    if exists.is_none() {
        return Ok(());
    }
    let raw = welcome_message.unwrap_or_default();
    let sliced = truncate_utf16(js_trim(&raw), 200);
    let content = if sliced.is_empty() {
        "joined the server. Say hello!".to_string()
    } else {
        sliced
    };
    let id = Uuid::new_v4().to_string();
    let time = now_ms() as i64;
    sqlx::query(
        "INSERT INTO messages (id, channel_id, author_id, content, created_at)
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(&id)
    .bind(&channel_id)
    .bind(user_id)
    .bind(&content)
    .bind(time)
    .execute(pool)
    .await?;
    Ok(())
}

/* ---------- authenticated management routes ---------- */

/// POST `/api/guilds/:guildId/email-invites`.
async fn create_invite(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let access = match require_guild(&pool, &guild_id, &user_id, "manageGuild").await {
        Ok(access) => access,
        Err(response) => return response,
    };
    if let Err(response) = require_admin_2fa(&pool, &guild_id, &user_id, &access).await {
        return response;
    }
    if !mail_configured() {
        return error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Email is not set up on this server.",
        );
    }
    let at = now_ms();
    if !take_rate_limit(&format!("email-invite:{guild_id}"), 10, HOUR_MS, at) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many invitations. Try again in a while.",
        );
    }
    let email = js_trim(&js_string_value(body.get("email"))).to_lowercase();
    if !valid_email(&email) || js_len(&email) > 254 {
        return error(StatusCode::BAD_REQUEST, "Enter a real email address.");
    }
    let guild_name: Option<String> =
        match sqlx::query_scalar("SELECT name FROM guilds WHERE id = $1")
            .bind(&guild_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "email invite guild lookup"),
        };
    let Some(guild_name) = guild_name else {
        return error(StatusCode::NOT_FOUND, "That server is gone.");
    };
    let pending: i32 = match sqlx::query_scalar(
        "SELECT count(*)::int FROM email_invites WHERE guild_id = $1 AND accepted_at IS NULL",
    )
    .bind(&guild_id)
    .fetch_one(&pool)
    .await
    {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "email invite count"),
    };
    if i64::from(pending) >= MAX_PENDING {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "This server has 20 pending invitations. Cancel one first.",
        );
    }
    let already: Result<Option<i32>, sqlx::Error> = sqlx::query_scalar(
        "SELECT 1 FROM email_invites
          WHERE guild_id = $1 AND lower(email) = $2 AND accepted_at IS NULL",
    )
    .bind(&guild_id)
    .bind(&email)
    .fetch_optional(&pool)
    .await;
    match already {
        Ok(Some(_)) => {
            return error(
                StatusCode::CONFLICT,
                "That address already has an invitation.",
            )
        }
        Ok(None) => {}
        Err(db_error) => return db_fail(db_error, "email invite duplicate check"),
    }
    let inviter: (Option<String>, Option<String>) =
        match sqlx::query_as("SELECT display_name, username FROM users WHERE id = $1")
            .bind(&user_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(Some((display_name, username))) => (display_name, username),
            Ok(None) => (None, None),
            Err(db_error) => return db_fail(db_error, "email invite inviter lookup"),
        };
    let inviter_name = inviter
        .0
        .or(inviter.1)
        .unwrap_or_else(|| "A member".to_string());
    let code = new_invite_code();
    let id = Uuid::new_v4().to_string();
    let time = at as i64;
    let inserted = sqlx::query(
        "INSERT INTO email_invites (id, guild_id, email, code, invited_by, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)",
    )
    .bind(&id)
    .bind(&guild_id)
    .bind(&email)
    .bind(&code)
    .bind(&user_id)
    .bind(time)
    .execute(&pool)
    .await;
    if let Err(db_error) = inserted {
        return db_fail(db_error, "email invite create");
    }
    let mail = invite_email(&guild_name, &inviter_name, &code);
    let sent = send_mail(
        Some(&pool),
        &email,
        &format!("You are invited to {guild_name} on Cove"),
        &mail,
    )
    .await;
    if !sent.ok {
        let removed = sqlx::query("DELETE FROM email_invites WHERE id = $1")
            .bind(&id)
            .execute(&pool)
            .await;
        if let Err(db_error) = removed {
            tracing::warn!(%db_error, "could not remove failed email invite");
        }
        return error(
            StatusCode::BAD_GATEWAY,
            sent.error
                .as_deref()
                .unwrap_or("The invitation email could not be sent."),
        );
    }
    audit_log(
        &pool,
        &guild_id,
        &user_id,
        "email_invite_create",
        Some(&id),
        Some(&email),
        Some(&format!("Invited {email}")),
    )
    .await;
    (
        StatusCode::CREATED,
        Json(json!({ "invite": shape_invite(&id, &email, time, None) })),
    )
        .into_response()
}

/// GET `/api/guilds/:guildId/email-invites`.
async fn list_invites(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Err(response) = require_guild(&pool, &guild_id, &user_id, "manageGuild").await {
        return response;
    }
    type InviteListRow = (String, String, i64, Option<i64>);
    let rows: Result<Vec<InviteListRow>, sqlx::Error> = sqlx::query_as(
        "SELECT id, email, created_at, accepted_at FROM email_invites
          WHERE guild_id = $1 ORDER BY created_at DESC LIMIT 50",
    )
    .bind(&guild_id)
    .fetch_all(&pool)
    .await;
    let rows = match rows {
        Ok(rows) => rows,
        Err(db_error) => return db_fail(db_error, "email invite list"),
    };
    let invites: Vec<Value> = rows
        .iter()
        .map(|(id, email, created_at, accepted_at)| {
            shape_invite(id, email, *created_at, *accepted_at)
        })
        .collect();
    Json(json!({ "invites": invites })).into_response()
}

/// DELETE `/api/guilds/:guildId/email-invites/:id`.
async fn delete_invite(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((guild_id, id)): Path<(String, String)>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let access = match require_guild(&pool, &guild_id, &user_id, "manageGuild").await {
        Ok(access) => access,
        Err(response) => return response,
    };
    if let Err(response) = require_admin_2fa(&pool, &guild_id, &user_id, &access).await {
        return response;
    }
    let removed = sqlx::query(
        "DELETE FROM email_invites WHERE id = $1 AND guild_id = $2 AND accepted_at IS NULL",
    )
    .bind(&id)
    .bind(&guild_id)
    .execute(&pool)
    .await;
    match removed {
        Ok(result) if result.rows_affected() > 0 => Json(json!({ "ok": true })).into_response(),
        Ok(_) => error(StatusCode::NOT_FOUND, "That invitation is gone."),
        Err(db_error) => db_fail(db_error, "email invite delete"),
    }
}

/* ---------- public link routes ---------- */

/// GET `/api/invite-email/:code`.
async fn preview_invite(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(code): Path<String>,
) -> Response {
    if !invite_code_valid(&code) {
        return error(StatusCode::NOT_FOUND, "That invitation is gone.");
    }
    let Some(pool) = state.db.clone() else {
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Something went wrong on the server.",
        );
    };
    type PreviewRow = (
        String,
        Option<i64>,
        Option<String>,
        String,
        String,
        Option<String>,
    );
    let row: Result<Option<PreviewRow>, sqlx::Error> = sqlx::query_as(
        "SELECT e.id, e.accepted_at, e.invited_by, g.id AS guild_id, g.name,
                u.display_name AS inviter
           FROM email_invites e
           JOIN guilds g ON g.id = e.guild_id
           LEFT JOIN users u ON u.id = e.invited_by
          WHERE e.code = $1",
    )
    .bind(&code)
    .fetch_optional(&pool)
    .await;
    let row = match row {
        Ok(Some(row)) => row,
        Ok(None) => return error(StatusCode::NOT_FOUND, "That invitation is gone."),
        Err(db_error) => return db_fail(db_error, "email invite preview"),
    };
    let (_id, accepted_at, _invited_by, guild_id, guild_name, inviter) = row;
    if accepted_at.is_some_and(|value| value != 0) {
        return error(StatusCode::NOT_FOUND, "That invitation is gone.");
    }
    let user_id = auth_account(&pool, &headers, now_ms())
        .await
        .ok()
        .map(|account| account.user_id);
    let joined = match user_id {
        Some(user_id) => match membership(&pool, &guild_id, &user_id).await {
            Ok(joined) => joined,
            Err(db_error) => return db_fail(db_error, "email invite membership"),
        },
        None => false,
    };
    Json(json!({
        "guildName": guild_name,
        "inviter": inviter.unwrap_or_else(|| "A member".to_string()),
        "joined": joined,
    }))
    .into_response()
}

/// POST `/api/invite-email/:code/accept`.
async fn accept_invite(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(code): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("email-invite-accept:{user_id}"), 20, HOUR_MS, at) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    if !invite_code_valid(&code) {
        return error(StatusCode::NOT_FOUND, "That invitation is gone.");
    }
    type AcceptRow = (String, String, Option<i64>, Option<String>, String);
    let row: Result<Option<AcceptRow>, sqlx::Error> = sqlx::query_as(
        "SELECT e.id, e.email, e.accepted_at, e.accepted_by, g.id AS guild_id
           FROM email_invites e
           JOIN guilds g ON g.id = e.guild_id
          WHERE e.code = $1",
    )
    .bind(&code)
    .fetch_optional(&pool)
    .await;
    let (invite_id, email, accepted_at, accepted_by, guild_id) = match row {
        Ok(Some(row)) => row,
        Ok(None) => return error(StatusCode::NOT_FOUND, "That invitation is gone."),
        Err(db_error) => return db_fail(db_error, "email invite lookup"),
    };
    if accepted_at.is_some_and(|value| value != 0)
        && accepted_by.as_deref() != Some(user_id.as_str())
    {
        return error(StatusCode::CONFLICT, "That invitation was used.");
    }
    let banned: Result<Option<i32>, sqlx::Error> =
        sqlx::query_scalar("SELECT 1 FROM guild_bans WHERE guild_id = $1 AND user_id = $2")
            .bind(&guild_id)
            .bind(&user_id)
            .fetch_optional(&pool)
            .await;
    match banned {
        Ok(Some(_)) => return error(StatusCode::FORBIDDEN, "You are banned from this server."),
        Ok(None) => {}
        Err(db_error) => return db_fail(db_error, "email invite ban lookup"),
    }
    let account_email: Option<String> =
        match sqlx::query_scalar("SELECT COALESCE(email, '') FROM users WHERE id = $1")
            .bind(&user_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(value) => value,
            Err(db_error) => return db_fail(db_error, "email invite account lookup"),
        };
    let invited = js_trim(&email).to_lowercase();
    let mine = js_trim(&account_email.unwrap_or_default()).to_lowercase();
    if !invited.is_empty() && !mine.is_empty() && invited != mine {
        return error(
            StatusCode::FORBIDDEN,
            "This invitation was sent to a different email address. Sign in with the address that received it.",
        );
    }
    let already = match membership(&pool, &guild_id, &user_id).await {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "email invite membership"),
    };
    if already {
        let payload = match guild_payload(&pool, &guild_id, &user_id).await {
            Ok(Some(payload)) => payload,
            Ok(None) => return error(StatusCode::NOT_FOUND, "That server is gone."),
            Err(db_error) => return db_fail(db_error, "guild payload"),
        };
        return Json(json!({ "guild": payload, "alreadyMember": true })).into_response();
    }
    let claim = sqlx::query(
        "UPDATE email_invites SET accepted_at = $1, accepted_by = $2
          WHERE id = $3 AND accepted_at IS NULL",
    )
    .bind(at as i64)
    .bind(&user_id)
    .bind(&invite_id)
    .execute(&pool)
    .await;
    let claimed = match claim {
        Ok(result) => result.rows_affected() > 0,
        Err(db_error) => return db_fail(db_error, "email invite claim"),
    };
    if !claimed && accepted_by.as_deref() != Some(user_id.as_str()) {
        return error(StatusCode::CONFLICT, "That invitation was used.");
    }
    let still_member = match membership(&pool, &guild_id, &user_id).await {
        Ok(value) => value,
        Err(db_error) => return db_fail(db_error, "email invite membership"),
    };
    let mut joined = false;
    if !still_member {
        let inserted = sqlx::query(
            "INSERT INTO guild_members (guild_id, user_id, role, joined_at)
             VALUES ($1, $2, 'member', $3)",
        )
        .bind(&guild_id)
        .bind(&user_id)
        .bind(at as i64)
        .execute(&pool)
        .await;
        if let Err(db_error) = inserted {
            return db_fail(db_error, "email invite join");
        }
        crate::insights::bump(&pool, "join", 1).await;
        if let Err(db_error) = announce_join(&pool, &guild_id, &user_id).await {
            tracing::warn!(%db_error, "welcome message write failed");
        }
        joined = true;
    }
    if joined {
        crate::realtime_bridge::broadcast_guild(
            &state,
            &guild_id,
            json!({"type": "guild:members", "guildId": &guild_id}),
            None,
        )
        .await;
        let status = state.realtime_hub().get_presence(&user_id);
        crate::realtime_bridge::send_to_peers(
            &state,
            &user_id,
            &json!({
                "type": "presence",
                "userId": &user_id,
                "status": status,
                "at": now_ms(),
            }),
        )
        .await;
    }
    let payload = match guild_payload(&pool, &guild_id, &user_id).await {
        Ok(Some(payload)) => payload,
        Ok(None) => return error(StatusCode::NOT_FOUND, "That server is gone."),
        Err(db_error) => return db_fail(db_error, "guild payload"),
    };
    crate::realtime_bridge::send_to_user(
        &state,
        &user_id,
        &json!({"type": "guild:join", "guild": &payload}),
    );
    Json(json!({ "guild": payload })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes_and_links_match_node() {
        let code = new_invite_code();
        assert_eq!(code.len(), 24);
        assert!(code.bytes().all(|byte| byte.is_ascii_hexdigit()));
        assert!(invite_code_valid(&code));
        assert!(invite_code_valid("ABCDEF0123456789"));
        assert!(!invite_code_valid("abc"));
        assert!(!invite_code_valid(&"a".repeat(65)));
        assert!(!invite_code_valid("zzzzzzzzzzzzzzzz"));
    }

    #[test]
    fn invite_email_escapes_names() {
        let body = invite_email("A <B> & \"C\"", "O'Neil", "0123456789abcdef");
        assert!(body
            .text
            .starts_with("O'Neil invited you to A <B> & \"C\" on Cove."));
        assert!(body.text.contains("/invite/0123456789abcdef"));
        assert!(body.text.contains("/privacy"));
        assert!(body
            .html
            .contains("You are invited to A &lt;B&gt; &amp; &quot;C&quot;"));
        assert!(body.html.contains("O&#39;Neil"));
    }
}
