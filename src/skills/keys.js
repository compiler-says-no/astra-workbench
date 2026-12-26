'use strict';

/**
 * 输入与按键类确定性技能（由 Skydive 旧硬编码快速通道迁入注册表）：
 *  - nav.quickkeys：固定快捷键（复制/粘贴/剪切/撤销/重做/全选/保存/回车/Esc/方向切换等）
 *  - input.type：纯文字输入
 *  - scroll.pane：纯滚动
 * 这些动作不读回状态，结果如实标注未复核；复合指令（然后/输入/搜索/点击）不接管。
 */

const screen = require('../screen');
const { getForegroundApp, isSelfForeground } = require('./util');

const IS_MAC = process.platform === 'darwin';
const MOD = IS_MAC ? 'cmd' : 'ctrl';

/** 焦点依赖类动作：前台若是工作台自身则不接管，避免把键/字打到自己身上。 */
async function selfFrontGuard(summary) {
  const fg = await getForegroundApp();
  if (isSelfForeground(fg)) return { ok: false, fallback: true, summary: summary || '当前前台是工作台自身，该操作需在目标应用中执行，已交给通用流程' };
  return null;
}

/* ------------------------------ 1. 固定快捷键 ------------------------------ */

const QUICK_KEYS = [
  { action: 'copy', re: /^(?:请|帮我|帮忙|麻烦)?\s*(?:复制|拷贝)(?:一下)?[。！]?$/, keys: MOD + '+c', label: '复制' },
  { action: 'paste', re: /^(?:请|帮我|帮忙|麻烦)?\s*粘贴(?:一下)?[。！]?$/, keys: MOD + '+v', label: '粘贴' },
  { action: 'cut', re: /^(?:请|帮我|帮忙|麻烦)?\s*剪切(?:一下)?[。！]?$/, keys: MOD + '+x', label: '剪切' },
  { action: 'undo', re: /^(?:请|帮我|帮忙|麻烦)?\s*撤销(?:一下|上一步)?[。！]?$/, keys: MOD + '+z', label: '撤销' },
  { action: 'redo', re: /^(?:请|帮我|帮忙|麻烦)?\s*重做[。！]?$/, keys: MOD + '+shift+z', label: '重做' },
  { action: 'select_all', re: /^(?:请|帮我|帮忙|麻烦)?\s*全选[。！]?$/, keys: MOD + '+a', label: '全选' },
  { action: 'save', re: /^(?:请|帮我|帮忙|麻烦)?\s*保存(?:一下)?[。！]?$/, keys: MOD + '+s', label: '保存' },
  { action: 'enter', re: /^(?:请|帮我|帮忙|麻烦)?\s*(?:回车|确认|确定)(?:一下)?[。！]?$/, keys: 'Enter', label: '回车' },
  { action: 'escape', re: /^(?:请|帮我|帮忙|麻烦)?\s*(?:取消|退出输入)[。！]?$/, keys: 'Escape', label: 'Esc' },
  { action: 'backspace', re: /^(?:请|帮我|帮忙|麻烦)?\s*退格[。！]?$/, keys: 'Backspace', label: '退格' },
  { action: 'switch_app', re: /^(?:请|帮我|帮忙|麻烦)?\s*(?:切换应用|切到上一个应用|切应用|切换上一个应用)[。！]?$/, keys: MOD + '+tab', label: '切换应用' },
  { action: 'new_window', re: /^(?:请|帮我|帮忙|麻烦)?\s*新建窗口[。！]?$/, keys: MOD + '+n', label: '新建窗口' },
  { action: 'zoom_in', re: /^(?:请|帮我|帮忙|麻烦)?\s*(?:放大|放大一点|放大页面)[。！]?$/, keys: MOD + '+=', label: '放大' },
  { action: 'zoom_out', re: /^(?:请|帮我|帮忙|麻烦)?\s*(?:缩小|缩小一点|缩小页面)[。！]?$/, keys: MOD + '+-', label: '缩小' },
  { action: 'refresh', re: /^(?:请|帮我|帮忙|麻烦)?\s*(?:刷新|刷新页面)[。！]?$/, keys: MOD + '+r', label: '刷新' },
  { action: 'show_desktop', re: /^(?:请|帮我|帮忙|麻烦)?\s*(?:回到桌面|显示桌面)[。！]?$/, keys: 'F11', label: '显示桌面' },
];

function matchQuickKeys(text) {
  for (const item of QUICK_KEYS) {
    if (item.re.test(text)) return { action: item.action, keys: item.keys, label: item.label };
  }
  return null;
}

const quickKeysSkill = {
  name: 'nav.quickkeys',
  title: '固定快捷键',
  description: '复制/粘贴/剪切/撤销/重做/全选/保存/回车/Esc/切换应用等固定按键操作',
  platforms: ['darwin', 'win32'],
  risk: 'confirm',
  priority: 60,
  match: matchQuickKeys,
  async run(params) {
    const blocked = await selfFrontGuard();
    if (blocked) return blocked;
    const r = await screen.keyPress(params.keys);
    if (r.error) return { ok: false, summary: params.label + '失败：' + r.error, verified: false };
    return { ok: true, summary: `已发送${params.label}快捷键（${params.keys}，前台状态未复核）`, verified: false, data: { action: params.action, keys: params.keys } };
  },
};

/* ------------------------------ 2. 纯文字输入 ------------------------------ */

function stripQuote(t) {
  return String(t || '').trim().replace(/^["'“”‘’「」]+|["'“”‘’「」]+$/g, '');
}

function matchType(text) {
  const m = text.match(/^(?:请|帮我|帮忙|麻烦)?\s*(?:输入|键入|打字)\s*(?:一下)?\s*[：: ]?\s*(.+?)\s*[。！!]?$/);
  if (!m || !m[1]) return null;
  if (/打开|窗口|应用|浏览器|然后|接着|之后|并且|点击|回车|按键|搜索|粘贴|保存|发送/.test(m[1])) return null;
  const value = stripQuote(m[1]);
  if (!value) return null;
  return { text: value };
}

const inputTypeSkill = {
  name: 'input.type',
  title: '输入文字',
  description: '在当前焦点处直接输入指定文字（不负责先点选输入框）',
  platforms: ['darwin', 'win32'],
  risk: 'confirm',
  priority: 58,
  match: matchType,
  async run(params) {
    const blocked = await selfFrontGuard();
    if (blocked) return blocked;
    const text = String(params.text || '');
    if (text.length > 4000) return { ok: false, fallback: true, summary: '单次输入文字过长（超过 4000 字），请分段输入' };
    const r = await screen.typeText(text);
    if (r.error) return { ok: false, fallback: true, summary: r.error };
    return { ok: true, summary: `已向当前焦点输入「${text.slice(0, 60)}」（前台状态未复核）`, verified: false, data: { length: text.length } };
  },
};

/* ------------------------------ 3. 纯滚动 ------------------------------ */

function matchScroll(text) {
  const m = text.match(/^(?:请|帮我|帮忙|麻烦)?\s*(向上|往上|向下|往下|向左|往左|向右|往右|上|下|左|右)?\s*(?:滚动|滚|滑动|滑)\s*(.*)$/);
  if (!m) return null;
  const rest = m[2] || '';
  if (/打开|输入|搜索|点击|保存/.test(rest)) return null;
  const dirRaw = m[1] || '下';
  const direction = /上/.test(dirRaw) ? 'up' : /左/.test(dirRaw) ? 'left' : /右/.test(dirRaw) ? 'right' : 'down';
  const numM = rest.match(/(\d+)/);
  const amount = Math.min(Math.max(numM ? Number(numM[1]) : 5, 1), 30);
  return { direction, amount };
}

const scrollSkill = {
  name: 'scroll.pane',
  title: '滚动页面',
  description: '在当前窗口向上/下/左/右滚动指定格数',
  platforms: ['darwin', 'win32'],
  risk: 'confirm',
  priority: 57,
  match: matchScroll,
  async run(params) {
    const blocked = await selfFrontGuard();
    if (blocked) return blocked;
    const r = await screen.scroll(params.direction, params.amount);
    if (r.error) return { ok: false, fallback: true, summary: r.error };
    const label = { up: '向上', down: '向下', left: '向左', right: '向右' }[params.direction];
    return { ok: true, summary: `已${label}滚动 ${params.amount} 格（前台状态未复核）`, verified: false, data: { direction: params.direction, amount: params.amount } };
  },
};

module.exports = [quickKeysSkill, inputTypeSkill, scrollSkill];
