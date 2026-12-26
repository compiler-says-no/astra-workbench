'use strict';

/**
 * 浏览器标签页确定性技能：列出标签、新建标签、切换到上/下一个标签、关闭当前标签。
 * 枚举类操作走浏览器 AppleScript / UIA 读回；纯切换/新建用对应快捷键。
 */

const screen = require('../screen');
const { getForegroundApp, isSelfForeground } = require('./util');

function matchBrowserTabs(text) {
  const t = text;
  let m = t.match(/^(?:请|帮我|帮忙|麻烦|给我)?\s*(?:列出|列出所有|看看|查看|查一下|显示)\s*(?:浏览器)?\s*(?:标签页|标签|tab\s*页?)\s*(?:有哪些|列表|清单|情况)?\s*[。！!]?$/i);
  if (m) return { action: 'list' };
  m = t.match(/^(?:请|帮我|帮忙|麻烦|给我)?\s*(?:新建|打开|新增|开一个)\s*(?:一个)?\s*(?:浏览器)?\s*标签页?\s*[。！!]?$/);
  if (m) return { action: 'new' };
  m = t.match(/^(?:请|帮我|帮忙|麻烦|给我)?\s*(?:切到|切换到|跳到|打开)?\s*(下一个|下个|下一个)\s*(?:浏览器)?\s*标签页?\s*[。！!]?$/);
  if (m) return { action: 'next' };
  m = t.match(/^(?:请|帮我|帮忙|麻烦|给我)?\s*(?:切到|切换到|跳到|打开)?\s*(上一个|上个|上一个)\s*(?:浏览器)?\s*标签页?\s*[。！!]?$/);
  if (m) return { action: 'prev' };
  m = t.match(/^(?:请|帮我|帮忙|麻烦|给我)?\s*(?:关闭|关掉|关上)\s*(?:当前|这个|当前)?\s*(?:浏览器)?\s*标签页?\s*[。！!]?$/);
  if (m) return { action: 'close' };
  return null;
}

const browserTabsSkill = {
  name: 'browser.tabs',
  title: '浏览器标签页',
  description: '列出、新建、切换上下标签或关闭当前标签页',
  platforms: ['darwin', 'win32'],
  risk: 'confirm',
  priority: 78,
  match: matchBrowserTabs,
  async run(params) {
    const action = params.action;
    const mod = process.platform === 'darwin' ? 'cmd' : 'ctrl';

    if (action === 'list') {
      const r = await screen.browserTabs('list');
      if (r.error) return { ok: false, fallback: true, summary: r.error };
      if (!r.tabs || !r.tabs.length) {
        return { ok: true, summary: `${r.app || '浏览器'}当前没有打开的标签页（已读取确认）。`, verified: true };
      }
      const lines = r.tabs.map((t) => `${t.index}. ${t.title || '(无标题)'}${t.url ? ' — ' + t.url : ''}`);
      return {
        ok: true,
        summary: `${r.app || '浏览器'} · 当前第 ${r.active || '-'} 个标签（共 ${r.tabs.length} 个）：\n` + lines.join('\n'),
        verified: true,
        data: { active: r.active, count: r.tabs.length, tabs: r.tabs },
      };
    }

    const keyMap = { new: mod + '+t', next: 'ctrl+tab', prev: 'ctrl+shift+tab', close: mod + '+w' };
    const label = { new: '新建标签页', next: '下一个标签页', prev: '上一个标签页', close: '关闭当前标签页' };
    const fg = await getForegroundApp();
    if (isSelfForeground(fg)) return { ok: false, fallback: true, summary: '当前前台是工作台自身，浏览器标签操作需在浏览器前台执行，已交给通用流程' };
    const keys = keyMap[action];
    const r = await screen.keyPress(keys);
    if (r.error) return { ok: false, summary: label[action] + '失败：' + r.error, verified: false };
    return { ok: true, summary: `已发送${label[action]}指令（标签状态未复核）。`, verified: false, data: { action, keys } };
  },
};

module.exports = [browserTabsSkill];
