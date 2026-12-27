# Rust Windows desktop release plan

Updated: 27 December 2026.

Status: **default Windows download** (switched 27 December 2026). The Node and
Rust sites serve **Cove Rust Preview** from `/download/windows`, `/download/exe`
and `/download/rust`; the standard Electron app stays available at
`/download/standard` and `/download/electron`, and `releases/latest` remains
Electron `v1.0.38`. Rust `cove-desktop` is a Tauri 2 shell at version `1.0.36`
behind the `gui` feature, published as **Cove Rust Preview** on its own
pre-release and rolling update feed. It installs beside Electron and does not
replace it.

## Current Rust Preview (1.0.36, 26 December 2026)

- `rust-v1.0.36` is a pre-release at
  <https://github.com/btwfrost/cove/releases/tag/rust-v1.0.36>; Electron
  `v1.0.38` is a separate, non-prerelease release. The rolling `rust-latest`
  pre-release holds `1.0.36` with `Cove-Rust-Preview-setup.exe` (3,964,324
  bytes, SHA-256
  `24a7971646a8d49675f3a288f9e623b0604d3120626f1558f92987388435ce2e`), its
  signed `.sig` and `latest.yml`. `releases/latest` is Electron `v1.0.38`.
- Guarded release run 51948588343 passed format, clippy, tests, Node
  database/account parity, the Rust web browser check, the seven smoke checks,
  signing, signature/feed verification and publish, then updated the rolling
  feed. The versioned and rolling installers are identical, and both
  `latest.yml` SHA-512 values and both `.sig` files were verified from the
  downloaded assets.
- Electron release run 51948588175 published `Cove-1.0.38-setup.exe` (122,083,683
  bytes, SHA-256
  `7b8ff03caa1d1669208f3e35285f0d52e2addc858475b9a60731bc3696637fea`),
  its `.blockmap` and `latest.yml`; the downloaded assets match the local build.
  Checks run 51948484157, `Desktop macOS build`, `Desktop Windows build` and
  `Rust desktop Windows build` passed for `v1.0.38`. Fly deployment 299 serves
  the matching web build and `/api/config` reports `desktopVersion: "1.0.38"`
  and `rustDesktopVersion: "1.0.36"`.
- Shared 1.0.38/1.0.36 fixes: `room_finished` now clears seats by the webhook
  finish time with room creation time only as a fallback, and a delayed
  `participant_left` clears only older seat copies on every machine when a
  newer seat exists. Rust DM load failures show an error and Try again button.
  These builds include the 1.0.37/1.0.35 changes: immediate cached DM
  switching, live SFU bitrate changes (Studio 96 to Low 32 kbps) and stale
  webhook guards. Checks: Node webhook tests 2 passed, Rust webhook test
  passed, Node regressions 57 passed, Rust browser check 86 passed, and the
  earlier Rust live SFU check passed 62.
- In-place updates on 26 December 2026: installed published Cove 1.0.37
  found and downloaded 1.0.38 from the production feed, installed it in place
  after **Restart now**, and reopened as 1.0.38. Installed published Cove Rust
  Preview 1.0.35 found and downloaded 1.0.36, verified its signature, installed
  it in place after **Restart now**, and reopened as 1.0.36; the restarted app
  logged the production feed as current.
- Real production calls on 26 December 2026: installed Cove 1.0.38 and Cove
  Rust Preview 1.0.36 signed in as two temporary production accounts and made
  two direct calls. In both calls Rust showed the incoming call popup
  (`ringing=on`) and Accept closed it. Both apps reached the connected call
  bar, RTP flowed both ways, and Leave from Cove 1.0.38 (first call) and from
  Rust 1.0.36 (second call) each cleared both call bars. The first call used
  the default Turtle Beach headset devices. The physical microphone returned
  zero samples even though Windows showed its endpoints unmuted, so real
  microphone audio could not be confirmed. Test tones supplied as the capture
  input in both apps reached both remote streams (mean RMS 0.26, peak 0.38 on
  each side; 368 RTP packets each way), confirming decoded audio both ways.
  The temporary accounts were deleted.
- Earlier real production call on 26 December 2026 (before this patch):
  installed Electron 1.0.36 and installed Cove Rust Preview 1.0.34 signed in as
  two temporary production accounts and placed a direct call with the real
  Turtle Beach headset. Rust showed the incoming call card and native popup
  (`ringing=on`); Accept closed the popup. Both apps showed the connected call
  UI and playing remote audio, with RTP in both directions (626 inbound,
  625–626 outbound packets per side after 12.5 s). Leave cleared both call
  bars. The temporary accounts were deleted.
- Not repeated this round: update from `1.0.34` to `1.0.35`, clean Windows VM
  install/update/uninstall, and visual WebView2 Turnstile confirmation. The
  production update path from `1.0.33` to `1.0.34` passed earlier (release run
  51932850307).

## Historical: Rust Preview update (v1.0.23 and v1.0.24, 25 December 2026)

- `v1.0.23` is a pre-release at
  <https://github.com/btwfrost/cove/releases/tag/v1.0.23> and `v1.0.24` is at
  <https://github.com/btwfrost/cove/releases/tag/v1.0.24>. The rolling
  `rust-latest` pre-release now holds `1.0.24` with
  `Cove-Rust-Preview-setup.exe` (4,038,784 bytes, SHA-256
  `f2843c27e2e12746484e470ea2b9a542356cc2c9a68222b25c17536e82048378`), its
  re-signed `.sig` and `latest.yml`. `releases/latest` remains Electron
  `v1.0.20`.
- In-app updater verification: the production Tauri public key is embedded from
  `rust/crates/cove-desktop/tauri.pub.key`. Before staging, the app checks the
  feed version and SHA-512/size, fetches the sibling `.sig`, verifies the
  minisign/Tauri signature with `minisign-verify`, and requires the trusted
  comment file name and version to match the feed. `COVE_UPDATE_PUBLIC_KEY` is
  only a smoke/rehearsal override; the shipped app uses the embedded key.
- Release workflow runs 51742836225 (`v1.0.23`, `publish=false`) and
  51743548988 (`v1.0.23`, `publish=true`) passed; run 51744431320
  (`v1.0.24`, `publish=true`) passed and updated the rolling feed. The guard
  checks that `TAURI_SIGNING_PUBLIC_KEY` matches the committed embedded key.
  Both published signed installers and the rolling `1.0.24` asset were
  independently verified against the repository public key and feed SHA-512.
- Real auto-update test on 25 December 2026: the published rolling `1.0.23`
  installer was installed silently. The installed `1.0.23` exe then ran
  `--smoke-update-apply` with no feed or key override. It downloaded `1.0.24`
  from the production rolling feed, logged `signature ok`, verified SHA-512 and
  the production signature, staged and launched the installer, then exited 0.
  File and uninstall registry versions changed to `1.0.24`; installed `1.0.24`
  passed all seven desktop smoke checks and a second production signature
  check. Silent uninstall exited 0 and removed the preview, Start menu shortcut
  and Run value; Electron `Cove.exe` stayed at `1.0.20` with the same SHA-256.
- Login/shell fixes: the blank Turnstile frame was caused by the production
  embed CSP naming only `file:` ancestors while Tauri frames it from
  `http://tauri.localhost`. The Node and Rust embed pages now allow `file:`,
  `http://tauri.localhost`, `https://tauri.localhost` and `tauri://localhost`;
  the reset message accepts the Tauri origin and the script has no-store/CORP
  headers. Fly production deployment 280 is healthy on both machines and the
  live `/turnstile-embed` header includes the Tauri origins. Release builds use
  the Windows GUI subsystem, so no console window opens. The login, splash,
  window titles and menu label now show `Cove Rust Preview` and
  `Built with Rust`.
- Clean Windows VM test is still blocked on this Windows 11 Home host: no
  VirtualBox, VMware, QEMU or Hyper-V tooling, no usable modern Windows ISO and
  no Windows Sandbox, so a clean-VM interactive test was not run. The Turnstile
  widget was not visually confirmed inside WebView2 after the header fix.

## Optional Rust Preview (v1.0.22, 25 December 2026)

> Historical record. The v1.0.23/v1.0.24 section above adds in-app `.sig`
> verification and the real rolling-feed update test.

- Product name `Cove Rust Preview`, identifier `com.cove.desktop.rust`, startup
  value `Cove Rust Preview` and its own `%APPDATA%\com.cove.desktop.rust` data
  directory. The Start menu shortcut, desktop shortcut, uninstall entry and
  startup value do not collide with Electron `Cove` (`com.cove.desktop`).
- `v1.0.22` is published as a pre-release at
  <https://github.com/btwfrost/cove/releases/tag/v1.0.22> with
  `Cove-Rust-Preview-1.0.22-setup.exe`, `.sig` and `latest.yml`.
- The Rust updater reads `https://github.com/btwfrost/cove/releases/download/rust-latest/latest.yml`.
  The rolling `rust-latest` pre-release holds `Cove-Rust-Preview-setup.exe`,
  its re-signed `.sig` (trusted file name matches the stable rolling name) and
  `latest.yml`. Future Rust releases upload to that feed with `--clobber`, so
  installed previews update inside the app without a manual download.
- Website (updated 27 December 2026): Rust Preview is the default
  `/download/windows` download and also serves at `/download/rust`; the
  standard Electron app is at `/download/standard` and `/download/electron`
  (Node and Rust public-site routes). The landing page and `/download` promote
  Rust Preview as the default.
- Guarded release runs: `publish=false` 51737563727 passed; publish run
  51738155926 passed and updated both `v1.0.22` and `rust-latest`. Published
  rolling installer SHA-256 is
  `1b8eca04f09b2541c5ea7ccdf6ac0e56b11cef783593546ab35241f63fc41989`;
  `latest.yml` SHA-512 matches and the rolling/versioned `.sig` trusted names
  and versions match.
- Windows test on 25 December 2026: silent install of both the local build and
  the published rolling installer exited 0; installed app smoke checks passed;
  Electron `Cove.exe` hash, shortcuts, uninstall entry, Run value and data
  stayed intact; silent uninstall exited 0 and removed only the preview.
- Still open before switching production: full interactive clean-VM test
  (login, calls, capture, notifications), live check/download/restart against
  the rolling feed for a newer version, Authenticode decision, and separate
  approval for the switch. At `v1.0.22` the custom updater checked only the
  feed SHA-512; `v1.0.23` added runtime `.sig` verification.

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
- The updater uses shared `plan_update` and `stage_verified_update` helpers:
  it checks the feed version, selects the Windows `.exe`, requires a non-empty
  base64 SHA-512, verifies SHA-512 and optional byte size, fetches the sibling
  `.sig`, verifies the Tauri/minisign signature and signed file name/version,
  and only then writes `updates/Cove-<version>-setup.exe`. `--smoke-update`
  exercises the local feed download, verification and staging flow without a
  dialog or installer launch; `--smoke-update-apply` also starts the staged
  installer for the real update test. A wrong hash, wrong signature or missing
  checksum must fail without staging a file. The app launches the installer
  with `/S /UPDATE /R`. The hook in `windows/installer-hooks.nsh` also restarts
  the app after silent in-place installs from 1.0.33 and older, which pass only
  `/S`; fresh silent installs do not open the app. See `CHANGELOG.md` for the
  26 December 2026 local signed-feed reinstall check.
- `scripts/checks/rust-desktop-smoke.mjs` runs the built release exe through
  `--smoke`, `--smoke-call`, `--smoke-tray` and four `--smoke-update` feeds
  (good, wrong SHA-512, wrong Tauri signature and missing SHA-512) with a fresh
  temporary profile and local HTTP stub; the good run verifies SHA-512 and the
  signature with a test key.
- `scripts/prepare-rust-desktop-release.mjs` renames the Tauri NSIS output
  `Cove Rust Preview_<version>_x64-setup.exe` to the site/release name
  `Cove-Rust-Preview-<version>-setup.exe`, renames an optional `.sig` next to it,
  writes the rolling `rolling/latest.yml` feed with `--rolling`, and writes
  `latest.yml` with the base64 SHA-512, byte size and release date. The format
  matches both the Rust updater parser and the existing release feed layout.
  `--require-signature` fails when a non-empty `.sig` is missing.
- `.github/workflows/rust-desktop-release.yml` is the manual guarded signing and
  publish workflow. It checks out the input tag; with signing secrets configured
  it requires the tag to contain the Rust desktop crate and equal
  `v<version>` or `rust-v<version>`. The `rust-v<version>` form keeps a Rust
  release separate when `v<version>` already belongs to an Electron release
  (Rust 1.0.36 uses `rust-v1.0.36`; Electron keeps `v1.0.38`). With no Tauri
  updater signing secrets it skips the build and
  publish; a partial set fails before the build, including a Tauri private key
  without `TAURI_SIGNING_PUBLIC_KEY`. With `TAURI_SIGNING_PRIVATE_KEY`,
  `TAURI_SIGNING_PUBLIC_KEY` and optional `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`
  it builds the NSIS installer, runs the desktop smoke checks, prepares the
  renamed installer and `latest.yml`, signs the installer with
  `tauri signer sign --app-version`, verifies the Tauri `.sig` cryptographically
  with the public key and checks its signed file name and app version
  (`examples/verify-tauri-signature.rs` using `minisign-verify`), checks the
  `latest.yml` SHA-512, and uploads the files as an artifact. Optional
  `WINDOWS_CERTIFICATE` and `WINDOWS_CERTIFICATE_PASSWORD` add Authenticode
  signing and an Authenticode check. `publish=true` is a second opt-in; it
  uploads `Cove-<version>-setup.exe`, `Cove-<version>-setup.exe.sig` and
  `latest.yml` to the existing release and refuses to overwrite matching assets.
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

## Historical release check (v1.0.21, 25 December 2026)

> The current **Cove Rust Preview `1.0.36`** section at the top is newer than
> this `v1.0.21` release record; the details below are kept for history.

- Rust desktop `1.0.21` is published as a pre-release at
  <https://github.com/btwfrost/cove/releases/tag/v1.0.21> with
  `Cove-1.0.21-setup.exe` (4,021,244 bytes), `Cove-1.0.21-setup.exe.sig` and
  `latest.yml`. The release is not marked latest: `releases/latest` and the
  production site download still use Electron `v1.0.20`
  (`desktop/builds/latest.yml`). Electron release assets were not changed.
- Repository Tauri secrets `TAURI_SIGNING_PRIVATE_KEY`,
  `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` and `TAURI_SIGNING_PUBLIC_KEY` are set;
  Windows Authenticode secrets remain unset, so the installer is `NotSigned` as
  expected for this open-source pre-release. Tauri updater signing and
  verification are active.
- `rust-desktop-release.yml` run 51731394262 attempt 2 (`publish=false`) passed
  format, clippy, tests, NSIS build, six smoke checks, release prep, Tauri
  signing, signature/feed verification and artifact upload. Attempt 1 failed
  the smoke step and was rerun; a local 1.0.21 build and full smoke also passed.
- Publish run 51734734860 (`publish=true`) passed and uploaded the three assets.
  The published files were re-downloaded and independently verified: the Tauri
  `.sig` is valid for `Cove-1.0.21-setup.exe` version `1.0.21`, SHA-512 matches
  `latest.yml`, Authenticode status is `NotSigned`, and version metadata is
  `1.0.21`.
- Unsigned tag build `rust-desktop-windows.yml` run 51731374213 passed every
  step for `v1.0.21`.
- A clean Windows VM install/update/uninstall test of the published installer
  is still pending. No production download or Fly configuration was changed.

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
8. **Signing and publish**: Tauri signing secrets and the guarded workflow are
   configured, and `v1.0.21` is published as a pre-release (not latest) with a
   verified Tauri `.sig` and `latest.yml` SHA-512. Windows Authenticode remains
   optional and is not configured (`NotSigned`). `releases/latest` stays on
   Electron `v1.0.20`. Still open: clean Windows VM install/update/uninstall
   test, update to the published feed, and separate approval before switching
   production downloads or Electron auto-updates. Keep Electron release jobs
   until then.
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

## Production switch plan (plan B: keep channels separate)

Current channels:

- **Cove Rust Preview (default from 27 December 2026):** rolling `rust-latest`
  pre-release feed and `/download/windows`, `/download/exe`, `/download/rust`,
  `/download/rust/exe`.
- **Standard Electron app (also available):** `desktop/builds/latest.yml`,
  GitHub `releases/latest` (`v1.0.38`) and `/download/standard`,
  `/download/standard/exe`, `/download/electron`.

Plan B switches the **website default** to Rust while keeping the GitHub release
feeds separate. Do not upload a Rust `latest.yml` to `releases/latest`: Electron's
updater reads that path and would be offered the Rust manifest and installer.
Keeping Rust on `rust-latest` lets existing Electron users keep their Electron
updates and existing Rust previews keep their Rust updates during and after the
switch.

### Gate 0: required before any switch

- Full interactive test on a clean Windows VM: install, login, server/channel
  messages, DM/call popup, microphone/camera/screen share, notification click,
  close-to-tray, reopen, update and uninstall.
- Live update test from installed `1.0.33` to `1.0.34`: passed on 26 December
  2026 with signature verification, in-place install, one reopen and the
  restarted app logging the feed as current.
- Close remaining desktop parity gaps in `docs/RUST_PARITY.md` (menu/tray,
  screen picker, window flags) or explicitly accept each difference.
- Decide whether to keep the separate `Cove Rust Preview` identity or rename it
  to `Cove`; do not reuse Electron's `com.cove.desktop` identifier or data
  directory without a migration plan.
- Decide on Windows Authenticode signing; until then keep the SmartScreen note.
  Runtime update verification checks the feed SHA-512 and the Tauri `.sig` with
  the embedded production key; Authenticode remains unset.

### Gate 1: staging rehearsal

1. Deploy the site change to staging with
   `flyctl deploy --config fly.staging.toml --remote-only`.
2. Check `/download`, `/download/rust`, `/download/windows`, `/robots.txt`,
   `/api/config` and the JSON-LD on staging.
3. Confirm the default download returns the intended Rust installer and the
   fallback Electron route still returns the Electron installer.

### Gate 2: production switch (completed for 1.0.36 on 27 December 2026)

The steps below are the original switch plan. The switch shipped on
27 December 2026 with Rust Preview `1.0.36`; `/api/config` keeps
`desktopVersion: "1.0.38"` and `rustDesktopVersion: "1.0.36"` because the
standard app still updates through the Electron release feed. Gate 0's clean
Windows VM interactive test was **not** done before the switch: no VM was
available on the build host and the installed preview was running, so a clean
uninstall/reinstall was not possible. The switch used the published installer
hash and matching `latest.yml`, the running installed 1.0.36 preview, the
package tests, the Rust UI checks for the download routes, and the live
deployment checks (Fly release 303; both machines healthy; `/download/windows`
302 to the rolling installer with a matching SHA-256; 2 of 2 peers answered).
Treat the clean-VM install/login/update/uninstall pass as an open follow-up,
and roll back the website routes if a fault appears.

1. Publish the next Rust build to `rust-latest` first and verify a real
   `1.0.22` install updates to it.
2. Change the Node site so `/download/windows` (or the main download button)
   serves the Rust rolling feed, and keep a clearly named fallback route for
   Electron using `desktop/builds/latest.yml`. Update `/download`, landing text,
   FAQ, structured data, `/api/config` version/download URL, login minimum
   version and docs to match.
3. Keep Electron `v1.0.38` assets and `releases/latest` untouched. Do not retire
   Electron release jobs until the rollback window has passed.
4. Record the current Fly release/image, deploy with
   `flyctl deploy --remote-only`, then verify live HTML, download headers, file
   size and SHA-512, and `releases/latest` still points at Electron.
5. Watch the app health check, download route and updater reports/errors for the
   agreed rollout window.

### Rollback

Revert the website commit and redeploy it, or use `flyctl releases -a covevoice`
and `flyctl rollback <version> -a covevoice`. Rust `rust-latest` assets and the
Electron `v1.0.38` release remain independent, so no desktop assets need to be
deleted for a website rollback.
