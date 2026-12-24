//! Tauri window, tray, menu, single-instance lock and navigation guard.
//!
//! The window loads the configured Cove URL (`COVE_URL`, default
//! `https://covevoice.com`) at `/app`. The Rust web UI handles sign-in on the
//! server, so there is no separate local login window. Notifications, native
//! call popups, camera/screen capture permissions and automatic installer
//! download are not ported here yet.

use crate::{
    ensure_default_startup, log_update, login_startup_enabled, open_external, parse_latest_yml,
    set_login_startup, update_available, DesktopConfig, UPDATE_CHECK_MS, UPDATE_FEED,
};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

/// Shared desktop state held by Tauri.
pub struct DesktopState {
    pub config: DesktopConfig,
    pub quitting: AtomicBool,
}

impl DesktopState {
    fn new(config: DesktopConfig) -> Self {
        Self {
            config,
            quitting: AtomicBool::new(false),
        }
    }
}

fn user_data_dir(app: &tauri::AppHandle) -> std::path::PathBuf {
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("com.cove.desktop"))
}

fn current_exe() -> std::path::PathBuf {
    std::env::current_exe().unwrap_or_default()
}

fn create_main_window(
    app: &tauri::AppHandle,
    config: &DesktopConfig,
) -> Result<(), Box<dyn std::error::Error>> {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        return Ok(());
    }
    let url = config.app_url();
    let parsed = url::Url::parse(&url)?;
    let guard_config = config.clone();
    let hidden = config.options.hidden || config.options.smoke;
    let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(parsed))
        .title("Cove")
        .inner_size(crate::MAIN_WIDTH, crate::MAIN_HEIGHT)
        .min_inner_size(crate::MAIN_MIN_WIDTH, crate::MAIN_MIN_HEIGHT)
        .visible(!hidden)
        .on_navigation(move |url| {
            if guard_config.is_cove_url(url.as_str()) {
                true
            } else {
                if crate::is_http_url(url.as_str()) {
                    open_external(url.as_str());
                }
                false
            }
        })
        .build()?;
    if !hidden {
        let _ = window.show();
        let _ = window.set_focus();
    }
    Ok(())
}

fn show_main(app: &tauri::AppHandle) {
    let created = {
        let state = app.state::<DesktopState>();
        create_main_window(app, &state.config)
    };
    if let Err(error) = created {
        log_update(&user_data_dir(app), &format!("window failed: {error}"));
    }
}

fn check_updates_blocking(app: &tauri::AppHandle) {
    let user_data = user_data_dir(app);
    log_update(&user_data, "checking");
    let client = match reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
    {
        Ok(client) => client,
        Err(error) => {
            log_update(&user_data, &format!("error: {error}"));
            return;
        }
    };
    let feed = format!("{UPDATE_FEED}latest.yml");
    match client.get(feed).send().and_then(|reply| reply.text()) {
        Ok(text) => match parse_latest_yml(&text) {
            Some(latest) => {
                let current = app.state::<DesktopState>().config.version();
                if update_available(current, &latest) {
                    log_update(&user_data, &format!("found {latest}"));
                } else {
                    log_update(&user_data, "current");
                }
            }
            None => log_update(&user_data, "error: update feed has no version"),
        },
        Err(error) => log_update(&user_data, &format!("error: {error}")),
    }
}

fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Open Cove", true, None::<&str>)?;
    let check = MenuItem::with_id(app, "updates", "Check for updates", true, None::<&str>)?;
    let startup = CheckMenuItem::with_id(
        app,
        "startup",
        "Start Cove when Windows starts",
        true,
        login_startup_enabled(),
        None::<&str>,
    )?;
    let sep_one = PredefinedMenuItem::separator(app)?;
    let sep_two = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "Quit Cove", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &check, &sep_one, &startup, &sep_two, &quit])?;
    let startup_item = startup.clone();
    let icon = Image::from_bytes(include_bytes!("../icons/icon.png"))?;
    TrayIconBuilder::with_id("cove-tray")
        .icon(icon)
        .tooltip("Cove")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| match event.id().as_ref() {
            "open" => show_main(app),
            "updates" => {
                let handle = app.clone();
                std::thread::spawn(move || check_updates_blocking(&handle));
            }
            "startup" => {
                let enabled = !startup_item.is_checked().unwrap_or(false);
                let user_data = user_data_dir(app);
                if set_login_startup(&current_exe(), &user_data, enabled) {
                    let _ = startup_item.set_checked(enabled);
                }
            }
            "quit" => {
                app.state::<DesktopState>()
                    .quitting
                    .store(true, Ordering::SeqCst);
                app.exit(0);
            }
            _ => {}
        })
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

/// Starts the Tauri application.
pub fn run() {
    let config = DesktopConfig::from_env();
    let smoke = config.options.smoke;
    let startup_hidden = config.options.hidden;
    let managed_config = config.clone();
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main(app);
        }))
        .manage(DesktopState::new(managed_config))
        .setup(move |app| {
            let handle = app.handle().clone();
            if !smoke && !startup_hidden {
                ensure_default_startup(&current_exe(), &user_data_dir(&handle));
            }
            setup_tray(app)?;
            create_main_window(&handle, &config)
                .map_err(|error| Box::<dyn std::error::Error>::from(error.to_string()))?;
            if smoke {
                let smoke_handle = handle.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(1_500)).await;
                    smoke_handle.exit(0);
                });
            } else if !startup_hidden {
                let update_handle = handle.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(15)).await;
                    loop {
                        let check_handle = update_handle.clone();
                        tauri::async_runtime::spawn_blocking(move || {
                            check_updates_blocking(&check_handle);
                        });
                        tokio::time::sleep(Duration::from_millis(UPDATE_CHECK_MS)).await;
                    }
                });
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    let state = window.app_handle().state::<DesktopState>();
                    if !state.quitting.load(Ordering::SeqCst) && !state.config.options.smoke {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
            }
        })
        .run(tauri::generate_context!());
    if let Err(error) = app {
        eprintln!("Cove desktop stopped with an error: {error}");
        std::process::exit(1);
    }
}
