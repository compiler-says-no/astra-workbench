'use strict';

// web_search 多后端回退测试（本地 fetch mock，不访问外网）
// 真机背景：DuckDuckGo html 版对同 IP 连续请求返回 HTTP 202 反爬挑战页，
// 需要 fallback 到 lite 版 / Bing
const assert = require('assert');
const tools = require('../src/tools');

const DDG_HTML_202 = '<html><body><form>anomaly detected</form></body></html>';

const DDG_LITE_PAGE = `
<html><body><table>
<tr><td>1.&nbsp;</td><td><a rel="nofollow" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fapnews.com%2Fai-2026" class='result-link'>AI in 2026: Nvidia&#x27;s race</a></td></tr>
<tr><td class="result-snippet">Rogue agents &amp; intensifying US-China competition.</td></tr>
<tr><td>2.&nbsp;</td><td><a rel="nofollow" href="//example.com/rel" class='result-link'>Second &lt;Result&gt;</a></td></tr>
<tr><td class="result-snippet">second snippet</td></tr>
</table></body></html>`;

const BING_PAGE = `
<html><body>
<li class="b_algo"><h2><a href="https://example.com/bing-1">Bing First &amp; Only</a></h2><div class="b_caption"><p>bing snippet &#x27;quoted&#x27;</p></div></li>
<li class="b_algo"><h2><a href="/relative-not-allowed">bad</a></h2><div><p>x</p></div></li>
<li class="b_algo"><h2><a href="https://example.com/bing-2">Bing Second</a></h2><div class="b_caption"><p>second snippet</p></div></li>
</body></html>`;

const requestedUrls = [];

global.fetch = async (url, opts) => {
  const u = String(url);
  requestedUrls.push(u);
  const reply = (body, status, type) =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status: status || 200,
      headers: { 'content-type': type || 'text/html' },
    });
  if (u.startsWith('https://google.serper.dev/')) {
    // serper 失效场景：查询带 serperfail 时返回 401，否则返回正常结构
    const body = opts && opts.body ? JSON.parse(opts.body) : {};
    if (body.q && body.q.includes('serperfail')) return reply({ message: 'Unauthorized' }, 401, 'application/json');
    return reply({ organic: [{ title: 'Serper Result One', link: 'https://example.com/serper-1', snippet: 'serper snippet' }] }, 200, 'application/json');
  }
  if (u.startsWith('https://api.tavily.com/')) {
    return reply({ results: [{ title: 'Tavily Result One', url: 'https://example.com/tavily-1', content: 'tavily content snippet' }] }, 200, 'application/json');
  }
  if (u.startsWith('https://html.duckduckgo.com/')) {
    // 同 IP 连续请求：一律 202 反爬挑战
    return reply(DDG_HTML_202, 202);
  }
  if (u.startsWith('https://lite.duckduckgo.com/')) {
    if (u.includes('allempty') || u.includes('bingonly')) return reply(DDG_HTML_202, 202);
    return reply(DDG_LITE_PAGE, 200);
  }
  if (u.startsWith('https://www.bing.com/')) {
    if (u.includes('allempty')) return reply('<html></html>', 200);
    return reply(BING_PAGE, 200);
  }
  throw new Error('unexpected URL: ' + u);
};

function runSearch(query, count) {
  return tools.executeTool('web_search', { query, count }, '/tmp');
}

(async () => {
  console.log('web_search 多后端回退测试');

  // 1) DDG html 202 → 自动回退 lite，拿到解码后的结果
  const r1 = await runSearch('AI in 2026');
  const t1 = r1.result || JSON.stringify(r1);
  assert.ok(t1.includes('https://apnews.com/ai-2026'), 'uddg 链接应解码还原，实际：' + t1.slice(0, 200));
  assert.ok(t1.includes("AI in 2026: Nvidia's race"), '十六进制 HTML 实体（&#x27;）应解码，实际：' + t1.slice(0, 200));
  assert.ok(t1.includes('Rogue agents & intensifying US-China competition.'), '摘要实体应解码');
  assert.ok(t1.includes('https://example.com/rel'), '协议相对链接应补全 https:');
  assert.ok(t1.includes('2. Second <Result>'), '编号与十进制/命名实体应解码');
  assert.ok(requestedUrls.some((u) => u.startsWith('https://html.duckduckgo.com/')), '应先尝试 DDG html');
  assert.ok(requestedUrls.some((u) => u.startsWith('https://lite.duckduckgo.com/')), 'DDG html 失败应回退 lite');
  console.log('  ✓ DDG html 202 反爬 → 回退 lite 成功（uddg/实体/相对链接全部还原）');

  // 2) DDG 两级都被 202 挡住 → 回退 Bing
  requestedUrls.length = 0;
  const r2 = await runSearch('bingonly query');
  const t2 = r2.result || '';
  assert.ok(t2.includes('https://example.com/bing-1'), '应包含 Bing 结果链接');
  assert.ok(t2.includes("Bing First & Only"), 'Bing 标题实体应解码');
  assert.ok(t2.includes("bing snippet 'quoted'"), 'Bing 摘要十六进制实体应解码');
  assert.ok(t2.includes('https://example.com/bing-2'), '相对链接条目应被跳过且后续条目保留');
  assert.ok(requestedUrls.some((u) => u.startsWith('https://www.bing.com/')), '应请求 Bing');
  console.log('  ✓ DDG 全被 202 挡住 → 回退 Bing 成功');

  // 3) 三个后端全部无结果 → 汇总报告各后端状态
  const r3 = await runSearch('allempty query');
  const t3 = r3.result || '';
  assert.ok(/duckduckgo HTTP 202 0 条/.test(t3), '应报告 DDG html 202：' + t3);
  assert.ok(/duckduckgo-lite HTTP 202 0 条/.test(t3), '应报告 lite 202');
  assert.ok(/bing HTTP 200 0 条/.test(t3), '应报告 Bing 0 条');
  assert.ok(t3.includes('web_fetch'), '应提示可改用 web_fetch');
  console.log('  ✓ 三后端均无结果 → 汇总各后端状态并提示 web_fetch');

  // 4) 参数校验
  const r4 = await runSearch('');
  assert.ok((r4.result || '').includes('query 不能为空'));
  console.log('  ✓ 空 query 参数校验');

  // 5) 配置 Serper key → API 后端优先，免费引擎不再被请求
  requestedUrls.length = 0;
  process.env.SERPER_API_KEY = 'test-serper-key';
  const r5 = await runSearch('normal query');
  const t5 = r5.result || '';
  assert.ok(t5.includes('Serper Result One'), '应返回 Serper 结果');
  assert.ok(requestedUrls.some((u) => u.startsWith('https://google.serper.dev/')), '应请求 Serper');
  assert.ok(!requestedUrls.some((u) => u.startsWith('https://html.duckduckgo.com/')), 'API 成功时不应回退免费引擎');
  delete process.env.SERPER_API_KEY;
  console.log('  ✓ Serper 配置后 API 后端优先');

  // 6) Serper 失效（401）→ 自动回退 Tavily → 再回退免费引擎链
  requestedUrls.length = 0;
  process.env.SERPER_API_KEY = 'test-serper-key';
  process.env.TAVILY_API_KEY = 'test-tavily-key';
  const r6 = await runSearch('serperfail query');
  const t6 = r6.result || '';
  assert.ok(t6.includes('Tavily Result One'), 'Serper 失效应回退 Tavily');
  assert.ok(requestedUrls.some((u) => u.startsWith('https://api.tavily.com/')), '应请求 Tavily');
  delete process.env.SERPER_API_KEY;
  delete process.env.TAVILY_API_KEY;
  console.log('  ✓ Serper 401 → 回退 Tavily 成功');

  // 7) 无任何 key 配置 → 只走免费引擎，不请求 API 后端
  requestedUrls.length = 0;
  await runSearch('AI in 2026');
  assert.ok(!requestedUrls.some((u) => u.startsWith('https://google.serper.dev/')), '无 key 不应请求 Serper');
  assert.ok(!requestedUrls.some((u) => u.startsWith('https://api.tavily.com/')), '无 key 不应请求 Tavily');
  console.log('  ✓ 无配置时仅走免费引擎链');

  console.log('web_search 测试全部通过');
})().catch((err) => {
  console.error('FAILED:', err);
  process.exit(1);
});
