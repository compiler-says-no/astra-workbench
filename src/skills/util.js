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

module.exports = { winHelper, IS_MAC, IS_WIN, sleep, run, osa, ps, spawnDetached, clampNum };