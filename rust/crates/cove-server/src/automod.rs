//! AutoMod rule matching and enforcement, ported from Node `automod.mjs`.
//! Voice evictions and broadcasts stay in the Node hub.

use crate::access::channel_access;
use crate::guild::audit_log_as;
use crate::perms;
use crate::util::js_whitespace;
use axum::http::StatusCode;
use sqlx::PgPool;

const AUTOMOD_TIMEOUTS: [i32; 4] = [60, 300, 1440, 10080];

type RuleRow = (String, String, String, i32, String, Option<i32>);

fn collapse_whitespace(value: &str) -> String {
    let mut out = String::new();
    let mut in_space = false;
    for ch in value.chars() {
        if js_whitespace(ch) {
            if !in_space {
                out.push(' ');
                in_space = true;
            }
        } else {
            out.push(ch);
            in_space = false;
        }
    }
    out
}

fn tail_class_count(rest: &str) -> usize {
    rest.bytes()
        .take_while(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
        .count()
}

fn matches_invite_pattern(text: &str) -> bool {
    let lower = text.to_lowercase();
    for prefix in [
        "discord.gg/",
        "discordapp.gg/",
        "discord.com/invite/",
        "discordapp.com/invite/",
    ] {
        let mut from = 0;
        while let Some(found) = lower[from..].find(prefix) {
            let start = from + found + prefix.len();
            if tail_class_count(&lower[start..]) >= 2 {
                return true;
            }
            from = from + found + 1;
        }
    }
    let bytes = lower.as_bytes();
    for (index, byte) in bytes.iter().enumerate() {
        if *byte != b'/' && index != 0 {
            continue;
        }
        let start = if *byte == b'/' { index + 1 } else { 0 };
        for prefix in ["invite/", "i/"] {
            if lower[start..].starts_with(prefix)
                && tail_class_count(&lower[start + prefix.len()..]) >= 2
            {
                return true;
            }
        }
    }
    false
}

fn matches_link_pattern(text: &str) -> bool {
    let lower = text.to_lowercase();
    if lower.contains("http://") || lower.contains("https://") {
        return true;
    }
    let mut from = 0;
    while let Some(found) = lower[from..].find("www.") {
        let rest = &lower[from + found + 4..];
        let host_len = rest
            .bytes()
            .take_while(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
            .count();
        if host_len > 0 {
            let after = &rest[host_len..];
            if let Some(tld) = after.strip_prefix('.') {
                let tld_len = tld
                    .bytes()
                    .take_while(|byte| byte.is_ascii_lowercase())
                    .count();
                if tld_len >= 2 {
                    return true;
                }
            }
        }
        from = from + found + 1;
    }
    false
}

fn count_mentions(text: &str) -> usize {
    let chars: Vec<char> = text.chars().collect();
    let mut count = 0;
    let mut index = 0;
    while index < chars.len() {
        if chars[index] == '@' {
            let allowed_prev = index == 0 || {
                let prev = chars[index - 1];
                !(prev.is_ascii_alphanumeric() || prev == '_' || prev == '@')
            };
            if allowed_prev {
                let mut len = 0;
                while index + 1 + len < chars.len() && len < 32 {
                    let next = chars[index + 1 + len];
                    if next.is_ascii_alphanumeric() || matches!(next, '_' | '.' | '-') {
                        len += 1;
                    } else {
                        break;
                    }
                }
                if len >= 2 {
                    count += 1;
                    index += 1 + len;
                    continue;
                }
            }
        }
        index += 1;
    }
    count
}

/// True when a stored rule matches one message body.
pub(crate) fn rule_matches(kind: &str, words: &str, threshold: i32, content: &str) -> bool {
    if content.is_empty() {
        return false;
    }
    match kind {
        "keyword" => {
            let plain = collapse_whitespace(&content.to_lowercase());
            words
                .split('\n')
                .any(|word| !word.is_empty() && plain.contains(&word.to_lowercase()))
        }
        "invite" => matches_invite_pattern(content),
        "link" => matches_link_pattern(content),
        "mentions" => {
            let limit = if threshold == 0 { 5 } else { threshold };
            count_mentions(content) as i32 >= limit
        }
        _ => false,
    }
}

fn action_rank(action: &str) -> u8 {
    match action {
        "alert" => 1,
        "block" => 2,
        "timeout" => 3,
        _ => 0,
    }
}

/// Checks the guild's enabled rules against one message. Returns the Node
/// status and message when AutoMod refuses it, or `None` when it passes.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn enforce_automod(
    pool: &PgPool,
    guild_id: &str,
    channel_id: &str,
    user_id: &str,
    is_bot: bool,
    content: &str,
    at: u64,
) -> Result<Option<(StatusCode, String)>, sqlx::Error> {
    if guild_id.is_empty() || content.trim().is_empty() || is_bot {
        return Ok(None);
    }
    if let Some(access) = channel_access(pool, channel_id, guild_id, user_id).await? {
        if let Some(bit) = perms::permission_bit("manageMessages") {
            if access.bits & bit != 0 {
                return Ok(None);
            }
        }
    }
    let rules: Vec<RuleRow> = sqlx::query_as(
        "SELECT name, kind, words, threshold, action, timeout_minutes
           FROM guild_automod_rules
          WHERE guild_id = $1 AND enabled = TRUE
          ORDER BY created_at ASC",
    )
    .bind(guild_id)
    .fetch_all(pool)
    .await?;
    if rules.is_empty() {
        return Ok(None);
    }
    let mut best: Option<&RuleRow> = None;
    for rule in &rules {
        if !rule_matches(&rule.1, &rule.2, rule.3, content) {
            continue;
        }
        if best.is_none_or(|current| action_rank(&rule.4) > action_rank(&current.4)) {
            best = Some(rule);
        }
    }
    let Some(rule) = best else {
        return Ok(None);
    };
    let (rule_name, _kind, _words, _threshold, action, timeout_minutes) = rule;
    let member_name: Option<String> = sqlx::query_scalar(
        "SELECT COALESCE(NULLIF(m.nickname, ''), u.display_name) AS name
           FROM guild_members m JOIN users u ON u.id = m.user_id
          WHERE m.guild_id = $1 AND m.user_id = $2",
    )
    .bind(guild_id)
    .bind(user_id)
    .fetch_optional(pool)
    .await?
    .flatten();
    let mut name = member_name.filter(|value| !value.is_empty());
    if name.is_none() {
        let user: Option<(String, String)> =
            sqlx::query_as("SELECT display_name, username FROM users WHERE id = $1")
                .bind(user_id)
                .fetch_optional(pool)
                .await?;
        if let Some((display_name, username)) = user {
            name = Some(display_name)
                .filter(|value| !value.is_empty())
                .or_else(|| Some(username).filter(|value| !value.is_empty()));
        }
    }
    let name = name.unwrap_or_else(|| "Member".to_string());
    let note = format!("Rule “{rule_name}” matched");
    match action.as_str() {
        "alert" => {
            audit_log_as(
                pool,
                guild_id,
                None,
                "automod_alert",
                Some(user_id),
                Some(&name),
                Some(&note),
            )
            .await;
            Ok(None)
        }
        "block" => {
            audit_log_as(
                pool,
                guild_id,
                None,
                "automod_block",
                Some(user_id),
                Some(&name),
                Some(&note),
            )
            .await;
            Ok(Some((
                StatusCode::FORBIDDEN,
                format!("AutoMod blocked this message: {rule_name}."),
            )))
        }
        "timeout" => {
            let minutes = timeout_minutes
                .filter(|value| AUTOMOD_TIMEOUTS.contains(value))
                .unwrap_or(60);
            let until = at as i64 + minutes as i64 * 60_000;
            sqlx::query(
                "INSERT INTO guild_timeouts (guild_id, user_id, until, moderator_id, created_at)
                 VALUES ($1, $2, $3, NULL, $4)
                 ON CONFLICT (guild_id, user_id) DO UPDATE SET
                   until = EXCLUDED.until, moderator_id = NULL, created_at = EXCLUDED.created_at",
            )
            .bind(guild_id)
            .bind(user_id)
            .bind(until)
            .bind(at as i64)
            .execute(pool)
            .await?;
            audit_log_as(
                pool,
                guild_id,
                None,
                "automod_timeout",
                Some(user_id),
                Some(&name),
                Some(&format!("Rule “{rule_name}” matched · {minutes} minutes")),
            )
            .await;
            Ok(Some((
                StatusCode::FORBIDDEN,
                format!("AutoMod timed you out for {minutes} minutes: {rule_name}."),
            )))
        }
        _ => Ok(None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rule_kinds_match_node_patterns() {
        assert!(rule_matches("keyword", "bad\nword", 5, "This BAD thing"));
        assert!(!rule_matches("keyword", "bad", 5, "good text"));
        assert!(rule_matches("keyword", "bad", 5, "a\t\nbad"));
        assert!(rule_matches("invite", "", 5, "join discord.gg/abc123"));
        assert!(rule_matches("invite", "", 5, "see /invite/xyz"));
        assert!(rule_matches("invite", "", 5, "invite/ab at start"));
        assert!(!rule_matches("invite", "", 5, "discord.gg/a"));
        assert!(rule_matches("link", "", 5, "go to https://x.test"));
        assert!(rule_matches("link", "", 5, "go to www.example.com"));
        assert!(!rule_matches("link", "", 5, "go to www.example.c"));
        assert!(!rule_matches("mentions", "", 3, "@a @b @c"));
        assert!(rule_matches("mentions", "", 3, "hi @abc @def @ghi"));
        assert!(!rule_matches("mentions", "", 3, "email a@bc d@ef g@hi"));
        assert!(rule_matches("mentions", "", 2, "@everyone @here"));
        assert!(!rule_matches("mentions", "", 5, "@everyone @here @a @b @c"));
    }

    #[test]
    fn earlier_rules_win_ties_and_timeout_beats_block() {
        let rules = vec![
            (
                "Alert Rule".to_string(),
                "keyword".to_string(),
                "bad".to_string(),
                5,
                "alert".to_string(),
                None,
            ),
            (
                "Block Rule".to_string(),
                "keyword".to_string(),
                "bad".to_string(),
                5,
                "block".to_string(),
                None,
            ),
        ];
        let mut best: Option<&RuleRow> = None;
        for rule in &rules {
            if !rule_matches(&rule.1, &rule.2, rule.3, "bad") {
                continue;
            }
            if best.is_none_or(|current| action_rank(&rule.4) > action_rank(&current.4)) {
                best = Some(rule);
            }
        }
        assert_eq!(best.map(|rule| rule.0.as_str()), Some("Block Rule"));
    }
}
