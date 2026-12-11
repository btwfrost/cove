'use strict';

/**
 * Cove for Windows.
 *
 * The window shows https://covevoice.com (or COVE_URL) and nothing else: no
 * navigation to other sites, no popups inside the app, and only the
 * microphone permission for the Cove origin, because voice needs it.
 */

const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, Menu, dialog, session, shell } = require('electron');

const SITE = (process.env.COVE_URL || 'https://covevoice.com').replace(/\/$/, '');
const SITE_ORIGIN = new URL(SITE).origin;
const SMOKE = process.argv.includes('--smoke');
const SPLASH_MIN_MS = 600;
// Our own files, served from the repository. electron-builder writes latest.yml
// and the blockmap next to the installer, and the app reads them from here.
const UPDATE_FEED = 'https://github.com/btwfrost/cove/raw/main/desktop/builds/';
const UPDATE_CHECK_MS = 6 * 60 * 60 * 1000;

let mainWindow = null;
let splashWindow = null;
let splashOpenedAt = 0;
let updater = null;
let manualCheck = false;

/** A small log next to the app's own data, never in the project folder. */
function logUpdate(message) {
  const line = `${new Date().toISOString()} ${message}\n`;
  try {
    fs.appendFileSync(path.join(app.getPath('userData'), 'updater.log'), line);
  } catch {
    // A read-only profile is not worth crashing over.
  }
  if (SMOKE) console.log(`[cove] ${message}`);
}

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

  void mainWindow.loadURL(`${SITE}/app`);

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
 * Updates arrive inside the app: electron-updater fetches the new build, writes
 * it beside the old one and swaps it on the next restart. Nobody downloads an
 * installer by hand after the first install.
 */
function setupUpdater() {
  let autoUpdater;
  try {
    ({ autoUpdater } = require('electron-updater'));
  } catch (error) {
    logUpdate(`updater is missing: ${error.message}`);
    return null;
  }

  autoUpdater.logger = null;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  if (!app.isPackaged) {
    // A dev run has no app-update.yml; point it at the same place.
    autoUpdater.setFeedURL({ provider: 'generic', url: UPDATE_FEED });
  }

  autoUpdater.on('checking-for-update', () => logUpdate('checking'));
  autoUpdater.on('update-available', (info) => {
    logUpdate(`found ${info?.version}`);
    if (manualCheck) {
      void dialog.showMessageBox({
        type: 'info',
        buttons: ['OK'],
        title: 'Cove update',
        message: `Cove ${info?.version} is downloading.`,
        detail: 'It installs when you restart Cove, or when you close it.',
      });
    }
  });
  autoUpdater.on('update-not-available', () => {
    logUpdate('current');
    if (manualCheck) {
      void dialog.showMessageBox({
        type: 'info',
        buttons: ['OK'],
        title: 'Cove update',
        message: `Cove ${app.getVersion()} is the newest version.`,
      });
    }
  });
  autoUpdater.on('download-progress', (progress) => {
    logUpdate(`downloading ${Math.round(progress.percent)}%`);
  });
  autoUpdater.on('error', (error) => {
    logUpdate(`error: ${error.message}`);
    if (manualCheck) {
      void dialog.showMessageBox({
        type: 'warning',
        buttons: ['OK'],
        title: 'Cove update',
        message: 'Could not check for updates.',
        detail: 'The app still works. It tries again in six hours.',
      });
    }
  });
  autoUpdater.on('update-downloaded', (info) => {
    logUpdate(`downloaded ${info?.version}`);
    const choice = dialog.showMessageBoxSync({
      type: 'info',
      buttons: ['Restart now', 'Later'],
      defaultId: 0,
      cancelId: 1,
      title: 'Cove update ready',
      message: `Cove ${info?.version} is ready.`,
      detail: 'Restart Cove to use it. Your account and messages stay on the server.',
    });
    if (choice === 0) autoUpdater.quitAndInstall();
  });

  return autoUpdater;
}

async function checkForUpdates(showWhenCurrent) {
  manualCheck = Boolean(showWhenCurrent);
  if (!updater) {
    if (showWhenCurrent) {
      await dialog.showMessageBox({
        type: 'warning',
        buttons: ['OK'],
        title: 'Cove update',
        message: 'Updates are not available in this build.',
      });
    }
    return;
  }
  try {
    await updater.checkForUpdates();
  } catch (error) {
    logUpdate(`check failed: ${error.message}`);
  } finally {
    manualCheck = false;
  }
}

/** A plain menu, so "Check for updates" is reachable with Alt. */
function buildMenu() {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: 'Cove',
        submenu: [
          { label: 'Check for updates', click: () => void checkForUpdates(true) },
          { label: `Version ${app.getVersion()}`, enabled: false },
          { type: 'separator' },
          { label: 'Open covevoice.com in the browser', click: () => void shell.openExternal(SITE) },
          { type: 'separator' },
          { role: 'quit', label: 'Quit Cove' },
        ],
      },
    ]),
  );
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
    buildMenu();
    updater = setupUpdater();
    app.setAppUserModelId('com.cove.desktop');
    lockPermissions();

    if (!SMOKE) createSplash();
    createMainWindow();

    if (!SMOKE) {
      // Quiet check on start, then every six hours while the app stays open.
      setTimeout(() => void checkForUpdates(false), 10_000);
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
