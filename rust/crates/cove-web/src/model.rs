//! Typed view models for the Rust-rendered Cove web UI.
//!
//! The shapes follow the JSON the Rust API returns for `/api/bootstrap`,
//! channels and message pages so the server renderer can later plug straight
//! into those handlers.

/// Connection state shown in the chat header.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Connection {
    Online,
    Connecting,
    Offline,
}

impl Connection {
    pub fn label(self) -> &'static str {
        match self {
            Self::Online => "Connected",
            Self::Connecting => "Connecting",
            Self::Offline => "Offline",
        }
    }

    pub fn class(self) -> &'static str {
        match self {
            Self::Online => "online",
            Self::Connecting => "connecting",
            Self::Offline => "offline",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Presence {
    Online,
    Idle,
    Dnd,
    Offline,
    Invisible,
}

impl Presence {
    pub fn class(self) -> &'static str {
        match self {
            Self::Online => "online",
            Self::Idle => "idle",
            Self::Dnd => "dnd",
            Self::Offline => "offline",
            Self::Invisible => "invisible",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Online => "Online",
            Self::Idle => "Idle",
            Self::Dnd => "Do not disturb",
            Self::Offline => "Offline",
            Self::Invisible => "Invisible",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct User {
    pub id: String,
    pub username: String,
    pub display_name: String,
    pub accent: String,
    pub avatar_url: Option<String>,
    pub status: Presence,
    pub custom_status: Option<String>,
    pub bot: bool,
}

impl User {
    pub fn label(&self) -> &str {
        if self.display_name.trim().is_empty() {
            &self.username
        } else {
            &self.display_name
        }
    }

    pub fn initial(&self) -> String {
        self.label()
            .chars()
            .find(|ch| ch.is_alphanumeric())
            .map(|ch| ch.to_uppercase().collect())
            .unwrap_or_else(|| "?".to_string())
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Guild {
    pub id: String,
    pub name: String,
    pub icon_url: Option<String>,
    pub icon_color: Option<String>,
    pub unread: bool,
    pub mentions: u32,
}

impl Guild {
    pub fn initial(&self) -> String {
        self.name
            .chars()
            .find(|ch| ch.is_alphanumeric())
            .map(|ch| ch.to_uppercase().collect())
            .unwrap_or_else(|| "#".to_string())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChannelKind {
    Text,
    Voice,
    Forum,
    Stage,
    Category,
}

impl ChannelKind {
    pub fn icon(self) -> &'static str {
        match self {
            Self::Text => "#",
            Self::Voice => "🔊",
            Self::Forum => "💬",
            Self::Stage => "🎙",
            Self::Category => "",
        }
    }

    pub fn is_voice(self) -> bool {
        matches!(self, Self::Voice | Self::Stage)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Channel {
    pub id: String,
    pub guild_id: String,
    pub name: String,
    pub kind: ChannelKind,
    pub unread: bool,
    pub mentions: u32,
    pub active: bool,
    pub topic: Option<String>,
    pub occupied: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AttachmentKind {
    Image,
    Audio,
    File,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Attachment {
    pub id: String,
    pub name: String,
    pub url: String,
    pub kind: AttachmentKind,
    pub size_label: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Reaction {
    pub emoji: String,
    pub count: u32,
    pub mine: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReplyRef {
    pub author: String,
    pub snippet: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Message {
    pub id: String,
    pub author: User,
    pub timestamp: String,
    pub content: String,
    pub edited: bool,
    pub pending: bool,
    pub pinned: bool,
    pub system: bool,
    pub reply_to: Option<ReplyRef>,
    pub attachments: Vec<Attachment>,
    pub reactions: Vec<Reaction>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Member {
    pub user: User,
    pub role: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MemberGroup {
    Owner,
    Staff,
    Online,
    Offline,
}

impl MemberGroup {
    pub fn heading(self) -> &'static str {
        match self {
            Self::Owner => "Owner",
            Self::Staff => "Staff",
            Self::Online => "Online",
            Self::Offline => "Offline",
        }
    }
}

/// Everything the authenticated app shell needs to render one screen.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AppShell {
    pub site_name: String,
    pub user: User,
    pub connection: Connection,
    pub guilds: Vec<Guild>,
    pub active_guild: Option<Guild>,
    pub channels: Vec<Channel>,
    pub messages: Vec<Message>,
    pub members: Vec<Member>,
    pub empty_notice: Option<String>,
    pub error_notice: Option<String>,
}

impl AppShell {
    /// An empty shell shown before the browser loads `/api/bootstrap`.
    ///
    /// The static JavaScript in `static/app.js` replaces the shell contents
    /// with the signed-in account, servers, channels and messages.
    pub fn loading() -> Self {
        let placeholder = User {
            id: String::new(),
            username: "loading".into(),
            display_name: "Loading".into(),
            accent: "#8b7cf6".into(),
            avatar_url: None,
            status: Presence::Offline,
            custom_status: None,
            bot: false,
        };
        Self {
            site_name: "Cove".into(),
            user: placeholder,
            connection: Connection::Connecting,
            guilds: Vec::new(),
            active_guild: None,
            channels: Vec::new(),
            messages: Vec::new(),
            members: Vec::new(),
            empty_notice: Some("Loading your servers…".into()),
            error_notice: None,
        }
    }

    /// A deterministic sample used by the standalone Rust preview and tests.
    pub fn preview() -> Self {
        let owner = User {
            id: "u-1".into(),
            username: "ada".into(),
            display_name: "Ada".into(),
            accent: "#8b7cf6".into(),
            avatar_url: None,
            status: Presence::Online,
            custom_status: Some("Building Cove in Rust".into()),
            bot: false,
        };
        let friend = User {
            id: "u-2".into(),
            username: "linus".into(),
            display_name: "Linus".into(),
            accent: "#3fb68b".into(),
            avatar_url: None,
            status: Presence::Idle,
            custom_status: None,
            bot: false,
        };
        let bot = User {
            id: "u-3".into(),
            username: "CoveBot".into(),
            display_name: "CoveBot".into(),
            accent: "#e0a458".into(),
            avatar_url: None,
            status: Presence::Online,
            custom_status: None,
            bot: true,
        };
        let guild = Guild {
            id: "g-1".into(),
            name: "Cove Lounge".into(),
            icon_url: None,
            icon_color: Some("#8b7cf6".into()),
            unread: false,
            mentions: 0,
        };
        let second = Guild {
            id: "g-2".into(),
            name: "Rust Rewrite".into(),
            icon_url: None,
            icon_color: Some("#3fb68b".into()),
            unread: true,
            mentions: 2,
        };
        let active = Channel {
            id: "c-1".into(),
            guild_id: guild.id.clone(),
            name: "general".into(),
            kind: ChannelKind::Text,
            unread: false,
            mentions: 0,
            active: true,
            topic: Some("Talk about anything and everything.".into()),
            occupied: 0,
        };
        let channels = vec![
            active.clone(),
            Channel {
                id: "c-2".into(),
                guild_id: guild.id.clone(),
                name: "rust-rewrite".into(),
                kind: ChannelKind::Text,
                unread: true,
                mentions: 2,
                active: false,
                topic: None,
                occupied: 0,
            },
            Channel {
                id: "c-3".into(),
                guild_id: guild.id.clone(),
                name: "Lounge Voice".into(),
                kind: ChannelKind::Voice,
                unread: false,
                mentions: 0,
                active: false,
                topic: None,
                occupied: 2,
            },
        ];
        Self {
            site_name: "Cove".into(),
            user: owner.clone(),
            connection: Connection::Online,
            guilds: vec![second, guild.clone()],
            active_guild: Some(guild),
            channels,
            messages: vec![
                Message {
                    id: "m-1".into(),
                    author: bot.clone(),
                    timestamp: "Today at 9:41 AM".into(),
                    content: "Welcome to Cove. This screen is rendered by the new Rust web UI."
                        .into(),
                    edited: false,
                    pending: false,
                    pinned: true,
                    system: false,
                    reply_to: None,
                    attachments: Vec::new(),
                    reactions: vec![Reaction {
                        emoji: "👋".into(),
                        count: 2,
                        mine: true,
                    }],
                },
                Message {
                    id: "m-2".into(),
                    author: friend.clone(),
                    timestamp: "Today at 9:43 AM".into(),
                    content: "The HTTP API, realtime service and web shell are all Rust now."
                        .into(),
                    edited: true,
                    pending: false,
                    pinned: false,
                    system: false,
                    reply_to: Some(ReplyRef {
                        author: "CoveBot".into(),
                        snippet: "Welcome to Cove.".into(),
                    }),
                    attachments: vec![Attachment {
                        id: "a-1".into(),
                        name: "architecture.txt".into(),
                        url: "#".into(),
                        kind: AttachmentKind::File,
                        size_label: "4 KB".into(),
                    }],
                    reactions: Vec::new(),
                },
                Message {
                    id: "m-3".into(),
                    author: owner.clone(),
                    timestamp: "Today at 9:44 AM".into(),
                    content: "Next up: wire live messages from the WebSocket gateway.".into(),
                    edited: false,
                    pending: false,
                    pinned: false,
                    system: false,
                    reply_to: None,
                    attachments: Vec::new(),
                    reactions: Vec::new(),
                },
            ],
            members: vec![
                Member {
                    user: owner,
                    role: Some("Owner".into()),
                },
                Member {
                    user: bot,
                    role: Some("Bot".into()),
                },
                Member {
                    user: friend,
                    role: Some("Member".into()),
                },
            ],
            empty_notice: None,
            error_notice: None,
        }
    }
}

/// Splits members into the sidebar groups in display order.
pub fn group_members(members: &[Member]) -> Vec<(MemberGroup, Vec<&Member>)> {
    let mut owner = Vec::new();
    let mut staff = Vec::new();
    let mut online = Vec::new();
    let mut offline = Vec::new();
    for member in members {
        let role = member.role.as_deref().unwrap_or("");
        if role.eq_ignore_ascii_case("owner") {
            owner.push(member);
        } else if member.user.bot
            || role.eq_ignore_ascii_case("admin")
            || role.eq_ignore_ascii_case("moderator")
        {
            staff.push(member);
        } else if matches!(
            member.user.status,
            Presence::Online | Presence::Idle | Presence::Dnd
        ) {
            online.push(member);
        } else {
            offline.push(member);
        }
    }
    [
        (MemberGroup::Owner, owner),
        (MemberGroup::Staff, staff),
        (MemberGroup::Online, online),
        (MemberGroup::Offline, offline),
    ]
    .into_iter()
    .filter(|(_, list)| !list.is_empty())
    .collect()
}
