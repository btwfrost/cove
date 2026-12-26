//! Rust port of the Cove Windows desktop shell.
//!
//! The Electron app in `desktop/` is still the production desktop client. This
//! crate ports the main-process behavior to Rust: server URL and Origin rules,
//! launch flags, external-link handling, desktop preferences, the sign-in
//! request checks, session-cookie handling, update-feed checks and startup
//! settings. On Windows, `--features gui` builds the Tauri app with the local
//! sign-in window, session cookie bridge, native call popups, notification and
//! notice-click bridge, app and tray menus, media permissions, splash window
//! and installer download/install staging; see `app.rs`.

use base64::Engine as _;
use minisign_verify::{PublicKey, Signature};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha512};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
use url::Url;

pub const DEFAULT_SITE: &str = "https://covevoice.com";
pub const CANONICAL_ORIGIN: &str = "https://www.covevoice.com";
pub const UPDATE_FEED: &str = "https://github.com/btwfrost/cove/releases/download/rust-latest/";
pub const UPDATE_CHECK_MS: u64 = 60 * 60 * 1000;
pub const COOKIE_NAME: &str = "cove_session";
pub const APP_USER_MODEL_ID: &str = "com.cove.desktop.rust";
pub const STARTUP_NAME: &str = "Cove Rust Preview";
pub const UPDATE_PUBLIC_KEY: &str = include_str!("../tauri.pub.key");
pub const STARTUP_ARG: &str = "--hidden";
pub const SPLASH_MIN_MS: u64 = 600;
pub const CALL_POPUP_WIDTH: f64 = 356.0;
pub const CALL_POPUP_HEIGHT: f64 = 142.0;
pub const CALL_POPUP_GAP: f64 = 10.0;
pub const CALL_POPUP_MARGIN: f64 = 16.0;
pub const CALL_POPUP_TOP_MARGIN: f64 = 8.0;
pub const CALL_POPUP_LIFETIME_MS: u64 = 45_000;
pub const MAX_CALL_POPUPS: usize = 4;
pub const CALL_POPUP_HTML: &str = "call-popup.html";
pub const LOGIN_HTML: &str = "login.html";
pub const SPLASH_HTML: &str = "splash.html";

pub const MAIN_WIDTH: f64 = 1120.0;
pub const MAIN_HEIGHT: f64 = 720.0;
pub const MAIN_MIN_WIDTH: f64 = 860.0;
pub const MAIN_MIN_HEIGHT: f64 = 560.0;
pub const LOGIN_WIDTH: f64 = 980.0;
pub const LOGIN_HEIGHT: f64 = 740.0;
pub const LOGIN_MIN_WIDTH: f64 = 420.0;
pub const LOGIN_MIN_HEIGHT: f64 = 560.0;
pub const WINDOW_BACKGROUND: (u8, u8, u8, u8) = (0x1e, 0x1f, 0x22, 0xff);

/// Fits a first-start window inside the monitor work area. A window never
/// takes more than 90 percent of the screen, and leaves a margin around it.
/// This keeps the Rust Preview usable on a small laptop screen.
pub fn fit_window_to_work_area(
    desired: (f64, f64),
    min: (f64, f64),
    work_area: (f64, f64),
) -> (f64, f64) {
    const MARGIN: f64 = 24.0;
    let max_width = (work_area.0 - MARGIN * 2.0).max(min.0);
    let max_height = (work_area.1 - MARGIN * 2.0).max(min.1);
    let cap_width = (work_area.0 * 0.9).min(max_width).max(min.0);
    let cap_height = (work_area.1 * 0.9).min(max_height).max(min.1);
    (
        desired.0.min(cap_width).max(min.0),
        desired.1.min(cap_height).max(min.1),
    )
}

/// Centers a window inside a monitor work area, in logical pixels.
pub fn center_window_in_work_area(
    work_pos: (f64, f64),
    work_size: (f64, f64),
    window: (f64, f64),
) -> (f64, f64) {
    (
        work_pos.0 + (work_size.0 - window.0).max(0.0) / 2.0,
        work_pos.1 + (work_size.1 - window.1).max(0.0) / 2.0,
    )
}

#[cfg(all(windows, feature = "gui"))]
pub mod app;

/// Command-line switches shared with `desktop/main.js`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LaunchOptions {
    pub hidden: bool,
    pub smoke: bool,
    pub smoke_call: bool,
    pub smoke_tray: bool,
    pub smoke_update: bool,
    pub smoke_update_apply: bool,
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
                "--smoke-update" => options.smoke_update = true,
                "--smoke-update-apply" => {
                    options.smoke_update = true;
                    options.smoke_update_apply = true;
                }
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

/// Validate and normalize an external browser link before opening it.
fn external_url(target: &str) -> Option<Url> {
    let target = target.trim();
    // URL parsers can ignore control characters. Never pass them to the OS.
    if target.chars().any(char::is_control) {
        return None;
    }
    let url = Url::parse(target).ok()?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return None;
    }
    Some(url)
}

/// Node `openExternal` guard: only valid http(s) links leave the app.
pub fn is_http_url(target: &str) -> bool {
    external_url(target).is_some()
}

/// Opens a validated http(s) target in the system browser.
pub fn open_external(target: &str) -> bool {
    let Some(url) = external_url(target) else {
        return false;
    };
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;

        #[link(name = "shell32")]
        extern "system" {
            fn ShellExecuteW(
                hwnd: *mut std::ffi::c_void,
                operation: *const u16,
                file: *const u16,
                parameters: *const u16,
                directory: *const u16,
                show: i32,
            ) -> isize;
        }

        // ShellExecuteW opens the URL as a single value, without cmd.exe
        // interpreting characters such as '&', '|', or '%'.
        let operation: Vec<u16> = std::ffi::OsStr::new("open")
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let file: Vec<u16> = std::ffi::OsStr::new(url.as_str())
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        // SAFETY: both UTF-16 strings are NUL-terminated and remain alive for
        // the call. A null window and null optional arguments are permitted.
        unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                operation.as_ptr(),
                file.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                1,
            ) > 32
        }
    }
    #[cfg(not(windows))]
    {
        let program = if cfg!(target_os = "macos") {
            "open"
        } else {
            "xdg-open"
        };
        std::process::Command::new(program)
            .arg(url.as_str())
            .spawn()
            .is_ok()
    }
}

/// Formats milliseconds since the Unix epoch like JavaScript `toISOString()`.
pub fn iso_timestamp(ms: i64) -> String {
    let millis = ms.rem_euclid(1000);
    let seconds = ms.div_euclid(1000);
    let days = seconds.div_euclid(86_400);
    let second_of_day = seconds.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let hour = second_of_day / 3_600;
    let minute = (second_of_day % 3_600) / 60;
    let second = second_of_day % 60;
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = mp + if mp < 10 { 3 } else { -9 };
    (
        year + if month <= 2 { 1 } else { 0 },
        month as u32,
        day as u32,
    )
}

fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = if month > 2 {
        month as i64 - 3
    } else {
        month as i64 + 9
    };
    let doy = (153 * mp + 2) / 5 + day as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Parses an HTTP `Expires` date such as `Wed, 21 Oct 2015 07:28:00 GMT`.
pub fn parse_http_date(text: &str) -> Option<i64> {
    let cleaned = text.trim();
    let after_comma = cleaned.rsplit(',').next().unwrap_or(cleaned).trim();
    let parts: Vec<&str> = after_comma.split_whitespace().collect();
    if parts.len() < 4 {
        return None;
    }
    let day: u32 = parts[0].parse().ok()?;
    if !(1..=31).contains(&day) {
        return None;
    }
    let month = match parts[1].to_ascii_lowercase().as_str() {
        "jan" => 1,
        "feb" => 2,
        "mar" => 3,
        "apr" => 4,
        "may" => 5,
        "jun" => 6,
        "jul" => 7,
        "aug" => 8,
        "sep" => 9,
        "oct" => 10,
        "nov" => 11,
        "dec" => 12,
        _ => return None,
    };
    let year: i64 = parts[2].parse().ok()?;
    if !(1970..=9999).contains(&year) {
        return None;
    }
    let time: Vec<&str> = parts[3].split(':').collect();
    if time.len() != 3 {
        return None;
    }
    let hour: i64 = time[0].parse().ok()?;
    let minute: i64 = time[1].parse().ok()?;
    let second: i64 = time[2].parse().ok()?;
    if !(0..=23).contains(&hour) || !(0..=59).contains(&minute) || !(0..=60).contains(&second) {
        return None;
    }
    let days = days_from_civil(year, month, day);
    Some((days * 86_400 + hour * 3_600 + minute * 60 + second) * 1000)
}

/// Writes the same small `updater.log` the Electron shell keeps next to its
/// own data. A read-only profile is ignored.
pub fn log_update(user_data: &Path, message: &str) {
    let line = format!("{} {}\n", iso_timestamp(unix_ms()), message);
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

/// Registry arguments for the per-user Windows `Run` entry. The side-by-side
/// preview uses its own value name so it does not replace Electron's startup
/// entry; `--hidden` keeps startup in the tray.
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
    if username.encode_utf16().count() > 254 || password.encode_utf16().count() > 200 {
        return Err("That is too long.");
    }
    Ok(SignInRequest {
        username: username.to_string(),
        password: password.to_string(),
        turnstile_token: slice_utf16(turnstile_token, 4096),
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

/// Parses the `Set-Cookie` reply for the session cookie. The `Max-Age` and
/// `Expires` attributes are copied, and a cookie without a usable expiry gets
/// the same 30-day fallback as Electron.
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
                        expires_at_ms = now_ms.saturating_add(seconds.saturating_mul(1000));
                    }
                }
            }
            "expires" if expires_at_ms == 0 => {
                if let Some(at) = parse_http_date(rest) {
                    if at > now_ms {
                        expires_at_ms = at;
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
    parse_update_feed(text).map(|feed| feed.version)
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

/// Returns a JavaScript-like UTF-16 slice, used where Node calls `.slice(n)`.
pub fn slice_utf16(value: &str, max: usize) -> String {
    let mut used = 0_usize;
    let mut out = String::new();
    for ch in value.chars() {
        let width = ch.len_utf16();
        if used + width > max {
            break;
        }
        out.push(ch);
        used += width;
    }
    out
}

/// Node `String(value).replace(/\s+/g, ' ').trim().slice(0, max)`.
pub fn clean_notice_text(value: &str, max: usize) -> String {
    let joined = value.split_whitespace().collect::<Vec<_>>().join(" ");
    slice_utf16(&joined, max)
}

fn js_text(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(text)) => text.clone(),
        Some(other) => other.to_string(),
    }
}

/// One cleaned notice sent from the web page through `window.coveDesktop`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopNotice {
    pub id: String,
    pub title: String,
    pub body: String,
    pub kind: String,
    pub tag: String,
    pub ring: bool,
}

impl DesktopNotice {
    pub fn is_call(&self) -> bool {
        self.kind == "call"
    }
}

/// Node `cove:notify` payload cleaning and call id fallback.
pub fn clean_desktop_notice(payload: &Value) -> Option<DesktopNotice> {
    let id_raw = js_text(payload.get("id"));
    let title = clean_notice_text(&js_text(payload.get("title")), 120);
    let body = clean_notice_text(&js_text(payload.get("body")), 180);
    let kind_raw = js_text(payload.get("kind"));
    let kind = if clean_notice_text(&kind_raw, 12) == "call" {
        "call".to_string()
    } else {
        "message".to_string()
    };
    let tag = slice_utf16(&js_text(payload.get("tag")), 80);
    let ring = payload.get("ring").and_then(Value::as_bool).unwrap_or(true);
    if title.is_empty() {
        return None;
    }
    let mut id = slice_utf16(&id_raw, 80);
    if kind == "call" && id.is_empty() {
        id = format!("call-{}", unix_ms());
    }
    Some(DesktopNotice {
        id,
        title,
        body,
        kind,
        tag,
        ring,
    })
}

/// True when an origin is the configured Cove origin or the canonical www site.
pub fn is_cove_origin(origin: &str, configured_origin: &str) -> bool {
    origin == configured_origin || origin == CANONICAL_ORIGIN
}

/// Node `lockPermissions`: only media, notifications and display capture for Cove.
pub fn permission_allowed(is_cove_origin: bool, kind: &str) -> bool {
    is_cove_origin
        && matches!(
            kind,
            "microphone" | "camera" | "notifications" | "display-capture"
        )
}

/// Top-left point for one call popup slot at the bottom right of a monitor.
pub fn popup_position(
    monitor_pos: (f64, f64),
    monitor_size: (f64, f64),
    slot: usize,
) -> (f64, f64) {
    let x = monitor_pos.0 + monitor_size.0 - CALL_POPUP_WIDTH - CALL_POPUP_MARGIN;
    let y = (monitor_pos.1 + CALL_POPUP_TOP_MARGIN).max(
        monitor_pos.1 + monitor_size.1
            - CALL_POPUP_MARGIN
            - (CALL_POPUP_HEIGHT + CALL_POPUP_GAP) * (slot as f64 + 1.0),
    );
    (x, y)
}

/// Two-factor sign-in checks before `POST /api/auth/2fa`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TwoFactorRequest {
    pub challenge: String,
    pub code: String,
}

pub fn prepare_two_factor(challenge: &str, code: &str) -> Result<TwoFactorRequest, &'static str> {
    if challenge.is_empty() {
        return Err("That sign-in expired. Sign in again.");
    }
    let code = code.trim();
    let length = code.encode_utf16().count();
    if length < 6 {
        return Err("Type the 6-digit code, or a recovery code.");
    }
    if length > 40 {
        return Err("That code is too long.");
    }
    Ok(TwoFactorRequest {
        challenge: challenge.to_string(),
        code: code.to_string(),
    })
}

pub fn prepare_forgot(identifier: &str) -> Result<String, &'static str> {
    let name = identifier.trim();
    if name.is_empty() {
        return Err("Type your username or email.");
    }
    if name.encode_utf16().count() > 254 {
        return Err("That is too long.");
    }
    Ok(name.to_string())
}

/// Password reset checks before `POST /api/auth/reset-password`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResetRequest {
    pub identifier: String,
    pub code: String,
    pub password: String,
}

pub fn prepare_reset(
    identifier: &str,
    code: &str,
    password: &str,
) -> Result<ResetRequest, &'static str> {
    let name = identifier.trim();
    if name.is_empty() {
        return Err("Type your username or email.");
    }
    let code = code.trim();
    if code.len() != 6 || !code.chars().all(|ch| ch.is_ascii_digit()) {
        return Err("Type the 6-digit reset code.");
    }
    if password.encode_utf16().count() < 8 {
        return Err("Use at least 8 characters for the new password.");
    }
    if password.encode_utf16().count() > 200 {
        return Err("That password is too long.");
    }
    Ok(ResetRequest {
        identifier: name.to_string(),
        code: code.to_string(),
        password: password.to_string(),
    })
}

/// One installer listed in `latest.yml`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct UpdateFile {
    pub url: String,
    pub sha512: Option<String>,
    pub size: Option<u64>,
}

/// Parsed release update feed from `latest.yml`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpdateFeed {
    pub version: String,
    pub files: Vec<UpdateFile>,
}

fn unquote(value: &str) -> String {
    let trimmed = value.trim();
    trimmed
        .trim_matches('"')
        .trim_matches('\'')
        .trim()
        .to_string()
}

/// Reads `version`, installer URL, SHA-512 and size from `latest.yml`.
pub fn parse_update_feed(text: &str) -> Option<UpdateFeed> {
    let mut version = String::new();
    let mut files: Vec<UpdateFile> = Vec::new();
    let mut current: Option<UpdateFile> = None;
    let mut in_files = false;
    let mut top_path = String::new();
    let mut top_sha512: Option<String> = None;
    let mut top_size: Option<u64> = None;
    for raw in text.lines() {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let indented = raw.len() != raw.trim_start().len();
        if !indented {
            if let Some((key, value)) = trimmed.split_once(':') {
                let key = key.trim();
                let value = unquote(value);
                if key == "files" {
                    if let Some(file) = current.take() {
                        if !file.url.is_empty() {
                            files.push(file);
                        }
                    }
                    in_files = true;
                    continue;
                }
                if let Some(file) = current.take() {
                    if !file.url.is_empty() {
                        files.push(file);
                    }
                }
                in_files = false;
                match key {
                    "version" if !value.is_empty() => version = value,
                    "path" if !value.is_empty() => top_path = value,
                    "sha512" if !value.is_empty() => top_sha512 = Some(value),
                    "size" => top_size = value.parse::<u64>().ok(),
                    _ => {}
                }
            }
            continue;
        }
        if !in_files {
            continue;
        }
        let item_text = if let Some(rest) = trimmed.strip_prefix("- ") {
            if let Some(file) = current.take() {
                if !file.url.is_empty() {
                    files.push(file);
                }
            }
            current = Some(UpdateFile::default());
            rest
        } else {
            trimmed
        };
        let Some(file) = current.as_mut() else {
            continue;
        };
        if let Some((key, value)) = item_text.split_once(':') {
            let key = key.trim();
            let value = unquote(value);
            match key {
                "url" if !value.is_empty() => file.url = value,
                "sha512" if !value.is_empty() => file.sha512 = Some(value),
                "size" => file.size = value.parse::<u64>().ok(),
                _ => {}
            }
        }
    }
    if let Some(file) = current.take() {
        if !file.url.is_empty() {
            files.push(file);
        }
    }
    if files.is_empty() && !top_path.is_empty() {
        files.push(UpdateFile {
            url: top_path,
            sha512: top_sha512,
            size: top_size,
        });
    }
    if version.is_empty() {
        None
    } else {
        Some(UpdateFeed { version, files })
    }
}

/// Picks the first Windows installer from the feed, else the first file.
pub fn update_installer_file(feed: &UpdateFeed) -> Option<&UpdateFile> {
    feed.files
        .iter()
        .find(|file| file.url.to_ascii_lowercase().ends_with(".exe"))
        .or_else(|| feed.files.first())
}

/// Picks the update feed base. Release builds use GitHub; setting
/// `COVE_UPDATE_FEED` (passed as `value`) lets a rehearsal or clean Windows
/// test point at a local or staging `latest.yml` feed without a rebuild.
pub fn update_feed_base(value: Option<&str>) -> String {
    let trimmed = value.unwrap_or("").trim();
    if trimmed.is_empty() {
        UPDATE_FEED.to_string()
    } else {
        format!("{}/", trimmed.trim_end_matches('/'))
    }
}

/// Turns a relative feed entry into the full release asset URL.
pub fn update_download_url(feed_base: &str, file_url: &str) -> String {
    if file_url.starts_with("https://") || file_url.starts_with("http://") {
        return file_url.to_string();
    }
    format!(
        "{}{}",
        feed_base,
        file_url.trim_start_matches('/').replace(' ', "%20")
    )
}

/// Safe local file name for a downloaded installer URL.
pub fn installer_file_name(url: &str) -> String {
    let path = url.split('?').next().unwrap_or(url);
    let last = path.rsplit('/').next().unwrap_or("");
    let decoded = last.replace("%20", " ");
    let sanitized: String = decoded
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
                ch
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = sanitized.trim_matches('.');
    if trimmed.is_empty() {
        "Cove-setup.exe".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Base64 SHA-512 of installer bytes, the format electron-builder writes.
pub fn sha512_base64(bytes: &[u8]) -> String {
    let mut hasher = Sha512::new();
    hasher.update(bytes);
    base64::engine::general_purpose::STANDARD.encode(hasher.finalize())
}

pub fn verify_sha512_base64(bytes: &[u8], expected: &str) -> bool {
    let expected = expected.trim();
    !expected.is_empty() && sha512_base64(bytes) == expected
}

fn decode_base64_text(raw: &str, label: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(format!("{label} is empty"));
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(trimmed)
        .map_err(|error| format!("invalid base64 in {label}: {error}"))?;
    String::from_utf8(bytes).map_err(|error| format!("{label} is not UTF-8: {error}"))
}

fn parse_update_public_key(text: &str) -> Result<PublicKey, String> {
    let key_line = text
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty() && !line.starts_with("untrusted comment:"))
        .ok_or("public key has no key line")?;
    PublicKey::from_base64(key_line)
        .map_err(|error| format!("could not parse update public key: {error}"))
}

fn single_trusted_field<'a>(trusted_comment: &'a str, prefix: &str) -> Result<&'a str, String> {
    let mut values = trusted_comment
        .split('\t')
        .filter_map(|field| field.strip_prefix(prefix));
    let value = values
        .next()
        .ok_or_else(|| format!("update signature has no {prefix} field"))?;
    if values.next().is_some() {
        return Err(format!("update signature has more than one {prefix} field"));
    }
    Ok(value)
}

pub fn check_update_trusted_comment(
    trusted_comment: &str,
    file_name: &str,
    expected_version: &str,
) -> Result<(), String> {
    let signed_file = single_trusted_field(trusted_comment, "file:")?;
    if signed_file != file_name {
        return Err(format!(
            "update signature is for {signed_file}, not {file_name}"
        ));
    }
    let signed_version = single_trusted_field(trusted_comment, "version:")?;
    if signed_version != expected_version {
        return Err(format!(
            "update signature version {signed_version} does not match expected {expected_version}"
        ));
    }
    Ok(())
}

/// Verifies the downloaded installer bytes against the minisign/Tauri public
/// key and checks that the signed trusted comment names the same file and feed
/// version. The `.sig` is the sibling file from the update feed.
pub fn verify_update_signature(
    public_key_raw: &str,
    file_name: &str,
    bytes: &[u8],
    signature_raw: &str,
    expected_version: &str,
) -> Result<(), String> {
    let public_key_text = decode_base64_text(public_key_raw, "update public key")?;
    let public_key = parse_update_public_key(&public_key_text)?;
    let signature_text = decode_base64_text(signature_raw, "update signature")?;
    if signature_text.trim().is_empty() {
        return Err("update signature is empty".to_string());
    }
    let signature = Signature::decode(&signature_text)
        .map_err(|error| format!("could not parse update signature: {error}"))?;
    public_key
        .verify(bytes, &signature, true)
        .map_err(|error| format!("update signature verification failed: {error}"))?;
    check_update_trusted_comment(signature.trusted_comment(), file_name, expected_version)
}

/// Silent NSIS installer arguments used when the app quits or restarts.
/// `/UPDATE` uses the installer's update path and `/R` opens the new app.
pub fn installer_launch_args() -> Vec<String> {
    vec!["/S".to_string(), "/UPDATE".to_string(), "/R".to_string()]
}

/// A newer installer selected from `latest.yml`, ready to download and stage.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpdatePlan {
    pub version: String,
    pub url: String,
    pub signature_url: String,
    pub file_name: String,
    pub sha512: String,
    pub size: Option<u64>,
}

/// Chooses the installer for a newer feed version. Returns `None` when the
/// running build is already current.
pub fn plan_update(
    feed_base: &str,
    feed_text: &str,
    current: &str,
) -> Result<Option<UpdatePlan>, String> {
    let feed =
        parse_update_feed(feed_text).ok_or_else(|| "update feed has no version".to_string())?;
    if !update_available(current, &feed.version) {
        return Ok(None);
    }
    let file =
        update_installer_file(&feed).ok_or_else(|| "update feed has no installer".to_string())?;
    let base = update_feed_base(Some(feed_base));
    let url = update_download_url(&base, &file.url);
    let signature_url = format!("{url}.sig");
    let file_name = installer_file_name(&url);
    let sha512 = file
        .sha512
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "update feed has no checksum".to_string())?
        .to_string();
    let size = file.size;
    Ok(Some(UpdatePlan {
        version: feed.version,
        url,
        signature_url,
        file_name,
        sha512,
        size,
    }))
}

/// Checks the feed SHA-512 and optional byte size before any installer is
/// written.
pub fn verify_update_checksum(plan: &UpdatePlan, bytes: &[u8]) -> Result<(), String> {
    if !verify_sha512_base64(bytes, &plan.sha512) {
        return Err("update checksum did not match".to_string());
    }
    if let Some(size) = plan.size {
        if bytes.len() as u64 != size {
            return Err("update size did not match".to_string());
        }
    }
    Ok(())
}

fn write_staged_installer(
    user_data: &Path,
    plan: &UpdatePlan,
    bytes: &[u8],
) -> Result<PathBuf, String> {
    let dir = user_data.join("updates");
    std::fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    static UPDATE_PART_SEQ: AtomicU64 = AtomicU64::new(0);
    let target = dir.join(&plan.file_name);
    let sequence = UPDATE_PART_SEQ.fetch_add(1, Ordering::Relaxed);
    let part = dir.join(format!(
        ".{}.{}.{}.part",
        plan.file_name,
        std::process::id(),
        sequence
    ));
    std::fs::write(&part, bytes).map_err(|error| error.to_string())?;
    if let Err(error) = std::fs::rename(&part, &target) {
        let _ = std::fs::remove_file(&part);
        return Err(error.to_string());
    }
    Ok(target)
}

/// Verifies an update download and writes it to `updates/` under the app data
/// directory. A SHA-512 checksum is required; the installer is staged only
/// after the checksum and optional size match.
pub fn stage_update_bytes(
    user_data: &Path,
    plan: &UpdatePlan,
    bytes: &[u8],
) -> Result<PathBuf, String> {
    verify_update_checksum(plan, bytes)?;
    write_staged_installer(user_data, plan, bytes)
}

/// Verifies the feed checksum/size and the Tauri updater signature before
/// staging the installer. The app update path always uses this function.
pub fn stage_verified_update(
    user_data: &Path,
    plan: &UpdatePlan,
    bytes: &[u8],
    signature_raw: &str,
    public_key_raw: &str,
) -> Result<PathBuf, String> {
    verify_update_checksum(plan, bytes)?;
    verify_update_signature(
        public_key_raw,
        &plan.file_name,
        bytes,
        signature_raw,
        &plan.version,
    )?;
    write_staged_installer(user_data, plan, bytes)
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
        assert_eq!(
            cfg.user_agent(),
            format!("CoveDesktop/{}", env!("CARGO_PKG_VERSION"))
        );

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
        assert!(!options.smoke_update);
        assert!(!options.smoke_update_apply);
        assert!(LaunchOptions::from_args(["--smoke-tray"]).smoke_alert());
        let update = LaunchOptions::from_args(["--smoke-update"]);
        assert!(update.smoke_update);
        assert!(!update.smoke_update_apply);
        assert!(!update.smoke_alert());
        let apply = LaunchOptions::from_args(["--smoke-update-apply"]);
        assert!(apply.smoke_update);
        assert!(apply.smoke_update_apply);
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
        assert!(!is_http_url("mailto:user@example.test"));
        assert!(!is_http_url("https://"));
        assert!(!is_http_url("https://example.test/\0malicious"));
        assert!(!is_http_url("https://example.test/\nmalicious"));
        let url = external_url("https://example.test/?first=1&second=2#part").expect("URL");
        assert_eq!(url.as_str(), "https://example.test/?first=1&second=2#part");
        let url = external_url("https://example.test/?q=%26%20%7C").expect("URL");
        assert_eq!(url.as_str(), "https://example.test/?q=%26%20%7C");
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
        assert!(off.contains(&STARTUP_NAME.to_string()));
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
        // JavaScript `.length` counts UTF-16 units; an emoji is two units.
        let emoji = "😀".repeat(128);
        assert_eq!(
            prepare_sign_in(&emoji, "secret", ""),
            Err("That is too long.")
        );
        assert!(prepare_sign_in(&"😀".repeat(127), "secret", "").is_ok());
        assert_eq!(
            prepare_sign_in("ada", &"😀".repeat(101), ""),
            Err("That is too long.")
        );
        assert!(prepare_sign_in("ada", &"😀".repeat(100), "").is_ok());
        let emoji_token = prepare_sign_in("ada", "secret", &"😀".repeat(3000)).expect("token");
        assert_eq!(emoji_token.turnstile_token.encode_utf16().count(), 4096);
        assert!(emoji_token.turnstile_token.chars().all(|ch| ch == '😀'));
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
        let expires = parse_session_cookie(
            "cove_session=xyz; Expires=Tue, 02 Jan 2024 03:04:05 GMT; Path=/",
            now,
        )
        .expect("expires cookie");
        assert_eq!(expires.expires_at_ms, 1_704_164_645_000);
        let past = parse_session_cookie(
            "cove_session=xyz; Expires=Wed, 21 Oct 2015 07:28:00 GMT; Path=/",
            now,
        )
        .expect("past cookie");
        assert_eq!(past.expires_at_ms, now + 30 * 24 * 60 * 60 * 1000);
        assert_eq!(iso_timestamp(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_timestamp(1_704_164_645_006), "2024-01-02T03:04:05.006Z");
        assert_eq!(parse_http_date("not a date"), None);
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

    #[test]
    fn notices_are_cleaned_like_the_preload() {
        let payload = serde_json::json!({
            "id": "  call-1  ",
            "title": "  Incoming\n call  ",
            "body": "  Ada   is calling  ",
            "kind": "call",
            "tag": "call:1"
        });
        let notice = clean_desktop_notice(&payload).expect("notice");
        assert_eq!(notice.title, "Incoming call");
        assert_eq!(notice.body, "Ada is calling");
        assert!(notice.is_call());
        assert_eq!(notice.id, "  call-1  ");
        assert_eq!(notice.tag, "call:1");
        assert!(notice.ring);
        let silent = clean_desktop_notice(&serde_json::json!({
            "title": "Incoming",
            "kind": "call",
            "ring": false
        }))
        .expect("silent call");
        assert!(!silent.ring);

        let fallback = clean_desktop_notice(&serde_json::json!({
            "title": "Incoming",
            "kind": "call"
        }))
        .expect("call");
        assert!(fallback.id.starts_with("call-"));
        assert!(clean_desktop_notice(&serde_json::json!({"title": "   "})).is_none());
        let message = clean_desktop_notice(&serde_json::json!({
            "title": "Hello",
            "kind": "other"
        }))
        .expect("message");
        assert_eq!(message.kind, "message");
        assert_eq!(slice_utf16("a😀b", 3), "a😀");
    }

    #[test]
    fn permissions_only_allow_cove_media_notices_and_capture() {
        assert!(is_cove_origin(
            "https://covevoice.com",
            "https://covevoice.com"
        ));
        assert!(is_cove_origin(
            "https://www.covevoice.com",
            "http://127.0.0.1:8787"
        ));
        assert!(!is_cove_origin(
            "https://evil.test",
            "https://covevoice.com"
        ));
        for kind in ["microphone", "camera", "notifications", "display-capture"] {
            assert!(permission_allowed(true, kind), "{kind}");
            assert!(!permission_allowed(false, kind), "{kind}");
        }
        assert!(!permission_allowed(true, "geolocation"));
        assert!(!permission_allowed(true, "clipboard-read"));
    }

    #[test]
    fn first_start_window_fits_a_small_screen() {
        // A 1366x768 laptop with the taskbar leaves about 1366x728 logical px.
        let fitted = fit_window_to_work_area((1120.0, 720.0), (980.0, 640.0), (1366.0, 728.0));
        assert!(fitted.0 <= 1366.0 && fitted.1 <= 728.0, "{fitted:?}");
        assert!(fitted.0 <= 1229.4 && fitted.1 <= 655.2, "{fitted:?}");
        assert_eq!(fitted.0, 1120.0);
        assert_eq!(fitted.1, 655.2);
        // A 1366x768 screen at 125% scaling has about 1092x582 logical px.
        let scaled = fit_window_to_work_area((1120.0, 720.0), (860.0, 560.0), (1092.0, 582.0));
        assert!(scaled.0 <= 1092.0 && scaled.1 <= 582.0, "{scaled:?}");
        assert!((scaled.0 - 982.8).abs() < 0.01, "{scaled:?}");
        assert!((scaled.1 - 560.0).abs() < 0.01, "{scaled:?}");
        // A large 4K screen keeps the smaller default instead of stretching.
        let large = fit_window_to_work_area((1120.0, 720.0), (860.0, 560.0), (2194.0, 1234.0));
        assert_eq!(large, (1120.0, 720.0));
        // The window is centered inside the work area.
        let position = center_window_in_work_area((0.0, 0.0), (1366.0, 728.0), fitted);
        assert!(position.0 >= 0.0 && position.1 >= 0.0);
        assert!(position.0 + fitted.0 <= 1366.0);
        assert!(position.1 + fitted.1 <= 728.0);
    }

    #[test]
    fn call_popups_stack_from_bottom_right() {
        let first = popup_position((0.0, 0.0), (1280.0, 800.0), 0);
        assert_eq!(first.0, 1280.0 - 356.0 - 16.0);
        assert_eq!(first.1, 800.0 - 16.0 - 152.0);
        let second = popup_position((0.0, 0.0), (1280.0, 800.0), 1);
        assert_eq!(second.1, 800.0 - 16.0 - 152.0 * 2.0);
        let clamped = popup_position((0.0, 0.0), (1280.0, 200.0), 5);
        assert_eq!(clamped.1, 8.0);
    }

    #[test]
    fn two_factor_forgot_and_reset_checks_match_node() {
        assert_eq!(
            prepare_two_factor("", "123456").unwrap_err(),
            "That sign-in expired. Sign in again."
        );
        assert_eq!(
            prepare_two_factor("c", "12 34").unwrap_err(),
            "Type the 6-digit code, or a recovery code."
        );
        let two = prepare_two_factor("challenge", " 123456 ").expect("two-factor");
        assert_eq!(two.challenge, "challenge");
        assert_eq!(two.code, "123456");
        assert_eq!(
            prepare_two_factor("c", &"😀".repeat(2)).unwrap_err(),
            "Type the 6-digit code, or a recovery code."
        );
        assert!(prepare_two_factor("c", &"😀".repeat(3)).is_ok());
        assert_eq!(
            prepare_two_factor("c", &"😀".repeat(21)).unwrap_err(),
            "That code is too long."
        );
        assert!(prepare_two_factor("c", &"😀".repeat(20)).is_ok());
        assert_eq!(
            prepare_forgot("  ").unwrap_err(),
            "Type your username or email."
        );
        assert_eq!(prepare_forgot(" ada ").unwrap(), "ada");
        assert!(prepare_forgot(&"😀".repeat(127)).is_ok());
        assert_eq!(
            prepare_forgot(&"😀".repeat(128)).unwrap_err(),
            "That is too long."
        );
        assert_eq!(
            prepare_reset("ada", "12345", "password1").unwrap_err(),
            "Type the 6-digit reset code."
        );
        assert_eq!(
            prepare_reset("ada", "123456", "short").unwrap_err(),
            "Use at least 8 characters for the new password."
        );
        let reset = prepare_reset(" ada ", " 654321 ", "longenough").expect("reset");
        assert_eq!(reset.identifier, "ada");
        assert_eq!(reset.code, "654321");
        assert_eq!(reset.password, "longenough");
    }

    #[test]
    fn update_feed_base_defaults_and_can_point_at_a_rehearsal_feed() {
        assert_eq!(update_feed_base(None), UPDATE_FEED);
        assert_eq!(update_feed_base(Some("")), UPDATE_FEED);
        assert_eq!(update_feed_base(Some("   ")), UPDATE_FEED);
        assert_eq!(
            update_feed_base(Some("http://127.0.0.1:8799/updates")),
            "http://127.0.0.1:8799/updates/"
        );
        assert_eq!(
            update_feed_base(Some("https://staging.example.test/feed/")),
            "https://staging.example.test/feed/"
        );
    }

    #[test]
    fn splash_is_draggable_and_call_popup_has_no_drag_region() {
        let splash = include_str!("../ui/splash.html");
        assert!(splash.contains("data-tauri-drag-region"));
        let popup = include_str!("../ui/call-popup.html");
        assert!(!popup.contains("data-tauri-drag-region"));
    }

    #[test]
    fn update_plan_and_staging_verify_hash_and_size() {
        let bytes = b"installer bytes";
        let digest = sha512_base64(bytes);
        let feed = format!(
            "version: 9.9.9\nfiles:\n  - url: Cove-9.9.9-setup.exe\n    sha512: {digest}\n    size: {}\n",
            bytes.len()
        );
        let plan = plan_update("http://127.0.0.1:9/feed", &feed, "1.0.20")
            .expect("plan")
            .expect("newer");
        assert_eq!(plan.version, "9.9.9");
        assert_eq!(plan.file_name, "Cove-9.9.9-setup.exe");
        assert_eq!(plan.url, "http://127.0.0.1:9/feed/Cove-9.9.9-setup.exe");
        assert_eq!(
            plan.signature_url,
            "http://127.0.0.1:9/feed/Cove-9.9.9-setup.exe.sig"
        );
        assert_eq!(plan.sha512, digest);
        assert_eq!(plan.size, Some(bytes.len() as u64));
        assert_eq!(
            plan_update("http://127.0.0.1:9/feed", &feed, "9.9.9").expect("current"),
            None
        );
        assert_eq!(
            plan_update("http://127.0.0.1:9/feed", "files: []\n", "1.0.20").unwrap_err(),
            "update feed has no version"
        );
        let no_checksum = "version: 9.9.9\nfiles:\n  - url: Cove-9.9.9-setup.exe\n    size: 15\n";
        assert_eq!(
            plan_update("http://127.0.0.1:9/feed", no_checksum, "1.0.20").unwrap_err(),
            "update feed has no checksum"
        );

        let dir =
            std::env::temp_dir().join(format!("cove-desktop-update-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(
            stage_update_bytes(&dir, &plan, b"wrong bytes").unwrap_err(),
            "update checksum did not match"
        );
        assert!(!dir.join("updates").join(&plan.file_name).exists());

        let wrong_size = UpdatePlan {
            size: Some(bytes.len() as u64 + 1),
            ..plan.clone()
        };
        assert_eq!(
            stage_update_bytes(&dir, &wrong_size, bytes).unwrap_err(),
            "update size did not match"
        );
        let staged = stage_update_bytes(&dir, &plan, bytes).expect("stage");
        assert_eq!(staged, dir.join("updates").join("Cove-9.9.9-setup.exe"));
        assert_eq!(std::fs::read(&staged).expect("read staged"), bytes);
        assert!(!dir
            .join("updates")
            .join("Cove-9.9.9-setup.exe.part")
            .exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn update_signature_checks_key_comment_and_rejects_bad_signature() {
        let key_text =
            decode_base64_text(UPDATE_PUBLIC_KEY, "update public key").expect("embedded key");
        assert!(parse_update_public_key(&key_text).is_ok());
        let trusted = "timestamp:1\tfile:Cove-9.9.9-setup.exe\tversion:9.9.9";
        assert!(check_update_trusted_comment(trusted, "Cove-9.9.9-setup.exe", "9.9.9").is_ok());
        assert!(
            check_update_trusted_comment(trusted, "renamed.exe", "9.9.9")
                .unwrap_err()
                .contains("signature is for Cove-9.9.9-setup.exe")
        );
        assert!(
            check_update_trusted_comment(trusted, "Cove-9.9.9-setup.exe", "1.0.20")
                .unwrap_err()
                .contains("does not match expected 1.0.20")
        );
        assert!(verify_update_signature(
            UPDATE_PUBLIC_KEY,
            "Cove-9.9.9-setup.exe",
            b"bytes",
            "not-base64!!",
            "9.9.9"
        )
        .unwrap_err()
        .contains("invalid base64 in update signature"));
        let garbage = base64::engine::general_purpose::STANDARD.encode("not a signature");
        assert!(verify_update_signature(
            UPDATE_PUBLIC_KEY,
            "Cove-9.9.9-setup.exe",
            b"bytes",
            &garbage,
            "9.9.9"
        )
        .unwrap_err()
        .contains("could not parse update signature"));
        let dir = std::env::temp_dir().join(format!(
            "cove-desktop-signed-update-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let bytes = b"installer bytes";
        let digest = sha512_base64(bytes);
        let feed = format!(
            "version: 9.9.9\nfiles:\n  - url: Cove-9.9.9-setup.exe\n    sha512: {digest}\n    size: {}\n",
            bytes.len()
        );
        let plan = plan_update("http://127.0.0.1:9/feed", &feed, "1.0.20")
            .expect("plan")
            .expect("newer");
        assert!(stage_verified_update(&dir, &plan, bytes, &garbage, UPDATE_PUBLIC_KEY).is_err());
        assert!(!dir.join("updates").join(&plan.file_name).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn update_feed_reads_installer_hash_and_url() {
        let yml = "version: 1.0.21\nfiles:\n  - url: Cove-1.0.21-setup.exe\n    sha512: abc==\n    size: 1234\npath: Cove-1.0.21-setup.exe\nsha512: abc==\nreleaseDate: '2026-01-01'\n";
        let feed = parse_update_feed(yml).expect("feed");
        assert_eq!(feed.version, "1.0.21");
        let installer = update_installer_file(&feed).expect("installer");
        assert_eq!(installer.url, "Cove-1.0.21-setup.exe");
        assert_eq!(installer.sha512.as_deref(), Some("abc=="));
        assert_eq!(installer.size, Some(1234));
        assert_eq!(
            update_download_url(UPDATE_FEED, &installer.url),
            "https://github.com/btwfrost/cove/releases/download/rust-latest/Cove-1.0.21-setup.exe"
        );
        assert_eq!(
            installer_file_name("https://example.test/Cove%20Setup.exe?token=1"),
            "Cove_Setup.exe"
        );
        assert_eq!(
            installer_file_name("https://example.test/"),
            "Cove-setup.exe"
        );
        let bytes = b"installer bytes";
        let digest = sha512_base64(bytes);
        assert!(verify_sha512_base64(bytes, &digest));
        assert!(!verify_sha512_base64(bytes, "wrong"));
        assert_eq!(
            installer_launch_args(),
            vec!["/S".to_string(), "/UPDATE".to_string(), "/R".to_string()]
        );
        let top = "version: 2.0.0\npath: Cove-2.0.0-setup.exe\nsha512: hash\n";
        let legacy = parse_update_feed(top).expect("legacy feed");
        assert_eq!(legacy.files[0].url, "Cove-2.0.0-setup.exe");
        assert_eq!(legacy.files[0].sha512.as_deref(), Some("hash"));
    }

    #[test]
    fn installer_hook_is_wired_and_restarts_legacy_silent_updates() {
        let config = include_str!("../tauri.conf.json");
        assert!(config.contains("\"installerHooks\": \"windows/installer-hooks.nsh\""));
        let hooks = include_str!("../windows/installer-hooks.nsh");
        assert!(hooks.contains("!macro NSIS_HOOK_PREINSTALL"));
        assert!(hooks.contains("!macro NSIS_HOOK_POSTINSTALL"));
        assert!(hooks.contains("${FileExists}"));
        assert!(hooks.contains("RunAsUser"));
        assert!(hooks.contains("\"/R\""));
        assert_eq!(
            installer_launch_args(),
            vec!["/S".to_string(), "/UPDATE".to_string(), "/R".to_string()]
        );
    }
}
