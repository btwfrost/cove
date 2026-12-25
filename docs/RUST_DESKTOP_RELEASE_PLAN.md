# Rust Windows desktop release plan

Updated: 25 December 2026.

Status: **not a full replacement yet**. Production Windows builds still use
Electron (`desktop/`, `.github/workflows/desktop-windows.yml` and
`desktop-release.yml`). Rust `cove-desktop` is a Tauri 2 shell at version
`1.0.20` behind the `gui` feature.

## What exists now

- Local login window, 2FA, forgot/reset, Turnstile embed and cookie session
  check; login closes into the splash and main WebView.
- Splash, main window, single instance and session handover. The splash uses a
  `data-tauri-drag-region` so it can still be moved in WebView2 (the Electron
  CSS drag region does not move a Tauri window).
- Native call popup, notification bridge, tray/menu code, permission handler,
  external links through `ShellExecuteW`, update download with SHA-512 check
  and install staging.
- Notification clicks are wired end to end: the web client's
  `coveDesktop.onNoticeClick` listener receives `cove-notice-click` from the
  Tauri shell. Clicks that arrive before the main page is ready or loaded are
  now queued (up to 32, newest kept) and flushed when both `main_ready` and
  `main_loaded` are true, instead of being dropped during sign-in or reload.
  The notification plugin on Windows reports a click only while the toast is
  still on screen, not after it moves to the Action Center.
- The update feed base can be overridden with `COVE_UPDATE_FEED` for a
  rehearsal or local feed test. Release builds still default to the GitHub
  latest release feed.
- A separate Windows CI workflow,
  `.github/workflows/rust-desktop-windows.yml`, runs format, clippy,
  `cargo test -p cove-desktop --features gui`, builds the NSIS installer with
  `npx --yes @tauri-apps/cli@2 build --features gui --bundles nsis`, and
  uploads the unsigned installer artifact. It does not sign, publish, or
  replace Electron release jobs.
- On this Windows machine the same command built a fresh
  `rust/target/release/bundle/nsis/Cove_1.0.20_x64-setup.exe` (3.85 MiB), and
  `cargo fmt --check`, clippy and 19 GUI tests passed. Earlier manual Windows
  checks recorded login to the main window, a live DM call popup (Open,
  Dismiss, call-end close), screen/mic/camera capture from an installed NSIS
  build, and clean install/run/uninstall of the previous `Cove_1.0.20_x64-setup.exe`.

## Latest release check (25 December 2026)

- The rebuilt release `rust/target/release/cove-desktop.exe` passed
  `--smoke` and `--smoke-call` against the isolated Fly URL (the main window
  loaded the real app URL and the call popup showed, checked and closed). The
  NSIS installer was not rebuilt after the smoke URL change.
- The site download still uses Electron's `desktop/builds/latest.yml` and
  expects `Cove-1.0.20-setup.exe`; Tauri's default NSIS output is
  `Cove_1.0.20_x64-setup.exe` and Tauri uses a separate updater manifest.
  Publishing the Rust installer on the site needs matching file names and a
  signed updater feed, plus the retest items below. Production download and
  Electron release workflows were not changed.

## Remaining work before it can replace the Electron `.exe`

1. **Notification behavior retest**: the click path and queue are implemented,
   but run a live Windows click test with the main window hidden, after a
   reload, and while the app restarts. Remember the plugin limit: on Windows a
   click is reported only while the toast is on screen.
2. **Tray and menus**: confirm tray alert behavior, menu auto-hide, the login
   menu, right-click/quit/about entries and icon states match Electron. Tauri
   has no direct `autoHideMenuBar` or spellcheck setter; these still differ.
3. **Window and call flags**: review call popup topmost level, movable and
   fullscreenable flags, `devtools` flags, unminimize on restore and startup
   visibility. The call popup has no drag region and is not resizable; Electron
   also sets explicit non-movable/non-fullscreenable flags.
4. **Permissions and capture**: retest microphone, camera and monitor capture
   on a clean installed build, including WebView2 screen-picker differences and
   permission denial paths.
5. **External links and session edge cases**: open a real external link; test
   expired session, sign-out, 2FA/password-reset and Turnstile on Windows.
6. **Deep links**: decide whether the Windows app needs protocol links. If yes,
   add Tauri deep-link registration and test warm and cold starts. The Electron
   app does not appear to register one either, so this may be a product choice.
7. **Updates**: point the Tauri updater at a real signed release feed and test
   check, download, SHA-512 verification, install and restart. `COVE_UPDATE_FEED`
   now lets a test use a local feed, but no end-to-end feed test has run yet.
   Confirm error messages and manual-update fallback match Electron.
8. **Signing and publish**: add code signing and Tauri updater signing to the
   Windows workflow using repository secrets (for example a Windows code-signing
   certificate/service and `TAURI_SIGNING_PRIVATE_KEY` /
   `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`), then add a guarded publish job for
   the installer and updater manifest. Do not add fake keys to the workflow.
   Keep Electron release jobs until this is verified.
9. **Fresh smoke on a clean Windows machine or VM**: install from the CI
   artifact, run login, guild/channel/message, DM/call, popup, screen/mic/camera,
   tray close/reopen, update install, and uninstall. A `--smoke --hidden` run
   on this build machine timed out without output, so the fresh live smoke was
   not completed in this pass.
10. **Decide bundled vs remote web UI**: the Rust desktop currently loads the
    Cove web client. Confirm whether the release should embed the Rust web
    assets and how it behaves when the server is unreachable.

## Suggested order and time estimate

No reliable calendar date can be given from the current gap list. The smallest
credible path is:

- First, close defects 1-4 and 9 on one Windows test machine; this is the
  critical path and needs live Windows GUI time.
- In parallel, finish 8 (signing/publish) and 7 (updater against the test feed).
- Last, run 9 on a clean machine and a small opt-in beta beside Electron.

Only after the beta passes should Electron production builds be retired.
Until then, use the Electron `.exe` for users who need the current Windows
app. A fully working Rust clone cannot be promised on a date until items 1-10
are checked off and signed off on Windows; an estimate should be made from the
resulting task list, not guessed here.
