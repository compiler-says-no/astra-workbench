'use strict';
// 代理感知 fetch（v0.20.1）：公司网络下 Copilot 授权/模型/聊天不再 fetch failed。
// 端到端：本地起一个 HTTP 目标服务 + 一个转发代理，设 HTTP_PROXY 后验证 fetch 走代理拿到响应；
// 并验证 NO_PROXY 直连、env 代理解析、Windows 系统代理函数存在。
const assert = require('assert');
const http = require('http');

let passed = 0;
function ok(cond, name) { assert.ok(cond, name); passed += 1; console.log('✓', name); }

const pf = require('../src/proxy-fetch');

// ---- 纯逻辑 ----
process.env.NO_PROXY = 'example.com,.internal.corp';
ok(pf.isNoProxy('example.com') === true, 'NO_PROXY 精确匹配');
ok(pf.isNoProxy('a.internal.corp') === true, 'NO_PROXY 后缀匹配');
ok(pf.isNoProxy('github.com') === false, 'NO_PROXY 不命中外部域名');
delete process.env.NO_PROXY;

const savedEnv = { ...process.env };
process.env.HTTPS_PROXY = 'http://127.0.0.1:8888';
ok(pf.proxyFromEnv() === 'http://127.0.0.1:8888', 'proxyFromEnv 读取 HTTPS_PROXY');
const rp = pf.resolveProxy();
ok(rp && rp.hostname === '127.0.0.1' && rp.port === 8888, 'resolveProxy 解析 host:port');
delete process.env.HTTPS_PROXY;
ok(typeof pf.windowsSystemProxy === 'function', 'Windows 系统代理探测函数存在');

// ---- 端到端：HTTP 目标 + 转发代理 ----
async function main() {
  const target = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ hello: '世界', path: req.url }));
  });
  await new Promise((r) => target.listen(0, '127.0.0.1', r));
  const targetPort = target.address().port;

  // 简易转发代理：处理 absolute-form（http 目标），把请求转给目标并回传响应
  const proxy = http.createServer((req, res) => {
    let u;
    try { u = new URL(req.url); } catch (_) { res.writeHead(400); return res.end(); }
    const fwd = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method: req.method, headers: req.headers }, (pr) => {
      res.writeHead(pr.statusCode, pr.headers);
      pr.pipe(res);
    });
    fwd.on('error', () => { res.writeHead(502); res.end(); });
    req.pipe(fwd);
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  const proxyPort = proxy.address().port;

  const originalFetch = globalThis.fetch;
  process.env.HTTP_PROXY = 'http://127.0.0.1:' + proxyPort;
  delete process.env.NO_PROXY;
  // 重新加载模块以重置 installed 标记
  delete require.cache[require.resolve('../src/proxy-fetch')];
  const pf2 = require('../src/proxy-fetch');
  const inst = pf2.installProxyFetch();
  ok(inst.installed === true && globalThis.fetch !== originalFetch, '检测到代理时包装 globalThis.fetch');

  try {
    const resp = await globalThis.fetch('http://127.0.0.1:' + targetPort + '/copilot');
    const data = await resp.json();
    ok(data.hello === '世界' && data.path === '/copilot', 'fetch 经 HTTP 代理拿到目标响应（中文正常）');

    // NO_PROXY 命中 → 直连原始 fetch（不经代理）
    process.env.NO_PROXY = '127.0.0.1';
    const resp2 = await globalThis.fetch('http://127.0.0.1:' + targetPort + '/direct');
    const data2 = await resp2.json();
    ok(data2.path === '/direct', 'NO_PROXY 命中时直连原始 fetch');
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.HTTP_PROXY;
    delete process.env.NO_PROXY;
    target.close();
    proxy.close();
  }

  console.log('\n[基础代理转发] 通过（' + passed + ' 项）');
}

main().then(authTests).then(certTests).catch((e) => { console.error(e); process.exit(1); });

/* ------------------------------ 407 认证端到端 ------------------------------ */

async function authTests() {
  const crypto = require('crypto');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const ntlm = require('../src/ntlm');

  delete require.cache[require.resolve('../src/proxy-fetch')];
  const pf3 = require('../src/proxy-fetch');
  const originalFetch = globalThis.fetch;
  delete process.env.HTTPS_PROXY; delete process.env.HTTP_PROXY; delete process.env.NO_PROXY;
  delete process.env.ASTRA_PROXY_USER; delete process.env.ASTRA_PROXY_PASSWORD;

  ok(pf3.parseAuthSchemes('NTLM, Negotiate').join(',') === 'ntlm,negotiate', 'parseAuthSchemes 多方案');
  ok(pf3.parseAuthSchemes(['Basic realm="corp"']).join(',') === 'basic', 'parseAuthSchemes Basic 带 realm');

  const PASSWORD = 'P@ssw0rd';
  const GOOD_USER = 'CORP\\zhangsan';
  const serverChallenge = crypto.randomBytes(8);
  let authMode = 'basic'; // 'basic' | 'ntlm'
  let ntlmVerified = false;

  function makeType2() {
    const tn = Buffer.from('CORP', 'utf16le');
    const base = 48;
    const buf = Buffer.alloc(base + tn.length);
    buf.write('NTLMSSP\0', 0, 'binary');
    buf.writeUInt32LE(2, 8);
    buf.writeUInt16LE(tn.length, 12); buf.writeUInt16LE(tn.length, 14); buf.writeUInt32LE(base, 16);
    buf.writeUInt32LE(ntlm.DEFAULT_FLAGS, 20);
    serverChallenge.copy(buf, 24);
    buf.writeUInt16LE(0, 40); buf.writeUInt16LE(0, 42); buf.writeUInt32LE(base + tn.length, 44);
    tn.copy(buf, base);
    return buf;
  }
  function verifyType3(buf) {
    try {
      const ntLen = buf.readUInt16LE(20), ntOff = buf.readUInt32LE(24);
      const domLen = buf.readUInt16LE(28), domOff = buf.readUInt32LE(32);
      const usrLen = buf.readUInt16LE(36), usrOff = buf.readUInt32LE(40);
      const user = buf.slice(usrOff, usrOff + usrLen).toString('utf16le');
      const domain = buf.slice(domOff, domOff + domLen).toString('utf16le');
      const nt = buf.slice(ntOff, ntOff + ntLen);
      const proof = nt.slice(0, 16), temp = nt.slice(16);
      const key = crypto.createHmac('md5', ntlm.ntowfv1(PASSWORD)).update(Buffer.from(user.toUpperCase() + domain, 'utf16le')).digest();
      const expect = crypto.createHmac('md5', key).update(Buffer.concat([serverChallenge, temp])).digest();
      return user === 'zhangsan' && domain === 'CORP' && proof.equals(expect);
    } catch (_) { return false; }
  }
  function challengeHeaders() {
    return authMode === 'basic' ? { 'Proxy-Authenticate': 'Basic realm="corp"' } : { 'Proxy-Authenticate': 'NTLM' };
  }
  function checkAuth(auth, st) {
    // 返回 'ok' | 'challenge'（需继续 NTLM）| 'bad'
    if (/^Basic /i.test(auth)) {
      return Buffer.from(auth.slice(6), 'base64').toString() === GOOD_USER + ':' + PASSWORD ? 'ok' : 'bad';
    }
    if (/^NTLM /i.test(auth)) {
      const msg = Buffer.from(auth.slice(5).trim(), 'base64');
      const type = msg.length >= 12 ? msg.readUInt32LE(8) : 0;
      if (type === 1) { st.stage = 1; return 'challenge'; }
      if (type === 3 && st.stage === 1) return verifyType3(msg) ? 'ok' : 'bad';
    }
    return 'bad';
  }

  // --- CONNECT 代理（Basic / NTLM 可切换）---
  // 用裸 net.Server 手动解析 CONNECT：Node http.Server 在 'connect' 事件后会 detach
  // 解析器，无法解析同一连接上的后续 CONNECT（真实代理可正常解析），故此处镜像真实代理行为。
  const net = require('net');
  const connectProxy = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    const st = { stage: 0 };
    sock.on('error', () => {});
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx < 0) return;
      const head = buf.slice(0, idx).toString('latin1');
      buf = buf.slice(idx + 4);
      const lines = head.split('\r\n');
      const headers = {};
      for (const line of lines.slice(1)) {
        const i = line.indexOf(':');
        if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
      }
      const auth = headers['proxy-authorization'] || '';
      const deny = (extra) => sock.write('HTTP/1.1 407 Proxy Authentication Required\r\n' + (extra || '') + 'Content-Length: 0\r\n\r\n');
      if (!auth) return deny(authMode === 'basic' ? 'Proxy-Authenticate: Basic realm="corp"\r\n' : 'Proxy-Authenticate: NTLM\r\n');
      const r = checkAuth(auth, st);
      if (r === 'ok') {
        if (authMode === 'ntlm') ntlmVerified = true;
        return sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      }
      if (r === 'challenge') return deny('Proxy-Authenticate: NTLM ' + makeType2().toString('base64') + '\r\n');
      deny(authMode === 'basic' ? 'Proxy-Authenticate: Basic realm="corp"\r\n' : 'Proxy-Authenticate: NTLM\r\n');
    });
  });
  await new Promise((r) => connectProxy.listen(0, '127.0.0.1', r));
  const cpPort = connectProxy.address().port;
  const cpUrl = 'http://127.0.0.1:' + cpPort;
  const fakeProxy = { hostname: '127.0.0.1', port: cpPort, user: '', password: '' };

  try {
    // 1) 无凭据 407 → 可读错误含方案
    pf3.configureProxy({ mode: 'manual', url: cpUrl, user: '', password: '' });
    await assert.rejects(
      pf3.connectTunnel(fakeProxy, 'api.github.com', 443, 5000),
      (e) => /407/.test(e.message) && /身份验证/.test(e.message) && /basic/i.test(e.message)
    );
    passed++; console.log('✓ 无凭据 407 → 错误含认证方案与指引');

    // 2) Basic 认证成功
    authMode = 'basic';
    pf3.configureProxy({ mode: 'manual', url: cpUrl, user: GOOD_USER, password: PASSWORD });
    const s1 = await pf3.connectTunnel(pf3.resolveProxy(), 'api.github.com', 443, 5000);
    ok(s1 && typeof s1.destroy === 'function', 'Basic 407 → 认证 CONNECT 成功');
    s1.destroy();

    // 3) Basic 密码错误
    pf3.configureProxy({ mode: 'manual', url: cpUrl, user: GOOD_USER, password: 'wrong' });
    await assert.rejects(
      pf3.connectTunnel(pf3.resolveProxy(), 'api.github.com', 443, 5000),
      /账号或密码错误/
    );
    passed++; console.log('✓ Basic 密码错误 → 明确提示');

    // 4) NTLM 域认证成功（服务端独立复算 NTProofStr）
    authMode = 'ntlm';
    pf3.configureProxy({ mode: 'manual', url: cpUrl, user: GOOD_USER, password: PASSWORD });
    const s2 = await pf3.connectTunnel(pf3.resolveProxy(), 'api.github.com', 443, 5000);
    ok(ntlmVerified === true, 'NTLMv2 type3 通过服务端独立验证');
    ok(s2 && typeof s2.destroy === 'function', 'NTLM 407 → 三步握手 CONNECT 成功');
    s2.destroy();

    // 5) NTLM 密码错误
    pf3.configureProxy({ mode: 'manual', url: cpUrl, user: GOOD_USER, password: 'wrong' });
    await assert.rejects(
      pf3.connectTunnel(pf3.resolveProxy(), 'api.github.com', 443, 5000),
      /域认证失败/
    );
    passed++; console.log('✓ NTLM 密码错误 → 域认证失败提示');

    // 6) direct 模式无视 env 代理
    process.env.HTTPS_PROXY = cpUrl;
    pf3.configureProxy({ mode: 'direct' });
    ok(pf3.resolveProxy() === null, 'direct 模式强制直连');
    ok(globalThis.fetch === originalFetch, 'direct 模式还原原始 fetch');

    // 7) manual + URL userinfo 凭据（清空显式配置，让 URL userinfo 生效）
    pf3.configureProxy({ mode: 'manual', url: 'http://u:p@127.0.0.1:' + cpPort, user: '', password: '' });
    const rp2 = pf3.resolveProxy();
    ok(rp2 && rp2.user === 'u' && rp2.password === 'p', '代理 URL userinfo 解析为凭据');

    // 8) env 凭据
    pf3.configureProxy({ mode: 'auto', url: '', user: '', password: '' });
    process.env.ASTRA_PROXY_USER = 'envuser';
    process.env.ASTRA_PROXY_PASSWORD = 'envpass';
    const rp3 = pf3.resolveProxy();
    ok(rp3 && rp3.user === 'envuser' && rp3.password === 'envpass', 'ASTRA_PROXY_USER/PASSWORD 环境变量凭据');
    delete process.env.ASTRA_PROXY_USER; delete process.env.ASTRA_PROXY_PASSWORD;

    // 9) 热生效：安装后切 direct 立即还原
    pf3.configureProxy({ mode: 'auto' });
    ok(globalThis.fetch !== originalFetch, '有代理时 fetch 被包装');
    pf3.configureProxy({ mode: 'direct' });
    ok(globalThis.fetch === originalFetch, '热切 direct 立即还原 fetch');
    delete process.env.HTTPS_PROXY;

    // 10) 持久化 roundtrip
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-proxy-test-'));
    pf3.writeProxyConfig(tmp, { mode: 'manual', url: 'http://proxy.corp:8080', user: 'CORP\\u', password: 's' });
    const rc = pf3.readProxyConfig(tmp);
    ok(rc.mode === 'manual' && rc.url === 'http://proxy.corp:8080' && rc.user === 'CORP\\u' && rc.password === 's', 'proxy.json 写入/读取 roundtrip');
    pf3.applyProxyConfig(tmp);
    ok(pf3.resolveProxy() && pf3.resolveProxy().hostname === 'proxy.corp', 'applyProxyConfig 从文件热生效');
    pf3.writeProxyConfig(tmp, { mode: 'direct' });
    pf3.applyProxyConfig(tmp);
    ok(pf3.resolveProxy() === null, '文件改 direct 后热生效直连');
    fs.rmSync(tmp, { recursive: true, force: true });

    // 11) HTTP absolute-form 经认证代理（Basic + NTLM）
    const target = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ via: 'auth-proxy', path: req.url }));
    });
    await new Promise((r) => target.listen(0, '127.0.0.1', r));
    const tPort = target.address().port;
    const httpState = new WeakMap();
    const httpAuthProxy = http.createServer((req, res) => {
      const auth = req.headers['proxy-authorization'] || '';
      const st = httpState.get(req.socket) || { stage: 0 };
      httpState.set(req.socket, st);
      const deny = () => { res.writeHead(407, challengeHeaders()); res.end(); };
      if (!auth) return deny();
      const r = checkAuth(auth, st);
      if (r === 'challenge') {
        res.writeHead(407, { 'Proxy-Authenticate': 'NTLM ' + makeType2().toString('base64') });
        return res.end();
      }
      if (r !== 'ok') return deny();
      let u;
      try { u = new URL(req.url); } catch (_) { res.writeHead(400); return res.end(); }
      const fwd = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method: req.method, headers: req.headers }, (pr) => {
        res.writeHead(pr.statusCode, pr.headers);
        pr.pipe(res);
      });
      fwd.on('error', () => { res.writeHead(502); res.end(); });
      req.pipe(fwd);
    });
    await new Promise((r) => httpAuthProxy.listen(0, '127.0.0.1', r));
    const haPort = httpAuthProxy.address().port;
    process.env.HTTP_PROXY = 'http://127.0.0.1:' + haPort;

    for (const mode of ['basic', 'ntlm']) {
      authMode = mode;
      pf3.configureProxy({ mode: 'auto', user: GOOD_USER, password: PASSWORD });
      const resp = await globalThis.fetch('http://127.0.0.1:' + tPort + '/auth-' + mode);
      const data = await resp.json();
      ok(data.via === 'auth-proxy' && data.path === '/auth-' + mode, 'HTTP 目标经 ' + mode.toUpperCase() + ' 认证代理拿到响应');
    }
    target.close();
    httpAuthProxy.close();

    // 12) 代理在 407 后直接关闭连接（Connection: close，ISA/TMG 常见）→ 重连续传握手
    let closeMode = 'basic';
    let gNtlmStage = 0; // 连接被关后 type3 会到达新连接，NTLM 状态须全局保存
    const closingProxy = net.createServer((sock) => {
      let b = Buffer.alloc(0);
      sock.on('error', () => {});
      sock.on('data', (chunk) => {
        b = Buffer.concat([b, chunk]);
        const idx = b.indexOf('\r\n\r\n');
        if (idx < 0) return;
        const head = b.slice(0, idx).toString('latin1');
        b = b.slice(idx + 4);
        const headers = {};
        for (const line of head.split('\r\n').slice(1)) {
          const i = line.indexOf(':');
          if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
        }
        const auth = headers['proxy-authorization'] || '';
        const denyClose = (extra) => {
          sock.write('HTTP/1.1 407 Proxy Authentication Required\r\n' + (extra || '') + 'Connection: close\r\nContent-Length: 0\r\n\r\n', () => sock.destroy());
        };
        if (!auth) return denyClose(closeMode === 'basic' ? 'Proxy-Authenticate: Basic realm="corp"\r\n' : 'Proxy-Authenticate: NTLM\r\n');
        if (closeMode === 'basic') {
          if (/^Basic /i.test(auth) && Buffer.from(auth.slice(6), 'base64').toString() === GOOD_USER + ':' + PASSWORD) {
            return sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          }
          return denyClose('Proxy-Authenticate: Basic realm="corp"\r\n');
        }
        if (!/^NTLM /i.test(auth)) return denyClose('Proxy-Authenticate: NTLM\r\n');
        const msg = Buffer.from(auth.slice(5).trim(), 'base64');
        const type = msg.length >= 12 ? msg.readUInt32LE(8) : 0;
        if (type === 1) { gNtlmStage = 1; return denyClose('Proxy-Authenticate: NTLM ' + makeType2().toString('base64') + '\r\n'); }
        if (type === 3 && gNtlmStage === 1 && verifyType3(msg)) {
          return sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        }
        denyClose('Proxy-Authenticate: NTLM\r\n');
      });
    });
    await new Promise((r) => closingProxy.listen(0, '127.0.0.1', r));
    const clProxy = { hostname: '127.0.0.1', port: closingProxy.address().port, user: GOOD_USER, password: PASSWORD };

    closeMode = 'basic';
    const s3 = await pf3.connectTunnel(clProxy, 'api.github.com', 443, 5000);
    ok(s3 && typeof s3.destroy === 'function', 'Basic：代理 407 后关连接 → 重连认证成功');
    s3.destroy();

    closeMode = 'ntlm'; gNtlmStage = 0;
    const s4 = await pf3.connectTunnel(clProxy, 'api.github.com', 443, 5000);
    ok(s4 && typeof s4.destroy === 'function', 'NTLM：代理每轮 407 后关连接 → 重连续传握手成功');
    s4.destroy();
    closingProxy.close();

    // 13) 代理接受 TCP 后立即关闭且不响应 → 重试上限后明确报错（而非笼统超时）
    const dropProxy = net.createServer((sock) => { sock.destroy(); });
    await new Promise((r) => dropProxy.listen(0, '127.0.0.1', r));
    await assert.rejects(
      pf3.connectTunnel({ hostname: '127.0.0.1', port: dropProxy.address().port, user: '', password: '' }, 'api.github.com', 443, 5000),
      /反复关闭/
    );
    passed++; console.log('✓ 代理反复关闭连接 → 明确报错（含阶段与代理地址）');
    dropProxy.close();

    // 14) 代理接受 TCP 但从不响应 → 超时错误带卡住阶段
    const silentProxy = net.createServer(() => {});
    await new Promise((r) => silentProxy.listen(0, '127.0.0.1', r));
    await assert.rejects(
      pf3.connectTunnel({ hostname: '127.0.0.1', port: silentProxy.address().port, user: '', password: '' }, 'api.github.com', 443, 600),
      (e) => /超时/.test(e.message) && /阶段/.test(e.message) && /匿名 CONNECT/.test(e.message)
    );
    passed++; console.log('✓ 超时错误包含卡住阶段与代理地址');
    silentProxy.close();
  } finally {
    pf3.configureProxy({ mode: 'direct', user: '', password: '' });
    globalThis.fetch = originalFetch;
    delete process.env.HTTPS_PROXY; delete process.env.HTTP_PROXY; delete process.env.NO_PROXY;
    connectProxy.close();
  }

  console.log('\n代理 fetch 测试全部通过（' + passed + ' 项，含 407 认证端到端）');
}

/* ------------------------------ 企业代理解密 TLS（系统 CA 自动重试） ------------------------------ */

async function certTests() {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const net = require('net');
  const https = require('https');
  const { spawnSync } = require('child_process');

  delete require.cache[require.resolve('../src/proxy-fetch')];
  const pfc = require('../src/proxy-fetch');
  const originalFetch = globalThis.fetch;
  const savedNoProxy = process.env.NO_PROXY; const savedNoProxyLower = process.env.no_proxy;
  delete process.env.HTTPS_PROXY; delete process.env.HTTP_PROXY; delete process.env.NO_PROXY; delete process.env.no_proxy;

  // 单元：证书链错误识别
  ok(pfc.isCertChainError({ code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' }), 'isCertChainError 识别 UNABLE_TO_GET_ISSUER_CERT_LOCALLY');
  ok(pfc.isCertChainError({ code: 'SELF_SIGNED_CERT_IN_CHAIN' }), 'isCertChainError 识别 SELF_SIGNED_CERT_IN_CHAIN');
  ok(pfc.isCertChainError(new Error('unable to get local issuer certificate')), 'isCertChainError 识别 message 文本');
  ok(!pfc.isCertChainError({ code: 'ECONNRESET' }), 'isCertChainError 不误判连接错误');
  ok(!pfc.isCertChainError({ code: 'CERT_HAS_EXPIRED' }), 'isCertChainError 不误判过期证书');

  // openssl 生成测试 CA + 服务端证书（无 openssl 则跳过端到端）
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-tls-'));
  const w = (name, content) => fs.writeFileSync(path.join(tmp, name), content);
  w('ca.cnf', '[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=v3ca\n[dn]\nCN=Astra Test CA\n[v3ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n');
  w('server.cnf', '[req]\nprompt=no\ndistinguished_name=dn\n[dn]\nCN=127.0.0.1\n');
  w('server.ext', 'basicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1,DNS:localhost\n');
  const run = (args) => spawnSync('openssl', args, { encoding: 'utf8', timeout: 30000 });
  const haveOpenssl = run(['version']).status === 0;

  if (!haveOpenssl) {
    console.log('⚠ openssl 不可用，跳过 TLS 证书重试端到端');
    fs.rmSync(tmp, { recursive: true, force: true });
    globalThis.fetch = originalFetch;
    return;
  }

  run(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(tmp, 'ca.key'), '-out', path.join(tmp, 'ca.pem'), '-days', '2', '-config', path.join(tmp, 'ca.cnf')]);
  run(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(tmp, 'server.key'), '-out', path.join(tmp, 'server.csr'), '-config', path.join(tmp, 'server.cnf')]);
  const sign = run(['x509', '-req', '-in', path.join(tmp, 'server.csr'), '-CA', path.join(tmp, 'ca.pem'), '-CAkey', path.join(tmp, 'ca.key'), '-CAcreateserial', '-out', path.join(tmp, 'server.pem'), '-days', '2', '-extfile', path.join(tmp, 'server.ext')]);
  if (sign.status !== 0) {
    console.log('⚠ openssl 签发测试证书失败，跳过 TLS 证书重试端到端');
    fs.rmSync(tmp, { recursive: true, force: true });
    globalThis.fetch = originalFetch;
    return;
  }
  const caPemText = fs.readFileSync(path.join(tmp, 'ca.pem'), 'utf8');

  try {
    // 测试目标：使用独立测试 CA 签发的 HTTPS 服务（CA 不在默认信任包内，等价于企业 MITM 场景）
    const tlsServer = https.createServer({
      key: fs.readFileSync(path.join(tmp, 'server.key')),
      cert: fs.readFileSync(path.join(tmp, 'server.pem')),
    }, (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ secure: true, path: req.url }));
    });
    await new Promise((r) => tlsServer.listen(0, '127.0.0.1', r));
    const tlsPort = tlsServer.address().port;

    // 假 CONNECT 代理（无认证）：隧道转发原始字节到 TLS 服务；统计 CONNECT 次数验证重试
    let connectCount = 0;
    const connectProxy = net.createServer((sock) => {
      sock.on('error', () => {});
      let buf = Buffer.alloc(0);
      sock.on('data', function onData(chunk) {
        buf = Buffer.concat([buf, chunk]);
        if (buf.indexOf('\r\n\r\n') < 0) return;
        sock.removeListener('data', onData);
        connectCount++;
        sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        const up = net.connect(tlsPort, '127.0.0.1');
        up.on('error', () => { try { sock.destroy(); } catch (_) {} });
        sock.pipe(up); up.pipe(sock);
      });
    });
    await new Promise((r) => connectProxy.listen(0, '127.0.0.1', r));
    const proxyPort = connectProxy.address().port;

    try {
      pfc.configureProxy({ mode: 'manual', url: 'http://127.0.0.1:' + proxyPort, user: '', password: '' });
      pfc.setTrustedCertificates([]);

      // 1) 未注入 CA：证书链校验失败 → 友好错误（含 IT 指引），而非裸 openssl 报错
      await assert.rejects(
        globalThis.fetch('https://127.0.0.1:' + tlsPort + '/no-ca'),
        (e) => /证书校验失败/.test(e.message) && /企业根证书/.test(e.message)
      );
      passed++; console.log('✓ 企业 MITM 证书链失败 → 友好错误含 IT 指引');

      // 2) 注入测试 CA（模拟 Windows 系统证书库导出）→ 自动重建隧道重试成功
      pfc.setTrustedCertificates([caPemText]);
      const resp = await globalThis.fetch('https://127.0.0.1:' + tlsPort + '/with-ca');
      const data = await resp.json();
      ok(data.secure === true && data.path === '/with-ca', '注入系统 CA 后自动重试拿到 HTTPS 响应');
      ok(connectCount >= 2, '证书失败后自动重建 CONNECT 隧道重试（次数=' + connectCount + '）');

      // 3) testProxyConnect：无 CA 时提前暴露证书问题（ok:false + certError + 指引）
      pfc.setTrustedCertificates([]);
      const r1 = await pfc.testProxyConnect('127.0.0.1', tlsPort, 8000);
      ok(r1.ok === false && r1.certError === true && /受信任的根证书/.test(r1.detail), '测试代理提前暴露企业代理解密证书问题');

      // 4) testProxyConnect：注入 CA 后 TLS 校验通过（ca=system）
      pfc.setTrustedCertificates([caPemText]);
      const r2 = await pfc.testProxyConnect('127.0.0.1', tlsPort, 8000);
      ok(r2.ok === true && r2.ca === 'system' && /TLS 校验通过/.test(r2.detail), '测试代理用系统 CA 后 TLS 校验通过');
    } finally {
      pfc.setTrustedCertificates([]);
      pfc.configureProxy({ mode: 'direct', user: '', password: '' });
      globalThis.fetch = originalFetch;
      connectProxy.close();
      tlsServer.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  if (savedNoProxy !== undefined) process.env.NO_PROXY = savedNoProxy;
  if (savedNoProxyLower !== undefined) process.env.no_proxy = savedNoProxyLower;
  console.log('\n[企业代理解密 TLS 重试] 通过');
}
