'use strict';
/* 本地存储层：配置与对话拆分 + 配额不足时的渐进清理。
 * 纯逻辑模块（可注入 kv 与回调），Node 单测见 test/storage-quota.test.js。
 * 图片等大附件不再进 localStorage：先落盘到服务端 data/attachments/，消息里只存 { mime, ref } 引用。 */
(function (root) {
  const LS_KEY_CFG = 'astra_workbench_v1_cfg';
  const LS_KEY_CONVS = 'astra_workbench_v1_convs';
  const KEEP_MSGS = 30; // 空间仍不足时，每个对话至少保留的最近消息数
  const SECRET_SENTINEL = '__astra_secret__'; // API Key 已迁入 safeStorage 的哨兵值

  /**
   * 密钥拆分（纯函数）：把 profiles 里的明文 apiKey 挑出来待加密存储，原位替换为哨兵。
   * 返回 { writes: [{ key, value }], changed }；useSecrets 为 false 时不做任何事。
   * 调用方负责把 writes 经安全通道（Electron safeStorage）落盘，成功后重存配置。
   */
  function splitSecrets(profiles, useSecrets) {
    const writes = [];
    if (!useSecrets || !Array.isArray(profiles)) return { writes, changed: false };
    for (const p of profiles) {
      if (!p || typeof p.apiKey !== 'string' || !p.apiKey) continue;
      if (p.apiKey === SECRET_SENTINEL) continue;
      writes.push({ key: `${p.id}:apiKey`, value: p.apiKey });
      p.apiKey = SECRET_SENTINEL;
    }
    return { writes, changed: writes.length > 0 };
  }

  function isQuotaError(err) {
    if (!err) return false;
    if (err.name === 'QuotaExceededError' || err.name === 'NS_ERROR_DOM_QUOTA_REACHED') return true;
    return /quota|存储空间/i.test(String(err && err.message || ''));
  }

  function createStorage(kv, hooks) {
    hooks = hooks || {};
    let quotaWarned = false;
    function warnOnce(msg) {
      if (quotaWarned) return;
      quotaWarned = true;
      if (typeof hooks.toast === 'function') hooks.toast(msg);
    }

    // 配置体积小，超限直接放弃（不应发生）
    function saveCfg(state) {
      try {
        kv.setItem(LS_KEY_CFG, JSON.stringify({
          profiles: state.profiles,
          settings: state.settings,
          activeProfileId: state.activeProfileId,
        }));
        return true;
      } catch (_) {
        return false;
      }
    }

    // 对话存储：满了从最旧的非当前对话开始整段清理；仍不够则每个对话保留最近 KEEP_MSGS 条
    function saveConvs(state) {
      const payload = () => JSON.stringify({ conversations: state.conversations, activeConversationId: state.activeConversationId });
      const put = () => kv.setItem(LS_KEY_CONVS, payload());
      try {
        put();
        return { ok: true, prunedConvos: 0, trimmedMsgs: 0 };
      } catch (err) {
        if (!isQuotaError(err)) return { ok: false, prunedConvos: 0, trimmedMsgs: 0 };
      }
      const activeId = state.activeConversationId;
      let prunedConvos = 0;
      while (state.conversations.length > 1) {
        const oldest = state.conversations.find((c) => c.id !== activeId);
        if (!oldest) break;
        state.conversations = state.conversations.filter((c) => c !== oldest);
        prunedConvos += 1;
        try {
          put();
          return { ok: true, prunedConvos, trimmedMsgs: 0 };
        } catch (_) { /* 继续裁 */ }
      }
      let trimmedMsgs = 0;
      for (const c of state.conversations) {
        if (Array.isArray(c.messages) && c.messages.length > KEEP_MSGS) {
          trimmedMsgs += c.messages.length - KEEP_MSGS;
          c.messages = c.messages.slice(-KEEP_MSGS);
        }
      }
      try {
        put();
        return { ok: true, prunedConvos, trimmedMsgs };
      } catch (_) {
        return { ok: false, prunedConvos, trimmedMsgs };
      }
    }

    // 清理发生后给出一次性提示（不重复打扰）
    function notify(result) {
      if (result && result.ok && (result.prunedConvos > 0 || result.trimmedMsgs > 0)) {
        warnOnce('本地存储空间不足：已自动清理较早的对话记录，模型配置不受影响');
      }
    }

    return { LS_KEY_CFG, LS_KEY_CONVS, KEEP_MSGS, saveCfg, saveConvs, notify, isQuotaError };
  }

  const api = { createStorage, splitSecrets, SECRET_SENTINEL, LS_KEY_CFG, LS_KEY_CONVS };
  root.AstraStorage = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
