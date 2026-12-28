// Guards the one-click updater handoff and the Windows release metadata.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readVersions } from '../../scripts/versions.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');
const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const main = read('desktop/main.js');
assert.match(
  main,
  /\.quitAndInstall\(true,\s*true\)/,
  'Restart must install silently and reopen Cove',
);
assert.doesNotMatch(
  main,
  /autoHideMenuBar:\s*true/,
  'the Windows app menu must stay visible so Check for updates is in both apps',
);
assert.equal(
  (main.match(/autoHideMenuBar:\s*false/g) ?? []).length,
  2,
  'both the main and sign-in windows must show the Cove menu',
);
assert.doesNotMatch(
  main,
  /is downloading\./,
  'a manual update check must show only one dialog',
);
assert.match(
  main,
  /`Cove for Windows \$\{app\.getVersion\(\)\} is the newest version\.`/,
  'the Windows current-version dialog must name the Windows channel',
);
assert.doesNotMatch(
  main,
  /dialog\.showMessageBoxSync\(/,
  'a downloaded update must not stack a native dialog over the in-app Restart bar',
);
assert.match(
  main,
  /sendToCoveWindows\('cove:update-ready'/,
  'the Windows shell must push the ready state to every Cove window',
);
assert.match(
  main,
  /function revealReadyUpdate\(\)/,
  'a manual Windows check while ready must bring the in-app bar back',
);
assert.match(
  main,
  /sendToCoveWindows\('cove:show-update'\)/,
  'a manual Windows check must reveal the bar on the app or sign-in page',
);
assert.match(
  main,
  /function isUpdateSender\(event\)/,
  'the local sign-in page must be allowed to read and restart a staged update',
);
assert.match(main, /ipcMain\.handle\('cove:tray-icon'/, 'the Windows app must accept a tray icon theme');
assert.match(main, /function trayIconImage\(theme\)/, 'the Windows tray icon must come from theme files');
assert.match(main, /win\.setIcon\(image\)/, 'the Windows taskbar icon must follow the chosen icon theme');
assert.match(main, /function startLaunchProbe\(\)/, 'launch must check the session in parallel');
assert.match(
  main,
  /createMainWindow\(hidden, !hidden\)/,
  'launch must load the app window while the session check runs',
);
assert.match(main, /function confirmPendingMain\(\)/, 'launch must reveal the app when the session is live');
assert.match(main, /function discardPendingMain\(\)/, 'launch must drop the app window if the session is missing');
assert.match(
  main,
  /if \(mainPendingSession\) return;/,
  'tray and second-instance clicks must not reveal a pending launch early',
);
assert.doesNotMatch(main, /displayBalloon/, 'closing to the tray must not show a balloon each time');
const desktopImages = fs.existsSync(path.join(root, 'desktop/build/tray/midnight.png'));
assert.ok(desktopImages, 'the Windows tray icon themes must be built');
assert.match(
  main,
  /if \(manualCheck\) return;/,
  'a Windows manual update check must not stack on one that is open',
);
assert.match(
  main,
  /function showManualUpdateDialog\(options\)/,
  'Windows manual result dialogs must share one guard until they close',
);
assert.match(
  main,
  /ipcMain\.handle\('cove:update-state'/,
  'the Windows app must report when its update is ready to install',
);
assert.match(
  main,
  /ipcMain\.handle\('cove:restart-update'/,
  'the Windows app must let the page restart into the staged update',
);
const preload = read('desktop/preload.js');
assert.match(preload, /updateState: \(\) =>/, 'the Windows preload must expose update state');
assert.match(
  preload,
  /restartToUpdate: \(\) =>/,
  'the Windows preload must expose restart to update',
);
assert.match(preload, /setTrayIcon: \(theme\) =>/, 'the Windows preload must expose tray icon changes');
assert.match(preload, /onUpdateReady: \(callback\) =>/, 'the Windows preload must push ready updates');
assert.match(preload, /onShowUpdate: \(callback\) =>/, 'the Windows preload must reveal a dismissed bar');
const loginPreload = read('desktop/login-preload.js');
assert.match(loginPreload, /updateState: \(\) =>/, 'the sign-in preload must expose update state');
assert.match(
  loginPreload,
  /restartToUpdate: \(\) =>/,
  'the sign-in preload must expose restart to update',
);
assert.match(
  read('desktop/login.html'),
  /id="update-bar"/,
  'the local sign-in page must show the same update bar',
);
assert.match(
  main,
  /nativeTheme\.themeSource = 'dark'/,
  'the Windows app must force the dark preferred color scheme for native date pickers',
);
const rustApp = read('rust/crates/cove-desktop/src/app.rs');
assert.equal(
  (rustApp.match(/\.on_menu_event\s*\(/g) ?? []).length,
  1,
  'Rust must register one menu handler so a menu item runs once',
);
assert.match(
  rustApp,
  /MANUAL_UPDATE_CHECK/,
  'Rust manual update checks must not queue duplicate dialogs',
);
assert.doesNotMatch(
  rustApp,
  /is downloading\./,
  'a Rust manual update check must show only one dialog',
);
assert.match(
  rustApp,
  /Cove Rust Preview \{\} is the newest version\./,
  'the Rust current-version dialog must name the Rust Preview channel',
);
assert.doesNotMatch(
  rustApp,
  /prompt_restart_update/,
  'a staged Rust update must not open a native restart dialog over the in-app bar',
);
assert.match(rustApp, /"cove-update-ready"/, 'Rust must push a staged update to the page');
assert.match(rustApp, /"cove-show-update"/, 'a manual Rust check while ready must reveal the in-app bar');
assert.match(
  rustApp,
  /A staged update is already verified on disk/,
  'Rust must reveal a staged update before any network check',
);
assert.match(
  rustApp,
  /has_session \|\| started\.elapsed\(\) >= Duration::from_millis\(200\)/,
  'Rust launch must read the session cookie as soon as it is ready',
);
assert.doesNotMatch(
  rustApp,
  /sleep\(Duration::from_millis\(200\)\)\.await;\s*let session =/,
  'Rust launch must not wait a fixed 200 ms before the session check',
);
assert.match(
  rustApp,
  /window\.label\(\) != "main" && window\.label\(\) != "login"/,
  'Rust must let the sign-in window read and restart a staged update',
);
assert.match(
  read('rust/crates/cove-desktop/ui/login.html'),
  /id="update-bar"/,
  'the Rust sign-in page must show the same update bar',
);
assert.match(rustApp, /fn cove_set_tray_icon\(/, 'Rust must accept a tray icon theme');
assert.match(rustApp, /fn tray_icon_image\(/, 'Rust must load the themed tray icons');
assert.match(
  rustApp,
  /window\.set_icon\(image\.clone\(\)\)/,
  'the Rust taskbar icon must follow the chosen icon theme',
);
assert.doesNotMatch(
  rustApp,
  /\.body\("Cove sits in the notification area/,
  'closing to the tray in Rust must stay quiet',
);
assert.ok(
  fs.existsSync(path.join(root, 'rust/crates/cove-desktop/icons/tray/midnight.png')),
  'the Rust tray icon themes must be built',
);
assert.match(
  rustApp,
  /app\.set_theme\(Some\(tauri::Theme::Dark\)\)/,
  'the Rust app must force the dark preferred color scheme for native date pickers',
);
assert.match(
  rustApp,
  /fn cove_update_state\(/,
  'the Rust app must report when its update is ready to install',
);
assert.match(
  rustApp,
  /fn cove_restart_update\(/,
  'the Rust app must let the page restart into the staged update',
);
assert.match(
  rustApp,
  /updateState: function \(\)/,
  'the Rust bridge must expose update state to the page',
);
assert.match(
  rustApp,
  /restartToUpdate: function \(\)/,
  'the Rust bridge must expose restart to update to the page',
);
const rustMainPermissions = read('rust/crates/cove-desktop/permissions/main.toml');
assert.match(
  rustMainPermissions,
  /"cove_update_state"/,
  'the Rust main window must be allowed to read update state',
);
assert.match(
  rustMainPermissions,
  /"cove_restart_update"/,
  'the Rust main window must be allowed to restart into the staged update',
);
assert.match(
  rustMainPermissions,
  /"cove_set_tray_icon"/,
  'the Rust main window must be allowed to change the tray icon',
);
const rustLoginPermissions = read('rust/crates/cove-desktop/permissions/login.toml');
assert.match(
  rustLoginPermissions,
  /"cove_update_state"/,
  'the Rust sign-in window must be allowed to read update state',
);
assert.match(
  rustLoginPermissions,
  /"cove_restart_update"/,
  'the Rust sign-in window must be allowed to restart into the staged update',
);
assert.match(
  read('rust/crates/cove-desktop/capabilities/login.json'),
  /"core:event:allow-listen"/,
  'the Rust sign-in window must listen for update events',
);
const appTsx = read('src/App.tsx');
assert.doesNotMatch(
  appTsx,
  /href=\{outdated\.downloadUrl/,
  'the desktop update bar must not send users to download an installer',
);
assert.match(
  appTsx,
  /data-desktop-update-restart/,
  'the desktop update bar must offer a restart button',
);
assert.match(
  appTsx,
  /Restart to use it\. No download/,
  'the desktop update bar must say that no download is needed',
);
const desktopVersion = read('src/lib/desktopVersion.ts');
assert.match(
  desktopVersion,
  /restartToUpdate/,
  'the page bridge must call the shell restart to update',
);

const nsis = read('desktop/build/installer.nsh');
assert.match(
  nsis,
  /!macro preInit[\s\S]*\$\{isUpdated\}[\s\S]*SetSilent silent[\s\S]*!macroend/,
  'updater launches must switch the installer to silent mode',
);
assert.match(
  nsis,
  /!macro customInstall[\s\S]*\$\{isUpdated\}[\s\S]*\$\{Silent\}[\s\S]*ExecShellAsUser[\s\S]*!macroend/,
  'a silent update from an older app must reopen Cove',
);

const versions = readVersions();
const version = versions.desktop;
const pkg = JSON.parse(read('desktop/package.json'));
assert.equal(pkg.build?.nsis?.include, 'build/installer.nsh', 'the NSIS hook must be configured');
assert.ok(
  pkg.build?.extraResources?.some((item) => item.from === 'build/tray' && item.to === 'tray'),
  'the Windows package must ship the tray icon themes',
);
assert.equal(pkg.version, version, 'desktop/package.json must match version.json');
const lock = JSON.parse(read('desktop/package-lock.json'));
assert.equal(lock.version, version, 'desktop package-lock version must match version.json');
assert.equal(lock.packages?.['']?.version, version, 'desktop lock root version must match version.json');

const manifest = read('desktop/builds/latest.yml');
const manifestVersion = /^version:\s*['"]?([^'"\s]+)/m.exec(manifest)?.[1];
assert.equal(manifestVersion, version, 'latest.yml version must match version.json');
const versionPattern = escape(version);
assert.match(
  manifest,
  new RegExp(`url:\\s*Cove-${versionPattern}-setup\\.exe`),
  'latest.yml must point at the current installer',
);

const versionSource = read('server/versionSource.mjs');
assert.match(
  versionSource,
  /new URL\('\.\.\/version\.json', import\.meta\.url\)/,
  'the shared version reader must read version.json',
);
const pages = read('server/pages.mjs');
assert.match(
  pages,
  /from '\.\/versionSource\.mjs'/,
  'the download page must use the shared version reader',
);
assert.match(
  pages,
  /version:\s*VERSIONS\.rustDesktop/,
  'the Rust preview version must come from version.json',
);
const downloads = read('server/http/downloads.mjs');
assert.match(
  downloads,
  /`Cove-\$\{VERSIONS\.desktop\}-setup\.exe`/,
  'the download fallback must come from version.json',
);

const changelog = read('CHANGELOG.md');
assert.match(changelog, new RegExp(`^## ${versionPattern}\\s*$`, 'm'), 'CHANGELOG must have this release');

console.log(`updater and release manifest checks passed for ${version}`);
