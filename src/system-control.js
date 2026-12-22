'use strict';

/**
 * 系统设置里的常见开关（蓝牙 / Wi-Fi 等）确定性控制。
 * 不依赖模型“看图找开关”：直达对应设置面板 → 用辅助功能读取开关状态 →
 * 按目标状态切换 → 再次读取复核。读不到/点不动时如实返回，不再笼统报“未能完成”。
 */

const os = require('os');
const { spawn } = require('child_process');
const screen = require('./screen');

const IS_WIN = os.platform() === 'win32';
const IS_MAC = os.platform() === 'darwin';

const TARGETS = {
  bluetooth: {
    label: '蓝牙',
    keywords: ['蓝牙', 'bluetooth', 'blue tooth'],
    macScheme: 'x-apple.systempreferences:com.apple.BluetoothSettings',
    winUri: 'ms-settings:bluetooth',
    bundleId: 'com.apple.systempreferences',
  },
  wifi: {
    label: 'Wi-Fi',
    keywords: ['wi-fi', 'wifi', '无线局域网', '无线网络', '无线网卡'],
    macScheme: 'x-apple.systempreferences:com.apple.WiFiSettings',
    winUri: 'ms-settings:network-wifi',
    bundleId: 'com.apple.systempreferences',
  },
};

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function matchTarget(text) {
  const t = String(text || '').toLowerCase();
  for (const [key, cfg] of Object.entries(TARGETS)) {
    if (cfg.keywords.some((k) => t.includes(k))) return key;
  }
  return null;
}

function matchAction(text) {
  const t = String(text || '').toLowerCase();
  if (/关闭|关掉|断开|关一下|off|disable|toggle off/.test(t)) return 'off';
  if (/打开|开启|开一下|enable|turn on/.test(t)) return 'on';
  if (/切换|toggle|开关一下/.test(t)) return 'toggle';
  return 'open';
}

/** 纯文本解析，供快速通道与单测使用。 */
function parseSystemControl(text) {
  const target = matchTarget(text);
  if (!target) return null;
  return { target, action: matchAction(text) };
}

function runFile(file, args, opts = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ code: -1, stdout: '', stderr: err.message });
      return;
    }
    let out = [];
    let err = '';
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => (err += d.toString('utf8').slice(0, 300)));
    child.on('error', (e) => { resolve({ code: -1, stdout: '', stderr: e.message }); });
    child.on('close', (code) => resolve({ code: code === null ? -1 : code, stdout: Buffer.concat(out).toString('utf8'), stderr: err }));
    if (opts.detached) child.unref();
  });
}

function parseJson(text) {
  try { return JSON.parse(String(text || '{}').trim()); } catch (_) { return null; }
}

function switchStateOf(value) {
  const v = String(value || '').trim().toLowerCase();
  if (/^(1|on|true|开|启用|已打开)$/.test(v)) return 'on';
  if (/^(0|off|false|关|禁用|已关闭)$/.test(v)) return 'off';
  return 'unknown';
}

function findSwitch(elements, targetKey) {
  const cfg = TARGETS[targetKey];
  const labels = cfg.keywords.map((k) => k.toLowerCase());
  const strictRoles = ['CheckBox', 'Toggle', 'Switch'];
  const switchRoles = [...strictRoles, 'Button'];
  const candidates = (elements || [])
    .map((el, index) => ({ ...el, index }))
    .filter((el) => switchRoles.includes(String(el.role)));

  function ownHay(el) {
    return [el.title, el.desc, el.value, el.id].filter(Boolean).join(' ').toLowerCase();
  }

  // 1) 优先在复选框/开关角色上按自身字段直接配对（排除侧边栏导航按钮）
  let best = null;
  let bestScore = 0;
  for (const el of candidates.filter((c) => strictRoles.includes(String(c.role)))) {
    let score = 0;
    for (const k of labels) {
      if (ownHay(el).includes(k)) score += k === cfg.keywords[0] ? 3 : 1;
    }
    if (score > bestScore) { bestScore = score; best = el; }
  }
  if (best) return best;

  // 2) 标签在相邻静态文本上：按同一行（y 接近）与相邻位置配对，真实开关优先
  const labelEls = (elements || [])
    .map((el, index) => ({ el, index }))
    .filter(({ el }) => labels.some((k) => [el.title, el.desc, el.value].filter(Boolean).join(' ').toLowerCase().includes(k)));

  for (const { el: labelEl, index } of labelEls) {
    const ly = Number(labelEl.y);
    for (const cand of candidates) {
      const cy = Number(cand.y);
      if (!Number.isFinite(cy) || !Number.isFinite(ly)) continue;
      const rowDist = Math.abs(cy - ly);
      const adjDist = Math.abs(Number(cand.index) - index);
      if (rowDist > 44 || adjDist > 8) continue;
      const strictBonus = strictRoles.includes(String(cand.role)) ? 50 : 0;
      const score = 100 - rowDist - adjDist + strictBonus;
      if (score > bestScore) { bestScore = score; best = cand; }
    }
  }
  return best;
}

async function macSettingsPid() {
  const c = screen.compileSwiftOnce('ax-mac.swift', 'astra-ax');
  if (c.error) return { error: '辅助功能工具不可用：' + c.error };
  const list = parseJson((await runFile(c.bin, ['--list-apps'], { timeout: 8000 })).stdout);
  if (!list || !Array.isArray(list.apps)) return { error: '未读到运行中的应用列表' };
  const hit = list.apps.find((a) => String(a.bundleId || '').toLowerCase() === TARGETS.bluetooth.bundleId);
  if (!hit) return { error: '系统设置未运行' };
  return { pid: Number(hit.pid), bin: c.bin };
}

async function macReadSwitch(pid, bin, targetKey) {
  const r = await runFile(bin, ['--pid', String(pid)], { timeout: 7000 });
  const j = parseJson(r.stdout);
  if (!j) return { error: '辅助功能控件树解析失败', switch: null };
  const sw = findSwitch(j.elements, targetKey);
  if (!sw) return { error: '在系统设置面板里没有找到对应开关', switch: null };
  return { switch: sw, state: switchStateOf(sw.value), elements: j.elements || [] };
}

// 启动类命令不等待后台应用退出：open / cmd start 会把管道继承给被拉起的应用，
// 等 close 会一直挂住；这里 stdio 全部忽略，spawn 成功即返回。
function launchDetached(file, args) {
  return new Promise((resolve) => {
    try {
      const child = spawn(file, args, { stdio: ['ignore', 'ignore', 'ignore'], detached: true });
      child.on('error', (e) => resolve({ error: e.message }));
      child.unref();
      resolve({ result: 'launched' });
    } catch (e) {
      resolve({ error: e.message });
    }
  });
}

async function macOpenPanel(targetKey) {
  const cfg = TARGETS[targetKey];
  await launchDetached('open', [cfg.macScheme]);
  await sleep(1600);
}

async function macRunControl(targetKey, action) {
  const cfg = TARGETS[targetKey];
  await macOpenPanel(targetKey);
  const settings = await macSettingsPid();
  if (settings.error) return { error: `已打开${cfg.label}设置面板，但${settings.error}；可在面板中手动切换。`, panel: true };
  const read = await macReadSwitch(settings.pid, settings.bin, targetKey);
  if (!read.switch) {
    return { error: `已打开${cfg.label}设置面板，但没有通过辅助功能读到开关状态；可在面板中手动切换。`, panel: true };
  }

  const current = read.state;
  const want = action === 'toggle' ? (current === 'on' ? 'off' : 'on') : action;
  if (action !== 'open' && current === want) {
    return { result: `${cfg.label}已经是${want === 'on' ? '开启' : '关闭'}状态，无需操作。`, target: targetKey, action: action, state: current, verified: true };
  }
  if (action === 'open') {
    return { result: `已打开${cfg.label}设置面板（当前${current === 'on' ? '开启' : current === 'off' ? '关闭' : '状态未知'}）。`, target: targetKey, action: 'open', state: current, verified: true };
  }

  const sw = read.switch;
  const cx = Math.round(Number(sw.x) + Number(sw.w) / 2);
  const cy = Math.round(Number(sw.y) + Number(sw.h) / 2);
  const press = await runFile(settings.bin, ['--pid', String(settings.pid), '--press', `${cx},${cy}`], { timeout: 6000 });
  const pj = parseJson(press.stdout);
  if (!pj || !pj.ok) {
    return { error: `${cfg.label}开关已定位，但辅助功能点击失败（${String((pj && pj.error) || '未知')}）；可在面板中手动切换。`, panel: true };
  }
  await sleep(900);

  const after = await macReadSwitch(settings.pid, settings.bin, targetKey);
  const finalState = after.state;
  if (finalState === want) {
    return { result: `已将${cfg.label}切换为${want === 'on' ? '开启' : '关闭'}，并已复核状态。`, target: targetKey, action: action, state: finalState, verified: true };
  }
  if (finalState === 'unknown') {
    return { result: `${cfg.label}开关已点击，但辅助功能未能读取到最新状态，请在面板中确认。`, target: targetKey, action: action, state: finalState, verified: false, panel: true };
  }
  return { error: `${cfg.label}开关点击后状态未变为目标（当前${finalState === 'on' ? '开启' : '关闭'}），请在面板中手动确认。`, target: targetKey, action: action, state: finalState, verified: false, panel: true };
}

async function winOpenPanel(targetKey) {
  const cfg = TARGETS[targetKey];
  await launchDetached('cmd', ['/c', 'start', '', cfg.winUri]);
  return { result: `已打开 Windows ${cfg.label}设置面板（Windows 开关自动化仍在完善，可在面板中确认）。`, target: targetKey, action: 'open', verified: false, panel: true };
}

/** 统一入口：args 可给 { text } 或 { target, action }。 */
async function runSystemControl(args) {
  const a = args && typeof args === 'object' ? args : {};
  let parsed = null;
  if (a.target && TARGETS[a.target]) parsed = { target: a.target, action: a.action || 'open' };
  else parsed = parseSystemControl(a.text || a.label || '');
  if (!parsed) return { error: '没有识别出要控制的系统开关（目前支持蓝牙、Wi-Fi）' };

  if (!['on', 'off', 'toggle', 'open'].includes(parsed.action)) parsed.action = 'open';

  if (IS_MAC) return macRunControl(parsed.target, parsed.action);
  if (IS_WIN) return winOpenPanel(parsed.target);
  return { error: '当前系统暂不支持系统设置开关自动化' };
}

module.exports = { parseSystemControl, runSystemControl, findSwitch, TARGETS };
