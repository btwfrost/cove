'use strict';

// The page runs sandboxed with no Node access. This bridge reports the shell
// version, sends system notices through the main process (Windows needs the
// native notification API in Electron 42 and later) and returns notice clicks.
const { contextBridge, ipcRenderer } = require('electron');

// The main process passes the installed version as a Chromium argument. The
// npm variable only exists when the app was started by npm, not from the
// installer.
const versionArg = process.argv.find((value) => value.startsWith('--cove-version='));
const version = versionArg ? versionArg.slice('--cove-version='.length) : '';

function clean(value, max) {
  // Trim and bound text that crosses from the page into the main process.
  if (value === undefined || value === null) return '';
  return String(value).replace(/\s+/g, ' ').trim().slice(0, max);
}

contextBridge.exposeInMainWorld('coveDesktop', {
  version: /^\d+(?:\.\d+){1,3}$/.test(version) ? version : '1.0.0',
  platform: 'windows',
  ringsCalls: true,
  updateState: () =>
    ipcRenderer
      .invoke('cove:update-state')
      .catch(() => ({ ready: false, version: null })),
  restartToUpdate: () =>
    ipcRenderer
      .invoke('cove:restart-update')
      .then((ok) => ok === true)
      .catch(() => false),
  setTrayIcon: (theme) =>
    ipcRenderer
      .invoke('cove:tray-icon', clean(theme, 24))
      .then((ok) => ok === true)
      .catch(() => false),
  onUpdateReady: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, version) => {
      try {
        callback(String(version ?? ''));
      } catch {
        /* a page error must not break the bridge */
      }
    };
    ipcRenderer.on('cove:update-ready', listener);
    return () => ipcRenderer.removeListener('cove:update-ready', listener);
  },
  onShowUpdate: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = () => {
      try {
        callback();
      } catch {
        /* a page error must not break the bridge */
      }
    };
    ipcRenderer.on('cove:show-update', listener);
    return () => ipcRenderer.removeListener('cove:show-update', listener);
  },
  notify: (notice) => {
    const payload = notice && typeof notice === 'object' ? notice : {};
    const kind = clean(payload.kind, 12) === 'call' ? 'call' : 'message';
    return ipcRenderer
      .invoke('cove:notify', {
        id: clean(payload.id, 80),
        title: clean(payload.title, 120),
        body: clean(payload.body, 180),
        kind,
        tag: clean(payload.tag, 80),
        ring: payload.ring !== false,
      })
      .then((shown) => shown === true)
      .catch(() => false);
  },
  dismissCallNotice: (tag) => {
    const cleanTag = clean(tag, 90);
    if (cleanTag) ipcRenderer.send('cove:dismiss-call-notice', cleanTag);
  },
  onNoticeClick: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, id) => {
      try {
        callback(String(id ?? ''));
      } catch {
        /* a page error must not break the bridge */
      }
    };
    ipcRenderer.on('cove:notice-click', listener);
    return () => ipcRenderer.removeListener('cove:notice-click', listener);
  },
  onNoticeAction: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => {
      try {
        callback(String(payload?.id ?? ''), String(payload?.action ?? ''));
      } catch {
        /* a page error must not break the bridge */
      }
    };
    ipcRenderer.on('cove:notice-action', listener);
    return () => ipcRenderer.removeListener('cove:notice-action', listener);
  },
});
