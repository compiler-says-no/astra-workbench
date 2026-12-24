'use strict';

const assert = require('assert');
const fs = require('fs');
const { listTools, executeTool } = require('../src/tools');

let passed = 0;
function ok(cond, name) { assert.ok(cond, name); passed += 1; console.log('✓', name); }
function read(p) { return fs.readFileSync(require('path').join(__dirname, '..', p), 'utf8'); }

(async () => {
  const names = listTools().map((t) => t.name);
  ok(names.includes('set_goal'), '已注册 set_goal');
  const risky = Object.fromEntries(listTools().map((t) => [t.name, t.risky]));
  ok(risky.set_goal === false, 'set_goal 为非高风险');

  const r = await executeTool('set_goal', { goal: '把登录页改成暗色主题', criteria: '按钮与输入框均为深色，对比度达标' });
  ok(!r.error && r.goal, 'set_goal 返回 goal 载荷');
  ok(r.goal.text.includes('登录页'), '目标文本落库');
  ok(r.goal.criteria.includes('对比度'), '验收标准落库');
  ok(typeof r.goal.updatedAt === 'number', '记录更新时间戳');

  const bad = await executeTool('set_goal', {}, process.cwd());
  ok(bad.error, '缺 goal 如实报错');

  // 前端静态断言
  const appJs = read('public/app.js');
  const css = read('public/style.css');
  ok(appJs.includes('goalPanelHtml'), 'app.js 含目标面板渲染');
  ok(appJs.includes('conv.goal = r.goal'), '工具结果回写会话目标');
  ok(appJs.includes('buildSystemPrompt(conv)'), '系统提示词带入当前会话目标');
  ok(appJs.includes('[当前任务目标]'), '目标注入系统提示词');
  ok(css.includes('.goal-panel'), '目标面板样式存在');

  console.log(`\nGoal 目标层测试全部通过（${passed} 项）`);
})().catch((e) => { console.error('✗', e.message || e); process.exit(1); });
