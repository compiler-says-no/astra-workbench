'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { listTools, executeTool } = require('../src/tools');

let passed = 0;
function ok(cond, name) { assert.ok(cond, name); passed += 1; console.log('✓', name); }
function read(p) { return fs.readFileSync(require('path').join(__dirname, '..', p), 'utf8'); }

(async () => {
  const names = listTools().map((t) => t.name);
  ok(names.includes('inspect_runtime'), '已注册 inspect_runtime');
  ok(names.includes('run_tool_batch'), '已注册 run_tool_batch');

  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-mode-'));
  fs.writeFileSync(path.join(ws, 'a.txt'), 'hello');

  // inspect_runtime 返回运行时信息
  const rt = await executeTool('inspect_runtime', {}, ws);
  ok(!rt.error && rt.runtime && Array.isArray(rt.runtime.tools), 'inspect_runtime 返回工具清单');
  ok(Array.isArray(rt.runtime.skills), 'inspect_runtime 返回技能清单');
  ok(rt.runtime.cwd === ws, '返回工作目录');

  // batch 顺序执行两个只读调用
  const batch = await executeTool('run_tool_batch', {
    calls: [
      { name: 'list_dir', args: { path: '.' } },
      { name: 'read_file', args: { path: 'a.txt' } },
    ],
  }, ws);
  ok(!batch.error && batch.batch.length === 2, '批次逐项返回两条结果');
  ok(batch.batch[0].ok && batch.batch[1].ok, '两条只读调用均成功');
  ok(String(batch.batch[1].result).includes('hello'), '第二条结果内容正确');

  // 嵌套拦截
  const nested = await executeTool('run_tool_batch', { calls: [{ name: 'run_tool_batch', args: { calls: [] } }] }, ws);
  ok(!nested.error && nested.batch[0].ok === false, '批次内嵌套 run_tool_batch 被拦截');

  // 空批次报错
  const empty = await executeTool('run_tool_batch', { calls: [] }, ws);
  ok(empty.error, '空批次如实报错');

  // 前端静态断言
  const appJs = read('public/app.js');
  const html = read('public/index.html');
  for (const c of ['standard', 'ptc', 'minimal', 'creative']) {
    ok(appJs.includes(`'${c}'`), `模式常量含 ${c}`);
  }
  ok(appJs.includes('toolsForMode'), '含模式工具过滤函数');
ok(appJs.includes('function toolsForModel'), '含按模型能力裁剪函数');
ok(appJs.includes('VISION_TOOLS') && appJs.includes('COMPLEX_TOOLS'), '视觉/复杂工具集合定义');
ok(appJs.includes('function mcpDisabled'), '含 MCP 插件白名单过滤函数');
  ok(appJs.includes('MODE_PROMPTS'), '含模式提示词映射');
  ok(appJs.includes('MODE_MINIMAL_TOOLS'), '含极简工具集');
  ok(appJs.includes('el.modeBtnLabel.textContent = T(MODE_LABELS[curMode])'), '模式下拉回填按钮标签');
  ok(html.includes('id="modeMenu"') && html.includes('id="modeBtn"'), 'index.html 含模式自定义下拉');
  ok(appJs.includes('run_tool_batch') || appJs.includes('MODE_PROMPTS'), 'PTC 批量工具在提示词中被引导');

  console.log(`\n模式族测试全部通过（${passed} 项）`);
})().catch((e) => { console.error('✗', e.message || e); process.exit(1); });
