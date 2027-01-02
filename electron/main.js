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

const { app, BrowserWindow, Menu, Tray, nativeImage, shell, dialog, ipcMain, globalShortcut, screen, systemPreferences, clipboard } = require('electron');

// 进程级异常兜底：主进程 uncaughtException / unhandledRejection 记入 userData/crash.log，不直接崩溃退出
try {
  require('../src/crash-log').install(app.getPath('userData'), 'electron-main');
} catch (_) { /* userData 目录不可用时忽略，server 侧仍有兜底 */ }
const path = require('path');
const http = require('http');
const fs = require('fs');
const os = require('os');
const { execFile, spawn } = require('child_process');
const voicePref = require('../src/voice');
const astraScreen = require('../src/screen');
// 公司网络代理支持（与 server.js 一致；installProxyFetch 幂等）
try { require('../src/proxy-fetch').installProxyFetch(); } catch (_) {}
const { isRepeatedVoiceNoise, isActionableVoiceTask, voiceListenPrompt } = require('./voice-intent');
const updateCheck = require('./update-check');

const APP_NAME = 'Astra 工作台';
const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT || 3210);
const URL = `http://${HOST}:${PORT}`;

let mainWindow = null;
const overlayWins = new Map(); // displayId -> { win, ready }
let overlayWatch = { timer: null, windowId: null, bounds: null };
let barWin = null;
let barReady = null;
let serverStartedHere = false;
let skydiveShortcutsOn = false;
let skyIconWin = null;
let skyIconReady = null;
let skyIconState = { state: 'idle', detail: '' };
let skyIconPinTimer = null;
// 由 Skydive 开关强制隐藏浮窗：为 true 时，hide 事件与定时置顶兜底都不得自动把小图标重新弹出
let skyIconForcedHidden = false;
// 默认启动显示主窗口、不进入 SkyDive 待命（小图标 + 语音聆听关闭）；仅当 ASTRA_SHOW_ICON=1 才进入待命
let launchToIcon = process.env.ASTRA_SHOW_ICON === '1';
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
  conversationMode: 'continuous',
  wakeUntil: 0,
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
  // 任务 active 看门狗：前端漏回传结束信号时，超时主动复位待命，避免图标在但永不聆听
  activeWatchdog: null,
  lastActivityAt: 0,
};

function emitVoiceState(listening) {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isLoading()) {
    mainWindow.webContents.send('skydive:voice-state', { ok: true, listening: Boolean(listening), mode: voiceStandby.conversationMode, wakeWord: 'Astra / 阿斯特拉 / 小A' });
  }
}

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
      webviewTag: true,
      // Skydive 模式运行时主窗口会最小化/隐藏，必须关闭后台节流让快速循环保持全速
      backgroundThrottling: false,
    },
  });

  // 主窗口默认允许用户正常截屏；仅在 Skydive 运行隐藏主窗口后再开启防截屏，
  // 避免工作台自己的界面被模型截进输入（见 skydive:minimize-main / restore-main）。

  mainWindow.once('ready-to-show', () => {
    if (!launchToIcon) {
      setDockVisible(true);
      mainWindow.show();
    }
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

// 共享源列表：屏幕来自 Electron screen，窗口来自原生窗口枚举（macOS CGWindowList / Windows EnumWindows）
const shareSourcesCache = { at: 0, data: null };
let shareSourcesPending = null;

function runJsonLines(bin, args, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (_) {
      resolve([]);
      return;
    }
    let out = '';
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      const rows = [];
      for (const line of String(out).split(/\r?\n/)) {
        const t = line.trim();
        if (!t) continue;
        try {
          const j = JSON.parse(t);
          if (j && Number.isFinite(Number(j.id))) rows.push(j);
        } catch (_) {}
      }
      resolve(rows);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch (_) {}
      finish();
    }, timeoutMs || 4500);
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', () => {});
    child.on('error', () => { clearTimeout(timer); finish(); });
    child.on('close', () => { clearTimeout(timer); finish(); });
  });
}

async function listNativeWindows() {
  if (process.platform === 'darwin') {
    const c = astraScreen.compileSwiftOnce('windows-mac.swift', 'astra-windows');
    if (c.error) return [];
    return await runJsonLines(c.bin, [], 3500);
  }
  if (process.platform === 'win32') {
    // 编译屏幕助手优先（winlist 子命令，受限 PS 机器上 Add-Type 被禁）
    const helper = path.join(__dirname, '..', 'src', 'astra-win-helper.exe');
    if (fs.existsSync(helper)) {
      try {
        const out = await new Promise((resolve) => {
          const child = spawn(helper, ['winlist'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
          let buf = '';
          child.stdout.on('data', (d) => { buf += d.toString('utf8'); });
          child.on('error', () => resolve(''));
          child.on('close', () => resolve(buf));
          setTimeout(() => { try { child.kill(); } catch (_) {} }, 5000);
        });
        const line = String(out || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
        const j = JSON.parse(line);
        if (j && j.ok && Array.isArray(j.windows)) {
          return j.windows.map((w) => ({ id: w.id, x: w.x, y: w.y, w: w.w, h: w.h, pid: w.pid, app: w.app, title: w.title }));
        }
      } catch (_) { /* 回退 PowerShell */ }
    }
    return await runJsonLines('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, '..', 'src', 'windows-win.ps1')], 5000);
  }
  return [];
}

function displaySources() {
  const primary = screen.getPrimaryDisplay();
  return screen.getAllDisplays().map((d, i) => ({
    key: 'display:' + d.id,
    kind: 'display',
    id: d.id,
    name: `屏幕 ${i + 1}${d.id === primary.id ? '（主屏）' : ''}`,
    bounds: { x: d.bounds.x, y: d.bounds.y, w: d.bounds.width, h: d.bounds.height },
    workArea: { x: d.workArea.x, y: d.workArea.y, w: d.workArea.width, h: d.workArea.height },
    scaleFactor: d.scaleFactor || 1,
    primary: d.id === primary.id,
  }));
}

function findDisplayForRect(rect) {
  const displays = screen.getAllDisplays();
  if (!rect || !displays.length) return screen.getPrimaryDisplay();
  const cx = Number(rect.x || 0) + Number(rect.w || rect.width || 0) / 2;
  const cy = Number(rect.y || 0) + Number(rect.h || rect.height || 0) / 2;
  const hit = displays.find((d) => cx >= d.bounds.x && cx < d.bounds.x + d.bounds.width && cy >= d.bounds.y && cy < d.bounds.y + d.bounds.height);
  if (hit) return hit;
  let best = displays[0];
  let bestArea = -1;
  for (const d of displays) {
    const b = d.bounds;
    const x1 = Math.max(b.x, Number(rect.x || 0));
    const y1 = Math.max(b.y, Number(rect.y || 0));
    const x2 = Math.min(b.x + b.width, Number(rect.x || 0) + Number(rect.w || rect.width || 0));
    const y2 = Math.min(b.y + b.height, Number(rect.y || 0) + Number(rect.h || rect.height || 0));
    const area = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
    if (area > bestArea) { bestArea = area; best = d; }
  }
  return best;
}

async function listShareSources(force) {
  const now = Date.now();
  if (!force && shareSourcesCache.data && now - shareSourcesCache.at < 1800) return shareSourcesCache.data;
  if (shareSourcesPending && !force) return shareSourcesPending;
  shareSourcesPending = (async () => {
    const displays = displaySources();
    const raw = await listNativeWindows();
    const own = [APP_NAME, 'Astra 工作台', 'Electron', 'astra-workbench'];
    const windows = raw
      .map((w) => ({
        key: 'window:' + w.id,
        kind: 'window',
        id: Number(w.id),
        app: String(w.app || ''),
        title: String(w.title || w.app || '未命名窗口'),
        name: (w.title ? `${w.app} · ${w.title}` : String(w.app || '未命名窗口')).slice(0, 90),
        bounds: { x: Math.round(Number(w.x) || 0), y: Math.round(Number(w.y) || 0), w: Math.round(Number(w.w) || 0), h: Math.round(Number(w.h) || 0) },
        pid: Number(w.pid) || 0,
      }))
      .filter((w) => w.bounds.w >= 120 && w.bounds.h >= 80)
      .filter((w) => !own.some((n) => w.app.toLowerCase().includes(n.toLowerCase())))
      .slice(0, 30);
    const data = { ok: true, at: Date.now(), platform: process.platform, displays, windows };
    shareSourcesCache.at = now;
    shareSourcesCache.data = data;
    return data;
  })();
  try {
    return await shareSourcesPending;
  } finally {
    shareSourcesPending = null;
  }
}

// 查询某个窗口的实时位置；窗口已关闭返回 {ok:false, code:'window-closed'}
async function getWindowBounds(windowId) {
  const id = Number(windowId);
  if (!Number.isFinite(id)) return { ok: false, error: '无效的窗口 id' };
  shareSourcesCache.at = 0;
  const data = await listShareSources(true);
  const w = (data.windows || []).find((x) => Number(x.id) === id);
  if (!w) return { ok: false, code: 'window-closed', error: '目标窗口已关闭或不可见' };
  return { ok: true, window: w, bounds: w.bounds, app: w.app, title: w.title };
}

const SHORTCUT_DEFAULTS = { stop: 'CommandOrControl+Shift+Space', pause: 'CommandOrControl+Shift+P', ptt: 'CommandOrControl+Shift+U' };
let activeShortcutKeys = [];
function shortcutConfigPath() {
  const dir = process.env.ASTRA_DATA_DIR ? String(process.env.ASTRA_DATA_DIR) : path.join(__dirname, '..', 'data');
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
  return path.join(dir, 'shortcuts.json');
}
function loadShortcutConfig() {
  const out = { ...SHORTCUT_DEFAULTS };
  try {
    const raw = JSON.parse(fs.readFileSync(shortcutConfigPath(), 'utf8'));
    for (const k of Object.keys(SHORTCUT_DEFAULTS)) {
      if (raw && typeof raw[k] === 'string' && raw[k].trim()) out[k] = raw[k].trim();
    }
  } catch (_) {}
  return out;
}
function saveShortcutConfig(next) {
  const cfg = { ...SHORTCUT_DEFAULTS };
  for (const k of Object.keys(SHORTCUT_DEFAULTS)) {
    if (next && typeof next[k] === 'string' && next[k].trim()) cfg[k] = next[k].trim().slice(0, 80);
  }
  try { fs.writeFileSync(shortcutConfigPath(), JSON.stringify(cfg, null, 2)); } catch (_) {}
  return cfg;
}

function sendSkydiveCommand(cmd) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('skydive:command', cmd);
  }
}

// 按住说话（Hold-to-Talk）：Electron globalShortcut 只有按下没有松开，
// 因此用原生监听器观察 Cmd/Ctrl+Shift+U 的 down/up；原生不可用时回退为旧版点按切换。
const PTU_KEY = 'CommandOrControl+Shift+U';
const pttHold = { proc: null, buf: '', active: false, fallbackRegistered: false };

function stopPttHoldHelper() {
  const proc = pttHold.proc;
  pttHold.proc = null;
  pttHold.buf = '';
  pttHold.active = false;
  if (proc && !proc.killed) {
    try { proc.kill(); } catch (_) {}
  }
}

function registerPttToggleFallback(accel) {
  if (pttHold.fallbackRegistered) return true;
  const key = accel || PTU_KEY;
  try {
    pttHold.fallbackRegistered = globalShortcut.register(key, () => sendSkydiveCommand({ type: 'ptt', source: 'shortcut' }));
    if (pttHold.fallbackRegistered) activeShortcutKeys.push(key);
  } catch (_) {
    pttHold.fallbackRegistered = false;
  }
  return pttHold.fallbackRegistered;
}

function startPttHoldHelper() {
  if (pttHold.proc && !pttHold.proc.killed) return true;
  let bin = '';
  let args = [];
  if (process.platform === 'darwin') {
    const c = astraScreen.compileSwiftOnce('ptt-mac.swift', 'astra-ptt');
    if (c.error) return false;
    bin = c.bin;
  } else if (process.platform === 'win32') {
    // 编译屏幕助手优先（ptt 子命令与 ps1 输出协议一致：逐行 JSON）
    const helper = path.join(__dirname, '..', 'src', 'astra-win-helper.exe');
    if (fs.existsSync(helper)) {
      bin = helper;
      args = ['ptt'];
    } else {
      bin = 'powershell.exe';
      args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, '..', 'src', 'ptt-win.ps1')];
    }
  } else {
    return false;
  }
  try {
    const proc = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    pttHold.proc = proc;
    pttHold.buf = '';
    pttHold.active = true;
    proc.stdout.on('data', (chunk) => {
      pttHold.buf += chunk.toString('utf8');
      let idx;
      while ((idx = pttHold.buf.indexOf('\n')) !== -1) {
        const line = pttHold.buf.slice(0, idx).trim();
        pttHold.buf = pttHold.buf.slice(idx + 1);
        if (!line) continue;
        try {
          const ev = JSON.parse(line);
          if (ev.type === 'ptt-down') sendSkydiveCommand({ type: 'ptt-down', source: 'hold' });
          else if (ev.type === 'ptt-up') sendSkydiveCommand({ type: 'ptt-up', source: 'hold' });
          else if (ev.type === 'error') throw new Error(ev.error || 'ptt-helper-error');
        } catch (_) {
          if (/NO_AX/.test(line)) {
            stopPttHoldHelper();
            if (skydiveShortcutsOn) registerPttToggleFallback();
          }
        }
      }
    });
    proc.on('exit', () => {
      if (pttHold.proc !== proc) return;
      const wasDown = pttHold.active;
      pttHold.proc = null;
      pttHold.buf = '';
      pttHold.active = false;
      if (wasDown) sendSkydiveCommand({ type: 'ptt-up', source: 'hold-exit' });
      // 监听器异常退出时回退为点按切换，确保语音快捷键仍可用
      if (skydiveShortcutsOn) {
        registerPttToggleFallback();
        sendSkydiveCommand({ type: 'ptt-mode', mode: pttHold.fallbackRegistered ? 'toggle' : 'off' });
      }
    });
    proc.on('error', () => {
      if (pttHold.proc === proc) {
        pttHold.proc = null;
        pttHold.active = false;
      }
    });
    return true;
  } catch (_) {
    pttHold.proc = null;
    pttHold.active = false;
    return false;
  }
}

function setSkydiveShortcuts(active) {
  const cfg = loadShortcutConfig();
  const stopKey = cfg.stop;
  const pauseKey = cfg.pause;
  const pttKey = cfg.ptt;
  const unregisterAll = () => {
    const keys = new Set([SHORTCUT_DEFAULTS.stop, SHORTCUT_DEFAULTS.pause, SHORTCUT_DEFAULTS.ptt, ...activeShortcutKeys]);
    for (const k of keys) {
      try { globalShortcut.unregister(k); } catch (_) {}
    }
    activeShortcutKeys = [];
  };
  if (!active) {
    unregisterAll();
    pttHold.fallbackRegistered = false;
    stopPttHoldHelper();
    skydiveShortcutsOn = false;
    return { active: false, stop: false, pause: false, ptt: false, pttMode: 'off', keys: cfg };
  }
  // 幂等：先注销再注册，避免重复调用时被判定为被占用
  unregisterAll();
  pttHold.fallbackRegistered = false;
  stopPttHoldHelper();
  let stop = false;
  let pause = false;
  try {
    stop = globalShortcut.register(stopKey, () => sendSkydiveCommand({ type: 'stop', source: 'shortcut' }));
    if (stop) activeShortcutKeys.push(stopKey);
  } catch (_) {
    stop = false;
  }
  try {
    pause = globalShortcut.register(pauseKey, () => sendSkydiveCommand({ type: 'toggle-pause', source: 'shortcut' }));
    if (pause) activeShortcutKeys.push(pauseKey);
  } catch (_) {
    pause = false;
  }
  // 默认键优先使用原生按住说话；自定义键或原生不可用时回退点按式 PTT
  let hold = false;
  if (pttKey === PTU_KEY) hold = startPttHoldHelper();
  const ptt = hold ? true : registerPttToggleFallback(pttKey);
  skydiveShortcutsOn = Boolean(stop || pause || ptt);
  return { active: true, stop, pause, ptt, pttMode: hold ? 'hold' : ptt ? 'toggle' : 'off', keys: cfg };
}

function overlayDisplayFromPayload(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  if (p.display_id !== undefined && p.display_id !== null && p.display_id !== '') {
    const d = screen.getAllDisplays().find((x) => String(x.id) === String(p.display_id));
    if (d) return d;
  }
  if (p.bounds && Number.isFinite(Number(p.bounds.x)) && Number.isFinite(Number(p.bounds.w || p.bounds.width))) {
    return findDisplayForRect({ x: Number(p.bounds.x), y: Number(p.bounds.y), w: Number(p.bounds.w || p.bounds.width), h: Number(p.bounds.h || p.bounds.height) });
  }
  return screen.getPrimaryDisplay();
}

function ensureOverlayWindow(display) {
  const d = display || screen.getPrimaryDisplay();
  const key = String(d.id);
  const exist = overlayWins.get(key);
  if (exist && exist.win && !exist.win.isDestroyed()) return exist;
  const b = d.bounds;
  const win = new BrowserWindow({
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
  win.setIgnoreMouseEvents(true, { forward: false });
  win.setAlwaysOnTop(true, 'screen-saver');
  if (process.platform === 'darwin') {
    try {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    } catch (_) {
      /* ignore */
    }
  }
  // 从屏幕捕获中排除，避免 AI 在截图里看到自己的动作光圈和叠加文字
  try {
    win.setContentProtection(true);
  } catch (_) {
    /* ignore */
  }
  const entry = {
    win,
    displayId: d.id,
    ready: new Promise((resolve) => {
      win.webContents.once('did-finish-load', () => resolve());
    }),
  };
  win.on('closed', () => {
    const cur = overlayWins.get(key);
    if (cur && cur.win === win) overlayWins.delete(key);
  });
  overlayWins.set(key, entry);
  win.loadFile(path.join(__dirname, 'overlay.html'));
  return entry;
}

function fitOverlayEntry(entry, display) {
  if (!entry || !entry.win || entry.win.isDestroyed()) return;
  const b = display.bounds;
  try {
    const cur = entry.win.getBounds();
    if (cur.x !== b.x || cur.y !== b.y || cur.width !== b.width || cur.height !== b.height) entry.win.setBounds(b, false);
  } catch (_) {
    try { entry.win.setBounds(b, false); } catch (_) {}
  }
  if (!entry.win.isVisible()) entry.win.showInactive();
}

async function showOverlay(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  let display = overlayDisplayFromPayload(p);
  if (p.window_id) {
    const wb = await getWindowBounds(p.window_id);
    if (wb && wb.ok) {
      display = findDisplayForRect(wb.bounds);
      if (!overlayWatch.windowId || Number(overlayWatch.windowId) !== Number(p.window_id)) startOverlayWatch(p.window_id, wb.bounds);
    }
  }
  const entry = ensureOverlayWindow(display);
  await entry.ready;
  if (!entry.win || entry.win.isDestroyed()) return false;
  fitOverlayEntry(entry, display);
  entry.win.webContents.send('skydive:overlay-draw', { ...p, bounds: display.bounds, display_id: display.id });
  return true;
}

function stopOverlayWatch() {
  if (overlayWatch.timer) clearInterval(overlayWatch.timer);
  overlayWatch = { timer: null, windowId: null, bounds: null };
}

function clearOverlay(opts) {
  for (const entry of overlayWins.values()) {
    if (entry.win && !entry.win.isDestroyed()) entry.win.webContents.send('skydive:overlay-clear');
  }
  if (opts && opts.keepWatch) return true;
  stopOverlayWatch();
  return true;
}

function hideOverlay() {
  clearOverlay();
  for (const entry of overlayWins.values()) {
    if (entry.win && !entry.win.isDestroyed()) entry.win.hide();
  }
  return true;
}

// 绑定窗口的标注：每 650ms 检查一次窗口位置/是否关闭；移动超过 4px 或关闭立即清除标注并通知 Skydive 重新观察
function startOverlayWatch(windowId, bounds) {
  stopOverlayWatch();
  const id = Number(windowId);
  if (!Number.isFinite(id) || !bounds) return;
  overlayWatch.windowId = id;
  overlayWatch.bounds = { x: bounds.x, y: bounds.y, w: bounds.w, h: bounds.h };
  overlayWatch.timer = setInterval(async () => {
    if (!overlayWatch.windowId) return;
    const cur = await getWindowBounds(overlayWatch.windowId);
    if (overlayWatch.windowId !== id) return;
    if (!cur || !cur.ok) {
      const wid = overlayWatch.windowId;
      clearOverlay();
      sendSkydiveCommand({ type: 'overlay-invalidated', reason: 'window-closed', window_id: wid });
      return;
    }
    const b = cur.bounds;
    const prev = overlayWatch.bounds;
    if (prev && (Math.abs(b.x - prev.x) > 4 || Math.abs(b.y - prev.y) > 4 || Math.abs(b.w - prev.w) > 4 || Math.abs(b.h - prev.h) > 4)) {
      const wid = overlayWatch.windowId;
      clearOverlay();
      sendSkydiveCommand({ type: 'overlay-invalidated', reason: 'window-moved', window_id: wid, bounds: b, window: cur.window });
    }
  }, 650);
}

// 通用标注层：支持多标注同时存在、自动消失、清空与窗口绑定（跨屏时选择目标窗口/坐标所在的屏幕窗口）
async function showOverlayAnnotations(payload) {
  const p = payload && typeof payload === 'object' ? { ...payload } : {};
  let display = screen.getPrimaryDisplay();
  let winInfo = null;
  if (p.window_id) {
    const wb = await getWindowBounds(p.window_id);
    if (!wb || !wb.ok) {
      clearOverlay();
      return { ok: false, error: (wb && wb.error) || '目标窗口已关闭或不可见', code: 'window-closed' };
    }
    winInfo = wb;
    display = findDisplayForRect(wb.bounds);
    p.window_title = wb.title;
    p.window_app = wb.app;
    startOverlayWatch(p.window_id, wb.bounds);
  } else {
    display = overlayDisplayFromPayload(p);
    if (p.bounds && Number.isFinite(Number(p.bounds.x)) && Number.isFinite(Number(p.bounds.w || p.bounds.width))) {
      p.target_bounds = p.bounds;
    }
    stopOverlayWatch();
  }
  const entry = ensureOverlayWindow(display);
  await entry.ready;
  if (!entry.win || entry.win.isDestroyed()) return { ok: false, error: 'overlay-window-unavailable' };
  fitOverlayEntry(entry, display);
  entry.win.webContents.send('skydive:overlay-annotate', { ...p, bounds: display.bounds, display_id: display.id });
  return { ok: true, count: Array.isArray(p.items) ? p.items.length : 1, display_id: display.id };
}

// 鼠标位置 + 最近复制/选中内容，供“这个/那里/刚才那个”指代解析使用
function getPointerContext() {
  let p = { x: 0, y: 0 };
  try { p = screen.getCursorScreenPoint(); } catch (_) {}
  let clip = '';
  try { clip = String(clipboard.readText() || '').trim().slice(0, 500); } catch (_) {}
  return { ok: true, x: p.x, y: p.y, clipboard: clip };
}

// Learn by Demonstration：全局录制用户点击/输入/窗口切换，并抓关键帧
const demoRecorder = { proc: null, events: [], startedAt: 0, buf: '', frameAt: 0, frameBusy: false };
function finishDemoRecord() {
  const out = { ok: true, events: demoRecorder.events.slice(), started_at: demoRecorder.startedAt, duration_ms: demoRecorder.startedAt ? Date.now() - demoRecorder.startedAt : 0 };
  demoRecorder.events = [];
  demoRecorder.startedAt = 0;
  demoRecorder.proc = null;
  demoRecorder.buf = '';
  return out;
}
function stopDemoRecorder() {
  const proc = demoRecorder.proc;
  if (proc && !proc.killed) {
    try { proc.kill(); } catch (_) {}
  }
  return finishDemoRecord();
}
function pushDemoEvent(ev) {
  if (!ev || typeof ev !== 'object') return;
  ev.ts = Number(ev.ts) || Date.now();
  demoRecorder.events.push(ev);
  if (demoRecorder.events.length > 2000) demoRecorder.events.shift();
  // 点击/窗口切换附近抓取关键帧（节流 1.2s，异步不阻塞事件流）
  if ((ev.type === 'click' || ev.type === 'right_click' || ev.type === 'window_switch') && Date.now() - demoRecorder.frameAt > 1200 && !demoRecorder.frameBusy) {
    demoRecorder.frameAt = Date.now();
    demoRecorder.frameBusy = true;
    astraScreen.screenshot().then((r) => {
      demoRecorder.frameBusy = false;
      if (r && r.file) demoRecorder.events.push({ ts: Date.now(), type: 'keyframe', file: r.file });
    }).catch(() => { demoRecorder.frameBusy = false; });
  }
}
function startDemoRecorder() {
  if (demoRecorder.proc) stopDemoRecorder();
  demoRecorder.events = [];
  demoRecorder.startedAt = Date.now();
  demoRecorder.buf = '';
  demoRecorder.frameAt = 0;
  let bin = '';
  let args = [];
  if (process.platform === 'darwin') {
    const c = astraScreen.compileSwiftOnce('record-mac.swift', 'astra-record');
    if (c.error) return { ok: false, error: '录制辅助程序不可用：' + c.error };
    bin = c.bin;
    args = [];
  } else if (process.platform === 'win32') {
    // 编译屏幕助手优先（record 子命令与 ps1 输出协议一致：逐行 JSON）
    const helper = path.join(__dirname, '..', 'src', 'astra-win-helper.exe');
    if (fs.existsSync(helper)) {
      bin = helper;
      args = ['record'];
    } else {
      bin = 'powershell';
      args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, '..', 'src', 'record-win.ps1')];
    }
  } else {
    return { ok: false, error: '当前系统暂不支持全局演示录制（支持 macOS / Windows）' };
  }
  try {
    const proc = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    demoRecorder.proc = proc;
    proc.stdout.on('data', (chunk) => {
      demoRecorder.buf += chunk.toString('utf8');
      let idx;
      while ((idx = demoRecorder.buf.indexOf('\n')) !== -1) {
        const line = demoRecorder.buf.slice(0, idx).trim();
        demoRecorder.buf = demoRecorder.buf.slice(idx + 1);
        if (!line) continue;
        try { pushDemoEvent(JSON.parse(line)); } catch (_) {}
      }
    });
    proc.on('exit', () => { if (demoRecorder.proc === proc) demoRecorder.proc = null; });
    proc.on('error', () => { demoRecorder.proc = null; });
    pushDemoEvent({ ts: Date.now(), type: 'record_start' });
    return { ok: true, platform: process.platform };
  } catch (err) {
    demoRecorder.proc = null;
    return { ok: false, error: (err && err.message) || String(err) };
  }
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
  stopOverlayWatch();
  for (const entry of overlayWins.values()) {
    try {
      if (entry.win && !entry.win.isDestroyed()) entry.win.destroy();
    } catch (_) {
      /* ignore */
    }
  }
  overlayWins.clear();
  try {
    if (barWin && !barWin.isDestroyed()) barWin.destroy();
  } catch (_) {
    /* ignore */
  }
  barWin = null;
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
  if (skyIconForcedHidden) return;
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
    if (voiceQuitting || skyIconForcedHidden) return;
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
        if (!skyIconForcedHidden && !skyIconWin.isVisible()) skyIconWin.showInactive();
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
    if (!skyIconWin.isVisible() && !skyIconForcedHidden) {
      try { skyIconWin.showInactive(); } catch (_) {}
    }
  }, 1500);
}

// macOS 激活策略 / Dock 图标显隐：主工作台模式在 Dock 显示图标；待命（悬浮小图标）模式退为后台 agent、隐藏 Dock 图标
function setDockVisible(visible) {
  if (process.platform !== 'darwin') return;
  try {
    if (visible) {
      app.setActivationPolicy('regular');
      if (app.dock && typeof app.dock.show === 'function') app.dock.show();
    } else {
      app.setActivationPolicy('accessory');
      if (app.dock && typeof app.dock.hide === 'function') app.dock.hide();
    }
  } catch (_) {
    /* ignore */
  }
}

// Skydive 开关联动浮窗：显示时创建/唤出小图标并恢复待命聆听；隐藏时收起小图标并暂停待命聆听
async function setSkyIconVisible(show) {
  skyIconForcedHidden = !show;
  if (show) {
    ensureSkyIconWindow();
    setDockVisible(false);
    try { await skyIconReady; } catch (_) {}
    if (skyIconWin && !skyIconWin.isDestroyed()) {
      try { skyIconWin.showInactive(); } catch (_) {}
      pinSkyIconOnTop();
    }
    voiceStandby.started = true;
    refreshVoiceStandby();
  } else {
    // 关闭 Skydive 模式：回到主工作台，恢复 Dock 图标
    setDockVisible(true);
    // 关闭 Skydive 模式：彻底销毁悬浮小图标窗口并清掉置顶定时器，避免残留窗口被失焦/置顶兜底重新拉起
    destroySkyIconWindow();
    // 关闭 Skydive 模式：彻底复位待命聆听，清掉所有恢复/处理定时器，避免被定时回调重新拉起
    voiceStandby.started = false;
    voiceStandby.panelOpen = false;
    voiceStandby.running = false;
    voiceStandby.blocked = false;
    voiceStandby.blockedReason = '';
    if (voiceStandby.processingTimer) { clearTimeout(voiceStandby.processingTimer); voiceStandby.processingTimer = null; }
    if (voiceStandby.ttsTimer) { clearTimeout(voiceStandby.ttsTimer); voiceStandby.ttsTimer = null; }
    cancelVoiceResume();
    stopVoiceLoop();
  }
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
      if (!skyIconForcedHidden && skyIconWin && !skyIconWin.isDestroyed() && !skyIconWin.isVisible()) skyIconWin.showInactive();
    });
    const again = await readFrontmostApp();
    return { self: true, checked: true, switched: again && again.self ? 'still-front' : switched };
  } finally {
    guardBusy = false;
  }
}

function showMainPanel(opts) {
  const raise = Boolean(opts && opts.raise);
  // Skydive 正在执行时，非主动入口（系统自动激活等）不把主窗口拉到前台，避免挡住目标应用；
  // 用户主动点悬浮图标 / 托盘 / Dock 打开面板（raise）则允许弹出，后台任务继续。
  if (skydiveRunning() && mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible() && !raise) {
    try { setIconState('running', '正在执行任务：点悬浮图标可打开面板查看'); } catch (_) {}
    return;
  }
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow({ openPanel: true });
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  setDockVisible(true);
  if (skydiveRunning()) {
    // 运行中查看面板：显示但不抢前台焦点，避免打断当前自动化的目标应用
    mainWindow.showInactive();
  } else {
    mainWindow.show();
    mainWindow.focus();
    if (process.platform === 'darwin') {
      try { app.focus({ steal: true }); } catch (_) {}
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
    const payload = JSON.stringify({ seconds: Number(seconds) || 8, locale: 'zh-CN', engine: vs.engine, whisperModel: vs.whisperModel, mixed: true });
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
// holder 可选：用于按住说话松键时提前结束，返回当前已识别到的 partial 文本
function requestSttStream(seconds, track, onPartial, holder) {
  const fake = process.env.ASTRA_STT_FAKE;
  if (fake) {
    const items = fake.split('|');
    const item = items[voiceStandby.fakeIndex % items.length];
    voiceStandby.fakeIndex += 1;
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        const out = item === 'SILENT' ? { text: '', error: '没有听到说话声，请靠近麦克风再试一次。' } : { text: item };
        if (out.text && typeof onPartial === 'function') {
          try { onPartial(out.text); } catch (_) {}
        }
        resolve(out);
      }, item === 'SILENT' ? 300 : 250);
      if (holder) holder.cancel = (text) => { clearTimeout(t); resolve({ text: String(text || '') }); };
    });
  }
  return new Promise((resolve) => {
    let done = false;
    let req = null;
    let buf = '';
    let lastPartial = '';
    const finish = (r) => {
      if (done) return;
      done = true;
      if (holder) holder.cancel = null;
      if (track && voiceStandby.currentReq === req) voiceStandby.currentReq = null;
      resolve(r);
    };
    if (holder) {
      holder.cancel = (text) => {
        try { if (req) req.destroy(); } catch (_) {}
        finish({ text: String(text != null ? text : lastPartial || '').trim() });
      };
    }
    const vs = voicePref.getSettings();
    const payload = JSON.stringify({ seconds: Number(seconds) || 8, locale: 'zh-CN', engine: vs.engine, whisperModel: vs.whisperModel, mixed: true });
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
              if (ev.type === 'partial' && ev.text) {
                lastPartial = String(ev.text).trim();
                if (typeof onPartial === 'function') {
                  try { onPartial(lastPartial); } catch (_) {}
                }
              } else if (ev.type === 'final') {
                finish({ text: String(ev.text || lastPartial || '') });
              } else if (ev.type === 'error') {
                finish({ error: String(ev.error || '语音识别失败') });
              }
            } catch (_) {}
          }
        });
        res.on('end', () => finish({ text: lastPartial || '' }));
      }
    );
    if (track) voiceStandby.currentReq = req;
    req.on('timeout', () => {
      req.destroy();
      finish({ error: '语音识别超时' });
    });
    req.on('error', (err) => {
      // 按住说话松键会主动 destroy 请求，此时不应报连接失败
      if (done) return;
      finish({ error: '语音服务连接失败：' + (err && err.message ? err.message : String(err)) });
    });
    req.write(payload);
    req.end();
  });
}

// P0：用户接管检测（AI 执行期间用户自己移动鼠标，立即暂停 AI 并作废在途动作）
// lastPhysicalMoveAt：最近一次“非 AI 输入”引起的指针移动时刻，供 Calm 守卫判断。
// lastInputSource：最近一次输入来源标签（Physical / Synthetic / ExternalInjected）。
// 初值取 Synthetic：未收到任何明确来源上报前，不默认把指针位移当成真人接管。
const takeoverMonitor = { timer: null, active: false, last: null, lastAiAt: 0, lastPhysicalMoveAt: 0, lastInputSource: 'Synthetic', externalInputInterrupted: false };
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
    if (Date.now() - takeoverMonitor.lastAiAt < 1500) {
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
    if (dx * dx + dy * dy >= 100) {
      // 输入来源分类：只有 Physical（真人）才记录为物理移动并触发接管。
      // Synthetic（AI 合成输入）不触发接管，只刷新基线。
      // ExternalInjected（外部注入）默认不触发接管，除非显式开启 externalInputInterrupted。
      const src = takeoverMonitor.lastInputSource || 'Physical';
      if (src === 'Synthetic') {
        try { takeoverMonitor.last = screen.getCursorScreenPoint(); } catch (_) {}
        return;
      }
      if (src === 'ExternalInjected') {
        if (takeoverMonitor.externalInputInterrupted) {
          stopTakeoverMonitor();
          sendSkydiveCommand({ type: 'takeover', source: 'external-injected' });
        }
        return;
      }
      takeoverMonitor.lastPhysicalMoveAt = Date.now();
      stopTakeoverMonitor();
      sendSkydiveCommand({ type: 'takeover', source: 'cursor' });
    }
  }, 120);
}

function voiceStandbyEligible() {
  return (
    voiceStandby.started &&
    voiceStandby.enabled &&
    voiceStandby.conversationMode !== 'ptt' &&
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
    emitVoiceState(false);
    stopVoiceLoop();
    if (voiceStandby.running) setIconState('running', '正在执行任务（点击小图标可打开面板查看）');
    else if (voiceStandby.ttsSpeaking) setIconState('paused', '正在播报回复，暂不聆听…');
    else if (voiceStandby.blocked) setIconState('blocked', voiceStandby.blockedReason || '语音不可用');
    else if (!voiceStandby.enabled) setIconState('paused', '语音聆听已暂停（右键小图标可恢复）');
    else if (voiceStandby.conversationMode === 'ptt') setIconState('paused', '按住说话模式：按 PTT 快捷键收音');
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
      setIconState('listening', voiceListenPrompt(voiceStandby.conversationMode), '');
      emitVoiceState(true);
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
        if (alive()) setIconState('listening', voiceListenPrompt(voiceStandby.conversationMode), p);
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
        const accepted = handleVoiceUtterance(text, { fromInput: false });
        if (!accepted) scheduleVoiceResume(150);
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
  if (!fromInput && isRepeatedVoiceNoise(text)) {
    voiceLog('noise_ignored', { text: String(text || '').slice(0, 120) });
    setIconState('listening', '已过滤重复识别噪声，未启动任务', '');
    return false;
  }
  if (!fromInput && voiceStandby.conversationMode === 'continuous' && !isActionableVoiceTask(text)) {
    const raw = String(text || '').trim();
    voiceLog('non_task_ignored', { text: raw.slice(0, 120) });
    setIconState('listening', '已忽略不像任务的环境语音', '');
    return false;
  }
  if (!fromInput && voiceStandby.conversationMode === 'wake') {
    const raw = String(text || '').trim();
    const wake = raw.match(/^(?:astra|阿斯特拉|小a|小A)[，,：:\s]*/i);
    const awake = Date.now() < voiceStandby.wakeUntil;
    if (!awake && !wake) {
      voiceLog('wake_ignored', { text: raw.slice(0, 120) });
      return false;
    }
    if (wake) {
      text = raw.slice(wake[0].length).trim();
      voiceStandby.wakeUntil = Date.now() + 20000;
    }
    if (!text) {
      setIconState('listening', '已唤醒，请说任务（20 秒内有效）', '');
      voiceLog('wake_ready', { seconds: 20 });
      return false;
    }
  }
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
  return true;
}

function clearActiveWatchdog() {
  if (voiceStandby.activeWatchdog) {
    clearTimeout(voiceStandby.activeWatchdog);
    voiceStandby.activeWatchdog = null;
  }
}

function scheduleActiveWatchdog() {
  clearActiveWatchdog();
  voiceStandby.lastActivityAt = Date.now();
  // 任务上限 10 分钟；13 分钟仍无任何 AI 活动且未收到结束信号，视为前端漏收尾，强制复位待命
  voiceStandby.activeWatchdog = setTimeout(() => {
    voiceStandby.activeWatchdog = null;
    if (voiceStandby.running && !voiceQuitting) {
      voiceLog('watchdog', '任务结束信号缺失，看门狗复位待命聆听');
      voiceStandby.running = false;
      voiceStandby.blocked = false;
      voiceStandby.blockedReason = '';
      if (!voiceStandby.ttsSpeaking) scheduleVoiceResume(600);
    }
  }, 13 * 60 * 1000);
}

function onSkydiveActiveChanged(active) {
  voiceLog('active_changed', { active: Boolean(active) });
  if (active) {
    voiceStandby.running = true;
    voiceStandby.blocked = false;
    voiceStandby.blockedReason = '';
    if (voiceStandby.processingTimer) {
      clearTimeout(voiceStandby.processingTimer);
      voiceStandby.processingTimer = null;
    }
    cancelVoiceResume();
    scheduleActiveWatchdog();
    refreshVoiceStandby();
  } else {
    clearActiveWatchdog();
    voiceStandby.running = false;
    // 等 TTS 播报和收尾完成后再恢复聆听，避免把播报声当成新指令
    if (!voiceQuitting) scheduleVoiceResume(4500);
  }
}

function showSkyIconMenu() {
  if (!skyIconWin || skyIconWin.isDestroyed()) return;
  const items = [
    { label: '打开面板', click: () => showMainPanel({ raise: true }) },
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

let appTray = null;
function setupTray() {
  if (appTray) return appTray;
  try {
    const iconPath = path.join(__dirname, '..', 'build', 'icon.png');
    let img = nativeImage.createFromPath(iconPath);
    if (process.platform === 'darwin') img = img.resize({ width: 18, height: 18 });
    appTray = new Tray(img);
    appTray.setToolTip('Astra 工作台');
    const rebuildMenu = () => {
      const menu = Menu.buildFromTemplate([
        { label: '打开 Astra 工作台', click: () => showMainPanel({ raise: true }) },
        {
          label: 'Skydive：直接执行（Act）',
          click: () => { showMainPanel({ raise: true }); if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('skydive:launch', { mode: 'act' }); },
        },
        {
          label: 'Skydive：边教边做（Guide）',
          click: () => { showMainPanel({ raise: true }); if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('skydive:launch', { mode: 'guide' }); },
        },
        {
          label: 'Skydive：只观察问答（Watch）',
          click: () => { showMainPanel({ raise: true }); if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('skydive:launch', { mode: 'watch' }); },
        },
        { type: 'separator' },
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
            rebuildMenu();
          },
        },
        { label: '退出 Astra 工作台', click: () => app.quit() },
      ]);
      appTray.setContextMenu(menu);
    };
    rebuildMenu();
    appTray.on('click', () => showMainPanel({ raise: true }));
    appTray.on('double-click', () => showMainPanel({ raise: true }));
  } catch (_) {
    appTray = null;
  }
  return appTray;
}

function setupSkydiveIpc() {
  ipcMain.handle('skydive:overlay-show', (_e, payload) => showOverlay(payload));
  ipcMain.handle('skydive:overlay-annotate', (_e, payload) => showOverlayAnnotations(payload));
  ipcMain.handle('skydive:overlay-clear', () => clearOverlay());
  ipcMain.handle('skydive:overlay-hide', () => hideOverlay());
  ipcMain.handle('skydive:pointer-context', () => getPointerContext());
  ipcMain.handle('skydive:share-sources', (_e, force) => listShareSources(Boolean(force)));
  ipcMain.handle('skydive:window-bounds', (_e, windowId) => getWindowBounds(windowId));
  ipcMain.handle('skydive:demo-record-start', () => startDemoRecorder());
  ipcMain.handle('skydive:demo-record-stop', () => stopDemoRecorder());
  // 供本地 HTTP /api/overlay/* 与 Bridge MCP overlay_* 工具共用同一标注层
  global.__astraOverlayHandler = async (action, payload) => {
    if (action === 'annotate') return await showOverlayAnnotations(payload);
    if (action === 'clear') { clearOverlay(); return true; }
    if (action === 'hide') { hideOverlay(); return true; }
    return false;
  };
  ipcMain.handle('skydive:bar-show', (_e, state) => showBar(state));
  ipcMain.on('skydive:bar-update', (_e, state) => updateBar(state));
  ipcMain.on('skydive:bar-hide', () => hideBar());
  ipcMain.on('skydive:bar-cmd', (_e, cmd) => {
    if (cmd && cmd.type === 'open-settings') showMainPanel({ raise: true });
    sendSkydiveCommand(cmd || {});
  });
  ipcMain.handle('skydive:voice-mode', (_e, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    const mode = ['wake', 'ptt', 'continuous'].includes(p.mode) ? p.mode : 'continuous';
    voiceStandby.conversationMode = mode;
    voiceStandby.wakeUntil = 0;
    voiceStandby.blocked = false;
    refreshVoiceStandby();
    const state = { ok: true, mode, listening: voiceStandbyEligible(), wakeWord: 'Astra / 阿斯特拉 / 小A' };
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('skydive:voice-state', state);
    return state;
  });
  ipcMain.handle('skydive:set-active', (_e, active) => {
    const on = Boolean(active);
    if (!on) stopTakeoverMonitor();
    const res = setSkydiveShortcuts(on);
    onSkydiveActiveChanged(on);
    return res;
  });
  ipcMain.handle('skydive:get-shortcuts', () => ({ ok: true, config: loadShortcutConfig(), defaults: { ...SHORTCUT_DEFAULTS } }));
  ipcMain.handle('skydive:set-shortcuts', (_e, next) => {
    const config = saveShortcutConfig(next || {});
    const reg = skydiveShortcutsOn ? setSkydiveShortcuts(true) : null;
    return { ok: true, config, defaults: { ...SHORTCUT_DEFAULTS }, registration: reg };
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
  // AI 自己的输入：标记来源并刷新基线（Synthetic 不计为真人接管）。
  ipcMain.on('skydive:ai-input', (_e, payload) => {
    const src = (payload && payload.source) || 'Synthetic';
    takeoverMonitor.lastInputSource = ['Physical', 'Synthetic', 'ExternalInjected'].includes(src) ? src : 'Synthetic';
    takeoverMonitor.lastAiAt = Date.now();
    try { takeoverMonitor.last = screen.getCursorScreenPoint(); } catch (_) {}
  });
  // 外部注入输入是否允许打断（默认否，Opt-in）。
  ipcMain.on('skydive:external-input-policy', (_e, enabled) => {
    takeoverMonitor.externalInputInterrupted = Boolean(enabled);
  });
  // Calm 守卫：点击前查询指针最近是否在 guardMs 内移动过；移动过则返回 shouldCancel=true。
  ipcMain.handle('skydive:calm-guard', (_e, payload) => {
    const guardMs = Math.max(50, Math.min(2000, Number(payload && payload.guard_ms) || 300));
    let p = null;
    try { p = screen.getCursorScreenPoint(); } catch (_) {}
    const movedRecently = takeoverMonitor.lastPhysicalMoveAt > 0 && (Date.now() - takeoverMonitor.lastPhysicalMoveAt) < guardMs;
    const curMoved = Boolean(p && takeoverMonitor.last && (
      (p.x - takeoverMonitor.last.x) ** 2 + (p.y - takeoverMonitor.last.y) ** 2 >= 100
    ));
    return { shouldCancel: movedRecently || curMoved, movedRecently, msSinceMove: takeoverMonitor.lastPhysicalMoveAt ? Date.now() - takeoverMonitor.lastPhysicalMoveAt : null };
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
  ipcMain.on('skyicon:open-panel', () => showMainPanel({ raise: true }));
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
    try { mainWindow.setContentProtection(true); } catch (_) {}
    if (process.platform === 'darwin') mainWindow.hide();
    else mainWindow.minimize();
  });
  ipcMain.handle('skydive:guard-front', () => guardFront());
  ipcMain.on('skydive:bar-pref', (_e, on) => {
    barEnabledFlag = Boolean(on);
  });
  ipcMain.on('skydive:restore-main', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try { mainWindow.setContentProtection(false); } catch (_) {}
    if (mainWindow.isMinimized()) mainWindow.restore();
    setDockVisible(true);
    if (skydiveRunning()) {
      // 运行中由面板主动恢复：显示但不抢焦点，避免打断自动化目标应用
      mainWindow.showInactive();
      return;
    }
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
  // 原生文件夹选择：返回用户选中的工作目录路径，取消则返回 null
  // ---- 密钥加密存储：safeStorage 加密 API Key 落盘 secrets.json，localStorage 只留哨兵 ----
  const secretsPath = () => path.join(app.getPath('userData'), 'secrets.json');
  const readSecrets = () => {
    try { return JSON.parse(fs.readFileSync(secretsPath(), 'utf8')) || {}; } catch (_) { return {}; }
  };
  ipcMain.handle('secrets:available', () => {
    try { return safeStorage.isEncryptionAvailable(); } catch (_) { return false; }
  });
  ipcMain.handle('secrets:set', (_e, key, value) => {
    try {
      if (!safeStorage.isEncryptionAvailable()) return false;
      const all = readSecrets();
      all[String(key)] = safeStorage.encryptString(String(value || '')).toString('base64');
      fs.writeFileSync(secretsPath(), JSON.stringify(all), { mode: 0o600 });
      return true;
    } catch (_) { return false; }
  });
  ipcMain.handle('secrets:get', (_e, key) => {
    try {
      const blob = readSecrets()[String(key)];
      if (!blob) return null;
      return safeStorage.decryptString(Buffer.from(String(blob), 'base64'));
    } catch (_) { return null; }
  });
  ipcMain.handle('secrets:delete', (_e, key) => {
    try {
      const all = readSecrets();
      delete all[String(key)];
      fs.writeFileSync(secretsPath(), JSON.stringify(all), { mode: 0o600 });
      return true;
    } catch (_) { return false; }
  });

  ipcMain.handle('app:pick-directory', async () => {    try {
      const opts = { title: '选择工作目录', properties: ['openDirectory'] };
      const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
      const { canceled, filePaths } = parent
        ? await dialog.showOpenDialog(parent, opts)
        : await dialog.showOpenDialog(opts);
      if (canceled || !filePaths || !filePaths[0]) return { ok: true, dir: null };
      return { ok: true, dir: filePaths[0] };
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      try {
        const logDir = path.join(app.getPath('userData'), 'data');
        fs.mkdirSync(logDir, { recursive: true });
        fs.appendFileSync(path.join(logDir, 'dialog.log'), `${new Date().toISOString()} pick-directory: ${msg}\n`);
      } catch (_) { /* 诊断日志失败不影响主流程 */ }
      return { ok: false, dir: null, error: msg };
    }
  });
  ipcMain.handle('app:check-update', async () => {
    try { return await updateCheck.checkUpdate(app.getVersion()); }
    catch (e) { return { ok: false, hasUpdate: false, error: String((e && e.message) || e) }; }
  });
  ipcMain.handle('app:open-external', (_e, url) => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) shell.openExternal(url);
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

  ipcMain.on('skydive:icon-visible', (_e, on) => {
    void setSkyIconVisible(Boolean(on));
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
      automation: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Automation',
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
  let panelSttHolder = null;
  let panelSttPendingAbortAt = 0;
  ipcMain.handle('skydive:stt-stream', async (e, payload) => {
    const sender = e.sender;
    const seconds = payload && typeof payload === 'object' ? Number(payload.seconds) : Number(payload);
    const holder = { last: '', cancel: null };
    panelSttHolder = holder;
    // 极少数情况下松键事件比流式请求先到：等请求建立后立即用当前 partial 结束
    if (panelSttPendingAbortAt && Date.now() - panelSttPendingAbortAt < 1500) {
      panelSttPendingAbortAt = 0;
      setTimeout(() => {
        if (panelSttHolder === holder && typeof holder.cancel === 'function') {
          try { holder.cancel(holder.last || ''); } catch (_) {}
        }
      }, 35);
    } else {
      panelSttPendingAbortAt = 0;
    }
    try {
      return await requestSttStream(seconds || 15, false, (partial) => {
        holder.last = String(partial || '');
        try {
          if (sender && !sender.isDestroyed()) sender.send('skydive:stt-partial', { text: holder.last });
        } catch (_) {}
      }, holder);
    } finally {
      if (panelSttHolder === holder) panelSttHolder = null;
    }
  });
  // 按住说话松键：结束本轮识别，返回当前已识别的中间文本
  ipcMain.handle('skydive:stt-abort', () => {
    if (!panelSttHolder) {
      panelSttPendingAbortAt = Date.now();
      return { ok: true, text: '' };
    }
    const text = panelSttHolder.last || '';
    if (typeof panelSttHolder.cancel === 'function') {
      try { panelSttHolder.cancel(text); } catch (_) {}
      return { ok: true, text };
    }
    return { ok: false, text };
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
    showMainPanel({ raise: true });
  });

  app.whenReady().then(async () => {
    buildMenu();
    setupSkydiveIpc();
  setupTray();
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

    // 启动 10 秒后静默检查更新；有新版本再推送给渲染层弹提示（失败/无网络不打扰）
    setTimeout(async () => {
      try {
        const res = await updateCheck.checkUpdate(app.getVersion());
        if (res && res.hasUpdate && mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('app:update-available', res);
        }
      } catch (_) { /* 静默 */ }
    }, 10000);

    // 多屏变化：更新对应屏幕的 Overlay 位置；屏幕被移除时清掉该屏幕标注并通知重观察
    try {
      screen.on('display-removed', (_e, d) => {
        const key = d ? String(d.id) : '';
        const entry = key ? overlayWins.get(key) : null;
        if (entry && entry.win && !entry.win.isDestroyed()) {
          try { entry.win.destroy(); } catch (_) {}
        }
        if (key) overlayWins.delete(key);
        sendSkydiveCommand({ type: 'overlay-invalidated', reason: 'display-removed', display_id: d ? d.id : null });
      });
      screen.on('display-metrics-changed', (_e, d) => {
        const key = d ? String(d.id) : '';
        const entry = key ? overlayWins.get(key) : null;
        if (!entry) return;
        const fresh = screen.getAllDisplays().find((x) => String(x.id) === key);
        if (fresh) fitOverlayEntry(entry, fresh);
        clearOverlay();
        sendSkydiveCommand({ type: 'overlay-invalidated', reason: 'display-changed', display_id: d ? d.id : null });
      });
    } catch (_) {}

    app.on('activate', () => {
      showMainPanel({ raise: true });
    });

    // 默认：启动后直接进入 SkyDive 待命模式（悬浮小图标 + 语音聆听），主窗口不自动弹出
    if (launchToIcon) {
      try {
        ensureSkyIconWindow();
        setDockVisible(false);
        await skyIconReady;
        voiceStandby.started = true;
        refreshVoiceStandby();
      } catch (_) {
        // 小图标创建失败时兜底：显示主窗口 + 面板
        launchToIcon = false;
        setDockVisible(true);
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
    stopPttHoldHelper();
    destroyAuxWindows();
    destroySkyIconWindow();
    try { if (appTray) { appTray.destroy(); appTray = null; } } catch (_) {}
  });

  app.on('before-quit', () => {
    // 本进程内启动的服务会随进程退出；require 的 server.js 已注册 SIGINT/SIGTERM 处理，
    // 这里仅确保不留下子进程（没有子进程，直接退出即可）。
    void serverStartedHere;
  });
}