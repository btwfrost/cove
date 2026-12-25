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
  path: it checks the feed version, selects the Windows `.exe`, requires a
  non-empty base64 SHA-512, verifies the SHA-512 and optional byte size, and only
  then writes `updates/Cove-<version>-setup.exe`. A missing or blank checksum
  fails with `update feed has no checksum` before download. `--smoke-update`
  exercises the whole local feed download, verification and staging flow without
  showing a dialog or starting the installer; a wrong hash and a missing
  checksum must fail without staging a file.
- `scripts/checks/rust-desktop-smoke.mjs` runs the built release exe through
  `--smoke`, `--smoke-call`, `--smoke-tray` and three `--smoke-update` feeds
  (good, wrong SHA-512 and missing SHA-512) with a fresh temporary profile and a
  local HTTP stub.
- `scripts/prepare-rust-desktop-release.mjs` renames the Tauri NSIS output
  `Cove_<version>_x64-setup.exe` to the site/release name
  `Cove-<version>-setup.exe`, renames an optional `.sig` next to it, and writes
  `latest.yml` with the base64 SHA-512, byte size and release date. The format
  matches both the Rust updater parser and the existing release feed layout.
  `--require-signature` fails when a non-empty `.sig` is missing.
- `.github/workflows/rust-desktop-release.yml` is the manual guarded signing and
  publish workflow. It checks out the input tag; with signing secrets configured
  it requires the tag to contain the Rust desktop crate and equal
  `v<version>`. With no signing secrets it skips the build and publish; a
  partial set fails before the build, including a Tauri private key without
  `TAURI_SIGNING_PUBLIC_KEY`. With `WINDOWS_CERTIFICATE`,
  `WINDOWS_CERTIFICATE_PASSWORD`, `TAURI_SIGNING_PRIVATE_KEY`,
  `TAURI_SIGNING_PUBLIC_KEY` and optional `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`
  it imports the PFX, builds the NSIS installer with Authenticode signing and a
  timestamp, runs the desktop smoke checks, prepares the renamed installer and
  `latest.yml`, signs the installer with `tauri signer sign --app-version`,
  verifies the Tauri `.sig` cryptographically with the public key and checks its
  signed file name and app version (`examples/verify-tauri-signature.rs` using
  `minisign-verify`), checks the installer Authenticode signature and the
  `latest.yml` SHA-512, and uploads the signed files as an artifact.
  `publish=true` is a second opt-in; it uploads
  `Cove-<version>-setup.exe`, `Cove-<version>-setup.exe.sig` and `latest.yml` to
  the existing release and refuses to overwrite matching assets.
- `.github/workflows/rust-desktop-windows.yml` runs format, clippy,
  `cargo test -p cove-desktop --features gui`, builds the NSIS installer with
  `npx --yes @tauri-apps/cli@2 build --features gui --bundles nsis`, runs the
  desktop smoke script against the release exe, prepares the renamed installer
  and `latest.yml`, and runs
  `scripts/checks/rust-desktop-signing-dry-run.mjs`. The dry-run script creates
  temporary Tauri keys in the system temp folder, signs a temporary copy of the
  prepared installer, verifies the `.sig` with the public key, file name and
  app version, rejects a wrong version, wrong key, tampered installer and
  renamed installer, checks `latest.yml` SHA-512 and deletes the temp files. The workflow then uploads
  only the unsigned artifacts. It does not use repository signing secrets,
  publish, or replace Electron release jobs.
- Local checks on 25 December 2026 passed: `cargo fmt --all -- --check`,
  `cargo clippy -p cove-desktop --features gui --all-targets -- -D warnings`,
  20 GUI tests (including missing-checksum rejection), 5 verifier unit tests,
  the Tauri release NSIS
  build, all six desktop smoke checks (`--smoke`, `--smoke-call`, `--smoke-tray`,
  good, wrong-hash and missing-checksum `--smoke-update`), release preparation
  with a temporary `.sig` rename and `--require-signature` failure check, and the
  two Node R2 DELETE signing regression tests in
  `scripts/checks/r2-signing.mjs` (`check:regressions`).
- Local signing dry run on 25 December 2026 passed end to end against the built
  `Cove-1.0.20-setup.exe`: generated temporary Tauri keys in the system temp
  folder, signed a copy, verified the signature with the public key, signed file
  name and version, rejected wrong version, wrong key, tampered bytes and a
  renamed copy, checked `latest.yml` SHA-512, and removed the temp folder. The dry-run keys were
  temporary and no repository or GitHub secrets were added.
- Earlier manual Windows checks recorded login to the main window, a live DM
  call popup (Open, Dismiss, call-end close), screen/mic/camera capture from
  an installed NSIS build, and clean install/run/uninstall of the previous
  `Cove_1.0.20_x64-setup.exe`.
- GitHub Actions run 51723796479 (`rust-desktop-windows.yml`, windows-latest)
  passed every step on 25 December 2026: format, clippy, GUI tests, NSIS
  build, desktop smoke, release prep and upload of the unsigned
  `cove-desktop-rust-windows` artifact (3,991,252 bytes zipped).
- GitHub Actions run 51729273465 (`rust-desktop-windows.yml`, windows-latest)
  passed every step on 25 December 2026 after the review fixes: format, clippy,
  20 GUI tests plus 5 verifier unit tests, NSIS build, desktop smoke, release
  prep, temporary-key Tauri signing dry run and upload of the unsigned
  `cove-desktop-rust-windows` artifact. Run 51729273349
  (`rust-desktop-release.yml`, tag `v1.0.20`, `publish=false`) passed the
  updated no-secrets guard and skip notice; build, sign, upload and publish
  steps were skipped.

## Latest release check (25 December 2026)

- The release exe smoke checks pass locally against a temp profile, including
  rejection of a missing SHA-512. The site download and Electron production
  release still use Electron's `desktop/builds/latest.yml` and
  `Cove-1.0.20-setup.exe`. The new release workflow is guarded and has not
  published anything; the signed path needs repository secrets (including
  `TAURI_SIGNING_PUBLIC_KEY`) and has not been live-run yet. A manual dispatch
  with tag `v1.0.20` and `publish=false` (GitHub Actions run 51726607707)
  passed the no-secrets guard and skip notice; all build, sign, upload and
  publish steps were skipped. The Tauri signing and verification path passed a
  local dry run with temporary keys against the built installer.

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
7. **Updates**: the local feed check, required SHA-512, size/SHA-512
   verification and staging path now pass in automated smoke, including
   rejection of a wrong hash and a missing checksum. Still point the updater at
   a real signed release feed and test check, download, install, restart and
   manual-update error dialogs on Windows.
8. **Signing and publish**: `.github/workflows/rust-desktop-release.yml` is
   added with repository-secret guards, Authenticode signing, Tauri updater
   signing, cryptographic Tauri signature verification, signature checks,
   artifact upload and guarded publish. The signed path has not been run because
   no signing secrets are configured. Add the secrets in `docs/CODE_SIGNING.md`
   (including `TAURI_SIGNING_PUBLIC_KEY`), bump the desktop version, push a tag
   and create the release, then run the workflow with `publish=false`, inspect
   the signed artifact, and run it again with `publish=true`. Keep Electron
   release jobs until this is verified.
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
- In parallel, configure the secrets and verify 8 (signing/publish) and test 7
  (updater against the signed release feed).
- Last, run 9 on a clean machine and a small opt-in beta beside Electron.

Only after the beta passes should Electron production builds be retired.
Until then, use the Electron `.exe` for users who need the current Windows
app. A fully working Rust clone cannot be promised on a date until items 1-10
are checked off and signed off on Windows; an estimate should be made from the
resulting task list, not guessed here.
