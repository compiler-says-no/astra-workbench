'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const docs = require('../src/docs');
const mailCalendar = require('../src/mail-calendar');
const screen = require('../src/screen');
const { listTools, executeTool } = require('../src/tools');

let passed = 0;
function ok(cond, name) { assert.ok(cond, name); passed += 1; console.log('✓', name); }
function read(p) { return fs.readFileSync(path.join(__dirname, '..', p), 'utf8'); }

(async () => {
  // ---- 文档格式：pptx 生成 + 回读 ----
  const pptBuf = docs.buildPptx('# 封面\n开场要点\n---\n# 总结\n收尾要点');
  ok(Buffer.isBuffer(pptBuf) && pptBuf.length > 500, 'pptx 生成标准 OOXML zip 缓冲');
  const pptText = docs.readPptx(pptBuf);
  ok(pptText.includes('封面') && pptText.includes('总结'), 'pptx 回读两页标题');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-doc-test-'));
  const pptFile = path.join(tmpDir, 'deck.pptx');
  const pptOut = docs.createDocument(pptFile, '# 一页\n正文', 'pptx');
  ok(!pptOut.error && fs.existsSync(pptFile), 'createDocument 写出 pptx 文件');
  ok(docs.readPptx(fs.readFileSync(pptFile)).includes('一页'), '写出的 pptx 可回读');

  // ---- 邮件 / 日历：纯函数与前置校验（不触发外部客户端） ----
  ok(mailCalendar.toApplescriptDate('2026-12-24 14:30') === '2026/12/24 14:30', '日期规整为 AppleScript 格式');
  ok(mailCalendar.toApplescriptDate('2026/12/24') === '2026/12/24 09:00', '缺时间默认 09:00');
  ok(mailCalendar.addHour('2026/12/24 14:30', 1) === '2026/12/24 15:30', '结束时间默认 +1 小时');

  const mailEmpty = await mailCalendar.composeMail({});
  ok(mailEmpty.error, '邮件缺少内容时如实报错，不打开客户端');
  const calNoTitle = await mailCalendar.createCalendar({ start: '2026-12-24 14:00' });
  ok(calNoTitle.error, '日历缺少标题时如实报错');

  // ---- 工具注册 ----
  const names = listTools().map((t) => t.name);
  for (const k of ['mail_compose', 'calendar_create', 'list_displays', 'mouse_drag_path']) {
    ok(names.includes(k), `工具已注册：${k}`);
  }
  const risky = Object.fromEntries(listTools().map((t) => [t.name, t.risky]));
  ok(risky.mail_compose === true && risky.calendar_create === true, '邮件/日历为高风险工具（不自动发送/写入需确认）');

  // ---- 屏幕控制：导出与轨迹函数 ----
  ok(typeof screen.listDisplays === 'function', 'listDisplays 已导出');
  ok(typeof screen.dragPath === 'function', 'dragPath 已导出');
  const screenSrc = read('src/screen.js');
  ok(screenSrc.includes('macDragPath') && screenSrc.includes('winDragPath'), 'mac/win 轨迹拖拽实现存在');
  ok(screenSrc.includes('macListDisplays'), 'mac 多屏枚举实现存在');

  // ---- 前端：Preset 配方 ----
  const appJs = read('public/app.js');
  const indexHtml = read('public/index.html');
  const styleCss = read('public/style.css');
  for (const fn of ['loadRecipes', 'saveRecipes', 'collectRecipeSnapshot', 'applyRecipe', 'refreshRecipeOptions']) {
    ok(appJs.includes(fn), `app.js 含配方函数：${fn}`);
  }
  for (const id of ['recipeSelect', 'recipeApply', 'recipeSave', 'recipeDelete', 'recipeStatus']) {
    ok(indexHtml.includes(`id="${id}"`), `index.html 含配方元素：${id}`);
  }
  ok(styleCss.includes('.recipe-bar'), '配方工具条样式存在');
  ok(appJs.includes('RECIPE_KEY') && appJs.includes('RECIPE_SETTING_FIELDS'), '配方存储键与可打包字段常量存在');

  // ---- 工具按需下发：客户端按阶段动态选（常驻浏览读 + 意图动作包 + 历史回流），不整族放开 ----
  for (const fn of ['TOOL_FAMILY', 'usedTools', 'intentToolBlocked', 'WEAK_INTERACT_TOOLS', 'isLocalEndpoint', 'BASE_TOOLS']) {
    ok(appJs.includes(fn), `app.js 含工具按需下发结构：${fn}`);
  }
  ok(appJs.includes('!isLocalEndpoint(p)'), '本地接口未显式设置时默认按弱模型降级');
  const i18nJs = read('public/i18n.js');
  ok(i18nJs.includes('blockReasonIntent'), '裁剪原因「非当前任务所需」已接入 i18n');
  // 本地弱模型裁掉重型交互族；纯文本去视觉；常驻浏览读工具不参与意图收紧
  ok(appJs.includes('WEAK_INTERACT_TOOLS.has(name)'), '弱模型裁掉浏览器/窗口重型交互族');
  ok(appJs.includes('BASE_TOOLS.has(name)'), '常驻基础工具（含浏览读）不参与意图闸门收紧');
  ok(appJs.includes("doc_create: ['create_document']") && appJs.includes("research: ['web_search', 'web_fetch'"), '按意图给对应动作工具，不整族放开');
  // 开箱默认只放开文件读写组，其余核心能力组默认收起，命中意图再由客户端补回
  const fileLine = appJs.match(/\{ id: 'file'[^}]*\}/)[0];
  ok(fileLine.includes('defaultOff: false'), '文件读写组默认放开');
  const coreGroups = appJs.match(/\{ id: '(terminal|desktop|browser|window|web|doc-office|subagent|loop)'[^}]*\}/g) || [];
  ok(coreGroups.length === 8 && coreGroups.every((g) => g.includes('defaultOff: true')), '其余核心能力组默认收起');
  ok(/'update_todos'/.test(appJs.match(/const BASE_TOOLS = new Set\(\[([\s\S]*?)\]\)/)[1]), 'update_todos 编排元工具常驻下发');

  console.log(`\n本轮 Preset / 文档 / 专用工具 / 屏幕控制测试全部通过（${passed} 项）`);
})().catch((e) => { console.error('✗', e.message || e); process.exit(1); });
