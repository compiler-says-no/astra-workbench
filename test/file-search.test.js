'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { listTools, executeTool } = require('../src/tools');

let passed = 0;
function ok(cond, name) { assert.ok(cond, name); passed += 1; console.log('✓', name); }

(async () => {
  // ---- 工具注册 ----
  const names = listTools().map((t) => t.name);
  ok(names.includes('search_files'), '已注册 search_files');
  ok(names.includes('grep_content'), '已注册 grep_content');
  const risky = Object.fromEntries(listTools().map((t) => [t.name, t.risky]));
  ok(risky.search_files === false && risky.grep_content === false, '检索工具为非高风险');

  // ---- 临时工作区 ----
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-search-'));
  fs.mkdirSync(path.join(ws, 'src', 'util'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'node_modules', 'dep'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'src', 'login.js'), 'function fetchData() { return 1; }\nconst token = "abc";\n');
  fs.writeFileSync(path.join(ws, 'src', 'util', 'report.md'), '# 报表\nfetchData 调用说明\n');
  fs.writeFileSync(path.join(ws, 'notes.txt'), 'plain note\n');
  fs.writeFileSync(path.join(ws, 'node_modules', 'dep', 'skip.js'), 'function fetchData() {}\n');
  fs.writeFileSync(path.join(ws, 'dist', 'skip.js'), 'function fetchData() {}\n');

  // 按文件名子串
  const byName = await executeTool('search_files', { pattern: 'login' }, ws);
  ok(!byName.error && byName.result.includes('login.js'), '子串匹配到 login.js');
  ok(!byName.result.includes('node_modules'), '跳过 node_modules');

  // 按 glob
  const byGlob = await executeTool('search_files', { pattern: '*.md' }, ws);
  ok(!byGlob.error && byGlob.result.includes('report.md'), 'glob *.md 命中 report.md');

  // 内容检索：普通文本
  const grep = await executeTool('grep_content', { pattern: 'fetchData' }, ws);
  ok(!grep.error && grep.result.includes('login.js:1:'), '内容检索命中 login.js 第 1 行');
  ok(!grep.result.includes('dist/skip.js'), '内容检索跳过 dist 构建目录');

  // 内容检索：glob 过滤 + 上下文
  const grepMd = await executeTool('grep_content', { pattern: 'fetchData', glob: '*.md', context: 1 }, ws);
  ok(!grepMd.error && grepMd.result.includes('report.md'), 'glob 过滤只扫 md');
  ok(grepMd.result.includes('# 报表'), '上下文行一并返回');

  // 大小写不敏感
  const grepCi = await executeTool('grep_content', { pattern: 'TOKEN', case_insensitive: true }, ws);
  ok(!grepCi.error && grepCi.result.includes('login.js:2:'), '忽略大小写命中 token 行');

  // 容错：非法正则按普通文本
  const grepBad = await executeTool('grep_content', { pattern: 'a+b*' }, ws);
  ok(!grepBad.error, '非法正则不报错，回退普通文本匹配');

  // 缺参数
  const noPattern = await executeTool('search_files', {}, ws);
  ok(noPattern.error, 'search_files 缺 pattern 如实报错');
  const noPattern2 = await executeTool('grep_content', {}, ws);
  ok(noPattern2.error, 'grep_content 缺 pattern 如实报错');

  // 无命中
  const miss = await executeTool('grep_content', { pattern: 'zzz_no_such_symbol' }, ws);
  ok(!miss.error && miss.result.includes('未在文本文件中匹配'), '无命中给出友好提示');

  console.log(`\n文件检索工具测试全部通过（${passed} 项）`);
})().catch((e) => { console.error('✗', e.message || e); process.exit(1); });
