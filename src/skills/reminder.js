'use strict';

/**
 * 提醒事项确定性技能：在 macOS「提醒事项」默认列表新建一条提醒并回查确认。
 * Windows 提醒事项无可脚本化的稳定通道，显式回退给通用流程。
 * 当前版本只记录标题（日期/时间解析留待后续）。
 */

const { IS_MAC, IS_WIN, osa } = require('./util');

function cleanTitle(raw) {
  return String(raw || '').trim()
    .replace(/^["'“”‘’「」]+|["'“”‘’「」]+$/g, '')
    .replace(/^(?:一下|个|条)\s*/, '')
    .trim();
}

function matchReminder(text) {
  if (/什么|怎么|为什么|哪儿|哪里|吗|呢/.test(text)) return null;
  let m = text.match(/^(?:请|帮我|帮忙|麻烦|给我)?\s*提醒我\s*(?:一下|个|条)?\s*[：: ]?\s*(.+?)\s*[。！!]?$/);
  if (m && m[1]) { const title = cleanTitle(m[1]); if (title && !/然后|接着|之后|并且|点击|打开|输入|搜索/.test(title)) return { title }; }
  m = text.match(/^(?:请|帮我|帮忙|麻烦|给我)?\s*(?:新建|添加|记一个|加一条|记条)\s*(?:提醒事项|提醒|待办)\s*[：: ]?\s*(.+?)\s*[。！!]?$/);
  if (m && m[1]) { const title = cleanTitle(m[1]); if (title && !/然后|接着|之后|并且|点击|打开|输入|搜索/.test(title)) return { title }; }
  return null;
}

function esc(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

const reminderSkill = {
  name: 'reminder.create',
  title: '新建提醒事项',
  description: '在 macOS 提醒事项默认列表新建一条标题提醒，并回查确认；Windows 暂不支持',
  platforms: ['darwin', 'win32'],
  risk: 'confirm',
  priority: 67,
  match: matchReminder,
  async run(params) {
    const title = String(params.title || '');
    if (!title) return { ok: false, fallback: true, summary: '提醒事项内容为空' };
    if (title.length > 200) return { ok: false, fallback: true, summary: '提醒事项内容过长，请精简后再试' };

    if (IS_WIN) return { ok: false, fallback: true, summary: 'Windows 暂不支持脚本化新建提醒事项，已交给通用流程处理。' };

    if (!IS_MAC) return { ok: false, fallback: true, summary: '当前系统暂不支持提醒事项' };

    const safe = esc(title);
    const add = await osa(`tell application "Reminders"\nmake new reminder at default list with properties {name:"${safe}"}\nend tell`, 8000);
    if (add.code !== 0) {
      return { ok: false, fallback: true, summary: `新建提醒失败：${(add.stderr || '').trim().slice(0, 120) || 'AppleScript 失败'}` };
    }
    const check = await osa(`tell application "Reminders" to get name of reminders in default list whose name is "${safe}"`, 6000);
    const found = check.code === 0 && String(check.stdout || '').trim().length > 0;
    return {
      ok: true,
      summary: found ? `已在提醒事项中添加「${title}」，并已回查确认。` : `已请求添加提醒「${title}」（回查未读到，可能需要稍后确认）。`,
      verified: found,
      data: { title },
    };
  },
};

module.exports = [reminderSkill];
