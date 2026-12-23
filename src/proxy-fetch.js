'use strict';

/**
 * 代理感知的 fetch（零依赖）。
 * Node 18+ 的全局 fetch（undici）默认不吃系统/环境变量代理，公司网络下访问 github.com /
 * api.githubcopilot.com 会直接 "fetch failed"。本模块在检测到代理时把 globalThis.fetch
 * 包一层：HTTPS 目标走 CONNECT 隧道，HTTP 目标走 absolute-form，返回标准 Response（支持
 * .text()/.json() 与 .body 流式 SSE），对上层完全透明。
 *
 * 代理来源（优先级从高到低）：
 *   1) 环境变量 HTTPS_PROXY / https_proxy / HTTP_PROXY / http_proxy / ALL_PROXY
 *   2) Windows 系统代理（注册表 Internet Settings：ProxyEnable=1 + ProxyServer）
 * 命中 NO_PROXY / no_proxy 的目标直连。未检测到代理时不改动 fetch。
 */

const http = require('http');
const https = require('https');
const { spawnSync } = require('child_process');
const { Readable } = require('stream');

function proxyFromEnv() {
  const e = process.env;
  return e.HTTPS_PROXY || e.https_proxy || e.HTTP_PROXY || e.http_proxy || e.ALL_PROXY || e.all_proxy || '';
}

function windowsSystemProxy() {
  if (process.platform !== 'win32') return '';
  try {
    const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
    const en = spawnSync('reg', ['query', key, '/v', 'ProxyEnable'], { encoding: 'utf8', timeout: 4000, windowsHide: true });
    if (en.status !== 0 || !/ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(en.stdout || '')) return '';
    const sv = spawnSync('reg', ['query', key, '/v', 'ProxyServer'], { encoding: 'utf8', timeout: 4000, windowsHide: true });
    const m = String(sv.stdout || '').match(/ProxyServer\s+REG_SZ\s+(.+)/i);
    if (!m) return '';
    let server = m[1].trim();
    // ProxyServer 可能是 "host:port" 或 "http=host:port;https=host:port"
    if (server.includes('=')) {
      const parts = server.split(';').map((s) => s.trim());
      const httpsPart = parts.find((p) => /^https=/i.test(p)) || parts.find((p) => /^http=/i.test(p)) || parts[0];
      server = httpsPart.split('=').slice(1).join('=').trim();
    }
    if (!server) return '';
    return /^https?:\/\//i.test(server) ? server : 'http://' + server;
  } catch (_) {
    return '';
  }
}

function resolveProxy() {
  const p = proxyFromEnv() || windowsSystemProxy();
  if (!p) return null;
  try {
    const u = new URL(/^https?:\/\//i.test(p) ? p : 'http://' + p);
    return { hostname: u.hostname, port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80), protocol: u.protocol };
  } catch (_) {
    return null;
  }
}

function isNoProxy(hostname) {
  const list = (process.env.NO_PROXY || process.env.no_proxy || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const h = String(hostname || '').toLowerCase();
  return list.some((raw) => {
    if (raw === '*') return true;
    const p = raw.replace(/^\./, ''); // ".internal.corp" 与 "internal.corp" 都表示后缀匹配
    return h === p || h.endsWith('.' + p);
  });
}

// 通过 HTTP 代理建立到目标 host:port 的 CONNECT 隧道，返回原始 socket
function connectTunnel(proxy, host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: proxy.hostname,
      port: proxy.port,
      method: 'CONNECT',
      path: host + ':' + port,
      headers: { Host: host + ':' + port },
      agent: false,
    });
    const timer = setTimeout(() => { req.destroy(new Error('代理连接超时')); }, timeoutMs || 15000);
    req.on('connect', (res, socket) => {
      clearTimeout(timer);
      if (res.statusCode !== 200) {
        socket.destroy();
        return reject(new Error('代理 CONNECT 失败（HTTP ' + res.statusCode + '），请检查代理设置'));
      }
      resolve(socket);
    });
    req.on('error', (e) => { clearTimeout(timer); reject(e); });
    req.end();
  });
}

function headersToWeb(nodeHeaders) {
  const h = new Headers();
  for (const [k, v] of Object.entries(nodeHeaders || {})) {
    if (v == null) continue;
    h.append(k, Array.isArray(v) ? v.join(', ') : String(v));
  }
  return h;
}

function makeProxyFetch(proxy, originalFetch) {
  return async function proxyFetch(input, init = {}) {
    const urlStr = typeof input === 'string' ? input : (input && input.url) || String(input);
    let u;
    try { u = new URL(urlStr); } catch (_) { return originalFetch(input, init); }
    if (isNoProxy(u.hostname)) return originalFetch(input, init);

    const method = (init.method || (typeof input === 'object' && input.method) || 'GET').toUpperCase();
    const headers = Object.assign({}, typeof input === 'object' && input.headers, init.headers);
    const body = init.body != null ? init.body : (typeof input === 'object' ? input.body : null);
    const signal = init.signal || (typeof input === 'object' ? input.signal : null);
    const isHttps = u.protocol === 'https:';
    const port = Number(u.port) || (isHttps ? 443 : 80);
    const path = u.pathname + u.search;

    const dispatch = (socket) => new Promise((resolve, reject) => {
      const lib = isHttps ? https : http;
      const reqOpts = isHttps
        ? { hostname: u.hostname, port, path, method, headers, socket, agent: false, servername: u.hostname }
        : { host: proxy.hostname, port: proxy.port, path: urlStr, method, headers: Object.assign({ Host: u.host }, headers), agent: false };
      const req = lib.request(reqOpts, (res) => {
        let webStream;
        try { webStream = Readable.toWeb(res); } catch (_) { webStream = null; }
        const responseInit = { status: res.statusCode, statusText: res.statusMessage || '', headers: headersToWeb(res.headers) };
        try {
          resolve(new Response(webStream, responseInit));
        } catch (_) {
          // 极少数环境无全局 Response：退化为缓冲读取
          let buf = '';
          res.setEncoding('utf8');
          res.on('data', (d) => (buf += d));
          res.on('end', () => resolve({ ok: res.statusCode < 400, status: res.statusCode, headers: res.headers, text: async () => buf, json: async () => JSON.parse(buf) }));
        }
      });
      req.on('error', reject);
      if (signal) {
        if (signal.aborted) req.destroy(new Error('aborted'));
        else signal.addEventListener('abort', () => req.destroy(new Error('aborted')), { once: true });
      }
      if (body != null) req.write(body);
      req.end();
    });

    if (isHttps) {
      const socket = await connectTunnel(proxy, u.hostname, port, 15000);
      return dispatch(socket);
    }
    return dispatch(null);
  };
}

let installed = false;
function installProxyFetch() {
  if (installed) return { installed: false, proxy: null };
  const proxy = resolveProxy();
  if (!proxy) return { installed: false, proxy: null };
  const original = globalThis.fetch;
  if (typeof original !== 'function') return { installed: false, proxy };
  globalThis.fetch = makeProxyFetch(proxy, original);
  installed = true;
  return { installed: true, proxy: proxy.hostname + ':' + proxy.port };
}

module.exports = { installProxyFetch, resolveProxy, proxyFromEnv, windowsSystemProxy, isNoProxy };
