//! Small JavaScript-compatible helpers shared by the auth routes.

use axum::http::{header::CONTENT_TYPE, HeaderMap, StatusCode};
use axum::response::Response;
use serde_json::{Map, Value};
use uuid::Uuid;

pub(crate) fn js_len(value: &str) -> usize {
    value.encode_utf16().count()
}

/// True for the characters JavaScript treats as whitespace (`\s` and `trim`).
/// U+0085 is not one of them, even though Unicode marks it as whitespace.
pub(crate) fn js_whitespace(ch: char) -> bool {
    matches!(
        ch,
        '\u{0009}'..='\u{000D}'
            | ' '
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    )
}

pub(crate) fn js_trim(value: &str) -> &str {
    value.trim_matches(js_whitespace)
}

/// JavaScript `String(number)` for finite numbers.
pub(crate) fn js_number_to_string(number: f64) -> String {
    if number.is_nan() {
        return "NaN".to_string();
    }
    if number == 0.0 {
        return "0".to_string();
    }
    if number.is_infinite() {
        return if number.is_sign_negative() {
            "-Infinity"
        } else {
            "Infinity"
        }
        .to_string();
    }
    let negative = number.is_sign_negative();
    let scientific = format!("{:e}", number.abs());
    let (mantissa, exponent_text) = scientific.split_once('e').unwrap_or((&scientific, "0"));
    let exponent = exponent_text.parse::<i32>().unwrap_or(0);
    let mut digits = mantissa.replace('.', "");
    while digits.len() > 1 && digits.ends_with('0') {
        digits.pop();
    }
    let body = if (-6..=20).contains(&exponent) {
        let decimal_at = exponent + 1;
        if decimal_at <= 0 {
            format!("0.{}{}", "0".repeat((-decimal_at) as usize), digits)
        } else if decimal_at as usize >= digits.len() {
            format!(
                "{}{}",
                digits,
                "0".repeat(decimal_at as usize - digits.len())
            )
        } else {
            format!(
                "{}.{}",
                &digits[..decimal_at as usize],
                &digits[decimal_at as usize..]
            )
        }
    } else {
        let mut text = digits.chars().next().unwrap_or('0').to_string();
        if digits.len() > 1 {
            text.push('.');
            text.push_str(&digits[1..]);
        }
        text.push('e');
        if exponent >= 0 {
            text.push('+');
        }
        text.push_str(&exponent.to_string());
        text
    };
    if negative {
        format!("-{body}")
    } else {
        body
    }
}

/// JavaScript `String(value ?? '')` for a JSON value.
pub(crate) fn js_string_value(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Bool(flag)) => flag.to_string(),
        Some(Value::Number(number)) => number
            .as_f64()
            .map(js_number_to_string)
            .unwrap_or_else(|| number.to_string()),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| js_string_value(Some(item)))
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".to_string(),
    }
}

/// JavaScript `String(value)` for one JSON array entry (`null` becomes
/// `"null"`; `undefined` cannot occur in parsed JSON arrays).
pub(crate) fn js_string_exact(value: &Value) -> String {
    if value.is_null() {
        "null".to_string()
    } else {
        js_string_value(Some(value))
    }
}

/// Node `plain(value)`: remove control bytes, collapse whitespace and trim.
pub(crate) fn plain_text(value: &str) -> String {
    let mut out = String::new();
    let mut pending_space = false;
    for ch in value.chars() {
        let code = ch as u32;
        if matches!(code, 0..=8 | 0x0b | 0x0c | 0x0e..=0x1f | 0x7f) {
            continue;
        }
        if js_whitespace(ch) {
            if !out.is_empty() {
                pending_space = true;
            }
            continue;
        }
        if pending_space {
            out.push(' ');
            pending_space = false;
        }
        out.push(ch);
    }
    out
}

/// Node `clean(text, max)`: remove control bytes, collapse whitespace, trim,
/// then cap to the JavaScript UTF-16 length.
pub(crate) fn clean_text(value: &str, max: usize) -> String {
    crate::auth::truncate_utf16(&plain_text(value), max)
}

/// Node `cleanLine(value, max)`: control bytes become spaces, whitespace is
/// collapsed and trimmed, then the text is capped to the UTF-16 length.
pub(crate) fn clean_line(value: &str, max: usize) -> String {
    let spaced: String = value
        .chars()
        .map(|ch| {
            let code = ch as u32;
            if code <= 0x1f || code == 0x7f {
                ' '
            } else {
                ch
            }
        })
        .collect();
    crate::auth::truncate_utf16(&plain_text(&spaced), max)
}

/// JavaScript truthiness for a JSON value (`Boolean(value)`).
pub(crate) fn js_truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(flag)) => *flag,
        Some(Value::Number(number)) => number
            .as_f64()
            .is_some_and(|value| value != 0.0 && !value.is_nan()),
        Some(Value::String(text)) => !text.is_empty(),
        Some(Value::Array(_)) | Some(Value::Object(_)) => true,
    }
}

/// Node `messageText(value)`: `String(value ?? '')`, CRLF turned into LF,
/// control bytes removed and JavaScript trim. It does not slice; the route
/// checks the length after.
pub(crate) fn message_text(value: Option<&Value>) -> String {
    let raw = js_string_value(value).replace("\r\n", "\n");
    let mut out = String::new();
    for ch in raw.chars() {
        let code = ch as u32;
        if matches!(code, 0..=8 | 0x0b | 0x0c | 0x0e..=0x1f | 0x7f) {
            continue;
        }
        out.push(ch);
    }
    js_trim(&out).to_string()
}

/// Node `contactText(value)`: a message body with newlines kept, control bytes
/// gone, JavaScript trim and a 4000 UTF-16 unit cap.
pub(crate) fn contact_text(value: Option<&Value>) -> String {
    let Some(raw) = value.and_then(Value::as_str) else {
        return String::new();
    };
    let mut out = String::new();
    for ch in raw.chars() {
        let code = ch as u32;
        if matches!(code, 0..=8 | 0x0b | 0x0c | 0x0e..=0x1f | 0x7f) {
            continue;
        }
        out.push(ch);
    }
    let trimmed = js_trim(&out);
    crate::auth::truncate_utf16(trimmed, 4000)
}

/// Mimics the Express JSON middleware used by Node: parse only JSON content
/// types, cap the body at 96 KiB, and accept only objects or arrays. Other
/// content types leave an empty body object, as Express does.
pub(crate) fn json_body(headers: &HeaderMap, bytes: &[u8]) -> Result<Value, Response> {
    let is_json = headers
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| {
            let mime = value
                .split(';')
                .next()
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            mime == "application/json"
        });
    if !is_json {
        return Ok(Value::Object(Map::new()));
    }
    if bytes.len() > 96 * 1024 {
        return Err(crate::auth::error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "That request is too large.",
        ));
    }
    if bytes.is_empty() {
        return Ok(Value::Object(Map::new()));
    }
    let first = bytes
        .iter()
        .copied()
        .find(|byte| !byte.is_ascii_whitespace());
    if !matches!(first, Some(b'{') | Some(b'[')) {
        return Err(crate::auth::error(StatusCode::BAD_REQUEST, "Bad request."));
    }
    serde_json::from_slice::<Value>(bytes)
        .map_err(|_| crate::auth::error(StatusCode::BAD_REQUEST, "Bad request."))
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
    use serde_json::json;

    #[test]
    fn contact_text_matches_node_rules() {
        assert_eq!(contact_text(None), "");
        assert_eq!(contact_text(Some(&serde_json::json!(5))), "");
        assert_eq!(
            contact_text(Some(&serde_json::json!("  a\n\tb \u{0}c\u{7f}  "))),
            "a\n\tb c"
        );
        assert_eq!(
            contact_text(Some(&serde_json::json!("a\u{85}b"))),
            "a\u{85}b"
        );
        assert_eq!(contact_text(Some(&serde_json::json!("a😀b"))), "a😀b");
        let long = "😀".repeat(2500);
        assert_eq!(
            contact_text(Some(&serde_json::json!(long)))
                .encode_utf16()
                .count(),
            4000
        );
    }

    #[test]
    fn clean_text_matches_node_rules() {
        assert_eq!(clean_text("  a\n\t b \u{0}c  ", 40), "a b c");
        assert_eq!(clean_text("a\u{7f}b", 40), "ab");
        assert_eq!(clean_text(&"ab ".repeat(20), 5), "ab ab");
        assert_eq!(clean_text("a\u{85}b", 40), "a\u{85}b");
        assert_eq!(clean_text("a\u{1c}b", 40), "ab");
        assert_eq!(clean_text(" a\u{a0}\u{2028}b ", 40), "a b");
        assert_eq!(clean_text("a😀b", 2), "a\u{fffd}");
    }

    #[test]
    fn clean_line_matches_node_rules() {
        assert_eq!(clean_line("  Bad\t\nWord  ", 80), "Bad Word");
        assert_eq!(clean_line("a\u{0}b", 80), "a b");
        assert_eq!(clean_line(&"ab ".repeat(30), 5), "ab ab");
        assert_eq!(clean_line("  ", 10), "");
    }

    #[test]
    fn helpers_match_javascript_shapes() {
        assert_eq!(js_len("a😀"), 3);
        assert_eq!(js_trim("\u{feff}  hi \t"), "hi");
        assert_eq!(js_trim("\u{85}hi\u{85}"), "\u{85}hi\u{85}");
        assert!(!js_whitespace('\u{85}'));
        assert!(js_whitespace('\u{a0}'));
        assert_eq!(clean_verification_code(" 12\u{feff}34\t56 "), "123456");
        assert!(valid_six_digit_code("012345"));
        assert!(!valid_six_digit_code("12345"));
        assert!(!valid_six_digit_code("12a456"));
        let code = random_six_digit_code();
        assert!(valid_six_digit_code(&code));
    }

    #[test]
    fn string_coercion_matches_javascript_numbers_and_values() {
        assert_eq!(js_string_value(Some(&json!(1.0))), "1");
        assert_eq!(js_string_value(Some(&json!(-0.0))), "0");
        assert_eq!(js_string_value(Some(&json!(100.0))), "100");
        assert_eq!(js_string_value(Some(&json!(0.000001))), "0.000001");
        assert_eq!(js_string_value(Some(&json!(0.0000001))), "1e-7");
        assert_eq!(js_string_value(Some(&json!(1e21))), "1e+21");
        assert_eq!(
            js_string_value(Some(&json!(12345678901234567890u64))),
            "12345678901234567000"
        );
        assert_eq!(js_string_value(Some(&json!([1.0, null, "x"]))), "1,,x");
        assert_eq!(js_string_value(Some(&json!({"a": 1}))), "[object Object]");
        assert_eq!(js_string_value(Some(&json!(true))), "true");
        assert_eq!(js_string_value(None), "");
        assert_eq!(js_string_exact(&json!(null)), "null");
        assert_eq!(js_string_exact(&json!(true)), "true");
        assert_eq!(js_string_exact(&json!(5)), "5");
    }
}
