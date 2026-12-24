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

// HTML 元素
for (const id of ['traceModal', 'traceBtn', 'closeTrace', 'traceList', 'traceSearch', 'traceFilters', 'traceExport']) {
  ok(html.includes(`id="${id}"`), `index.html 含轨迹元素 ${id}`);
}

// 前端函数
for (const fn of ['buildTrace', 'renderTrace', 'openTrace', 'closeTracePanel', 'exportTrace', 'syncTraceChips']) {
  ok(appJs.includes(`function ${fn}`), `app.js 含 ${fn}`);
}

// 来源分类
ok(appJs.includes("'spawn_subagents'") && appJs.includes("'delegate_agent'"), '子代理工具归类到 subagent 来源');
ok(appJs.includes("conv.goal") && appJs.includes('conv.summary'), '轨迹纳入目标与摘要事件');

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
