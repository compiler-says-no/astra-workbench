'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('astraDesktop', {
  isDesktop: true,
  platform: process.platform,
  pickDirectory: () => ipcRenderer.invoke('app:pick-directory'),
  // 密钥加密存储：API Key 经主进程 safeStorage 加密落盘，localStorage 不再存明文
  secrets: {
    available: () => ipcRenderer.invoke('secrets:available'),
    set: (key, value) => ipcRenderer.invoke('secrets:set', String(key), String(value || '')),
    get: (key) => ipcRenderer.invoke('secrets:get', String(key)),
    delete: (key) => ipcRenderer.invoke('secrets:delete', String(key)),
  },
  checkUpdate: () => ipcRenderer.invoke('app:check-update'),
  openExternal: (url) => ipcRenderer.invoke('app:open-external', url),
  onUpdateAvailable: (cb) => {
    const listener = (_event, payload) => cb(payload || {});
    ipcRenderer.on('app:update-available', listener);
    return () => ipcRenderer.removeListener('app:update-available', listener);
  },
  skydive: {
    overlayShow: (payload) => ipcRenderer.invoke('skydive:overlay-show', payload),
    overlayAnnotate: (payload) => ipcRenderer.invoke('skydive:overlay-annotate', payload),
    overlayClear: () => ipcRenderer.invoke('skydive:overlay-clear'),
    overlayHide: () => ipcRenderer.invoke('skydive:overlay-hide'),
    barShow: (state) => ipcRenderer.invoke('skydive:bar-show', state),
    barUpdate: (state) => ipcRenderer.send('skydive:bar-update', state),
    barHide: () => ipcRenderer.send('skydive:bar-hide'),
    setActive: (active) => ipcRenderer.invoke('skydive:set-active', active),
    minimizeMain: () => ipcRenderer.send('skydive:minimize-main'),
    restoreMain: () => ipcRenderer.send('skydive:restore-main'),
    guardFront: () => ipcRenderer.invoke('skydive:guard-front'),
    barPref: (on) => ipcRenderer.send('skydive:bar-pref', Boolean(on)),
    permissionStatus: () => ipcRenderer.invoke('skydive:permission-status'),
    requestScreenPermission: () => ipcRenderer.invoke('skydive:request-screen'),
    openPermission: (kind) => ipcRenderer.invoke('skydive:open-permission', kind),
    relaunch: () => ipcRenderer.send('skydive:relaunch'),
    stt: (seconds) => ipcRenderer.invoke('skydive:stt', seconds),
    sttStream: (payload) => ipcRenderer.invoke('skydive:stt-stream', payload),
    sttAbort: () => ipcRenderer.invoke('skydive:stt-abort'),
    onSttPartial: (listener) => {
      const wrapped = (_e, payload) => listener(payload || {});
      ipcRenderer.on('skydive:stt-partial', wrapped);
      return () => ipcRenderer.removeListener('skydive:stt-partial', wrapped);
    },
    onCommand: (cb) => {
      const listener = (_event, cmd) => cb(cmd || {});
      ipcRenderer.on('skydive:command', listener);
      return () => ipcRenderer.removeListener('skydive:command', listener);
    },
    onVoiceCommand: (cb) => {
      const listener = (_event, cmd) => cb(cmd || {});
      ipcRenderer.on('skydive:voice-command', listener);
      return () => ipcRenderer.removeListener('skydive:voice-command', listener);
    },
    onOpenPanel: (cb) => {
      const listener = (_event, payload) => cb(payload || {});
      ipcRenderer.on('skydive:open-panel', listener);
      return () => ipcRenderer.removeListener('skydive:open-panel', listener);
    },
    onLaunch: (cb) => {
      const listener = (_event, payload) => cb(payload || {});
      ipcRenderer.on('skydive:launch', listener);
      return () => ipcRenderer.removeListener('skydive:launch', listener);
    },
    getShortcuts: () => ipcRenderer.invoke('skydive:get-shortcuts'),
    setShortcuts: (cfg) => ipcRenderer.invoke('skydive:set-shortcuts', cfg || {}),
    panelVisible: (visible) => ipcRenderer.send('skydive:panel-visible', Boolean(visible)),
    voiceResult: (ok, reason) => ipcRenderer.send('skydive:voice-result', { ok: Boolean(ok), reason: String(reason || '') }),
    ttsState: (speaking, text) => ipcRenderer.send('skydive:tts-state', { speaking: Boolean(speaking), text: String(text || '') }),
    confirm: (payload) => ipcRenderer.invoke('skydive:confirm', payload || {}),
    setActing: (on) => ipcRenderer.send('skydive:set-acting', Boolean(on)),
    iconState: (state, detail) => ipcRenderer.send('skydive:icon-state', { state: String(state || 'idle'), detail: detail || '' }),
    aiInput: (source) => ipcRenderer.send('skydive:ai-input', { source: String(source || 'Synthetic') }),
    externalInputPolicy: (enabled) => ipcRenderer.send('skydive:external-input-policy', Boolean(enabled)),
    calmGuard: (guardMs) => ipcRenderer.invoke('skydive:calm-guard', { guard_ms: Number(guardMs) || 300 }),
    pointerContext: () => ipcRenderer.invoke('skydive:pointer-context'),
    shareSources: (force) => ipcRenderer.invoke('skydive:share-sources', Boolean(force)),
    windowBounds: (windowId) => ipcRenderer.invoke('skydive:window-bounds', windowId),
    demoRecordStart: () => ipcRenderer.invoke('skydive:demo-record-start'),
    demoRecordStop: () => ipcRenderer.invoke('skydive:demo-record-stop'),
    // 首次启动向导
    requestMicPermission: () => ipcRenderer.invoke('skydive:request-mic'),
    onboardingState: () => ipcRenderer.invoke('skydive:onboarding-state'),
    completeOnboarding: () => ipcRenderer.invoke('skydive:onboarded'),
    resetOnboarding: () => ipcRenderer.invoke('skydive:reset-onboarding'),
    setVoiceStandby: (on) => ipcRenderer.send('skydive:set-voice-standby', Boolean(on)),
    iconVisible: (on) => ipcRenderer.send('skydive:icon-visible', Boolean(on)),
    voiceMode: (mode) => ipcRenderer.invoke('skydive:voice-mode', { mode }),
    onVoiceState: (cb) => {
      const listener = (_event, payload) => cb(payload || {});
      ipcRenderer.on('skydive:voice-state', listener);
      return () => ipcRenderer.removeListener('skydive:voice-state', listener);
    },
    loginItem: (on) => ipcRenderer.invoke('skydive:login-item', typeof on === 'boolean' ? on : null),
    // 语音引擎（Apple 本机 / Whisper）
    voiceStatus: () => ipcRenderer.invoke('skydive:voice-status'),
    voiceSet: (patch) => ipcRenderer.invoke('skydive:voice-set', patch || {}),
    whisperDownload: (modelId) => ipcRenderer.invoke('skydive:whisper-download', String(modelId || '')),
    whisperInstallEngine: () => ipcRenderer.invoke('skydive:whisper-install-engine'),
    voiceRemoveModel: (modelId) => ipcRenderer.invoke('skydive:voice-remove-model', String(modelId || '')),
    onVoiceProgress: (cb) => {
      const listener = (_event, p) => cb(p || {});
      ipcRenderer.on('skydive:voice-progress', listener);
      return () => ipcRenderer.removeListener('skydive:voice-progress', listener);
    },
  },
});