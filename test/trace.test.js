'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

let passed = 0;
function ok(cond, name) { assert.ok(cond, name); passed += 1; console.log('✓', name); }
function read(p) { return fs.readFileSync(path.join(__dirname, '..', p), 'utf8'); }

const appJs = read('public/app.js');
const html = read('public/index.html');
const css = read('public/style.css');

// HTML 元素（双 Tab：对话记录 / 轨迹，内嵌视图而非弹窗）
for (const id of ['tabChat', 'tabTrace', 'traceView', 'traceList', 'traceSearch', 'traceFilters', 'traceExport']) {
  ok(html.includes(`id="${id}"`), `index.html 含轨迹元素 ${id}`);
}

// 前端函数
for (const fn of ['buildTrace', 'renderTrace', 'openTrace', 'closeTracePanel', 'exportTrace', 'syncTraceChips', 'setView']) {
  ok(appJs.includes(`function ${fn}`), `app.js 含 ${fn}`);
}

// 来源分类
ok(appJs.includes("'spawn_subagents'") && appJs.includes("'delegate_agent'"), '子代理工具归类到 subagent 来源');
ok(appJs.includes("conv.goal") && appJs.includes('conv.summary'), '轨迹纳入目标与摘要事件');

// 轻量诊断：本轮下发工具清单写入轨迹（meta 消息不进入模型上下文）
ok(appJs.includes("role: 'meta'") && appJs.includes('tools_snapshot'), '诊断消息以 meta 角色记录工具快照');
ok(/m\.role === 'meta'/.test(appJs), '轨迹渲染纳入 meta 诊断事件');
ok(appJs.includes('下发工具'), '诊断事件标题标注本轮下发工具');

// 筛选与搜索
ok(appJs.includes('traceFilter') && appJs.includes('traceQuery'), '轨迹支持来源筛选与关键词搜索');
ok(appJs.includes('exportTrace') && appJs.includes('downloadFile'), '轨迹支持导出 Markdown');

// 样式
ok(css.includes('.trace-item') && css.includes('.trace-badge'), '轨迹列表与徽章样式存在');

// 来源标签齐全
for (const src of ['system', 'user', 'assistant', 'tool', 'subagent']) {
  ok(appJs.includes(`'${src}'`), `轨迹来源标签含 ${src}`);
}

console.log(`\n轨迹视图测试全部通过（${passed} 项）`);
