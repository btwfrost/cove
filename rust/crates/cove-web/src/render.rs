//! Server-side HTML rendering for the Rust Cove web UI.
//!
//! Every dynamic value goes through [`escape_html`] (or [`safe_color`] for
//! CSS colors) before it reaches the page. Message text is rendered as text
//! with `white-space: pre-wrap`; no user HTML is trusted.

use crate::model::{
    group_members, AppShell, Attachment, AttachmentKind, Channel, ChannelKind, Guild, Member,
    Message, Presence, Reaction, User,
};

/// Escapes text for HTML element content and quoted attribute values.
pub fn escape_html(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 8);
    for ch in input.chars() {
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

/// Allows only `#rgb`, `#rrggbb` or `#rrggbbaa` CSS colors from the API.
pub fn safe_color(input: &str) -> String {
    let trimmed = input.trim();
    let hex = trimmed.strip_prefix('#').unwrap_or("");
    if matches!(hex.len(), 3 | 6 | 8) && hex.chars().all(|ch| ch.is_ascii_hexdigit()) {
        format!("#{hex}")
    } else {
        "#8b7cf6".to_string()
    }
}

/// Allows http(s) links and same-origin root-relative paths only.
fn safe_url(input: &str) -> Option<String> {
    let trimmed = input.trim();
    if trimmed.is_empty()
        || trimmed
            .chars()
            .any(|ch| ch.is_control() || ch == '\\' || ch.is_whitespace())
    {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return Some(trimmed.to_string());
    }
    if trimmed.starts_with('/') && !trimmed.starts_with("//") {
        return Some(trimmed.to_string());
    }
    None
}

fn page_head(title: &str) -> String {
    format!(
        "<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>{}</title>\n<link rel=\"stylesheet\" href=\"/assets/app.css\">",
        escape_html(title)
    )
}

pub fn render_login_page(
    site_name: &str,
    username: &str,
    error: Option<&str>,
    notice: Option<&str>,
) -> String {
    let site = escape_html(site_name);
    let user = escape_html(username);
    let alert = match (error, notice) {
        (Some(message), _) => format!(
            "<div class=\"auth-alert error\" role=\"alert\" data-auth-alert>{}</div>",
            escape_html(message)
        ),
        (None, Some(message)) => format!(
            "<div class=\"auth-alert notice\" role=\"status\" data-auth-alert>{}</div>",
            escape_html(message)
        ),
        (None, None) => String::new(),
    };
    format!(
        "<!doctype html>
<html lang=\"en\">
<head>
{}
</head>
<body class=\"auth-body\" data-auth-page=\"login\">
<main class=\"auth-card\">
  <div class=\"auth-brand\">
    <div class=\"auth-mark\" aria-hidden=\"true\">C</div>
    <div>
      <h1>{site}</h1>
      <p>Chat with your friends and communities.</p>
    </div>
  </div>
  <h2>Welcome back</h2>
  <p class=\"auth-sub\">Sign in to continue to {site}.</p>
  {alert}
  <form class=\"auth-form\" data-auth-form data-auth-mode=\"login\" method=\"post\" action=\"/api/auth/login\">
    <div class=\"field\">
      <label for=\"username\">Username or email</label>
      <input id=\"username\" name=\"username\" type=\"text\" autocomplete=\"username\" required value=\"{user}\" autofocus>
    </div>
    <div class=\"field\">
      <label for=\"password\">Password</label>
      <input id=\"password\" name=\"password\" type=\"password\" autocomplete=\"current-password\" required>
    </div>
    <p class=\"auth-inline-link\"><a href=\"/forgot-password\">Forgot password?</a></p>
    <div class=\"field\" data-twofa hidden>
      <label for=\"code\">Two-factor code</label>
      <input id=\"code\" name=\"code\" type=\"text\" inputmode=\"numeric\" autocomplete=\"one-time-code\">
      <span class=\"hint\">Enter the 6-digit code or a recovery code.</span>
    </div>
    <button class=\"button block\" type=\"submit\">Sign in</button>
  </form>
  <p class=\"auth-switch\">New to {site}? <a href=\"/register\">Create an account</a></p>
  <p class=\"auth-foot\">Rendered by the Rust web UI.</p>
</main>
<script src=\"/assets/app.js\" defer></script>
</body>
</html>",
        page_head(&format!("Sign in · {site_name}"))
    )
}

pub fn render_register_page(
    site_name: &str,
    username: &str,
    display_name: &str,
    email: &str,
    error: Option<&str>,
) -> String {
    let site = escape_html(site_name);
    let alert = match error {
        Some(message) => format!(
            "<div class=\"auth-alert error\" role=\"alert\" data-auth-alert>{}</div>",
            escape_html(message)
        ),
        None => String::new(),
    };
    format!(
        "<!doctype html>
<html lang=\"en\">
<head>
{}
</head>
<body class=\"auth-body\" data-auth-page=\"register\">
<main class=\"auth-card\">
  <div class=\"auth-brand\">
    <div class=\"auth-mark\" aria-hidden=\"true\">C</div>
    <div>
      <h1>{site}</h1>
      <p>Chat with your friends and communities.</p>
    </div>
  </div>
  <h2>Create your account</h2>
  <p class=\"auth-sub\">Pick a name. You can change it later.</p>
  {alert}
  <form class=\"auth-form\" data-auth-form data-auth-mode=\"register\" method=\"post\" action=\"/api/auth/register\">
    <div class=\"field\">
      <label for=\"username\">Username</label>
      <input id=\"username\" name=\"username\" type=\"text\" autocomplete=\"username\" required minlength=\"2\" maxlength=\"32\" value=\"{}\">
      <span class=\"hint\">Letters, numbers, dots and underscores.</span>
    </div>
    <div class=\"field\">
      <label for=\"displayName\">Display name</label>
      <input id=\"displayName\" name=\"displayName\" type=\"text\" autocomplete=\"nickname\" maxlength=\"40\" value=\"{}\">
    </div>
    <div class=\"field\">
      <label for=\"email\">Email</label>
      <input id=\"email\" name=\"email\" type=\"email\" autocomplete=\"email\" required value=\"{}\">
    </div>
    <div class=\"field\">
      <label for=\"password\">Password</label>
      <input id=\"password\" name=\"password\" type=\"password\" autocomplete=\"new-password\" required minlength=\"8\">
      <span class=\"hint\">Use at least 8 characters.</span>
    </div>
    <div class=\"field\" data-twofa hidden>
      <label for=\"code\">Two-factor code</label>
      <input id=\"code\" name=\"code\" type=\"text\" inputmode=\"numeric\" autocomplete=\"one-time-code\">
    </div>
    <button class=\"button block\" type=\"submit\">Create account</button>
  </form>
  <p class=\"auth-switch\">Already have an account? <a href=\"/login\">Sign in</a> · <a href=\"/verify-email\">Verify email</a></p>
  <p class=\"auth-foot\">Rendered by the Rust web UI.</p>
</main>
<script src=\"/assets/app.js\" defer></script>
</body>
</html>",
        page_head(&format!("Create account · {site_name}")),
        escape_html(username),
        escape_html(display_name),
        escape_html(email)
    )
}

pub fn render_verify_email_page(
    site_name: &str,
    username: &str,
    error: Option<&str>,
    notice: Option<&str>,
) -> String {
    let site = escape_html(site_name);
    let user = escape_html(username);
    let alert = match (error, notice) {
        (Some(message), _) => format!(
            "<div class=\"auth-alert error\" role=\"alert\" data-auth-alert>{}</div>",
            escape_html(message)
        ),
        (None, Some(message)) => format!(
            "<div class=\"auth-alert notice\" role=\"status\" data-auth-alert>{}</div>",
            escape_html(message)
        ),
        (None, None) => String::new(),
    };
    let page = page_head(&format!("Verify email · {site}"));
    format!(
        r#"<!doctype html>
<html lang="en">
<head>
{page}
</head>
<body class="auth-body" data-auth-page="verify-email">
<main class="auth-card">
  <div class="auth-brand">
    <div class="auth-mark" aria-hidden="true">C</div>
    <div>
      <h1>{site}</h1>
      <p>Chat with your friends and communities.</p>
    </div>
  </div>
  <h2>Verify your email</h2>
  <p class="auth-sub">Type the 6-digit code we sent to your inbox.</p>
  {alert}
  <form class="auth-form" data-auth-form data-auth-mode="verify-email" method="post" action="/api/auth/verify-email">
    <div class="field">
      <label for="username">Username</label>
      <input id="username" name="username" type="text" autocomplete="username" required value="{user}" autofocus>
    </div>
    <div class="field">
      <label for="code">Verification code</label>
      <input id="code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" required maxlength="6">
    </div>
    <button class="button block" type="submit">Verify email</button>
  </form>
  <button class="button ghost block" type="button" data-resend-code>Send a new code</button>
  <p class="auth-switch"><a href="/login">Back to sign in</a></p>
  <p class="auth-foot">Rendered by the Rust web UI.</p>
</main>
<script src="/assets/app.js" defer></script>
</body>
</html>"#
    )
}

pub fn render_forgot_password_page(site_name: &str) -> String {
    let site = escape_html(site_name);
    let page = page_head(&format!("Forgot password · {site}"));
    format!(
        r#"<!doctype html>
<html lang="en">
<head>
{page}
</head>
<body class="auth-body" data-auth-page="forgot-password">
<main class="auth-card">
  <div class="auth-brand">
    <div class="auth-mark" aria-hidden="true">C</div>
    <div>
      <h1>{site}</h1>
      <p>Chat with your friends and communities.</p>
    </div>
  </div>
  <h2>Reset your password</h2>
  <p class="auth-sub">Enter your username or email. We will send a reset code if the account has a verified email.</p>
  <div class="auth-alert" role="alert" data-auth-alert hidden></div>
  <form class="auth-form" data-auth-form data-auth-mode="forgot-password" method="post" action="/api/auth/forgot-password">
    <div class="field">
      <label for="identifier">Username or email</label>
      <input id="identifier" name="identifier" type="text" autocomplete="username" required autofocus>
    </div>
    <button class="button block" type="submit">Send reset code</button>
  </form>
  <p class="auth-switch">Have a code? <a href="/reset-password">Choose a new password</a></p>
  <p class="auth-switch"><a href="/login">Back to sign in</a></p>
  <p class="auth-foot">Rendered by the Rust web UI.</p>
</main>
<script src="/assets/app.js" defer></script>
</body>
</html>"#
    )
}

pub fn render_reset_password_page(site_name: &str) -> String {
    let site = escape_html(site_name);
    let page = page_head(&format!("Choose a new password · {site}"));
    format!(
        r#"<!doctype html>
<html lang="en">
<head>
{page}
</head>
<body class="auth-body" data-auth-page="reset-password">
<main class="auth-card">
  <div class="auth-brand">
    <div class="auth-mark" aria-hidden="true">C</div>
    <div>
      <h1>{site}</h1>
      <p>Chat with your friends and communities.</p>
    </div>
  </div>
  <h2>Choose a new password</h2>
  <p class="auth-sub">Use the code from the email and pick a password with at least 8 characters.</p>
  <div class="auth-alert" role="alert" data-auth-alert hidden></div>
  <form class="auth-form" data-auth-form data-auth-mode="reset-password" method="post" action="/api/auth/reset-password">
    <div class="field">
      <label for="identifier">Username or email</label>
      <input id="identifier" name="identifier" type="text" autocomplete="username" required autofocus>
    </div>
    <div class="field">
      <label for="code">Reset code</label>
      <input id="code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" required maxlength="6">
    </div>
    <div class="field">
      <label for="password">New password</label>
      <input id="password" name="password" type="password" autocomplete="new-password" required minlength="8">
      <span class="hint">Use at least 8 characters.</span>
    </div>
    <button class="button block" type="submit">Change password</button>
  </form>
  <p class="auth-switch"><a href="/forgot-password">Need a new code?</a> · <a href="/login">Back to sign in</a></p>
  <p class="auth-foot">Rendered by the Rust web UI.</p>
</main>
<script src="/assets/app.js" defer></script>
</body>
</html>"#
    )
}

/// Renders the operator inbox shell. The page itself holds no private data:
/// `admin.js` calls the operator APIs, and every API still checks the
/// operator account on the server.
pub fn render_admin_page() -> String {
    r##"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Operator inbox — Cove</title>
<link rel="stylesheet" href="/assets/admin.css">
</head>
<body data-admin-page>
<main class="admin-shell">
  <div class="admin-top">
    <div class="admin-top-links"><a href="/app">← Back to Cove</a><span class="admin-brand">Cove</span></div>
    <div class="admin-top-links"><span class="admin-muted" data-admin-user></span><a href="/app">Open app</a></div>
  </div>
  <h1 class="admin-title">Operator inbox</h1>
  <p class="admin-lede">Reports, private messages, people, servers, the public directory, the audit log and counters. Only the operator account can read and change these.</p>
  <a class="admin-csv" href="/api/admin/users.csv">Download the people list (CSV)</a>
  <div class="auth-alert" role="status" data-admin-alert hidden></div>
  <div class="admin-denied" data-admin-denied hidden>
    <p class="admin-empty">This page is for the operator. <span data-admin-denied-detail></span></p>
    <p><a class="button secondary small" href="/app">Back to Cove</a></p>
  </div>
  <div data-admin-content>
    <nav class="admin-tabs" role="tablist" aria-label="Operator sections">
      <button class="admin-tab active" type="button" aria-pressed="true" data-admin-tab="reports">Reports <span class="admin-count" data-admin-count="reports" hidden></span></button>
      <button class="admin-tab" type="button" aria-pressed="false" data-admin-tab="contact">Contact <span class="admin-count" data-admin-count="contact" hidden></span></button>
      <button class="admin-tab" type="button" aria-pressed="false" data-admin-tab="servers">Servers and directory</button>
      <button class="admin-tab" type="button" aria-pressed="false" data-admin-tab="people">People</button>
      <button class="admin-tab" type="button" aria-pressed="false" data-admin-tab="audit">Audit log</button>
      <button class="admin-tab" type="button" aria-pressed="false" data-admin-tab="numbers">Numbers</button>
    </nav>
    <section data-admin-panel="reports" aria-label="Reports"></section>
    <section data-admin-panel="contact" aria-label="Contact messages" hidden></section>
    <section data-admin-panel="servers" aria-label="Servers and public directory" hidden></section>
    <section data-admin-panel="people" aria-label="People" hidden></section>
    <section data-admin-panel="audit" aria-label="Operator audit log" hidden></section>
    <section data-admin-panel="numbers" aria-label="Numbers" hidden></section>
  </div>
</main>
<script src="/assets/admin.js" defer></script>
</body>
</html>"##
        .to_string()
}

fn render_avatar(user: &User, size: &str) -> String {
    let classes = if size.is_empty() {
        "avatar".to_string()
    } else {
        format!("avatar {size}")
    };
    let inner = match &user.avatar_url {
        Some(url) if !url.trim().is_empty() => match safe_url(url) {
            Some(url) => format!("<img src=\"{}\" alt=\"\">", escape_html(&url)),
            None => escape_html(&user.initial()),
        },
        _ => escape_html(&user.initial()),
    };
    format!(
        "<span class=\"{classes}\" style=\"background:{}\" aria-hidden=\"true\">{inner}<span class=\"presence-dot {}\" title=\"{}\"></span></span>",
        safe_color(&user.accent),
        user.status.class(),
        escape_html(user.status.label())
    )
}

fn render_guild_rail(shell: &AppShell) -> String {
    let mut out = String::from(
        "<nav class=\"guild-rail\" aria-label=\"Servers\" data-guild-rail>\n  <a class=\"rail-home\" href=\"/app\" title=\"Home\" aria-label=\"Home\" data-view-guild>C</a>\n  <button class=\"rail-home rail-dm\" type=\"button\" title=\"Direct messages\" aria-label=\"Direct messages\" data-view-dms>✉</button>\n  <button class=\"rail-home rail-hangout\" type=\"button\" title=\"Hangouts\" aria-label=\"Hangouts\" data-view-hangouts>🎉</button>\n  <div class=\"rail-divider\"></div>\n",
    );
    let active_id = shell.active_guild.as_ref().map(|guild| guild.id.as_str());
    for guild in &shell.guilds {
        out.push_str(&render_guild_pill(
            guild,
            active_id == Some(guild.id.as_str()),
        ));
    }
    out.push_str("  <button class=\"rail-home rail-add\" type=\"button\" title=\"Create or join a server\" aria-label=\"Create or join a server\" data-open-guild-modal>+</button>\n</nav>");
    out
}

fn render_guild_pill(guild: &Guild, active: bool) -> String {
    let mut classes = String::from("guild-pill");
    if active {
        classes.push_str(" active");
    }
    if guild.unread && !active {
        classes.push_str(" has-unread");
    }
    let fallback_color = guild
        .icon_color
        .as_deref()
        .map(safe_color)
        .unwrap_or_else(|| "#8b7cf6".to_string());
    let face = match &guild.icon_url {
        Some(url) if !url.trim().is_empty() => match safe_url(url) {
            Some(url) => format!("<img src=\"{}\" alt=\"\">", escape_html(&url)),
            None => format!(
                "<span class=\"guild-fallback\" style=\"background:{fallback_color}\">{}</span>",
                escape_html(&guild.initial())
            ),
        },
        _ => format!(
            "<span class=\"guild-fallback\" style=\"background:{fallback_color}\">{}</span>",
            escape_html(&guild.initial())
        ),
    };
    let badge = if guild.mentions > 0 {
        format!(
            "<span class=\"rail-badge\">{}</span>",
            if guild.mentions > 99 {
                "99+".to_string()
            } else {
                guild.mentions.to_string()
            }
        )
    } else {
        String::new()
    };
    format!(
        "<a class=\"{classes}\" data-guild-id=\"{}\" href=\"/app?guild={}\" title=\"{}\" aria-label=\"{}\">{face}{badge}</a>\n",
        escape_html(&guild.id),
        escape_html(&guild.id),
        escape_html(&guild.name),
        escape_html(&guild.name)
    )
}

fn render_channel_sidebar(shell: &AppShell) -> String {
    let active_guild = shell.active_guild.as_ref();
    let guild_name = active_guild.map(|g| g.name.as_str()).unwrap_or("Cove");
    let guild_count = shell
        .members
        .iter()
        .filter(|member| !member.user.bot)
        .count();
    let mut channels = String::new();
    for channel in &shell.channels {
        channels.push_str(&render_channel_row(channel));
    }
    if shell.channels.is_empty() {
        channels.push_str(
            "<div class=\"channel-empty\" style=\"padding:14px 10px;color:var(--text-dim);font-size:13px\">No channels yet.</div>",
        );
    }
    let status_line = match &shell.user.custom_status {
        Some(status) if !status.trim().is_empty() => {
            format!("{} · {}", shell.user.status.label(), status.trim())
        }
        _ => shell.user.status.label().to_string(),
    };
    format!(
        "<aside class=\"channel-sidebar\" data-channel-sidebar>
  <div class=\"guild-header\">
    <div style=\"min-width:0\">
      <h1 data-guild-name>{}</h1>
      <div class=\"guild-meta\" data-guild-meta>{} member{}</div>
    </div>
    <div class=\"guild-header-actions\">
      <button class=\"icon-button server-settings-button\" type=\"button\" title=\"Server settings\" aria-label=\"Server settings\" aria-haspopup=\"dialog\" data-open-server-settings hidden>⚙</button>
      <button class=\"icon-button inbox-button\" type=\"button\" title=\"Inbox\" aria-label=\"Inbox\" aria-haspopup=\"dialog\" data-open-inbox>🔔<span class=\"inbox-badge\" data-inbox-badge hidden></span></button>
      <button class=\"icon-button guild-menu-button\" type=\"button\" title=\"Server menu\" aria-label=\"Server menu\" data-open-guild-modal>⋯</button>
    </div>
  </div>
  <div class=\"sidebar-nav\" role=\"tablist\" aria-label=\"Sections\">
    <button type=\"button\" class=\"sidebar-nav-button active\" data-view-guild>Servers</button>
    <button type=\"button\" class=\"sidebar-nav-button\" data-view-dms>Direct messages</button>
    <button type=\"button\" class=\"sidebar-nav-button\" data-view-friends>Friends</button>
    <button type=\"button\" class=\"sidebar-nav-button\" data-view-hangouts>Hangouts</button>
  </div>
  <div class=\"channel-scroll\">
    <div class=\"channel-section-title\"><span data-channel-section-title>Channels</span></div>
    <div class=\"channel-list\" data-channel-list>{}</div>
  </div>
  <div class=\"user-panel\" data-user-panel>
    {}
    <div class=\"user-meta\">
      <div class=\"user-name\" data-user-name>{}</div>
      <div class=\"user-status\" data-user-status>{}</div>
    </div>
    <button class=\"icon-button\" type=\"button\" title=\"Settings\" aria-label=\"Settings\" data-open-settings>⚙</button>
    <a class=\"icon-button\" href=\"/login\" title=\"Sign out\" aria-label=\"Sign out\" data-logout>⏻</a>
  </div>
</aside>",
        escape_html(guild_name),
        guild_count,
        if guild_count == 1 { "" } else { "s" },
        channels,
        render_avatar(&shell.user, "small"),
        escape_html(shell.user.label()),
        escape_html(&status_line)
    )
}

fn channel_kind_name(kind: ChannelKind) -> &'static str {
    match kind {
        ChannelKind::Text => "text",
        ChannelKind::Voice => "voice",
        ChannelKind::Forum => "forum",
        ChannelKind::Stage => "stage",
        ChannelKind::Category => "category",
    }
}

fn render_channel_row(channel: &Channel) -> String {
    let mut classes = String::from("channel-row");
    if channel.active {
        classes.push_str(" active");
    } else if channel.unread {
        classes.push_str(" unread");
    }
    let occupied = if channel.kind.is_voice() && channel.occupied > 0 {
        format!(
            "<span class=\"channel-occupied\">{}</span>",
            channel.occupied
        )
    } else {
        String::new()
    };
    let badge = if channel.mentions > 0 {
        format!(
            "<span class=\"channel-badge\">{}</span>",
            if channel.mentions > 99 {
                "99+".to_string()
            } else {
                channel.mentions.to_string()
            }
        )
    } else {
        String::new()
    };
    format!(
        "<a class=\"{classes}\" data-channel-id=\"{}\" data-channel-type=\"{}\" href=\"/app?channel={}\" title=\"{}\">
  <span class=\"channel-icon\" aria-hidden=\"true\">{}</span>
  <span class=\"channel-name\">{}</span>
  {occupied}{badge}
</a>\n",
        escape_html(&channel.id),
        channel_kind_name(channel.kind),
        escape_html(&channel.id),
        escape_html(&channel.name),
        channel.kind.icon(),
        escape_html(&channel.name)
    )
}

fn render_chat_header(shell: &AppShell) -> String {
    let Some(channel) = shell.channels.iter().find(|channel| channel.active) else {
        return "<header class=\"chat-header\" data-chat-header><div class=\"chat-title\"><h2>No channel selected</h2></div><div class=\"chat-spacer\"></div><button class=\"chat-channel-settings\" type=\"button\" data-open-channel-settings aria-haspopup=\"dialog\" hidden>Channel settings</button><button class=\"chat-toggle-members\" type=\"button\" data-members-toggle>Members</button></header>".to_string();
    };
    let topic = match &channel.topic {
        Some(topic) if !topic.trim().is_empty() => {
            format!(
                "<span class=\"chat-topic\">{}</span>",
                escape_html(topic.trim())
            )
        }
        _ => String::new(),
    };
    format!(
        "<header class=\"chat-header\" data-chat-header>
  <div class=\"chat-title\">
    <span class=\"channel-icon\" aria-hidden=\"true\" data-chat-channel-icon>{}</span>
    <h2 data-chat-channel-name>{}</h2>
    {topic}
  </div>
  <div class=\"chat-spacer\"></div>
  <span class=\"connection-badge {}\" title=\"Gateway connection\" data-connection>{}</span>
  <button class=\"chat-channel-settings\" type=\"button\" data-open-channel-settings aria-haspopup=\"dialog\" hidden>Channel settings</button>
  <button class=\"chat-toggle-members\" type=\"button\" data-members-toggle aria-label=\"Toggle members\">Members</button>
</header>",
        channel.kind.icon(),
        escape_html(&channel.name),
        shell.connection.class(),
        shell.connection.label()
    )
}

fn render_reply_ref(reply: &crate::model::ReplyRef) -> String {
    format!(
        "<div class=\"reply-ref\"><span class=\"reply-author\">{}</span><span class=\"reply-snippet\">{}</span></div>",
        escape_html(&reply.author),
        escape_html(&reply.snippet)
    )
}

fn render_attachments(attachments: &[Attachment]) -> String {
    if attachments.is_empty() {
        return String::new();
    }
    let mut out = String::from("<div class=\"attachments\">");
    for attachment in attachments {
        let url = safe_url(&attachment.url).unwrap_or_else(|| "#".to_string());
        match attachment.kind {
            AttachmentKind::Image => out.push_str(&format!(
                "<a class=\"attachment image\" href=\"{}\" target=\"_blank\" rel=\"noopener noreferrer\"><img src=\"{}\" alt=\"{}\" loading=\"lazy\"></a>",
                escape_html(&url),
                escape_html(&url),
                escape_html(&attachment.name)
            )),
            AttachmentKind::Audio => out.push_str(&format!(
                "<a class=\"attachment\" href=\"{}\" target=\"_blank\" rel=\"noopener noreferrer\"><span class=\"file-icon\" aria-hidden=\"true\">🎵</span><span><span class=\"file-name\">{}</span><br><span class=\"file-size\">{}</span></span></a>",
                escape_html(&url),
                escape_html(&attachment.name),
                escape_html(&attachment.size_label)
            )),
            AttachmentKind::File => out.push_str(&format!(
                "<a class=\"attachment\" href=\"{}\" target=\"_blank\" rel=\"noopener noreferrer\"><span class=\"file-icon\" aria-hidden=\"true\">📄</span><span><span class=\"file-name\">{}</span><br><span class=\"file-size\">{}</span></span></a>",
                escape_html(&url),
                escape_html(&attachment.name),
                escape_html(&attachment.size_label)
            )),
        }
    }
    out.push_str("</div>");
    out
}

fn render_reactions(reactions: &[Reaction]) -> String {
    if reactions.is_empty() {
        return String::new();
    }
    let mut out = String::from("<div class=\"reactions\">");
    for reaction in reactions {
        let class = if reaction.mine {
            "reaction mine"
        } else {
            "reaction"
        };
        out.push_str(&format!(
            "<span class=\"{class}\" title=\"{} reaction{}\"><span class=\"emoji\">{}</span><span class=\"count\">{}</span></span>",
            reaction.count,
            if reaction.count == 1 { "" } else { "s" },
            escape_html(&reaction.emoji),
            reaction.count
        ));
    }
    out.push_str("</div>");
    out
}

fn render_message(message: &Message) -> String {
    let mut classes = String::from("message");
    if message.pending {
        classes.push_str(" pending");
    }
    if message.pinned {
        classes.push_str(" pinned");
    }
    if message.system {
        classes.push_str(" system");
    }
    let bot_tag = if message.author.bot {
        "<span class=\"bot-tag\">BOT</span>"
    } else {
        ""
    };
    let pin_mark = if message.pinned {
        "<span class=\"pin-mark\" title=\"Pinned message\">📌</span>"
    } else {
        ""
    };
    let edited = if message.edited {
        "<span class=\"edited\">(edited)</span>"
    } else {
        ""
    };
    let pending = if message.pending {
        "<span class=\"pending-tag\">Sending…</span>"
    } else {
        ""
    };
    let reply = message
        .reply_to
        .as_ref()
        .map(render_reply_ref)
        .unwrap_or_default();
    let author_style = safe_color(&message.author.accent);
    format!(
        "<article class=\"{classes}\" data-message-id=\"{}\">
  {}
  <div class=\"message-content\">
    {reply}
    <div class=\"message-head\">
      <span class=\"author\" style=\"color:{author_style}\">{}</span>
      {bot_tag}
      <span class=\"timestamp\">{}</span>
      {edited}{pending}{pin_mark}
    </div>
    <div class=\"message-body\">{}</div>
    {}
    {}
  </div>
</article>",
        escape_html(&message.id),
        render_avatar(&message.author, "large"),
        escape_html(message.author.label()),
        escape_html(&message.timestamp),
        escape_html(&message.content),
        render_attachments(&message.attachments),
        render_reactions(&message.reactions)
    )
}

fn render_empty_state(channel_name: Option<&str>) -> String {
    let title = match channel_name {
        Some(name) => format!("Welcome to #{}", name),
        None => "Start the conversation".to_string(),
    };
    format!(
        "<div class=\"empty-state\"><div class=\"empty-mark\" aria-hidden=\"true\">💬</div><h3>{}</h3><p>No messages here yet. Say hello or share a link to get started.</p></div>",
        escape_html(&title)
    )
}

fn render_composer(channel_name: Option<&str>) -> String {
    let placeholder = match channel_name {
        Some(name) => format!("Message #{}", name),
        None => "Pick a channel to start typing".to_string(),
    };
    format!(
        r#"<div class="composer-wrap">
  <div class="chat-lock-banner" role="status" data-chat-lock-banner hidden></div>
  <div class="reply-preview" data-reply-preview hidden></div>
  <div class="poll-builder" data-poll-builder hidden></div>
  <div class="composer-attachments" data-composer-attachments hidden></div>
  <form class="composer" data-composer>
    <input type="file" data-composer-file multiple hidden>
    <button class="composer-button" type="button" title="Attach a file" aria-label="Attach a file" data-attach-button>＋</button>
    <textarea rows="1" maxlength="4000" placeholder="{placeholder}" aria-label="{label}" data-composer-input></textarea>
    <button class="composer-button" type="button" title="Create a poll" aria-label="Create a poll" data-poll-toggle hidden>📊</button>
    <button class="composer-button" type="button" title="Add an emoji" aria-label="Add an emoji">😊</button>
    <button class="composer-button send-button" type="submit" title="Send" aria-label="Send" data-send-button>➤</button>
  </form>
  <div class="composer-hint" data-composer-hint aria-live="polite"></div>
</div>"#,
        placeholder = escape_html(&placeholder),
        label = escape_html(&placeholder)
    )
}

fn render_member_row(member: &Member) -> String {
    let offline = matches!(member.user.status, Presence::Offline | Presence::Invisible);
    let class = if offline {
        "member-row offline"
    } else {
        "member-row"
    };
    let role_line = match &member.role {
        Some(role) if !role.trim().is_empty() => {
            format!(
                "<div class=\"member-role\">{}</div>",
                escape_html(role.trim())
            )
        }
        _ => String::new(),
    };
    let bot_tag = if member.user.bot {
        " <span class=\"bot-tag\">BOT</span>"
    } else {
        ""
    };
    format!(
        "<div class=\"{class}\" title=\"{} · {}\">
  {}
  <div class=\"member-meta\">
    <div class=\"member-name\">{}{bot_tag}</div>
    {role_line}
  </div>
</div>",
        escape_html(member.user.label()),
        escape_html(member.user.status.label()),
        render_avatar(&member.user, "small"),
        escape_html(member.user.label())
    )
}

fn render_member_sidebar(shell: &AppShell) -> String {
    let mut out = String::from(
        "<aside class=\"member-sidebar\" id=\"member-sidebar\" aria-label=\"Members\" data-member-sidebar>\n",
    );
    let groups = group_members(&shell.members);
    if groups.is_empty() {
        out.push_str("<div class=\"member-group-title\">Members</div><div style=\"padding:8px;color:var(--text-dim);font-size:13px\">No members to show.</div>");
    }
    for (group, members) in groups {
        out.push_str(&format!(
            "<div class=\"member-group-title\">{} — {}</div>\n",
            group.heading(),
            members.len()
        ));
        for member in members {
            out.push_str(&render_member_row(member));
            out.push('\n');
        }
    }
    out.push_str("</aside>");
    out
}

/// Renders the authenticated app shell. If there is no active guild/channel,
/// the chat pane still renders a tidy empty state instead of failing.
pub fn render_app_shell(shell: &AppShell) -> String {
    let active_channel = shell.channels.iter().find(|channel| channel.active);
    let channel_name = active_channel.map(|channel| channel.name.as_str());
    let error = shell
        .error_notice
        .as_deref()
        .map(|message| {
            format!(
                "<div class=\"notice error\" role=\"alert\" data-server-notice>{}</div>",
                escape_html(message)
            )
        })
        .unwrap_or_default();
    let empty_notice = shell
        .empty_notice
        .as_deref()
        .map(|message| {
            format!(
                "<div class=\"notice\" role=\"status\" data-server-notice>{}</div>",
                escape_html(message)
            )
        })
        .unwrap_or_default();
    let messages = if shell.messages.is_empty() {
        render_empty_state(channel_name)
    } else {
        let mut list = String::from("<div class=\"message-list\">\n");
        for message in &shell.messages {
            list.push_str(&render_message(message));
            list.push('\n');
        }
        list.push_str("</div>");
        list
    };
    let settings = r##"<div class="settings-overlay" data-settings-modal hidden>
    <section class="settings-panel settings-account-panel" role="dialog" aria-modal="true" aria-label="Settings">
      <header class="settings-head">
        <h2>Settings</h2>
        <button class="icon-button" type="button" aria-label="Close settings" data-close-settings>✕</button>
      </header>
      <div class="settings-tabs" role="tablist" aria-label="Settings sections">
        <button class="settings-tab active" type="button" aria-pressed="true" data-settings-tab="profile">Profile</button>
        <button class="settings-tab" type="button" aria-pressed="false" data-settings-tab="appearance">Appearance</button>
        <button class="settings-tab" type="button" aria-pressed="false" data-settings-tab="account">Account and plans</button>
        <button class="settings-tab" type="button" aria-pressed="false" data-settings-tab="notifications">Notifications</button>
        <button class="settings-tab" type="button" aria-pressed="false" data-settings-tab="privacy">Privacy and safety</button>
        <button class="settings-tab" type="button" aria-pressed="false" data-settings-tab="developer">Developer</button>
        <button class="settings-tab" type="button" aria-pressed="false" data-settings-tab="legal">Legal and about</button>
        <button class="settings-tab" type="button" aria-pressed="false" data-settings-tab="devices">Devices</button>
        <button class="settings-tab" type="button" aria-pressed="false" data-settings-tab="data">Your data</button>
      </div>
      <div class="auth-alert" role="status" data-settings-alert hidden></div>
      <div class="settings-sections">
        <section class="settings-section" data-settings-section="profile">
          <form class="settings-form" data-settings-profile>
            <h3>Profile</h3>
            <div class="settings-picture-grid">
              <div class="settings-picture-card">
                <div class="settings-picture-label">Profile picture</div>
                <div class="settings-picture-row">
                  <span class="settings-picture-preview settings-avatar-preview" data-settings-avatar-preview></span>
                  <div class="settings-picture-actions">
                    <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden data-settings-profile-file="avatar">
                    <button class="button secondary small" type="button" data-settings-profile-upload="avatar">Upload</button>
                    <button class="button ghost small" type="button" data-settings-profile-remove="avatar" hidden>Remove</button>
                  </div>
                </div>
              </div>
              <div class="settings-picture-card">
                <div class="settings-picture-label">Banner</div>
                <div class="settings-picture-row">
                  <span class="settings-picture-preview settings-banner-preview" data-settings-banner-preview></span>
                  <div class="settings-picture-actions">
                    <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden data-settings-profile-file="banner">
                    <button class="button secondary small" type="button" data-settings-profile-upload="banner">Upload</button>
                    <button class="button ghost small" type="button" data-settings-profile-remove="banner" hidden>Remove</button>
                  </div>
                </div>
              </div>
            </div>
            <div class="field"><label for="settings-display-name">Display name</label><input id="settings-display-name" name="displayName" type="text" maxlength="40"></div>
            <div class="field"><label for="settings-status">Status</label><select id="settings-status" name="status"><option value="online">Online</option><option value="idle">Idle</option><option value="dnd">Do not disturb</option><option value="invisible">Invisible</option></select></div>
            <div class="field"><label for="settings-accent">Accent color</label><div class="settings-color-row"><input id="settings-accent" name="accent" type="text" maxlength="7" placeholder="#8b7cf6"><input class="settings-color-picker" type="color" value="#8b7cf6" aria-label="Pick accent color" data-settings-accent-picker></div></div>
            <div class="field"><label for="settings-bio">Bio</label><textarea id="settings-bio" name="bio" rows="2" maxlength="190"></textarea></div>
            <div class="field"><label for="settings-custom-text">Custom status</label><input id="settings-custom-text" name="customStatusText" type="text" maxlength="80"></div>
            <div class="field"><label for="settings-custom-emoji">Custom status emoji</label><input id="settings-custom-emoji" name="customStatusEmoji" type="text" maxlength="16"></div>
            <button class="button" type="submit" data-settings-profile-submit>Save profile</button>
          </form>
        </section>

        <section class="settings-section" data-settings-section="account" hidden>
          <div class="settings-card" data-settings-billing>
            <h3>Plan and billing</h3>
            <p class="settings-help" data-settings-billing-status>Loading your plan…</p>
            <p class="settings-note" data-settings-billing-notice hidden></p>
            <div class="settings-plan-grid" data-settings-billing-plans></div>
            <label class="settings-help" style="display:flex;align-items:flex-start;gap:8px;margin-top:8px"><input type="checkbox" data-settings-billing-terms> <span>I have read the <a href="/terms" target="_blank" rel="noopener">terms of service</a>. I understand a paid plan renews every month until I cancel, and payments are not refunded for unused time except where the law requires.</span></label>
            <div class="settings-inline-actions">
              <button class="button ghost" type="button" data-settings-billing-portal hidden>Manage billing</button>
              <button class="button ghost" type="button" data-settings-billing-refresh>Refresh plan</button>
            </div>
          </div>

          <div class="settings-card" data-settings-email>
            <h3>Email</h3>
            <p class="settings-help" data-settings-email-status></p>
            <p class="settings-note" data-settings-email-notice hidden></p>
            <form class="settings-form settings-form-first" data-settings-email-form>
              <div class="field"><label for="settings-email-new" data-settings-email-label>Email</label><input id="settings-email-new" name="email" type="email" autocomplete="email" maxlength="254" required></div>
              <div class="field"><label for="settings-email-password">Your password</label><input id="settings-email-password" name="password" type="password" autocomplete="current-password" maxlength="200" required></div>
              <div class="field" data-settings-email-code hidden><label for="settings-email-auth-code">Authenticator code</label><input id="settings-email-auth-code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="32" data-settings-email-auth-code></div>
              <button class="button" type="submit" data-settings-email-submit>Change email</button>
            </form>
            <form class="settings-form settings-form-first" data-settings-email-verify hidden>
              <p class="settings-help">Type the 6-digit code sent to <strong data-settings-email-pending></strong>.</p>
              <div class="field"><label for="settings-email-verify-code">6-digit code</label><input id="settings-email-verify-code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" data-settings-email-verify-code required></div>
              <div class="settings-inline-actions"><button class="button" type="submit" data-settings-email-verify-submit disabled>Verify email</button><button class="button ghost" type="button" data-settings-email-resend>Send again</button><button class="button ghost" type="button" data-settings-email-cancel>Cancel</button></div>
            </form>
          </div>

          <form class="settings-form settings-card-form" data-settings-password>
            <h3>Password</h3>
            <p class="settings-help">Changing it signs out every other device. This one stays signed in.</p>
            <div class="field"><label for="settings-current-password">Current password</label><input id="settings-current-password" name="currentPassword" type="password" autocomplete="current-password" maxlength="200" required></div>
            <div class="field"><label for="settings-new-password">New password</label><input id="settings-new-password" name="newPassword" type="password" autocomplete="new-password" minlength="8" maxlength="200" required></div>
            <div class="field"><label for="settings-confirm-password">Repeat new password</label><input id="settings-confirm-password" name="confirmPassword" type="password" autocomplete="new-password" minlength="8" maxlength="200" required></div>
            <div class="field" data-settings-password-code hidden><label for="settings-password-code">Authenticator code</label><input id="settings-password-code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="32"></div>
            <button class="button" type="submit" data-settings-password-submit>Change password</button>
          </form>

          <div class="settings-card" data-settings-2fa>
            <h3>Two-factor</h3>
            <p class="settings-help" data-settings-2fa-status></p>
            <div data-settings-2fa-body></div>
          </div>

          <div class="settings-card" data-settings-recovery>
            <h3>Recovery codes</h3>
            <p class="settings-help" data-settings-recovery-status>Loading recovery codes…</p>
            <form class="settings-form settings-form-first" data-settings-recovery-form>
              <div class="field"><label for="settings-recovery-password">Your password</label><input id="settings-recovery-password" name="password" type="password" autocomplete="current-password" maxlength="200" required></div>
              <div class="field" data-settings-recovery-code hidden><label for="settings-recovery-auth-code">Authenticator code</label><input id="settings-recovery-auth-code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="32"></div>
              <button class="button" type="submit" data-settings-recovery-submit>Make recovery codes</button>
            </form>
            <div class="settings-codes" data-settings-recovery-codes hidden></div>
          </div>

          <div class="settings-card" data-settings-voice>
            <h3>Voice</h3>
            <p class="settings-help">Microphone, speaker and voice quality. These choices stay on this device and apply to your next call.</p>
            <label class="settings-label" for="settings-mic">Microphone</label>
            <select id="settings-mic" data-settings-mic><option value="">System default</option></select>
            <label class="settings-label" for="settings-speaker">Speaker or headset</label>
            <select id="settings-speaker" data-settings-speaker><option value="">System default</option></select>
            <div class="settings-check-row"><input id="settings-voice-gate" type="checkbox" data-settings-voice-gate> <label for="settings-voice-gate">Noise gate <span class="settings-help">Cuts room noise between words.</span></label></div>
            <div class="settings-check-row"><input id="settings-voice-suppression" type="checkbox" data-settings-voice-suppression> <label for="settings-voice-suppression">Browser noise suppression <span class="settings-help">Removes background noise before it reaches the call.</span></label></div>
            <div class="settings-check-row"><input id="settings-voice-ptt" type="checkbox" data-settings-voice-ptt> <label for="settings-voice-ptt">Hold-to-talk <span class="settings-help">Hold Space or the mic button while you speak.</span></label></div>
            <label class="settings-label" for="settings-voice-bitrate">Voice quality</label>
            <select id="settings-voice-bitrate" data-settings-voice-bitrate><option value="32">Low (32 kbps)</option><option value="48">Normal (48 kbps)</option><option value="64">High (64 kbps)</option><option value="96">Studio (96 kbps)</option></select>
          </div>
          <div class="settings-card" data-settings-mic-test>
            <h3>Test your microphone</h3>
            <p class="settings-help">Opens your mic here only. It does not join a room, and nothing is recorded.</p>
            <div class="settings-mic-meter" data-settings-mic-meter role="meter" aria-label="Microphone level" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"></div>
            <div class="settings-inline-actions"><button class="button secondary" type="button" data-settings-mic-start>Start test</button></div>
            <p class="settings-help" data-settings-mic-status>Press start, then speak.</p>
          </div>
        </section>

        <section class="settings-section" data-settings-section="appearance" hidden>
          <form class="settings-form" data-settings-appearance>
            <h3>Theme</h3>
            <p class="settings-help">The theme changes the background, panels and borders across the app. It follows your account on every device.</p>
            <div class="field"><label for="settings-theme">Theme</label><select id="settings-theme" name="theme"><option value="midnight">Midnight</option><option value="space">Space</option><option value="aurora">Aurora</option><option value="sunset">Sunset</option><option value="ocean">Ocean</option><option value="ember">Ember</option><option value="forest">Forest</option><option value="candy">Candy</option><option value="mono">Mono</option><option value="glass">Glass</option></select></div>
            <button class="button" type="submit" data-settings-appearance-submit>Save theme</button>
          </form>
          <div class="settings-card">
            <h3>Your own background</h3>
            <p class="settings-help">Use a wide picture behind the whole app. PNG, JPEG, WebP or GIF. The picture is resized before upload and follows your account.</p>
            <div class="settings-bg-preview" data-settings-background-preview role="img" aria-label="Your current background" hidden></div>
            <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden data-settings-background-file>
            <div class="settings-inline-actions">
              <button class="button secondary" type="button" data-settings-background-upload>Upload a picture</button>
              <button class="button ghost" type="button" data-settings-background-remove hidden>Remove</button>
            </div>
            <label class="settings-label" for="settings-background-link">Or paste an image link</label>
            <div class="settings-inline-row"><input id="settings-background-link" type="url" inputmode="url" placeholder="https://example.com/background.jpg" data-settings-background-link><button class="button secondary" type="button" data-settings-background-use>Use link</button></div>
            <label class="settings-label" for="settings-background-dim">Dim the picture <span data-settings-background-dim-label>38%</span></label>
            <input id="settings-background-dim" class="settings-range" type="range" min="0" max="80" step="5" value="38" data-settings-background-dim>
            <p class="settings-help">A darker picture keeps messages easy to read.</p>
          </div>
        </section>

        <section class="settings-section" data-settings-section="devices" hidden>
          <div class="settings-card">
            <h3>Signed-in devices</h3>
            <p class="settings-help">Devices with an open Cove session. Sign out any device you do not use.</p>
            <div data-settings-devices>Loading devices…</div>
            <button class="button ghost" type="button" data-settings-revoke-others hidden>Sign out all other devices</button>
          </div>
          <div class="settings-card">
            <h3>Recent sign-ins</h3>
            <div data-settings-logins></div>
          </div>
        </section>

        <section class="settings-section" data-settings-section="data" hidden>
          <div class="settings-card">
            <h3>Your data</h3>
            <p class="settings-help">Download a copy of your profile, messages and pictures, or delete the account.</p>
            <div class="settings-inline-actions">
              <a class="button secondary" href="/api/account/export" target="_blank" rel="noopener">Download a copy</a>
              <button class="button ghost" type="button" data-settings-delete-toggle>Delete account</button>
            </div>
            <form class="settings-form settings-danger" data-settings-delete-form hidden>
              <p class="settings-help">Your messages, pictures and memberships go with the account. A server you own must be deleted or handed over first. This cannot be undone.</p>
              <div class="field"><label for="settings-delete-password">Password</label><input id="settings-delete-password" name="password" type="password" autocomplete="current-password" maxlength="200" data-settings-delete-password></div>
              <div class="field"><label for="settings-delete-code">Two-factor code (if enabled)</label><input id="settings-delete-code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="64" data-settings-delete-code></div>
              <div class="field"><label for="settings-delete-confirm">Type DELETE to confirm</label><input id="settings-delete-confirm" name="confirm" type="text" autocomplete="off" maxlength="6" data-settings-delete-confirm></div>
              <button class="button danger" type="submit" data-settings-delete-submit disabled>Delete my account</button>
            </form>
          </div>
          <div class="settings-card">
            <h3>Cove</h3>
            <p class="settings-help">This instance is run by its operator. The code is open source under the MIT licence.</p>
            <div class="settings-links">
              <a href="/rules">Community rules</a>
              <a href="/terms">Terms</a>
              <a href="/privacy">Privacy</a>
              <a href="/contact">Contact</a>
              <a href="/status">Status</a>
              <a href="/faq">Questions</a>
              <a href="https://github.com/btwfrost/cove" target="_blank" rel="noopener">Source code</a>
            </div>
          </div>
        </section>

        <section class="settings-section" data-settings-section="notifications" hidden>
          <div class="settings-card">
            <h3>Desktop notices</h3>
            <p class="settings-help">A popup for a call, a mention or a new direct message while Cove is behind another window.</p>
            <button class="button secondary" type="button" aria-pressed="true" data-settings-notices-toggle>Desktop notices on</button>
          </div>
          <div class="settings-card">
            <h3>Notices when Cove is closed</h3>
            <p class="settings-help">A call, a mention or a direct message arrives as a system notice, even with the window shut. On the Windows app, alerts stay on in the notification area.</p>
            <button class="button secondary" type="button" aria-pressed="false" data-settings-push-toggle>Turn on notices</button>
            <p class="settings-help" data-settings-push-status></p>
          </div>
          <div class="settings-card">
            <h3>Sounds</h3>
            <p class="settings-help">Short tones for channel messages, direct messages and mentions. Choose each one, and use Play to hear it now.</p>
            <div class="settings-check-row"><input id="settings-sounds-master" type="checkbox" data-settings-sounds-master> <label for="settings-sounds-master">All sounds <span class="settings-help">The master switch.</span></label></div>
            <div data-settings-sound-list></div>
            <p class="settings-help">If a test is silent, click the page once, then try again. Browsers keep audio asleep until the first click or key press.</p>
          </div>
        </section>

        <section class="settings-section" data-settings-section="privacy" hidden>
          <div class="settings-card">
            <h3>Blocked people</h3>
            <p class="settings-help">A blocked person cannot message you, call you, or send a friend request. They are also removed from groups you share. They are not told who blocked them.</p>
            <div data-settings-blocked>Loading…</div>
          </div>
          <div class="settings-card">
            <h3>Your reports</h3>
            <p class="settings-help">Reports you send to the operator. Only you and the operator can see them.</p>
            <div data-settings-reports>Loading…</div>
          </div>
          <div class="settings-card">
            <h3>How your account is kept safe</h3>
            <ul class="settings-help">
              <li>Your password is stored as a bcrypt hash. Nobody can read it back.</li>
              <li>The session cookie is HttpOnly, SameSite=Lax and Secure on https.</li>
              <li>Login is limited per IP, and two-factor stops a stolen password.</li>
              <li>Account recovery codes are hashed, work once, and are replaced as a set.</li>
            </ul>
            <p class="settings-help">Two-factor setup, recovery codes and signed-in devices are on the Account and Devices tabs.</p>
            <div class="settings-inline-actions"><button class="button ghost" type="button" data-settings-open-tab="account">Open Account and plans</button><button class="button ghost" type="button" data-settings-open-tab="devices">Open Devices</button></div>
          </div>
        </section>

        <section class="settings-section" data-settings-section="developer" hidden>
          <div class="settings-card">
            <h3>Bot dashboard</h3>
            <p class="settings-help">Make a bot, give it a token, and add it to a server. A bot can read and send messages with the same permissions as a person.</p>
            <p class="settings-inline-actions"><a class="button secondary" href="/bots">Open bots page</a><a class="button ghost" href="/bots/directory">Bot directory</a></p>
          </div>
          <div class="settings-card">
            <h3>Bots in a server</h3>
            <p class="settings-help">Ask a server owner or admin to add your bot from the bots page. Bots show a BOT tag, and people can @ mention them in channels and threads.</p>
          </div>
        </section>

        <section class="settings-section" data-settings-section="legal" hidden>
          <div class="settings-card">
            <h3>Cove <span data-settings-version></span></h3>
            <p class="settings-help">This instance is run by its operator. The code is open source under the MIT licence.</p>
            <div class="settings-links">
              <a href="/rules">Community rules</a>
              <a href="/terms">Terms</a>
              <a href="/privacy">Privacy</a>
              <a href="/contact">Contact</a>
              <a href="/status">Status</a>
              <a href="/faq">Questions</a>
              <a href="https://github.com/btwfrost/cove" target="_blank" rel="noopener">Source code</a>
            </div>
          </div>
          <div class="settings-card">
            <h3>Where your data is</h3>
            <ul class="settings-help">
              <li>Account, messages and pictures: the database chosen by this instance's operator.</li>
              <li>The app server: the host and regions shown on the status page.</li>
              <li>Pictures are served from the same place as the site, behind a random link.</li>
              <li>Voice audio is never stored; it goes browser to browser.</li>
            </ul>
            <p class="settings-help">To export or delete everything, use the Your data tab or write to <a href="/contact">the contact page</a>.</p>
          </div>
          <div class="settings-card">
            <h3>Updates</h3>
            <p class="settings-help">The page half of Cove updates as soon as the site does. The Windows app checks on start, every hour, and when you choose Check for updates.</p>
          </div>
        </section>
      </div>
      <div class="settings-actions"><button class="button ghost" type="button" data-settings-logout>Sign out</button></div>
    </section>
  </div>"##;
    let forward_modal = r##"<div class="settings-overlay" data-forward-modal hidden>
    <section class="settings-panel" role="dialog" aria-modal="true" aria-label="Forward message">
      <header class="settings-head">
        <h2>Forward message</h2>
        <button class="icon-button" type="button" aria-label="Close forward message" data-close-forward-modal>✕</button>
      </header>
      <p class="forward-sub">Pick a server text channel. The copy shows where the message came from.</p>
      <div class="field"><label for="forward-search">Search channels</label><input id="forward-search" type="search" maxlength="100" placeholder="Search channels or servers" data-forward-search></div>
      <div class="auth-alert error" role="alert" data-forward-alert hidden></div>
      <div class="forward-list" data-forward-list></div>
      <div class="settings-actions"><button class="button ghost" type="button" data-close-forward-modal>Cancel</button></div>
    </section>
  </div>"##;
    let inbox_modal = r##"<div class="settings-overlay" data-inbox-modal hidden>
    <section class="settings-panel inbox-panel" role="dialog" aria-modal="true" aria-label="Inbox">
      <header class="settings-head">
        <h2>Inbox</h2>
        <button class="icon-button" type="button" aria-label="Close inbox" data-close-inbox>✕</button>
      </header>
      <p class="inbox-sub">Mentions, friend requests and unread conversations in one place.</p>
      <div class="inbox-tabs" role="tablist" aria-label="Inbox sections">
        <button class="inbox-tab active" type="button" aria-pressed="true" data-inbox-tab="mentions">Mentions<span class="inbox-tab-count" data-inbox-count="mentions" hidden></span></button>
        <button class="inbox-tab" type="button" aria-pressed="false" data-inbox-tab="replies">Replies<span class="inbox-tab-count" data-inbox-count="replies" hidden></span></button>
        <button class="inbox-tab" type="button" aria-pressed="false" data-inbox-tab="requests">Requests<span class="inbox-tab-count" data-inbox-count="requests" hidden></span></button>
        <button class="inbox-tab" type="button" aria-pressed="false" data-inbox-tab="unread">Unread<span class="inbox-tab-count" data-inbox-count="unread" hidden></span></button>
      </div>
      <div class="auth-alert error" role="alert" data-inbox-alert hidden></div>
      <div class="inbox-content" data-inbox-content></div>
    </section>
  </div>"##;
    let report_modal = r##"<div class="settings-overlay" data-report-modal hidden>
    <section class="settings-panel" role="dialog" aria-modal="true" aria-label="Report">
      <header class="settings-head">
        <div><h2>Report</h2><p class="server-settings-guild" data-report-label></p></div>
        <button class="icon-button" type="button" aria-label="Close report" data-close-report-modal>✕</button>
      </header>
      <form class="settings-form" data-report-form>
        <div class="field"><label for="report-reason">Reason</label><select id="report-reason" data-report-reason><option value="spam">Spam or advertising</option><option value="harassment">Harassment or bullying</option><option value="hate">Hate speech</option><option value="sexual">Sexual content</option><option value="violence">Violence or threats</option><option value="scam">Scam or phishing</option><option value="other">Something else</option></select></div>
        <div class="field"><label for="report-note">Anything else</label><textarea id="report-note" rows="3" maxlength="500" placeholder="Optional. Times, names, what happened." data-report-note></textarea></div>
        <p class="settings-help">Five reports an hour is the limit. Abuse of this button breaks the rules.</p>
        <div class="auth-alert error" role="alert" data-report-alert hidden></div>
        <div class="settings-actions"><button class="button ghost" type="button" data-close-report-modal>Cancel</button><button class="button" type="submit" data-report-submit>Send report</button></div>
      </form>
    </section>
  </div>"##;
    let server_settings_modal = r##"<div class="settings-overlay" data-server-settings-modal hidden>
    <section class="settings-panel server-settings-panel" role="dialog" aria-modal="true" aria-label="Server settings">
      <header class="settings-head">
        <div><h2>Server settings</h2><p class="server-settings-guild" data-server-settings-title></p></div>
        <button class="icon-button" type="button" aria-label="Close server settings" data-close-server-settings>✕</button>
      </header>
      <div class="server-settings-tabs" role="tablist" aria-label="Server settings sections">
        <button class="server-settings-tab active" type="button" aria-pressed="true" data-server-settings-tab="overview">Overview</button>
        <button class="server-settings-tab" type="button" aria-pressed="false" data-server-settings-tab="roles">Roles</button>
        <button class="server-settings-tab" type="button" aria-pressed="false" data-server-settings-tab="emoji">Emoji</button>
        <button class="server-settings-tab" type="button" aria-pressed="false" data-server-settings-tab="stickers">Stickers</button>
        <button class="server-settings-tab" type="button" aria-pressed="false" data-server-settings-tab="soundboard">Soundboard</button>
        <button class="server-settings-tab" type="button" aria-pressed="false" data-server-settings-tab="onboarding">Onboarding</button>
        <button class="server-settings-tab" type="button" aria-pressed="false" data-server-settings-tab="welcome">Welcome</button>
        <button class="server-settings-tab" type="button" aria-pressed="false" data-server-settings-tab="webhooks">Webhooks</button>
        <button class="server-settings-tab" type="button" aria-pressed="false" data-server-settings-tab="members">Members</button>
        <button class="server-settings-tab" type="button" aria-pressed="false" data-server-settings-tab="events">Events</button>
        <button class="server-settings-tab" type="button" aria-pressed="false" data-server-settings-tab="automod">AutoMod</button>
        <button class="server-settings-tab" type="button" aria-pressed="false" data-server-settings-tab="bans">Bans</button>
        <button class="server-settings-tab" type="button" aria-pressed="false" data-server-settings-tab="audit">Audit log</button>
        <button class="server-settings-tab" type="button" aria-pressed="false" data-server-settings-tab="invites">Invites</button>
        <button class="server-settings-tab danger" type="button" aria-pressed="false" data-server-settings-tab="danger">Danger zone</button>
      </div>
      <div class="auth-alert" role="status" data-server-settings-alert hidden></div>
      <div class="server-settings-content" data-server-settings-content></div>
    </section>
  </div>"##;
    let channel_settings_modal = r##"<div class="settings-overlay" data-channel-settings-modal hidden>
    <section class="settings-panel" role="dialog" aria-modal="true" aria-label="Channel settings">
      <header class="settings-head">
        <div><h2>Channel settings</h2><p class="server-settings-guild" data-channel-settings-title></p></div>
        <button class="icon-button" type="button" aria-label="Close channel settings" data-close-channel-settings>✕</button>
      </header>
      <form class="settings-form" data-channel-settings-form>
        <div class="field"><label for="channel-settings-slowmode">Slow mode</label><select id="channel-settings-slowmode" data-channel-settings-slowmode disabled><option value="0">Off</option><option value="5">5 seconds</option><option value="10">10 seconds</option><option value="30">30 seconds</option><option value="60">1 minute</option></select></div>
        <p class="settings-help">One message per person. People wait this long between messages in the channel.</p>
        <div class="auth-alert error" role="alert" data-channel-settings-alert hidden></div>
        <div class="settings-actions"><button class="button ghost" type="button" data-close-channel-settings>Cancel</button><button class="button" type="submit" data-channel-settings-save disabled>Save</button></div>
      </form>
    </section>
  </div>"##;
    let welcome_modal = r##"<div class="settings-overlay welcome-overlay" data-welcome-modal hidden>
    <section class="settings-panel welcome-panel" role="dialog" aria-modal="true" tabindex="-1" data-welcome-dialog></section>
  </div>"##;
    let onboarding_gate = r##"<div class="settings-overlay onboarding-gate" data-onboarding-gate hidden>
    <section class="settings-panel onboarding-gate-panel" role="dialog" aria-modal="true" aria-label="Server onboarding" data-onboarding-gate-dialog></section>
  </div>"##;
    let guild_modal = r##"<div class="settings-overlay" data-guild-modal hidden>
    <section class="settings-panel" role="dialog" aria-modal="true" aria-label="Servers">
      <header class="settings-head">
        <h2>Servers</h2>
        <button class="icon-button" type="button" aria-label="Close servers" data-close-guild-modal>✕</button>
      </header>
      <div class="auth-alert" role="status" data-guild-alert hidden></div>
      <form class="settings-form" data-guild-create>
        <h3>Create a server</h3>
        <div class="field"><label for="guild-create-name">Server name</label><input id="guild-create-name" name="name" type="text" maxlength="100" required></div>
        <button class="button" type="submit">Create server</button>
      </form>
      <form class="settings-form" data-guild-join>
        <h3>Join a server</h3>
        <div class="field"><label for="guild-join-code">Invite code or link</label><input id="guild-join-code" name="invite" type="text" maxlength="300" required></div>
        <button class="button" type="submit">Join server</button>
      </form>
      <div data-guild-manage hidden>
        <form class="settings-form" data-guild-rename hidden>
          <h3>Current server</h3>
          <div class="field"><label for="guild-rename-name">Server name</label><input id="guild-rename-name" name="name" type="text" maxlength="100" required></div>
          <button class="button" type="submit">Save name</button>
        </form>
        <form class="settings-form" data-guild-channel-create hidden>
          <h3>Create a channel</h3>
          <div class="field"><label for="guild-channel-type">Channel type</label><select id="guild-channel-type" name="type"><option value="text">Text</option><option value="voice">Voice</option><option value="stage">Stage</option><option value="forum">Forum</option></select></div>
          <div class="field"><label for="guild-channel-name">Channel name</label><input id="guild-channel-name" name="name" type="text" maxlength="100" required></div>
          <button class="button" type="submit">Create channel</button>
        </form>
        <div class="settings-form" data-guild-invite-section hidden>
          <h3>Invite people</h3>
          <button class="button ghost" type="button" data-guild-share-invite>Create invite link</button>
          <div data-guild-invite-result hidden>
            <div class="field"><label for="guild-invite-link">Invite link</label><input id="guild-invite-link" type="text" readonly data-guild-invite-link></div>
            <button class="button ghost" type="button" data-copy-invite-link>Copy link</button>
          </div>
        </div>
        <div class="settings-actions"><button class="button ghost" type="button" data-guild-leave>Leave server</button></div>
      </div>
    </section>
  </div>"##;
    format!(
        "<!doctype html>
<html lang=\"en\">
<head>
{}
</head>
<body class=\"cove-body\" data-cove-app data-site-name=\"{site}\">
<div class=\"app-shell\">
  {}
  {}
  <main class=\"chat-pane\" data-chat-pane>
    {}
    {error}{empty_notice}
    <div class=\"notice error\" role=\"alert\" data-app-notice hidden></div>
    <div class=\"call-banner\" role=\"status\" data-call-banner hidden></div>
    <div class=\"voice-panel\" data-voice-panel hidden></div>
    <div class=\"chat-body\">
      <div class=\"message-scroll\" id=\"message-scroll\">
        {messages}
      </div>
      <aside class=\"side-panel\" data-side-panel aria-label=\"Side panel\" hidden></aside>
    </div>
    {}
  </main>
  {}
  <div class=\"toast-stack\" data-toast-stack aria-live=\"polite\"></div>
  {settings}
  {inbox_modal}
  {server_settings_modal}
  {channel_settings_modal}
  {welcome_modal}
  {onboarding_gate}
  {guild_modal}
  {forward_modal}
  {report_modal}
</div>
<script src=\"/assets/app.js\" defer></script>
</body>
</html>",
        page_head(&format!(
            "{} · {}",
            shell
                .active_guild
                .as_ref()
                .map(|g| g.name.as_str())
                .unwrap_or("Home"),
            shell.site_name
        )),
        render_guild_rail(shell),
        render_channel_sidebar(shell),
        render_chat_header(shell),
        render_composer(channel_name),
        render_member_sidebar(shell),
        inbox_modal = inbox_modal,
        onboarding_gate = onboarding_gate,
        welcome_modal = welcome_modal,
        guild_modal = guild_modal,
        forward_modal = forward_modal,
        report_modal = report_modal,
        channel_settings_modal = channel_settings_modal,
        site = escape_html(&shell.site_name)
    )
}

#[cfg(test)]
mod url_tests {
    use super::safe_url;

    #[test]
    fn safe_url_allows_only_http_https_and_same_origin_paths() {
        assert_eq!(
            safe_url("https://cdn.example/a.png").as_deref(),
            Some("https://cdn.example/a.png")
        );
        assert_eq!(
            safe_url("http://localhost:8787/a").as_deref(),
            Some("http://localhost:8787/a")
        );
        assert_eq!(safe_url("/api/media/1").as_deref(), Some("/api/media/1"));
        for bad in [
            "javascript:alert(1)",
            "JAVASCRIPT:alert(1)",
            "data:image/svg+xml,x",
            "//evil.example/a",
            "vbscript:msgbox(1)",
            "https://example.com/a b",
            "https://example.com/a\\b",
            "\u{0000}/a",
            "",
        ] {
            assert_eq!(safe_url(bad), None, "bad URL was accepted: {bad}");
        }
    }
}
