'use strict';

/**
 * 口播旁白长录音管理器（录制闭环 / 对齐豆包 narrator 录制约定，纯逻辑可测、IO 注入）：
 *  - 长录音：底层录音器单次有上限（30s），长旁白按分块循环录制——每块录完立即转写，
 *    全程拼接为完整旁白文本；超过 maxMinutes 自动收束。
 *  - 实时字幕：每个分块转写完成即产出一条带时间戳的字幕行（不等停录）。
 *  - 并行：按会话 id 并行跑多路录音（如同时录操作口播 + 背景旁白），互不影响。
 *  - 如实失败：单块失败记为错误行并继续，连续失败达到阈值自动停止，不伪造文本。
 *
 * 边界：本模块不直接驱动麦克风/ASR；runChunk 由调用方注入（speech.transcribe / HTTP STT 等）。
 */

const crypto = require('crypto');

const CHUNK_MIN = 5;
const CHUNK_MAX = 30; // 与底层录音器单次上限一致
const MAX_MINUTES_DEFAULT = 30;
const FAIL_LIMIT = 3; // 连续失败次数达到即自动停止

function newId() {
  return 'nar-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
}

function createNarrationRecorder(opts = {}) {
  const runChunk = opts.runChunk;
  if (typeof runChunk !== 'function') throw new Error('runChunk（单块录音+转写）必须注入');
  const defaultChunk = Math.min(Math.max(Number(opts.chunkSeconds) || 30, CHUNK_MIN), CHUNK_MAX);
  const defaultMax = Number.isFinite(opts.maxMinutes) ? Math.max(0.5, opts.maxMinutes) : MAX_MINUTES_DEFAULT;
  const sessions = new Map();

  function normalizeChunk(s) {
    return Math.min(Math.max(Number(s) || defaultChunk, CHUNK_MIN), CHUNK_MAX);
  }

  /**
   * 启动一路旁白录音。opts: { name?, chunkSeconds?, maxMinutes?, locale? }
   * 立即返回会话句柄；录制循环在后台推进，status/lines 随时查。
   */
  function start(opts = {}) {
    const id = newId();
    const chunkSeconds = normalizeChunk(opts.chunkSeconds);
    const maxMinutes = Number.isFinite(opts.maxMinutes) ? Math.max(0.5, opts.maxMinutes) : defaultMax;
    const session = {
      id,
      name: String(opts.name || '口播旁白').trim() || '口播旁白',
      locale: String(opts.locale || 'zh-CN'),
      chunkSeconds,
      maxMinutes,
      state: 'recording', // recording | stopping | stopped
      startedAt: Date.now(),
      stoppedAt: 0,
      stopReason: '',
      chunks: [], // { t_ms, seconds, text, error? }
      failStreak: 0,
      _pump: null,
    };
    sessions.set(id, session);
    session._pump = pump(session);
    return publicSession(session);
  }

  async function pump(s) {
    while (s.state === 'recording') {
      const elapsedMin = (Date.now() - s.startedAt) / 60000;
      if (elapsedMin >= s.maxMinutes) {
        finish(s, '达到时长上限（' + s.maxMinutes + ' 分钟）自动收束');
        return;
      }
      let r;
      try {
        r = await runChunk({ seconds: s.chunkSeconds, locale: s.locale, index: s.chunks.length });
      } catch (e) {
        r = { error: (e && e.message) || String(e) };
      }
      // 本块结果如实入账（即使期间请求了停止，"当前块录完即收"）
      if (r && r.error) {
        s.failStreak += 1;
        s.chunks.push({ t_ms: Date.now(), seconds: s.chunkSeconds, text: '', error: String(r.error).slice(0, 200) });
        if (s.state === 'recording' && s.failStreak >= FAIL_LIMIT) {
          finish(s, '连续 ' + s.failStreak + ' 块录音/转写失败，自动停止（不伪造文本）');
          return;
        }
      } else {
        s.failStreak = 0;
        const text = String((r && r.text) || '').trim();
        s.chunks.push({ t_ms: Date.now(), seconds: s.chunkSeconds, text });
      }
      // 块数守卫：块数×块长即总时长，达到上限即收束（不依赖时钟，也防紧密循环）
      const cap = Math.max(1, Math.ceil((s.maxMinutes * 60) / s.chunkSeconds));
      if (s.state === 'recording' && s.chunks.length >= cap) {
        finish(s, '达到时长上限（' + s.maxMinutes + ' 分钟）自动收束');
        return;
      }
      if (s.state !== 'recording') return;
    }
  }

  function finish(s, reason) {
    if (s.state === 'stopped') return;
    s.state = 'stopped';
    s.stoppedAt = Date.now();
    s.stopReason = reason || '';
  }

  /** 请求停止：当前块录完即收（不等下一块）。 */
  function stop(id, reason) {
    const s = sessions.get(String(id || ''));
    if (!s) return { error: '旁白会话不存在' };
    if (s.state === 'recording') s.state = 'stopping';
    finish(s, reason || '手动停止');
    return publicSession(s);
  }

  function get(id) {
    const s = sessions.get(String(id || ''));
    return s ? publicSession(s) : null;
  }

  function list() {
    return Array.from(sessions.values()).map(publicSession);
  }

  function publicSession(s) {
    return {
      id: s.id,
      name: s.name,
      locale: s.locale,
      chunkSeconds: s.chunkSeconds,
      maxMinutes: s.maxMinutes,
      state: s.state === 'stopping' ? 'stopping' : s.state,
      startedAt: s.startedAt,
      stoppedAt: s.stoppedAt,
      stopReason: s.stopReason,
      elapsedMs: (s.stoppedAt || Date.now()) - s.startedAt,
      chunkCount: s.chunks.length,
      lines: subtitleLines(s),
      transcript: transcript(s),
      failStreak: s.failStreak,
    };
  }

  /** 实时字幕：每个已转写分块一行（带时间戳与时长），错误块如实标注。 */
  function subtitleLines(s) {
    const base = s.startedAt;
    return s.chunks.map((c, i) => ({
      index: i,
      t_ms: c.t_ms,
      offset_ms: c.t_ms - base,
      seconds: c.seconds,
      text: c.text,
      error: c.error || '',
      empty: !c.text && !c.error,
    }));
  }

  /** 全量旁白文本（按块顺序拼接），供 buildBlocks 的 narration 使用。 */
  function transcript(s) {
    return s.chunks.map((c) => c.text).filter(Boolean).join('\n').trim();
  }

  function _raw(id) {
    return sessions.get(String(id || '')) || null;
  }

  /** 仅供测试：清空全部会话（不等待后台 pump）。 */
  function reset() {
    for (const s of sessions.values()) finish(s, 'reset');
    sessions.clear();
  }

  return { start, stop, get, list, reset, _raw, CHUNK_MIN, CHUNK_MAX, MAX_MINUTES_DEFAULT, FAIL_LIMIT };
}

module.exports = { createNarrationRecorder, newId, CHUNK_MIN, CHUNK_MAX, MAX_MINUTES_DEFAULT, FAIL_LIMIT };
