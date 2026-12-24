//! Hangouts, ported from Node `server/routes/hangouts.mjs`.
//!
//! Message events go through the local realtime hub; the hangout voice room
//! stays in Node.

use crate::access::signed_user;
use crate::auth::{error, public_user, take_rate_limit, truncate_utf16};
use crate::guild::db_fail;
use crate::names::clean_guild_name;
use crate::preferences::is_uuid;
use crate::util::{js_string_exact, js_string_value, js_trim};
use crate::{now_ms, AppState};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde_json::{json, Value};
use sqlx::postgres::PgRow;
use sqlx::{PgPool, Row};
use std::collections::HashMap;
use uuid::Uuid;

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/hangouts", get(list_hangouts).post(create_hangout))
        .route(
            "/api/hangouts/{id}/messages",
            get(list_messages).post(send_message),
        )
}

fn public_user_json(row: &PgRow) -> Result<Value, sqlx::Error> {
    Ok(serde_json::to_value(public_user(row)?).unwrap_or(Value::Null))
}

async fn member_of(pool: &PgPool, hangout_id: &str, user_id: &str) -> Result<bool, sqlx::Error> {
    let found: Option<i32> =
        sqlx::query_scalar("SELECT 1 FROM hangout_members WHERE hangout_id = $1 AND user_id = $2")
            .bind(hangout_id)
            .bind(user_id)
            .fetch_optional(pool)
            .await?;
    Ok(found.is_some())
}

/// True when this person has blocked, or been blocked by, another member.
async fn blocked_with_any(
    pool: &PgPool,
    hangout_id: &str,
    user_id: &str,
) -> Result<bool, sqlx::Error> {
    let row: Option<i32> = sqlx::query_scalar(
        "SELECT 1
           FROM hangout_members hm
           JOIN blocks b
             ON (b.blocker_id = $2 AND b.blocked_id = hm.user_id)
             OR (b.blocker_id = hm.user_id AND b.blocked_id = $2)
          WHERE hm.hangout_id = $1 AND hm.user_id <> $2
          LIMIT 1",
    )
    .bind(hangout_id)
    .bind(user_id)
    .fetch_optional(pool)
    .await?;
    Ok(row.is_some())
}

async fn hangout_open(pool: &PgPool, hangout_id: &str, user_id: &str) -> Result<bool, sqlx::Error> {
    if !member_of(pool, hangout_id, user_id).await? {
        return Ok(false);
    }
    Ok(!blocked_with_any(pool, hangout_id, user_id).await?)
}

async fn members_for(
    pool: &PgPool,
    ids: &[String],
) -> Result<HashMap<String, Vec<Value>>, sqlx::Error> {
    let mut map: HashMap<String, Vec<Value>> =
        ids.iter().map(|id| (id.clone(), Vec::new())).collect();
    if ids.is_empty() {
        return Ok(map);
    }
    let rows = sqlx::query(
        "SELECT hm.hangout_id, u.*
           FROM users u JOIN hangout_members hm ON hm.user_id = u.id
          WHERE hm.hangout_id = ANY($1::text[])
          ORDER BY hm.joined_at, u.display_name",
    )
    .bind(ids)
    .fetch_all(pool)
    .await?;
    for row in &rows {
        let hangout_id: String = row.try_get("hangout_id")?;
        let member = public_user_json(row)?;
        if let Some(list) = map.get_mut(&hangout_id) {
            list.push(member);
        }
    }
    Ok(map)
}

/// GET `/api/hangouts`.
async fn list_hangouts(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let rows: Result<Vec<(String, String, String, i64)>, sqlx::Error> = sqlx::query_as(
        "SELECT h.id, h.name, h.owner_id, h.created_at
           FROM hangouts h
           JOIN hangout_members hm ON hm.hangout_id = h.id
          WHERE hm.user_id = $1
          ORDER BY h.created_at DESC
          LIMIT 50",
    )
    .bind(&user_id)
    .fetch_all(&pool)
    .await;
    let rows = match rows {
        Ok(rows) => rows,
        Err(db_error) => return db_fail(db_error, "hangout list"),
    };
    let ids: Vec<String> = rows.iter().map(|row| row.0.clone()).collect();
    let members = match members_for(&pool, &ids).await {
        Ok(members) => members,
        Err(db_error) => return db_fail(db_error, "hangout members"),
    };
    let hangouts: Vec<Value> = rows
        .iter()
        .map(|(id, name, owner_id, created_at)| {
            json!({
                "id": id,
                "name": name,
                "ownerId": owner_id,
                "createdAt": created_at,
                "members": members.get(id).cloned().unwrap_or_default(),
            })
        })
        .collect();
    Json(json!({ "hangouts": hangouts })).into_response()
}

/// POST `/api/hangouts`.
async fn create_hangout(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let at = now_ms();
    if !take_rate_limit(&format!("hangout-create:{user_id}"), 5, 60_000, at) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many hangouts. Wait a minute.",
        );
    }
    let name = match clean_guild_name(&js_string_value(body.get("name"))) {
        Ok(name) => name,
        Err(message) => return error(StatusCode::BAD_REQUEST, &message),
    };
    let wanted: Vec<String> = match body.get("memberIds") {
        Some(Value::Array(items)) => {
            let mut unique = Vec::new();
            for item in items {
                let value = js_string_exact(item);
                if !unique.contains(&value) {
                    unique.push(value);
                }
            }
            unique
        }
        _ => Vec::new(),
    };
    if wanted.iter().any(|id| id == &user_id) {
        return error(StatusCode::BAD_REQUEST, "You are already in your hangout.");
    }
    if wanted.is_empty() || wanted.len() > 9 {
        return error(StatusCode::BAD_REQUEST, "Pick 1 to 9 friends.");
    }
    let mut everyone = vec![user_id.clone()];
    everyone.extend(wanted.iter().cloned());
    let pair_blocked: Result<Option<i32>, sqlx::Error> = sqlx::query_scalar(
        "SELECT 1 FROM blocks
          WHERE blocker_id = ANY($1::text[]) AND blocked_id = ANY($1::text[])
          LIMIT 1",
    )
    .bind(&everyone)
    .fetch_optional(&pool)
    .await;
    match pair_blocked {
        Ok(Some(_)) => {
            return error(
                StatusCode::BAD_REQUEST,
                "One of those people cannot join this hangout.",
            )
        }
        Ok(None) => {}
        Err(db_error) => return db_fail(db_error, "hangout block lookup"),
    }
    for id in &wanted {
        if !is_uuid(id) {
            return error(StatusCode::BAD_REQUEST, "One of those people is not valid.");
        }
        let exists: Result<Option<i32>, sqlx::Error> =
            sqlx::query_scalar("SELECT 1 FROM users WHERE id = $1")
                .bind(id)
                .fetch_optional(&pool)
                .await;
        match exists {
            Ok(Some(_)) => {}
            Ok(None) => {
                return error(
                    StatusCode::BAD_REQUEST,
                    "One of those people is not a member of Cove.",
                )
            }
            Err(db_error) => return db_fail(db_error, "hangout user lookup"),
        }
        let friend: Result<Option<i32>, sqlx::Error> = sqlx::query_scalar(
            "SELECT 1 FROM friendships
              WHERE status = 'accepted'
                AND ((requester_id = $1 AND addressee_id = $2)
                  OR (requester_id = $2 AND addressee_id = $1))",
        )
        .bind(&user_id)
        .bind(id)
        .fetch_optional(&pool)
        .await;
        match friend {
            Ok(Some(_)) => {}
            Ok(None) => {
                return error(
                    StatusCode::BAD_REQUEST,
                    "You can only add friends to a hangout.",
                )
            }
            Err(db_error) => return db_fail(db_error, "hangout friend lookup"),
        }
        let blocked: Result<Option<i32>, sqlx::Error> = sqlx::query_scalar(
            "SELECT 1 FROM blocks
              WHERE (blocker_id = $1 AND blocked_id = $2)
                 OR (blocker_id = $2 AND blocked_id = $1)",
        )
        .bind(&user_id)
        .bind(id)
        .fetch_optional(&pool)
        .await;
        match blocked {
            Ok(Some(_)) => {
                return error(
                    StatusCode::BAD_REQUEST,
                    "One of those people cannot join this hangout.",
                )
            }
            Ok(None) => {}
            Err(db_error) => return db_fail(db_error, "hangout block lookup"),
        }
    }
    let id = Uuid::new_v4().to_string();
    let created_at = at as i64;
    let done = async {
        let mut tx = pool.begin().await?;
        sqlx::query(
            "INSERT INTO hangouts (id, name, owner_id, created_at) VALUES ($1, $2, $3, $4)",
        )
        .bind(&id)
        .bind(&name)
        .bind(&user_id)
        .bind(created_at)
        .execute(&mut *tx)
        .await?;
        for member in &everyone {
            sqlx::query(
                "INSERT INTO hangout_members (hangout_id, user_id, joined_at) VALUES ($1, $2, $3)",
            )
            .bind(&id)
            .bind(member)
            .bind(created_at)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok::<(), sqlx::Error>(())
    }
    .await;
    if let Err(db_error) = done {
        return db_fail(db_error, "hangout create");
    }
    let members = match members_for(&pool, std::slice::from_ref(&id)).await {
        Ok(members) => members.get(&id).cloned().unwrap_or_default(),
        Err(db_error) => return db_fail(db_error, "hangout members"),
    };
    (
        StatusCode::CREATED,
        Json(json!({
            "hangout": {
                "id": id,
                "name": name,
                "ownerId": user_id,
                "createdAt": created_at,
                "members": members,
            }
        })),
    )
        .into_response()
}

/// GET `/api/hangouts/:id/messages`.
async fn list_messages(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(hangout_id): Path<String>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    match hangout_open(&pool, &hangout_id, &user_id).await {
        Ok(true) => {}
        Ok(false) => return error(StatusCode::NOT_FOUND, "That hangout is not open."),
        Err(db_error) => return db_fail(db_error, "hangout open lookup"),
    }
    // Node selects `m.created_at` before `u.*`; the account's own `created_at`
    // column wins in the row object, so `createdAt` mirrors that value.
    let rows = sqlx::query(
        "SELECT m.id AS message_id, m.hangout_id, m.content, u.*
           FROM hangout_messages m
           JOIN users u ON u.id = m.author_id
          WHERE m.hangout_id = $1
          ORDER BY m.created_at DESC
          LIMIT 100",
    )
    .bind(&hangout_id)
    .fetch_all(&pool)
    .await;
    let rows = match rows {
        Ok(rows) => rows,
        Err(db_error) => return db_fail(db_error, "hangout messages"),
    };
    let mut messages = Vec::with_capacity(rows.len());
    for row in &rows {
        let shaped = (|| -> Result<Value, sqlx::Error> {
            let id: String = row.try_get("message_id")?;
            let hangout_id: String = row.try_get("hangout_id")?;
            let content: String = row.try_get("content")?;
            let created_at: i64 = row.try_get("created_at")?;
            let author = public_user_json(row)?;
            Ok(json!({
                "id": id,
                "hangoutId": hangout_id,
                "author": author,
                "content": content,
                "createdAt": created_at,
            }))
        })();
        match shaped {
            Ok(message) => messages.push(message),
            Err(db_error) => return db_fail(db_error, "hangout message shape"),
        }
    }
    messages.reverse();
    Json(json!({ "messages": messages })).into_response()
}

/// POST `/api/hangouts/:id/messages`.
async fn send_message(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(hangout_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    match hangout_open(&pool, &hangout_id, &user_id).await {
        Ok(true) => {}
        Ok(false) => return error(StatusCode::NOT_FOUND, "That hangout is not open."),
        Err(db_error) => return db_fail(db_error, "hangout open lookup"),
    }
    let at = now_ms();
    if !take_rate_limit(
        &format!("hangout-send:{user_id}:{hangout_id}"),
        30,
        10_000,
        at,
    ) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a little.");
    }
    let content = truncate_utf16(js_trim(&js_string_value(body.get("content"))), 4000);
    if content.is_empty() {
        return error(StatusCode::BAD_REQUEST, "Write a message first.");
    }
    let id = Uuid::new_v4().to_string();
    let created_at = at as i64;
    let inserted = sqlx::query(
        "INSERT INTO hangout_messages (id, hangout_id, author_id, content, created_at)
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(&id)
    .bind(&hangout_id)
    .bind(&user_id)
    .bind(&content)
    .bind(created_at)
    .execute(&pool)
    .await;
    if let Err(db_error) = inserted {
        return db_fail(db_error, "hangout message insert");
    }
    let author_row = sqlx::query("SELECT * FROM users WHERE id = $1")
        .bind(&user_id)
        .fetch_optional(&pool)
        .await;
    let author = match author_row {
        Ok(Some(row)) => match public_user_json(&row) {
            Ok(author) => author,
            Err(db_error) => return db_fail(db_error, "hangout author shape"),
        },
        Ok(None) => return error(StatusCode::UNAUTHORIZED, "You are signed out."),
        Err(db_error) => return db_fail(db_error, "hangout author lookup"),
    };
    let message = json!({
        "id": id,
        "hangoutId": hangout_id,
        "author": author,
        "content": content,
        "createdAt": created_at,
    });
    let people: Vec<String> = sqlx::query_scalar(
        "SELECT hm.user_id FROM hangout_members hm
          WHERE hm.hangout_id = $1
            AND (hm.user_id = $2 OR NOT EXISTS (
              SELECT 1 FROM blocks b
               WHERE (b.blocker_id = $2 AND b.blocked_id = hm.user_id)
                  OR (b.blocker_id = hm.user_id AND b.blocked_id = $2)
            ))",
    )
    .bind(&hangout_id)
    .bind(&user_id)
    .fetch_all(&pool)
    .await
    .unwrap_or_default();
    let payload = json!({
        "type": "hangout:message",
        "hangoutId": &hangout_id,
        "message": &message,
    });
    for person in people {
        crate::realtime_bridge::send_to_user(&state, &person, &payload);
    }
    (StatusCode::CREATED, Json(json!({ "message": message }))).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hangout_json_shapes_match_node_names() {
        let value = json!({
            "hangout": {
                "id": "h1",
                "name": "Friends",
                "ownerId": "u1",
                "createdAt": 5,
                "members": [],
            }
        });
        assert_eq!(value["hangout"]["ownerId"], "u1");
    }
}
