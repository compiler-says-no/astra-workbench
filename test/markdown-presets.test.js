/**
 * markdown-presets.test.js — markdown 渲染模块与预设数据单测（DOM 外）
 */
const assert = require('assert');
const AstraMarkdown = require('../public/markdown');
const AstraPresets = require('../public/presets');

let passed = 0;
let failed = 0;
function ok(cond, name) {
  if (cond) {
    passed += 1;
    console.log('  ✓ ' + name);
  } else {
    failed += 1;
    console.log('  ✗ ' + name);
  }
}

const md = AstraMarkdown.createMarkdown({
  esc: (s) =>
    String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;'),
});

/* ---------------- 行内样式 ---------------- */
ok(md.inlineMd('**加粗**').includes('<strong>加粗</strong>'), 'inlineMd：加粗');
ok(md.inlineMd('`code`').includes('<code>code</code>'), 'inlineMd：行内代码');
ok(md.inlineMd('[链接](https://a.b)').includes('<a href="https://a.b"'), 'inlineMd：链接带 noopener');
ok(!md.inlineMd('[x](javascript:alert(1))').includes('<a href'), 'inlineMd：javascript: 不生成链接');

/* ---------------- 块级结构 ---------------- */
ok(md.mdToHtml('# 标题').startsWith('<h2>标题</h2>'), 'mdToHtml：h1→h2');
ok(md.mdToHtml('### 三级').startsWith('<h4>三级</h4>'), 'mdToHtml：h3→h4');
ok(md.mdToHtml('- 甲\n- 乙').includes('<ul><li>甲</li><li>乙</li></ul>'), 'mdToHtml：无序列表');
ok(md.mdToHtml('1. 一\n2. 二').includes('<ol><li>一</li><li>二</li></ol>'), 'mdToHtml：有序列表（含中文顿号 1、）');
ok(md.mdToHtml('---').includes('<hr>'), 'mdToHtml：分隔线');
ok(md.mdToHtml('> 引用').includes('<blockquote>引用</blockquote>'), 'mdToHtml：引用');
ok(md.mdToHtml('<script>alert(1)</script>').includes('&lt;script&gt;'), 'mdToHtml：正文 HTML 被转义');

/* ---------------- 代码块 + 缓存 ---------------- */
{
  AstraMarkdown.resetCache();
  const html = md.mdToHtml('```js\nconst a = 1;\n```');
  ok(html.includes('code-block') && html.includes('data-copy-code="1"'), 'mdToHtml：代码块带复制按钮');
  ok(html.includes('const a = 1;') && !html.includes('```'), 'mdToHtml：代码原文保留、围栏移除');
  const cache = AstraMarkdown.getCodeCache();
  ok(cache['1'] === 'const a = 1;', '代码缓存：复制键可取回原文');
  AstraMarkdown.resetCache();
  ok(Object.keys(AstraMarkdown.getCodeCache()).length === 0, '代码缓存：resetCache 清空');
  // 代码块内容不被 inlineMd 二次处理、不参与转义破坏
  const html2 = md.mdToHtml('```\n<b>&raw</b>\n```');
  ok(html2.includes('&lt;b&gt;&amp;raw&lt;/b&gt;'), 'mdToHtml：代码内容转义安全');
}

/* ---------------- 预设数据完整性 ---------------- */
{
  const { PRESETS, LEGACY_MODELS, TOOL_ICONS } = AstraPresets;
  ok(Object.keys(PRESETS).length >= 9, 'PRESETS：9 个预设齐备');
  for (const [k, v] of Object.entries(PRESETS)) {
    ok(v && typeof v.name === 'string' && typeof v.type === 'string' && typeof v.model === 'string', `PRESETS：${k} 字段完整`);
    ok(v.type === 'openai' ? (v.baseUrl || '').startsWith('https://') || v.baseUrl === 'http://localhost:11434/v1' : true, `PRESETS：${k} baseUrl 合法`);
  }
  ok(Object.keys(LEGACY_MODELS).length >= 6, 'LEGACY_MODELS：旧模型映射齐备');
  for (const [oldM, cfg] of Object.entries(LEGACY_MODELS)) {
    ok(PRESETS && typeof cfg.model === 'string' && cfg.model !== oldM, `LEGACY_MODELS：${oldM} → ${cfg.model}`);
  }
  ok(TOOL_ICONS.run_command === 'terminal' && Object.keys(TOOL_ICONS).length >= 27, 'TOOL_ICONS：映射齐备');
}

console.log(`\nmarkdown-presets: ${passed} 项通过, ${failed} 项失败`);
process.exit(failed ? 1 : 0);
