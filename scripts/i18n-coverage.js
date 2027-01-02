#!/usr/bin/env node
/**
 * i18n-coverage.js — 硬编码中文覆盖率扫描
 *
 * 统计前端/服务端源码中的硬编码中文字符串，与 i18n.js 字典键数对比，
 * 输出分文件覆盖率报告。用途：量化「切英文界面会中英混杂」的现状，
 * 为逐步补齐或明确放弃全量 i18n 提供数据。
 *
 * 用法：node scripts/i18n-coverage.js [--strict]
 *   --strict  任一文件覆盖率 < 60% 时退出码 1（CI 可用；默认仅报告，不阻断）
 *
 * 判定口径：模板字符串/普通字符串里包含 ≥2 个连续汉字的片段视为「硬编码中文」，
 * 注释、data-i18n 键名、正则字面量中的中文不计入。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const TARGETS = ['public/app.js', 'public/skydive.js', 'public/onboard.js', 'public/i18n.js', 'src/tools.js', 'server.js', 'electron/main.js'];
const CJK_RE = /[\u4e00-\u9fff]{2,}/g; // 仅用于 match（全局标志）
const CJK_HAS = /[\u4e00-\u9fff]/; // 布尔判定用（非全局，无 lastIndex 残留）

// 匹配模板字符串 `${...中文...}` 的太复杂，退而求其次：逐行扫描，
// 去掉注释行、i18n 字典定义行、正则行
function scanFile(rel) {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) return { lines: 0, cjkLines: 0, samples: [] };
  const raw = fs.readFileSync(abs, 'utf8');
  const lines = raw.split('\n');
  let cjkLines = 0;
  const samples = [];
  let inDict = false; // i18n.js 的大字典对象区域整体跳过
  let inBlockComment = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (/\/\*/.test(trimmed)) inBlockComment = !/\*\//.test(trimmed.split('/\\*')[0] && trimmed);
    if (inBlockComment) continue;
    if (rel.endsWith('i18n.js')) {
      // 字典行：形如 `  keyName: '中文',`
      if (/^\s*[a-zA-Z_$][\w$]*\s*:/.test(trimmed) && !/`/.test(trimmed)) continue;
    }
    if (/^\s*(\/\/|\*|\/\*)/.test(trimmed)) continue; // 整行注释
    // 行尾注释里的中文（如 `const x = 1; // 软失败最多尝试次数`）不计入展示文案
    let codePart = trimmed.replace(/(^|[^:'"`])\/\/[^'"`]*$/, '$1');
    // 双语字典行（{ zh: '中文', en: '...' }）本身即 i18n 定义，不计入
    if (/zh\s*:\s*['"`]/.test(codePart) && /en\s*:\s*['"`]/.test(codePart)) continue;
    // 正则行：中文常用于匹配（如错误分类、意图识别、文件类型路由），不计入展示文案
    if (/^\(?\//.test(codePart) || /re\s*:\s*\//.test(codePart) || /new RegExp|\.test\(/.test(codePart)) {
      if (CJK_HAS.test(codePart)) continue;
    }
    const matches = codePart.match(CJK_RE) || [];
    if (!matches.length) continue;
    cjkLines += 1;
    if (samples.length < 3) samples.push(`L${i + 1}: ${codePart.slice(0, 80)}`);
  }
  return { lines: lines.length, cjkLines, samples };
}

function main() {
  const strict = process.argv.includes('--strict');
  // i18n 字典规模：统计 i18n.js 中 `key: '...'` 顶层条目数（近似）
  let dictKeys = 0;
  try {
    const dict = fs.readFileSync(path.join(ROOT, 'public/i18n.js'), 'utf8');
    dictKeys = (dict.match(/^\s{2,}[a-zA-Z_$][\w$]*\s*:\s*['"`]/gm) || []).length;
  } catch (_) { /* 无字典 */ }

  console.log('i18n 硬编码覆盖率扫描（硬编码中文行 / 该文件总行数，注释与正则不计）\n');
  const rows = [];
  let worst = null;
  for (const rel of TARGETS) {
    const r = scanFile(rel);
    const pct = r.lines ? Math.round(((r.lines - r.cjkLines) / r.lines) * 100) : 100;
    rows.push({ rel, ...r, pct });
    if (!worst || r.cjkLines > worst.cjkLines) worst = rows[rows.length - 1];
    console.log(`${rel.padEnd(20)} 总 ${String(r.lines).padStart(5)} 行  含中文 ${String(r.cjkLines).padStart(4)} 行  覆盖率 ${String(pct).padStart(3)}%`);
    for (const s of r.samples) console.log(`    ${s}`);
  }
  console.log(`\ni18n 字典条目数（近似）：${dictKeys}`);
  console.log(`重灾区：${worst ? `${worst.rel}（${worst.cjkLines} 行硬编码中文）` : '无'}`);
  console.log('结论：全量 i18n 需要抽词重构；建议按文件逐步迁移，本报告作为进度基线。\n');

  if (strict) {
    const bad = rows.filter((r) => r.pct < 60);
    if (bad.length) {
      console.error(`--strict：${bad.map((b) => b.rel).join(', ')} 覆盖率低于 60%`);
      process.exit(1);
    }
  }
}

main();
