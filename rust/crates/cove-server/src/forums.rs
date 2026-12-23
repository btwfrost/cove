//! Forum tag helpers, ported from Node `forums.mjs`.

use crate::util::{js_len, js_string_value, js_whitespace};
use serde_json::Value;
use std::collections::HashSet;

pub(crate) const FORUM_CHANNEL_TAGS_MAX: usize = 10;
const FORUM_TAG_MAX: usize = 24;

/// Node `cleanForumTag`: one plain label with no markup characters.
pub(crate) fn clean_forum_tag(value: Option<&Value>) -> Result<String, String> {
    let raw = js_string_value(value);
    let mut spaced = String::new();
    for ch in raw.chars() {
        let code = ch as u32;
        if code <= 0x1f || code == 0x7f {
            spaced.push(' ');
        } else {
            spaced.push(ch);
        }
    }
    let mut text = String::new();
    let mut pending_space = false;
    for ch in spaced.chars() {
        if js_whitespace(ch) {
            if !text.is_empty() {
                pending_space = true;
            }
        } else {
            if pending_space {
                text.push(' ');
                pending_space = false;
            }
            text.push(ch);
        }
    }
    if text.is_empty() {
        return Err("A tag needs a name.".to_string());
    }
    if js_len(&text) > FORUM_TAG_MAX {
        return Err(format!("Tags must be {FORUM_TAG_MAX} characters or fewer."));
    }
    if text.contains(['<', '>', '`']) {
        return Err("Tags cannot use <, > or backticks.".to_string());
    }
    Ok(text)
}

/// Node `cleanChannelTags`: de-duplicated by lower case, at most ten.
pub(crate) fn clean_channel_tags(value: Option<&Value>) -> Result<Vec<String>, String> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    if value.is_null() {
        return Ok(Vec::new());
    }
    let Some(items) = value.as_array() else {
        return Err("Send a list of tags.".to_string());
    };
    if items.len() > FORUM_CHANNEL_TAGS_MAX {
        return Err(format!("A forum can hold {FORUM_CHANNEL_TAGS_MAX} tags."));
    }
    let mut seen = HashSet::new();
    let mut tags = Vec::new();
    for item in items {
        let tag = clean_forum_tag(Some(item))?;
        let key = tag.to_lowercase();
        if seen.insert(key) {
            tags.push(tag);
        }
    }
    Ok(tags)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn forum_tags_follow_node_rules() {
        assert_eq!(
            clean_forum_tag(Some(&json!("  Bug\tfix "))).unwrap(),
            "Bug fix"
        );
        assert_eq!(
            clean_forum_tag(Some(&json!("   "))).unwrap_err(),
            "A tag needs a name."
        );
        assert_eq!(
            clean_forum_tag(Some(&json!("a".repeat(25)))).unwrap_err(),
            "Tags must be 24 characters or fewer."
        );
        assert_eq!(
            clean_forum_tag(Some(&json!("bad<tag"))).unwrap_err(),
            "Tags cannot use <, > or backticks."
        );
        assert_eq!(clean_forum_tag(Some(&json!(5))).unwrap(), "5");
        assert_eq!(clean_channel_tags(None).unwrap(), Vec::<String>::new());
        assert_eq!(
            clean_channel_tags(Some(&json!(null))).unwrap(),
            Vec::<String>::new()
        );
        assert_eq!(
            clean_channel_tags(Some(&json!("tags"))).unwrap_err(),
            "Send a list of tags."
        );
        assert_eq!(
            clean_channel_tags(Some(&json!(["Help", "help", " News "]))).unwrap(),
            vec!["Help".to_string(), "News".to_string()]
        );
        let many: Vec<i32> = (0..11).collect();
        assert_eq!(
            clean_channel_tags(Some(&json!(many))).unwrap_err(),
            "A forum can hold 10 tags."
        );
    }
}
