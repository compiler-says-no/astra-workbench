'use strict';

/**
 * 代理感知的 fetch（零依赖）。
 * Node 18+ 的全局 fetch（undici）默认不吃系统/环境变量代理，公司网络下访问 github.com /
 * api.githubcopilot.com 会直接 "fetch failed"。本模块在检测到代理时把 globalThis.fetch
 * 包一层：HTTPS 目标走 CONNECT 隧道，HTTP 目标走 absolute-form，返回标准 Response（支持
 * .text()/.json() 与 .body 流式 SSE），对上层完全透明。
 *
 * 代理来源（优先级从高到低）：
 *   1) 手动配置（configureProxy / data/proxy.json，mode=manual）
 *   2) 环境变量 HTTPS_PROXY / https_proxy / HTTP_PROXY / http_proxy / ALL_PROXY
 *   3) Windows 系统代理（注册表 Internet Settings：ProxyEnable=1 + ProxyServer）
 * mode=direct 强制直连。命中 NO_PROXY / no_proxy 的目标直连。
 *
 * 代理认证（HTTP 407）：支持 Basic 与 NTLMv2（域账号 DOMAIN\user）。
 * 凭据来源：手动配置 > 代理 URL userinfo > ASTRA_PROXY_USER / ASTRA_PROXY_PASSWORD。
 * NTLM 握手在同一 TCP 连接上完成（type1 → type2 挑战 → type3）。
 */

const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { Readable } = require('stream');
const ntlm = require('./ntlm');

/* ------------------------------ 配置 ------------------------------ */

let override = { mode: 'auto', url: '', user: '', password: '' };
let originalFetch = null;
let installed = false;
let currentProxy = null;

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
  if (override.mode === 'direct') return null;
  let p = '';
  let source = 'none';
  if (override.mode === 'manual' && override.url) {
    p = override.url; source = 'manual';
  } else {
    p = proxyFromEnv();
    if (p) source = 'env';
    else { p = windowsSystemProxy(); if (p) source = 'system'; }
  }
  if (!p) return null;
  try {
    const u = new URL(/^https?:\/\//i.test(p) ? p : 'http://' + p);
    const user = override.user || decodeURIComponent(u.username || '') || process.env.ASTRA_PROXY_USER || '';
    const password = override.password || decodeURIComponent(u.password || '') || process.env.ASTRA_PROXY_PASSWORD || '';
    return {
      hostname: u.hostname,
      port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80),
      protocol: u.protocol,
      user, password, source,
    };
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

/* ------------------------------ 407 认证 ------------------------------ */

function parseAuthSchemes(header) {
  const raw = Array.isArray(header) ? header.join(', ') : String(header || '');
  const schemes = [];
  // 逗号分隔的多个挑战；NTLM/Negotiate 挑战可能带 base64 参数
  for (const part of raw.split(',')) {
    const m = part.trim().match(/^([A-Za-z0-9-]+)/);
    if (m && !schemes.includes(m[1].toLowerCase())) schemes.push(m[1].toLowerCase());
  }
  return schemes;
}

function ntlmChallengeFromHeader(header) {
  const raw = Array.isArray(header) ? header.join(' ') : String(header || '');
  const m = raw.match(/NTLM\s+([A-Za-z0-9+/=]+)/i);
  if (!m) return null;
  try { return Buffer.from(m[1], 'base64'); } catch (_) { return null; }
}

function basicHeader(user, password) {
  return 'Basic ' + Buffer.from(String(user) + ':' + String(password)).toString('base64');
}

function noCredsError(proxy, schemes) {
  const schemeText = schemes.length ? '，认证方案：' + schemes.join(' / ') : '';
  return new Error(
    '代理需要身份验证（HTTP 407' + schemeText + '，代理 ' + proxy.hostname + ':' + proxy.port + '）。' +
    '请在「网络代理」设置里填写代理账号与密码（域账号格式 DOMAIN\\用户名），或联系 IT 获取免认证代理；也可尝试切换「直连」模式。'
  );
}

/**
 * CONNECT 隧道（含 407 认证握手），返回原始 socket。
 * 用裸 socket 手写 CONNECT 请求/响应解析：Node 的 http.request 对 CONNECT 不复用
 * createConnection 传入的 socket（每次新建连接），而 NTLM 握手要求同一 TCP 连接，
 * 因此整个握手在 net/tls 层完成。
 */
function connectTunnel(proxy, host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let sock = null;
    let triedBasic = false;
    let ntlmStage = 0; // 0 未开始 1 已发 type1 2 已发 type3
    let stage = '连接代理';
    let lastAuth = null; // 最近一次 CONNECT 的认证头（断线重连后重发当前步骤）
    let reopenCount = 0;
    const timer = setTimeout(() => fail(new Error(
      '代理连接超时（' + (timeoutMs || 20000) + 'ms，阶段：' + stage + '，代理 ' + proxy.hostname + ':' + proxy.port + '）。' +
      '若卡在 NTLM 挑战/结果阶段，可能是公司代理仅支持 Kerberos 或不接受 NTLM 回退，请联系 IT 开通 NTLM 或提供免认证代理'
    )), timeoutMs || 20000);
    function fail(e) {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (sock) sock.destroy();
      reject(e);
    }
    function done(s) {
      if (settled) return;
      settled = true; clearTimeout(timer);
      s.removeListener('data', onData);
      resolve(s);
    }

    // ---- 裸 HTTP 响应解析（headers/body 状态机）----
    let buf = Buffer.alloc(0);
    let state = 'headers';
    let bodyNeed = 0;
    let curStatus = 0;
    let curHeaders = {};
    function deliver() {
      const res = { statusCode: curStatus, headers: curHeaders };
      if (res.statusCode === 200) return done(sock);
      if (res.statusCode === 407) return handle407(res);
      fail(new Error('代理 CONNECT 失败（HTTP ' + res.statusCode + '），请检查代理地址与端口'));
    }
    function onData(chunk) {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (state === 'headers') {
          const idx = buf.indexOf('\r\n\r\n');
          if (idx < 0) return;
          const head = buf.slice(0, idx).toString('latin1');
          buf = buf.slice(idx + 4);
          const lines = head.split('\r\n');
          const m = lines[0].match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/);
          curStatus = m ? Number(m[1]) : 0;
          curHeaders = {};
          for (const line of lines.slice(1)) {
            const i = line.indexOf(':');
            if (i > 0) {
              const k = line.slice(0, i).trim().toLowerCase();
              const v = line.slice(i + 1).trim();
              curHeaders[k] = curHeaders[k] ? curHeaders[k] + ', ' + v : v;
            }
          }
          bodyNeed = Number(curHeaders['content-length'] || 0);
          if (bodyNeed > 0) { state = 'body'; continue; }
          return deliver();
        }
        if (buf.length < bodyNeed) return;
        buf = buf.slice(bodyNeed);
        state = 'headers';
        return deliver();
      }
    }
    function sendConnect(authHeader) {
      lastAuth = authHeader;
      if (!authHeader) stage = '匿名 CONNECT，等待代理响应';
      else if (/^Basic /i.test(authHeader)) stage = 'Basic 认证，等待代理响应';
      else if (ntlmStage === 1) stage = 'NTLM type1 已发送，等待 type2 挑战';
      else if (ntlmStage === 2) stage = 'NTLM type3 已发送，等待认证结果';
      let req = 'CONNECT ' + host + ':' + port + ' HTTP/1.1\r\nHost: ' + host + ':' + port + '\r\n';
      req += 'Proxy-Connection: keep-alive\r\n';
      if (authHeader) req += 'Proxy-Authorization: ' + authHeader + '\r\n';
      req += '\r\n';
      sock.write(req);
    }
    function handle407(res) {
      const schemes = parseAuthSchemes(res.headers['proxy-authenticate']);
      const hasCreds = Boolean(proxy.user);
      if (!hasCreds) return fail(noCredsError(proxy, schemes));

      // Basic：一次重试
      if (schemes.includes('basic') && !triedBasic) {
        triedBasic = true;
        return sendConnect(basicHeader(proxy.user, proxy.password));
      }
      // NTLM（Negotiate 通常也接受 NTLM 回退）
      if ((schemes.includes('ntlm') || schemes.includes('negotiate')) && ntlmStage < 2) {
        if (ntlmStage === 0) {
          ntlmStage = 1;
          return sendConnect('NTLM ' + ntlm.createType1().toString('base64'));
        }
        if (ntlmStage === 1) {
          const challenge = ntlmChallengeFromHeader(res.headers['proxy-authenticate']);
          if (!challenge) return fail(new Error('代理 NTLM 认证失败：未返回有效的 type2 挑战'));
          ntlmStage = 2;
          try {
            const creds = ntlm.splitUser(proxy.user);
            const type3 = ntlm.respondToChallenge(challenge, { user: creds.user, domain: creds.domain, password: proxy.password });
            return sendConnect('NTLM ' + type3.toString('base64'));
          } catch (e) {
            return fail(new Error('代理 NTLM 认证失败：' + ((e && e.message) || e)));
          }
        }
      }
      if (triedBasic) return fail(new Error('代理认证失败（HTTP 407）：账号或密码错误，请检查「网络代理」设置'));
      if (ntlmStage >= 2) return fail(new Error('代理域认证失败（HTTP 407）：请检查账号密码与域（DOMAIN\\用户名）；若公司仅支持 Kerberos，请联系 IT 开通 NTLM 或免认证代理'));
      if (schemes.includes('basic')) { triedBasic = true; return sendConnect(basicHeader(proxy.user, proxy.password)); }
      if (schemes.length && !schemes.includes('ntlm') && !schemes.includes('negotiate')) {
        return fail(new Error('代理认证方案 ' + schemes.join('/') + ' 暂不支持（当前支持 Basic / NTLM），请联系 IT'));
      }
      // 有凭据但方案未知：尝试 NTLM
      if (ntlmStage === 0) {
        ntlmStage = 1;
        return sendConnect('NTLM ' + ntlm.createType1().toString('base64'));
      }
      fail(noCredsError(proxy, schemes));
    }

    // ---- 建立到代理的 TCP/TLS 连接（代理中途关连接时可重连续传握手）----
    function openConnection() {
      buf = Buffer.alloc(0);
      state = 'headers';
      bodyNeed = 0;
      if (proxy.protocol === 'https:') {
        // 企业 HTTPS 代理常用内部 CA，这里放宽校验（代理跳板，非目标站点）
        sock = tls.connect({ host: proxy.hostname, port: proxy.port, servername: proxy.hostname, rejectUnauthorized: false });
        sock.on('secureConnect', () => sendConnect(lastAuth));
      } else {
        sock = net.connect(proxy.port, proxy.hostname);
        sock.on('connect', () => sendConnect(lastAuth));
      }
      sock.on('data', onData);
      const closedError = () => new Error('代理连接被反复关闭（代理 ' + proxy.hostname + ':' + proxy.port + '，阶段：' + stage + '）。请核对代理地址端口，或联系 IT 确认代理是否允许 CONNECT 隧道');
      sock.on('error', (e) => {
        if (settled) return;
        const transient = e.code === 'ECONNRESET' || e.code === 'EPIPE';
        if (transient && reopenCount < 3) return reopen();
        if (transient) return fail(closedError());
        fail(new Error('代理连接出错（' + ((e && e.message) || e) + '，阶段：' + stage + '）'));
      });
      // 部分企业代理（ISA/TMG 等）在 407 后直接关闭连接（Connection: close）：
      // 重开连接并重发当前步骤的 CONNECT（NTLM type3 内嵌挑战响应，跨连接重发仍有效）
      sock.on('close', () => {
        if (settled) return;
        if (reopenCount < 3) return reopen();
        fail(closedError());
      });
    }
    function reopen() {
      reopenCount++;
      if (sock) { sock.removeAllListeners(); sock.destroy(); }
      openConnection();
    }
    openConnection();
  });
}

/* ------------------------------ TLS：企业代理解密（系统 CA） ------------------------------ */

/**
 * 公司代理常对 HTTPS 做解密（MITM，公司根证书签发）。Node 只信任自带 CA 包，
 * 不读 Windows 证书库 → "unable to get local issuer certificate"。
 * 策略：目标 TLS 校验失败且属证书链类错误时，从 Windows 系统证书库导出根/中间 CA
 * （astra-win-helper.exe certs），合并默认 CA 包后重试一次。
 */

let extraTrustedCerts = [];   // 测试/高级配置注入的 PEM
let systemCaCache = null;     // [pem...]（含 extraTrustedCerts）

function winHelperPath() {
  return path.join(__dirname, 'astra-win-helper.exe');
}

function loadWindowsSystemCAs() {
  if (process.platform !== 'win32') return null;
  const helper = winHelperPath();
  if (!fs.existsSync(helper)) return null;
  try {
    const r = spawnSync(helper, ['certs'], { encoding: 'utf8', timeout: 15000, windowsHide: true });
    if (r.status === 0 && r.stdout) {
      const j = JSON.parse(r.stdout);
      if (j && j.ok && Array.isArray(j.pem) && j.pem.length) return j.pem;
    }
  } catch (_) { /* 助手缺失/出错则不注入系统 CA */ }
  return null;
}

function ensureSystemCaBundle() {
  if (systemCaCache) return systemCaCache;
  const certs = [];
  if (Array.isArray(extraTrustedCerts) && extraTrustedCerts.length) certs.push(...extraTrustedCerts);
  const sys = loadWindowsSystemCAs();
  if (sys && sys.length) certs.push(...sys);
  systemCaCache = certs;
  return systemCaCache;
}

// 测试/高级配置：注入额外信任证书（PEM 数组），立即生效
function setTrustedCertificates(pems) {
  extraTrustedCerts = Array.isArray(pems) ? pems.filter((p) => typeof p === 'string' && p.includes('-----BEGIN CERTIFICATE-----')) : [];
  systemCaCache = null;
}

function isCertChainError(e) {
  const code = (e && e.code) || '';
  const msg = String((e && e.message) || e || '');
  const chainCodes = ['UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'];
  if (chainCodes.includes(code)) return true;
  return /unable to get local issuer certificate|self[- ]signed certificate|unable to verify the first certificate/i.test(msg);
}

function certChainErrorMessage(e) {
  return 'HTTPS 证书校验失败（' + ((e && e.code) || 'CERT' ) + '）：公司代理对 HTTPS 做了解密（企业根证书签发）。' +
    '应用已尝试用 Windows 系统证书库中的企业根 CA 重试仍失败。' +
    '请让 IT 把公司根证书安装到「受信任的根证书颁发机构」（本地计算机与当前用户都要），或设置 NODE_EXTRA_CA_CERTS 指向公司根证书文件后重启应用。';
}

// 在已建立的隧道 socket 上做 TLS 握手（校验目标证书），成功/失败都不主动销毁 socket
function tlsHandshakeOver(socket, servername, caList, timeoutMs) {
  return new Promise((resolve, reject) => {
    const opts = { socket, rejectUnauthorized: true };
    if (servername && !net.isIP(servername)) opts.servername = servername; // RFC 6066：SNI 不接受 IP
    if (caList && caList.length) opts.ca = caList;
    const t = tls.connect(opts, () => resolve(t));
    t.setTimeout(timeoutMs || 10000, () => t.destroy(new Error('TLS 握手超时（' + (timeoutMs || 10000) + 'ms）')));
    t.once('error', reject);
  });
}

/* ------------------------------ fetch 包装 ------------------------------ */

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

    const dispatch = (socket, caList) => new Promise((resolve, reject) => {
      const lib = isHttps ? https : http;
      const reqOpts = isHttps
        ? Object.assign(
            { hostname: u.hostname, port, path, method, headers, socket, agent: false },
            net.isIP(u.hostname) ? {} : { servername: u.hostname },
            caList && caList.length ? { ca: caList } : {}
          )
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
      // 企业代理解密 TLS：证书链校验失败时用系统 CA 重试一次（需重新建隧道）
      for (let attempt = 0; attempt < 2; attempt++) {
        const socket = await connectTunnel(proxy, u.hostname, port, 20000);
        let caList = null;
        if (attempt > 0) {
          const bundle = ensureSystemCaBundle();
          if (bundle.length) caList = tls.rootCertificates.concat(bundle);
        }
        try {
          return await dispatch(socket, caList);
        } catch (e) {
          try { socket.destroy(); } catch (_) { /* 已关闭 */ }
          if (isCertChainError(e)) {
            const bundle = ensureSystemCaBundle();
            if (attempt === 0 && bundle && bundle.length) continue; // 带 CA 重试
            throw new Error(certChainErrorMessage(e));
          }
          throw e;
        }
      }
    }
    // HTTP 目标：absolute-form；407 时按方案重试（NTLM 需同一连接，用 keepAlive 单连接 agent）
    return httpViaProxy(proxy, urlStr, u, method, headers, body, signal);
  };
}

// HTTP（非 HTTPS）目标经代理：支持 Basic / NTLM 407 重试
function httpViaProxy(proxy, urlStr, u, method, headers, body, signal) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const baseHeaders = Object.assign({ Host: u.host }, headers);
  let triedBasic = false;
  let ntlmStage = 0;

  const attempt = (authHeader) => new Promise((resolve, reject) => {
    const h = Object.assign({}, baseHeaders);
    if (authHeader) h['Proxy-Authorization'] = authHeader;
    const req = http.request({
      host: proxy.hostname, port: proxy.port, path: urlStr, method, headers: h, agent,
    }, (res) => {
      if (res.statusCode === 407) {
        const schemes = parseAuthSchemes(res.headers['proxy-authenticate']);
        res.resume(); // 排空响应体，释放连接供握手复用
        if (!proxy.user) { agent.destroy(); return reject(noCredsError(proxy, schemes)); }
        if (schemes.includes('basic') && !triedBasic) {
          triedBasic = true;
          return resolve(attempt(basicHeader(proxy.user, proxy.password)));
        }
        if ((schemes.includes('ntlm') || schemes.includes('negotiate')) && ntlmStage < 2) {
          if (ntlmStage === 0) {
            ntlmStage = 1;
            return resolve(attempt('NTLM ' + ntlm.createType1().toString('base64')));
          }
          const challenge = ntlmChallengeFromHeader(res.headers['proxy-authenticate']);
          if (!challenge) { agent.destroy(); return reject(new Error('代理 NTLM 认证失败：未返回有效的 type2 挑战')); }
          ntlmStage = 2;
          try {
            const creds = ntlm.splitUser(proxy.user);
            const type3 = ntlm.respondToChallenge(challenge, { user: creds.user, domain: creds.domain, password: proxy.password });
            return resolve(attempt('NTLM ' + type3.toString('base64')));
          } catch (e) {
            agent.destroy();
            return reject(new Error('代理 NTLM 认证失败：' + ((e && e.message) || e)));
          }
        }
        agent.destroy();
        if (triedBasic) return reject(new Error('代理认证失败（HTTP 407）：账号或密码错误'));
        if (ntlmStage >= 2) return reject(new Error('代理域认证失败（HTTP 407）：请检查账号密码与域'));
        return reject(noCredsError(proxy, schemes));
      }
      let webStream;
      try { webStream = Readable.toWeb(res); } catch (_) { webStream = null; }
      const responseInit = { status: res.statusCode, statusText: res.statusMessage || '', headers: headersToWeb(res.headers) };
      res.on('close', () => agent.destroy());
      try {
        resolve(new Response(webStream, responseInit));
      } catch (_) {
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (d) => (buf += d));
        res.on('end', () => resolve({ ok: res.statusCode < 400, status: res.statusCode, headers: res.headers, text: async () => buf, json: async () => JSON.parse(buf) }));
      }
    });
    req.on('error', (e) => { agent.destroy(); reject(e); });
    if (signal) {
      if (signal.aborted) req.destroy(new Error('aborted'));
      else signal.addEventListener('abort', () => req.destroy(new Error('aborted')), { once: true });
    }
    if (body != null) req.write(body);
    req.end();
  });
  return attempt(null);
}

/* ------------------------------ 安装/配置 ------------------------------ */

function applyProxy() {
  if (originalFetch && installed) {
    globalThis.fetch = originalFetch;
    installed = false;
    currentProxy = null;
  }
  const proxy = resolveProxy();
  currentProxy = proxy;
  if (!proxy) return { installed: false, proxy: null };
  if (!originalFetch) originalFetch = globalThis.fetch;
  if (typeof originalFetch !== 'function') return { installed: false, proxy: proxy.hostname + ':' + proxy.port };
  globalThis.fetch = makeProxyFetch(proxy, originalFetch);
  installed = true;
  return { installed: true, proxy: proxy.hostname + ':' + proxy.port, source: proxy.source, auth: proxy.user ? 'configured' : 'anonymous' };
}

function installProxyFetch() {
  if (installed) return { installed: true, proxy: currentProxy ? currentProxy.hostname + ':' + currentProxy.port : null };
  return applyProxy();
}

// 热配置：mode auto/manual/direct + url/user/password；立即重包装 fetch
function configureProxy(cfg) {
  const next = Object.assign({}, override);
  if (cfg && typeof cfg === 'object') {
    if (cfg.mode !== undefined) next.mode = ['auto', 'manual', 'direct'].includes(cfg.mode) ? cfg.mode : 'auto';
    if (cfg.url !== undefined) next.url = String(cfg.url || '').trim();
    if (cfg.user !== undefined) next.user = String(cfg.user || '').trim();
    if (cfg.password !== undefined) next.password = String(cfg.password || '');
  }
  override = next;
  return applyProxy();
}

function proxyStatus() {
  const p = currentProxy || resolveProxy();
  return {
    installed,
    mode: override.mode,
    configured: { mode: override.mode, url: override.url, user: override.user, hasPassword: Boolean(override.password) },
    effective: p ? { host: p.hostname + ':' + p.port, source: p.source, hasCredentials: Boolean(p.user) } : null,
  };
}

/* ------------------------------ 持久化（data/proxy.json） ------------------------------ */

function proxyConfigPath(dataDir) {
  return path.join(dataDir, 'proxy.json');
}

function readProxyConfig(dataDir) {
  try {
    const j = JSON.parse(fs.readFileSync(proxyConfigPath(dataDir), 'utf8'));
    return {
      mode: ['auto', 'manual', 'direct'].includes(j.mode) ? j.mode : 'auto',
      url: String(j.url || ''),
      user: String(j.user || ''),
      password: String(j.password || ''),
    };
  } catch (_) {
    return { mode: 'auto', url: '', user: '', password: '' };
  }
}

function writeProxyConfig(dataDir, patch) {
  const cur = readProxyConfig(dataDir);
  const next = Object.assign({}, cur);
  if (patch.mode !== undefined) next.mode = ['auto', 'manual', 'direct'].includes(patch.mode) ? patch.mode : 'auto';
  if (patch.url !== undefined) next.url = String(patch.url || '').trim();
  if (patch.user !== undefined) next.user = String(patch.user || '').trim();
  if (patch.password !== undefined) next.password = String(patch.password || '');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(proxyConfigPath(dataDir), JSON.stringify(next, null, 2));
  return next;
}

function applyProxyConfig(dataDir) {
  return configureProxy(readProxyConfig(dataDir));
}

// 实测代理连通性：CONNECT 到 host:port（默认 api.github.com:443），再做目标 TLS 握手
// 提前暴露企业代理解密导致的证书问题（否则要到 GitHub 登录时才发现）
async function testProxyConnect(host, port, timeoutMs) {
  const proxy = resolveProxy();
  const target = host || 'api.github.com';
  const tport = port || 443;
  if (!proxy) return { ok: true, direct: true, detail: '未启用代理（直连模式或未检测到代理）' };
  const suffix = '：' + proxy.hostname + ':' + proxy.port + ' → ' + target + ':' + tport + (proxy.user ? '（已认证）' : '（匿名）');
  const socket = await connectTunnel(proxy, target, tport, timeoutMs || 20000);
  try {
    await tlsHandshakeOver(socket, target, null, 10000);
    try { socket.destroy(); } catch (_) { /* 已关闭 */ }
    return { ok: true, direct: false, detail: '代理 CONNECT 成功且 TLS 证书校验通过' + suffix };
  } catch (e) {
    try { socket.destroy(); } catch (_) { /* 已关闭 */ }
    if (isCertChainError(e)) {
      const bundle = ensureSystemCaBundle();
      if (bundle.length) {
        const s2 = await connectTunnel(proxy, target, tport, timeoutMs || 20000);
        try {
          await tlsHandshakeOver(s2, target, tls.rootCertificates.concat(bundle), 10000);
          try { s2.destroy(); } catch (_) { /* 已关闭 */ }
          return { ok: true, direct: false, ca: 'system', detail: '代理 CONNECT 成功，TLS 校验通过（使用 Windows 系统证书库中的企业根 CA，已兼容公司代理解密）' + suffix };
        } catch (e2) {
          try { s2.destroy(); } catch (_) { /* 已关闭 */ }
          if (isCertChainError(e2)) return { ok: false, direct: false, certError: true, detail: certChainErrorMessage(e2) };
          throw e2;
        }
      }
      return { ok: false, direct: false, certError: true, detail: certChainErrorMessage(e) };
    }
    throw e;
  }
}

module.exports = {
  installProxyFetch, configureProxy, applyProxy, applyProxyConfig, proxyStatus,
  resolveProxy, proxyFromEnv, windowsSystemProxy, isNoProxy,
  connectTunnel, testProxyConnect, parseAuthSchemes,
  readProxyConfig, writeProxyConfig, proxyConfigPath,
  isCertChainError, ensureSystemCaBundle, setTrustedCertificates, tlsHandshakeOver,
};