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

// 八条指令命令
const cmds = ['plan', 'permission', 'compact', 'file', 'model', 'goal', 'feedback', 'export'];
for (const c of cmds) {
  ok(appJs.includes(`cmd${c[0].toUpperCase() + c.slice(1)}`), `指令函数 cmd${c}`);
}
ok(appJs.includes('SLASH_COMMANDS'), '斜杠命令分发表存在');
ok(appJs.includes('function handleSlashCommand'), '斜杠命令分发入口存在');

// 斜杠候选面板
ok(html.includes('id="slashMenu"'), '指令框候选浮层元素存在');
ok(appJs.includes('SLASH_MENU'), '候选面板数据存在');
ok(appJs.includes('function renderSlashMenu'), '候选面板渲染函数存在');
ok(appJs.includes('function updateSlashMenu'), '候选面板显隐函数存在');
ok(css.includes('.slash-item') && css.includes('.slash-menu'), '候选面板样式存在');

// 能力条 chips（模型/工作区/技能插件/权限）
ok(html.includes('class="composer-tools"'), '指令框能力条容器存在');
for (const a of ['model', 'workspace', 'skills', 'permission']) {
  ok(html.includes(`data-action="${a}"`), `能力条入口 ${a}`);
}
ok(css.includes('.tool-chip') && css.includes('.composer-tools'), '能力条样式存在');

// 反馈弹窗
ok(html.includes('id="feedbackModal"'), '反馈弹窗元素存在');
ok(appJs.includes('function openFeedbackModal') && appJs.includes('function submitFeedback'), '反馈弹窗逻辑存在');
ok(appJs.includes('astra-feedback'), '反馈本地持久化键存在');

// 手动压缩绕过阈值
ok(appJs.includes('maybeCompressContext(conv, profile, true)'), '手动压缩以 force 方式调用');

console.log(`\n指令体系测试全部通过（${passed} 项）`);
