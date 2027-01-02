/**
 * agent-core.js — Agent 决策核心纯函数模块
 *
 * 从 app.js 抽出的与 DOM / 状态无关的决策逻辑，浏览器（window.AgentCore）
 * 与 Node（module.exports）双端可用，便于 DOM 外单元测试。
 * 所有函数均为纯函数：不读全局 state、不发请求、不渲染。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AgentCore = api;
})(typeof self !== 'undefined' ? self : this, function () {
  /* ------------------------------ 工具错误分类 ------------------------------ */

  // 工具失败分类：权限/参数/忙/超时/未知，按错误文案线索归类，给模型对应兜底指引（不改变中断行为）
  function classifyToolError(msg) {
    const m = String(msg || '').toLowerCase();
    if (/权限|只读|拒绝|denied|forbidden|eacces|permission|not allowed|unauthorized|403/.test(m)) return 'permission';
    if (/缺少|不能为空|参数|不存在|未找到|enoent|enotdir|not found|missing|invalid argument|old_text|400/.test(m)) return 'args';
    if (/忙|busy|占用|locked|eagain|429|rate|限流|too many|retry later/.test(m)) return 'busy';
    if (/超时|timeout|abort|timed out|econn|etimedout|504/.test(m)) return 'timeout';
    return 'unknown';
  }

  // 可确定性自动重试的错误类型：临时忙 / 限流 / 超时，不是权限或参数问题
  function isTransientError(kind) {
    return kind === 'timeout' || kind === 'busy';
  }

  // 只读 / 查询类工具允许瞬时失败自动重试一次；写操作、屏幕控制、命令执行不盲目重试
  const RETRYABLE_TOOLS = new Set([
    'web_fetch', 'web_search', 'read_file', 'list_dir', 'search_files', 'grep_content',
    'project_analyze', 'agent_context', 'working_context', 'read_document',
  ]);
  function isRetryableTool(name) {
    return RETRYABLE_TOOLS.has(String(name || ''));
  }

  /* ------------------------------ 无新信息检测 ------------------------------ */

  // 工具结果签名：状态 + 长度 + 前 700 字符。相同签名视为「无新信息」
  function toolResultSignature(toolMsg) {
    return (
      String((toolMsg && toolMsg.status) || '') +
      '|' +
      String((toolMsg && toolMsg.content) || '').length +
      '|' +
      String((toolMsg && toolMsg.content) || '').slice(0, 700)
    );
  }

  /**
   * 无新信息连击判定。返回 { streak, pause }：
   * - 相同签名且结果为 done → streak +1；否则清零
   * - streak 达到 threshold（默认 3）→ pause = true，引擎据此暂停阶段
   */
  function noInfoStreak(runStats, toolMsg, threshold) {
    const th = Math.max(1, Number(threshold) || 3);
    const sig = toolResultSignature(toolMsg);
    const done = String((toolMsg && toolMsg.status) || '') === 'done';
    const streak = done && sig === runStats.lastResultSig ? (runStats.noInfoStreak || 0) + 1 : 0;
    runStats.lastResultSig = sig;
    runStats.noInfoStreak = streak;
    return { streak, pause: streak >= th };
  }

  /* ------------------------------ 文本判定（拒答 / 规划空话 / 征求确认） ------------------------------ */

  // 拒答 / 免责 / 能力不足话术：兜底落盘不能把这类回复当成正文写进文档
  const REFUSAL_RE = /(超出了?我的?能力范围|暂时无法|无法(为您|帮您|生成|提供|完成|回答)|抱歉(，|,|给您)?|对不起|建议您?尝试其他|不能(为您|帮您|生成|提供)|无法满足您的|感谢您的理解|抱歉给您带来|I can'?t|I cannot|unable to|I'?m sorry|cannot assist|out of my capability|not able to|sorry,? I)/i;
  function isRefusalText(text) {
    const t = String(text || '').trim();
    if (!t) return true;
    const structured = /^#{1,6}\s|^\s*[-*]\s|^\s*\d+\.\s/m.test(t);
    return REFUSAL_RE.test(t) && t.length < 160 && !structured;
  }

  // 征求确认 / 方案选择：模型在正文里问用户要不要动手、选哪个方案、体裁或素材是否合适
  const ASK_CONFIRM_RE = /(请确认|确认一下|最后确认|待您确认|待确认|请您同意|是否同意|是否符合您的预期|是否符合预期|您看是否|如果确认|确认后|可以开始吗|可以执行吗|是否可以|是否开始|是否执行|是否落盘|是否保存|是否生成|是否覆盖|是否删除|是否发送|是否提交|是否需要我|要不要我|是否需要先|是否先让我|请问您|您希望|您想|参考哪些|哪些文件|改哪个|面向谁|什么格式|哪种格式|哪种体裁|详细还是|还是|哪个|哪种|哪一种|文件名|标题用什么|是否需要使用|是否需要生成|是否需要我先)/;
  function isAskConfirm(text) {
    return ASK_CONFIRM_RE.test(String(text || ''));
  }

  // 规划性空话：只描述"我将先用 A 再用 B 最后写文档"，并反问确认，没有实质产出内容。
  // 这类回复不能当作可落盘的正文，也不该在执行类任务里被当成已完成。
  function isPlanText(text) {
    const t = String(text || '').trim();
    if (!t) return false;
    const askConfirm = isAskConfirm(t);
    const planNarration = /(我将首先|我会首先|接下来我将|首先我将|然后我将|最后我将|我计划|我的计划|计划如下|第一步|第二步|接下来我会|我准备先|我准备使用)/.test(t);
    const hasDeliverable = /^#{1,6}\s|^\s*[-*]\s|^\s*\d+\.\s/m.test(t) && t.length >= 120;
    // 征求确认是否动手/是否落盘：即便前面带了已做步骤的编号列表，也不算实质交付，不能被长文抵消
    if (askConfirm) return true;
    return planNarration && !hasDeliverable;
  }

  /* ------------------------------ 产物落盘判定 ------------------------------ */

  // 是否已成功落盘一份文档：既看本轮工具执行结果，也认已记录的产物路径，避免重复兜底。
  // 注意：占位/兜底生成的低质量文档不计入"已落盘"，以免同会话后续轮次被误挡。
  function documentArtifactSaved(conv, runStats) {
    const realOk = ((runStats && runStats.tools) || []).some((t) => t.name === 'create_document' && t.ok && !t.fallback);
    if (realOk) return true;
    return (((conv && conv._artifactPaths) || [])).some((p) => {
      if (typeof p === 'string') return true; // 兼容历史字符串路径
      return p && p.fallback !== true;
    });
  }

  /* ------------------------------ 上下文压缩阈值 ------------------------------ */

  // 按模型家族推断上下文窗口（以字符计；中文约 1 字/令牌，英文约 4 字符/令牌，取保守值）。
  // 阈值取窗口的一半，钳制在 [60000, 400000]：太小会在长任务里频繁摘要，太大有溢出风险。
  const MODEL_CTX_HINTS = [
    { re: /gemini/i, ctxChars: 500000 },
    { re: /gpt-5|gpt-4\.1|codex|o3|o4/i, ctxChars: 100000 },
    { re: /claude/i, ctxChars: 100000 },
    { re: /deepseek|qwen|glm|kimi|moonshot|doubao|ernie|hunyuan|spark|minimax|abab/i, ctxChars: 64000 },
  ];
  function compressThreshold(settingsValue, model, isAuto) {
    // 用户显式改过设置（≠ 默认 60000）→ 尊重用户值；等于默认值视为「自动」按模型窗口自适应
    const n = Number(settingsValue) || 0;
    if (!isAuto && n > 0 && n !== 60000) return Math.max(8000, Math.min(500000, n));
    const m = String(model || '').toLowerCase();
    const hint = MODEL_CTX_HINTS.find((h) => h.re.test(m));
    const ctxChars = hint ? hint.ctxChars : 64000; // 未知模型按 128k 窗口保守处理
    return Math.max(60000, Math.min(400000, Math.round(ctxChars * 0.5)));
  }

  return {
    classifyToolError,
    isTransientError,
    RETRYABLE_TOOLS,
    isRetryableTool,
    toolResultSignature,
    noInfoStreak,
    REFUSAL_RE,
    isRefusalText,
    ASK_CONFIRM_RE,
    isAskConfirm,
    isPlanText,
    documentArtifactSaved,
    compressThreshold,
    MODEL_CTX_HINTS,
  };
});
