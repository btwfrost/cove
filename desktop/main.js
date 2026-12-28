'use strict';

/**
 * Cove for Windows.
 *
 * The window shows https://covevoice.com (or COVE_URL) and nothing else: no
 * navigation to other sites, no popups inside the app, and only the media
 * and notification permissions for the Cove origin, because voice, the
 * camera and its call notices need them.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { spawn } = require('node:child_process');
const {
  app,
  BrowserWindow,
  Menu,
  Tray,
  dialog,
  session,
  screen,
  shell,
  ipcMain,
  desktopCapturer,
  nativeImage,
  nativeTheme,
  Notification: NativeNotification,
} = require('electron');

// The app shell is always dark. Chromium's native date and time picker follows
// the preferred color scheme, not CSS color-scheme, so force dark even when
// Windows uses a light theme.
nativeTheme.themeSource = 'dark';

const SITE = (process.env.COVE_URL || 'https://covevoice.com').replace(/\/$/, '');
const SITE_ORIGIN = new URL(SITE).origin;
const SMOKE = process.argv.includes('--smoke');
const SMOKE_CALL = process.argv.includes('--smoke-call');
const SMOKE_TRAY = process.argv.includes('--smoke-tray');
const SMOKE_ALERT = SMOKE_CALL || SMOKE_TRAY;
const START_HIDDEN = process.argv.includes('--hidden');
const SPLASH_MIN_MS = 250;
// The release assets are the update feed. electron-builder writes latest.yml
// and the blockmap next to the installer, and the release workflow attaches
// them to the newest GitHub Release. The latest download URL always follows it.
const UPDATE_FEED = 'https://github.com/btwfrost/cove/releases/latest/download/';
const UPDATE_CHECK_MS = 60 * 60 * 1000;
const COOKIE_NAME = 'cove_session';
// A direct smoke run must never collide with the installed Cove app. Give it
// its own user-data directory when the caller did not already choose one.
// The npm smoke wrapper passes its own profile and removes it after exit.
const externalSmokeProfile = Boolean(
  process.env.COVE_SMOKE_PROFILE || process.env.COVE_SMOKE_CALL_PROFILE,
);
let smokeProfileReady = true;
let smokeOwnProfile = '';
let smokeFinishing = false;
let smokeTimer = null;
// A direct run gets its own fresh profile. It never deletes a profile that an
// already running smoke or wrapper owns, and a second direct run cannot touch
// the first one's files.
const smokeProfileName = `${SMOKE_TRAY ? 'cove-smoke-tray' : 'cove-smoke-call'}-${process.pid}-${Date.now().toString(36)}`;
function prepareSmokeProfile() {
  const ownDir = path.join(os.tmpdir(), smokeProfileName);
  try {
    fs.mkdirSync(ownDir, { recursive: true });
    app.setPath('userData', ownDir);
    smokeOwnProfile = ownDir;
    if (SMOKE_ALERT) console.log(`[cove] alert smoke profile=${ownDir}`);
    return true;
  } catch (error) {
    console.error(`alert smoke failed: could not prepare the profile: ${error.message}`);
    return false;
  }
}
if (
  SMOKE_ALERT &&
  !externalSmokeProfile &&
  !process.argv.some((arg) => arg.startsWith('--user-data-dir'))
) {
  smokeProfileReady = prepareSmokeProfile();
}
let mainWindow = null;
let loginWindow = null;
let splashWindow = null;
let tray = null;
// The launch path can load the app window while /api/me is still in flight.
// The window stays hidden until the session is confirmed live.
let mainPendingSession = false;
let mainReadyToShow = false;
let splashOpenedAt = 0;
let updater = null;
let readyUpdate = null; // { version } once the update is downloaded and ready
let manualCheck = false; // true while a manual check or its result dialog is open
let manualDialogPromise = null;
let lastUpdateCheck = 0;
let quitting = false;
// True while the login window hands over to the app, so closing it is not
// mistaken for the user quitting.
let switchingToApp = false;
// Windows groups toast notices by this id. It must match the installer's appId
// and must be set before the app is ready.
if (process.platform === 'win32') app.setAppUserModelId('com.cove.desktop');
// The call popup plays its own ringtone without a click first.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

/** A small log next to the app's own data, never in the project folder. */
function logUpdate(message) {
  const line = `${new Date().toISOString()} ${message}\n`;
  try {
    fs.appendFileSync(path.join(app.getPath('userData'), 'updater.log'), line);
  } catch {
    // A read-only profile is not worth crashing over.
  }
  if (SMOKE || SMOKE_ALERT) console.log(`[cove] ${message}`);
}

/* ----------------------------------------------------- startup and alerts */

const STARTUP_ARGS = ['--hidden'];

function readPrefs() {
  try {
    const raw = fs.readFileSync(path.join(app.getPath('userData'), 'desktop-prefs.json'), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writePrefs(next) {
  try {
    fs.mkdirSync(app.getPath('userData'), { recursive: true });
    fs.writeFileSync(
      path.join(app.getPath('userData'), 'desktop-prefs.json'),
      JSON.stringify(next),
    );
  } catch {
    /* a read-only profile keeps the current setting only for this run */
  }
}

// One tray picture for each Cove icon theme. The page sends the chosen theme
// through the appearance bridge, so the notification-area icon matches the
// mark in the app and the browser tab.
const TRAY_ICON_THEMES = new Set([
  'midnight',
  'space',
  'aurora',
  'sunset',
  'ocean',
  'ember',
  'forest',
  'candy',
  'mono',
  'glass',
]);
const DEFAULT_TRAY_ICON = 'midnight';

function trayIconTheme(value) {
  return typeof value === 'string' && TRAY_ICON_THEMES.has(value) ? value : DEFAULT_TRAY_ICON;
}

function trayIconImage(theme) {
  const id = trayIconTheme(theme);
  const candidates = [
    path.join(process.resourcesPath ?? '', 'tray', `${id}.png`),
    path.join(__dirname, 'build', 'tray', `${id}.png`),
  ];
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) return null;
  try {
    const image = nativeImage.createFromPath(found);
    return image.isEmpty() ? null : image;
  } catch {
    return null;
  }
}

function applyWindowIcon(win, image = trayIconImage(readPrefs().trayIcon)) {
  if (process.platform !== 'win32' || !win || win.isDestroyed() || !image) return;
  try {
    win.setIcon(image);
  } catch {
    /* keep the packaged window icon */
  }
}

function applyTrayIcon(theme) {
  if (!tray) return false;
  const image = trayIconImage(theme);
  if (!image) return false;
  try {
    tray.setImage(image);
  } catch {
    return false;
  }
  // The setting is "App and tray icon": taskbar buttons follow it too.
  for (const win of [mainWindow, loginWindow]) applyWindowIcon(win, image);
  return true;
}

function loginStartupEnabled() {
  if (!app.isPackaged || process.platform !== 'win32') return false;
  try {
    return Boolean(
      app.getLoginItemSettings({ path: process.execPath, args: STARTUP_ARGS }).openAtLogin,
    );
  } catch {
    return false;
  }
}

function applyLoginStartup(enabled) {
  if (!app.isPackaged || process.platform !== 'win32') return false;
  try {
    app.setLoginItemSettings({
      openAtLogin: enabled,
      openAsHidden: false,
      path: process.execPath,
      args: STARTUP_ARGS,
    });
    return true;
  } catch (error) {
    logUpdate(`startup setting failed: ${error.message}`);
    return false;
  }
}

// A closed window or a fresh Windows sign-in still gets call alerts when Cove
// starts in the notification area. This is the default once, and the menu
// checkbox can turn it off for good.
function ensureDefaultStartup() {
  if (!app.isPackaged || process.platform !== 'win32') return;
  const prefs = readPrefs();
  if (prefs.startupChosen) return;
  // Mark the choice only after Windows accepts it, so a failed write can retry.
  if (applyLoginStartup(true)) writePrefs({ ...prefs, startupChosen: true });
}

function setLoginStartup(enabled) {
  if (!applyLoginStartup(enabled)) return;
  writePrefs({ ...readPrefs(), startupChosen: true });
  logUpdate(`startup alerts ${enabled ? 'on' : 'off'}`);
  refreshMenus();
}

function isCoveOrigin(origin) {
  return origin === SITE_ORIGIN || origin === 'https://www.covevoice.com';
}

// The file protocol fuse is off, so Chromium cannot read pages inside app.asar.
// electron-builder unpacks these shell files next to the archive.
function localFile(name) {
  return app.isPackaged ? path.join(process.resourcesPath, 'app.asar.unpacked', name) : path.join(__dirname, name);
}

function isCoveUrl(target) {
  try {
    return isCoveOrigin(new URL(target).origin);
  } catch {
    return false;
  }
}

function openExternal(target) {
  const text = String(target ?? '').trim();
  if (!text || /[\u0000-\u001f\u007f]/.test(text)) return;
  let url;
  try {
    url = new URL(text);
  } catch {
    return;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  if (!url.hostname) return;
  void shell.openExternal(url.toString());
}

/* ------------------------------------------------------------------ sign-in */

/**
 * One JSON request to Cove from the main process. This keeps the password out
 * of the page and out of the browser's CORS rules, and it lets the reply's
 * session cookie land in the app's own cookie jar.
 */
function requestJson(route, { method = 'POST', body, token, timeout = 20_000 } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(`${SITE}${route}`);
    const payload = body ? Buffer.from(JSON.stringify(body)) : null;
    const transport = url.protocol === 'https:' ? https : http;
    const headers = {
      accept: 'application/json',
      origin: SITE_ORIGIN,
      referer: `${SITE}/app`,
      'user-agent': `CoveDesktop/${app.getVersion()}`,
    };
    if (payload) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(payload.length);
    }
    if (token) headers.cookie = `${COOKIE_NAME}=${token}`;

    const request = transport.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method,
        headers,
      },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({
            status: response.statusCode || 0,
            json,
            setCookie: response.headers['set-cookie'] || [],
          });
        });
      },
    );
    request.setTimeout(timeout, () => request.destroy(new Error('timeout')));
    request.on('error', reject);
    if (payload) request.write(payload);
    request.end();
  });
}

/**
 * Copies the session cookie from a reply into the app's cookie jar. The expiry
 * is copied too: a cookie without one is dropped when the app closes, so the
 * user would sign in again on every launch.
 */
async function storeSessionCookie(setCookie) {
  for (const raw of setCookie) {
    const parts = String(raw).split(';');
    const pair = parts.shift() || '';
    const split = pair.indexOf('=');
    if (split === -1) continue;
    const name = pair.slice(0, split).trim();
    const value = pair.slice(split + 1).trim();
    if (name !== COOKIE_NAME || !value) continue;

    let expires = 0;
    let secure = SITE_ORIGIN.startsWith('https:');
    let sameSite = 'lax';
    let httpOnly = true;
    for (const attribute of parts) {
      const [key, ...rest] = attribute.split('=');
      const lower = key.trim().toLowerCase();
      const text = rest.join('=').trim();
      if (lower === 'max-age') {
        const seconds = Number(text);
        if (Number.isFinite(seconds) && seconds > 0) expires = Date.now() + seconds * 1000;
      } else if (lower === 'expires' && !expires) {
        const at = Date.parse(text);
        if (Number.isFinite(at) && at > Date.now()) expires = at;
      } else if (lower === 'secure') {
        secure = true;
      } else if (lower === 'httponly') {
        httpOnly = true;
      } else if (lower === 'samesite') {
        const wanted = text.toLowerCase();
        if (wanted === 'strict' || wanted === 'lax' || wanted === 'none') sameSite = wanted;
      }
    }
    if (!expires) expires = Date.now() + 30 * 24 * 60 * 60 * 1000;

    await session.defaultSession.cookies.set({
      url: `${SITE_ORIGIN}/`,
      name,
      value,
      path: '/',
      httpOnly,
      secure,
      sameSite,
      expirationDate: Math.floor(expires / 1000),
    });
  }
  // Write the cookie to disk now, so a crash or a quick close does not lose
  // the sign-in and make the person sign in again on the next launch.
  await session.defaultSession.cookies.flushStore().catch(() => undefined);
}

async function storedSessionToken() {
  try {
    const list = await session.defaultSession.cookies.get({ name: COOKIE_NAME, url: SITE_ORIGIN });
    return list[0]?.value ?? '';
  } catch {
    return '';
  }
}

/**
 * A cookie can outlive a session, and the network may be down at Windows
 * sign-in. Tell apart a live session, a dead cookie and a network failure so
 * hidden startup can still load the app and reconnect when the line returns.
 */
async function sessionStateForToken(token) {
  if (!token) return 'missing';
  try {
    const reply = await requestJson('/api/me', { method: 'GET', token, timeout: 8000 });
    if (reply.status === 200) return 'live';
    if (reply.status === 401) {
      await session.defaultSession.cookies
        .remove(`${SITE_ORIGIN}/`, COOKIE_NAME)
        .catch(() => undefined);
      return 'missing';
    }
    return 'offline';
  } catch {
    return 'offline';
  }
}

async function sessionState() {
  return sessionStateForToken(await storedSessionToken());
}

/** Reads the local cookie first, then starts the session check in the background. */
async function startLaunchProbe() {
  const token = await storedSessionToken();
  if (!token) return { hasToken: false, state: Promise.resolve('missing') };
  return { hasToken: true, state: sessionStateForToken(token) };
}

async function hasLiveSession() {
  return (await sessionState()) === 'live';
}

function failureMessage(reply) {
  if (reply.status === 429) {
    return reply.json?.error || 'Too many attempts. Wait a few minutes and try again.';
  }
  if (reply.status === 403) return reply.json?.error || 'The request was blocked. Try again.';
  return reply.json?.error || 'Could not sign in. Try again.';
}

/** The password goes to the server once and is not kept anywhere. */
async function signInWithPassword(username, password, turnstileToken) {
  const name = String(username ?? '').trim();
  const secret = String(password ?? '');
  const token = String(turnstileToken ?? '').slice(0, 4096);
  if (!name) return { error: 'Type your username or email.' };
  if (!secret) return { error: 'Type your password.' };
  if (name.length > 254 || secret.length > 200) return { error: 'That is too long.' };

  const reply = await requestJson('/api/auth/login', {
    body: { username: name, password: secret, turnstileToken: token },
  });
  if (reply.status === 200 && reply.json?.user) {
    await storeSessionCookie(reply.setCookie);
    return { ok: true };
  }
  if (reply.status === 200 && reply.json?.twoFactor && reply.json?.challenge) {
    return { twoFactor: true, challenge: String(reply.json.challenge) };
  }
  // An email account that has not clicked its code cannot use the app yet.
  // Send the person to the page that finishes that step.
  if (reply.status === 200 && reply.json?.verifyEmail) {
    return {
      verifyEmail: true,
      error:
        'This email is not verified yet. Open covevoice.com in a browser, finish the code, then sign in here again.',
    };
  }
  return { error: failureMessage(reply) };
}

async function requestPasswordReset(identifier) {
  const name = String(identifier ?? '').trim();
  if (!name) return { error: 'Type your username or email.' };
  if (name.length > 254) return { error: 'That is too long.' };
  const reply = await requestJson('/api/auth/forgot-password', {
    body: { identifier: name },
    timeout: 25_000,
  });
  if (reply.status === 200 && reply.json?.ok) {
    return {
      ok: true,
      message:
        reply.json.message ||
        'If that account has a verified email, a reset code is on its way.',
    };
  }
  return { error: failureMessage(reply) };
}

async function resetPassword(identifier, code, password) {
  const name = String(identifier ?? '').trim();
  const value = String(code ?? '').trim();
  const secret = String(password ?? '');
  if (!name) return { error: 'Type your username or email.' };
  if (!/^\d{6}$/.test(value)) return { error: 'Type the 6-digit reset code.' };
  if (secret.length < 8) return { error: 'Use at least 8 characters for the new password.' };
  if (secret.length > 200) return { error: 'That password is too long.' };
  const reply = await requestJson('/api/auth/reset-password', {
    body: { identifier: name, code: value, password: secret },
    timeout: 25_000,
  });
  if (reply.status === 200 && reply.json?.ok) {
    return { ok: true, message: reply.json.message || 'Your password is changed.' };
  }
  return { error: failureMessage(reply) };
}

async function signInWithCode(challenge, code) {
  const token = String(challenge ?? '');
  const value = String(code ?? '').trim();
  if (!token) return { expired: true, error: 'That sign-in expired. Sign in again.' };
  if (value.length < 6) return { error: 'Type the 6-digit code, or a recovery code.' };
  if (value.length > 40) return { error: 'That code is too long.' };

  const reply = await requestJson('/api/auth/2fa', { body: { challenge: token, code: value } });
  if (reply.status === 200 && reply.json?.user) {
    await storeSessionCookie(reply.setCookie);
    return { ok: true };
  }
  const message = failureMessage(reply);
  if (reply.status === 401 && /expired/i.test(message)) return { expired: true, error: message };
  return { error: message };
}

/**
 * Sign-in is done: open the app window and keep the sign-in window until the
 * app has painted, so the user never looks at an empty desktop. A timer closes
 * it anyway if the app is very slow, so the window cannot trap the user.
 */
function finishSignIn() {
  if (switchingToApp) return;
  switchingToApp = true;
  createMainWindow();
  setTimeout(() => {
    if (loginWindow && !loginWindow.isDestroyed()) loginWindow.close();
    switchingToApp = false;
  }, 12_000);
}

function isLoginSender(event) {
  return Boolean(
    loginWindow &&
      !loginWindow.isDestroyed() &&
      event?.sender === loginWindow.webContents &&
      (!event.senderFrame || event.senderFrame === loginWindow.webContents.mainFrame),
  );
}

function isMainSender(event) {
  if (!mainWindow || mainWindow.isDestroyed() || event?.sender !== mainWindow.webContents) {
    return false;
  }
  const frame = event.senderFrame;
  if (frame && frame !== mainWindow.webContents.mainFrame) return false;
  try {
    return isCoveUrl(frame?.url || mainWindow.webContents.getURL());
  } catch {
    return false;
  }
}

// Both the app page and the local sign-in page show the one Restart bar.
function isUpdateSender(event) {
  return isMainSender(event) || isLoginSender(event);
}

function registerLoginBridge() {
  ipcMain.handle('cove:sign-in', async (event, payload) => {
    if (!isLoginSender(event)) return { error: 'Bad request.' };
    try {
      const result = await signInWithPassword(
        payload?.username,
        payload?.password,
        payload?.turnstileToken,
      );
      if (result.ok) finishSignIn();
      return result;
    } catch (error) {
      logUpdate(`sign-in failed: ${error.message}`);
      return { error: 'The app could not reach Cove. Check your connection.' };
    }
  });

  ipcMain.handle('cove:two-factor', async (event, payload) => {
    if (!isLoginSender(event)) return { error: 'Bad request.' };
    try {
      const result = await signInWithCode(payload?.challenge, payload?.code);
      if (result.ok) finishSignIn();
      return result;
    } catch (error) {
      logUpdate(`two-factor failed: ${error.message}`);
      return { error: 'The app could not reach Cove. Check your connection.' };
    }
  });

  ipcMain.handle('cove:forgot-password', async (event, identifier) => {
    if (!isLoginSender(event)) return { error: 'Bad request.' };
    try {
      return await requestPasswordReset(identifier);
    } catch (error) {
      logUpdate(`password reset request failed: ${error.message}`);
      return { error: 'The app could not reach Cove. Check your connection.' };
    }
  });

  ipcMain.handle('cove:reset-password', async (event, payload) => {
    if (!isLoginSender(event)) return { error: 'Bad request.' };
    try {
      return await resetPassword(payload?.identifier, payload?.code, payload?.password);
    } catch (error) {
      logUpdate(`password reset failed: ${error.message}`);
      return { error: 'The app could not reach Cove. Check your connection.' };
    }
  });

  ipcMain.handle('cove:open', (event, which) => {
    if (!isLoginSender(event)) return false;
    // Sign-up needs the bot check, so it always opens in the normal browser.
    openExternal(which === 'create' ? `${SITE}/app` : SITE);
    return true;
  });
}

/**
 * A system notice for a call or message while Cove is not in front. Electron
 * 42 and later no longer draw page notifications on Windows, so the main
 * process builds the native toast itself. A click opens the app and tells the
 * page which action to run.
 */
const liveNotices = new Set();
const callPopups = new Map();

/** Open call popups stack above one another at the bottom right of the active screen. */
function layoutCallPopups() {
  if (callPopups.size === 0) return;
  const point = screen.getCursorScreenPoint();
  const { workArea } = screen.getDisplayNearestPoint(point);
  const gap = 10;
  let slot = 0;
  for (const entry of callPopups.values()) {
    if (!entry.win || entry.win.isDestroyed()) continue;
    const [width, height] = entry.win.getSize();
    const x = workArea.x + workArea.width - width - 16;
    const y = Math.max(
      workArea.y + 8,
      workArea.y + workArea.height - 16 - (height + gap) * (slot + 1),
    );
    entry.win.setPosition(x, y, false);
    slot += 1;
  }
}

function closeCallPopup(id, unexpected = false) {
  const key = String(id);
  const entry = callPopups.get(key);
  if (!entry) return;
  entry.unexpected = unexpected;
  callPopups.delete(key);
  clearTimeout(entry.timer);
  if (entry.win && !entry.win.isDestroyed()) entry.win.close();
  layoutCallPopups();
}

/**
 * A call notice is its own always-on-top window. Windows can hide or drop a
 * native toast (Focus Assist, disabled notifications, an unpackaged build),
 * so a ringing call must not depend on one.
 */
function showCallPopup(payload) {
  const id = String(payload?.id ?? '').slice(0, 80) || `call-${Date.now()}`;
  const tag = String(payload?.tag ?? '').slice(0, 80);
  const title = String(payload?.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
  const body = String(payload?.body ?? '').replace(/\s+/g, ' ').trim().slice(0, 180);
  const ring = payload?.ring !== false;
  if (!title) return false;
  if (callPopups.has(id)) return true;
  // A new ring for the same call replaces its old popup instead of stacking.
  if (tag) {
    for (const oldId of [...callPopups.keys()]) {
      const entry = callPopups.get(oldId);
      if (entry && entry.tag === tag) closeCallPopup(oldId);
    }
  }
  if (callPopups.size >= 4) {
    const oldest = callPopups.keys().next().value;
    if (oldest !== undefined) closeCallPopup(oldest);
  }
  const width = 356;
  const height = 142;
  const win = new BrowserWindow({
    width,
    height,
    frame: false,
    transparent: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    backgroundColor: '#05080e',
    title: 'Cove call',
    webPreferences: {
      preload: localFile('call-popup-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: false,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => {
    event.preventDefault();
  });
  win.webContents.on('will-redirect', (details) => {
    if (details.isMainFrame) details.preventDefault();
  });
  try {
    win.setAlwaysOnTop(true, 'screen-saver');
  } catch {
    /* older Windows keeps the normal always-on-top level */
  }
  win.once('ready-to-show', () => {
    if (win.isDestroyed()) return;
    layoutCallPopups();
    win.showInactive();
  });
  win.on('closed', () => {
    const entry = callPopups.get(id);
    if (entry && entry.win === win) {
      // Closed outside the normal Accept, Decline, Dismiss or end path.
      entry.unexpected = true;
      callPopups.delete(id);
      clearTimeout(entry.timer);
      layoutCallPopups();
    }
  });
  // The page dismisses the popup when the call is answered, ignored or ends.
  // This longer lifetime is only the fallback for a closed renderer.
  const timer = setTimeout(() => closeCallPopup(id), 45_000);
  timer.unref?.();
  callPopups.set(id, { win, timer, tag, unexpected: false });
  void win.loadFile(localFile('call-popup.html'), {
    query: { title, body, ring: ring ? '1' : '0' },
  });
  return true;
}

function showDesktopNotice(payload) {
  const title = String(payload?.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
  const body = String(payload?.body ?? '').replace(/\s+/g, ' ').trim().slice(0, 180);
  const id = String(payload?.id ?? '').slice(0, 80);
  if (!title) return false;
  if (payload?.kind === 'call') {
    return showCallPopup({ id, title, body, tag: payload?.tag, ring: payload?.ring !== false });
  }
  if (typeof NativeNotification?.isSupported === 'function' && !NativeNotification.isSupported()) {
    return false;
  }
  const icon = localFile(path.join('build', 'icon.png'));
  const notice = new NativeNotification({
    title,
    body,
    ...(fs.existsSync(icon) ? { icon } : {}),
  });
  liveNotices.add(notice);
  const forget = () => liveNotices.delete(notice);
  notice.on('click', () => {
    forget();
    showMainWindow();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('cove:notice-click', id);
    }
  });
  notice.on('close', forget);
  notice.on('failed', (_event, error) => {
    forget();
    logUpdate(`notice failed: ${error || 'unknown error'}`);
  });
  notice.show();
  return true;
}

async function waitFor(check, timeoutMs = 10_000, stepMs = 50) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      if (await check()) return true;
    } catch {
      /* the window may still be loading or closing */
    }
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  return false;
}

/**
 * Waits until a call popup reports that its ringtone is actually playing.
 * A popup that cannot play sound is closed, so the page can ring instead.
 */
async function confirmCallPopupRinging(id, timeoutMs = 2500) {
  const key = String(id);
  const entry = callPopups.get(key);
  if (!entry || !entry.win) return false;
  if (entry.win.isDestroyed()) return !entry.unexpected;
  const win = entry.win;
  let state = '';
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    // Accept, Decline, Dismiss and call end close the popup on purpose. Any
    // other close means the ringtone never started, so the page must ring.
    if (win.isDestroyed() || callPopups.get(key) !== entry) return !entry.unexpected;
    try {
      // Do not let a closing page hold the check past its timeout.
      const read = win.webContents
        .executeJavaScript("document.documentElement.dataset.ringing || ''")
        .catch(() => '');
      const empty = new Promise((resolve) => setTimeout(() => resolve(''), 250));
      state = String(await Promise.race([read, empty]));
      if (win.isDestroyed() || callPopups.get(key) !== entry) return !entry.unexpected;
      if (state === 'on') return true;
      if (state === 'blocked' || state === 'unsupported' || state === 'off') break;
    } catch {
      /* the popup is still loading */
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (win.isDestroyed() || callPopups.get(key) !== entry) return !entry.unexpected;
  logUpdate(`call popup ring not playing: ${state || 'unknown'}`);
  if (callPopups.get(key) === entry) closeCallPopup(key);
  return false;
}

/** Checks the real call popup window and returns its measured state. */
async function checkCallPopupWindow(win, expectedText, label) {
  const visible = await waitFor(
    () => !win.isDestroyed() && win.isVisible() && !win.webContents.isLoading(),
    10_000,
  );
  if (!visible) throw new Error(`${label} did not become visible`);
  const text = await win.webContents.executeJavaScript(
    "document.getElementById('title').textContent + '|' + document.getElementById('body').textContent",
  );
  const onTop = win.isAlwaysOnTop();
  const bounds = win.getBounds();
  const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const onScreen =
    bounds.x >= workArea.x &&
    bounds.y >= workArea.y &&
    bounds.x + bounds.width <= workArea.x + workArea.width &&
    bounds.y + bounds.height <= workArea.y + workArea.height;
  if (!onTop) throw new Error(`${label} is not always on top`);
  if (!onScreen) throw new Error(`${label} is outside the screen work area`);
  if (text !== expectedText) throw new Error(`unexpected popup text: ${text}`);
  const ringing = await waitFor(
    () => win.webContents.executeJavaScript("document.documentElement.dataset.ringing === 'on'"),
    4000,
  );
  if (!ringing) {
    const state = await win.webContents.executeJavaScript(
      "document.documentElement.dataset.ringing || 'unknown'",
    );
    throw new Error(`${label} ringtone is not running: ${state}`);
  }
  return { visible, onTop, onScreen, text, ringing };
}

/** Clicks Dismiss in the popup and waits for the window to go away. */
async function closeCallPopupOnDismiss(win, id, label) {
  await win.webContents.executeJavaScript("document.getElementById('dismiss').click()");
  const closed = await waitFor(() => !callPopups.has(id) && win.isDestroyed(), 5000);
  if (!closed) throw new Error(`${label} did not close on Dismiss`);
  return closed;
}

/** Real Electron check of the Windows call popup, run with --smoke-call. */
async function runCallPopupSmoke() {
  try {
    smokeTimer = setTimeout(() => {
      console.error('call popup smoke timeout');
      finishSmoke(1);
    }, 20_000);
    smokeTimer.unref?.();
    registerNotifyBridge();
    const started = Date.now();
    const id = 'smoke-call';
    if (!showCallPopup({ id, title: 'Incoming call', body: 'Cove popup test', tag: 'call:smoke' })) {
      throw new Error('popup did not start');
    }
    const entry = callPopups.get(id);
    if (!entry || !entry.win) throw new Error('popup window missing');
    const win = entry.win;
    const metrics = await checkCallPopupWindow(win, 'Incoming call|Cove popup test', 'call popup');
    console.log(
      `call popup visible=${metrics.visible} onTop=${metrics.onTop} onScreen=${metrics.onScreen} ringing=${metrics.ringing} text=${JSON.stringify(metrics.text)}`,
    );
    const confirmed = await confirmCallPopupRinging(id, 2500);
    if (!confirmed) throw new Error('call popup ring was not confirmed');
    console.log('call popup ring confirmed=true');
    const closed = await closeCallPopupOnDismiss(win, id, 'call popup');
    console.log(`call popup closed=${closed} ms=${Date.now() - started}`);
    // A popup that cannot ring must close so the page can ring instead.
    const silentId = 'smoke-call-silent';
    if (
      !showCallPopup({
        id: silentId,
        title: 'Incoming call',
        body: 'Silent popup test',
        tag: 'call:smoke-silent',
        ring: false,
      })
    ) {
      throw new Error('silent popup did not start');
    }
    const silentConfirmed = await confirmCallPopupRinging(silentId, 2500);
    if (silentConfirmed) throw new Error('a silent popup was reported as ringing');
    if (callPopups.has(silentId)) throw new Error('silent popup stayed open after confirmation failed');
    console.log('call popup silent fallback=ok');
    // A popup that crashes or is closed before it rings must also fall back.
    const lostId = 'smoke-call-lost';
    if (
      !showCallPopup({
        id: lostId,
        title: 'Incoming call',
        body: 'Lost popup test',
        tag: 'call:smoke-lost',
        ring: false,
      })
    ) {
      throw new Error('lost popup did not start');
    }
    const lostEntry = callPopups.get(lostId);
    if (!lostEntry || !lostEntry.win) throw new Error('lost popup window missing');
    lostEntry.win.close();
    const lostConfirmed = await confirmCallPopupRinging(lostId, 2500);
    if (lostConfirmed) throw new Error('unexpected popup close was treated as ringing');
    console.log('call popup unexpected close fallback=ok');
    console.log('call popup smoke ok');
    finishSmoke(0);
  } catch (error) {
    console.error(`call popup smoke failed: ${error.message}`);
    finishSmoke(1);
  }
}

function finishSmoke(code) {
  if (smokeFinishing) return;
  smokeFinishing = true;
  if (smokeTimer) {
    clearTimeout(smokeTimer);
    smokeTimer = null;
  }
  // Chromium holds profile files until this process exits. For a direct run,
  // start a detached helper that waits for the exit and removes the profile.
  // The packaged app has RunAsNode disabled by its fuses, so it uses node.exe
  // (or COVE_NODE_EXECUTABLE); a dev run uses Electron in Node mode. The npm
  // wrapper owns its profile and cleans it from the parent; a caller's
  // --user-data-dir is left alone.
  const dir = smokeOwnProfile;
  if (dir) {
    smokeOwnProfile = '';
    const script = `const fs = require('node:fs');
const dir = ${JSON.stringify(dir)};
let tries = 0;
function clean() {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  if (!fs.existsSync(dir) || tries >= 40) process.exit(0);
  tries += 1;
  setTimeout(clean, 200);
}
setTimeout(clean, 400);`;
    const cleanupExe = app.isPackaged
      ? process.env.COVE_NODE_EXECUTABLE || 'node'
      : process.execPath;
    const cleanupEnv = app.isPackaged
      ? { ...process.env }
      : { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    try {
      const child = spawn(cleanupExe, ['-e', script], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: cleanupEnv,
      });
      child.on('error', (error) => {
        console.error(`alert smoke cleanup failed to start: ${error.message}`);
      });
      child.unref();
    } catch (error) {
      console.error(`alert smoke cleanup failed to start: ${error.message}`);
    }
  }
  app.exit(code);
}

/** Real Electron check of a call alert while Cove sits hidden in the tray. */
async function runTrayAlertSmoke() {
  try {
    smokeTimer = setTimeout(() => {
      console.error('tray call alert smoke timeout');
      finishSmoke(1);
    }, 25_000);
    smokeTimer.unref?.();
    buildMenu();
    await createTray();
    if (!tray) throw new Error('tray icon did not start');
    lockPermissions();
    registerNotifyBridge();
    createMainWindow(true);
    const loaded = await waitFor(
      () =>
        mainWindow &&
        !mainWindow.isDestroyed() &&
        mainWindow.webContents.getURL().startsWith(SITE_ORIGIN) &&
        !mainWindow.webContents.isLoading(),
      10_000,
    );
    if (!loaded) throw new Error('hidden app page did not load');
    const bridge = await waitFor(async () => {
      try {
        return await mainWindow.webContents.executeJavaScript(
          "typeof window.coveDesktop?.notify === 'function'",
        );
      } catch {
        return false;
      }
    }, 5000);
    if (!bridge) throw new Error('preload notice bridge is missing');

    // Close the window: the tray handler hides it and keeps the app running.
    mainWindow.close();
    await new Promise((resolve) => setTimeout(resolve, 250));
    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isVisible()) {
      throw new Error('close did not hide the window to the tray');
    }
    if (!tray || tray.isDestroyed()) throw new Error('tray icon is gone after close');

    const started = Date.now();
    const id = 'smoke-tray-call';
    const accepted = await mainWindow.webContents.executeJavaScript(
      `window.coveDesktop.notify(${JSON.stringify({
        id,
        kind: 'call',
        title: 'Incoming call',
        body: 'Tray alert test',
        tag: 'call:smoke-tray',
      })})`,
    );
    if (accepted !== true) throw new Error('the hidden page could not send the call notice');
    const entry = callPopups.get(id);
    if (!entry || !entry.win) throw new Error('tray call popup missing');
    const win = entry.win;
    const metrics = await checkCallPopupWindow(
      win,
      'Incoming call|Tray alert test',
      'tray call alert',
    );
    const hidden = Boolean(mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible());
    console.log(
      `tray call alert hidden=${hidden} tray=${Boolean(tray && !tray.isDestroyed())} visible=${metrics.visible} onTop=${metrics.onTop} onScreen=${metrics.onScreen} ringing=${metrics.ringing} text=${JSON.stringify(metrics.text)}`,
    );
    if (!hidden) throw new Error('app window is not hidden');
    const closed = await closeCallPopupOnDismiss(win, id, 'tray call alert');
    console.log(`tray call alert closed=${closed} ms=${Date.now() - started}`);
    console.log('tray call alert smoke ok');
    finishSmoke(0);
  } catch (error) {
    console.error(`tray call alert smoke failed: ${error.message}`);
    finishSmoke(1);
  }
}

function sendToCoveWindows(channel, ...args) {
  for (const win of [mainWindow, loginWindow]) {
    if (!win || win.isDestroyed()) continue;
    try {
      win.webContents.send(channel, ...args);
    } catch {
      /* the page polls the ready state as a fallback */
    }
  }
}

function revealReadyUpdate() {
  showMainWindow();
  sendToCoveWindows('cove:show-update');
}

function registerTrayBridge() {
  ipcMain.handle('cove:tray-icon', (event, theme) => {
    if (!isMainSender(event) || typeof theme !== 'string' || !TRAY_ICON_THEMES.has(theme)) {
      return false;
    }
    if (!applyTrayIcon(theme)) return false;
    writePrefs({ ...readPrefs(), trayIcon: theme });
    return true;
  });
}

function registerUpdateBridge() {
  ipcMain.handle('cove:update-state', (event) => {
    if (!isUpdateSender(event)) return { ready: false, version: null };
    return readyUpdate
      ? { ready: true, version: readyUpdate.version }
      : { ready: false, version: null };
  });
  ipcMain.handle('cove:restart-update', (event) => {
    if (!isUpdateSender(event) || !updater || !readyUpdate) return false;
    // Clear the ready state so a double click cannot start two installers.
    const staged = readyUpdate;
    readyUpdate = null;
    // Let this reply reach the page, then run the silent installer and reopen.
    setTimeout(() => {
      try {
        updater.quitAndInstall(true, true);
      } catch (error) {
        readyUpdate = staged;
        logUpdate(`restart failed: ${error.message}`);
      }
    }, 50);
    return true;
  });
}

function registerNotifyBridge() {
  ipcMain.handle('cove:notify', async (event, payload) => {
    // Only the signed-in app window may ask for a system notice.
    if (!isMainSender(event)) {
      return false;
    }
    try {
      const shown = showDesktopNotice(payload);
      if (!shown) return false;
      if (payload?.kind !== 'call' || payload?.ring === false) return true;
      const id = String(payload?.id ?? '').slice(0, 80);
      if (!id) return true;
      return await confirmCallPopupRinging(id);
    } catch (error) {
      logUpdate(`notice failed: ${error.message}`);
      return false;
    }
  });

  // The page closes a call popup when its call is answered, ignored or over.
  ipcMain.on('cove:dismiss-call-notice', (event, tag) => {
    if (!isMainSender(event)) {
      return;
    }
    const wanted = String(tag ?? '').slice(0, 90);
    for (const [id, entry] of callPopups) {
      if (entry.tag && entry.tag === wanted) closeCallPopup(id);
    }
  });

  // The buttons on a call popup run Accept, Decline or Open in the page.
  ipcMain.on('cove:call-popup-action', (event, action) => {
    for (const [id, entry] of callPopups) {
      if (
        !entry.win ||
        entry.win.isDestroyed() ||
        entry.win.webContents !== event.sender ||
        (event.senderFrame && event.senderFrame !== entry.win.webContents.mainFrame)
      ) {
        continue;
      }
      if (action === 'dismiss') {
        closeCallPopup(id);
        return;
      }
      if (action !== 'open' && action !== 'accept' && action !== 'decline') {
        closeCallPopup(id);
        return;
      }
      closeCallPopup(id);
      if (action === 'open' || action === 'accept') showMainWindow();
      if (mainWindow && !mainWindow.isDestroyed()) {
        const tellPage = () => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('cove:notice-action', { id, action });
          }
        };
        if (mainWindow.webContents.isLoading()) {
          mainWindow.webContents.once('did-finish-load', tellPage);
        } else {
          tellPage();
        }
      }
      return;
    }
  });
}

/**
 * The window the app opens with: a local sign-in page, not the website. It
 * needs no network to draw, so it appears at once even on a slow line.
 */
function createLoginWindow() {
  if (loginWindow && !loginWindow.isDestroyed()) {
    loginWindow.focus();
    return;
  }

  loginWindow = new BrowserWindow({
    width: 980,
    height: 740,
    minWidth: 420,
    minHeight: 560,
    show: false,
    title: 'Cove',
    backgroundColor: '#05080e',
    autoHideMenuBar: false,
    webPreferences: {
      preload: localFile('login-preload.js'),
      // The local page shows the real installed version, not a hard-coded one.
      additionalArguments: [
        `--cove-version=${app.getVersion()}`,
        `--cove-site=${SITE_ORIGIN}`,
      ],
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      devTools: !app.isPackaged,
    },
  });
  applyWindowIcon(loginWindow);

  loginWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) openExternal(url);
    return { action: 'deny' };
  });

  // The local page never navigates. Any http link goes to the real browser.
  loginWindow.webContents.on('will-navigate', (event, target) => {
    event.preventDefault();
    if (/^https?:\/\//i.test(target)) openExternal(target);
  });
  loginWindow.webContents.on('will-redirect', (details) => {
    if (!details.isMainFrame) return;
    details.preventDefault();
    if (/^https?:\/\//i.test(details.url)) openExternal(details.url);
  });

  loginWindow.webContents.on('did-finish-load', () => {
    if (!SMOKE) return;
    const url = loginWindow.webContents.getURL();
    const title = loginWindow.webContents.getTitle();
    console.log(`ready url=${url} title=${title}`);
    // A smoke run prints where the window landed and then closes. No password
    // ever comes in through the command line.
    setTimeout(() => app.quit(), 1200);
  });

  loginWindow.webContents.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
    // A failing Turnstile subframe must not take down the sign-in window.
    if (isMainFrame === false) return;
    console.error(`[cove] sign-in page failed to load (${code} ${description})`);
    if (SMOKE) app.exit(1);
  });

  loginWindow.once('ready-to-show', () => {
    const wait = Math.max(0, splashOpenedAt ? SPLASH_MIN_MS - (Date.now() - splashOpenedAt) : 0);
    setTimeout(() => {
      if (splashWindow && !splashWindow.isDestroyed()) splashWindow.close();
      if (!SMOKE && loginWindow && !loginWindow.isDestroyed()) {
        loginWindow.show();
        loginWindow.focus();
      }
    }, wait);
  });

  loginWindow.on('closed', () => {
    loginWindow = null;
    if (!switchingToApp && !mainWindow && !SMOKE) app.quit();
  });

  void loginWindow.loadFile(localFile('login.html'));

  setTimeout(() => {
    if (splashWindow && !splashWindow.isDestroyed()) splashWindow.close();
    if (!SMOKE && loginWindow && !loginWindow.isVisible()) {
      loginWindow.show();
      loginWindow.focus();
    }
  }, 5000);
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

  void splashWindow.loadFile(localFile('splash.html'));
  splashWindow.once('ready-to-show', () => {
    splashOpenedAt = Date.now();
    splashWindow.show();
  });
  splashWindow.on('closed', () => {
    splashWindow = null;
  });
}

function createMainWindow(hidden = false, pendingSession = false) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.focus();
    return;
  }
  mainPendingSession = pendingSession;
  mainReadyToShow = false;
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 832,
    minWidth: 980,
    minHeight: 640,
    show: false,
    title: 'Cove',
    backgroundColor: '#05080e',
    autoHideMenuBar: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      // The web app reads this to tell the user when a newer build is ready.
      additionalArguments: [`--cove-version=${app.getVersion()}`],
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
      // A hidden tray window must still receive call events, rings and
      // timers at full speed.
      backgroundThrottling: false,
    },
  });
  applyWindowIcon(mainWindow);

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

  mainWindow.webContents.on('will-redirect', (details) => {
    if (!details.isMainFrame || isCoveUrl(details.url)) return;
    details.preventDefault();
    openExternal(details.url);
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

  mainWindow.webContents.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
    // Subframes can fail on their own; the app window only cares about itself.
    if (isMainFrame === false) return;
    console.error(`[cove] page failed to load (${code} ${description})`);
    if (SMOKE) {
      app.exit(1);
      return;
    }
    // A hidden sign-in start may run before Wi-Fi is ready. Try again until
    // the page loads, so calls and alerts come back without user action.
    if (hidden) {
      setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed()) void mainWindow.loadURL(`${SITE}/app`);
      }, 10_000);
    }
  });

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    console.error(`[cove] renderer stopped: ${details.reason}`);
  });

  const readyWindow = mainWindow;
  mainWindow.once('ready-to-show', () => {
    const wait = Math.max(0, splashOpenedAt ? SPLASH_MIN_MS - (Date.now() - splashOpenedAt) : 0);
    setTimeout(() => {
      if (!readyWindow || readyWindow.isDestroyed() || mainWindow !== readyWindow) return;
      if (mainPendingSession) {
        mainReadyToShow = true;
        return;
      }
      revealMainWindow(!hidden);
    }, wait);
  });

  // X hides the window and keeps Cove in the notification area. Calls, DMs and
  // the live connection continue, and the session cookie stays on disk.
  mainWindow.on('close', (event) => {
    // Without a tray icon, hiding would leave an unreachable window. A real
    // close is safer in that case.
    if (quitting || !tray) return;
    event.preventDefault();
    mainWindow.hide();
    // Close to the tray stays quiet. The tray icon and the app menu both say
    // Cove is still running, so a balloon on every close is only noise.
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    mainPendingSession = false;
    mainReadyToShow = false;
  });

  // Coming back to the app after an hour is a good moment to look for a build.
  mainWindow.on('focus', () => {
    if (!SMOKE && updater && lastUpdateCheck && Date.now() - lastUpdateCheck > UPDATE_CHECK_MS) {
      void checkForUpdates(false);
    }
  });

  void mainWindow.loadURL(`${SITE}/app`);

  // A signed-in user goes straight to the app and the sign-in window is gone.

  // If the page never finishes loading, do not leave the user on the splash
  // forever: show the window so the browser error page is visible.
  setTimeout(() => {
    if (mainWindow !== readyWindow || !readyWindow || readyWindow.isDestroyed()) return;
    if (splashWindow && !splashWindow.isDestroyed()) splashWindow.close();
    if (!SMOKE && !hidden && !mainPendingSession && !readyWindow.isVisible()) {
      readyWindow.show();
      readyWindow.focus();
    }
  }, 20_000);
}

/** Shows the main window and retires the splash and sign-in window. */
function revealMainWindow(show = true) {
  if (splashWindow && !splashWindow.isDestroyed()) splashWindow.close();
  if (!SMOKE && show && !mainPendingSession && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show();
    mainWindow.focus();
  }
  // The app is visible, so the sign-in window has done its job.
  if (loginWindow && !loginWindow.isDestroyed()) loginWindow.close();
  switchingToApp = false;
}

function confirmPendingMain() {
  if (!mainPendingSession) return;
  mainPendingSession = false;
  if (mainReadyToShow) {
    mainReadyToShow = false;
    revealMainWindow(true);
  }
}

function discardPendingMain() {
  mainPendingSession = false;
  mainReadyToShow = false;
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy();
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
    const cove = isCoveOrigin(origin);
    // 'media' is the microphone; 'notifications' lets a call or a mention show
    // a Windows notice while the window is behind another one.
    callback(
      cove &&
        (permission === 'media' || permission === 'notifications' || permission === 'display-capture'),
    );
  });

  session.defaultSession.setPermissionCheckHandler((_webContents, permission, requestingOrigin) => {
    const cove = isCoveOrigin(requestingOrigin);
    return (
      cove &&
      (permission === 'media' || permission === 'notifications' || permission === 'display-capture')
    );
  });

  // The web page asks for a screen. Electron has no picker of its own here, so
  // show a small native list and hand back only the chosen screen or window.
  session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    if (!request || !isCoveOrigin(request.securityOrigin)) {
      callback({});
      return;
    }
    try {
      const sources = await desktopCapturer.getSources({
        types: ['screen', 'window'],
        thumbnailSize: { width: 0, height: 0 },
        fetchWindowIcons: false,
      });
      const shown = sources.slice(0, 8);
      if (shown.length === 0) {
        callback({});
        return;
      }
      const labels = shown.map((source) => source.name?.trim() || 'Screen');
      const options = {
        type: 'question',
        buttons: [...labels, 'Cancel'],
        defaultId: 0,
        cancelId: labels.length,
        title: 'Share a screen',
        message: 'Choose what to share',
        detail: 'Only the selected screen or window is sent to the call.',
      };
      const choice =
        mainWindow && !mainWindow.isDestroyed()
          ? await dialog.showMessageBox(mainWindow, options)
          : await dialog.showMessageBox(options);
      const source = shown[choice.response];
      callback(source ? { video: source } : {});
    } catch {
      callback({});
    }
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
  });
  autoUpdater.on('update-not-available', () => {
    logUpdate('current');
    if (manualCheck) {
      showManualUpdateDialog({
        type: 'info',
        buttons: ['OK'],
        title: 'Cove update',
        message: `Cove for Windows ${app.getVersion()} is the newest version.`,
      });
    }
  });
  autoUpdater.on('download-progress', (progress) => {
    logUpdate(`downloading ${Math.round(progress.percent)}%`);
  });
  autoUpdater.on('error', (error) => {
    logUpdate(`error: ${error.message}`);
    if (manualCheck) {
      showManualUpdateDialog({
        type: 'warning',
        buttons: ['OK'],
        title: 'Cove update',
        message: 'Could not check for updates.',
        detail: 'The app still works. It tries again the next time you open it or in an hour.',
      });
    }
  });
  autoUpdater.on('update-downloaded', (info) => {
    readyUpdate = { version: String(info?.version ?? '') };
    logUpdate(`downloaded ${info?.version}`);
    manualCheck = false;
    // The page shows one Restart bar. No native dialog opens here, so a
    // background download never interrupts a call or a message. The local
    // sign-in page has the same bar when the app is signed out.
    sendToCoveWindows('cove:update-ready', readyUpdate.version);
  });

  return autoUpdater;
}

// Shows one manual result dialog and keeps the manual-check guard until it closes.
function showManualUpdateDialog(options) {
  manualDialogPromise = dialog
    .showMessageBox(options)
    .catch(() => {})
    .finally(() => {
      manualDialogPromise = null;
      manualCheck = false;
    });
}

async function checkForUpdates(showWhenCurrent) {
  if (manualCheck) return;
  manualCheck = Boolean(showWhenCurrent);
  lastUpdateCheck = Date.now();
  if (readyUpdate && updater) {
    // The in-app bar is the only ready surface. Bring it back instead of
    // stacking a second native dialog over it.
    if (showWhenCurrent) {
      manualCheck = false;
      revealReadyUpdate();
    }
    return;
  }
  if (!updater) {
    if (showWhenCurrent) {
      await dialog.showMessageBox({
        type: 'warning',
        buttons: ['OK'],
        title: 'Cove update',
        message: 'Updates are not available in this build.',
      });
      manualCheck = false;
    }
    return;
  }
  try {
    const result = await updater.checkForUpdates();
    if (!result && manualCheck && !manualDialogPromise) manualCheck = false;
  } catch (error) {
    logUpdate(`check failed: ${error.message}`);
  }
}

function showMainWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    // While the session is checked, the launch path shows the window itself
    // only if the session is live. A tray click or second launch waits.
    if (mainPendingSession) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    return;
  }
  if (loginWindow && !loginWindow.isDestroyed()) {
    loginWindow.show();
    loginWindow.focus();
    return;
  }
  void openFirstWindow();
}

function buildTrayMenu() {
  return Menu.buildFromTemplate([
    { label: 'Open Cove', click: showMainWindow },
    { label: 'Check for updates', click: () => void checkForUpdates(true) },
    { type: 'separator' },
    {
      label: 'Start Cove when Windows starts',
      type: 'checkbox',
      checked: loginStartupEnabled(),
      enabled: app.isPackaged && process.platform === 'win32',
      click: (item) => setLoginStartup(Boolean(item.checked)),
    },
    { type: 'separator' },
    {
      label: 'Quit Cove',
      click: () => {
        quitting = true;
        app.quit();
      },
    },
  ]);
}

function refreshMenus() {
  if (tray) {
    try {
      tray.setContextMenu(buildTrayMenu());
    } catch {
      /* the tray may be shutting down */
    }
  }
  buildMenu();
}

/**
 * Cove keeps running in the Windows notification area when the window closes,
 * so a call or a direct message still reaches the person. Quit from the tray
 * menu (or the Cove menu) really ends the process.
 */
async function createTray() {
  // SMOKE_TRAY needs the real tray icon; plain smoke and call smoke skip it.
  if (SMOKE || SMOKE_CALL || tray) return;
  try {
    const localIcons = [
      path.join(process.resourcesPath ?? '', 'icon.ico'),
      path.join(__dirname, 'build', 'icon.ico'),
    ];
    const found = localIcons.find((candidate) => fs.existsSync(candidate));
    const themed = trayIconImage(readPrefs().trayIcon);
    // The packaged app's own icon is always present, even if the build folder
    // was left out. It is a reliable fallback for the notification area.
    const image = themed ?? found ?? (await app.getFileIcon(process.execPath, { size: 'small' }));
    tray = new Tray(image);
    tray.setToolTip('Cove');
    tray.setContextMenu(buildTrayMenu());
    tray.on('click', showMainWindow);
    tray.on('double-click', showMainWindow);
    logUpdate(`tray ready icon=${themed ? 'theme' : found ? 'file' : 'app'}`);
  } catch (error) {
    logUpdate(`tray is unavailable: ${error.message}`);
  }
}

/** A plain visible menu with "Check for updates", like the Rust app's Cove menu. */
function buildMenu() {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: 'Cove',
        submenu: [
          { label: 'Check for updates', click: () => void checkForUpdates(true) },
          {
            label: 'Start Cove when Windows starts',
            type: 'checkbox',
            checked: loginStartupEnabled(),
            enabled: app.isPackaged && process.platform === 'win32',
            click: (item) => setLoginStartup(Boolean(item.checked)),
          },
          { label: `Version ${app.getVersion()}`, enabled: false },
          { type: 'separator' },
          {
            label: 'Help and support',
            click: () => void shell.openExternal(`${SITE}/support`),
          },
          {
            label: 'Plans and upgrade',
            click: () => void shell.openExternal(`${SITE}/plans`),
          },
          {
            label: 'Donate to Cove',
            click: () => void shell.openExternal(`${SITE}/donate`),
          },
          { type: 'separator' },
          { label: 'Open covevoice.com in the browser', click: () => void shell.openExternal(SITE) },
          { type: 'separator' },
          {
            label: 'Quit Cove',
            click: () => {
              quitting = true;
              app.quit();
            },
          },
        ],
      },
    ]),
  );
}

/**
 * Signed in already? Then the app. Otherwise the local sign-in page. A fresh
 * build machine has no cookie, so a smoke run still lands on the sign-in page.
 * With a saved cookie, the app window loads while /api/me runs, then appears
 * as soon as the session is confirmed live.
 */
async function openFirstWindow(hidden = false, launch = null) {
  const probe = await (launch ?? startLaunchProbe());
  if (!probe.hasToken) {
    if (!hidden) createLoginWindow();
    return;
  }
  createMainWindow(hidden, !hidden);
  const state = await probe.state;
  if (state === 'live') {
    confirmPendingMain();
    return;
  }
  if (hidden && state === 'offline') return;
  discardPendingMain();
  if (!hidden) createLoginWindow();
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  if (SMOKE || SMOKE_ALERT) {
    console.error(`${SMOKE_TRAY ? 'tray call alert' : 'call popup'} smoke failed: another app instance holds the lock`);
    if (SMOKE_ALERT) finishSmoke(1);
    else app.exit(1);
  } else {
    app.quit();
  }
} else {
  app.on('second-instance', () => {
    showMainWindow();
  });

  app.whenReady().then(async () => {
    if (SMOKE_ALERT) {
      if (!smokeProfileReady) {
        finishSmoke(1);
        return;
      }
      if (SMOKE_TRAY) await runTrayAlertSmoke();
      else await runCallPopupSmoke();
      return;
    }
    // Start the session check at once so it overlaps tray and menu setup.
    const launch = startLaunchProbe();
    if (!SMOKE) ensureDefaultStartup();
    buildMenu();
    await createTray();
    updater = setupUpdater();
    lockPermissions();
    registerLoginBridge();
    registerNotifyBridge();
    registerUpdateBridge();
    registerTrayBridge();

    if (!SMOKE && !START_HIDDEN) createSplash();
    void openFirstWindow(START_HIDDEN, launch);

    if (!SMOKE) {
      // Quiet check just after start, then every hour while the app stays open.
      // A manual check in the Cove menu or tray menu runs at once.
      setTimeout(() => void checkForUpdates(false), 15_000);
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
      showMainWindow();
    });
  });

  app.on('before-quit', () => {
    quitting = true;
  });

  app.on('will-quit', () => {
    for (const entry of callPopups.values()) {
      clearTimeout(entry.timer);
      if (entry.win && !entry.win.isDestroyed()) entry.win.destroy();
    }
    callPopups.clear();
    if (tray) {
      tray.destroy();
      tray = null;
    }
  });

  app.on('window-all-closed', () => {
    // The tray keeps the process alive on Windows. A machine without a tray
    // (or a smoke run) still exits, so the app can never become invisible and
    // unstoppable.
    if (process.platform !== 'darwin' && !SMOKE_ALERT && (!tray || SMOKE)) app.quit();
  });
}
