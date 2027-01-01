use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use cove_server::{app, AppState};
use http_body_util::BodyExt;
use serde_json::Value;
use tower::ServiceExt;

fn test_app() -> axum::Router {
    app(AppState::new("test", None, None))
}

fn header_str<'a>(headers: &'a axum::http::HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|value| value.to_str().ok())
}

async fn send(request: Request<Body>) -> (StatusCode, axum::http::HeaderMap, Vec<u8>) {
    let response = test_app().oneshot(request).await.expect("response");
    let status = response.status();
    let headers = response.headers().clone();
    let body = response
        .into_body()
        .collect()
        .await
        .expect("body")
        .to_bytes()
        .to_vec();
    (status, headers, body)
}

fn request(method: &str, uri: &str) -> axum::http::request::Builder {
    Request::builder().method(method).uri(uri)
}

#[tokio::test]
async fn security_headers_and_json_headers_match_node() {
    let (status, headers, body) =
        send(request("GET", "/api/status").body(Body::empty()).unwrap()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        header_str(&headers, "content-type"),
        Some("application/json; charset=utf-8")
    );
    assert_eq!(header_str(&headers, "cache-control"), Some("no-store"));
    assert_eq!(
        header_str(&headers, "x-content-type-options"),
        Some("nosniff")
    );
    assert_eq!(header_str(&headers, "x-frame-options"), Some("DENY"));
    assert_eq!(
        header_str(&headers, "referrer-policy"),
        Some("strict-origin-when-cross-origin")
    );
    assert_eq!(
        header_str(&headers, "cross-origin-opener-policy"),
        Some("same-origin")
    );
    assert_eq!(
        header_str(&headers, "cross-origin-resource-policy"),
        Some("same-origin")
    );
    assert_eq!(header_str(&headers, "x-dns-prefetch-control"), Some("off"));
    assert_eq!(
        header_str(&headers, "x-permitted-cross-domain-policies"),
        Some("none")
    );
    assert_eq!(header_str(&headers, "origin-agent-cluster"), Some("?1"));
    assert_eq!(
        header_str(&headers, "permissions-policy"),
        Some("microphone=(self), display-capture=(self), camera=(self), geolocation=(), payment=(), usb=()")
    );
    let csp = header_str(&headers, "content-security-policy").expect("csp");
    assert!(csp.starts_with("default-src 'self'; "));
    assert!(csp.contains("frame-ancestors 'none'"));
    assert!(!csp.contains("upgrade-insecure-requests"));
    assert!(header_str(&headers, "strict-transport-security").is_none());
    let json: Value = serde_json::from_slice(&body).expect("status json");
    assert_eq!(json["ok"], false);
    assert_eq!(json["database"], "down");
}

#[tokio::test]
async fn media_json_errors_get_no_store_and_security_headers() {
    let (status, headers, body) = send(
        request("GET", "/api/media/not-a-uuid")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(
        header_str(&headers, "content-type"),
        Some("application/json; charset=utf-8")
    );
    assert_eq!(header_str(&headers, "cache-control"), Some("no-store"));
    assert_eq!(
        header_str(&headers, "x-content-type-options"),
        Some("nosniff")
    );
    assert_eq!(
        header_str(&headers, "cross-origin-resource-policy"),
        Some("same-origin")
    );
    let json: Value = serde_json::from_slice(&body).expect("error json");
    assert_eq!(json["error"], "No such file.");
}

#[tokio::test]
async fn origin_guard_blocks_cross_site_posts_before_no_store() {
    let (status, headers, body) = send(
        request("POST", "/api/auth/logout")
            .header(header::ORIGIN, "https://evil.example")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let json: Value = serde_json::from_slice(&body).expect("blocked json");
    assert_eq!(json["error"], "Cross-site request blocked.");
    assert_eq!(
        header_str(&headers, "content-type"),
        Some("application/json; charset=utf-8")
    );
    assert_eq!(
        header_str(&headers, "x-content-type-options"),
        Some("nosniff")
    );
    assert_eq!(header_str(&headers, "cache-control"), None);

    let (status, _, body) = send(
        request("POST", "/api/auth/logout")
            .header("sec-fetch-site", "cross-site")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).expect("blocked json")["error"],
        "Cross-site request blocked."
    );

    let (status, headers, body) = send(
        request("POST", "/api/auth/logout")
            .header(header::HOST, "chat.example.test")
            .header(header::ORIGIN, "http://chat.example.test")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "body: {:?}",
        String::from_utf8_lossy(&body)
    );
    assert_eq!(header_str(&headers, "cache-control"), Some("no-store"));
    assert_eq!(
        serde_json::from_slice::<Value>(&body).expect("logout json")["ok"],
        true
    );
}

#[tokio::test]
async fn auth_posts_require_a_same_origin_header() {
    for path in [
        "/api/auth/login",
        "/api/auth/register",
        "/api/auth/verify-email",
        "/api/auth/resend-code",
        "/api/auth/forgot-password",
        "/api/auth/reset-password",
        "/api/auth/recovery",
        "/api/auth/2fa",
        "/api/auth/logout",
    ] {
        let (status, _, body) = send(
            request("POST", path)
                .header(header::HOST, "chat.example.test")
                .header(header::CONTENT_TYPE, "application/json")
                .header("sec-fetch-site", "same-origin")
                .body(Body::from("{}"))
                .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{path} without Origin");
        let json: Value = serde_json::from_slice(&body).expect("blocked json");
        assert_eq!(json["error"], "Cross-site request blocked.");
    }

    let (status, _, _) = send(
        request("POST", "/api/auth/login")
            .header(header::HOST, "chat.example.test")
            .header(header::ORIGIN, "https://learnmath.top")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, _, _) = send(
        request("POST", "/api/auth/login")
            .header(header::HOST, "chat.example.test")
            .header(header::ORIGIN, "http://chat.example.test")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_ne!(status, StatusCode::FORBIDDEN);

    let (status, _, _) = send(
        request("POST", "/api/not-a-route")
            .header(header::HOST, "chat.example.test")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn json_body_rules_match_express_errors() {
    let (status, headers, body) = send(
        request("POST", "/api/auth/login")
            .header(header::HOST, "chat.example.test")
            .header(header::ORIGIN, "http://chat.example.test")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from("{"))
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(header_str(&headers, "cache-control"), Some("no-store"));
    assert_eq!(
        serde_json::from_slice::<Value>(&body).expect("error")["error"],
        "Bad request."
    );

    let (status, _, body) = send(
        request("POST", "/api/auth/login")
            .header(header::HOST, "chat.example.test")
            .header(header::ORIGIN, "http://chat.example.test")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from("\"hello\""))
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).expect("error")["error"],
        "Bad request."
    );

    let big = format!("{{\"username\":\"{}\"}}", "a".repeat(100 * 1024));
    let (status, headers, body) = send(
        request("POST", "/api/auth/login")
            .header(header::HOST, "chat.example.test")
            .header(header::ORIGIN, "http://chat.example.test")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(big))
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(header_str(&headers, "cache-control"), Some("no-store"));
    assert_eq!(
        serde_json::from_slice::<Value>(&body).expect("error")["error"],
        "That request is too large."
    );

    let (status, _, body) = send(
        request("POST", "/api/auth/login")
            .header(header::HOST, "chat.example.test")
            .header(header::ORIGIN, "http://chat.example.test")
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::CONTENT_ENCODING, "br")
            .body(Body::from("{}"))
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).expect("error")["error"],
        "Bad request."
    );
}
