use axum::body::Body;
use axum::http::{Request, StatusCode};
use axum::routing::get as axum_get;
use axum::Router;
use cove_server::{app, AppState};
use http_body_util::BodyExt;
use tower::ServiceExt;

fn json_ld_blocks(html: &str) -> Vec<serde_json::Value> {
    const OPEN: &str = "<script type=\"application/ld+json\">";
    const CLOSE: &str = "</script>";
    let mut blocks = Vec::new();
    let mut rest = html;
    while let Some(start) = rest.find(OPEN) {
        let after = &rest[start + OPEN.len()..];
        let Some(end) = after.find(CLOSE) else {
            break;
        };
        let raw = after[..end].trim();
        blocks.push(serde_json::from_str(raw).expect("JSON-LD parses"));
        rest = &after[end + CLOSE.len()..];
    }
    blocks
}

fn faq_questions(schema: &serde_json::Value) -> Vec<&str> {
    schema["mainEntity"]
        .as_array()
        .expect("FAQ mainEntity is an array")
        .iter()
        .map(|question| question["name"].as_str().expect("question has a name"))
        .collect()
}

fn assert_plain_faq_answers(schema: &serde_json::Value) {
    for question in schema["mainEntity"]
        .as_array()
        .expect("FAQ mainEntity is an array")
    {
        let text = question["acceptedAnswer"]["text"]
            .as_str()
            .expect("answer has text");
        assert!(!text.is_empty(), "answer text is not empty");
        assert!(!text.contains('<'), "answer text has no HTML tags");
    }
}

async fn public_response(uri: &str) -> axum::response::Response {
    app(AppState::new("test-version", None, None))
        .oneshot(
            Request::builder()
                .uri(uri)
                .body(Body::empty())
                .expect("request builds"),
        )
        .await
        .expect("router answers")
}

async fn get(state: AppState, uri: &str) -> (StatusCode, String) {
    let response = app(state)
        .oneshot(
            Request::builder()
                .uri(uri)
                .body(Body::empty())
                .expect("request builds"),
        )
        .await
        .expect("router answers");
    let status = response.status();
    let bytes = response
        .into_body()
        .collect()
        .await
        .expect("body reads")
        .to_bytes();
    (status, String::from_utf8_lossy(&bytes).into_owned())
}

#[tokio::test]
async fn cove_web_router_works_alone() {
    let response = cove_web::router()
        .oneshot(
            Request::builder()
                .uri("/login")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let merged = Router::new()
        .route("/api/status", axum_get(|| async { "ok" }))
        .merge(cove_web::router());
    let response = merged
        .oneshot(
            Request::builder()
                .uri("/login")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
}

#[tokio::test]
async fn rust_web_ui_routes_are_served_by_the_api_app() {
    let state = AppState::new("test-version", None, None);
    for uri in [
        "/",
        "/app",
        "/login",
        "/register",
        "/verify-email",
        "/forgot-password",
        "/reset-password",
        "/assets/app.css",
        "/assets/app.js",
    ] {
        let (status, body) = get(state.clone(), uri).await;
        assert_eq!(status, StatusCode::OK, "{uri} returned {status}");
        assert!(!body.is_empty(), "{uri} was empty");
    }
    let (_, login) = get(state.clone(), "/login").await;
    assert!(login.contains("data-auth-mode=\"login\""));
    let (_, app_html) = get(state.clone(), "/app").await;
    assert!(app_html.contains("data-cove-app"));
    let (_, guest_home) = get(state, "/").await;
    assert!(guest_home.contains("Chat and voice"));
    assert!(!guest_home.contains("data-cove-app"));

    let response = app(AppState::new("test-version", None, None))
        .oneshot(
            Request::builder()
                .uri("/")
                .header("cookie", "theme=dark; cove_session=test-token")
                .body(Body::empty())
                .expect("request builds"),
        )
        .await
        .expect("router answers");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["cache-control"], "private, no-store");
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    let signed_in = String::from_utf8_lossy(&bytes);
    assert!(signed_in.contains("data-cove-app"));
}

#[tokio::test]
async fn public_status_page_and_shared_assets_are_served() {
    let response = public_response("/status").await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers()["content-type"],
        "text/html; charset=utf-8"
    );
    assert_eq!(
        response.headers()["cache-control"],
        "public, max-age=0, s-maxage=30"
    );
    assert_eq!(response.headers()["x-content-type-options"], "nosniff");
    assert!(response.headers()["content-security-policy"]
        .to_str()
        .unwrap()
        .contains("script-src 'self'"));
    let html = response.into_body().collect().await.unwrap().to_bytes();
    let html = std::str::from_utf8(&html).unwrap();
    for marker in [
        "Cove Status",
        "p-status-card p-loading",
        "id=\"status-title\"",
        "id=\"status-regions\"",
        "id=\"peer-answered\"",
        "id=\"svc-db\"",
        "id=\"svc-email\"",
        "src=\"/public-status.js\"",
        "<noscript>",
        "href=\"/api/status\"",
    ] {
        assert!(html.contains(marker), "missing {marker}");
    }
    for (uri, content_type, marker) in [
        (
            "/public-status.js",
            "text/javascript; charset=utf-8",
            "from '/shared/statusView.js'",
        ),
        (
            "/shared/statusView.js",
            "text/javascript; charset=utf-8",
            "export function statusSummary",
        ),
        (
            "/public-pages.css?v=wrong",
            "text/css; charset=utf-8",
            ".p-status-card",
        ),
        ("/logo.svg?v=2", "image/svg+xml", "<svg"),
    ] {
        let response = public_response(uri).await;
        assert_eq!(response.status(), StatusCode::OK, "{uri}");
        assert_eq!(response.headers()["content-type"], content_type, "{uri}");
        assert_eq!(
            response.headers()["cache-control"],
            "public, max-age=0, s-maxage=60, stale-while-revalidate=300",
            "{uri}"
        );
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        assert!(
            std::str::from_utf8(&bytes).unwrap().contains(marker),
            "{uri}"
        );
    }
    let response = public_response("/shared/../server/index.mjs").await;
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn public_written_pages_render_with_the_shared_copy() {
    let state = AppState::new("test-version", None, None);
    let pages: [(&str, &str, &[&str]); 15] = [
        (
            "/about",
            "public, max-age=600",
            &[
                "Cove is a small, calm place to talk",
                "href=\"/contact\"",
                "href=\"/status\"",
                "Open Cove",
            ],
        ),
        (
            "/faq",
            "public, max-age=600",
            &[
                "Is Cove free to use?",
                "Will you add more servers?",
                "What is Cove Rust Preview?",
                "How good is the voice",
                "Can I delete my data?",
                "github.com/btwfrost/cove",
            ],
        ),
        (
            "/discord-alternative",
            "public, max-age=600",
            &[
                "A free Discord alternative for small groups",
                "What Cove keeps",
                "Where Cove is different",
            ],
        ),
        (
            "/download",
            "public, max-age=600",
            &[
                "Cove for Windows",
                "href=\"/download/windows\"",
                "href=\"/download/standard\"",
                "href=\"/download/rust\"",
                "Cove Rust Preview",
                "Windows 10 or 11",
            ],
        ),
        (
            "/import",
            "public, max-age=600",
            &[
                "Move a Discord server to Cove",
                "What comes over today",
                "Six steps",
            ],
        ),
        (
            "/plans",
            "public, max-age=300",
            &[
                "Cove Free",
                "Cove Plus",
                "Cove Pro",
                "$5",
                "$10",
                "Start free",
                "href=\"/app?mode=register\"",
                "rel=\"canonical\" href=\"https://covevoice.com/plans\"",
            ],
        ),
        (
            "/pricing",
            "public, max-age=300",
            &[
                "Cove Plus",
                "Create a free account",
                "rel=\"canonical\" href=\"https://covevoice.com/plans\"",
            ],
        ),
        (
            "/support",
            "public, max-age=300",
            &[
                "How can we help?",
                "Questions and answers",
                "Send a private message",
                "src=\"/public-support.js\"",
            ],
        ),
        (
            "/donate",
            "public, max-age=0, s-maxage=60",
            &[
                "Give once. Keep Cove small.",
                "data-amount=\"500\"",
                "data-amount=\"2500\"",
                "src=\"/public-donate.js\"",
            ],
        ),
        (
            "/contact",
            "public, max-age=300",
            &[
                "Contact the operator",
                "id=\"contact-form\"",
                "Privacy: a copy of my data",
                "src=\"/public-contact.js\"",
                "support@covevoice.com",
            ],
        ),
        (
            "/rules",
            "public, max-age=300",
            &["Community rules", "Do not post", "Bots", "href=\"/terms\""],
        ),
        (
            "/terms",
            "public, max-age=300",
            &[
                "Terms of service",
                "Plans, payments and refunds",
                "Copyright and illegal content",
            ],
        ),
        (
            "/privacy",
            "public, max-age=300",
            &[
                "Privacy notice",
                "What we store",
                "Cookies and children",
                "Where the data is",
            ],
        ),
        (
            "/servers",
            "public, max-age=60, s-maxage=300, stale-while-revalidate=600",
            &[
                "Public servers",
                "No public servers yet",
                "public directory",
            ],
        ),
        (
            "/status",
            "public, max-age=0, s-maxage=30",
            &["Cove Status", "id=\"svc-db\"", "href=\"/rules\""],
        ),
    ];
    for (uri, cache, markers) in pages {
        let (status, body) = get(state.clone(), uri).await;
        assert_eq!(status, StatusCode::OK, "{uri}");
        for marker in markers {
            assert!(body.contains(marker), "{uri} missing {marker}");
        }
        let response = public_response(uri).await;
        assert_eq!(
            response.headers()["cache-control"],
            cache,
            "{uri} cache-control"
        );
        assert_eq!(
            response.headers()["content-type"],
            "text/html; charset=utf-8",
            "{uri} content-type"
        );
    }
    let (_, faq) = get(state.clone(), "/faq").await;
    let faq_blocks = json_ld_blocks(&faq);
    assert_eq!(faq_blocks.len(), 1, "FAQ page has one JSON-LD block");
    assert_eq!(faq_blocks[0]["@type"], "FAQPage");
    assert_plain_faq_answers(&faq_blocks[0]);
    let faq_headings = faq
        .split("<h2>")
        .skip(1)
        .filter_map(|part| part.split("</h2>").next())
        .collect::<Vec<_>>();
    assert_eq!(
        faq_questions(&faq_blocks[0]),
        faq_headings,
        "FAQ schema questions match the visible questions"
    );
    let (_, guide) = get(state, "/discord-alternative").await;
    let guide_blocks = json_ld_blocks(&guide);
    assert_eq!(guide_blocks.len(), 1, "guide has one JSON-LD block");
    let graph = guide_blocks[0]["@graph"]
        .as_array()
        .expect("guide schema has a graph");
    assert!(graph
        .iter()
        .any(|item| { item["@type"] == "Article" && item["dateModified"] == "2026-12-27" }));
    assert!(graph.iter().any(|item| item["@type"] == "BreadcrumbList"));
}

#[tokio::test]
async fn public_home_and_landing_assets_are_served() {
    let response = public_response("/").await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers()["cache-control"],
        "public, max-age=300, s-maxage=600"
    );
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    let html = String::from_utf8_lossy(&bytes);
    for marker in [
        "Chat and voice, <em>without the weight</em>.",
        "id=\"servers-title\"",
        "id=\"features\"",
        "id=\"compare\"",
        "id=\"questions\"",
        "id=\"rust\"",
        "A lighter Cove, built in Rust.",
        "More servers will be added as more people join and interest in Cove grows.",
        "href=\"/download/rust\"",
        "href=\"/download/standard\"",
        "src=\"/landing-app.webp?v=3\"",
        "property=\"og:image\" content=\"https://covevoice.com/og.png?v=2\"",
        "href=\"/app?mode=register\"",
        "href=\"/plans\"",
        "name=\"twitter:image\"",
        "property=\"og:image:width\" content=\"1200\"",
        "Code under the MIT licence.",
    ] {
        assert!(html.contains(marker), "landing missing {marker}");
    }
    let landing_blocks = json_ld_blocks(&html);
    assert_eq!(landing_blocks.len(), 1, "landing has one JSON-LD block");
    let graph = landing_blocks[0]["@graph"]
        .as_array()
        .expect("landing schema has a graph");
    assert!(graph
        .iter()
        .any(|item| item["@type"] == "SoftwareApplication" && item["name"] == "Cove Rust Preview"));
    let landing_faq = graph
        .iter()
        .find(|item| item["@type"] == "FAQPage")
        .expect("landing has FAQ schema");
    assert_plain_faq_answers(landing_faq);
    let faq_block = html
        .split("<div class=\"l-faq\">")
        .nth(1)
        .and_then(|part| part.split("</div>").next())
        .expect("landing FAQ block exists");
    let visible_questions = faq_block
        .split("<summary>")
        .skip(1)
        .filter_map(|part| part.split("</summary>").next())
        .collect::<Vec<_>>();
    assert_eq!(
        faq_questions(landing_faq),
        visible_questions,
        "landing FAQ schema questions match the visible questions"
    );
    for (uri, content_type) in [
        ("/landing-app.webp", "image/webp"),
        ("/landing-app.webp?v=3", "image/webp"),
        ("/landing-app-small.webp", "image/webp"),
        ("/landing-app-phone.webp", "image/webp"),
        ("/og.png", "image/png"),
        ("/favicon.ico", "image/png"),
    ] {
        let response = public_response(uri).await;
        assert_eq!(response.status(), StatusCode::OK, "{uri}");
        assert_eq!(response.headers()["content-type"], content_type, "{uri}");
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        assert!(!bytes.is_empty(), "{uri}");
    }
    for (uri, marker) in [
        ("/shared/publicContent.js", "export const PLANS_COPY"),
        ("/public-shared.js", "export function setNotice"),
        ("/public-contact.js", "CONTACT_COPY"),
        ("/public-donate.js", "safePaymentUrl"),
        (
            "/public-support.js",
            "window.location.pathname === '/support'",
        ),
        ("/public-pages.js", "public-donate.js"),
    ] {
        let response = public_response(uri).await;
        assert_eq!(response.status(), StatusCode::OK, "{uri}");
        assert_eq!(
            response.headers()["content-type"],
            "text/javascript; charset=utf-8",
            "{uri}"
        );
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        assert!(
            String::from_utf8_lossy(&bytes).contains(marker),
            "{uri} missing {marker}"
        );
    }
}

#[tokio::test]
async fn public_redirects_keep_queries_and_download_links() {
    let versions: serde_json::Value =
        serde_json::from_str(include_str!("../../../../version.json"))
            .expect("version.json parses");
    let desktop = versions["desktop"]
        .as_str()
        .expect("desktop version is a string");
    let windows_url = format!(
        "https://github.com/btwfrost/cove/releases/download/v{desktop}/Cove-{desktop}-setup.exe"
    );
    let rust_url =
        "https://github.com/btwfrost/cove/releases/download/rust-latest/Cove-Rust-Preview-setup.exe"
            .to_string();
    for (uri, expected) in [
        (
            "/support?donation=thanks&session_id=abc",
            "/donate?donation=thanks&session_id=abc".to_string(),
        ),
        ("/settings/account", "/app?settings=account".to_string()),
        ("/servers/not-a-uuid", "/servers".to_string()),
        ("/download/windows", rust_url.clone()),
        ("/download/exe", rust_url.clone()),
        ("/download/rust", rust_url.clone()),
        ("/download/standard", windows_url.clone()),
        ("/download/electron", windows_url.clone()),
    ] {
        let response = public_response(uri).await;
        assert_eq!(response.status(), StatusCode::FOUND, "{uri}");
        assert_eq!(response.headers()["location"], expected.as_str(), "{uri}");
    }
    let (_, thanks) = get(
        AppState::new("test-version", None, None),
        "/donate?donation=thanks",
    )
    .await;
    assert!(thanks.contains("Thank you. Your gift helps keep Cove online."));
    assert!(!thanks.contains("id=\"donate-notice\" class=\"p-notice\" role=\"status\" hidden"));
    let (_, cancelled) = get(
        AppState::new("test-version", None, None),
        "/donate?donation=cancelled",
    )
    .await;
    assert!(cancelled.contains("The donation was cancelled. Nothing was charged."));
}

#[tokio::test]
async fn public_seo_pwa_invite_and_app_shell_routes_are_served() {
    let state = AppState::new("test-version", None, None);

    let (status, robots) = get(state.clone(), "/robots.txt").await;
    assert_eq!(status, StatusCode::OK);
    assert!(robots.contains("User-agent: *"));
    assert!(robots.contains("Sitemap:"));
    assert!(robots.contains("Disallow: /api/"));
    assert!(robots.contains("Disallow: /download/standard"));

    let (status, security_txt) = get(state.clone(), "/.well-known/security.txt").await;
    assert_eq!(status, StatusCode::OK);
    assert!(security_txt.contains("Contact: mailto:"));
    assert!(security_txt.contains("Expires: "));
    assert!(security_txt.contains("Canonical:"));
    assert!(security_txt.contains("Policy: https://github.com/btwfrost/cove/blob/main/SECURITY.md"));

    let (status, sitemap) = get(state.clone(), "/sitemap.xml").await;
    assert_eq!(status, StatusCode::OK);
    assert!(sitemap.contains("<urlset"));
    assert!(sitemap.contains("/servers"));
    assert!(sitemap.contains("/discord-alternative"));

    let (status, manifest) = get(state.clone(), "/manifest.webmanifest").await;
    assert_eq!(status, StatusCode::OK);
    assert!(manifest.contains("\"name\""));
    assert!(manifest.contains("/icon-512.png"));
    let (status, alias) = get(state.clone(), "/site.webmanifest").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(alias, manifest);

    let (status, worker) = get(state.clone(), "/service-worker").await;
    assert_eq!(status, StatusCode::OK);
    assert!(worker.contains("self.addEventListener"));
    assert!(!worker.contains("__COVE_BUILD__"));
    assert!(worker.contains("push"));
    assert!(
        worker.contains("assetFromNetwork"),
        "unhashed assets must use the network first"
    );
    assert!(
        !worker.contains("fromCacheFirst"),
        "old cache-first asset path must stay removed"
    );

    for (uri, content_type) in [
        ("/icon-192.png", "image/png"),
        ("/icon-512.png", "image/png"),
        ("/icon-maskable-512.png", "image/png"),
        ("/apple-touch-icon.png", "image/png"),
    ] {
        let response = public_response(uri).await;
        assert_eq!(response.status(), StatusCode::OK, "{uri}");
        assert_eq!(response.headers()["content-type"], content_type, "{uri}");
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        assert!(!bytes.is_empty(), "{uri}");
    }

    let response = public_response("/invite/0123456789abcdef").await;
    assert_eq!(response.status(), StatusCode::FOUND);
    assert_eq!(
        response.headers()["location"],
        "/app?invite=0123456789abcdef"
    );
    let gone_response = public_response("/invite/0123456789abcdef01234567").await;
    assert_eq!(gone_response.status(), StatusCode::OK);
    assert_eq!(gone_response.headers()["x-robots-tag"], "noindex, nofollow");
    let gone_bytes = gone_response
        .into_body()
        .collect()
        .await
        .unwrap()
        .to_bytes();
    let gone = String::from_utf8_lossy(&gone_bytes);
    assert!(gone.contains("This invitation is gone"));
    assert!(
        !gone.contains("name=\"robots\" content=\"index"),
        "private invite page must not claim to be indexable"
    );
    let (status, gone) = get(state.clone(), "/invite/0123456789abcdef01234567").await;
    assert_eq!(status, StatusCode::OK);
    assert!(gone.contains("This invitation is gone"));

    let response = public_response("/settings/account?billing=success&session_id=test").await;
    assert_eq!(response.status(), StatusCode::FOUND);
    assert_eq!(
        response.headers()["location"],
        "/app?settings=account&billing=success&session_id=test"
    );

    for uri in [
        "/servers?tag=gaming",
        "/app",
        "/dms",
        "/friends",
        "/g/example/example",
        "/dm/example",
        "/settings/profile",
        "/settings/notifications",
    ] {
        let (status, body) = get(state.clone(), uri).await;
        assert_eq!(status, StatusCode::OK, "{uri} returned {status}");
        assert!(
            body.contains("data-cove-app") || uri.starts_with("/servers"),
            "{uri}"
        );
    }
    let (status, admin_page) = get(state.clone(), "/admin").await;
    assert_eq!(status, StatusCode::OK);
    for marker in [
        "data-admin-page",
        "Operator inbox",
        "data-admin-tab=\"reports\"",
        "data-admin-tab=\"people\"",
        "data-admin-tab=\"audit\"",
        "data-admin-tab=\"numbers\"",
        "src=\"/assets/admin.js\"",
        "href=\"/api/admin/users.csv\"",
    ] {
        assert!(admin_page.contains(marker), "admin page missing {marker}");
    }
    let (status, admin_css) = get(state.clone(), "/assets/admin.css").await;
    assert_eq!(status, StatusCode::OK);
    assert!(admin_css.contains(".admin-tabs"));
    let (status, admin_js) = get(state.clone(), "/assets/admin.js").await;
    assert_eq!(status, StatusCode::OK);
    assert!(admin_js.contains("/api/admin/users"));
    assert!(admin_js.contains("/api/admin/servers"));
    assert!(admin_js.contains("/api/admin/metrics"));

    let (_, tag_page) = get(state.clone(), "/servers?tag=gaming").await;
    assert!(tag_page.contains("Filter servers by topic"));
    assert!(tag_page.contains("/servers?tag=music"));
    assert!(tag_page.contains("No server uses this tag yet"));

    let response = app(state)
        .oneshot(
            Request::builder()
                .uri("/faq?from=www")
                .header("host", "www.covevoice.com")
                .body(Body::empty())
                .expect("request builds"),
        )
        .await
        .expect("router answers");
    assert_eq!(response.status(), StatusCode::MOVED_PERMANENTLY);
    assert_eq!(
        response.headers()["location"],
        "https://covevoice.com/faq?from=www"
    );
}
