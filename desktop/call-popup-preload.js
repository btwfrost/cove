'use strict';

// Buttons on the always-on-top call popup talk to the main process here.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('coveCallPopup', {
  open: () => ipcRenderer.send('cove:call-popup-action', 'open'),
  dismiss: () => ipcRenderer.send('cove:call-popup-action', 'dismiss'),
});
