'use strict';

/**
 * 应用类确定性技能：打开应用、退出应用。
 * 只处理单条明确指令（「打开计算器」「退出微信」），带「然后/输入/搜索」等复合指令不接管，交给后续通道。
 */

const screen = require('../screen');
const { IS_MAC, IS_WIN, run, osa, ps, sleep, winHelper } = require('./util');

const REJECT_NAME = /(然后|并且|并再|并且还|再|输入|键入|打字|搜索|点击|网站|网页|网址|链接|文件|文件夹|目录|窗口|标签|页面|屏幕|电脑|音量|声音|静音|蓝牙|wi-?fi|wifi|无线|模式|外观|主题|进程)/i;
const NEVER_QUIT = /astra|electron|workbench|工作台|finder|访达|dock|loginwindow|windowserver|systemuiserver|explorer\.exe/i;

// AppleScript 可用的进程名（中文应用在系统进程列表里通常是英文名）
const QUIT_ALIASES = {
  '微信': 'WeChat', '企业微信': 'WeCom', '飞书': 'Lark', '网易云音乐': 'NetEaseMusic', '钉钉': 'DingTalk',
  '百度网盘': 'BaiduNetdisk', '音乐': 'Music', '备忘录': 'Notes', '日历': 'Calendar', '邮件': 'Mail',
  '提醒事项': 'Reminders', '地图': 'Maps', '照片': 'Photos', '计算器': 'Calculator', '终端': 'Terminal',
  '表情符号': 'Emoji', '系统设置': 'System Settings', '系统偏好设置': 'System Settings', '访达': 'Finder',
};

function cleanAppName(raw) {
  return String(raw || '').trim().replace(/^["'“”‘’「」]+|["'“”‘’「」]+$/g, '').replace(/\s*(?:应用|软件|程序)$/g, '').trim();
}

function matchAppOpen(text) {
  const m = text.match(/^(?:请|帮我|帮忙|麻烦|给我)?\s*(?:打开|启动|开启|运行|launch|open)\s*(?:一下)?\s*([A-Za-z\u4e00-\u9fa5][A-Za-z0-9\u4e00-\u9fa5 ._-]{0,24})\s*(?:应用|软件|程序)?\s*(?:吧|呗)?[。！!]?$/i);
  if (!m || !m[1]) return null;
  const name = cleanAppName(m[1]);
  if (!name || name.length > 30) return null;
  if (REJECT_NAME.test(name)) return null;
  return { name: name === '设置' ? '系统设置' : name };
}

const appOpenSkill = {
  name: 'app.open',
  title: '打开应用',
  description: '按应用名/别名打开本机应用（计算器、系统设置、Safari、微信等），不依赖 Spotlight 或开始菜单',
  platforms: ['darwin', 'win32'],
  risk: 'confirm',
  priority: 70,
  match: matchAppOpen,
  async run(params) {
    const r = await screen.openApp(params.name);
    if (r && r.error) return { ok: false, fallback: true, summary: r.error };
    return { ok: true, summary: (r && r.result) || `已打开「${params.name}」`, verified: false, data: { name: params.name } };
  },
};

function matchAppQuit(text) {
  const m = text.match(/^(?:请|帮我|帮忙|麻烦|给我)?\s*(?:退出|关闭|关掉|结束|quit|kill)\s*(?:一下)?\s*([A-Za-z\u4e00-\u9fa5][A-Za-z0-9\u4e00-\u9fa5 ._-]{0,24})\s*(?:应用|软件|程序)?\s*(?:吧|呗)?[。！!]?$/i);
  if (!m || !m[1]) return null;
  const name = cleanAppName(m[1]);
  if (!name || name.length > 30) return null;
  if (REJECT_NAME.test(name)) return null;
  if (NEVER_QUIT.test(name)) return null;
  return { name };
}

async function macProcessExists(name) {
  const safe = String(name).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const r = await osa(`tell application "System Events" to exists application process "${safe}"`, 4000);
  return r.code === 0 && /true/i.test(r.stdout);
}

async function runMacQuit(name) {
  const candidates = [QUIT_ALIASES[name] || name];
  if (QUIT_ALIASES[name] && QUIT_ALIASES[name] !== name) candidates.push(name);
  let running = '';
  for (const c of candidates) {
    if (await macProcessExists(c)) { running = c; break; }
  }
  if (!running) {
    return { ok: true, summary: `「${name}」当前没有在运行，无需退出（已确认）。`, verified: true };
  }
  const safe = running.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const r = await osa(`tell application "${safe}" to quit`, 6000);
  if (r.code !== 0) {
    const err = (r.stderr || '').trim().slice(0, 120) || 'AppleScript 失败';
    return { ok: false, fallback: true, summary: `退出「${name}」失败：${err}` };
  }
  for (let i = 0; i < 4; i++) {
    await sleep(500);
    if (!(await macProcessExists(running))) {
      return { ok: true, summary: `已退出「${name}」，并已确认进程结束。`, verified: true };
    }
  }
  return { ok: false, summary: `已请求退出「${name}」，但 2 秒后仍在运行（可能有未保存内容等待确认）。`, verified: false };
}

async function runWinQuit(name) {
  const exe = /\.exe$/i.test(name) ? name : name + '.exe';
  const r = await run('taskkill', ['/IM', exe], { timeout: 8000 });
  if (r.code !== 0) {
    return { ok: false, fallback: true, summary: `退出「${name}」失败：${(r.stderr || r.stdout || '').trim().slice(0, 120) || '未找到该进程'}` };
  }
  return { ok: true, summary: `已请求退出「${name}」（Windows 进程退出状态未复核）。`, verified: false };
}

/* ------------------------------ 切换到已运行应用 ------------------------------ */

function matchAppSwitch(text) {
  const m = text.match(/^(?:请|帮我|帮忙|麻烦|给我)?\s*(?:切到|切换到|切换一下|跳到|调起|转到)\s*(?:一下)?\s*([A-Za-z\u4e00-\u9fa5][A-Za-z0-9\u4e00-\u9fa5 ._-]{0,24})\s*(?:应用|软件|程序)?\s*(?:吧|呗)?[。！!]?$/);
  if (!m || !m[1]) return null;
  const name = cleanAppName(m[1]);
  if (!name || name.length > 30) return null;
  if (REJECT_NAME.test(name)) return null;
  return { name };
}

async function macRunningProcess(name) {
  const candidates = [QUIT_ALIASES[name] || name, name];
  for (const c of candidates) {
    const safe = c.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    if (await macProcessExists(safe)) return c;
  }
  return '';
}

async function runMacSwitch(name) {
  const running = await macRunningProcess(name);
  if (!running) {
    return { ok: false, fallback: true, summary: `「${name}」当前没有在运行，可由打开应用通道启动。` };
  }
  const safe = running.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const r = await osa(`tell application "${safe}" to activate`, 6000);
  if (r.code !== 0) return { ok: false, fallback: true, summary: `切换到「${name}」失败：${(r.stderr || '').trim().slice(0, 120) || 'AppleScript 失败'}` };
  await sleep(300);
  const front = await osa('tell application "System Events" to get name of first application process whose frontmost is true', 4000);
  const frontName = String(front.stdout || '').trim();
  const ok = !frontName || frontName.toLowerCase() === running.toLowerCase();
  return {
    ok: true,
    summary: ok ? `已切换到「${name}」，并已确认其位于前台。` : `已请求切换到「${name}」（前台进程未复核一致）。`,
    verified: ok,
    data: { running, front: frontName },
  };
}

async function runWinSwitch(name) {
  // 编译屏幕助手优先（受限 PS 机器上 Add-Type 被禁会失败）
  const h = await winHelper('switchapp', [name], { timeout: 8000 });
  if (h) {
    if (h.ok) return { ok: true, summary: `已请求切换到「${h.app || name}」（Windows 前台状态未复核）。`, verified: false, data: { process: h.app } };
    return { ok: false, fallback: true, summary: `「${name}」${h.error || '当前没有在运行，可由打开应用通道启动。'}` };
  }
  const psScript = `
$p = Get-Process | Where-Object { $_.ProcessName -like "*${name.replace(/'/g, "''")}*" -and $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if ($null -eq $p) { Write-Output 'NOT_RUNNING'; exit 0 }
Add-Type @"
using System; using System.Runtime.InteropServices;
public class AstraSwitchWin {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
}
"@
[AstraSwitchWin]::ShowWindow($p.MainWindowHandle, 9) | Out-Null
[AstraSwitchWin]::SetForegroundWindow($p.MainWindowHandle) | Out-Null
Write-Output $p.ProcessName`;
  const r = await ps(psScript, 10000);
  const out = String(r.stdout || '').trim();
  if (r.code !== 0) return { ok: false, fallback: true, summary: `切换到「${name}」失败：${(r.stderr || '').trim().slice(0, 120)}` };
  if (/NOT_RUNNING/.test(out)) return { ok: false, fallback: true, summary: `「${name}」当前没有在运行，可由打开应用通道启动。` };
  return { ok: true, summary: `已请求切换到「${name}」（Windows 前台状态未复核）。`, verified: false, data: { process: out } };
}

const appSwitchSkill = {
  name: 'app.switch',
  title: '切换到应用',
  description: '切换到一个已经在运行的应用并置于前台；未运行时回退给打开应用通道',
  platforms: ['darwin', 'win32'],
  risk: 'confirm',
  priority: 69,
  match: matchAppSwitch,
  async run(params) {
    if (IS_MAC) return runMacSwitch(params.name);
    if (IS_WIN) return runWinSwitch(params.name);
    return { ok: false, fallback: true, summary: '当前系统暂不支持切换应用' };
  },
};

const appQuitSkill = {
  name: 'app.quit',
  title: '退出应用',
  description: '退出指定应用并确认进程结束（macOS 会复核进程是否真的退出）',
  platforms: ['darwin', 'win32'],
  risk: 'confirm',
  priority: 69,
  match: matchAppQuit,
  async run(params) {
    if (IS_MAC) return runMacQuit(params.name);
    if (IS_WIN) return runWinQuit(params.name);
    return { ok: false, fallback: true, summary: '当前系统暂不支持退出应用' };
  },
};

module.exports = [appOpenSkill, appSwitchSkill, appQuitSkill];