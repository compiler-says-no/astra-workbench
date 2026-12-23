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

  console.log('\n代理 fetch 测试全部通过（' + passed + ' 项）');
}

main().catch((e) => { console.error(e); process.exit(1); });
