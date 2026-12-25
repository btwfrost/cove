# Rust Windows desktop release plan

Status: **not a full replacement yet**. Production Windows builds still use
Electron (`desktop/`, `.github/workflows/desktop-windows.yml` and
`desktop-release.yml`). Rust `cove-desktop` is a Tauri 2 shell at version
`1.0.20` behind the `gui` feature.

## What exists now

- Local login window, 2FA, forgot/reset, Turnstile embed and cookie session
  check; login closes into the splash and main WebView.
- Splash, main window, single instance and session handover.
- Native call popup, notification bridge, tray/menu code, permission handler,
  external links through `ShellExecuteW`, update download with SHA-512 check
  and install staging.
- Earlier manual Windows checks recorded login to the main window, a live DM
  call popup (Open, Dismiss, call-end close), screen/mic/camera capture from
  an installed NSIS build, clean install/run/uninstall of
  `Cove_1.0.20_x64-setup.exe`, and 16 `cargo test -p cove-desktop --features gui`
  tests plus a GUI build.

## Remaining work before it can replace the Electron `.exe`

1. **Notification behavior**: finish notification-click handling across page
   reload, app focus and tray interaction. The earlier click path was removed
   as incomplete; test a click while the main window is hidden and while the
   app is restarted.
2. **Tray and menus**: confirm tray alert behavior, menu auto-hide, the login
   menu, right-click/quit/about entries and icon states match Electron.
3. **Window and call flags**: review call popup topmost level, movable and
   fullscreenable flags, `devtools` flags, unminimize on restore and startup
   visibility.
4. **Permissions and capture**: retest microphone, camera and monitor capture
   on a clean installed build, including WebView2 screen-picker differences and
   permission denial paths.
5. **External links and session edge cases**: open a real external link; test
   expired session, sign-out, 2FA/password-reset and Turnstile on Windows.
6. **Deep links**: decide whether the Windows app needs protocol links. If yes,
   add Tauri deep-link registration and test warm and cold starts. The Electron
   app does not appear to register one either, so this may be a product choice.
7. **Updates**: point the Tauri updater at a real signed release feed; test
   check, download, SHA-512 verification, install and restart. Confirm error
   messages and manual-update fallback match Electron.
8. **Installer and signing**: add a Windows CI job that builds
   `cove-desktop` with `gui`, creates the NSIS installer, signs it with the
   release certificate, and publishes the installer/latest manifest. Keep
   Electron release jobs until the Tauri feed is verified.
9. **Fresh smoke on a clean Windows machine or VM**: install from the CI
   artifact, run login, guild/channel/message, DM/call, popup, screen/mic/camera,
   tray close/reopen, update install, and uninstall. Record results.
10. **Decide bundled vs remote web UI**: the Rust desktop currently loads the
    Cove web client. Confirm whether the release should embed the Rust web
    assets and how it behaves when the server is unreachable.

## Suggested order and time estimate

No reliable calendar date can be given from the current gap list. The smallest
credible path is:

- First, close defects 1-4 and 9 on one Windows test machine; this is the
  critical path and needs live Windows GUI time.
- In parallel, do 8 (CI/signing/release feed) and 7 (updater against the test
  feed).
- Last, run 9 on a clean machine and a small opt-in beta beside Electron.

Only after the beta passes should Electron production builds be retired.
Until then, use the Electron `.exe` for users who need the current Windows
app. A fully working Rust clone cannot be promised on a date until items 1-10
are checked off and signed off on Windows; an estimate should be made from the
resulting task list, not guessed here.
