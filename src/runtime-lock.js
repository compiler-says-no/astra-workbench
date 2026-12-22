'use strict';

/**
 * 跨进程共享的桌面运行时控制锁（Astra Bridge / Skydive / 主对话共用）。
 * 通过 DATA_DIR 下的原子锁文件互斥，防止两个入口同时向系统注入键鼠输入。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const DATA_DIR = process.env.ASTRA_DATA_DIR ? path.resolve(process.env.ASTRA_DATA_DIR) : path.join(__dirname, '..', 'data');
const LOCK_FILE = path.join(DATA_DIR, 'runtime-control.lock.json');
const DEFAULT_TTL_MS = 180000;

let seq = 0;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function safeRead() {
  try {
    const raw = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
    return raw && typeof raw === 'object' ? raw : null;
  } catch (_) { return null; }
}

function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return false;
  try { process.kill(n, 0); return true; } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function isStale(info) {
  if (!info) return true;
  const ttl = Number(info.ttlMs) || DEFAULT_TTL_MS;
  if (!pidAlive(info.pid)) return true;
  if (Date.now() - Number(info.ts || 0) > ttl) return true;
  return false;
}

function status() {
  const info = safeRead();
  if (!info) return { ok: true, locked: false, active: null };
  if (isStale(info)) return { ok: true, locked: false, stale: info };
  return { ok: true, locked: true, active: info, remaining_ms: Math.max(0, (Number(info.ts) + (Number(info.ttlMs) || DEFAULT_TTL_MS)) - Date.now()) };
}

async function acquireOnce(owner, label, ttlMs) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const lock = {
      id: `lock_${process.pid}_${Date.now().toString(36)}_${++seq}`,
      owner: String(owner || 'local'),
      label: String(label || '').slice(0, 160),
      pid: process.pid,
      host: os.hostname(),
      ts: Date.now(),
      ttlMs: Number(ttlMs) || DEFAULT_TTL_MS,
    };
    const fd = fs.openSync(LOCK_FILE, 'wx');
    try { fs.writeFileSync(fd, JSON.stringify(lock), 'utf8'); } finally { fs.closeSync(fd); }
    return { ok: true, lock };
  } catch (err) {
    if (err && err.code === 'EEXIST') return { ok: false, busy: true, active: safeRead() };
    return { ok: false, error: (err && err.message) || String(err) };
  }
}

async function acquire(owner, label, opts = {}) {
  const timeoutMs = Math.max(0, Number(opts.timeoutMs) || 0);
  const ttlMs = Math.max(5000, Number(opts.ttlMs) || DEFAULT_TTL_MS);
  const started = Date.now();
  for (;;) {
    const r = await acquireOnce(owner, label, ttlMs);
    if (r.ok) return r.lock;
    if (!r.busy) throw new Error(r.error || '无法获取运行时控制锁');
    const cur = r.active;
    if (isStale(cur)) {
      try { fs.unlinkSync(LOCK_FILE); } catch (_) {}
      continue;
    }
    if (Date.now() - started >= timeoutMs) {
      const err = new Error(`桌面控制权被占用：${cur && cur.owner ? cur.owner : 'unknown'}${cur && cur.label ? '（' + cur.label + '）' : ''}，请稍后重试`);
      err.code = 'runtime-busy';
      err.active = cur || null;
      throw err;
    }
    if (typeof opts.onWait === 'function') {
      try { opts.onWait({ active: cur || null }); } catch (_) {}
    }
    await sleep(120);
  }
}

function release(lock) {
  if (!lock || !lock.id) return false;
  const cur = safeRead();
  if (cur && cur.id === lock.id) {
    try { fs.unlinkSync(LOCK_FILE); return true; } catch (_) {}
  }
  return false;
}

async function withRuntimeLock(owner, label, fn, opts = {}) {
  const lock = await acquire(owner, label, opts);
  try {
    return await fn(lock);
  } finally {
    release(lock);
  }
}

/** 刷新当前持有者的心跳，长任务可周期性调用 */
function touch(lock) {
  if (!lock || !lock.id) return false;
  const cur = safeRead();
  if (!cur || cur.id !== lock.id) return false;
  cur.ts = Date.now();
  try { fs.writeFileSync(LOCK_FILE, JSON.stringify(cur), 'utf8'); return true; } catch (_) { return false; }
}

module.exports = { acquire, release, withRuntimeLock, status, touch, LOCK_FILE };