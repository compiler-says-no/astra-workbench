'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const IGNORE = new Set(['node_modules', '.git', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt', 'target', 'venv', '.venv', '__pycache__', '.idea', '.vscode', 'DerivedData', '.dart_tool', 'Library', 'Temp', 'obj', 'bin']);
const SOURCE_EXT = new Set(['.js', '.cjs', '.mjs', '.ts', '.tsx', '.jsx', '.py', '.java', '.kt', '.dart', '.go', '.rs', '.cs', '.cpp', '.cc', '.c', '.h', '.hpp', '.swift', '.rb', '.php', '.vue', '.svelte']);
const MANIFESTS = ['package.json', 'pyproject.toml', 'requirements.txt', 'requirements-dev.txt', 'Pipfile', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'pubspec.yaml', 'Cargo.toml', 'go.mod', 'composer.json', 'Gemfile'];
const ENTRY_RE = /^(server|index|main|app|manage|wsgi|asgi|cli|program|application|bootstrap|entry)(\.[a-z0-9]+)?$/i;
const README_RE = /^readme(\.[a-z0-9]+)?$/i;

function walk(root, limit) {
  const files = [];
  const dirs = [];
  const queue = [root];
  while (queue.length && files.length < limit) {
    const dir = queue.shift();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { continue; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name.startsWith('.') && ent.name !== '.github') continue;
      if (IGNORE.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      const rel = path.relative(root, full).replace(/\\/g, '/');
      if (ent.isDirectory()) {
        dirs.push(rel);
        if (queue.length < 120 && rel.split('/').length < 5) queue.push(full);
      } else if (ent.isFile()) {
        files.push(rel);
        if (files.length >= limit) break;
      }
    }
  }
  return { files, dirs };
}

function readBounded(root, rel, max) {
  try {
    const full = path.resolve(root, rel);
    if (full !== root && !full.startsWith(root + path.sep)) return '';
    const stat = fs.statSync(full);
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return '';
    const fd = fs.openSync(full, 'r');
    const buf = Buffer.alloc(Math.min(max || 16000, stat.size));
    fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    return buf.toString('utf8');
  } catch (_) { return ''; }
}

function parseManifest(root, rel) {
  const text = readBounded(root, rel, 100000);
  if (!text) return null;
  const base = path.basename(rel);
  const out = { file: rel, type: base, fields: {} };
  try {
    if (base === 'package.json') {
      const j = JSON.parse(text);
      out.type = 'Node.js / JavaScript';
      out.fields = { name: j.name, version: j.version, description: j.description, main: j.main, type: j.type, scripts: j.scripts || {}, dependencies: Object.keys(j.dependencies || {}), devDependencies: Object.keys(j.devDependencies || {}) };
    } else if (base === 'pubspec.yaml') {
      out.type = 'Flutter / Dart';
      out.fields = { name: (text.match(/^name:\s*(.+)$/m) || [])[1], description: (text.match(/^description:\s*(.+)$/m) || [])[1], dependencies: Array.from(text.matchAll(/^  ([a-zA-Z0-9_]+):\s*(?:\^?[\w.]+)?\s*$/gm)).map((m) => m[1]).slice(0, 60) };
    } else if (base === 'Cargo.toml') {
      out.type = 'Rust';
      out.fields = { name: (text.match(/^name\s*=\s*"([^"]+)"/m) || [])[1], dependencies: (text.match(/\[dependencies\]([\s\S]*?)(?:\n\[|$)/) || [,''])[1].split('\n').map((s) => s.split('=')[0].trim()).filter(Boolean).slice(0, 60) };
    } else if (base === 'go.mod') {
      out.type = 'Go';
      out.fields = { module: (text.match(/^module\s+(.+)$/m) || [])[1], go: (text.match(/^go\s+(.+)$/m) || [])[1], dependencies: Array.from(text.matchAll(/^\s+([\w.-]+\/[\w./-]+)\s+v/gm)).map((m) => m[1]).slice(0, 60) };
    } else if (base === 'pyproject.toml') {
      out.type = 'Python';
      out.fields = { name: (text.match(/^name\s*=\s*["']([^"']+)/m) || [])[1], dependencies: (text.match(/dependencies\s*=\s*\[([\s\S]*?)\]/) || [,''])[1].split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean).slice(0, 60) };
    } else if (base === 'requirements.txt' || base === 'requirements-dev.txt') {
      out.type = 'Python';
      out.fields = { dependencies: text.split(/\r?\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith('#')).slice(0, 80) };
    } else if (base === 'pom.xml') {
      out.type = 'Java / Maven';
      out.fields = { artifactId: (text.match(/<artifactId>([^<]+)<\/artifactId>/) || [])[1], dependencies: Array.from(text.matchAll(/<artifactId>([^<]+)<\/artifactId>/g)).map((m) => m[1]).slice(1, 60) };
    } else if (base.startsWith('build.gradle')) {
      out.type = 'Java / Kotlin / Gradle';
      out.fields = { plugins: Array.from(text.matchAll(/id\s*\(?['"]([^'"]+)/g)).map((m) => m[1]).slice(0, 20) };
    } else {
      out.fields = { preview: text.slice(0, 1500) };
    }
  } catch (err) { out.fields = { parseError: err.message }; }
  return out;
}

function importEdges(root, rel, text) {
  const ext = path.extname(rel);
  const edges = [];
  let patterns = [];
  if (['.js', '.cjs', '.mjs', '.ts', '.tsx', '.jsx', '.vue', '.svelte'].includes(ext)) patterns = [/(?:import\s+(?:[^'"]+\s+from\s+)?|require\s*\()\s*['"]([^'"]+)['"]/g, /import\s*\(\s*['"]([^'"]+)['"]/g];
  else if (ext === '.py') patterns = [/^\s*from\s+([\w.]+)\s+import/gm, /^\s*import\s+([\w.]+)/gm];
  else if (['.java', '.kt'].includes(ext)) patterns = [/^\s*import\s+([\w.]+)/gm];
  else if (ext === '.dart') patterns = [/^\s*import\s+['"]([^'"]+)['"]/gm];
  else if (ext === '.go') patterns = [/^\s*(?:[\w.]+\s+)?"([\w./-]+)"/gm];
  else if (ext === '.rs') patterns = [/^\s*(?:mod|use)\s+([\w:]+)/gm];
  else if (ext === '.cs') patterns = [/^\s*using\s+([\w.]+)/gm];
  for (const re of patterns) for (const m of text.matchAll(re)) edges.push({ from: rel, to: m[1] });
  return edges;
}

function gitInfo(root) {
  function run(args, max) {
    try {
      const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 5000, maxBuffer: max || 300000, windowsHide: true });
      return r.status === 0 ? String(r.stdout || '').trim() : '';
    } catch (_) { return ''; }
  }
  if (!fs.existsSync(path.join(root, '.git'))) return { present: false };
  const status = run(['status', '--short']);
  const diff = run(['diff', '--stat']);
  const staged = run(['diff', '--cached', '--stat']);
  const log = run(['log', '-5', '--pretty=format:%h %ad %s', '--date=short']);
  const branch = run(['branch', '--show-current']);
  const lines = status ? status.split(/\r?\n/) : [];
  return { present: true, branch, changedCount: lines.length, changes: lines.slice(0, 40), diffStat: diff.split(/\r?\n/).slice(-15), stagedStat: staged.split(/\r?\n/).slice(-15), recentCommits: log ? log.split(/\r?\n/) : [] };
}

function analyzeProject(root, opts) {
  const abs = path.resolve(root);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) return { error: '目录不存在或不是文件夹', code: 'PROJECT_NOT_FOUND' };
  const maxFiles = Math.min(Math.max(Number(opts && opts.maxFiles) || 700, 50), 2000);
  const scanned = walk(abs, maxFiles);
  const manifests = scanned.files.filter((f) => MANIFESTS.includes(path.basename(f))).slice(0, 18).map((f) => parseManifest(abs, f)).filter(Boolean);
  const sources = scanned.files.filter((f) => SOURCE_EXT.has(path.extname(f)));
  const entries = sources.filter((f) => ENTRY_RE.test(path.basename(f)) || /(^|\/)(main|lib)\/main\./.test(f)).slice(0, 40);
  const testFiles = scanned.files.filter((f) => /(^|\/)(__tests__|tests?|spec|integration)(\/|$)|\.(test|spec)\.[^.]+$|_test\.[^.]+$|Test\.java$/.test(f));
  const configFiles = scanned.files.filter((f) => /(^|\/)(Dockerfile|docker-compose[^/]*|Makefile|tsconfig[^/]*\.json|vite\.config\.[^/]+|electron-builder\.[^/]+|\.github\/workflows\/[^/]+|.*\.csproj|.*\.sln)$/.test(f)).slice(0, 50);
  const lang = {};
  for (const f of sources) { const e = path.extname(f); lang[e] = (lang[e] || 0) + 1; }
  const readSet = [...new Set([...entries, ...sources.filter((f) => f.split('/').length <= 2), ...configFiles.filter((f) => /\.(js|ts|json|ya?ml)$/.test(f))])].slice(0, 55);
  const edges = [];
  const entrySummaries = [];
  for (const f of readSet) {
    const text = readBounded(abs, f, 10000);
    if (!text) continue;
    edges.push(...importEdges(abs, f, text));
    if (entries.includes(f)) entrySummaries.push({ file: f, lines: text.split(/\r?\n/).length, imports: importEdges(abs, f, text).map((e) => e.to).slice(0, 15), exports: Array.from(text.matchAll(/exports\.([\w$]+)|export\s+(?:async\s+)?(?:function|class|const)\s+([\w$]+)/g)).map((m) => m[1] || m[2]).filter(Boolean).slice(0, 20) });
  }
  const topDirs = {};
  for (const f of sources) { const d = f.includes('/') ? f.split('/')[0] : '(root)'; topDirs[d] = (topDirs[d] || 0) + 1; }
  const modules = Object.entries(topDirs).sort((a, b) => b[1] - a[1]).slice(0, 20).map(([name, count]) => ({ name, sourceFiles: count, samples: sources.filter((f) => (f.includes('/') ? f.split('/')[0] : '(root)') === name).slice(0, 8) }));
  const readmes = scanned.files.filter((f) => README_RE.test(path.basename(f)) && f.split('/').length <= 2).slice(0, 3).map((f) => ({ file: f, excerpt: readBounded(abs, f, 12000) }));
  return { root: abs, scannedFiles: scanned.files.length, truncated: scanned.files.length >= maxFiles, manifests, languages: lang, entryPoints: entries, entrySummaries, modules, moduleRelations: edges.slice(0, 220), tests: testFiles.slice(0, 60), configs: configFiles, readmes, git: gitInfo(abs), evidence: { maxFiles, entryFilesRead: readSet.length, generatedAt: new Date().toISOString() } };
}

function projectMarkdown(report) {
  if (!report || report.error) return (report && report.error) || '项目分析失败';
  const lines = ['## 项目语义概览', '', `目录：${report.root}`, `扫描 ${report.scannedFiles} 个文件，读取 ${report.evidence.entryFilesRead} 个入口/配置文件。`, ''];
  if (report.manifests.length) {
    lines.push('### 技术栈与入口');
    for (const m of report.manifests) {
      const f = m.fields || {};
      lines.push(`- ${m.type}：${m.file}${f.name ? `（${f.name}${f.version ? '@' + f.version : ''}）` : ''}${f.description ? ' — ' + f.description : ''}`);
      if (f.main) lines.push(`  - 主入口：${f.main}`);
      if (f.scripts && Object.keys(f.scripts).length) lines.push(`  - 常用命令：${Object.keys(f.scripts).slice(0, 12).map((s) => '`' + s + '`').join('、')}`);
    }
  }
  lines.push('', '### 模块关系');
  for (const m of report.modules.slice(0, 12)) lines.push(`- ${m.name}：${m.sourceFiles} 个源码文件；代表文件 ${m.samples.slice(0, 4).join('、')}`);
  if (report.entrySummaries.length) {
    lines.push('', '### 启动与调用链');
    for (const e of report.entrySummaries.slice(0, 12)) lines.push(`- ${e.file}${e.imports.length ? ' → ' + e.imports.slice(0, 6).join('、') : ''}${e.exports.length ? '；导出 ' + e.exports.slice(0, 6).join('、') : ''}`);
  }
  lines.push('', '### 工程化与验证');
  lines.push(`- 测试文件：${report.tests.length} 个${report.tests.length ? '，如 ' + report.tests.slice(0, 5).join('、') : '，未发现测试目录'}`);
  if (report.configs.length) lines.push(`- 构建/CI：${report.configs.slice(0, 12).join('、')}`);
  const g = report.git || {};
  lines.push('', '### Git 当前状态');
  if (g.present) {
    lines.push(`- 分支 ${g.branch || '(detached)'}，工作区 ${g.changedCount || 0} 个变更。`);
    if (g.changes && g.changes.length) lines.push(...g.changes.slice(0, 12).map((s) => `- ${s}`));
    if (g.recentCommits && g.recentCommits.length) lines.push(`- 最近提交：${g.recentCommits.slice(0, 3).join('；')}`);
  } else lines.push('- 当前目录不是 Git 仓库。');
  if (report.readmes.length && report.readmes[0].excerpt) lines.push('', '### README 摘要证据', report.readmes[0].excerpt.slice(0, 1800));
  return lines.join('\n');
}

module.exports = { analyzeProject, projectMarkdown, walk, importEdges };
