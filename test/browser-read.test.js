'use strict';
// 浏览器读取层：正文抽取 / 卡片字段 / 关键词 / 区域文本 / 只读 evaluate 闸门 / 结果规整
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-bread-test-'));
process.env.ASTRA_DATA_DIR = tmp;

const br = require('../src/browser-read');
const { listTools } = require('../src/tools');

let passed = 0;
function ok(cond, name) { assert.ok(cond, name); passed += 1; console.log('✓', name); }

// 伪 DOM 桩：在 Node 里离线跑页面内抽取脚本
function makePseudoDom() {
  const el = (tag, text, attrs = {}) => ({
    tagName: tag.toUpperCase(),
    innerText: text || '',
    textContent: text || '',
    getAttribute: (k) => (attrs[k] != null ? attrs[k] : null),
    querySelector: () => null,
    options: [],
    rows: [],
  });
  const links = [
    el('a', '笔记本', { href: '/p/1' }),
    el('a', '键盘', { href: '/p/2' }),
    el('a', '鼠标', { href: '/p/3' }),
  ];
  const longPara = '长正文'.repeat(80);
  return {
    document: {
      title: '产品页',
      body: { innerText: '今天天气不错，温度二十度，适合出门。' },
      querySelectorAll: (sel) => {
        if (sel === 'h1,h2,h3') return [el('h1', '产品标题')];
        if (sel === 'p,article,li,blockquote') return [el('p', longPara), el('li', '列表项一')];
        if (sel === 'table') return [el('table', '')];
        if (sel === 'a') return links;
        return [];
      },
      querySelector: () => null,
    },
    location: { href: 'https://example.com/products' },
    links,
  };
}

function runScript(script, dom) {
  const body = '"use strict"; return (' + script.replace(/;\s*$/, '') + ');';
  const fn = new Function('document', 'location', 'window', body);
  const out = fn(dom.document, dom.location, {});
  return JSON.parse(String(out));
}

(async () => {
  const dom = makePseudoDom();

  // extract：标题/段落/列表进 Markdown，带 url/title/截断标记
  const ext = runScript(br.extractScript({ maxChars: 2000 }), dom);
  ok(ext.url === 'https://example.com/products' && ext.title === '产品页', 'extract 返回 url 与标题');
  ok(/#\s*产品标题/.test(ext.markdown) && ext.markdown.includes('长正文') && ext.markdown.includes('列表项一'), 'extract 抽取标题/段落/列表');
  ok(ext.truncated === false, '未超限时 truncated=false');
  const extSmall = runScript(br.extractScript({ maxChars: 200 }), dom);
  ok(extSmall.truncated === true, '超限时标记 truncated=true');

  // readall：卡片字段抽取 + 序号 + 截断
  const all = runScript(br.readAllScript('a', { text: true, href: true }, 2), dom);
  ok(all.elements.length === 2 && all.truncated === true, 'readall 按 limit 截断并标记');
  ok(all.elements[0].fields.text === '笔记本' && all.elements[0].fields.href === '/p/1', 'readall 抽取 text/href');

  // find：命中返回位置与片段，未命中 matched=false
  const hit = runScript(br.findScript('天气'), dom);
  ok(hit.matched === true && hit.count >= 1 && hit.snippet.includes('天气'), 'find 命中关键词并给上下文片段');
  const miss = runScript(br.findScript('不存在的词'), dom);
  ok(miss.matched === false && miss.count === 0, 'find 未命中时 matched=false');

  // text：整页纯文本截断
  const txt = runScript(br.textScript(null, 100), dom);
  ok(txt.found === true && txt.text.includes('天气不错'), 'text 读取页面纯文本');

  // evaluate 只读闸门：写操作/外联/导航被拦
  ok(br.guardEvaluate('return document.title').ok, '只读表达式通过闸门');
  ok(br.guardEvaluate('fetch("/api/x")').ok === false, 'fetch 被拦截');
  ok(br.guardEvaluate('location.href="https://evil.com"').ok === false, '导航被拦截');
  ok(br.guardEvaluate('document.cookie="x=1"').ok === false, 'cookie 被拦截');
  ok(br.guardEvaluate('').ok === false, '空源码拒绝');
  ok(br.guardEvaluate('x'.repeat(1501)).ok === false, '超长源码拒绝');

  // evaluateScript 包裹 return 与 try/catch
  const ev = br.evaluateScript('return document.title');
  ok(/return/.test(ev) && /catch/.test(ev), 'evaluate 脚本包裹 return 与错误捕获');

  // 结果规整：NONE / ERROR / JSON / 不可解析
  assert.deepStrictEqual(br.parseBrowserJson('__NONE__').fallback, true, '空标签页回退');
  ok(br.parseBrowserJson('ERROR: 无权限').error === '无权限', 'ERROR: 前缀剥离');
  const okJson = br.parseBrowserJson('{"matched":true}');
  ok(okJson.json && okJson.json.matched === true, 'JSON 正常解析');
  ok(br.parseBrowserJson('not-json').fallback === true, '不可解析回退');

  // 工具登记：browser_read 只读
  const tool = listTools().find((t) => t.name === 'browser_read');
  ok(tool && tool.risky === false, 'browser_read 已登记为只读工具');

  console.log(`${passed} 项浏览器读取层测试全部通过`);
})().catch((e) => { console.error(e); process.exit(1); });
