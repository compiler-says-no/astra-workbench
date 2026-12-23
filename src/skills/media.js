'use strict';

/**
 * 媒体类确定性技能：暂停/继续、下一首、上一首、停止播放。
 * macOS 优先控制正在运行的音乐播放器（Spotify / Music）并读回播放状态；Windows 发送媒体键（如实标注未复核）。
 */

const { IS_MAC, IS_WIN, run, osa, ps, sleep, winHelper } = require('./util');

function matchMedia(text) {
  const t = text;
  const pre = '^(?:请|帮我|帮忙|麻烦|给我)?\\s*';
  const suf = '\\s*(?:一下|吧|呗)?[。！!]?$';
  let m = t.match(new RegExp(pre + '(暂停|暂停一下|暂停播放|继续播放|播放暂停|暂停播放切换|暂停\\/继续|播放\\/暂停|play\\s*pause)' + suf, 'i'));
  if (m) return { action: 'playpause' };
  m = t.match(new RegExp(pre + '(下一首|下一首歌|下首歌|下一曲|切到下一首|下一首歌曲|next\\s*track)' + suf, 'i'));
  if (m) return { action: 'next' };
  m = t.match(new RegExp(pre + '(上一首|上一首歌|上首歌|上一曲|切到上一首|上一首歌曲|previous\\s*track)' + suf, 'i'));
  if (m) return { action: 'prev' };
  m = t.match(new RegExp(pre + '(停止播放|停止音乐|停止)' + suf, 'i'));
  if (m) return { action: 'stop' };
  return null;
}

const PLAYERS = ['Spotify', 'Music'];

async function macRunning(app) {
  const r = await run('pgrep', ['-x', app], { timeout: 3000 });
  return r.code === 0 && String(r.stdout).trim().length > 0;
}

async function macPlayerState(app) {
  const r = await osa(`tell application "${app}" to get player state`, 4000);
  if (r.code !== 0) return '';
  return String(r.stdout || '').trim().toLowerCase();
}

async function macTrackName(app) {
  const r = await osa(`tell application "${app}" to get name of current track`, 4000);
  if (r.code !== 0) return '';
  return String(r.stdout || '').trim();
}

async function pickPlayer() {
  let first = '';
  for (const app of PLAYERS) {
    if (!(await macRunning(app))) continue;
    if (!first) first = app;
    const st = await macPlayerState(app);
    if (st === 'playing') return app;
  }
  return first;
}

async function runMacMedia(action) {
  const player = await pickPlayer();
  if (!player) {
    return { ok: false, fallback: true, summary: '没有检测到正在运行的音乐播放器（支持 Spotify / Music），已交给通用模式处理。' };
  }
  if (action === 'playpause') {
    const before = await macPlayerState(player);
    const r = await osa(`tell application "${player}" to playpause`, 5000);
    if (r.code !== 0) return { ok: false, fallback: true, summary: `控制 ${player} 失败：${(r.stderr || '').trim().slice(0, 120)}` };
    await sleep(450);
    const after = await macPlayerState(player);
    const changed = (before === 'playing' && after !== 'playing') || (before !== 'playing' && after === 'playing');
    if (changed) {
      return { ok: true, summary: `${player} 已${after === 'playing' ? '继续播放' : '暂停'}，并已复核。`, verified: true, data: { player, state: after } };
    }
    return { ok: true, summary: `已向 ${player} 发送播放/暂停指令（状态复核未变化：${after || '未知'}）。`, verified: false, data: { player, state: after } };
  }
  if (action === 'next' || action === 'prev') {
    const before = await macTrackName(player);
    const cmd = action === 'next' ? 'next track' : 'previous track';
    const r = await osa(`tell application "${player}" to ${cmd}`, 5000);
    if (r.code !== 0) return { ok: false, fallback: true, summary: `控制 ${player} 失败：${(r.stderr || '').trim().slice(0, 120)}` };
    await sleep(500);
    const after = await macTrackName(player);
    if (before && after && before !== after) {
      return { ok: true, summary: `${player} 已${action === 'next' ? '下一首' : '上一首'}：${after}，并已复核。`, verified: true, data: { player, track: after } };
    }
    return { ok: true, summary: `已向 ${player} 发送${action === 'next' ? '下一首' : '上一首'}指令（曲目名未变化，无法确认切换）。`, verified: false, data: { player, track: after } };
  }
  if (action === 'stop') {
    const r = await osa(`tell application "${player}" to stop`, 5000);
    if (r.code !== 0) return { ok: false, fallback: true, summary: `控制 ${player} 失败：${(r.stderr || '').trim().slice(0, 120)}` };
    await sleep(400);
    const after = await macPlayerState(player);
    if (after && after !== 'playing') return { ok: true, summary: `${player} 已停止播放，并已复核。`, verified: true, data: { player, state: after } };
    return { ok: true, summary: `已向 ${player} 发送停止指令（状态复核未变化）。`, verified: false, data: { player, state: after } };
  }
  return { ok: false, fallback: true, summary: '未识别的媒体操作' };
}

function winMediaKey(vk) {
  return `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class AstraMediaKey {
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
}
"@
[AstraMediaKey]::keybd_event(${vk}, 0, 0, [UIntPtr]::Zero)
[AstraMediaKey]::keybd_event(${vk}, 0, 2, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 80
`;
}

const MEDIA_VK = { playpause: 0xb3, next: 0xb0, prev: 0xb1, stop: 0xb2 };
const MEDIA_LABEL = { playpause: '播放/暂停', next: '下一首', prev: '上一首', stop: '停止播放' };

const mediaSkill = {
  name: 'media.control',
  title: '媒体播放控制',
  description: '暂停/继续、下一首、上一首、停止播放；macOS 控制 Spotify / Music 并读回状态，Windows 发送媒体键',
  platforms: ['darwin', 'win32'],
  risk: 'confirm',
  priority: 82,
  match: matchMedia,
  async run(params) {
    if (IS_MAC) return runMacMedia(params.action);
    if (IS_WIN) {
      const vk = MEDIA_VK[params.action];
      if (!vk) return { ok: false, fallback: true, summary: '未识别的媒体操作' };
      // 编译屏幕助手优先（keyvk 子命令）
      const h = await winHelper('keyvk', ['0x' + vk.toString(16), '1'], { timeout: 12000 });
      if (h) {
        if (!h.ok) return { ok: false, summary: `发送${MEDIA_LABEL[params.action]}媒体键失败：` + (h.error || '未知错误'), verified: false };
        return { ok: true, summary: `已发送${MEDIA_LABEL[params.action]}媒体键（Windows 暂不支持读回播放状态，未复核）。`, verified: false };
      }
      const r = await ps(winMediaKey(vk), 12000);
      if (r.code !== 0) return { ok: false, summary: `发送${MEDIA_LABEL[params.action]}媒体键失败：` + (r.stderr || '').trim().slice(0, 120), verified: false };
      return { ok: true, summary: `已发送${MEDIA_LABEL[params.action]}媒体键（Windows 暂不支持读回播放状态，未复核）。`, verified: false };
    }
    return { ok: false, fallback: true, summary: '当前系统暂不支持媒体控制' };
  },
};

module.exports = [mediaSkill];