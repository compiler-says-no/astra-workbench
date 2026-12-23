// Windows 屏幕助手（编译版）静态断言：
// 企业受管 Windows 的 PowerShell 受限语言模式（Constrained Language Mode）禁 Add-Type，
// 截图/鼠标/键盘等屏幕操作全部失败。screen.js 必须优先 spawn 编译版 astra-win-helper.exe
// （src/win-helper.cs，构建时随包编译），无助手时回退 PowerShell。
'use strict';
const fs = require('fs');
const path = require('path');

let passed = 0;
function ok(cond, msg) {
  if (!cond) { console.error('✗ ' + msg); process.exitCode = 1; process.exit(1); }
  passed++;
  console.log('✓ ' + msg);
}

const cs = fs.readFileSync(path.join(__dirname, '..', 'src', 'win-helper.cs'), 'utf8');
const screen = fs.readFileSync(path.join(__dirname, '..', 'src', 'screen.js'), 'utf8');
const build = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'build-desktop.js'), 'utf8');

// ---- win-helper.cs：子命令覆盖 ----
for (const cmd of ['screenshot', 'click', 'move', 'position', 'drag', 'type', 'keys', 'scroll', 'clipread', 'clipwrite', 'winshow', 'wintile', 'ping']) {
  ok(new RegExp('case "' + cmd + '"').test(cs), '助手子命令 ' + cmd + ' 存在');
}
ok(/CopyFromScreen/.test(cs), '截图用 CopyFromScreen');
ok(/SendKeys\.SendWait/.test(cs), '键盘输入用 SendKeys');
ok(/mouse_event/.test(cs), '鼠标事件用 mouse_event');
ok(/ShowWindow/.test(cs) && /MoveWindow/.test(cs), '窗口状态/并排用 ShowWindow + MoveWindow');
ok(/Clipboard\.SetText/.test(cs) && /Clipboard\.GetText/.test(cs), '剪贴板读写用 Clipboard');
ok(/\[STAThread\]/.test(cs), 'Main 标记 STAThread（Clipboard 需要 STA）');
ok(/SetProcessDPIAware/.test(cs), 'DPI aware 处理');
ok(/JsonEsc/.test(cs), 'JSON 转义函数存在');
ok(!/powershell\.exe|Process\.Start\(/i.test(cs), 'C# 助手不 spawn PowerShell（原生执行，不受限语言模式约束）');
ok(/ASTRA_TEXT/.test(cs) && /ASTRA_KEYS/.test(cs), '文本输入走环境变量（避开命令行引号/编码）');
ok(/UTF8Encoding\(false\)/.test(cs), '输出 UTF-8 无 BOM');

// ---- screen.js：助手优先路由 + PS 回退保留 ----
ok(/function findWinHelper/.test(screen) && /astra-win-helper\.exe/.test(screen), 'screen.js 解析助手路径');
ok(/function winHelper\(/.test(screen), 'screen.js 有 winHelper 执行器');
for (const [cmd, label] of [
  ['screenshot', '截图'], ['click', '点击'], ['drag', '拖拽'], ['type', '输入文字'],
  ['keys', '按键'], ['scroll', '滚动'], ['move', '鼠标移动'], ['position', '鼠标位置'],
  ['clipread', '读剪贴板'], ['clipwrite', '写剪贴板'], ['winshow', '窗口状态'], ['wintile', '窗口并排'],
]) {
  ok(new RegExp("winHelper\\('" + cmd + "'").test(screen), label + '走助手优先路由');
}
ok(/psRun\(script/.test(screen) && /Add-Type/.test(screen), 'PowerShell 回退路径保留');
ok(/winHelperPathCache/.test(screen), '助手路径有缓存');
ok(/parseHelperJson/.test(screen), '助手 JSON 解析容错');

// ---- build-desktop.js：编译步骤 ----
ok(/function buildWinScreenHelper/.test(build), '构建脚本有屏幕助手编译函数');
ok(/win-helper\.cs/.test(build) && /astra-win-helper\.exe/.test(build), '编译 win-helper.cs → astra-win-helper.exe');
ok(/System\.Windows\.Forms\.dll/.test(build) && /System\.Drawing\.dll/.test(build), '引用 Forms/Drawing 程序集');
ok(/buildWinScreenHelper\(\)/.test(build), 'buildWin 调用屏幕助手编译');

// ---- status/apps 子命令（Bridge 状态探测，绕开受限 PS）----
ok(/case "status": return Status\(\)/.test(cs) && /case "apps": return Apps\(\)/.test(cs), 'C# 助手有 status/apps 子命令');
ok(/Screen\.AllScreens/.test(cs) && /GetForegroundWindow/.test(cs) && /GetWindowThreadProcessId/.test(cs), 'status 子命令枚举屏幕与前台窗口');
ok(/MainWindowHandle/.test(cs) && /IsWindowVisible/.test(cs), 'apps 子命令枚举可见顶层窗口');

// ---- 统一去 PowerShell 化：win-helper 子命令全覆盖 ----
for (const [cmd, pat] of [
  ['winlist', /static string WinList\(\)/],
  ['ptt', /static string Ptt\(\)/],
  ['record', /static string Record\(\)/],
  ['switchapp', /static string SwitchApp\(/],
  ['keyvk', /static string KeyVk\(/],
  ['theme', /static string Theme\(/],
  ['themestatus', /static string ThemeStatus\(\)/],
  ['movehwnd', /static string MoveHwnd\(/],
  ['showhwnd', /static string ShowHwnd\(/],
  ['readtext', /static string UiaReadText\(\)/],
  ['tabs', /static string UiaTabs\(/],
]) {
  ok(pat.test(cs) && new RegExp('case "' + cmd + '"').test(cs), 'C# 助手有 ' + cmd + ' 子命令');
}
ok(/using System\.Windows\.Automation/.test(cs) && /AutomationElement\.FromHandle/.test(cs), 'readtext/tabs 用原生 UIA（不再依赖 PS Add-Type）');
ok(/using Microsoft\.Win32/.test(cs) && /Registry\.CurrentUser/.test(cs), 'theme/themestatus 用原生注册表 API');
ok(/GetAsyncKeyState/.test(cs) && /ptt-down/.test(cs) && /window_switch/.test(cs), 'ptt/record 事件协议与 ps1 版一致');

// ---- bridge/lib/engine.js：助手优先 + /health 快速缓存 ----
const engineSrc = fs.readFileSync(path.join(__dirname, '..', 'bridge', 'lib', 'engine.js'), 'utf8');
ok(/function runWinHelper/.test(engineSrc) && /findWinHelper/.test(engineSrc), 'engine.js 有编译助手执行器');
ok(/runWinHelper\(\['status'\]/.test(engineSrc) && /runWinUia\(\['--status'\]/.test(engineSrc), 'Windows status 助手优先 + UIA 回退');
ok(/runWinHelper\(\['apps'\]/.test(engineSrc), 'Windows listApps 助手优先');
ok(/async function statusFast/.test(engineSrc) && /STATUS_TTL/.test(engineSrc) && /statusFast,/.test(engineSrc), 'engine.js 有 statusFast 缓存并导出');
const httpSrc = fs.readFileSync(path.join(__dirname, '..', 'bridge', 'lib', 'http-server.js'), 'utf8');
ok(/await statusFast\(\)/.test(httpSrc), '/health 用 statusFast 秒回（不再同步等状态探测）');

// ---- 全仓去 PowerShell 化：调用方路由检查 ----
const rd = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
ok(/runWinHelper\(\['movehwnd'/.test(engineSrc) && /runWinHelper\(\['showhwnd'/.test(engineSrc), 'Bridge 窗口移动/状态走编译助手');
ok(/runWinHelper\(\['clipread'/.test(engineSrc) && /runWinHelper\(\['clipwrite'/.test(engineSrc), 'Bridge 剪贴板读写走编译助手（不再用 Get/Set-Clipboard）');
const screenSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'screen.js'), 'utf8');
ok(/winHelper\('readtext'/.test(screenSrc) && /winHelper\('tabs'/.test(screenSrc), '浏览器文本读取/标签页操作走编译助手（PS 仅回退）');
ok(/winHelper\('status'/.test(screenSrc), 'screenSize 走编译助手');
const toolsSrc = rd('src/tools.js');
ok(/astra-win-helper\.exe/.test(toolsSrc) && /\['apps'\]/.test(toolsSrc), 'tools.js 进程列表走编译助手');
const mainSrc = rd('electron/main.js');
ok(/\['winlist'\]/.test(mainSrc) && /\['ptt'\]/.test(mainSrc) && /\['record'\]/.test(mainSrc), 'electron 主进程 winlist/ptt/record 走编译助手（ps1 仅回退）');
const utilSrc = rd('src/skills/util.js');
ok(/async function winHelper/.test(utilSrc) && /winHelper,/.test(utilSrc), 'skills 层有统一 winHelper 入口');
for (const f of ['src/skills/apps.js', 'src/skills/media.js', 'src/skills/system.js']) {
  ok(/winHelper\(/.test(rd(f)), f + ' 的 Win32 操作走编译助手');
}
ok(!/rundll32.*ps\(/.test(rd('src/skills/system.js')), '锁屏/睡眠直接 rundll32（不再经 PowerShell）');
ok(/winHelper\('switchapp'/.test(rd('src/skills/apps.js')) && /winHelper\('keyvk'/.test(rd('src/skills/media.js')) && /winHelper\('keyvk'/.test(rd('src/skills/system.js')), '应用切换/媒体键/音量键走编译助手');
ok(/UIAutomationClient\.dll/.test(rd('scripts/build-desktop.js')), '构建脚本给 helper 编译加 UIA 程序集引用');

console.log('\nWindows 屏幕助手测试全部通过（' + passed + ' 项）');
