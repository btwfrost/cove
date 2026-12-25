//! Safe link previews and the same-origin picture proxy, ported from Node
//! `routes/linkPreview.mjs` and `linkPreview.mjs`.
//!
//! The URL and every redirect hop are validated before a connection opens:
//! only http/https, standard ports, no credentials, no local names or private
//! addresses. DNS answers are checked and pinned for the request. Bodies are
//! capped while streaming, as Node does, and requests time out.

use crate::access::signed_user;
use crate::auth::{error, sha256_hex, take_rate_limit, truncate_utf16};
use crate::media::query_value;
use crate::util::{js_len, js_trim, js_whitespace};
use crate::{now_ms, AppState};
use axum::extract::{RawQuery, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use reqwest::redirect::Policy;
use reqwest::Client;
use serde_json::{json, Value};
use sqlx::{PgPool, Row};
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::OnceLock;
use std::time::Duration;
use tokio::sync::watch;
use url::{Host, Url};

const MAX_URL: usize = 2048;
const MAX_HTML: usize = 256 * 1024;
const MAX_IMAGE: usize = 2 * 1024 * 1024;
const TIMEOUT_MS: u64 = 4500;
const MAX_REDIRECTS: usize = 3;
const PREVIEW_TTL: i64 = 24 * 60 * 60 * 1000;
const FAIL_TTL: i64 = 10 * 60 * 1000;

fn is_private_v4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    a == 0
        || a == 10
        || a == 127
        || a >= 224
        || (a == 100 && (64..=127).contains(&b))
        || (a == 169 && b == 254)
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 168)
        || (a == 192 && b == 0 && (c == 0 || c == 2))
        || (a == 192 && b == 88 && c == 99)
        || (a == 198 && (b == 18 || b == 19))
        || (a == 198 && b == 51 && c == 100)
        || (a == 203 && b == 0 && c == 113)
}

fn is_private_v6(ip: Ipv6Addr) -> bool {
    if ip.is_unspecified() || ip.is_loopback() {
        return true;
    }
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_private_v4(v4);
    }
    let segments = ip.segments();
    let first = segments[0];
    if segments[..6] == [0, 0, 0, 0, 0, 0] {
        // IPv4-compatible and unspecified/loopback range (::/96).
        return true;
    }
    if (first & 0xfe00) == 0xfc00 {
        return true;
    }
    if (first & 0xffc0) == 0xfe80 || (first & 0xffc0) == 0xfec0 {
        return true;
    }
    if (first & 0xff00) == 0xff00 {
        return true;
    }
    if first == 0x2002 {
        // 6to4 can embed private IPv4 addresses in the next 32 bits.
        return true;
    }
    if (first == 0x2001 && (segments[1] == 0 || segments[1] == 0x0db8))
        || (first == 0x0064 && segments[1] == 0xff9b)
    {
        return true;
    }
    false
}

/// Node `isPrivateAddress`: true for an address a server must never reach.
pub(crate) fn is_private_address(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_private_v4(v4),
        IpAddr::V6(v6) => is_private_v6(v6),
    }
}

fn private_error() -> &'static str {
    "That link points to a private address."
}

/// Node `validatePreviewUrl`: validates and normalizes one web address.
pub(crate) fn validate_preview_url(input: &str) -> Result<Url, &'static str> {
    let raw = js_trim(input);
    if js_len(raw) < 8 || js_len(raw) > MAX_URL {
        return Err("That link is too long or too short.");
    }
    if raw
        .chars()
        .any(|ch| (ch as u32) <= 0x1f || ch as u32 == 0x7f || js_whitespace(ch))
    {
        return Err("That link is not valid.");
    }
    let mut url = Url::parse(raw).map_err(|_| "That link is not valid.")?;
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err("Only web links can be previewed.");
    }
    if !url.username().is_empty() || url.password().is_some_and(|value| !value.is_empty()) {
        return Err("Links with a sign-in cannot be previewed.");
    }
    if url.port().is_some() {
        return Err("Only standard web ports are allowed.");
    }
    match url.host() {
        None => return Err("That link is not valid."),
        Some(Host::Domain(domain)) => {
            let host = domain.to_ascii_lowercase();
            if host.is_empty() || js_len(&host) > 253 {
                return Err("That link is not valid.");
            }
            if host == "localhost"
                || host.ends_with(".localhost")
                || host.ends_with(".local")
                || host.ends_with(".internal")
                || host.ends_with(".home.arpa")
                || host.ends_with(".lan")
            {
                return Err(private_error());
            }
            if !host.contains('.') {
                return Err("Use a public web address.");
            }
        }
        Some(Host::Ipv4(ip)) => {
            if is_private_v4(ip) {
                return Err(private_error());
            }
        }
        Some(Host::Ipv6(ip)) => {
            if is_private_v6(ip) {
                return Err(private_error());
            }
        }
    }
    url.set_fragment(None);
    if js_len(url.as_str()) > MAX_URL {
        return Err("That link is too long.");
    }
    Ok(url)
}

/// Resolves a host and refuses when any answer is private. Returns the pinned
/// socket address for the request.
async fn public_lookup(url: &Url) -> Result<SocketAddr, String> {
    let port = url.port_or_known_default().unwrap_or(80);
    match url.host() {
        Some(Host::Ipv4(ip)) => {
            if is_private_v4(ip) {
                return Err("private address".to_string());
            }
            Ok(SocketAddr::new(IpAddr::V4(ip), port))
        }
        Some(Host::Ipv6(ip)) => {
            if is_private_v6(ip) {
                return Err("private address".to_string());
            }
            Ok(SocketAddr::new(IpAddr::V6(ip), port))
        }
        Some(Host::Domain(domain)) => {
            let lookup = tokio::net::lookup_host((domain, port));
            let records = match tokio::time::timeout(Duration::from_millis(2500), lookup).await {
                Ok(Ok(records)) => records.collect::<Vec<SocketAddr>>(),
                _ => return Err("lookup failed".to_string()),
            };
            if records.is_empty() {
                return Err("no address".to_string());
            }
            for record in &records {
                if is_private_address(record.ip()) {
                    return Err("private address".to_string());
                }
            }
            Ok(records[0])
        }
        None => Err("no address".to_string()),
    }
}

enum OnceResult {
    Redirect(String),
    Body {
        buffer: Vec<u8>,
        content_type: String,
    },
}

async fn request_once(
    url: &Url,
    pinned: SocketAddr,
    max_bytes: usize,
    timeout_ms: u64,
) -> Result<OnceResult, String> {
    let mut builder = Client::builder()
        .redirect(Policy::none())
        .no_proxy()
        .timeout(Duration::from_millis(timeout_ms));
    if let Some(Host::Domain(domain)) = url.host() {
        builder = builder.resolve(domain, pinned);
    }
    let client = builder
        .build()
        .map_err(|error| format!("client: {error}"))?;
    let mut response = client
        .get(url.as_str())
        .header("Accept", "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5")
        .header("Accept-Encoding", "identity")
        .header("User-Agent", "CoveLinkPreview/1.0")
        .send()
        .await
        .map_err(|error| format!("request: {error}"))?;
    let status = response.status().as_u16();
    if matches!(status, 301 | 302 | 303 | 307 | 308) {
        let location = response
            .headers()
            .get(header::LOCATION)
            .and_then(|value| value.to_str().ok())
            .unwrap_or("")
            .to_string();
        if location.is_empty() {
            return Err("redirect without location".to_string());
        }
        return Ok(OnceResult::Redirect(location));
    }
    if !(200..300).contains(&status) {
        return Err(format!("status {status}"));
    }
    let content_type = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_string();
    if let Some(length) = response.content_length() {
        if length > max_bytes as u64 {
            return Err("body too large".to_string());
        }
    }
    let mut buffer: Vec<u8> = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| format!("body: {error}"))?
    {
        if buffer.len().saturating_add(chunk.len()) > max_bytes {
            return Err("body too large".to_string());
        }
        buffer.extend_from_slice(&chunk);
    }
    Ok(OnceResult::Body {
        buffer,
        content_type,
    })
}

struct Fetched {
    buffer: Vec<u8>,
    content_type: String,
    final_url: String,
}

#[derive(Clone, Copy)]
enum ContentKind {
    Html,
    Image,
}

fn is_whitespace_byte(byte: u8) -> bool {
    matches!(byte, b' ' | b'\t' | b'\n' | b'\r' | 0x0c)
}

fn content_type_matches(value: &str, kind: ContentKind) -> bool {
    let lower = value.to_ascii_lowercase();
    let rest = match kind {
        ContentKind::Html => lower
            .strip_prefix("text/html")
            .or_else(|| lower.strip_prefix("application/xhtml+xml")),
        ContentKind::Image => {
            let Some(rest) = lower.strip_prefix("image/") else {
                return false;
            };
            let subtype_end = rest
                .find(|ch: char| ch.is_ascii_whitespace() || ch == ';')
                .unwrap_or(rest.len());
            let subtype = &rest[..subtype_end];
            if !matches!(subtype, "png" | "jpeg" | "jpg" | "gif" | "webp" | "avif") {
                return false;
            }
            Some(&rest[subtype_end..])
        }
    };
    let Some(rest) = rest else {
        return false;
    };
    if rest.is_empty() {
        return true;
    }
    rest.trim_start_matches(js_whitespace).starts_with(';')
}

async fn fetch_safe(
    input: &str,
    max_bytes: usize,
    timeout_ms: u64,
    redirects: usize,
    kind: Option<ContentKind>,
) -> Result<Fetched, String> {
    let mut url = validate_preview_url(input).map_err(str::to_string)?;
    for hop in 0..=redirects {
        let checked = validate_preview_url(url.as_str()).map_err(str::to_string)?;
        url = checked;
        let pinned = public_lookup(&url).await?;
        let response = request_once(&url, pinned, max_bytes, timeout_ms).await?;
        match response {
            OnceResult::Redirect(location) => {
                if hop == redirects {
                    return Err("too many redirects".to_string());
                }
                let joined = url
                    .join(&location)
                    .map_err(|_| "bad redirect".to_string())?;
                url = validate_preview_url(joined.as_str()).map_err(str::to_string)?;
            }
            OnceResult::Body {
                buffer,
                content_type,
            } => {
                if let Some(kind) = kind {
                    if !content_type_matches(&content_type, kind) {
                        return Err("unexpected content type".to_string());
                    }
                }
                return Ok(Fetched {
                    buffer,
                    content_type,
                    final_url: url.to_string(),
                });
            }
        }
    }
    Err("too many redirects".to_string())
}

/// Node `decodeEntities`: named and numeric HTML entities.
pub(crate) fn decode_entities(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut index = 0usize;
    while index < bytes.len() {
        if bytes[index] != b'&' {
            let ch = text[index..].chars().next().unwrap_or('\0');
            out.push(ch);
            index += ch.len_utf8();
            continue;
        }
        let start = index + 1;
        let mut cursor = start;
        if cursor < bytes.len() && bytes[cursor] == b'#' {
            cursor += 1;
            if cursor < bytes.len() && (bytes[cursor] == b'x' || bytes[cursor] == b'X') {
                cursor += 1;
                let digits_start = cursor;
                while cursor < bytes.len() && bytes[cursor].is_ascii_hexdigit() {
                    cursor += 1;
                }
                if cursor > digits_start && cursor < bytes.len() && bytes[cursor] == b';' {
                    let digits = &text[digits_start..cursor];
                    if let Ok(code) = i64::from_str_radix(digits, 16) {
                        if (1..=0x10ffff).contains(&code) {
                            if let Some(ch) = char::from_u32(code as u32) {
                                out.push(ch);
                                index = cursor + 1;
                                continue;
                            }
                        }
                    }
                    out.push_str(&text[index..=cursor]);
                    index = cursor + 1;
                    continue;
                }
            } else {
                let digits_start = cursor;
                while cursor < bytes.len() && bytes[cursor].is_ascii_alphanumeric() {
                    cursor += 1;
                }
                if cursor > digits_start && cursor < bytes.len() && bytes[cursor] == b';' {
                    let raw = &text[digits_start..cursor];
                    let numeric: String = raw.chars().take_while(char::is_ascii_digit).collect();
                    if let Ok(code) = numeric.parse::<i64>() {
                        if (1..=0x10ffff).contains(&code) {
                            if let Some(ch) = char::from_u32(code as u32) {
                                out.push(ch);
                                index = cursor + 1;
                                continue;
                            }
                        }
                    }
                    out.push_str(&text[index..=cursor]);
                    index = cursor + 1;
                    continue;
                }
            }
        } else {
            let letters_start = cursor;
            while cursor < bytes.len() && bytes[cursor].is_ascii_alphabetic() {
                cursor += 1;
            }
            if cursor > letters_start && cursor < bytes.len() && bytes[cursor] == b';' {
                let name = text[letters_start..cursor].to_ascii_lowercase();
                let named = match name.as_str() {
                    "amp" => Some('&'),
                    "lt" => Some('<'),
                    "gt" => Some('>'),
                    "quot" => Some('"'),
                    "apos" => Some('\''),
                    "nbsp" => Some(' '),
                    "ndash" => Some('–'),
                    "mdash" => Some('—'),
                    "hellip" => Some('…'),
                    _ => None,
                };
                if let Some(ch) = named {
                    out.push(ch);
                    index = cursor + 1;
                    continue;
                }
                out.push_str(&text[index..=cursor]);
                index = cursor + 1;
                continue;
            }
        }
        out.push('&');
        index += 1;
    }
    out
}

/// Node `metaText`: strip tags, collapse whitespace, trim and cap.
fn meta_text(value: &str, max: usize) -> String {
    let decoded = decode_entities(value);
    let mut stripped = String::with_capacity(decoded.len());
    let mut index = 0usize;
    while index < decoded.len() {
        let Some(rest) = decoded.get(index..) else {
            break;
        };
        let ch = rest.chars().next().unwrap_or('\0');
        if ch == '<' && rest.contains('>') {
            let close = rest.find('>').unwrap_or(0);
            stripped.push(' ');
            index += close + 1;
            continue;
        }
        stripped.push(ch);
        index += ch.len_utf8();
    }
    let mut collapsed = String::with_capacity(stripped.len());
    let mut pending_space = false;
    for ch in stripped.chars() {
        if js_whitespace(ch) {
            pending_space = true;
            continue;
        }
        if pending_space && !collapsed.is_empty() {
            collapsed.push(' ');
        }
        pending_space = false;
        collapsed.push(ch);
    }
    let trimmed = js_trim(&collapsed);
    truncate_utf16(trimmed, max)
}

fn is_attr_name_start(byte: u8) -> bool {
    byte.is_ascii_alphabetic() || byte == b'_' || byte == b':'
}

fn is_attr_name_char(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b':' | b'-' | b'.')
}

fn parse_meta_attrs(tag: &str) -> HashMap<String, String> {
    let bytes = tag.as_bytes();
    let len = bytes.len();
    let mut attrs = HashMap::new();
    let mut index = 0usize;
    while index < len {
        if !is_attr_name_start(bytes[index]) {
            index += 1;
            continue;
        }
        let name_start = index;
        index += 1;
        while index < len && is_attr_name_char(bytes[index]) {
            index += 1;
        }
        let name = tag[name_start..index].to_ascii_lowercase();
        let name_end = index;
        while index < len && is_whitespace_byte(bytes[index]) {
            index += 1;
        }
        if index >= len || bytes[index] != b'=' {
            index = name_end;
            continue;
        }
        index += 1;
        while index < len && is_whitespace_byte(bytes[index]) {
            index += 1;
        }
        if index >= len {
            break;
        }
        let value: String;
        if bytes[index] == b'"' || bytes[index] == b'\'' {
            let quote = bytes[index];
            index += 1;
            let value_start = index;
            while index < len && bytes[index] != quote {
                index += 1;
            }
            if index >= len {
                break;
            }
            value = tag[value_start..index].to_string();
            index += 1;
        } else {
            let value_start = index;
            while index < len
                && !is_whitespace_byte(bytes[index])
                && !matches!(bytes[index], b'"' | b'\'' | b'>')
            {
                index += 1;
            }
            value = tag[value_start..index].to_string();
        }
        attrs.insert(name, value);
    }
    attrs
}

fn find_title(source: &str, lower: &[u8]) -> String {
    let mut from = 0usize;
    while let Some(offset) = find_bytes(lower, b"<title", from) {
        let after = offset + 6;
        let Some(gt) = lower[after..].iter().position(|byte| *byte == b'>') else {
            return String::new();
        };
        let content_start = after + gt + 1;
        let Some(close) = find_bytes(lower, b"</title>", content_start) else {
            from = after;
            continue;
        };
        return source
            .get(content_start..close)
            .unwrap_or_default()
            .to_string();
    }
    String::new()
}

fn find_bytes(haystack: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    if from > haystack.len() || needle.is_empty() {
        return None;
    }
    haystack[from..]
        .windows(needle.len())
        .position(|window| window == needle)
        .map(|offset| from + offset)
}

/// Node `parseMetadata`: title, description, site name and one safe image URL.
pub(crate) fn parse_metadata(html: &str, base_url: &str) -> Option<Value> {
    let source = truncate_utf16(html, MAX_HTML);
    let lower: Vec<u8> = source
        .bytes()
        .map(|byte| byte.to_ascii_lowercase())
        .collect();
    let mut metas: HashMap<String, String> = HashMap::new();
    let mut from = 0usize;
    while let Some(offset) = find_bytes(&lower, b"<meta", from) {
        let after = offset + 5;
        let boundary = lower
            .get(after)
            .is_none_or(|byte| !byte.is_ascii_alphanumeric() && *byte != b'_');
        if !boundary {
            from = after;
            continue;
        }
        let Some(gt) = lower[after..].iter().position(|byte| *byte == b'>') else {
            break;
        };
        let tag_end = after + gt + 1;
        let tag = &source[offset..tag_end];
        let attrs = parse_meta_attrs(tag);
        let property = attrs.get("property").filter(|value| !value.is_empty());
        let name = attrs.get("name").filter(|value| !value.is_empty());
        let key = property
            .or(name)
            .map(|value| value.to_lowercase())
            .unwrap_or_default();
        if let Some(content) = attrs.get("content").filter(|value| !value.is_empty()) {
            if !key.is_empty() && !metas.contains_key(&key) {
                metas.insert(key, content.clone());
            }
        }
        from = tag_end;
    }
    let title_tag = find_title(&source, &lower);
    let pick = |keys: &[&str]| -> String {
        for key in keys {
            if let Some(value) = metas.get(*key) {
                if !js_trim(value).is_empty() {
                    return value.clone();
                }
            }
        }
        String::new()
    };
    let title_source = {
        let picked = pick(&["og:title", "twitter:title"]);
        if picked.is_empty() {
            title_tag
        } else {
            picked
        }
    };
    let title = meta_text(&title_source, 160);
    let description = meta_text(
        &pick(&["og:description", "twitter:description", "description"]),
        300,
    );
    let hostname = Url::parse(base_url)
        .ok()
        .and_then(|url| url.host_str().map(str::to_string))
        .map(|host| {
            let lower = host.to_ascii_lowercase();
            lower
                .strip_prefix("www.")
                .map(str::to_string)
                .unwrap_or(lower)
        })
        .unwrap_or_default();
    let site_source = {
        let picked = pick(&["og:site_name", "application-name"]);
        if picked.is_empty() {
            hostname
        } else {
            picked
        }
    };
    let site_name = meta_text(&site_source, 80);
    let image_url = {
        let raw = pick(&[
            "og:image",
            "og:image:url",
            "twitter:image",
            "twitter:image:src",
        ]);
        if raw.is_empty() {
            None
        } else {
            let decoded = decode_entities(&raw);
            Url::parse(base_url)
                .ok()
                .and_then(|base| base.join(&decoded).ok())
                .and_then(|resolved| validate_preview_url(resolved.as_str()).ok())
                .map(|url| url.to_string())
        }
    };
    if title.is_empty() && description.is_empty() {
        return None;
    }
    Some(json!({
        "title": if title.is_empty() { Value::Null } else { Value::String(title) },
        "description": if description.is_empty() { Value::Null } else { Value::String(description) },
        "siteName": if site_name.is_empty() { Value::Null } else { Value::String(site_name) },
        "imageUrl": image_url.map(Value::String).unwrap_or(Value::Null),
    }))
}

#[derive(Clone)]
pub(crate) struct Preview {
    title: Option<String>,
    description: Option<String>,
    site_name: Option<String>,
    image_url: Option<String>,
}

impl Preview {
    fn to_value(&self) -> Value {
        json!({
            "title": self.title,
            "description": self.description,
            "siteName": self.site_name,
            "imageUrl": self.image_url,
        })
    }
}

fn preview_from_row(row: &sqlx::postgres::PgRow) -> Option<Preview> {
    let ok: bool = row.try_get("ok").unwrap_or(false);
    if !ok {
        return None;
    }
    Some(Preview {
        title: row.try_get("title").ok().flatten(),
        description: row.try_get("description").ok().flatten(),
        site_name: row.try_get("site_name").ok().flatten(),
        image_url: row.try_get("image_url").ok().flatten(),
    })
}

async fn fetch_metadata(url: &str) -> Result<Option<Value>, String> {
    let fetched = fetch_safe(
        url,
        MAX_HTML,
        TIMEOUT_MS,
        MAX_REDIRECTS,
        Some(ContentKind::Html),
    )
    .await?;
    let html = String::from_utf8_lossy(&fetched.buffer);
    Ok(parse_metadata(&html, &fetched.final_url))
}

fn meta_preview(meta: Option<Value>) -> Option<Preview> {
    let meta = meta?;
    Some(Preview {
        title: meta
            .get("title")
            .and_then(Value::as_str)
            .map(str::to_string),
        description: meta
            .get("description")
            .and_then(Value::as_str)
            .map(str::to_string),
        site_name: meta
            .get("siteName")
            .and_then(Value::as_str)
            .map(str::to_string),
        image_url: meta
            .get("imageUrl")
            .and_then(Value::as_str)
            .map(str::to_string),
    })
}

#[derive(Clone)]
enum FetchState {
    Pending,
    Done(Option<Value>),
}

type InflightMap = HashMap<String, watch::Receiver<FetchState>>;

static INFLIGHT: OnceLock<tokio::sync::Mutex<InflightMap>> = OnceLock::new();

fn inflight() -> &'static tokio::sync::Mutex<InflightMap> {
    INFLIGHT.get_or_init(|| tokio::sync::Mutex::new(HashMap::new()))
}

/// Node `previewForUrl`: cached or freshly fetched preview for one link.
/// `Err` carries the Node 400 validation message.
pub(crate) async fn preview_for_url(
    input: &str,
    pool: &PgPool,
    now: u64,
) -> Result<Option<Value>, &'static str> {
    let checked = validate_preview_url(input)?;
    let url = checked.to_string();
    let hash = sha256_hex(&url);
    let existing = sqlx::query(
        "SELECT title, description, site_name, image_url, ok, fetched_at
           FROM link_previews WHERE url_hash = $1",
    )
    .bind(&hash)
    .fetch_optional(pool)
    .await
    .ok()
    .flatten();
    if let Some(row) = &existing {
        let fetched_at: i64 = row.try_get("fetched_at").unwrap_or(0);
        let ok: bool = row.try_get("ok").unwrap_or(false);
        let age = now as i64 - fetched_at;
        if age < if ok { PREVIEW_TTL } else { FAIL_TTL } {
            return Ok(preview_from_row(row).map(|preview| preview.to_value()));
        }
    }

    let receiver;
    let mut sender = None;
    {
        let mut map = inflight().lock().await;
        if let Some(running) = map.get(&hash) {
            receiver = running.clone();
        } else {
            let (tx, rx) = watch::channel(FetchState::Pending);
            map.insert(hash.clone(), rx.clone());
            receiver = rx;
            sender = Some(tx);
        }
    }
    if let Some(tx) = sender {
        let pool = pool.clone();
        let url = url.clone();
        let hash = hash.clone();
        tokio::spawn(async move {
            let meta = fetch_metadata(&url).await.unwrap_or(None);
            let ok = meta.is_some();
            let preview = meta_preview(meta.clone());
            let (title, description, site_name, image_url) = match preview {
                Some(preview) => (
                    preview.title,
                    preview.description,
                    preview.site_name,
                    preview.image_url,
                ),
                None => (None, None, None, None),
            };
            let _ = sqlx::query(
                "INSERT INTO link_previews (url_hash, title, description, site_name, image_url, ok, fetched_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7)
                 ON CONFLICT (url_hash) DO UPDATE SET
                   title = EXCLUDED.title, description = EXCLUDED.description,
                   site_name = EXCLUDED.site_name, image_url = EXCLUDED.image_url,
                   ok = EXCLUDED.ok, fetched_at = EXCLUDED.fetched_at",
            )
            .bind(&hash)
            .bind(title)
            .bind(description)
            .bind(site_name)
            .bind(image_url)
            .bind(ok)
            .bind(now_ms() as i64)
            .execute(&pool)
            .await;
            let _ = tx.send(FetchState::Done(meta));
            let mut map = inflight().lock().await;
            map.remove(&hash);
        });
    }
    let mut receiver = receiver;
    loop {
        let state = receiver.borrow().clone();
        match state {
            FetchState::Done(meta) => return Ok(meta),
            FetchState::Pending => {}
        }
        if receiver.changed().await.is_err() {
            if let FetchState::Done(meta) = receiver.borrow().clone() {
                return Ok(meta);
            }
            return Ok(None);
        }
    }
}

struct ImageResult {
    buffer: Vec<u8>,
    content_type: String,
}

/// Node `fetchPreviewImage`: proxy only pictures a fresh preview points at.
async fn fetch_preview_image(input: &str, pool: &PgPool, now: u64) -> Option<ImageResult> {
    let checked = validate_preview_url(input).ok()?;
    let url = checked.to_string();
    let row: Option<i32> = sqlx::query_scalar(
        "SELECT 1 FROM link_previews
          WHERE image_url = $1 AND ok = TRUE AND fetched_at > $2 LIMIT 1",
    )
    .bind(&url)
    .bind(now as i64 - PREVIEW_TTL)
    .fetch_optional(pool)
    .await
    .ok()
    .flatten();
    row?;
    let fetched = fetch_safe(&url, MAX_IMAGE, 5000, 2, Some(ContentKind::Image))
        .await
        .ok()?;
    let content_type = fetched
        .content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if !matches!(
        content_type.as_str(),
        "image/png" | "image/jpeg" | "image/jpg" | "image/gif" | "image/webp" | "image/avif"
    ) || fetched.buffer.is_empty()
    {
        return None;
    }
    Some(ImageResult {
        buffer: fetched.buffer,
        content_type,
    })
}

/// GET `/api/link-preview`.
pub(crate) async fn link_preview(
    State(state): State<AppState>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let now = now_ms();
    if !take_rate_limit(&format!("link-preview:{user_id}"), 60, 60_000, now) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let query = query.unwrap_or_default();
    let raw = query_value(&query, "url").unwrap_or_default();
    if raw.is_empty() {
        return error(StatusCode::BAD_REQUEST, "Pick a link.");
    }
    if js_len(&raw) > MAX_URL {
        return error(StatusCode::BAD_REQUEST, "That link is too long.");
    }
    match preview_for_url(&raw, &pool, now).await {
        Ok(preview) => {
            let mut response = Json(json!({
                "preview": preview.unwrap_or(Value::Null),
            }))
            .into_response();
            response.headers_mut().insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static("private, max-age=300"),
            );
            response
        }
        Err(message) => error(StatusCode::BAD_REQUEST, message),
    }
}

/// GET `/api/link-preview/image`.
pub(crate) async fn link_preview_image(
    State(state): State<AppState>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Response {
    let (pool, user_id) = match signed_user(&state, &headers).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    let now = now_ms();
    if !take_rate_limit(&format!("link-preview-img:{user_id}"), 180, 60_000, now) {
        return error(StatusCode::TOO_MANY_REQUESTS, "Slow down a moment.");
    }
    let query = query.unwrap_or_default();
    let raw = query_value(&query, "url").unwrap_or_default();
    if raw.is_empty() || js_len(&raw) > MAX_URL {
        return error(StatusCode::NOT_FOUND, "Picture not available.");
    }
    let Some(result) = fetch_preview_image(&raw, &pool, now).await else {
        return error(StatusCode::NOT_FOUND, "Picture not available.");
    };
    let mut out = HeaderMap::new();
    if let Ok(value) = HeaderValue::from_str(&result.content_type) {
        out.insert(header::CONTENT_TYPE, value);
    }
    if let Ok(value) = HeaderValue::from_str(&result.buffer.len().to_string()) {
        out.insert(header::CONTENT_LENGTH, value);
    }
    out.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=1800"),
    );
    out.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    (StatusCode::OK, out, result.buffer).into_response()
}

pub(crate) fn routes() -> axum::Router<AppState> {
    use axum::routing::get;
    axum::Router::new()
        .route("/api/link-preview", get(link_preview))
        .route("/api/link-preview/image", get(link_preview_image))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn validated(input: &str) -> Result<String, &'static str> {
        validate_preview_url(input).map(|url| url.to_string())
    }

    #[test]
    fn private_addresses_match_node() {
        for raw in [
            "0.0.0.0",
            "10.1.2.3",
            "127.0.0.1",
            "100.64.0.1",
            "100.127.255.255",
            "169.254.1.1",
            "172.16.0.1",
            "172.31.255.255",
            "192.168.1.1",
            "192.0.0.1",
            "192.0.2.1",
            "192.88.99.1",
            "198.18.0.1",
            "198.19.1.1",
            "198.51.100.1",
            "203.0.113.1",
            "224.0.0.1",
            "255.255.255.255",
            "::",
            "::1",
            "::ffff:127.0.0.1",
            "::ffff:10.0.0.1",
            "fc00::1",
            "fd12:3456::1",
            "fe80::1",
            "ff02::1",
            "2001:db8::1",
            "64:ff9b::1",
        ] {
            let ip: IpAddr = raw.parse().unwrap();
            assert!(is_private_address(ip), "{raw} must be private");
        }
        for raw in [
            "1.1.1.1",
            "8.8.8.8",
            "100.63.255.255",
            "100.128.0.0",
            "172.15.255.255",
            "172.32.0.0",
            "192.169.0.0",
            "2606:4700:4700::1111",
            "::ffff:8.8.8.8",
        ] {
            let ip: IpAddr = raw.parse().unwrap();
            assert!(!is_private_address(ip), "{raw} must be public");
        }
    }

    #[test]
    fn validate_url_matches_node_rules() {
        assert_eq!(validated("hi"), Err("That link is too long or too short."));
        assert_eq!(
            validated("ftp://example.com/file"),
            Err("Only web links can be previewed.")
        );
        assert_eq!(
            validated("file:///etc/passwd"),
            Err("Only web links can be previewed.")
        );
        assert_eq!(
            validated("https://user:pass@example.com/"),
            Err("Links with a sign-in cannot be previewed.")
        );
        assert_eq!(
            validated("http://example.com:8080/"),
            Err("Only standard web ports are allowed.")
        );
        assert_eq!(
            validated("http://localhost/"),
            Err("That link points to a private address.")
        );
        assert_eq!(
            validated("http://foo.localhost/"),
            Err("That link points to a private address.")
        );
        assert_eq!(
            validated("http://printer.local/"),
            Err("That link points to a private address.")
        );
        assert_eq!(
            validated("http://service.internal/"),
            Err("That link points to a private address.")
        );
        assert_eq!(
            validated("http://box.home.arpa/"),
            Err("That link points to a private address.")
        );
        assert_eq!(
            validated("http://nas.lan/"),
            Err("That link points to a private address.")
        );
        assert_eq!(
            validated("http://127.0.0.1/"),
            Err("That link points to a private address.")
        );
        assert_eq!(
            validated("http://[::1]/"),
            Err("That link points to a private address.")
        );
        assert_eq!(
            validated("http://intranet/"),
            Err("Use a public web address.")
        );
        assert_eq!(
            validated("not a url at all"),
            Err("That link is not valid.")
        );
        assert_eq!(
            validated("https://example.com/a b"),
            Err("That link is not valid.")
        );
        assert_eq!(
            validated(&format!("https://example.com/{}", "x".repeat(2100))),
            Err("That link is too long or too short.")
        );
        assert_eq!(
            validated("https://Example.COM:443/path?q=1#frag"),
            Ok("https://example.com/path?q=1".to_string())
        );
        assert_eq!(
            validated("http://example.com"),
            Ok("http://example.com/".to_string())
        );
        assert_eq!(
            validated("  https://example.com/x  "),
            Ok("https://example.com/x".to_string())
        );
    }

    #[test]
    fn entities_and_metadata_match_node() {
        assert_eq!(
            decode_entities("Tom &amp; Jerry &#x1F600; &#65; &nbsp;&mdash;&hellip;"),
            "Tom & Jerry 😀 A  —…"
        );
        assert_eq!(decode_entities("&unknown; &amp"), "&unknown; &amp");
        assert_eq!(decode_entities("&lt;b&gt;x&lt;/b&gt;"), "<b>x</b>");

        let html = r#"<!doctype html><html><head>
            <title>  Fallback &amp; title  </title>
            <meta property="og:title" content="  Hello &lt;b&gt;World&lt;/b&gt; &amp; friends ">
            <meta name="description" content="Line one
                line two">
            <meta property="og:site_name" content="Cove">
            <meta property="og:image" content="/img/cover.png">
            <meta property="og:image" content="https://other.example/ignored.png">
        </head></html>"#;
        let meta = parse_metadata(html, "https://www.example.com/page").expect("metadata");
        assert_eq!(meta["title"], "Hello World & friends");
        assert_eq!(meta["description"], "Line one line two");
        assert_eq!(meta["siteName"], "Cove");
        assert_eq!(meta["imageUrl"], "https://www.example.com/img/cover.png");

        let fallback = parse_metadata(
            "<title>Only a title</title><meta name='twitter:title' content=''>",
            "https://example.com/",
        )
        .expect("fallback title");
        assert_eq!(fallback["title"], "Only a title");
        assert_eq!(fallback["description"], Value::Null);
        assert_eq!(fallback["siteName"], "example.com");
        assert_eq!(fallback["imageUrl"], Value::Null);

        let twitter = parse_metadata(
            r#"<meta name="twitter:title" content="Bird"><meta name="twitter:description" content="Short &quot;text&quot;"><meta name="twitter:image" content="http://127.0.0.1/x.png">"#,
            "https://example.com/",
        )
        .expect("twitter card");
        assert_eq!(twitter["title"], "Bird");
        assert_eq!(twitter["description"], "Short \"text\"");
        assert_eq!(twitter["imageUrl"], Value::Null);
        assert!(parse_metadata("<html>nothing</html>", "https://example.com/").is_none());
        let long_title = format!("<title>{}</title>", "a".repeat(300));
        let capped = parse_metadata(&long_title, "https://example.com/").unwrap();
        assert_eq!(capped["title"].as_str().unwrap().len(), 160);
    }

    #[test]
    fn content_types_follow_node_regex() {
        assert!(content_type_matches("text/html", ContentKind::Html));
        assert!(content_type_matches(
            "text/html; charset=utf-8",
            ContentKind::Html
        ));
        assert!(content_type_matches(
            "TEXT/HTML ; charset=utf-8",
            ContentKind::Html
        ));
        assert!(content_type_matches(
            "application/xhtml+xml",
            ContentKind::Html
        ));
        assert!(!content_type_matches("text/plain", ContentKind::Html));
        assert!(!content_type_matches("text/htmlx", ContentKind::Html));
        assert!(!content_type_matches("", ContentKind::Html));
        assert!(content_type_matches("image/png", ContentKind::Image));
        assert!(content_type_matches("image/jpeg; q=1", ContentKind::Image));
        assert!(content_type_matches("IMAGE/WebP", ContentKind::Image));
        assert!(!content_type_matches("image/svg+xml", ContentKind::Image));
        assert!(!content_type_matches("image/pngx", ContentKind::Image));
        assert!(!content_type_matches("text/html", ContentKind::Image));
    }

    #[tokio::test]
    async fn streaming_body_cap_matches_node() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        async fn serve(response: &'static [u8]) -> (Url, SocketAddr) {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
                .await
                .expect("listener");
            let addr = listener.local_addr().expect("addr");
            tokio::spawn(async move {
                if let Ok((mut socket, _)) = listener.accept().await {
                    let mut buf = [0u8; 1024];
                    let _ = socket.read(&mut buf).await;
                    let _ = socket.write_all(response).await;
                }
            });
            (Url::parse("http://example.test/").expect("url"), addr)
        }
        let (url, addr) = serve(
            b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n4\r\ntest\r\n8\r\n12345678\r\n8\r\nabcdefgh\r\n0\r\n\r\n",
        )
        .await;
        let result = request_once(&url, addr, 8, 2000).await;
        assert!(matches!(result, Err(ref message) if message == "body too large"));
        let (url, addr) = serve(
            b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n4\r\ntest\r\n1\r\n!\r\n0\r\n\r\n",
        )
        .await;
        let fetched = request_once(&url, addr, 8, 2000).await.expect("body");
        match fetched {
            OnceResult::Body {
                buffer,
                content_type,
            } => {
                assert_eq!(buffer, b"test!");
                assert_eq!(content_type, "text/html");
            }
            OnceResult::Redirect(_) => panic!("unexpected redirect"),
        }
    }
}
