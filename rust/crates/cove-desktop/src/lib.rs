//! Rust port of the Cove Windows desktop shell.
//!
//! The Electron app in `desktop/` is still the production desktop client. This
//! crate ports the main-process behavior to Rust: server URL and Origin rules,
//! launch flags, external-link handling, desktop preferences, the sign-in
//! request checks, session-cookie handling, update-feed checks and startup
//! settings. On Windows, `--features gui` builds the Tauri window, tray, menu,
//! single-instance lock and navigation guard. The authentication pages, call
//! popup and notification bridge are not fully ported yet; see `app.rs`.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use url::Url;

pub const DEFAULT_SITE: &str = "https://covevoice.com";
pub const CANONICAL_ORIGIN: &str = "https://www.covevoice.com";
pub const UPDATE_FEED: &str = "https://github.com/btwfrost/cove/releases/latest/download/";
pub const UPDATE_CHECK_MS: u64 = 60 * 60 * 1000;
pub const COOKIE_NAME: &str = "cove_session";
pub const APP_USER_MODEL_ID: &str = "com.cove.desktop";
pub const STARTUP_NAME: &str = "Cove";
pub const STARTUP_ARG: &str = "--hidden";
pub const SPLASH_MIN_MS: u64 = 600;

pub const MAIN_WIDTH: f64 = 1280.0;
pub const MAIN_HEIGHT: f64 = 832.0;
pub const MAIN_MIN_WIDTH: f64 = 980.0;
pub const MAIN_MIN_HEIGHT: f64 = 640.0;
pub const LOGIN_WIDTH: f64 = 980.0;
pub const LOGIN_HEIGHT: f64 = 740.0;
pub const LOGIN_MIN_WIDTH: f64 = 420.0;
pub const LOGIN_MIN_HEIGHT: f64 = 560.0;
pub const WINDOW_BACKGROUND: (u8, u8, u8, u8) = (0x1e, 0x1f, 0x22, 0xff);

#[cfg(all(windows, feature = "gui"))]
pub mod app;

/// Command-line switches shared with `desktop/main.js`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LaunchOptions {
    pub hidden: bool,
    pub smoke: bool,
    pub smoke_call: bool,
    pub smoke_tray: bool,
}

impl LaunchOptions {
    pub fn from_args<I, S>(args: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let mut options = Self::default();
        for arg in args {
            match arg.as_ref() {
                "--hidden" => options.hidden = true,
                "--smoke" => options.smoke = true,
                "--smoke-call" => options.smoke_call = true,
                "--smoke-tray" => options.smoke_tray = true,
                _ => {}
            }
        }
        options
    }

    /// Node `SMOKE_ALERT`.
    pub fn smoke_alert(&self) -> bool {
        self.smoke_call || self.smoke_tray
    }
}

/// Server URL, its browser Origin and the launch switches.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopConfig {
    pub site: String,
    pub origin: String,
    pub options: LaunchOptions,
}

impl DesktopConfig {
    pub fn from_env() -> Self {
        let site = std::env::var("COVE_URL").ok();
        Self::from_parts(site.as_deref(), std::env::args().skip(1))
    }

    /// Builds the config from the `COVE_URL` value and arguments after the
    /// executable name, matching Node `SITE`, `SITE_ORIGIN` and the flags.
    pub fn from_parts<I, S>(site: Option<&str>, args: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let raw = site
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or(DEFAULT_SITE);
        let site = raw.trim_end_matches('/').to_string();
        let origin = Url::parse(&site)
            .map(|url| url.origin().ascii_serialization())
            .unwrap_or_else(|_| site.clone());
        Self {
            site,
            origin,
            options: LaunchOptions::from_args(args),
        }
    }

    /// Node `isCoveUrl`: the configured Origin, plus the canonical public site.
    pub fn is_cove_url(&self, target: &str) -> bool {
        let Ok(url) = Url::parse(target) else {
            return false;
        };
        let origin = url.origin().ascii_serialization();
        origin == self.origin || origin == CANONICAL_ORIGIN
    }

    pub fn app_url(&self) -> String {
        format!("{}/app", self.site)
    }

    pub fn login_url(&self) -> String {
        format!("{}/login", self.site)
    }

    pub fn version(&self) -> &'static str {
        env!("CARGO_PKG_VERSION")
    }

    pub fn user_agent(&self) -> String {
        format!("CoveDesktop/{}", self.version())
    }
}

/// Node `openExternal` guard: only http(s) links leave the app.
pub fn is_http_url(target: &str) -> bool {
    let lower = target.trim().to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://")
}

/// The process and arguments that hand an http(s) link to the system browser.
pub fn external_open_command(target: &str) -> Option<(String, Vec<String>)> {
    if !is_http_url(target) {
        return None;
    }
    let target = target.trim().to_string();
    if cfg!(target_os = "windows") {
        Some((
            "cmd".to_string(),
            vec!["/C".to_string(), "start".to_string(), String::new(), target],
        ))
    } else if cfg!(target_os = "macos") {
        Some(("open".to_string(), vec![target]))
    } else {
        Some(("xdg-open".to_string(), vec![target]))
    }
}

/// Opens an http(s) target in the system browser. Non-http links are ignored.
pub fn open_external(target: &str) -> bool {
    let Some((program, args)) = external_open_command(target) else {
        return false;
    };
    std::process::Command::new(program)
        .args(args)
        .spawn()
        .is_ok()
}

/// Writes the same small `updater.log` the Electron shell keeps next to its
/// own data. A read-only profile is ignored.
pub fn log_update(user_data: &Path, message: &str) {
    let line = format!("{} {}\n", unix_ms(), message);
    if std::fs::create_dir_all(user_data).is_err() {
        return;
    }
    let path = user_data.join("updater.log");
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
    {
        use std::io::Write;
        let _ = file.write_all(line.as_bytes());
    }
}

pub fn unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

/// `desktop-prefs.json` shape used for the startup choice.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DesktopPrefs {
    #[serde(default, rename = "startupChosen")]
    pub startup_chosen: bool,
}

pub fn prefs_path(user_data: &Path) -> PathBuf {
    user_data.join("desktop-prefs.json")
}

/// Reads the prefs file. A missing or broken file is an empty object, like Node.
pub fn read_prefs(user_data: &Path) -> DesktopPrefs {
    let Ok(raw) = std::fs::read_to_string(prefs_path(user_data)) else {
        return DesktopPrefs::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

pub fn write_prefs(user_data: &Path, prefs: &DesktopPrefs) -> bool {
    if std::fs::create_dir_all(user_data).is_err() {
        return false;
    }
    let Ok(raw) = serde_json::to_string(prefs) else {
        return false;
    };
    std::fs::write(prefs_path(user_data), raw).is_ok()
}

/// Registry arguments for the per-user Windows `Run` entry. The Electron shell
/// stores the same `"Cove"` value with `--hidden` so startup stays in the tray.
pub fn windows_run_args(exe: &Path, enabled: bool) -> Vec<String> {
    let key = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
    if enabled {
        vec![
            "add".to_string(),
            key.to_string(),
            "/v".to_string(),
            STARTUP_NAME.to_string(),
            "/d".to_string(),
            format!("\"{}\" {}", exe.display(), STARTUP_ARG),
            "/f".to_string(),
        ]
    } else {
        vec![
            "delete".to_string(),
            key.to_string(),
            "/v".to_string(),
            STARTUP_NAME.to_string(),
            "/f".to_string(),
        ]
    }
}

/// Turns the Windows login-startup entry on or off. Returns false outside
/// Windows or when the registry command fails.
pub fn apply_login_startup(exe: &Path, enabled: bool) -> bool {
    if !cfg!(target_os = "windows") {
        return false;
    }
    std::process::Command::new("reg")
        .args(windows_run_args(exe, enabled))
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

/// Reads the current per-user Windows login-startup entry.
pub fn login_startup_enabled() -> bool {
    if !cfg!(target_os = "windows") {
        return false;
    }
    let output = std::process::Command::new("reg")
        .args([
            "query",
            r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
            "/v",
            STARTUP_NAME,
        ])
        .output();
    match output {
        Ok(output) if output.status.success() => {
            let text = String::from_utf8_lossy(&output.stdout);
            text.to_ascii_lowercase().contains("--hidden")
        }
        _ => false,
    }
}

/// `ensureDefaultStartup`: turn startup on once, and only mark the choice after
/// Windows accepts it.
pub fn ensure_default_startup(exe: &Path, user_data: &Path) {
    if !cfg!(target_os = "windows") {
        return;
    }
    let prefs = read_prefs(user_data);
    if prefs.startup_chosen {
        return;
    }
    if apply_login_startup(exe, true) {
        write_prefs(
            user_data,
            &DesktopPrefs {
                startup_chosen: true,
            },
        );
    }
}

pub fn set_login_startup(exe: &Path, user_data: &Path, enabled: bool) -> bool {
    if !apply_login_startup(exe, enabled) {
        return false;
    }
    let prefs = DesktopPrefs {
        startup_chosen: true,
    };
    write_prefs(user_data, &prefs);
    log_update(
        user_data,
        if enabled {
            "startup alerts on"
        } else {
            "startup alerts off"
        },
    );
    true
}

/// The username and password checks before `POST /api/auth/login`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignInRequest {
    pub username: String,
    pub password: String,
    pub turnstile_token: String,
}

pub fn prepare_sign_in(
    username: &str,
    password: &str,
    turnstile_token: &str,
) -> Result<SignInRequest, &'static str> {
    let username = username.trim();
    if username.is_empty() {
        return Err("Type your username or email.");
    }
    if password.is_empty() {
        return Err("Type your password.");
    }
    if username.chars().count() > 254 || password.chars().count() > 200 {
        return Err("That is too long.");
    }
    Ok(SignInRequest {
        username: username.to_string(),
        password: password.to_string(),
        turnstile_token: turnstile_token.chars().take(4096).collect(),
    })
}

/// Node `failureMessage` for a sign-in reply.
pub fn failure_message(status: u16, server_error: Option<&str>) -> String {
    let message = server_error
        .map(str::trim)
        .filter(|value| !value.is_empty());
    match status {
        429 => message
            .unwrap_or("Too many attempts. Wait a few minutes and try again.")
            .to_string(),
        403 => message
            .unwrap_or("The request was blocked. Try again.")
            .to_string(),
        _ => message
            .unwrap_or("Could not sign in. Try again.")
            .to_string(),
    }
}

/// Node `sessionState` mapping for the `/api/me` reply.
pub fn session_state_for_status(status: Option<u16>) -> &'static str {
    match status {
        Some(200) => "live",
        Some(401) | None => "missing",
        Some(_) => "offline",
    }
}

/// One parsed `cove_session` cookie, with the expiry default Electron uses.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionCookie {
    pub name: String,
    pub value: String,
    pub expires_at_ms: i64,
    pub secure: bool,
    pub http_only: bool,
    pub same_site: String,
}

/// Parses the `Set-Cookie` reply for the session cookie. The `Max-Age`
/// attribute is copied; an `Expires`-only cookie gets the same 30-day fallback
/// as Electron when no later date can be parsed, which is noted as a gap in
/// the ported helper.
pub fn parse_session_cookie(raw: &str, now_ms: i64) -> Option<SessionCookie> {
    let mut parts = raw.split(';');
    let pair = parts.next()?.trim();
    let (name, value) = pair.split_once('=')?;
    let name = name.trim();
    let value = value.trim();
    if name != COOKIE_NAME || value.is_empty() {
        return None;
    }
    let mut expires_at_ms = 0_i64;
    let mut secure = false;
    let mut http_only = true;
    let mut same_site = "lax".to_string();
    for attribute in parts {
        let (key, rest) = match attribute.split_once('=') {
            Some((key, rest)) => (key.trim().to_ascii_lowercase(), rest.trim()),
            None => (attribute.trim().to_ascii_lowercase(), ""),
        };
        match key.as_str() {
            "max-age" => {
                if let Ok(seconds) = rest.parse::<i64>() {
                    if seconds > 0 {
                        expires_at_ms = now_ms + seconds * 1000;
                    }
                }
            }
            "secure" => secure = true,
            "httponly" => http_only = true,
            "samesite" => {
                let wanted = rest.to_ascii_lowercase();
                if wanted == "strict" || wanted == "lax" || wanted == "none" {
                    same_site = wanted;
                }
            }
            _ => {}
        }
    }
    if expires_at_ms == 0 {
        expires_at_ms = now_ms + 30 * 24 * 60 * 60 * 1000;
    }
    Some(SessionCookie {
        name: name.to_string(),
        value: value.to_string(),
        expires_at_ms,
        secure,
        http_only,
        same_site,
    })
}

/// Reads `version:` from the release `latest.yml` feed.
pub fn parse_latest_yml(text: &str) -> Option<String> {
    for line in text.lines() {
        let Some((key, value)) = line.split_once(':') else {
            continue;
        };
        if key.trim() == "version" {
            let version = value.trim().trim_matches('"').trim_matches('\'').trim();
            if !version.is_empty() {
                return Some(version.to_string());
            }
        }
    }
    None
}

fn version_parts(version: &str) -> (Vec<u64>, bool) {
    let trimmed = version.trim().trim_start_matches('v');
    let (numbers, prerelease) = match trimmed.split_once('-') {
        Some((numbers, _)) => (numbers, true),
        None => (trimmed, false),
    };
    let parts = numbers
        .split(|ch: char| !ch.is_ascii_digit())
        .filter(|part| !part.is_empty())
        .filter_map(|part| part.parse::<u64>().ok())
        .collect();
    (parts, prerelease)
}

/// True when the feed version is newer than the running version.
pub fn update_available(current: &str, latest: &str) -> bool {
    let (current, current_pre) = version_parts(current);
    let (latest, latest_pre) = version_parts(latest);
    for index in 0..current.len().max(latest.len()) {
        let left = current.get(index).copied().unwrap_or(0);
        let right = latest.get(index).copied().unwrap_or(0);
        if right != left {
            return right > left;
        }
    }
    current_pre && !latest_pre
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(site: Option<&str>, args: &[&str]) -> DesktopConfig {
        DesktopConfig::from_parts(site, args.iter().copied())
    }

    #[test]
    fn site_and_origin_follow_node_rules() {
        let cfg = config(None, &[]);
        assert_eq!(cfg.site, "https://covevoice.com");
        assert_eq!(cfg.origin, "https://covevoice.com");
        assert_eq!(cfg.app_url(), "https://covevoice.com/app");
        assert_eq!(cfg.user_agent(), "CoveDesktop/0.1.0");

        let local = config(Some("http://127.0.0.1:8787/"), &["--hidden"]);
        assert_eq!(local.site, "http://127.0.0.1:8787");
        assert_eq!(local.origin, "http://127.0.0.1:8787");
        assert_eq!(local.app_url(), "http://127.0.0.1:8787/app");
        assert!(local.options.hidden);

        let blank = config(Some("   "), &[]);
        assert_eq!(blank.site, DEFAULT_SITE);
    }

    #[test]
    fn launch_flags_match_smoke_switches() {
        let options =
            LaunchOptions::from_args(["cove.exe", "--hidden", "--smoke-call", "--unknown"]);
        assert!(options.hidden);
        assert!(options.smoke_call);
        assert!(options.smoke_alert());
        assert!(!options.smoke);
        assert!(!options.smoke_tray);
        assert!(LaunchOptions::from_args(["--smoke-tray"]).smoke_alert());
    }

    #[test]
    fn cove_url_accepts_site_origin_and_canonical_www() {
        let cfg = config(Some("http://127.0.0.1:8787"), &[]);
        assert!(cfg.is_cove_url("http://127.0.0.1:8787/app"));
        assert!(cfg.is_cove_url("http://127.0.0.1:8787/login?next=%2Fapp"));
        assert!(cfg.is_cove_url("https://www.covevoice.com/support"));
        assert!(!cfg.is_cove_url("https://evil.example/app"));
        assert!(!cfg.is_cove_url("javascript:alert(1)"));
        assert!(!cfg.is_cove_url("not a url"));

        let canonical = config(Some("https://covevoice.com"), &[]);
        assert!(canonical.is_cove_url("https://covevoice.com/app"));
        assert!(canonical.is_cove_url("https://www.covevoice.com/"));
        assert!(!canonical.is_cove_url("http://covevoice.com/app"));
    }

    #[test]
    fn external_links_are_http_only() {
        assert!(is_http_url("https://example.test/page"));
        assert!(is_http_url("HTTP://example.test/"));
        assert!(!is_http_url("file:///C:/Windows/win.ini"));
        assert!(!is_http_url("javascript:alert(1)"));
        let (program, args) = external_open_command("https://example.test/x").expect("command");
        #[cfg(target_os = "windows")]
        {
            assert_eq!(program, "cmd");
            assert_eq!(args[0], "/C");
            assert_eq!(args[1], "start");
            assert_eq!(args[3], "https://example.test/x");
        }
        #[cfg(target_os = "macos")]
        {
            assert_eq!(program, "open");
            assert_eq!(args, vec!["https://example.test/x"]);
        }
        #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
        {
            assert_eq!(program, "xdg-open");
            assert_eq!(args, vec!["https://example.test/x"]);
        }
        assert!(external_open_command("mailto:user@example.test").is_none());
    }

    #[test]
    fn prefs_round_trip_and_broken_file_is_empty() {
        let dir = std::env::temp_dir().join(format!("cove-desktop-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(read_prefs(&dir), DesktopPrefs::default());
        assert!(write_prefs(
            &dir,
            &DesktopPrefs {
                startup_chosen: true
            }
        ));
        assert_eq!(
            read_prefs(&dir),
            DesktopPrefs {
                startup_chosen: true
            }
        );
        std::fs::write(prefs_path(&dir), "{broken").expect("write");
        assert_eq!(read_prefs(&dir), DesktopPrefs::default());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn windows_run_entry_uses_hidden_flag() {
        let args = windows_run_args(Path::new(r"C:\Apps\Cove.exe"), true);
        assert_eq!(args[0], "add");
        assert!(args.contains(&r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run".to_string()));
        assert!(args.contains(&"\"C:\\Apps\\Cove.exe\" --hidden".to_string()));
        let off = windows_run_args(Path::new(r"C:\Apps\Cove.exe"), false);
        assert_eq!(off[0], "delete");
        assert!(off.contains(&"Cove".to_string()));
    }

    #[test]
    fn sign_in_checks_copy_electron_messages() {
        assert_eq!(
            prepare_sign_in("  ", "secret", ""),
            Err("Type your username or email.")
        );
        assert_eq!(prepare_sign_in("ada", "", ""), Err("Type your password."));
        assert_eq!(
            prepare_sign_in(&"a".repeat(255), "x", ""),
            Err("That is too long.")
        );
        let request = prepare_sign_in(" ada ", "secret", &"t".repeat(5000)).expect("ready");
        assert_eq!(request.username, "ada");
        assert_eq!(request.password, "secret");
        assert_eq!(request.turnstile_token.len(), 4096);
    }

    #[test]
    fn failure_messages_match_node() {
        assert_eq!(
            failure_message(429, None),
            "Too many attempts. Wait a few minutes and try again."
        );
        assert_eq!(failure_message(403, Some("Blocked")), "Blocked");
        assert_eq!(
            failure_message(500, Some("  ")),
            "Could not sign in. Try again."
        );
        assert_eq!(
            failure_message(401, Some("Wrong password")),
            "Wrong password"
        );
        assert_eq!(session_state_for_status(Some(200)), "live");
        assert_eq!(session_state_for_status(Some(401)), "missing");
        assert_eq!(session_state_for_status(None), "missing");
        assert_eq!(session_state_for_status(Some(502)), "offline");
    }

    #[test]
    fn session_cookie_is_parsed_with_expiry_defaults() {
        let now = 1_700_000_000_000_i64;
        let cookie = parse_session_cookie(
            "cove_session=abc123; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=3600",
            now,
        )
        .expect("cookie");
        assert_eq!(cookie.name, "cove_session");
        assert_eq!(cookie.value, "abc123");
        assert_eq!(cookie.expires_at_ms, now + 3_600_000);
        assert!(cookie.secure);
        assert!(cookie.http_only);
        assert_eq!(cookie.same_site, "strict");

        let fallback = parse_session_cookie("cove_session=xyz; Path=/", now).expect("cookie");
        assert_eq!(fallback.expires_at_ms, now + 30 * 24 * 60 * 60 * 1000);
        assert_eq!(fallback.same_site, "lax");
        assert!(parse_session_cookie("other=1; Path=/", now).is_none());
        assert!(parse_session_cookie("cove_session=; Path=/", now).is_none());
    }

    #[test]
    fn update_feed_check_compares_versions() {
        let yml = "version: 1.2.3\nfiles:\n  - url: Cove-1.2.3-setup.exe\n";
        assert_eq!(parse_latest_yml(yml).as_deref(), Some("1.2.3"));
        assert_eq!(
            parse_latest_yml("version: \"v2.0.0\"\n").as_deref(),
            Some("v2.0.0")
        );
        assert_eq!(parse_latest_yml("files: []\n"), None);
        assert!(update_available("1.0.20", "1.0.21"));
        assert!(!update_available("1.0.20", "1.0.20"));
        assert!(!update_available("1.0.20", "1.0.19"));
        assert!(update_available("1.0.20", "1.1"));
        assert!(!update_available("1.0.20", "1.0.20-beta.1"));
    }

    #[test]
    fn update_log_is_appended() {
        let dir = std::env::temp_dir().join(format!("cove-desktop-log-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        log_update(&dir, "checking");
        log_update(&dir, "current");
        let text = std::fs::read_to_string(dir.join("updater.log")).expect("log");
        assert!(text.contains(" checking\n"));
        assert!(text.contains(" current\n"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
