'use strict';

/**
 * Linux X11 桌面后端（零第三方依赖，调用系统工具）。
 * 遵循与 Windows / macOS 后端一致的契约：capture / input / monitor / window。
 *
 * 依赖（按需）：
 *  - 截图：import (ImageMagick) / scrot / gnome-screenshot
 *  - 输入：xdotool（点击、拖拽、按键、输入、滚动）
 *  - 剪贴板：xclip / xsel（中文输入兜底）
 *  - 屏幕信息：xrandr / xdpyinfo
 *
 * Wayland 约束：不注入输入，只提供只读 observe（fail-closed），
 * 与 DeskDive 的原生 Wayland 策略一致；需要输入时请用 X11 会话（XWayland）。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

function runCmd(file, args, opts = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(file, args, { env: { ...process.env, ...(opts.env || {}) }, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ code: -1, stdout: '', stderr: err.message });
      return;
    }
    let out = Buffer.alloc(0);
    let err = Buffer.alloc(0);
    child.stdout.on('data', (c) => { out = Buffer.concat([out, c]); });
    child.stderr.on('data', (c) => { err = Buffer.concat([err, c]); });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} }, opts.timeout || 15000);
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, stdout: '', stderr: e.message }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code === null ? -1 : code, stdout: out.toString('utf8'), stderr: err.toString('utf8') });
    });
    if (opts.input !== undefined) {
      try { child.stdin.write(opts.input); child.stdin.end(); } catch (_) {}
    }
  });
}

async function which(cmd) {
  const r = await runCmd('sh', ['-c', `command -v ${cmd}`], { timeout: 3000 });
  return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : '';
}

/** 检测 X11 会话与所需工具，返回 capability 报告。 */
async function capabilities() {
  const session = String(process.env.XDG_SESSION_TYPE || '').toLowerCase();
  const display = Boolean(process.env.DISPLAY);
  const wayland = session === 'wayland' || Boolean(process.env.WAYLAND_DISPLAY) && !display;
  const tools = {};
  for (const k of ['xdotool', 'import', 'scrot', 'gnome-screenshot', 'xclip', 'xsel', 'xrandr', 'xdpyinfo']) {
    tools[k] = Boolean(await which(k));
  }
  const captureTool = tools.import ? 'import' : tools.scrot ? 'scrot' : tools['gnome-screenshot'] ? 'gnome-screenshot' : '';
  return {
    backend: 'x11',
    available: display && !wayland,
    observeOnly: wayland,
    sessionType: session || 'unknown',
    display: process.env.DISPLAY || '',
    tools,
    captureTool,
    inputTool: tools.xdotool ? 'xdotool' : '',
    hint: wayland
      ? '当前为 Wayland 会话：仅支持只读观察，不支持键鼠注入（fail-closed）。如需操作桌面请切换 X11 会话或通过 XWayland 运行。'
      : !display
        ? '未检测到 DISPLAY，无法连接 X11 显示服务。'
        : !captureTool
          ? '缺少截图工具，请安装 ImageMagick(import) 或 scrot 或 gnome-screenshot。'
          : !tools.xdotool
            ? '缺少 xdotool，无法执行鼠标/键盘输入（截图仍可用）。'
            : '',
  };
}

async function monitorGeometry() {
  const r = await runCmd('xdpyinfo', [], { timeout: 5000 });
  const m = r.stdout.match(/dimensions:\s*(\d+)x(\d+)/);
  if (m) return { width: Number(m[1]), height: Number(m[2]) };
  const xr = await runCmd('xrandr', [], { timeout: 5000 });
  const xm = xr.stdout.match(/\*\s*(\d+)x(\d+)/);
  if (xm) return { width: Number(xm[1]), height: Number(xm[2]) };
  return null;
}

async function capture(region) {
  const cap = await capabilities();
  if (cap.observeOnly) return { error: cap.hint };
  if (!cap.captureTool) return { error: cap.hint || 'X11 缺少截图工具' };
  const dir = path.join(process.env.ASTRA_DATA_DIR ? path.resolve(process.env.ASTRA_DATA_DIR) : path.join(__dirname, '..', 'data'), 'shots');
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
  const file = path.join(dir, `x11-${Date.now()}-${process.pid}.png`);
  let r;
  const rGeo = region && region.w > 0 && region.h > 0 ? `${region.w}x${region.h}+${region.x}+${region.y}` : '';
  if (cap.captureTool === 'import') {
    r = rGeo
      ? await runCmd('import', ['-window', 'root', '-crop', rGeo, '+repage', file])
      : await runCmd('import', ['-window', 'root', file]);
  } else if (cap.captureTool === 'scrot') {
    r = rGeo ? await runCmd('scrot', ['-a', rGeo, file]) : await runCmd('scrot', [file]);
  } else {
    r = rGeo ? await runCmd('gnome-screenshot', ['-f', file, '-a']) : await runCmd('gnome-screenshot', ['-f', file]);
    // gnome-screenshot -a 会进入交互选区，区域截图优先用 import/scrot
  }
  if (r.code !== 0 || !fs.existsSync(file)) {
    return { error: `X11 截图失败：${(r.stderr || '未知错误').trim()}` };
  }
  let data = '';
  try {
    data = fs.readFileSync(file).toString('base64');
  } finally {
    try { fs.unlinkSync(file); } catch (_) {}
  }
  const geo = region && region.w > 0 ? region : await monitorGeometry();
  const note = region && region.w > 0
    ? `这是屏幕区域 (${region.x}, ${region.y}, ${region.w}x${region.h}) 的截图；图中坐标 (px, py) 对应整屏 (${region.x}+px, ${region.y}+py)。`
    : '打开的是主显示屏，鼠标坐标直接使用这张截图的像素坐标，左上角为 (0,0)。';
  return {
    result: `截图成功：X11 ${geo ? geo.width + 'x' + geo.height + ' 像素' : ''}。${note}（截图仅保存在内存，不落盘）`,
    images: [{ mime: 'image/png', data }],
  };
}

async function requireInput() {
  const cap = await capabilities();
  if (cap.observeOnly) return cap.hint;
  if (!cap.inputTool) return '缺少 xdotool，无法执行 X11 输入。请安装 xdotool 后重试。';
  return '';
}

async function click(x, y, button = 'left', count = 1) {
  const err = await requireInput();
  if (err) return { error: err };
  const b = ['left', 'right', 'middle'].includes(button) ? button : 'left';
  const c = Math.max(1, Math.min(3, Number(count) || 1));
  const btnNum = b === 'right' ? 3 : b === 'middle' ? 2 : 1;
  const args = [];
  for (let i = 0; i < c; i += 1) args.push('mousemove', String(Math.round(x)), String(Math.round(y)), 'click', String(btnNum));
  const r = await runCmd('xdotool', args, { timeout: 10000 });
  return r.code === 0 ? { result: `已点击 (${Math.round(x)}, ${Math.round(y)}) ${b}${c > 1 ? ` ×${c}` : ''}` } : { error: `xdotool 点击失败：${r.stderr.trim()}` };
}

async function drag(x1, y1, x2, y2) {
  const err = await requireInput();
  if (err) return { error: err };
  const r = await runCmd('xdotool', [
    'mousemove', String(Math.round(x1)), String(Math.round(y1)),
    'mousedown', '1',
    'mousemove', '--sync', String(Math.round(x2)), String(Math.round(y2)),
    'mouseup', '1',
  ], { timeout: 10000 });
  return r.code === 0 ? { result: `已拖拽 (${x1},${y1}) → (${x2},${y2})` } : { error: `xdotool 拖拽失败：${r.stderr.trim()}` };
}

async function keyPress(keys) {
  const err = await requireInput();
  if (err) return { error: err };
  // 兼容 "ctrl+c" / "Ctrl+Shift+Space" 写法
  const combo = String(keys || '').trim().replace(/\s*\+\s*/g, '+');
  const parts = combo.split('+').map((x) => x.trim()).filter(Boolean);
  const aliases = { ctrl: 'Control_L', control: 'Control_L', cmd: 'Super_L', meta: 'Super_L', alt: 'Alt_L', shift: 'Shift_L', enter: 'Return', esc: 'Escape', space: 'space', backspace: 'BackSpace', delete: 'Delete' };
  const mapped = parts.map((p) => aliases[p.toLowerCase()] || p);
  const args = ['key', '--clearmodifiers', mapped.join('+')];
  const r = await runCmd('xdotool', args, { timeout: 10000 });
  return r.code === 0 ? { result: `已按键 ${combo}` } : { error: `xdotool 按键失败：${r.stderr.trim()}` };
}

async function typeText(text) {
  const err = await requireInput();
  if (err) return { error: err };
  const str = String(text || '');
  if (!str) return { error: 'text 不能为空' };
  // 纯 ASCII 直接 type；含中文/非 ASCII 时尝试剪贴板粘贴（Ctrl+V）
  if (/^[\x20-\x7e\n\r\t]+$/.test(str)) {
    const r = await runCmd('xdotool', ['type', '--clearmodifiers', '--delay', '12', '--', str], { timeout: 20000 });
    return r.code === 0 ? { result: `已输入 ${str.length} 字符` } : { error: `xdotool 输入失败：${r.stderr.trim()}` };
  }
  const cap = await capabilities();
  const clip = cap.tools.xclip ? 'xclip' : cap.tools.xsel ? 'xsel' : '';
  if (!clip) return { error: '输入含中文，但本机缺少 xclip / xsel 剪贴板工具，无法粘贴非 ASCII 文本。' };
  const w = clip === 'xclip' ? await runCmd('xclip', ['-selection', 'clipboard'], { input: str, timeout: 5000 })
    : await runCmd('xsel', ['--clipboard', '--input'], { input: str, timeout: 5000 });
  if (w.code !== 0) return { error: `写入剪贴板失败：${w.stderr.trim()}` };
  const p = await runCmd('xdotool', ['key', '--clearmodifiers', 'ctrl+v'], { timeout: 10000 });
  return p.code === 0 ? { result: `已通过剪贴板输入 ${str.length} 字符` } : { error: `粘贴失败：${p.stderr.trim()}` };
}

async function scroll(direction, amount) {
  const err = await requireInput();
  if (err) return { error: err };
  const d = ['up', 'down', 'left', 'right'].includes(direction) ? direction : 'down';
  const btn = { up: 4, down: 5, left: 6, right: 7 }[d];
  const n = Math.max(1, Math.min(20, Math.round(Number(amount) || 3)));
  const args = [];
  for (let i = 0; i < n; i += 1) args.push('click', String(btn));
  const r = await runCmd('xdotool', args, { timeout: 10000 });
  return r.code === 0 ? { result: `已向${d}滚动 ${n} 格` } : { error: `xdotool 滚动失败：${r.stderr.trim()}` };
}

async function mousePosition() {
  const err = await requireInput();
  if (err) return { error: err };
  const r = await runCmd('xdotool', ['getmouselocation', '--shell'], { timeout: 5000 });
  const x = r.stdout.match(/X=(\d+)/);
  const y = r.stdout.match(/Y=(\d+)/);
  return x && y ? { x: Number(x[1]), y: Number(y[1]) } : { error: '无法读取鼠标位置' };
}

module.exports = { capabilities, monitorGeometry, capture, click, drag, keyPress, typeText, scroll, mousePosition };
