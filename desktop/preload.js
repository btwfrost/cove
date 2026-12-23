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
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

contextBridge.exposeInMainWorld('coveDesktop', {
  version: /^\d+(?:\.\d+){1,3}$/.test(version) ? version : '1.0.0',
  platform: 'windows',
  notify: (notice) => {
    const payload = notice && typeof notice === 'object' ? notice : {};
    return ipcRenderer
      .invoke('cove:notify', {
        id: clean(payload.id, 80),
        title: clean(payload.title, 120),
        body: clean(payload.body, 180),
      })
      .then((shown) => shown === true)
      .catch(() => false);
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
});
