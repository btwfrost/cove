'use strict';

/**
 * Cove for Windows.
 *
 * The window shows https://covevoice.com (or COVE_URL) and nothing else: no
 * navigation to other sites, no popups inside the app, and only the
 * microphone permission for the Cove origin, because voice needs it.
 */

const path = require('node:path');
const { app, BrowserWindow, Menu, dialog, session, shell } = require('electron');

const SITE = (process.env.COVE_URL || 'https://covevoice.com').replace(/\/$/, '');
const SITE_ORIGIN = new URL(SITE).origin;
const SMOKE = process.argv.includes('--smoke');
const SPLASH_MIN_MS = 600;
const RELEASES_API = 'https://api.github.com/repos/btwfrost/cove/releases/latest';
const DOWNLOAD_PAGE = 'https://github.com/btwfrost/cove/releases/latest';
const UPDATE_CHECK_MS = 6 * 60 * 60 * 1000;

let mainWindow = null;
let splashWindow = null;
let splashOpenedAt = 0;

function isCoveUrl(target) {
  try {
    const url = new URL(target);
    return url.origin === SITE_ORIGIN || url.origin === 'https://www.covevoice.com';
  } catch {
    return false;
  }
}

function openExternal(target) {
  if (/^https?:\/\//i.test(target)) void shell.openExternal(target);
}

function createSplash() {
  splashWindow = new BrowserWindow({
    width: 460,
    height: 320,
    frame: false,
    transparent: true,
    resizable: false,
    movable: true,
    show: false,
    center: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    backgroundColor: '#00000000',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: false,
    },
  });

  splashWindow.loadFile(path.join(__dirname, 'splash.html'));
  splashWindow.once('ready-to-show', () => {
    splashOpenedAt = Date.now();
    splashWindow.show();
  });
  splashWindow.on('closed', () => {
    splashWindow = null;
  });
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 832,
    minWidth: 980,
    minHeight: 640,
    show: false,
    title: 'Cove',
    backgroundColor: '#0b1220',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
    },
  });

  // Keep the app on Cove and send every other link to the system browser.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isCoveUrl(url)) mainWindow.loadURL(url);
    else openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, target) => {
    if (isCoveUrl(target)) return;
    event.preventDefault();
    openExternal(target);
  });

  mainWindow.webContents.on('did-finish-load', () => {
    if (SMOKE) {
      // Print what actually loaded, so a smoke run can prove it reached Cove
      // and did not land on an error page.
      const url = mainWindow.webContents.getURL();
      const title = mainWindow.webContents.getTitle();
      console.log(`ready url=${url} title=${title}`);
      setTimeout(() => app.quit(), 200);
    }
  });

  mainWindow.webContents.on('did-fail-load', (_event, code, description) => {
    console.error(`[cove] page failed to load (${code} ${description})`);
    if (SMOKE) {
      app.exit(1);
    }
  });

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    console.error(`[cove] renderer stopped: ${details.reason}`);
  });

  mainWindow.once('ready-to-show', () => {
    const wait = Math.max(0, splashOpenedAt ? SPLASH_MIN_MS - (Date.now() - splashOpenedAt) : 0);
    setTimeout(() => {
      if (splashWindow && !splashWindow.isDestroyed()) splashWindow.close();
      if (!SMOKE && mainWindow) {
        mainWindow.show();
        mainWindow.focus();
      }
    }, wait);
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  void mainWindow.loadURL(SITE);

  // If the page never finishes loading, do not leave the user on the splash
  // forever: show the window so the browser error page is visible.
  setTimeout(() => {
    if (splashWindow && !splashWindow.isDestroyed()) splashWindow.close();
    if (!SMOKE && mainWindow && !mainWindow.isVisible()) {
      mainWindow.show();
      mainWindow.focus();
    }
  }, 20_000);
}

// Microphone and notices for Cove, nothing else.
function lockPermissions() {
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const origin = (() => {
      try {
        return new URL(details.requestingUrl || webContents.getURL()).origin;
      } catch {
        return '';
      }
    })();
    const cove = origin === SITE_ORIGIN || origin === 'https://www.covevoice.com';
    // 'media' is the microphone; 'notifications' lets a call or a mention show
    // a Windows notice while the window is behind another one.
    callback(cove && (permission === 'media' || permission === 'notifications'));
  });

  session.defaultSession.setPermissionCheckHandler((_webContents, permission, requestingOrigin) => {
    const cove = requestingOrigin === SITE_ORIGIN || requestingOrigin === 'https://www.covevoice.com';
    return cove && (permission === 'media' || permission === 'notifications');
  });
}

/**
 * Looks for a newer release and offers to download it. The app shows the site,
 * so an update is a new window around the same site: the installer replaces it.
 */
async function checkForUpdates(showWhenCurrent) {
  try {
    const response = await fetch(RELEASES_API, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'Cove-Desktop' },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
    const release = await response.json();
    const latest = String(release.tag_name || '').replace(/^v/, '');
    const current = app.getVersion();
    if (latest && latest !== current && isNewer(latest, current)) {
      const choice = await dialog.showMessageBox({
        type: 'info',
        buttons: ['Download update', 'Later'],
        defaultId: 0,
        cancelId: 1,
        title: 'Cove update',
        message: `Cove ${latest} is ready.`,
        detail:
          'Download the installer, run it, and the new version replaces this one. Your account and messages stay on the server.',
      });
      if (choice.response === 0) void shell.openExternal(DOWNLOAD_PAGE);
      return;
    }
    if (showWhenCurrent) {
      await dialog.showMessageBox({
        type: 'info',
        buttons: ['OK'],
        title: 'Cove update',
        message: `Cove ${current} is the newest version.`,
      });
    }
  } catch (error) {
    console.error('[cove] update check failed:', error.message);
    if (showWhenCurrent) {
      await dialog.showMessageBox({
        type: 'warning',
        buttons: ['OK'],
        title: 'Cove update',
        message: 'Could not reach GitHub to check for updates.',
      });
    }
  }
}

function isNewer(candidate, current) {
  const a = candidate.split('.').map((part) => Number(part) || 0);
  const b = current.split('.').map((part) => Number(part) || 0);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    if ((a[index] ?? 0) > (b[index] ?? 0)) return true;
    if ((a[index] ?? 0) < (b[index] ?? 0)) return false;
  }
  return false;
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    app.setAppUserModelId('com.cove.desktop');
    lockPermissions();

    if (!SMOKE) createSplash();
    createMainWindow();

    if (!SMOKE) {
      // Quiet check on start, then every six hours while the app stays open.
      setTimeout(() => void checkForUpdates(false), 8_000);
      setInterval(() => void checkForUpdates(false), UPDATE_CHECK_MS);
    }

    if (SMOKE) {
      // The smoke run must never hang a build machine.
      setTimeout(() => {
        console.error('[cove] smoke timeout');
        app.exit(1);
      }, 45_000).unref?.();
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
