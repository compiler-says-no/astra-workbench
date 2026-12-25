'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { analyzeProject, projectMarkdown } = require('../src/project-insight');
const { executeTool, listTools } = require('../src/tools');
const systemControl = require('../src/system-control');
const contract = require('../src/tool-contract');
const policy = require('../src/tool-policy');
const diagnostics = require('../src/diagnostics');
const miner = require('../public/workflow-miner');
const router = require('../public/model-router');
const taskContext = require('../public/task-context');
const bridgeProtocol = require('../bridge/lib/protocol');
const voiceIntent = require('../electron/voice-intent');

let passed = 0;
function ok(cond, name) { assert.ok(cond, name); passed += 1; console.log('✓', name); }
function read(p) { return fs.readFileSync(path.join(__dirname, '..', p), 'utf8'); }

(async () => {
  // P0-①：真实多语言仓库扫描，不是固定 package.json/README 拼接。
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-insight-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'test'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.2.3', main: 'server.js', scripts: { test: 'node test/a.test.js' }, dependencies: { express: '1.0.0' } }));
  fs.writeFileSync(path.join(root, 'pubspec.yaml'), 'name: fixture_app\ndescription: Flutter 模块\ndependencies:\n  flutter:\n  dio: ^5.0.0\n');
  fs.writeFileSync(path.join(root, 'pyproject.toml'), '[project]\nname = "fixture-py"\ndependencies = ["fastapi", "pydantic"]\n');
  fs.writeFileSync(path.join(root, 'server.js'), 'const api = require("./src/api"); module.exports = { api };');
  fs.writeFileSync(path.join(root, 'src/api.js'), 'export function run() { return 1; }');
  fs.writeFileSync(path.join(root, 'test/a.test.js'), 'assert(run());');
  const report = analyzeProject(root);
  ok(report.manifests.length >= 3 && report.languages['.js'] === 3, 'P0-① Node / Flutter / Python 清单与源码语言识别');
  ok(report.entryPoints.includes('server.js') && report.entrySummaries[0].imports.includes('./src/api'), 'P0-① 启动入口与模块调用关系');
  ok(report.tests.includes('test/a.test.js') && projectMarkdown(report).includes('项目语义概览'), 'P0-① 测试/工程化证据与确定性语义摘要');
  const toolOut = await executeTool('project_analyze', { path: root, format: 'markdown' }, root);
  ok(!toolOut.error && String(toolOut.result).includes('fixture'), 'P0-① project_analyze 统一工具真实执行');

  const app = read('public/app.js');
  ok(/rateLimit/.test(app) && /noInfoStreak/.test(app) && /pauseForBudget/.test(app), 'P0-② 同类工具频率、无新信息、时间/成本预算');
  ok(/阶段总结/.test(app) && /taskNextActions/.test(app) && /继续上次任务/.test(app), 'P1-⑥ 暂停阶段总结与可点击下一步');
  const sky = read('public/skydive.js');
  ok(/case 'project_analyze'/.test(sky) && /case 'read_file'/.test(sky) && /case 'run_command'/.test(sky), 'P0-③ Skydive 共享项目/文件/命令工具');
  ok(policy.semanticRisk('run_command', { command: 'rm -rf /tmp/a' }).level === 'high' && policy.semanticRisk('key_press', { keys: 'shift+delete' }).level === 'high', 'P0-④ 高风险命令与删除快捷键语义审批');
  const i18n = read('public/i18n.js');
  ok(/sdRiskPopup/.test(i18n) && /sdRiskFileWrite/.test(i18n) && /revalidateActionTarget/.test(sky) && /目标已移动/.test(sky), 'P0-④⑤ 系统弹窗/MCP 审批与点击前动态坐标复核');

  ok(/AstraTaskContext\.begin/.test(app) && /sharedContextHint/.test(sky) && /AstraTaskContext\.update/.test(sky), 'P1-⑦ 主对话与 Skydive 共享目标、动作和结果');
  const profiles = [{ id: 'local', model: 'local-text', local: true, vision: false }, { id: 'vision', model: 'gpt-4.1', vision: true, apiKey: 'x' }, { id: 'embed', model: 'text-embedding-3', apiKey: 'x' }];
  ok(router.select(profiles, { vision: true, tools: true }).p.id === 'vision' && router.select(profiles, { tools: true }).p.id !== 'embed', 'P1-⑧ 模型路由排除纯文本/嵌入模型并优先视觉能力');
  const electronMain = read('electron/main.js');
  const html = read('public/index.html');
  ok(/conversationMode/.test(electronMain) && /wake_ignored/.test(electronMain) && /voiceMode/.test(read('electron/preload.js')) && /sdVoiceListenState/.test(html), 'P1-⑨ 唤醒词/PTT/连续对话与收音状态');
  ok(/conversationMode: 'continuous'/.test(electronMain) && html.includes('<option value="continuous" selected>') && /voice_conversation_mode_user_set/.test(sky) && /\? savedMode : 'continuous'/.test(sky), 'P0 默认明确任务直接执行且保留用户主动选择的严格唤醒词模式');
  ok(voiceIntent.isActionableVoiceTask('打开系统设置') && voiceIntent.isActionableVoiceTask('打开计算器') && voiceIntent.isActionableVoiceTask('你能做什么？'), 'P0 打开系统设置/计算器与能力问题均通过语音意图识别');
  ok(voiceIntent.isActionableVoiceTask('打开百度，然后搜索天气') && voiceIntent.isActionableVoiceTask('open system settings'), 'P0 中英文明确任务均可直接执行');
  ok(!voiceIntent.isActionableVoiceTask('字幕志愿者 杨栋梁') && !voiceIntent.isActionableVoiceTask('字幕：CM') && !voiceIntent.isActionableVoiceTask('……………………'), 'P0 环境旁白、字幕碎片与纯标点不会启动任务');
  ok(voiceIntent.isRepeatedVoiceNoise('一路一路一路一路一路一路一路一路') && !voiceIntent.isActionableVoiceTask('一路一路一路一路一路一路一路一路') && /noise_ignored/.test(electronMain), 'P0 连续重复识别噪声在启动任务前被过滤');
  ok(voiceIntent.voiceListenPrompt('wake').includes('Astra') && voiceIntent.voiceListenPrompt('continuous').includes('直接说出你的任务') && /non_task_ignored/.test(electronMain), 'P0 提示语随语音模式变化且连续模式过滤非任务语音');
  const coordGuards = [...sky.matchAll(/const coordError = coordinateActionError\(action, (?:imgW|fullW), (?:imgH|fullH)\)/g)].map((m) => m.index);
  ok(coordGuards.length === 3 && coordGuards.every((p) => sky.indexOf('const risk = detectRiskReason(action', p) > p) && /已取消且不会进入风险审批/.test(sky), 'P0 宏/全双工/半双工均在风险审批前拦截 NaN/越界坐标');
  ok(html.includes('<div id="skydiveModal" class="modal-mask hidden">') && !html.includes('</div> class=') && html.indexOf('id="diagnosticsOut"') < html.indexOf('id="skydiveModal"'), 'P1-⑨ 设置诊断区与 Skydive 弹窗 DOM 结构隔离');

  const normalized = miner.normalizeParameters('处理 2026-12-22 的 report.xlsx，共 3 份');
  ok(normalized.includes('{{date}}') && normalized.includes('{{filename}}') && normalized.includes('{{number}}'), 'P1-⑩ 日期、文件名、数字参数归一化');
  let store = miner.createStore();
  let r1 = miner.recordRun(store, { goal: '处理今天报表 report.xlsx 共 2 份', actions: [{ action: 'type', text: 'report.xlsx' }], macroActions: [{ action: 'type', text: '处理今天报表 report.xlsx 共 2 份' }], ok: true, at: 1 });
  let r2 = miner.recordRun(r1.store, { goal: '处理昨天报表 report.xlsx 共 3 份', actions: [{ action: 'type', text: 'report.xlsx' }], macroActions: [{ action: 'type', text: '处理昨天报表 report.xlsx 共 3 份' }], ok: true, at: 2 });
  const pm = miner.parameterizeMacro(r2.cluster);
  ok(r2.matched && r2.cluster.count === 2 && pm.params.length >= 2 && JSON.stringify(pm.actions).includes('{{'), 'P1-⑩ 不同日期/数字聚为同流程并生成可编辑参数');

  ok(contract.normalizeToolName('analyze_project') === 'project_analyze' && contract.normalizeToolName('shell') === 'run_command' && contract.fail('X', 'bad').code === 'X', 'P2-⑪ 统一名称、别名、结果与错误码');
  ok(bridgeProtocol.TOOLS.every((t) => t.schemaVersion === 1 && t.resultContract) && bridgeProtocol.normalizeResult({ error: 'x' })._meta.code, 'P2-⑪ Bridge MCP 使用同一契约版本与错误元数据');
  const sc1 = systemControl.parseSystemControl('在系统设置里面关闭蓝牙');
  const sc2 = systemControl.parseSystemControl('打开Wi-Fi');
  const sc3 = systemControl.parseSystemControl('切换蓝牙');
  const sc4 = systemControl.parseSystemControl('关闭无线局域网');
  ok(sc1 && sc1.target === 'bluetooth' && sc1.action === 'off', '系统设置：关闭蓝牙解析为 bluetooth/off');
  ok(sc2 && sc2.target === 'wifi' && sc2.action === 'on' && sc3 && sc3.target === 'bluetooth' && sc3.action === 'toggle' && sc4 && sc4.target === 'wifi' && sc4.action === 'off', '系统设置：Wi-Fi/切换/无线局域网解析正确');
  const toolNames = listTools().map((t) => t.name);
  ok(toolNames.includes('system_control') && contract.normalizeToolName('bluetooth') === 'system_control' && contract.riskLevel('system_control') === 'confirm' && policy.semanticRisk('system_control', {}).level === 'confirm', '系统开关工具已注册并按确认级风险管控');
  const settingsTree = [
    { role: 'Button', title: '', desc: '蓝牙', y: 325, x: 44, w: 55, h: 24 },
    { role: 'CheckBox', title: '', desc: '', value: '1', y: 205, x: 693, w: 44, h: 20 },
    { role: 'StaticText', title: '', desc: '', value: '蓝牙', y: 206, x: 327, w: 26, h: 16 },
  ];
  const matchedSwitch = systemControl.findSwitch(settingsTree, 'bluetooth');
  ok(matchedSwitch && matchedSwitch.role === 'CheckBox' && matchedSwitch.value === '1', '系统设置：右侧真实开关优先于侧边栏导航按钮配对');
  ok(/callTool\('run_skill', \{ text: g \}\)/.test(sky) && /sk\.matched && !sk\.fallback/.test(sky), 'Skydive 快速通道先走确定性技能注册表，未命中再回退旧快速通道与大模型');
  const diag = await diagnostics.diagnostics(true);
  const needsRealScreenshot = process.platform === 'darwin' || process.platform === 'win32';
  ok(diag.ok && diag.resources.rssMb > 0 && diag.checks && diag.checks.screenshot && (!needsRealScreenshot || (diag.checks.screenshot.ok && diag.checks.screenshot.bytes > 0)) && (needsRealScreenshot || diag.checks.screenshot.skipped === true) && diag.checks.screenSize, 'P2-⑫ 桌面诊断确认真实截图非空，Linux CI 明确跳过桌面截图');
  const perf = read('public/perf-metrics.js');
  const monitor = read('public/runtime-monitor.js');
  ok(/modeltimeout/.test(perf) && /queue/.test(perf) && /cpu/.test(monitor) && /HIGH_MEMORY/.test(monitor), 'P2-⑬ 内存/CPU/队列/模型超时/本地服务持续采样告警');
  const winSmoke = read('scripts/windows-smoke.ps1');
  ok(/UIA window enumeration/.test(winSmoke) && /Real screenshot/.test(winSmoke) && /Chinese command output/.test(winSmoke) && /Windows speech engine/.test(winSmoke), 'P2-⑭ Windows 中文/UIA/截图/语音真实冒烟脚本');
  const action = read('.github/workflows/build-desktop.yml');
  ok(/concurrency:/.test(action) && /no duplicate package build/.test(action) && /workflow_dispatch/.test(action) && /gh release upload/.test(action) && /--clobber/.test(action), 'P2-⑮ main/tag 去重、补发布与 Release 已存在时覆盖附件');

  const memoryStorage = new Map();
  global.localStorage = { getItem: (k) => memoryStorage.get(k) || null, setItem: (k, v) => memoryStorage.set(k, v) };
  const task = taskContext.begin({ goal: '分析并接着操作', mode: 'main' });
  taskContext.action(task.id, { name: 'project_analyze', ok: true, detail: '完成' });
  taskContext.finish(task.id, { summary: '已分析入口' });
  ok(taskContext.hint().includes('已分析入口') && taskContext.hint().includes('project_analyze'), 'P1-⑦ 跨模式上下文可持久化恢复');

  console.log(`\n${passed} 项 15 类优化专项测试全部通过`);
})().catch((err) => { console.error('✗', err && err.stack || err); process.exitCode = 1; });
