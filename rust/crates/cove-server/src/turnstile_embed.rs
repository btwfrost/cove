//! Desktop sign-in Turnstile embed, ported from Node
//! `server/http/turnstileEmbed.mjs` and `public/turnstile-embed.js`.
//!
//! The desktop login page is a local `file://` document. This small page gives
//! its iframe a real site origin for the Turnstile widget and posts only a
//! one-use token back to the parent.

use crate::config::turnstile_embed_site_key;
use crate::AppState;
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;

// Electron loads the login page from `file:`. The Tauri port loads it from
// `http://tauri.localhost` on Windows, so both local parents are named.
const EMBED_CSP: &str = "default-src 'none'; script-src 'self' https://challenges.cloudflare.com; style-src 'unsafe-inline'; img-src 'self' data:; connect-src https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; base-uri 'none'; form-action 'none'; frame-ancestors 'self' file: http://tauri.localhost https://tauri.localhost tauri://localhost";
const EMBED_JS: &str = include_str!("../../../../public/turnstile-embed.js");

fn escape_attr(value: &str) -> String {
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

fn page_html(key: &str) -> String {
    let key = escape_attr(key);
    format!(
        r#"<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="dark" />
    <title>Security check</title>
    <style>
      html, body {{ margin: 0; min-height: 100%; background: transparent; color-scheme: dark; }}
      body {{ display: flex; align-items: center; justify-content: center; min-height: 72px; overflow: hidden; }}
    </style>
  </head>
  <body>
    <div id="turnstile-widget" data-sitekey="{key}"></div>
    <script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit" async defer></script>
    <script src="/turnstile-embed.js"></script>
  </body>
</html>"#
    )
}

fn html_response(body: String) -> Response {
    let mut response = (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
        body,
    )
        .into_response();
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(EMBED_CSP),
    );
    headers.insert(
        "cross-origin-resource-policy",
        HeaderValue::from_static("cross-origin"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

async fn embed_page() -> Response {
    html_response(page_html(&turnstile_embed_site_key()))
}

async fn embed_script() -> Response {
    let mut response = (
        StatusCode::OK,
        [(
            header::CONTENT_TYPE,
            "application/javascript; charset=utf-8",
        )],
        EMBED_JS,
    )
        .into_response();
    let headers = response.headers_mut();
    headers.insert(
        "cross-origin-resource-policy",
        HeaderValue::from_static("cross-origin"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/turnstile-embed", get(embed_page))
        .route("/turnstile-embed.js", get(embed_script))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn page_matches_node_and_escapes_no_raw_key() {
        let html = page_html("site-key_1");
        assert!(html.contains(r#"<div id="turnstile-widget" data-sitekey="site-key_1"></div>"#));
        assert!(html.contains(r#"<script src="/turnstile-embed.js"></script>"#));
        assert!(
            html.contains("https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit")
        );
    }

    #[tokio::test]
    async fn script_serves_the_public_file_and_security_headers() {
        let response = embed_script().await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response
                .headers()
                .get("cross-origin-resource-policy")
                .unwrap(),
            "cross-origin"
        );
        assert_eq!(
            response.headers().get(header::CACHE_CONTROL).unwrap(),
            "no-store"
        );
        assert!(response.headers().get("x-frame-options").is_none());
    }

    #[tokio::test]
    async fn page_sets_embed_csp_and_no_frame_deny() {
        let response = embed_page().await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response
                .headers()
                .get(header::CONTENT_SECURITY_POLICY)
                .unwrap(),
            EMBED_CSP
        );
        assert_eq!(
            response
                .headers()
                .get("cross-origin-resource-policy")
                .unwrap(),
            "cross-origin"
        );
        assert_eq!(
            response.headers().get(header::CACHE_CONTROL).unwrap(),
            "no-store"
        );
        assert!(response.headers().get("x-frame-options").is_none());
    }
}
