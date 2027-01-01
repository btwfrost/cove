//! Base HTTP middleware ported from the Node service.
//!
//! The Node app installs security headers on every response, then a `/api`
//! layer with per-IP rate limits, a cross-site request guard, `no-store` and
//! the JSON body reader. The same rules are applied here in the same order.

use axum::body::{to_bytes, Body};
use axum::extract::{ConnectInfo, Request};
use axum::http::header::{self, HeaderName};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::IntoResponse;

/// Sends `www.<site-host>` requests to the canonical site origin.
pub async fn canonical_host(req: Request, next: Next) -> Response {
    let host = req
        .headers()
        .get(axum::http::header::HOST)
        .and_then(|value| value.to_str().ok())
        .map(|value| {
            value
                .split(':')
                .next()
                .unwrap_or(value)
                .to_ascii_lowercase()
        });
    let origin = std::env::var("SITE_ORIGIN")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| "https://covevoice.com".to_string());
    let host_only = origin
        .split_once("://")
        .map(|(_, rest)| rest)
        .unwrap_or(&origin)
        .split('/')
        .next()
        .unwrap_or("covevoice.com")
        .to_ascii_lowercase();
    if let Some(current) = host {
        if current == format!("www.{host_only}") {
            let path = req
                .uri()
                .path_and_query()
                .map(|value| value.as_str())
                .unwrap_or("/");
            let location = format!("{}{path}", origin.trim_end_matches('/'));
            if let Ok(location) = axum::http::HeaderValue::from_str(&location) {
                return (
                    axum::http::StatusCode::MOVED_PERMANENTLY,
                    [(axum::http::header::LOCATION, location)],
                )
                    .into_response();
            }
        }
    }
    next.run(req).await
}
use axum::response::Response;
use flate2::read::{GzDecoder, ZlibDecoder};
use std::io::Read;
use std::net::SocketAddr;
use url::Url;

use crate::auth::{
    client_ip, error, rate_remaining, rate_wait_seconds, secure_request, take_rate_limit,
};
use crate::now_ms;

const RATE_WINDOW_MS: u64 = 60_000;
const RATE_MAX: u32 = 600;
const RATE_WRITE_MAX: u32 = 120;
const JSON_LIMIT: usize = 96 * 1024;
const COMPRESSED_JSON_READ_LIMIT: usize = 2 * 1024 * 1024;
const ANALYTICS_ORIGIN: &str = "https://stats.pastesite.com";

fn env_value(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

pub(crate) fn analytics_enabled() -> bool {
    analytics_enabled_from(env_value)
}

fn analytics_enabled_from(env: impl Fn(&str) -> Option<String>) -> bool {
    let flag = env("COVE_ANALYTICS")
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if ["on", "1", "true", "yes"].contains(&flag.as_str()) {
        return true;
    }
    if ["off", "0", "false", "no"].contains(&flag.as_str()) {
        return false;
    }
    let origin = env("SITE_ORIGIN")
        .unwrap_or_default()
        .trim()
        .trim_end_matches('/')
        .to_string();
    let origin = if origin.is_empty() {
        "https://covevoice.com".to_string()
    } else {
        origin
    };
    Url::parse(&origin)
        .ok()
        .and_then(|url| url.host_str().map(|host| host.to_ascii_lowercase()))
        .is_some_and(|host| host == "covevoice.com" || host == "www.covevoice.com")
}

fn sfu_connect_sources(raw: &str) -> Vec<String> {
    let origin = sfu_origin(raw);
    if origin.is_empty() {
        return Vec::new();
    }
    let Ok(url) = Url::parse(raw.trim()) else {
        return Vec::new();
    };
    let host = url.host_str().unwrap_or_default();
    let host = match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_string(),
    };
    let websocket = if url.scheme() == "https" {
        format!("wss://{host}")
    } else {
        format!("ws://{host}")
    };
    vec![origin, websocket]
}

fn sfu_origins_from_env() -> String {
    let mut origins: Vec<String> = Vec::new();
    for config in crate::sfu::sfu_configs_from_env() {
        for source in sfu_connect_sources(&config.url) {
            if !origins.contains(&source) {
                origins.push(source);
            }
        }
    }
    origins.join(" ")
}

fn sfu_origin(raw: &str) -> String {
    let Ok(url) = Url::parse(raw.trim()) else {
        return String::new();
    };
    if url.scheme() != "http" && url.scheme() != "https" || url.host_str().is_none() {
        return String::new();
    }
    url.origin().ascii_serialization()
}

fn csp_value(analytics: bool, secure: bool, sfu: &str) -> String {
    let analytics = if analytics {
        format!(" {ANALYTICS_ORIGIN}")
    } else {
        String::new()
    };
    let sfu = if sfu.is_empty() {
        String::new()
    } else {
        format!(" {sfu}")
    };
    let csp = format!(
        "default-src 'self'; script-src 'self' https://challenges.cloudflare.com https://static.cloudflareinsights.com{analytics}; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; img-src 'self' data: blob: https:; media-src 'self' blob:; connect-src 'self' ws: wss: https://challenges.cloudflare.com https://cloudflareinsights.com{analytics}{sfu}; frame-src https://challenges.cloudflare.com; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
    );
    if secure {
        format!("{csp}; upgrade-insecure-requests")
    } else {
        csp
    }
}

fn insert_if_missing(headers: &mut HeaderMap, name: &'static str, value: &str) {
    let name = HeaderName::from_static(name);
    if !headers.contains_key(&name) {
        if let Ok(value) = HeaderValue::from_str(value) {
            headers.insert(name, value);
        }
    }
}

fn normalize_json_content_type(headers: &mut HeaderMap) {
    let replace = headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.eq_ignore_ascii_case("application/json"));
    if replace {
        headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json; charset=utf-8"),
        );
    }
}

pub(crate) async fn security_headers(request: Request, next: Next) -> Response {
    let secure = secure_request(request.headers());
    let analytics = analytics_enabled();
    let path = request.uri().path().to_string();
    let embed = matches!(path.as_str(), "/turnstile-embed" | "/turnstile-embed.js");
    let api_path = path.starts_with("/api/");
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    insert_if_missing(headers, "x-content-type-options", "nosniff");
    // Node removes X-Frame-Options from the embed page so the desktop login
    // window can frame it. Its own CSP names the allowed ancestors.
    if !embed {
        insert_if_missing(headers, "x-frame-options", "DENY");
    }
    insert_if_missing(
        headers,
        "referrer-policy",
        "strict-origin-when-cross-origin",
    );
    insert_if_missing(headers, "cross-origin-opener-policy", "same-origin");
    insert_if_missing(headers, "cross-origin-resource-policy", "same-origin");
    insert_if_missing(headers, "x-dns-prefetch-control", "off");
    insert_if_missing(headers, "x-permitted-cross-domain-policies", "none");
    insert_if_missing(headers, "origin-agent-cluster", "?1");
    insert_if_missing(
        headers,
        "permissions-policy",
        "microphone=(self), display-capture=(self), camera=(self), geolocation=(), payment=(), usb=()",
    );
    // API JSON responses must keep the same CSP as Node; only browser pages
    // need the configured SFU origin in connect-src so the LiveKit client can
    // fetch its validation endpoint and WebSocket.
    let sfu = if api_path {
        String::new()
    } else {
        sfu_origins_from_env()
    };
    let csp = csp_value(analytics, secure, &sfu);
    insert_if_missing(headers, "content-security-policy", &csp);
    if secure {
        insert_if_missing(
            headers,
            "strict-transport-security",
            "max-age=31536000; includeSubDomains; preload",
        );
    }
    normalize_json_content_type(headers);
    response
}

fn rate_limit_enabled() -> bool {
    std::env::var("NODE_ENV").as_deref() == Ok("production")
        || std::env::var("COVE_RATE_LIMIT").as_deref() == Ok("on")
}

fn rate_limit_response(retry_after: u64, limit: u32, remaining: u32) -> Response {
    let mut response = error(
        StatusCode::TOO_MANY_REQUESTS,
        "Too many requests. Slow down.",
    );
    let headers = response.headers_mut();
    let set = |headers: &mut HeaderMap, name: &'static str, value: String| {
        if let Ok(value) = HeaderValue::from_str(&value) {
            headers.insert(HeaderName::from_static(name), value);
        }
    };
    set(headers, "retry-after", retry_after.to_string());
    set(headers, "x-ratelimit-limit", limit.to_string());
    set(headers, "x-ratelimit-remaining", remaining.to_string());
    response
}

fn set_rate_headers(response: &mut Response, limit: u32, remaining: u32) {
    let headers = response.headers_mut();
    if let Ok(value) = HeaderValue::from_str(&limit.to_string()) {
        headers.insert(HeaderName::from_static("x-ratelimit-limit"), value);
    }
    if let Ok(value) = HeaderValue::from_str(&remaining.to_string()) {
        headers.insert(HeaderName::from_static("x-ratelimit-remaining"), value);
    }
}

pub(crate) async fn api_rate_limit(request: Request, next: Next) -> Response {
    // Node registers the raw Stripe and SFU webhooks before the API rate limiter.
    if matches!(
        request.uri().path(),
        "/api/stripe/webhook" | "/api/sfu/webhook"
    ) {
        return next.run(request).await;
    }
    if !rate_limit_enabled() {
        return next.run(request).await;
    }
    let path = request.uri().path().to_string();
    if !is_api_path(&path) {
        return next.run(request).await;
    }
    let relative = if path == "/api" { "/" } else { &path[4..] };
    if relative == "/status" {
        return next.run(request).await;
    }
    let now = now_ms();
    let peer = request
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|info| info.0.ip().to_string());
    let ip = client_ip(request.headers(), peer);
    let key = if ip.is_empty() { "unknown" } else { &ip };
    let method = request.method().clone();
    let media_read = method == Method::GET && relative.starts_with("/media/");
    if media_read || (method == Method::GET && (relative == "/bootstrap" || relative == "/config"))
    {
        let limit = if media_read { 900 } else { 300 };
        let budget = format!("heavy:{key}");
        if !take_rate_limit(&budget, limit, RATE_WINDOW_MS, now) {
            return rate_limit_response(rate_wait_seconds(&budget, now), limit, 0);
        }
        let mut response = next.run(request).await;
        set_rate_headers(&mut response, limit, rate_remaining(&budget, limit));
        return response;
    }
    let writing = method != Method::GET && method != Method::HEAD;
    let reads = format!("api:{key}");
    let writes = format!("write:{key}");
    let limit = if writing { RATE_WRITE_MAX } else { RATE_MAX };
    let under_reads = take_rate_limit(&reads, RATE_MAX, RATE_WINDOW_MS, now);
    let under_writes = if writing {
        take_rate_limit(&writes, RATE_WRITE_MAX, RATE_WINDOW_MS, now)
    } else {
        true
    };
    if !under_reads || !under_writes {
        let budget = if writing { &writes } else { &reads };
        return rate_limit_response(rate_wait_seconds(budget, now), limit, 0);
    }
    let remaining = if writing {
        rate_remaining(&writes, RATE_WRITE_MAX)
    } else {
        rate_remaining(&reads, RATE_MAX)
    };
    let mut response = next.run(request).await;
    set_rate_headers(&mut response, limit, remaining);
    response
}

fn header_string(headers: &HeaderMap, name: &str) -> String {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_string()
}

fn site_origin() -> String {
    std::env::var("SITE_ORIGIN")
        .unwrap_or_default()
        .trim()
        .trim_end_matches('/')
        .to_string()
}

#[cfg(test)]
fn origin_allowed(origin: &str, host: &str, site_origin: &str) -> bool {
    origin_allowed_for_scheme(origin, host, site_origin, None)
}

fn origin_allowed_for_scheme(
    origin: &str,
    host: &str,
    site_origin: &str,
    expected_scheme: Option<&str>,
) -> bool {
    if !site_origin.is_empty() && origin == site_origin {
        return true;
    }
    let Ok(parsed) = Url::parse(origin) else {
        return false;
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return false;
    }
    if let Some(expected) = expected_scheme {
        if parsed.scheme() != expected {
            return false;
        }
    }
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || (parsed.path() != "/" && !parsed.path().is_empty())
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return false;
    }
    let Some(hostname) = parsed.host_str() else {
        return false;
    };
    let host_port = if hostname.contains(':') && !hostname.starts_with('[') {
        format!("[{hostname}]")
    } else {
        hostname.to_string()
    };
    let host_port = match parsed.port() {
        Some(port) => format!("{host_port}:{port}"),
        None => host_port,
    };
    host_port == host
}

pub(crate) async fn origin_guard(request: Request, next: Next) -> Response {
    let path = request.uri().path();
    if !is_api_path(path) {
        return next.run(request).await;
    }
    // Stripe and LiveKit sign raw bytes and send no browser Origin header;
    // Node mounts these raw routes before the cross-site guard.
    if matches!(path, "/api/stripe/webhook" | "/api/sfu/webhook") {
        return next.run(request).await;
    }
    let method = request.method();
    if matches!(*method, Method::GET | Method::HEAD | Method::OPTIONS) {
        return next.run(request).await;
    }
    let headers = request.headers();
    let origin = header_string(headers, "origin");
    if !origin.is_empty() {
        let host = header_string(headers, "host");
        let forwarded_proto = header_string(headers, "x-forwarded-proto")
            .split(',')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        let expected_scheme = matches!(forwarded_proto.as_str(), "http" | "https")
            .then_some(forwarded_proto.as_str());
        if !origin_allowed_for_scheme(&origin, &host, &site_origin(), expected_scheme) {
            return error(StatusCode::FORBIDDEN, "Cross-site request blocked.");
        }
        return next.run(request).await;
    }
    // Auth posts must always name this site as the Origin. A proxy that strips
    // the header cannot reach sign-in, sign-up, two-factor or recovery routes.
    if path == "/api/auth" || path.starts_with("/api/auth/") {
        return error(StatusCode::FORBIDDEN, "Cross-site request blocked.");
    }
    let fetch_site = header_string(headers, "sec-fetch-site");
    if !fetch_site.is_empty() && fetch_site != "same-origin" && fetch_site != "none" {
        return error(StatusCode::FORBIDDEN, "Cross-site request blocked.");
    }
    next.run(request).await
}

pub(crate) async fn no_store(request: Request, next: Next) -> Response {
    let api = is_api_path(request.uri().path());
    let mut response = next.run(request).await;
    if api && !response.headers().contains_key(header::CACHE_CONTROL) {
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    response
}

/// Express mounts the API middleware on `/api`, so `/api` and `/api/...`
/// match but a path like `/apiary` does not.
fn is_api_path(path: &str) -> bool {
    path == "/api" || path.starts_with("/api/")
}

fn upload_path(path: &str) -> bool {
    matches!(
        path,
        "/api/media" | "/api/media/" | "/api/bot/media" | "/api/bot/media/"
    )
}

fn is_form_content_type(headers: &HeaderMap) -> bool {
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| {
            let mime = value
                .split(';')
                .next()
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            mime == "application/x-www-form-urlencoded"
        })
}

fn is_json_content_type(headers: &HeaderMap) -> bool {
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| {
            let mime = value
                .split(';')
                .next()
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            mime == "application/json"
        })
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum DecodeError {
    Unsupported,
    TooLarge,
    Invalid,
}

fn inflate<R: Read>(reader: R, limit: usize) -> Result<Vec<u8>, DecodeError> {
    let mut out = Vec::new();
    let mut limited = reader.take((limit as u64).saturating_add(1));
    limited
        .read_to_end(&mut out)
        .map_err(|_| DecodeError::Invalid)?;
    if out.len() > limit {
        Err(DecodeError::TooLarge)
    } else {
        Ok(out)
    }
}

pub(crate) fn decode_body(
    headers: &HeaderMap,
    raw: &[u8],
    limit: usize,
) -> Result<Vec<u8>, DecodeError> {
    let encoding = headers
        .get(header::CONTENT_ENCODING)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("identity")
        .to_ascii_lowercase();
    match encoding.as_str() {
        "identity" => {
            if raw.len() > limit {
                Err(DecodeError::TooLarge)
            } else {
                Ok(raw.to_vec())
            }
        }
        "gzip" => inflate(GzDecoder::new(raw), limit),
        "deflate" => inflate(ZlibDecoder::new(raw), limit),
        _ => Err(DecodeError::Unsupported),
    }
}

fn bad_request() -> Response {
    error(StatusCode::BAD_REQUEST, "Bad request.")
}

fn payload_too_large() -> Response {
    error(StatusCode::PAYLOAD_TOO_LARGE, "That request is too large.")
}

fn is_json_whitespace(byte: u8) -> bool {
    matches!(byte, b' ' | b'\t' | b'\n' | b'\r')
}

pub(crate) async fn api_json_body(request: Request, next: Next) -> Response {
    let path = request.uri().path().to_string();
    // Node mounts jsonReader on the whole app except the upload route, so
    // keep the same global scope (unknown paths still get the same answer).
    if upload_path(&path)
        || path == "/ws"
        || matches!(path.as_str(), "/api/stripe/webhook" | "/api/sfu/webhook")
    {
        return next.run(request).await;
    }
    // Node mounts express.urlencoded on this one route, before the JSON
    // reader. Turn the form fields into the JSON object the handler reads.
    if path == "/api/oauth2/token" && is_form_content_type(request.headers()) {
        let (mut parts, body) = request.into_parts();
        let raw = match to_bytes(body, 16 * 1024 + 1).await {
            Ok(bytes) => bytes,
            Err(_) => return payload_too_large(),
        };
        if raw.len() > 16 * 1024 {
            return payload_too_large();
        }
        let mut map = serde_json::Map::new();
        for (key, value) in url::form_urlencoded::parse(&raw) {
            let key = key.into_owned();
            let value = serde_json::Value::String(value.into_owned());
            match map.get_mut(&key) {
                None => {
                    map.insert(key, value);
                }
                Some(serde_json::Value::Array(items)) => items.push(value),
                Some(existing) => {
                    let first = existing.take();
                    *existing = serde_json::Value::Array(vec![first, value]);
                }
            }
        }
        let bytes = serde_json::to_vec(&serde_json::Value::Object(map)).unwrap_or_default();
        parts.headers.remove(header::CONTENT_ENCODING);
        parts.headers.remove(header::TRANSFER_ENCODING);
        parts.headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        );
        if let Ok(value) = HeaderValue::from_str(&bytes.len().to_string()) {
            parts.headers.insert(header::CONTENT_LENGTH, value);
        }
        let request = Request::from_parts(parts, Body::from(bytes));
        return next.run(request).await;
    }
    let header_body = request.headers().contains_key(header::TRANSFER_ENCODING)
        || request.headers().contains_key(header::CONTENT_LENGTH);
    let method_body = !matches!(
        *request.method(),
        Method::GET | Method::HEAD | Method::OPTIONS
    );
    let json_type = is_json_content_type(request.headers());
    if (header_body || method_body) && json_type {
        let encoding = request
            .headers()
            .get(header::CONTENT_ENCODING)
            .and_then(|value| value.to_str().ok())
            .unwrap_or("identity")
            .to_ascii_lowercase();
        if !matches!(encoding.as_str(), "identity" | "gzip" | "deflate") {
            return error(StatusCode::UNSUPPORTED_MEDIA_TYPE, "Bad request.");
        }
        let (mut parts, body) = request.into_parts();
        let raw = match to_bytes(body, COMPRESSED_JSON_READ_LIMIT).await {
            Ok(bytes) => bytes,
            Err(_) => return payload_too_large(),
        };
        let decoded = match decode_body(&parts.headers, &raw, JSON_LIMIT) {
            Ok(bytes) => bytes,
            Err(DecodeError::TooLarge) => return payload_too_large(),
            Err(_) => return bad_request(),
        };
        let final_bytes = if decoded.is_empty() {
            b"{}".to_vec()
        } else {
            let Some(first) = decoded
                .iter()
                .copied()
                .find(|byte| !is_json_whitespace(*byte))
            else {
                return bad_request();
            };
            if first != b'{' && first != b'[' {
                return bad_request();
            }
            if serde_json::from_slice::<serde_json::Value>(&decoded).is_err() {
                return bad_request();
            }
            decoded
        };
        parts.headers.remove(header::CONTENT_ENCODING);
        parts.headers.remove(header::TRANSFER_ENCODING);
        if let Ok(value) = HeaderValue::from_str(&final_bytes.len().to_string()) {
            parts.headers.insert(header::CONTENT_LENGTH, value);
        }
        let request = Request::from_parts(parts, Body::from(final_bytes));
        return next.run(request).await;
    }
    let (mut parts, _body) = request.into_parts();
    parts.headers.remove(header::CONTENT_ENCODING);
    parts.headers.remove(header::TRANSFER_ENCODING);
    parts.headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    parts
        .headers
        .insert(header::CONTENT_LENGTH, HeaderValue::from_static("2"));
    let request = Request::from_parts(parts, Body::from(&b"{}"[..]));
    next.run(request).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Bytes;
    use axum::routing::post;
    use axum::Router;
    use flate2::write::{GzEncoder, ZlibEncoder};
    use flate2::Compression;
    use http_body_util::BodyExt;
    use std::io::Write;
    use tower::ServiceExt;

    #[test]
    fn csp_and_analytics_match_node() {
        let none = |_: &str| None;
        assert!(analytics_enabled_from(none));
        let off = |name: &str| (name == "COVE_ANALYTICS").then(|| "off".to_string());
        assert!(!analytics_enabled_from(off));
        let custom =
            |name: &str| (name == "SITE_ORIGIN").then(|| "https://chat.example".to_string());
        assert!(!analytics_enabled_from(custom));
        let forced = |name: &str| (name == "COVE_ANALYTICS").then(|| "YES".to_string());
        assert!(analytics_enabled_from(forced));
        let plain = csp_value(true, false, "");
        assert!(
            plain.contains("https://static.cloudflareinsights.com https://stats.pastesite.com;")
        );
        assert!(plain.contains("https://cloudflareinsights.com https://stats.pastesite.com;"));
        assert!(!plain.contains("upgrade-insecure-requests"));
        let secure = csp_value(false, true, "");
        assert!(!secure.contains("stats.pastesite.com"));
        assert!(secure.ends_with("; upgrade-insecure-requests"));
        let sfu = csp_value(false, false, "https://sfu.example");
        assert!(sfu.contains("https://cloudflareinsights.com https://sfu.example;"));
        assert_eq!(
            sfu_origin("https://sfu.example/path"),
            "https://sfu.example"
        );
        assert_eq!(
            sfu_origin("http://127.0.0.1:7880/"),
            "http://127.0.0.1:7880"
        );
        assert_eq!(sfu_origin("javascript:alert(1)"), "");
        assert_eq!(sfu_origin(""), "");
    }

    #[test]
    fn origin_and_header_helpers_match_node() {
        assert!(origin_allowed(
            "http://chat.example.test",
            "chat.example.test",
            ""
        ));
        assert!(origin_allowed(
            "https://chat.example.test:8443",
            "chat.example.test:8443",
            ""
        ));
        assert!(origin_allowed(
            "https://chat.example.test",
            "other.test",
            "https://chat.example.test"
        ));
        assert!(!origin_allowed("not a url", "chat.example.test", ""));
        assert!(!origin_allowed(
            "https://evil.test",
            "chat.example.test",
            ""
        ));
        assert!(origin_allowed("http://[::1]:8080", "[::1]:8080", ""));
        assert!(is_api_path("/api"));
        assert!(is_api_path("/api/status"));
        assert!(!is_api_path("/apiary"));
        assert!(!is_api_path("/"));
        assert!(upload_path("/api/media"));
        assert!(upload_path("/api/media/"));
        assert!(upload_path("/api/bot/media"));
        assert!(!upload_path("/api/media/abc"));
        let mut headers = HeaderMap::new();
        headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json; charset=utf-8"),
        );
        assert!(is_json_content_type(&headers));
        headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/activity+json; charset=utf-8"),
        );
        assert!(!is_json_content_type(&headers));
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain"));
        assert!(!is_json_content_type(&headers));
    }

    #[test]
    fn compressed_bodies_are_read_with_limits() {
        let payload = br#"{"username":"ada"}"#;
        let mut gz = GzEncoder::new(Vec::new(), Compression::default());
        gz.write_all(payload).expect("gzip write");
        let gz = gz.finish().expect("gzip finish");
        let mut headers = HeaderMap::new();
        headers.insert(header::CONTENT_ENCODING, HeaderValue::from_static("GZip"));
        assert_eq!(decode_body(&headers, &gz, 1024).unwrap(), payload);
        assert_eq!(decode_body(&headers, &gz, 4), Err(DecodeError::TooLarge));
        let mut zl = ZlibEncoder::new(Vec::new(), Compression::default());
        zl.write_all(payload).expect("deflate write");
        let zl = zl.finish().expect("deflate finish");
        headers.insert(
            header::CONTENT_ENCODING,
            HeaderValue::from_static("deflate"),
        );
        assert_eq!(decode_body(&headers, &zl, 1024).unwrap(), payload);
        headers.insert(header::CONTENT_ENCODING, HeaderValue::from_static("br"));
        assert_eq!(
            decode_body(&headers, payload, 1024),
            Err(DecodeError::Unsupported)
        );
        headers.insert(
            header::CONTENT_ENCODING,
            HeaderValue::from_static("identity"),
        );
        assert_eq!(
            decode_body(&headers, &[0u8; 10], 4),
            Err(DecodeError::TooLarge)
        );
        assert_eq!(
            decode_body(&headers, b"not gzip", 1024).unwrap(),
            b"not gzip"
        );
    }

    async fn echo(body: Bytes) -> Bytes {
        body
    }

    fn json_app() -> Router {
        Router::new()
            .route("/api/echo", post(echo))
            .layer(axum::middleware::from_fn(api_json_body))
    }

    async fn json_post(headers: &[(&str, &str)], body: Vec<u8>) -> (StatusCode, Vec<u8>) {
        let mut builder = Request::builder().method("POST").uri("/api/echo");
        for (name, value) in headers {
            builder = builder.header(*name, *value);
        }
        let response = json_app()
            .oneshot(builder.body(Body::from(body)).unwrap())
            .await
            .expect("response");
        let status = response.status();
        let body = response
            .into_body()
            .collect()
            .await
            .expect("body")
            .to_bytes()
            .to_vec();
        (status, body)
    }

    #[tokio::test]
    async fn json_middleware_matches_express_rules() {
        let payload = br#"{"username":"ada"}"#;
        let mut gz = GzEncoder::new(Vec::new(), Compression::default());
        gz.write_all(payload).expect("gzip write");
        let gz = gz.finish().expect("gzip finish");
        let (status, body) = json_post(
            &[
                ("content-type", "application/json"),
                ("content-encoding", "gzip"),
            ],
            gz,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, payload);

        let (status, body) = json_post(&[("content-type", "text/plain")], b"hello".to_vec()).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, b"{}");

        let (status, body) = json_post(
            &[("content-type", "application/activity+json")],
            b"{bad".to_vec(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, b"{}");

        let (status, body) = json_post(&[], b"".to_vec()).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, b"{}");

        let (status, body) = json_post(
            &[("content-type", "application/json")],
            b"\"text\"".to_vec(),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(String::from_utf8_lossy(&body).contains("Bad request."));

        let (status, body) =
            json_post(&[("content-type", "application/json")], b"{bad".to_vec()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(String::from_utf8_lossy(&body).contains("Bad request."));

        let big = format!("{{\"a\":\"{}\"}}", "x".repeat(JSON_LIMIT));
        let (status, body) =
            json_post(&[("content-type", "application/json")], big.into_bytes()).await;
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
        assert!(String::from_utf8_lossy(&body).contains("That request is too large."));
    }

    #[tokio::test]
    async fn oauth_token_form_body_becomes_json() {
        let app = Router::new()
            .route("/api/oauth2/token", post(echo))
            .layer(axum::middleware::from_fn(api_json_body));
        let response = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/oauth2/token")
                    .header("content-type", "application/x-www-form-urlencoded")
                    .body(Body::from(
                        "client_id=abc&client_secret=def&grant_type=authorization_code&scope=read&scope=write&empty=",
                    ))
                    .unwrap(),
            )
            .await
            .expect("response");
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = response
            .into_body()
            .collect()
            .await
            .expect("body")
            .to_bytes();
        let value: serde_json::Value = serde_json::from_slice(&bytes).expect("JSON body");
        assert_eq!(value["client_id"], "abc");
        assert_eq!(value["client_secret"], "def");
        assert_eq!(value["grant_type"], "authorization_code");
        assert_eq!(value["scope"], serde_json::json!(["read", "write"]));
        assert_eq!(value["empty"], "");
    }

    #[tokio::test]
    async fn stripe_webhook_keeps_raw_body_and_skips_origin_guard() {
        let app = Router::new()
            .route("/api/stripe/webhook", post(echo))
            .layer(axum::middleware::from_fn(api_json_body))
            .layer(axum::middleware::from_fn(origin_guard));
        let raw = b"{not json raw stripe bytes";
        let response = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/stripe/webhook")
                    .header("content-type", "application/json")
                    .header("origin", "https://evil.example")
                    .body(Body::from(raw.to_vec()))
                    .unwrap(),
            )
            .await
            .expect("response");
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = response
            .into_body()
            .collect()
            .await
            .expect("body")
            .to_bytes();
        assert_eq!(bytes.as_ref(), raw);
    }
}
