//! Giphy GIF rules and fetch, ported from Node `gifRules.mjs` and
//! `gifFetch.mjs`. Only Giphy picture hosts are allowed.

use axum::http::StatusCode;
use std::time::{Duration, Instant};
use url::Url;

const HOSTS: [&str; 7] = [
    "media.giphy.com",
    "media0.giphy.com",
    "media1.giphy.com",
    "media2.giphy.com",
    "media3.giphy.com",
    "media4.giphy.com",
    "i.giphy.com",
];
const MAX_GIF_BYTES: usize = 10 * 1024 * 1024;
const TYPES: [&str; 4] = ["image/gif", "image/webp", "image/png", "image/jpeg"];
const FETCH_TIMEOUT_MS: u64 = 8000;
const OVERALL_TIMEOUT_MS: u64 = 12_000;

/// True when the address is an https picture on a Giphy host.
pub(crate) fn is_gif_url(value: &str) -> bool {
    let trimmed = crate::util::js_trim(value);
    let Ok(url) = Url::parse(trimmed) else {
        return false;
    };
    if url.scheme() != "https" {
        return false;
    }
    let host = url.host_str().unwrap_or("").to_ascii_lowercase();
    if !HOSTS.contains(&host.as_str()) {
        return false;
    }
    let path = url.path().to_ascii_lowercase();
    if ![".gif", ".webp", ".png", ".jpg", ".jpeg"]
        .iter()
        .any(|ending| path.ends_with(ending))
    {
        return false;
    }
    if url
        .as_str()
        .chars()
        .any(|ch| matches!(ch, '"' | '\'' | '<' | '>') || crate::util::js_whitespace(ch))
    {
        return false;
    }
    true
}

fn giphy_id(raw_url: &str) -> String {
    let trimmed = crate::util::js_trim(raw_url);
    let Ok(url) = Url::parse(trimmed) else {
        return String::new();
    };
    let host = url.host_str().unwrap_or("").to_ascii_lowercase();
    if !HOSTS.contains(&host.as_str()) {
        return String::new();
    }
    let parts: Vec<&str> = url
        .path()
        .split('/')
        .filter(|part| !part.is_empty())
        .collect();
    let is_id = |part: &str| part.len() >= 6 && part.chars().all(|ch| ch.is_ascii_alphanumeric());
    if let Some(index) = parts.iter().position(|part| *part == "media") {
        if let Some(id) = parts.iter().skip(index + 1).find(|part| is_id(part)) {
            return (*id).to_string();
        }
    }
    let stem = parts
        .last()
        .copied()
        .unwrap_or("")
        .rsplit_once('.')
        .map(|(left, _)| left)
        .unwrap_or_else(|| parts.last().copied().unwrap_or(""));
    if is_id(stem) {
        stem.to_string()
    } else {
        String::new()
    }
}

/// The picked link first, then smaller Giphy files for the same GIF.
pub(crate) fn gif_candidates(raw_url: &str) -> Vec<String> {
    let url = crate::util::js_trim(raw_url).to_string();
    if !is_gif_url(&url) {
        return Vec::new();
    }
    let mut candidates = vec![url.clone()];
    let id = giphy_id(&url);
    if !id.is_empty() {
        for file in [
            "giphy-downsized-large.gif",
            "giphy-downsized-medium.gif",
            "giphy-downsized.gif",
        ] {
            let fallback = format!("https://media.giphy.com/media/{id}/{file}");
            if !candidates.contains(&fallback) {
                candidates.push(fallback);
            }
        }
    }
    candidates
}

enum LimitedRead {
    Bytes(Vec<u8>),
    TooLarge,
    Empty,
    Error,
}

/// Reads a response under the byte cap while streaming, like Node
/// `readLimited`. It stops as soon as the cap is passed and drops the rest.
async fn read_limited(
    mut response: reqwest::Response,
    deadline: Instant,
    max_bytes: usize,
) -> LimitedRead {
    let mut chunks: Vec<Vec<u8>> = Vec::new();
    let mut total = 0usize;
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return LimitedRead::Error;
        }
        match tokio::time::timeout(remaining, response.chunk()).await {
            Ok(Ok(Some(chunk))) => {
                total = total.saturating_add(chunk.len());
                if total > max_bytes {
                    return LimitedRead::TooLarge;
                }
                chunks.push(chunk.to_vec());
            }
            Ok(Ok(None)) => break,
            _ => return LimitedRead::Error,
        }
    }
    if total == 0 {
        return LimitedRead::Empty;
    }
    let mut bytes = Vec::with_capacity(total);
    for chunk in chunks {
        bytes.extend_from_slice(&chunk);
    }
    LimitedRead::Bytes(bytes)
}

/// Fetches a Giphy picture under the size cap. Returns `(mime, bytes)` or
/// the Node status and message.
pub(crate) async fn fetch_gif(
    gif_url: &str,
) -> Result<(String, Vec<u8>), (StatusCode, &'static str)> {
    if !is_gif_url(gif_url) {
        return Err((StatusCode::BAD_REQUEST, "That GIF address is not allowed."));
    }
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| (StatusCode::BAD_REQUEST, "That GIF could not be fetched."))?;
    let deadline = Instant::now() + Duration::from_millis(OVERALL_TIMEOUT_MS);
    let mut saw_too_large = false;
    let mut last_error = "That GIF could not be fetched.";
    for candidate in gif_candidates(gif_url) {
        let now = Instant::now();
        if now >= deadline {
            break;
        }
        let left = deadline.saturating_duration_since(now);
        let per_try = Duration::from_millis(FETCH_TIMEOUT_MS).min(left);
        let response = match client
            .get(&candidate)
            .timeout(per_try)
            .header("accept", "image/gif,image/webp,image/png,image/jpeg")
            .send()
            .await
        {
            Ok(response) => response,
            Err(_) => {
                last_error = "That GIF could not be fetched.";
                continue;
            }
        };
        if !response.status().is_success() {
            last_error = "That GIF could not be fetched.";
            continue;
        }
        let mime = response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok())
            .unwrap_or("")
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if !TYPES.contains(&mime.as_str()) {
            return Err((StatusCode::BAD_REQUEST, "That address is not a picture."));
        }
        let stated = response
            .headers()
            .get("content-length")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.trim().parse::<f64>().ok())
            .unwrap_or(0.0);
        if stated > MAX_GIF_BYTES as f64 {
            saw_too_large = true;
            continue;
        }
        match read_limited(response, deadline, MAX_GIF_BYTES).await {
            LimitedRead::TooLarge => {
                saw_too_large = true;
                continue;
            }
            LimitedRead::Empty => {
                last_error = "That GIF was empty.";
                continue;
            }
            LimitedRead::Error => {
                last_error = "That GIF could not be fetched.";
                continue;
            }
            LimitedRead::Bytes(bytes) => return Ok((mime, bytes)),
        }
    }
    if saw_too_large {
        Err((StatusCode::BAD_REQUEST, "That GIF is too large."))
    } else {
        Err((StatusCode::BAD_REQUEST, last_error))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gif_rules_match_node() {
        assert!(is_gif_url("https://media.giphy.com/media/abc123/giphy.gif"));
        assert!(is_gif_url("https://media1.giphy.com/media/abc123/x.webp"));
        assert!(!is_gif_url("http://media.giphy.com/media/abc123/giphy.gif"));
        assert!(!is_gif_url("https://example.com/a.gif"));
        assert!(!is_gif_url("https://media.giphy.com/media/abc123/file.txt"));
        assert!(!is_gif_url("not a url"));
        assert_eq!(
            gif_candidates("https://media.giphy.com/media/abc12345/giphy.gif"),
            vec![
                "https://media.giphy.com/media/abc12345/giphy.gif".to_string(),
                "https://media.giphy.com/media/abc12345/giphy-downsized-large.gif".to_string(),
                "https://media.giphy.com/media/abc12345/giphy-downsized-medium.gif".to_string(),
                "https://media.giphy.com/media/abc12345/giphy-downsized.gif".to_string(),
            ]
        );
        assert!(gif_candidates("https://example.com/a.gif").is_empty());
        assert_eq!(
            giphy_id("https://i.giphy.com/abc12345.gif"),
            "abc12345".to_string()
        );
    }

    fn serve_once(body: &'static [u8], headers: &'static str) -> String {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("addr").port();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            use std::io::{Read, Write};
            let mut request = [0u8; 1024];
            let _ = stream.read(&mut request);
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: image/gif\r\n{headers}Connection: close\r\n\r\n"
            );
            let _ = stream.write_all(header.as_bytes());
            let _ = stream.write_all(body);
            let _ = stream.flush();
        });
        format!("http://127.0.0.1:{port}/gif")
    }

    #[tokio::test]
    async fn read_limited_streams_and_stops_at_the_cap() {
        let client = reqwest::Client::new();
        let big_url = serve_once(b"abcdefghijklmnopqrstuvwxyz", "");
        let response = client.get(big_url).send().await.expect("response");
        let outcome = read_limited(response, Instant::now() + Duration::from_secs(2), 10).await;
        assert!(matches!(outcome, LimitedRead::TooLarge));

        let small_url = serve_once(b"abcdefgh", "Content-Length: 8\r\n");
        let response = client.get(small_url).send().await.expect("response");
        let outcome = read_limited(response, Instant::now() + Duration::from_secs(2), 10).await;
        assert!(matches!(outcome, LimitedRead::Bytes(bytes) if bytes == b"abcdefgh"));

        let empty_url = serve_once(b"", "Content-Length: 0\r\n");
        let response = client.get(empty_url).send().await.expect("response");
        let outcome = read_limited(response, Instant::now() + Duration::from_secs(2), 10).await;
        assert!(matches!(outcome, LimitedRead::Empty));
    }
}
