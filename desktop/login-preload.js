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
});
