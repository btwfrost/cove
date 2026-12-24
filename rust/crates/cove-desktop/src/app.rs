//! Tauri desktop shell for Cove: windows, local sign-in, IPC bridge, native
//! call popups, notifications, menus, permissions, splash and update staging.

use crate::{
    clean_desktop_notice, ensure_default_startup, failure_message, installer_file_name,
    installer_launch_args, is_cove_origin, is_http_url, log_update, login_startup_enabled,
    open_external, parse_session_cookie, parse_update_feed, permission_allowed, popup_position,
    prepare_forgot, prepare_reset, prepare_sign_in, prepare_two_factor, set_login_startup,
    slice_utf16, unix_ms, update_available, update_download_url, update_installer_file,
    verify_sha512_base64, DesktopConfig, SessionCookie, CALL_POPUP_HEIGHT, CALL_POPUP_HTML,
    CALL_POPUP_LIFETIME_MS, CALL_POPUP_WIDTH, COOKIE_NAME, LOGIN_HEIGHT, LOGIN_HTML,
    LOGIN_MIN_HEIGHT, LOGIN_MIN_WIDTH, LOGIN_WIDTH, MAIN_HEIGHT, MAIN_MIN_HEIGHT, MAIN_MIN_WIDTH,
    MAIN_WIDTH, MAX_CALL_POPUPS, SPLASH_HTML, SPLASH_MIN_MS, UPDATE_CHECK_MS, UPDATE_FEED,
};
use cookie::time::OffsetDateTime;
use cookie::{Cookie, SameSite};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::{NewWindowResponse, PermissionResponse};
use tauri::{Emitter, EventTarget, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_notification::NotificationExt;

#[derive(Clone)]
struct CallPopupEntry {
    id: String,
    tag: String,
    label: String,
}

/// Shared desktop state held by Tauri.
pub struct DesktopState {
    pub config: DesktopConfig,
    pub quitting: AtomicBool,
    pub main_ready: AtomicBool,
    pub switching_to_app: AtomicBool,
    pub allow_login_close: AtomicBool,
    splash_opened: Mutex<Option<Instant>>,
    popups: Mutex<Vec<CallPopupEntry>>,
    popup_seq: AtomicU64,
    notices: Mutex<HashMap<i32, String>>,
    next_notice_id: AtomicI32,
    staged_installer: Arc<Mutex<Option<PathBuf>>>,
    pub update_ready_version: Mutex<Option<String>>,
}

impl DesktopState {
    fn new(config: DesktopConfig, staged_installer: Arc<Mutex<Option<PathBuf>>>) -> Self {
        Self {
            config,
            quitting: AtomicBool::new(false),
            main_ready: AtomicBool::new(false),
            switching_to_app: AtomicBool::new(false),
            allow_login_close: AtomicBool::new(false),
            splash_opened: Mutex::new(None),
            popups: Mutex::new(Vec::new()),
            popup_seq: AtomicU64::new(0),
            notices: Mutex::new(HashMap::new()),
            next_notice_id: AtomicI32::new(1),
            staged_installer,
            update_ready_version: Mutex::new(None),
        }
    }
}

fn user_data_dir(app: &tauri::AppHandle) -> PathBuf {
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("com.cove.desktop"))
}

fn current_exe() -> PathBuf {
    std::env::current_exe().unwrap_or_default()
}

fn log_failure(app: &tauri::AppHandle, what: &str, error: &str) {
    log_update(&user_data_dir(app), &format!("{what}: {error}"));
}

/* ------------------------------------------------------------ injected bridges */

fn desktop_bridge_script(version: &str) -> String {
    let version = serde_json::to_string(version).unwrap_or_else(|_| "\"1.0.20\"".into());
    format!(
        r#"(function () {{
  'use strict';
  var internals = window.__TAURI_INTERNALS__;
  function invoke(cmd, args) {{
    try {{ return internals.invoke(cmd, args); }}
    catch (e) {{ return Promise.reject(e); }}
  }}
  function clean(value, max) {{
    if (value === undefined || value === null) return '';
    return String(value).replace(/\s+/g, ' ').trim().slice(0, max);
  }}
  Object.defineProperty(window, 'coveDesktop', {{
    value: {{
      version: {version},
      platform: 'windows',
      notify: function (notice) {{
        var payload = notice && typeof notice === 'object' ? notice : {{}};
        var kind = clean(payload.kind, 12) === 'call' ? 'call' : 'message';
        return invoke('cove_notify', {{ payload: {{
          id: clean(payload.id, 80),
          title: clean(payload.title, 120),
          body: clean(payload.body, 180),
          kind: kind,
          tag: clean(payload.tag, 80)
        }} }}).then(function (shown) {{ return shown === true; }}).catch(function () {{ return false; }});
      }},
      dismissCallNotice: function (tag) {{
        var wanted = clean(tag, 90);
        if (wanted) invoke('cove_dismiss_call_notice', {{ tag: wanted }}).catch(function () {{}});
      }},
      onNoticeClick: function (callback) {{
        if (typeof callback !== 'function') return function () {{}};
        var handler = internals.transformCallback(function (event) {{
          try {{ callback(String(event && event.payload !== undefined ? event.payload : '')); }}
          catch (e) {{}}
        }});
        var pending = invoke('plugin:event|listen', {{
          event: 'cove-notice-click', target: {{ kind: 'Any' }}, handler: handler
        }}).catch(function () {{ return null; }});
        return function () {{
          pending.then(function (id) {{
            if (id !== null && id !== undefined) {{
              invoke('plugin:event|unlisten', {{ event: 'cove-notice-click', eventId: id }}).catch(function () {{}});
            }}
          }});
        }};
      }}
    }}
  }});
}})();"#
    )
}

fn login_bridge_script(config: &DesktopConfig) -> String {
    let version = serde_json::to_string(config.version()).unwrap_or_else(|_| "\"1.0.20\"".into());
    let site = serde_json::to_string(&config.origin).unwrap_or_else(|_| "\"\"".into());
    format!(
        r#"(function () {{
  'use strict';
  var internals = window.__TAURI_INTERNALS__;
  function invoke(cmd, args) {{
    try {{ return internals.invoke(cmd, args); }}
    catch (e) {{ return Promise.reject(e); }}
  }}
  function text(value) {{ return value === undefined || value === null ? '' : String(value); }}
  Object.defineProperty(window, 'coveLogin', {{
    value: {{
      version: {version},
      siteOrigin: {site},
      signIn: function (p) {{
        p = p && typeof p === 'object' ? p : {{}};
        return invoke('cove_sign_in', {{ payload: {{
          username: text(p.username), password: text(p.password),
          turnstileToken: text(p.turnstileToken).slice(0, 4096)
        }} }});
      }},
      twoFactor: function (p) {{
        p = p && typeof p === 'object' ? p : {{}};
        return invoke('cove_two_factor', {{ payload: {{
          challenge: text(p.challenge), code: text(p.code)
        }} }});
      }},
      forgotPassword: function (identifier) {{
        return invoke('cove_forgot_password', {{ identifier: text(identifier) }});
      }},
      resetPassword: function (p) {{
        p = p && typeof p === 'object' ? p : {{}};
        return invoke('cove_reset_password', {{ payload: {{
          identifier: text(p.identifier), code: text(p.code), password: text(p.password)
        }} }});
      }},
      openBrowser: function () {{ return invoke('cove_open', {{ which: 'site' }}); }},
      openCreate: function () {{ return invoke('cove_open', {{ which: 'create' }}); }}
    }}
  }});
}})();"#
    )
}

fn popup_bridge_script(id: &str, title: &str, body: &str) -> String {
    let id = serde_json::to_string(id).unwrap_or_else(|_| "\"\"".into());
    let title = serde_json::to_string(title).unwrap_or_else(|_| "\"\"".into());
    let body = serde_json::to_string(body).unwrap_or_else(|_| "\"\"".into());
    format!(
        r#"(function () {{
  'use strict';
  var internals = window.__TAURI_INTERNALS__;
  var popupId = {id};
  function invoke(cmd, args) {{
    try {{ return internals.invoke(cmd, args); }}
    catch (e) {{ return Promise.reject(e); }}
  }}
  window.__COVE_CALL_POPUP = {{ id: popupId, title: {title}, body: {body} }};
  Object.defineProperty(window, 'coveCallPopup', {{
    value: {{
      open: function () {{ invoke('cove_call_popup_action', {{ popupId: popupId, action: 'open' }}).catch(function () {{}}); }},
      dismiss: function () {{ invoke('cove_call_popup_action', {{ popupId: popupId, action: 'dismiss' }}).catch(function () {{}}); }}
    }}
  }});
}})();"#
    )
}

/* -------------------------------------------------------------- window helpers */

fn permission_response(
    webview: &tauri::Webview,
    config: &DesktopConfig,
    kind: &str,
) -> PermissionResponse {
    let origin = webview
        .url()
        .map(|url| url.origin().ascii_serialization())
        .unwrap_or_default();
    if permission_allowed(is_cove_origin(&origin, &config.origin), kind) {
        PermissionResponse::Allow
    } else {
        PermissionResponse::Deny
    }
}

fn show_main_window_only(app: &tauri::AppHandle) {
    let config = app.state::<DesktopState>().config.clone();
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        return;
    }
    if let Err(error) = create_main_window(app, &config, true) {
        log_failure(app, "window failed", &error);
    }
}

fn create_main_window(
    app: &tauri::AppHandle,
    config: &DesktopConfig,
    show: bool,
) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("main") {
        if show {
            let _ = window.show();
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
        return Ok(());
    }
    let parsed = url::Url::parse(&config.app_url()).map_err(|error| error.to_string())?;
    let guard_config = config.clone();
    let popup_config = config.clone();
    let popup_handle = app.clone();
    let perm_config = config.clone();
    let script = desktop_bridge_script(config.version());
    let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(parsed))
        .title("Cove")
        .inner_size(MAIN_WIDTH, MAIN_HEIGHT)
        .min_inner_size(MAIN_MIN_WIDTH, MAIN_MIN_HEIGHT)
        .visible(show)
        .initialization_script(script)
        .on_navigation(move |url| {
            if guard_config.is_cove_url(url.as_str()) {
                true
            } else {
                if is_http_url(url.as_str()) {
                    open_external(url.as_str());
                }
                false
            }
        })
        .on_new_window(move |url, _features| {
            if popup_config.is_cove_url(url.as_str()) {
                if let Some(main) = popup_handle.get_webview_window("main") {
                    let _ = main.navigate(url);
                }
            } else if is_http_url(url.as_str()) {
                open_external(url.as_str());
            }
            NewWindowResponse::Deny
        })
        .on_permission_request(move |webview, kind| {
            permission_response(&webview, &perm_config, &kind.to_string())
        })
        .on_page_load(move |window, _payload| {
            let handle = window.app_handle();
            let state = handle.state::<DesktopState>();
            if state.switching_to_app.swap(false, Ordering::SeqCst) {
                let _ = window.show();
                let _ = window.set_focus();
                state.allow_login_close.store(true, Ordering::SeqCst);
                if let Some(login) = handle.get_webview_window("login") {
                    let _ = login.close();
                }
            }
        })
        .build()
        .map_err(|error| error.to_string())?;
    if let Ok(menu) = build_app_menu(app) {
        let _ = window.set_menu(menu);
    }
    if show {
        let _ = window.show();
        let _ = window.set_focus();
    }
    Ok(())
}

fn create_login_window(app: &tauri::AppHandle, config: &DesktopConfig) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("login") {
        let _ = window.show();
        let _ = window.set_focus();
        return Ok(());
    }
    let script = login_bridge_script(config);
    let window =
        WebviewWindowBuilder::new(app, "login", WebviewUrl::App(PathBuf::from(LOGIN_HTML)))
            .title("Cove")
            .inner_size(LOGIN_WIDTH, LOGIN_HEIGHT)
            .min_inner_size(LOGIN_MIN_WIDTH, LOGIN_MIN_HEIGHT)
            .center()
            .visible(true)
            .initialization_script(script)
            .on_navigation(|url| {
                let text = url.as_str();
                if text.starts_with("tauri://")
                    || text.starts_with("http://tauri.localhost")
                    || text.starts_with("https://tauri.localhost")
                    || text.starts_with("http://ipc.localhost")
                    || text.starts_with("https://ipc.localhost")
                {
                    true
                } else {
                    if is_http_url(text) {
                        open_external(text);
                    }
                    false
                }
            })
            .on_new_window(move |url, _features| {
                if is_http_url(url.as_str()) {
                    open_external(url.as_str());
                }
                NewWindowResponse::Deny
            })
            .on_permission_request(|_webview, _kind| PermissionResponse::Deny)
            .build()
            .map_err(|error| error.to_string())?;
    let _ = window.show();
    let _ = window.set_focus();
    Ok(())
}

fn create_splash(app: &tauri::AppHandle) -> Result<(), String> {
    if app.get_webview_window("splash").is_some() {
        return Ok(());
    }
    let window =
        WebviewWindowBuilder::new(app, "splash", WebviewUrl::App(PathBuf::from(SPLASH_HTML)))
            .title("Cove")
            .inner_size(460.0, 320.0)
            .resizable(false)
            .decorations(false)
            .transparent(true)
            .always_on_top(true)
            .skip_taskbar(true)
            .center()
            .visible(true)
            .build()
            .map_err(|error| error.to_string())?;
    app.state::<DesktopState>()
        .splash_opened
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .replace(Instant::now());
    let _ = window.show();
    Ok(())
}

fn schedule_splash_close(app: &tauri::AppHandle) {
    let opened = app
        .state::<DesktopState>()
        .splash_opened
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .to_owned();
    let Some(opened) = opened else {
        return;
    };
    let remaining = Duration::from_millis(SPLASH_MIN_MS).saturating_sub(opened.elapsed());
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(remaining).await;
        if let Some(splash) = handle.get_webview_window("splash") {
            let _ = splash.close();
        }
    });
}

/* ------------------------------------------------------------------- menus */

fn build_app_menu(app: &tauri::AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let updates = MenuItem::with_id(app, "updates", "Check for updates", true, None::<&str>)?;
    let startup = CheckMenuItem::with_id(
        app,
        "startup",
        "Start Cove when Windows starts",
        true,
        login_startup_enabled(),
        None::<&str>,
    )?;
    let version = MenuItem::with_id(
        app,
        "version",
        format!("Version {}", env!("CARGO_PKG_VERSION")),
        false,
        None::<&str>,
    )?;
    let sep_one = PredefinedMenuItem::separator(app)?;
    let support = MenuItem::with_id(app, "support", "Help and support", true, None::<&str>)?;
    let plans = MenuItem::with_id(app, "plans", "Plans and upgrade", true, None::<&str>)?;
    let donate = MenuItem::with_id(app, "donate", "Donate to Cove", true, None::<&str>)?;
    let sep_two = PredefinedMenuItem::separator(app)?;
    let site = MenuItem::with_id(
        app,
        "site",
        "Open covevoice.com in the browser",
        true,
        None::<&str>,
    )?;
    let sep_three = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "Quit Cove", true, None::<&str>)?;
    let submenu = Submenu::with_items(
        app,
        "Cove",
        true,
        &[
            &updates, &startup, &version, &sep_one, &support, &plans, &donate, &sep_two, &site,
            &sep_three, &quit,
        ],
    )?;
    Menu::with_items(app, &[&submenu])
}

fn build_tray_menu(app: &tauri::AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let open = MenuItem::with_id(app, "open", "Open Cove", true, None::<&str>)?;
    let updates = MenuItem::with_id(app, "updates", "Check for updates", true, None::<&str>)?;
    let sep_one = PredefinedMenuItem::separator(app)?;
    let startup = CheckMenuItem::with_id(
        app,
        "startup",
        "Start Cove when Windows starts",
        true,
        login_startup_enabled(),
        None::<&str>,
    )?;
    let sep_two = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "Quit Cove", true, None::<&str>)?;
    Menu::with_items(app, &[&open, &updates, &sep_one, &startup, &sep_two, &quit])
}

fn refresh_menus(app: &tauri::AppHandle) {
    if let Ok(menu) = build_app_menu(app) {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.set_menu(menu);
        }
    }
    if let Some(tray) = app.tray_by_id("cove-tray") {
        if let Ok(menu) = build_tray_menu(app) {
            let _ = tray.set_menu(Some(menu));
        }
    }
}

fn handle_menu_event(app: &tauri::AppHandle, id: &str) {
    let state = app.state::<DesktopState>();
    let config = state.config.clone();
    let user_data = user_data_dir(app);
    match id {
        "open" => show_main(app),
        "updates" => {
            let handle = app.clone();
            std::thread::spawn(move || check_updates_blocking(&handle, true));
        }
        "startup" => {
            let enabled = !login_startup_enabled();
            if set_login_startup(&current_exe(), &user_data, enabled) {
                refresh_menus(app);
            }
        }
        "support" => {
            open_external(&format!("{}/support", config.site));
        }
        "plans" => {
            open_external(&format!("{}/plans", config.site));
        }
        "donate" => {
            open_external(&format!("{}/donate", config.site));
        }
        "site" => {
            open_external(&config.site);
        }
        "quit" => {
            state.quitting.store(true, Ordering::SeqCst);
            app.exit(0);
        }
        _ => {}
    }
}

fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
    let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/icon.png"))?;
    let menu = build_tray_menu(app.handle())?;
    TrayIconBuilder::with_id("cove-tray")
        .icon(icon)
        .tooltip("Cove")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| handle_menu_event(app, event.id().as_ref()))
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

/* ----------------------------------------------------------- session + sign-in */

struct ApiReply {
    status: u16,
    json: Option<Value>,
    set_cookies: Vec<String>,
}

async fn api_request(
    config: &DesktopConfig,
    method: reqwest::Method,
    route: &str,
    body: Option<Value>,
    token: Option<&str>,
    timeout_ms: u64,
) -> Result<ApiReply, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(timeout_ms))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|error| error.to_string())?;
    let url = format!("{}{}", config.site, route);
    let mut request = client
        .request(method, url)
        .header("accept", "application/json")
        .header("origin", &config.origin)
        .header("referer", format!("{}/app", config.site))
        .header("user-agent", config.user_agent());
    if let Some(token) = token {
        request = request.header("cookie", format!("{COOKIE_NAME}={token}"));
    }
    if let Some(body) = body {
        request = request.json(&body);
    }
    let response = request.send().await.map_err(|error| error.to_string())?;
    let status = response.status().as_u16();
    let set_cookies = response
        .headers()
        .get_all("set-cookie")
        .iter()
        .filter_map(|value| value.to_str().ok().map(str::to_string))
        .collect();
    let text = response.text().await.map_err(|error| error.to_string())?;
    let json = if text.trim().is_empty() {
        None
    } else {
        serde_json::from_str::<Value>(&text).ok()
    };
    Ok(ApiReply {
        status,
        json,
        set_cookies,
    })
}

fn field_text(payload: Option<&Value>, key: &str) -> String {
    match payload.and_then(|value| value.get(key)) {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(text)) => text.clone(),
        Some(other) => other.to_string(),
    }
}

fn cookie_for_session(config: &DesktopConfig, parsed: &SessionCookie) -> Option<Cookie<'static>> {
    let host = url::Url::parse(&config.site).ok()?.host_str()?.to_string();
    let same_site = match parsed.same_site.as_str() {
        "strict" => SameSite::Strict,
        "none" => SameSite::None,
        _ => SameSite::Lax,
    };
    let seconds = parsed.expires_at_ms / 1000;
    let expires = OffsetDateTime::from_unix_timestamp(seconds)
        .unwrap_or_else(|_| OffsetDateTime::UNIX_EPOCH + cookie::time::Duration::days(30));
    let secure = parsed.secure || config.origin.starts_with("https://");
    Some(
        Cookie::build((parsed.name.clone(), parsed.value.clone()))
            .domain(host)
            .path("/")
            .secure(secure)
            .http_only(parsed.http_only)
            .same_site(same_site)
            .expires(expires)
            .build(),
    )
}

async fn store_session_cookie(
    app: &tauri::AppHandle,
    config: &DesktopConfig,
    set_cookies: &[String],
) -> Result<(), String> {
    let main = app
        .get_webview_window("main")
        .ok_or_else(|| "main window is missing".to_string())?;
    for raw in set_cookies {
        if let Some(parsed) = parse_session_cookie(raw, unix_ms()) {
            if let Some(cookie) = cookie_for_session(config, &parsed) {
                main.set_cookie(cookie).map_err(|error| error.to_string())?;
            }
        }
    }
    Ok(())
}

async fn remove_session_cookie(app: &tauri::AppHandle, config: &DesktopConfig, token: &str) {
    let Some(main) = app.get_webview_window("main") else {
        return;
    };
    if let Some(host) = url::Url::parse(&config.site)
        .ok()
        .and_then(|url| url.host_str().map(str::to_string))
    {
        let cookie = Cookie::build((COOKIE_NAME, token.to_string()))
            .domain(host)
            .path("/")
            .build();
        let _ = main.delete_cookie(cookie);
    }
}

async fn session_state(app: &tauri::AppHandle, config: &DesktopConfig) -> String {
    let Some(main) = app.get_webview_window("main") else {
        return "missing".to_string();
    };
    let Ok(site_url) = url::Url::parse(&format!("{}/", config.site)) else {
        return "missing".to_string();
    };
    let mut cookies = Vec::new();
    for attempt in 0..5 {
        match main.cookies_for_url(site_url.clone()) {
            Ok(list) => {
                cookies = list;
                break;
            }
            Err(_) if attempt < 4 => {
                tokio::time::sleep(Duration::from_millis(150)).await;
            }
            Err(_) => break,
        }
    }
    let token = cookies
        .iter()
        .find(|cookie| cookie.name() == COOKIE_NAME)
        .map(|cookie| cookie.value().to_string())
        .unwrap_or_default();
    if token.is_empty() {
        return "missing".to_string();
    }
    match api_request(
        config,
        reqwest::Method::GET,
        "/api/me",
        None,
        Some(&token),
        8_000,
    )
    .await
    {
        Ok(reply) if reply.status == 200 => "live".to_string(),
        Ok(reply) if reply.status == 401 => {
            remove_session_cookie(app, config, &token).await;
            "missing".to_string()
        }
        Ok(_) | Err(_) => "offline".to_string(),
    }
}

fn finish_sign_in(app: &tauri::AppHandle) {
    let state = app.state::<DesktopState>();
    if state.switching_to_app.swap(true, Ordering::SeqCst) {
        return;
    }
    state.main_ready.store(true, Ordering::SeqCst);
    let config = state.config.clone();
    let handle = app.clone();
    if app.get_webview_window("main").is_none() {
        if let Err(error) = create_main_window(app, &config, false) {
            log_failure(app, "window failed", &error);
            state.switching_to_app.store(false, Ordering::SeqCst);
            return;
        }
    }
    tauri::async_runtime::spawn(async move {
        if let Some(main) = handle.get_webview_window("main") {
            if let Ok(url) = url::Url::parse(&config.app_url()) {
                let _ = main.navigate(url);
            }
        }
        // If the app page never finishes loading, release the sign-in window.
        tokio::time::sleep(Duration::from_millis(12_000)).await;
        let state = handle.state::<DesktopState>();
        if state.switching_to_app.swap(false, Ordering::SeqCst) {
            state.allow_login_close.store(true, Ordering::SeqCst);
            if let Some(login) = handle.get_webview_window("login") {
                let _ = login.close();
            }
            if let Some(main) = handle.get_webview_window("main") {
                let _ = main.show();
                let _ = main.set_focus();
                schedule_splash_close(&handle);
            }
        }
    });
}

async fn startup_window_flow(app: tauri::AppHandle, hidden: bool) {
    let config = app.state::<DesktopState>().config.clone();
    // WebView2 loads the persisted cookie jar shortly after the window opens.
    tokio::time::sleep(Duration::from_millis(200)).await;
    let session = session_state(&app, &config).await;
    match session.as_str() {
        "live" => {
            app.state::<DesktopState>()
                .main_ready
                .store(true, Ordering::SeqCst);
            if !hidden {
                show_main_window_only(&app);
                schedule_splash_close(&app);
            }
        }
        "offline" if hidden => {
            app.state::<DesktopState>()
                .main_ready
                .store(true, Ordering::SeqCst);
        }
        _ if hidden => {}
        _ => {
            if let Err(error) = create_login_window(&app, &config) {
                log_failure(&app, "sign-in window failed", &error);
            }
            schedule_splash_close(&app);
        }
    }
}

fn show_main(app: &tauri::AppHandle) {
    let state = app.state::<DesktopState>();
    if !state.main_ready.load(Ordering::SeqCst) && !state.config.options.smoke {
        if let Some(login) = app.get_webview_window("login") {
            let _ = login.show();
            let _ = login.set_focus();
            return;
        }
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            startup_window_flow(handle, false).await;
        });
        return;
    }
    show_main_window_only(app);
}

/* --------------------------------------------------------------- auth commands */

#[tauri::command]
async fn cove_sign_in(
    app: tauri::AppHandle,
    window: WebviewWindow,
    payload: Option<Value>,
) -> Value {
    if window.label() != "login" {
        return json!({ "error": "Not allowed." });
    }
    let config = app.state::<DesktopState>().config.clone();
    let username = field_text(payload.as_ref(), "username");
    let password = field_text(payload.as_ref(), "password");
    let turnstile = field_text(payload.as_ref(), "turnstileToken");
    let request = match prepare_sign_in(&username, &password, &turnstile) {
        Ok(request) => request,
        Err(error) => return json!({ "error": error }),
    };
    let body = json!({
        "username": request.username,
        "password": request.password,
        "turnstileToken": request.turnstile_token,
    });
    match api_request(
        &config,
        reqwest::Method::POST,
        "/api/auth/login",
        Some(body),
        None,
        20_000,
    )
    .await
    {
        Err(error) => {
            log_failure(&app, "sign-in failed", &error);
            json!({ "error": "The app could not reach Cove. Check your connection." })
        }
        Ok(reply) => {
            let json_body = reply.json.as_ref();
            if reply.status == 200 && json_body.and_then(|value| value.get("user")).is_some() {
                if let Err(error) = store_session_cookie(&app, &config, &reply.set_cookies).await {
                    log_failure(&app, "sign-in failed", &error);
                    return json!({ "error": "The app could not reach Cove. Check your connection." });
                }
                finish_sign_in(&app);
                return json!({ "ok": true });
            }
            if reply.status == 200 && json_body.and_then(|value| value.get("twoFactor")).is_some() {
                if let Some(challenge) = json_body.and_then(|value| value.get("challenge")) {
                    let challenge = match challenge {
                        Value::String(text) => text.clone(),
                        other => other.to_string(),
                    };
                    if !challenge.is_empty() {
                        return json!({ "twoFactor": true, "challenge": challenge });
                    }
                }
            }
            if reply.status == 200
                && json_body
                    .and_then(|value| value.get("verifyEmail"))
                    .is_some()
            {
                return json!({
                    "verifyEmail": true,
                    "error": "This email is not verified yet. Open covevoice.com in a browser, finish the code, then sign in here again."
                });
            }
            let server_error = json_body
                .and_then(|value| value.get("error"))
                .and_then(|value| value.as_str());
            json!({ "error": failure_message(reply.status, server_error) })
        }
    }
}

#[tauri::command]
async fn cove_two_factor(
    app: tauri::AppHandle,
    window: WebviewWindow,
    payload: Option<Value>,
) -> Value {
    if window.label() != "login" {
        return json!({ "error": "Not allowed." });
    }
    let config = app.state::<DesktopState>().config.clone();
    let challenge = field_text(payload.as_ref(), "challenge");
    let code = field_text(payload.as_ref(), "code");
    let request = match prepare_two_factor(&challenge, &code) {
        Ok(request) => request,
        Err(error) => return json!({ "error": error }),
    };
    let body = json!({ "challenge": request.challenge, "code": request.code });
    match api_request(
        &config,
        reqwest::Method::POST,
        "/api/auth/2fa",
        Some(body),
        None,
        20_000,
    )
    .await
    {
        Err(error) => {
            log_failure(&app, "two-factor failed", &error);
            json!({ "error": "The app could not reach Cove. Check your connection." })
        }
        Ok(reply) => {
            let json_body = reply.json.as_ref();
            if reply.status == 200 && json_body.and_then(|value| value.get("user")).is_some() {
                if let Err(error) = store_session_cookie(&app, &config, &reply.set_cookies).await {
                    log_failure(&app, "two-factor failed", &error);
                    return json!({ "error": "The app could not reach Cove. Check your connection." });
                }
                finish_sign_in(&app);
                return json!({ "ok": true });
            }
            let server_error = json_body
                .and_then(|value| value.get("error"))
                .and_then(|value| value.as_str());
            let message = failure_message(reply.status, server_error);
            if reply.status == 401 && message.to_ascii_lowercase().contains("expired") {
                return json!({ "expired": true, "error": message });
            }
            json!({ "error": message })
        }
    }
}

#[tauri::command]
async fn cove_forgot_password(app: tauri::AppHandle, identifier: String) -> Value {
    let config = app.state::<DesktopState>().config.clone();
    let name = match prepare_forgot(&identifier) {
        Ok(name) => name,
        Err(error) => return json!({ "error": error }),
    };
    match api_request(
        &config,
        reqwest::Method::POST,
        "/api/auth/forgot-password",
        Some(json!({ "identifier": name })),
        None,
        25_000,
    )
    .await
    {
        Err(error) => {
            log_failure(&app, "password reset request failed", &error);
            json!({ "error": "The app could not reach Cove. Check your connection." })
        }
        Ok(reply) => {
            let json_body = reply.json.as_ref();
            if reply.status == 200
                && json_body
                    .and_then(|value| value.get("ok"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
            {
                let message = json_body
                    .and_then(|value| value.get("message"))
                    .and_then(Value::as_str)
                    .filter(|text| !text.is_empty())
                    .unwrap_or("If that account has a verified email, a reset code is on its way.");
                return json!({ "ok": true, "message": message });
            }
            let server_error = json_body
                .and_then(|value| value.get("error"))
                .and_then(Value::as_str);
            json!({ "error": failure_message(reply.status, server_error) })
        }
    }
}

#[tauri::command]
async fn cove_reset_password(app: tauri::AppHandle, payload: Option<Value>) -> Value {
    let config = app.state::<DesktopState>().config.clone();
    let identifier = field_text(payload.as_ref(), "identifier");
    let code = field_text(payload.as_ref(), "code");
    let password = field_text(payload.as_ref(), "password");
    let request = match prepare_reset(&identifier, &code, &password) {
        Ok(request) => request,
        Err(error) => return json!({ "error": error }),
    };
    let body = json!({
        "identifier": request.identifier,
        "code": request.code,
        "password": request.password,
    });
    match api_request(
        &config,
        reqwest::Method::POST,
        "/api/auth/reset-password",
        Some(body),
        None,
        25_000,
    )
    .await
    {
        Err(error) => {
            log_failure(&app, "password reset failed", &error);
            json!({ "error": "The app could not reach Cove. Check your connection." })
        }
        Ok(reply) => {
            let json_body = reply.json.as_ref();
            if reply.status == 200
                && json_body
                    .and_then(|value| value.get("ok"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
            {
                let message = json_body
                    .and_then(|value| value.get("message"))
                    .and_then(Value::as_str)
                    .filter(|text| !text.is_empty())
                    .unwrap_or("Your password is changed.");
                return json!({ "ok": true, "message": message });
            }
            let server_error = json_body
                .and_then(|value| value.get("error"))
                .and_then(Value::as_str);
            json!({ "error": failure_message(reply.status, server_error) })
        }
    }
}

#[tauri::command]
async fn cove_open(app: tauri::AppHandle, which: String) -> bool {
    let config = app.state::<DesktopState>().config.clone();
    if which == "create" {
        open_external(&format!("{}/app", config.site));
    } else {
        open_external(&config.site);
    }
    true
}

/* -------------------------------------------------------------- call popups */

fn layout_call_popups(app: &tauri::AppHandle) {
    let entries = app
        .state::<DesktopState>()
        .popups
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone();
    if entries.is_empty() {
        return;
    }
    let monitor = app
        .get_webview_window("main")
        .and_then(|window| window.primary_monitor().ok().flatten());
    let (position, size) = match monitor {
        Some(monitor) => {
            let scale = monitor.scale_factor();
            let position = monitor.position().to_logical::<f64>(scale);
            let size = monitor.size().to_logical::<f64>(scale);
            ((position.x, position.y), (size.width, size.height))
        }
        None => ((0.0, 0.0), (1280.0, 820.0)),
    };
    for (slot, entry) in entries.iter().enumerate() {
        if let Some(window) = app.get_webview_window(&entry.label) {
            let (x, y) = popup_position(position, size, slot);
            let _ = window.set_position(tauri::LogicalPosition::new(x, y));
        }
    }
}

fn close_popup_by_id(app: &tauri::AppHandle, id: &str) {
    let label = {
        let state = app.state::<DesktopState>();
        let mut popups = state
            .popups
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(index) = popups.iter().position(|entry| entry.id == id) else {
            return;
        };
        let entry = popups.remove(index);
        entry.label
    };
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.close();
    }
    layout_call_popups(app);
}

fn show_call_popup(app: &tauri::AppHandle, id: &str, tag: &str, title: &str, body: &str) -> bool {
    if title.is_empty() {
        return false;
    }
    let state = app.state::<DesktopState>();
    let mut oldest_label: Option<String> = None;
    let label = {
        let mut popups = state
            .popups
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if popups.iter().any(|entry| entry.id == id) {
            return true;
        }
        if popups.len() >= MAX_CALL_POPUPS {
            oldest_label = Some(popups.remove(0).label);
        }
        let seq = state.popup_seq.fetch_add(1, Ordering::SeqCst) + 1;
        let label = format!("call-popup-{seq}");
        popups.push(CallPopupEntry {
            id: id.to_string(),
            tag: tag.to_string(),
            label: label.clone(),
        });
        label
    };
    if let Some(old) = oldest_label {
        if let Some(window) = app.get_webview_window(&old) {
            let _ = window.close();
        }
    }
    let script = popup_bridge_script(id, title, body);
    let built =
        WebviewWindowBuilder::new(app, &label, WebviewUrl::App(PathBuf::from(CALL_POPUP_HTML)))
            .title("Cove call")
            .inner_size(CALL_POPUP_WIDTH, CALL_POPUP_HEIGHT)
            .resizable(false)
            .decorations(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .visible(true)
            .focused(false)
            .initialization_script(script)
            .build();
    if let Err(error) = built {
        log_failure(app, "call popup failed", &error.to_string());
        state
            .popups
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .retain(|entry| entry.label != label);
        layout_call_popups(app);
        return false;
    }
    layout_call_popups(app);
    let handle = app.clone();
    let popup_id = id.to_string();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(CALL_POPUP_LIFETIME_MS)).await;
        close_popup_by_id(&handle, &popup_id);
    });
    true
}

fn register_notification_actions(app: &tauri::AppHandle) {
    let handle = app.clone();
    let _ = app.notification().on_action(move |performed| {
        if performed.action_id() != "tap" {
            return;
        }
        let notice_id = performed
            .notification()
            .map(|notification| notification.id())
            .and_then(|numeric| {
                handle
                    .state::<DesktopState>()
                    .notices
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .get(&numeric)
                    .cloned()
            });
        show_main(&handle);
        if let Some(notice_id) = notice_id {
            if !notice_id.is_empty() {
                let _ = handle.emit_to(
                    EventTarget::webview_window("main"),
                    "cove-notice-click",
                    notice_id,
                );
            }
        }
    });
}

#[tauri::command]
async fn cove_notify(app: tauri::AppHandle, window: WebviewWindow, payload: Option<Value>) -> bool {
    if window.label() != "main" {
        return false;
    }
    let Some(notice) = clean_desktop_notice(payload.as_ref().unwrap_or(&Value::Null)) else {
        return false;
    };
    if notice.is_call() {
        return show_call_popup(&app, &notice.id, &notice.tag, &notice.title, &notice.body);
    }
    let state = app.state::<DesktopState>();
    let numeric = state.next_notice_id.fetch_add(1, Ordering::SeqCst).max(1);
    state
        .notices
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(numeric, notice.id.clone());
    match app
        .notification()
        .builder()
        .title(notice.title)
        .body(notice.body)
        .id(numeric)
        .show()
    {
        Ok(()) => true,
        Err(error) => {
            log_failure(&app, "notice failed", &error.to_string());
            false
        }
    }
}

#[tauri::command]
async fn cove_dismiss_call_notice(
    app: tauri::AppHandle,
    window: WebviewWindow,
    tag: String,
) -> bool {
    if window.label() != "main" {
        return false;
    }
    let wanted = slice_utf16(&tag, 90);
    if wanted.is_empty() {
        return false;
    }
    let labels: Vec<String> = {
        let state = app.state::<DesktopState>();
        let mut popups = state
            .popups
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut labels = Vec::new();
        popups.retain(|entry| {
            if !entry.tag.is_empty() && entry.tag == wanted {
                labels.push(entry.label.clone());
                false
            } else {
                true
            }
        });
        labels
    };
    for label in &labels {
        if let Some(window) = app.get_webview_window(label) {
            let _ = window.close();
        }
    }
    layout_call_popups(&app);
    !labels.is_empty()
}

#[tauri::command]
async fn cove_call_popup_action(
    app: tauri::AppHandle,
    window: WebviewWindow,
    popup_id: String,
    action: String,
) -> bool {
    let entry = {
        let state = app.state::<DesktopState>();
        let popups = state
            .popups
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        popups
            .iter()
            .find(|entry| entry.id == popup_id && entry.label == window.label())
            .cloned()
    };
    let Some(entry) = entry else {
        return false;
    };
    close_popup_by_id(&app, &entry.id);
    if action == "open" {
        show_main(&app);
        let _ = app.emit_to(
            EventTarget::webview_window("main"),
            "cove-notice-click",
            entry.id,
        );
    }
    true
}

/* --------------------------------------------------------------- updates */

fn show_dialog(
    app: &tauri::AppHandle,
    kind: MessageDialogKind,
    title: &str,
    message: &str,
    buttons: MessageDialogButtons,
) -> bool {
    app.dialog()
        .message(message)
        .title(title)
        .kind(kind)
        .buttons(buttons)
        .blocking_show()
}

fn launch_installer(path: &Path) {
    let mut command = std::process::Command::new(path);
    command.args(installer_launch_args());
    if let Err(error) = command.spawn() {
        eprintln!("Cove installer could not start: {error}");
    }
}

fn restart_to_update(app: &tauri::AppHandle) {
    let state = app.state::<DesktopState>();
    let path = state
        .staged_installer
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .take();
    if let Some(path) = path {
        launch_installer(&path);
        state.quitting.store(true, Ordering::SeqCst);
        app.exit(0);
    }
}

fn check_updates_blocking(app: &tauri::AppHandle, manual: bool) {
    let user_data = user_data_dir(app);
    let config = app.state::<DesktopState>().config.clone();
    log_update(&user_data, "checking");
    let client = match reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
    {
        Ok(client) => client,
        Err(error) => {
            log_update(&user_data, &format!("error: {error}"));
            if manual {
                show_dialog(
                    app,
                    MessageDialogKind::Warning,
                    "Cove update",
                    "Could not check for updates. The app still works. It tries again the next time you open it or in an hour.",
                    MessageDialogButtons::Ok,
                );
            }
            return;
        }
    };
    let feed_url = format!("{UPDATE_FEED}latest.yml");
    let text = match client.get(&feed_url).send().and_then(|reply| reply.text()) {
        Ok(text) => text,
        Err(error) => {
            log_update(&user_data, &format!("error: {error}"));
            if manual {
                show_dialog(
                    app,
                    MessageDialogKind::Warning,
                    "Cove update",
                    "Could not check for updates. The app still works. It tries again the next time you open it or in an hour.",
                    MessageDialogButtons::Ok,
                );
            }
            return;
        }
    };
    let Some(feed) = parse_update_feed(&text) else {
        log_update(&user_data, "error: update feed has no version");
        if manual {
            show_dialog(
                app,
                MessageDialogKind::Warning,
                "Cove update",
                "Could not check for updates. The app still works. It tries again the next time you open it or in an hour.",
                MessageDialogButtons::Ok,
            );
        }
        return;
    };
    let current = config.version();
    if !update_available(current, &feed.version) {
        log_update(&user_data, "current");
        if manual {
            show_dialog(
                app,
                MessageDialogKind::Info,
                "Cove update",
                &format!("Cove {current} is the newest version."),
                MessageDialogButtons::Ok,
            );
        }
        return;
    }
    log_update(&user_data, &format!("found {}", feed.version));
    if manual {
        show_dialog(
            app,
            MessageDialogKind::Info,
            "Cove update",
            &format!(
                "Cove {} is downloading. It installs when you restart Cove, or when you close it.",
                feed.version
            ),
            MessageDialogButtons::Ok,
        );
    }
    let Some(file) = update_installer_file(&feed).cloned() else {
        log_update(&user_data, "error: update feed has no installer");
        return;
    };
    let url = update_download_url(UPDATE_FEED, &file.url);
    let name = installer_file_name(&url);
    let dir = user_data.join("updates");
    if let Err(error) = std::fs::create_dir_all(&dir) {
        log_update(&user_data, &format!("error: {error}"));
        return;
    }
    let target = dir.join(&name);
    log_update(&user_data, "downloading 0%");
    let download_client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(600))
        .build();
    let bytes = match download_client
        .and_then(|client| client.get(&url).send().and_then(|reply| reply.bytes()))
    {
        Ok(bytes) => bytes,
        Err(error) => {
            log_update(&user_data, &format!("error: {error}"));
            return;
        }
    };
    log_update(&user_data, "downloading 100%");
    if let Some(expected) = file.sha512.as_deref() {
        if !verify_sha512_base64(&bytes, expected) {
            log_update(&user_data, "error: update checksum did not match");
            return;
        }
    }
    let part = target.with_extension("exe.part");
    if let Err(error) = std::fs::write(&part, &bytes).and_then(|_| std::fs::rename(&part, &target))
    {
        log_update(&user_data, &format!("error: {error}"));
        return;
    }
    log_update(&user_data, &format!("downloaded {}", feed.version));
    {
        let state = app.state::<DesktopState>();
        *state
            .staged_installer
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(target.clone());
        *state
            .update_ready_version
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(feed.version.clone());
    }
    refresh_menus(app);
    let choice = show_dialog(
        app,
        MessageDialogKind::Info,
        "Cove update ready",
        &format!(
            "Cove {} is ready. Restart Cove to use it. Your account and messages stay on the server.",
            feed.version
        ),
        MessageDialogButtons::OkCancelCustom("Restart now".to_string(), "Later".to_string()),
    );
    if choice {
        restart_to_update(app);
    }
}

/// Starts the Tauri application.
pub fn run() {
    let config = DesktopConfig::from_env();
    let smoke = config.options.smoke;
    let startup_hidden = config.options.hidden;
    let managed_config = config.clone();
    let staged_installer: Arc<Mutex<Option<PathBuf>>> = Arc::new(Mutex::new(None));
    let staged_for_state = staged_installer.clone();
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main(app);
        }))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            cove_notify,
            cove_dismiss_call_notice,
            cove_call_popup_action,
            cove_open,
            cove_sign_in,
            cove_two_factor,
            cove_forgot_password,
            cove_reset_password
        ])
        .manage(DesktopState::new(managed_config, staged_for_state))
        .on_menu_event(|app, event| handle_menu_event(app, event.id().as_ref()))
        .setup(move |app| {
            let handle = app.handle().clone();
            if !smoke && !startup_hidden {
                ensure_default_startup(&current_exe(), &user_data_dir(&handle));
            }
            setup_tray(app)?;
            register_notification_actions(&handle);
            if !smoke && !startup_hidden {
                if let Err(error) = create_splash(&handle) {
                    log_failure(&handle, "splash failed", &error);
                }
            }
            create_main_window(&handle, &config, false).map_err(std::io::Error::other)?;
            let startup_handle = handle.clone();
            tauri::async_runtime::spawn(async move {
                startup_window_flow(startup_handle, startup_hidden).await;
            });
            if smoke {
                let smoke_handle = handle.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(1_500)).await;
                    smoke_handle.exit(0);
                });
            } else {
                let update_handle = handle.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(15)).await;
                    loop {
                        let check_handle = update_handle.clone();
                        std::thread::spawn(move || check_updates_blocking(&check_handle, false));
                        tokio::time::sleep(Duration::from_millis(UPDATE_CHECK_MS)).await;
                    }
                });
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            let label = window.label().to_string();
            let app = window.app_handle();
            match event {
                tauri::WindowEvent::CloseRequested { api, .. } if label == "main" => {
                    let state = app.state::<DesktopState>();
                    if !state.quitting.load(Ordering::SeqCst)
                        && !state.config.options.smoke
                        && app.tray_by_id("cove-tray").is_some()
                    {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
                tauri::WindowEvent::CloseRequested { .. } if label == "login" => {
                    let state = app.state::<DesktopState>();
                    let allowed = state.allow_login_close.swap(false, Ordering::SeqCst);
                    if !allowed
                        && !state.quitting.load(Ordering::SeqCst)
                        && !state.config.options.smoke
                    {
                        state.quitting.store(true, Ordering::SeqCst);
                        app.exit(0);
                    }
                }
                tauri::WindowEvent::Destroyed if label.starts_with("call-popup-") => {
                    let state = app.state::<DesktopState>();
                    state
                        .popups
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                        .retain(|entry| entry.label != label);
                    layout_call_popups(app);
                }
                _ => {}
            }
        })
        .run(tauri::generate_context!());
    match app {
        Ok(()) => {
            let staged = staged_installer
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .take();
            if let Some(path) = staged {
                launch_installer(&path);
            }
        }
        Err(error) => {
            eprintln!("Cove desktop stopped with an error: {error}");
            std::process::exit(1);
        }
    }
}
