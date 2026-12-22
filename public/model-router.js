(function (root, factory) { const api = factory(); if (typeof module === 'object' && module.exports) module.exports = api; root.AstraModelRouter = api; })(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  function capabilities(p) {
    const model = String(p && p.model || '').toLowerCase();
    const type = String(p && p.type || '').toLowerCase();
    const local = p && p.local === true;
    const textOnly = /(?:^|[-_])(?:embed|embedding|whisper|tts|rerank)/.test(model) || /nomic-embed|text-embedding/.test(model);
    const noTools = textOnly || /(?:deepseek-r1|qwq|o1-mini)/.test(model);
    const long = /gemini|claude|qwen|gpt-4|gpt-5|glm|kimi|deepseek|copilot/.test(model) || type === 'anthropic' || type === 'gemini';
    return { text: !textOnly, vision: Boolean(p && p.vision !== false && !textOnly && !local), tools: !noTools, code: !textOnly, longContext: long, local, cost: Number(p && p.priceIn || 0) + Number(p && p.priceOut || 0) };
  }
  function select(profiles, task, preferred) {
    const list = Array.isArray(profiles) ? profiles.filter((p) => p && p.id && p.model) : [];
    const t = task || {};
    const scored = list.map((p) => {
      const c = capabilities(p); let score = 0; const reasons = [];
      if (t.vision) { if (!c.vision) return { p, score: -10000, c }; score += 80; reasons.push('视觉'); }
      if (t.tools !== false && !c.tools) return { p, score: -10000, c };
      if (t.code && c.code) { score += 25; reasons.push('代码'); }
      if (t.longContext && c.longContext) { score += 30; reasons.push('长上下文'); }
      if (t.light && !c.local) score += 15;
      if (preferred && p.id === preferred.id) score += 20;
      if (p.apiKey) score += 12;
      if (!c.local) score += 8;
      if (t.lowCost && c.cost) score -= Math.min(c.cost, 20);
      return { p, score, c, reasons };
    }).sort((a, b) => b.score - a.score);
    return scored[0] || null;
  }
  function taskFromText(text, opts) { const s = String(text || ''); return Object.assign({ code: /代码|项目|仓库|函数|修复|构建|debug|code|repo/i.test(s), longContext: s.length > 12000 || /长文|整个项目|完整仓库|大量文件/i.test(s), tools: /文件|目录|命令|打开|执行|分析|读取|项目|桌面/i.test(s), light: s.length < 80 && !/代码|项目|分析|构建/i.test(s) }, opts || {}); }
  return { capabilities, select, taskFromText };
});
