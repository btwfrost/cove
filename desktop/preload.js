'use strict';

// The page runs sandboxed with no Node access. This bridge only reports the
// shell version so the web app can tell it is inside the desktop window.
const { contextBridge } = require('electron');

contextBridge.exposeInMainWorld('coveDesktop', {
  version: process.env.npm_package_version || '1.0.0',
  platform: 'windows',
});
