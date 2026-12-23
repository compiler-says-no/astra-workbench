'use strict';

/**
 * 系统类确定性技能：蓝牙/Wi-Fi 开关、深色/浅色模式、音量、锁屏/睡眠。
 * 每个 run 都尽量「执行 → 读回状态复核」，读不到时如实说明，不谎报成功。
 */

const systemControl = require('../system-control');
const { IS_MAC, IS_WIN, sleep, osa, ps, run, spawnDetached, clampNum, winHelper } = require('./util');

/* ------------------------------ 1. 蓝牙 / Wi-Fi 开关 ------------------------------ */

const SYS_TGT = '(蓝牙|bluetooth|wi-?fi|wifi|无线局域网|无线网络)';
const SYS_ACT = '(关闭|关掉|关上|断开|打开|开启|切换|toggle|on|off|开|关)';

function actionOf(raw) {
  const a = String(raw || '').toLowerCase();
  if (/切换|toggle/.test(a)) return 'toggle';
  if (/关闭|关掉|关上|断开|off/.test(a) || a === '关') return 'off';
  if (/打开|开启|on/.test(a) || a === '开') return 'on';
  return null;
}

function targetOf(raw) {
  return /wi-?fi|wifi|无线局域网|无线网络/i.test(String(raw || '')) ? 'wifi' : 'bluetooth';
}

function matchSystemToggle(text) {
  const t = text;
  let act = '';
  let tgt = '';
  let m = t.match(new RegExp('^(?:请|帮我|帮忙|麻烦|给我)?\\s*(?:在|进入|打开)?\\s*(?:系统设置|系统偏好设置|设置|控制面板|偏好设置)?\\s*(?:里面|里|中)?\\s*(?:把|将)?\\s*' + SYS_ACT + '\\s*(?:一下)?\\s*' + SYS_TGT + '\\s*(?:的)?\\s*(?:开关)?\\s*(?:一下)?[。！!]?$', 'i'));
  if (m) { act = m[1]; tgt = m[2]; }
  if (!m) {
    m = t.match(new RegExp('^(?:请|帮我|帮忙|麻烦|给我)?\\s*(?:把|将)\\s*' + SYS_TGT + '\\s*(?:的)?\\s*(?:开关)?\\s*' + SYS_ACT + '\\s*(?:了|掉|一下)?[。！!]?$', 'i'));
    if (m) { tgt = m[1]; act = m[2]; }
  }
  if (!m) {
    m = t.match(new RegExp('^(?:请|帮我|帮忙|麻烦|给我)?\\s*' + SYS_TGT + '\\s*(?:的)?\\s*(?:开关)?\\s*' + SYS_ACT + '\\s*(?:了|掉|一下)?[。！!]?$', 'i'));
    if (m) { tgt = m[1]; act = m[2]; }
  }
  if (!m) {
    // 「打开蓝牙设置 / 进入 Wi-Fi 面板」→ 只打开面板
    m = t.match(new RegExp('^(?:请|帮我|帮忙|麻烦|给我)?\\s*(?:在|进入|打开)?\\s*(?:系统设置|设置|控制面板|偏好设置)?\\s*(?:里面|里|中)?\\s*(?:打开|进入)\\s*' + SYS_TGT + '\\s*(?:的)?\\s*(?:设置|面板|偏好设置)\\s*[。！!]?$', 'i'));
    if (m) return { target: targetOf(m[1]), action: 'open' };
  }
  if (!m) return null;
  const action = actionOf(act);
  if (!action) return null;
  return { target: targetOf(tgt), action };
}

const systemToggleSkill = {
  name: 'system.toggle',
  title: '蓝牙 / Wi-Fi 开关',
  description: '开关蓝牙或 Wi-Fi；macOS 直达设置面板并用辅助功能读取、切换、复核，Windows 打开对应设置面板',
  platforms: ['darwin', 'win32'],
  risk: 'confirm',
  priority: 85,
  match: matchSystemToggle,
  async run(params) {
    const res = await systemControl.runSystemControl({ target: params.target, action: params.action });
    if (res.error) return { ok: false, summary: res.error, verified: false };
    return { ok: true, summary: res.result, verified: res.verified !== false };
  },
};

/* ------------------------------ 2. 深色 / 浅色模式 ------------------------------ */

const MODES = '深色模式|暗色模式|暗黑模式|夜间模式|深色外观|深色主题|暗色主题|dark\\s*mode|浅色模式|亮色模式|浅色外观|浅色主题|light\\s*mode|日间模式';
const THEME_ACTS = '打开|开启|关闭|关掉|切换|切换为|切到|换成|设为|调成|toggle|on|off|开|关';

function parseTheme(text) {
  const t = text;
  let modeWord = '';
  let actWord = '';
  let m = t.match(new RegExp('^(?:请|帮我|帮忙|麻烦|给我)?\\s*(?:把|将)?\\s*(?:系统)?\\s*(?:的)?\\s*(' + THEME_ACTS + ')\\s*(?:系统)?\\s*(?:的)?\\s*(' + MODES + ')\\s*(?:一下|吧|呗)?[。！!]?$', 'i'));
  if (m) { actWord = m[1]; modeWord = m[2]; }
  if (!m) {
    m = t.match(new RegExp('^(?:请|帮我|帮忙|麻烦|给我)?\\s*(?:把|将)?\\s*(?:系统)?\\s*(?:的)?\\s*(' + MODES + ')\\s*(' + THEME_ACTS + ')?\\s*(?:一下|吧|呗|了)?[。！!]?$', 'i'));
    if (m) { modeWord = m[1]; actWord = m[2] || ''; }
  }
  if (!m) return null;
  const isDark = /深色|暗色|暗黑|夜间|dark/i.test(modeWord);
  const a = String(actWord || '').toLowerCase();
  let want;
  if (/切换|toggle/.test(a)) want = 'toggle';
  else if (/关闭|关掉|off/.test(a) || a === '关') want = isDark ? 'light' : 'dark';
  else if (/打开|开启|on/.test(a) || a === '开') want = isDark ? 'dark' : 'light';
  else want = isDark ? 'dark' : 'light';
  return { want, mode: isDark ? 'dark' : 'light' };
}

async function macReadTheme() {
  const r = await osa('tell application "System Events" to tell appearance preferences to get dark mode', 8000);
  if (r.code !== 0) return { error: (r.stderr || '').trim().slice(0, 160) || '读取系统外观失败' };
  if (/true/i.test(r.stdout)) return { dark: true };
  if (/false/i.test(r.stdout)) return { dark: false };
  return { error: '无法解析系统外观状态' };
}

async function macSetTheme(dark) {
  const r = await osa(`tell application "System Events" to tell appearance preferences to set dark mode to ${dark ? 'true' : 'false'}`, 8000);
  if (r.code !== 0) return { error: (r.stderr || '').trim().slice(0, 160) || '切换系统外观失败' };
  await sleep(350);
  return macReadTheme();
}

const PS_THEME_KEY = "'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize'";

async function winReadTheme() {
  // 编译屏幕助手优先（themestatus 子命令）
  const h = await winHelper('themestatus', [], { timeout: 8000 });
  if (h && h.ok) return { dark: Boolean(h.dark) };
  const r = await ps(`(Get-ItemProperty -Path ${PS_THEME_KEY} -ErrorAction Stop).AppsUseLightTheme`, 10000);
  if (r.code !== 0) return { error: (r.stderr || '').trim().slice(0, 160) || '读取 Windows 主题失败' };
  const v = String(r.stdout).trim();
  if (v === '1') return { dark: false };
  if (v === '0') return { dark: true };
  return { error: '无法解析 Windows 主题状态：' + v.slice(0, 40) };
}

async function winSetTheme(dark) {
  const light = dark ? 0 : 1;
  const script = `
$p = ${PS_THEME_KEY}
if (-not (Test-Path $p)) { New-Item -Path $p -Force | Out-Null }
New-ItemProperty -Path $p -Name AppsUseLightTheme -Value ${light} -PropertyType DWord -Force | Out-Null
New-ItemProperty -Path $p -Name SystemUsesLightTheme -Value ${light} -PropertyType DWord -Force | Out-Null
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class AstraThemeBroadcast {
  [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)]
  public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);
}
"@
$r = [UIntPtr]::Zero
[AstraThemeBroadcast]::SendMessageTimeout([IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, "ImmersiveColorSet", 2, 500, [ref]$r) | Out-Null
`;
  // 编译屏幕助手优先（theme 子命令：注册表 + 广播）
  const h = await winHelper('theme', [dark ? 'dark' : 'light'], { timeout: 10000 });
  if (h) {
    if (!h.ok) return { error: h.error || '切换 Windows 主题失败' };
    await sleep(450);
    return winReadTheme();
  }
  const r = await ps(script, 15000);
  if (r.code !== 0) return { error: (r.stderr || '').trim().slice(0, 160) || '切换 Windows 主题失败' };
  await sleep(450);
  return winReadTheme();
}

const appearanceSkill = {
  name: 'system.appearance',
  title: '深色 / 浅色模式',
  description: '打开、关闭或切换 macOS / Windows 的深色与浅色外观，执行后读回复核',
  platforms: ['darwin', 'win32'],
  risk: 'confirm',
  priority: 84,
  match: parseTheme,
  async run(params) {
    const want = params.want;
    const read = IS_MAC ? macReadTheme : IS_WIN ? winReadTheme : null;
    const write = IS_MAC ? macSetTheme : IS_WIN ? winSetTheme : null;
    if (!read || !write) return { ok: false, fallback: true, summary: '当前系统暂不支持切换外观' };

    const cur = await read();
    if (cur.error) return { ok: false, fallback: true, summary: `读取系统外观失败：${cur.error}` };
    const targetDark = want === 'toggle' ? !cur.dark : want === 'dark';
    const label = targetDark ? '深色' : '浅色';
    if (targetDark === cur.dark) {
      return { ok: true, summary: `系统已经是${label}模式，无需切换（已复核）。`, verified: true };
    }
    const after = await write(targetDark);
    if (after.error) return { ok: false, summary: `已请求切换到${label}模式，但复核失败：${after.error}`, verified: false };
    if (after.dark === targetDark) {
      return { ok: true, summary: `已切换到${label}模式，并已复核。`, verified: true };
    }
    return { ok: false, summary: `切换后复核结果不一致（当前仍是${after.dark ? '深色' : '浅色'}模式），请在系统设置中确认。`, verified: false };
  },
};

/* ------------------------------ 3. 音量 ------------------------------ */

function parseMacVolume(out) {
  const v = String(out || '').match(/output volume:(\d+)/);
  const m = String(out || '').match(/output muted:(true|false)/);
  if (!v || !m) return null;
  return { volume: Number(v[1]), muted: m[1] === 'true' };
}

async function macReadVolume() {
  const r = await osa('get volume settings', 6000);
  if (r.code !== 0) return { error: (r.stderr || '').trim().slice(0, 160) || '读取音量失败' };
  const v = parseMacVolume(r.stdout);
  return v || { error: '无法解析音量信息' };
}

async function macWriteVolume(setVol, setMuted) {
  if (setMuted === true || setMuted === false) {
    const r = await osa(`set volume output muted ${setMuted ? 'true' : 'false'}`, 6000);
    if (r.code !== 0) return { error: (r.stderr || '').trim().slice(0, 160) || '设置静音失败' };
  }
  if (typeof setVol === 'number') {
    const r = await osa(`set volume output volume ${Math.round(setVol)}`, 6000);
    if (r.code !== 0) return { error: (r.stderr || '').trim().slice(0, 160) || '设置音量失败' };
  }
  await sleep(250);
  return macReadVolume();
}

function matchVolume(text) {
  const t = text;
  const pre = '^(?:请|帮我|帮忙|麻烦|给我)?\\s*';
  let m = t.match(new RegExp(pre + '(?:把)?(?:电脑|系统)?\\s*(静音|关闭声音|关闭音量|禁音|静音模式)\\s*(?:一下)?[。！!]?$'));
  if (m) return { action: 'mute' };
  m = t.match(new RegExp(pre + '(?:把)?(?:电脑|系统)?\\s*(取消静音|解除静音|恢复声音|打开声音|开启声音)\\s*(?:一下)?[。！!]?$'));
  if (m) return { action: 'unmute' };
  m = t.match(new RegExp(pre + '(?:把)?(?:系统)?\\s*音量\\s*(?:调到|设置为|设为|调成|调至|到|为)\\s*(\\d{1,3})\\s*(?:%|％)?\\s*(?:吧|呗)?[。！!]?$'));
  if (m) return { action: 'set', value: clampNum(Number(m[1]), 0, 100) };
  m = t.match(new RegExp(pre + '(?:把)?(?:系统)?\\s*音量\\s*(调大|调高|增大|加大|大一点|大点|放大|提高|加一点|加点|大些|up)\\s*(?:一点|一些|点|一下)?[。！!]?$', 'i'));
  if (m) return { action: 'step', delta: 10 };
  m = t.match(new RegExp(pre + '(?:把)?(?:系统)?\\s*音量\\s*(调小|调低|减小|降低|小一点|小点|放小|降一点|降点|小些|down)\\s*(?:一点|一些|点|一下)?[。！!]?$', 'i'));
  if (m) return { action: 'step', delta: -10 };
  m = t.match(new RegExp(pre + '(?:把)?(?:系统)?\\s*(最大声|音量最大|音量调到最大|音量最大声)[。！!]?$'));
  if (m) return { action: 'set', value: 100 };
  m = t.match(new RegExp(pre + '(?:把)?(?:系统)?\\s*(最小声|音量最小|音量调到最小|音量最小声)[。！!]?$'));
  if (m) return { action: 'set', value: 0 };
  return null;
}

function winVolumeKey(vk, times) {
  return `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class AstraVolumeKey {
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
}
"@
for ($i = 0; $i -lt ${times}; $i++) {
  [AstraVolumeKey]::keybd_event(${vk}, 0, 0, [UIntPtr]::Zero)
  [AstraVolumeKey]::keybd_event(${vk}, 0, 2, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 60
}
`;
}

const volumeSkill = {
  name: 'system.volume',
  title: '音量控制',
  description: '静音、取消静音、调大调小或把系统音量设为指定百分比；macOS 执行后读回复核',
  platforms: ['darwin', 'win32'],
  risk: 'confirm',
  priority: 83,
  match: matchVolume,
  async run(params) {
    if (IS_MAC) {
      const cur = await macReadVolume();
      if (cur.error) return { ok: false, fallback: true, summary: `读取音量失败：${cur.error}` };
      if (params.action === 'mute') {
        if (cur.muted) return { ok: true, summary: '当前已经是静音状态（已复核）。', verified: true };
        const after = await macWriteVolume(undefined, true);
        if (after.error) return { ok: false, summary: after.error, verified: false };
        if (after.muted === true) return { ok: true, summary: '已静音，并已复核。', verified: true };
        return { ok: false, summary: '已发送静音指令，但复核仍显示未静音，请在控制中心确认。', verified: false };
      }
      if (params.action === 'unmute') {
        if (!cur.muted) return { ok: true, summary: '当前没有静音，无需操作（已复核）。', verified: true };
        const after = await macWriteVolume(undefined, false);
        if (after.error) return { ok: false, summary: after.error, verified: false };
        if (after.muted === false) return { ok: true, summary: '已取消静音，并已复核。', verified: true };
        return { ok: false, summary: '已发送取消静音指令，但复核仍显示静音，请在控制中心确认。', verified: false };
      }
      if (params.action === 'set') {
        const target = clampNum(Number(params.value), 0, 100);
        if (cur.volume === target && !cur.muted) {
          return { ok: true, summary: `音量已经是 ${target}%（已复核）。`, verified: true };
        }
        const after = await macWriteVolume(target, cur.muted ? false : undefined);
        if (after.error) return { ok: false, summary: after.error, verified: false };
        if (after.volume === target && !after.muted) {
          return { ok: true, summary: `音量已调到 ${target}%，并已复核。`, verified: true };
        }
        return { ok: false, summary: `音量设置后复核不一致（当前 ${after.volume}%${after.muted ? '，静音中' : ''}）。`, verified: false };
      }
      if (params.action === 'step') {
        const delta = Number(params.delta) || 10;
        const target = clampNum(cur.volume + delta, 0, 100);
        if (target === cur.volume) {
          return { ok: true, summary: `音量已经是${delta > 0 ? '最大' : '最小'}（${cur.volume}%），无需调整。`, verified: true };
        }
        const after = await macWriteVolume(target, cur.muted && delta > 0 ? false : undefined);
        if (after.error) return { ok: false, summary: after.error, verified: false };
        if (after.volume === target) {
          return { ok: true, summary: `音量已${delta > 0 ? '调大' : '调小'}到 ${target}%，并已复核。`, verified: true };
        }
        return { ok: false, summary: `音量调整后复核不一致（当前 ${after.volume}%）。`, verified: false };
      }
      return { ok: false, fallback: true, summary: '未识别的音量操作' };
    }

    if (IS_WIN) {
      // Windows 无系统命令可直接读回音量：通过媒体键步进/静音，结果如实标注未复核
      if (params.action === 'set') {
        return { ok: false, fallback: true, summary: 'Windows 暂不支持把音量设为固定数值，已交给通用模式处理。' };
      }
      if (params.action === 'mute' || params.action === 'unmute') {
        let r = await winHelper('keyvk', ['0xad', '1'], { timeout: 12000 });
        if (!r || !r.ok) r = await ps(winVolumeKey(0xad, 1), 12000);
        if (r.code !== 0) return { ok: false, summary: '发送静音按键失败：' + (r.stderr || '').trim().slice(0, 120), verified: false };
        return { ok: true, summary: `已发送${params.action === 'mute' ? '静音' : '取消静音'}按键（Windows 暂不支持读回音量状态，未复核）。`, verified: false };
      }
      if (params.action === 'step') {
        const delta = Number(params.delta) || 10;
        let r = await winHelper('keyvk', ['0x' + (delta > 0 ? 0xaf : 0xae).toString(16), '5'], { timeout: 15000 });
        if (!r || !r.ok) r = await ps(winVolumeKey(delta > 0 ? 0xaf : 0xae, 5), 15000);
        if (r.code !== 0) return { ok: false, summary: '调整音量失败：' + (r.stderr || '').trim().slice(0, 120), verified: false };
        return { ok: true, summary: `已把音量${delta > 0 ? '调大' : '调小'}一些（Windows 暂不支持读回音量状态，未复核）。`, verified: false };
      }
      return { ok: false, fallback: true, summary: '未识别的音量操作' };
    }
    return { ok: false, fallback: true, summary: '当前系统暂不支持音量控制' };
  },
};

/* ------------------------------ 4. 锁屏 / 睡眠 ------------------------------ */

function matchPower(text) {
  const t = text;
  let m = t.match(/^(?:请|帮我|帮忙|麻烦|给我)?\s*(?:把)?\s*(?:电脑|屏幕|系统)?\s*(锁屏|锁定屏幕|锁定电脑|锁一下|锁定)\s*(?:一下|吧)?[。！!]?$/);
  if (m) return { action: 'lock' };
  m = t.match(/^(?:请|帮我|帮忙|麻烦|给我)?\s*(?:让)?\s*(?:电脑|系统|mac|macbook|笔记本)?\s*(睡眠|休眠|进入睡眠|进入休眠|睡一下)\s*(?:一下|吧)?[。！!]?$/i);
  if (m) return { action: 'sleep' };
  return null;
}

const powerSkill = {
  name: 'system.power',
  title: '锁屏 / 睡眠',
  description: '锁定屏幕或让电脑进入睡眠（操作无法可靠读回，结果会如实标注未复核）',
  platforms: ['darwin', 'win32'],
  risk: 'confirm',
  priority: 81,
  match: matchPower,
  async run(params) {
    if (IS_MAC) {
      if (params.action === 'lock') {
        const r = await osa('tell application "System Events" to keystroke "q" using {control down, command down}', 6000);
        if (r.code !== 0) return { ok: false, summary: '锁屏失败：' + ((r.stderr || '').trim().slice(0, 120) || 'osascript 失败'), verified: false };
        return { ok: true, summary: '已发送锁屏快捷键（系统锁屏状态无法自动复核）。', verified: false };
      }
      if (params.action === 'sleep') {
        const r = spawnDetached('pmset', ['sleepnow']);
        if (r.error) return { ok: false, summary: '进入睡眠失败：' + r.error, verified: false };
        return { ok: true, summary: '已让电脑进入睡眠。', verified: false };
      }
    }
    if (IS_WIN) {
      if (params.action === 'lock') {
        const r = await run('rundll32.exe', ['user32.dll,LockWorkStation'], { timeout: 8000 });
        if (r.code !== 0) return { ok: false, summary: '锁屏失败：' + (r.stderr || '').trim().slice(0, 120), verified: false };
        return { ok: true, summary: '已锁定 Windows 屏幕（锁屏状态无法自动复核）。', verified: false };
      }
      if (params.action === 'sleep') {
        const r = await run('rundll32.exe', ['powrprof.dll,SetSuspendState 0,1,0'], { timeout: 8000 });
        if (r.code !== 0) return { ok: false, summary: '进入睡眠失败：' + (r.stderr || '').trim().slice(0, 120), verified: false };
        return { ok: true, summary: '已让 Windows 进入睡眠。', verified: false };
      }
    }
    return { ok: false, fallback: true, summary: '当前系统暂不支持该电源操作' };
  },
};

module.exports = [systemToggleSkill, appearanceSkill, volumeSkill, powerSkill];