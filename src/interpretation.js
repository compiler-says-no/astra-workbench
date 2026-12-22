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

const CHECKPOINT_EVERY = 20; // 长会话每 N 条自动检查点一次

/** 长会话检查点：进行中就把当前内容快照落盘（崩溃恢复用），不改变会话状态。 */
function checkpointSession(id, opts = {}) {
  const s = getSession(id);
  if (!s) return { error: '同传会话不存在或已结束' };
  const snapshot = {
    id: s.id,
    sourceLang: s.sourceLang,
    targetLang: s.targetLang,
    createdAt: s.createdAt,
    checkpointAt: Date.now(),
    active: s.active,
    entries: s.entries.map((e) => ({ t_ms: e.t_ms, source: e.source, translation: e.translation || '' })),
    note: '进行中检查点快照',
  };
  try {
    fs.mkdirSync(DIR(), { recursive: true });
    fs.writeFileSync(archiveFile(s.id), JSON.stringify(snapshot, null, 2), 'utf8');
    s.saved = true;
    if (!opts.silent) s.updatedAt = Date.now();
    return { ok: true, checkpointAt: snapshot.checkpointAt, entries: s.entries.length };
  } catch (err) {
    return { error: '检查点落盘失败：' + (err && err.message ? err.message : String(err)) };
  }
}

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

/** 追加一条原文；返回新条目索引与条目。长会话每 CHECKPOINT_EVERY 条自动落盘一次检查点（30 分钟旁白级别的会话不怕进程重启丢全部内容）。 */
function addEntry(id, source) {
  const s = getSession(id);
  if (!s) return { error: '同传会话不存在或已结束' };
  if (!s.active) return { error: '同传会话已结束' };
  const text = String(source || '').trim();
  if (!text) return { error: '原文为空' };
  const entry = { t_ms: Date.now(), source: text, translation: '' };
  s.entries.push(entry);
  s.updatedAt = Date.now();
  let checkpointed = false;
  if (s.entries.length % CHECKPOINT_EVERY === 0) {
    const cp = checkpointSession(id, { silent: true });
    checkpointed = !cp.error;
  }
  return { index: s.entries.length - 1, entry, checkpointed };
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

/* ------------------------------ 纪要导出与历史回览 ------------------------------ */

/** 时间戳格式化：mm:ss（超一小时 h:mm:ss） */
function fmtT(ms, base) {
  const t = Math.max(0, Math.round((ms - base) / 1000));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/**
 * 结束后纪要导出：Markdown（默认）或 JSON，写到 <DIR>/<id>-minutes.<ext>。
 * 进行中的会话也可导出（标注"未结束"）；会话内译文一并写入，归档会话只有原文。
 */
function exportMinutes(id, opts = {}) {
  const s = getSession(id);
  let entries;
  let meta = {};
  if (s) {
    entries = s.entries.map((e) => ({ t_ms: e.t_ms, source: e.source, translation: e.translation || '' }));
    meta = { sourceLang: s.sourceLang, targetLang: s.targetLang, createdAt: s.createdAt, active: s.active };
  } else {
    try {
      const file = archiveFile(id);
      if (!fs.existsSync(file)) return { error: '未找到同传记录' };
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      entries = (j.entries || []).map((e) => ({ t_ms: e.t_ms, source: e.source, translation: e.translation || '' }));
      meta = { sourceLang: j.sourceLang, targetLang: j.targetLang, createdAt: j.createdAt, active: Boolean(j.active) };
    } catch (err) {
      return { error: '读取归档失败：' + (err && err.message ? err.message : String(err)) };
    }
  }
  if (!entries.length) return { error: '会话没有可导出的内容' };
  const base = meta.createdAt || entries[0].t_ms;
  const fmt = String(opts.format || 'md').toLowerCase();
  const title = `同传纪要 ${id}`;
  let body;
  let ext;
  if (fmt === 'json') {
    ext = 'json';
    body = JSON.stringify({ id, ...meta, stoppedAt: Date.now(), entries }, null, 2);
  } else {
    ext = 'md';
    const lines = [
      `# ${title}`,
      '',
      `- 原文语言：${meta.sourceLang || 'zh-CN'}　译文语言：${meta.targetLang || '-'}　条目：${entries.length}`,
      `- 开始：${new Date(base).toLocaleString('zh-CN', { hour12: false })}${meta.active ? '　（会话进行中，此为阶段性纪要）' : ''}`,
      '',
      '| 时间 | 原文 | 译文 |',
      '| --- | --- | --- |',
    ];
    for (const e of entries) {
      const cell = (v) => String(v || '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
      lines.push(`| ${fmtT(e.t_ms, base)} | ${cell(e.source)} | ${cell(e.translation) || '-'} |`);
    }
    body = lines.join('\n') + '\n';
  }
  const out = path.join(DIR(), `${id}-minutes.${ext}`);
  try {
    fs.mkdirSync(DIR(), { recursive: true });
    fs.writeFileSync(out, body, 'utf8');
  } catch (err) {
    return { error: '纪要写入失败：' + (err && err.message ? err.message : String(err)) };
  }
  return { ok: true, path: out, format: ext, entries: entries.length };
}

/** 历史会话回览：归档目录里的全部记录（含进行中检查点），按停止/检查点时间倒序。 */
function listHistory(limit = 50) {
  const out = [];
  try {
    const dir = DIR();
    if (!fs.existsSync(dir)) return [];
    const files = fs.readdirSync(dir).filter((f) => /^itp-.+\.json$/.test(f) && !f.includes('-minutes.'));
    for (const f of files.slice(0, Math.max(1, Math.min(200, Number(limit) || 50)) * 2)) {
      try {
        const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        out.push({
          id: j.id,
          active: Boolean(j.active),
          sourceLang: j.sourceLang || '',
          targetLang: j.targetLang || '',
          createdAt: j.createdAt || 0,
          stoppedAt: j.stoppedAt || 0,
          checkpointAt: j.checkpointAt || 0,
          entryCount: Array.isArray(j.entries) ? j.entries.length : 0,
          preview: Array.isArray(j.entries) && j.entries.length ? String(j.entries[0].source || '').slice(0, 40) : '',
        });
      } catch (_) { /* 跳过损坏文件 */ }
    }
  } catch (_) { /* 目录不可读按空处理 */ }
  out.sort((a, b) => (b.stoppedAt || b.checkpointAt || 0) - (a.stoppedAt || a.checkpointAt || 0));
  return out.slice(0, Math.max(1, Math.min(200, Number(limit) || 50)));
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
  checkpointSession,
  exportMinutes,
  listHistory,
  reset,
  archiveFile,
  CHECKPOINT_EVERY,
};
