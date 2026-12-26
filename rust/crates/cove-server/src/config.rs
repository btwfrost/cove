//! Public config route, ported from the live Node API.

use axum::http::{header, HeaderMap};
use axum::Json;
use cove_protocol::ConfigResponse;
use std::cmp::Ordering;
use std::path::Path;
use url::Url;

pub(crate) const DESKTOP_MINIMUM: &str = "1.0.11";
// build.rs reads root version.json, so the Rust server uses the same releases.
pub(crate) const DESKTOP_FALLBACK_VERSION: &str = env!("COVE_DESKTOP_VERSION");
pub(crate) const RUST_PREVIEW_VERSION: &str = env!("COVE_RUST_DESKTOP_VERSION");

/// Node `turnstileEnabled() ? turnstileSiteKey() : ''`, validated to the same
/// safe characters for the embed page's `data-sitekey`.
pub(crate) fn turnstile_embed_site_key() -> String {
    let secret = std::env::var("TURNSTILE_SECRET_KEY")
        .unwrap_or_default()
        .trim()
        .to_string();
    if secret.is_empty() {
        return String::new();
    }
    let raw = std::env::var("TURNSTILE_SITE_KEY")
        .unwrap_or_default()
        .trim()
        .to_string();
    let valid = !raw.is_empty()
        && raw.len() <= 200
        && raw
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-');
    if valid {
        raw
    } else {
        String::new()
    }
}

pub(crate) async fn config(headers: HeaderMap) -> Json<ConfigResponse> {
    let user_agent = headers
        .get(header::USER_AGENT)
        .and_then(|value| value.to_str().ok());
    let env = |name: &str| std::env::var(name).ok();
    Json(config_from(&env, desktop_version(), user_agent))
}

fn desktop_version() -> String {
    let dir = Path::new("desktop/builds");
    let manifest = std::fs::read_to_string(dir.join("latest.yml")).ok();
    let names: Vec<String> = std::fs::read_dir(dir)
        .ok()
        .into_iter()
        .flatten()
        .filter_map(|entry| entry.ok())
        .filter_map(|entry| entry.file_name().into_string().ok())
        .collect();
    desktop_version_from_parts(manifest.as_deref(), &names)
}

fn desktop_version_from_parts(manifest: Option<&str>, file_names: &[String]) -> String {
    if let Some(version) = manifest.and_then(manifest_version) {
        return version;
    }
    file_names
        .iter()
        .filter_map(|name| parse_setup_version(name))
        .max_by(|left, right| compare_versions(left, right))
        .unwrap_or_else(|| DESKTOP_FALLBACK_VERSION.to_string())
}

fn parse_setup_version(name: &str) -> Option<String> {
    let version = name.strip_prefix("Cove-")?.strip_suffix("-setup.exe")?;
    let valid = !version.is_empty()
        && version
            .split('.')
            .all(|part| !part.is_empty() && part.chars().all(|ch| ch.is_ascii_digit()));
    valid.then(|| version.to_string())
}

fn manifest_version(manifest: &str) -> Option<String> {
    for line in manifest.lines() {
        let Some(rest) = line.strip_prefix("version:") else {
            continue;
        };
        let value = rest
            .trim()
            .trim_matches(|ch| ch == '"' || ch == '\'')
            .split_whitespace()
            .next()?;
        if !value.is_empty() {
            return Some(value.to_string());
        }
    }
    None
}

fn config_from(
    env: &dyn Fn(&str) -> Option<String>,
    desktop_version: String,
    user_agent: Option<&str>,
) -> ConfigResponse {
    let site_origin = env("SITE_ORIGIN").filter(|value| !value.is_empty());
    let normalized_site = site_origin
        .as_deref()
        .unwrap_or_default()
        .trim()
        .trim_end_matches('/')
        .to_string();
    let public_origin = if normalized_site.is_empty() {
        "https://covevoice.com".to_string()
    } else {
        normalized_site
    };
    let default_support = Url::parse(&public_origin)
        .ok()
        .and_then(|url| url.host_str().map(|host| format!("support@{host}")))
        .unwrap_or_else(|| "support@covevoice.com".to_string());
    let support_email = env("SUPPORT_EMAIL")
        .filter(|value| !value.is_empty())
        .unwrap_or(default_support)
        .trim()
        .to_string();
    let operator_name = env("OPERATOR_NAME")
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "the operator".to_string())
        .trim()
        .to_string();
    let turnstile_secret = env("TURNSTILE_SECRET_KEY")
        .unwrap_or_default()
        .trim()
        .to_string();
    let turnstile_site_key = if turnstile_secret.is_empty() {
        String::new()
    } else {
        env("TURNSTILE_SITE_KEY")
            .unwrap_or_default()
            .trim()
            .to_string()
    };
    let brevo_key = env("BREVO_API_KEY").unwrap_or_default().trim().to_string();
    let mail_from = match env("MAIL_FROM") {
        Some(value) => value.trim().to_string(),
        None => "no-reply@covevoice.com".to_string(),
    };
    let debug_email = env("COVE_EMAIL_DEBUG").as_deref() == Some("1")
        && env("NODE_ENV").as_deref() != Some("production");
    let email_signup = (!brevo_key.is_empty() && !mail_from.is_empty()) || debug_email;
    let desktop_outdated = user_agent
        .and_then(desktop_version_of)
        .is_some_and(|given| version_older(&given, DESKTOP_MINIMUM));

    ConfigResponse {
        turnstile_site_key,
        site_origin,
        support_email,
        operator_name,
        email_signup,
        desktop_version,
        desktop_minimum: DESKTOP_MINIMUM.to_string(),
        download_url: "/download/windows".to_string(),
        rust_desktop_version: RUST_PREVIEW_VERSION.to_string(),
        rust_download_url: "/download/rust".to_string(),
        desktop_outdated,
    }
}

pub(crate) fn desktop_version_of(user_agent: &str) -> Option<String> {
    let marker = "CoveDesktop/";
    let start = user_agent.find(marker)? + marker.len();
    let bytes = user_agent.as_bytes();
    let mut index = start;
    let mut parts = Vec::new();
    loop {
        let number_start = index;
        while index < bytes.len() && bytes[index].is_ascii_digit() {
            index += 1;
        }
        if index == number_start {
            break;
        }
        parts.push(&user_agent[number_start..index]);
        if parts.len() == 4 {
            break;
        }
        if index + 1 < bytes.len() && bytes[index] == b'.' && bytes[index + 1].is_ascii_digit() {
            index += 1;
        } else {
            break;
        }
    }
    (parts.len() >= 2).then(|| parts.join("."))
}

fn compare_versions(left: &str, right: &str) -> Ordering {
    let left: Vec<u64> = left
        .split('.')
        .map(|part| part.parse().unwrap_or(0))
        .collect();
    let right: Vec<u64> = right
        .split('.')
        .map(|part| part.parse().unwrap_or(0))
        .collect();
    for index in 0..left.len().max(right.len()) {
        let a = left.get(index).copied().unwrap_or(0);
        let b = right.get(index).copied().unwrap_or(0);
        if a != b {
            return a.cmp(&b);
        }
    }
    Ordering::Equal
}

pub(crate) fn version_older(given: &str, minimum: &str) -> bool {
    compare_versions(given, minimum) == Ordering::Less
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn env_from(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let map: HashMap<String, String> = pairs
            .iter()
            .map(|(key, value)| (key.to_string(), value.to_string()))
            .collect();
        move |name| map.get(name).cloned()
    }

    #[test]
    fn config_matches_node_defaults() {
        let env = env_from(&[]);
        let config = config_from(&env, "1.0.20".to_string(), None);
        assert_eq!(
            config,
            ConfigResponse {
                turnstile_site_key: String::new(),
                site_origin: None,
                support_email: "support@covevoice.com".to_string(),
                operator_name: "the operator".to_string(),
                email_signup: false,
                desktop_version: "1.0.20".to_string(),
                desktop_minimum: "1.0.11".to_string(),
                download_url: "/download/windows".to_string(),
                rust_desktop_version: RUST_PREVIEW_VERSION.to_string(),
                rust_download_url: "/download/rust".to_string(),
                desktop_outdated: false,
            }
        );
    }

    #[test]
    fn config_uses_instance_identity_and_flags() {
        let env = env_from(&[
            ("SITE_ORIGIN", "https://Chat.Example:8443/"),
            ("OPERATOR_NAME", "  Example Team  "),
            ("TURNSTILE_SECRET_KEY", "secret"),
            ("TURNSTILE_SITE_KEY", " site-key "),
            ("BREVO_API_KEY", "brevo-key"),
        ]);
        let config = config_from(&env, "1.0.20".to_string(), Some("CoveDesktop/1.0.10"));
        assert_eq!(
            config.site_origin.as_deref(),
            Some("https://Chat.Example:8443/")
        );
        assert_eq!(config.support_email, "support@chat.example");
        assert_eq!(config.operator_name, "Example Team");
        assert_eq!(config.turnstile_site_key, "site-key");
        assert!(config.email_signup);
        assert!(config.desktop_outdated);
    }

    #[test]
    fn config_matches_node_for_scheme_less_and_ipv6_origins() {
        let scheme_less = env_from(&[("SITE_ORIGIN", "chat.example.test")]);
        let config = config_from(&scheme_less, "1.0.20".to_string(), None);
        assert_eq!(config.site_origin.as_deref(), Some("chat.example.test"));
        assert_eq!(config.support_email, "support@covevoice.com");

        let ipv6 = env_from(&[("SITE_ORIGIN", "http://[::1]:8443/")]);
        let config = config_from(&ipv6, "1.0.20".to_string(), None);
        assert_eq!(config.support_email, "support@[::1]");
    }

    #[test]
    fn embed_site_key_is_validated_and_needs_secret() {
        let checked = |secret: &str, key: &str| {
            let secret = secret.trim().is_empty();
            let raw = key.trim();
            if secret {
                String::new()
            } else if !raw.is_empty()
                && raw.len() <= 200
                && raw
                    .chars()
                    .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
            {
                raw.to_string()
            } else {
                String::new()
            }
        };
        assert_eq!(checked("", "site-key"), "");
        assert_eq!(checked("secret", "site-key_1"), "site-key_1");
        assert_eq!(checked("secret", "bad key<script>"), "");
    }

    #[test]
    fn config_keeps_disabled_turnstile_key_empty_and_reads_debug_email() {
        let env = env_from(&[
            ("TURNSTILE_SITE_KEY", "site-key"),
            ("MAIL_FROM", "  "),
            ("BREVO_API_KEY", "brevo-key"),
        ]);
        let config = config_from(&env, "1.0.20".to_string(), Some("CoveDesktop/1.2.0"));
        assert_eq!(config.turnstile_site_key, "");
        assert!(!config.email_signup);
        assert!(!config.desktop_outdated);

        let debug = env_from(&[("COVE_EMAIL_DEBUG", "1")]);
        let config = config_from(&debug, "1.0.20".to_string(), None);
        assert!(config.email_signup);
        assert_eq!(config.support_email, "support@covevoice.com");
    }

    #[test]
    fn desktop_versions_match_the_node_parser() {
        assert_eq!(
            desktop_version_of("Mozilla/5.0 CoveDesktop/1.0.10 Windows").as_deref(),
            Some("1.0.10")
        );
        assert_eq!(desktop_version_of("CoveDesktop/2"), None);
        assert_eq!(
            desktop_version_of("CoveDesktop/1.2.3.4.5").as_deref(),
            Some("1.2.3.4")
        );
        assert_eq!(desktop_version_of("CoveDesktop/1.2x"), Some("1.2".into()));
        assert!(version_older("1.0.10", DESKTOP_MINIMUM));
        assert!(!version_older("1.0.11", DESKTOP_MINIMUM));
        assert!(!version_older("1.1", DESKTOP_MINIMUM));
        assert!(version_older("1.0", DESKTOP_MINIMUM));
    }

    #[test]
    fn manifest_and_setup_files_match_the_node_installer() {
        assert_eq!(
            manifest_version("version: 1.2.3\nfiles:\n  - url: Cove-1.2.3-setup.exe\n"),
            Some("1.2.3".to_string())
        );
        assert_eq!(
            manifest_version("version: '1.4.0'\n"),
            Some("1.4.0".to_string())
        );
        assert_eq!(
            desktop_version_from_parts(None, &[]),
            DESKTOP_FALLBACK_VERSION
        );
        let names: Vec<String> = [
            "Cove-1.0.9-setup.exe",
            "Cove-1.0.10-setup.exe",
            "Cove-1.0.10-setup.exe.blockmap",
            "latest.yml",
        ]
        .iter()
        .map(|name| name.to_string())
        .collect();
        assert_eq!(desktop_version_from_parts(None, &names), "1.0.10");
        assert_eq!(
            desktop_version_from_parts(Some("version: 2.0.0\n"), &names),
            "2.0.0"
        );
    }
}
