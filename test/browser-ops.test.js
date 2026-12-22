'use strict';
// 浏览器操作编排层：标签句柄池 / 网络控制台遥测 / 上传校验 / 下载落盘 / iframe 遍历脚本
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-bops-test-'));
process.env.ASTRA_DATA_DIR = tmp;

const ops = require('../src/browser-ops');
const br = require('../src/browser-read');
const browser = require('../src/browser');

let passed = 0;
function ok(cond, name) { assert.ok(cond, name); passed += 1; console.log('✓', name); }

(async () => {
// ---------- 标签句柄池 ----------
ctx_pool: {
  const pool = ops.createTabPool();
  const t = pool.bind('工作台', { url: 'https://a.example', title: 'A' });
  ok(t.key === '工作台' && t.url === 'https://a.example', '标签句柄绑定记录 URL 与标题');
  ok(pool.get('工作台') !== null, '同标签可复用');
  ok(pool.get('不存在') === null, '未绑定的标签取不到');
  const closed = await pool.close('工作台', async (tab) => { tab.closedFlag = true; });
  ok(closed.closed === true && closed.released === true && pool.size() === 0, '关闭标签即释放句柄');
  const closed2 = await pool.close('工作台', async () => {});
  ok(closed2.closed === false && closed2.reason === 'not-bound', '重复关闭返回未绑定');
  const failClose = await (() => { pool.bind('x', { target: {} }); return pool.close('x', async () => { throw new Error('close fail'); }); })();
  ok(failClose.closed === true && failClose.closeError.includes('close fail'), 'closer 报错不阻碍句柄释放');
  const p2 = ops.createTabPool({ ttlMs: 30 });
  p2.bind('y', {});
  await new Promise((r) => setTimeout(r, 40));
  ok(p2.get('y') === null, '超时句柄自动标 stale');
  const swept = await p2.sweep();
  ok(Array.isArray(swept) && swept.length === 0, 'sweep 不重复清理已 stale 的句柄');
}

// ---------- 网络与控制台遥测 ----------
telemetry: {
  const events = [];
  const fakePage = { on: (name, fn) => events.push([name, fn]) };
  const tm = ops.attachTelemetry(fakePage);
  ok(events.map((e) => e[0]).join(',') === 'console,pageerror,request,response', '遥测挂接 console/pageerror/request/response 四路');
  const handlers = Object.fromEntries(events);
  handlers.console({ text: () => 'hello world', type: () => 'log' });
  handlers.console({ text: () => 'boom 500', type: () => 'error' });
  handlers.pageerror(new Error('uncaught boom'));
  handlers.request({ method: () => 'GET', url: () => 'https://api.example/v1/data', resourceType: () => 'fetch' });
  handlers.response({ url: () => 'https://api.example/v1/data', status: () => 403, request: { method: () => 'GET' } });
  const cons = tm.getConsole({ limit: 10 });
  ok(cons.length === 3 && cons[2].kind === 'pageerror', '控制台环形缓冲含页面错误');
  ok(tm.getConsole({ type: 'error' }).length === 2, '按级别过滤控制台');
  ok(tm.getConsole({ q: 'boom' }).length === 2, '按子串过滤控制台');
  const net403 = tm.getNetwork({ statusMin: 400 });
  ok(net403.length === 1 && net403[0].status === 403, '按状态码过滤网络记录');
  ok(tm.getNetwork({ q: 'api.example' }).length === 2, '按 URL 子串过滤网络记录');
  tm.clear();
  ok(tm.getConsole({}).length === 0 && tm.getNetwork({}).length === 0, '清空遥测缓冲');
  // 容量截断
  const ring = ops.createRing(3);
  for (let i = 0; i < 5; i++) ring.push({ i });
  ok(ring.length === 3 && ring.entries()[0].i === 2, '环形缓冲超出容量丢最旧');
}

// ---------- 上传校验 ----------
upload: {
  const f1 = path.join(tmp, 'a.txt');
  fs.writeFileSync(f1, 'hello');
  const bad = ops.validateUploadTargets(['relative/path.txt']);
  ok(bad.ok === false && bad.error.includes('绝对路径'), '相对路径被拒');
  const missing = ops.validateUploadTargets(['/no/such/file.bin']);
  ok(missing.ok === false && missing.error.includes('不存在'), '不存在的文件被拒');
  const dir = ops.validateUploadTargets([tmp]);
  ok(dir.ok === false && dir.error.includes('不是普通文件'), '目录被拒');
  const okv = ops.validateUploadTargets([f1, f1]);
  ok(okv.ok === true && okv.files.length === 2 && okv.files[0].size === 5, '存在的绝对路径文件通过校验');
  const many = ops.validateUploadTargets(Array.from({ length: 11 }, () => f1));
  ok(many.ok === false && many.error.includes('最多上传'), '超过 10 个文件被拒');
}

// ---------- 下载落盘 ----------
download: {
  ok(ops.sanitizeFilename('../x<br>.png ').includes('_') && !ops.sanitizeFilename('../x<br>.png ').includes('<'), '文件名清洗掉路径与非法字符');
  ok(ops.sanitizeFilename('') === 'download.bin', '空文件名回退默认名');
  const dir = path.join(tmp, 'dl');
  const p1 = ops.planDownloadPath(dir, 'a.png');
  ok(p1.path.endsWith('a.png') && fs.existsSync(dir), '规划下载路径并创建目录');
  fs.writeFileSync(p1.path, 'x');
  const p2 = ops.planDownloadPath(dir, 'a.png');
  ok(p2.filename === 'a(1).png', '重名自动加序号不覆盖');
  const direct = await ops.downloadDirect('ftp://bad', { fetchImpl: async () => { throw new Error('no'); } });
  ok(direct.ok === false && direct.error.includes('http'), '非 http(s) 直链被拒');
  const fail = await ops.downloadDirect('https://x/404', { fetchImpl: async () => ({ ok: false, status: 404 }) });
  ok(fail.ok === false && fail.error.includes('404'), 'HTTP 错误如实返回');
  const good = await ops.downloadDirect('https://cdn.example/files/report%20v2.pdf', {
    dir,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'application/pdf' : k.toLowerCase() === 'content-disposition' ? 'attachment; filename="年度报告.pdf"' : null) },
      arrayBuffer: async () => new TextEncoder().encode('PDFDATA').buffer,
    }),
  });
  ok(good.ok === true && good.filename === '年度报告.pdf' && good.bytes === 7 && fs.readFileSync(good.path, 'utf8') === 'PDFDATA', '直链下载落盘（CD 文件名优先、内容完整）');
  const toolR = await browser.execute('browser_download', { url: good.path.startsWith('/') ? 'https://invalid.example/x' : good.path });
  ok(typeof toolR.result === 'string' || typeof toolR.error === 'string', 'browser_download 工具面可调用');
}

// ---------- iframe 遍历脚本 ----------
iframe: {
  for (const [name, js] of [['extract', br.extractScript()], ['readall', br.readAllScript('.c', { href: true }, 5)], ['find', br.findScript('关键词')], ['text', br.textScript(null, 500)]]) {
    try { new Function(js); ok(true, `iframe 脚本语法合法：${name}`); } catch (e) { ok(false, `iframe 脚本语法合法：${name}（${e.message}）`); }
  }
  function fakeDoc(rows) {
    return {
      body: { innerText: rows.join('\n') },
      querySelectorAll: (s) => (s === 'iframe,frame' ? [] : rows.map((r) => ({ innerText: r, tagName: 'P', textContent: r, rows: [], cells: [] }))),
      querySelector: () => null,
    };
  }
  const main = fakeDoc(['顶层段落']);
  main.querySelectorAll = (s) => (s === 'iframe,frame' ? [{ contentDocument: fakeDoc(['iframe段落']) }] : [{ innerText: '顶层段落', tagName: 'P', textContent: '顶层段落', rows: [], cells: [] }]);
  const d = JSON.parse(vm.runInContext(br.extractScript({ maxChars: 1000 }), vm.createContext({ document: main, location: { href: 'http://x' } })));
  ok(d.frames === 2 && d.markdown.includes('顶层段落') && d.markdown.includes('iframe段落'), 'extract 跨同源 iframe 收集内容');
  const d2 = JSON.parse(vm.runInContext(br.findScript('iframe段落'), vm.createContext({ document: fakeDoc(['顶层']), location: { href: 'http://x' } })));
  ok(d2.matched === false && d2.frames === 1, 'find 在无 iframe 时单文档判定为未命中');
}

// ---------- 工具面登记 ----------
tools: {
  const defs = browser.getToolDefs();
  if (browser.toolAvailable()) {
    const names = defs.map((d) => d.name);
    for (const n of ['browser_upload', 'browser_download', 'browser_console', 'browser_network']) {
      ok(names.includes(n), `工具已登记：${n}`);
    }
    const up = defs.find((d) => d.name === 'browser_upload');
    ok(up.risky === true && up.parameters.required.includes('paths'), 'browser_upload 标记为高危并要求 paths');
    const cd = defs.find((d) => d.name === 'browser_download');
    ok(cd.risky === true, 'browser_download 标记为高危（写盘）');
    const cn = defs.find((d) => d.name === 'browser_console');
    ok(cn.risky === false, 'browser_console 只读');
  } else {
    ok(defs.length === 0, '未安装 Playwright 时不暴露浏览器工具（工具面按安装状态开关）');
    // 工具定义生成器本身可测：临时注入 playwright 桩验证登记
    const Module = require('module');
    const orig = Module._load;
    Module._load = function (request, ...rest) {
      if (request === 'playwright') return { chromium: {} };
      return orig.call(this, request, ...rest);
    };
    try {
      const defs2 = browser.getToolDefs();
      const names = defs2.map((d) => d.name);
      ok(names.includes('browser_upload') && names.includes('browser_download') && names.includes('browser_console') && names.includes('browser_network'), '注入 playwright 桩后四个新工具正确登记');
      const up = defs2.find((d) => d.name === 'browser_upload');
      ok(up && up.risky === true && up.parameters.required.includes('paths'), 'browser_upload 高危且要求 paths');
      ok(defs2.find((d) => d.name === 'browser_download').risky === true, 'browser_download 高危（写盘）');
    } finally {
      Module._load = orig;
    }
  }
}

console.log(`${passed} 项浏览器操作编排层测试全部通过`);
})().catch((e) => { console.error(e); process.exit(1); });
