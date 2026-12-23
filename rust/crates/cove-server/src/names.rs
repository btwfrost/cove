//! Name rules for people and the public name policy, ported from Node.

use crate::util::{js_len, js_trim, plain_text};
use axum::Json;
use unicode_normalization::UnicodeNormalization;

const USERNAME_MIN: usize = 3;
const USERNAME_MAX: usize = 20;
const DISPLAY_MIN: usize = 2;
const DISPLAY_MAX: usize = 32;
const GUILD_MIN: usize = 2;
const GUILD_MAX: usize = 32;
const CHANNEL_MAX: usize = 24;
const ROLE_MAX: usize = 24;

const RESERVED: [&str; 17] = [
    "admin",
    "administrator",
    "owner",
    "root",
    "system",
    "support",
    "staff",
    "mod",
    "moderator",
    "cove",
    "official",
    "help",
    "security",
    "billing",
    "api",
    "ghost",
    "deleted",
];

const BLOCKED: [(&str, bool); 21] = [
    ("nazi", true),
    ("hitler", true),
    ("nigger", true),
    ("nigga", true),
    ("faggot", true),
    ("retard", true),
    ("whore", true),
    ("bitch", true),
    ("kike", true),
    ("tranny", true),
    ("childporn", true),
    ("rape", false),
    ("rapist", false),
    ("fuck", false),
    ("shit", false),
    ("cunt", false),
    ("fag", false),
    ("spic", false),
    ("chink", false),
    ("cp", false),
    ("porn", false),
];

fn flatten(value: &str) -> String {
    let normalized: String = value.nfkd().collect();
    let mut out = String::new();
    for ch in normalized.chars() {
        let code = ch as u32;
        if (0x0300..=0x036f).contains(&code)
            || code == 0x200b
            || code == 0x200c
            || code == 0x200d
            || code == 0x2060
            || code == 0xfeff
        {
            continue;
        }
        let lower = ch.to_lowercase().next().unwrap_or(ch);
        let mapped = match lower {
            '0' => 'o',
            '1' => 'i',
            '3' => 'e',
            '4' => 'a',
            '5' => 's',
            '7' => 't',
            '@' => 'a',
            '$' => 's',
            other => other,
        };
        out.push(mapped);
    }
    out
}

fn tight(value: &str) -> String {
    flatten(value)
        .chars()
        .filter(|ch| ch.is_ascii_lowercase())
        .collect()
}

fn has_blocked_word(value: &str) -> bool {
    let joined = tight(value);
    if joined.is_empty() {
        return false;
    }
    BLOCKED.iter().any(|(word, substring)| {
        if *substring {
            joined.contains(word)
        } else {
            joined == *word
        }
    })
}

fn is_reserved(value: &str) -> bool {
    let joined = tight(value);
    RESERVED.contains(&joined.as_str())
}

fn plain(value: &str) -> String {
    plain_text(value)
}

fn refusal(value: &str, kind: &str) -> Option<String> {
    if is_reserved(value) {
        return Some(format!(
            "{kind} cannot be “{}”. That name is kept for the operator.",
            plain(value)
        ));
    }
    if has_blocked_word(value) {
        return Some(format!(
            "That {} is not allowed. Pick another one.",
            kind.to_lowercase()
        ));
    }
    None
}

pub(crate) fn clean_username(value: &str) -> Result<String, String> {
    let raw = js_trim(value).to_lowercase();
    let length = js_len(&raw);
    if length < USERNAME_MIN {
        return Err(format!(
            "Username must be at least {USERNAME_MIN} characters."
        ));
    }
    if length > USERNAME_MAX {
        return Err(format!(
            "Username must be {USERNAME_MAX} characters or fewer."
        ));
    }
    if !raw
        .chars()
        .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || matches!(ch, '.' | '_' | '-'))
    {
        return Err("Username may use letters, numbers, dots, dashes and underscores.".to_string());
    }
    if let Some(refused) = refusal(&raw, "Username") {
        return Err(refused);
    }
    Ok(raw)
}

pub(crate) fn clean_display_name(value: &str) -> Result<String, String> {
    let text = plain(value);
    if text.is_empty() {
        return Err("Give a display name.".to_string());
    }
    let length = js_len(&text);
    if length < DISPLAY_MIN {
        return Err(format!(
            "Display name must be at least {DISPLAY_MIN} characters."
        ));
    }
    if length > DISPLAY_MAX {
        return Err(format!(
            "Display name must be {DISPLAY_MAX} characters or fewer."
        ));
    }
    if text.contains(['<', '>', '`']) {
        return Err("Display name cannot use <, > or backticks.".to_string());
    }
    if let Some(refused) = refusal(&text, "Display name") {
        return Err(refused);
    }
    Ok(text)
}

pub(crate) fn clean_guild_name(value: &str) -> Result<String, String> {
    let text = plain(value);
    let length = js_len(&text);
    if length < GUILD_MIN {
        return Err(format!(
            "Give the server a name ({GUILD_MIN} letters or more)."
        ));
    }
    if length > GUILD_MAX {
        return Err(format!(
            "Server name must be {GUILD_MAX} characters or fewer."
        ));
    }
    if let Some(refused) = refusal(&text, "Server name") {
        return Err(refused);
    }
    Ok(text)
}

/// Channel names keep the existing lowercase-dash look.
pub(crate) fn clean_channel_name(value: &str) -> Result<String, String> {
    let plain = plain(value).to_lowercase();
    let mut filtered = String::new();
    for ch in plain.chars() {
        if ch.is_ascii_lowercase() || ch.is_ascii_digit() || matches!(ch, ' ' | '_' | '-') {
            filtered.push(ch);
        }
    }
    let mut spaced = String::new();
    let mut in_sep = false;
    for ch in filtered.chars() {
        if ch == ' ' || ch == '_' {
            if !in_sep {
                spaced.push('-');
                in_sep = true;
            }
        } else {
            spaced.push(ch);
            in_sep = false;
        }
    }
    let mut collapsed = String::new();
    let mut last_dash = false;
    for ch in spaced.chars() {
        if ch == '-' {
            if !last_dash {
                collapsed.push('-');
            }
            last_dash = true;
        } else {
            collapsed.push(ch);
            last_dash = false;
        }
    }
    let trimmed = collapsed.trim_matches('-');
    let text = crate::auth::truncate_utf16(trimmed, CHANNEL_MAX);
    if text.is_empty() {
        return Err("Channel needs a name.".to_string());
    }
    if let Some(refused) = refusal(&text, "Channel name") {
        return Err(refused);
    }
    Ok(text)
}

/// Voice rooms keep their capital letters and spaces.
pub(crate) fn clean_voice_name(value: &str) -> Result<String, String> {
    let text = crate::auth::truncate_utf16(&plain(value), CHANNEL_MAX);
    if text.is_empty() {
        return Err("Channel needs a name.".to_string());
    }
    if let Some(refused) = refusal(&text, "Channel name") {
        return Err(refused);
    }
    Ok(text)
}

/// A server nickname can be one character, and is cleared with an empty value.
pub(crate) fn clean_nickname(value: &str) -> Result<String, String> {
    let text = plain(value);
    if text.is_empty() {
        return Err("Give a nickname, or clear it to use your name.".to_string());
    }
    if js_len(&text) > DISPLAY_MAX {
        return Err(format!(
            "Nickname must be {DISPLAY_MAX} characters or fewer."
        ));
    }
    if text.contains(['<', '>', '`']) {
        return Err("Nickname cannot use <, > or backticks.".to_string());
    }
    if let Some(refused) = refusal(&text, "Nickname") {
        return Err(refused);
    }
    Ok(text)
}

pub(crate) fn clean_role_name(value: &str) -> Result<String, String> {
    let text = crate::auth::truncate_utf16(&plain(value), ROLE_MAX);
    if text.is_empty() {
        return Err("Give the role a name.".to_string());
    }
    if let Some(refused) = refusal(&text, "Role name") {
        return Err(refused);
    }
    Ok(text)
}

pub(crate) async fn policy() -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "usernameMin": USERNAME_MIN,
        "usernameMax": USERNAME_MAX,
        "displayMin": DISPLAY_MIN,
        "displayMax": DISPLAY_MAX,
        "guildMin": GUILD_MIN,
        "guildMax": GUILD_MAX,
        "channelMax": CHANNEL_MAX,
        "roleMax": ROLE_MAX,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn usernames_follow_the_node_rules() {
        assert_eq!(clean_username("  Ada_01  ").as_deref(), Ok("ada_01"));
        assert_eq!(
            clean_username("ab").unwrap_err(),
            "Username must be at least 3 characters."
        );
        assert_eq!(
            clean_username("this_name_is_far_too_long").unwrap_err(),
            "Username must be 20 characters or fewer."
        );
        assert_eq!(
            clean_username("bad name").unwrap_err(),
            "Username may use letters, numbers, dots, dashes and underscores."
        );
        assert_eq!(
            clean_username("c0ve").unwrap_err(),
            "Username cannot be “c0ve”. That name is kept for the operator."
        );
        assert_eq!(
            clean_username("n4zi").unwrap_err(),
            "That username is not allowed. Pick another one."
        );
        assert_eq!(clean_username("Grape").as_deref(), Ok("grape"));
        assert_eq!(clean_username("\u{feff}Ada\u{feff}").as_deref(), Ok("ada"));
    }

    #[test]
    fn display_names_are_cleaned_and_checked() {
        assert_eq!(
            clean_display_name("  Ada   Lovelace ").as_deref(),
            Ok("Ada Lovelace")
        );
        assert_eq!(
            clean_display_name("a").unwrap_err(),
            "Display name must be at least 2 characters."
        );
        assert_eq!(
            clean_display_name("bad <name>").unwrap_err(),
            "Display name cannot use <, > or backticks."
        );
        assert_eq!(
            clean_display_name(&"a".repeat(33)).unwrap_err(),
            "Display name must be 32 characters or fewer."
        );
        let blocked = clean_display_name("nazi").unwrap_err();
        assert_eq!(
            blocked,
            "That display name is not allowed. Pick another one."
        );
    }

    #[test]
    fn server_channel_and_role_names_follow_node() {
        assert_eq!(
            clean_guild_name("  My  Server ").as_deref(),
            Ok("My Server")
        );
        assert_eq!(
            clean_guild_name("a").unwrap_err(),
            "Give the server a name (2 letters or more)."
        );
        assert_eq!(
            clean_channel_name("  Hello_World!! ").as_deref(),
            Ok("hello-world")
        );
        assert_eq!(
            clean_channel_name("--").unwrap_err(),
            "Channel needs a name."
        );
        assert_eq!(
            clean_voice_name("  Lounge   Room ").as_deref(),
            Ok("Lounge Room")
        );
        assert_eq!(clean_role_name("  Mods ").as_deref(), Ok("Mods"));
        assert_eq!(clean_role_name(" ").unwrap_err(), "Give the role a name.");
    }
}
