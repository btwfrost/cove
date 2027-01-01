//! Public, server-rendered pages and their fixed assets.
//!
//! The written pages match the Node server: the home page for guests, the
//! plans, support, contact, donation and legal pages, plus the status page.
//! Shared wording comes from the same JSON data as the Node pages; the
//! browser helpers (`public-*.js`) are served unchanged.

use crate::status::{region_blurb, region_codes_from, region_name};
use crate::{now_ms, AppState};
use axum::{
    body::Body,
    extract::{ConnectInfo, Path, Query, Request, State},
    http::{header, HeaderMap, HeaderValue, StatusCode, Uri},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use cove_web::model::AppShell;
use cove_web::render::{escape_html, render_app_shell};
use serde_json::{json, Value};
use sqlx::Row;
use std::collections::HashMap;
use std::net::SocketAddr;

const STATUS_JS: &str = include_str!("../../../../public/public-status.js");
const STATUS_VIEW_JS: &str = include_str!("../../../../shared/statusView.js");
const PUBLIC_CONTENT_JS: &str = include_str!("../../../../shared/publicContent.js");
const PUBLIC_CSS: &str = include_str!("../../../../public/public-pages.css");
const PUBLIC_SHARED_JS: &str = include_str!("../../../../public/public-shared.js");
const PUBLIC_CONTACT_JS: &str = include_str!("../../../../public/public-contact.js");
const PUBLIC_DONATE_JS: &str = include_str!("../../../../public/public-donate.js");
const PUBLIC_SUPPORT_JS: &str = include_str!("../../../../public/public-support.js");
const PUBLIC_PAGES_JS: &str = include_str!("../../../../public/public-pages.js");
const LOGO: &str = include_str!("../../../../public/logo.svg");
const LANDING_APP: &[u8] = include_bytes!("../../../../public/landing-app.webp");
const LANDING_APP_SMALL: &[u8] = include_bytes!("../../../../public/landing-app-small.webp");
const LANDING_APP_PHONE: &[u8] = include_bytes!("../../../../public/landing-app-phone.webp");
const OG_IMAGE: &[u8] = include_bytes!("../../../../public/og.png");
const ICON_192: &[u8] = include_bytes!("../../../../public/icon-192.png");
const ICON_512: &[u8] = include_bytes!("../../../../public/icon-512.png");
const ICON_MASKABLE_512: &[u8] = include_bytes!("../../../../public/icon-maskable-512.png");
const APPLE_TOUCH_ICON: &[u8] = include_bytes!("../../../../public/apple-touch-icon.png");
const MANIFEST: &str = include_str!("../../../../public/manifest.webmanifest");
const SERVICE_WORKER: &str = include_str!("../../../../public/sw.js");
const DIRECTORY_TAGS: [&str; 8] = [
    "gaming",
    "music",
    "tech",
    "art",
    "study",
    "sports",
    "community",
    "voice",
];
const LEGAL_JSON: &str = include_str!("public_legal.json");
const CONTENT_JSON: &str = include_str!("public_content.json");
const ABOUT_BODY: &str = include_str!("public_fragments/about.html");
const FAQ_BODY: &str = include_str!("public_fragments/faq.html");
const FAQ_JSON: &str = include_str!("../../../../shared/faq.json");
const GUIDE_BODY: &str = include_str!("public_fragments/guide.html");
const DOWNLOAD_BODY: &str = include_str!("public_fragments/download.html");
const IMPORT_BODY: &str = include_str!("public_fragments/import.html");
const LANDING_BODY: &str = include_str!("public_fragments/landing.html");
const LANDING_CSS: &str = include_str!("public_fragments/landing.css");

const REVALIDATE: &str = "public, max-age=0, s-maxage=60, stale-while-revalidate=300";
const PUBLIC_HOST_FALLBACK: &str = "covevoice.com";
const ANALYTICS_SCRIPT_URL: &str = "https://stats.pastesite.com/script.js";
const ANALYTICS_WEBSITE_ID: &str = "071867d9-8de3-4ec1-8593-5a9db9e37913";

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/", get(root_page))
        .route("/about", get(about_page))
        .route("/faq", get(faq_page))
        .route("/plans", get(plans_page))
        .route("/pricing", get(plans_page))
        .route("/support", get(support_page))
        .route("/donate", get(donate_page))
        .route("/contact", get(contact_page))
        .route("/rules", get(rules_page))
        .route("/terms", get(terms_page))
        .route("/privacy", get(privacy_page))
        .route("/status", get(status_page))
        .route("/discord-alternative", get(guide_page))
        .route("/download", get(download_page))
        .route("/download/windows", get(download_rust_file))
        .route("/download/exe", get(download_rust_file))
        .route("/download/rust", get(download_rust_file))
        .route("/download/rust/exe", get(download_rust_file))
        .route("/download/standard", get(download_file))
        .route("/download/standard/exe", get(download_file))
        .route("/download/electron", get(download_file))
        .route("/download/electron/exe", get(download_file))
        .route("/import", get(import_page))
        .route("/bots", get(bots_page))
        .route("/bots/directory", get(bot_directory_page))
        .route("/servers", get(servers_page))
        .route("/servers/{guild_id}", get(server_detail_page))
        .route("/invite/{code}", get(invite_landing))
        .route("/robots.txt", get(robots_txt))
        .route("/.well-known/security.txt", get(security_txt))
        .route("/sitemap.xml", get(sitemap_xml))
        .route("/manifest.webmanifest", get(manifest))
        .route("/site.webmanifest", get(manifest))
        .route("/service-worker", get(service_worker))
        .route("/icon-192.png", get(icon_192))
        .route("/icon-512.png", get(icon_512))
        .route("/icon-maskable-512.png", get(icon_maskable_512))
        .route("/apple-touch-icon.png", get(apple_touch_icon))
        .route("/settings/account", get(settings_redirect))
        .route("/public-status.js", get(status_script))
        .route("/shared/statusView.js", get(status_view_script))
        .route("/shared/publicContent.js", get(public_content_script))
        .route("/public-shared.js", get(public_shared_script))
        .route("/public-contact.js", get(public_contact_script))
        .route("/public-donate.js", get(public_donate_script))
        .route("/public-support.js", get(public_support_script))
        .route("/public-pages.js", get(public_pages_script))
        .route("/public-pages.css", get(public_css))
        .route("/logo.svg", get(logo))
        .route("/landing-app.webp", get(landing_app))
        .route("/landing-app-small.webp", get(landing_app_small))
        .route("/landing-app-phone.webp", get(landing_app_phone))
        .route("/og.png", get(og_image))
        .route("/favicon.ico", get(favicon))
        .layer(middleware::from_fn(public_page_limiter))
}

fn site_origin() -> String {
    std::env::var("SITE_ORIGIN")
        .ok()
        .map(|value| value.trim().trim_end_matches('/').to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| format!("https://{PUBLIC_HOST_FALLBACK}"))
}

fn site_host() -> String {
    let origin = site_origin();
    let without_scheme = origin
        .split_once("://")
        .map(|(_, rest)| rest)
        .unwrap_or(&origin);
    without_scheme
        .split('/')
        .next()
        .unwrap_or(PUBLIC_HOST_FALLBACK)
        .to_string()
}

fn support_email() -> String {
    std::env::var("SUPPORT_EMAIL")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| {
            let host = site_host();
            let hostname = host.split(':').next().unwrap_or(&host);
            format!("support@{hostname}")
        })
}

fn operator_name() -> String {
    std::env::var("OPERATOR_NAME")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "the operator".to_string())
}

fn analytics_enabled() -> bool {
    let flag = std::env::var("COVE_ANALYTICS")
        .unwrap_or_default()
        .trim()
        .to_lowercase();
    if matches!(flag.as_str(), "on" | "1" | "true" | "yes") {
        return true;
    }
    if matches!(flag.as_str(), "off" | "0" | "false" | "no") {
        return false;
    }
    let host = site_host().to_lowercase();
    host == "covevoice.com" || host == "www.covevoice.com"
}

fn analytics_tag() -> String {
    if analytics_enabled() {
        format!(
            "<script defer src=\"{ANALYTICS_SCRIPT_URL}\" data-website-id=\"{ANALYTICS_WEBSITE_ID}\"></script>"
        )
    } else {
        String::new()
    }
}

fn fill_site_copy(template: &str) -> String {
    let origin = escape_html(&site_origin());
    let host = escape_html(&site_host());
    template
        .replace("https://__HOST__", &origin)
        .replace("__HOST__", &host)
        .replace("__host__", &host)
        .replace("__EMAIL__", &escape_html(&support_email()))
        .replace("__OPERATOR__", &escape_html(&operator_name()))
}

fn json_ld(value: &Value) -> String {
    serde_json::to_string(value)
        .unwrap_or_else(|_| "{}".to_string())
        .replace('<', "\\u003c")
}

fn page_schema(title: &str, description: &str, canonical: &str, origin: &str) -> String {
    json_ld(&json!({
        "@context": "https://schema.org",
        "@type": "WebPage",
        "name": title,
        "description": description,
        "url": canonical,
        "inLanguage": "en",
        "isPartOf": { "@type": "WebSite", "name": "Cove", "url": format!("{origin}/") },
    }))
}

fn faq_section(section: &str) -> Vec<(String, Vec<String>)> {
    let Ok(data) = serde_json::from_str::<Value>(FAQ_JSON) else {
        return Vec::new();
    };
    data.get(section)
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let q = item.get("q")?.as_str()?.to_string();
                    let answers = item
                        .get("a")?
                        .as_array()?
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect::<Vec<_>>();
                    Some((q, answers))
                })
                .collect()
        })
        .unwrap_or_default()
}

fn strip_html(text: &str) -> String {
    let mut plain = String::new();
    let mut in_tag = false;
    for ch in text.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => plain.push(ch),
            _ => {}
        }
    }
    plain.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn faq_entities_for(section: &str, host: &str) -> Vec<Value> {
    faq_section(section)
        .iter()
        .map(|(question, answers)| {
            let text = answers
                .iter()
                .map(|answer| strip_html(&answer.replace("{{host}}", host)))
                .collect::<Vec<_>>()
                .join(" ");
            json!({
                "@type": "Question",
                "name": question,
                "acceptedAnswer": { "@type": "Answer", "text": text },
            })
        })
        .collect()
}

fn faq_schema() -> String {
    json_ld(&json!({
        "@context": "https://schema.org",
        "@type": "FAQPage",
        "mainEntity": faq_entities_for("page", &site_host()),
    }))
}

fn guide_schema(origin: &str) -> String {
    json_ld(&json!({
        "@context": "https://schema.org",
        "@graph": [
            {
                "@type": "Article",
                "headline": "A free Discord alternative for small groups",
                "description": "Cove compared with Discord for small private groups: what it keeps, where it differs, the real limits, and how to move.",
                "datePublished": "2026-12-12",
                "dateModified": "2026-12-27",
                "inLanguage": "en",
                "image": format!("{origin}/og.png?v=2"),
                "mainEntityOfPage": format!("{origin}/discord-alternative"),
                "author": { "@type": "Organization", "name": "Cove", "url": format!("{origin}/") },
                "publisher": {
                    "@type": "Organization",
                    "name": "Cove",
                    "url": format!("{origin}/"),
                    "logo": { "@type": "ImageObject", "url": format!("{origin}/icon-512.png") },
                },
            },
            {
                "@type": "BreadcrumbList",
                "itemListElement": [
                    { "@type": "ListItem", "position": 1, "name": "Home", "item": format!("{origin}/") },
                    { "@type": "ListItem", "position": 2, "name": "Discord alternative", "item": format!("{origin}/discord-alternative") },
                ],
            },
        ],
    }))
}

fn landing_schema(origin: &str, build: &Installer, rust_version: &str) -> String {
    let faq_entities = faq_entities_for("home", &site_host());
    json_ld(&json!({
        "@context": "https://schema.org",
        "@graph": [
            {
                "@type": "WebSite",
                "name": "Cove",
                "url": format!("{origin}/"),
                "description": "A free, open source chat and voice app for small groups, with servers, channels, roles, peer-to-peer voice and a lighter Rust Windows app.",
                "inLanguage": "en",
            },
            {
                "@type": "Organization",
                "name": "Cove",
                "url": format!("{origin}/"),
                "logo": {
                    "@type": "ImageObject",
                    "url": format!("{origin}/icon-512.png"),
                    "width": 512,
                    "height": 512,
                },
                "sameAs": ["https://github.com/btwfrost/cove"],
                "contactPoint": {
                    "@type": "ContactPoint",
                    "contactType": "customer support",
                    "email": support_email(),
                    "url": format!("{origin}/contact"),
                },
            },
            {
                "@type": "SoftwareApplication",
                "name": "Cove",
                "url": format!("{origin}/"),
                "description": "Open source chat and voice app with servers, roles, channels, direct messages, screen share and peer-to-peer voice.",
                "applicationCategory": "CommunicationApplication",
                "operatingSystem": "Web, Windows 10, Windows 11",
                "softwareVersion": build.version,
                "screenshot": format!("{origin}/landing-app.webp?v=3"),
                "downloadUrl": format!("{origin}/download/standard"),
                "fileSize": format!("{}MB", build.mb),
                "license": "https://github.com/btwfrost/cove/blob/main/LICENSE",
                "codeRepository": "https://github.com/btwfrost/cove",
                "sameAs": ["https://github.com/btwfrost/cove"],
                "featureList": [
                    "Servers, text channels and folders",
                    "Roles and per-channel permissions",
                    "Threads, replies, message search and pinned messages",
                    "Direct messages and calls",
                    "Peer-to-peer voice rooms for up to eight people",
                    "Screen share",
                    "Pictures, GIFs, files and short clips",
                    "A standard Windows app that updates itself",
                    "Cove Rust Preview, the default lighter Windows app, updates itself",
                    "Two-factor sign-in and account recovery codes",
                ],
                "offers": { "@type": "Offer", "price": "0", "priceCurrency": "USD" },
            },
            {
                "@type": "SoftwareApplication",
                "name": "Cove Rust Preview",
                "url": format!("{origin}/download/rust"),
                "description": "The default lightweight Windows app for Cove, built with Rust and Tauri, with the same account, servers, chats and calls.",
                "applicationCategory": "CommunicationApplication",
                "operatingSystem": "Windows 10, Windows 11",
                "softwareVersion": rust_version,
                "downloadUrl": format!("{origin}/download/windows"),
                "license": "https://github.com/btwfrost/cove/blob/main/LICENSE",
                "codeRepository": "https://github.com/btwfrost/cove",
                "offers": { "@type": "Offer", "price": "0", "priceCurrency": "USD" },
            },
            {
                "@type": "FAQPage",
                "mainEntity": faq_entities,
            },
        ],
    }))
}

fn asset(content_type: &'static str, body: &'static str) -> Response {
    (
        [
            (header::CONTENT_TYPE, HeaderValue::from_static(content_type)),
            (header::CACHE_CONTROL, HeaderValue::from_static(REVALIDATE)),
        ],
        body,
    )
        .into_response()
}

fn binary_asset(content_type: &'static str, body: &'static [u8], cache: &'static str) -> Response {
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CACHE_CONTROL, cache)
        .body(Body::from(body))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

fn cached_html(html: String, cache: &'static str) -> Response {
    (
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("text/html; charset=utf-8"),
            ),
            (header::CACHE_CONTROL, HeaderValue::from_static(cache)),
        ],
        html,
    )
        .into_response()
}

fn private_html(html: String) -> Response {
    (
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("text/html; charset=utf-8"),
            ),
            (
                header::CACHE_CONTROL,
                HeaderValue::from_static("private, no-store"),
            ),
            (
                header::HeaderName::from_static("x-robots-tag"),
                HeaderValue::from_static("noindex, nofollow"),
            ),
        ],
        html,
    )
        .into_response()
}

async fn status_script() -> Response {
    asset("text/javascript; charset=utf-8", STATUS_JS)
}

async fn status_view_script() -> Response {
    asset("text/javascript; charset=utf-8", STATUS_VIEW_JS)
}

async fn public_content_script() -> Response {
    asset("text/javascript; charset=utf-8", PUBLIC_CONTENT_JS)
}

async fn public_shared_script() -> Response {
    asset("text/javascript; charset=utf-8", PUBLIC_SHARED_JS)
}

async fn public_contact_script() -> Response {
    asset("text/javascript; charset=utf-8", PUBLIC_CONTACT_JS)
}

async fn public_donate_script() -> Response {
    asset("text/javascript; charset=utf-8", PUBLIC_DONATE_JS)
}

async fn public_support_script() -> Response {
    asset("text/javascript; charset=utf-8", PUBLIC_SUPPORT_JS)
}

async fn public_pages_script() -> Response {
    asset("text/javascript; charset=utf-8", PUBLIC_PAGES_JS)
}

async fn public_css() -> Response {
    asset("text/css; charset=utf-8", PUBLIC_CSS)
}

async fn logo() -> Response {
    asset("image/svg+xml", LOGO)
}

async fn landing_app() -> Response {
    binary_asset("image/webp", LANDING_APP, REVALIDATE)
}

async fn landing_app_small() -> Response {
    binary_asset("image/webp", LANDING_APP_SMALL, REVALIDATE)
}

async fn landing_app_phone() -> Response {
    binary_asset("image/webp", LANDING_APP_PHONE, REVALIDATE)
}

async fn og_image() -> Response {
    binary_asset("image/png", OG_IMAGE, REVALIDATE)
}

async fn favicon() -> Response {
    binary_asset("image/png", ICON_192, "public, max-age=604800")
}

async fn icon_192() -> Response {
    binary_asset("image/png", ICON_192, REVALIDATE)
}

async fn icon_512() -> Response {
    binary_asset("image/png", ICON_512, REVALIDATE)
}

async fn icon_maskable_512() -> Response {
    binary_asset("image/png", ICON_MASKABLE_512, REVALIDATE)
}

async fn apple_touch_icon() -> Response {
    binary_asset("image/png", APPLE_TOUCH_ICON, REVALIDATE)
}

async fn manifest() -> Response {
    (
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/manifest+json; charset=utf-8"),
            ),
            (header::CACHE_CONTROL, HeaderValue::from_static(REVALIDATE)),
        ],
        MANIFEST,
    )
        .into_response()
}

async fn service_worker() -> Response {
    let build = std::env::var("COVE_BUILD")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string());
    let worker = SERVICE_WORKER.replace("__COVE_BUILD__", build.trim());
    (
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/javascript; charset=utf-8"),
            ),
            (
                header::CACHE_CONTROL,
                HeaderValue::from_static("no-store, must-revalidate"),
            ),
        ],
        worker,
    )
        .into_response()
}

async fn robots_txt() -> Response {
    let origin = site_origin();
    let body = format!(
        "User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /ws\nDisallow: /invite/\nDisallow: /g/\nDisallow: /dm/\nDisallow: /dm-invite/\nDisallow: /turnstile-embed\nDisallow: /download/windows\nDisallow: /download/exe\nDisallow: /download/standard\nDisallow: /download/electron\nDisallow: /download/rust\n\nSitemap: {origin}/sitemap.xml\n"
    );
    (
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("text/plain; charset=utf-8"),
            ),
            (
                header::CACHE_CONTROL,
                HeaderValue::from_static("public, max-age=3600"),
            ),
        ],
        body,
    )
        .into_response()
}

async fn security_txt() -> Response {
    let origin = site_origin();
    let body = format!(
        "Contact: mailto:{}\nContact: {origin}/contact\nExpires: 2028-01-01T00:00:00.000Z\nPreferred-Languages: en\nCanonical: {origin}/.well-known/security.txt\nPolicy: https://github.com/btwfrost/cove/blob/main/SECURITY.md\n",
        support_email()
    );
    (
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("text/plain; charset=utf-8"),
            ),
            (
                header::CACHE_CONTROL,
                HeaderValue::from_static("public, max-age=3600"),
            ),
        ],
        body,
    )
        .into_response()
}

async fn sitemap_xml(State(state): State<AppState>) -> Response {
    let origin = escape_html(&site_origin());
    let static_entries: [(&str, &str, &str); 16] = [
        ("/", "daily", "1.0"),
        ("/discord-alternative", "monthly", "0.8"),
        ("/servers", "daily", "0.9"),
        ("/about", "monthly", "0.7"),
        ("/faq", "monthly", "0.7"),
        ("/import", "monthly", "0.8"),
        ("/download", "weekly", "0.8"),
        ("/bots/directory", "weekly", "0.6"),
        ("/plans", "monthly", "0.7"),
        ("/support", "monthly", "0.6"),
        ("/donate", "monthly", "0.5"),
        ("/rules", "monthly", "0.6"),
        ("/terms", "monthly", "0.6"),
        ("/privacy", "monthly", "0.6"),
        ("/contact", "monthly", "0.6"),
        ("/status", "daily", "0.6"),
    ];
    let mut urls = String::new();
    for (path, frequency, priority) in static_entries {
        let loc = if path == "/" {
            format!("{origin}/")
        } else {
            format!("{origin}{path}")
        };
        urls.push_str(&format!(
            "  <url>\n    <loc>{loc}</loc>\n    <lastmod>2026-12-27</lastmod>\n    <changefreq>{frequency}</changefreq>\n    <priority>{priority}</priority>\n  </url>\n"
        ));
    }
    if let Some(pool) = state.db.as_ref() {
        if let Ok(rows) = sqlx::query(
            "SELECT id FROM guilds WHERE listed = TRUE AND directory_blocked = FALSE ORDER BY name LIMIT 500",
        )
        .fetch_all(pool)
        .await
        {
            for row in rows {
                if let Ok(id) = row.try_get::<String, _>("id") {
                    urls.push_str(&format!(
                        "  <url>\n    <loc>{origin}/servers/{}</loc>\n    <lastmod>2026-12-27</lastmod>\n    <changefreq>daily</changefreq>\n    <priority>0.7</priority>\n  </url>\n",
                        escape_html(&id)
                    ));
                }
            }
        }
    }
    let body = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">\n{urls}</urlset>\n"
    );
    (
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/xml; charset=utf-8"),
            ),
            (
                header::CACHE_CONTROL,
                HeaderValue::from_static("public, max-age=3600"),
            ),
        ],
        body,
    )
        .into_response()
}

async fn public_page_limiter(req: Request, next: Next) -> Response {
    let path = req.uri().path();
    let limited = path == "/"
        || path == "/servers"
        || path.starts_with("/servers/")
        || path == "/invite"
        || path.starts_with("/invite/")
        || path == "/bots/directory"
        || path == "/contact"
        || path == "/status";
    if limited {
        let headers = req.headers().clone();
        let peer = req
            .extensions()
            .get::<ConnectInfo<SocketAddr>>()
            .map(|ConnectInfo(peer)| peer.ip().to_string());
        let address = crate::auth::client_ip(&headers, peer);
        if !crate::auth::take_rate_limit(&format!("public-page:{address}"), 300, 60_000, now_ms()) {
            return (
                StatusCode::TOO_MANY_REQUESTS,
                [
                    (header::CONTENT_TYPE, "text/plain; charset=utf-8"),
                    (header::RETRY_AFTER, "60"),
                ],
                "Too many requests. Try again in a minute.",
            )
                .into_response();
        }
    }
    next.run(req).await
}

async fn invite_landing(State(state): State<AppState>, Path(code): Path<String>) -> Response {
    let clean = code.trim();
    if !(8..=64).contains(&clean.len()) || !clean.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return redirect_response("/app");
    }
    if clean.len() == 16 {
        return redirect_response(&format!("/app?invite={}", clean.to_ascii_lowercase()));
    }
    let row = match state.db.as_ref() {
        Some(pool) => sqlx::query(
            "SELECT e.accepted_at, g.name, u.display_name AS inviter
               FROM email_invites e
               JOIN guilds g ON g.id = e.guild_id
               LEFT JOIN users u ON u.id = e.invited_by
              WHERE e.code = $1",
        )
        .bind(clean)
        .fetch_optional(pool)
        .await
        .ok()
        .flatten(),
        None => None,
    };
    let active = row.as_ref().is_some_and(|row| {
        row.try_get::<Option<i64>, _>("accepted_at")
            .ok()
            .flatten()
            .unwrap_or(0)
            == 0
    });
    let encoded = crate::media::encode_uri_component(clean);
    let body = if active {
        let row = row.expect("active invite has a row");
        let name: String = row
            .try_get("name")
            .unwrap_or_else(|_| "Cove server".to_string());
        let inviter: Option<String> = row.try_get("inviter").ok().flatten();
        let inviter = inviter.unwrap_or_else(|| "A member".to_string());
        format!(
            r##"<section class="p-hero" style="text-align:left; margin-left:0">
        <p class="p-kicker">Email invitation</p>
        <h1>Join {name}</h1>
        <p class="p-lede" style="margin-left:0">{inviter} invited you to this server on Cove.</p>
      </section>
      <section class="p-panel">
        <p class="p-muted">A free account is needed. The link works once.</p>
        <p style="margin-top:1rem"><a class="p-btn p-btn-main" href="/app?emailInvite={encoded}">Join {name}</a></p>
        <p class="p-small">New to Cove? <a href="/app?mode=register&amp;emailInvite={encoded}">Create an account</a>.</p>
      </section>"##,
            name = escape_html(&name),
            inviter = escape_html(&inviter),
            encoded = escape_html(&encoded),
        )
    } else {
        r##"<section class="p-hero" style="text-align:left; margin-left:0">
        <p class="p-kicker">Email invitation</p>
        <h1>This invitation is gone</h1>
        <p class="p-lede" style="margin-left:0">The link was used already, or the invitation was cancelled. Ask the person who invited you for a new one.</p>
      </section>
      <section class="p-panel">
        <p><a class="p-btn p-btn-main" href="/servers">Browse public servers</a></p>
      </section>"##
            .to_string()
    };
    private_html(public_document(
        "Join a server on Cove",
        "You are invited to a Cove server. Sign in or create a free account to join.",
        &format!("/invite/{}", clean),
        &body,
        true,
        "",
    ))
}

fn has_session_cookie(headers: &HeaderMap) -> bool {
    headers.get_all(header::COOKIE).iter().any(|value| {
        value
            .to_str()
            .map(|raw| {
                raw.split(';').any(|pair| {
                    let Some((name, value)) = pair.trim().split_once('=') else {
                        return false;
                    };
                    name.trim() == crate::account::COOKIE_NAME && !value.trim().is_empty()
                })
            })
            .unwrap_or(false)
    })
}

async fn signed_in_shell() -> Response {
    private_html(render_app_shell(&AppShell::loading()))
}

async fn root_page(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if has_session_cookie(&headers) {
        return signed_in_shell().await;
    }
    landing_response(&state).await
}

async fn settings_redirect(uri: axum::http::Uri) -> Response {
    let target = match uri.query() {
        Some(query) if !query.is_empty() => format!("/app?settings=account&{query}"),
        _ => "/app?settings=account".to_string(),
    };
    redirect_response(&target)
}

const CONTENT_STYLE: &str = r##"
      :root { color-scheme: dark; }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        background: #05080e;
        color: #d7e2ee;
        font: 16px/1.65 ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      }
      a { color: #00a8fc; text-decoration: none; }
      a:hover { color: #6dcfff; }
      header, main, footer { width: min(64rem, 100% - 2.5rem); margin: 0 auto; }
      header {
        display: flex; align-items: center; gap: 0.65rem;
        padding: 1.1rem 0; border-bottom: 1px solid rgba(255,255,255,0.06);
      }
      header img { width: 30px; height: 30px; }
      header .name {
        font-weight: 650; letter-spacing: -0.01em; color: #f7fbff;
        font-size: 1.02rem; line-height: 1;
      }
      header nav { margin-left: auto; font-size: 0.9rem; display: flex; align-items: center; gap: 0.25rem; }
      header nav a {
        color: #93a4ba; text-decoration: none; padding: 0.5rem 0.7rem; border-radius: 999px;
      }
      header nav a:hover { color: #f7fbff; background: rgba(255,255,255,0.05); }
      header nav a.app { color: #08111b; background: #ffb020; font-weight: 600; padding: 0.55rem 1rem; }
      header nav a.app:hover { background: #ffd45c; color: #08111b; }
      main { padding: 2.5rem 0 3rem; }
      @media (max-width: 520px) {
        header nav { gap: 0; }
        header nav a.hide-phone { display: none; }
      }
      h1 { font-size: clamp(1.9rem, 5vw, 2.6rem); line-height: 1.15; margin: 0 0 1rem; color: #f7fbff; }
      h2 { font-size: 1.2rem; margin: 2rem 0 0.5rem; color: #f7fbff; }
      p, li { color: #93a4ba; }
      .lede { font-size: 1.1rem; color: #93a4ba; }
      .card {
        border: 1px solid #253447; border-radius: 8px; padding: 1rem 1.25rem;
        background: #111a27; margin: 1.5rem 0;
      }
      footer {
        padding: 1.5rem 0 3rem; border-top: 1px solid #253447;
        font-size: 0.9rem; color: #7d8ea5;
      }
      footer a { color: #7d8ea5; text-decoration: none; }
      footer a:hover { color: #ffe0ad; }
      footer ul { list-style: none; padding: 0; display: flex; flex-wrap: wrap; gap: 0.5rem 1rem; }
      .skip-link {
        position: absolute; left: 1rem; top: -4rem; z-index: 100;
        background: #ffb020; color: #08111b; padding: 0.6rem 1rem; border-radius: 6px;
        font-weight: 600;
      }
      .skip-link:focus { top: 1rem; color: #08111b; }
      main:focus { outline: none; }
      a:focus-visible, button:focus-visible, input:focus-visible, textarea:focus-visible, select:focus-visible {
        outline: 2px solid #3ee6ff; outline-offset: 2px;
      }
      .ml-auto { margin-left: auto; }
"##;

const HEADER: &str = r##"<header>
      <img src="/logo.svg?v=2" alt="Cove logo" width="32" height="32" />
      <a class="name" href="/">Cove</a>
      <nav>
        <a href="/servers" class="hide-phone">Servers</a>
        <a href="/about" class="hide-phone">About</a>
        <a href="/faq" class="hide-phone">Questions</a>
        <a href="/app" class="app">Open Cove</a>
      </nav>
    </header>"##;

const PUBLIC_HEADER: &str = r##"<header class="p-top">
      <div class="p-top-in">
        <a class="p-back" href="/">← Back to Cove</a>
        <nav class="p-nav" aria-label="Cove pages">
          <a href="/plans">Plans</a>
          <a href="/donate">Donate</a>
          <a href="/support">Support</a>
          <a class="p-logo" href="/" aria-label="Cove home"><img src="/logo.svg?v=2" alt="" width="26" height="26" /></a>
        </nav>
      </div>
    </header>"##;

const FOOTER: &str = r##"<footer>
        <ul>
          <li><a href="/">Open Cove</a></li>
          <li><a href="/about">About</a></li>
          <li><a href="/faq">Questions</a></li>
          <li><a href="/discord-alternative">Discord alternative</a></li>
          <li><a href="/import">Import from Discord</a></li>
          <li><a href="/servers">Public servers</a></li>
          <li><a href="/rules">Rules</a></li>
          <li><a href="/terms">Terms</a></li>
          <li><a href="/privacy">Privacy</a></li>
          <li><a href="/plans">Plans</a></li>
          <li><a href="/download">Windows download</a></li>
          <li><a href="/download/rust">Rust Preview</a></li>
          <li><a href="/donate">Donate</a></li>
          <li><a href="/support">Support</a></li>
          <li><a href="/contact">Contact</a></li>
          <li><a href="/status">Status</a></li>
          <li><a href="https://github.com/btwfrost/cove">Source on GitHub</a></li>
        </ul>
        <p>Cove is open source under the MIT licence.</p>
      </footer>"##;

fn public_document(
    title: &str,
    description: &str,
    path: &str,
    body: &str,
    public_chrome: bool,
    extra_head: &str,
) -> String {
    let origin = site_origin();
    let canonical = format!("{origin}{path}");
    let schema_block = if extra_head.contains("application/ld+json") {
        String::new()
    } else {
        format!(
            "<script type=\"application/ld+json\">\n{}\n    </script>",
            page_schema(title, description, &canonical, &origin)
        )
    };
    let header = if public_chrome { PUBLIC_HEADER } else { HEADER };
    let analytics = analytics_tag();
    format!(
        r##"<!doctype html>
<html lang="en" class="dark">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
    <title>{title}</title>
    <meta name="description" content="{description}" />
    <link rel="canonical" href="{canonical}" />
    <meta name="theme-color" content="#05080e" />
    <meta property="og:site_name" content="Cove" />
    <meta property="og:type" content="website" />
    <meta property="og:url" content="{canonical}" />
    <meta property="og:title" content="{title}" />
    <meta property="og:description" content="{description}" />
    <meta property="og:image" content="{origin}/og.png?v=2" />
    <meta property="og:image:secure_url" content="{origin}/og.png?v=2" />
    <meta property="og:image:alt" content="Cove, a calm chat and voice app for small groups" />
    <meta property="og:image:type" content="image/png" />
    <meta property="og:image:width" content="1200" />
    <meta property="og:image:height" content="630" />
    <meta property="og:locale" content="en_GB" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content="{title}" />
    <meta name="twitter:description" content="{description}" />
    <meta name="twitter:image" content="{origin}/og.png?v=2" />
    <meta name="twitter:image:alt" content="Cove, a calm chat and voice app for small groups" />
    <link rel="icon" type="image/svg+xml" href="/logo.svg?v=2" />
    <link rel="stylesheet" href="/public-pages.css" />
    <style>{style}</style>
    {extra_head}
    {schema_block}
    {analytics}
  </head>
  <body>
    <a class="skip-link" href="#main">Skip to content</a>
    {header}
    <main id="main" tabindex="-1">
{body}
    </main>
    {footer}
  </body>
</html>
"##,
        title = escape_html(title),
        description = escape_html(description),
        canonical = escape_html(&canonical),
        origin = escape_html(&origin),
        style = CONTENT_STYLE,
        extra_head = extra_head,
        schema_block = schema_block,
        analytics = analytics,
        header = header,
        body = body,
        footer = FOOTER,
    )
}

async fn about_page() -> Response {
    let body = fill_site_copy(ABOUT_BODY);
    cached_html(
        public_document(
            "About Cove — free hosted chat and voice, run by one person",
            "What Cove is, how to use the hosted service, who runs it, why peer-to-peer voice stays cheap, what the MIT licence allows, and how to report a problem.",
            "/about",
            &body,
            false,
            "",
        ),
        "public, max-age=600",
    )
}

fn faq_page_body() -> String {
    let host = site_host();
    let items = faq_section("page")
        .iter()
        .map(|(question, answers)| {
            let mut block = format!("      <h2>{}</h2>", escape_html(question));
            for answer in answers {
                block.push_str(&format!(
                    "\n      <p>{}</p>",
                    answer.replace("{{host}}", &host)
                ));
            }
            block
        })
        .collect::<Vec<_>>()
        .join("\n");
    fill_site_copy(FAQ_BODY).replace("__FAQ_ITEMS__", &items)
}

fn home_faq_html() -> String {
    let host = site_host();
    faq_section("home")
        .iter()
        .map(|(question, answers)| {
            let paragraphs = answers
                .iter()
                .map(|answer| {
                    format!(
                        "            <p>\n              {}\n            </p>",
                        answer.replace("{{host}}", &host)
                    )
                })
                .collect::<Vec<_>>()
                .join("\n");
            format!(
                "          <details>\n            <summary>{}</summary>\n{paragraphs}\n          </details>",
                escape_html(question)
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

async fn faq_page() -> Response {
    let body = faq_page_body();
    let schema = format!(
        "<script type=\"application/ld+json\">\n{}\n    </script>",
        faq_schema()
    );
    cached_html(
        public_document(
            "Cove questions — cost, privacy, voice and the Windows app",
            "Answers about Cove: free use, more servers, Rust Preview, the open source licence, self-hosting, voice quality, what is stored, deletion, self-updates, rate limits and reporting abuse.",
            "/faq",
            &body,
            false,
            &schema,
        ),
        "public, max-age=600",
    )
}

async fn guide_page() -> Response {
    let body = fill_site_copy(GUIDE_BODY);
    let origin = site_origin();
    let schema = format!(
        "<script type=\"application/ld+json\">\n{}\n    </script>",
        guide_schema(&origin)
    );
    cached_html(
        public_document(
            "Free hosted Discord alternative for small groups — Cove",
            "Cove is a free hosted Discord alternative for small private groups. Use it in your browser, compare chat, voice, roles and search, see limits, and learn how to move.",
            "/discord-alternative",
            &body,
            false,
            &schema,
        ),
        "public, max-age=600",
    )
}

async fn import_page() -> Response {
    let body = fill_site_copy(IMPORT_BODY);
    cached_html(
        public_document(
            "Import a Discord server into Cove",
            "Move a Discord server to Cove: name, icon, roles, categories, channels and topics. Read the six steps, what does not come over yet, and the limits before you start.",
            "/import",
            &body,
            false,
            "",
        ),
        "public, max-age=600",
    )
}

struct Installer {
    file: String,
    version: String,
    mb: usize,
}

fn installer() -> Installer {
    let mut fallback = Installer {
        file: format!("Cove-{}-setup.exe", crate::config::DESKTOP_FALLBACK_VERSION),
        version: crate::config::DESKTOP_FALLBACK_VERSION.to_string(),
        mb: 117,
    };
    let manifest = std::fs::read_to_string("desktop/builds/latest.yml").or_else(|_| {
        std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../desktop/builds/latest.yml"
        ))
    });
    let Ok(text) = manifest else {
        return fallback;
    };
    let mut size = 0usize;
    for line in text.lines() {
        let clean = line.trim();
        if let Some(value) = clean.strip_prefix("version:") {
            let version = value.trim().trim_matches(['\'', '"']);
            if !version.is_empty() {
                fallback.version = version.to_string();
            }
        } else if let Some(value) = clean.strip_prefix("path:") {
            let file = value.trim().trim_matches(['\'', '"']);
            if file.ends_with(".exe") {
                fallback.file = file.to_string();
            }
        } else if let Some(value) = clean.strip_prefix("size:") {
            size = value.trim().parse::<usize>().unwrap_or(0);
        }
    }
    if size > 0 {
        fallback.mb = size.div_ceil(1_048_576).max(1);
    }
    fallback
}

async fn download_page() -> Response {
    let build = installer();
    let body = fill_site_copy(DOWNLOAD_BODY)
        .replace("About 117 MB", &format!("About {} MB", build.mb))
        .replace("__RUST_VERSION__", crate::config::RUST_PREVIEW_VERSION);
    cached_html(
        public_document(
            "Download Cove for Windows — free, self-updating app",
            &format!(
                "Download Cove for Windows 10 or 11, 64-bit. Cove Rust Preview is the default lightweight app at about 4 MB; the standard Electron app is about {} MB. Both update themselves.",
                build.mb
            ),
            "/download",
            &body,
            false,
            "",
        ),
        "public, max-age=600",
    )
}

async fn download_file() -> Response {
    let build = installer();
    let version = build.version;
    let file = build.file;
    let url = format!("https://github.com/btwfrost/cove/releases/download/v{version}/{file}");
    download_redirect(&url)
}

async fn download_rust_file() -> Response {
    download_redirect(
        "https://github.com/btwfrost/cove/releases/download/rust-latest/Cove-Rust-Preview-setup.exe",
    )
}

fn download_redirect(url: &str) -> Response {
    let Ok(location) = HeaderValue::from_str(url) else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    (
        StatusCode::FOUND,
        [
            (header::LOCATION, location),
            (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
        ],
    )
        .into_response()
}

fn content_data() -> Value {
    serde_json::from_str(CONTENT_JSON).unwrap_or(Value::Null)
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn format_price(cents: i64) -> String {
    if cents == 0 {
        "Free".to_string()
    } else if cents % 100 == 0 {
        format!("${}", cents / 100)
    } else {
        format!("${}.{:02}", cents / 100, cents % 100)
    }
}

async fn plans_page(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let token = crate::account::read_token(&headers);
    let (signed_in, current_plan, plan_known) = match token {
        None => (false, "free".to_string(), true),
        Some(token) => match state.db.as_ref() {
            None => (true, "free".to_string(), false),
            Some(pool) => {
                let row = sqlx::query(
                    "SELECT u.plan FROM sessions s JOIN users u ON u.id = s.user_id
                      WHERE s.token = $1 AND s.created_at > $2",
                )
                .bind(&token)
                .bind(now_ms() as i64 - crate::account::SESSION_MS)
                .fetch_optional(pool)
                .await;
                match row {
                    Ok(Some(row)) => {
                        let plan: Option<String> = row.try_get("plan").unwrap_or(None);
                        (true, plan.unwrap_or_else(|| "free".to_string()), true)
                    }
                    Ok(None) => (false, "free".to_string(), true),
                    Err(error) => {
                        tracing::warn!(%error, "plan lookup failed on plans page");
                        (true, "free".to_string(), false)
                    }
                }
            }
        },
    };
    let data = content_data();
    let plans = data
        .get("SHOWN_PLANS")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let known_plan = if signed_in && plan_known {
        plans
            .iter()
            .find(|plan| text(plan, "id") == current_plan)
            .map(|plan| text(plan, "id").to_string())
    } else {
        None
    };
    let current_key = known_plan.as_deref().unwrap_or("free");

    let mut cards = String::new();
    for plan in &plans {
        let id = text(plan, "id");
        let paid = plan.get("priceCents").and_then(Value::as_i64).unwrap_or(0) > 0;
        let href = if id == "free" {
            if signed_in {
                "/app"
            } else {
                "/app?mode=register"
            }
        } else if signed_in {
            "/settings/account"
        } else {
            "/app?mode=register"
        };
        let action = if id == "free" {
            if signed_in {
                "Open Cove".to_string()
            } else {
                "Start free".to_string()
            }
        } else if !signed_in {
            "Make an account to upgrade".to_string()
        } else if known_plan.is_none() {
            "Manage in Account".to_string()
        } else if current_key == id {
            "Current plan".to_string()
        } else {
            format!("Choose {}", text(plan, "name"))
        };
        let features = plan
            .get("features")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(|feature| format!("<li>{}</li>", escape_html(feature)))
                    .collect::<Vec<_>>()
                    .join("")
            })
            .unwrap_or_default();
        cards.push_str(&format!(
            r##"<article class="p-card{hot}">
        {badge}
        <h2>{name}</h2>
        <p class="p-muted">{blurb}</p>
        <p class="p-price"><strong>{price}</strong>{per_month}</p>
        <ul class="p-list">{features}</ul>
        <a class="p-btn{main}" href="{href}">{action}</a>
      </article>"##,
            hot = if id == "plus" { " p-card-hot" } else { "" },
            badge = if id == "plus" {
                "<span class=\"p-badge\">Most popular</span>"
            } else {
                ""
            },
            name = escape_html(text(plan, "name")),
            blurb = escape_html(text(plan, "blurb")),
            price = format_price(plan.get("priceCents").and_then(Value::as_i64).unwrap_or(0)),
            per_month = if paid { "<span> / month</span>" } else { "" },
            features = features,
            main = if id == "plus" { " p-btn-main" } else { "" },
            href = href,
            action = escape_html(&action),
        ));
    }

    let plans_copy = data.get("PLANS_COPY").cloned().unwrap_or(Value::Null);
    let body = if signed_in {
        let (title, detail, label) = if let Some(name) = known_plan.as_ref() {
            (
                format!("You are on {name}."),
                text(&plans_copy, "signedInBody").to_string(),
                format!("{} →", text(&plans_copy, "manageLabel")),
            )
        } else {
            (
                text(&plans_copy, "unknownTitle").to_string(),
                text(&plans_copy, "unknownBody").to_string(),
                format!("{} →", text(&plans_copy, "manageLabel")),
            )
        };
        format!(
            r##"<section class="p-hero">
        <p class="p-kicker">{kicker}</p>
        <h1>{page_title}</h1>
        <p class="p-lede">{intro}</p>
      </section>
      <section class="p-grid p-plans" aria-label="Plans">{cards}</section>
      <section class="p-cta-card">
        <div>
          <p class="p-card-title">{title}</p>
          <p class="p-muted">{detail}</p>
        </div>
        <a href="/settings/account" class="p-btn p-btn-main">{label}</a>
      </section>
      <p class="p-small-center">Questions about a plan? <a href="/support">Visit Support</a>.</p>"##,
            kicker = escape_html(text(&plans_copy, "kicker")),
            page_title = escape_html(text(&plans_copy, "title")),
            intro = escape_html(text(&plans_copy, "intro")),
            cards = cards,
            title = escape_html(&title),
            detail = escape_html(&detail),
            label = escape_html(&label),
        )
    } else {
        format!(
            r##"<section class="p-hero">
        <p class="p-kicker">{kicker}</p>
        <h1>{page_title}</h1>
        <p class="p-lede">{intro}</p>
      </section>
      <section class="p-grid p-plans" aria-label="Plans">{cards}</section>
      <section class="p-cta-card">
        <div>
          <p class="p-card-title">{title}</p>
          <p class="p-muted">{detail}</p>
        </div>
        <a href="/app?mode=register" class="p-btn p-btn-main">{label} →</a>
      </section>
      <p class="p-small-center">Questions about a plan? <a href="/support">Visit Support</a>.</p>"##,
            kicker = escape_html(text(&plans_copy, "kicker")),
            page_title = escape_html(text(&plans_copy, "title")),
            intro = escape_html(text(&plans_copy, "intro")),
            cards = cards,
            title = escape_html(text(&plans_copy, "accountTitle")),
            detail = escape_html(text(&plans_copy, "accountBody")),
            label = escape_html(text(&plans_copy, "createLabel")),
        )
    };
    let html = public_document(
        "Cove plans",
        "Compare Cove plans: Free, Plus and Pro. Every plan includes chat, voice and screen share; paid plans add more servers, larger uploads and longer search.",
        "/plans",
        &body,
        true,
        "",
    );
    if signed_in {
        private_html(html)
    } else {
        cached_html(html, "public, max-age=300")
    }
}

async fn support_page(State(_state): State<AppState>, uri: Uri) -> Response {
    if let Some(query) = uri.query() {
        if query
            .split('&')
            .any(|part| part == "donation" || part.starts_with("donation="))
        {
            return redirect_response(&format!("/donate?{query}"));
        }
    }
    let data = content_data();
    let copy = data.get("SUPPORT_COPY").cloned().unwrap_or(Value::Null);
    let links = data
        .get("HELP_LINKS")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let cards = links
        .iter()
        .map(|link| {
            format!(
                r##"<a class="p-link-card" href="{href}">
            <span class="p-card-title">{title}</span>
            <span class="p-card-body">{body}</span>
            <span class="p-card-open">Open →</span>
          </a>"##,
                href = escape_html(text(link, "href")),
                title = escape_html(text(link, "title")),
                body = escape_html(text(link, "body")),
            )
        })
        .collect::<Vec<_>>()
        .join("");
    let body = format!(
        r##"<section class="p-hero">
        <p class="p-kicker">{kicker}</p>
        <h1>{title}</h1>
        <p class="p-lede">{intro}</p>
      </section>
      <section class="p-grid p-grid-3" aria-label="Help topics">{cards}</section>
      <section class="p-cta-card">
        <a href="/contact" class="p-btn p-btn-main">{message_cta}</a>
        <a href="/status" class="p-btn">{status_cta} →</a>
      </section>
      <p class="p-small-center">{gift_question} <a href="/donate">{gift_cta}</a>.</p>
      <script type="module" src="/public-support.js"></script>"##,
        kicker = escape_html(text(&copy, "kicker")),
        title = escape_html(text(&copy, "title")),
        intro = escape_html(text(&copy, "intro")),
        cards = cards,
        message_cta = escape_html(text(&copy, "messageCta")),
        status_cta = escape_html(text(&copy, "statusCta")),
        gift_question = escape_html(text(&copy, "giftQuestion")),
        gift_cta = escape_html(text(&copy, "giftCta")),
    );
    cached_html(
        public_document(
            "Support — Cove",
            "Get help with Cove: setup, invites, voice, billing, account and safety. Read the FAQ or send a private message to the operator.",
            "/support",
            &body,
            true,
            "",
        ),
        "public, max-age=300",
    )
}

fn redirect_response(location: &str) -> Response {
    match HeaderValue::from_str(location) {
        Ok(value) => (
            StatusCode::FOUND,
            [
                (header::LOCATION, value),
                (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
            ],
        )
            .into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

async fn donate_page(Query(query): Query<HashMap<String, String>>) -> Response {
    let data = content_data();
    let copy = data.get("DONATE_COPY").cloned().unwrap_or(Value::Null);
    let notice = match query.get("donation").map(String::as_str) {
        Some("thanks") => text(&copy, "thanks").to_string(),
        Some("cancelled") => text(&copy, "cancelled").to_string(),
        _ => String::new(),
    };
    let amounts = data
        .get("DONATION_AMOUNTS")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let buttons = amounts
        .iter()
        .filter_map(Value::as_i64)
        .map(|cents| {
            format!(
                "<button type=\"button\" class=\"p-gift\" data-amount=\"{cents}\">${}</button>",
                cents / 100
            )
        })
        .collect::<Vec<_>>()
        .join("");
    let links = data
        .get("DONATE_LINKS")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let link_cards = links
        .iter()
        .map(|link| {
            format!(
                r##"<a class="p-link-card" href="{href}"><span class="p-card-title">{label}</span><span class="p-card-open">Open →</span></a>"##,
                href = escape_html(text(link, "href")),
                label = escape_html(text(link, "label")),
            )
        })
        .collect::<Vec<_>>()
        .join("");
    let body = format!(
        r##"<section class="p-hero">
        <p class="p-kicker">{kicker}</p>
        <h1>{title}</h1>
        <p class="p-lede">{intro}</p>
      </section>
      <p id="donate-notice" class="p-notice" role="status"{hidden}>{notice}</p>
      <section class="p-panel" aria-labelledby="donate-amount-title">
        <h2 id="donate-amount-title">{amount_title}</h2>
        <p class="p-muted">{stripe_note}</p>
        <div class="p-gifts">{buttons}</div>
      </section>
      <section class="p-grid p-grid-3" style="margin-top: 1rem">{links}</section>
      <script type="module" src="/public-donate.js"></script>"##,
        kicker = escape_html(text(&copy, "kicker")),
        title = escape_html(text(&copy, "title")),
        intro = escape_html(text(&copy, "intro")),
        hidden = if notice.is_empty() { " hidden" } else { "" },
        notice = escape_html(&notice),
        amount_title = escape_html(text(&copy, "amountTitle")),
        stripe_note = escape_html(text(&copy, "stripeNote")),
        buttons = buttons,
        links = link_cards,
    );
    cached_html(
        public_document(
            "Donate to Cove",
            "Give once to help keep Cove online. A one-time card payment through Stripe; no account and no subscription needed.",
            "/donate",
            &body,
            true,
            "",
        ),
        "public, max-age=0, s-maxage=60",
    )
}

async fn contact_page() -> Response {
    let data = content_data();
    let copy = data.get("CONTACT_COPY").cloned().unwrap_or(Value::Null);
    let topics = data
        .get("CONTACT_TOPICS")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let topic_buttons = topics
        .iter()
        .enumerate()
        .map(|(index, topic)| {
            format!(
                "<button type=\"button\" class=\"p-topic\" data-topic=\"{}\" aria-pressed=\"{}\">{}</button>",
                escape_html(text(topic, "value")),
                if index == 0 { "true" } else { "false" },
                escape_html(text(topic, "label")),
            )
        })
        .collect::<Vec<_>>()
        .join("");
    let operator = operator_name();
    let email = support_email();
    let intro_before = format!(
        "This instance is run by {operator}, the data controller. This is a private message that only the operator can read. No other user can see it, and it is never shown on your profile. You can also write to "
    );
    let body = format!(
        r##"<section class="p-hero" style="text-align:left; margin-left:0">
        <h1>{title}</h1>
        <p class="p-lede" style="margin-left:0">{intro_before}<a href="mailto:{email}">{email}</a>.</p>
      </section>
      <form id="contact-form" class="p-form" novalidate>
        <fieldset class="p-fieldset">
          <legend>Topic</legend>
          <div class="p-topics">{topics}</div>
        </fieldset>
        <label class="p-label" for="contact-message">Your message <span id="contact-count">0 / 4000</span></label>
        <textarea class="p-input" id="contact-message" name="message" rows="6" maxlength="4000" required placeholder="{placeholder}"></textarea>
        <div class="p-note">{note}</div>
        <div class="p-actions">
          <div class="p-actions-links">
            <a href="/rules">Rules</a>
            <a href="/terms">Terms</a>
            <a href="/privacy">Privacy</a>
          </div>
          <button type="submit" id="contact-send" class="p-btn p-btn-main" disabled>{send_label}</button>
        </div>
        <p id="contact-status" class="p-notice" role="status" hidden></p>
      </form>
      <script type="module" src="/public-contact.js"></script>"##,
        title = escape_html(text(&copy, "title")),
        intro_before = escape_html(&intro_before),
        email = escape_html(&email),
        topics = topic_buttons,
        placeholder = escape_html(text(&copy, "placeholder")),
        note = escape_html(text(&copy, "note")),
        send_label = escape_html(text(&copy, "sendLabel")),
    );
    cached_html(
        public_document(
            text(&copy, "pageTitle"),
            "Send a data request, a rules question or a security report to the person who runs Cove. Only the operator can read it.",
            "/contact",
            &body,
            true,
            "",
        ),
        "public, max-age=300",
    )
}

fn legal_page(pathname: &str) -> Response {
    let docs: Value = serde_json::from_str(LEGAL_JSON).unwrap_or(Value::Null);
    let Some(doc) = docs.get(pathname) else {
        return (
            StatusCode::NOT_FOUND,
            [(
                header::CONTENT_TYPE,
                HeaderValue::from_static("text/plain; charset=utf-8"),
            )],
            "Not found",
        )
            .into_response();
    };
    let email = support_email();
    let with_email = |line: &str| line.replace("support@covevoice.com", &email);
    let title = text(doc, "title");
    let intro = escape_html(&with_email(text(doc, "intro")));
    let mut sections = String::new();
    if let Some(items) = doc.get("sections").and_then(Value::as_array) {
        for section in items {
            let lines = section
                .get("body")
                .and_then(Value::as_array)
                .map(|rows| {
                    rows.iter()
                        .filter_map(Value::as_str)
                        .map(|line| format!("<li>{}</li>", escape_html(&with_email(line))))
                        .collect::<Vec<_>>()
                        .join("")
                })
                .unwrap_or_default();
            sections.push_str(&format!(
                "<section><h2>{}</h2><ul>{}</ul></section>",
                escape_html(text(section, "heading")),
                lines
            ));
        }
    }
    let mut nav = String::new();
    for key in ["/terms", "/privacy", "/rules"] {
        if let Some(item) = docs.get(key) {
            let style = if key == pathname {
                " style=\"color:#edf4fc\""
            } else {
                ""
            };
            nav.push_str(&format!(
                "<a href=\"{}\"{}>{}</a>",
                key,
                style,
                escape_html(text(item, "title"))
            ));
        }
    }
    let body = format!(
        r##"<article class="p-legal">
        <h1>{title}</h1>
        <p class="p-lede" style="margin-left:0">{intro}</p>
        {sections}
        <nav class="p-legal-nav" aria-label="Legal pages">
          {nav}
          <span class="ml-auto">Questions: <a href="/contact">contact page</a> · <a href="mailto:{email}">{email}</a></span>
          <a href="/status">Status</a>
        </nav>
      </article>"##,
        title = escape_html(title),
        intro = intro,
        sections = sections,
        nav = nav,
        email = escape_html(&email),
    );
    let description = match pathname {
        "/rules" => "The short rules for Cove: no harassment, no spam, no illegal content, no scraping. How to report a message or a person to the operator.",
        "/terms" => "What you agree to when you use Cove: your account, your content, fair use, the MIT licence for the code, and how the service can change.",
        _ => "What Cove stores, where it sits, how long it stays, the cookie-free Umami analytics, and how to ask for a copy or for deletion: messages, pictures, sign-in and technical logs.",
    };
    cached_html(
        public_document(
            &format!("{title} — Cove"),
            description,
            pathname,
            &body,
            true,
            "",
        ),
        "public, max-age=300",
    )
}

async fn rules_page() -> Response {
    legal_page("/rules")
}

async fn terms_page() -> Response {
    legal_page("/terms")
}

async fn privacy_page() -> Response {
    legal_page("/privacy")
}

fn directory_card(server: &Value) -> String {
    let id = text(server, "id");
    let encoded = escape_html(&crate::media::encode_uri_component(id));
    let href = format!("/servers/{id_encoded}", id_encoded = encoded);
    let join_href = format!("/app?join={encoded}");
    let name = text(server, "name");
    let blurb = text(server, "directory_blurb").trim();
    let line = if blurb.is_empty() {
        "A public Cove server."
    } else {
        blurb
    };
    let count = server
        .get("member_count")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let color = server
        .get("icon_color")
        .and_then(Value::as_str)
        .filter(|value| {
            value.len() == 7
                && value.starts_with('#')
                && value[1..].chars().all(|ch| ch.is_ascii_hexdigit())
        })
        .unwrap_or("#ffb020");
    let icon = match server.get("icon_media_id").and_then(Value::as_str) {
        Some(media) if !media.is_empty() => format!(
            "<img src=\"/api/media/{}\" alt=\"\" loading=\"lazy\" style=\"width:100%;height:100%;object-fit:cover\" />",
            crate::media::encode_uri_component(media)
        ),
        _ => escape_html(
            &name
                .chars()
                .next()
                .unwrap_or('?')
                .to_uppercase()
                .to_string(),
        ),
    };
    let official = server
        .get("directory_official")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let official_badge = if official {
        r##" <span style="display:inline-block;font-size:.68rem;letter-spacing:.04em;text-transform:uppercase;color:#fff;background:#ffb020;border-radius:999px;padding:.08rem .42rem">Official</span>"##
    } else {
        ""
    };
    let tags = server
        .get("directory_tags")
        .and_then(Value::as_array)
        .map(|values| {
            values
                .iter()
                .filter_map(Value::as_str)
                .filter(|tag| DIRECTORY_TAGS.contains(tag))
                .map(|tag| {
                    format!(
                        "<a href=\"/servers?tag={}\" style=\"font-size:.68rem;letter-spacing:.03em;text-transform:uppercase;color:#ffe0ad;border:1px solid #3c45a5;border-radius:999px;padding:.08rem .42rem;text-decoration:none\">{}</a>",
                        escape_html(&crate::media::encode_uri_component(tag)),
                        escape_html(&format!("{}{}", tag[..1].to_ascii_uppercase(), &tag[1..]))
                    )
                })
                .collect::<Vec<_>>()
                .join("")
        })
        .unwrap_or_default();
    let tags_line = if tags.is_empty() {
        String::new()
    } else {
        format!(
            "<div style=\"display:flex;flex-wrap:wrap;gap:.3rem;margin-top:.4rem\">{tags}</div>"
        )
    };
    format!(
        r##"<article class="p-panel" style="margin:0;display:flex;gap:.85rem;align-items:flex-start">
            <a href="{join_href}" aria-hidden="true" tabindex="-1" style="width:46px;height:46px;border-radius:13px;flex:none;display:grid;place-items:center;overflow:hidden;font-weight:700;font-size:1.1rem;color:#fff;text-decoration:none;background:{color}">{icon}</a>
            <div style="min-width:0;flex:1">
              <h2 class="p-card-title" style="margin:0"><a href="{href}" style="color:#f7fbff">{name}</a>{official_badge}</h2>
              <p class="p-muted" style="margin:.15rem 0 0">{line}</p>
              <p class="p-small" style="margin:.3rem 0 0;color:#64748b">{count} {member}</p>
              {tags_line}
            </div>
            <a class="p-btn p-btn-main" style="flex:none;padding:.45rem .85rem;font-size:.85rem;text-decoration:none" href="{join_href}">Join</a>
          </article>"##,
        join_href = escape_html(&join_href),
        href = escape_html(&href),
        name = escape_html(name),
        color = escape_html(color),
        icon = icon,
        official_badge = official_badge,
        line = escape_html(line),
        count = count,
        member = if count == 1 { "member" } else { "members" },
        tags_line = tags_line,
    )
}

async fn servers_page(
    State(state): State<AppState>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let active_tag = query
        .get("tag")
        .map(|value| value.trim().to_lowercase())
        .filter(|value| DIRECTORY_TAGS.contains(&value.as_str()));
    let list = public_server_rows(&state, None, active_tag.as_deref()).await;
    let cards = list
        .iter()
        .map(directory_card)
        .collect::<Vec<_>>()
        .join("\n");
    let mut filters = format!(
        "<a href=\"/servers\"{}{}>All</a>",
        if active_tag.is_none() {
            " aria-current=\"page\" style=\"color:#fff;background:#ffb020;border-color:#ffb020\""
        } else {
            " style=\"color:#94a3b8;border:1px solid #253447;border-radius:999px;padding:.25rem .7rem;text-decoration:none;font-size:.82rem\""
        },
        ""
    );
    for tag in DIRECTORY_TAGS {
        let active = active_tag.as_deref() == Some(tag);
        filters.push_str(&format!(
            "<a href=\"/servers?tag={}\"{}>{}</a>",
            escape_html(tag),
            if active {
                " aria-current=\"page\" style=\"color:#fff;background:#ffb020;border-color:#ffb020;border-radius:999px;padding:.25rem .7rem;text-decoration:none;font-size:.82rem\""
            } else {
                " style=\"color:#94a3b8;border:1px solid #253447;border-radius:999px;padding:.25rem .7rem;text-decoration:none;font-size:.82rem\""
            },
            escape_html(&format!("{}{}", tag[..1].to_ascii_uppercase(), &tag[1..]))
        ));
    }
    let filter_nav = format!(
        "<nav style=\"display:flex;flex-wrap:wrap;gap:.4rem;margin:1rem 0\" aria-label=\"Filter servers by topic\">{filters}</nav>"
    );
    let empty_message = if active_tag.is_some() {
        "No server uses this tag yet. Try another topic, or All."
    } else {
        "A server owner can list a server in the public directory from server settings. Until then, use an invite code in the app."
    };
    let body = if list.is_empty() {
        format!(
            r##"<section class="p-hero">
        <p class="p-kicker">Servers</p>
        <h1>Public servers</h1>
        <p class="p-lede">Servers whose owners chose to list them. Open one and join with your account, or make your own.</p>
      </section>
      {filter_nav}
      <div class="p-panel"><h2>No public servers yet</h2><p class="p-muted">{empty_message}</p></div>"##,
            filter_nav = filter_nav,
            empty_message = escape_html(empty_message),
        )
    } else {
        format!(
            r##"<section class="p-hero">
        <p class="p-kicker">Servers</p>
        <h1>Public servers</h1>
        <p class="p-lede">Servers whose owners chose to list them. Open one and join with your account, or make your own.</p>
      </section>
      {filter_nav}
      <section class="p-grid p-grid-3" aria-label="Public servers">{cards}</section>"##,
            filter_nav = filter_nav,
            cards = cards,
        )
    };
    let canonical = match active_tag.as_deref() {
        Some(tag) => format!("/servers?tag={}", crate::media::encode_uri_component(tag)),
        None => "/servers".to_string(),
    };
    cached_html(
        public_document(
            "Public servers — Cove",
            "Browse public Cove servers. Each one was listed by its owner; open a page to see more and join with your account.",
            &canonical,
            &body,
            true,
            "",
        ),
        "public, max-age=60, s-maxage=300, stale-while-revalidate=600",
    )
}

async fn public_server_rows(state: &AppState, only: Option<&str>, tag: Option<&str>) -> Vec<Value> {
    let Some(pool) = state.db.as_ref() else {
        return Vec::new();
    };
    let select = "SELECT g.id, g.name, g.icon_color, g.icon_media_id, g.directory_blurb,
                        g.directory_tags, g.directory_official,
                        (SELECT count(*)::int FROM guild_members m WHERE m.guild_id = g.id) AS member_count
                   FROM guilds g";
    let rows = if let Some(id) = only {
        sqlx::query(&format!(
            "{select} WHERE g.id = $1 AND g.listed = TRUE AND g.directory_blocked = FALSE LIMIT 1"
        ))
        .bind(id)
        .fetch_all(pool)
        .await
    } else if let Some(tag) = tag {
        sqlx::query(&format!(
            "{select} WHERE g.listed = TRUE AND g.directory_blocked = FALSE
                AND $1 = ANY(g.directory_tags)
              ORDER BY g.directory_official DESC, g.directory_featured DESC,
                       member_count DESC, g.name ASC
              LIMIT 60"
        ))
        .bind(tag)
        .fetch_all(pool)
        .await
    } else {
        sqlx::query(&format!(
            "{select} WHERE g.listed = TRUE AND g.directory_blocked = FALSE
              ORDER BY g.directory_official DESC, g.directory_featured DESC,
                       member_count DESC, g.name ASC
              LIMIT 60"
        ))
        .fetch_all(pool)
        .await
    };
    match rows {
        Ok(rows) => rows
            .into_iter()
            .map(|row| {
                let tags: Vec<String> = row
                    .try_get::<Option<Vec<String>>, _>("directory_tags")
                    .ok()
                    .flatten()
                    .unwrap_or_default();
                serde_json::json!({
                    "id": row.try_get::<Option<String>, _>("id").ok().flatten().unwrap_or_default(),
                    "name": row.try_get::<Option<String>, _>("name").ok().flatten().unwrap_or_else(|| "Cove server".to_string()),
                    "icon_color": row.try_get::<Option<String>, _>("icon_color").ok().flatten().unwrap_or_default(),
                    "icon_media_id": row.try_get::<Option<String>, _>("icon_media_id").ok().flatten(),
                    "directory_blurb": row.try_get::<Option<String>, _>("directory_blurb").ok().flatten().unwrap_or_default(),
                    "directory_tags": tags,
                    "directory_official": row.try_get::<Option<bool>, _>("directory_official").ok().flatten().unwrap_or(false),
                    "member_count": row.try_get::<Option<i32>, _>("member_count").ok().flatten().unwrap_or(0),
                })
            })
            .collect(),
        Err(error) => {
            tracing::warn!(%error, "public server directory lookup failed");
            Vec::new()
        }
    }
}

async fn server_detail_page(
    State(state): State<AppState>,
    Path(guild_id): Path<String>,
) -> Response {
    if !crate::preferences::is_uuid(&guild_id) {
        return redirect_response("/servers");
    }
    let list = public_server_rows(&state, Some(&guild_id), None).await;
    let Some(server) = list.first() else {
        return redirect_response("/servers");
    };
    let name = escape_html(text(server, "name"));
    let blurb = text(server, "directory_blurb").trim();
    let line = if blurb.is_empty() {
        "A public Cove server."
    } else {
        blurb
    };
    let count = server
        .get("member_count")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let id = text(server, "id");
    let body = format!(
        r##"<section class="p-hero" style="text-align:left; margin-left:0">
        <p class="p-kicker">Public server</p>
        <h1>{name}</h1>
        <p class="p-lede" style="margin-left:0">{line}</p>
      </section>
      <section class="p-panel">
        <h2>{count} {member}</h2>
        <p class="p-muted">This server is listed in the public directory. Channels and messages stay private until you join.</p>
        <p style="margin-top:1rem"><a class="p-btn p-btn-main" href="/app?join={join_id}">Open Cove to join</a></p>
      </section>
      <p class="p-small-center"><a href="/servers">← All public servers</a></p>"##,
        name = name,
        line = escape_html(line),
        count = count,
        member = if count == 1 { "member" } else { "members" },
        join_id = escape_html(&crate::media::encode_uri_component(id)),
    );
    let path = format!("/servers/{}", crate::media::encode_uri_component(id));
    cached_html(
        public_document(
            &format!("{} — Cove", text(server, "name")),
            "A public Cove server. Open it to see more and join with your account.",
            &path,
            &body,
            true,
            "",
        ),
        "public, max-age=300, s-maxage=900, stale-while-revalidate=3600",
    )
}

async fn bots_page() -> Response {
    let body = r##"<section class="p-hero">
        <p class="p-kicker">Extend Cove</p>
        <h1>Bots for developers</h1>
        <p class="p-lede">Bots are separate Cove accounts that read and write messages with a token. Make a small helper for your server, then publish it if you want other servers to find it.</p>
      </section>
      <section class="p-panel">
        <h2>What bots can do</h2>
        <p class="p-muted">Reply to commands, post updates, and keep information in one place. A bot only acts in servers and channels that give it permission.</p>
        <h2>Publish a bot</h2>
        <p class="p-muted">Bot owners write a short description and can choose to list the bot in the public directory. The listing shows its name, handle and description. It never shows a token or a server.</p>
        <p style="margin-top:1rem"><a class="p-btn p-btn-main" href="/bots/directory">Browse the bot directory →</a></p>
      </section>"##;
    cached_html(
        public_document(
            "Bots for developers — Cove",
            "Bots for Cove: small helpers that read and write messages with a token.",
            "/bots",
            body,
            true,
            "",
        ),
        "public, max-age=300",
    )
}

async fn bot_directory_page(State(state): State<AppState>) -> Response {
    let rows = match state.db.as_ref() {
        Some(pool) => sqlx::query(
            "SELECT b.description, u.username, u.display_name, u.avatar_color, u.avatar_media_id
               FROM bots b JOIN users u ON u.id = b.user_id
              WHERE b.listed = TRUE
              ORDER BY b.created_at DESC
              LIMIT 60",
        )
        .fetch_all(pool)
        .await
        .unwrap_or_default(),
        None => Vec::new(),
    };
    let cards: Vec<String> = rows
        .iter()
        .map(|row| {
            let description: String = row.try_get("description").ok().flatten().unwrap_or_default();
            let username: String = row.try_get("username").ok().flatten().unwrap_or_default();
            let display_name: String = row
                .try_get("display_name")
                .ok()
                .flatten()
                .unwrap_or_else(|| username.clone());
            let avatar_color: Option<String> = row.try_get("avatar_color").ok().flatten();
            let color = avatar_color
                .filter(|value| {
                    value.len() == 7
                        && value.starts_with('#')
                        && value[1..].chars().all(|ch| ch.is_ascii_hexdigit())
                })
                .unwrap_or_else(|| "#ffb020".to_string());
            let avatar_media: Option<String> = row.try_get("avatar_media_id").ok().flatten();
            let avatar = match avatar_media.filter(|value| !value.is_empty()) {
                Some(media) => format!(
                    "<img src=\"/api/media/{}\" alt=\"\" loading=\"lazy\" style=\"width:100%;height:100%;object-fit:cover\" />",
                    crate::media::encode_uri_component(&media)
                ),
                None => escape_html(
                    &display_name
                        .chars()
                        .next()
                        .unwrap_or('?')
                        .to_uppercase()
                        .to_string(),
                ),
            };
            format!(
                r##"<li class="p-panel" style="margin:0;display:flex;gap:.85rem;align-items:flex-start">
          <span style="width:44px;height:44px;border-radius:50%;flex:none;display:grid;place-items:center;overflow:hidden;font-weight:700;color:#fff;background:{color}">{avatar}</span>
          <div style="min-width:0">
            <h2 class="p-card-title" style="margin:0">{name}</h2>
            <p class="p-small" style="margin:.1rem 0 0">@{username}</p>
            <p class="p-muted" style="margin:.4rem 0 0">{description}</p>
          </div>
        </li>"##,
                color = escape_html(&color),
                avatar = avatar,
                name = escape_html(&display_name),
                username = escape_html(&username),
                description = escape_html(&description),
            )
        })
        .collect();
    let list = if cards.is_empty() {
        r##"<div class="p-panel"><p class="p-muted" style="margin:0">No bot is listed yet. A bot owner can publish one from the bots page.</p></div>"##.to_string()
    } else {
        format!(
            r##"<ul style="list-style:none;padding:0;margin:1.5rem 0;display:grid;gap:.9rem;grid-template-columns:repeat(auto-fill,minmax(20rem,1fr))">{}</ul>"##,
            cards.join("\n")
        )
    };
    let body = format!(
        r##"<section class="p-hero">
        <p class="p-kicker">Public directory</p>
        <h1>Bot directory</h1>
        <p class="p-lede">Bots that their owners chose to show. A bot is its own account: it reads and writes messages with a token, and the person who runs it is responsible for it.</p>
      </section>
      {list}
      <section class="p-panel">
        <h2>Publish your bot</h2>
        <p class="p-muted">Open the <a href="/bots">bots page</a>, pick a bot, and write a short description. Then turn on <strong>List in the public directory</strong>. The listing shows the name, the handle and the description, never a token or a server.</p>
      </section>"##,
        list = list,
    );
    cached_html(
        public_document(
            "Cove bot directory — bots for your server",
            "Bots that their owners publish for Cove. Read what each one does, then add it from your server.",
            "/bots/directory",
            &body,
            true,
            "",
        ),
        "public, max-age=60, s-maxage=300, stale-while-revalidate=600",
    )
}

fn region_sentence(codes: &[String]) -> String {
    let names: Vec<String> = codes.iter().map(|code| region_name(code)).collect();
    match names.len() {
        0 => "several places".to_string(),
        1 => names[0].clone(),
        _ => format!(
            "{} and {}",
            names[..names.len() - 1].join(", "),
            names[names.len() - 1]
        ),
    }
}

async fn pinned_servers(state: &AppState) -> Vec<Value> {
    let Some(pool) = state.db.as_ref() else {
        return Vec::new();
    };
    let rows = sqlx::query(
        "SELECT g.id, g.name, g.directory_blurb,
                (SELECT count(*)::int FROM guild_members m WHERE m.guild_id = g.id) AS member_count
           FROM guilds g
          WHERE g.listed = TRUE AND g.directory_blocked = FALSE AND g.directory_official = TRUE
          ORDER BY g.directory_featured DESC, member_count DESC, g.name ASC
          LIMIT 4",
    )
    .fetch_all(pool)
    .await;
    match rows {
        Ok(rows) => rows
            .into_iter()
            .map(|row| {
                let name: Option<String> = row.try_get("name").ok();
                let blurb: Option<String> = row.try_get("directory_blurb").ok();
                let members: Option<i32> = row.try_get("member_count").ok();
                serde_json::json!({
                    "id": row.try_get::<Option<String>, _>("id").ok().flatten().unwrap_or_default(),
                    "name": name.unwrap_or_else(|| "Cove server".to_string()),
                    "directory_blurb": blurb.unwrap_or_default(),
                    "member_count": members.unwrap_or(0),
                })
            })
            .collect(),
        Err(error) => {
            tracing::warn!(%error, "landing pinned server lookup failed");
            Vec::new()
        }
    }
}

fn community_section(servers: &[Value]) -> String {
    if servers.is_empty() {
        return String::new();
    }
    let cards = servers
        .iter()
        .map(|server| {
            let name = text(server, "name");
            let name: String = name.chars().take(60).collect();
            let blurb = text(server, "directory_blurb").trim();
            let line: String = if blurb.is_empty() {
                "A public Cove server.".chars().take(120).collect()
            } else {
                blurb.chars().take(120).collect()
            };
            let count = server.get("member_count").and_then(Value::as_i64).unwrap_or(0);
            let id = text(server, "id");
            let href = if id.is_empty() {
                "/servers".to_string()
            } else {
                format!("/servers/{}", crate::media::encode_uri_component(id))
            };
            format!(
                r##"<li>
            <a class="l-community-card" href="{href}">
              <b>{name}<span class="l-check" role="img" aria-label="Official Cove server" title="Official Cove server">✓</span></b>
              <span>{line}</span>
              <em>{count} {member} · Official</em>
            </a>
          </li>"##,
                href = escape_html(&href),
                name = escape_html(&name),
                line = escape_html(&line),
                count = count,
                member = if count == 1 { "member" } else { "members" },
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    format!(
        r##"<section class="l-sec l-community" id="community" aria-labelledby="community-title">
        <p class="l-label">Community</p>
        <h2 class="l-h2" id="community-title">Official servers</h2>
        <p class="l-sub">
          Servers the Cove team runs. Open one, look around, and say hello.
        </p>
        <ul class="l-community-list">
{cards}
        </ul>
        <p class="l-place-foot"><a href="/servers">See all public servers</a>.</p>
      </section>"##,
        cards = cards,
    )
}

fn places_label(count: usize) -> String {
    format!("{count} {}", if count == 1 { "place" } else { "places" })
}

async fn landing_response(state: &AppState) -> Response {
    let codes = region_codes_from(std::env::var("COVE_REGIONS").ok().as_deref());
    let region_count = places_label(codes.len());
    let region_count_n = codes.len().to_string();
    let places = codes
        .iter()
        .map(|code| {
            format!(
                "<div class=\"l-place\"><b>{}</b><span>{}</span><em>{}</em></div>",
                escape_html(&region_name(code)),
                escape_html(&region_blurb(code)),
                escape_html(code),
            )
        })
        .collect::<Vec<_>>()
        .join("");
    let servers = pinned_servers(state).await;
    let build = installer();
    let body = fill_site_copy(LANDING_BODY)
        .replace("__COMMUNITY__", &community_section(&servers))
        .replace("__HOME_FAQ__", &home_faq_html())
        .replace("__REGION_COUNT_N__", &region_count_n)
        .replace("__REGION_COUNT__", &region_count)
        .replace("__WHERE__", &escape_html(&region_sentence(&codes)))
        .replace("__PLACES__", &places)
        .replace("__MB__", &build.mb.to_string());
    let title = "Cove — free Discord alternative for chat and voice";
    let description = "Cove is a free Discord alternative for small groups: chat, voice and screen sharing in your browser. No ads, no Nitro, and a lighter Rust Windows app.";
    let origin = site_origin();
    let canonical = format!("{origin}/");
    let schema = landing_schema(&origin, &build, crate::config::RUST_PREVIEW_VERSION);
    let analytics = analytics_tag();
    let html = format!(
        r##"<!doctype html>
<html lang="en" class="dark">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
    <title>{title}</title>
    <meta name="description" content="{description}" />
    <link rel="canonical" href="{canonical}" />
    <meta name="theme-color" content="#05080e" />
    <meta property="og:site_name" content="Cove" />
    <meta property="og:type" content="website" />
    <meta property="og:url" content="{canonical}" />
    <meta property="og:title" content="{title}" />
    <meta property="og:description" content="{description}" />
    <meta property="og:image" content="{origin}/og.png?v=2" />
    <meta property="og:image:secure_url" content="{origin}/og.png?v=2" />
    <meta property="og:image:alt" content="Cove, a calm chat and voice app for small groups" />
    <meta property="og:image:type" content="image/png" />
    <meta property="og:image:width" content="1200" />
    <meta property="og:image:height" content="630" />
    <meta property="og:locale" content="en_GB" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content="{title}" />
    <meta name="twitter:description" content="{description}" />
    <meta name="twitter:image" content="{origin}/og.png?v=2" />
    <meta name="twitter:image:alt" content="Cove, a calm chat and voice app for small groups" />
    <link rel="icon" type="image/svg+xml" href="/logo.svg?v=2" />
    <link rel="preload" as="image" href="/landing-app.webp?v=3" fetchpriority="high" />
    <style>{css}</style>
    <script type="application/ld+json">
{schema}
    </script>
    {analytics}
  </head>
  <body>
{body}
  </body>
</html>
"##,
        title = escape_html(title),
        description = escape_html(description),
        canonical = escape_html(&canonical),
        origin = escape_html(&origin),
        css = LANDING_CSS,
        schema = schema,
        analytics = analytics,
        body = body,
    );
    cached_html(html, "public, max-age=300, s-maxage=600")
}

async fn status_page() -> Response {
    cached_html(STATUS_PAGE.to_string(), "public, max-age=0, s-maxage=30")
}

// IDs and classes match the shared Node status helper. Values are placeholders
// until the helper receives an API response; they do not claim a service is up.
const STATUS_PAGE: &str = r##"<!doctype html>
<html lang="en" class="dark">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Status — Cove</title>
  <meta name="description" content="Live health of Cove: the app, the database, open connections, voice rooms and peer machines, refreshed every minute.">
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body { margin: 0; background: #05080e; color: #d7e2ee; font: 16px/1.65 ui-sans-serif, system-ui, sans-serif; }
    a { color: #00a8fc; text-decoration: none; }
    a:hover { color: #6dcfff; }
    main, footer { width: min(64rem, 100% - 2.5rem); margin: 0 auto; }
    main { padding: 2.5rem 0 3rem; }
    h1, h2 { color: #f7fbff; }
    h1 { font-size: clamp(1.9rem, 5vw, 2.6rem); line-height: 1.15; margin: 0 0 1rem; }
    h2 { font-size: 1.2rem; }
    p, li { color: #93a4ba; }
    footer { padding: 1.5rem 0 3rem; border-top: 1px solid #253447; font-size: .9rem; }
    footer a { color: #7d8ea5; margin-right: 1rem; }
    .skip-link { position: absolute; top: -4rem; left: 1rem; background: #ffb020; color: #08111b; padding: .6rem 1rem; }
    .skip-link:focus { top: 1rem; }
    a:focus-visible { outline: 2px solid #3ee6ff; outline-offset: 2px; }
  </style>
  <link rel="stylesheet" href="/public-pages.css">
  <script type="module" src="/public-status.js"></script>
</head>
<body>
<a class="skip-link" href="#main">Skip to content</a>
<header class="p-top"><div class="p-top-in">
  <a class="p-back" href="/">← Back to Cove</a>
  <nav class="p-nav" aria-label="Cove pages">
    <a href="/plans">Plans</a><a href="/donate">Donate</a><a href="/support">Support</a>
    <a class="p-logo" href="/" aria-label="Cove home"><img src="/logo.svg?v=2" alt="" width="26" height="26"></a>
  </nav>
</div></header>
<main id="main" tabindex="-1">
  <h1>Cove Status</h1>
  <p class="p-lede" style="margin-left:0">Live health of the app, database, voice and peer network.</p>
  <div id="status-card" class="p-status-card p-loading" role="status">
    <span id="status-icon" class="p-status-icon" aria-hidden="true">!</span>
    <div class="min-w-0"><p id="status-title" class="p-status-title">Checking…</p><p id="status-detail" class="p-status-detail">One moment.</p></div>
  </div>
  <section id="status-regions-panel" class="p-panel-dark" aria-labelledby="servers-title" hidden>
    <h2 id="servers-title">Where Cove runs</h2><p id="status-region-summary"></p>
    <ul id="status-regions" class="p-regions"></ul>
    <p class="mt-3" style="color:#80848e;font-size:0.72rem">A check can be a few seconds old. Cove keeps each answer for a few seconds so a far machine is not asked again and again.</p>
  </section>
  <section id="status-peers-panel" class="p-panel-dark" aria-labelledby="peers-title">
    <div class="p-panel-head"><div class="min-w-0"><h2 id="peers-title">Peer health</h2><p id="status-peer-summary">Checking the peer network.</p></div><span id="status-peer-badge" class="p-peer-badge">Checking…</span></div>
    <div id="status-peer-rows" class="p-services">
      <div class="p-service"><span class="p-service-name">Peers answering</span><span id="peer-answered" class="p-service-value">Checking…</span></div>
      <div class="p-service"><span class="p-service-name">Voice seat check</span><span id="peer-drift" class="p-service-value">Checking…</span></div>
      <div class="p-service"><span class="p-service-name">Peer errors since start</span><span id="peer-errors" class="p-service-value">—</span></div>
      <div class="p-service"><span class="p-service-name">Events delivered twice</span><span id="peer-duplicates" class="p-service-value">—</span></div>
    </div>
  </section>
  <h2 style="margin:1.5rem 0 0;font-size:0.92rem">Services</h2>
  <div class="p-services">
    <div class="p-service"><span class="p-service-name">App and API</span><span id="svc-app" class="p-service-value">Checking…</span></div>
    <div class="p-service"><span class="p-service-name">Database at last start</span><span id="svc-db" class="p-service-value">Checking…</span></div>
    <div class="p-service"><span class="p-service-name">Accounts</span><span id="svc-users" class="p-service-value">—</span></div>
    <div class="p-service"><span class="p-service-name">Servers</span><span id="svc-guilds" class="p-service-value">—</span></div>
    <div class="p-service"><span class="p-service-name">Messages</span><span id="svc-messages" class="p-service-value">—</span></div>
    <div class="p-service"><span class="p-service-name">Open connections</span><span id="svc-connections" class="p-service-value">—</span></div>
    <div class="p-service"><span class="p-service-name">Voice rooms in use</span><span id="svc-voice" class="p-service-value">—</span></div>
    <div class="p-service"><span class="p-service-name">Peer network</span><span id="svc-peers" class="p-service-value">Checking…</span></div>
    <div class="p-service"><span class="p-service-name">Sign-in email</span><span id="svc-email" class="p-service-value">Checking…</span></div>
  </div>
  <p id="status-counts" class="mt-2" style="color:#80848e;font-size:0.72rem" hidden></p>
  <div id="status-email-alert" class="p-notice p-notice-error" hidden></div>
  <p id="status-uptime" style="margin:1.3rem 0 0;color:#80848e;font-size:0.78rem">If something looks wrong, send a private message from the <a href="/contact">contact page</a>.</p>
  <noscript>JavaScript is needed to load the current status. You can also read <a href="/api/status">the status API</a>.</noscript>
  <nav class="p-legal-nav" aria-label="Page links"><a href="/rules">Rules</a><a href="/terms">Terms</a><a href="/privacy">Privacy</a><a href="/contact">Contact</a><a href="/app">Open Cove</a></nav>
</main>
<footer><a href="/about">About</a><a href="/faq">Questions</a><a href="/status">Status</a><a href="https://github.com/btwfrost/cove">Source on GitHub</a><p>Cove is open source under the MIT licence.</p></footer>
</body>
</html>"##;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn place_count_reads_correctly_for_one_or_more_places() {
        assert_eq!(places_label(1), "1 place");
        assert_eq!(places_label(3), "3 places");
    }
}
