//! Guild permissions and made-role helpers, ported from Node
//! `shared/permissions.js`, `perms.mjs` and `api/roles.mjs`.

use crate::util::{js_string_exact, js_string_value};
use serde_json::Value;
use std::collections::HashSet;

pub(crate) const ROLE_OWNER: &str = "owner";
pub(crate) const ROLE_ADMIN: &str = "admin";
pub(crate) const ROLE_MEMBER: &str = "member";

/// Stored permission bits in the order Node `PERMISSION_NAMES` uses.
pub(crate) const PERMISSIONS: [(&str, i64); 13] = [
    ("sendMessages", 1),
    ("addReactions", 2),
    ("createInvites", 4),
    ("manageChannels", 8),
    ("manageGuild", 16),
    ("kickMembers", 32),
    ("mentionEveryone", 64),
    ("viewChannel", 128),
    ("timeoutMembers", 256),
    ("banMembers", 512),
    ("createPolls", 1024),
    ("manageMessages", 2048),
    ("pinMessages", 4096),
];

/// Bits a made role may hold, in `CUSTOM_PERMISSIONS` order.
pub(crate) const CUSTOM_PERMISSIONS: [&str; 10] = [
    "sendMessages",
    "addReactions",
    "createInvites",
    "manageChannels",
    "mentionEveryone",
    "timeoutMembers",
    "banMembers",
    "createPolls",
    "manageMessages",
    "pinMessages",
];

/// Channel override keys in the Node `CHANNEL_PERMISSION_KEYS` order.
pub(crate) const CHANNEL_PERMISSION_KEYS: [&str; 7] = [
    "viewChannel",
    "sendMessages",
    "addReactions",
    "mentionEveryone",
    "createPolls",
    "manageMessages",
    "pinMessages",
];

pub(crate) const BASE_BITS_OWNER_OR_ADMIN: i64 = 8191;
pub(crate) const BASE_BITS_MEMBER: i64 = 1159;
pub(crate) const TWO_FACTOR_BITS: i64 = 2872;

/// The bits a base role has on its own. Unknown roles fall back to member.
pub(crate) fn base_bits(role: &str) -> i64 {
    match role {
        ROLE_OWNER | ROLE_ADMIN => BASE_BITS_OWNER_OR_ADMIN,
        _ => BASE_BITS_MEMBER,
    }
}

/// Turns `["sendMessages"]` into a bitmask, ignoring names it does not know.
pub(crate) fn bits_from_names(names: &[String]) -> i64 {
    let mut bits = 0;
    for name in names {
        if let Some((_, bit)) = PERMISSIONS.iter().find(|(key, _)| key == name) {
            bits |= bit;
        }
    }
    bits
}

/// Turns a bitmask into permission names in Node order.
pub(crate) fn names_from_bits(bits: i64) -> Vec<&'static str> {
    PERMISSIONS
        .iter()
        .filter(|(_, bit)| bits & bit != 0)
        .map(|(key, _)| *key)
        .collect()
}

/// The stored bit for a route permission name, with the Node alias.
pub(crate) fn permission_bit(permission: &str) -> Option<i64> {
    match permission {
        "createInvite" => Some(4),
        other => PERMISSIONS
            .iter()
            .find(|(key, _)| *key == other)
            .map(|(_, bit)| *bit),
    }
}

/// True when a base role holds one permission on its own.
pub(crate) fn role_has_permission(role: &str, permission: &str) -> bool {
    if permission == "manageRoles" {
        return role == ROLE_OWNER;
    }
    match permission_bit(permission) {
        Some(bit) => base_bits(role) & bit != 0,
        None => false,
    }
}

/// The Node `PERMISSION_DENIED` text for a permission name.
pub(crate) fn denied(permission: &str) -> Option<&'static str> {
    match permission {
        "sendMessages" => Some("You cannot post in this server."),
        "addReactions" => Some("You cannot react in this server."),
        "createInvites" | "createInvite" => Some("You cannot create invites here."),
        "manageChannels" => Some("Only admins can change channels."),
        "manageGuild" => Some("Only admins can change server settings."),
        "kickMembers" => Some("Only admins can remove members."),
        "mentionEveryone" => Some("You cannot ping everyone here."),
        "viewChannel" => Some("You cannot see this channel."),
        "timeoutMembers" => Some("You cannot time people out here."),
        "banMembers" => Some("You cannot ban people here."),
        "createPolls" => Some("You cannot create polls here."),
        "manageMessages" => Some("You cannot manage messages here."),
        "pinMessages" => Some("You cannot pin messages here."),
        "manageRoles" => Some("Only the owner can change roles."),
        _ => None,
    }
}

/// Node `roleColor(value)`: a hex colour lowercased, or the soft grey.
pub(crate) fn role_color(value: Option<&Value>) -> String {
    let text = js_string_value(value);
    if text.len() == 7
        && text.starts_with('#')
        && text.as_bytes()[1..]
            .iter()
            .all(|byte| byte.is_ascii_hexdigit())
    {
        text.to_ascii_lowercase()
    } else {
        "#9aa4b2".to_string()
    }
}

/// Node `parsePermissions(value)`: the bad part on failure, for the route
/// message `A made role cannot have {bad}.`
pub(crate) fn parse_permissions(value: Option<&Value>) -> Result<Vec<String>, String> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    if value.is_null() {
        return Ok(Vec::new());
    }
    let Some(items) = value.as_array() else {
        return Err("that value".to_string());
    };
    let mut seen = HashSet::new();
    let mut names = Vec::new();
    for item in items {
        let name = js_string_exact(item);
        if seen.insert(name.clone()) {
            names.push(name);
        }
    }
    for name in &names {
        if !CUSTOM_PERMISSIONS.contains(&name.as_str()) {
            return Err(format!("“{name}”"));
        }
    }
    Ok(names)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn base_bits_and_names_match_node() {
        assert_eq!(base_bits("owner"), 8191);
        assert_eq!(base_bits("admin"), 8191);
        assert_eq!(base_bits("member"), 1159);
        assert_eq!(base_bits("other"), 1159);
        assert_eq!(
            names_from_bits(1159),
            vec![
                "sendMessages",
                "addReactions",
                "createInvites",
                "viewChannel",
                "createPolls"
            ]
        );
        assert_eq!(names_from_bits(8191).len(), 13);
        assert_eq!(bits_from_names(&["viewChannel".to_string()]), 128);
        assert_eq!(bits_from_names(&["unknown".to_string()]), 0);
    }

    #[test]
    fn role_colors_and_permissions_follow_node() {
        assert_eq!(role_color(Some(&json!("#AABBCC"))), "#aabbcc");
        assert_eq!(role_color(Some(&json!("#abc"))), "#9aa4b2");
        assert_eq!(role_color(None), "#9aa4b2");
        assert_eq!(
            parse_permissions(Some(&json!(["sendMessages", "sendMessages"]))).unwrap(),
            vec!["sendMessages".to_string()]
        );
        assert_eq!(
            parse_permissions(Some(&json!(["sendMessages", "viewChannel"]))).unwrap_err(),
            "“viewChannel”"
        );
        assert_eq!(
            parse_permissions(Some(&json!("sendMessages"))).unwrap_err(),
            "that value"
        );
        assert_eq!(
            parse_permissions(Some(&json!(["manageGuild"]))).unwrap_err(),
            "“manageGuild”"
        );
        assert_eq!(parse_permissions(None).unwrap(), Vec::<String>::new());
        assert_eq!(
            parse_permissions(Some(&json!(null))).unwrap(),
            Vec::<String>::new()
        );
        assert_eq!(
            parse_permissions(Some(&json!([null]))).unwrap_err(),
            "“null”"
        );
        assert_eq!(
            parse_permissions(Some(&json!(["sendMessages", null, 5, true]))).unwrap_err(),
            "“null”"
        );
    }

    #[test]
    fn denied_and_role_permissions_match_node() {
        assert_eq!(
            denied("manageChannels"),
            Some("Only admins can change channels.")
        );
        assert_eq!(
            denied("manageRoles"),
            Some("Only the owner can change roles.")
        );
        assert_eq!(denied("createInvite"), denied("createInvites"));
        assert_eq!(denied("other"), None);
        assert!(role_has_permission("owner", "manageRoles"));
        assert!(!role_has_permission("admin", "manageRoles"));
        assert!(role_has_permission("admin", "kickMembers"));
        assert!(!role_has_permission("member", "kickMembers"));
        assert!(role_has_permission("member", "sendMessages"));
        assert_eq!(permission_bit("createInvite"), Some(4));
        assert_eq!(permission_bit("manageRoles"), None);
    }
}
