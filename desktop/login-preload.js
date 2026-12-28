'use strict';

// The sign-in page is sandboxed and has no Node access. This bridge exposes
// only the calls it needs; the password crosses once, to the main process,
// and is never stored.
const { contextBridge, ipcRenderer } = require('electron');

const versionArg = process.argv.find((arg) => arg.startsWith('--cove-version='));
const siteArg = process.argv.find((arg) => arg.startsWith('--cove-site='));

contextBridge.exposeInMainWorld('coveLogin', {
  version: versionArg ? versionArg.slice('--cove-version='.length) : '0.0.0',
  siteOrigin: siteArg ? siteArg.slice('--cove-site='.length) : '',
  signIn: (payload) => ipcRenderer.invoke('cove:sign-in', {
    username: String(payload?.username ?? ''),
    password: String(payload?.password ?? ''),
    turnstileToken: String(payload?.turnstileToken ?? '').slice(0, 4096),
  }),
  twoFactor: (payload) => ipcRenderer.invoke('cove:two-factor', {
    challenge: String(payload?.challenge ?? ''),
    code: String(payload?.code ?? ''),
  }),
  forgotPassword: (identifier) => ipcRenderer.invoke('cove:forgot-password', String(identifier ?? '')),
  resetPassword: (payload) => ipcRenderer.invoke('cove:reset-password', {
    identifier: String(payload?.identifier ?? ''),
    code: String(payload?.code ?? ''),
    password: String(payload?.password ?? ''),
  }),
  openBrowser: () => ipcRenderer.invoke('cove:open', 'site'),
  openCreate: () => ipcRenderer.invoke('cove:open', 'create'),
  updateState: () =>
    ipcRenderer
      .invoke('cove:update-state')
      .catch(() => ({ ready: false, version: null })),
  restartToUpdate: () =>
    ipcRenderer
      .invoke('cove:restart-update')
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
});
