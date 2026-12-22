'use strict';

/**
 * 浏览器读取层（对齐豆包 browser-operator 的专用读取约定）：
 *  - extract：文章/文档正文抽成 Markdown（标题/段落/列表/表格），带截断标记
 *  - readAll：批量卡片字段抽取（selector + text/href，limit 上限，返回序号与截断标记）
 *  - find：页面文本关键词命中（布尔 + 命中位置 + 上下文片段）
 *  - text：区域纯文本截断（可选选择器限定范围）
 *  - evaluate：通用只读 evaluate 兜底；静态黑名单拦截写操作/外联抓取/导航
 *
 * 页面内脚本由本模块生成字符串，经 screen.js 的 runInBrowserTab 注入前台浏览器；
 * 服务端只做结果规整与安全校验，不触碰页面内部生命周期。
 */

const MAX_CONTENT = 6000;
const MAX_READALL = 100;

/* iframe 遍历：DOCS=顶层文档+可访问的同源 iframe 文档；跨框架收集与合并 */
const PRELUDE = 'var DOCS=[document];try{Array.prototype.slice.call(document.querySelectorAll("iframe,frame")).forEach(function(f){try{var d=f.contentDocument;if(d&&d.body)DOCS.push(d);}catch(e){}});}catch(e){}';
const AGG_OPEN = 'var AGG={items:[],frames:0,count:0};for(var DI=0;DI<DOCS.length;DI++){(function(DOC,DI){AGG.frames++;';
const AGG_CLOSE = '})(DOCS[DI],DI);}';
const AGG_CLOSE_COUNT = '})(DOCS[DI],DI);}';

const EVAL_BLOCKLIST = [
  'fetch(', 'XMLHttpRequest', 'location.href=', 'location.assign', 'location.replace',
  'window.open', 'document.cookie', '.submit()', 'localStorage.setItem', 'sessionStorage.setItem',
  'navigator.clipboard.write',
];

function clip(str, max) {
  const s = String(str == null ? '' : str);
  return s.length > max ? s.slice(0, max) : s;
}

/* ------------------------------ 页面内脚本生成 ------------------------------ */

function extractScript(opts = {}) {
  const maxChars = Math.max(200, Math.min(20000, Number(opts.maxChars) || MAX_CONTENT));
  return [
    '(function(){',
    'var MAX=' + maxChars + ';',
    PRELUDE,
    "function tx(el){return (el.innerText||el.textContent||'').replace(/\\s+/g,' ').trim();}",
    AGG_OPEN,
    "var heads=Array.prototype.slice.call(DOC.querySelectorAll('h1,h2,h3')).slice(0,20);",
    "heads.forEach(function(h){var t=tx(h);if(t)AGG.items.push(Array(h.tagName==='H1'?2:h.tagName==='H2'?3:4).join('#')+' '+t);});",
    "var paras=Array.prototype.slice.call(DOC.querySelectorAll('p,article,li,blockquote')).slice(0,120);",
    "paras.forEach(function(p){var t=tx(p);if(t&&t.length>1)AGG.items.push(t);});",
    "var tables=Array.prototype.slice.call(DOC.querySelectorAll('table')).slice(0,5);",
    "tables.forEach(function(tb){Array.prototype.slice.call(tb.rows||[]).forEach(function(r){var cells=Array.prototype.slice.call(r.cells||[]).map(tx);if(cells.join('').trim())AGG.items.push('| '+cells.join(' | ')+' |');});});",
    AGG_CLOSE,
    "var md=AGG.items.join('\\n');var truncated=md.length>MAX;md=md.slice(0,MAX);",
    "return JSON.stringify({url:location.href,title:document.title||'',markdown:md,truncated:truncated,frames:AGG.frames});",
    '})();',
  ].join('');
}

function readAllScript(selector, fields = {}, limit = 30) {
  const sel = JSON.stringify(String(selector || 'a'));
  const f = Object.assign({ text: true }, fields || {});
  const lim = Math.max(1, Math.min(MAX_READALL, Number(limit) || 30));
  return [
    '(function(){',
    'var SEL=' + sel + ';var FIELDS=' + JSON.stringify(f) + ';var LIMIT=' + lim + ';',
    PRELUDE,
    AGG_OPEN,
    "var nodes=Array.prototype.slice.call(DOC.querySelectorAll(SEL)).slice(0,LIMIT-AGG.items.length);",
    "nodes.forEach(function(el,i){var fld={};",
    "if(FIELDS.text!==false)fld.text=(el.innerText||el.textContent||'').replace(/\\s+/g,' ').trim().slice(0,200);",
    "if(FIELDS.href){var inner=(typeof el.querySelector==='function')?el.querySelector('a[href]'):null;fld.href=el.getAttribute('href')||(inner&&inner.getAttribute?inner.getAttribute('href'):'');}",
    "AGG.items.push({index:AGG.items.length,fields:fld});});",
    AGG_CLOSE,
    "return JSON.stringify({elements:AGG.items,truncated:AGG.items.length>=LIMIT,url:location.href,frames:AGG.frames});",
    '})();',
  ].join('');
}

function findScript(keyword) {
  const q = JSON.stringify(String(keyword || ''));
  return [
    '(function(){',
    'var Q=' + q + ';var ql=Q.toLowerCase();',
    PRELUDE,
    AGG_OPEN,
    'var body=DOC.body?DOC.body.innerText:"";',
    'var idx=body.toLowerCase().indexOf(ql);',
    "if(idx>=0&&AGG.items.length<3){AGG.items.push({frame:DI,index:idx,snippet:body.slice(Math.max(0,idx-40),idx+80).replace(/\\s+/g,' ').trim()});}",
    'AGG.count+=(ql?body.toLowerCase().split(ql).length-1:0);',
    AGG_CLOSE_COUNT,
    "var first=AGG.items[0]||null;",
    "return JSON.stringify({matched:AGG.count>0,index:first?first.index:-1,frame:first?first.frame:0,snippet:first?first.snippet:'',count:AGG.count,url:location.href,frames:AGG.frames});",
    '})();',
  ].join('');
}

function textScript(selector, maxChars = 2000) {
  const sel = selector ? JSON.stringify(String(selector)) : 'null';
  const max = Math.max(100, Math.min(10000, Number(maxChars) || 2000));
  return [
    '(function(){',
    'var SEL=' + sel + ';var MAX=' + max + ';',
    PRELUDE,
    AGG_OPEN,
    'var el=SEL?DOC.querySelector(SEL):DOC.body;',
    "if(el){var t=(el.innerText||el.textContent||'').replace(/\\s+\\n/g,'\\n').trim();if(t)AGG.items.push({frame:DI,text:t});}",
    AGG_CLOSE,
    "var main=AGG.items[0]||null;var truncated=main?main.text.length>MAX:false;",
    "if(main&&main.text.length>MAX)main.text=main.text.slice(0,MAX);",
    "return JSON.stringify({found:!!main,frame:main?main.frame:0,text:main?main.text:'',truncated:truncated,url:location.href,frames:AGG.frames});",
    '})();',
  ].join('');
}

/* ------------------------------ 安全校验 ------------------------------ */

/** 只读 evaluate 静态闸门：命中写操作/外联/导航黑名单即拒绝。返回 {ok, reason} */
function guardEvaluate(source) {
  const code = String(source || '');
  if (!code.trim()) return { ok: false, reason: 'evaluate 源码为空' };
  if (code.length > 1500) return { ok: false, reason: 'evaluate 源码过长（限 1500 字符）' };
  const lower = code.toLowerCase();
  for (const bad of EVAL_BLOCKLIST) {
    if (lower.includes(bad.toLowerCase())) return { ok: false, reason: `只读 evaluate 禁止使用 ${bad}（写操作/外联/导航）` };
  }
  return { ok: true };
}

/** 通用只读 evaluate 脚本：强制 return，包一层 try/catch 回传错误 */
function evaluateScript(source) {
  return [
    '(function(){',
    'try{',
    'var __r=(function(){',
    'return (' + String(source || '') + ');',
    '})();',
    "return JSON.stringify({ok:true,value:__r===undefined?null:__r,url:location.href});",
    '}catch(e){return JSON.stringify({ok:false,error:String(e&&e.message||e),url:location.href});}',
    '})();',
  ].join('');
}

/* ------------------------------ 结果规整 ------------------------------ */

function parseBrowserJson(out) {
  const s = String(out || '').trim();
  if (!s || s === '__NONE__') return { error: '前台浏览器没有可读取的标签页', fallback: true };
  if (s.startsWith('ERROR:')) return { error: s.slice(6).trim().slice(0, 180), fallback: true };
  try { return { json: JSON.parse(s) }; } catch (_) { return { error: '浏览器返回不可解析：' + s.slice(0, 160), fallback: true }; }
}

module.exports = {
  extractScript, readAllScript, findScript, textScript,
  guardEvaluate, evaluateScript, parseBrowserJson,
  MAX_CONTENT, MAX_READALL,
};
