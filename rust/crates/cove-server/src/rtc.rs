//! ICE server configuration for calls, ported from Node `rtc.mjs`.

use crate::auth::{auth_account, error};
use crate::media::encode_uri_component;
use crate::now_ms;
use crate::preferences::number_from_string;
use crate::util::js_string_value;
use crate::AppState;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use reqwest::Client;
use serde_json::{json, Value};
use std::sync::OnceLock;
use std::time::Duration;
use tokio::sync::Mutex;

const DEFAULT_STUN: &str = "stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302";
const CF_DEFAULT_BASE: &str = "https://rtc.live.cloudflare.com";

#[derive(Clone)]
struct RtcEnv {
    raw_cf_key_id: String,
    cf_key_id: String,
    cf_token: String,
    cf_ttl: String,
    cf_base: String,
    stun_urls: Option<String>,
    turn_urls: String,
    turn_username: String,
    turn_password: String,
}

impl RtcEnv {
    fn from_env() -> Self {
        let get = |name: &str| std::env::var(name).ok();
        let raw_cf_key_id = get("CF_TURN_KEY_ID").unwrap_or_default();
        Self {
            cf_key_id: raw_cf_key_id.trim().to_string(),
            raw_cf_key_id,
            cf_token: get("CF_TURN_KEY_API_TOKEN")
                .unwrap_or_default()
                .trim()
                .to_string(),
            cf_ttl: get("CF_TURN_TTL").unwrap_or_default(),
            cf_base: get("CF_TURN_API_BASE")
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| CF_DEFAULT_BASE.to_string()),
            stun_urls: get("STUN_URLS"),
            turn_urls: get("TURN_URLS").unwrap_or_default(),
            turn_username: get("TURN_USERNAME").unwrap_or_default(),
            turn_password: get("TURN_PASSWORD").unwrap_or_default(),
        }
    }

    fn cache_key(&self) -> String {
        format!(
            "{}|{}|{}",
            self.raw_cf_key_id,
            self.turn_urls,
            self.stun_urls.clone().unwrap_or_default()
        )
    }
}

struct CacheEntry {
    key: String,
    at: u64,
    payload: Value,
}

static ICE_CACHE: OnceLock<Mutex<Option<CacheEntry>>> = OnceLock::new();

fn list(value: &str) -> Vec<String> {
    value
        .split(',')
        .map(str::trim)
        .filter(|item| !item.is_empty())
        .map(str::to_string)
        .collect()
}

fn stun_servers(env: &RtcEnv) -> Option<Value> {
    let source = match env.stun_urls.as_deref() {
        Some(value) if !value.is_empty() => value,
        _ => DEFAULT_STUN,
    };
    let urls = list(source);
    if urls.is_empty() {
        None
    } else {
        Some(json!({ "urls": urls }))
    }
}

fn static_turn(env: &RtcEnv) -> Option<Value> {
    let urls = list(&env.turn_urls);
    if urls.is_empty() || env.turn_username.is_empty() || env.turn_password.is_empty() {
        return None;
    }
    Some(json!({
        "urls": urls,
        "username": env.turn_username,
        "credential": env.turn_password,
    }))
}

fn ttl_value(raw: &str) -> f64 {
    let number = if raw.is_empty() {
        0.0
    } else {
        number_from_string(raw).unwrap_or(f64::NAN)
    };
    if number.is_finite() && number != 0.0 {
        number
    } else {
        86_400.0
    }
}

fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(flag)) => *flag,
        Some(Value::Number(number)) => number.as_f64().is_some_and(|value| value != 0.0),
        Some(Value::String(text)) => !text.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

async fn cloudflare_turn(env: &RtcEnv, http: &Client) -> Option<Value> {
    if env.cf_key_id.is_empty() || env.cf_token.is_empty() {
        return None;
    }
    let ttl = ttl_value(&env.cf_ttl);
    let base = if env.cf_base.is_empty() {
        CF_DEFAULT_BASE
    } else {
        env.cf_base.strip_suffix('/').unwrap_or(&env.cf_base)
    };
    let url = format!(
        "{base}/v1/turn/keys/{}/credentials/generate-ice-servers",
        encode_uri_component(&env.cf_key_id)
    );
    let answer = http
        .post(url)
        .bearer_auth(&env.cf_token)
        .json(&json!({ "ttl": ttl }))
        .timeout(Duration::from_millis(6000))
        .send()
        .await
        .ok()?;
    if !answer.status().is_success() {
        tracing::warn!(
            status = answer.status().as_u16(),
            "Cloudflare TURN request failed"
        );
        return None;
    }
    let data: Value = answer.json().await.ok()?;
    let servers = data
        .get("iceServers")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for server in servers {
        let urls = match server.get("urls") {
            Some(Value::Array(items)) => items.clone(),
            Some(other) => vec![other.clone()],
            None => vec![Value::Null],
        };
        let has_turn = urls
            .iter()
            .any(|item| item.as_str().is_some_and(|value| value.starts_with("turn")));
        if !has_turn {
            continue;
        }
        let username = server.get("username");
        let credential = server.get("credential");
        if !truthy(username) || !truthy(credential) {
            return None;
        }
        let urls_value = match server.get("urls") {
            Some(Value::Array(items)) => Value::Array(items.clone()),
            Some(other) => json!([other.clone()]),
            None => json!([null]),
        };
        return Some(json!({
            "urls": urls_value,
            "username": js_string_value(username),
            "credential": js_string_value(credential),
        }));
    }
    None
}

async fn build_ice_servers(env: &RtcEnv, http: &Client) -> Value {
    let mut servers = Vec::new();
    if let Some(stun) = stun_servers(env) {
        servers.push(stun);
    }
    if let Some(turn) = cloudflare_turn(env, http).await {
        servers.push(turn);
        return json!({ "iceServers": servers, "provider": "cloudflare" });
    }
    if let Some(turn) = static_turn(env) {
        servers.push(turn);
        return json!({ "iceServers": servers, "provider": "turn" });
    }
    json!({ "iceServers": servers, "provider": "stun" })
}

pub(crate) async fn cached_ice_servers() -> Value {
    let env = RtcEnv::from_env();
    let key = env.cache_key();
    let ttl_seconds = ttl_value(&env.cf_ttl).min(3600.0);
    let cache = ICE_CACHE.get_or_init(|| Mutex::new(None));
    let mut guard = cache.lock().await;
    let now = now_ms();
    if let Some(entry) = guard.as_ref() {
        let age = now.saturating_sub(entry.at) as f64;
        if entry.key == key && age < (ttl_seconds - 60.0) * 1000.0 {
            return entry.payload.clone();
        }
    }
    let payload = build_ice_servers(&env, &Client::new()).await;
    *guard = Some(CacheEntry {
        key,
        at: now,
        payload: payload.clone(),
    });
    payload
}

/// GET `/api/rtc-config`.
pub(crate) async fn rtc_config(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let Some(pool) = state.db.as_ref() else {
        return error(StatusCode::UNAUTHORIZED, "You are signed out.");
    };
    if let Err(response) = auth_account(pool, &headers, now_ms()).await {
        return response;
    }
    Json(cached_ice_servers().await).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env() -> RtcEnv {
        RtcEnv {
            raw_cf_key_id: String::new(),
            cf_key_id: String::new(),
            cf_token: String::new(),
            cf_ttl: String::new(),
            cf_base: String::new(),
            stun_urls: None,
            turn_urls: String::new(),
            turn_username: String::new(),
            turn_password: String::new(),
        }
    }

    #[test]
    fn stun_and_static_turn_match_node() {
        let base = env();
        let stun = stun_servers(&base).expect("default stun");
        assert_eq!(
            stun["urls"],
            json!([
                "stun:stun.l.google.com:19302",
                "stun:stun1.l.google.com:19302"
            ])
        );
        let mut custom = base.clone();
        custom.stun_urls = Some("  stun:a.test , , stun:b.test ".to_string());
        custom.turn_urls = "turn:a.test, turn:b.test  ".to_string();
        custom.turn_username = "u name".to_string();
        custom.turn_password = "p w".to_string();
        assert_eq!(
            stun_servers(&custom).unwrap()["urls"],
            json!(["stun:a.test", "stun:b.test"])
        );
        assert_eq!(
            static_turn(&custom).unwrap(),
            json!({
                "urls": ["turn:a.test", "turn:b.test"],
                "username": "u name",
                "credential": "p w"
            })
        );
        let mut empty = base;
        empty.stun_urls = Some("   ".to_string());
        assert!(stun_servers(&empty).is_none());
        empty.stun_urls = Some(String::new());
        assert!(stun_servers(&empty).is_some());
        assert_eq!(ttl_value(""), 86_400.0);
        assert_eq!(ttl_value("0"), 86_400.0);
        assert_eq!(ttl_value("7200"), 7200.0);
        assert_eq!(ttl_value("bad"), 86_400.0);
    }

    #[test]
    fn cloudflare_base_and_cache_key_follow_node() {
        let mut base = env();
        base.cf_base = "https://rtc.example/".to_string();
        assert_eq!(
            base.cf_base.strip_suffix('/').unwrap_or(&base.cf_base),
            "https://rtc.example"
        );
        base.cf_base = "/".to_string();
        assert_eq!(base.cf_base.strip_suffix('/').unwrap_or(&base.cf_base), "");
        base.cf_base = "//".to_string();
        assert_eq!(base.cf_base.strip_suffix('/').unwrap_or(&base.cf_base), "/");
        base.raw_cf_key_id = " key one ".to_string();
        base.cf_key_id = "key one".to_string();
        base.turn_urls = "turn:a.test".to_string();
        base.stun_urls = None;
        assert_eq!(base.cache_key(), " key one |turn:a.test|");
    }
}
