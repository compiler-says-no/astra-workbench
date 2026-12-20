'use strict';

/**
 * Astra 工作台 · Electron 桌面端入口
 * 直接在主进程里加载本项目的零依赖 HTTP 服务（不依赖系统安装 Node），
 * 再用独立窗口打开 http://127.0.0.1:3210 —— 内置 Chromium 负责界面与持久化，
 * 数据目录放在系统标准的用户数据目录（macOS: ~/Library/Application Support/Astra 工作台）。
 *
 * 另外提供 Skydive 模式所需的桌面能力：
 *  - 全屏透明、点击穿透的动作光圈叠加层（从屏幕捕获中排除）
 *  - 置顶悬浮控制条（暂停 / 停止 / 接管 / 插话）
 *  - Skydive 运行期间的全局快捷键（急停、暂停/继续）
 */

const { app, BrowserWindow, Menu, shell, dialog, ipcMain, globalShortcut, screen, systemPreferences } = require('electron');
const path = require('path');
const http = require('http');
const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');
const voicePref = require('../src/voice');

const APP_NAME = 'Astra 工作台';
const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT || 3210);
const URL = `http://${HOST}:${PORT}`;

let mainWindow = null;
let overlayWin = null;
let overlayReady = null;
let barWin = null;
let barReady = null;
let serverStartedHere = false;
let skydiveShortcutsOn = false;
let skyIconWin = null;
let skyIconReady = null;
let skyIconState = { state: 'idle', detail: '' };
let skyIconPinTimer = null;
// 默认启动即进入 SkyDive 待命模式（悬浮小图标 + 语音聆听）；设置 ASTRA_SHOW_WINDOW=1 可强制启动显示主窗口
let launchToIcon = process.env.ASTRA_SHOW_WINDOW !== '1';
let voiceQuitting = false;

// 首次启动向导：未写入完成标记前，启动时显示主窗口走设置向导，而不是直接进入待命模式
function onboardFlagPath() {
  return path.join(app.getPath('userData'), 'onboarded.json');
}
function hasOnboarded() {
  try {
    return fs.existsSync(onboardFlagPath());
  } catch (_) {
    return true;
  }
}
function markOnboarded() {
  try {
    fs.writeFileSync(onboardFlagPath(), JSON.stringify({ at: new Date().toISOString(), version: app.getVersion() }));
    return true;
  } catch (e) {
    console.log('[onboard] write flag failed', e && e.message);
    return false;
  }
}
function clearOnboarded() {
  try {
    if (fs.existsSync(onboardFlagPath())) fs.unlinkSync(onboardFlagPath());
  } catch (_) {
    /* ignore */
  }
}
// 向导完成：进入正常的“小图标 + 语音聆听”待命模式
function enterStandbyMode() {
  try {
    ensureSkyIconWindow();
  } catch (e) {
    console.log('[onboard] icon window failed', e && e.message);
  }
  launchToIcon = true;
  voiceStandby.started = true;
  refreshVoiceStandby();
}

// SkyDive 待命语音聆听状态机（主进程）
const voiceStandby = {
  started: false,
  enabled: true,
  panelOpen: false,
  running: false,
  blocked: false,
  blockedReason: '',
  loopActive: false,
  generation: 0,
  currentReq: null,
  resumeTimer: null,
  processingTimer: null,
  fakeIndex: 0,
  // 助手 TTS 播报期间暂停语音聆听，避免把 Astra 自己的播报声识别成用户指令
  ttsSpeaking: false,
  ttsText: '',
  lastSpoken: '',
  lastSpokenAt: 0,
  ttsTimer: null,
};

// 语音诊断日志：写入数据目录 voice.log，方便排查“呼吸灯在但识别不到”等问题
function voiceLog(event, detail) {
  try {
    const dir = process.env.ASTRA_DATA_DIR || path.join(__dirname, '..', 'data');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'voice.log'), JSON.stringify(Object.assign({ ts: new Date().toISOString(), event }, detail || {})) + '\n');
  } catch (_) {}
}

// 让 GUI 启动时也能找到 Homebrew / 系统工具（终端里才有的 PATH 要补回来）
if (process.platform === 'darwin') {
  const extra = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  const cur = (process.env.PATH || '').split(':');
  process.env.PATH = [...new Set([...extra, ...cur])].join(':');
} else if (process.platform === 'win32') {
  const extra = [
    path.join(process.env.APPDATA || '', 'npm'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs'),
  ].filter((p) => p && fs.existsSync(p));
  if (extra.length) process.env.PATH = [...extra, process.env.PATH || ''].join(';');
}

app.setName(APP_NAME);

function httpGetJson(url, timeoutMs = 1200) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (_) {
          resolve(null);
        }
      });
    });
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.on('error', () => resolve(null));
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function ensureServer() {
  // 1) 端口上已经有 Astra 服务在跑（可能是之前的最小化实例或手动启动的），直接复用
  const existing = await httpGetJson(`${URL}/api/info`);
  if (existing && existing.name === APP_NAME) return { reused: true };

  // 2) 配置数据目录并启动内置服务
  const dataDir = path.join(app.getPath('userData'), 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  process.env.ASTRA_DATA_DIR = dataDir;
  process.env.ASTRA_NO_OPEN = '1';
  process.env.PORT = String(PORT);
  process.env.HOST = HOST;

  try {
    require(path.join(__dirname, '..', 'server.js'));
    serverStartedHere = true;
  } catch (err) {
    return { error: '启动本地服务失败：' + (err && err.message ? err.message : String(err)) };
  }

  for (let i = 0; i < 80; i++) {
    const info = await httpGetJson(`${URL}/api/info`, 800);
    if (info && info.name === APP_NAME) return { reused: false };
    await sleep(150);
  }
  return { error: `本地服务未能在 ${URL} 上就绪（端口可能被其他程序占用）。` };
}

function createWindow(opts = {}) {
  const pendingOpen = Boolean(opts.openPanel);
  const pendingVoice = typeof opts.voiceCommand === 'string' ? opts.voiceCommand : '';
  mainWindow = new BrowserWindow({
    width: 1380,
    height: 900,
    minWidth: 980,
    minHeight: 640,
    title: APP_NAME,
    backgroundColor: '#0b0e17',
    show: false,
    autoHideMenuBar: process.platform !== 'darwin',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      // Skydive 模式运行时主窗口会最小化/隐藏，必须关闭后台节流让快速循环保持全速
      backgroundThrottling: false,
    },
  });

  // P1：主窗口内容对模型截图不可见，避免 Skydive 把工作台自己的界面截进模型输入
  try {
    mainWindow.setContentProtection(true);
  } catch (_) {}

  mainWindow.once('ready-to-show', () => {
    if (!launchToIcon) mainWindow.show();
  });

  mainWindow.webContents.once('did-finish-load', () => {
    if (!pendingOpen && !pendingVoice) return;
    setTimeout(() => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      if (pendingVoice) mainWindow.webContents.send('skydive:voice-command', { text: pendingVoice });
      if (pendingOpen) {
        mainWindow.webContents.send('skydive:open-panel');
        mainWindow.show();
        mainWindow.focus();
      }
    }, 180);
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    destroyAuxWindows();
    if (skydiveShortcutsOn) setSkydiveShortcuts(false);
    voiceStandby.panelOpen = false;
    voiceStandby.running = false;
    if (voiceStandby.processingTimer) {
      clearTimeout(voiceStandby.processingTimer);
      voiceStandby.processingTimer = null;
    }
    if (!voiceQuitting) scheduleVoiceResume(600);
  });

  // 外部链接用系统默认浏览器打开，站内继续留在窗口里
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(URL) || url.startsWith(`http://localhost:${PORT}`)) return { action: 'allow' };
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url.startsWith(URL) || url.startsWith(`http://localhost:${PORT}`)) return;
    event.preventDefault();
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
  });

  mainWindow.loadURL(URL);
}

/* ------------------------------ Skydive 桌面能力 ------------------------------ */

function sendSkydiveCommand(cmd) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('skydive:command', cmd);
  }
}

function setSkydiveShortcuts(active) {
  const stopKey = 'CommandOrControl+Shift+Space';
  const pauseKey = 'CommandOrControl+Shift+P';
  if (!active) {
    try {
      globalShortcut.unregister(stopKey);
      globalShortcut.unregister(pauseKey);
    } catch (_) {
      /* ignore */
    }
    skydiveShortcutsOn = false;
    return { active: false, stop: false, pause: false };
  }
  // 幂等：先注销再注册，避免重复调用时被判定为被占用
  try {
    globalShortcut.unregister(stopKey);
    globalShortcut.unregister(pauseKey);
  } catch (_) {
    /* ignore */
  }
  let stop = false;
  let pause = false;
  try {
    stop = globalShortcut.register(stopKey, () => sendSkydiveCommand({ type: 'stop', source: 'shortcut' }));
  } catch (_) {
    stop = false;
  }
  try {
    pause = globalShortcut.register(pauseKey, () => sendSkydiveCommand({ type: 'toggle-pause', source: 'shortcut' }));
  } catch (_) {
    pause = false;
  }
  skydiveShortcutsOn = Boolean(stop || pause);
  return { active: true, stop, pause };
}

function ensureOverlayWindow() {
  if (overlayWin && !overlayWin.isDestroyed()) return;
  const b = screen.getPrimaryDisplay().bounds;
  overlayWin = new BrowserWindow({
    x: b.x,
    y: b.y,
    width: b.width,
    height: b.height,
    transparent: true,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    focusable: false,
    hasShadow: false,
    show: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'overlay-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  overlayWin.setIgnoreMouseEvents(true, { forward: false });
  overlayWin.setAlwaysOnTop(true, 'screen-saver');
  if (process.platform === 'darwin') {
    try {
      overlayWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    } catch (_) {
      /* ignore */
    }
  }
  // 从屏幕捕获中排除，避免 AI 在截图里看到自己的动作光圈和叠加文字
  try {
    overlayWin.setContentProtection(true);
  } catch (_) {
    /* ignore */
  }
  overlayWin.on('closed', () => {
    overlayWin = null;
    overlayReady = null;
  });
  overlayReady = new Promise((resolve) => {
    overlayWin.webContents.once('did-finish-load', () => resolve());
  });
  overlayWin.loadFile(path.join(__dirname, 'overlay.html'));
}

async function showOverlay(payload) {
  ensureOverlayWindow();
  await overlayReady;
  if (!overlayWin || overlayWin.isDestroyed()) return false;
  const b = screen.getPrimaryDisplay().bounds;
  try {
    overlayWin.setBounds(b, false);
  } catch (_) {
    /* ignore */
  }
  if (!overlayWin.isVisible()) overlayWin.showInactive();
  overlayWin.webContents.send('skydive:overlay-draw', payload || {});
  return true;
}

function clearOverlay() {
  if (overlayWin && !overlayWin.isDestroyed()) {
    overlayWin.webContents.send('skydive:overlay-clear');
  }
  return true;
}

function hideOverlay() {
  clearOverlay();
  if (overlayWin && !overlayWin.isDestroyed()) overlayWin.hide();
  return true;
}

function ensureBarWindow() {
  if (barWin && !barWin.isDestroyed()) return;
  const width = 720;
  const height = 64;
  barWin = new BrowserWindow({
    width,
    height,
    transparent: true,
    frame: false,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'bar-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  barWin.setAlwaysOnTop(true, 'floating');
  if (process.platform === 'darwin') {
    try {
      barWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    } catch (_) {
      /* ignore */
    }
  }
  try {
    barWin.setContentProtection(true);
  } catch (_) {
    /* ignore */
  }
  barWin.on('closed', () => {
    barWin = null;
    barReady = null;
  });
  barReady = new Promise((resolve) => {
    barWin.webContents.once('did-finish-load', () => resolve());
  });
  barWin.loadFile(path.join(__dirname, 'controlbar.html'));
}

function positionBar() {
  if (!barWin || barWin.isDestroyed()) return;
  const wa = screen.getPrimaryDisplay().workArea;
  const [w, h] = barWin.getSize();
  const x = Math.round(wa.x + (wa.width - w) / 2);
  const y = Math.round(wa.y + wa.height - h - 14);
  try {
    barWin.setPosition(x, y, false);
  } catch (_) {
    /* ignore */
  }
}

async function showBar(state) {
  ensureBarWindow();
  await barReady;
  if (!barWin || barWin.isDestroyed()) return false;
  positionBar();
  if (!barWin.isVisible()) barWin.showInactive();
  barWin.webContents.send('skydive:bar-state', state || {});
  return true;
}

function updateBar(state) {
  if (barWin && !barWin.isDestroyed()) {
    barWin.webContents.send('skydive:bar-state', state || {});
  }
}

function hideBar() {
  if (barWin && !barWin.isDestroyed()) barWin.hide();
}

function destroyAuxWindows() {
  for (const w of [overlayWin, barWin]) {
    try {
      if (w && !w.isDestroyed()) w.destroy();
    } catch (_) {
      /* ignore */
    }
  }
  overlayWin = null;
  barWin = null;
  overlayReady = null;
  barReady = null;
}

/* ------------------------------ SkyDive 待命小图标 + 语音聆听 ------------------------------ */

// 悬浮呼吸灯窗口：顶部居中，上方呼吸灯 + 下方提示信息 + 手动输入框
const SKY_ICON_W = 440;
const SKY_ICON_H = 152;
const SKY_ICON_TOP = 8;

function destroySkyIconWindow() {
  if (skyIconPinTimer) {
    clearInterval(skyIconPinTimer);
    skyIconPinTimer = null;
  }
  try {
    if (skyIconWin && !skyIconWin.isDestroyed()) skyIconWin.destroy();
  } catch (_) {
    /* ignore */
  }
  skyIconWin = null;
  skyIconReady = null;
}

function ensureSkyIconWindow() {
  if (skyIconWin && !skyIconWin.isDestroyed()) return;
  const wa = screen.getPrimaryDisplay().workArea;
  const width = SKY_ICON_W;
  const height = SKY_ICON_H;
  const x = Math.round(wa.x + (wa.width - width) / 2);
  const y = Math.round(wa.y + SKY_ICON_TOP);
  skyIconWin = new BrowserWindow({
    x,
    y,
    width,
    height,
    transparent: true,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'skyicon-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  // 常驻悬浮：使用最高层级并固定到主屏顶部中央，失焦或点击空白处也不会掉到其他窗口后面
  pinSkyIconOnTop();
  try {
    skyIconWin.setContentProtection(true);
  } catch (_) {
    /* ignore */
  }
  skyIconWin.on('blur', () => setTimeout(pinSkyIconOnTop, 30));
  skyIconWin.on('moved', () => pinSkyIconOnTop());
  skyIconWin.on('hide', () => {
    if (voiceQuitting) return;
    setTimeout(() => {
      pinSkyIconOnTop();
      if (skyIconWin && !skyIconWin.isDestroyed() && !skyIconWin.isVisible()) {
        try { skyIconWin.showInactive(); } catch (_) {}
        pinSkyIconOnTop();
      }
      pinSkyIconStationary();
    }, 40);
  });
  skyIconWin.on('closed', () => {
    if (skyIconPinTimer) {
      clearInterval(skyIconPinTimer);
      skyIconPinTimer = null;
    }
    skyIconWin = null;
    skyIconReady = null;
  });
  skyIconReady = new Promise((resolve) => {
    skyIconWin.webContents.once('did-finish-load', () => {
      if (skyIconWin && !skyIconWin.isDestroyed()) {
        skyIconWin.webContents.send('skyicon:state', skyIconState);
        // 透明区域默认点击穿透，鼠标移到呼吸灯/输入框上时由页面关闭穿透
        try { skyIconWin.setIgnoreMouseEvents(true, { forward: true }); } catch (_) {}
        if (!skyIconWin.isVisible()) skyIconWin.showInactive();
        pinSkyIconOnTop();
        setTimeout(pinSkyIconOnTop, 120);
        setTimeout(pinSkyIconOnTop, 600);
      }
      resolve();
    });
    skyIconWin.loadFile(path.join(__dirname, 'skyicon.html'));
  });
  // 兜底：定时重新置顶并吸附到顶部中央，防止其他应用或系统把图标压到下面
  if (skyIconPinTimer) clearInterval(skyIconPinTimer);
  skyIconPinTimer = setInterval(() => {
    if (voiceQuitting || !skyIconWin || skyIconWin.isDestroyed()) return;
    try {
      skyIconWin.setAlwaysOnTop(true, 'screen-saver', 1);
    } catch (_) {}
    if (process.platform === 'darwin') pinSkyIconStationary();
    const wa = screen.getPrimaryDisplay().workArea;
    const [w] = skyIconWin.getSize();
    const x = Math.round(wa.x + (wa.width - w) / 2);
    const y = Math.round(wa.y + SKY_ICON_TOP);
    const [px, py] = skyIconWin.getPosition();
    if (px !== x || py !== y) {
      try { skyIconWin.setPosition(x, y, false); } catch (_) {}
    }
    if (!skyIconWin.isVisible()) {
      try { skyIconWin.showInactive(); } catch (_) {}
    }
  }, 1500);
}

let macWindowNative = null;
let macWindowNativeTried = false;
function getMacWindowNative() {
  if (process.platform !== 'darwin') return null;
  if (macWindowNativeTried) return macWindowNative;
  macWindowNativeTried = true;
  try {
    macWindowNative = require(path.join(__dirname, 'native', 'mac_window.node'));
  } catch (_) {
    macWindowNative = null;
  }
  return macWindowNative;
}

// macOS：给悬浮窗设置 NSWindowCollectionBehaviorStationary，
// 这样点击桌面空白触发「显示桌面 / 台前调度 / Exposé」时，呼吸灯也会留在原地不掉下去
function pinSkyIconStationary() {
  if (process.platform !== 'darwin' || !skyIconWin || skyIconWin.isDestroyed()) return;
  try {
    const native = getMacWindowNative();
    if (native && typeof native.setStationary === 'function') {
      native.setStationary(skyIconWin.getNativeWindowHandle());
    }
  } catch (_) {
    /* ignore */
  }
}

function pinSkyIconOnTop() {
  if (!skyIconWin || skyIconWin.isDestroyed()) return;
  try {
    skyIconWin.setAlwaysOnTop(true, 'screen-saver', 1);
  } catch (_) {
    /* ignore */
  }
  if (process.platform === 'darwin') {
    try {
      skyIconWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    } catch (_) {
      /* ignore */
    }
    pinSkyIconStationary();
  }
  resetSkyIconPosition();
}

function resetSkyIconPosition() {
  if (!skyIconWin || skyIconWin.isDestroyed()) return;
  const wa = screen.getPrimaryDisplay().workArea;
  const [w] = skyIconWin.getSize();
  try {
    skyIconWin.setPosition(Math.round(wa.x + (wa.width - w) / 2), Math.round(wa.y + SKY_ICON_TOP), false);
  } catch (_) {
    /* ignore */
  }
}

function setIconState(state, detail, transcript) {
  skyIconState = { state, detail: detail ? String(detail).slice(0, 120) : '' };
  // transcript：语音识别内容，显示到呼吸灯下方的任务输入框（新内容覆盖旧内容）
  if (typeof transcript === 'string') skyIconState.transcript = transcript.slice(0, 1000);
  if (skyIconWin && !skyIconWin.isDestroyed() && !skyIconWin.webContents.isLoading()) {
    skyIconWin.webContents.send('skyicon:state', skyIconState);
  }
}

/* ------------------------------ Skydive 前台守卫：执行期间绝不让工作台自己挡在目标应用前面 ------------------------------ */

let lastForeignBundle = ''; // 最近一次处于前台的非 Astra 应用，用来把目标应用重新拉回前台
let guardBusy = false;

async function readFrontmostApp() {
  const bin = path.join(app.getPath('userData'), 'data', 'bin', 'astra-ax');
  const run = (cmd, args) =>
    new Promise((resolve) => {
      try {
        const child = require('child_process').spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        let done = false;
        const fin = (v) => {
          if (!done) {
            done = true;
            resolve(v);
          }
        };
        const timer = setTimeout(() => {
          try { child.kill(); } catch (_) {}
          fin(null);
        }, 1500);
        child.stdout.on('data', (d) => (out += d));
        child.on('error', () => {
          clearTimeout(timer);
          fin(null);
        });
        child.on('close', () => {
          clearTimeout(timer);
          fin(out);
        });
      } catch (_) {
        resolve(null);
      }
    });
  if (fs.existsSync(bin)) {
    const out = await run(bin, ['--geometry', '--self-pid', String(process.pid)]);
    try {
      const j = JSON.parse(String(out || '').trim());
      if (j && typeof j.self === 'boolean') return { self: j.self, bundleId: String(j.bundleId || ''), name: String(j.app || '') };
    } catch (_) {}
  }
  const osa = await run('/usr/bin/osascript', [
    '-e',
    `tell application "System Events" to get {bundle identifier, unix id} of (first application process whose frontmost is true)`,
  ]);
  try {
    const parts = String(osa || '').trim().split(',');
    const bid = (parts[0] || '').trim();
    const p = Number((parts[1] || '').trim());
    if (bid) return { self: p === process.pid, bundleId: bid, name: '' };
  } catch (_) {}
  return null;
}

function skydiveRunning() {
  return Boolean(voiceStandby && voiceStandby.running);
}

// 主进程侧记录「显示底部控制条」开关（渲染进程启动任务时同步过来），守卫收回窗口时据此决定是否恢复控制条
let barEnabledFlag = false;
function barEnabledInMain() {
  return barEnabledFlag === true;
}

async function guardFront() {
  if (process.platform !== 'darwin') return { self: false, checked: false };
  if (guardBusy) return { self: false, checked: false, busy: true };
  guardBusy = true;
  try {
    const fm = await readFrontmostApp();
    if (!fm) return { self: false, checked: false };
    if (!fm.self) {
      if (fm.bundleId) lastForeignBundle = fm.bundleId;
      return { self: false, checked: true, app: fm.name, bundleId: fm.bundleId };
    }
    // 工作台自己站在前台：只把工作台自己收回去，不主动把上一次的目标应用拉到前台
    // （用户可能已经切到别的应用，强行拉起旧应用会抢走当前焦点）
    let switched = '';
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
      mainWindow.hide();
      switched = 'hidden';
    }
    try { app.hide(); } catch (_) {}
    setImmediate(() => {
      // 只保留顶部监听小图标；控制条仅在用户勾选显示时才恢复
      if (barEnabledInMain() && barWin && !barWin.isDestroyed() && !barWin.isVisible()) barWin.showInactive();
      if (skyIconWin && !skyIconWin.isDestroyed() && !skyIconWin.isVisible()) skyIconWin.showInactive();
    });
    const again = await readFrontmostApp();
    return { self: true, checked: true, switched: again && again.self ? 'still-front' : switched };
  } finally {
    guardBusy = false;
  }
}

function showMainPanel() {
  // Skydive 正在执行时不把主窗口拉到前台（系统激活、对话框、Dock 点击都可能触发），只提示去悬浮图标查看
  if (skydiveRunning() && mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
    try { setIconState('running', '正在执行任务：面板暂不弹出，避免挡住目标应用（任务结束后可打开）'); } catch (_) {}
    return;
  }
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow({ openPanel: true });
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  if (process.platform === 'darwin') {
    try {
      app.focus({ steal: true });
    } catch (_) {
      /* ignore */
    }
  }
  const send = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const payload = voiceStandby.blocked && voiceStandby.blockedReason ? { warning: '语音聆听不可用：' + voiceStandby.blockedReason } : {};
    mainWindow.webContents.send('skydive:open-panel', payload);
  };
  if (mainWindow.webContents.isLoading()) mainWindow.webContents.once('did-finish-load', () => setTimeout(send, 180));
  else send();
}

/** 主进程请求本地 /api/stt（控制条语音插话 & 待命语音聆听共用） */
function requestStt(seconds, track) {
  // 仅本地自动化测试用：ASTRA_STT_FAKE="SILENT|SILENT|打开系统设置" 时用假识别结果代替真实麦克风
  const fake = process.env.ASTRA_STT_FAKE;
  if (fake) {
    const items = fake.split('|');
    const item = items[voiceStandby.fakeIndex % items.length];
    voiceStandby.fakeIndex += 1;
    return new Promise((resolve) => {
      setTimeout(() => {
        resolve(item === 'SILENT' ? { text: '', error: '没有听到说话声，请靠近麦克风再试一次。' } : { text: item });
      }, item === 'SILENT' ? 300 : 250);
    });
  }
  return new Promise((resolve) => {
    let done = false;
    let req = null;
    const finish = (r) => {
      if (done) return;
      done = true;
      if (track && voiceStandby.currentReq === req) voiceStandby.currentReq = null;
      resolve(r);
    };
    const vs = voicePref.getSettings();
    const payload = JSON.stringify({ seconds: Number(seconds) || 8, locale: 'zh-CN', engine: vs.engine, whisperModel: vs.whisperModel });
    req = http.request(
      {
        host: HOST,
        port: PORT,
        path: '/api/stt',
        method: 'POST',
        timeout: ((Number(seconds) || 8) + 40) * 1000,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          try {
            finish(JSON.parse(data));
          } catch (_) {
            finish({ error: '语音服务返回无法解析' });
          }
        });
      }
    );
    if (track) voiceStandby.currentReq = req;
    req.on('timeout', () => {
      req.destroy();
      finish({ error: '语音识别超时' });
    });
    req.on('error', (err) => finish({ error: '语音服务连接失败：' + (err && err.message ? err.message : String(err)) }));
    req.write(payload);
    req.end();
  });
}


// P0：流式语音识别请求（SSE：partial 中间结果实时显示在悬浮图标，final 触发执行）
function requestSttStream(seconds, track, onPartial) {
  const fake = process.env.ASTRA_STT_FAKE;
  if (fake) {
    const items = fake.split('|');
    const item = items[voiceStandby.fakeIndex % items.length];
    voiceStandby.fakeIndex += 1;
    return new Promise((resolve) => {
      setTimeout(() => {
        const out = item === 'SILENT' ? { text: '', error: '没有听到说话声，请靠近麦克风再试一次。' } : { text: item };
        if (out.text && typeof onPartial === 'function') {
          try { onPartial(out.text); } catch (_) {}
        }
        resolve(out);
      }, item === 'SILENT' ? 300 : 250);
    });
  }
  return new Promise((resolve) => {
    let done = false;
    let req = null;
    let buf = '';
    const finish = (r) => {
      if (done) return;
      done = true;
      if (track && voiceStandby.currentReq === req) voiceStandby.currentReq = null;
      resolve(r);
    };
    const vs = voicePref.getSettings();
    const payload = JSON.stringify({ seconds: Number(seconds) || 8, locale: 'zh-CN', engine: vs.engine, whisperModel: vs.whisperModel });
    req = http.request(
      {
        host: HOST,
        port: PORT,
        path: '/api/stt/stream',
        method: 'POST',
        timeout: ((Number(seconds) || 8) + 40) * 1000,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
      },
      (res) => {
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buf += chunk;
          let idx;
          while ((idx = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line.startsWith('data:')) continue;
            try {
              const ev = JSON.parse(line.slice(5).trim());
              if (ev.type === 'partial' && ev.text && typeof onPartial === 'function') {
                try { onPartial(String(ev.text)); } catch (_) {}
              } else if (ev.type === 'final') {
                finish({ text: String(ev.text || '') });
              } else if (ev.type === 'error') {
                finish({ error: String(ev.error || '语音识别失败') });
              }
            } catch (_) {}
          }
        });
        res.on('end', () => finish({ text: '' }));
      }
    );
    if (track) voiceStandby.currentReq = req;
    req.on('timeout', () => {
      req.destroy();
      finish({ error: '语音识别超时' });
    });
    req.on('error', (err) => finish({ error: '语音服务连接失败：' + (err && err.message ? err.message : String(err)) }));
    req.write(payload);
    req.end();
  });
}

// P0：用户接管检测（AI 执行期间用户自己移动鼠标，立即暂停 AI 并作废在途动作）
const takeoverMonitor = { timer: null, active: false, last: null, lastAiAt: 0 };
function stopTakeoverMonitor() {
  if (takeoverMonitor.timer) clearInterval(takeoverMonitor.timer);
  takeoverMonitor.timer = null;
  takeoverMonitor.active = false;
  takeoverMonitor.last = null;
}
function setActingMonitor(on) {
  if (!on) {
    stopTakeoverMonitor();
    return;
  }
  if (takeoverMonitor.active) return;
  takeoverMonitor.active = true;
  try {
    takeoverMonitor.last = screen.getCursorScreenPoint();
  } catch (_) {
    takeoverMonitor.last = null;
  }
  takeoverMonitor.timer = setInterval(() => {
    if (!takeoverMonitor.active) return;
    // 面板打开时用户用电脑操作面板，不算接管
    if (voiceStandby.panelOpen) {
      try { takeoverMonitor.last = screen.getCursorScreenPoint(); } catch (_) {}
      return;
    }
    if (Date.now() - takeoverMonitor.lastAiAt < 900) {
      try { takeoverMonitor.last = screen.getCursorScreenPoint(); } catch (_) {}
      return;
    }
    let p;
    try {
      p = screen.getCursorScreenPoint();
    } catch (_) {
      return;
    }
    const prev = takeoverMonitor.last;
    takeoverMonitor.last = p;
    if (!prev) return;
    const dx = p.x - prev.x;
    const dy = p.y - prev.y;
    if (dx * dx + dy * dy >= 36) {
      stopTakeoverMonitor();
      sendSkydiveCommand({ type: 'takeover', source: 'cursor' });
    }
  }, 120);
}

function voiceStandbyEligible() {
  return (
    voiceStandby.started &&
    voiceStandby.enabled &&
    !voiceStandby.panelOpen &&
    !voiceStandby.running &&
    !voiceStandby.blocked &&
    !voiceStandby.ttsSpeaking &&
    Date.now() - voiceStandby.lastSpokenAt > 900
  );
}

function normVoiceText(v) {
  return String(v || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

// 判断一段识别结果是否其实是助手刚刚播报的话（TTS 回声）
function looksLikeAssistantEcho(text) {
  if (Date.now() - voiceStandby.lastSpokenAt > 12000) return false;
  const t = normVoiceText(text);
  const s = normVoiceText(voiceStandby.lastSpoken);
  if (!t || !s) return false;
  return t === s || s.includes(t) || t.includes(s);
}

// 渲染进程 TTS 播报状态：播报时关闭麦克风聆听，结束后稍作冷却再恢复
function setVoiceTtsState(speaking, text) {
  if (voiceStandby.ttsTimer) {
    clearTimeout(voiceStandby.ttsTimer);
    voiceStandby.ttsTimer = null;
  }
  if (speaking) {
    const t = String(text || '').slice(0, 240);
    voiceStandby.ttsSpeaking = true;
    voiceStandby.ttsText = t;
    voiceStandby.lastSpoken = t;
    voiceStandby.lastSpokenAt = Date.now();
    cancelVoiceResume();
    stopVoiceLoop();
    refreshVoiceStandby();
    // 兜底：即使 onend 没触发，也按文本长度自动恢复聆听
    const est = Math.max(2800, Math.min(20000, t.length * 260 + 1600));
    voiceStandby.ttsTimer = setTimeout(() => {
      voiceStandby.ttsTimer = null;
      if (voiceStandby.ttsSpeaking) setVoiceTtsState(false, '');
    }, est);
    return;
  }
  if (!voiceStandby.ttsSpeaking) return;
  voiceStandby.ttsSpeaking = false;
  voiceStandby.lastSpokenAt = Date.now();
  if (!voiceQuitting) {
    refreshVoiceStandby();
    scheduleVoiceResume(950);
  }
}

function cancelVoiceResume() {
  if (voiceStandby.resumeTimer) {
    clearTimeout(voiceStandby.resumeTimer);
    voiceStandby.resumeTimer = null;
  }
}

function scheduleVoiceResume(ms) {
  if (voiceQuitting) return;
  cancelVoiceResume();
  voiceStandby.resumeTimer = setTimeout(() => {
    voiceStandby.resumeTimer = null;
    refreshVoiceStandby();
  }, Math.max(0, Number(ms) || 0));
}

function stopVoiceLoop() {
  voiceStandby.generation += 1;
  voiceStandby.loopActive = false;
  const req = voiceStandby.currentReq;
  voiceStandby.currentReq = null;
  if (req) {
    try {
      req.destroy();
    } catch (_) {
      /* ignore */
    }
  }
}

function refreshVoiceStandby() {
  if (!voiceStandby.started || voiceQuitting) return;
  if (!voiceStandbyEligible()) {
    stopVoiceLoop();
    if (voiceStandby.running) setIconState('running', '正在执行任务（点击小图标可打开面板查看）');
    else if (voiceStandby.ttsSpeaking) setIconState('paused', '正在播报回复，暂不聆听…');
    else if (voiceStandby.blocked) setIconState('blocked', voiceStandby.blockedReason || '语音不可用');
    else if (!voiceStandby.enabled) setIconState('paused', '语音聆听已暂停（右键小图标可恢复）');
    else if (voiceStandby.panelOpen) setIconState('paused', '面板打开中');
    return;
  }
  if (voiceStandby.loopActive) return;
  stopVoiceLoop();
  voiceStandby.loopActive = true;
  const gen = voiceStandby.generation;
  voiceLoop(gen);
}

async function voiceLoop(gen) {
  let hardErrors = 0;
  const alive = () => gen === voiceStandby.generation && voiceStandbyEligible();
  try {
    while (alive()) {
      // 新一轮聆听开始：清空上一轮识别内容，输入框重新展示本轮语音识别结果
      setIconState('listening', '正在聆听，请直接说出你的任务（例如：打开系统设置）', '');
      const t0 = Date.now();
      let lastPart = '';
      voiceLog('listen_start', { seconds: 15 });
      const r = await requestSttStream(15, true, (partial) => {
        const p = String(partial);
        if (p !== lastPart) {
          lastPart = p;
          voiceLog('partial', { ms: Date.now() - t0, text: p.slice(0, 120) });
        }
        if (alive() && looksLikeAssistantEcho(p)) {
          // 忽略助手播报声被回声识别出来的内容
          return;
        }
        // 流式识别内容实时写入任务输入框：每次用最新识别结果整段替换旧内容
        if (alive()) setIconState('listening', '正在聆听，请直接说出你的任务（例如：打开系统设置）', p);
      });
      if (!alive()) return;
      const text = r && r.text ? String(r.text).trim() : '';
      const err = r && r.error ? String(r.error) : '';
      voiceLog('listen_result', { ms: Date.now() - t0, text: text.slice(0, 200), error: err.slice(0, 300) });
      if (text && looksLikeAssistantEcho(text)) {
        // 最终结果如果是助手自己的播报回声：丢弃并继续下一轮聆听
        voiceLog('echo_filtered', { text: text.slice(0, 120) });
        await sleep(260);
        continue;
      }
      if (text) {
        voiceStandby.loopActive = false;
        handleVoiceUtterance(text, { fromInput: false });
        return;
      }
      const silent = !err || /没有听到|没有听清|未检测到语音|NO_SPEECH/i.test(err);
      if (silent) {
        hardErrors = 0;
        await sleep(180);
        continue;
      }
      if (/NO_SPEECH_PERM|NO_MIC_PERM|权限|RESTRICTED|不支持的语言|只支持 macOS|只支持 macOS 和 Windows|没有检测到可用的麦克风|没有采集到声音|无法启动麦克风|暂不可用|不可用/i.test(err)) {
        voiceStandby.loopActive = false;
        voiceStandby.blocked = true;
        voiceStandby.blockedReason = err;
        setIconState('blocked', err);
        return;
      }
      hardErrors += 1;
      if (hardErrors >= 4) {
        voiceStandby.loopActive = false;
        voiceStandby.blocked = true;
        voiceStandby.blockedReason = err || '语音识别连续失败';
        setIconState('blocked', err || '语音识别连续失败');
        return;
      }
      await sleep(1200);
    }
  } finally {
    if (gen === voiceStandby.generation) voiceStandby.loopActive = false;
  }
}

function handleVoiceUtterance(text, opts) {
  const fromInput = !!(opts && opts.fromInput);
  // 语音来源：最终识别文本继续保留在输入框；手动输入来源：输入框已在提交时清空
  if (fromInput) setIconState('processing', '收到指令：' + text);
  else setIconState('processing', '收到指令：' + text, text);
  const sendCmd = () => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isLoading()) {
      mainWindow.webContents.send('skydive:voice-command', { text });
      return true;
    }
    return false;
  };
  if (!sendCmd()) {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.once('did-finish-load', () => {
        setTimeout(() => {
          if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('skydive:voice-command', { text });
        }, 200);
      });
    } else {
      createWindow({ voiceCommand: text });
    }
  }
  if (voiceStandby.processingTimer) clearTimeout(voiceStandby.processingTimer);
  voiceStandby.processingTimer = setTimeout(() => {
    voiceStandby.processingTimer = null;
    if (!voiceStandby.running) scheduleVoiceResume(600);
  }, 12000);
}

function onSkydiveActiveChanged(active) {
  if (active) {
    voiceStandby.running = true;
    voiceStandby.blocked = false;
    voiceStandby.blockedReason = '';
    if (voiceStandby.processingTimer) {
      clearTimeout(voiceStandby.processingTimer);
      voiceStandby.processingTimer = null;
    }
    cancelVoiceResume();
    refreshVoiceStandby();
  } else {
    voiceStandby.running = false;
    // 等 TTS 播报和收尾完成后再恢复聆听，避免把播报声当成新指令
    if (!voiceQuitting) scheduleVoiceResume(4500);
  }
}

function showSkyIconMenu() {
  if (!skyIconWin || skyIconWin.isDestroyed()) return;
  const items = [
    { label: '打开面板', click: () => showMainPanel() },
    {
      label: voiceStandby.enabled ? '暂停语音聆听' : '继续语音聆听',
      click: () => {
        if (voiceStandby.enabled) {
          voiceStandby.enabled = false;
          stopVoiceLoop();
          refreshVoiceStandby();
        } else {
          voiceStandby.enabled = true;
          voiceStandby.blocked = false;
          voiceStandby.blockedReason = '';
          refreshVoiceStandby();
        }
      },
    },
  ];
  if (voiceStandby.blocked) {
    items.push({ label: '语音不可用：' + String(voiceStandby.blockedReason || '').slice(0, 34), enabled: false });
  }
  items.push(
    { type: 'separator' },
    { label: '重置小图标位置', click: () => resetSkyIconPosition() },
    { label: '退出 Astra 工作台', click: () => app.quit() }
  );
  Menu.buildFromTemplate(items).popup({ window: skyIconWin });
}

function setupSkydiveIpc() {
  ipcMain.handle('skydive:overlay-show', (_e, payload) => showOverlay(payload));
  ipcMain.handle('skydive:overlay-clear', () => clearOverlay());
  ipcMain.handle('skydive:overlay-hide', () => hideOverlay());
  ipcMain.handle('skydive:bar-show', (_e, state) => showBar(state));
  ipcMain.on('skydive:bar-update', (_e, state) => updateBar(state));
  ipcMain.on('skydive:bar-hide', () => hideBar());
  ipcMain.on('skydive:bar-cmd', (_e, cmd) => sendSkydiveCommand(cmd || {}));
  ipcMain.handle('skydive:set-active', (_e, active) => {
    const on = Boolean(active);
    if (!on) stopTakeoverMonitor();
    const res = setSkydiveShortcuts(on);
    onSkydiveActiveChanged(on);
    return res;
  });

  // P0：AI 正在执行时检测用户移动鼠标接管；AI 自己的点击/拖拽前调用 aiInput 刷新基线
  ipcMain.on('skydive:set-acting', (_e, on) => setActingMonitor(Boolean(on)));
  // 伴侣光标状态机：idle / listening / processing / running / paused / blocked / done
  ipcMain.on('skydive:icon-state', (_e, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    const allowed = ['idle', 'listening', 'processing', 'running', 'paused', 'blocked', 'done'];
    const st = allowed.includes(p.state) ? p.state : 'idle';
    setIconState(st, p.detail || '');
  });
  ipcMain.on('skydive:ai-input', () => {
    takeoverMonitor.lastAiAt = Date.now();
    try { takeoverMonitor.last = screen.getCursorScreenPoint(); } catch (_) {}
  });

  // P1：不可逆操作审批弹窗（发送消息、删除、支付、提交等）
  ipcMain.handle('skydive:confirm', async (_e, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    const title = String(p.title || 'Astra 请求确认').slice(0, 80);
    const message = String(p.message || '这个操作可能不可逆，确定要执行吗？').slice(0, 200);
    const detail = String(p.detail || '').slice(0, 1000);
    try {
      const r = await dialog.showMessageBox({
        type: 'warning',
        buttons: ['允许执行', '取消'],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
        title,
        message,
        detail: detail || undefined,
      });
      return { ok: r.response === 0 };
    } catch (_) {
      return { ok: false };
    } finally {
      if (skydiveRunning()) setTimeout(() => guardFront().catch(() => {}), 50);
    }
  });

  // 面板可见状态：打开时暂停后台语音聆听（避免与面板里的语音按钮抢麦克风），关闭后恢复
  ipcMain.on('skydive:panel-visible', (_e, visible) => {
    voiceStandby.panelOpen = Boolean(visible);
    if (visible) {
      cancelVoiceResume();
      refreshVoiceStandby();
    } else {
      // 用户打开面板处理完问题后关闭面板：清除之前的阻塞状态并重新尝试聆听
      if (voiceStandby.blocked) {
        voiceStandby.blocked = false;
        voiceStandby.blockedReason = '';
      }
      scheduleVoiceResume(350);
    }
  });

  // 渲染进程 TTS 播报开始/结束：播报期间暂停语音聆听并过滤回声
  ipcMain.on('skydive:tts-state', (_e, payload) => {
    const speaking = !!(payload && payload.speaking);
    const text = payload && payload.text ? String(payload.text) : '';
    setVoiceTtsState(speaking, text);
  });

  // 渲染进程对语音指令的受理结果（reason 非空表示被权限/模型配置挡住，悬浮图标转红提示）
  ipcMain.on('skydive:voice-result', (_e, payload) => {
    const ok = typeof payload === 'object' && payload ? Boolean(payload.ok) : Boolean(payload);
    const reason = typeof payload === 'object' && payload ? String(payload.reason || '') : '';
    if (ok) {
      if (voiceStandby.processingTimer) clearTimeout(voiceStandby.processingTimer);
      voiceStandby.processingTimer = setTimeout(() => {
        voiceStandby.processingTimer = null;
        if (!voiceStandby.running) scheduleVoiceResume(600);
      }, 12000);
    } else if (reason) {
      if (voiceStandby.processingTimer) {
        clearTimeout(voiceStandby.processingTimer);
        voiceStandby.processingTimer = null;
      }
      voiceStandby.blocked = true;
      voiceStandby.blockedReason = reason.slice(0, 260);
      setIconState('blocked', reason.slice(0, 80));
    } else {
      scheduleVoiceResume(800);
    }
  });

  // 悬浮小图标
  ipcMain.on('skyicon:open-panel', () => showMainPanel());
  ipcMain.on('skyicon:drag', () => {
    // 小图标固定停靠在屏幕顶部中央，不允许拖动走位
    pinSkyIconOnTop();
  });
  ipcMain.on('skyicon:menu', () => showSkyIconMenu());
  // 悬浮呼吸灯下方手动输入的任务：与语音指令走同一条处理链路
  ipcMain.on('skyicon:submit-text', (_e, text) => {
    const t = String(text || '').trim().slice(0, 2000);
    if (!t) return;
    stopVoiceLoop();
    voiceStandby.loopActive = false;
    voiceLog('manual_submit', { text: t.slice(0, 200) });
    handleVoiceUtterance(t, { fromInput: true });
  });
  // 透明区域点击穿透开关（仅鼠标在呼吸灯/输入框上时允许交互）
  ipcMain.on('skyicon:mouse-through', (_e, through) => {
    if (!skyIconWin || skyIconWin.isDestroyed()) return;
    try { skyIconWin.setIgnoreMouseEvents(Boolean(through), { forward: true }); } catch (_) {}
  });
  ipcMain.on('skydive:minimize-main', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (process.platform === 'darwin') mainWindow.hide();
    else mainWindow.minimize();
  });
  ipcMain.handle('skydive:guard-front', () => guardFront());
  ipcMain.on('skydive:bar-pref', (_e, on) => {
    barEnabledFlag = Boolean(on);
  });
  ipcMain.on('skydive:restore-main', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    if (process.platform === 'darwin') {
      try { app.focus({ steal: true }); } catch (_) {}
    }
  });

  // 真实执行一次最小截图测试：TCC 状态有时和实际能否截图不一致（或授权后进程未重启）
  function testScreenCapture() {
    return new Promise((resolve) => {
      if (process.platform !== 'darwin') return resolve({ ok: true, error: '' });
      const tmp = path.join(os.tmpdir(), `astra-screen-check-${process.pid}-${Date.now()}.png`);
      const bin = '/usr/sbin/screencapture';
      execFile(bin, ['-x', '-D', '1', tmp], { timeout: 8000 }, (err, stdout, stderr) => {
        let ok = false;
        try {
          ok = !err && fs.existsSync(tmp) && fs.statSync(tmp).size > 1000;
        } catch (_) {
          ok = false;
        }
        try {
          if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
        } catch (_) {
          /* ignore */
        }
        const error = ok ? '' : String((err && err.message) || stderr || 'screencapture 未能生成截图').replace(/Command failed:[^\n]*\n?/, '').trim().slice(0, 300);
        resolve({ ok, error });
      }).on('error', (e) => resolve({ ok: false, error: String(e && e.message ? e.message : e) }));
    });
  }

  // Skydive 需要的 macOS 系统权限检测与引导（屏幕录制 + 辅助功能）
  ipcMain.handle('skydive:permission-status', async () => {
    if (process.platform !== 'darwin') {
      return { platform: process.platform, screen: 'granted', functionalScreen: true, screenError: '', accessibility: true };
    }
    let screenStatus = 'unknown';
    let accessibility = false;
    let microphone = 'unknown';
    try {
      microphone = systemPreferences.getMediaAccessStatus('microphone');
    } catch (_) {
      microphone = 'unknown';
    }
    try {
      screenStatus = systemPreferences.getMediaAccessStatus('screen');
    } catch (_) {
      screenStatus = 'unknown';
    }
    try {
      accessibility = systemPreferences.isTrustedAccessibilityClient(false);
    } catch (_) {
      accessibility = false;
    }
    // 只有 TCC 状态不是“尚未询问”时才做真实截图测试，避免反复弹系统授权框
    let functionalScreen = null;
    let screenError = '';
    if (screenStatus !== 'not-determined') {
      const cap = await testScreenCapture();
      functionalScreen = cap.ok;
      screenError = cap.error;
    }
    console.log('[skydive] permission-status', JSON.stringify({ screenStatus, functionalScreen, accessibility, microphone, screenError }));
    return { platform: process.platform, screen: screenStatus, functionalScreen, screenError, accessibility, microphone };
  });

  ipcMain.handle('skydive:request-mic', async () => {
    if (process.platform !== 'darwin') return { microphone: 'granted' };
    try {
      if (systemPreferences.getMediaAccessStatus('microphone') === 'not-determined') {
        await systemPreferences.askForMediaAccess('microphone');
      }
    } catch (_) {
      /* ignore */
    }
    let microphone = 'unknown';
    try {
      microphone = systemPreferences.getMediaAccessStatus('microphone');
    } catch (_) {
      /* ignore */
    }
    return { microphone };
  });

  // 语音引擎（Apple 本机 / Whisper 模型）
  function sendVoiceProgress(p) {
    try {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('skydive:voice-progress', p || {});
    } catch (_) {}
  }
  ipcMain.handle('skydive:voice-status', () => voicePref.status());
  ipcMain.handle('skydive:voice-set', (_e, patch) => {
    const cur = voicePref.getSettings();
    const want = patch && typeof patch === 'object' ? patch : {};
    const engine = want.engine === 'whisper' || want.engine === 'apple' ? want.engine : cur.engine;
    const modelId = voicePref.MODELS.some((m) => m.id === want.whisperModel) ? want.whisperModel : cur.whisperModel;
    if (engine === 'whisper') {
      if (process.platform !== 'darwin') {
        return { ok: false, error: 'Whisper 引擎目前仅支持 macOS，Windows 请使用系统本机识别。', status: voicePref.status() };
      }
      if (!voicePref.findWhisperBin()) {
        return { ok: false, error: '没有检测到 whisper-cli，请先安装 whisper 引擎。', status: voicePref.status() };
      }
      if (!voicePref.modelInstalled(modelId)) {
        const m = voicePref.MODELS.find((x) => x.id === modelId);
        return { ok: false, error: '还没下载 ' + (m ? m.name : modelId) + ' 模型。', status: voicePref.status() };
      }
    }
    const next = voicePref.setSettings({ engine, whisperModel: modelId });
    console.log('[voice] settings', JSON.stringify(next));
    return { ok: true, status: voicePref.status() };
  });
  ipcMain.handle('skydive:whisper-download', async (_e, modelId) => {
    const r = await voicePref.downloadModel(modelId, sendVoiceProgress);
    return { ...r, status: voicePref.status() };
  });
  ipcMain.handle('skydive:whisper-install-engine', async () => {
    const r = await voicePref.installEngine(sendVoiceProgress);
    return { ...r, status: voicePref.status() };
  });
  ipcMain.handle('skydive:voice-remove-model', (_e, modelId) => {
    const r = voicePref.removeModel(modelId);
    const cur = voicePref.getSettings();
    if (!voicePref.modelInstalled(cur.whisperModel) && cur.engine === 'whisper') voicePref.setSettings({ engine: 'apple' });
    return { ...r, status: voicePref.status() };
  });

  // 首次启动向导
  ipcMain.handle('skydive:onboarding-state', () => ({ onboarded: hasOnboarded() }));
  ipcMain.handle('skydive:onboarded', () => {
    markOnboarded();
    enterStandbyMode();
    return { ok: true };
  });
  // 登录时自动打开（macOS Login Item）
  ipcMain.handle('skydive:login-item', (_e, on) => {
    if (process.platform !== 'darwin') return { ok: false, openAtLogin: false };
    try {
      if (typeof on === 'boolean') app.setLoginItemSettings({ openAtLogin: on });
      const cur = app.getLoginItemSettings();
      return { ok: true, openAtLogin: Boolean(cur.openAtLogin) };
    } catch (e) {
      return { ok: false, openAtLogin: false, error: e && e.message };
    }
  });
  ipcMain.handle('skydive:reset-onboarding', () => {
    clearOnboarded();
    return { ok: true };
  });
  ipcMain.on('skydive:set-voice-standby', (_e, on) => {
    voiceStandby.enabled = Boolean(on);
    if (!voiceStandby.enabled) {
      stopVoiceLoop();
      voiceStandby.blocked = false;
      voiceStandby.blockedReason = '';
    }
    refreshVoiceStandby();
  });

  ipcMain.handle('skydive:request-screen', async () => {
    if (process.platform !== 'darwin') return { screen: 'granted' };
    try {
      if (systemPreferences.getMediaAccessStatus('screen') === 'not-determined') {
        await systemPreferences.askForMediaAccess('screen');
      }
    } catch (_) {
      /* ignore */
    }
    let screenStatus = 'unknown';
    try {
      screenStatus = systemPreferences.getMediaAccessStatus('screen');
    } catch (_) {
      /* ignore */
    }
    return { screen: screenStatus };
  });

  function openMacPrivacyPane(kind) {
    const panes = {
      accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
      screen: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
      microphone: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
      speech: 'x-apple.systempreferences:com.apple.preference.security?Privacy_SpeechRecognition',
    };
    return panes[kind] || panes.screen;
  }

  ipcMain.handle('skydive:open-permission', async (_e, kind) => {
    try {
      if (process.platform === 'darwin') {
        // 辅助功能：先调一次带提示的检查，让 macOS 把当前签名的 Astra 工作台登记进“辅助功能”列表并弹出引导（否则列表里只有旧的失效记录）
        if (kind === 'accessibility') {
          try { systemPreferences.isTrustedAccessibilityClient(true); } catch (_) {}
        }
        await shell.openExternal(openMacPrivacyPane(kind));
        return true;
      }
      return false;
    } catch (_) {
      return false;
    }
  });

  // 悬浮控制条上的语音插话 / 面板语音输入：由主进程请求本地 /api/stt，避免 file:// 页面跨域
  ipcMain.handle('skydive:stt', (_e, seconds) => requestStt(seconds, false));
  // 面板内 Skydive 语音输入：流式识别，partial 实时推给渲染层写入任务输入框
  ipcMain.handle('skydive:stt-stream', async (e, seconds) => {
    const sender = e.sender;
    return await requestSttStream(seconds || 15, false, (partial) => {
      try {
        if (sender && !sender.isDestroyed()) sender.send('skydive:stt-partial', { text: String(partial || '') });
      } catch (_) {}
    });
  });

  ipcMain.on('skydive:relaunch', () => {
    try {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      app.relaunch();
      app.exit(0);
    } catch (_) {
      /* ignore */
    }
  });
}

/* ------------------------------ 菜单 ------------------------------ */

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac
      ? [
          {
            label: APP_NAME,
            submenu: [
              { role: 'about', label: `关于 ${APP_NAME}` },
              { type: 'separator' },
              { role: 'hide', label: '隐藏' },
              { role: 'hideOthers', label: '隐藏其他' },
              { role: 'unhide', label: '全部显示' },
              { type: 'separator' },
              { role: 'quit', label: `退出 ${APP_NAME}` },
            ],
          },
        ]
      : []),
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '刷新界面' },
        { role: 'forceReload', label: '强制刷新' },
        { role: 'toggleDevTools', label: '开发者工具' },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '切换全屏' },
      ],
    },
    {
      label: '窗口',
      submenu: [{ role: 'minimize', label: '最小化' }, { role: 'close', label: '关闭窗口' }],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showMainPanel();
  });

  app.whenReady().then(async () => {
    buildMenu();
    setupSkydiveIpc();
    // 首次启动向导：模型目录 / 语音设置统一放在 userData 下
    try { process.env.ASTRA_USER_DATA = app.getPath('userData'); } catch (_) {}
    // 第一次打开：显示主窗口走设置向导（向导完成后由渲染进程通知进入待命模式）
    if (!hasOnboarded()) launchToIcon = false;
    const r = await ensureServer();
    if (r.error) {
      dialog.showErrorBox('Astra 工作台启动失败', r.error + '\n\n请关闭占用 3210 端口的程序后重新打开本应用。');
      app.quit();
      return;
    }
    createWindow();

    app.on('activate', () => {
      showMainPanel();
    });

    // 默认：启动后直接进入 SkyDive 待命模式（悬浮小图标 + 语音聆听），主窗口不自动弹出
    if (launchToIcon) {
      try {
        ensureSkyIconWindow();
        await skyIconReady;
        voiceStandby.started = true;
        refreshVoiceStandby();
      } catch (_) {
        // 小图标创建失败时兜底：显示主窗口 + 面板
        launchToIcon = false;
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.show();
          mainWindow.webContents.send('skydive:open-panel');
        }
      }
    }
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('will-quit', () => {
    voiceQuitting = true;
    stopVoiceLoop();
    cancelVoiceResume();
    try {
      globalShortcut.unregisterAll();
    } catch (_) {
      /* ignore */
    }
    destroyAuxWindows();
    destroySkyIconWindow();
  });

  app.on('before-quit', () => {
    // 本进程内启动的服务会随进程退出；require 的 server.js 已注册 SIGINT/SIGTERM 处理，
    // 这里仅确保不留下子进程（没有子进程，直接退出即可）。
    void serverStartedHere;
  });
}