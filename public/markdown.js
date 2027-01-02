/**
 * markdown.js — 聊天 Markdown 渲染模块（从 app.js 抽出）
 *
 * 职责：消息 markdown → HTML（标题/列表/引用/分隔线/行内样式/代码块 + 复制按钮）。
 * 依赖注入：esc（HTML 转义）、ico（图标）、T（i18n）。缓存键全局自增，
 * app.js 的复制按钮通过 takeCodeCache() 取回代码原文。
 *
 * 浏览器：window.AstraMarkdown；Node：module.exports（DOM 外单测）。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AstraMarkdown = api;
})(typeof self !== 'undefined' ? self : this, function () {
  let codeCache = {};
  let codeSeq = 0;

  function inlineMd(s) {
    return s
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/`([^`\n]+)`/g, '<code>$1</code>')
      .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  }

  function createMarkdown(deps) {
    const esc = deps.esc || ((s) => String(s || ''));
    const ico = deps.ico || (() => '');
    const T = deps.T || ((k) => ({ copyCode: '复制代码', copy: '复制' }[k] || k));

    function mdToHtml(src) {
      const blocks = [];
      let text = String(src || '').replace(/\r\n/g, '\n');
      text = text.replace(/```([\w+-]*)\n?([\s\S]*?)```/g, (m, lang, code) => {
        const clean = code.replace(/\n$/, '');
        const label = (lang || 'text').toLowerCase();
        const idx = blocks.length;
        const key = ++codeSeq;
        blocks.push(
          `<div class="code-block"><span class="code-lang">${esc(label)}</span><button type="button" class="code-copy" data-copy-code="${key}" title="${T('copyCode')}">${ico('copy')}<span class="cp-label">${T('copy')}</span></button><pre class="code"><code>${esc(clean)}</code></pre></div>`
        );
        codeCache[key] = clean;
        return `\n@@CB${idx}@@\n`;
      });
      text = esc(text);
      const lines = text.split('\n');
      let html = '';
      let para = [];
      let listType = null;

      const flushPara = () => {
        if (para.length) {
          html += `<p>${inlineMd(para.join('\n')).replace(/\n/g, '<br>')}</p>`;
          para = [];
        }
      };
      const closeList = () => {
        if (listType) {
          html += `</${listType}>`;
          listType = null;
        }
      };

      for (const line of lines) {
        const cb = line.match(/^@@CB(\d+)@@$/);
        if (cb) {
          flushPara();
          closeList();
          html += blocks[Number(cb[1])] || '';
          continue;
        }
        if (!line.trim()) {
          flushPara();
          closeList();
          continue;
        }
        const hm = line.match(/^(#{1,4})\s+(.*)$/);
        if (hm) {
          flushPara();
          closeList();
          const lv = Math.min(hm[1].length + 1, 5);
          html += `<h${lv}>${inlineMd(hm[2])}</h${lv}>`;
          continue;
        }
        const ul = line.match(/^\s*[-*•]\s+(.*)$/);
        const ol = line.match(/^\s*\d+[.)、]\s+(.*)$/);
        if (ul) {
          flushPara();
          if (listType !== 'ul') {
            closeList();
            html += '<ul>';
            listType = 'ul';
          }
          html += `<li>${inlineMd(ul[1])}</li>`;
          continue;
        }
        if (ol) {
          flushPara();
          if (listType !== 'ol') {
            closeList();
            html += '<ol>';
            listType = 'ol';
          }
          html += `<li>${inlineMd(ol[1])}</li>`;
          continue;
        }
        if (/^(-{3,}|\*{3,})$/.test(line.trim())) {
          flushPara();
          closeList();
          html += '<hr>';
          continue;
        }
        if (line.startsWith('&gt; ')) {
          flushPara();
          closeList();
          html += `<blockquote>${inlineMd(line.slice(5))}</blockquote>`;
          continue;
        }
        closeList();
        para.push(line);
      }
      flushPara();
      closeList();
      return html.replace(/@@CB(\d+)@@/g, (m, i) => blocks[Number(i)] || '');
    }

    return { mdToHtml, inlineMd };
  }

  return {
    createMarkdown,
    inlineMd,
    /** 复制按钮回填用：取走当前代码缓存（调用后重置） */
    takeCodeCache() {
      const c = codeCache;
      codeCache = {};
      return c;
    },
    getCodeCache: () => codeCache,
    resetCache() {
      codeCache = {};
      codeSeq = 0;
    },
  };
});
