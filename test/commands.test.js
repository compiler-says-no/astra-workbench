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
const main = read('electron/main.js');

// 八条指令命令
const cmds = ['plan', 'permission', 'compact', 'workspace', 'model', 'goal', 'feedback', 'export'];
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

// 能力条（模式/工作区 在上方；技能插件/权限/模型 在输入框底部），模型选择在行内发送按钮左侧
ok(html.includes('class="composer-bottom"'), '指令框底部能力条容器存在');
for (const id of ['modeWrap', 'workspaceWrap', 'skillsWrap', 'permWrap']) {
  ok(html.includes(`id="${id}"`), `能力条入口 ${id}`);
}
ok(html.includes('id="modelWrap"') && html.includes('composer-model'), '模型选择位于发送按钮左侧');
ok(css.includes('.ctl-btn') && css.includes('.composer-bottom'), '能力条样式存在');

// 反馈弹窗
ok(html.includes('id="feedbackModal"'), '反馈弹窗元素存在');
ok(appJs.includes('function openFeedbackModal') && appJs.includes('function submitFeedback'), '反馈弹窗逻辑存在');
ok(appJs.includes('astra-feedback'), '反馈本地持久化键存在');

// 手动压缩绕过阈值
ok(appJs.includes('maybeCompressContext(conv, profile, true)'), '手动压缩以 force 方式调用');

// /plan 计划指令：直接把任务下发发送，而不是只填进输入框等用户再按发送
ok(/function cmdPlan\(arg\) \{[\s\S]*?sendMessage\(\)/.test(appJs), '计划指令拼接需求后直接下发发送');
ok(!appJs.includes('已填入计划引导'), '不再出现「填入计划引导待发送」的旧提示');
ok(appJs.includes('update_todos 列出任务清单'), '计划模式保留先列清单再逐步执行的引导');

// /goal 目标指令：记录目标锚点后也下发模型，围绕目标规划推进（不只记录不执行）
ok(/async function cmdGoal\(arg\) \{[\s\S]*?set_goal[\s\S]*?sendMessage\(\)/.test(appJs), '目标指令记录锚点后下发模型推进');
ok(/set_goal[\s\S]*?conv\.goal = r\.goal/.test(appJs), '目标指令写入对话目标锚点');

// /workspace 工作目录指令：走原生文件夹选择器切换，不跳设置页
ok(/async function cmdWorkspace\(/.test(appJs) && /pickDirectory/.test(appJs), '工作目录指令走原生文件夹选择器');
ok(/\nfunction setWorkspaceDir\(dir\) \{/.test(appJs), 'setWorkspaceDir 为顶层函数，cmdWorkspace 可访问');
ok(/async function cmdWorkspace\([\s\S]*?setWorkspaceDir\(r\.dir\)/.test(appJs), 'cmdWorkspace 选中目录后回写工作目录');
ok(/app:pick-directory/.test(main), '主进程注册原生目录选择 IPC');
ok(!appJs.includes('cmdFile'), '旧 /file 指令已移除');

// 输入框前「+」聚合入口（对齐豆包）
for (const id of ['addWrap', 'addBtn', 'addMenu']) {
  ok(html.includes(`id="${id}"`), `聚合入口元素 ${id}`);
}
ok(appJs.includes('function renderAddMenu'), '聚合菜单渲染函数存在');
ok(appJs.includes("action: 'attach'") && appJs.includes("action: 'folder'"), '聚合菜单含附件/文件夹动作');
ok(html.includes('id="voiceBtn"'), '语音按钮独立保留在输入行');
ok(!appJs.includes("action: 'voice'"), '聚合菜单不再重复语音项');

// 模型档位标签（本地 / 云端）
ok(html.includes('id="modelTier"'), '模型档位标签元素存在');
ok(appJs.includes('function modelTierLabel'), '本地/云端档位判定函数存在');
ok(css.includes('.model-tier'), '模型档位标签样式存在');

// 技能·插件面板：内置能力分组条目（对齐 DSH）
for (const label of ['skillLabel_subagent', 'skillLabel_web', 'skillLabel_loop', 'skillLabel_terminal', 'skillLabel_doc-office', 'skillLabel_desktop', 'skillLabel_browser', 'skillLabel_window']) {
  ok(appJs.includes(`label: '${label}'`), `技能面板条目：${label}`);
}
ok(appJs.includes('function registeredToolNames'), '技能面板按已注册工具计数');
ok(appJs.includes('function skillDisabled'), '未勾选的技能组工具在本轮剔除');
ok(appJs.includes('toggle-skill') && appJs.includes('data-action='), '技能条目支持点击勾选 / 取消');
ok(appJs.includes('toggle-mcp') && appJs.includes('data-mcp='), '外部插件 MCP 条目支持勾选白名单');
ok(appJs.includes("title: 'groupMetaCore'") && appJs.includes("title: 'groupMetaExtra'"), '技能菜单按核心 / 扩展能力分组');
ok(appJs.includes('selectedSkills') && appJs.includes('function renderSkillChips'), '已选技能在输入框前渲染 /code 标签');
ok(appJs.includes("code: 'office'") && appJs.includes('data-skill-chip'), '办公文档聚合成 /office 标签且可移除');

// 工具按能力组收敛：核心组默认开，扩展组默认收起，常驻基础工具始终下发
ok(appJs.includes('const BASE_TOOLS = new Set'), '常驻基础工具集合定义');
ok(appJs.includes('function groupEnabled'), '能力组启用态判定函数');
for (const ext of ['interpretation', 'narration', 'flow', 'mail', 'acp', 'overlay', 'transfer', 'clipboard']) {
  ok(appJs.includes(`id: '${ext}'`) && appJs.includes('defaultOff: true'), `扩展能力组默认收起：${ext}`);
}
ok(appJs.includes('defaultOff: false'), '核心能力组标记默认开放');

// 项目区域与权限面板对标
ok(appJs.includes("T('currentProject')"), '项目下拉显示当前项目路径');
for (const label of ['permView', 'permAsk', 'permFull']) {
  ok(appJs.includes(`'${label}'`), `权限三档：${label}`);
}

console.log(`\n指令体系测试全部通过（${passed} 项）`);
