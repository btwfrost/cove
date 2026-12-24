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
  <p class=\"auth-switch\">Already have an account? <a href=\"/login\">Sign in</a></p>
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

fn render_avatar(user: &User, size: &str) -> String {
    let classes = if size.is_empty() {
        "avatar".to_string()
    } else {
        format!("avatar {size}")
    };
    let inner = match &user.avatar_url {
        Some(url) if !url.trim().is_empty() => {
            format!("<img src=\"{}\" alt=\"\">", escape_html(url))
        }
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
        "<nav class=\"guild-rail\" aria-label=\"Servers\" data-guild-rail>\n  <a class=\"rail-home\" href=\"/app\" title=\"Home\" aria-label=\"Home\">C</a>\n  <div class=\"rail-divider\"></div>\n",
    );
    let active_id = shell.active_guild.as_ref().map(|guild| guild.id.as_str());
    for guild in &shell.guilds {
        out.push_str(&render_guild_pill(
            guild,
            active_id == Some(guild.id.as_str()),
        ));
    }
    out.push_str("</nav>");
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
        Some(url) if !url.trim().is_empty() => {
            format!("<img src=\"{}\" alt=\"\">", escape_html(url))
        }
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
  </div>
  <div class=\"channel-scroll\">
    <div class=\"channel-section-title\"><span>Channels</span></div>
    <div class=\"channel-list\" data-channel-list>{}</div>
  </div>
  <div class=\"user-panel\" data-user-panel>
    {}
    <div class=\"user-meta\">
      <div class=\"user-name\" data-user-name>{}</div>
      <div class=\"user-status\" data-user-status>{}</div>
    </div>
    <a class=\"icon-button\" href=\"/app\" title=\"Settings\" aria-label=\"Settings\">⚙</a>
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
        return "<header class=\"chat-header\" data-chat-header><div class=\"chat-title\"><h2>No channel selected</h2></div><div class=\"chat-spacer\"></div><button class=\"chat-toggle-members\" type=\"button\" data-members-toggle>Members</button></header>".to_string();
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
        match attachment.kind {
            AttachmentKind::Image => out.push_str(&format!(
                "<a class=\"attachment image\" href=\"{}\" target=\"_blank\" rel=\"noopener noreferrer\"><img src=\"{}\" alt=\"{}\" loading=\"lazy\"></a>",
                escape_html(&attachment.url),
                escape_html(&attachment.url),
                escape_html(&attachment.name)
            )),
            AttachmentKind::Audio => out.push_str(&format!(
                "<a class=\"attachment\" href=\"{}\" target=\"_blank\" rel=\"noopener noreferrer\"><span class=\"file-icon\" aria-hidden=\"true\">🎵</span><span><span class=\"file-name\">{}</span><br><span class=\"file-size\">{}</span></span></a>",
                escape_html(&attachment.url),
                escape_html(&attachment.name),
                escape_html(&attachment.size_label)
            )),
            AttachmentKind::File => out.push_str(&format!(
                "<a class=\"attachment\" href=\"{}\" target=\"_blank\" rel=\"noopener noreferrer\"><span class=\"file-icon\" aria-hidden=\"true\">📄</span><span><span class=\"file-name\">{}</span><br><span class=\"file-size\">{}</span></span></a>",
                escape_html(&attachment.url),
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
        "<div class=\"composer-wrap\">
  <form class=\"composer\" data-composer>
    <button class=\"composer-button\" type=\"button\" title=\"Attach a file\" aria-label=\"Attach a file\">＋</button>
    <textarea rows=\"1\" maxlength=\"4000\" placeholder=\"{}\" aria-label=\"{}\" data-composer-input></textarea>
    <button class=\"composer-button\" type=\"button\" title=\"Add an emoji\" aria-label=\"Add an emoji\">😊</button>
    <button class=\"composer-button send-button\" type=\"submit\" title=\"Send\" aria-label=\"Send\" data-send-button>➤</button>
  </form>
  <div class=\"composer-hint\" data-composer-hint aria-live=\"polite\"></div>
</div>",
        escape_html(&placeholder),
        escape_html(&placeholder)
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
    <div class=\"message-scroll\" id=\"message-scroll\">
      {messages}
    </div>
    {}
  </main>
  {}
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
        site = escape_html(&shell.site_name)
    )
}
