'use strict';

/**
 * 常驻终端会话：优先使用 node-pty 伪终端（readline 回显、方向键历史、ANSI 配色完整），
 * 若 node-pty 原生模块不可用则回退到普通子进程管道（仅基础命令行体验）。
 *
 * 平台 shell 清单：
 *  - macOS / Linux：zsh、bash
 *  - Windows：PowerShell、CMD
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');

const IS_WIN = process.platform === 'win32';

// node-pty 为原生 NAPI 模块；加载失败（打包缺 prebuild）时降级到管道方案
let pty = null;
try {
  pty = require('node-pty');
} catch (e) {
  pty = null;
}

const SHELLS = IS_WIN
  ? [
      { id: 'powershell', label: 'PowerShell', bin: 'powershell.exe', args: ['-NoProfile'] },
      { id: 'cmd', label: 'CMD', bin: 'cmd.exe', args: [] },
    ]
  : [
      { id: 'zsh', label: 'zsh', bin: '/bin/zsh', args: ['-i'] },
      { id: 'bash', label: 'bash', bin: '/bin/bash', args: ['-i'] },
    ];

// 缓冲区上限：长时间运行避免内存膨胀，超出后保留最近一段
const MAX_BUF = 200 * 1024;

const sessions = new Map();
let seq = 0;

function listShells() {
  return SHELLS.map((s) => ({ id: s.id, label: s.label, pty: !!pty }));
}

function resolveShell(id) {
  return SHELLS.find((s) => s.id === id) || SHELLS[0];
}

function trimBuf(sess) {
  if (sess.buf.length <= MAX_BUF) return;
  const drop = sess.buf.length - MAX_BUF;
  sess.buf = sess.buf.slice(drop);
  sess.offset = Math.max(0, sess.offset - drop);
}

// 管道回退方案：结束后回显当前目录，供前端刷新提示符路径（行内标记，前端过滤）
function wrapCommand(shellId, cmd) {
  const c = String(cmd || '').replace(/\n+$/, '');
  if (!c) return '';
  if (shellId === 'cmd') return c + ' & echo __A_PWD=%CD%';
  if (shellId === 'powershell') return c + '; echo "__A_PWD=$($PWD.Path)"';
  return c + '; __A_PWD=$(pwd); echo "__A_PWD=$__A_PWD"';
}

function start({ shell, cwd, workspace, cols, rows }) {
  const spec = resolveShell(shell);
  let dir = cwd || workspace || process.cwd();
  if (!fs.existsSync(dir)) dir = os.homedir();

  const sid = 'term-' + (++seq) + '-' + Date.now().toString(36);
  const sess = {
    id: sid,
    shell: spec.id,
    label: spec.label,
    cwd: dir,
    pty: false,
    child: null,
    term: null,
    buf: '',
    offset: 0,
    closed: false,
    exitCode: null,
  };

  if (pty) {
    let term;
    try {
      term = pty.spawn(spec.bin, spec.args, {
        name: 'xterm-256color',
        cols: Number(cols) || 80,
        rows: Number(rows) || 24,
        cwd: dir,
        env: { ...process.env, TERM: 'xterm-256color', ASTRA_TERM: '1' },
      });
    } catch (e) {
      return { error: '启动 shell 失败：' + (e.message || String(e)) };
    }
    sess.pty = true;
    sess.term = term;
    term.onData((d) => { sess.buf += d; trimBuf(sess); });
    term.onExit(({ exitCode } = {}) => {
      sess.closed = true;
      sess.exitCode = exitCode == null ? 0 : exitCode;
    });
  } else {
    let child;
    try {
      child = spawn(spec.bin, spec.args, {
        cwd: dir,
        env: { ...process.env, TERM: 'xterm-256color', ASTRA_TERM: '1' },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (e) {
      return { error: '启动 shell 失败：' + (e.message || String(e)) };
    }
    sess.child = child;
    const onData = (d) => { sess.buf += d.toString('utf8'); trimBuf(sess); };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('close', (code) => {
      sess.closed = true;
      sess.exitCode = code;
      sess.buf += `\n[进程已退出，代码 ${code == null ? 0 : code}]\n`;
      trimBuf(sess);
    });
    child.on('error', (e) => {
      sess.closed = true;
      sess.buf += '\n[启动失败：' + (e.message || String(e)) + ']\n';
      trimBuf(sess);
    });
  }

  sessions.set(sid, sess);
  return { sessionId: sid, shell: sess.shell, label: sess.label, cwd: sess.cwd, pty: sess.pty };
}

function write(sid, data) {
  const sess = sessions.get(sid);
  if (!sess) return { error: '会话不存在或已关闭' };
  if (sess.closed) return { error: '会话已退出' };
  const raw = String(data == null ? '' : data);
  try {
    if (sess.pty) {
      sess.term.write(raw);
    } else {
      const wrapped = wrapCommand(sess.shell, raw);
      if (!wrapped) return { ok: true };
      sess.child.stdin.write(wrapped.endsWith('\n') ? wrapped : wrapped + '\n');
    }
  } catch (e) {
    return { error: '写入失败：' + (e.message || String(e)) };
  }
  return { ok: true };
}

function resize(sid, cols, rows) {
  const sess = sessions.get(sid);
  if (!sess || sess.closed) return { error: '会话不存在' };
  if (sess.pty) {
    try { sess.term.resize(Number(cols) || 80, Number(rows) || 24); } catch (_) {}
  }
  return { ok: true };
}

function output(sid, offset) {
  const sess = sessions.get(sid);
  if (!sess) return { error: '会话不存在' };
  const off = Math.max(0, Number(offset) || 0);
  const slice = sess.buf.slice(off);
  return {
    data: slice,
    next: sess.offset + sess.buf.length,
    closed: sess.closed,
    exitCode: sess.exitCode,
  };
}

function close(sid) {
  const sess = sessions.get(sid);
  if (!sess) return { ok: true };
  try {
    if (sess.pty) sess.term.kill();
    else {
      try { sess.child.stdin.end(); } catch (_) {}
      try { sess.child.kill('SIGTERM'); } catch (_) {}
    }
  } catch (_) {}
  sessions.delete(sid);
  return { ok: true };
}

function closeAll() {
  for (const sess of sessions.values()) {
    try {
      if (sess.pty) sess.term.kill();
      else sess.child.kill('SIGTERM');
    } catch (_) {}
  }
  sessions.clear();
}

module.exports = { listShells, start, write, resize, output, close, closeAll };
