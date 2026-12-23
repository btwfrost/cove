//! Small JavaScript-compatible helpers shared by the auth routes.

use uuid::Uuid;

pub(crate) fn js_len(value: &str) -> usize {
    value.encode_utf16().count()
}

/// True for the characters JavaScript treats as whitespace, including BOM.
pub(crate) fn js_whitespace(ch: char) -> bool {
    ch.is_whitespace() || ch == '\u{feff}'
}

pub(crate) fn js_trim(value: &str) -> &str {
    value.trim_matches(js_whitespace)
}

pub(crate) fn clean_verification_code(value: &str) -> String {
    value.chars().filter(|ch| !js_whitespace(*ch)).collect()
}

pub(crate) fn valid_six_digit_code(code: &str) -> bool {
    code.len() == 6 && code.bytes().all(|byte| byte.is_ascii_digit())
}

pub(crate) fn random_six_digit_code() -> String {
    let bytes: [u8; 4] = Uuid::new_v4().as_bytes()[..4].try_into().unwrap_or([0; 4]);
    let value = u32::from_le_bytes(bytes) % 1_000_000;
    format!("{value:06}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn helpers_match_javascript_shapes() {
        assert_eq!(js_len("a😀"), 3);
        assert_eq!(js_trim("\u{feff}  hi \t"), "hi");
        assert_eq!(clean_verification_code(" 12\u{feff}34\t56 "), "123456");
        assert!(valid_six_digit_code("012345"));
        assert!(!valid_six_digit_code("12345"));
        assert!(!valid_six_digit_code("12a456"));
        let code = random_six_digit_code();
        assert!(valid_six_digit_code(&code));
    }
}
