'use strict';

/**
 * 剪贴板确定性技能：读取剪贴板、把指定文字写入剪贴板（只写入，不触发粘贴）。
 * 写入后回读比对，确保复核一致。
 */

const screen = require('../screen');

function stripQuote(t) {
  return String(t || '').trim().replace(/^["'“”‘’「」]+|["'“”‘’「」]+$/g, '');
}

function matchClipboardRead(text) {
  if (/^(?:请|帮我|帮忙|麻烦|给我)?\s*(?:看看|读取|查一下|查看|读一下)?\s*剪贴板(?:里|里面|中)?(?:是|有)?(?:什么|内容|东西|文字|复制了什么|刚才复制的什么)?[。！!]?$/.test(text)) return {};
  if (/^剪贴板(?:内容|里是什么)$/.test(text)) return {};
  return null;
}

const clipboardReadSkill = {
  name: 'clipboard.read',
  title: '读取剪贴板',
  description: '读取当前剪贴板里的文字内容（只读，直接回读复核）',
  platforms: ['darwin', 'win32'],
  risk: 'read',
  priority: 66,
  match: matchClipboardRead,
  async run() {
    const r = await screen.readClipboard();
    if (r.error) return { ok: false, fallback: true, summary: r.error };
    const text = String(r.text || '');
    if (!text.trim()) return { ok: true, summary: '剪贴板当前是空的（已读取确认）。', verified: true };
    return { ok: true, summary: `剪贴板内容（${text.length} 字符）：\n${text.slice(0, 2000)}`, verified: true, data: { length: text.length } };
  },
};

function matchClipboardWrite(text) {
  // 必须带明确要复制的文字（引号包裹，或「把…复制到剪贴板」句式），避免和快捷键「复制当前选中」混淆
  let m = text.match(/^(?:请|帮我|帮忙|麻烦|给我)?\s*把\s*[「"“”‘’「」]?(.+?)[」"“”‘’「」]?\s*复制到剪贴板\s*[。！!]?$/);
  if (m && m[1]) return { text: stripQuote(m[1]) };
  m = text.match(/^(?:请|帮我|帮忙|麻烦|给我)?\s*复制\s*[「"“”‘’「」]?(.+?)[」"“”‘’「」]?\s*到剪贴板\s*[。！!]?$/);
  if (m && m[1]) return { text: stripQuote(m[1]) };
  m = text.match(/^(?:请|帮我|帮忙|麻烦|给我)?\s*剪贴板写入\s*[「"“”‘’「」]?(.+?)[」"“”‘’「」]?\s*[。！!]?$/);
  if (m && m[1]) return { text: stripQuote(m[1]) };
  return null;
}

const clipboardWriteSkill = {
  name: 'clipboard.write',
  title: '写入剪贴板',
  description: '把指定文字复制到剪贴板（不执行粘贴），写入后回读比对复核',
  platforms: ['darwin', 'win32'],
  risk: 'confirm',
  priority: 66,
  match: matchClipboardWrite,
  async run(params) {
    const text = String(params.text || '');
    if (!text) return { ok: false, fallback: true, summary: '没有要复制的文字内容' };
    if (text.length > 4000) return { ok: false, fallback: true, summary: '单次写入剪贴板内容过长（超过 4000 字），请分段复制' };
    const w = await screen.writeClipboard(text);
    if (w.error) return { ok: false, summary: w.error, verified: false };
    const back = await screen.readClipboard();
    if (!back.error && String(back.text || '') === text) {
      return { ok: true, summary: `已把「${text.slice(0, 60)}」写入剪贴板，并已回读比对一致。`, verified: true, data: { length: text.length } };
    }
    return { ok: true, summary: `已写入剪贴板（回读比对未通过，请确认）。`, verified: false, data: { length: text.length } };
  },
};

module.exports = [clipboardReadSkill, clipboardWriteSkill];
