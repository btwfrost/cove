//! Cloudflare R2 storage client ported from Node `server/r2.mjs`.
//!
//! R2 speaks the S3 API. This is a small AWS Signature V4 signer for PUT, GET
//! and DELETE. No object is ever linked directly: reads go through the app's
//! permission checks first. When the four required variables are missing, the
//! callers keep bytes in PostgreSQL.

use hmac::{Hmac, Mac};
use reqwest::Client;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fmt;
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

type HmacSha256 = Hmac<Sha256>;

const REGION: &str = "auto";
const SERVICE: &str = "s3";
const EMPTY_HASH: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const MAX_REMOTE_OBJECT_BYTES: usize = 64 * 1024 * 1024;
const MAX_CONCURRENT_FETCHES: usize = 16;

fn fetch_semaphore() -> &'static tokio::sync::Semaphore {
    static FETCHES: OnceLock<tokio::sync::Semaphore> = OnceLock::new();
    FETCHES.get_or_init(|| tokio::sync::Semaphore::new(MAX_CONCURRENT_FETCHES))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct R2Config {
    pub account_id: String,
    pub access_key_id: String,
    pub secret_access_key: String,
    pub bucket: String,
    pub endpoint: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum R2Error {
    BadKey,
    Http(u16, String),
    Request(String),
}

impl fmt::Display for R2Error {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            R2Error::BadKey => write!(formatter, "bad media key"),
            R2Error::Http(status, detail) => write!(formatter, "R2 said {status} {detail}"),
            R2Error::Request(message) => write!(formatter, "R2 request failed: {message}"),
        }
    }
}

impl R2Config {
    pub(crate) fn from_env() -> Option<Self> {
        let read = |name: &str| std::env::var(name).unwrap_or_default().trim().to_string();
        let account_id = read("R2_ACCOUNT_ID");
        let access_key_id = read("R2_ACCESS_KEY_ID");
        let secret_access_key = read("R2_SECRET_ACCESS_KEY");
        let bucket = read("R2_BUCKET");
        if account_id.is_empty()
            || access_key_id.is_empty()
            || secret_access_key.is_empty()
            || bucket.is_empty()
        {
            return None;
        }
        let endpoint = std::env::var("R2_ENDPOINT")
            .ok()
            .map(|value| value.trim().trim_end_matches('/').to_string())
            .filter(|value| !value.is_empty());
        Some(Self {
            account_id,
            access_key_id,
            secret_access_key,
            bucket,
            endpoint,
        })
    }

    fn host_and_scheme(&self) -> (String, bool) {
        if let Some(custom) = self
            .endpoint
            .as_deref()
            .map(str::trim)
            .map(|value| value.trim_end_matches('/'))
            .filter(|value| !value.is_empty())
        {
            let http = custom.starts_with("http://");
            let host = custom
                .strip_prefix("http://")
                .or_else(|| custom.strip_prefix("https://"))
                .unwrap_or(custom);
            return (host.to_string(), http);
        }
        (
            format!("{}.r2.cloudflarestorage.com", self.account_id),
            false,
        )
    }

    fn object_path(&self, key: &str) -> Result<String, R2Error> {
        let mut parts = Vec::new();
        for part in key.split('/') {
            if part.is_empty() || part == "." || part == ".." {
                return Err(R2Error::BadKey);
            }
            parts.push(encode_uri_component(part));
        }
        Ok(format!("/{}/{}", self.bucket, parts.join("/")))
    }
}

pub(crate) struct RemoteObject {
    pub status: u16,
    pub body: Vec<u8>,
    pub content_length: Option<String>,
    pub content_range: Option<String>,
}

pub(crate) enum GetObjectResult {
    Found(RemoteObject),
    Missing,
    Failed,
}

fn encode_uri_component(value: &str) -> String {
    let mut out = String::new();
    for byte in value.as_bytes() {
        let ch = *byte as char;
        if ch.is_ascii_alphanumeric()
            || matches!(ch, '-' | '_' | '.' | '!' | '~' | '*' | '\'' | '(' | ')')
        {
            out.push(ch);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

fn sha256_hex(data: &[u8]) -> String {
    hex(&Sha256::digest(data))
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC accepts any key size");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let shifted = days + 719_468;
    let era = if shifted >= 0 {
        shifted
    } else {
        shifted - 146_096
    } / 146_097;
    let day_of_era = (shifted - era * 146_097) as u64;
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let year = year_of_era as i64 + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let mp = (5 * day_of_year + 2) / 153;
    let day = (day_of_year - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if month <= 2 { year + 1 } else { year }, month, day)
}

fn amz_dates(date: SystemTime) -> (String, String) {
    let seconds = date
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0);
    let days = seconds.div_euclid(86_400);
    let day_seconds = seconds.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let date_stamp = format!("{year:04}{month:02}{day:02}");
    let amz_date = format!(
        "{date_stamp}T{:02}{:02}{:02}Z",
        day_seconds / 3600,
        (day_seconds % 3600) / 60,
        day_seconds % 60
    );
    (amz_date, date_stamp)
}

fn sign_with_date(
    config: &R2Config,
    method: &str,
    host: &str,
    path: &str,
    headers: &BTreeMap<String, String>,
    payload_hash: Option<&str>,
    amz_date: &str,
) -> BTreeMap<String, String> {
    let date_stamp = amz_date.get(..8).unwrap_or("");
    let mut all = BTreeMap::new();
    for (name, value) in headers {
        all.insert(name.to_ascii_lowercase(), value.clone());
    }
    all.insert("host".to_string(), host.to_string());
    all.insert("x-amz-date".to_string(), amz_date.to_string());
    let canonical_headers = all
        .iter()
        .map(|(name, value)| format!("{name}:{}\n", value.trim()))
        .collect::<String>();
    let signed_headers = all.keys().cloned().collect::<Vec<_>>().join(";");
    let payload = payload_hash.unwrap_or(EMPTY_HASH);
    let canonical_request =
        format!("{method}\n{path}\n\n{canonical_headers}\n{signed_headers}\n{payload}");
    let scope = format!("{date_stamp}/{REGION}/{SERVICE}/aws4_request");
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{}",
        sha256_hex(canonical_request.as_bytes())
    );
    let date_key = hmac_sha256(
        format!("AWS4{}", config.secret_access_key).as_bytes(),
        date_stamp.as_bytes(),
    );
    let region_key = hmac_sha256(&date_key, REGION.as_bytes());
    let service_key = hmac_sha256(&region_key, SERVICE.as_bytes());
    let signing_key = hmac_sha256(&service_key, b"aws4_request");
    let signature = hex(&hmac_sha256(&signing_key, string_to_sign.as_bytes()));
    let authorization = format!(
        "AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={signed_headers}, Signature={signature}",
        config.access_key_id
    );
    all.insert("authorization".to_string(), authorization);
    all
}

fn url(config: &R2Config, path: &str) -> String {
    let (host, http) = config.host_and_scheme();
    format!("{}://{host}{path}", if http { "http" } else { "https" })
}

pub(crate) async fn put_object_with(
    config: &R2Config,
    key: &str,
    body: &[u8],
    content_type: &str,
    timeout_ms: u64,
) -> Result<String, R2Error> {
    let (host, _) = config.host_and_scheme();
    let path = config.object_path(key)?;
    let payload_hash = sha256_hex(body);
    let mut headers = BTreeMap::new();
    headers.insert("content-type".to_string(), content_type.to_string());
    headers.insert("x-amz-content-sha256".to_string(), payload_hash.clone());
    let (amz_date, _) = amz_dates(SystemTime::now());
    let signed = sign_with_date(
        config,
        "PUT",
        &host,
        &path,
        &headers,
        Some(&payload_hash),
        &amz_date,
    );
    let mut request = Client::new()
        .put(url(config, &path))
        .timeout(Duration::from_millis(timeout_ms))
        .body(body.to_vec());
    for (name, value) in &signed {
        if name != "host" {
            request = request.header(name.as_str(), value.as_str());
        }
    }
    let answer = request
        .send()
        .await
        .map_err(|error| R2Error::Request(error.to_string()))?;
    if !answer.status().is_success() {
        let status = answer.status().as_u16();
        let detail = answer
            .text()
            .await
            .unwrap_or_default()
            .chars()
            .take(200)
            .collect::<String>();
        return Err(R2Error::Http(status, detail));
    }
    Ok(key.to_string())
}

pub(crate) async fn get_object_with(
    config: &R2Config,
    key: &str,
    range: Option<&str>,
    timeout_ms: u64,
) -> GetObjectResult {
    let (host, _) = config.host_and_scheme();
    let Ok(path) = config.object_path(key) else {
        return GetObjectResult::Failed;
    };
    let mut headers = BTreeMap::new();
    headers.insert(
        "x-amz-content-sha256".to_string(),
        "UNSIGNED-PAYLOAD".to_string(),
    );
    if let Some(range) = range.filter(|value| !value.is_empty()) {
        headers.insert("range".to_string(), range.to_string());
    }
    let (amz_date, _) = amz_dates(SystemTime::now());
    let signed = sign_with_date(
        config,
        "GET",
        &host,
        &path,
        &headers,
        Some("UNSIGNED-PAYLOAD"),
        &amz_date,
    );
    let mut request = Client::new()
        .get(url(config, &path))
        .timeout(Duration::from_millis(timeout_ms));
    for (name, value) in &signed {
        if name != "host" {
            request = request.header(name.as_str(), value.as_str());
        }
    }
    let _permit =
        match tokio::time::timeout(Duration::from_secs(5), fetch_semaphore().acquire()).await {
            Ok(Ok(permit)) => permit,
            _ => return GetObjectResult::Failed,
        };
    let answer = match request.send().await {
        Ok(answer) => answer,
        Err(_) => return GetObjectResult::Failed,
    };
    let status = answer.status().as_u16();
    if status == 404 {
        return GetObjectResult::Missing;
    }
    if !answer.status().is_success() {
        return GetObjectResult::Failed;
    }
    let header = |name: &str| {
        answer
            .headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
            .filter(|value| !value.is_empty())
            .map(str::to_string)
    };
    let content_length = header("content-length");
    let content_range = header("content-range");
    if content_length
        .as_deref()
        .and_then(|value| value.trim().parse::<usize>().ok())
        .is_some_and(|length| length > MAX_REMOTE_OBJECT_BYTES)
    {
        return GetObjectResult::Failed;
    }
    let mut answer = answer;
    let mut body = Vec::new();
    loop {
        match answer.chunk().await {
            Ok(Some(chunk)) => {
                if body.len().saturating_add(chunk.len()) > MAX_REMOTE_OBJECT_BYTES {
                    return GetObjectResult::Failed;
                }
                body.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            Err(_) => return GetObjectResult::Failed,
        }
    }
    GetObjectResult::Found(RemoteObject {
        status,
        body,
        content_length,
        content_range,
    })
}

pub(crate) async fn delete_object_with(
    config: &R2Config,
    key: &str,
    timeout_ms: u64,
) -> Result<bool, R2Error> {
    let (host, _) = config.host_and_scheme();
    let path = config.object_path(key)?;
    // R2 requires x-amz-content-sha256 on DELETE too; without it the request
    // returns 400 Missing x-amz-content-sha256.
    let mut headers = BTreeMap::new();
    headers.insert(
        "x-amz-content-sha256".to_string(),
        "UNSIGNED-PAYLOAD".to_string(),
    );
    let (amz_date, _) = amz_dates(SystemTime::now());
    let signed = sign_with_date(
        config,
        "DELETE",
        &host,
        &path,
        &headers,
        Some("UNSIGNED-PAYLOAD"),
        &amz_date,
    );
    let mut request = Client::new()
        .delete(url(config, &path))
        .timeout(Duration::from_millis(timeout_ms));
    for (name, value) in &signed {
        if name != "host" {
            request = request.header(name.as_str(), value.as_str());
        }
    }
    match request.send().await {
        Ok(answer) => {
            let ok = answer.status().is_success();
            let missing = answer.status().as_u16() == 404;
            let _ = answer.bytes().await;
            Ok(ok || missing)
        }
        Err(_) => Ok(false),
    }
}

pub(crate) async fn get_object_from_env(key: &str, range: Option<&str>) -> GetObjectResult {
    let Some(config) = R2Config::from_env() else {
        return GetObjectResult::Failed;
    };
    get_object_with(&config, key, range, 20_000).await
}

/// Removes one stored object when R2 is configured. A missing object or a
/// network failure counts as handled, as in Node. Only a bad key is an error,
/// so callers can keep the row and try again on the next prune run.
pub(crate) async fn forget_media_object(key: Option<&str>) -> Result<(), R2Error> {
    let Some(key) = key.filter(|value| !value.is_empty()) else {
        return Ok(());
    };
    let Some(config) = R2Config::from_env() else {
        return Ok(());
    };
    delete_object_with(&config, key, 10_000).await.map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::{Body, Bytes};
    use axum::extract::State;
    use axum::http::{HeaderMap, Method, StatusCode, Uri};
    use axum::response::{IntoResponse, Response};
    use axum::routing::any;
    use axum::Router;
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};

    fn config() -> R2Config {
        R2Config {
            account_id: "test-account".into(),
            access_key_id: "key".into(),
            secret_access_key: "secret".into(),
            bucket: "cove-test".into(),
            endpoint: None,
        }
    }

    #[test]
    fn signer_matches_the_node_vectors() {
        let config = config();
        let mut headers = BTreeMap::new();
        headers.insert("content-type".into(), "image/png".into());
        headers.insert("x-amz-content-sha256".into(), "abc".into());
        let signed = sign_with_date(
            &config,
            "PUT",
            "example.r2.test",
            "/cove-test/media/a%20b",
            &headers,
            Some("abc"),
            "20261223T010203Z",
        );
        assert_eq!(signed["x-amz-date"], "20261223T010203Z");
        assert_eq!(
            signed["authorization"],
            "AWS4-HMAC-SHA256 Credential=key/20261223/auto/s3/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=247e573df5b1e56d00948709880bd691f16997e4ba936603bef0ea8253b7e07f"
        );
        let mut get_headers = BTreeMap::new();
        get_headers.insert("x-amz-content-sha256".into(), "UNSIGNED-PAYLOAD".into());
        get_headers.insert("range".into(), "bytes=1-2".into());
        let get = sign_with_date(
            &config,
            "GET",
            "127.0.0.1:9000",
            "/bucket/media/id",
            &get_headers,
            Some("UNSIGNED-PAYLOAD"),
            "20261223T010203Z",
        );
        assert_eq!(
            get["authorization"],
            "AWS4-HMAC-SHA256 Credential=key/20261223/auto/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=98f51f157bfbd58425370f793cf7ea395cd7f95ed90717020d7500103e61f46a"
        );
        let mut delete_headers = BTreeMap::new();
        delete_headers.insert("x-amz-content-sha256".into(), "UNSIGNED-PAYLOAD".into());
        let delete = sign_with_date(
            &config,
            "DELETE",
            "127.0.0.1:9000",
            "/bucket/media/id",
            &delete_headers,
            Some("UNSIGNED-PAYLOAD"),
            "20261223T010203Z",
        );
        assert_eq!(
            delete["authorization"],
            "AWS4-HMAC-SHA256 Credential=key/20261223/auto/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=abf2939308c03438d358719fd3093a17b8b541e7b274cc21c59409b017581c60"
        );
    }

    #[test]
    fn paths_endpoints_and_dates_match_node() {
        let base = config();
        assert_eq!(
            base.object_path("media/a b/é").unwrap(),
            "/cove-test/media/a%20b/%C3%A9"
        );
        for bad in ["", "media//id", "media/../id", "media/./id", "media/id/"] {
            assert_eq!(base.object_path(bad), Err(R2Error::BadKey));
        }
        assert_eq!(
            base.host_and_scheme(),
            ("test-account.r2.cloudflarestorage.com".to_string(), false)
        );
        let custom = R2Config {
            endpoint: Some("http://127.0.0.1:9000/".into()),
            ..base
        };
        assert_eq!(
            custom.host_and_scheme(),
            ("127.0.0.1:9000".to_string(), true)
        );
        let (amz_date, date_stamp) = amz_dates(UNIX_EPOCH + Duration::from_secs(1_797_987_723));
        assert_eq!(amz_date, "20261223T010203Z");
        assert_eq!(date_stamp, "20261223");
    }

    #[derive(Default)]
    struct Store {
        objects: HashMap<String, (Vec<u8>, String)>,
    }

    async fn s3(
        State(store): State<Arc<Mutex<Store>>>,
        method: Method,
        uri: Uri,
        headers: HeaderMap,
        body: Bytes,
    ) -> Response {
        let authorization = headers
            .get("authorization")
            .and_then(|value| value.to_str().ok())
            .unwrap_or("");
        if !authorization.starts_with("AWS4-HMAC-SHA256 Credential=test-key/")
            || headers.get("x-amz-date").is_none()
            || headers.get("x-amz-content-sha256").is_none()
        {
            return (StatusCode::BAD_REQUEST, "Missing x-amz-content-sha256").into_response();
        }
        let path = uri.path().to_string();
        match method {
            Method::PUT => {
                let content_type = headers
                    .get("content-type")
                    .and_then(|value| value.to_str().ok())
                    .unwrap_or("")
                    .to_string();
                store
                    .lock()
                    .expect("store")
                    .objects
                    .insert(path, (body.to_vec(), content_type));
                StatusCode::OK.into_response()
            }
            Method::GET => {
                let item = store.lock().expect("store").objects.get(&path).cloned();
                let Some((bytes, content_type)) = item else {
                    return StatusCode::NOT_FOUND.into_response();
                };
                let total = bytes.len();
                if let Some(range) = headers.get("range").and_then(|value| value.to_str().ok()) {
                    let rest = range.strip_prefix("bytes=").unwrap_or("");
                    if let Some((start, end)) = rest.split_once('-') {
                        if let (Ok(start), Ok(end)) = (start.parse::<usize>(), end.parse::<usize>())
                        {
                            let end = end.min(total - 1);
                            return Response::builder()
                                .status(StatusCode::PARTIAL_CONTENT)
                                .header("content-type", content_type)
                                .header("content-length", (end - start + 1).to_string())
                                .header("content-range", format!("bytes {start}-{end}/{total}"))
                                .body(Body::from(bytes[start..=end].to_vec()))
                                .expect("partial response");
                        }
                    }
                }
                Response::builder()
                    .status(StatusCode::OK)
                    .header("content-type", content_type)
                    .header("content-length", total.to_string())
                    .body(Body::from(bytes))
                    .expect("full response")
            }
            Method::DELETE => {
                let existed = store.lock().expect("store").objects.remove(&path).is_some();
                if existed {
                    StatusCode::NO_CONTENT.into_response()
                } else {
                    StatusCode::NOT_FOUND.into_response()
                }
            }
            _ => StatusCode::METHOD_NOT_ALLOWED.into_response(),
        }
    }

    #[tokio::test]
    async fn put_get_range_and_delete_round_trip() {
        let store = Arc::new(Mutex::new(Store::default()));
        let app = Router::new()
            .route("/{*path}", any(s3))
            .with_state(store.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock s3");
        let address = listener.local_addr().expect("address");
        let task = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("mock s3 server");
        });
        let config = R2Config {
            account_id: "test-account".into(),
            access_key_id: "test-key".into(),
            secret_access_key: "test-secret".into(),
            bucket: "cove-test".into(),
            endpoint: Some(format!("http://127.0.0.1:{}", address.port())),
        };
        assert_eq!(
            put_object_with(&config, "media/id-1", b"hello", "image/png", 5_000).await,
            Ok("media/id-1".to_string())
        );
        assert_eq!(
            put_object_with(&config, "../bad", b"x", "image/png", 5_000).await,
            Err(R2Error::BadKey)
        );
        match get_object_with(&config, "media/id-1", None, 5_000).await {
            GetObjectResult::Found(object) => {
                assert_eq!(object.status, 200);
                assert_eq!(object.body, b"hello");
                assert_eq!(object.content_length.as_deref(), Some("5"));
                assert_eq!(object.content_range, None);
            }
            _ => panic!("full object missing"),
        }
        match get_object_with(&config, "media/id-1", Some("bytes=1-3"), 5_000).await {
            GetObjectResult::Found(object) => {
                assert_eq!(object.status, 206);
                assert_eq!(object.body, b"ell");
                assert_eq!(object.content_range.as_deref(), Some("bytes 1-3/5"));
            }
            _ => panic!("range object missing"),
        }
        assert!(matches!(
            get_object_with(&config, "media/none", None, 5_000).await,
            GetObjectResult::Missing
        ));
        assert_eq!(
            delete_object_with(&config, "media/id-1", 5_000).await,
            Ok(true)
        );
        assert!(matches!(
            get_object_with(&config, "media/id-1", None, 5_000).await,
            GetObjectResult::Missing
        ));
        assert_eq!(
            delete_object_with(&config, "media/id-1", 5_000).await,
            Ok(true)
        );
        assert_eq!(
            delete_object_with(&config, "../bad", 5_000).await,
            Err(R2Error::BadKey)
        );
        task.abort();
    }
}
