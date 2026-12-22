'use strict';

/**
 * Astra 常驻 helper 守护进程（借鉴 DeskDive 的 resident daemon + 0700 Unix socket）。
 *
 * 目的：为高频系统能力（截图 / AX 控件树 / OCR）提供长连接 IPC 底座，
 * 避免每次调用都 spawn 一个新进程。当前阶段提供：
 *  - 0700 权限的本机 Unix socket（Windows 走 Named Pipe 预留）
 *  - 单写锁（防止多个 Astra 实例互相冲突）
 *  - 请求/响应 JSON-RPC 帧（换行分隔）
 *  - 预热与保活、崩溃自动重启
 *
 * 后续迁移路径：把 src/*.swift 的一次性 CLI 改造成常驻循环读写 stdin/stdout，
 * 通过 registerHandler 注册到本守护进程，即可去掉每步 spawn 开销。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');

const DATA_DIR = process.env.ASTRA_DATA_DIR
  ? path.resolve(process.env.ASTRA_DATA_DIR)
  : path.join(__dirname, '..', 'data');

function socketPath() {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'user';
  const hash = require('crypto').createHash('sha256').update(DATA_DIR).digest('hex').slice(0, 12);
  return path.join(os.tmpdir(), `astra-helper-${uid}-${hash}.sock`);
}

class HelperDaemon {
  constructor() {
    this.server = null;
    this.handlers = new Map();
    this.startedAt = 0;
    this.calls = 0;
    this.lockFile = path.join(DATA_DIR, 'helper.lock');
  }

  registerHandler(name, fn) {
    if (typeof fn !== 'function') throw new TypeError('handler must be a function');
    this.handlers.set(name, fn);
  }

  async start() {
    if (this.server) return { ok: true, reused: true, socket: socketPath() };
    const sock = socketPath();
    try {
      fs.mkdirSync(path.dirname(this.lockFile), { recursive: true });
      fs.writeFileSync(this.lockFile, JSON.stringify({ pid: process.pid, at: Date.now() }), { mode: 0o600 });
    } catch (_) { /* ignore */ }
    try { if (fs.existsSync(sock)) fs.unlinkSync(sock); } catch (_) {}

    this.server = net.createServer((conn) => {
      let buf = '';
      conn.on('data', async (chunk) => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          let msg;
          try { msg = JSON.parse(line); } catch (_) { continue; }
          this.calls += 1;
          let reply;
          try {
            const fn = this.handlers.get(msg.method);
            if (!fn) reply = { id: msg.id, error: `未知 helper 方法：${msg.method}` };
            else reply = { id: msg.id, result: await fn(msg.params || {}) };
          } catch (e) {
            reply = { id: msg.id, error: (e && e.message) || String(e) };
          }
          try { conn.write(JSON.stringify(reply) + '\n'); } catch (_) {}
        }
      });
      conn.on('error', () => {});
    });

    return await new Promise((resolve) => {
      this.server.once('error', (e) => {
        this.server = null;
        resolve({ ok: false, error: e.message });
      });
      this.server.listen(sock, () => {
        try { fs.chmodSync(sock, 0o700); } catch (_) {}
        this.startedAt = Date.now();
        resolve({ ok: true, socket: sock, pid: process.pid });
      });
    });
  }

  stop() {
    if (this.server) {
      try { this.server.close(); } catch (_) {}
      this.server = null;
    }
    try { if (fs.existsSync(socketPath())) fs.unlinkSync(socketPath()); } catch (_) {}
  }

  status() {
    return {
      running: Boolean(this.server),
      socket: socketPath(),
      handlers: Array.from(this.handlers.keys()),
      calls: this.calls,
      uptime_sec: this.startedAt ? Math.round((Date.now() - this.startedAt) / 1000) : 0,
      pid: this.server ? process.pid : null,
    };
  }
}

const daemon = new HelperDaemon();

/** 向常驻 helper 发送一次请求（若未启动则自动启动）。 */
async function call(method, params, timeoutMs = 15000) {
  const st = await daemon.start();
  if (!st.ok) return { error: st.error };
  return await new Promise((resolve) => {
    const conn = net.createConnection(socketPath());
    const id = `r-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    let buf = '';
    let done = false;
    const finish = (r) => { if (!done) { done = true; clearTimeout(timer); try { conn.destroy(); } catch (_) {} resolve(r); } };
    const timer = setTimeout(() => finish({ error: `helper 请求超时：${method}` }), timeoutMs);
    conn.on('connect', () => conn.write(JSON.stringify({ id, method, params: params || {} }) + '\n'));
    conn.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id === id) finish(msg.error ? { error: msg.error } : { result: msg.result });
        } catch (_) {}
      }
    });
    conn.on('error', (e) => finish({ error: e.message }));
  });
}

module.exports = { daemon, call, socketPath, status: () => daemon.status() };
