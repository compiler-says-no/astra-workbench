'use strict';

/**
 * 技能层公共工具：子进程执行（带超时）、macOS osascript、Windows PowerShell（UTF-16LE Base64，避免中文引号转义问题）。
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let done = false;
    let child;
    const finish = (r) => { if (done) return; done = true; resolve(r); };
    try {
      child = spawn(cmd, args || [], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) {
      finish({ code: -1, stdout: '', stderr: e.message });
      return;
    }
    const timeout = Number(opts.timeout) || 10000;
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (_) { /* ignore */ }
      finish({ code: -1, stdout: out, stderr: err || 'timeout' });
    }, timeout);
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.on('error', (e) => { clearTimeout(timer); finish({ code: -1, stdout: out, stderr: e.message }); });
    child.on('close', (code) => { clearTimeout(timer); finish({ code: code === null ? -1 : code, stdout: out, stderr: err }); });
  });
}

/**
 * Windows 编译屏幕助手（astra-win-helper.exe，构建时随包编译）。
 * 受限语言模式机器上 PowerShell Add-Type 被禁，所有 Win32 操作优先走助手。
 * 返回解析后的 JSON 对象；助手不存在/不可解析时返回 null（调用方回退 PS）。
 */
async function winHelper(sub, args = [], opts = {}) {
  if (!IS_WIN) return null;
  const helper = path.join(__dirname, '..', 'astra-win-helper.exe');
  if (!fs.existsSync(helper)) return null;
  const r = await run(helper, [sub, ...args], opts);
  const raw = String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
  try {
    const j = JSON.parse(raw);
    return j && typeof j === 'object' ? j : null;
  } catch (_) { return null; }
}

/** macOS osascript（多行脚本用 -e 逐行传入）。 */
function osa(script, timeout = 8000) {
  const lines = String(script).split('\n').map((l) => l.trim()).filter(Boolean);
  const args = [];
  for (const line of lines) args.push('-e', line);
  return run('osascript', args, { timeout });
}

/** Windows PowerShell：脚本 UTF-16LE Base64，stdout 统一 UTF-8。 */
function ps(script, timeout = 15000) {
  const full = '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[Console]::OutputEncoding;\n' + String(script);
  const encoded = Buffer.from(full, 'utf16le').toString('base64');
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { timeout });
}

/** 启动类命令：不等待子进程退出（open / cmd start / pmset）。 */
function spawnDetached(cmd, args, opts = {}) {
  try {
    const child = spawn(cmd, args || [], { stdio: 'ignore', detached: true, windowsHide: true });
    if (child && typeof child.unref === 'function') child.unref();
    return { ok: true };
  } catch (e) {
    return { error: e.message };
  }
}

function clampNum(n, min, max) { return Math.min(max, Math.max(min, Number(n) || 0)); }

/** 读取当前前台应用名（mac 进程名 / Win 进程名）；读不到返回空串。 */
async function getForegroundApp() {
  if (IS_MAC) {
    const r = await osa('tell application "System Events" to get name of first application process whose frontmost is true', 4000);
    return r.code === 0 ? String(r.stdout || '').trim() : '';
  }
  if (IS_WIN) {
    const r = await ps('(Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | Sort-Object StartTime -Descending | Select-Object -First 1).ProcessName', 6000);
    return r.code === 0 ? String(r.stdout || '').trim() : '';
  }
  return '';
}

/** 工作台自身进程名匹配（Electron 主进程 / helper / 中文名）。 */
const SELF_APP_RE = /astra|electron|workbench|工作台|helper|节点/i;

/** 判断前台是否为工作台自身；读不到前台（空串）时不误判为自身。 */
function isSelfForeground(name) {
  const n = String(name || '').trim();
  return !!n && SELF_APP_RE.test(n);
}

module.exports = { winHelper, IS_MAC, IS_WIN, sleep, run, osa, ps, spawnDetached, clampNum, getForegroundApp, isSelfForeground };