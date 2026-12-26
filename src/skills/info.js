'use strict';

/**
 * 只读信息类确定性技能：
 *  - system.info：当前时间 / 电量 / Wi-Fi 名称 / 前台应用 / 当前播放曲目（只读，直接回读复核）
 *  - file.folder：打开桌面 / 下载 / 文档 / 图片等常用目录
 */

const os = require('os');
const path = require('path');
const fs = require('fs');
const { IS_MAC, IS_WIN, run, osa, ps, spawnDetached } = require('./util');

/* ------------------------------ 1. 系统信息查询 ------------------------------ */

function matchSystemInfo(text) {
  let m = text.match(/^(?:现在|当前|此刻)\s*(?:几点|什么时间|时间|几号|日期|星期几|几点钟)[。！!]?$/);
  if (m) return { action: 'time' };
  m = text.match(/^(?:现在|当前|此刻)?\s*(?:电池电量|电池|电量|电量多少|还剩多少电|还剩多少电量|剩多少电|电池还剩多少)[。！!]?$/);
  if (m) return { action: 'battery' };
  m = text.match(/^(?:连的|连接的|当前|正在用|用的)?\s*(?:什么)?\s*(?:wi-?fi|wifi|无线网络|无线局域网|网络)\s*(?:名称|叫什么|是什么|是哪个)?[。！!]?$/i);
  if (m) return { action: 'wifi' };
  m = text.match(/^(?:当前|现在|目前|前台)\s*(?:打开的|正在运行的)?\s*(?:是什么|是什么应用|哪个应用|前台应用|前台是什么|窗口是什么)[。！!]?$/);
  if (m) return { action: 'foreground' };
  m = text.match(/^(?:在听|正在听|现在播放的|当前播放的|正在播放的)\s*(?:什么歌|哪首歌|什么音乐|曲目|歌曲|是什么)[。！!]?$/);
  if (m) return { action: 'track' };
  return null;
}

async function macTime() {
  const r = await run('date', ['+%Y-%m-%d %H:%M %A'], { timeout: 3000 });
  return r.code === 0 ? String(r.stdout || '').trim() : '';
}

async function macBattery() {
  const r = await run('pmset', ['-g', 'batt'], { timeout: 3000 });
  if (r.code !== 0) return null;
  const out = String(r.stdout || '');
  const pct = out.match(/(\d+)\s*%/);
  const charging = /charging|charged|AC Power/i.test(out);
  if (!pct) return null;
  return { pct: Number(pct[1]), charging };
}

async function macWifi() {
  const r = await run('networksetup', ['-getairportnetwork', 'en0'], { timeout: 4000 });
  if (r.code !== 0) return '';
  const m = String(r.stdout || '').match(/Current Wi-Fi Network:\s*(.+)/);
  return m ? m[1].trim() : '';
}

async function macForeground() {
  const r = await osa('tell application "System Events" to get name of first application process whose frontmost is true', 4000);
  if (r.code !== 0) return '';
  return String(r.stdout || '').trim();
}

async function macTrack() {
  for (const app of ['Spotify', 'Music']) {
    const alive = await run('pgrep', ['-x', app], { timeout: 3000 });
    if (alive.code !== 0) continue;
    const t = await osa(`tell application "${app}" to get name of current track`, 4000);
    if (t.code === 0 && String(t.stdout || '').trim()) return { app, track: String(t.stdout).trim() };
  }
  return null;
}

async function winTime() {
  const r = await ps("Get-Date -Format 'yyyy-MM-dd HH:mm dddd'", 6000);
  return r.code === 0 ? String(r.stdout || '').trim() : '';
}

async function winBattery() {
  const r = await ps('(Get-CimInstance Win32_Battery | Select-Object -First 1).EstimatedChargeRemaining', 8000);
  if (r.code !== 0) return null;
  const v = String(r.stdout || '').trim();
  return /^\d+$/.test(v) ? { pct: Number(v), charging: false } : null;
}

async function winWifi() {
  const r = await ps('(netsh wlan show interfaces) -match "SSID"', 8000);
  if (r.code !== 0) return '';
  const m = String(r.stdout || '').match(/SSID\s*:\s*(.+)/);
  return m ? m[1].trim() : '';
}

async function winForeground() {
  const r = await ps('(Get-Process | Where-Object { $_.MainWindowTitle } | Sort-Object StartTime -Descending | Select-Object -First 1).MainWindowTitle', 8000);
  return r.code === 0 ? String(r.stdout || '').trim() : '';
}

const systemInfoSkill = {
  name: 'system.info',
  title: '系统信息查询',
  description: '只读查询当前时间、电量、Wi-Fi 名称、前台应用与正在播放的曲目',
  platforms: ['darwin', 'win32'],
  risk: 'read',
  priority: 60,
  match: matchSystemInfo,
  async run(params) {
    const action = params.action;

    if (action === 'time') {
      const t = IS_MAC ? await macTime() : await winTime();
      if (!t) return { ok: false, fallback: true, summary: '读取当前时间失败。' };
      return { ok: true, summary: `当前时间：${t}。`, verified: true, data: { time: t } };
    }

    if (action === 'battery') {
      const b = IS_MAC ? await macBattery() : await winBattery();
      if (!b) return { ok: false, fallback: true, summary: '本机没有检测到电池（可能是台式机），无法读取电量。' };
      const state = IS_MAC ? (b.charging ? '充电中' : '未接电源') : '电量';
      return { ok: true, summary: `电池电量 ${b.pct}%${IS_MAC ? `（${state}）` : ''}。`, verified: true, data: { pct: b.pct, charging: b.charging } };
    }

    if (action === 'wifi') {
      const ssid = IS_MAC ? await macWifi() : await winWifi();
      if (!ssid) return { ok: false, fallback: true, summary: '没有读取到当前 Wi-Fi 名称（可能未连接 Wi-Fi）。' };
      return { ok: true, summary: `当前连接的 Wi-Fi：${ssid}。`, verified: true, data: { ssid } };
    }

    if (action === 'foreground') {
      const fg = IS_MAC ? await macForeground() : await winForeground();
      if (!fg) return { ok: false, fallback: true, summary: '没有读取到前台应用信息。' };
      return { ok: true, summary: `当前前台：${fg}。`, verified: true, data: { foreground: fg } };
    }

    if (action === 'track') {
      const tr = IS_MAC ? await macTrack() : null;
      if (!tr) return { ok: true, summary: '未检测到正在播放的曲目（支持 Spotify / Music）。', verified: true };
      return { ok: true, summary: `正在播放（${tr.app}）：${tr.track}。`, verified: true, data: tr };
    }

    return { ok: false, fallback: true, summary: '未识别的信息查询项' };
  },
};

/* ------------------------------ 2. 打开常用目录 ------------------------------ */

const FOLDER_ALIASES = {
  '桌面': 'Desktop', desktop: 'Desktop',
  '下载': 'Downloads', '下载文件夹': 'Downloads', downloads: 'Downloads',
  '文档': 'Documents', documents: 'Documents', '文档文件夹': 'Documents',
  '图片': 'Pictures', '照片': 'Pictures', pictures: 'Pictures',
  '音乐': 'Music', music: 'Music',
  '影片': 'Movies', '视频': 'Movies', movies: 'Movies',
};

function matchFolder(text) {
  const m = text.match(/^(?:请|帮我|帮忙|麻烦|给我)?\s*(?:打开|进入|查看|浏览)\s*(?:一下)?\s*(?:桌面|下载文件夹|下载|文档文件夹|文档|图片|照片|音乐|影片|视频|desktop|downloads|documents|pictures|music|movies)\s*(?:文件夹|目录|文件夹)?\s*[。！!]?$/i);
  if (!m) return null;
  const key = m[0].replace(/^(?:请|帮我|帮忙|麻烦|给我)?\s*(?:打开|进入|查看|浏览)\s*(?:一下)?\s*/i, '').replace(/\s*(?:文件夹|目录)?\s*[。！!]?$/, '').trim().toLowerCase();
  const dir = FOLDER_ALIASES[key];
  if (!dir) return null;
  return { dir, label: m[0] };
}

const fileFolderSkill = {
  name: 'file.folder',
  title: '打开常用目录',
  description: '打开桌面、下载、文档、图片、音乐、影片等常用文件夹',
  platforms: ['darwin', 'win32'],
  risk: 'confirm',
  priority: 73,
  match: matchFolder,
  async run(params) {
    const dir = path.join(os.homedir(), params.dir);
    if (!fs.existsSync(dir)) return { ok: false, fallback: true, summary: `目录不存在：${dir}` };
    if (IS_MAC) {
      const r = spawnDetached('open', [dir]);
      if (r.error) return { ok: false, summary: '打开目录失败：' + r.error, verified: false };
    } else if (IS_WIN) {
      const r = spawnDetached('explorer.exe', [dir]);
      if (r.error) return { ok: false, summary: '打开目录失败：' + r.error, verified: false };
    } else {
      return { ok: false, fallback: true, summary: '当前系统暂不支持打开目录' };
    }
    return { ok: true, summary: `已请求打开目录：${path.basename(dir)}（${dir}，未复核）`, verified: false, data: { dir } };
  },
};

module.exports = [systemInfoSkill, fileFolderSkill];
