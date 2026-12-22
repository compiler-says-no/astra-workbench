'use strict';

/**
 * AI 同传会话状态机（确定性部分，不绑定模型提供商）。
 *
 * 约定（对齐豆包同传）：
 *  - 会话进行中异步进行，原文转写（source）持久化，译文（translation）只在会话内展示；
 *  - 结束后归档原文到 <DATA_DIR>/interpretations/<id>.json；重启不自动恢复进行中会话；
 *  - 翻译本身由前端经现有 LLM 通道完成，再回写译文，本模块只保管条目与状态。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DIR = () => {
  const dir = process.env.ASTRA_DATA_DIR || path.join(process.env.HOME || '/tmp', '.astra-workbench');
  return path.join(dir, 'interpretations');
};

const sessions = new Map();

function newId() {
  return 'itp-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
}

function normalizeLang(lang, fallback) {
  const l = String(lang || '').trim();
  return /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?$/.test(l) ? l : fallback;
}

function startSession(opts = {}) {
  const id = newId();
  const session = {
    id,
    active: true,
    sourceLang: normalizeLang(opts.sourceLang, 'zh-CN'),
    targetLang: normalizeLang(opts.targetLang, 'en-US'),
    speakTranslation: Boolean(opts.speakTranslation),
    entries: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
    saved: false,
  };
  sessions.set(id, session);
  return publicSession(session);
}

function getSession(id) {
  return sessions.get(String(id || '')) || null;
}

function publicSession(s) {
  if (!s) return null;
  return {
    id: s.id,
    active: s.active,
    sourceLang: s.sourceLang,
    targetLang: s.targetLang,
    speakTranslation: s.speakTranslation,
    entries: s.entries.slice(),
    entryCount: s.entries.length,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    saved: s.saved,
  };
}

/** 追加一条原文；返回新条目索引与条目。 */
function addEntry(id, source) {
  const s = getSession(id);
  if (!s) return { error: '同传会话不存在或已结束' };
  if (!s.active) return { error: '同传会话已结束' };
  const text = String(source || '').trim();
  if (!text) return { error: '原文为空' };
  const entry = { t_ms: Date.now(), source: text, translation: '' };
  s.entries.push(entry);
  s.updatedAt = Date.now();
  return { index: s.entries.length - 1, entry };
}

/** 回写某条译文（译文不持久化，仅会话内）。 */
function setTranslation(id, index, translation) {
  const s = getSession(id);
  if (!s) return { error: '同传会话不存在或已结束' };
  const i = Number(index);
  if (!Number.isInteger(i) || i < 0 || i >= s.entries.length) return { error: '条目索引无效' };
  s.entries[i].translation = String(translation || '').trim();
  s.updatedAt = Date.now();
  return { index: i, entry: s.entries[i] };
}

function updateSession(id, patch = {}) {
  const s = getSession(id);
  if (!s) return { error: '同传会话不存在或已结束' };
  if (patch.targetLang != null) s.targetLang = normalizeLang(patch.targetLang, s.targetLang);
  if (patch.sourceLang != null) s.sourceLang = normalizeLang(patch.sourceLang, s.sourceLang);
  if (patch.speakTranslation != null) s.speakTranslation = Boolean(patch.speakTranslation);
  s.updatedAt = Date.now();
  return publicSession(s);
}

function archiveFile(id) {
  return path.join(DIR(), `${id}.json`);
}

/** 结束会话并归档原文（不存译文）。 */
function stopSession(id) {
  const s = getSession(id);
  if (!s) return { error: '同传会话不存在或已结束' };
  s.active = false;
  s.updatedAt = Date.now();
  const archive = {
    id: s.id,
    sourceLang: s.sourceLang,
    targetLang: s.targetLang,
    createdAt: s.createdAt,
    stoppedAt: Date.now(),
    entries: s.entries.map((e) => ({ t_ms: e.t_ms, source: e.source })),
    note: '译文仅在会话内展示，未归档',
  };
  try {
    fs.mkdirSync(DIR(), { recursive: true });
    fs.writeFileSync(archiveFile(s.id), JSON.stringify(archive, null, 2), 'utf8');
    s.saved = true;
  } catch (err) {
    return { error: '归档原文失败：' + (err && err.message ? err.message : String(err)) };
  }
  return publicSession(s);
}

function getRecording(id) {
  const s = getSession(id);
  // 进行中：读内存（含会话内译文）；已结束：以归档原文为准，译文不回带
  if (s && s.active) return publicSession(s);
  try {
    const file = archiveFile(id);
    if (fs.existsSync(file)) {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      return { id: j.id, active: false, saved: true, archived: true, entries: (j.entries || []).map((e) => ({ t_ms: e.t_ms, source: e.source, translation: '' })), entryCount: (j.entries || []).length };
    }
  } catch (_) {}
  if (s) return publicSession(s);
  return { error: '未找到同传记录' };
}

function listSessions() {
  return Array.from(sessions.values()).filter((s) => s.active).map(publicSession);
}

/** 仅供测试：清空内存会话。 */
function reset() {
  sessions.clear();
}

module.exports = {
  startSession,
  addEntry,
  setTranslation,
  updateSession,
  stopSession,
  getRecording,
  listSessions,
  reset,
  archiveFile,
};
