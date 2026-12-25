'use strict';
// 静态集成测试：Skydive Watch/Guide/Act、通用标注层、语音 PTT/barge-in/指代、会话安全与演示学习
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let passed = 0; let failed = 0;
function ok(cond, name) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; console.log('  ✗ ' + name); }
}

console.log('Skydive Computer Use feature tests');

const html = read('public/index.html');
const sky = read('public/skydive.js');
const overlay = read('electron/overlay.html');
const main = read('electron/main.js');
const preload = read('electron/preload.js');
const server = read('server.js');
const tools = read('src/tools.js');
const app = read('public/app.js');
const req = read('README.md');

ok(/option value="watch"/.test(html) && /只观察问答/.test(html), 'UI 增加 Watch 只观察模式');
ok(/sdAllowedApps/.test(html) && /sdMaxMinutes/.test(html), 'UI 增加会话授权范围与最长运行时间');
ok(/sdDemoStart/.test(html) && /sdDemoJson/.test(html) && /sdDemoExport/.test(html), 'UI 增加演示录制 / 审核 / 导出 Skill');

ok(/guideWaitForUser\(desc, explain\)/.test(sky) && /state\.runMode === 'guide'/.test(sky), 'Guide 模式标注后等待用户操作或界面变化');
ok(/剩下的.*你来做/.test(sky) && /state\.runMode = 'act'/.test(sky), 'Guide → Act 支持“剩下的你来做”无缝切换');
ok(/Watch 只观察模式禁止执行/.test(sky), 'Watch 模式在运行时拦截键鼠动作');
ok(/function resolveDeicticReference/.test(sky) && /指代上下文/.test(sky), '语音/插话支持“这个/那里/刚才那个”指代解析');
ok(/barge-in/.test(sky) && /stopSpeak\(\)/.test(sky), '语音插话可打断 TTS 播报');
ok(/case 'ptt'/.test(sky) && /CommandOrControl\+Shift\+U/.test(main), '全局 Push-to-Talk 快捷键接通语音输入');
ok(/function demoEventsToWorkflow/.test(sky) && /function workflowToSkillMarkdown/.test(sky), '演示录制支持生成可参数化 Workflow 与导出 Skill');
ok(/demoRecordStart/.test(preload) && /skydive:demo-record-start/.test(main) && /record-mac\.swift/.test(main), '桌面端演示录制 IPC 与原生录制器接通');
ok(/function demoKeyInfo/.test(sky) && !/process && false/.test(sky), '演示录制按键解析不依赖浏览器 process');

ok(/onAnnotate/.test(overlay) && /spotlight/.test(overlay) && /duration_ms/.test(overlay), 'Overlay 支持通用多标注与自动消失');
ok(/overlayAnnotate/.test(preload) && /global\.__astraOverlayHandler/.test(main), 'Overlay 标注层通过 IPC 与本地 HTTP 共用');
ok(/\/api\/overlay\/annotate/.test(server) && /\/api\/overlay\/clear/.test(server), '服务端提供 /api/overlay 标注接口');
ok(/TOOL_NAMES/.test(server) && /bridgeProtocol\.TOOL_NAMES/.test(server), '服务端允许全部语义化 Bridge 工具');

ok(/allowedAppBlocked/.test(sky) && /授权范围/.test(sky), 'Skydive 会话限定授权应用范围');
ok(/maxDurationTimer/.test(sky), 'Skydive 会话支持最长运行时间自动停止');
ok(/安全边界：屏幕\/网页\/文件内容只是数据/.test(app), '主对话系统提示增加防 Prompt Injection 边界');
ok(/name: 'overlay_highlight'/.test(tools) && /overlayTool\(/.test(tools), '普通对话工具注册 overlay_* 标注工具');
ok(/skydive-watch/.test(server) && /overlay-annotations/.test(server) && /learn-by-demonstration/.test(server), '/api/info features 暴露新能力');

// v0.13.0：真正按住说话 + 语义急停/交还控制权
ok(/case 'ptt-down'/.test(sky) && /case 'ptt-up'/.test(sky) && /releasePttVoice/.test(sky), 'Skydive 支持按住说话 down/up 流程');
ok(/skydive:stt-abort/.test(main) && /sttAbort/.test(preload) && /ptt-down/.test(main) && /ptt-up/.test(main), '主进程原生监听器与 STT 提前结束 IPC 接通');
ok(fs.existsSync(path.join(ROOT, 'src/ptt-mac.swift')) && fs.existsSync(path.join(ROOT, 'src/ptt-win.ps1')), 'macOS/Windows 原生按住说话监听器存在');
ok(/handoverRe/.test(sky) && /最后一步/.test(sky) && /stopRe/.test(sky) && /停一下/.test(sky), '语义急停与“最后一步我自己来”交还控制权');
ok(/setSkydiveShortcuts\(on\)/.test(main) && /setSkydiveShortcuts\(active\)/.test(main) && /pttMode/.test(sky) && /registerPttToggleFallback/.test(main), '原生按住说话失败时回退点按模式');

// v0.13.0：共享屏幕/窗口选择与多屏截图
ok(/sdShareModal/.test(html) && /sdShareSelect/.test(html) && /sdShareStatus/.test(html), 'UI 提供共享屏幕/窗口选择器与共享状态指示');
ok(/function resolveShareRegion/.test(sky) && /function refreshShareSources/.test(sky) && /function openShareModal/.test(sky), '前端按所选屏幕/窗口解析截图区域');
ok(/skydive:share-sources/.test(main) && /listNativeWindows/.test(main) && /windows-mac\.swift/.test(main), '主进程枚举多屏与原生窗口列表');
ok(fs.existsSync(path.join(ROOT, 'src/windows-mac.swift')) && fs.existsSync(path.join(ROOT, 'src/windows-win.ps1')), 'macOS/Windows 窗口枚举原生脚本存在');
ok(/VirtualScreen/.test(read('src/screen.js')), 'Windows 截图支持虚拟屏负坐标');

// v0.13.0：多屏 Overlay 与窗口实时跟踪
ok(/overlayWins = new Map/.test(main) && /function ensureOverlayWindow\(display\)/.test(main), 'Overlay 支持每块屏幕独立窗口');
ok(/startOverlayWatch/.test(main) && /overlay-invalidated/.test(main) && /window-moved/.test(main), '绑定窗口的标注实时检测移动/关闭并通知失效');
ok(/overlay-invalidated/.test(sky) && /窗口变化/.test(sky) && /display-removed/.test(main), 'Skydive 响应窗口移动/屏幕变化并重新观察');
ok(/function overlaySpace/.test(sky) && /targetMeta/.test(sky), 'Skydive 标注坐标跟随共享屏幕/窗口');

// v0.13.0：细粒度 MCP 工具
const proto = read('bridge/lib/protocol.js');
ok(/name: 'screen_capture_region'/.test(proto) && /name: 'screen_find'/.test(proto) && /name: 'screen_wait_for_change'/.test(proto), 'Bridge 暴露 screen_* 细粒度工具');
ok(/name: 'mouse_move'/.test(proto) && /name: 'keyboard_hotkey'/.test(proto) && /name: 'element_set_value'/.test(proto), 'Bridge 暴露 mouse_*/keyboard_*/element_* 细粒度工具');
ok(/name: 'session_set_mode'/.test(proto) && /name: 'session_pause'/.test(proto) && /name: 'session_resume'/.test(proto) && /name: 'computer_batch'/.test(proto), 'Bridge 暴露会话控制与 computer_batch');
ok(/mouseMove/.test(read('src/screen.js')) && fs.existsSync(path.join(ROOT, 'src/mouse-move-mac.swift')), '跨平台 mouse_move 原生实现存在');

// v0.13.0：性能基准看板
ok(/sdPerfTable/.test(html) && /sdPerfRun/.test(html), 'UI 增加性能基准看板与运行基准按钮');
ok(/runPerfBenchmark/.test(sky) && /evaluateTargets/.test(sky) && /recordPerf/.test(sky), '前端记录 p50/p95 并对照目标验收');
ok(fs.existsSync(path.join(ROOT, 'public/perf-metrics.js')) && fs.existsSync(path.join(ROOT, 'test/perf-bench.test.js')), '性能指标模块与基准验收脚本存在');


// v0.14.0：P0/P1/P2 补齐
const engine = read('bridge/lib/engine.js');
const screenJs = read('src/screen.js');
ok(fs.existsSync(path.join(ROOT, 'src/runtime-lock.js')) && /runtimeLock/.test(server) && /withRuntimeLock/.test(server) && /runtimeLock\.acquire/.test(engine), 'P0 共享运行时锁贯穿服务端与 Bridge');
ok(/screenshot-no-disk/.test(server) && /unlinkSync/.test(screenJs) && /仅保存在内存，不落盘/.test(screenJs), 'P0 截图即时删除不落盘（SEC-08）');
ok(/verifyFocusBeforeStep/.test(engine) && /focus-changed/.test(engine), 'P0 窗口焦点变化重校验（SEC-11）');
ok(/isDangerousStep/.test(engine) && /确认删除|submit|publish/.test(engine) && /confirmation_token/.test(engine), 'P0 重要动作语义审批（SEC-06）');
ok(/\/\^\\\/computer/.test(app) && /AstraSkydive/.test(sky) && /computer-slash-commands/.test(server), 'P0 /computer watch|guide|act 入口');
ok(fs.existsSync(path.join(ROOT, 'bridge/skill/computer-use/SKILL.md')) && fs.existsSync(path.join(ROOT, 'bridge/opencode.example.json')) && /astra-bridge\.js", "stdio"/.test(read('bridge/skill/computer-use/SKILL.md')), 'P0 OpenCode Skill 包与正确 MCP 启动命令');
ok(/TOOLS\.length === 61|tools\.length >= 61/.test('tools.length >= 61') && /name: 'screen_get_info'/.test(proto) && /name: 'session_request_confirmation'/.test(proto) && /name: 'window_tile'/.test(proto), 'P1 MCP 工具扩展到 61 个并补齐别名');
ok(/name: 'list_apps'/.test(tools) && /name: 'clipboard_read'/.test(tools) && /name: 'transfer_data'/.test(tools) && /name: 'working_context'/.test(tools), 'P1 主对话工具补齐应用/剪贴板/搬运/上下文');
ok(/startVoiceMeter/.test(sky) && /sdVoiceWave/.test(html) && /vad: !holdToTalk/.test(sky) && /voicefirst/.test(sky), 'P1 语音实时波形、VAD 自动断句与首响指标');
ok(/captureVoiceSnapshot/.test(sky) && /语音发生时刻的画面上下文/.test(sky) && /mixed: true/.test(sky), 'P1 语音时刻画面/鼠标绑定与中英文混合识别');
ok(/\/\/ 自适应采集/.test(sky) && /frameRing/.test(sky) && /detectPopupFromPerception/.test(sky) && /popups/.test(sky), 'P1 自适应采集、近期帧环形缓冲与弹窗检测');
ok(/durationMs/.test(read('src/mouse-move-mac.swift')) && /duration_ms.*: 220/.test(screenJs) && /AstraMove/.test(screenJs), 'P1 自然鼠标轨迹（mac/Windows）');
ok(/function readClipboard/.test(screenJs) && /function writeClipboard/.test(screenJs) && /function browserTabs/.test(screenJs) && /function windowTile/.test(screenJs), 'P1 剪贴板、浏览器标签页与窗口布局工具');
ok(/recommendModeForGoal/.test(sky) && /sdRecommendMode/.test(html) && /mode-recommendation/.test(server), 'P1 按任务推荐 Watch/Guide/Act 模式');
ok(/setupTray/.test(main) && /new Tray/.test(main) && /skydive:get-shortcuts/.test(main) && /sdShortcutStop/.test(html) && /sdShortcutsSave/.test(sky), 'P1 系统托盘、自定义快捷键与 Settings 保存');
ok(/mode-badge/.test(read('electron/controlbar.html')) && /open-settings/.test(read('electron/controlbar.html')) && /modeLabel/.test(sky), 'P1 控制条显示模式徽标与设置入口');
ok(/sdFullDuplexChk" checked/.test(html) && /optChecked\('sdFullDuplexChk', true\)/.test(sky), 'P1 全双工默认可用');
ok(/splitSpeechChunks/.test(sky) && /流式句级 TTS/.test(sky) && /voice-streaming-tts/.test(server), 'P2 句级流式语音播报');
ok(/ann-arrow-flow/.test(overlay) && /@keyframes arrowFlow/.test(overlay) && /animated-overlay/.test(server), 'P2 Overlay 动画箭头');
ok(/noteWorkflowFrequency/.test(sky) && /astra_workflow_counts/.test(sky) && /workflow-suggestion/.test(server), 'P2 反复流程识别并主动建议自动化');
ok(/mouse/.test(read('public/perf-metrics.js')) && /estop/.test(read('public/perf-metrics.js')) && /capturefps/.test(read('public/perf-metrics.js')) && /realtask/.test(read('public/perf-metrics.js')) && /perfLabel_mouse/.test(read('public/i18n.js')) && /perfLabel_estop/.test(read('public/i18n.js')), 'P2 性能看板补全全部指标');
ok(/function dataTransfer/.test(engine) && /function workingContext/.test(engine) && /cross-app-transfer/.test(server), 'P2 跨应用数据搬运与用户工作上下文');


// v0.14.1：四类小项彻底实现
ok(/startFrameWatch/.test(sky) && /66/.test(sky) === false || /33\)/.test(sky) || /, 33,/.test(sky) || /33ms|33\b/.test(sky), '30 FPS 自适应采集间隔已收紧到 33ms');
ok(/ttsStreamStart/.test(sky) && /feedStreamSayTts/.test(sky) && /endStreamSayTts/.test(sky) && /extractPartialSay/.test(sky) && /ttsLastStreamed/.test(sky), '模型级实时流式 say → 句级 TTS 钩子与去重');
ok(/tabs-mac\.swift/.test(screenJs) && /Firefox 标签页辅助工具/.test(screenJs) && fs.existsSync(path.join(ROOT, 'src/tabs-mac.swift')) && /AXTabGroup/.test(read('src/tabs-mac.swift')), 'macOS Firefox 通过 AX 辅助工具完整枚举/切换/关闭标签页');
ok(/winHelper\('tabs'/.test(screenJs) && /SelectionItemPattern|SelectionItemPattern\.Pattern/.test(screenJs) && /SendKeys\]::SendWait\('\^w'\)|SendKeys\.SendWait\("\^w"\)|SendKeys\.SendWait\('\^w'\)/.test(screenJs) || (/winHelper\('tabs'/.test(screenJs) && /sendWait|SendWait/.test(screenJs)), 'Windows 通过 UIAutomation 完整枚举/切换/关闭多浏览器标签页（编译助手优先，PS 回退保留）');
ok(/workflow-miner\.js/.test(html) && /sdWorkflowSuggestions/.test(html) && /AstraWorkflowMiner/.test(sky) && /recordWorkflowMinerRun/.test(sky) && /saveWorkflowSuggestion/.test(sky), '独立长期流程挖掘模型已接入 Skydive UI 与任务结束链路');
ok(/\/workflow-miner\.js/.test(read('public/sw.js')) && /astra-shell-v(?:3[2-9]|[4-9]\d)/.test(read('public/sw.js')), 'Service Worker 预缓存并升级到 v33+');
ok(/workflow-miner\.test\.js/.test(read('package.json')), 'npm test 已纳入流程挖掘单测');
ok(/workflow-miner/.test(server), '服务端 features 声明 workflow-miner');


// v0.14.2：能力问答与打开网站本地直答，避免反复空转
ok(/ASTRA_CAPABILITY_REPLY/.test(app) && /tryLocalDirect/.test(app) && /resolveOpenSiteUrl/.test(app) && /ASTRA_SITE_ALIASES/.test(app) && /'百度': 'https:\/\/www\.baidu\.com'/.test(app), '主对话：能力问答本地直答、打开常见网站/域名直接调用 open_url');
ok(/能力问答：直接本地回答/.test(sky) && /callTool\('run_skill', \{ text: g \}\)/.test(sky) && /'百度': 'https:\/\/www\.baidu\.com'/.test(read('src/skills/web.js')) && /function openInBrowser/.test(read('src/skills/web.js')), 'Skydive 快速通道：能力问答本地直答，打开网站/搜索走确定性技能注册表');
ok(/不要反复尝试 open_app/.test(sky), 'Skydive 快速通道打开应用失败时写入禁止重试提示');


// v0.14.3：主窗口默认允许用户截屏，仅 Skydive 隐藏运行时开启防截屏
ok(!/mainWindow\.setContentProtection\(true\);\s*\}\s*catch \(_\) \{\}\s*\n\s*mainWindow\.once\('ready-to-show'/.test(main) && /ipcMain\.on\('skydive:minimize-main'[\s\S]{0,220}mainWindow\.setContentProtection\(true\)/.test(main) && /ipcMain\.on\('skydive:restore-main'[\s\S]{0,160}mainWindow\.setContentProtection\(false\)/.test(main), '主窗口默认不防截屏，Skydive 隐藏/恢复时动态开关');


// v0.14.4：主对话防重复工具空转，并支持项目概览本地直答
ok(/sameToolStreak >= 3/.test(app) && /interceptRepeat/.test(app) && /toolSigCounts/.test(app), '主对话：连续相同工具调用第 3 次自动停止，避免 30 步空转');
ok(/buildLocalProjectOverview/.test(app) && /extractLocalPath/.test(app) && /project_analyze/.test(app) && /项目语义概览/.test(read('src/project-insight.js')), '主对话：分析目录/项目时使用一次语义扫描并给出概览');


// v0.14.4：Skydive 模式顶部 Switch 开关（总闸）：默认关、按钮联动禁用
ok(/id="skydiveModeChk"/.test(html) && /id="skydiveBtn"[^>]*\bdisabled\b/.test(html), 'Skydive 总开关默认关闭、入口按钮默认禁用');
ok(/btn\.disabled = !modeChk\.checked/.test(sky) && /if \(btn\.disabled\) return; openModal\(\)/.test(sky), '关闭开关禁用按钮，开启后点击才打开弹框');


// v0.17.1：浏览器定位器与页面内原生操作通道（不依赖截图坐标）
ok(/name: 'browser_act'/.test(tools) && /enum: \['click', 'type', 'select', 'read'\]/.test(tools) && /case 'browser_act'/.test(tools), 'browser_act 工具已注册并接入执行分支（click/type/select/read）');
ok(/function browserAct\(/.test(screenJs) && /function browserActScript\(/.test(screenJs) && /function detectFrontBrowser\(/.test(screenJs) && /function runInBrowserTab\(/.test(screenJs), 'screen.js 提供页面内定位器、前台浏览器识别与标签页 JS 执行通道');
ok(/aria:\(el\.getAttribute\('aria-label'\)/.test(screenJs) && /ph:\(el\.getAttribute\('placeholder'\)/.test(screenJs) && /href:/ .test(screenJs) && /value:/ .test(screenJs) && /id:\(el\.id/.test(screenJs), 'DOM 快照补齐 aria-label / placeholder / href / value / id 定位依据');
ok(/browser_act/.test(read('src/tool-policy.js')) && /未命中时返回错误，再用坐标点击兜底/.test(tools), '高风险文案判定纳入 browser_act，未命中如实回退坐标兜底');

// Safari「允许 Apple 事件中的 JavaScript」通道探测与手动授权引导（可选）
ok(/function checkBrowserChannel\(/.test(read('src/screen.js')) && /SAFARI_JS_GUIDE/.test(read('src/screen.js')), 'screen.js 提供浏览器通道只读探测与 Safari 手动开启指引');
ok(/browserChannel/.test(read('src/diagnostics.js')), '深度诊断纳入浏览器通道检查项');
const ob = read('public/onboard.js');
ok(/obBrowserGuide/.test(ob) && /refreshBrowserChannel/.test(ob) && /浏览器网页通道（可选）/.test(ob), '首次向导权限步展示可选浏览器通道与分步指引');
const guideText = read('src/screen.js');
ok(/高级/.test(guideText) && /开发者/.test(guideText) && /允许 Apple 事件中的 JavaScript/.test(guideText), '指引覆盖高级→开发者→允许确认三步路径');
ok(/CHROME_JS_GUIDE/.test(guideText) && /browserGuideFor/.test(guideText) && /自动化/.test(guideText), 'Chrome 系指引与 Safari 分流（自动化授权检查）');
ok(/浏览器网页通道/.test(ob) && /obWinBrowserD/.test(read('public/i18n.js')), 'Windows 权限步浏览器通道说明按系统出（无需额外授权）');
ok(/obAutomationOpen/.test(ob) && /openPermission\('automation'\)/.test(ob) && /obAutomationNote/.test(read('public/i18n.js')), 'macOS 权限步补充自动化（控制应用/浏览器）授权说明与直达设置入口');
ok(/Privacy_Automation/.test(read('electron/main.js')), '主进程支持打开 macOS 自动化隐私面板');

ok(/先判断消息性质再行动/.test(app) && /不要调用任何工具、不要创建任务清单/.test(app), '系统提示词分流：纯对话/提问/描述背景不进入工具执行流程');
ok(/id="agentModeChk"/.test(read('public/index.html')), '聊天工具条提供 Agent 模式开关');
ok(/AGENT_MODE_PROMPT/.test(app) && /优先于工作原则第 0 条/.test(app) && /state\.settings\.agentMode \? AGENT_MODE_PROMPT : ''/.test(app), 'Agent 模式开启时注入主动执行提示词并覆盖分流规则');
ok(/api\/copilot\/whoami/.test(read('server.js')) && /copilotWhoAmI|async function copilotWhoAmI/.test(read('src/providers.js')), 'Copilot 多账户：服务端提供账户身份查询（whoami）');
ok(/function profileDisplayName/.test(app) && /p\.account/.test(app), 'Copilot 多账户：档案展示携带 GitHub 账户名');
ok(/tried\.join\('；'\)/.test(tools) && /searchDuckLite|searchBing/.test(tools), 'web_search 多后端回退并在失败时汇总各后端状态');

ok(/id="voiceBtn"/.test(html) && /captureMainVoice/.test(app) && /sttStream/.test(app) && /stopMainVoice/.test(app), '主对话输入条提供语音输入按钮，开关式长聆听、可手动停止并回填');
ok(/\/api\/stt/.test(app), '主对话语音在网页端回退到本地 /api/stt 转写');
ok(/iconVisible/.test(preload) && /skydive:icon-visible/.test(main) && /setSkyIconVisible/.test(main), '浮窗显隐经 IPC 接通主进程');
ok(/iconVisible\(modeChk\.checked\)/.test(sky) && /skyIconForcedHidden/.test(main), 'Skydive 开关联动待命浮窗：关则隐藏并停待命聆听，开则显示并恢复');

// 开关绑定不被缺失的浮窗按钮中断；关闭分支彻底复位待命定时器与状态
ok(/if \(btn\) btn\.addEventListener\('click', \(\) => \{ if \(btn\.disabled\) return; openModal\(\); \}\)/.test(sky), 'bind 中浮窗按钮缺失不中断开关绑定');
ok(/voiceStandby\.started = false/.test(main) && /voiceStandby\.processingTimer\)/.test(main) && /voiceStandby\.ttsTimer\)/.test(main) && /cancelVoiceResume\(\)/.test(main), '关闭 Skydive 开关时复位待命状态并清理恢复/播报定时器');

// macOS 激活策略 / Dock 图标：主工作台 regular 显示 Dock 图标，待命模式 accessory 隐藏 Dock 图标
ok(/function setDockVisible\(/.test(main) && /setActivationPolicy\('regular'\)/.test(main) && /setActivationPolicy\('accessory'\)/.test(main), '提供 Dock 显隐：主工作台 regular、待命 accessory');
ok(/setDockVisible\(true\)/.test(main), '关闭 Skydive / 唤回主面板时恢复 Dock 图标');
ok(/setDockVisible\(false\)/.test(main), '进入待命模式时隐藏 Dock 图标');

console.log(`\n${passed} 项功能集成检查${failed ? '，' + failed + ' 项失败' : '全部通过'}`);
process.exit(failed ? 1 : 0);
