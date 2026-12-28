//! Tauri desktop shell for Cove: windows, local sign-in, IPC bridge, native
//! call popups, notifications, menus, permissions, splash and update staging.

use crate::{
    center_window_in_work_area, clean_desktop_notice, ensure_default_startup, failure_message,
    fit_window_to_work_area, installer_launch_args, is_cove_origin, is_http_url, log_update,
    login_startup_enabled, open_external, parse_session_cookie, permission_allowed, plan_update,
    popup_position, prepare_forgot, prepare_reset, prepare_sign_in, prepare_two_factor,
    set_login_startup, slice_utf16, stage_verified_update, unix_ms, update_feed_base,
    DesktopConfig, SessionCookie, UpdatePlan, CALL_POPUP_HEIGHT, CALL_POPUP_HTML,
    CALL_POPUP_LIFETIME_MS, CALL_POPUP_WIDTH, COOKIE_NAME, LOGIN_HEIGHT, LOGIN_HTML,
    LOGIN_MIN_HEIGHT, LOGIN_MIN_WIDTH, LOGIN_WIDTH, MAIN_HEIGHT, MAIN_MIN_HEIGHT, MAIN_MIN_WIDTH,
    MAIN_WIDTH, MAX_CALL_POPUPS, SPLASH_HTML, SPLASH_MIN_MS, UPDATE_CHECK_MS, UPDATE_PUBLIC_KEY,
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
use tauri::utils::config::BackgroundThrottlingPolicy;
use tauri::webview::{NewWindowResponse, PageLoadEvent, PermissionResponse};
use tauri::{Emitter, EventTarget, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_notification::NotificationExt;

#[derive(Clone)]
struct CallPopupEntry {
    id: String,
    tag: String,
    label: String,
}

struct StagedUpdate {
    path: PathBuf,
    version: String,
}

/// Shared desktop state held by Tauri.
pub struct DesktopState {
    pub config: DesktopConfig,
    pub quitting: AtomicBool,
    pub main_ready: AtomicBool,
    pub switching_to_app: AtomicBool,
    pub allow_login_close: AtomicBool,
    pub main_loaded: AtomicBool,
    main_show_pending: AtomicBool,
    login_show_pending: AtomicBool,
    smoke_scheduled: AtomicBool,
    last_tray_show: Mutex<Option<Instant>>,
    last_update_check: AtomicU64,
    pending_notice_clicks: Mutex<Vec<String>>,
    pending_notice_actions: Mutex<Vec<(String, String)>>,
    splash_opened: Mutex<Option<Instant>>,
    popups: Mutex<Vec<CallPopupEntry>>,
    popup_closes: Mutex<HashMap<String, bool>>,
    popup_seq: AtomicU64,
    notices: Mutex<HashMap<i32, String>>,
    next_notice_id: AtomicI32,
    staged_update: Arc<Mutex<Option<StagedUpdate>>>,
}

impl DesktopState {
    fn new(config: DesktopConfig, staged_update: Arc<Mutex<Option<StagedUpdate>>>) -> Self {
        Self {
            config,
            quitting: AtomicBool::new(false),
            main_ready: AtomicBool::new(false),
            switching_to_app: AtomicBool::new(false),
            allow_login_close: AtomicBool::new(false),
            main_loaded: AtomicBool::new(false),
            main_show_pending: AtomicBool::new(false),
            login_show_pending: AtomicBool::new(false),
            smoke_scheduled: AtomicBool::new(false),
            last_tray_show: Mutex::new(None),
            last_update_check: AtomicU64::new(0),
            pending_notice_clicks: Mutex::new(Vec::new()),
            pending_notice_actions: Mutex::new(Vec::new()),
            splash_opened: Mutex::new(None),
            popups: Mutex::new(Vec::new()),
            popup_closes: Mutex::new(HashMap::new()),
            popup_seq: AtomicU64::new(0),
            notices: Mutex::new(HashMap::new()),
            next_notice_id: AtomicI32::new(1),
            staged_update,
        }
    }
}

fn user_data_dir(app: &tauri::AppHandle) -> PathBuf {
    if let Ok(value) = std::env::var("COVE_USER_DATA_DIR") {
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("com.cove.desktop.rust"))
}

fn current_exe() -> PathBuf {
    std::env::current_exe().unwrap_or_default()
}

fn packaged() -> bool {
    // Electron `app.isPackaged`: true only for an installed/bundled build.
    !tauri::is_dev()
}

fn log_event(app: &tauri::AppHandle, message: &str) {
    log_update(&user_data_dir(app), message);
    let state = app.try_state::<DesktopState>();
    if let Some(state) = state {
        if state.config.options.smoke || state.config.options.smoke_alert() {
            println!("[cove] {message}");
        }
    }
}

fn log_failure(app: &tauri::AppHandle, what: &str, error: &str) {
    log_event(app, &format!("{what}: {error}"));
}

/* ------------------------------------------------------------ injected bridges */

fn desktop_bridge_script(version: &str) -> String {
    let version = serde_json::to_string(version)
        .unwrap_or_else(|_| format!("\"{}\"", env!("CARGO_PKG_VERSION")));
    format!(
        r#"(function () {{
  'use strict';
  function tauri() {{ return window.__TAURI_INTERNALS__ || (window.__TAURI__ && window.__TAURI__.core) || null; }}
  function invoke(cmd, args) {{
    try {{
      var api = tauri();
      if (!api) return Promise.reject(new Error('IPC is not ready'));
      return api.invoke(cmd, args);
    }}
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
      ringsCalls: true,
      updateState: function () {{
        return invoke('cove_update_state').then(function (state) {{
          if (!state || typeof state !== 'object') return {{ ready: false, version: null }};
          return {{ ready: state.ready === true, version: typeof state.version === 'string' ? state.version : null }};
        }}).catch(function () {{ return {{ ready: false, version: null }}; }});
      }},
      restartToUpdate: function () {{
        return invoke('cove_restart_update').then(function (ok) {{ return ok === true; }}).catch(function () {{ return false; }});
      }},
      setTrayIcon: function (theme) {{
        return invoke('cove_set_tray_icon', {{ theme: clean(theme, 24) }}).then(function (ok) {{ return ok === true; }}).catch(function () {{ return false; }});
      }},
      onUpdateReady: function (callback) {{
        if (typeof callback !== 'function') return function () {{}};
        var api = tauri();
        if (!api || typeof api.transformCallback !== 'function') return function () {{}};
        var handler = api.transformCallback(function (event) {{
          try {{ callback(String(event && event.payload !== undefined ? event.payload : '')); }}
          catch (e) {{}}
        }});
        var pending = invoke('plugin:event|listen', {{ event: 'cove-update-ready', target: {{ kind: 'Any' }}, handler: handler }}).catch(function () {{ return null; }});
        return function () {{
          pending.then(function (id) {{
            if (id !== null && id !== undefined) invoke('plugin:event|unlisten', {{ event: 'cove-update-ready', eventId: id }}).catch(function () {{}});
          }});
        }};
      }},
      onShowUpdate: function (callback) {{
        if (typeof callback !== 'function') return function () {{}};
        var api = tauri();
        if (!api || typeof api.transformCallback !== 'function') return function () {{}};
        var handler = api.transformCallback(function () {{
          try {{ callback(); }} catch (e) {{}}
        }});
        var pending = invoke('plugin:event|listen', {{ event: 'cove-show-update', target: {{ kind: 'Any' }}, handler: handler }}).catch(function () {{ return null; }});
        return function () {{
          pending.then(function (id) {{
            if (id !== null && id !== undefined) invoke('plugin:event|unlisten', {{ event: 'cove-show-update', eventId: id }}).catch(function () {{}});
          }});
        }};
      }},
      notify: function (notice) {{
        var payload = notice && typeof notice === 'object' ? notice : {{}};
        var kind = clean(payload.kind, 12) === 'call' ? 'call' : 'message';
        return invoke('cove_notify', {{ payload: {{
          id: clean(payload.id, 80),
          title: clean(payload.title, 120),
          body: clean(payload.body, 180),
          kind: kind,
          tag: clean(payload.tag, 80),
          ring: payload.ring !== false
        }} }}).then(function (shown) {{ return shown === true; }}).catch(function () {{ return false; }});
      }},
      dismissCallNotice: function (tag) {{
        var wanted = clean(tag, 90);
        if (wanted) invoke('cove_dismiss_call_notice', {{ tag: wanted }}).catch(function () {{}});
      }},
      onNoticeClick: function (callback) {{
        if (typeof callback !== 'function') return function () {{}};
        var api = tauri();
        if (!api || typeof api.transformCallback !== 'function') return function () {{}};
        var handler = api.transformCallback(function (event) {{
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
      }},
      onNoticeAction: function (callback) {{
        if (typeof callback !== 'function') return function () {{}};
        var api = tauri();
        if (!api || typeof api.transformCallback !== 'function') return function () {{}};
        var handler = api.transformCallback(function (event) {{
          var payload = event && event.payload !== undefined ? event.payload : {{}};
          try {{ callback(String(payload.id !== undefined ? payload.id : ''), String(payload.action !== undefined ? payload.action : '')); }}
          catch (e) {{}}
        }});
        var pending = invoke('plugin:event|listen', {{
          event: 'cove-notice-action', target: {{ kind: 'Any' }}, handler: handler
        }}).catch(function () {{ return null; }});
        return function () {{
          pending.then(function (id) {{
            if (id !== null && id !== undefined) {{
              invoke('plugin:event|unlisten', {{ event: 'cove-notice-action', eventId: id }}).catch(function () {{}});
            }}
          }});
        }};
      }}
    }}
  }});
  try {{
    var mediaDevices = navigator.mediaDevices;
    if (mediaDevices && typeof mediaDevices.getDisplayMedia === 'function' && !mediaDevices.getDisplayMedia.__coveCapture) {{
      var originalDisplayMedia = mediaDevices.getDisplayMedia.bind(mediaDevices);
      var guardedDisplayMedia = function () {{
        var args = arguments;
        return invoke('cove_capture_picker', {{ active: true }}).catch(function () {{ return false; }}).then(function (excluded) {{
          var request;
          try {{ request = originalDisplayMedia.apply(mediaDevices, args); }}
          catch (error) {{ request = Promise.reject(error); }}
          return Promise.resolve(request).finally(function () {{
            if (excluded === true) invoke('cove_capture_picker', {{ active: false }}).catch(function () {{}});
          }});
        }});
      }};
      guardedDisplayMedia.__coveCapture = true;
      try {{ Object.defineProperty(mediaDevices, 'getDisplayMedia', {{ value: guardedDisplayMedia, configurable: true, writable: true }}); }}
      catch (error) {{ mediaDevices.getDisplayMedia = guardedDisplayMedia; }}
    }}
  }} catch (error) {{}}
}})();"#
    )
}

fn login_bridge_script(config: &DesktopConfig) -> String {
    let version = serde_json::to_string(config.version())
        .unwrap_or_else(|_| format!("\"{}\"", env!("CARGO_PKG_VERSION")));
    let site = serde_json::to_string(&config.origin).unwrap_or_else(|_| "\"\"".into());
    format!(
        r#"(function () {{
  'use strict';
  function tauri() {{ return window.__TAURI_INTERNALS__ || (window.__TAURI__ && window.__TAURI__.core) || null; }}
  function invoke(cmd, args) {{
    try {{
      var api = tauri();
      if (!api) return Promise.reject(new Error('IPC is not ready'));
      return api.invoke(cmd, args);
    }}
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
      openCreate: function () {{ return invoke('cove_open', {{ which: 'create' }}); }},
      updateState: function () {{
        return invoke('cove_update_state').catch(function () {{ return {{ ready: false, version: null }}; }});
      }},
      restartToUpdate: function () {{
        return invoke('cove_restart_update').then(function (ok) {{ return ok === true; }}).catch(function () {{ return false; }});
      }},
      onUpdateReady: function (callback) {{
        if (typeof callback !== 'function') return function () {{}};
        var api = tauri();
        if (!api || typeof api.transformCallback !== 'function') return function () {{}};
        var handler = api.transformCallback(function (event) {{
          try {{ callback(String(event && event.payload !== undefined ? event.payload : '')); }}
          catch (e) {{}}
        }});
        var pending = invoke('plugin:event|listen', {{ event: 'cove-update-ready', target: {{ kind: 'Any' }}, handler: handler }}).catch(function () {{ return null; }});
        return function () {{
          pending.then(function (id) {{
            if (id !== null && id !== undefined) invoke('plugin:event|unlisten', {{ event: 'cove-update-ready', eventId: id }}).catch(function () {{}});
          }});
        }};
      }},
      onShowUpdate: function (callback) {{
        if (typeof callback !== 'function') return function () {{}};
        var api = tauri();
        if (!api || typeof api.transformCallback !== 'function') return function () {{}};
        var handler = api.transformCallback(function () {{
          try {{ callback(); }} catch (e) {{}}
        }});
        var pending = invoke('plugin:event|listen', {{ event: 'cove-show-update', target: {{ kind: 'Any' }}, handler: handler }}).catch(function () {{ return null; }});
        return function () {{
          pending.then(function (id) {{
            if (id !== null && id !== undefined) invoke('plugin:event|unlisten', {{ event: 'cove-show-update', eventId: id }}).catch(function () {{}});
          }});
        }};
      }}
    }}
  }});
}})();"#
    )
}

fn popup_bridge_script(id: &str, title: &str, body: &str, ring: bool) -> String {
    let id = serde_json::to_string(id).unwrap_or_else(|_| "\"\"".into());
    let title = serde_json::to_string(title).unwrap_or_else(|_| "\"\"".into());
    let body = serde_json::to_string(body).unwrap_or_else(|_| "\"\"".into());
    let ring = if ring { "true" } else { "false" };
    format!(
        r#"(function () {{
  'use strict';
  function tauri() {{ return window.__TAURI_INTERNALS__ || (window.__TAURI__ && window.__TAURI__.core) || null; }}
  var popupId = {id};
  function invoke(cmd, args) {{
    try {{
      var api = tauri();
      if (!api) return Promise.reject(new Error('IPC is not ready'));
      return api.invoke(cmd, args);
    }}
    catch (e) {{ return Promise.reject(e); }}
  }}
  window.__COVE_CALL_POPUP = {{ id: popupId, title: {title}, body: {body}, ring: {ring} }};
  Object.defineProperty(window, 'coveCallPopup', {{
    value: {{
      open: function () {{ invoke('cove_call_popup_action', {{ popupId: popupId, action: 'open' }}).catch(function () {{}}); }},
      accept: function () {{ invoke('cove_call_popup_action', {{ popupId: popupId, action: 'accept' }}).catch(function () {{}}); }},
      decline: function () {{ invoke('cove_call_popup_action', {{ popupId: popupId, action: 'decline' }}).catch(function () {{}}); }},
      dismiss: function () {{ invoke('cove_call_popup_action', {{ popupId: popupId, action: 'dismiss' }}).catch(function () {{}}); }}
    }}
  }});
}})();"#
    )
}

/// Keeps hidden tray windows responsive like Electron `backgroundThrottling: false`.
/// WebView2 needs browser switches for this; use the same value for every
/// webview because they share one data directory. Leave `msWebOOUI` enabled:
/// disabling the WebView2 browser UI is linked to screen-share picker hangs.
const BROWSER_ARGS: &str = "--disable-features=msPdfOOUI,msSmartScreenProtection --disable-background-timer-throttling --disable-backgrounding-occluded-windows --disable-renderer-backgrounding --autoplay-policy=no-user-gesture-required";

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
    let allowed = permission_allowed(is_cove_origin(&origin, &config.origin), kind);
    if allowed {
        PermissionResponse::Allow
    } else {
        PermissionResponse::Deny
    }
}

fn close_splash(app: &tauri::AppHandle) {
    if let Some(splash) = app.get_webview_window("splash") {
        let _ = splash.close();
    }
}

const MAX_PENDING_NOTICE_CLICKS: usize = 32;

fn push_pending_notice_click(queue: &mut Vec<String>, id: &str) {
    if queue.len() >= MAX_PENDING_NOTICE_CLICKS {
        // Keep the newest click when a reload stalls for a long time.
        queue.remove(0);
    }
    queue.push(id.to_string());
}

fn notice_click_can_emit(main_ready: bool, main_loaded: bool) -> bool {
    main_ready && main_loaded
}

fn flush_notice_clicks(app: &tauri::AppHandle) {
    let state = app.state::<DesktopState>();
    if !notice_click_can_emit(
        state.main_ready.load(Ordering::SeqCst),
        state.main_loaded.load(Ordering::SeqCst),
    ) {
        return;
    }
    let pending: Vec<String> = {
        let mut queue = state
            .pending_notice_clicks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        queue.drain(..).collect()
    };
    for id in pending {
        let _ = app.emit_to(EventTarget::webview_window("main"), "cove-notice-click", id);
    }
    let actions: Vec<(String, String)> = {
        let mut queue = state
            .pending_notice_actions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        queue.drain(..).collect()
    };
    for (id, action) in actions {
        let _ = app.emit_to(
            EventTarget::webview_window("main"),
            "cove-notice-action",
            serde_json::json!({ "id": id, "action": action }),
        );
    }
}

/// Marks the main page ready and releases any notice clicks that arrived while
/// the app was finishing sign-in or loading.
fn mark_main_ready(app: &tauri::AppHandle) {
    let state = app.state::<DesktopState>();
    state.main_ready.store(true, Ordering::SeqCst);
    flush_notice_clicks(app);
}

fn deliver_notice_click(app: &tauri::AppHandle, id: &str) {
    let state = app.state::<DesktopState>();
    if notice_click_can_emit(
        state.main_ready.load(Ordering::SeqCst),
        state.main_loaded.load(Ordering::SeqCst),
    ) {
        let _ = app.emit_to(EventTarget::webview_window("main"), "cove-notice-click", id);
    } else {
        let mut queue = state
            .pending_notice_clicks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        push_pending_notice_click(&mut queue, id);
    }
}

fn deliver_notice_action(app: &tauri::AppHandle, id: &str, action: &str) {
    let state = app.state::<DesktopState>();
    if notice_click_can_emit(
        state.main_ready.load(Ordering::SeqCst),
        state.main_loaded.load(Ordering::SeqCst),
    ) {
        let _ = app.emit_to(
            EventTarget::webview_window("main"),
            "cove-notice-action",
            serde_json::json!({ "id": id, "action": action }),
        );
    } else {
        let mut queue = state
            .pending_notice_actions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if queue.len() >= MAX_PENDING_NOTICE_CLICKS {
            queue.remove(0);
        }
        queue.push((id.to_string(), action.to_string()));
    }
}

fn navigate_main(app: &tauri::AppHandle, url: &str) {
    let Some(main) = app.get_webview_window("main") else {
        return;
    };
    let Ok(parsed) = url::Url::parse(url) else {
        return;
    };
    app.state::<DesktopState>()
        .main_loaded
        .store(false, Ordering::SeqCst);
    let _ = main.navigate(parsed);
}

fn show_main_window_only(app: &tauri::AppHandle) {
    let config = app.state::<DesktopState>().config.clone();
    if let Some(window) = app.get_webview_window("main") {
        // Node `showMainWindow`: restore a minimized window before showing it.
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return;
    }
    if let Err(error) = create_main_window(app, &config, true) {
        log_failure(app, "window failed", &error);
    }
}

/// The primary monitor work area in logical pixels. The first window uses
/// this to stay inside the visible screen instead of opening off the edges.
fn primary_work_area(app: &tauri::AppHandle) -> ((f64, f64), (f64, f64)) {
    let monitor = app.primary_monitor().ok().flatten().or_else(|| {
        app.available_monitors()
            .ok()
            .and_then(|list| list.into_iter().next())
    });
    match monitor {
        Some(monitor) => {
            let scale = monitor.scale_factor();
            let area = monitor.work_area();
            (
                (
                    area.position.x as f64 / scale,
                    area.position.y as f64 / scale,
                ),
                (
                    area.size.width as f64 / scale,
                    area.size.height as f64 / scale,
                ),
            )
        }
        None => ((0.0, 0.0), (1280.0, 800.0)),
    }
}

fn create_main_window(
    app: &tauri::AppHandle,
    config: &DesktopConfig,
    show: bool,
) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("main") {
        if show {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
        return Ok(());
    }
    // A smoke run loads the real app URL so its page-load event proves the
    // rendered shell is reachable. The placeholder shell is not used for
    // smoke: it sits on tauri://localhost and is intentionally ignored by the
    // smoke page-load check.
    let initial = WebviewUrl::External(
        url::Url::parse(&config.app_url()).map_err(|error| error.to_string())?,
    );
    let guard_config = config.clone();
    let popup_config = config.clone();
    let popup_handle = app.clone();
    let perm_config = config.clone();
    let script = desktop_bridge_script(config.version());
    let (work_pos, work_size) = primary_work_area(app);
    let window_size = fit_window_to_work_area(
        (MAIN_WIDTH, MAIN_HEIGHT),
        (MAIN_MIN_WIDTH, MAIN_MIN_HEIGHT),
        work_size,
    );
    let window_pos = center_window_in_work_area(work_pos, work_size, window_size);
    let window = WebviewWindowBuilder::new(app, "main", initial)
        .title("Cove Rust Preview")
        .inner_size(window_size.0, window_size.1)
        .min_inner_size(MAIN_MIN_WIDTH, MAIN_MIN_HEIGHT)
        .position(window_pos.0, window_pos.1)
        .visible(show)
        .background_color((0x05, 0x08, 0x0e, 0xff).into())
        // WebView2 on Windows replaces the native drag-drop handler, which
        // blocks HTML5 drags unless Tauri's handler is off. The app drags
        // servers, channels and categories inside the page.
        .disable_drag_drop_handler()
        // A hidden tray window must still receive call events and timers.
        .background_throttling(BackgroundThrottlingPolicy::Disabled)
        // Node leaves the main window's DevTools enabled; the login, splash
        // and call popup windows match Node's explicit flags below.
        .devtools(true)
        .additional_browser_args(BROWSER_ARGS)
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
        .on_page_load(move |window, payload| {
            if payload.event() != PageLoadEvent::Finished {
                return;
            }
            let handle = window.app_handle();
            let state = handle.state::<DesktopState>();
            let config = state.config.clone();
            let external = config.is_cove_url(payload.url().as_str());
            if config.options.smoke && !external {
                return;
            }
            state.main_loaded.store(true, Ordering::SeqCst);
            flush_notice_clicks(handle);
            if config.options.smoke {
                log_smoke_ready(&window, payload.url().as_str());
                schedule_smoke_exit(handle, 0, 200);
                return;
            }
            // Node's main `ready-to-show` closes the sign-in window, waits out
            // the splash minimum, then shows the app. Keep both flags so a
            // page load before or after the session check reveals exactly once.
            let switching = state.switching_to_app.swap(false, Ordering::SeqCst);
            let pending = state.main_show_pending.swap(false, Ordering::SeqCst);
            if switching || pending {
                if switching {
                    state.allow_login_close.store(true, Ordering::SeqCst);
                }
                reveal_main_after_splash(handle, switching);
            }
        })
        .build()
        .map_err(|error| error.to_string())?;
    if let Ok(menu) = build_app_menu(app) {
        let _ = window.set_menu(menu);
    }
    if let Ok(image) = tray_icon_image(saved_tray_icon_theme(app)) {
        let _ = window.set_icon(image);
    }
    if show {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
    Ok(())
}

fn log_smoke_ready(window: &WebviewWindow, url: &str) {
    let title = window.title().unwrap_or_default();
    println!("ready url={url} title={title}");
}

fn schedule_smoke_exit(app: &tauri::AppHandle, code: i32, delay_ms: u64) {
    let state = app.state::<DesktopState>();
    if state.smoke_scheduled.swap(true, Ordering::SeqCst) {
        return;
    }
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(delay_ms)).await;
        handle.exit(code);
    });
}

fn splash_remaining(app: &tauri::AppHandle) -> Duration {
    let opened = app
        .state::<DesktopState>()
        .splash_opened
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .to_owned();
    opened
        .map(|opened| Duration::from_millis(SPLASH_MIN_MS).saturating_sub(opened.elapsed()))
        .unwrap_or(Duration::ZERO)
}

fn reveal_login_after_splash(app: &tauri::AppHandle) {
    let state = app.state::<DesktopState>();
    if state.config.options.smoke {
        return;
    }
    if state.login_show_pending.swap(true, Ordering::SeqCst) {
        return;
    }
    let remaining = splash_remaining(app);
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(remaining).await;
        close_splash(&handle);
        let state = handle.state::<DesktopState>();
        state.login_show_pending.store(false, Ordering::SeqCst);
        if state.config.options.smoke {
            return;
        }
        if let Some(login) = handle.get_webview_window("login") {
            let _ = login.show();
            let _ = login.set_focus();
        }
    });
}

/// Electron waits for the splash minimum and the main window's ready-to-show
/// before it shows the app and closes the sign-in window. Do the same wait here
/// so a fast page load cannot flash the main window over the splash.
fn reveal_main_after_splash(app: &tauri::AppHandle, close_login: bool) {
    if app.state::<DesktopState>().config.options.smoke {
        return;
    }
    let remaining = splash_remaining(app);
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(remaining).await;
        close_splash(&handle);
        if let Some(main) = handle.get_webview_window("main") {
            let _ = main.unminimize();
            let _ = main.show();
            let _ = main.set_focus();
        }
        if close_login {
            let state = handle.state::<DesktopState>();
            state.allow_login_close.store(true, Ordering::SeqCst);
            if let Some(login) = handle.get_webview_window("login") {
                let _ = login.close();
            }
        }
    });
}

/// Electron's 20 s fallback: if the app page is slow or never finishes, close
/// the splash and show the window so the browser error page is visible.
fn spawn_main_fallback(app: &tauri::AppHandle) {
    let state = app.state::<DesktopState>();
    if state.config.options.smoke {
        return;
    }
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(20_000)).await;
        let state = handle.state::<DesktopState>();
        state.main_show_pending.store(false, Ordering::SeqCst);
        if state.quitting.load(Ordering::SeqCst) || state.config.options.smoke {
            return;
        }
        close_splash(&handle);
        if let Some(main) = handle.get_webview_window("main") {
            if !main.is_visible().unwrap_or(false) {
                let _ = main.unminimize();
                let _ = main.show();
                let _ = main.set_focus();
            }
        }
    });
}

fn is_tauri_local_url(text: &str) -> bool {
    let Ok(url) = url::Url::parse(text) else {
        return false;
    };
    if !url.username().is_empty() || url.password().is_some() || url.port().is_some() {
        return false;
    }
    matches!(
        (url.scheme(), url.host_str()),
        ("tauri", Some("localhost"))
            | ("http" | "https", Some("tauri.localhost" | "ipc.localhost"))
    )
}

fn create_login_window(app: &tauri::AppHandle, config: &DesktopConfig) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("login") {
        if !config.options.smoke {
            let _ = window.show();
            let _ = window.set_focus();
        }
        return Ok(());
    }
    let script = login_bridge_script(config);
    let (work_pos, work_size) = primary_work_area(app);
    let window_size = fit_window_to_work_area(
        (LOGIN_WIDTH, LOGIN_HEIGHT),
        (LOGIN_MIN_WIDTH, LOGIN_MIN_HEIGHT),
        work_size,
    );
    let window_pos = center_window_in_work_area(work_pos, work_size, window_size);
    let window =
        WebviewWindowBuilder::new(app, "login", WebviewUrl::App(PathBuf::from(LOGIN_HTML)))
            .title("Cove Rust Preview")
            .inner_size(window_size.0, window_size.1)
            .min_inner_size(LOGIN_MIN_WIDTH, LOGIN_MIN_HEIGHT)
            .position(window_pos.0, window_pos.1)
            // The smoke run must load a visible page: WebView2 can defer
            // page-load events for a window that never becomes visible.
            .visible(config.options.smoke)
            .background_color((0x05, 0x08, 0x0e, 0xff).into())
            .devtools(!packaged())
            .additional_browser_args(BROWSER_ARGS)
            .initialization_script(script)
            .on_navigation(|url| {
                let text = url.as_str();
                if is_tauri_local_url(text) {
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
            .on_page_load(move |window, payload| {
                if payload.event() != PageLoadEvent::Finished {
                    return;
                }
                let handle = window.app_handle();
                let state = handle.state::<DesktopState>();
                if state.config.options.smoke {
                    log_smoke_ready(&window, payload.url().as_str());
                    schedule_smoke_exit(handle, 0, 1_200);
                    return;
                }
                reveal_login_after_splash(handle);
            })
            .build()
            .map_err(|error| error.to_string())?;
    if let Ok(image) = tray_icon_image(saved_tray_icon_theme(app)) {
        let _ = window.set_icon(image);
    }
    let handle = app.clone();
    let smoke = config.options.smoke;
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(5_000)).await;
        if smoke {
            return;
        }
        let state = handle.state::<DesktopState>();
        if state.login_show_pending.load(Ordering::SeqCst) {
            return;
        }
        close_splash(&handle);
        if let Some(login) = handle.get_webview_window("login") {
            if !login.is_visible().unwrap_or(false) {
                let _ = login.show();
                let _ = login.set_focus();
            }
        }
    });
    let _ = window;
    Ok(())
}

fn create_splash(app: &tauri::AppHandle) -> Result<(), String> {
    if app.get_webview_window("splash").is_some() {
        return Ok(());
    }
    let window =
        WebviewWindowBuilder::new(app, "splash", WebviewUrl::App(PathBuf::from(SPLASH_HTML)))
            .title("Cove Rust Preview")
            .inner_size(460.0, 320.0)
            .resizable(false)
            .decorations(false)
            .transparent(true)
            // Without WS_EX_NOREDIRECTIONBITMAP Windows paints the area outside
            // the rounded splash card white before the webview draws.
            .no_redirection_bitmap(true)
            .always_on_top(true)
            .skip_taskbar(true)
            .center()
            .visible(false)
            .devtools(false)
            .additional_browser_args(BROWSER_ARGS)
            .on_page_load(|window, payload| {
                if payload.event() != PageLoadEvent::Finished {
                    return;
                }
                let handle = window.app_handle();
                handle
                    .state::<DesktopState>()
                    .splash_opened
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .replace(Instant::now());
                let _ = window.show();
            })
            .build()
            .map_err(|error| error.to_string())?;
    let _ = window;
    Ok(())
}

fn schedule_splash_close(app: &tauri::AppHandle) {
    let remaining = splash_remaining(app);
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(remaining).await;
        close_splash(&handle);
    });
}

/* ------------------------------------------------------------------- menus */

fn build_app_menu(app: &tauri::AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let updates = MenuItem::with_id(app, "updates", "Check for updates", true, None::<&str>)?;
    let startup_checked = if packaged() {
        login_startup_enabled()
    } else {
        false
    };
    let startup = CheckMenuItem::with_id(
        app,
        "startup",
        "Start Cove when Windows starts",
        packaged(),
        startup_checked,
        None::<&str>,
    )?;
    let version = MenuItem::with_id(
        app,
        "version",
        format!(
            "Cove Rust Preview {} · Built with Rust",
            env!("CARGO_PKG_VERSION")
        ),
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
    let startup_checked = if packaged() {
        login_startup_enabled()
    } else {
        false
    };
    let startup = CheckMenuItem::with_id(
        app,
        "startup",
        "Start Cove when Windows starts",
        packaged(),
        startup_checked,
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
            if !packaged() {
                return;
            }
            let enabled = !login_startup_enabled();
            if set_login_startup(&current_exe(), &user_data, enabled) {
                refresh_menus(app);
            } else {
                log_failure(
                    app,
                    "startup setting failed",
                    "the registry did not accept the change",
                );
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

// Windows sends Click (Up) for each press in a double click, and also a
// DoubleClick event. Handle one event and collapse the burst into one reopen.
// Closing to the tray clears the timer so the next open always works.
const TRAY_REOPEN_DEBOUNCE: Duration = Duration::from_millis(1_000);

fn tray_show_allowed(last: Option<Instant>, now: Instant) -> bool {
    match last {
        None => true,
        Some(last) => now.duration_since(last) >= TRAY_REOPEN_DEBOUNCE,
    }
}

const TRAY_ICON_THEMES: [&str; 10] = [
    "midnight", "space", "aurora", "sunset", "ocean", "ember", "forest", "candy", "mono", "glass",
];
const DEFAULT_TRAY_ICON: &str = "midnight";

fn tray_icon_theme(value: &str) -> &'static str {
    let clean = value.trim();
    TRAY_ICON_THEMES
        .iter()
        .copied()
        .find(|id| *id == clean)
        .unwrap_or(DEFAULT_TRAY_ICON)
}

fn tray_icon_image(theme: &str) -> tauri::Result<tauri::image::Image<'static>> {
    let bytes: &'static [u8] = match tray_icon_theme(theme) {
        "space" => include_bytes!("../icons/tray/space.png"),
        "aurora" => include_bytes!("../icons/tray/aurora.png"),
        "sunset" => include_bytes!("../icons/tray/sunset.png"),
        "ocean" => include_bytes!("../icons/tray/ocean.png"),
        "ember" => include_bytes!("../icons/tray/ember.png"),
        "forest" => include_bytes!("../icons/tray/forest.png"),
        "candy" => include_bytes!("../icons/tray/candy.png"),
        "mono" => include_bytes!("../icons/tray/mono.png"),
        "glass" => include_bytes!("../icons/tray/glass.png"),
        _ => include_bytes!("../icons/tray/midnight.png"),
    };
    tauri::image::Image::from_bytes(bytes)
}

fn saved_tray_icon_theme(app: &tauri::AppHandle) -> &'static str {
    let raw = std::fs::read_to_string(user_data_dir(app).join("tray-icon.txt")).unwrap_or_default();
    tray_icon_theme(&raw)
}

fn save_tray_icon_theme(app: &tauri::AppHandle, theme: &str) -> bool {
    let dir = user_data_dir(app);
    std::fs::create_dir_all(&dir).is_ok()
        && std::fs::write(dir.join("tray-icon.txt"), theme).is_ok()
}

fn apply_tray_icon(app: &tauri::AppHandle, theme: &str) -> Result<(), String> {
    let image = tray_icon_image(theme).map_err(|error| error.to_string())?;
    if let Some(tray) = app.tray_by_id("cove-tray") {
        tray.set_icon(Some(image.clone()))
            .map_err(|error| error.to_string())?;
    }
    // The setting is "App and tray icon": taskbar buttons follow it too.
    for label in ["main", "login"] {
        if let Some(window) = app.get_webview_window(label) {
            let _ = window.set_icon(image.clone());
        }
    }
    Ok(())
}

fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
    let theme = saved_tray_icon_theme(app.handle());
    let icon = tray_icon_image(theme)?;
    let menu = build_tray_menu(app.handle())?;
    TrayIconBuilder::with_id("cove-tray")
        .icon(icon)
        .tooltip("Cove Rust Preview")
        .menu(&menu)
        .show_menu_on_left_click(false)
        // The app-level on_menu_event handler also receives tray menu
        // clicks. A second handler here would run every item twice.
        .on_tray_icon_event(|tray, event| {
            let show = matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            );
            if !show {
                return;
            }
            let handle = tray.app_handle();
            let state = handle.state::<DesktopState>();
            let now = Instant::now();
            let mut last = state
                .last_tray_show
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if !tray_show_allowed(*last, now) {
                return;
            }
            *last = Some(now);
            drop(last);
            show_main(handle);
        })
        .build(app)?;
    log_event(app.handle(), &format!("tray ready icon=theme:{theme}"));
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
    // WebView2 fills the cookie jar shortly after a window opens. Check at
    // once and poll every 40 ms: a signed-in launch goes on as soon as the
    // cookie appears, while a signed-out launch still waits the same 200 ms
    // before it decides the cookie is missing.
    let started = Instant::now();
    let mut cookies = Vec::new();
    loop {
        match main.cookies_for_url(site_url.clone()) {
            Ok(list) => {
                let has_session = list.iter().any(|cookie| cookie.name() == COOKIE_NAME);
                cookies = list;
                if has_session || started.elapsed() >= Duration::from_millis(200) {
                    break;
                }
            }
            Err(_) if started.elapsed() < Duration::from_millis(750) => {}
            Err(_) => break,
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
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
    mark_main_ready(app);
    let config = state.config.clone();
    let handle = app.clone();
    if app.get_webview_window("main").is_none() {
        if let Err(error) = create_main_window(app, &config, false) {
            log_failure(app, "window failed", &error);
            state.switching_to_app.store(false, Ordering::SeqCst);
            return;
        }
    }
    // Node's ready-to-show waits for the splash minimum before revealing the
    // main window; keep the pending flag until the app page finishes loading.
    state.main_show_pending.store(true, Ordering::SeqCst);
    navigate_main(app, &config.app_url());
    tauri::async_runtime::spawn(async move {
        // If the app page never finishes loading, release the sign-in window.
        // It does not show the main window: ready-to-show or the 20 s fallback
        // does that, matching Electron's finishSignIn + createMainWindow.
        tokio::time::sleep(Duration::from_millis(12_000)).await;
        let state = handle.state::<DesktopState>();
        if state.switching_to_app.swap(false, Ordering::SeqCst) {
            state.allow_login_close.store(true, Ordering::SeqCst);
            if let Some(login) = handle.get_webview_window("login") {
                let _ = login.close();
            }
        }
    });
    spawn_main_fallback(app);
}

fn spawn_hidden_retry(app: tauri::AppHandle) {
    let config = app.state::<DesktopState>().config.clone();
    tauri::async_runtime::spawn(async move {
        // Node retries a failed hidden start every 10 s without a limit, so a
        // machine that wakes from sleep offline still reconnects later.
        loop {
            tokio::time::sleep(Duration::from_millis(10_000)).await;
            let state = app.state::<DesktopState>();
            if state.quitting.load(Ordering::SeqCst) || state.main_loaded.load(Ordering::SeqCst) {
                break;
            }
            if let Some(main) = app.get_webview_window("main") {
                if let Ok(url) = url::Url::parse(&config.app_url()) {
                    let _ = main.navigate(url);
                }
            }
        }
    });
}

async fn startup_window_flow(app: tauri::AppHandle, hidden: bool) {
    let config = app.state::<DesktopState>().config.clone();
    let smoke = config.options.smoke;
    let session = session_state(&app, &config).await;
    if smoke {
        match session.as_str() {
            "live" => {
                mark_main_ready(&app);
                navigate_main(&app, &config.app_url());
            }
            "offline" if hidden => {
                mark_main_ready(&app);
                navigate_main(&app, &config.app_url());
            }
            _ if hidden => {}
            _ => {
                if let Err(error) = create_login_window(&app, &config) {
                    log_failure(&app, "sign-in window failed", &error);
                }
            }
        }
        return;
    }
    match session.as_str() {
        "live" => {
            let state = app.state::<DesktopState>();
            mark_main_ready(&app);
            if !hidden {
                state.main_show_pending.store(true, Ordering::SeqCst);
                if state.main_loaded.load(Ordering::SeqCst)
                    && state.main_show_pending.swap(false, Ordering::SeqCst)
                {
                    reveal_main_after_splash(&app, false);
                }
                spawn_main_fallback(&app);
            } else {
                spawn_hidden_retry(app.clone());
            }
        }
        "offline" if hidden => {
            mark_main_ready(&app);
            spawn_hidden_retry(app.clone());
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
async fn cove_forgot_password(
    app: tauri::AppHandle,
    window: WebviewWindow,
    identifier: String,
) -> Value {
    if window.label() != "login" {
        return json!({ "error": "Not allowed." });
    }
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
async fn cove_reset_password(
    app: tauri::AppHandle,
    window: WebviewWindow,
    payload: Option<Value>,
) -> Value {
    if window.label() != "login" {
        return json!({ "error": "Not allowed." });
    }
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
async fn cove_open(app: tauri::AppHandle, window: WebviewWindow, which: String) -> bool {
    if window.label() != "login" {
        return false;
    }
    let config = app.state::<DesktopState>().config.clone();
    if which == "create" {
        open_external(&format!("{}/app", config.site));
    } else {
        open_external(&config.site);
    }
    true
}

/// While WebView2's screen picker is open it captures thumbnails of host
/// windows. Printing this window can block the browser UI thread that owns its
/// webview child windows (`WebView2Feedback` #5763). Exclude the main window
/// only while a `getDisplayMedia()` request is pending, then restore normal
/// capture affinity after the request settles.
fn set_capture_exclusion(window: &WebviewWindow, excluded: bool) -> bool {
    #[cfg(windows)]
    {
        #[link(name = "user32")]
        extern "system" {
            fn SetWindowDisplayAffinity(hwnd: *mut std::ffi::c_void, affinity: u32) -> i32;
        }
        let Ok(hwnd) = window.hwnd() else {
            return false;
        };
        let affinity = if excluded { 0x11 } else { 0 };
        // WDA_EXCLUDEFROMCAPTURE = 0x11, WDA_NONE = 0.
        unsafe { SetWindowDisplayAffinity(hwnd.0, affinity) != 0 }
    }
    #[cfg(not(windows))]
    {
        let _ = (window, excluded);
        false
    }
}

#[tauri::command]
fn cove_capture_picker(window: WebviewWindow, active: bool) -> bool {
    if window.label() != "main" {
        return false;
    }
    set_capture_exclusion(&window, active)
}

#[tauri::command]
fn cove_update_state(app: tauri::AppHandle, window: WebviewWindow) -> Value {
    if window.label() != "main" && window.label() != "login" {
        return json!({ "ready": false, "version": null });
    }
    let version = app
        .state::<DesktopState>()
        .staged_update
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .as_ref()
        .map(|update| update.version.clone());
    json!({ "ready": version.is_some(), "version": version })
}

#[tauri::command]
fn cove_restart_update(app: tauri::AppHandle, window: WebviewWindow) -> bool {
    if window.label() != "main" && window.label() != "login" {
        return false;
    }
    restart_to_update(&app)
}

#[tauri::command]
fn cove_set_tray_icon(app: tauri::AppHandle, window: WebviewWindow, theme: String) -> bool {
    if window.label() != "main" {
        return false;
    }
    let clean = tray_icon_theme(&theme);
    if clean != theme.trim() || app.tray_by_id("cove-tray").is_none() {
        return false;
    }
    if apply_tray_icon(&app, clean).is_err() {
        return false;
    }
    save_tray_icon_theme(&app, clean);
    true
}

/// Bring the app forward and ask the page to show its one update bar again.
/// The local sign-in page has the same bar, so a signed-out manual check works.
fn reveal_update_bar(app: &tauri::AppHandle) {
    show_main(app);
    for label in ["main", "login"] {
        let _ = app.emit_to(EventTarget::webview_window(label), "cove-show-update", ());
    }
}

/* -------------------------------------------------------------- call popups */

fn monitor_work_area_at_cursor(app: &tauri::AppHandle) -> ((f64, f64), (f64, f64)) {
    let cursor = app.cursor_position().ok();
    let monitors = app.available_monitors().unwrap_or_default();
    let chosen = cursor
        .and_then(|point| {
            monitors.iter().find(|monitor| {
                let pos = monitor.position();
                let size = monitor.size();
                let x = point.x;
                let y = point.y;
                x >= pos.x as f64
                    && y >= pos.y as f64
                    && x < (pos.x + size.width as i32) as f64
                    && y < (pos.y + size.height as i32) as f64
            })
        })
        .or_else(|| {
            app.get_webview_window("main")
                .and_then(|window| window.primary_monitor().ok().flatten())
                .as_ref()
                .and_then(|primary| {
                    let pos = primary.position();
                    monitors.iter().find(|monitor| {
                        monitor.position() == pos && monitor.size() == primary.size()
                    })
                })
        })
        .or_else(|| monitors.first());
    match chosen {
        Some(monitor) => {
            let scale = monitor.scale_factor();
            let area = monitor.work_area();
            (
                (
                    area.position.x as f64 / scale,
                    area.position.y as f64 / scale,
                ),
                (
                    area.size.width as f64 / scale,
                    area.size.height as f64 / scale,
                ),
            )
        }
        None => ((0.0, 0.0), (1280.0, 820.0)),
    }
}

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
    let (position, size) = monitor_work_area_at_cursor(app);
    for (slot, entry) in entries.iter().enumerate() {
        if let Some(window) = app.get_webview_window(&entry.label) {
            let (x, y) = popup_position(position, size, slot);
            let _ = window.set_position(tauri::LogicalPosition::new(x, y));
        }
    }
}

fn remember_popup_close(app: &tauri::AppHandle, id: &str, handled: bool) {
    if id.is_empty() {
        return;
    }
    let state = app.state::<DesktopState>();
    let mut closes = state
        .popup_closes
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if closes.len() >= 64 && !closes.contains_key(id) {
        closes.clear();
    }
    closes.insert(id.to_string(), handled);
}

fn popup_close_state(app: &tauri::AppHandle, id: &str) -> Option<bool> {
    app.state::<DesktopState>()
        .popup_closes
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(id)
        .copied()
}

fn forget_popup_close(app: &tauri::AppHandle, id: &str) {
    app.state::<DesktopState>()
        .popup_closes
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(id);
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
    remember_popup_close(app, id, true);
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.close();
    }
    layout_call_popups(app);
}

fn popups_slot(app: &tauri::AppHandle, label: &str) -> usize {
    let state = app.state::<DesktopState>();
    let entries = state
        .popups
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    entries
        .iter()
        .position(|entry| entry.label == label)
        .unwrap_or(0)
}

fn show_call_popup(
    app: &tauri::AppHandle,
    id: &str,
    tag: &str,
    title: &str,
    body: &str,
    ring: bool,
) -> bool {
    if title.is_empty() {
        return false;
    }
    forget_popup_close(app, id);
    let state = app.state::<DesktopState>();
    let mut close_popups: Vec<(String, String)> = Vec::new();
    let label = {
        let mut popups = state
            .popups
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if popups.iter().any(|entry| entry.id == id) {
            return true;
        }
        // A new ring for the same call replaces its old popup instead of stacking.
        if !tag.is_empty() {
            popups.retain(|entry| {
                if entry.tag == tag {
                    close_popups.push((entry.id.clone(), entry.label.clone()));
                    false
                } else {
                    true
                }
            });
        }
        if popups.len() >= MAX_CALL_POPUPS {
            let old = popups.remove(0);
            close_popups.push((old.id, old.label));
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
    for (old_id, old_label) in close_popups {
        remember_popup_close(app, &old_id, true);
        if let Some(window) = app.get_webview_window(&old_label) {
            let _ = window.close();
        }
    }
    let script = popup_bridge_script(id, title, body, ring);
    let (area_pos, area_size) = monitor_work_area_at_cursor(app);
    let (x, y) = popup_position(area_pos, area_size, popups_slot(app, &label));
    let built =
        WebviewWindowBuilder::new(app, &label, WebviewUrl::App(PathBuf::from(CALL_POPUP_HTML)))
            .title("Cove call")
            .inner_size(CALL_POPUP_WIDTH, CALL_POPUP_HEIGHT)
            .position(x, y)
            .resizable(false)
            .decorations(false)
            .maximizable(false)
            .minimizable(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .visible(true)
            .focused(false)
            .devtools(false)
            .background_color((0x05, 0x08, 0x0e, 0xff).into())
            .additional_browser_args(BROWSER_ARGS)
            .initialization_script(script)
            .on_navigation(|url| is_tauri_local_url(url.as_str()))
            .on_new_window(|_url, _features| NewWindowResponse::Deny)
            .on_permission_request(|_webview, _kind| PermissionResponse::Deny)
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
                    .remove(&numeric)
            });
        show_main(&handle);
        if let Some(notice_id) = notice_id {
            deliver_notice_click(&handle, &notice_id);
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
        if !show_call_popup(
            &app,
            &notice.id,
            &notice.tag,
            &notice.title,
            &notice.body,
            notice.ring,
        ) {
            return false;
        }
        if !notice.ring {
            return true;
        }
        return confirm_call_popup_ringing(&app, &notice.id).await;
    }
    let state = app.state::<DesktopState>();
    let numeric = state.next_notice_id.fetch_add(1, Ordering::SeqCst).max(1);
    {
        let mut notices = state
            .notices
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if notices.len() >= MAX_DESKTOP_NOTICES {
            if let Some(oldest) = notices.keys().min().copied() {
                notices.remove(&oldest);
            }
        }
        notices.insert(numeric, notice.id.clone());
    }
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
            state
                .notices
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(&numeric);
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
    if action == "dismiss" {
        return true;
    }
    if action != "open" && action != "accept" && action != "decline" {
        return true;
    }
    if action == "open" || action == "accept" {
        show_main(&app);
    }
    deliver_notice_action(&app, &entry.id, &action);
    true
}

/* ------------------------------------------------------------ alert smoke */

async fn wait_call_popup_state(
    app: &tauri::AppHandle,
    label: &str,
    popup_label: &str,
) -> Result<(bool, bool, bool), String> {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let state = app.state::<DesktopState>();
        let window_label = state
            .popups
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .iter()
            .find(|entry| entry.id == label)
            .map(|entry| entry.label.clone());
        if let Some(window_label) = window_label {
            if let Some(window) = app.get_webview_window(&window_label) {
                let visible = window.is_visible().unwrap_or(false);
                let on_top = window.is_always_on_top().unwrap_or(false);
                if visible && on_top {
                    tokio::time::sleep(Duration::from_millis(120)).await;
                    let visible = window.is_visible().unwrap_or(false);
                    let on_top = window.is_always_on_top().unwrap_or(false);
                    let on_screen = match (
                        window.outer_position(),
                        window.inner_size(),
                        window.current_monitor().ok().flatten(),
                    ) {
                        (Ok(position), Ok(size), Some(monitor)) => {
                            let area = monitor.work_area();
                            let left = position.x;
                            let top = position.y;
                            let right = left + size.width as i32;
                            let bottom = top + size.height as i32;
                            left >= area.position.x
                                && top >= area.position.y
                                && right <= area.position.x + area.size.width as i32
                                && bottom <= area.position.y + area.size.height as i32
                        }
                        _ => false,
                    };
                    if !visible {
                        return Err(format!("{popup_label} did not become visible"));
                    }
                    if !on_top {
                        return Err(format!("{popup_label} is not always on top"));
                    }
                    if !on_screen {
                        return Err(format!("{popup_label} is outside the screen work area"));
                    }
                    return Ok((visible, on_top, on_screen));
                }
            }
        }
        if Instant::now() >= deadline {
            return Err(format!("{popup_label} did not become visible"));
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

async fn wait_popup_ringing(window: &tauri::WebviewWindow, timeout: Duration) -> String {
    let deadline = Instant::now() + timeout;
    let mut state = String::from("unknown");
    loop {
        // Read the ringtone state back through the window URL; eval has no return value.
        let _ = window.eval(
            "location.hash = 'ringing=' + (document.documentElement.dataset.ringing || 'none')",
        );
        tokio::time::sleep(Duration::from_millis(80)).await;
        if let Ok(url) = window.url() {
            if let Some(value) = url.as_str().split("ringing=").nth(1) {
                state = value.to_string();
                if matches!(state.as_str(), "on" | "blocked" | "unsupported" | "off") {
                    return state;
                }
            }
        }
        if Instant::now() >= deadline {
            return state;
        }
    }
}

async fn wait_call_popup_closed(app: &tauri::AppHandle, label: &str) -> bool {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if app.get_webview_window(label).is_none() {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

fn popup_label_for(app: &tauri::AppHandle, id: &str) -> Option<String> {
    app.state::<DesktopState>()
        .popups
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .iter()
        .find(|entry| entry.id == id)
        .map(|entry| entry.label.clone())
}

/// Waits until a call popup reports that its ringtone is actually playing.
/// A popup that cannot play sound is closed, so the page can ring instead.
async fn confirm_call_popup_ringing(app: &tauri::AppHandle, id: &str) -> bool {
    let Some(label) = popup_label_for(app, id) else {
        let handled = popup_close_state(app, id);
        forget_popup_close(app, id);
        return handled == Some(true);
    };
    let Some(popup) = app.get_webview_window(&label) else {
        return false;
    };
    let deadline = Instant::now() + Duration::from_millis(2500);
    let mut state = String::from("unknown");
    loop {
        // Accept, Decline, Dismiss and call end close the popup on purpose. Any
        // other close means the ringtone never started, so the page must ring.
        if popup_label_for(app, id).is_none() {
            let handled = popup_close_state(app, id);
            forget_popup_close(app, id);
            return handled == Some(true);
        }
        let _ = popup.eval(
            "location.hash = 'ringing=' + (document.documentElement.dataset.ringing || 'none')",
        );
        tokio::time::sleep(Duration::from_millis(80)).await;
        if let Ok(url) = popup.url() {
            if let Some(value) = url.as_str().split("ringing=").nth(1) {
                state = value.to_string();
                if matches!(state.as_str(), "on" | "blocked" | "unsupported" | "off") {
                    break;
                }
            }
        }
        if Instant::now() >= deadline {
            break;
        }
    }
    if popup_label_for(app, id).is_none() {
        let handled = popup_close_state(app, id);
        forget_popup_close(app, id);
        return handled == Some(true);
    }
    forget_popup_close(app, id);
    if state == "on" {
        return true;
    }
    log_failure(app, "call popup ring not playing", &state);
    close_popup_by_id(app, id);
    forget_popup_close(app, id);
    false
}

async fn run_call_popup_smoke(app: &tauri::AppHandle) -> Result<(), String> {
    let started = Instant::now();
    let id = "smoke-call";
    if !show_call_popup(
        app,
        id,
        "call:smoke",
        "Incoming call",
        "Cove popup test",
        true,
    ) {
        return Err("popup did not start".into());
    }
    let label = popup_label_for(app, id).ok_or_else(|| "popup window missing".to_string())?;
    let (visible, on_top, on_screen) = wait_call_popup_state(app, id, "call popup").await?;
    let popup = app
        .get_webview_window(&label)
        .ok_or_else(|| "popup window missing".to_string())?;
    let ringing = wait_popup_ringing(&popup, Duration::from_secs(4)).await;
    let text = serde_json::to_string("Incoming call|Cove popup test").unwrap_or_default();
    println!(
        "call popup visible={visible} onTop={on_top} onScreen={on_screen} ringing={ringing} text={text}"
    );
    let confirmed = confirm_call_popup_ringing(app, id).await;
    if !confirmed {
        return Err("call popup ring was not confirmed".into());
    }
    println!("call popup ring confirmed=true");
    close_popup_by_id(app, id);
    let closed = wait_call_popup_closed(app, &label).await;
    println!(
        "call popup closed={closed} ms={}",
        started.elapsed().as_millis()
    );
    if !closed {
        return Err("call popup did not close on Dismiss".into());
    }
    // A popup that cannot ring must close so the page can ring instead.
    let silent_id = "smoke-call-silent";
    if !show_call_popup(
        app,
        silent_id,
        "call:smoke-silent",
        "Incoming call",
        "Silent popup test",
        false,
    ) {
        return Err("silent popup did not start".into());
    }
    if confirm_call_popup_ringing(app, silent_id).await {
        return Err("a silent popup was reported as ringing".into());
    }
    if popup_label_for(app, silent_id).is_some() {
        return Err("silent popup stayed open after confirmation failed".into());
    }
    println!("call popup silent fallback=ok");
    // A popup that crashes or is closed before it rings must also fall back.
    let lost_id = "smoke-call-lost";
    if !show_call_popup(
        app,
        lost_id,
        "call:smoke-lost",
        "Incoming call",
        "Lost popup test",
        false,
    ) {
        return Err("lost popup did not start".into());
    }
    let lost_label =
        popup_label_for(app, lost_id).ok_or_else(|| "lost popup window missing".to_string())?;
    if let Some(window) = app.get_webview_window(&lost_label) {
        let _ = window.close();
    }
    if confirm_call_popup_ringing(app, lost_id).await {
        return Err("unexpected popup close was treated as ringing".into());
    }
    let closed_lost = wait_call_popup_closed(app, &lost_label).await;
    if !closed_lost {
        return Err("lost popup stayed open after confirmation failed".into());
    }
    println!("call popup unexpected close fallback=ok");
    println!("call popup smoke ok");
    Ok(())
}

async fn run_tray_alert_smoke(app: &tauri::AppHandle) -> Result<(), String> {
    if app.tray_by_id("cove-tray").is_none() {
        return Err("tray icon did not start".into());
    }
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if app
            .state::<DesktopState>()
            .main_loaded
            .load(Ordering::SeqCst)
        {
            break;
        }
        if Instant::now() >= deadline {
            return Err("hidden app page did not load".into());
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let main = app
        .get_webview_window("main")
        .ok_or_else(|| "hidden app page did not load".to_string())?;
    let _ = main.close();
    let hide_deadline = Instant::now() + Duration::from_secs(2);
    loop {
        let hidden = app
            .get_webview_window("main")
            .is_some_and(|window| !window.is_visible().unwrap_or(true));
        if hidden {
            break;
        }
        if Instant::now() >= hide_deadline {
            return Err("close did not hide the window to the tray".into());
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    if app.tray_by_id("cove-tray").is_none() {
        return Err("tray icon is gone after close".into());
    }
    let started = Instant::now();
    let id = "smoke-tray-call";
    if !show_call_popup(
        app,
        id,
        "call:smoke-tray",
        "Incoming call",
        "Tray alert test",
        true,
    ) {
        return Err("tray call popup missing".into());
    }
    let label = popup_label_for(app, id).ok_or_else(|| "tray call popup missing".to_string())?;
    let (visible, on_top, on_screen) = wait_call_popup_state(app, id, "tray call alert").await?;
    let popup = app
        .get_webview_window(&label)
        .ok_or_else(|| "tray call popup missing".to_string())?;
    let ringing = wait_popup_ringing(&popup, Duration::from_secs(4)).await;
    let hidden = app
        .get_webview_window("main")
        .is_some_and(|window| !window.is_visible().unwrap_or(true));
    if !hidden {
        return Err("app window is not hidden".into());
    }
    let tray = app.tray_by_id("cove-tray").is_some();
    let text = serde_json::to_string("Incoming call|Tray alert test").unwrap_or_default();
    println!(
        "tray call alert hidden={hidden} tray={tray} visible={visible} onTop={on_top} onScreen={on_screen} ringing={ringing} text={text}"
    );
    close_popup_by_id(app, id);
    let closed = wait_call_popup_closed(app, &label).await;
    println!(
        "tray call alert closed={closed} ms={}",
        started.elapsed().as_millis()
    );
    if !closed {
        return Err("tray call alert did not close on Dismiss".into());
    }
    println!("tray call alert smoke ok");
    Ok(())
}

async fn run_alert_smoke(app: tauri::AppHandle, tray_mode: bool) {
    let label = if tray_mode {
        "tray call alert"
    } else {
        "call popup"
    };
    let timeout_ms = if tray_mode { 25_000 } else { 20_000 };
    let handle = app.clone();
    let result = tokio::time::timeout(Duration::from_millis(timeout_ms), async move {
        if tray_mode {
            run_tray_alert_smoke(&handle).await
        } else {
            run_call_popup_smoke(&handle).await
        }
    })
    .await;
    app.state::<DesktopState>()
        .quitting
        .store(true, Ordering::SeqCst);
    match result {
        Ok(Ok(())) => app.exit(0),
        Ok(Err(error)) => {
            eprintln!("{label} smoke failed: {error}");
            app.exit(1);
        }
        Err(_) => {
            eprintln!("{label} smoke timeout");
            app.exit(1);
        }
    }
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

fn launch_installer(path: &Path) -> Result<(), String> {
    let mut command = std::process::Command::new(path);
    command.args(installer_launch_args());
    command
        .spawn()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

fn restart_to_update(app: &tauri::AppHandle) -> bool {
    let state = app.state::<DesktopState>();
    let path = state
        .staged_update
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .as_ref()
        .map(|update| update.path.clone());
    let Some(path) = path else {
        return false;
    };
    match launch_installer(&path) {
        Ok(()) => {
            state
                .staged_update
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .take();
            state.quitting.store(true, Ordering::SeqCst);
            app.exit(0);
            true
        }
        Err(error) => {
            log_update(
                &user_data_dir(app),
                &format!("installer launch failed: {error}"),
            );
            show_dialog(
                app,
                MessageDialogKind::Warning,
                "Cove update",
                "Could not start the update installer. Try Restart again, or install the downloaded update by hand.",
                MessageDialogButtons::Ok,
            );
            false
        }
    }
}

fn update_error_dialog(app: &tauri::AppHandle) {
    show_dialog(
        app,
        MessageDialogKind::Warning,
        "Cove update",
        "Could not check for updates. The app still works. It tries again the next time you open it or in an hour.",
        MessageDialogButtons::Ok,
    );
}

fn log_update_error(app: &tauri::AppHandle, user_data: &Path, manual: bool, message: &str) {
    log_update(user_data, &format!("error: {message}"));
    if manual {
        update_error_dialog(app);
    }
}

fn new_update_client(timeout: Duration) -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .timeout(timeout)
        .build()
        .map_err(|error| error.to_string())
}

const MAX_UPDATE_METADATA_BYTES: usize = 256 * 1024;
const MAX_UPDATE_INSTALLER_BYTES: usize = 512 * 1024 * 1024;
const MAX_DESKTOP_NOTICES: usize = 64;

fn fetch_update_capped(url: &str, timeout: Duration, limit: usize) -> Result<Vec<u8>, String> {
    use std::io::Read as _;
    let reply = new_update_client(timeout)?
        .get(url)
        .send()
        .map_err(|error| error.to_string())?
        .error_for_status()
        .map_err(|error| error.to_string())?;
    if reply
        .content_length()
        .is_some_and(|length| length > limit as u64)
    {
        return Err("update response is too large".to_string());
    }
    let mut reader = reply.take((limit as u64) + 1);
    let mut bytes = Vec::new();
    reader
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    if bytes.len() > limit {
        return Err("update response is too large".to_string());
    }
    Ok(bytes)
}

fn fetch_update_text(url: &str, timeout: Duration) -> Result<String, String> {
    let bytes = fetch_update_capped(url, timeout, MAX_UPDATE_METADATA_BYTES)?;
    String::from_utf8(bytes).map_err(|_| "update response is not text".to_string())
}

fn fetch_update_bytes(url: &str) -> Result<Vec<u8>, String> {
    fetch_update_capped(url, Duration::from_secs(600), MAX_UPDATE_INSTALLER_BYTES)
}

fn update_public_key(smoke: bool) -> String {
    if smoke {
        if let Ok(value) = std::env::var("COVE_UPDATE_PUBLIC_KEY") {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    UPDATE_PUBLIC_KEY.to_string()
}

static UPDATE_CHECK_LOCK: Mutex<()> = Mutex::new(());
static MANUAL_UPDATE_CHECK: AtomicBool = AtomicBool::new(false);

/// Keeps one manual check open at a time, so repeated clicks cannot queue a
/// second "newest version" or "update ready" dialog.
struct ManualCheckGuard;

impl ManualCheckGuard {
    fn acquire() -> Option<Self> {
        if MANUAL_UPDATE_CHECK.swap(true, Ordering::SeqCst) {
            None
        } else {
            Some(Self)
        }
    }
}

impl Drop for ManualCheckGuard {
    fn drop(&mut self) {
        MANUAL_UPDATE_CHECK.store(false, Ordering::SeqCst);
    }
}

fn check_updates_blocking(app: &tauri::AppHandle, manual: bool) {
    let _manual_guard = if manual {
        match ManualCheckGuard::acquire() {
            Some(guard) => Some(guard),
            None => return,
        }
    } else {
        None
    };
    let _update_guard = UPDATE_CHECK_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let user_data = user_data_dir(app);
    let config = app.state::<DesktopState>().config.clone();
    app.state::<DesktopState>()
        .last_update_check
        .store(unix_ms().max(0) as u64, Ordering::SeqCst);
    // A staged update is already verified on disk. Reveal the bar and skip the
    // network, so a manual check still works offline.
    let staged_ready = app
        .state::<DesktopState>()
        .staged_update
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .is_some();
    if staged_ready {
        log_update(&user_data, "update already ready");
        if manual {
            reveal_update_bar(app);
        }
        return;
    }
    log_update(&user_data, "checking");
    let feed_base = update_feed_base(std::env::var("COVE_UPDATE_FEED").ok().as_deref());
    let feed_url = format!("{feed_base}latest.yml");
    let text = match fetch_update_text(&feed_url, Duration::from_secs(30)) {
        Ok(text) => text,
        Err(error) => {
            log_update_error(app, &user_data, manual, &error);
            return;
        }
    };
    let plan = match plan_update(&feed_base, &text, config.version()) {
        Ok(Some(plan)) => plan,
        Ok(None) => {
            log_update(&user_data, "current");
            if manual {
                show_dialog(
                    app,
                    MessageDialogKind::Info,
                    "Cove update",
                    &format!(
                        "Cove Rust Preview {} is the newest version.",
                        config.version()
                    ),
                    MessageDialogButtons::Ok,
                );
            }
            return;
        }
        Err(error) => {
            log_update_error(app, &user_data, manual, &error);
            return;
        }
    };
    log_update(&user_data, &format!("found {}", plan.version));
    let already_staged = {
        let state = app.state::<DesktopState>();
        let staged = state
            .staged_update
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        staged
            .as_ref()
            .is_some_and(|update| update.version == plan.version)
    };
    if already_staged {
        log_update(&user_data, "update already ready");
        if manual {
            reveal_update_bar(app);
        }
        return;
    }
    log_update(&user_data, "downloading 0%");
    let bytes = match fetch_update_bytes(&plan.url) {
        Ok(bytes) => bytes,
        Err(error) => {
            log_update_error(app, &user_data, manual, &error);
            return;
        }
    };
    log_update(&user_data, "downloading 100%");
    let signature = match fetch_update_text(&plan.signature_url, Duration::from_secs(30)) {
        Ok(signature) => signature,
        Err(error) => {
            log_update_error(
                app,
                &user_data,
                manual,
                &format!("update signature: {error}"),
            );
            return;
        }
    };
    let target = match stage_verified_update(
        &user_data,
        &plan,
        &bytes,
        &signature,
        &update_public_key(false),
    ) {
        Ok(target) => target,
        Err(error) => {
            log_update_error(app, &user_data, manual, &error);
            return;
        }
    };
    log_update(&user_data, "signature ok");
    log_update(&user_data, &format!("downloaded {}", plan.version));
    {
        let state = app.state::<DesktopState>();
        *state
            .staged_update
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(StagedUpdate {
            path: target,
            version: plan.version.clone(),
        });
    }
    refresh_menus(app);
    // The page owns the one Restart bar. A background download must never pop
    // a dialog over a call or a message. The local sign-in page has the same
    // bar when the app is signed out.
    for label in ["main", "login"] {
        let _ = app.emit_to(
            EventTarget::webview_window(label),
            "cove-update-ready",
            plan.version.clone(),
        );
    }
    if manual {
        reveal_update_bar(app);
    }
}

/// Checks, downloads, verifies the checksum and Tauri signature, and stages an
/// update without showing a dialog. `apply` starts the staged silent installer
/// like the Restart path; used by the Windows smoke test.
fn run_update_smoke(app: &tauri::AppHandle, current_version: &str, apply: bool) -> i32 {
    let user_data = user_data_dir(app);
    log_update(&user_data, "checking");
    let result = (|| -> Result<(UpdatePlan, PathBuf, usize), String> {
        let feed_base = update_feed_base(std::env::var("COVE_UPDATE_FEED").ok().as_deref());
        let feed_url = format!("{feed_base}latest.yml");
        let text = fetch_update_text(&feed_url, Duration::from_secs(30))?;
        let effective_version = std::env::var("COVE_SMOKE_CURRENT_VERSION")
            .ok()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| current_version.to_string());
        let plan = plan_update(&feed_base, &text, &effective_version)?
            .ok_or_else(|| "update feed is not newer than this build".to_string())?;
        log_update(&user_data, &format!("found {}", plan.version));
        log_update(&user_data, "downloading 0%");
        let bytes = fetch_update_bytes(&plan.url)?;
        log_update(&user_data, "downloading 100%");
        let signature = fetch_update_text(&plan.signature_url, Duration::from_secs(30))?;
        let path = stage_verified_update(
            &user_data,
            &plan,
            &bytes,
            &signature,
            &update_public_key(true),
        )?;
        log_update(&user_data, "signature ok");
        log_update(&user_data, &format!("downloaded {}", plan.version));
        let staged = std::fs::read(&path)
            .map_err(|error| format!("staged installer could not be read: {error}"))?;
        if staged != bytes {
            return Err("staged installer bytes did not match the download".to_string());
        }
        Ok((plan, path, bytes.len()))
    })();
    match result {
        Ok((plan, path, bytes)) => {
            println!(
                "update smoke version={} file={} bytes={bytes} sha512=ok signature=ok",
                plan.version, plan.file_name
            );
            println!("update smoke staged path={}", path.display());
            if apply {
                println!("update smoke applying path={}", path.display());
                if let Err(error) = launch_installer(&path) {
                    eprintln!("update smoke failed: installer launch: {error}");
                    return 1;
                }
            }
            println!("update smoke ok");
            0
        }
        Err(error) => {
            log_update(&user_data, &format!("error: {error}"));
            eprintln!("update smoke failed: {error}");
            1
        }
    }
}

/// Starts the Tauri application.
pub fn run() {
    let config = DesktopConfig::from_env();
    let smoke = config.options.smoke;
    let smoke_call = config.options.smoke_call;
    let smoke_tray = config.options.smoke_tray;
    let smoke_update = config.options.smoke_update;
    let smoke_alert = config.options.smoke_alert();
    let startup_hidden = config.options.hidden;
    let managed_config = config.clone();
    let staged_update: Arc<Mutex<Option<StagedUpdate>>> = Arc::new(Mutex::new(None));
    let staged_for_state = staged_update.clone();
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
            cove_capture_picker,
            cove_update_state,
            cove_restart_update,
            cove_set_tray_icon,
            cove_sign_in,
            cove_two_factor,
            cove_forgot_password,
            cove_reset_password
        ])
        .manage(DesktopState::new(managed_config, staged_for_state))
        // One app-wide handler covers the window menu and the tray menu.
        .on_menu_event(|app, event| handle_menu_event(app, event.id().as_ref()))
        .setup(move |app| {
            // Dark preferred color scheme keeps WebView2's native date and time
            // picker popup dark even when Windows uses a light theme.
            app.set_theme(Some(tauri::Theme::Dark));
            let handle = app.handle().clone();
            register_notification_actions(&handle);
            if smoke_update {
                let version = config.version();
                let apply = config.options.smoke_update_apply;
                let smoke_handle = handle.clone();
                std::thread::spawn(move || {
                    let code = run_update_smoke(&smoke_handle, version, apply);
                    smoke_handle.exit(code);
                });
                return Ok(());
            }
            if smoke_alert {
                if smoke_tray {
                    if let Err(error) = setup_tray(app) {
                        log_failure(&handle, "tray is unavailable", &error.to_string());
                        eprintln!("tray call alert smoke failed: tray icon did not start");
                        handle.exit(1);
                        return Ok(());
                    }
                    if let Err(error) = create_main_window(&handle, &config, false) {
                        eprintln!("tray call alert smoke failed: {error}");
                        handle.exit(1);
                        return Ok(());
                    }
                }
                let smoke_handle = handle.clone();
                tauri::async_runtime::spawn(async move {
                    run_alert_smoke(smoke_handle, smoke_tray).await;
                });
                return Ok(());
            }
            if !smoke && !smoke_call && packaged() {
                ensure_default_startup(&current_exe(), &user_data_dir(&handle));
            }
            if !smoke && !startup_hidden {
                if let Err(error) = create_splash(&handle) {
                    log_failure(&handle, "splash failed", &error);
                }
            }
            // The tray exists before the main page can call its icon command.
            if !smoke && !smoke_call {
                if let Err(error) = setup_tray(app) {
                    log_failure(&handle, "tray is unavailable", &error.to_string());
                }
            }
            // Smoke must show the shell window so WebView2 delivers its
            // page-load event; a never-visible window can stay unloaded.
            create_main_window(&handle, &config, smoke).map_err(std::io::Error::other)?;
            let startup_handle = handle.clone();
            tauri::async_runtime::spawn(async move {
                startup_window_flow(startup_handle, startup_hidden).await;
            });
            if smoke {
                let timeout_handle = handle.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(45)).await;
                    eprintln!("[cove] smoke timeout");
                    timeout_handle.exit(1);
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
                        *state
                            .last_tray_show
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
                        let _ = window.hide();
                        // Close to the tray stays quiet. The tray icon and its
                        // menu already show that Cove is still running.
                    }
                }
                tauri::WindowEvent::Focused(true) if label == "main" => {
                    let state = app.state::<DesktopState>();
                    if !state.config.options.smoke {
                        let last = state.last_update_check.load(Ordering::SeqCst);
                        let now = unix_ms().max(0) as u64;
                        if last > 0 && now.saturating_sub(last) > UPDATE_CHECK_MS {
                            let handle = app.clone();
                            std::thread::spawn(move || check_updates_blocking(&handle, false));
                        }
                    }
                }
                tauri::WindowEvent::CloseRequested { .. } if label == "login" => {
                    let state = app.state::<DesktopState>();
                    let allowed = state.allow_login_close.swap(false, Ordering::SeqCst);
                    // Node's sign-in `closed` handler also keeps the app alive
                    // while the sign-in window hands over to the main window.
                    if !allowed
                        && !state.switching_to_app.load(Ordering::SeqCst)
                        && !state.quitting.load(Ordering::SeqCst)
                        && !state.config.options.smoke
                    {
                        state.quitting.store(true, Ordering::SeqCst);
                        app.exit(0);
                    }
                }
                tauri::WindowEvent::Destroyed if label.starts_with("call-popup-") => {
                    let state = app.state::<DesktopState>();
                    let closed_id = {
                        let mut popups = state
                            .popups
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        popups
                            .iter()
                            .position(|entry| entry.label == label)
                            .map(|index| popups.remove(index).id)
                    };
                    if let Some(id) = closed_id {
                        remember_popup_close(app, &id, false);
                    }
                    layout_call_popups(app);
                }
                _ => {}
            }
        })
        .build(tauri::generate_context!());
    let result = match app {
        Ok(app) => {
            app.run(|handle, event| {
                if let tauri::RunEvent::ExitRequested { api, .. } = event {
                    let state = handle.state::<DesktopState>();
                    let alert_smoke =
                        state.config.options.smoke_call || state.config.options.smoke_tray;
                    if alert_smoke && !state.quitting.load(Ordering::SeqCst) {
                        // Closing the last call popup in `--smoke-call` must not
                        // end the process before the smoke lines are printed.
                        api.prevent_exit();
                    }
                }
            });
            Ok(())
        }
        Err(error) => Err(error),
    };
    match result {
        Ok(()) => {
            let staged = staged_update
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .take()
                .map(|update| update.path);
            if let Some(path) = staged {
                if let Err(error) = launch_installer(&path) {
                    eprintln!("Cove installer could not start: {error}");
                }
            }
        }
        Err(error) => {
            eprintln!("Cove desktop stopped with an error: {error}");
            std::process::exit(1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_app_urls_require_an_exact_local_origin() {
        assert!(is_tauri_local_url("http://tauri.localhost/index.html"));
        assert!(is_tauri_local_url("https://tauri.localhost/app"));
        assert!(is_tauri_local_url("tauri://localhost/index.html"));
        assert!(is_tauri_local_url("http://ipc.localhost/"));
        assert!(!is_tauri_local_url("http://tauri.localhost.evil.example/"));
        assert!(!is_tauri_local_url("http://tauri.localhost@evil.example/"));
        assert!(!is_tauri_local_url("https://tauri.localhost:8443/"));
        assert!(!is_tauri_local_url("tauri://evil/index.html"));
        assert!(!is_tauri_local_url("https://evil.example/"));
    }

    #[test]
    fn tray_reopen_collapses_a_double_click_burst() {
        let base = Instant::now();
        let at = |ms: u64| base + Duration::from_millis(ms);
        assert!(tray_show_allowed(None, at(0)));
        let opened = at(0);
        assert!(!tray_show_allowed(Some(opened), at(50)));
        assert!(!tray_show_allowed(Some(opened), at(999)));
        assert!(tray_show_allowed(Some(opened), at(1_000)));
        // A slow double click stays one reopen; close-to-tray resets to None.
        assert!(!tray_show_allowed(Some(at(1_000)), at(1_500)));
        assert!(tray_show_allowed(None, at(1_200)));
    }

    #[test]
    fn notice_clicks_wait_for_ready_and_loaded_and_keep_the_newest() {
        assert!(!notice_click_can_emit(false, false));
        assert!(!notice_click_can_emit(true, false));
        assert!(!notice_click_can_emit(false, true));
        assert!(notice_click_can_emit(true, true));

        let mut queue = Vec::new();
        for index in 0..(MAX_PENDING_NOTICE_CLICKS + 5) {
            push_pending_notice_click(&mut queue, &format!("n{index}"));
        }
        assert_eq!(queue.len(), MAX_PENDING_NOTICE_CLICKS);
        assert_eq!(queue.first().map(String::as_str), Some("n5"));
        assert_eq!(queue.last().map(String::as_str), Some("n36"));
    }
}
