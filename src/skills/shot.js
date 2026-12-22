'use strict';

/**
 * 截图确定性技能：对当前屏幕截图并回传内存快照（不落盘）。
 * 复核依据：返回快照中确实带图片数据。
 */

const screen = require('../screen');

function matchScreenshot(text) {
  if (/^(?:请|帮我|帮忙|麻烦|给我)?\s*(?:截个图|截张图|截图|截屏|屏幕截图|截一下屏幕|截屏幕|截个屏幕图)\s*(?:一下|吧|呗)?[。！!]?$/.test(text)) return {};
  return null;
}

const screenshotSkill = {
  name: 'screenshot.capture',
  title: '屏幕截图',
  description: '对当前屏幕截一张图，返回快照供后续识别',
  platforms: ['darwin', 'win32'],
  risk: 'read',
  priority: 65,
  match: matchScreenshot,
  async run() {
    const r = await screen.screenshot();
    if (r.error) return { ok: false, fallback: true, summary: r.error };
    const img = r.images && r.images[0];
    if (!img || !img.data) return { ok: false, summary: '截图成功但未返回图片数据。', verified: false };
    return {
      ok: true,
      summary: r.result || '已截取当前屏幕。',
      verified: true,
      data: { mime: img.mime, bytes: Math.round((img.data || '').length * 0.75) },
    };
  },
};

module.exports = [screenshotSkill];
