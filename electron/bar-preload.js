'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('skydiveBar', {
  onState: (cb) => ipcRenderer.on('skydive:bar-state', (_e, state) => cb(state || {})),
  send: (cmd) => ipcRenderer.send('skydive:bar-cmd', cmd || {}),
  stt: (seconds) => ipcRenderer.invoke('skydive:stt', seconds),
});