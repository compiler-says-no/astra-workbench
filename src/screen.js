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
const { spawn } = require('child_process');

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Windows 子进程可能按 OEM 代码页（中文系统为 GBK）输出；UTF-8 出现替换字符时用 GBK 兜底
function decodeText(buf) {
  const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf || ''), 'utf8');
  const utf8 = raw.toString('utf8');
  if (!IS_WIN || !utf8) return utf8;
  if (!utf8.includes('\uFFFD')) return utf8;
  try {
    const gbk = new TextDecoder('gbk').decode(raw);
    if (gbk && !gbk.includes('\uFFFD')) return gbk;
  } catch (_) {}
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

async function macBounds() {
  const r = await runCmd('osascript', ['-e', 'tell application "Finder" to get bounds of window of desktop'], { timeout: 8000 });
  const m = r.stdout.trim().match(/(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)/);
  if (!m) return null;
  const x1 = Number(m[1]);
  const y1 = Number(m[2]);
  const x2 = Number(m[3]);
  const y2 = Number(m[4]);
  if (x2 <= x1 || y2 <= y1) return null;
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

async function screenshotMac(region) {
  const dir = shotDir();
  const stamp = Date.now();
  const png = path.join(dir, `shot-${stamp}.png`);
  const jpg = path.join(dir, `shot-${stamp}.jpg`);

  const hasRegion = region && region.w > 0 && region.h > 0;
  let r;
  if (hasRegion) {
    r = await runCmd('screencapture', ['-x', '-R', `${region.x},${region.y},${region.w},${region.h}`, png], { timeout: 15000 });
  } else {
    r = await runCmd('screencapture', ['-x', '-D', '1', png], { timeout: 15000 });
  }
  if (r.code !== 0 || !fs.existsSync(png)) {
    r = await runCmd('screencapture', ['-x', png], { timeout: 15000 });
  }
  if (r.code !== 0 || !fs.existsSync(png)) {
    return {
      error: `截图失败：${(r.stderr || 'screencapture 无法执行').trim()}。macOS 需要授予屏幕录制权限：打开「系统设置 → 隐私与安全性 → 屏幕录制」，勾选「Astra 工作台」（开发模式运行的是 Electron / 终端 / Node），授权后完全退出并重新打开应用再重试。`,
    };
  }

  const bounds = await macBounds();
  const args = ['-s', 'format', 'jpeg', '-s', 'formatOptions', '78'];
  const targetW = hasRegion ? region.w : bounds && bounds.w > 0 ? bounds.w : 0;
  if (targetW > 0) args.push('--resampleWidth', String(targetW));
  args.push(png, '--out', jpg);
  let c = await runCmd('sips', args, { timeout: 15000 });
  if (c.code !== 0 || !fs.existsSync(jpg)) {
    c = await runCmd('sips', ['-s', 'format', 'jpeg', png, '--out', jpg], { timeout: 15000 });
  }
  const outFile = fs.existsSync(jpg) ? jpg : png;
  if (outFile === jpg) {
    try {
      fs.unlinkSync(png);
    } catch (_) {
      /* ignore */
    }
  }

  let w = hasRegion ? region.w : bounds ? bounds.w : 0;
  let h = hasRegion ? region.h : bounds ? bounds.h : 0;
  const info = await runCmd('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', outFile], { timeout: 8000 });
  const mw = info.stdout.match(/pixelWidth:\s*(\d+)/);
  const mh = info.stdout.match(/pixelHeight:\s*(\d+)/);
  if (mw && mh) {
    w = Number(mw[1]);
    h = Number(mh[1]);
  }
  if (!w || !h) return { error: '截图失败：无法读取截图尺寸' };

  const data = fs.readFileSync(outFile).toString('base64');
  cleanupOldShots(dir);
  const regionNote = hasRegion
    ? `这是屏幕区域 (${region.x}, ${region.y}, ${region.w}x${region.h}) 的截图；图中坐标 (px, py) 对应的整屏坐标为 (${region.x}+px, ${region.y}+py)。`
    : '打开的是主显示屏，鼠标坐标直接使用这张截图的像素坐标，左上角为 (0,0)。';
  return {
    result: `截图成功：${hasRegion ? '区域' : '屏幕'} ${w}x${h} 像素。${regionNote}截图文件：${outFile}`,
    file: outFile,
    images: [{ mime: outFile.endsWith('.jpg') ? 'image/jpeg' : 'image/png', data }],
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

async function screenshotWin(region) {
  const dir = shotDir();
  const file = path.join(dir, `shot-${Date.now()}.jpg`);
  const rx = region && region.w > 0 ? region.x : 0;
  const ry = region && region.h > 0 ? region.y : 0;
  const rw = region && region.w > 0 ? region.w : 0;
  const rh = region && region.h > 0 ? region.h : 0;
  const script = `
${PS_DEFS}
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class AstraDpi { [DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); }
"@
[AstraDpi]::SetProcessDPIAware() | Out-Null
$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$rx = ${rx}; $ry = ${ry}; $rw = ${rw}; $rh = ${rh}
if ($rw -le 0 -or $rh -le 0) { $rw = $b.Width; $rh = $b.Height; $rx = 0; $ry = 0 }
if ($rx -lt 0) { $rx = 0 } ; if ($ry -lt 0) { $ry = 0 }
if ($rx + $rw -gt $b.Width) { $rw = $b.Width - $rx }
if ($ry + $rh -gt $b.Height) { $rh = $b.Height - $ry }
if ($rw -le 0 -or $rh -le 0) { throw '截图区域超出屏幕范围' }
$bmp = New-Object System.Drawing.Bitmap -ArgumentList $rw, $rh
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($b.Left + $rx, $b.Top + $ry, 0, 0, $bmp.Size)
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
  const hasRegion = Boolean(region && region.w > 0 && region.h > 0);
  const data = fs.readFileSync(file).toString('base64');
  cleanupOldShots(dir);
  const regionNote = hasRegion
    ? `这是屏幕区域 (${ox}, ${oy}, ${w}x${h}) 的截图；图中坐标 (px, py) 对应的整屏坐标为 (${ox}+px, ${oy}+py)。`
    : '打开的是主显示屏，鼠标坐标直接使用这张截图的像素坐标，左上角为 (0,0)。';
  return {
    result: `截图成功：${hasRegion ? '区域' : '屏幕'} ${w}x${h} 像素。${regionNote}截图文件：${file}`,
    file,
    images: [{ mime: 'image/jpeg', data }],
  };
}

async function winClick(x, y, button, count) {
  const btn = button === 'right' ? 2 : button === 'middle' ? 3 : 1;
  const script = `
${PS_MOUSE_TYPE}
[AstraMouse]::Click(${toInt(x, 0)}, ${toInt(y, 0)}, ${btn}, ${Math.min(Math.max(toInt(count, 1), 1), 3)})
`;
  const r = await psRun(script, {}, 20000);
  if (r.code !== 0) return { error: '点击失败：' + (r.stderr || r.stdout || '').trim().slice(0, 300) };
  return { result: `已${count > 1 ? '双击' : button === 'right' ? '右键点击' : '点击'} (${toInt(x, 0)}, ${toInt(y, 0)})` };
}

async function winDrag(x1, y1, x2, y2) {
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

async function winTypeText(text) {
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

const UNSUPPORTED = { error: '当前操作系统暂不支持屏幕控制（仅支持 Windows 和 macOS）' };

function clampRegion(region) {
  if (!region || typeof region !== 'object') return null;
  const x = Math.max(0, toInt(region.x, 0));
  const y = Math.max(0, toInt(region.y, 0));
  const w = Math.max(0, toInt(region.width, 0));
  const h = Math.max(0, toInt(region.height, 0));
  if (w < 8 || h < 8) return null;
  return { x, y, w, h };
}

async function screenshot(region) {
  const r = clampRegion(region);
  if (IS_WIN) return screenshotWin(r);
  if (IS_MAC) return screenshotMac(r);
  return UNSUPPORTED;
}

async function drag(fromX, fromY, toX, toY) {
  if (![fromX, fromY, toX, toY].every((v) => Number.isFinite(Number(v)))) return { error: '起点和终点的 x、y 必须是数字坐标' };
  if (IS_WIN) return winDrag(fromX, fromY, toX, toY);
  if (IS_MAC) return macDrag(fromX, fromY, toX, toY);
  return UNSUPPORTED;
}

async function click(x, y, button, count) {
  if (!Number.isFinite(Number(x)) || !Number.isFinite(Number(y))) return { error: 'x、y 必须是数字坐标' };
  const b = ['left', 'right', 'middle'].includes(button) ? button : 'left';
  const c = toInt(count, 1);
  if (IS_WIN) return winClick(x, y, b, c);
  if (IS_MAC) return macClick(x, y, b, c);
  return UNSUPPORTED;
}

async function typeText(text) {
  if (typeof text !== 'string' || !text.length) return { error: 'text 不能为空' };
  if (IS_WIN) return winTypeText(text);
  if (IS_MAC) return macTypeText(text);
  return UNSUPPORTED;
}

async function keyPress(keys) {
  if (!String(keys || '').trim()) return { error: 'keys 不能为空' };
  if (IS_WIN) return winKeyPress(keys);
  if (IS_MAC) return macKeyPress(keys);
  return UNSUPPORTED;
}

async function scroll(direction, amount) {
  const d = ['up', 'down', 'left', 'right'].includes(direction) ? direction : 'down';
  if (IS_WIN) return winScroll(d, amount);
  if (IS_MAC) return macScroll(d, amount);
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
    const r = await psRun(
      "Add-Type -AssemblyName System.Windows.Forms; $b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; Write-Output ($b.Width.ToString() + 'x' + $b.Height.ToString())",
      {},
      7000
    );
    const m = String(r.stdout || '').trim().match(/(\d+)\s*x\s*(\d+)/);
    if (m) return { w: Number(m[1]), h: Number(m[2]), x: 0, y: 0 };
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
    "var label=(el.innerText||el.getAttribute('aria-label')||el.getAttribute('placeholder')||el.value||el.getAttribute('title')||'').toString().replace(/\\s+/g,' ').trim().slice(0,60);",
    "var role=(el.tagName||'').toLowerCase();if(el.getAttribute('role'))role=el.getAttribute('role');",
    "arr.push({role:role,text:label,x:Math.round(r.left+window.scrollX+r.width/2),y:Math.round(r.top+window.scrollY+r.height/2),w:Math.round(r.width),h:Math.round(r.height)});",
    "}",
    "JSON.stringify({url:location.href,title:document.title,text:(document.body?document.body.innerText:'').slice(0,2800),elements:arr});",
  ].join('');
}

function getBrowserDom() {
  if (!IS_MAC) return Promise.resolve(null);
  return new Promise((resolve) => {
    const js = browserDomScript();
    const q = asAppleScriptString(js);
    const run = (script, timeout = 7000) =>
      new Promise((res) => {
        let out = '';
        let err = '';
        let child;
        try {
          child = spawn('osascript', ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (e) {
          res({ code: -1, stdout: '', stderr: e.message });
          return;
        }
        const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} }, timeout);
        child.stdout.on('data', (d) => (out += d.toString('utf8')));
        child.stderr.on('data', (d) => (err += d.toString('utf8')));
        child.on('error', (e) => { clearTimeout(t); res({ code: -1, stdout: '', stderr: e.message }); });
        child.on('close', (code) => { clearTimeout(t); res({ code, stdout: out, stderr: err }); });
      });

    (async () => {
      let front = '';
      try {
        const f = await run(
          'tell application "System Events" to get name of first application process whose frontmost is true',
          2500
        );
        front = (f.stdout || '').trim();
      } catch (_) {
        front = '';
      }
      let kind = '';
      if (/Safari/i.test(front)) kind = 'safari';
      else if (/Chrome|Chromium/i.test(front)) kind = 'chrome';
      else if (/Edge/i.test(front)) kind = 'edge';
      else if (/Brave/i.test(front)) kind = 'brave';
      else if (/Arc/i.test(front)) kind = 'chrome';
      else if (/Firefox/i.test(front)) kind = 'firefox';
      if (!kind) return resolve(null);

      let r;
      if (kind === 'safari') {
        r = await run(
          `tell application "Safari"\nif (count of windows) is 0 then return "__NONE__"\nset t to current tab of front window\nset u to URL of t\nset tt to name of t\ntry\nset domResult to do JavaScript ${q} in t\non error errm\nreturn "ERROR:" & errm\nend try\nreturn u & linefeed & tt & linefeed & domResult\nend tell`
        );
      } else if (kind === 'firefox') {
        return resolve(null);
      } else {
        const appName = kind === 'edge' ? 'Microsoft Edge' : kind === 'brave' ? 'Brave Browser' : 'Google Chrome';
        r = await run(
          `tell application ${asAppleScriptString(appName)}\nif (count of windows) is 0 then return "__NONE__"\nset t to active tab of front window\nset u to URL of t\nset tt to title of t\ntry\nset domResult to execute t javascript ${q}\non error errm\nreturn "ERROR:" & errm\nend try\nreturn u & linefeed & tt & linefeed & domResult\nend tell`
        );
      }
      const out = String(r.stdout || '').trim();
      if (!out || out === '__NONE__') return resolve(null);
      if (out.startsWith('ERROR:')) return resolve({ app: front, error: out.slice(6).trim().slice(0, 160) });
      const lines = out.split(/\r?\n/);
      const domJson = lines.pop() || '';
      let dom = null;
      try {
        dom = JSON.parse(domJson);
      } catch (_) {
        return resolve({ app: front, error: '浏览器没有返回可解析的 DOM（可能需在浏览器设置中允许 Apple 事件执行 JavaScript）' });
      }
      if (!dom || !Array.isArray(dom.elements)) return resolve(null);
      return resolve({
        app: front,
        url: String(dom.url || lines[0] || '').slice(0, 300),
        title: String(dom.title || lines[1] || '').slice(0, 200),
        text: String(dom.text || '').replace(/\s+\n/g, '\n').slice(0, 2800),
        elements: dom.elements.slice(0, 45).map((e) => ({
          role: String(e.role || '').slice(0, 20),
          text: String(e.text || '').slice(0, 80),
          x: Math.round(Number(e.x) || 0),
          y: Math.round(Number(e.y) || 0),
          w: Math.round(Number(e.w) || 0),
          h: Math.round(Number(e.h) || 0),
        })),
      });
    })().catch(() => resolve(null));
  });
}

module.exports = { screenshot, click, drag, typeText, keyPress, scroll, ocrImage, ocrImageBoxes, getAxTree, compileSwiftOnce, openApp, getBrowserDom, screenSize, axAct, axGeometry };