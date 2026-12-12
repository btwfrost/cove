'use strict';

// The page runs sandboxed with no Node access. This bridge only reports the
// shell version so the web app can tell it is inside the desktop window.
const { contextBridge } = require('electron');

// The main process passes the installed version as a Chromium argument. The
// npm variable only exists when the app was started by npm, not from the
// installer.
const versionArg = process.argv.find((value) => value.startsWith('--cove-version='));
const version = versionArg ? versionArg.slice('--cove-version='.length) : '';

contextBridge.exposeInMainWorld('coveDesktop', {
  version: /^\d+(?:\.\d+){1,3}$/.test(version) ? version : '1.0.0',
  platform: 'windows',
});
