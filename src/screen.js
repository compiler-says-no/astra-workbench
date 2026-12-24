'use strict';

/**
 * 跨平台屏幕控制（零第三方依赖）：
 *  - Windows：PowerShell + .NET/P-Invoke（System.Drawing 截图，user32 鼠标/键盘事件）
 *  - macOS  ：screencapture 截图，JXA/CoreGraphics 鼠标与滚轮，osascript/System Events 键盘
 *
 * 坐标约定：所有鼠标坐标都使用 screenshot() 返回的图片像素坐标（左上角为 0,0）。
 *  - macOS 截图会被缩放到逻辑分辨率（Retina 屏的 2x 像素合并），与鼠标点击坐标一致
 *  - Windows 进程声明 DPI 感知，截图与鼠标坐标都使用物理像素
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const br = require('./browser-read');
const x11 = require('./screen-x11');

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const IS_LINUX = process.platform === 'linux';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Windows 子进程可能按 OEM 代码页（中文系统为 GBK）输出；UTF-8 出现替换字符时用 GBK 兜底
// 子进程输出可能按 OEM 代码页（中文系统 GBK）或 UTF-16 编码；UTF-8 出现替换字符时依次兜底
function decodeText(buf) {
  const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf || ''), 'utf8');
  // 先按 BOM 判定编码
  if (raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) {
    return raw.slice(3).toString('utf8');
  }
  if (raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xfe) {
    return raw.slice(2).toString('utf16le');
  }
  if (raw.length >= 2 && raw[0] === 0xfe && raw[1] === 0xff) {
    return raw.slice(2).swap16().toString('utf16le');
  }
  const utf8 = raw.toString('utf8');
  if (!utf8 || !utf8.includes('\uFFFD')) return utf8;
  const tries = ['gbk', 'utf16le', 'utf16be', 'latin1'];
  for (const enc of tries) {
    try {
      const dec = new TextDecoder(enc).decode(raw);
      if (dec && !dec.includes('\uFFFD')) return dec;
    } catch (_) {}
  }
  return utf8;
}

// Windows PowerShell 5.1 默认按 OEM 代码页写 stdout，统一改成 UTF-8（无 BOM）
const PS_UTF8_PREFIX =
  "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [Console]::OutputEncoding;\n";

function runCmd(file, args, opts = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(file, args, {
        env: { ...process.env, ...(opts.env || {}) },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ code: -1, stdout: '', stderr: err.message });
      return;
    }
    let stdoutBufs = [];
    let stderrBufs = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      if (settled) return;
      try {
        child.kill('SIGKILL');
      } catch (_) {
        /* ignore */
      }
      stderrBufs.push(Buffer.from('\n(命令执行超时)', 'utf8'));
    }, opts.timeout || 20000);
    child.stdout.on('data', (d) => {
      if (stdoutBytes < 200000) {
        stdoutBufs.push(d);
        stdoutBytes += d.length;
      }
    });
    child.stderr.on('data', (d) => {
      if (stderrBytes < 200000) {
        stderrBufs.push(d);
        stderrBytes += d.length;
      }
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: -1, stdout: decodeText(Buffer.concat(stdoutBufs)), stderr: decodeText(Buffer.concat(stderrBufs)) + '\n' + err.message });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code === null ? -1 : code, stdout: decodeText(Buffer.concat(stdoutBufs)), stderr: decodeText(Buffer.concat(stderrBufs)) });
    });
    if (opts.input != null) child.stdin.write(opts.input);
    child.stdin.end();
  });
}

/* ------------------------------ 通用 ------------------------------ */

function shotDir() {
  const dir = path.join(os.tmpdir(), 'astra-workbench-shots');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function cleanupOldShots(dir) {
  try {
    const files = fs
      .readdirSync(dir)
      .filter((f) => /^shot-/.test(f))
      .map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const x of files.slice(20)) {
      try {
        fs.unlinkSync(path.join(dir, x.f));
      } catch (_) {
        /* ignore */
      }
    }
  } catch (_) {
    /* ignore */
  }
}

function toInt(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : fallback;
}

/* ------------------------------ macOS ------------------------------ */

const MAC_KEYCODES = {
  return: 36,
  enter: 36,
  tab: 48,
  space: 49,
  delete: 51,
  backspace: 51,
  escape: 53,
  esc: 53,
  left: 123,
  right: 124,
  down: 125,
  up: 126,
  home: 115,
  end: 119,
  pageup: 116,
  pagedown: 121,
  f1: 122,
  f2: 120,
  f3: 99,
  f4: 118,
  f5: 96,
  f6: 97,
  f7: 98,
  f8: 100,
  f9: 101,
  f10: 109,
  f11: 103,
  f12: 111,
};

const MAC_MODS = {
  cmd: 'command down',
  command: 'command down',
  meta: 'command down',
  ctrl: 'control down',
  control: 'control down',
  alt: 'option down',
  option: 'option down',
  opt: 'option down',
  shift: 'shift down',
};

let _cachedMacBounds = null;

async function macBounds(force) {
  if (_cachedMacBounds && !force) return _cachedMacBounds;
  const r = await runCmd('osascript', ['-e', 'tell application "Finder" to get bounds of window of desktop'], { timeout: 8000 });
  const m = r.stdout.trim().match(/(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)/);
  if (!m) return null;
  const x1 = Number(m[1]);
  const y1 = Number(m[2]);
  const x2 = Number(m[3]);
  const y2 = Number(m[4]);
  if (x2 <= x1 || y2 <= y1) return null;
  _cachedMacBounds = { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
  return _cachedMacBounds;
}

function invalidateMacBounds() { _cachedMacBounds = null; }

async function macListDisplays() {
  const script = `
ObjC.import('CoreGraphics');
var n = $.CGDisplayCount(0);
var ids = Ref();
$.CGGetActiveDisplayList(n, ids, Ref());
var out = [];
for (var i = 0; i < n; i++) {
  var id = ids[i];
  var b = $.CGDisplayBounds(id);
  out.push({ id: String(id), index: i, x: Math.round(b.origin.x), y: Math.round(b.origin.y), w: Math.round(b.size.width), h: Math.round(b.size.height) });
}
JSON.stringify(out);`;
  const r = await runCmd('osascript', ['-l', 'JavaScript', '-e', script], { timeout: 8000 });
  const out = String(r.stdout || '').trim();
  try {
    const arr = JSON.parse(out);
    if (Array.isArray(arr) && arr.length) return arr;
  } catch (_) { /* 落到单屏兜底 */ }
  const b = await macBounds();
  return b ? [{ index: 0, ...b }] : [];
}

async function listDisplays() {
  if (IS_MAC) {
    const displays = await macListDisplays();
    return { result: `共检测到 ${displays.length} 个显示器`, displays };
  }
  if (IS_WIN) {
    const r = await psRun(
      "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Screen]::AllScreens | ForEach-Object { $b=$_.Bounds; Write-Output ($b.X.ToString()+','+$b.Y.ToString()+','+$b.Width.ToString()+','+$b.Height.ToString()+','+$_.DeviceName) }",
      {},
      8000
    );
    const displays = String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean).map((line, i) => {
      const p = line.split(',');
      return { index: i, x: Number(p[0]) || 0, y: Number(p[1]) || 0, w: Number(p[2]) || 0, h: Number(p[3]) || 0, device: p[4] || '' };
    }).filter((d) => d.w > 0 && d.h > 0);
    if (displays.length) return { result: `共检测到 ${displays.length} 个显示器`, displays };
    const s = await screenSize();
    return { result: '检测到 1 个显示器', displays: [{ index: 0, x: 0, y: 0, w: s.w, h: s.h }] };
  }
  if (IS_LINUX) {
    const g = await x11.monitorGeometry();
    if (g) return { result: '检测到 1 个显示器', displays: [{ index: 0, x: 0, y: 0, w: g.width, h: g.height }] };
  }
  return { error: '当前系统暂不支持枚举显示器' };
}

async function screenshotMac(region, opts = {}) {
  const dir = shotDir();
  const stamp = Date.now();
  const jpg = path.join(dir, `shot-${stamp}.jpg`);
  const png = path.join(dir, `shot-${stamp}.png`);

  const hasRegion = region && region.w > 0 && region.h > 0;
  const dispNum = opts.display != null ? Math.max(1, toInt(opts.display, 0) + 1) : 1;
  // bounds 与截图命令并行：首轮 osascript 取尺寸的耗时被截图进程掩盖，避免串行叠加
  const boundsPromise = macBounds();
  let r;
  if (hasRegion) {
    r = await runCmd('screencapture', ['-x', '-t', 'jpeg', '-R', `${region.x},${region.y},${region.w},${region.h}`, jpg], { timeout: 15000 });
  } else {
    r = await runCmd('screencapture', ['-x', '-t', 'jpeg', '-D', String(dispNum), jpg], { timeout: 15000 });
  }
  let outFile = fs.existsSync(jpg) ? jpg : null;
  let mime = 'image/jpeg';

  // 兜底：直出 jpeg 失败时退回 png，再用 sips 转 jpeg（老系统/编码异常才走到）
  if (!outFile) {
    r = await runCmd('screencapture', ['-x', png], { timeout: 15000 });
    if (r.code !== 0 || !fs.existsSync(png)) {
      return {
        error: `截图失败：${(r.stderr || 'screencapture 无法执行').trim()}。macOS 需要授予屏幕录制权限：打开「系统设置 → 隐私与安全性 → 屏幕录制」，勾选「Astra 工作台」（开发模式运行的是 Electron / 终端 / Node），授权后完全退出并重新打开应用再重试。`,
      };
    }
    const c = await runCmd('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '78', png, '--out', jpg], { timeout: 15000 });
    outFile = fs.existsSync(jpg) ? jpg : png;
    mime = outFile.endsWith('.png') ? 'image/png' : 'image/jpeg';
    if (outFile === jpg) { try { fs.unlinkSync(png); } catch (_) { /* ignore */ } }
  }

  // 尺寸：区域用请求区域，整屏用缓存 bounds；都拿不到才回退 sips 探测
  const bounds = await boundsPromise;
  let w = hasRegion ? region.w : bounds ? bounds.w : 0;
  let h = hasRegion ? region.h : bounds ? bounds.h : 0;
  if (!w || !h) {
    const info = await runCmd('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', outFile], { timeout: 8000 });
    const mw = info.stdout.match(/pixelWidth:\s*(\d+)/);
    const mh = info.stdout.match(/pixelHeight:\s*(\d+)/);
    if (mw && mh) { w = Number(mw[1]); h = Number(mh[1]); }
  }
  if (!w || !h) return { error: '截图失败：无法读取截图尺寸' };

  let data = '';
  try {
    data = fs.readFileSync(outFile).toString('base64');
  } finally {
    for (const f of [outFile, png, jpg]) { try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch (_) {} }
  }
  const regionNote = hasRegion
    ? `这是屏幕区域 (${region.x}, ${region.y}, ${region.w}x${region.h}) 的截图；图中坐标 (px, py) 对应的整屏坐标为 (${region.x}+px, ${region.y}+py)。`
    : '打开的是主显示屏，鼠标坐标直接使用这张截图的像素坐标，左上角为 (0,0)。';
  return {
    result: `截图成功：${hasRegion ? '区域' : '屏幕'} ${w}x${h} 像素。${regionNote}（截图仅保存在内存，不落盘）`,
    images: [{ mime, data }],
  };
}

async function macClick(x, y, button, count) {
  const btn = button === 'right' ? 1 : button === 'middle' ? 2 : 0;
  const script = `
ObjC.import('ApplicationServices');
ObjC.import('CoreGraphics');
if (!$.AXIsProcessTrusted()) {
  JSON.stringify({ error: 'NO_AX' });
} else {
  var x = ${toInt(x, 0)}, y = ${toInt(y, 0)}, button = ${btn}, count = ${Math.min(Math.max(toInt(count, 1), 1), 3)};
  var moveType = 5;
  var downType = button === 0 ? 1 : (button === 1 ? 3 : 25);
  var upType = button === 0 ? 2 : (button === 1 ? 4 : 26);
  function post(t, cs) {
    var e = $.CGEventCreateMouseEvent(null, t, $.CGPointMake(x, y), button);
    if (cs) { $.CGEventSetIntegerValueField(e, 1, cs); }
    $.CGEventPost(0, e);
  }
  post(moveType, 0);
  delay(0.05);
  post(downType, 1); delay(0.05); post(upType, 1);
  for (var i = 2; i <= count; i++) { delay(0.09); post(downType, i); delay(0.04); post(upType, i); }
  delay(0.03);
  JSON.stringify({ ok: true });
}`;
  const r = await runCmd('osascript', ['-l', 'JavaScript', '-e', script], { timeout: 15000 });
  return parseJxaResult(r, '点击');
}

async function macDrag(x1, y1, x2, y2, duration) {
  const steps = 18;
  const script = `
ObjC.import('ApplicationServices');
ObjC.import('CoreGraphics');
if (!$.AXIsProcessTrusted()) {
  JSON.stringify({ error: 'NO_AX' });
} else {
  var x1 = ${toInt(x1, 0)}, y1 = ${toInt(y1, 0)}, x2 = ${toInt(x2, 0)}, y2 = ${toInt(y2, 0)};
  function post(t, x, y) {
    var e = $.CGEventCreateMouseEvent(null, t, $.CGPointMake(x, y), 0);
    $.CGEventPost(0, e);
  }
  post(5, x1, y1); delay(0.06);
  post(1, x1, y1); delay(0.08);
  for (var i = 1; i <= ${steps}; i++) {
    var x = Math.round(x1 + (x2 - x1) * i / ${steps});
    var y = Math.round(y1 + (y2 - y1) * i / ${steps});
    post(6, x, y); delay(0.012);
  }
  post(6, x2, y2); delay(0.05);
  post(2, x2, y2); delay(0.05);
  JSON.stringify({ ok: true });
}`;
  const r = await runCmd('osascript', ['-l', 'JavaScript', '-e', script], { timeout: 20000 });
  const res = parseJxaResult(r, '拖拽');
  if (res.error) return res;
  await sleep(50);
  return { result: `已从 (${toInt(x1, 0)}, ${toInt(y1, 0)}) 拖拽到 (${toInt(x2, 0)}, ${toInt(y2, 0)})` };
}

function normalizeDragPoints(points) {
  if (!Array.isArray(points)) return [];
  return points
    .map((p) => {
      if (p && typeof p === 'object') return { x: toInt(p.x, Number(p.fromX)), y: toInt(p.y, Number(p.fromY)) };
      return null;
    })
    .filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y))
    .map((p) => ({ x: p.x, y: p.y }));
}

async function macDragPath(points) {
  const pts = normalizeDragPoints(points);
  if (pts.length < 2) return { error: '轨迹拖拽至少需要 2 个坐标点（[{x,y}, ...]）' };
  const script = `
ObjC.import('ApplicationServices');
ObjC.import('CoreGraphics');
if (!$.AXIsProcessTrusted()) {
  JSON.stringify({ error: 'NO_AX' });
} else {
  var pts = ${JSON.stringify(pts)};
  function post(t, x, y) {
    var e = $.CGEventCreateMouseEvent(null, t, $.CGPointMake(x, y), 0);
    $.CGEventPost(0, e);
  }
  post(5, pts[0].x, pts[0].y); delay(0.06);
  post(1, pts[0].x, pts[0].y); delay(0.08);
  for (var s = 0; s < pts.length - 1; s++) {
    var a = pts[s], b = pts[s + 1];
    for (var i = 1; i <= 6; i++) {
      var x = Math.round(a.x + (b.x - a.x) * i / 6);
      var y = Math.round(a.y + (b.y - a.y) * i / 6);
      post(6, x, y); delay(0.012);
    }
  }
  post(6, pts[pts.length - 1].x, pts[pts.length - 1].y); delay(0.05);
  post(2, pts[pts.length - 1].x, pts[pts.length - 1].y); delay(0.05);
  JSON.stringify({ ok: true });
}`;
  const r = await runCmd('osascript', ['-l', 'JavaScript', '-e', script], { timeout: 20000 });
  const res = parseJxaResult(r, '轨迹拖拽');
  if (res.error) return res;
  await sleep(50);
  const last = pts[pts.length - 1];
  return { result: `已沿 ${pts.length} 个坐标点完成轨迹拖拽：起 (${pts[0].x}, ${pts[0].y}) → 终 (${last.x}, ${last.y})` };
}

function parseJxaResult(r, actionName) {
  const out = (r.stdout || '').trim();
  if (out) {
    try {
      const j = JSON.parse(out);
      if (j.error === 'NO_AX') {
        return {
          error: `没有辅助功能权限，无法${actionName}。请打开 macOS「系统设置 → 隐私与安全性 → 辅助功能」，把运行本应用的「终端」（或 iTerm/node）打开开关后重试。`,
        };
      }
      if (j.error) return { error: String(j.error) };
      return { ok: true };
    } catch (_) {
      /* fallthrough */
    }
  }
  if (r.code !== 0) return { error: (r.stderr || 'osascript 执行失败').trim().slice(0, 300) };
  return { ok: true };
}

async function macTypeText(text) {
  const p = await runCmd('pbcopy', [], { input: String(text) });
  if (p.code !== 0) return { error: '写入剪贴板失败：' + p.stderr.trim() };
  await sleep(120);
  const r = await runCmd('osascript', ['-e', 'tell application "System Events" to keystroke "v" using {command down}'], {
    timeout: 15000,
  });
  const res = parseJxaResult(r, '输入文字');
  if (res.error) return res;
  await sleep(60);
  return { result: `已输入 ${String(text).length} 个字符` };
}

async function macKeyPress(keys) {
  const parts = String(keys || '')
    .split('+')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!parts.length) return { error: 'keys 不能为空' };
  const keyRaw = parts.pop();
  const mods = [];
  for (const p of parts) {
    const m = MAC_MODS[p.toLowerCase()];
    if (!m) return { error: `不认识的修饰键：${p}（支持 cmd/ctrl/alt/option/shift）` };
    mods.push(m);
  }
  const using = mods.length ? ` using {${mods.join(', ')}}` : '';
  const named = MAC_KEYCODES[keyRaw.toLowerCase()];
  let stmt;
  if (named !== undefined) {
    stmt = `key code ${named}${using}`;
  } else if ([...keyRaw].length === 1) {
    stmt = `keystroke ${JSON.stringify(keyRaw)}${using}`;
  } else {
    return { error: `不认识的按键：${keyRaw}（可用：Enter/Tab/Escape/Backspace/Delete/Space/方向键/Home/End/PageUp/PageDown/F1-F12 或单个字符）` };
  }
  const r = await runCmd('osascript', ['-e', `tell application "System Events" to ${stmt}`], { timeout: 15000 });
  const res = parseJxaResult(r, '按键');
  if (res.error) return res;
  await sleep(60);
  return { result: `已按下 ${String(keys).trim()}` };
}

async function macScroll(direction, amount) {
  const n = Math.min(Math.max(toInt(amount, 3), 1), 50);
  const horizontal = direction === 'left' || direction === 'right';
  const unit = direction === 'up' || direction === 'left' ? 1 : -1;
  const script = `
ObjC.import('ApplicationServices');
ObjC.import('CoreGraphics');
if (!$.AXIsProcessTrusted()) {
  JSON.stringify({ error: 'NO_AX' });
} else {
  for (var i = 0; i < ${n}; i++) {
    var e = $.CGEventCreateScrollWheelEvent(null, 0, 1, ${unit});
    ${horizontal ? '$.CGEventSetFlags(e, 0x00020000);' : ''}
    $.CGEventPost(0, e);
    delay(0.03);
  }
  JSON.stringify({ ok: true });
}`;
  const r = await runCmd('osascript', ['-l', 'JavaScript', '-e', script], { timeout: 15000 });
  const res = parseJxaResult(r, '滚动');
  if (res.error) return res;
  return { result: `已向${direction}滚动 ${n} 格` };
}

/* ------------------------------ Windows ------------------------------ */

const PS_DEFS = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
`;

const PS_MOUSE_TYPE = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Threading;
public class AstraMouse {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, int data, UIntPtr extra);
  public static void Click(int x, int y, int button, int count) {
    SetProcessDPIAware();
    SetCursorPos(x, y);
    Thread.Sleep(90);
    uint down = button == 2 ? 0x0008u : (button == 3 ? 0x0020u : 0x0002u);
    uint up = button == 2 ? 0x0010u : (button == 3 ? 0x0040u : 0x0004u);
    for (int i = 0; i < count; i++) {
      mouse_event(down, 0, 0, 0, UIntPtr.Zero);
      Thread.Sleep(40);
      mouse_event(up, 0, 0, 0, UIntPtr.Zero);
      Thread.Sleep(90);
    }
  }
  public static void Scroll(int delta) {
    mouse_event(0x0800u, 0, 0, delta, UIntPtr.Zero);
  }
}
"@
`;

function psRun(script, env, timeout) {
  return runCmd('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_UTF8_PREFIX + script], {
    env: { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', ...(env || {}) },
    timeout: timeout || 30000,
  });
}

/* ---------------- Windows 编译版屏幕助手 ----------------
 * 企业受管 Windows 的 PowerShell 常处于受限语言模式（AppLocker/WDAC 禁 Add-Type），
 * 截图/鼠标/键盘全部失败（"Cannot create type..."）。
 * 优先 spawn 编译好的 astra-win-helper.exe（src/win-helper.cs，构建时随包编译），
 * 无助手或解析失败时回退 PowerShell 路径。 */
let winHelperPathCache = undefined;
function findWinHelper() {
  if (winHelperPathCache !== undefined) return winHelperPathCache;
  const p = path.join(__dirname, 'astra-win-helper.exe');
  winHelperPathCache = process.platform === 'win32' && fs.existsSync(p) ? p : '';
  return winHelperPathCache;
}
function parseHelperJson(stdout) {
  const raw = String(stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
  try { const j = JSON.parse(raw); return j && typeof j === 'object' ? j : null; } catch (_) { return null; }
}
// 返回助手 JSON 结果；无助手返回 null（调用方走 PS 回退）；助手报错返回 {error}
async function winHelper(cmd, args = [], env = {}, timeout = 15000) {
  const bin = findWinHelper();
  if (!bin) return null;
  const r = await runCmd(bin, [cmd, ...args.map(String)], { env: env || {}, timeout });
  const j = parseHelperJson(r.stdout);
  if (!j) return { error: ('助手无有效输出' + (r.stderr ? '：' + String(r.stderr).trim().slice(0, 160) : '')) };
  return j.error ? { error: String(j.error) } : j;
}

async function screenshotWin(region) {
  const dir = shotDir();
  const file = path.join(dir, `shot-${Date.now()}.jpg`);
  const rx = region && region.w > 0 ? region.x : 0;
  const ry = region && region.h > 0 ? region.y : 0;
  const rw = region && region.w > 0 ? region.w : 0;
  const rh = region && region.h > 0 ? region.h : 0;
  // 编译助手优先（受限语言模式下 PowerShell Add-Type 被禁）
  const hs = await winHelper('screenshot', [rx, ry, rw, rh, file], {}, 20000);
  let hw = 0, hh = 0, hx = 0, hy = 0;
  if (hs) {
    if (hs.error || !fs.existsSync(file)) return { error: `截图失败：${hs.error || '助手无输出'}` };
    hw = Number(hs.w) || 0; hh = Number(hs.h) || 0; hx = Number(hs.x) || 0; hy = Number(hs.y) || 0;
  } else {
  const script = `
${PS_DEFS}
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class AstraDpi { [DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); }
"@
[AstraDpi]::SetProcessDPIAware() | Out-Null
$vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
$primary = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$rx = ${rx}; $ry = ${ry}; $rw = ${rw}; $rh = ${rh}
if ($rw -le 0 -or $rh -le 0) {
  $rx = $primary.X; $ry = $primary.Y; $rw = $primary.Width; $rh = $primary.Height
}
if ($rx -lt $vs.Left) { $rw -= ($vs.Left - $rx); $rx = $vs.Left }
if ($ry -lt $vs.Top) { $rh -= ($vs.Top - $ry); $ry = $vs.Top }
if ($rx + $rw -gt $vs.Right) { $rw = $vs.Right - $rx }
if ($ry + $rh -gt $vs.Bottom) { $rh = $vs.Bottom - $ry }
if ($rw -le 0 -or $rh -le 0) { throw '截图区域超出屏幕范围' }
$bmp = New-Object System.Drawing.Bitmap -ArgumentList $rw, $rh
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($rx, $ry, 0, 0, $bmp.Size)
$bmp.Save($env:ASTRA_SHOT, [System.Drawing.Imaging.ImageFormat]::Jpeg)
$g.Dispose(); $bmp.Dispose()
Write-Output ("{0}x{1}@{2},{3}" -f $rw, $rh, $rx, $ry)
`;
  const r = await psRun(script, { ASTRA_SHOT: file }, 20000);
  if (r.code !== 0 || !fs.existsSync(file)) {
    return { error: `截图失败：${(r.stderr || r.stdout || 'PowerShell 执行失败').trim().slice(0, 300)}` };
  }
  const m = (r.stdout || '').trim().match(/(\d+)x(\d+)@(-?\d+),(-?\d+)/);
  const w = m ? Number(m[1]) : 0;
  const h = m ? Number(m[2]) : 0;
  const ox = m ? Number(m[3]) : 0;
  const oy = m ? Number(m[4]) : 0;
  }
  const w = hw, h = hh, ox = hx, oy = hy;
  const hasRegion = Boolean(region && region.w > 0 && region.h > 0);
  let data = '';
  try {
    data = fs.readFileSync(file).toString('base64');
  } finally {
    try { if (fs.existsSync(file)) fs.unlinkSync(file); } catch (_) {}
  }
  const regionNote = hasRegion
    ? `这是屏幕区域 (${ox}, ${oy}, ${w}x${h}) 的截图；图中坐标 (px, py) 对应的整屏坐标为 (${ox}+px, ${oy}+py)。`
    : '打开的是主显示屏，鼠标坐标直接使用这张截图的像素坐标，左上角为 (0,0)。';
  return {
    result: `截图成功：${hasRegion ? '区域' : '屏幕'} ${w}x${h} 像素。${regionNote}（截图仅保存在内存，不落盘）`,
    images: [{ mime: 'image/jpeg', data }],
  };
}

async function winClick(x, y, button, count) {
  const btn = button === 'right' ? 2 : button === 'middle' ? 3 : 1;
  const hc = await winHelper('click', [toInt(x, 0), toInt(y, 0), btn, Math.min(Math.max(toInt(count, 1), 1), 3)], {}, 20000);
  if (hc) {
    if (hc.error) return { error: '点击失败：' + hc.error };
    return { result: `已${count > 1 ? '双击' : button === 'right' ? '右键点击' : '点击'} (${toInt(x, 0)}, ${toInt(y, 0)})` };
  }
  const script = `
${PS_MOUSE_TYPE}
[AstraMouse]::Click(${toInt(x, 0)}, ${toInt(y, 0)}, ${btn}, ${Math.min(Math.max(toInt(count, 1), 1), 3)})
`;
  const r = await psRun(script, {}, 20000);
  if (r.code !== 0) return { error: '点击失败：' + (r.stderr || r.stdout || '').trim().slice(0, 300) };
  return { result: `已${count > 1 ? '双击' : button === 'right' ? '右键点击' : '点击'} (${toInt(x, 0)}, ${toInt(y, 0)})` };
}

async function winDrag(x1, y1, x2, y2) {
  const hd = await winHelper('drag', [toInt(x1, 0), toInt(y1, 0), toInt(x2, 0), toInt(y2, 0)], {}, 25000);
  if (hd) {
    if (hd.error) return { error: '拖拽失败：' + hd.error };
    return { result: `已从 (${toInt(x1, 0)}, ${toInt(y1, 0)}) 拖拽到 (${toInt(x2, 0)}, ${toInt(y2, 0)})` };
  }
  const script = `
${PS_MOUSE_TYPE}
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Threading;
public class AstraDrag {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  public static void Run(int x1, int y1, int x2, int y2) {
    AstraMouse.SetProcessDPIAware();
    SetCursorPos(x1, y1);
    Thread.Sleep(90);
    AstraMouse.mouse_event(0x0002u, 0, 0, 0, UIntPtr.Zero);
    Thread.Sleep(80);
    for (int i = 1; i <= 18; i++) {
      SetCursorPos(x1 + (x2 - x1) * i / 18, y1 + (y2 - y1) * i / 18);
      AstraMouse.mouse_event(0x0001u, 0, 0, 0, UIntPtr.Zero);
      Thread.Sleep(14);
    }
    SetCursorPos(x2, y2);
    Thread.Sleep(60);
    AstraMouse.mouse_event(0x0004u, 0, 0, 0, UIntPtr.Zero);
    Thread.Sleep(60);
  }
}
"@
[AstraDrag]::Run(${toInt(x1, 0)}, ${toInt(y1, 0)}, ${toInt(x2, 0)}, ${toInt(y2, 0)})
`;
  const r = await psRun(script, {}, 25000);
  if (r.code !== 0) return { error: '拖拽失败：' + (r.stderr || r.stdout || '').trim().slice(0, 300) };
  return { result: `已从 (${toInt(x1, 0)}, ${toInt(y1, 0)}) 拖拽到 (${toInt(x2, 0)}, ${toInt(y2, 0)})` };
}

async function winDragPath(points) {
  const pts = normalizeDragPoints(points);
  if (pts.length < 2) return { error: '轨迹拖拽至少需要 2 个坐标点（[{x,y}, ...]）' };
  const xs = pts.map((p) => p.x).join(',');
  const ys = pts.map((p) => p.y).join(',');
  const n = pts.length;
  const script = `
${PS_MOUSE_TYPE}
AstraMouse.SetProcessDPIAware();
$xs = @(${xs}); $ys = @(${ys});
AstraMouse.SetCursorPos($xs[0], $ys[0]);
Start-Sleep -Milliseconds 90;
AstraMouse.mouse_event(0x0002u, 0, 0, 0, [UIntPtr]::Zero);
Start-Sleep -Milliseconds 80;
for ($s = 0; $s -lt ${n} - 1; $s++) {
  for ($i = 1; $i -le 6; $i++) {
    $x = [int]($xs[$s] + ($xs[$s + 1] - $xs[$s]) * $i / 6);
    $y = [int]($ys[$s] + ($ys[$s + 1] - $ys[$s]) * $i / 6);
    AstraMouse.SetCursorPos($x, $y);
    AstraMouse.mouse_event(0x0001u, 0, 0, 0, [UIntPtr]::Zero);
    Start-Sleep -Milliseconds 12;
  }
}
AstraMouse.SetCursorPos($xs[${n} - 1], $ys[${n} - 1]);
Start-Sleep -Milliseconds 60;
AstraMouse.mouse_event(0x0004u, 0, 0, 0, [UIntPtr]::Zero);
`;
  const r = await psRun(script, {}, 25000);
  if (r.code !== 0) return { error: '轨迹拖拽失败：' + (r.stderr || r.stdout || '').trim().slice(0, 300) };
  const last = pts[pts.length - 1];
  return { result: `已沿 ${pts.length} 个坐标点完成轨迹拖拽：起 (${pts[0].x}, ${pts[0].y}) → 终 (${last.x}, ${last.y})` };
}

async function winTypeText(text) {
  const ht = await winHelper('type', [], { ASTRA_TEXT: String(text) }, 25000);
  if (ht) {
    if (ht.error) return { error: '输入文字失败：' + ht.error };
    return { result: `已输入 ${String(text).length} 个字符` };
  }
  const script = `
${PS_DEFS}
Start-Sleep -Milliseconds 60
Set-Clipboard -Value $env:ASTRA_TEXT
Start-Sleep -Milliseconds 150
[System.Windows.Forms.SendKeys]::SendWait('^v')
Start-Sleep -Milliseconds 100
`;
  const r = await psRun(script, { ASTRA_TEXT: String(text) }, 25000);
  if (r.code !== 0) return { error: '输入文字失败：' + (r.stderr || r.stdout || '').trim().slice(0, 300) };
  return { result: `已输入 ${String(text).length} 个字符` };
}

const WIN_KEYS = {
  enter: '{ENTER}',
  return: '{ENTER}',
  tab: '{TAB}',
  space: ' ',
  escape: '{ESC}',
  esc: '{ESC}',
  backspace: '{BACKSPACE}',
  delete: '{DELETE}',
  del: '{DELETE}',
  up: '{UP}',
  down: '{DOWN}',
  left: '{LEFT}',
  right: '{RIGHT}',
  home: '{HOME}',
  end: '{END}',
  pageup: '{PGUP}',
  pagedown: '{PGDN}',
  f1: '{F1}',
  f2: '{F2}',
  f3: '{F3}',
  f4: '{F4}',
  f5: '{F5}',
  f6: '{F6}',
  f7: '{F7}',
  f8: '{F8}',
  f9: '{F9}',
  f10: '{F10}',
  f11: '{F11}',
  f12: '{F12}',
};

async function winKeyPress(keys) {
  const parts = String(keys || '')
    .split('+')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!parts.length) return { error: 'keys 不能为空' };
  const keyRaw = parts.pop();
  let mods = '';
  for (const p of parts) {
    const l = p.toLowerCase();
    if (l === 'ctrl' || l === 'control') mods += '^';
    else if (l === 'alt' || l === 'option') mods += '%';
    else if (l === 'shift') mods += '+';
    else if (l === 'cmd' || l === 'command' || l === 'meta' || l === 'win') mods += '^'; // Windows 下 cmd/win 近似映射为 ctrl
    else return { error: `不认识的修饰键：${p}（支持 ctrl/alt/shift）` };
  }
  const named = WIN_KEYS[keyRaw.toLowerCase()];
  let key;
  if (named !== undefined) key = named;
  else if ([...keyRaw].length === 1) key = keyRaw;
  else {
    return { error: `不认识的按键：${keyRaw}（可用：Enter/Tab/Escape/Backspace/Delete/方向键/Home/End/PageUp/PageDown/F1-F12 或单个字符）` };
  }
  const sendKeys = mods + key;
  const hk = await winHelper('keys', [], { ASTRA_KEYS: sendKeys }, 20000);
  if (hk) {
    if (hk.error) return { error: '按键失败：' + hk.error };
    return { result: `已按下 ${String(keys).trim()}` };
  }
  const script = `
${PS_DEFS}
[System.Windows.Forms.SendKeys]::SendWait($env:ASTRA_KEYS)
Start-Sleep -Milliseconds 80
`;
  const r = await psRun(script, { ASTRA_KEYS: sendKeys }, 20000);
  if (r.code !== 0) return { error: '按键失败：' + (r.stderr || r.stdout || '').trim().slice(0, 300) };
  return { result: `已按下 ${String(keys).trim()}` };
}

async function winScroll(direction, amount) {
  const n = Math.min(Math.max(toInt(amount, 3), 1), 50);
  const wheel = direction === 'up' || direction === 'left' ? 120 : -120;
  const horizontal = direction === 'left' || direction === 'right';
  const hsc = await winHelper('scroll', [n, wheel, horizontal ? 1 : 0], {}, 20000);
  if (hsc) {
    if (hsc.error) return { error: '滚动失败：' + hsc.error };
    return { result: `已向${direction}滚动 ${n} 格` };
  }
  const script = horizontal
    ? `
${PS_MOUSE_TYPE}
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class AstraHScroll { [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, int data, UIntPtr extra); }
"@
for ($i = 0; $i -lt ${n}; $i++) { [AstraHScroll]::mouse_event(0x01000u, 0, 0, ${wheel}, [UIntPtr]::Zero); Start-Sleep -Milliseconds 40 }
`
    : `
${PS_MOUSE_TYPE}
for ($i = 0; $i -lt ${n}; $i++) { [AstraMouse]::Scroll(${wheel}); Start-Sleep -Milliseconds 40 }
`;
  const r = await psRun(script, {}, 20000);
  if (r.code !== 0) return { error: '滚动失败：' + (r.stderr || r.stdout || '').trim().slice(0, 300) };
  return { result: `已向${direction}滚动 ${n} 格` };
}

/* ------------------------------ 对外入口 ------------------------------ */

const UNSUPPORTED = { error: '当前操作系统暂不支持屏幕控制（支持 Windows、macOS、Linux X11）' };

function clampRegion(region) {
  if (!region || typeof region !== 'object') return null;
  const x = Math.max(0, toInt(region.x, 0));
  const y = Math.max(0, toInt(region.y, 0));
  const w = Math.max(0, toInt(region.width, 0));
  const h = Math.max(0, toInt(region.height, 0));
  if (w < 8 || h < 8) return null;
  return { x, y, w, h };
}

function normalizeShot(input) {
  if (!input || typeof input !== 'object') return { region: null, display: null, bounds: null };
  if (input.display != null || input.bounds != null) {
    return { region: input.region || null, display: input.display, bounds: input.bounds || null };
  }
  return { region: input, display: null, bounds: null };
}

async function screenshot(input) {
  const opts = normalizeShot(input);
  const r = clampRegion(opts.bounds || opts.region);
  if (IS_WIN) return screenshotWin(r, opts);
  if (IS_MAC) return screenshotMac(r, opts);
  if (IS_LINUX) return x11.capture(r);
  return UNSUPPORTED;
}

async function drag(fromX, fromY, toX, toY) {
  if (![fromX, fromY, toX, toY].every((v) => Number.isFinite(Number(v)))) return { error: '起点和终点的 x、y 必须是数字坐标' };
  if (IS_WIN) return winDrag(fromX, fromY, toX, toY);
  if (IS_MAC) return macDrag(fromX, fromY, toX, toY);
  if (IS_LINUX) return x11.drag(fromX, fromY, toX, toY);
  return UNSUPPORTED;
}

async function dragPath(points) {
  if (IS_WIN) return winDragPath(points);
  if (IS_MAC) return macDragPath(points);
  if (IS_LINUX) {
    const pts = normalizeDragPoints(points);
    if (pts.length < 2) return { error: '轨迹拖拽至少需要 2 个坐标点' };
    return x11.drag(pts[0].x, pts[0].y, pts[pts.length - 1].x, pts[pts.length - 1].y);
  }
  return UNSUPPORTED;
}

async function click(x, y, button, count) {
  if (!Number.isFinite(Number(x)) || !Number.isFinite(Number(y))) return { error: 'x、y 必须是数字坐标' };
  const b = ['left', 'right', 'middle'].includes(button) ? button : 'left';
  const c = toInt(count, 1);
  if (IS_WIN) return winClick(x, y, b, c);
  if (IS_MAC) return macClick(x, y, b, c);
  if (IS_LINUX) return x11.click(x, y, b, c);
  return UNSUPPORTED;
}

async function typeText(text) {
  if (typeof text !== 'string' || !text.length) return { error: 'text 不能为空' };
  if (IS_WIN) return winTypeText(text);
  if (IS_MAC) return macTypeText(text);
  if (IS_LINUX) return x11.typeText(text);
  return UNSUPPORTED;
}

async function keyPress(keys) {
  if (!String(keys || '').trim()) return { error: 'keys 不能为空' };
  if (IS_WIN) return winKeyPress(keys);
  if (IS_MAC) return macKeyPress(keys);
  if (IS_LINUX) return x11.keyPress(keys);
  return UNSUPPORTED;
}

async function scroll(direction, amount) {
  const d = ['up', 'down', 'left', 'right'].includes(direction) ? direction : 'down';
  if (IS_WIN) return winScroll(d, amount);
  if (IS_MAC) return macScroll(d, amount);
  if (IS_LINUX) return x11.scroll(d, amount);
  return UNSUPPORTED;
}

/* ------------------------------ OCR 文字识别（兜底） ------------------------------ */

function compileSwiftOnce(swiftName, binName) {
  const binDir = path.join(process.env.ASTRA_DATA_DIR ? path.resolve(process.env.ASTRA_DATA_DIR) : path.join(__dirname, '..', 'data'), 'bin');
  const bin = path.join(binDir, binName);
  const src = path.join(__dirname, swiftName);
  const hashFile = bin + '.sha256';
  try {
    const crypto = require('crypto');
    const srcHash = crypto.createHash('sha256').update(fs.readFileSync(src)).digest('hex');
    const cachedHash = fs.existsSync(hashFile) ? fs.readFileSync(hashFile, 'utf8').trim() : '';
    // 旧版本只判断文件是否存在，导致更新 swift 源码后仍继续使用旧的编译产物；现在按源码哈希判断是否需要重编译
    if (fs.existsSync(bin) && cachedHash === srcHash) return { bin };
    fs.mkdirSync(binDir, { recursive: true });
    const tmp = bin + '.tmp-' + process.pid;
    const c = require('child_process').spawnSync('swiftc', ['-O', src, '-o', tmp], { encoding: 'utf8', timeout: 90000 });
    if (c.status !== 0) {
      try { fs.unlinkSync(tmp); } catch (_) {}
      return { error: '编译系统工具失败（需要 Xcode 命令行工具）：' + String(c.stderr || '').slice(0, 200) };
    }
    // swiftc 生成的可执行文件签名标识默认取自临时文件名（astra-stt.tmp-43544 每次都不一样），
    // 会让 macOS TCC 把它当成不同程序、导致语音/麦克风权限反复失效；这里统一改成固定的签名标识
    try {
      require('child_process').spawnSync('/usr/bin/codesign', ['--force', '--sign', '-', '--identifier', 'local.astra.' + binName, tmp], { encoding: 'utf8', timeout: 20000 });
    } catch (_) {}
    fs.renameSync(tmp, bin);
    fs.writeFileSync(hashFile, srcHash);
    return { bin };
  } catch (err) {
    return { error: '找不到 swiftc：' + err.message };
  }
}

const WIN_OCR_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
function Await($op, $type) {
  $t = $asTask.MakeGenericMethod($type).Invoke($null, @($op))
  $t.Wait(-1) | Out-Null
  $t.Result
}
$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:ASTRA_OCR_IMG)) ([Windows.Storage.StorageFile])
$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if ($null -eq $engine) { throw '系统未安装 OCR 语言包（设置 → 时间和语言 → 语言 → 添加中文/英文语言包）' }
$result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
Write-Output $result.Text
`;

async function ocrImage(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return { error: '图片文件不存在：' + String(filePath || '') };
  if (IS_MAC) {
    const c = compileSwiftOnce('ocr-mac.swift', 'astra-ocr');
    if (c.error) return { error: 'OCR 不可用：' + c.error };
    const r = await runCmd(c.bin, [filePath], { timeout: 30000 });
    if (r.code !== 0) return { error: 'OCR 识别失败：' + (r.stderr || r.stdout || '未知错误').trim().slice(0, 300) };
    const text = (r.stdout || '').trim();
    return { result: text ? `OCR 识别结果（${text.length} 字符）：\n${text}` : 'OCR 没有识别到文字' };
  }
  if (IS_WIN) {
    const r = await psRun(WIN_OCR_SCRIPT, { ASTRA_OCR_IMG: filePath }, 30000);
    if (r.code !== 0) return { error: 'OCR 识别失败：' + (r.stderr || r.stdout || 'PowerShell 执行失败').trim().slice(0, 300) };
    const text = (r.stdout || '').trim();
    return { result: text ? `OCR 识别结果（${text.length} 字符）：\n${text}` : 'OCR 没有识别到文字' };
  }
  const t = await runCmd('tesseract', [filePath, 'stdout', '-l', 'chi_sim+eng'], { timeout: 30000 });
  if (t.code === 0) {
    const text = (t.stdout || '').trim();
    return { result: text ? `OCR 识别结果（${text.length} 字符）：\n${text}` : 'OCR 没有识别到文字' };
  }
  return { error: '当前系统没有可用的 OCR 引擎（Linux 可安装 tesseract；macOS / Windows 开箱可用）' };
}


const WIN_OCR_BOX_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
function Await($op, $type) {
  $t = $asTask.MakeGenericMethod($type).Invoke($null, @($op))
  $t.Wait(-1) | Out-Null
  $t.Result
}
$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:ASTRA_OCR_IMG)) ([Windows.Storage.StorageFile])
$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if ($null -eq $engine) { throw '系统未安装 OCR 语言包' }
$result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
$pw = [double]$decoder.PixelWidth; $ph = [double]$decoder.PixelHeight
$out = @()
foreach ($line in $result.Lines) {
  $minX = 1e12; $minY = 1e12; $maxX = -1.0; $maxY = -1.0
  foreach ($word in $line.Words) {
    $r = $word.BoundingRect
    if ($r.X -lt $minX) { $minX = $r.X }
    if ($r.Y -lt $minY) { $minY = $r.Y }
    if (($r.X + $r.Width) -gt $maxX) { $maxX = $r.X + $r.Width }
    if (($r.Y + $r.Height) -gt $maxY) { $maxY = $r.Y + $r.Height }
  }
  if ($maxX -gt 0 -and $pw -gt 0 -and $ph -gt 0) {
    $out += @{ text = $line.Text; x = [math]::Round($minX / $pw, 4); y = [math]::Round($minY / $ph, 4); w = [math]::Round(($maxX - $minX) / $pw, 4); h = [math]::Round(($maxY - $minY) / $ph, 4) }
  }
}
if ($out.Count -eq 0) { Write-Output '[]' } elseif ($out.Count -eq 1) { ConvertTo-Json -InputObject @($out) -Compress } else { ConvertTo-Json -InputObject $out -Compress }
`;

// OCR 文字框（左上角原点的归一化坐标 0~1）：Skydive 用来把屏幕上的文字位置喂给模型、并支持 click_text
async function ocrImageBoxes(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return { error: '图片文件不存在：' + String(filePath || '') };
  if (IS_MAC) {
    const c = compileSwiftOnce('ocr-mac.swift', 'astra-ocr');
    if (c.error) return { error: 'OCR 不可用：' + c.error };
    const r = await runCmd(c.bin, ['--boxes', filePath], { timeout: 30000 });
    if (r.code !== 0) return { error: 'OCR 识别失败：' + (r.stderr || r.stdout || '未知错误').trim().slice(0, 200) };
    try {
      const arr = JSON.parse((r.stdout || '[]').trim());
      return { boxes: Array.isArray(arr) ? arr.filter((b) => b && b.text) : [] };
    } catch (_) {
      return { error: 'OCR 文字框解析失败' };
    }
  }
  if (IS_WIN) {
    const r = await psRun(WIN_OCR_BOX_SCRIPT, { ASTRA_OCR_IMG: filePath }, 30000);
    if (r.code !== 0) return { error: 'OCR 识别失败：' + (r.stderr || r.stdout || 'PowerShell 执行失败').trim().slice(0, 200) };
    try {
      let arr = JSON.parse((r.stdout || '[]').trim());
      if (!Array.isArray(arr)) arr = arr ? [arr] : [];
      return { boxes: arr.filter((b) => b && b.text) };
    } catch (_) {
      return { error: 'OCR 文字框解析失败' };
    }
  }
  return { error: '当前系统暂不支持 OCR 坐标定位' };
}

// 当前前台应用的辅助功能控件树（仅 macOS；无权限或失败时返回空列表，不影响主流程）
async function getAxTree(maxNodes) {
  if (!IS_MAC) return { unsupported: true, app: '', elements: [] };
  const c = compileSwiftOnce('ax-mac.swift', 'astra-ax');
  if (c.error) return { error: c.error, app: '', elements: [] };
  const r = await runCmd(c.bin, [String(Math.min(Math.max(Number(maxNodes) || 160, 20), 400))], { timeout: 7000 });
  if (r.code !== 0) return { error: '控件树读取失败', app: '', elements: [] };
  try {
    const j = JSON.parse((r.stdout || '{}').trim());
    return {
      app: typeof j.app === 'string' ? j.app : '',
      trusted: Boolean(j.trusted),
      elements: Array.isArray(j.elements) ? j.elements : [],
      screen: j.screen && j.screen.w ? j.screen : null,
      window: j.window && j.window.w ? j.window : null,
    };
  } catch (_) {
    return { error: '控件树输出解析失败', app: '', elements: [] };
  }
}

/**
 * 静默操作（Background 模式）：通过辅助功能 API 在目标控件上执行 press / focus / set-value，
 * 不移动真实鼠标指针、不抢前台焦点。仅 macOS。
 */
async function axAct(opts) {
  const o = opts || {};
  if (!IS_MAC) return { error: '静默操作仅支持 macOS（Windows 请用真实点击）' };
  const c = compileSwiftOnce('ax-mac.swift', 'astra-ax');
  if (c.error) return { error: '辅助功能工具不可用：' + c.error };
  const mode = o.mode === 'focus' ? 'focus' : o.mode === 'set-value' ? 'set-value' : 'press';
  let args;
  if (mode === 'set-value') {
    args = ['--set-value', String(o.text == null ? '' : o.text)];
  } else {
    const x = Math.round(Number(o.x));
    const y = Math.round(Number(o.y));
    if (!Number.isFinite(x) || !Number.isFinite(y)) return { error: '缺少坐标 x/y' };
    args = [mode === 'focus' ? '--focus' : '--press', x + ',' + y];
  }
  const r = await runCmd(c.bin, args, { timeout: 6000 });
  let j = null;
  try { j = JSON.parse((r.stdout || '').trim()); } catch (_) { j = null; }
  if (!j) return { error: '静默操作无返回：' + ((r.stderr || r.stdout || '').trim().slice(0, 160) || '未知错误') };
  if (!j.ok) return { error: '静默操作失败（' + String(j.error || '未知') + '）', role: j.role || '', title: j.title || '' };
  return { ok: true, method: String(j.method || ''), role: String(j.role || ''), title: String(j.title || '') };
}

// 快速读取主屏尺寸 + 前台窗口矩形（不遍历控件树，供帧流/变化检测高频调用）
async function axGeometry() {
  if (!IS_MAC) {
    const sc = await screenSize();
    return { screen: sc, window: null, app: '' };
  }
  const c = compileSwiftOnce('ax-mac.swift', 'astra-ax');
  if (c.error) return { screen: null, window: null, app: '', error: c.error };
  const r = await runCmd(c.bin, ['--geometry'], { timeout: 4000 });
  try {
    const j = JSON.parse((r.stdout || '{}').trim());
    return { screen: j.screen && j.screen.w ? j.screen : null, window: j.window && j.window.w ? j.window : null, app: String(j.app || ''), trusted: Boolean(j.trusted) };
  } catch (_) {
    return { screen: null, window: null, app: '' };
  }
}

// 不截图也能拿到主屏逻辑尺寸（供纯文本模式/窗口区域截图使用）
async function screenSize() {
  if (IS_MAC) {
    const b = await macBounds();
    return b ? { w: b.w, h: b.h, x: b.x, y: b.y } : { w: 0, h: 0, x: 0, y: 0 };
  }
  if (IS_WIN) {
    // 编译屏幕助手优先（status 里带主屏尺寸），失败回退 PS
    const hs = await winHelper('status', [], {}, 8000);
    if (hs && hs.ok && hs.screen && hs.screen.w > 0) {
      return { w: hs.screen.w, h: hs.screen.h, x: 0, y: 0 };
    }
    const r = await psRun(
      "Add-Type -AssemblyName System.Windows.Forms; $b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; Write-Output ($b.Width.ToString() + 'x' + $b.Height.ToString())",
      {},
      7000
    );
    const m = String(r.stdout || '').trim().match(/(\d+)\s*x\s*(\d+)/);
    if (m) return { w: Number(m[1]), h: Number(m[2]), x: 0, y: 0 };
  }
  if (IS_LINUX) {
    const g = await x11.monitorGeometry();
    if (g) return { w: g.width, h: g.height, x: 0, y: 0 };
  }
  return { w: 0, h: 0, x: 0, y: 0 };
}

/* ------------------------------ 打开应用（本地快速通道 / open_app 工具） ------------------------------ */

const MAC_APP_ALIASES = {
  '文本编辑器': 'TextEdit', '文本编辑': 'TextEdit', '记事本': 'TextEdit', 'textedit': 'TextEdit', 'text editor': 'TextEdit',
  '计算器': 'Calculator', 'calculator': 'Calculator',
  '系统设置': 'System Settings', '系统偏好设置': 'System Settings', 'settings': 'System Settings',
  '终端': 'Terminal', 'terminal': 'Terminal', 'iterm': 'iTerm',
  '访达': 'Finder', 'finder': 'Finder', '文件管理器': 'Finder',
  '日历': 'Calendar', '备忘录': 'Notes', '提醒事项': 'Reminders', '邮件': 'Mail', '音乐': 'Music', '照片': 'Photos',
  '浏览器': 'Safari', 'safari': 'Safari', '谷歌浏览器': 'Google Chrome', 'chrome': 'Google Chrome',
  '微信': 'WeChat', '企业微信': 'WeCom', '飞书': 'Lark', '豆包': 'Doubao', '豆包工作': 'Doubao Work',
  '代码编辑器': 'Visual Studio Code', 'vscode': 'Visual Studio Code', 'vs code': 'Visual Studio Code',
  '终端管理': 'Terminal', '活动监视器': 'Activity Monitor', '预览': 'Preview', '地图': 'Maps', '时钟': 'Clock', '天气': 'Weather',
};

const WIN_APP_ALIASES = {
  '文本编辑器': 'notepad.exe', '文本编辑': 'notepad.exe', '记事本': 'notepad.exe', 'notepad': 'notepad.exe',
  '计算器': 'calc.exe', 'calculator': 'calc.exe', '画图': 'mspaint.exe', '命令提示符': 'cmd.exe', '终端': 'wt.exe',
  '资源管理器': 'explorer.exe', '文件管理器': 'explorer.exe', '浏览器': 'msedge.exe', '设置': 'ms-settings:',
  '记事本.': 'notepad.exe', '写字板': 'write.exe', '任务管理器': 'taskmgr.exe', '控制面板': 'control.exe',
};

function openApp(name, opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  let raw = String(name || '').trim().replace(/^["'“”‘’]+|["'“”‘’]+$/g, '');
  if (!raw) return Promise.resolve({ error: '缺少应用名称' });
  if (raw.length > 60) return Promise.resolve({ error: '应用名称过长' });
  if (IS_MAC) {
    const key = raw.toLowerCase().replace(/^打开|^启动/, '').replace(/(应用|软件|程序)$/, '').trim();
    const app = MAC_APP_ALIASES[key] || MAC_APP_ALIASES[key.replace(/\s+/g, '')] || raw;
    return new Promise((resolve) => {
      const args = o.background ? ['-g', '-a', app] : ['-a', app];
      const child = spawn('open', args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let err = '';
      child.stderr.on('data', (d) => (err += d.toString('utf8').slice(0, 300)));
      const t = setTimeout(() => resolve({ result: `已打开 ${app}（仍在启动中）` }), 2500);
      child.on('error', (e) => { clearTimeout(t); resolve({ error: '启动应用失败：' + e.message }); });
      child.on('exit', (code) => {
        clearTimeout(t);
        if (code === 0) resolve({ result: `已打开 ${app}` });
        else resolve({ error: `没找到应用「${raw}」：${(err || '').trim().slice(0, 160) || 'open -a 返回 ' + code}` });
      });
    });
  }
  if (IS_WIN) {
    const key = raw.toLowerCase().replace(/^打开|^启动/, '').replace(/(应用|软件|程序)$/, '').trim();
    const target = WIN_APP_ALIASES[key] || raw;
    return new Promise((resolve) => {
      try {
        const isUri = /^[a-z][a-z0-9+.-]*:/i.test(target);
        const args = isUri ? ['/c', 'start', '', target] : ['/c', 'start', '', target];
        const child = spawn('cmd', args, { detached: true, stdio: 'ignore', windowsHide: true });
        child.on('error', (e) => resolve({ error: '启动应用失败：' + e.message }));
        child.unref();
        resolve({ result: `已打开 ${target}` });
      } catch (e) {
        resolve({ error: '启动应用失败：' + e.message });
      }
    });
  }
  return Promise.resolve({ error: '当前系统暂不支持一键打开应用' });
}


/* ------------------------------ P1：网页任务优先用 DOM（读取前台浏览器当前标签页） ------------------------------ */

function asAppleScriptString(s) {
  return '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, ' ') + '"';
}

function browserDomScript() {
  return [
    "var arr=[];",
    "var nodes=document.querySelectorAll('a,button,input,textarea,select,[role=button],[role=link],[role=checkbox],[role=tab],[contenteditable=true]');",
    "for(var i=0;i<nodes.length&&arr.length<45;i++){",
    "var el=nodes[i];var r=el.getBoundingClientRect();",
    "if(r.width<6||r.height<6||r.bottom<0||r.right<0||r.top>window.innerHeight||r.left>window.innerWidth)continue;",
    "var tag=(el.tagName||'').toLowerCase();",
    "var label=(el.innerText||el.getAttribute('aria-label')||el.getAttribute('placeholder')||el.value||el.getAttribute('title')||'').toString().replace(/\\s+/g,' ').trim().slice(0,60);",
    "var role=tag;if(el.getAttribute('role'))role=el.getAttribute('role');",
    "arr.push({index:arr.length,tag:tag,role:role,text:label,aria:(el.getAttribute('aria-label')||'').trim(),ph:(el.getAttribute('placeholder')||'').trim(),href:(el.getAttribute('href')||''),value:(el.value||el.textContent||'').toString().trim().slice(0,60),id:(el.id||''),x:Math.round(r.left+window.scrollX+r.width/2),y:Math.round(r.top+window.scrollY+r.height/2),w:Math.round(r.width),h:Math.round(r.height)});",
    "}",
    "JSON.stringify({url:location.href,title:document.title,text:(document.body?document.body.innerText:'').slice(0,2800),elements:arr});",
  ].join('');
}

// 识别前台浏览器类型；返回 { front, kind, appName }，kind ∈ safari/chrome/edge/brave/firefox/''
function detectFrontBrowser() {
  return new Promise((resolve) => {
    const run = (script, timeout = 2500) =>
      new Promise((res) => {
        let out = '';
        let child;
        try {
          child = spawn('osascript', ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (e) {
          res({ code: -1, stdout: '', stderr: e.message });
          return;
        }
        const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} }, timeout);
        child.stdout.on('data', (d) => (out += d.toString('utf8')));
        child.on('error', () => { clearTimeout(t); res({ code: -1, stdout: '' }); });
        child.on('close', (code) => { clearTimeout(t); res({ code, stdout: out }); });
      });
    (async () => {
      let front = '';
      try {
        const f = await run('tell application "System Events" to get name of first application process whose frontmost is true');
        front = (f.stdout || '').trim();
      } catch (_) {
        front = '';
      }
      let kind = '';
      if (/Safari/i.test(front)) kind = 'safari';
      else if (/Edge/i.test(front)) kind = 'edge';
      else if (/Brave/i.test(front)) kind = 'brave';
      else if (/Chrome|Chromium/i.test(front)) kind = 'chrome';
      else if (/Arc/i.test(front)) kind = 'chrome';
      else if (/Firefox/i.test(front)) kind = 'firefox';
      const appName =
        kind === 'safari' ? 'Safari' :
        kind === 'edge' ? 'Microsoft Edge' :
        kind === 'brave' ? 'Brave Browser' :
        kind === 'chrome' ? 'Google Chrome' : '';
      resolve({ front, kind, appName });
    })();
  });
}

// 在前台浏览器当前标签页执行一段 JS，返回 stdout（可能含 ERROR: 前缀）
function runInBrowserTab(kind, appName, js, timeout = 9000) {
  const q = asAppleScriptString(js);
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let child;
    const script =
      kind === 'safari'
        ? `tell application "Safari"\nif (count of windows) is 0 then return "__NONE__"\nset t to current tab of front window\ntry\nset domResult to do JavaScript ${q} in t\non error errm\nreturn "ERROR:" & errm\nend try\nreturn domResult\nend tell`
        : `tell application ${asAppleScriptString(appName)}\nif (count of windows) is 0 then return "__NONE__"\nset t to active tab of front window\ntry\nset domResult to execute t javascript ${q}\non error errm\nreturn "ERROR:" & errm\nend try\nreturn domResult\nend tell`;
    try {
      child = spawn('osascript', ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ code: -1, stdout: '', stderr: e.message });
      return;
    }
    const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} }, timeout);
    child.stdout.on('data', (d) => (out += d.toString('utf8')));
    child.stderr.on('data', (d) => (err += d.toString('utf8')));
    child.on('error', (e) => { clearTimeout(t); resolve({ code: -1, stdout: '', stderr: e.message }); });
    child.on('close', (code) => { clearTimeout(t); resolve({ code, stdout: out, stderr: err }); });
  });
}

// 页面内定位 + 原生操作脚本：click / type / select；返回 JSON（matched 标志）
function browserActScript(action, target) {
  const T = JSON.stringify(target || {});
  const act = String(action || '').toLowerCase();
  return [
    '(function(){',
    'var T=' + T + ';',
    "var sel='a,button,input,textarea,select,[role=button],[role=link],[role=checkbox],[role=tab],[contenteditable=true]';",
    "var nodes=Array.prototype.slice.call(document.querySelectorAll(sel));",
    "function norm(s){return String(s==null?'':s).trim().toLowerCase();}",
    "function info(el){var tag=(el.tagName||'').toLowerCase();var optText=tag==='select'?Array.prototype.slice.call(el.options||[]).map(function(o){return o.text||o.value||'';}).join('/'):'';return {tag:tag,role:el.getAttribute('role')||tag,text:norm(el.innerText||el.getAttribute('aria-label')||el.getAttribute('placeholder')||el.value||el.getAttribute('title')||optText||''),aria:norm(el.getAttribute('aria-label')||''),ph:norm(el.getAttribute('placeholder')||''),href:el.getAttribute('href')||'',value:norm(el.value||el.textContent||''),id:el.id||''};}",
    "function score(el){var n=info(el),s=0;var idx=nodes.indexOf(el);",
    "if(T.index!=null&&idx===Number(T.index))s+=100;",
    "if(T.role&&n.role===norm(T.role))s+=30;",
    "if(T.tag&&n.tag===norm(T.tag))s+=20;",
    "var q=norm(T.text);if(q){if(n.text===q)s+=50;else if(n.text.indexOf(q)>=0)s+=25;if(n.aria===q)s+=40;if(n.ph===q)s+=20;}",
    "var qa=norm(T.label);if(qa){if(n.aria===qa)s+=40;else if(n.text===qa)s+=30;else if(n.text.indexOf(qa)>=0)s+=15;}",
    "return s;}",
    "var best=null,bestS=0;nodes.forEach(function(el){var s=score(el);if(s>bestS){bestS=s;best=el;}});",
    "if(!best||bestS<=0)return JSON.stringify({matched:false,reason:'no-candidate',url:location.href,title:document.title});",
    "var n=info(best);",
    act === 'click'
      ? "var c=best.closest('a,button,[role=button],[role=tab]')||best;c.click();return JSON.stringify({matched:true,action:'click',tag:n.tag,role:n.role,text:n.text,url:location.href,title:document.title});"
      : act === 'type'
        ? "var val=T.value==null?'':String(T.value);best.focus();if(n.tag==='input'||n.tag==='textarea'){var proto=n.tag==='textarea'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;var setter=Object.getOwnPropertyDescriptor(proto,'value');if(setter&&setter.set){setter.set.call(best,val);}else{best.value=val;}best.dispatchEvent(new Event('input',{bubbles:true}));best.dispatchEvent(new Event('change',{bubbles:true}));}else if(best.isContentEditable){best.textContent=val;}return JSON.stringify({matched:true,action:'type',tag:n.tag,text:n.text,value:val,url:location.href});"
        : "if(n.tag!=='select')return JSON.stringify({matched:false,reason:'not-select',tag:n.tag});var ov=norm(T.value),ol=norm(T.label||T.text),opt=null;Array.prototype.slice.call(best.options).forEach(function(o){var tv=norm(o.value),tl=norm(o.text);if((ov&&tv===ov)||(ol&&tl===ol))opt=o;});if(!opt)return JSON.stringify({matched:false,reason:'option-not-found',options:Array.prototype.slice.call(best.options).map(function(o){return o.text;})});best.value=opt.value;best.dispatchEvent(new Event('change',{bubbles:true}));return JSON.stringify({matched:true,action:'select',option:opt.text,url:location.href});",
    '})();',
  ].join('');
}

// 前台浏览器页面内原生操作：click / type / select / read；未命中或不支持时返回 fallback 提示，交由坐标点击兜底
async function browserAct(action, target) {
  const act = String(action || '').toLowerCase();
  if (!['click', 'type', 'select', 'read'].includes(act)) return { error: 'action 必须是 click / type / select / read' };
  if (act === 'read') return getBrowserDom();
  if (!IS_MAC) return { error: 'Windows 暂不支持页面内原生定位操作，请用坐标点击兜底', fallback: true };
  const det = await detectFrontBrowser();
  if (!det.kind) return { error: '当前前台不是受支持的浏览器（Safari / Chrome / Edge / Brave / Arc）', fallback: true };
  if (det.kind === 'firefox') return { error: 'Firefox 未开放页面内 JS 执行通道，请用坐标操作', fallback: true };
  const js = browserActScript(act, target || {});
  const r = await runInBrowserTab(det.kind, det.appName, js);
  const out = String(r.stdout || '').trim();
  if (!out || out === '__NONE__') return { error: '前台浏览器没有可操作的标签页', fallback: true };
  if (out.startsWith('ERROR:')) return { error: out.slice(6).trim().slice(0, 180), fallback: true };
  let j;
  try {
    j = JSON.parse(out);
  } catch (_) {
    return { error: '浏览器返回不可解析：' + out.slice(0, 160), fallback: true };
  }
  if (!j.matched) return { error: j.reason || '页面上未找到匹配元素', fallback: true, data: j };
  return { ok: true, result: `已${act === 'click' ? '点击' : act === 'type' ? '填写' : '选择'}：${j.text || j.tag || ''}`, data: j };
}

// Safari「允许 Apple 事件中的 JavaScript」手动开启指引（实测：命令行直写偏好不生效，必须界面勾选）
const SAFARI_JS_GUIDE =
  '网页通道为可选项：只有需要 Astra 直接读取/操作浏览器页面时才需要，纯桌面操作与截图 OCR 不依赖它。' +
  'Safari 开启路径（中文界面）：① Safari 设置 → 高级 → 勾选「显示网页开发者功能」，菜单栏才会出现「开发」；' +
  '② Safari 设置 → 开发者 → 勾选「允许 Apple 事件中的 JavaScript」；③ 在弹出的安全确认框点「允许」，不点确认框等于没生效。' +
  '注意：命令行直写偏好（IncludeDevelopMenu / AllowJavaScriptAppleEvents）重启后会被忽略，必须在界面勾选。';

// Chrome / Edge / Brave / Arc（macOS）指引：无需 Safari 开发菜单，被拦时检查自动化授权
const CHROME_JS_GUIDE =
  '网页通道为可选项：只有需要 Astra 直接读取/操作浏览器页面时才需要，纯桌面操作与截图 OCR 不依赖它。' +
  'Chrome / Edge / Brave / Arc 通过 AppleScript `execute javascript` 注入；若被拦截，到「系统设置 → 隐私与安全性 → 自动化」，' +
  '允许 Astra（或运行它的终端 / Electron）控制该浏览器；必要时重启浏览器与 Astra 后再试。';

function browserGuideFor(kind) {
  return kind === 'safari' ? SAFARI_JS_GUIDE : CHROME_JS_GUIDE;
}

// 探测前台浏览器是否具备页面内 JS 通道（只读探测，不点击/不改动页面）
async function checkBrowserChannel() {
  if (!IS_MAC) return { ok: true, skipped: true, reason: 'Windows 浏览器走 UIA / 截图 OCR 兜底，无需额外授权' };
  const det = await detectFrontBrowser();
  if (!det.kind) return { ok: true, skipped: true, reason: '前台未打开受支持的浏览器，跳过通道探测' };
  if (det.kind === 'firefox') {
    return { ok: false, browser: det.front, channel: 'none', reason: 'Firefox 未开放页面内 JS 通道，请用截图 OCR 兜底', guide: CHROME_JS_GUIDE };
  }
  const js = '(function(){return JSON.stringify({title:document.title||"",url:location.href||""});})();';
  const r = await runInBrowserTab(det.kind, det.appName, js, 4000);
  const out = String(r.stdout || '').trim();
  if (!out || out === '__NONE__') return { ok: true, skipped: true, browser: det.front, reason: '浏览器没有打开标签页' };
  if (out.startsWith('ERROR:')) {
    return { ok: false, browser: det.front, channel: 'blocked', reason: out.slice(6).trim().slice(0, 160), guide: browserGuideFor(det.kind) };
  }
  try {
    const j = JSON.parse(out);
    return { ok: true, browser: det.front, channel: 'apple-event-js', kind: det.kind, title: j.title, url: j.url };
  } catch (_) {
    return { ok: false, browser: det.front, channel: 'unparsed', reason: out.slice(0, 120), guide: browserGuideFor(det.kind) };
  }
}

// 浏览器读取层：extract 正文/Markdown、readAll 卡片字段、find 关键词、text 区域纯文本、evaluate 只读兜底
async function browserRead(action, opts = {}) {
  const act = String(action || 'extract').toLowerCase();
  if (!['extract', 'readall', 'find', 'text', 'evaluate'].includes(act)) return { error: 'action 必须是 extract / readall / find / text / evaluate' };
  // Windows：无页面内 JS 通道，走 UIA 可访问性树做文本回退（Chrome/Edge/Brave/Firefox 通用）
  if (IS_WIN) return await browserReadWindows(action, opts);
  if (!IS_MAC) return { error: '当前平台暂不支持页面内读取通道，请用截图 OCR 兜底', fallback: true };
  const det = await detectFrontBrowser();
  if (!det.kind) return { error: '当前前台不是受支持的浏览器（Safari / Chrome / Edge / Brave / Arc）', fallback: true };
  // Firefox 没有页面内 JS 执行通道（平台限制，非缺陷）：macOS 上明确降级为 OCR/坐标路径
  if (det.kind === 'firefox') return { error: 'Firefox 未开放页面内 JS 通道（平台限制）：请改用截图 + OCR 读取，或坐标点击操作', fallback: true, guide: browserGuideFor('chrome') };

  let js;
  if (act === 'extract') js = br.extractScript(opts);
  else if (act === 'readall') js = br.readAllScript(opts.selector, opts.fields, opts.limit);
  else if (act === 'find') js = br.findScript(opts.keyword);
  else if (act === 'text') js = br.textScript(opts.selector, opts.maxChars);
  else {
    const g = br.guardEvaluate(opts.source);
    if (!g.ok) return { error: g.reason };
    js = br.evaluateScript(opts.source);
  }
  const r = await runInBrowserTab(det.kind, det.appName, js, 8000);
  const p = br.parseBrowserJson(r.stdout);
  if (p.error) return p;
  return { ok: true, data: p.json };
}

// Windows UIA 文本回退：无页面内 JS 通道时，用可访问性树读取前台浏览器的可见文本。
// 限制：只有文本（无 DOM 属性/iframe 分层），find/text 在落盘文本上做，extract/evaluate 降级为全文。
async function browserReadWindows(action, opts = {}) {
  const act = String(action || 'extract').toLowerCase();
  // 编译屏幕助手优先（readtext 子命令，UIA 原生，不受限语言模式影响）
  const hj = await winHelper('readtext', [], {}, 10000);
  let j = null;
  if (hj && hj.ok) {
    j = hj;
  } else if (!hj) {
    // 助手不可用时回退 PowerShell 版
    const script = `$ErrorActionPreference='SilentlyContinue'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$procs = @(Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.ProcessName -match '^(chrome|msedge|brave|firefox|opera|arc)$' })
$best = $null
foreach ($p in $procs) {
  try {
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($p.MainWindowHandle)
    if ($root -and $root.Current.HasKeyboardFocus) { $best = $root; break }
    if ($root -and -not $best) { $best = $root }
  } catch {}
}
if (-not $best) { '@NS@' }
$all = $best.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$out = @()
$i = 0
foreach ($el in $all) {
  if ($i -ge 260) { break }
  $i++
  $name = ''
  try { $name = $el.Current.Name } catch {}
  if ([string]::IsNullOrWhiteSpace($name)) { continue }
  $ct = ''
  try { $ct = $el.Current.ControlType.ProgrammaticName } catch {}
  $out += (($ct -replace '^ControlType\\.','') + '|' + ($name -replace "\\r|\\n",' ').Trim())
}
@{ ok = $true; title = $best.Current.Name; items = @($out); source = 'uia-text' } | ConvertTo-Json -Compress -Depth 3`;
    const r = await runCmd('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { timeout: 12000 });
    const out = String(decodeText(r.stdout) || '').trim();
    if (!out || out === '@NS@') return { error: 'Windows 前台没有可读取的浏览器窗口（UIA 文本回退无命中）', fallback: true };
    try { j = JSON.parse(out); } catch (_) { return { error: 'UIA 回退返回不可解析：' + out.slice(0, 160), fallback: true }; }
  } else if (hj && hj.error === 'no-window') {
    return { error: 'Windows 前台没有可读取的浏览器窗口（UIA 文本回退无命中）', fallback: true };
  } else {
    return { error: 'UIA 回退不可用：' + ((hj && hj.error) || '未知错误'), fallback: true };
  }
  const title = String(j.title || '').slice(0, 200);
  const text = (Array.isArray(j.items) ? j.items : []).join('\n').slice(0, 6000);
  if (act === 'find') {
    const q = String(opts.keyword || '');
    const idx = q ? text.toLowerCase().indexOf(q.toLowerCase()) : -1;
    const snippet = idx >= 0 ? text.slice(Math.max(0, idx - 40), idx + 80).replace(/\s+/g, ' ').trim() : '';
    return { ok: true, channel: 'uia-text', data: { matched: idx >= 0, index: idx, snippet, title, text: text.slice(0, 2000), note: 'Windows UIA 文本回退：仅可见文本，无 DOM 属性/iframe 分层' } };
  }
  if (act === 'text' && opts.selector) {
    return { ok: true, channel: 'uia-text', data: { found: false, text: '', note: 'UIA 文本回退不支持 CSS 选择器，已返回全文（title 内检索即可）', title, text } };
  }
  if (act === 'readall' || act === 'evaluate') {
    return { ok: true, channel: 'uia-text', data: { degraded: true, title, text, note: `UIA 文本回退不支持 ${act} 语义，已降级返回全文可见文本` } };
  }
  return { ok: true, channel: 'uia-text', data: { title, text, truncated: text.length >= 6000, note: 'Windows UIA 文本回退：仅可见文本，无 DOM 属性/iframe 分层' } };
}

function getBrowserDom() {
  if (!IS_MAC) return Promise.resolve(null);  return new Promise((resolve) => {
    (async () => {
      const det = await detectFrontBrowser();
      const front = det.front;
      if (!det.kind || det.kind === 'firefox') return resolve(null);
      const js = browserDomScript();
      const r = await runInBrowserTab(det.kind, det.appName, js, 7000);
      const out = String(r.stdout || '').trim();
      if (!out || out === '__NONE__') return resolve(null);
      if (out.startsWith('ERROR:')) return resolve({ app: front, error: out.slice(6).trim().slice(0, 160) });
      let dom = null;
      try {
        dom = JSON.parse(out);
      } catch (_) {
        return resolve({ app: front, error: '浏览器没有返回可解析的 DOM（可能需在浏览器设置中允许 Apple 事件执行 JavaScript）' });
      }
      if (!dom || !Array.isArray(dom.elements)) return resolve(null);
      return resolve({
        app: front,
        url: String(dom.url || '').slice(0, 300),
        title: String(dom.title || '').slice(0, 200),
        text: String(dom.text || '').replace(/\s+\n/g, '\n').slice(0, 2800),
        elements: dom.elements.slice(0, 45).map((e) => ({
          index: Math.round(Number(e.index) || 0),
          tag: String(e.tag || '').slice(0, 12),
          role: String(e.role || '').slice(0, 20),
          text: String(e.text || '').slice(0, 80),
          aria: String(e.aria || '').slice(0, 60),
          ph: String(e.ph || '').slice(0, 60),
          href: String(e.href || '').slice(0, 200),
          value: String(e.value || '').slice(0, 60),
          id: String(e.id || '').slice(0, 60),
          x: Math.round(Number(e.x) || 0),
          y: Math.round(Number(e.y) || 0),
          w: Math.round(Number(e.w) || 0),
          h: Math.round(Number(e.h) || 0),
        })),
      });
    })().catch(() => resolve(null));
  });
}

async function mouseMove(x, y, opts = {}) {
  const px = Math.round(Number(x));
  const py = Math.round(Number(y));
  if (!Number.isFinite(px) || !Number.isFinite(py)) return { error: 'mouseMove 需要有效坐标' };
  const duration = Math.max(0, Math.min(1200, Number(opts && opts.duration_ms !== undefined ? opts.duration_ms : 220) || 0));
  if (IS_MAC) {
    const c = compileSwiftOnce('mouse-move-mac.swift', 'astra-mouse-move');
    if (c.error) return { error: c.error };
    const r = await runCmd(c.bin, [String(px), String(py), String(Math.round(duration))], { timeout: 8000 });
    if (r.code !== 0) return { error: decodeText(r.stderr) || '鼠标移动失败' };
    return { ok: true, result: duration > 0 ? `已沿自然轨迹移动到 (${px}, ${py})（${duration}ms）` : `已移动到 (${px}, ${py})` };
  }
  if (IS_WIN) {
    const steps = Math.max(1, Math.min(36, Math.round(duration / 12) || 1));
    const hmv = await winHelper('move', [px, py, Math.round(duration)], {}, 12000);
    if (hmv) {
      if (hmv.error) return { error: hmv.error };
      return { ok: true, result: duration > 0 ? `已沿自然轨迹移动到 (${px}, ${py})（${duration}ms）` : `已移动到 (${px}, ${py})` };
    }
    const script = `${PS_DEFS}Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Threading;
public class AstraMove {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  public static void Run(int x, int y, int steps, int ms) {
    SetProcessDPIAware();
    var p = System.Windows.Forms.Cursor.Position;
    int sx = p.X, sy = p.Y;
    double dx = x - sx, dy = y - sy;
    double dist = Math.Max(1.0, Math.Sqrt(dx * dx + dy * dy));
    double bend = Math.Min(36.0, Math.Max(4.0, dist * 0.045));
    double cx = (sx + x) / 2.0 - dy / dist * bend;
    double cy = (sy + y) / 2.0 + dx / dist * bend;
    for (int i = 1; i <= steps; i++) {
      double t = (double)i / steps;
      double e = t * t * (3 - 2 * t);
      double bx = (1 - e) * (1 - e) * sx + 2 * (1 - e) * e * cx + e * e * x;
      double by = (1 - e) * (1 - e) * sy + 2 * (1 - e) * e * cy + e * e * y;
      SetCursorPos((int)Math.Round(bx), (int)Math.Round(by));
      Thread.Sleep(Math.Max(4, ms));
    }
    SetCursorPos(x, y);
  }
}
"@
[AstraMove]::Run(${px}, ${py}, ${steps}, ${Math.max(4, Math.round(duration / steps) || 4)})
Write-Output 'ok'`;
    const r = await runCmd('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_UTF8_PREFIX + script], { timeout: 12000 });
    if (r.code !== 0) return { error: decodeText(r.stderr) || '鼠标移动失败' };
    return { ok: true, result: duration > 0 ? `已沿自然轨迹移动到 (${px}, ${py})（${duration}ms）` : `已移动到 (${px}, ${py})` };
  }
  return { error: '当前平台不支持 mouse_move' };
}

async function mousePosition() {
  if (IS_MAC) {
    const script = `
ObjC.import('ApplicationServices');
ObjC.import('CoreGraphics');
var p = $.CGEventGetLocation($.CGEventCreate(null));
JSON.stringify({ ok: true, x: Math.round(p.x), y: Math.round(p.y) });`;
    const r = await runCmd('osascript', ['-l', 'JavaScript', '-e', script], { timeout: 5000 });
    try { return JSON.parse((r.stdout || '').trim()); } catch (_) { return { ok: false, error: '读取鼠标位置失败' }; }
  }
  if (IS_WIN) {
    const hpos = await winHelper('position', [], {}, 6000);
    if (hpos) {
      if (hpos.error) return { ok: false, error: hpos.error };
      return { ok: true, x: Number(hpos.x) || 0, y: Number(hpos.y) || 0 };
    }
    const script = `${PS_DEFS}[System.Windows.Forms.Cursor]::Position | ForEach-Object { Write-Output ("{0},{1}" -f $_.X, $_.Y) }`;
    const r = await psRun(script, {}, 6000);
    const m = String(r.stdout || '').match(/(-?\d+)\s*,\s*(-?\d+)/);
    if (r.code === 0 && m) return { ok: true, x: Number(m[1]), y: Number(m[2]) };
    return { ok: false, error: decodeText(r.stderr) || '读取鼠标位置失败' };
  }
  return { ok: false, error: '当前平台不支持 mousePosition' };
}

async function readClipboard() {
  if (IS_MAC) {
    // 直接取原始字节再交给 decodeText 做多编码回退，避免首轮 UTF-8 解码产生替换字符后丢失原始字节
    const r = spawnSync('pbpaste', ['-Prefer', 'txt'], {
      maxBuffer: 2000000,
      env: { ...process.env, LANG: process.env.LANG || 'en_US.UTF-8', LC_ALL: process.env.LC_ALL || 'en_US.UTF-8' },
    });
    if (r.status !== 0) return { error: '读取剪贴板失败：' + decodeText(r.stderr || '').slice(0, 200) };
    return { text: decodeText(r.stdout || Buffer.alloc(0)) };
  }
  if (IS_WIN) {
    const hcr = await winHelper('clipread', [], {}, 6000);
    if (hcr) {
      if (hcr.error) return { error: '读取剪贴板失败：' + hcr.error };
      try { return { text: Buffer.from(String(hcr.b64 || ''), 'base64').toString('utf8') }; } catch (_) { return { error: '读取剪贴板失败：解码错误' }; }
    }
    const script = `${PS_UTF8_PREFIX}$s = Get-Clipboard -Raw; if ($null -eq $s) { $s = '' }; [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$s))`;
    const r = await runCmd('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { timeout: 6000 });
    if (r.code !== 0) return { error: '读取剪贴板失败：' + decodeText(r.stderr).slice(0, 200) };
    try { return { text: Buffer.from(String(r.stdout || '').trim(), 'base64').toString('utf8') }; } catch (_) { return { error: '读取剪贴板失败：解码错误' }; }
  }
  return { error: '当前平台暂不支持读取剪贴板' };
}

async function writeClipboard(text) {
  const str = String(text == null ? '' : text);
  if (IS_MAC) {
    const r = await runCmd('pbcopy', [], { input: str, timeout: 5000 });
    if (r.code !== 0) return { error: '写入剪贴板失败：' + (r.stderr || '').slice(0, 200) };
    return { ok: true };
  }
  if (IS_WIN) {
    const hcw = await winHelper('clipwrite', [], { ASTRA_TEXT: str }, 6000);
    if (hcw) {
      if (hcw.error) return { error: '写入剪贴板失败：' + hcw.error };
      return { ok: true };
    }
    const b64 = Buffer.from(str, 'utf8').toString('base64');
    const script = `${PS_UTF8_PREFIX}Set-Clipboard -Value ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}'))); Write-Output 'ok'`;
    const r = await runCmd('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { timeout: 6000 });
    if (r.code !== 0) return { error: '写入剪贴板失败：' + decodeText(r.stderr).slice(0, 200) };
    return { ok: true };
  }
  return { error: '当前平台暂不支持写入剪贴板' };
}

/** 把内存里的图片写到临时文件，交给 OCR，然后立刻删除（不长期落盘） */
async function withTempImage(dataBase64, mime, fn) {
  const dir = shotDir();
  const ext = /png/i.test(String(mime || '')) ? '.png' : '.jpg';
  const file = path.join(dir, `ocr-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1000)}${ext}`);
  try {
    fs.writeFileSync(file, Buffer.from(String(dataBase64 || ''), 'base64'));
    return await fn(file);
  } finally {
    try { if (fs.existsSync(file)) fs.unlinkSync(file); } catch (_) {}
  }
}

async function ocrImageData(dataBase64, mime) {
  return withTempImage(dataBase64, mime, (file) => ocrImage(file));
}

async function ocrImageBoxesData(dataBase64, mime) {
  return withTempImage(dataBase64, mime, (file) => ocrImageBoxes(file));
}

async function browserTabs(action, opts = {}) {
  const act = String(action || 'list').toLowerCase();
  const index = Math.max(1, Math.round(Number(opts.index || opts.tab || 1) || 1));
  const url = String(opts.url || '');
  if (IS_MAC) {
    let front = '';
    try {
      const f = await runCmd('osascript', ['-e', 'tell application "System Events" to get name of first application process whose frontmost is true'], { timeout: 3000 });
      front = (f.stdout || '').trim();
    } catch (_) {}
    let appName = '';
    let kind = '';
    if (/Safari/i.test(front)) { appName = 'Safari'; kind = 'safari'; }
    else if (/Google Chrome/i.test(front)) { appName = 'Google Chrome'; kind = 'chrome'; }
    else if (/Microsoft Edge/i.test(front)) { appName = 'Microsoft Edge'; kind = 'chrome'; }
    else if (/Brave/i.test(front)) { appName = 'Brave Browser'; kind = 'chrome'; }
    else if (/Arc/i.test(front)) { appName = 'Arc'; kind = 'chrome'; }
    else if (/Firefox/i.test(front)) { appName = 'Firefox'; kind = 'firefox'; }
    if (!kind) return { error: '当前前台不是受支持的浏览器（Safari / Chrome / Edge / Brave / Arc / Firefox）' };
    if (kind === 'firefox') {
      const c = compileSwiftOnce('tabs-mac.swift', 'astra-tabs');
      if (c.error) return { error: 'Firefox 标签页辅助工具不可用：' + c.error };
      const args = [c.bin, act, 'Firefox', String(index)];
      const r = await runCmd(args[0], args.slice(1), { timeout: 9000 });
      const raw = String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
      let j = null;
      try { j = JSON.parse(raw); } catch (_) {}
      if (j && j.ok) return Object.assign({ app: 'Firefox' }, j);
      return { error: (j && j.error) || ('Firefox 标签页操作失败：' + (decodeText(r.stderr) || raw || '没有输出').slice(0, 180)) };
    }
    const isSafari = kind === 'safari';
    if (act === 'list') {
      const script = isSafari
        ? `tell application "Safari"\nif (count of windows) is 0 then return "__NONE__"\nset w to front window\nset out to ""\nrepeat with i from 1 to count of tabs of w\nset t to tab i of w\nset out to out & i & tab & (URL of t) & tab & (name of t) & linefeed\nend repeat\nif (count of tabs of w) > 0 then set out to out & "ACTIVE\\t" & (index of current tab of w)\nreturn out\nend tell`
        : `tell application ${asAppleScriptString(appName)}\nif (count of windows) is 0 then return "__NONE__"\nset w to front window\nset out to ""\nrepeat with i from 1 to count of tabs of w\nset t to tab i of w\nset out to out & i & tab & (URL of t) & tab & (title of t) & linefeed\nend repeat\nif (count of tabs of w) > 0 then set out to out & "ACTIVE\\t" & (active tab index of w)\nreturn out\nend tell`;
      const r = await runCmd('osascript', ['-e', script], { timeout: 6000 });
      if (r.code !== 0) return { error: '读取标签页失败：' + decodeText(r.stderr).slice(0, 200) };
      const raw = String(r.stdout || '').trim();
      if (!raw || raw === '__NONE__') return { ok: true, app: appName, tabs: [], active: 0 };
      const tabs = [];
      let active = 0;
      for (const line of raw.split(/\r?\n/)) {
        const p = line.split('\t');
        if (p[0] === 'ACTIVE') { active = Number(p[1]) || 0; continue; }
        tabs.push({ index: Number(p[0]) || tabs.length + 1, url: p[1] || '', title: p[2] || '' });
      }
      return { ok: true, app: appName, active, tabs };
    }
    if (act === 'new') {
      if (!url) return { error: 'browser_tabs new 需要 url' };
      const script = `tell application ${asAppleScriptString(appName)}\nopen location ${asAppleScriptString(url)}\nend tell`;
      const r = await runCmd('osascript', ['-e', script], { timeout: 6000 });
      if (r.code !== 0) return { error: '新建标签页失败：' + decodeText(r.stderr).slice(0, 200) };
      return { ok: true, app: appName, action: 'new', url };
    }
    if (act === 'switch') {
      const script = isSafari
        ? `tell application "Safari"\nset w to front window\nset current tab of w to tab ${index} of w\nend tell`
        : `tell application ${asAppleScriptString(appName)}\nset active tab index of front window to ${index}\nend tell`;
      const r = await runCmd('osascript', ['-e', script], { timeout: 6000 });
      if (r.code !== 0) return { error: '切换标签页失败：' + decodeText(r.stderr).slice(0, 200) };
      return { ok: true, app: appName, action: 'switch', index };
    }
    if (act === 'close') {
      const script = isSafari
        ? `tell application "Safari"\nclose tab ${index} of front window\nend tell`
        : `tell application ${asAppleScriptString(appName)}\nclose tab ${index} of front window\nend tell`;
      const r = await runCmd('osascript', ['-e', script], { timeout: 6000 });
      if (r.code !== 0) return { error: '关闭标签页失败：' + decodeText(r.stderr).slice(0, 200) };
      return { ok: true, app: appName, action: 'close', index };
    }
    return { error: '未知 browser_tabs 动作：' + act + '（支持 list / switch / close / new）' };
  }
  if (IS_WIN) {
    if (act === 'new' && url) return await openApp(url);
    if (!['list', 'switch', 'close'].includes(act)) return { error: '未知 browser_tabs 动作：' + act + '（支持 list / switch / close / new）' };
    // Windows：用 UIAutomation 枚举浏览器窗口的 TabItem，选中/关闭指定标签页；Firefox 同样适用
    // 编译屏幕助手优先（tabs 子命令，UIA 原生）
    const ht = await winHelper('tabs', [act, String(index)], {}, 10000);
    if (ht) {
      if (ht.ok) {
        if (act === 'list') {
          const tabs = Array.isArray(ht.tabs) ? ht.tabs : [];
          let active = 0;
          for (const t of tabs) if (t && t.active) active = Number(t.index) || 0;
          return { ok: true, app: ht.app || '', active, tabs, windows: Array.isArray(ht.windows) ? ht.windows : [], source: 'uia' };
        }
        return Object.assign({ app: ht.app || '' }, ht);
      }
      return { error: ht.error || 'Windows 标签页操作失败' };
    }
    // 助手不可用时回退 PowerShell 版
    const r = await runCmd('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { timeout: 12000 });
    const raw = String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
    let j = null;
    try { j = JSON.parse(raw); } catch (_) {}
    if (j && j.ok) {
      if (act === 'list') {
        const tabs = Array.isArray(j.tabs) ? j.tabs : [];
        let active = 0;
        for (const t of tabs) if (t && t.active) active = Number(t.index) || 0;
        return { ok: true, app: j.app || '', active, tabs, windows: Array.isArray(j.windows) ? j.windows : [], source: 'uia' };
      }
      return Object.assign({ app: j.app || '' }, j);
    }
    return { error: (j && j.error) || ('Windows 标签页操作失败：' + (decodeText(r.stderr) || raw || '没有输出').slice(0, 180)) };
  }
  return { error: '当前平台不支持浏览器标签页管理' };
}

async function windowState(stateName, app) {
  const want = String(stateName || '').toLowerCase();
  if (!['maximize', 'minimize', 'restore', 'normal'].includes(want)) return { error: 'state 必须是 maximize / minimize / restore' };
  const nm = String(app || '').trim();
  if (IS_MAC) {
    const proc = nm ? `application process "${nm.replace(/"/g, '\\"')}"` : 'first application process whose frontmost is true';
    const action = want === 'maximize'
      ? 'set value of attribute "AXFullScreen" of w to true'
      : want === 'minimize'
        ? 'set value of attribute "AXMinimized" of w to true'
        : 'set value of attribute "AXMinimized" of w to false\n    try\n      set value of attribute "AXFullScreen" of w to false\n    end try';
    const script = `tell application "System Events"\n  set p to ${proc}\n  set frontmost of p to true\n  set w to front window of p\n  ${action}\n  return name of p\nend tell`;
    const r = await runCmd('osascript', ['-e', script], { timeout: 8000 });
    if (r.code !== 0) return { error: '窗口状态切换失败：' + decodeText(r.stderr).slice(0, 200) };
    return { ok: true, app: String(r.stdout || nm || '').trim(), state: want };
  }
  if (IS_WIN) {
    const cmd = want === 'maximize' ? 3 : want === 'minimize' ? 6 : 9;
    const hws = await winHelper('winshow', [nm, cmd], {}, 9000);
    if (hws) {
      if (hws.error) return { error: '窗口状态切换失败：' + hws.error };
      return { ok: true, app: nm, state: want };
    }
    const script = `${PS_UTF8_PREFIX}Add-Type @"
using System; using System.Runtime.InteropServices;
public class WinShowAstra {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd,int nCmdShow);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
"@
$h = [WinShowAstra]::GetForegroundWindow()
$name = '${nm.replace(/'/g, "''")}'
if ($name) { $p = Get-Process | Where-Object { $_.ProcessName -like "*$name*" -and $_.MainWindowHandle -ne 0 } | Select-Object -First 1; if ($p) { $h = $p.MainWindowHandle } }
[WinShowAstra]::ShowWindow($h, ${cmd}) | Out-Null
Write-Output 'ok'`;
    const r = await runCmd('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { timeout: 9000 });
    if (r.code !== 0) return { error: '窗口状态切换失败：' + decodeText(r.stderr).slice(0, 200) };
    return { ok: true, app: nm, state: want };
  }
  return { error: '当前系统不支持窗口状态切换' };
}

async function windowTile(position, app) {
  const pos = String(position || 'left').toLowerCase();
  const sc = await screenSize();
  const sw = Number(sc.w) || 1440;
  const sh = Number(sc.h) || 900;
  const sx = Number(sc.x) || 0;
  const sy = Number(sc.y) || 0;
  const hw = Math.round(sw / 2), hh = Math.round(sh / 2);
  const layouts = {
    left: { x: sx, y: sy, w: hw, h: sh }, right: { x: sx + hw, y: sy, w: sw - hw, h: sh },
    top: { x: sx, y: sy, w: sw, h: hh }, bottom: { x: sx, y: sy + hh, w: sw, h: sh - hh },
    'top-left': { x: sx, y: sy, w: hw, h: hh }, 'top-right': { x: sx + hw, y: sy, w: sw - hw, h: hh },
    'bottom-left': { x: sx, y: sy + hh, w: hw, h: sh - hh }, 'bottom-right': { x: sx + hw, y: sy + hh, w: sw - hw, h: sh - hh },
    center: { x: sx + Math.round(sw * 0.15), y: sy + Math.round(sh * 0.12), w: Math.round(sw * 0.7), h: Math.round(sh * 0.76) },
    full: { x: sx, y: sy, w: sw, h: sh },
  };
  const b = layouts[pos];
  if (!b) return { error: 'position 必须是 left/right/top/bottom/top-left/top-right/bottom-left/bottom-right/center/full' };
  const nm = String(app || '').trim();
  if (IS_MAC) {
    const proc = nm ? `application process "${nm.replace(/"/g, '\\"')}"` : 'first application process whose frontmost is true';
    const script = `tell application "System Events"\n  set p to ${proc}\n  set frontmost of p to true\n  tell p\n    set position of front window to {${b.x}, ${b.y}}\n    set size of front window to {${b.w}, ${b.h}}\n  end tell\n  return name of p\nend tell`;
    const r = await runCmd('osascript', ['-e', script], { timeout: 8000 });
    if (r.code !== 0) return { error: '窗口并排失败：' + decodeText(r.stderr).slice(0, 200) };
    return { ok: true, app: String(r.stdout || nm || '').trim(), position: pos, window: b };
  }
  if (IS_WIN) {
    const hwt = await winHelper('wintile', [nm, b.x, b.y, b.w, b.h], {}, 9000);
    if (hwt) {
      if (hwt.error) return { error: '窗口并排失败：' + hwt.error };
      return { ok: true, app: nm, position: pos, window: b };
    }
    const script = `${PS_UTF8_PREFIX}Add-Type @"
using System; using System.Runtime.InteropServices;
public class WinTileAstra {
  [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr hWnd,int X,int Y,int W,int H,bool repaint);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
"@
$h = [WinTileAstra]::GetForegroundWindow()
$name = '${nm.replace(/'/g, "''")}'
if ($name) { $p = Get-Process | Where-Object { $_.ProcessName -like "*$name*" -and $_.MainWindowHandle -ne 0 } | Select-Object -First 1; if ($p) { $h = $p.MainWindowHandle } }
[WinTileAstra]::MoveWindow($h, ${b.x}, ${b.y}, ${b.w}, ${b.h}, $true) | Out-Null
Write-Output 'ok'`;
    const r = await runCmd('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { timeout: 9000 });
    if (r.code !== 0) return { error: '窗口并排失败：' + decodeText(r.stderr).slice(0, 200) };
    return { ok: true, app: nm, position: pos, window: b };
  }
  return { error: '当前系统不支持窗口并排' };
}

module.exports = {
  screenshot, click, drag, typeText, keyPress, scroll, mouseMove, mousePosition,
  readClipboard, writeClipboard, ocrImage, ocrImageData, ocrImageBoxes, ocrImageBoxesData,
  getAxTree, compileSwiftOnce, openApp, getBrowserDom, browserAct, browserRead, checkBrowserChannel, SAFARI_JS_GUIDE, CHROME_JS_GUIDE, browserGuideFor, browserTabs, screenSize, windowState, windowTile, axAct, axGeometry,
  listDisplays, dragPath, invalidateMacBounds,
  x11Capabilities: () => x11.capabilities(),
};
