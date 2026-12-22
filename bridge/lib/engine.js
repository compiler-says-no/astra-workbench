'use strict';

/**
 * Astra Bridge · OpenSkydive-style computer-use engine（v0.2.0）
 *
 * 给任意 MCP Agent 两个主工具：
 *   - observe：一次性返回目标应用/窗口的控件树、窗口列表、截图与 OCR 坐标框（可后台读取，不切换前台）
 *   - act：一次调用传入整段操作计划，在本机逐步执行、等待与校验，只回一次结果
 *
 * macOS：Accessibility + CGWindow / screencapture（后台模式，不移动真实鼠标、不抢焦点）
 * Windows：UI Automation（src/uia-win.js）+ 窗口级截图 + PostMessage 后台输入
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const screen = require('../../src/screen');
const settings = require('./settings');

const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';
const VERSION = '0.2.0';
const SHOT_DIR = path.join(os.tmpdir(), 'astra-bridge-shots');
const MAX_STEPS = 60;

/* ------------------------------ 全局操作锁与刹车 ------------------------------ */

let activeAction = null; // { id, owner, label, startedAt, cancelled, cancelReason }
let stopHold = false; // 全局停止：新的 act 一律拒绝，直到 resume
let actionSeq = 0;

function getActionState() {
  return {
    busy: Boolean(activeAction),
    stopped: stopHold,
    active: activeAction ? { ...activeAction } : null,
  };
}

function cancelActiveAction(reason = '用户取消') {
  if (!activeAction) return { ok: true, cancelled: false, note: '当前没有运行中的操作' };
  activeAction.cancelled = true;
  activeAction.cancelReason = String(reason || '用户取消');
  return { ok: true, cancelled: true, id: activeAction.id, reason: activeAction.cancelReason };
}

function stopAll(reason = '全局停止') {
  stopHold = true;
  const r = cancelActiveAction(reason);
  return { ok: true, stopped: true, ...r };
}

function resumeAll() {
  stopHold = false;
  return { ok: true, stopped: false };
}

function isStopped() { return stopHold; }

function throwIfCancelled(active) {
  if (active && active.cancelled) {
    const err = new Error(active.cancelReason || '操作已被取消');
    err.code = 'cancelled';
    throw err;
  }
}

async function waitForLock(owner, timeoutMs, onWait) {
  if (stopHold) {
    const err = new Error('Astra Bridge 已全局停止，请先 resume 后再执行操作');
    err.code = 'stopped';
    throw err;
  }
  const start = Date.now();
  let waitedNotice = false;
  while (activeAction) {
    if (stopHold) {
      const err = new Error('Astra Bridge 已全局停止，请先 resume 后再执行操作');
      err.code = 'stopped';
      throw err;
    }
    if (Date.now() - start > timeoutMs) {
      const err = new Error(`Astra Bridge 正被另一个任务占用（${activeAction.owner || 'unknown'}：${activeAction.label || ''}，已运行 ${Math.round((Date.now() - activeAction.startedAt) / 1000)}s），请稍后重试或先取消`);
      err.code = 'busy';
      err.active = { ...activeAction };
      throw err;
    }
    if (!waitedNotice && onWait) {
      waitedNotice = true;
      try { onWait({ queued: true, active: { ...activeAction }, message: `排队等待中：当前任务 ${activeAction.owner || 'unknown'} 占用操作锁` }); } catch (_) {}
    }
    await sleep(120);
  }
  const active = { id: 'act_' + String(++actionSeq).padStart(4, '0'), owner: String(owner || 'local'), label: '', startedAt: Date.now(), cancelled: false, cancelReason: '' };
  activeAction = active;
  return active;
}

function releaseLock(active) {
  if (activeAction && active && activeAction.id === active.id) activeAction = null;
}

/* ------------------------------ 基础工具 ------------------------------ */

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function toInt(v, def) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : def;
}

function clamp(n, min, max) { return Math.min(Math.max(n, min), max); }

function sha1(data) {
  return crypto.createHash('sha1').update(data || '').digest('hex');
}

function runCmd(file, args, opts = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(file, args, { env: { ...process.env, ...(opts.env || {}) }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      resolve({ code: -1, stdout: '', stderr: err.message });
      return;
    }
    let stdout = '';
    let stderr = '';
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      try { child.kill('SIGKILL'); } catch (_) {}
      stderr += '\n(timeout)';
    }, opts.timeout || 10000);
    child.stdout.on('data', (d) => { if (stdout.length < 2000000) stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { if (stderr.length < 200000) stderr += d.toString('utf8'); });
    child.on('error', (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: stderr + '\n' + err.message });
    });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code: code == null ? -1 : code, stdout, stderr });
    });
  });
}

function getHelper() {
  if (!IS_MAC) return { error: '仅 macOS 使用 AX 辅助程序' };
  return screen.compileSwiftOnce('ax-mac.swift', 'astra-ax');
}

async function runAx(args, timeout = 9000) {
  const c = getHelper();
  if (c.error) return { ok: false, error: c.error };
  const r = await runCmd(c.bin, args, { timeout });
  const raw = String(r.stdout || '').trim();
  if (!raw) return { ok: false, error: 'AX helper 无输出：' + String(r.stderr || '').trim().slice(0, 200) };
  try {
    const j = JSON.parse(raw);
    if (j && typeof j === 'object') return j;
  } catch (_) {}
  return { ok: false, error: 'AX helper 输出无法解析：' + raw.slice(0, 200) };
}

function nodeExe() {
  if (process.versions && process.versions.electron) return process.execPath;
  return process.env.ASTRA_NODE_BIN || 'node';
}

async function runWinUia(args, timeout = 18000) {
  const helper = path.resolve(__dirname, '..', '..', 'src', 'uia-win.js');
  if (!fs.existsSync(helper)) return { ok: false, error: 'Windows UIA 辅助脚本不存在：' + helper };
  const env = process.versions && process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {};
  const r = await runCmd(nodeExe(), [helper, ...args], { timeout, env });
  const raw = String(r.stdout || '').trim();
  if (!raw) return { ok: false, error: 'UIA helper 无输出：' + String(r.stderr || '').trim().slice(0, 200) };
  try {
    const j = JSON.parse(raw);
    if (j && typeof j === 'object') return j;
  } catch (_) {}
  return { ok: false, error: 'UIA helper 输出无法解析：' + raw.slice(0, 200) };
}

async function status() {
  if (IS_MAC) {
    const s = await runAx(['--status'], 5000);
    if (s && s.ok) return {
      ok: true, platform: 'macos', trusted: Boolean(s.trusted), screenRecording: Boolean(s.screenRecording),
      screen: s.screen, screens: s.screens || [], frontApp: s.frontApp, frontPid: s.frontPid,
      background: Boolean(s.trusted && s.screenRecording),
    };
    return { ok: false, platform: 'macos', error: s && s.error ? s.error : 'AX helper 不可用', trusted: false, screenRecording: false, background: false };
  }
  if (IS_WIN) {
    const s = await runWinUia(['--status'], 12000);
    if (s && s.ok) return {
      ok: true, platform: 'win32', trusted: true, screenRecording: true,
      screen: s.screen, screens: s.screens || [], frontApp: s.frontApp, frontPid: s.frontPid,
      background: true, note: 'Windows 使用 UI Automation 控件树 + 窗口截图 + PostMessage 后台输入',
    };
    return { ok: false, platform: 'win32', error: (s && s.error) || 'UIA helper 不可用', trusted: false, screenRecording: false, background: false };
  }
  const sc = await screen.screenSize().catch(() => ({ w: 0, h: 0 }));
  return { ok: false, platform: process.platform, trusted: false, screenRecording: false, screen: sc, background: false, note: '当前系统暂不支持屏幕控制' };
}

async function listApps() {
  if (IS_MAC) {
    const r = await runAx(['--list-apps'], 6000);
    return r && Array.isArray(r.apps) ? r.apps : [];
  }
  if (IS_WIN) {
    const r = await runWinUia(['--list-apps'], 15000);
    return r && Array.isArray(r.apps) ? r.apps : [];
  }
  return [];
}

function cleanupShots() {
  try {
    const now = Date.now();
    for (const f of fs.readdirSync(SHOT_DIR)) {
      const p = path.join(SHOT_DIR, f);
      try {
        if (now - fs.statSync(p).mtimeMs > 30 * 60 * 1000) fs.unlinkSync(p);
      } catch (_) {}
    }
  } catch (_) {}
}

async function captureTarget(target, opts = {}) {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const stamp = Date.now() + '-' + Math.floor(Math.random() * 1000);
  const win = target && target.window;
  const winId = target && target.windowId;

  if (IS_MAC && winId && win && win.w > 0 && win.h > 0) {
    const png = path.join(SHOT_DIR, `win-${stamp}.png`);
    const jpg = path.join(SHOT_DIR, `win-${stamp}.jpg`);
    const r = await runCmd('screencapture', ['-x', '-o', '-l', String(winId), png], { timeout: 12000 });
    if (r.code === 0 && fs.existsSync(png)) {
      const c = await runCmd('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '78', '--resampleWidth', String(win.w), png, '--out', jpg], { timeout: 12000 });
      const outFile = c.code === 0 && fs.existsSync(jpg) ? jpg : png;
      if (outFile === jpg) { try { fs.unlinkSync(png); } catch (_) {} }
      const info = await runCmd('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', outFile], { timeout: 6000 });
      const mw = info.stdout.match(/pixelWidth:\s*(\d+)/);
      const mh = info.stdout.match(/pixelHeight:\s*(\d+)/);
      const iw = mw ? Number(mw[1]) : win.w;
      const ih = mh ? Number(mh[1]) : win.h;
      const data = fs.readFileSync(outFile).toString('base64');
      cleanupShots();
      return {
        ok: true, mode: 'window', file: outFile, width: iw, height: ih,
        offsetX: win.x, offsetY: win.y,
        scaleX: iw / Math.max(1, win.w), scaleY: ih / Math.max(1, win.h),
        mime: outFile.endsWith('.png') ? 'image/png' : 'image/jpeg', data,
        hash: sha1(data),
        note: `目标窗口截图 ${iw}x${ih}px（窗口位于整屏 (${win.x}, ${win.y}) ${win.w}x${win.h}）。图中坐标 (px,py) 换算整屏坐标：x=${win.x}+px*${(win.w / Math.max(1, iw)).toFixed(3)}，y=${win.y}+py*${(win.h / Math.max(1, ih)).toFixed(3)}。`,
      };
    }
    try { fs.unlinkSync(png); } catch (_) {}
  }

  // Windows / 回退：按窗口区域截屏（Windows 的 screen.screenshot 支持 region）
  const region = win && win.w > 0 && win.h > 0 ? { x: win.x, y: win.y, width: win.w, height: win.h } : null;
  const r = await screen.screenshot(region || undefined);
  if (r.error) return { ok: false, error: r.error };
  const m = String(r.result || '').match(/(\d+)\s*x\s*(\d+)\s*像素/);
  const iw = m ? Number(m[1]) : region ? region.width : 0;
  const ih = m ? Number(m[2]) : region ? region.height : 0;
  const img = (r.images && r.images[0]) || null;
  cleanupShots();
  const data = img ? img.data : '';
  return {
    ok: true, mode: region ? 'region' : 'screen', file: r.file || '', width: iw, height: ih,
    offsetX: region ? region.x : 0, offsetY: region ? region.y : 0,
    scaleX: 1, scaleY: 1, mime: img ? img.mime : 'image/jpeg', data, hash: sha1(data),
    note: region
      ? `屏幕区域截图 ${iw}x${ih}px（区域位于 (${region.x}, ${region.y})）。图中坐标 (px,py) 换算整屏坐标 (${region.x}+px, ${region.y}+py)。`
      : `整屏截图 ${iw}x${ih}px，图中坐标即整屏坐标。`,
  };
}

function normalizeOcrBoxes(rawBoxes, shot) {
  const out = [];
  for (const b of rawBoxes || []) {
    const text = String(b.text || '').trim();
    if (!text) continue;
    const bx = Number(b.x) || 0, by = Number(b.y) || 0, bw = Number(b.w) || 0, bh = Number(b.h) || 0;
    const iw = Number(shot.width) || 0, ih = Number(shot.height) || 0;
    const sx = (shot.offsetX || 0) + bx * iw * (shot.scaleX || 1);
    const sy = (shot.offsetY || 0) + by * ih * (shot.scaleY || 1);
    const sw = bw * iw * (shot.scaleX || 1);
    const sh = bh * ih * (shot.scaleY || 1);
    const x = Math.round(sx), y = Math.round(sy), w = Math.max(1, Math.round(sw)), h = Math.max(1, Math.round(sh));
    out.push({ text: text.slice(0, 120), x, y, w, h, cx: Math.round(x + w / 2), cy: Math.round(y + h / 2), conf: Number(b.conf || 0) });
  }
  return out;
}

async function readOcr(shot) {
  if (!shot || !shot.ok || !shot.file) return { boxes: [], text: '', error: shot && shot.error ? shot.error : '截图不可用' };
  let boxes = [];
  let error = '';
  try {
    const r = await screen.ocrImageBoxes(shot.file);
    if (r && Array.isArray(r.boxes)) boxes = normalizeOcrBoxes(r.boxes, shot);
    else error = (r && r.error) || '';
  } catch (err) { error = (err && err.message) || String(err); }
  let text = '';
  if (!boxes.length) {
    try {
      const o = await screen.ocrImage(shot.file);
      if (o && !o.error) text = String(o.result || '').slice(0, 6000);
    } catch (_) {}
  } else {
    text = boxes.map((b) => b.text).join('\n').slice(0, 6000);
  }
  return { boxes, text, error };
}

function formatElements(elements) {
  if (!elements || !elements.length) return '（没有可访问的控件，可能应用未开启辅助功能支持，或需要依赖截图/OCR）';
  return elements
    .map((e, i) => {
      const bits = [`[${i}] ${e.role || 'Element'}`];
      if (e.title) bits.push(`"${String(e.title).slice(0, 80)}"`);
      if (e.value && e.value !== e.title) bits.push(`value="${String(e.value).slice(0, 60)}"`);
      if (e.desc && e.desc !== e.title) bits.push(`desc="${String(e.desc).slice(0, 60)}"`);
      if (e.placeholder) bits.push(`placeholder="${String(e.placeholder).slice(0, 40)}"`);
      if (e.enabled === false) bits.push('disabled');
      if (e.focused) bits.push('focused');
      if (e.editable) bits.push('editable');
      if (e.interactive === false) bits.push('static');
      bits.push(`@(${e.x},${e.y}) ${e.w}x${e.h}`);
      return bits.join(' ');
    })
    .join('\n');
}

function formatOcrBoxes(boxes) {
  if (!boxes || !boxes.length) return '';
  return boxes.map((b, i) => `[ocr:${i}] "${b.text}" 中心(${b.cx},${b.cy}) 区域(${b.x},${b.y}) ${b.w}x${b.h}`).join('\n');
}

function findAppByName(apps, q) {
  const s = String(q || '').toLowerCase().trim();
  if (!s) return null;
  return apps.find((a) => String(a.name || '').toLowerCase() === s || String(a.bundleId || '').toLowerCase() === s)
    || apps.find((a) => String(a.name || '').toLowerCase().includes(s) || String(a.bundleId || '').toLowerCase().includes(s))
    || null;
}

function dedupeElements(list) {
  const seen = new Set();
  const out = [];
  for (const el of list || []) {
    if (!el) continue;
    const key = [el.role, el.title, el.desc, el.value, el.x, el.y, el.w, el.h].join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(el);
  }
  return out;
}

const INTERACTIVE_ROLE_SET = new Set(['Button', 'TextField', 'TextArea', 'SearchField', 'Link', 'CheckBox', 'RadioButton', 'PopUpButton', 'ComboBox', 'MenuItem', 'MenuButton', 'Tab', 'Slider', 'Incrementor', 'Toggle', 'Edit', 'Hyperlink', 'TabItem', 'Spinner', 'Document']);
const STATIC_ROLE_SET = new Set(['StaticText', 'Text', 'Cell', 'Row', 'Outline', 'List', 'Table', 'ListItem', 'DataItem', 'TreeItem']);

function isInteractiveElement(el) {
  if (el.interactive !== undefined) return Boolean(el.interactive);
  const r = String(el.role || '').replace(/^AX/, '');
  return INTERACTIVE_ROLE_SET.has(r);
}

function filterElementFields(el, fields) {
  if (!fields || !fields.length) return el;
  const out = {};
  for (const f of fields) if (el[f] !== undefined) out[f] = el[f];
  if (out.role === undefined) out.role = el.role;
  if (out.x === undefined) out.x = el.x;
  if (out.y === undefined) out.y = el.y;
  if (out.w === undefined) out.w = el.w;
  if (out.h === undefined) out.h = el.h;
  return out;
}

/* ------------------------------ 引擎（每个 MCP 会话独立一份 state） ------------------------------ */

function createEngine(engineOpts = {}) {
  const state = {
    observations: new Map(),
    lastObsId: '',
    seq: 0,
    current: null, // 最近一次刷新出的控件/窗口/OCR，用于动态选择器和本地校验
    statusCache: null,
    lastShot: null,
  };

  const audit = (record) => {
    try {
      if (engineOpts.audit) engineOpts.audit(record);
      else settings.appendAudit(record);
    } catch (_) {}
  };

  const emitProgress = (cb, payload) => {
    try { if (typeof cb === 'function') cb(payload); } catch (_) {}
    try { if (typeof engineOpts.onProgress === 'function') engineOpts.onProgress(payload); } catch (_) {}
  };

  async function ensureStatus(force) {
    if (force || !state.statusCache) state.statusCache = await status();
    return state.statusCache;
  }

  async function readAppStateOnce(app, maxElements, windowSelector) {
    const max = Math.min(Math.max(toInt(maxElements, 80), 10), 300);
    if (IS_MAC) {
      const args = [String(max)];
      if (app) args.push('--app', String(app));
      if (windowSelector !== undefined && windowSelector !== null && String(windowSelector) !== '') args.push('--window', String(windowSelector));
      const r = await runAx(args, 9000);
      if (!r.ok) {
        if (r.error === 'app-not-running') {
          return { error: `应用「${app}」未在运行。当前运行的应用：${(r.apps || []).join('、')}`, code: 'app-not-running' };
        }
        if (r.error === 'window-not-found') {
          const ws = (r.windows || []).map((w, i) => `[${i}] #${w.id} "${w.title || '(无标题)'}" ${w.w}x${w.h}${w.onscreen ? '' : ' (隐藏)'}`).join('；');
          return { error: `找不到窗口「${windowSelector}」。可用窗口：${ws || '无'}`, code: 'window-not-found' };
        }
        return { error: '读取控件树失败：' + (r.error || '未知错误') };
      }
      return {
        ok: true, app: r.app || '', bundleId: r.bundleId || '', pid: Number(r.pid) || 0,
        active: Boolean(r.active), trusted: Boolean(r.trusted),
        elements: Array.isArray(r.elements) ? r.elements : [],
        screen: r.screen || null, screens: r.screens || [], window: r.window || null,
        windowId: Number(r.windowId) || 0, windows: Array.isArray(r.windows) ? r.windows : [],
      };
    }
    if (IS_WIN) {
      const args = [String(max)];
      if (app) args.push('--app', String(app));
      if (windowSelector !== undefined && windowSelector !== null && String(windowSelector) !== '') args.push('--window', String(windowSelector));
      const r = await runWinUia(args, 22000);
      if (!r.ok) {
        if (r.error === 'app-not-running') {
          return { error: `应用「${app}」未在运行。当前运行的应用：${(r.apps || []).join('、')}`, code: 'app-not-running' };
        }
        return { error: '读取控件树失败：' + (r.error || '未知错误') };
      }
      return {
        ok: true, app: r.app || '', bundleId: r.bundleId || '', pid: Number(r.pid) || 0,
        active: Boolean(r.active), trusted: r.trusted !== false,
        elements: Array.isArray(r.elements) ? r.elements : [],
        screen: r.screen || null, screens: r.screens || [], window: r.window || null,
        windowId: Number(r.windowId) || 0, windows: Array.isArray(r.windows) ? r.windows : [],
      };
    }
    const sc = await screen.screenSize();
    return { ok: true, app: app || '', bundleId: '', pid: 0, active: true, trusted: false, elements: [], screen: sc, screens: [sc], window: null, windowId: 0, windows: [], note: '当前系统不支持屏幕控制' };
  }

  // P0：AX/UIA 首读为空自动重试（0ms / 150ms / 300ms），失败降级截图+OCR
  async function getAppState(app, maxElements, windowSelector, opts = {}) {
    const retries = opts.retry === false ? 1 : 3;
    const delays = [0, 150, 300];
    let last = null;
    for (let i = 0; i < retries; i++) {
      if (delays[i]) await sleep(delays[i]);
      const st = await readAppStateOnce(app, maxElements, windowSelector);
      last = st;
      if (st.error) {
        if (st.code === 'app-not-running' || st.code === 'window-not-found') return st;
        if (i === retries - 1) return st;
        continue;
      }
      if (st.elements && st.elements.length > 0) return st;
    }
    if (last && last.ok) {
      last.incomplete = true;
      last.retried = retries;
      last.note = (last.note ? last.note + '；' : '') + `控件树连续 ${retries} 次为空，已降级为截图+OCR（结果可能不完整）`;
    }
    return last || { error: '读取控件树失败' };
  }

  async function observe(args = {}) {
    const a = args && typeof args === 'object' ? args : {};
    const appArg = a.app ? String(a.app).trim() : '';
    const maxElements = clamp(toInt(a.max_elements, 80), 10, 300);
    const includeShot = a.include_screenshot !== false;
    const includeElements = a.include_elements !== false;
    const windowArg = a.window !== undefined && a.window !== null ? a.window : (a.window_title || a.window_id || '');
    const wantWindows = Boolean(a.list_windows || a.windows === true || String(windowArg).toLowerCase() === 'list');
    const windowSelector = wantWindows ? '' : windowArg;

    const st = await getAppState(appArg, Math.max(maxElements, 80), windowSelector);
    if (st.error) {
      audit({ tool: 'observe', ok: false, app: appArg, window: windowArg, error: st.error });
      return { error: st.error };
    }

    let shot = null;
    if (includeShot || Boolean(a.ocr) || st.incomplete) {
      shot = await captureTarget({ window: st.window, windowId: st.windowId });
      if (shot.ok) state.lastShot = shot;
      else if (includeShot) shot = { ok: false, error: shot.error };
    }

    // P0：OCR 坐标框（默认在 ocr:true 或控件树为空降级时返回）
    let ocr = { boxes: [], text: '', error: '' };
    const needOcr = Boolean(a.ocr) || Boolean(st.incomplete);
    if (needOcr && shot && shot.ok) {
      ocr = await readOcr(shot);
    }

    let elements = includeElements ? dedupeElements(st.elements) : [];
    const totalBeforeFilter = elements.length;
    if (a.interactive_only) elements = elements.filter(isInteractiveElement);
    const fields = Array.isArray(a.fields) ? a.fields.map(String) : null;
    if (fields && fields.length) elements = elements.map((e) => filterElementFields(e, fields));
    const totalElements = elements.length;
    const offset = clamp(toInt(a.offset, 0), 0, Math.max(0, totalElements - 1));
    elements = elements.slice(offset, offset + maxElements);

    const id = 'obs_' + String(++state.seq).padStart(4, '0');
    const obs = {
      id, at: new Date().toISOString(), app: st.app, bundleId: st.bundleId, pid: st.pid,
      active: st.active, trusted: st.trusted, elements, total_elements: totalElements, offset,
      window: st.window, windowId: st.windowId, window_selector: windowArg ? String(windowArg) : 'auto',
      windows: st.windows || [], screen: st.screen, screens: st.screens || [],
      ocr_boxes: ocr.boxes || [],
      incomplete: Boolean(st.incomplete),
      shot: shot && shot.ok ? { width: shot.width, height: shot.height, offsetX: shot.offsetX, offsetY: shot.offsetY, scaleX: shot.scaleX, scaleY: shot.scaleY, mode: shot.mode, hash: shot.hash } : null,
    };
    state.observations.set(id, obs);
    state.lastObsId = id;
    state.current = {
      app: st.app, pid: st.pid, elements, window: st.window, windowId: st.windowId,
      windows: st.windows || [], windowSelector: obs.window_selector, ocr_boxes: ocr.boxes || [],
      shot_hash: shot && shot.ok ? shot.hash : '', at: obs.at,
    };
    while (state.observations.size > 8) {
      const k = state.observations.keys().next().value;
      state.observations.delete(k);
    }

    const lines = [];
    lines.push(`observation_id: ${id}`);
    lines.push(`target: app="${st.app}"${st.bundleId ? ` bundle="${st.bundleId}"` : ''} pid=${st.pid || '-'} ${st.active ? '(前台)' : '(后台，未切换前台)'}`);
    if (st.window) lines.push(`window: x=${st.window.x} y=${st.window.y} w=${st.window.w} h=${st.window.h}${st.windowId ? ` windowId=${st.windowId}` : ''}${obs.window_selector !== 'auto' ? ` selector="${obs.window_selector}"` : ''}`);
    if (st.screen) lines.push(`screen: ${st.screen.w}x${st.screen.h}${(st.screens || []).length > 1 ? `（共 ${st.screens.length} 块显示器）` : ''}`);
    if (wantWindows) {
      lines.push('', `windows (${obs.windows.length})：可把序号/窗口 id/标题片段传给 observe.window 或 act.window 指定目标窗口`);
      if (!obs.windows.length) lines.push('（没有找到该应用的窗口）');
      obs.windows.forEach((w, i) => lines.push(`[${i}] id=${w.id} "${w.title || '(无标题)'}" x=${w.x} y=${w.y} w=${w.w} h=${w.h}${w.onscreen === false ? ' (隐藏/其他桌面)' : ''}`));
    }
    lines.push(`accessibility_trusted: ${st.trusted ? 'yes' : 'no'}`);
    if (st.note) lines.push(`note: ${st.note}`);
    if (st.incomplete) lines.push('incomplete: true（控件树为空或不完整，已降级为截图+OCR，请结合 OCR 框坐标操作）');
    if (shot && !shot.ok) lines.push(`screenshot_warning: ${shot.error}`);
    if (shot && shot.ok) lines.push(shot.note);
    if (ocr.error) lines.push(`ocr_warning: ${ocr.error}`);
    lines.push('', `elements (${elements.length}/${totalElements}${offset ? `，offset=${offset}` : ''}): 用元素序号或对象选择器 {role,title} 传给 act；x/y 为整屏坐标。`, includeElements ? formatElements(elements) : '（已跳过控件列表）');
    if (ocr.boxes.length) {
      lines.push('', `ocr_boxes (${ocr.boxes.length})：用 {type:"click_text", text:"..."} 或 ocr_text 参数按文字点击（坐标已是整屏坐标）：`, formatOcrBoxes(ocr.boxes));
    } else if (ocr.text) {
      lines.push('', 'OCR 文字：', ocr.text);
    }
    lines.push('', '下一步：调用 act，把完整计划（steps 数组）一次传入；click/type/key/scroll 默认后台静默执行（macOS/Windows）。支持 wait_for、verify、OCR 文字点击。');

    const images = includeShot && shot && shot.ok && shot.data ? [{ mime: shot.mime, data: shot.data }] : [];
    audit({
      tool: 'observe', ok: true, app: st.app, pid: st.pid,
      window: obs.window_selector, elements: elements.length, total_elements: totalElements,
      ocr_boxes: ocr.boxes.length, incomplete: Boolean(st.incomplete),
      source: a._source || '', client: a._client || '', user: a._user || '',
    });
    return {
      text: lines.join('\n'), images, observation: obs,
      meta: {
        observation_id: id, app: st.app, pid: st.pid, elements: elements.length, total_elements: totalElements,
        window: st.window, windowId: st.windowId, windows: st.windows || [], screens: st.screens || [],
        incomplete: Boolean(st.incomplete), ocr_boxes: ocr.boxes.length,
      },
    };
  }

  function resolveObs(observationId) {
    if (observationId && state.observations.has(observationId)) return state.observations.get(observationId);
    if (state.lastObsId && state.observations.has(state.lastObsId)) return state.observations.get(state.lastObsId);
    return null;
  }

  function centerOf(el) {
    if (!el) return null;
    const x = toInt(el.x, NaN);
    const y = toInt(el.y, NaN);
    const w = toInt(el.w, 0);
    const h = toInt(el.h, 0);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    return { x: Math.round(x + Math.max(1, w) / 2), y: Math.round(y + Math.max(1, h) / 2) };
  }

  function matchElement(list, selector) {
    if (!list || !list.length) return null;
    if (typeof selector === 'number' || /^\d+$/.test(String(selector))) {
      const idx = Number(selector);
      return idx >= 0 && idx < list.length ? { index: idx, el: list[idx] } : null;
    }
    const sel = selector && typeof selector === 'object' ? selector : { title: String(selector) };
    const wantRole = String(sel.role || '').toLowerCase().replace(/^ax/, '');
    const wantTitle = String(sel.title || sel.text || sel.label || '').toLowerCase();
    const wantDesc = String(sel.desc || '').toLowerCase();
    const candidates = list.map((el, index) => ({ index, el })).filter(({ el }) => {
      if (wantRole && String(el.role || '').toLowerCase() !== wantRole) return false;
      const hay = [el.title, el.value, el.desc, el.placeholder].map((v) => String(v || '').toLowerCase());
      if (wantTitle && !hay.some((h) => h === wantTitle || h.includes(wantTitle))) return false;
      if (wantDesc && !hay.some((h) => h.includes(wantDesc))) return false;
      return true;
    });
    if (!candidates.length) return null;
    // 可交互控件优先，其次面积更小的（避免文字选择器匹配到显示相同数字的静态文本）
    candidates.sort((a, b) => {
      const ia = isInteractiveElement(a.el) ? 0 : 1;
      const ib = isInteractiveElement(b.el) ? 0 : 1;
      if (ia !== ib) return ia - ib;
      return (toInt(a.el.w, 0) * toInt(a.el.h, 0)) - (toInt(b.el.w, 0) * toInt(b.el.h, 0));
    });
    return candidates[0];
  }

  function matchOcrBox(text, boxes) {
    const q = String(text || '').toLowerCase().trim();
    if (!q || !boxes || !boxes.length) return null;
    let cands = boxes.filter((b) => String(b.text || '').toLowerCase().includes(q));
    if (!cands.length) {
      // 去掉空格再试一次
      const compact = q.replace(/\s+/g, '');
      cands = boxes.filter((b) => String(b.text || '').toLowerCase().replace(/\s+/g, '').includes(compact));
    }
    if (!cands.length) return null;
    cands.sort((a, b) => (a.w * a.h) - (b.w * b.h));
    return cands[0];
  }

  function resolveCoord(step, obs, opts) {
    const coordMode = step.coord || opts.coord || opts.coord_space || 'screen';
    const sourceList = state.current && state.current.elements && state.current.elements.length ? state.current.elements : (obs ? obs.elements : []);
    // OCR / 文字点击（P0 OCR 坐标化）
    const ocrText = step.ocr_text !== undefined ? step.ocr_text
      : (step.click_text !== undefined ? step.click_text
        : (step.by === 'ocr' || step.source === 'ocr' || step.type === 'click_text' ? (step.text || step.title || step.element) : null));
    if (ocrText !== null && ocrText !== undefined && String(ocrText).trim()) {
      const boxes = (state.current && state.current.ocr_boxes && state.current.ocr_boxes.length ? state.current.ocr_boxes : null)
        || (obs && obs.ocr_boxes) || [];
      const hit = matchOcrBox(ocrText, boxes);
      if (!hit) return { error: `找不到 OCR 文字「${ocrText}」，请先用 observe 并传 ocr:true 获取 ocr_boxes`, code: 'ocr-not-found' };
      let x = hit.cx, y = hit.cy;
      if (step.x !== undefined && Number.isFinite(Number(step.x)) && step.dx !== undefined) x += Number(step.x);
      if (step.y !== undefined && Number.isFinite(Number(step.y)) && step.dy !== undefined) y += Number(step.y);
      return { x: Math.round(x), y: Math.round(y), ocr: hit };
    }
    let el = null;
    let index = null;
    if (step.element !== undefined && step.element !== null) {
      if (typeof step.element === 'object' && step.element && step.element.ocr_text !== undefined) {
        const hit = matchOcrBox(step.element.ocr_text, (state.current && state.current.ocr_boxes) || (obs && obs.ocr_boxes) || []);
        if (!hit) return { error: `找不到 OCR 文字「${step.element.ocr_text}」`, code: 'ocr-not-found' };
        return { x: hit.cx, y: hit.cy, ocr: hit };
      }
      const isIndex = typeof step.element === 'number' || /^\d+$/.test(String(step.element));
      // 数字序号始终按最近一次 observe 的列表解析，避免界面轻微变化后点到同序号的其它控件；
      // 对象/文本选择器在当前刷新后的控件树里动态查找。
      const hit = isIndex
        ? (obs ? matchElement(obs.elements, step.element) : null) || matchElement(sourceList, step.element)
        : matchElement(sourceList, step.element) || (obs ? matchElement(obs.elements, step.element) : null);
      if (!hit) return { error: `找不到 element=${JSON.stringify(step.element)}，请重新调用 observe 查看最新控件序号` };
      el = hit.el;
      index = hit.index;
    } else if (step.role || step.title || step.text_selector) {
      const hit = matchElement(sourceList, { role: step.role, title: step.title || step.text_selector });
      if (!hit) return { error: `找不到匹配控件 role=${step.role || ''} title=${step.title || step.text_selector || ''}` };
      el = hit.el;
      index = hit.index;
    }
    let x;
    let y;
    if (Number.isFinite(Number(step.x)) && Number.isFinite(Number(step.y))) {
      x = Number(step.x);
      y = Number(step.y);
    } else if (el) {
      const c = centerOf(el);
      if (!c) return { error: '控件缺少坐标' };
      x = c.x;
      y = c.y;
    } else {
      return { error: '缺少目标：请提供 element 序号/选择器、ocr_text，或 x、y 坐标' };
    }
    if (coordMode === 'image' && obs && obs.shot) {
      const sx = obs.shot.scaleX || 1;
      const sy = obs.shot.scaleY || 1;
      x = obs.shot.offsetX + x / sx;
      y = obs.shot.offsetY + y / sy;
    }
    return { x: Math.round(x), y: Math.round(y), el, index };
  }

  async function activateTarget(target) {
    if (!target || !target.pid) return { ok: true, skipped: true };
    if (IS_MAC) {
      const r = await runAx(['--activate', '--pid', String(target.pid)], 5000);
      await sleep(120);
      return r;
    }
    if (IS_WIN) {
      const r = await runWinUia(['--activate', '--pid', String(target.pid), ...(target.windowId ? ['--window', String(target.windowId)] : [])], 12000);
      await sleep(150);
      return r;
    }
    return { ok: false, error: 'unsupported' };
  }

  async function refreshTarget(target, maxElements) {
    if (!target || !target.pid) return { ok: true, elements: state.current ? state.current.elements : [] };
    const max = clamp(toInt(maxElements, 100), 10, 300);
    const windowSel = target.windowSelector && target.windowSelector !== 'auto' ? String(target.windowSelector) : '';
    if (IS_MAC) {
      const args = [String(max), '--pid', String(target.pid)];
      if (windowSel) args.push('--window', windowSel);
      const r = await runAx(args, 8000);
      if (r && r.ok) {
        state.current = {
          app: r.app || target.app, pid: Number(r.pid) || target.pid,
          elements: dedupeElements(Array.isArray(r.elements) ? r.elements : []),
          window: r.window || null, windowId: Number(r.windowId) || target.windowId || 0,
          windows: Array.isArray(r.windows) ? r.windows : (state.current ? state.current.windows : []),
          windowSelector: windowSel || 'auto',
          ocr_boxes: state.current ? state.current.ocr_boxes || [] : [],
          shot_hash: state.current ? state.current.shot_hash || '' : '',
          at: new Date().toISOString(),
        };
        return { ok: true, elements: state.current.elements, window: state.current.window, windowId: state.current.windowId, app: state.current.app };
      }
      return { ok: false, error: (r && r.error) || '刷新控件树失败' };
    }
    if (IS_WIN) {
      const args = [String(max), '--pid', String(target.pid)];
      if (windowSel) args.push('--window', windowSel);
      const r = await runWinUia(args, 16000);
      if (r && r.ok) {
        state.current = {
          app: r.app || target.app, pid: Number(r.pid) || target.pid,
          elements: dedupeElements(Array.isArray(r.elements) ? r.elements : []),
          window: r.window || null, windowId: Number(r.windowId) || target.windowId || 0,
          windows: Array.isArray(r.windows) ? r.windows : (state.current ? state.current.windows : []),
          windowSelector: windowSel || 'auto',
          ocr_boxes: state.current ? state.current.ocr_boxes || [] : [],
          shot_hash: state.current ? state.current.shot_hash || '' : '',
          at: new Date().toISOString(),
        };
        return { ok: true, elements: state.current.elements, window: state.current.window, windowId: state.current.windowId, app: state.current.app };
      }
      return { ok: false, error: (r && r.error) || '刷新控件树失败' };
    }
    return { ok: false, error: '刷新控件树失败' };
  }

  function elementText(el) {
    return [el.title, el.value, el.desc, el.placeholder].filter(Boolean).join(' ');
  }

  async function currentOcrBoxes(target, force) {
    if (!force && state.current && state.current.ocr_boxes && state.current.ocr_boxes.length) return state.current.ocr_boxes;
    const cap = await captureTarget({ window: state.current ? state.current.window : target.window, windowId: state.current ? state.current.windowId : target.windowId });
    if (!cap.ok) return [];
    const ocr = await readOcr(cap);
    if (state.current) {
      state.current.ocr_boxes = ocr.boxes || [];
      state.current.shot_hash = cap.hash || state.current.shot_hash;
    }
    return ocr.boxes || [];
  }

  // P1：校验增强 —— 截图 hash / 像素差异 / OCR 断言 / 控件属性断言
  async function runExplicitVerify(spec, target, beforeWindow, beforeShotHash) {
    const v = typeof spec === 'object' && spec ? spec : {};
    const cur = state.current || { elements: [] };
    const elements = cur.elements || [];
    const allText = elements.map(elementText).join(' ').toLowerCase();
    const checks = [];
    if (v.contains !== undefined) {
      const want = String(v.contains).toLowerCase();
      checks.push({ check: `contains "${v.contains}"`, ok: allText.includes(want) });
    }
    if (v.not_contains !== undefined) {
      const want = String(v.not_contains).toLowerCase();
      checks.push({ check: `not_contains "${v.not_contains}"`, ok: !allText.includes(want) });
    }
    if (v.app !== undefined) {
      const want = String(v.app).toLowerCase();
      checks.push({ check: `app contains "${v.app}"`, ok: String((cur.app || target.app || '')).toLowerCase().includes(want) });
    }
    if (v.element_exists !== undefined) {
      const hit = matchElement(elements, v.element_exists);
      checks.push({ check: `element_exists ${JSON.stringify(v.element_exists)}`, ok: Boolean(hit) });
    }
    if (v.element_gone !== undefined || v.not_element_exists !== undefined) {
      const sel = v.element_gone !== undefined ? v.element_gone : v.not_element_exists;
      const hit = matchElement(elements, sel);
      checks.push({ check: `element_gone ${JSON.stringify(sel)}`, ok: !hit });
    }
    if (v.element_attr && typeof v.element_attr === 'object') {
      const ea = v.element_attr;
      const hit = matchElement(elements, ea.element !== undefined ? ea.element : (ea.title || ea.role ? { role: ea.role, title: ea.title } : null));
      const el = hit && hit.el;
      if (!el) checks.push({ check: `element_attr ${JSON.stringify(ea)}`, ok: false, note: '元素不存在' });
      else {
        const val = el[ea.attr || 'value'];
        if (ea.equals !== undefined) checks.push({ check: `${ea.attr || 'value'} == "${ea.equals}"`, ok: String(val ?? '') === String(ea.equals) });
        else if (ea.contains !== undefined) checks.push({ check: `${ea.attr || 'value'} contains "${ea.contains}"`, ok: String(val ?? '').includes(String(ea.contains)) });
        else if (ea.truthy !== undefined) checks.push({ check: `${ea.attr || 'value'} truthy`, ok: Boolean(val) === Boolean(ea.truthy) });
      }
    }
    if (v.window_changed !== undefined) {
      const changed = JSON.stringify(beforeWindow || null) !== JSON.stringify(cur.window || null);
      checks.push({ check: `window_changed=${v.window_changed}`, ok: v.window_changed ? changed : !changed });
    }
    if (v.min_elements !== undefined) {
      checks.push({ check: `elements >= ${v.min_elements}`, ok: elements.length >= Number(v.min_elements) });
    }
    if (v.focused_title !== undefined) {
      const hit = elements.find((e) => e.focused && String(e.title || '').includes(String(v.focused_title)));
      checks.push({ check: `focused_title "${v.focused_title}"`, ok: Boolean(hit) });
    }
    if (v.ocr_contains !== undefined || v.ocr_not_contains !== undefined) {
      const boxes = await currentOcrBoxes(target, true);
      const ocrText = boxes.map((b) => b.text).join(' ').toLowerCase();
      if (v.ocr_contains !== undefined) checks.push({ check: `ocr_contains "${v.ocr_contains}"`, ok: ocrText.includes(String(v.ocr_contains).toLowerCase()) });
      if (v.ocr_not_contains !== undefined) checks.push({ check: `ocr_not_contains "${v.ocr_not_contains}"`, ok: !ocrText.includes(String(v.ocr_not_contains).toLowerCase()) });
    }
    if (v.screenshot_changed !== undefined) {
      const cap = await captureTarget({ window: state.current ? state.current.window : target.window, windowId: state.current ? state.current.windowId : target.windowId });
      if (!cap.ok) checks.push({ check: 'screenshot_changed', ok: false, note: cap.error });
      else {
        const changed = Boolean(beforeShotHash) && cap.hash !== beforeShotHash;
        if (changed && state.current) state.current.shot_hash = cap.hash;
        checks.push({ check: `screenshot_changed=${v.screenshot_changed}`, ok: v.screenshot_changed ? changed : !changed });
      }
    }
    if (v.pixel_diff !== undefined || v.max_pixel_diff !== undefined) {
      // 简化为：配合 screenshot_changed + OCR 文本差异；pixel_diff 字段接受布尔值，表示画面必须发生变化
      const cap = await captureTarget({ window: state.current ? state.current.window : target.window, windowId: state.current ? state.current.windowId : target.windowId });
      if (cap.ok) {
        const changed = Boolean(beforeShotHash) && cap.hash !== beforeShotHash;
        checks.push({ check: 'pixel_diff', ok: Boolean(changed) });
      }
    }
    if (!checks.length) return { ok: true, detail: '无明确断言' };
    const failed = checks.filter((c) => !c.ok);
    return { ok: !failed.length, detail: checks.map((c) => `${c.ok ? '✓' : '✗'} ${c.check}`).join('；') };
  }

  // P0：wait_for / verify 带超时重试，而不是一次判断
  async function waitForSpec(spec, ctx, opts = {}) {
    const timeoutMs = clamp(toInt(opts.timeoutMs, 5000), 100, 60000);
    const intervalMs = clamp(toInt(opts.intervalMs, 180), 50, 2000);
    const deadline = Date.now() + timeoutMs;
    let last = { ok: false, detail: '尚未校验' };
    do {
      throwIfCancelled(ctx.active);
      const fresh = await refreshTarget(ctx.target, ctx.opts.max_elements || 100);
      if (fresh.ok && ctx.target.windowId && state.current && state.current.window) {
        ctx.target.window = state.current.window;
        ctx.target.windowId = state.current.windowId || ctx.target.windowId;
      }
      last = await runExplicitVerify(spec, ctx.target, ctx.beforeWindow, ctx.beforeShotHash);
      if (last.ok) return { ...last, waited_ms: timeoutMs - Math.max(0, deadline - Date.now()) };
      if (Date.now() >= deadline) break;
      await sleep(Math.min(intervalMs, Math.max(1, deadline - Date.now())));
    } while (Date.now() < deadline);
    return { ...last, timed_out: true, timeout_ms: timeoutMs };
  }

  function actionOf(step) {
    const t = String(step.type || step.action || '').toLowerCase().replace(/[\s-]+/g, '_');
    const map = {
      click: 'click', tap: 'click', press: 'click', left_click: 'click',
      click_text: 'click', click_ocr: 'click', ocr_click: 'click', click_by_text: 'click',
      double_click: 'double_click', dblclick: 'double_click', right_click: 'right_click',
      type: 'type', type_text: 'type', set_text: 'type', input: 'type', write: 'type',
      key: 'key', key_press: 'key', hotkey: 'key', press_key: 'key',
      scroll: 'scroll', drag: 'drag', wait: 'wait', sleep: 'wait',
      open_app: 'open_app', launch: 'open_app', open: 'open_app',
      activate: 'activate', focus_app: 'activate',
      verify: 'verify', assert: 'verify', expect: 'verify',
      wait_for: 'wait_for', waitfor: 'wait_for', wait_until: 'wait_for',
    };
    return map[t] || t;
  }

  function isDangerousStep(step) {
    if (step && step.dangerous === true) return '步骤标记为 dangerous';
    const type = actionOf(step);
    if (type === 'key') {
      const k = String(step.keys || step.key || '').toLowerCase().replace(/\s+/g, '');
      if (/(cmd|command|ctrl|control)\+(q|w)$/.test(k) || k.includes('alt+f4') || k.includes('cmd+alt+esc') || k.includes('ctrl+alt+delete')) return `危险快捷键 ${k}`;
    }
    if (type === 'click' && step.confirm === true) return '点击要求确认';
    return '';
  }

  async function clipboardPasteToTarget(text, target, pos) {
    if (IS_MAC) {
      const save = await runCmd('pbpaste', [], { timeout: 3000 });
      const oldClip = save.code === 0 ? save.stdout : '';
      try {
        await new Promise((resolve) => {
          try {
            const ch = spawn('pbcopy', [], { stdio: ['pipe', 'ignore', 'ignore'] });
            ch.on('error', resolve); ch.on('close', resolve);
            ch.stdin.end(text, 'utf8');
          } catch (_) { resolve(); }
        });
        if (pos && Number.isFinite(Number(pos.x)) && Number.isFinite(Number(pos.y))) {
          await runAx(['--focus', `${pos.x},${pos.y}`, '--pid', String(target.pid)], 5000);
          await sleep(60);
        }
        const r = await runAx(['--key', 'cmd+v', '--pid', String(target.pid)], 6000);
        await sleep(160);
        return r;
      } finally {
        try {
          const ch = spawn('pbcopy', [], { stdio: ['pipe', 'ignore', 'ignore'] });
          ch.stdin.end(oldClip, 'utf8');
        } catch (_) {}
      }
    }
    if (IS_WIN) {
      const old = await runCmd('powershell.exe', ['-NoProfile', '-Command', '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); $OutputEncoding=[Console]::OutputEncoding; Get-Clipboard -Raw'], { timeout: 4000 });
      const oldClip = old.code === 0 ? old.stdout.replace(/\r?\n$/, '') : '';
      try {
        const b64 = Buffer.from(String(text), 'utf8').toString('base64');
        await runCmd('powershell.exe', ['-NoProfile', '-Command', `Set-Clipboard -Value ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')))`], { timeout: 5000 });
        if (pos && Number.isFinite(Number(pos.x)) && Number.isFinite(Number(pos.y))) {
          await runWinUia(['--focus', `${pos.x},${pos.y}`, '--pid', String(target.pid)], 10000);
          await sleep(60);
        }
        const r = await runWinUia(['--key', 'ctrl+v', '--pid', String(target.pid)], 10000);
        await sleep(160);
        return r;
      } finally {
        try {
          const ob64 = Buffer.from(oldClip, 'utf8').toString('base64');
          const ch = spawn('powershell.exe', ['-NoProfile', '-Command', `Set-Clipboard -Value ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${ob64}')))`], { stdio: 'ignore', windowsHide: true });
          ch.on('error', () => {});
        } catch (_) {}
      }
    }
    return { ok: false, error: 'unsupported' };
  }

  async function executeStep(step, ctx) {
    const { obs, target, opts } = ctx;
    const type = actionOf(step);
    const st = await ensureStatus();
    const bgDefault = opts.background !== undefined ? Boolean(opts.background) : Boolean(st.background && target.pid);
    const wantBg = step.background !== undefined ? Boolean(step.background) : bgDefault;
    const fallback = step.fallback_foreground !== undefined ? Boolean(step.fallback_foreground) : Boolean(opts.fallback_foreground);
    const maxElements = opts.max_elements || 100;

    const coordStep = ['click', 'double_click', 'right_click', 'type', 'drag'].includes(type);
    let pos = null;
    const wantsOcrClick = step.ocr_text !== undefined || step.click_text !== undefined || step.by === 'ocr' || step.source === 'ocr' || String(step.type || step.action || '').toLowerCase().includes('click_text')
      || (step.element && typeof step.element === 'object' && step.element.ocr_text !== undefined);
    if (wantsOcrClick && (!state.current || !state.current.ocr_boxes || !state.current.ocr_boxes.length) && (IS_MAC || IS_WIN)) {
      const boxes = await currentOcrBoxes(target, true);
      if (state.current) state.current.ocr_boxes = boxes;
    }
    if (coordStep && (type !== 'type' || step.element !== undefined || step.role || step.title || step.ocr_text !== undefined || step.text_selector || (Number.isFinite(Number(step.x)) && Number.isFinite(Number(step.y))) || step.background === false || step.by === 'ocr' || wantsOcrClick)) {
      pos = resolveCoord(step, obs, opts);
      if (pos.error && (type === 'click' || type === 'double_click' || type === 'right_click' || type === 'drag')) return { ok: false, error: pos.error };
    }

    const needPid = () => {
      if (!target.pid) return { error: '当前系统/目标没有可用的进程 PID（后台模式需要目标应用 PID）' };
      return null;
    };

    const fgClick = async (x, y, button, count) => {
      const act = await activateTarget(target);
      if (act && act.ok === false && act.error) { /* 激活失败不致命 */ }
      const r = await screen.click(x, y, button, count);
      return r.error ? { ok: false, error: r.error } : { ok: true, detail: `前台点击 ${button || 'left'} x${count || 1}`, method: 'fg-click' };
    };

    if (type === 'wait') {
      const ms = clamp(toInt(step.ms || step.wait_ms, 500), 10, 10000);
      const end = Date.now() + ms;
      while (Date.now() < end) {
        throwIfCancelled(ctx.active);
        await sleep(Math.min(100, Math.max(1, end - Date.now())));
      }
      return { ok: true, detail: `等待 ${ms}ms`, method: 'wait', nosettle: true };
    }

    if (type === 'wait_for') {
      const spec = {};
      for (const k of ['element_exists', 'element_gone', 'not_element_exists', 'contains', 'not_contains', 'app', 'window_changed', 'min_elements', 'ocr_contains', 'ocr_not_contains', 'screenshot_changed', 'element_attr', 'focused_title', 'pixel_diff']) {
        if (step[k] !== undefined) spec[k] = step[k];
      }
      if (step.verify && typeof step.verify === 'object') Object.assign(spec, step.verify);
      if (!Object.keys(spec).length) return { ok: false, error: 'wait_for 需要条件字段（element_exists / contains / ocr_contains / window_changed / screenshot_changed 等）' };
      const rv = await waitForSpec(spec, ctx, { timeoutMs: step.timeout_ms ?? step.timeout ?? 5000, intervalMs: step.interval_ms ?? step.interval ?? 180 });
      if (rv.ok) return { ok: true, detail: `条件满足（等待 ${rv.waited_ms || 0}ms）：${rv.detail}`, method: 'wait_for', nosettle: true };
      return { ok: false, error: `等待条件超时（${rv.timeout_ms}ms）：${rv.detail}`, method: 'wait_for', nosettle: true };
    }

    if (type === 'open_app') {
      const name = String(step.name || step.app || step.text || '').trim();
      if (!name) return { ok: false, error: 'open_app 需要 name' };
      const launchBg = step.activate === true || step.front === true ? false : (step.background !== undefined ? Boolean(step.background) : Boolean(opts.background !== false));
      const r = await screen.openApp(name, { background: launchBg && IS_MAC });
      if (r.error) return { ok: false, error: r.error };
      await sleep(toInt(step.wait_ms, 800));
      if (IS_MAC || IS_WIN) {
        const apps = await listApps();
        const hit = findAppByName(apps, name);
        if (hit) {
          target.app = hit.name;
          target.pid = Number(hit.pid) || target.pid;
          target.window = hit.window || null;
          target.windowId = hit.windowId || 0;
        }
      }
      if (step.activate === true || step.front === true) await activateTarget(target);
      return { ok: true, detail: (r.result || `已打开 ${name}`) + (launchBg && IS_MAC ? '（后台启动，未切到前台）' : ''), method: 'open-app' };
    }

    if (type === 'activate') {
      const e = needPid();
      if (e) return { ok: false, error: e.error };
      const r = await activateTarget(target);
      if (!r || r.ok === false) return { ok: false, error: (r && r.error) || 'activate-failed' };
      return { ok: true, detail: `已激活 ${r.app || target.app}`, method: 'activate' };
    }

    if (type === 'verify') {
      const spec = step.verify && typeof step.verify === 'object' ? step.verify : {};
      const keys = ['contains', 'not_contains', 'app', 'element_exists', 'element_gone', 'not_element_exists', 'window_changed', 'min_elements', 'ocr_contains', 'ocr_not_contains', 'screenshot_changed', 'element_attr', 'focused_title', 'pixel_diff'];
      if (!Object.keys(spec).length) for (const k of keys) if (step[k] !== undefined) spec[k] = step[k];
      const timeoutMs = toInt(step.timeout_ms ?? spec.timeout_ms ?? opts.verify_timeout_ms, 1000);
      const rv = await waitForSpec(spec, ctx, { timeoutMs, intervalMs: step.interval_ms ?? 150 });
      return { ok: rv.ok, detail: rv.detail, method: 'verify', nosettle: true, error: rv.ok ? '' : `校验未通过：${rv.detail}` };
    }

    if (type === 'click' || type === 'double_click' || type === 'right_click') {
      if (!pos || pos.error) return { ok: false, error: pos ? pos.error : '缺少目标坐标' };
      const x = pos.x;
      const y = pos.y;
      const count = type === 'double_click' ? 2 : clamp(toInt(step.count, 1), 1, 3);
      const button = type === 'right_click' ? 'right' : ['left', 'right', 'middle'].includes(step.button) ? step.button : 'left';
      const label = pos.ocr ? `OCR "${pos.ocr.text}" @(${x},${y})` : (pos.el ? `${pos.el.role || 'Element'} "${pos.el.title || pos.el.desc || pos.el.value || ''}" [${pos.index}]` : `(${x},${y})`);
      if (wantBg) {
        if (IS_MAC) {
          const e = needPid();
          if (e) return { ok: false, error: e.error };
          if (button === 'left' && count === 1) {
            const r = await runAx(['--press', `${x},${y}`, '--pid', String(target.pid)], 7000);
            if (r.ok) return { ok: true, detail: `后台 AX ${r.method || 'press'} ${label} @(${x},${y})`, method: 'ax-' + (r.method || 'press') };
            // AXPress 失败时尝试 CGEvent 定向后台点击
            const bg = await runAx(['--bg-click', `${x},${y}`, '--button', 'left', '--count', '1', '--pid', String(target.pid)], 6000);
            if (bg.ok) return { ok: true, detail: `后台定向点击 ${label} @(${x},${y})`, method: 'bg-click' };
            if (!fallback) return { ok: false, error: `后台操作失败：AX ${r.error || 'unknown'}；定向点击 ${bg.error || 'unknown'}（目标 ${label}）`, hint: '可设置 background:false 或 fallback_foreground:true 改为前台操作' };
          } else {
            let bg = await runAx(['--bg-click', `${x},${y}`, '--button', button, '--count', String(count), '--pid', String(target.pid)], 6000);
            // 元素双击：部分应用（如计算器按钮）对定向双击不响应，但连续两次 AXPress 等价于点两次
            if (!bg.ok || (type === 'double_click' && button === 'left' && pos.el)) {
              const p1 = await runAx(['--press', `${x},${y}`, '--pid', String(target.pid)], 5000);
              if (p1.ok) {
                await sleep(90);
                const p2 = await runAx(['--press', `${x},${y}`, '--pid', String(target.pid)], 5000);
                if (p2.ok) return { ok: true, detail: `后台双击（AX press x2）${label} @(${x},${y})`, method: 'ax-press2' };
              }
            }
            if (bg.ok) return { ok: true, detail: `后台${type === 'double_click' ? '双击' : button === 'right' ? '右键' : '点击'} ${label} @(${x},${y})`, method: 'bg-click' };
            if (!fallback) return { ok: false, error: `后台${type === 'double_click' ? '双击' : button === 'right' ? '右键' : '点击'}失败：${bg.error || 'unknown'}（目标 ${label}）`, hint: '可设置 background:false 或 fallback_foreground:true 改为前台操作' };
          }
        } else if (IS_WIN) {
          const e = needPid();
          if (e) return { ok: false, error: e.error };
          const bg = await runWinUia(['--bg-click', `${x},${y}`, '--button', button, '--count', String(count), '--pid', String(target.pid)], 12000);
          if (bg.ok) return { ok: true, detail: `后台定向点击 ${label} @(${x},${y})`, method: 'bg-click' };
          if (!fallback) return { ok: false, error: `后台点击失败：${bg.error || 'unknown'}（目标 ${label}）`, hint: '可设置 background:false 或 fallback_foreground:true 改为前台操作' };
        }
      }
      const r = await fgClick(x, y, button, count);
      if (r.ok) r.detail += ` ${label}`;
      return r;
    }

    if (type === 'drag') {
      if (!pos || pos.error) return { ok: false, error: pos ? pos.error : 'drag 需要起点' };
      let fromX = Number(step.from_x ?? step.fromX ?? pos.x);
      let fromY = Number(step.from_y ?? step.fromY ?? pos.y);
      let toX = Number(step.to_x ?? step.toX ?? (Array.isArray(step.to) ? step.to[0] : NaN));
      let toY = Number(step.to_y ?? step.toY ?? (Array.isArray(step.to) ? step.to[1] : NaN));
      if (![fromX, fromY, toX, toY].every(Number.isFinite)) return { ok: false, error: 'drag 需要 from_x/from_y/to_x/to_y（或用 element 指定起点 + to_x/to_y）' };
      if ((step.coord || opts.coord || opts.coord_space) === 'image' && obs && obs.shot) {
        const sx = obs.shot.scaleX || 1, sy = obs.shot.scaleY || 1;
        fromX = obs.shot.offsetX + fromX / sx; fromY = obs.shot.offsetY + fromY / sy;
        toX = obs.shot.offsetX + toX / sx; toY = obs.shot.offsetY + toY / sy;
      }
      if (wantBg && target.pid) {
        if (IS_MAC) {
          const r = await runAx(['--bg-drag', `${Math.round(fromX)},${Math.round(fromY)},${Math.round(toX)},${Math.round(toY)}`, '--pid', String(target.pid)], 8000);
          if (r.ok) return { ok: true, detail: `后台拖拽 (${Math.round(fromX)},${Math.round(fromY)}) → (${Math.round(toX)},${Math.round(toY)})`, method: 'bg-drag' };
          if (!fallback) return { ok: false, error: `后台拖拽失败：${r.error || 'unknown'}`, hint: '可设置 background:false 使用前台拖拽' };
        } else if (IS_WIN) {
          const r = await runWinUia(['--bg-drag', `${Math.round(fromX)},${Math.round(fromY)},${Math.round(toX)},${Math.round(toY)}`, '--pid', String(target.pid)], 12000);
          if (r.ok) return { ok: true, detail: `后台拖拽 (${Math.round(fromX)},${Math.round(fromY)}) → (${Math.round(toX)},${Math.round(toY)})`, method: 'bg-drag' };
          if (!fallback) return { ok: false, error: `后台拖拽失败：${r.error || 'unknown'}`, hint: '可设置 background:false 使用前台拖拽' };
        }
      }
      await activateTarget(target);
      const r = await screen.drag(fromX, fromY, toX, toY);
      if (r.error) return { ok: false, error: r.error };
      return { ok: true, detail: `Drag (${fromX},${fromY}) → (${toX},${toY})`, method: 'drag' };
    }

    if (type === 'type') {
      const input = String(step.text ?? step.value ?? '');
      const modeRaw = String(step.mode || step.input_mode || 'replace').toLowerCase();
      const mode = ['replace', 'append', 'clear'].includes(modeRaw) ? modeRaw : 'replace';
      const hasPos = pos && !pos.error;
      let existing = '';
      if (mode === 'append') {
        if (pos && pos.el && pos.el.value) existing = String(pos.el.value);
        else if (state.current && state.current.elements) {
          const f = state.current.elements.find((e) => e.focused && (e.editable || /Text(Field|Area)|Edit|ComboBox/.test(String(e.role || ''))));
          if (f && f.value) existing = String(f.value);
        }
      }
      const finalText = mode === 'clear' ? '' : mode === 'append' ? existing + input : input;
      const modeNote = mode === 'append' ? `追加 ${input.length} 字符（原 ${existing.length} 字符）` : mode === 'clear' ? '清空输入框' : `写入 ${finalText.length} 字符`;

      if (wantBg) {
        if (IS_MAC) {
          const e = needPid();
          if (e) return { ok: false, error: e.error };
          const args = ['--set-value', finalText, '--pid', String(target.pid)];
          if (hasPos) args.push('--at', `${pos.x},${pos.y}`);
          const r = await runAx(args, 7000);
          if (r.ok) {
            return { ok: true, detail: `后台${modeNote}${hasPos ? ` 到 ${pos.el ? '[' + pos.index + '] ' + (pos.el.role || '') : '(' + pos.x + ',' + pos.y + ')'}` : '（当前焦点）'}`, method: 'ax-' + (r.method || 'set-value'), expect_text: finalText };
          }
          // set-value 失败回退：聚焦 + 剪贴板粘贴并恢复剪贴板
          const paste = await clipboardPasteToTarget(finalText, target, hasPos ? pos : null);
          if (paste.ok) return { ok: true, detail: `后台${modeNote}（set-value 失败，已回退剪贴板粘贴）`, method: 'bg-paste', expect_text: finalText };
          if (!fallback) return { ok: false, error: `后台写入失败：${r.error || 'unknown'}；剪贴板粘贴也失败：${paste.error || 'unknown'}`, hint: '确认目标控件可编辑；可设置 background:false 使用前台输入，或给 step 传 element 指定输入框' };
        } else if (IS_WIN) {
          const e = needPid();
          if (e) return { ok: false, error: e.error };
          const args = ['--set-value', finalText || ' ', '--pid', String(target.pid)];
          if (hasPos) args.push('--at', `${pos.x},${pos.y}`);
          const r = await runWinUia(args, 14000);
          if (r.ok) {
            if (!finalText) {
              // 清空时 set-value 传了空格占位，改为全选+退格
            } else {
              return { ok: true, detail: `后台${modeNote}${hasPos ? ` 到 (${pos.x},${pos.y})` : '（当前焦点）'}`, method: 'uia-set-value', expect_text: finalText };
            }
          }
          const paste = await clipboardPasteToTarget(finalText, target, hasPos ? pos : null);
          if (paste.ok) return { ok: true, detail: `后台${modeNote}（UIA 写入失败/清空，已回退剪贴板粘贴）`, method: 'bg-paste', expect_text: finalText };
          if (!fallback) return { ok: false, error: `后台写入失败：${r.error || 'unknown'}；剪贴板粘贴也失败：${paste.error || 'unknown'}`, hint: '可设置 background:false 使用前台输入' };
        }
      }

      // 前台输入
      if (hasPos && step.click_first !== false) {
        const c = await fgClick(pos.x, pos.y, 'left', 1);
        if (!c.ok) return c;
        await sleep(80);
      } else {
        await activateTarget(target);
      }
      const isMacKey = IS_MAC;
      if (mode !== 'append') {
        const kr = await screen.keyPress(isMacKey ? 'cmd+a' : 'ctrl+a');
        if (kr && kr.error) { /* ignore */ }
        await sleep(40);
        if (mode === 'clear') {
          const dr = await screen.keyPress('Backspace');
          if (dr && dr.error) return { ok: false, error: dr.error };
          return { ok: true, detail: '前台清空输入框', method: 'type-clear', expect_text: '' };
        }
      }
      const r = await screen.typeText(finalText);
      if (r.error) return { ok: false, error: r.error };
      return { ok: true, detail: `前台${modeNote}`, method: 'type', expect_text: finalText };
    }

    if (type === 'key') {
      const keys = String(step.keys || step.key || '').trim();
      if (!keys) return { ok: false, error: 'key 需要 keys，如 "Return" / "cmd+c"' };
      if (wantBg) {
        const e = needPid();
        if (e) return { ok: false, error: e.error };
        if (IS_MAC) {
          const r = await runAx(['--key', keys, '--pid', String(target.pid)], 6000);
          if (r.ok) return { ok: true, detail: `后台按键 ${keys}`, method: 'ax-key' };
          if (!fallback) return { ok: false, error: `后台按键失败：${r.error || 'unknown'}`, hint: '可设置 background:false 使用前台按键' };
        } else if (IS_WIN) {
          const r = await runWinUia(['--key', keys, '--pid', String(target.pid)], 12000);
          if (r.ok) return { ok: true, detail: `后台按键 ${keys}`, method: 'uia-key' };
          if (!fallback) return { ok: false, error: `后台按键失败：${r.error || 'unknown'}`, hint: '可设置 background:false 使用前台按键' };
        }
      }
      await activateTarget(target);
      const r = await screen.keyPress(keys);
      if (r.error) return { ok: false, error: r.error };
      return { ok: true, detail: `前台按键 ${keys}`, method: 'key' };
    }

    if (type === 'scroll') {
      const dir = ['up', 'down', 'left', 'right'].includes(step.direction) ? step.direction : 'down';
      const amount = clamp(toInt(step.amount, 3), 1, 50);
      if (wantBg) {
        const e = needPid();
        if (e) return { ok: false, error: e.error };
        if (IS_MAC) {
          const r = await runAx(['--scroll', dir, '--amount', String(amount), '--pid', String(target.pid)], 7000);
          if (r.ok) return { ok: true, detail: `后台滚动 ${dir} x${amount}`, method: 'ax-scroll' };
          if (!fallback) return { ok: false, error: `后台滚动失败：${r.error || 'unknown'}`, hint: '可设置 background:false 使用前台滚动' };
        } else if (IS_WIN) {
          const args = ['--scroll', dir, '--amount', String(amount), '--pid', String(target.pid)];
          if (Number.isFinite(Number(step.x)) && Number.isFinite(Number(step.y))) args.push('--at', `${Math.round(Number(step.x))},${Math.round(Number(step.y))}`);
          const r = await runWinUia(args, 12000);
          if (r.ok) return { ok: true, detail: `后台滚动 ${dir} x${amount}`, method: 'uia-scroll' };
          if (!fallback) return { ok: false, error: `后台滚动失败：${r.error || 'unknown'}`, hint: '可设置 background:false 使用前台滚动' };
        }
      }
      await activateTarget(target);
      const r = await screen.scroll(dir, amount);
      if (r.error) return { ok: false, error: r.error };
      return { ok: true, detail: `前台滚动 ${dir} x${amount}`, method: 'scroll' };
    }
    return { ok: false, error: `未知操作类型：${step.type || step.action || '(空)'}。支持 click / click_text / double_click / right_click / type / key / scroll / drag / wait / wait_for / open_app / activate / verify` };
  }

  async function act(args = {}) {
    const a = args && typeof args === 'object' ? args : {};
    let steps = a.steps || a.actions;
    if (!Array.isArray(steps)) {
      if (a.type || a.action) steps = [a];
      else return { error: 'act 需要 steps 数组，例如 [{type:"click", element:3},{type:"type",text:"hi"},{type:"key",keys:"Return"}]' };
    }
    if (!steps.length) return { error: 'steps 不能为空' };
    if (steps.length > MAX_STEPS) return { error: `一次 act 最多 ${MAX_STEPS} 步，请拆分计划` };

    const cfg = settings.readConfig();
    if (stopHold) {
      return { error: 'Astra Bridge 已全局停止（stop），请先 resume 后再执行操作', code: 'stopped' };
    }
    const dryRun = Boolean(a.dry_run || a.dryRun);
    if (cfg.read_only && !dryRun) {
      const readOnlyAllowed = steps.every((s) => ['verify', 'wait', 'wait_for'].includes(actionOf(s || {})));
      if (!readOnlyAllowed) return { error: 'Astra Bridge 当前为只读模式（read_only），已阻止执行操作', code: 'read-only', hint: '在 Astra 设置 → Astra Bridge 关闭只读模式，或先用 dry_run 预演' };
    }
    if (cfg.require_approval && !a.approve && !a.approved) {
      const danger = steps.map((s, i) => ({ i, why: isDangerousStep(s || {}) })).filter((x) => x.why);
      if (danger.length) {
        return { error: `该计划包含需要审批的危险操作：${danger.map((d) => `第 ${d.i + 1} 步（${d.why}）`).join('；')}`, code: 'needs-approval', needs_approval: true, dangerous_steps: danger, hint: '确认后在 act 参数加 approve:true 重新调用' };
      }
    }
    if (a._stoppedCheck) { /* reserved */ }

    const owner = String(a._owner || a.owner || engineOpts.owner || 'mcp-client');
    const lockTimeout = clamp(toInt(a.lock_timeout_ms, 30000), 100, 300000);
    let active = null;
    const tLock = Date.now();
    try {
      active = await waitForLock(owner, lockTimeout, (p) => emitProgress(a._onProgress, { phase: 'queued', ...p }));
    } catch (err) {
      return { error: err.message, code: err.code || 'busy', active: err.active || null };
    }
    active.label = steps.map((s) => actionOf(s || {})).slice(0, 4).join(' → ') + (steps.length > 4 ? ' …' : '');
    const queueWaitMs = Date.now() - tLock;

    try {
      const obs = resolveObs(a.observation_id);
      const windowSelArg = a.window !== undefined && a.window !== null && String(a.window) !== '' ? String(a.window) : (obs ? obs.window_selector : 'auto');
      const target = {
        app: (obs && obs.app) || a.app || '',
        pid: (obs && obs.pid) || 0,
        window: obs ? obs.window : null,
        windowId: obs ? obs.windowId : 0,
        windowSelector: windowSelArg || 'auto',
      };
      const needFreshTarget = (a.app && (!obs || String(obs.app).toLowerCase() !== String(a.app).toLowerCase()))
        || (a.window !== undefined && a.window !== null && String(a.window) !== '' && (!obs || String(a.window) !== String(obs.window_selector || 'auto')))
        || !target.pid && (IS_MAC || IS_WIN);
      if (needFreshTarget) {
        const st = await getAppState(a.app || target.app, 80, target.windowSelector);
        if (st.error) return { error: st.error };
        target.app = st.app; target.pid = st.pid; target.window = st.window; target.windowId = st.windowId;
        state.current = { app: st.app, pid: st.pid, elements: dedupeElements(st.elements), window: st.window, windowId: st.windowId, windows: st.windows || [], windowSelector: target.windowSelector, ocr_boxes: [], shot_hash: '', at: new Date().toISOString() };
      }

      const stopOnError = a.stop_on_error !== false;
      const verifyEnabled = a.verify !== false;
      const settleMs = toInt(a.settle_ms, 120);
      const maxElements = a.max_elements || 100;
      const started = Date.now();
      const results = [];
      const diag = { needed: false, error: '' };
      let failed = false;

      // 起始截图 hash（供 screenshot_changed / pixel_diff 断言）
      let beforeShotHash = state.current && state.current.shot_hash ? state.current.shot_hash : '';
      if (!beforeShotHash && steps.some((s) => {
        const v = (s && s.verify) || s || {};
        return v.screenshot_changed !== undefined || v.pixel_diff !== undefined || s.wait_for || actionOf(s || {}) === 'wait_for';
      })) {
        const cap = await captureTarget({ window: state.current ? state.current.window : target.window, windowId: state.current ? state.current.windowId : target.windowId });
        if (cap.ok) beforeShotHash = cap.hash;
      }

      if (dryRun) {
        for (let i = 0; i < steps.length; i++) {
          const step = steps[i] && typeof steps[i] === 'object' ? steps[i] : {};
          const type = actionOf(step);
          let planned = '';
          if (['click', 'double_click', 'right_click', 'drag', 'type'].includes(type)) {
            const pos = resolveCoord(step, obs, a);
            if (pos.error) {
              results.push({ index: i, type, ok: false, error: pos.error, ms: 0 });
              failed = true;
              if (stopOnError) break;
              continue;
            }
            planned = `(${pos.x},${pos.y})${pos.ocr ? ` OCR "${pos.ocr.text}"` : pos.el ? ` → ${pos.el.role || 'Element'} "${pos.el.title || pos.el.desc || pos.el.value || ''}"` : ''}`;
          }
          results.push({ index: i, type, ok: true, dry_run: true, detail: planned ? `将操作 ${planned}` : `将执行 ${type}`, ms: 0 });
        }
      } else {
        for (let i = 0; i < steps.length; i++) {
          const step = steps[i] && typeof steps[i] === 'object' ? steps[i] : {};
          const type = actionOf(step);
          if (active.cancelled) {
            results.push({ index: i, type, ok: false, error: active.cancelReason || '已取消', cancelled: true, ms: 0 });
            failed = true;
            diag.needed = true;
            diag.error = '操作已被取消';
            break;
          }
          emitProgress(a._onProgress, { phase: 'step', index: i, total: steps.length, type, message: `第 ${i + 1}/${steps.length} 步：${type}` });
          const beforeWindow = state.current ? state.current.window : target.window;
          const t0 = Date.now();
          let res;
          try {
            res = await executeStep(step, { obs, target, opts: a, beforeWindow, beforeShotHash, active });
          } catch (err) {
            if (err && err.code === 'cancelled') {
              res = { ok: false, error: err.message, cancelled: true };
              diag.error = err.message;
            } else {
              res = { ok: false, error: (err && err.message) || String(err) };
            }
          }
          let verifyNote = '';
          let verified = true;
          let inputVerify = null;

          if (res.ok && verifyEnabled && !res.nosettle) {
            if (settleMs > 0) await sleep(settleMs);
            if (IS_MAC || IS_WIN) {
              const fresh = await refreshTarget(target, maxElements);
              if (!fresh.ok) {
                verified = false;
                verifyNote = '状态刷新失败：' + (fresh.error || 'unknown');
              } else if (target.windowId && state.current && state.current.window) {
                target.window = state.current.window;
                target.windowId = state.current.windowId || target.windowId;
              }
            }
            const explicit = step.verify && typeof step.verify === 'object' ? step.verify : null;
            if (explicit && res.ok && !res.cancelled) {
              const rv = await waitForSpec(explicit, { obs, target, opts: a, beforeWindow, beforeShotHash, active }, { timeoutMs: explicit.timeout_ms ?? step.verify_timeout_ms ?? a.verify_timeout_ms ?? 1200, intervalMs: 150 });
              if (!rv.ok) {
                res.ok = false;
                res.error = (rv.timed_out ? '本步校验超时：' : '本步校验未通过：') + rv.detail;
              } else {
                res.detail += ` · 校验通过（${rv.detail}）`;
              }
            }
            // P1：输入后校验字段值是否变化/包含输入内容
            if (res.ok && type === 'type' && step.verify_input !== false && typeof res.expect_text === 'string') {
              const want = res.expect_text.trim();
              const els = state.current ? state.current.elements || [] : [];
              const hit = !want || els.some((el) => {
                const hay = [el.value, el.title, el.desc].map((v) => String(v || '')).join('\n');
                return hay.includes(want.slice(0, Math.min(24, want.length)));
              });
              inputVerify = hit;
              if (!hit) {
                verified = false;
                verifyNote = (verifyNote ? verifyNote + '；' : '') + `输入后控件树暂未读到「${want.slice(0, 20)}」（部分应用不暴露输入值）`;
                if (step.strict_input_verify === true) {
                  res.ok = false;
                  res.error = '输入校验失败：控件树未读到输入内容';
                }
              }
            }
          } else if (res.ok && verifyEnabled && !res.nosettle) {
            if (settleMs > 0) await sleep(settleMs);
          }

          const ms = Date.now() - t0;
          const item = {
            index: i, type, ok: Boolean(res.ok),
            detail: res.ok ? res.detail || '' : '',
            error: res.ok ? '' : res.error || '失败',
            method: res.method || '', ms, verified, verify_note: verifyNote,
            cancelled: Boolean(res.cancelled),
          };
          if (inputVerify !== null) item.input_verified = inputVerify;
          results.push(item);
          if (!res.ok) {
            failed = true;
            if (!diag.needed) { diag.needed = true; diag.error = res.error || '失败'; }
            if (stopOnError || res.cancelled) break;
          }
        }
      }

      const okCount = results.filter((r) => r.ok).length;
      const totalMs = Date.now() - started;
      const cancelled = results.some((r) => r.cancelled) || active.cancelled;
      const lines = [];
      lines.push(`${failed ? (cancelled ? '⏹' : '❌') : '✅'} act ${cancelled ? '已取消' : failed ? '部分失败' : '完成'}：${okCount}/${steps.length} 步成功，耗时 ${(totalMs / 1000).toFixed(2)}s${dryRun ? '（dry-run 未执行）' : ''}${queueWaitMs > 300 ? `（排队等待 ${queueWaitMs}ms）` : ''}`);
      for (const r of results) {
        const status = r.ok ? '✓' : '✗';
        const detail = r.ok ? r.detail : `失败：${r.error}`;
        lines.push(`${status} ${r.index + 1}. ${r.type}${dryRun ? '' : ` (${r.ms}ms)`} — ${detail || 'ok'}`);
        if (r.ok && r.verified === false && r.verify_note) lines.push(`   ⚠ 本地校验：${r.verify_note}`);
        if (r.ok && r.input_verified === false) lines.push('   ⚠ 输入校验：控件树未读到输入内容');
      }
      if (failed) {
        const firstBad = results.find((r) => !r.ok);
        lines.push('', cancelled ? `已按取消请求中止，未完成步骤：${steps.length - results.length} 步。` : `未完成步骤：${steps.length - results.length} 步（已停止）。建议：调用 observe 查看当前界面后再继续；若后台模式不适用，可在对应步骤加 background:false。`);
        if (firstBad) lines.push(`首个失败：第 ${firstBad.index + 1} 步 — ${firstBad.error}`);
      } else if (!dryRun) {
        lines.push('', `已本地逐步校验；当前目标应用控件数：${state.current && state.current.elements ? state.current.elements.length : 0}。`);
      }

      let shot = null;
      // P1：失败自动附当前截图和最新控件树
      const wantShot = a.include_screenshot || (failed && a.include_diagnostics !== false);
      if (wantShot && !dryRun) {
        const curWindow = state.current ? state.current.window : target.window;
        const curId = state.current ? state.current.windowId : target.windowId;
        const cap = await captureTarget({ window: curWindow, windowId: curId });
        if (cap.ok) shot = cap;
        else lines.push(`screenshot_warning: ${cap.error}`);
      }
      if (failed && !dryRun && a.include_diagnostics !== false) {
        const els = state.current ? state.current.elements || [] : [];
        lines.push('', `诊断信息：最新控件树 ${els.length} 个（前 ${Math.min(12, els.length)} 条）：`, formatElements(els.slice(0, 12)));
        if (state.current && state.current.window) lines.push(`当前窗口：x=${state.current.window.x} y=${state.current.window.y} w=${state.current.window.w} h=${state.current.window.h} windowId=${state.current.windowId || 0}`);
      }

      const images = [];
      if (shot && shot.data) {
        if (shot.file && !(a.include_screenshot) && failed) {
          // 诊断图也随结果返回
        }
        images.push({ mime: shot.mime, data: shot.data });
      }
      if (shot) lines.push('', shot.note);

      const meta = {
        ok: !failed, cancelled, steps: results, total_ms: totalMs,
        queue_wait_ms: queueWaitMs, dry_run: dryRun, diagnostics: failed ? { attached: Boolean(shot), error: diag.error } : null,
        target: { app: target.app, pid: target.pid, windowId: target.windowId },
      };
      audit({
        tool: 'act', ok: !failed, cancelled, app: target.app, pid: target.pid,
        steps: steps.map((s) => ({ type: actionOf(s || {}), element: (s && (s.element ?? s.ocr_text ?? s.title ?? s.role)) || undefined })),
        ok_steps: okCount, total_steps: steps.length, total_ms: totalMs, dry_run: dryRun,
        source: a._source || '', client: a._client || '', owner, user: a._user || '',
      });
      emitProgress(a._onProgress, { phase: 'done', ok: !failed, message: failed ? (cancelled ? '已取消' : '部分失败') : '完成' });
      return { text: lines.join('\n'), images, isError: failed || results.some((r) => !r.ok), meta };
    } catch (err) {
      audit({ tool: 'act', ok: false, error: (err && err.message) || String(err), source: a._source || '', client: a._client || '' });
      return { error: (err && err.message) || String(err), code: err && err.code };
    } finally {
      releaseLock(active);
    }
  }

  async function control(args = {}) {
    const action = String(args.action || args.command || 'status').toLowerCase();
    let r;
    if (action === 'stop') r = stopAll(args.reason || '全局停止');
    else if (action === 'resume') r = resumeAll();
    else if (action === 'cancel') r = cancelActiveAction(args.reason || '取消当前操作');
    else if (action === 'status') r = { ok: true, ...getActionState() };
    else return { ok: false, error: `未知 control 动作：${action}（支持 stop / resume / cancel / status）` };
    audit({ tool: 'control', action, reason: args.reason || '', ok: r.ok !== false, source: args._source || 'mcp', client: args._client || '' });
    return r;
  }

  return { observe, act, control, status, listApps };
}

module.exports = {
  createEngine, status, listApps, VERSION,
  getActionState, cancelActiveAction, stopAll, resumeAll, isStopped,
};
