//! Socket credentials, origin check and visitor address, ported from Node
//! `realtime/requestAuth.mjs`, `auth.mjs` and `client-ip.mjs`.

use axum::http::{HeaderMap, Uri};
use sha2::{Digest, Sha256};
use sqlx::{PgPool, Row};
use std::net::IpAddr;

pub const SESSION_MS: i64 = 30 * 24 * 60 * 60 * 1000;
const TOKEN_MAX: usize = 200;
const BOT_TOKEN_PREFIX: &str = "cove_";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthUser {
    pub id: String,
    pub username: String,
    pub display_name: String,
    pub avatar_color: String,
    pub avatar_url: Option<String>,
    pub status: String,
    pub is_bot: bool,
    pub scopes: Vec<String>,
    pub token: Option<String>,
    pub bot_token_hash: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthError {
    pub code: u16,
    pub reason: &'static str,
}

impl AuthError {
    fn new(code: u16, reason: &'static str) -> Self {
        Self { code, reason }
    }
}

fn valid_token(token: &str) -> bool {
    !token.is_empty()
        && token.len() <= TOKEN_MAX
        && token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'~' | b'-'))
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

/// Reads `cove_session` with the same shape rules and percent decoding as Node.
pub fn cookie_token(headers: &HeaderMap) -> Option<String> {
    for value in headers.get_all(axum::http::header::COOKIE) {
        let Ok(raw) = value.to_str() else {
            continue;
        };
        for part in raw.split(';') {
            let Some((name, value)) = part.split_once('=') else {
                continue;
            };
            if name.trim() == "cove_session" {
                let decoded = decode_cookie_value(value.trim())?;
                return valid_token(&decoded).then_some(decoded);
            }
        }
    }
    None
}

/// `?token=` from the request target, used for bot tokens.
pub fn query_token(uri: &Uri) -> Option<String> {
    url::form_urlencoded::parse(uri.query().unwrap_or("").as_bytes())
        .find(|(key, _)| key == "token")
        .map(|(_, value)| value.into_owned())
        .filter(|value| !value.is_empty())
}

fn bearer_token(headers: &HeaderMap) -> Option<String> {
    let raw = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())?;
    let rest = raw.strip_prefix("Bearer ")?.trim();
    (!rest.is_empty() && !rest.contains(char::is_whitespace)).then(|| rest.to_string())
}

pub fn bot_token_shape(token: &str) -> bool {
    let Some(rest) = token.strip_prefix(BOT_TOKEN_PREFIX) else {
        return false;
    };
    rest.len() >= 30
        && rest
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

pub fn hash_bot_token(token: &str) -> String {
    let digest = Sha256::digest(token.as_bytes());
    let mut out = String::with_capacity(64);
    for byte in digest {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

pub fn suspension_active(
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

/// Node `userByToken`: a live, non-suspended session and its account.
pub async fn user_by_token(
    pool: &PgPool,
    token: &str,
    now: i64,
) -> Result<Option<AuthUser>, sqlx::Error> {
    if token.is_empty() || !valid_token(token) {
        return Ok(None);
    }
    let row = sqlx::query(
        "SELECT u.id, u.username, u.display_name, u.avatar_color, u.status,
                u.avatar_media_id, u.suspended_at, u.suspended_until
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
    let suspended_at: Option<i64> = row.try_get("suspended_at").unwrap_or(None);
    let suspended_until: Option<i64> = row.try_get("suspended_until").unwrap_or(None);
    if suspension_active(suspended_at, suspended_until, now) {
        return Ok(None);
    }
    let _ = sqlx::query(
        "UPDATE sessions SET last_seen_at = $1
          WHERE token = $2 AND last_seen_at < $3",
    )
    .bind(now)
    .bind(token)
    .bind(now - 60_000)
    .execute(pool)
    .await;
    let avatar_media_id: Option<String> = row.try_get("avatar_media_id")?;
    let user = AuthUser {
        id: row.try_get("id")?,
        username: row.try_get("username")?,
        display_name: row.try_get("display_name")?,
        avatar_color: row.try_get("avatar_color")?,
        avatar_url: avatar_media_id
            .filter(|id| !id.is_empty())
            .map(|id| format!("/api/media/{id}")),
        status: row.try_get("status")?,
        is_bot: false,
        scopes: Vec::new(),
        token: Some(token.to_string()),
        bot_token_hash: None,
    };
    Ok(Some(user))
}

/// Node `botFromRequest`: a bot (or OAuth token) with a read scope.
pub async fn bot_by_token(
    pool: &PgPool,
    token: &str,
    now: i64,
) -> Result<Option<AuthUser>, sqlx::Error> {
    if !bot_token_shape(token) {
        return Ok(None);
    }
    let hash = hash_bot_token(token);
    let row = sqlx::query(
        "SELECT u.id, u.username, u.display_name, u.avatar_color, u.status,
                u.avatar_media_id, u.suspended_at, u.suspended_until,
                COALESCE(t.scopes, b.scopes) AS token_scopes,
                owner.suspended_at AS owner_suspended_at,
                owner.suspended_until AS owner_suspended_until
           FROM bots b
           JOIN users u ON u.id = b.user_id
           JOIN users owner ON owner.id = b.owner_id
           LEFT JOIN bot_oauth_tokens t
             ON t.bot_id = b.user_id AND t.token_hash = $1 AND t.expires_at > $2
          WHERE (b.token_hash = $1 OR t.token_hash IS NOT NULL) AND u.is_bot = TRUE",
    )
    .bind(&hash)
    .bind(now)
    .fetch_optional(pool)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let suspended_at: Option<i64> = row.try_get("suspended_at").unwrap_or(None);
    let suspended_until: Option<i64> = row.try_get("suspended_until").unwrap_or(None);
    let owner_suspended_at: Option<i64> = row.try_get("owner_suspended_at").unwrap_or(None);
    let owner_suspended_until: Option<i64> = row.try_get("owner_suspended_until").unwrap_or(None);
    if suspension_active(suspended_at, suspended_until, now)
        || suspension_active(owner_suspended_at, owner_suspended_until, now)
    {
        return Ok(None);
    }
    let scopes_raw: Option<String> = row.try_get("token_scopes").unwrap_or(None);
    let mut scopes: Vec<String> = scopes_raw
        .unwrap_or_else(|| "read,write".to_string())
        .split(',')
        .map(|one| one.trim().to_string())
        .filter(|one| one == "read" || one == "write")
        .collect();
    if scopes.is_empty() {
        scopes = vec!["read".to_string(), "write".to_string()];
    }
    let avatar_media_id: Option<String> = row.try_get("avatar_media_id")?;
    Ok(Some(AuthUser {
        id: row.try_get("id")?,
        username: row.try_get("username")?,
        display_name: row.try_get("display_name")?,
        avatar_color: row.try_get("avatar_color")?,
        avatar_url: avatar_media_id
            .filter(|id| !id.is_empty())
            .map(|id| format!("/api/media/{id}")),
        status: row
            .try_get("status")
            .unwrap_or_else(|_| "online".to_string()),
        is_bot: true,
        scopes,
        token: None,
        bot_token_hash: Some(hash),
    }))
}

/// Node `authenticateSocket`: session cookie first, then bot token from the
/// header or the query string. A bot needs the `read` scope to listen.
pub async fn authenticate_socket(
    pool: &PgPool,
    headers: &HeaderMap,
    uri: &Uri,
    now: i64,
) -> Result<AuthUser, AuthError> {
    if let Some(token) = cookie_token(headers) {
        if let Ok(Some(user)) = user_by_token(pool, &token, now).await {
            return Ok(user);
        }
    }
    let bot_token = bearer_token(headers).or_else(|| query_token(uri));
    if let Some(token) = bot_token {
        if let Ok(Some(user)) = bot_by_token(pool, &token, now).await {
            if user.scopes.iter().any(|scope| scope == "read") {
                return Ok(user);
            }
            return Err(AuthError::new(4403, "read scope required"));
        }
    }
    Err(AuthError::new(4401, "signed out"))
}

/// True when the handshake Origin is this host or the configured site origin.
pub fn origin_allowed(headers: &HeaderMap, site_origin: Option<&str>) -> bool {
    let Some(origin) = headers
        .get(axum::http::header::ORIGIN)
        .and_then(|value| value.to_str().ok())
    else {
        return true;
    };
    let Ok(parsed) = url::Url::parse(origin) else {
        return false;
    };
    if let Some(site) = site_origin {
        let site = site.trim_end_matches('/');
        if !site.is_empty() && origin.trim_end_matches('/') == site {
            return true;
        }
    }
    let host_header = headers
        .get(axum::http::header::HOST)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if host_header.is_empty() {
        return false;
    }
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let origin_host = match parsed.port() {
        Some(port) => format!("{}:{port}", host.to_ascii_lowercase()),
        None => host.to_ascii_lowercase(),
    };
    origin_host == host_header
}

/// Cloudflare ranges from Node `client-ip.mjs`.
const CLOUDFLARE_RANGES: [&str; 22] = [
    "173.245.48.0/20",
    "103.21.244.0/22",
    "103.22.200.0/22",
    "103.31.4.0/22",
    "141.101.64.0/18",
    "108.162.192.0/18",
    "190.93.240.0/20",
    "188.114.96.0/20",
    "197.234.240.0/22",
    "198.41.128.0/17",
    "162.158.0.0/15",
    "104.16.0.0/13",
    "104.24.0.0/14",
    "172.64.0.0/13",
    "131.0.72.0/22",
    "2400:cb00::/32",
    "2606:4700::/32",
    "2803:f800::/32",
    "2405:b500::/32",
    "2405:8100::/32",
    "2a06:98c0::/29",
    "2c0f:f248::/32",
];

fn in_prefix(address: IpAddr, range: &str) -> bool {
    let Some((network, bits)) = range.split_once('/') else {
        return false;
    };
    let Ok(bits) = bits.parse::<u32>() else {
        return false;
    };
    let Ok(network) = network.parse::<IpAddr>() else {
        return false;
    };
    match (address, network) {
        (IpAddr::V4(address), IpAddr::V4(network)) => {
            let mask = if bits == 0 {
                0
            } else {
                u32::MAX << (32 - bits)
            };
            u32::from(address) & mask == u32::from(network) & mask
        }
        (IpAddr::V6(address), IpAddr::V6(network)) => {
            let mask = if bits == 0 {
                0
            } else {
                u128::MAX << (128 - bits)
            };
            u128::from(address) & mask == u128::from(network) & mask
        }
        _ => false,
    }
}

pub fn is_cloudflare(address: &str) -> bool {
    match address.trim().parse::<IpAddr>() {
        Ok(parsed) => CLOUDFLARE_RANGES
            .iter()
            .any(|range| in_prefix(parsed, range)),
        Err(_) => false,
    }
}

fn header_first(headers: &HeaderMap, name: &str) -> String {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .split(',')
        .next()
        .unwrap_or("")
        .trim()
        .to_string()
}

fn trusted_proxy_peer(address: &str) -> bool {
    let Ok(ip) = address.trim().parse::<IpAddr>() else {
        return false;
    };
    match ip {
        IpAddr::V4(ip) => ip.is_loopback() || ip.is_private() || ip.is_link_local(),
        IpAddr::V6(ip) => {
            if ip.is_loopback() {
                return true;
            }
            if let Some(mapped) = ip.to_ipv4_mapped() {
                return mapped.is_loopback() || mapped.is_private() || mapped.is_link_local();
            }
            let first = ip.segments()[0];
            (first & 0xfe00) == 0xfc00 || (first & 0xffc0) == 0xfe80
        }
    }
}

fn env_present(name: &str) -> bool {
    std::env::var(name)
        .map(|value| !value.trim().is_empty())
        .unwrap_or(false)
}

fn on_fly() -> bool {
    env_present("FLY_ALLOC_ID") || env_present("FLY_MACHINE_ID") || env_present("FLY_APP_NAME")
}

/// Node `visitorAddress`: Fly headers count only on Fly through a trusted
/// proxy peer. Cloudflare headers need the Cloudflare peer; the developer
/// `COVE_TRUST_FORWARDED=on` switch only enables the X-Forwarded-For fallback.
pub(crate) fn client_ip_with(
    headers: &HeaderMap,
    socket_address: Option<&str>,
    trust_forwarded: bool,
    on_fly: bool,
) -> String {
    let forwarded_first = headers
        .get("x-forwarded-for")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .split(',')
        .map(str::trim)
        .find(|part| !part.is_empty())
        .unwrap_or("")
        .to_string();
    let raw_peer = socket_address.unwrap_or("").to_string();
    let fly_header = header_first(headers, "fly-client-ip");
    let fly_peer = if on_fly && trusted_proxy_peer(&raw_peer) {
        fly_header
    } else {
        String::new()
    };
    let peer = if !fly_peer.is_empty() {
        fly_peer.clone()
    } else {
        raw_peer
    };
    if is_cloudflare(&peer) {
        let cf = header_first(headers, "cf-connecting-ip");
        if !cf.is_empty() {
            return cf;
        }
        if !forwarded_first.is_empty() {
            return forwarded_first;
        }
        return if peer.is_empty() {
            "unknown".to_string()
        } else {
            peer
        };
    }
    if fly_peer.is_empty() && trust_forwarded && !forwarded_first.is_empty() {
        return forwarded_first;
    }
    if peer.is_empty() {
        "unknown".to_string()
    } else {
        peer
    }
}

pub fn client_ip(
    headers: &HeaderMap,
    socket_address: Option<&str>,
    trust_forwarded: bool,
) -> String {
    client_ip_with(headers, socket_address, trust_forwarded, on_fly())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::{HeaderValue, Uri};

    fn headers(pairs: &[(&'static str, &'static str)]) -> HeaderMap {
        let mut map = HeaderMap::new();
        for (name, value) in pairs {
            map.insert(*name, HeaderValue::from_static(value));
        }
        map
    }

    #[test]
    fn cookie_token_parses_like_node() {
        let map = headers(&[("cookie", "theme=dark; cove_session=tok.123_~-")]);
        assert_eq!(cookie_token(&map).as_deref(), Some("tok.123_~-"));
        let map = headers(&[("cookie", "cove_session=tok%2Eencoded")]);
        assert_eq!(cookie_token(&map).as_deref(), Some("tok.encoded"));
        let map = headers(&[("cookie", "cove_session=%")]);
        assert_eq!(cookie_token(&map), None);
        let map = headers(&[("cookie", "cove_session=bad%20token")]);
        assert_eq!(cookie_token(&map), None);
        let long = format!("cove_session={}", "a".repeat(201));
        let map = headers(&[("cookie", Box::leak(long.into_boxed_str()))]);
        assert_eq!(cookie_token(&map), None);
    }

    #[test]
    fn query_token_reads_the_token_field() {
        let uri: Uri = "/ws?token=abc&x=1".parse().expect("uri");
        assert_eq!(query_token(&uri).as_deref(), Some("abc"));
        let uri: Uri = "/ws".parse().expect("uri");
        assert_eq!(query_token(&uri), None);
    }

    #[test]
    fn origin_check_matches_host_or_site_origin() {
        let map = headers(&[("origin", "https://cove.test"), ("host", "cove.test")]);
        assert!(origin_allowed(&map, None));
        let map = headers(&[("origin", "https://evil.test"), ("host", "cove.test")]);
        assert!(!origin_allowed(&map, None));
        let map = headers(&[("origin", "https://cove.test"), ("host", "127.0.0.1:8787")]);
        assert!(origin_allowed(&map, Some("https://cove.test/")));
        let map = headers(&[("host", "cove.test")]);
        assert!(origin_allowed(&map, None));
        let map = headers(&[("origin", "not a url"), ("host", "cove.test")]);
        assert!(!origin_allowed(&map, None));
    }

    #[test]
    fn cloudflare_and_forwarded_rules_match_node() {
        assert!(is_cloudflare("173.245.48.10"));
        assert!(is_cloudflare("2400:cb00::1"));
        assert!(!is_cloudflare("8.8.8.8"));
        let map = headers(&[
            ("x-forwarded-for", "203.0.113.7, 10.0.0.1"),
            ("fly-client-ip", "8.8.8.8"),
        ]);
        assert_eq!(
            client_ip_with(&map, Some("10.0.0.2"), false, true),
            "8.8.8.8"
        );
        assert_eq!(
            client_ip_with(&map, Some("10.0.0.2"), false, false),
            "10.0.0.2"
        );
        let map = headers(&[
            ("x-forwarded-for", "203.0.113.7"),
            ("fly-client-ip", "8.8.8.8"),
        ]);
        assert_eq!(client_ip_with(&map, None, true, true), "203.0.113.7");
        let map = headers(&[("x-forwarded-for", "203.0.113.7, 10.0.0.1")]);
        assert_eq!(
            client_ip_with(&map, Some("10.0.0.2"), true, false),
            "203.0.113.7"
        );
        assert_eq!(
            client_ip_with(&map, Some("10.0.0.2"), false, false),
            "10.0.0.2"
        );
        let map = headers(&[
            ("fly-client-ip", "173.245.48.5"),
            ("cf-connecting-ip", "198.51.100.9"),
        ]);
        assert_eq!(
            client_ip_with(&map, Some("10.0.0.2"), false, true),
            "198.51.100.9"
        );
        let map = headers(&[("fly-client-ip", "203.0.113.9")]);
        assert_eq!(
            client_ip_with(&map, Some("203.0.113.50"), false, true),
            "203.0.113.50"
        );
        let map = headers(&[]);
        assert_eq!(client_ip_with(&map, None, false, false), "unknown");
    }

    #[test]
    fn bot_token_shape_and_hash() {
        assert!(bot_token_shape("cove_abcdefghijklmnopqrstuvwxyz012345"));
        assert!(!bot_token_shape("cove_short"));
        assert!(!bot_token_shape("other_abcdefghijklmnopqrstuvwxyz012345"));
        assert_eq!(
            hash_bot_token("cove_abc"),
            "bd144169172237d9caa39b642ad1975d6c338ff391937d64e8fd0edaa115549d"
        );
    }
}
