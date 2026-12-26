'use strict';

/**
 * 窗口类确定性技能：当前窗口最小化 / 最大化 / 还原 / 关闭，以及窗口分屏布局（左/右/上/下/居中）。
 * 窗口状态在部分平台无法可靠读回，结果会如实标注未复核。
 */

const screen = require('../screen');
const { getForegroundApp, isSelfForeground } = require('./util');

async function selfFrontGuard() {
  const fg = await getForegroundApp();
  if (isSelfForeground(fg)) return { ok: false, fallback: true, summary: '当前前台是工作台自身，窗口操作需作用于目标应用窗口，已交给通用流程' };
  return null;
}

/* ------------------------------ 1. 窗口状态 ------------------------------ */

const WINDOW_ACTS = [
  ['minimize', /最小化|收起窗口/],
  ['maximize', /最大化|全屏显示|全屏/],
  ['restore', /还原窗口|恢复窗口|从最小化恢复|还原/],
  ['close', /关闭|关掉|关上/],
];

function matchWindowManage(text) {
  const t = text;
  if (!/窗口/.test(t)) return null;
  for (const [action, re] of WINDOW_ACTS) {
    if (re.test(t)) return { action };
  }
  return null;
}

const STATE_LABEL = { minimize: '最小化', maximize: '最大化', restore: '还原', close: '关闭' };

const windowManageSkill = {
  name: 'window.manage',
  title: '窗口状态控制',
  description: '最小化、最大化、还原或关闭当前前台窗口',
  platforms: ['darwin', 'win32'],
  risk: 'confirm',
  priority: 72,
  match: matchWindowManage,
  async run(params) {
    const blocked = await selfFrontGuard();
    if (blocked) return blocked;
    const action = params.action;
    if (action === 'close') {
      const keys = process.platform === 'darwin' ? 'cmd+w' : 'ctrl+w';
      const r = await screen.keyPress(keys);
      if (r.error) return { ok: false, summary: '关闭窗口失败：' + r.error, verified: false };
      return { ok: true, summary: '已发送关闭窗口指令（窗口状态未复核）。', verified: false };
    }
    const state = action === 'restore' ? 'restore' : action;
    const r = await screen.windowState(state);
    if (r.error) return { ok: false, fallback: true, summary: r.error };
    return { ok: true, summary: `当前窗口已${STATE_LABEL[action]}（窗口状态未复核）。`, verified: false, data: { action } };
  },
};

/* ------------------------------ 2. 窗口分屏布局 ------------------------------ */

const TILE_POS = [
  { pos: 'left', re: /左半屏|放到左边|窗口靠左|靠左分屏|左分屏|贴到左边/ },
  { pos: 'right', re: /右半屏|放到右边|窗口靠右|靠右分屏|右分屏|贴到右边/ },
  { pos: 'top', re: /上半屏|放到上面|窗口靠上|上分屏/ },
  { pos: 'bottom', re: /下半屏|放到下面|窗口靠下|下分屏/ },
  { pos: 'center', re: /窗口居中|居中显示|放到屏幕中间/ },
];

function matchWindowTile(text) {
  const t = text;
  if (!/(分屏|半屏|放到|贴到|靠左|靠右|靠上|靠下|居中|并排|窗口)/.test(t)) return null;
  for (const item of TILE_POS) {
    if (item.re.test(t)) return { position: item.pos };
  }
  return null;
}

const TILE_LABEL = { left: '左半屏', right: '右半屏', top: '上半屏', bottom: '下半屏', center: '居中' };

const windowTileSkill = {
  name: 'window.tile',
  title: '窗口分屏布局',
  description: '把当前窗口放到左/右/上/下半屏或居中',
  platforms: ['darwin', 'win32'],
  risk: 'confirm',
  priority: 71,
  match: matchWindowTile,
  async run(params) {
    const blocked = await selfFrontGuard();
    if (blocked) return blocked;
    const r = await screen.windowTile(params.position);
    if (r.error) return { ok: false, fallback: true, summary: r.error };
    const win = r.window || {};
    return {
      ok: true,
      summary: `已请求把当前窗口放到${TILE_LABEL[params.position]}（${Math.round(win.w || 0)}x${Math.round(win.h || 0)}，未复核）。`,
      verified: false,
      data: { position: params.position, window: win },
    };
  },
};

module.exports = [windowManageSkill, windowTileSkill];
