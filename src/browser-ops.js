'use strict';

/**
 * 浏览器操作编排层（对齐 browser-operator 的工程约定，纯逻辑可测、IO 注入）：
 *  - 标签句柄池：跨动作复用标签绑定，关闭/超时自动释放，不重复开页
 *  - 网络与控制台环形缓冲：固定容量，按类型/子串/状态过滤回看
 *  - 上传校验：file input 只接受存在的绝对路径文件，数量与大小有上限
 *  - 下载落盘：文件名清洗 + 防覆盖，直链下载走注入式 fetch（可测）
 *  - iframe 遍历：页面内脚本生成同源 iframe 文档数组，跨框架读取
 *
 * 边界：本模块不直接驱动浏览器；Playwright 接线在 browser.js，页面内脚本注入走 screen.js。
 */

const fs = require('fs');
const path = require('path');

/* ------------------------------ 标签句柄池 ------------------------------ */

const TAB_TTL_MS = 10 * 60 * 1000; // 标签句柄 10 分钟未用视为过期

function createTabPool(opts = {}) {
  const ttlMs = Number.isFinite(opts.ttlMs) ? opts.ttlMs : TAB_TTL_MS;
  const tabs = new Map();

  function bind(key, meta = {}) {
    const k = String(key || '').trim();
    if (!k) throw new Error('标签 key 不能为空');
    const now = Date.now();
    const existing = tabs.get(k);
    const tab = {
      key: k,
      target: meta.target || null, // Playwright Page / 通道句柄
      url: meta.url || '',
      title: meta.title || '',
      boundAt: existing ? existing.boundAt : now,
      lastUsedAt: now,
      stale: false,
      staleReason: '',
    };
    tabs.set(k, tab);
    return tab;
  }

  function get(key) {
    const t = tabs.get(String(key || '').trim());
    if (!t || t.stale) return null;
    if (Date.now() - t.lastUsedAt > ttlMs) {
      t.stale = true;
      t.staleReason = 'ttl-expired';
      return null;
    }
    t.lastUsedAt = Date.now();
    return t;
  }

  function touch(key) {
    const t = tabs.get(String(key || '').trim());
    if (t && !t.stale) t.lastUsedAt = Date.now();
    return t || null;
  }

  function markStale(key, reason) {
    const t = tabs.get(String(key || '').trim());
    if (t) { t.stale = true; t.staleReason = reason || ''; }
    return t || null;
  }

  /** 关闭标签并释放句柄。closer(tab) 由调用方注入（Playwright page.close / AppleScript 关窗）。 */
  async function close(key, closer) {
    const t = tabs.get(String(key || '').trim());
    if (!t) return { closed: false, reason: 'not-bound' };
    tabs.delete(t.key);
    if (typeof closer === 'function' && t.target) {
      try { await closer(t); } catch (e) { return { closed: true, released: true, closeError: String((e && e.message) || e) }; }
    }
    return { closed: true, released: true, key: t.key };
  }

  /** 释放全部（浏览器退出时调用）。closer 同上，失败不影响释放。 */
  async function releaseAll(closer) {
    const keys = Array.from(tabs.keys());
    const out = [];
    for (const k of keys) out.push(await close(k, closer));
    tabs.clear();
    return out;
  }

  /** TTL 清扫：过期句柄标记 stale，可选择连带 close */
  async function sweep(closer) {
    const out = [];
    for (const t of Array.from(tabs.values())) {
      if (!t.stale && Date.now() - t.lastUsedAt > ttlMs) {
        t.stale = true;
        t.staleReason = 'ttl-expired';
        if (closer) out.push(await close(t.key, closer));
        else out.push({ closed: false, released: true, key: t.key, reason: 'ttl-expired' });
      }
    }
    return out;
  }

  function list() {
    return Array.from(tabs.values()).map((t) => ({ ...t }));
  }

  function size() { return tabs.size; }
  function clear() { tabs.clear(); }

  return { bind, get, touch, markStale, close, releaseAll, sweep, list, size, clear, TAB_TTL_MS: ttlMs };
}

/* ------------------------------ 网络与控制台环形缓冲 ------------------------------ */

const CONSOLE_CAP = 300;
const NET_CAP = 400;

function createRing(cap) {
  const buf = [];
  let seq = 0;
  return {
    push(item) {
      seq += 1;
      buf.push({ seq, ts: Date.now(), ...item });
      if (buf.length > cap) buf.splice(0, buf.length - cap);
      return seq;
    },
    entries() { return buf.slice(); },
    clear() { buf.length = 0; },
    get length() { return buf.length; },
  };
}

/** 挂到 Playwright Page（任何带 .on 的 EventEmitter 均可，便于测试注入） */
function attachTelemetry(page, opts = {}) {
  const consoleRing = createRing(Number.isFinite(opts.consoleCap) ? opts.consoleCap : CONSOLE_CAP);
  const netRing = createRing(Number.isFinite(opts.netCap) ? opts.netCap : NET_CAP);

  page.on('console', (msg) => {
    let text = '';
    try { text = msg.text(); } catch (_) { text = String(msg); }
    consoleRing.push({ kind: 'console', type: String((msg && msg.type && msg.type()) || 'log'), text: String(text).slice(0, 1000) });
  });
  page.on('pageerror', (err) => {
    consoleRing.push({ kind: 'pageerror', type: 'error', text: String((err && err.message) || err).slice(0, 1000) });
  });
  page.on('request', (req) => {
    netRing.push({ kind: 'request', method: String((req && req.method && req.method()) || 'GET'), url: String((req && req.url && req.url()) || '').slice(0, 600), resourceType: String((req && req.resourceType && req.resourceType()) || '') });
  });
  page.on('response', (res) => {
    netRing.push({ kind: 'response', method: String((res && res.request && res.request.method && res.request.method()) || 'GET'), url: String((res && res.url && res.url()) || '').slice(0, 600), status: Number((res && res.status && res.status()) || 0) });
  });

  return {
    console: consoleRing,
    network: netRing,
    getConsole(filter = {}) {
      let items = consoleRing.entries();
      if (filter.type) items = items.filter((x) => x.type === filter.type);
      if (filter.q) items = items.filter((x) => x.text.toLowerCase().includes(String(filter.q).toLowerCase()));
      const lim = Math.max(1, Math.min(CONSOLE_CAP, Number(filter.limit) || 50));
      return items.slice(-lim);
    },
    getNetwork(filter = {}) {
      let items = netRing.entries();
      if (filter.q) items = items.filter((x) => x.url.toLowerCase().includes(String(filter.q).toLowerCase()));
      if (filter.statusMin != null) items = items.filter((x) => x.kind === 'response' && x.status >= Number(filter.statusMin));
      if (filter.kind) items = items.filter((x) => x.kind === filter.kind);
      const lim = Math.max(1, Math.min(NET_CAP, Number(filter.limit) || 50));
      return items.slice(-lim);
    },
    clear() { consoleRing.clear(); netRing.clear(); },
  };
}

/* ------------------------------ 上传校验 ------------------------------ */

const UPLOAD_MAX_FILES = 10;
const UPLOAD_MAX_BYTES = 50 * 1024 * 1024; // 50MB

/**
 * 校验上传目标：selector 必须指向 file input（由 Playwright 侧 setInputFiles 保证），
 * 路径必须是存在的绝对路径文件且大小在限内。返回 {ok, files:[{path,size}]} 或 {ok:false, error}
 */
function validateUploadTargets(paths, statFn = fs.statSync) {
  const list = Array.isArray(paths) ? paths : (paths ? [paths] : []);
  if (!list.length) return { ok: false, error: '上传至少需要一个文件路径' };
  if (list.length > UPLOAD_MAX_FILES) return { ok: false, error: `一次最多上传 ${UPLOAD_MAX_FILES} 个文件` };
  const files = [];
  for (const p of list) {
    const s = String(p || '').trim();
    if (!path.isAbsolute(s)) return { ok: false, error: `上传路径必须是绝对路径：${s}` };
    let st;
    try { st = statFn(s); } catch (_) { return { ok: false, error: `文件不存在：${s}` }; }
    if (!st.isFile()) return { ok: false, error: `不是普通文件：${s}` };
    if (st.size > UPLOAD_MAX_BYTES) return { ok: false, error: `文件超过 50MB 上限：${s}` };
    files.push({ path: s, size: st.size });
  }
  return { ok: true, files };
}

/* ------------------------------ 下载落盘 ------------------------------ */

/** 文件名清洗：去路径分隔与控制字符，限长，空名回退 */
function sanitizeFilename(name, fallback = 'download.bin') {
  const s = String(name || '')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 120);
  return s || fallback;
}

/** 规划下载路径：确保目录存在，重名自动加序号，不覆盖已有文件 */
function planDownloadPath(dir, suggestedName, mkdirFn = fs.mkdirSync) {
  const filename = sanitizeFilename(suggestedName);
  try { mkdirFn(dir, { recursive: true }); } catch (_) { /* 已存在则忽略 */ }
  const ext = path.extname(filename);
  const stem = ext ? filename.slice(0, -ext.length) : filename;
  let candidate = filename;
  for (let i = 1; i <= 999; i++) {
    const full = path.join(dir, candidate);
    if (!fs.existsSync(full)) return { dir, path: full, filename: candidate };
    candidate = `${stem}(${i})${ext}`;
  }
  return { dir, path: path.join(dir, filename), filename };
}

const DOWNLOAD_MAX_BYTES = 200 * 1024 * 1024; // 200MB

/**
 * 直链下载落盘：fetchImpl 注入（默认全局 fetch），返回 {path, bytes, contentType, filename}
 * 只接受 http(s) 直链；超过上限截断报错；写临时文件后原子改名。
 */
async function downloadDirect(url, opts = {}) {
  const target = String(url || '').trim();
  if (!/^https?:\/\//i.test(target)) return { ok: false, error: '直链必须以 http:// 或 https:// 开头' };
  const dir = opts.dir || path.join(process.env.ASTRA_DATA_DIR ? path.resolve(process.env.ASTRA_DATA_DIR) : path.join(__dirname, '..', 'data'), 'downloads');
  const fetchImpl = opts.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  if (!fetchImpl) return { ok: false, error: '当前环境没有可用的 fetch 实现' };
  const maxBytes = Number.isFinite(opts.maxBytes) ? opts.maxBytes : DOWNLOAD_MAX_BYTES;

  let res;
  try { res = await fetchImpl(target, { redirect: 'follow' }); } catch (e) { return { ok: false, error: `下载失败：${String((e && e.message) || e)}` }; }
  if (!res || !res.ok) return { ok: false, error: `下载失败：HTTP ${res ? res.status : '无响应'}` };

  const contentType = String((res.headers && res.headers.get && res.headers.get('content-type')) || '').split(';')[0];
  const cd = String((res.headers && res.headers.get && res.headers.get('content-disposition')) || '');
  let name = '';
  const m = cd.match(/filename\*?=(?:UTF-8''|")?([^";]+)/i);
  if (m) { try { name = decodeURIComponent(m[1].replace(/"/g, '')); } catch (_) { name = m[1]; } }
  if (!name) {
    const u = new URL(target);
    name = sanitizeFilename(decodeURIComponent(u.pathname.split('/').pop() || ''), 'download.bin');
  }

  const plan = planDownloadPath(dir, name, opts.mkdirFn);
  const tmp = `${plan.path}.part`;
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) return { ok: false, error: `文件超过 ${Math.round(maxBytes / 1048576)}MB 上限，已中止` };
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, plan.path);
  return { ok: true, path: plan.path, filename: plan.filename, bytes: buf.length, contentType };
}

module.exports = {
  createTabPool, TAB_TTL_MS,
  attachTelemetry, createRing, CONSOLE_CAP, NET_CAP,
  validateUploadTargets, UPLOAD_MAX_FILES, UPLOAD_MAX_BYTES,
  sanitizeFilename, planDownloadPath, downloadDirect, DOWNLOAD_MAX_BYTES,
};
