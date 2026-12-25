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
  queued (up to 32, newest kept) and flushed when both `main_ready` and
  `main_loaded` are true, instead of being dropped during sign-in or reload.
  The notification plugin on Windows reports a click only while the toast is
  still on screen, not after it moves to the Action Center.
- `COVE_UPDATE_FEED` overrides the update feed base for a rehearsal or local
  feed test, and `COVE_USER_DATA_DIR` isolates the app's own data
  (`updater.log`, prefs and staged updates) under a chosen folder.
- The updater logic now has a shared `plan_update` and `stage_update_bytes`
  path: it checks the feed version, selects the Windows `.exe`, verifies the
  base64 SHA-512 and byte size, and only then writes
  `updates/Cove-<version>-setup.exe`. `--smoke-update` exercises the whole
  local feed download, verification and staging flow without showing a dialog
  or starting the installer; a wrong hash must fail without staging a file.
- `scripts/checks/rust-desktop-smoke.mjs` runs the built release exe through
  `--smoke`, `--smoke-call`, `--smoke-tray` and `--smoke-update` with a fresh
  temporary profile and a local HTTP stub. It also checks that a wrong SHA-512
  is rejected.
- `scripts/prepare-rust-desktop-release.mjs` renames the Tauri NSIS output
  `Cove_<version>_x64-setup.exe` to the site/release name
  `Cove-<version>-setup.exe` and writes `latest.yml` with the base64 SHA-512,
  byte size and release date. The format matches both the Rust updater parser
  and the existing release feed layout.
- `.github/workflows/rust-desktop-windows.yml` runs format, clippy,
  `cargo test -p cove-desktop --features gui`, builds the NSIS installer with
  `npx --yes @tauri-apps/cli@2 build --features gui --bundles nsis`, runs the
  desktop smoke script against the release exe, prepares the renamed installer
  and `latest.yml`, and uploads those unsigned artifacts. It does not sign,
  publish, or replace Electron release jobs.
- Local checks on 25 December 2026 passed: `cargo fmt --all -- --check`,
  `cargo clippy -p cove-desktop --features gui --all-targets -- -D warnings`,
  20 GUI tests, the Tauri release NSIS build
  (`Cove_1.0.20_x64-setup.exe`, 3.86 MiB), all five desktop smoke checks
  (`--smoke`, `--smoke-call`, `--smoke-tray`, good and bad `--smoke-update`),
  and release preparation (`Cove-1.0.20-setup.exe`, 4,051,573 bytes with a
  matching `latest.yml`).
- Earlier manual Windows checks recorded login to the main window, a live DM
  call popup (Open, Dismiss, call-end close), screen/mic/camera capture from
  an installed NSIS build, and clean install/run/uninstall of the previous
  `Cove_1.0.20_x64-setup.exe`.
- GitHub Actions run 51723796479 (`rust-desktop-windows.yml`, windows-latest)
  passed every step on 25 December 2026: format, clippy, GUI tests, NSIS
  build, desktop smoke, release prep and upload of the unsigned
  `cove-desktop-rust-windows` artifact (3,991,252 bytes zipped).

## Latest release check (25 December 2026)

- The release exe smoke checks pass locally against a temp profile. The site
  download and Electron production release still use Electron's
  `desktop/builds/latest.yml` and `Cove-1.0.20-setup.exe`; the Rust workflow
  now prepares matching unsigned files, but nothing has been published to a
  release and the production download was not changed.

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
6. **Deep links**: the Electron app does not register a protocol handler, so
   keep none for parity unless a product requirement says otherwise.
7. **Updates**: the local feed check, download, size/SHA-512 verification and
   staging path now pass in automated smoke, including rejection of a wrong
   hash. Still point the updater at a real signed release feed and test check,
   download, install, restart and manual-update error dialogs on Windows.
8. **Signing and publish**: add code signing and Tauri updater signing to the
   Windows workflow using repository secrets (for example a Windows
   code-signing certificate/service and `TAURI_SIGNING_PRIVATE_KEY` /
   `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`), then add a guarded publish job for
   `Cove-<version>-setup.exe` and `latest.yml`. Do not add fake keys to the
   workflow. Keep Electron release jobs until this is verified.
9. **Fresh smoke on a clean Windows machine or VM**: install from the CI
   artifact, run login, guild/channel/message, DM/call, popup,
   screen/mic/camera, tray close/reopen, update install, and uninstall. The
   exe smoke script covers the shell window, call popup, tray alert and local
   update feed; a clean installed build still needs the full interactive run.
10. **Bundled vs remote web UI**: keep the remote Cove web UI like Electron
    instead of duplicating web assets inside the desktop exe. The Rust server
    also serves `cove-web` on the same origin; check the server-unreachable
    screen before release.

## Suggested order and time estimate

No reliable calendar date can be given from the current gap list. The smallest
credible path is:

- First, close defects 1-5 and 9 on one Windows test machine; this is the
  critical path and needs live Windows GUI time.
- In parallel, finish 8 (signing/publish) and 7 (updater against the test feed).
- Last, run 9 on a clean machine and a small opt-in beta beside Electron.

Only after the beta passes should Electron production builds be retired.
Until then, use the Electron `.exe` for users who need the current Windows
app. A fully working Rust clone cannot be promised on a date until items 1-10
are checked off and signed off on Windows; an estimate should be made from the
resulting task list, not guessed here.
