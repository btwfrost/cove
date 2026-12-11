'use strict';

// The sign-in page is sandboxed and has no Node access. This bridge exposes
// only the four calls it needs; the password crosses once, to the main process,
// and is never stored.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('coveLogin', {
  version: process.env.npm_package_version || '1.0.3',
  signIn: (payload) => ipcRenderer.invoke('cove:sign-in', {
    username: String(payload?.username ?? ''),
    password: String(payload?.password ?? ''),
  }),
  twoFactor: (payload) => ipcRenderer.invoke('cove:two-factor', {
    challenge: String(payload?.challenge ?? ''),
    code: String(payload?.code ?? ''),
  }),
  openBrowser: () => ipcRenderer.invoke('cove:open', 'site'),
  openCreate: () => ipcRenderer.invoke('cove:open', 'create'),
});
