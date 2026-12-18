'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('skydiveOverlay', {
  onDraw: (cb) => ipcRenderer.on('skydive:overlay-draw', (_e, payload) => cb(payload || {})),
  onClear: (cb) => ipcRenderer.on('skydive:overlay-clear', () => cb()),
});