//! Start of the Rust web UI for Cove.
//!
//! This crate server-renders the Cove login, registration and app shell in
//! Rust with `axum`. When served by `cove-server`, the page shares the origin
//! with the Rust API and `/ws` gateway: `static/app.js` loads `/api/bootstrap`,
//! renders servers, channels, messages and members, posts messages, signs in
//! and out, and follows realtime message and presence events. The standalone
//! preview binary still serves the empty shell without an API. The production
//! web app is still the React app in `src/`; this crate has no WASM build yet.

pub mod assets;
pub mod model;
pub mod render;

use axum::{
    extract::Path,
    http::{header, HeaderValue},
    response::{Html, IntoResponse, Redirect},
    routing::get,
    Router,
};

use model::AppShell;
use render::{
    render_admin_page, render_app_shell, render_forgot_password_page, render_login_page,
    render_register_page, render_reset_password_page, render_verify_email_page,
};

/// Builds the standalone Rust web UI router.
///
/// Routes:
/// - `GET /` and `GET /app` render the loading app shell that `app.js` fills
///   from the Rust API (`AppShell::preview` remains for tests and previews).
/// - `GET /login` and `GET /register` render the auth screens.
/// - `GET /assets/app.css` and `GET /assets/app.js` serve the static assets.
pub fn router() -> Router {
    Router::new()
        .route(
            "/app",
            get(|| async { Html(render_app_shell(&AppShell::loading())) }),
        )
        .route(
            "/login",
            get(|| async { Html(render_login_page("Cove", "", None, None)) }),
        )
        .route(
            "/register",
            get(|| async { Html(render_register_page("Cove", "", "", "", None)) }),
        )
        .route(
            "/verify-email",
            get(|| async { Html(render_verify_email_page("Cove", "", None, None)) }),
        )
        .route(
            "/forgot-password",
            get(|| async { Html(render_forgot_password_page("Cove")) }),
        )
        .route(
            "/reset-password",
            get(|| async { Html(render_reset_password_page("Cove")) }),
        )
        .route("/i/{code}", get(invite_landing))
        .route(
            "/dms",
            get(|| async { Html(render_app_shell(&AppShell::loading())) }),
        )
        .route(
            "/friends",
            get(|| async { Html(render_app_shell(&AppShell::loading())) }),
        )
        .route(
            "/g/{guild_id}",
            get(|| async { Html(render_app_shell(&AppShell::loading())) }),
        )
        .route(
            "/g/{guild_id}/{channel_id}",
            get(|| async { Html(render_app_shell(&AppShell::loading())) }),
        )
        .route(
            "/dm/{dm_id}",
            get(|| async { Html(render_app_shell(&AppShell::loading())) }),
        )
        .route(
            "/settings/{tab}",
            get(|| async { Html(render_app_shell(&AppShell::loading())) }),
        )
        .route("/admin", get(|| async { Html(render_admin_page()) }))
        .route(
            "/assets/app.css",
            get(|| async {
                (
                    [(
                        header::CONTENT_TYPE,
                        HeaderValue::from_static("text/css; charset=utf-8"),
                    )],
                    assets::APP_CSS,
                )
            }),
        )
        .route(
            "/assets/app.js",
            get(|| async {
                (
                    [(
                        header::CONTENT_TYPE,
                        HeaderValue::from_static("text/javascript; charset=utf-8"),
                    )],
                    assets::APP_JS,
                )
            }),
        )
        .route(
            "/assets/admin.css",
            get(|| async {
                (
                    [(
                        header::CONTENT_TYPE,
                        HeaderValue::from_static("text/css; charset=utf-8"),
                    )],
                    assets::ADMIN_CSS,
                )
            }),
        )
        .route(
            "/assets/admin.js",
            get(|| async {
                (
                    [(
                        header::CONTENT_TYPE,
                        HeaderValue::from_static("text/javascript; charset=utf-8"),
                    )],
                    assets::ADMIN_JS,
                )
            }),
        )
        .route(
            "/assets/livekit-client.js",
            get(|| async {
                (
                    [(
                        header::CONTENT_TYPE,
                        HeaderValue::from_static("text/javascript; charset=utf-8"),
                    )],
                    assets::LIVEKIT_JS,
                )
            }),
        )
}

/// A convenience handler for a page fed by a real shell model.
pub async fn shell_page(shell: AppShell) -> impl IntoResponse {
    Html(render_app_shell(&shell))
}

/// Builds the safe in-app target for an invite link. Only a 16-character hex
/// code is kept, matching the server invite format; anything else opens `/app`.
pub fn invite_target(code: &str) -> String {
    let clean: String = code
        .chars()
        .filter(|ch| ch.is_ascii_hexdigit())
        .take(16)
        .collect::<String>()
        .to_ascii_lowercase();
    if clean.len() == 16 {
        format!("/app?invite={clean}")
    } else {
        "/app".to_string()
    }
}

async fn invite_landing(Path(code): Path<String>) -> Redirect {
    Redirect::to(&invite_target(&code))
}

#[cfg(test)]
mod tests {
    use super::model::{
        AppShell, Attachment, AttachmentKind, Channel, ChannelKind, Connection, Guild, Member,
        Message, Presence, Reaction, ReplyRef, User,
    };
    use super::render::{
        escape_html, render_admin_page, render_app_shell, render_forgot_password_page,
        render_login_page, render_register_page, render_reset_password_page,
        render_verify_email_page, safe_color,
    };
    use super::*;

    #[test]
    fn invite_links_target_the_join_dialog_safely() {
        assert_eq!(
            invite_target("ABCDEF0123456789"),
            "/app?invite=abcdef0123456789"
        );
        assert_eq!(invite_target("not-a-code"), "/app");
        assert_eq!(invite_target("../evil"), "/app");
        assert_eq!(invite_target(""), "/app");
    }

    #[test]
    fn admin_page_has_operator_shell_hooks() {
        let html = render_admin_page();
        for marker in [
            "data-admin-page",
            "Operator inbox",
            "data-admin-tab=\"reports\"",
            "data-admin-tab=\"contact\"",
            "data-admin-tab=\"servers\"",
            "data-admin-tab=\"people\"",
            "data-admin-tab=\"audit\"",
            "data-admin-tab=\"numbers\"",
            "data-admin-panel=\"reports\"",
            "data-admin-panel=\"contact\"",
            "data-admin-panel=\"servers\"",
            "data-admin-panel=\"people\"",
            "data-admin-panel=\"audit\"",
            "data-admin-panel=\"numbers\"",
            "data-admin-alert",
            "data-admin-denied",
            "href=\"/api/admin/users.csv\"",
            "src=\"/assets/admin.js\"",
            "href=\"/assets/admin.css\"",
            "noindex, nofollow",
        ] {
            assert!(html.contains(marker), "missing {marker}");
        }
    }

    #[test]
    fn escapes_html_text_and_attributes() {
        assert_eq!(
            escape_html("<script>alert(\"x\" & 'y')</script>"),
            "&lt;script&gt;alert(&quot;x&quot; &amp; &#39;y&#39;)&lt;/script&gt;"
        );
    }

    #[test]
    fn only_hex_colors_reach_style_attributes() {
        assert_eq!(safe_color("#abc"), "#abc");
        assert_eq!(safe_color("#112233"), "#112233");
        assert_eq!(safe_color("#11223344"), "#11223344");
        assert_eq!(safe_color("red;background:url(x)"), "#8b7cf6");
        assert_eq!(safe_color("#12"), "#8b7cf6");
    }

    #[test]
    fn preview_shell_has_all_main_regions() {
        let html = render_app_shell(&AppShell::preview());
        for marker in [
            "class=\"guild-rail\"",
            "class=\"channel-sidebar\"",
            "class=\"chat-pane\"",
            "class=\"member-sidebar\"",
            "data-composer",
            "data-guild-modal",
            "data-inbox-modal",
            "data-open-inbox",
            "data-inbox-badge",
            "data-inbox-tab",
            "data-inbox-content",
            "data-server-settings-modal",
            "data-open-server-settings",
            "data-channel-settings-modal",
            "data-channel-settings-form",
            "data-channel-settings-slowmode",
            "data-open-channel-settings",
            "data-server-settings-tab",
            "data-server-settings-content",
            "data-server-settings-tab=\"overview\"",
            "data-server-settings-tab=\"roles\"",
            "data-server-settings-tab=\"emoji\"",
            "data-server-settings-tab=\"stickers\"",
            "data-server-settings-tab=\"soundboard\"",
            "data-server-settings-tab=\"onboarding\"",
            "data-server-settings-tab=\"welcome\"",
            "data-server-settings-tab=\"webhooks\"",
            "data-server-settings-tab=\"members\"",
            "data-server-settings-tab=\"events\"",
            "data-server-settings-tab=\"automod\"",
            "data-server-settings-tab=\"bans\"",
            "data-server-settings-tab=\"audit\"",
            "data-server-settings-tab=\"invites\"",
            "data-server-settings-tab=\"danger\"",
            "Danger zone",
            "data-onboarding-gate",
            "data-chat-lock-banner",
            "data-forward-modal",
            "data-forward-search",
            "data-forward-list",
            "data-guild-rename hidden",
            "data-guild-channel-create hidden",
            "data-guild-invite-section hidden",
            "connection-badge online",
            "Cove Lounge",
            "#general",
            "CoveBot",
            "Pinned",
            "(edited)",
            "Welcome to Cove.",
            "architecture.txt",
            "👋",
            "/assets/app.css",
            "/assets/app.js",
        ] {
            assert!(html.contains(marker), "missing marker: {marker}");
        }
        assert!(html.starts_with("<!doctype html>"));
        assert!(html.ends_with("</html>"));
    }

    #[test]
    fn message_content_and_metadata_are_escaped() {
        let attacker = User {
            id: "u-x".into(),
            username: "mallory".into(),
            display_name: "<img src=x onerror=alert(1)>".into(),
            accent: "#fff\" onmouseover=\"alert(1)".into(),
            avatar_url: Some("javascript:alert(1)".into()),
            status: Presence::Online,
            custom_status: None,
            bot: false,
        };
        let mut shell = AppShell::preview();
        shell.user = attacker.clone();
        shell.active_guild = None;
        shell.channels = vec![Channel {
            id: "c-x".into(),
            guild_id: "g-x".into(),
            name: "<b>general</b>".into(),
            kind: ChannelKind::Text,
            unread: false,
            mentions: 0,
            active: true,
            topic: Some("<script>topic()</script>".into()),
            occupied: 0,
        }];
        shell.messages = vec![Message {
            id: "m-x".into(),
            author: attacker,
            timestamp: "<time>".into(),
            content: "<script>alert('xss')</script> & hello".into(),
            edited: true,
            pending: true,
            pinned: true,
            system: false,
            reply_to: Some(ReplyRef {
                author: "<b>bot</b>".into(),
                snippet: "<i>snippet</i>".into(),
            }),
            attachments: vec![Attachment {
                id: "a-x".into(),
                name: "\"quoted\".txt".into(),
                url: "https://example.test/a?x=1&y=2".into(),
                kind: AttachmentKind::File,
                size_label: "1 KB".into(),
            }],
            reactions: vec![Reaction {
                emoji: "<emoji>".into(),
                count: 3,
                mine: true,
            }],
        }];
        shell.error_notice = Some("<b>bad</b>".into());
        let html = render_app_shell(&shell);
        assert!(!html.contains("<script>alert"));
        assert!(!html.contains("<img src=x"));
        assert!(!html.contains("<b>general</b>"));
        assert!(!html.contains("onmouseover"));
        assert!(html.contains("&lt;script&gt;alert(&#39;xss&#39;)&lt;/script&gt; &amp; hello"));
        assert!(!html.contains("javascript:alert(1)"));
        assert!(!html.contains("1&times;3"));
        assert!(html.contains("<span class=\"count\">3</span>"));
        assert!(html.contains("reaction mine"));
        assert!(!html.contains("<time>"));
        assert!(html.contains("&lt;time&gt;"));
    }

    #[test]
    fn empty_channel_renders_empty_state_and_header() {
        let mut shell = AppShell::preview();
        shell.messages.clear();
        shell.channels = vec![Channel {
            id: "c-e".into(),
            guild_id: "g-1".into(),
            name: "quiet".into(),
            kind: ChannelKind::Text,
            unread: false,
            mentions: 0,
            active: true,
            topic: None,
            occupied: 0,
        }];
        shell.connection = Connection::Connecting;
        let html = render_app_shell(&shell);
        assert!(html.contains("Welcome to #quiet"));
        assert!(html.contains("No messages here yet."));
        assert!(html.contains("connection-badge connecting"));
        assert!(html.contains("Message #quiet"));
    }

    #[test]
    fn no_active_channel_or_guild_is_safe() {
        let mut shell = AppShell::preview();
        shell.active_guild = None;
        shell.channels.clear();
        shell.messages.clear();
        shell.empty_notice = Some("Pick a server to begin.".into());
        let html = render_app_shell(&shell);
        assert!(html.contains("No channel selected"));
        assert!(html.contains("Start the conversation"));
        assert!(html.contains("Pick a server to begin."));
    }

    #[test]
    fn member_groups_and_presence_render() {
        let shell = AppShell::preview();
        let html = render_app_shell(&shell);
        assert!(html.contains("Owner — 1"));
        assert!(html.contains("Staff — 1"));
        assert!(html.contains("Online — 1"));
        let mut offline = AppShell::preview();
        offline.members = vec![Member {
            user: User {
                id: "u-o".into(),
                username: "sleepy".into(),
                display_name: String::new(),
                accent: "#000".into(),
                avatar_url: None,
                status: Presence::Offline,
                custom_status: None,
                bot: false,
            },
            role: None,
        }];
        let html = render_app_shell(&offline);
        assert!(html.contains("Offline — 1"));
        assert!(html.contains("member-row offline"));
    }

    #[test]
    fn auth_pages_escape_inputs_and_show_alerts() {
        let login = render_login_page("Cove <beta>", "ada\"x", Some("<b>Wrong</b>"), None);
        assert!(login.contains("Cove &lt;beta&gt;"));
        assert!(login.contains("ada&quot;x"));
        assert!(login.contains("&lt;b&gt;Wrong&lt;/b&gt;"));
        assert!(login.contains("action=\"/api/auth/login\""));
        let register = render_register_page(
            "Cove",
            "new<user",
            "Name & Co",
            "a@b.test",
            Some("Email is taken"),
        );
        assert!(register.contains("new&lt;user"));
        assert!(register.contains("Name &amp; Co"));
        assert!(register.contains("Email is taken"));
        assert!(register.contains("action=\"/api/auth/register\""));
    }

    #[test]
    fn voice_and_forum_channel_kinds_render_their_icons() {
        let mut shell = AppShell::preview();
        shell.channels = vec![
            Channel {
                id: "c-v".into(),
                guild_id: "g-1".into(),
                name: "Lounge".into(),
                kind: ChannelKind::Voice,
                unread: false,
                mentions: 0,
                active: false,
                topic: None,
                occupied: 4,
            },
            Channel {
                id: "c-s".into(),
                guild_id: "g-1".into(),
                name: "Town Hall".into(),
                kind: ChannelKind::Stage,
                unread: true,
                mentions: 12,
                active: false,
                topic: None,
                occupied: 0,
            },
        ];
        let html = render_app_shell(&shell);
        assert!(html.contains("🔊"));
        assert!(html.contains("class=\"channel-occupied\">4</span>"));
        assert!(html.contains("🎙"));
        assert!(html.contains("class=\"channel-badge\">12</span>"));
    }

    #[test]
    fn guild_rail_mentions_and_active_state() {
        let mut shell = AppShell::preview();
        shell.guilds = vec![
            Guild {
                id: "g-a".into(),
                name: "Alpha".into(),
                icon_url: Some("https://example.test/icon.png".into()),
                icon_color: None,
                unread: false,
                mentions: 120,
            },
            Guild {
                id: "g-b".into(),
                name: "Beta".into(),
                icon_url: None,
                icon_color: Some("#123456".into()),
                unread: true,
                mentions: 0,
            },
        ];
        shell.active_guild = Some(shell.guilds[0].clone());
        let html = render_app_shell(&shell);
        assert!(html.contains("https://example.test/icon.png"));
        assert!(html.contains("rail-badge\">99+</span>"));
        assert!(html.contains("has-unread"));
        assert!(html.contains("background:#123456"));
    }

    #[test]
    fn router_is_constructible() {
        let _ = router();
    }

    #[test]
    fn account_and_verify_pages_have_client_hooks() {
        let verify = render_verify_email_page("Cove <beta>", "ada\"x", None, None);
        for marker in [
            "data-auth-page=\"verify-email\"",
            "data-auth-mode=\"verify-email\"",
            "data-resend-code",
            "ada&quot;x",
            "Cove &lt;beta&gt;",
            "/assets/app.js",
        ] {
            assert!(verify.contains(marker), "missing verify marker: {marker}");
        }
        let forgot = render_forgot_password_page("Cove");
        assert!(forgot.contains("data-auth-page=\"forgot-password\""));
        assert!(forgot.contains("data-auth-mode=\"forgot-password\""));
        assert!(forgot.contains("action=\"/api/auth/forgot-password\""));
        let reset = render_reset_password_page("Cove");
        assert!(reset.contains("data-auth-page=\"reset-password\""));
        assert!(reset.contains("action=\"/api/auth/reset-password\""));
        assert!(reset.contains("name=\"code\""));
    }

    #[test]
    fn shell_has_dm_friends_attachments_and_settings_hooks() {
        let html = render_app_shell(&AppShell::loading());
        for marker in [
            "data-view-dms",
            "data-view-friends",
            "data-channel-section-title",
            "data-open-settings",
            "data-settings-modal",
            "data-settings-profile",
            "data-settings-password",
            "data-settings-appearance",
            "data-settings-tab=\"account\"",
            "data-settings-tab=\"devices\"",
            "data-settings-tab=\"data\"",
            "data-settings-email-form",
            "data-settings-email-verify",
            "data-settings-email-auth-code",
            "data-settings-recovery-form",
            "data-settings-delete-password",
            "data-settings-delete-confirm",
            "data-settings-background-file",
            "data-settings-revoke-others",
            "data-settings-logout",
            "data-attach-button",
            "data-composer-file",
            "data-composer-attachments",
            "data-reply-preview",
            "data-poll-builder",
            "data-poll-toggle",
            "data-side-panel",
            "data-voice-panel",
            "data-call-banner",
            "data-toast-stack",
        ] {
            assert!(html.contains(marker), "missing shell marker: {marker}");
        }
        let login = render_login_page("Cove", "", None, None);
        assert!(login.contains("href=\"/forgot-password\""));
        let register = render_register_page("Cove", "", "", "", None);
        assert!(register.contains("href=\"/verify-email\""));
    }

    #[test]
    fn loading_shell_has_client_hooks_and_no_sample_data() {
        let html = render_app_shell(&AppShell::loading());
        for marker in [
            "data-cove-app",
            "data-guild-rail",
            "data-view-hangouts",
            "data-channel-list",
            "data-chat-header",
            "data-channel-settings-modal",
            "data-open-channel-settings",
            "data-user-panel",
            "data-member-sidebar",
            "data-server-notice",
            "data-app-notice",
            "data-composer-input",
            "Loading your servers…",
            "/assets/app.js",
        ] {
            assert!(html.contains(marker), "missing marker: {marker}");
        }
        assert!(!html.contains("Cove Lounge"));
        assert!(!html.contains("data-channel-id=\"c-1\""));
    }

    #[test]
    fn auth_pages_include_script_and_client_hooks() {
        let login = render_login_page("Cove", "", None, None);
        for marker in [
            "data-auth-page=\"login\"",
            "data-auth-form",
            "data-auth-mode=\"login\"",
            "data-twofa",
            "/assets/app.js",
        ] {
            assert!(login.contains(marker), "missing login marker: {marker}");
        }
        let register = render_register_page("Cove", "", "", "", None);
        for marker in [
            "data-auth-page=\"register\"",
            "data-auth-form",
            "data-auth-mode=\"register\"",
            "data-twofa",
            "/assets/app.js",
        ] {
            assert!(
                register.contains(marker),
                "missing register marker: {marker}"
            );
        }
    }
}
