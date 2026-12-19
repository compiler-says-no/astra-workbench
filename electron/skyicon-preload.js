'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('skyIcon', {
  onState: (cb) => {
    ipcRenderer.on('skyicon:state', (_e, s) => cb(s || {}));
  },
  openPanel: () => ipcRenderer.send('skyicon:open-panel'),
  menu: () => ipcRenderer.send('skyicon:menu'),
  drag: (dx, dy) => ipcRenderer.send('skyicon:drag', { dx, dy }),
  submitText: (text) => ipcRenderer.send('skyicon:submit-text', String(text || '')),
  setMouseThrough: (through) => ipcRenderer.send('skyicon:mouse-through', Boolean(through)),
});
