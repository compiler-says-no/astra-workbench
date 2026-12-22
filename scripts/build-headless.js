#!/usr/bin/env node
'use strict';

/**
 * 构建 Astra 轻量 headless 分发版（无 Electron / 无 Chromium）。
 * 只包含：Node 服务 + 前端 + 全部 src/bridge 能力，用系统浏览器访问。
 * 适合服务器、CI、低配机器；零第三方依赖，Node >= 18 即可运行。
 *
 * 用法：node scripts/build-headless.js
 * 产物：dist/Astra-Workbench-<version>-headless.zip
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const pkg = require(path.join(ROOT, 'package.json'));
const DIST = path.join(ROOT, 'dist');
const OUT = path.join(DIST, `Astra-Workbench-${pkg.version}-headless`);
const ZIP = OUT + '.zip';

const INCLUDE_FILES = [
  'server.js', 'package.json', 'README.md',
  'start.command', 'start.bat',
];
const INCLUDE_DIRS = ['public', 'src', 'bridge', 'bin', 'scripts'];

function copyRecursive(src, dest) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const name of fs.readdirSync(src)) {
      // 跳过测试与缓存目录，保持发行包精简
      if (['node_modules', '__pycache__', '.git', 'test'].includes(name)) continue;
      copyRecursive(path.join(src, name), path.join(dest, name));
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

function main() {
  fs.mkdirSync(DIST, { recursive: true });
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.rmSync(ZIP, { force: true });
  fs.mkdirSync(OUT, { recursive: true });

  for (const f of INCLUDE_FILES) {
    const p = path.join(ROOT, f);
    if (fs.existsSync(p)) fs.copyFileSync(p, path.join(OUT, f));
  }
  for (const d of INCLUDE_DIRS) {
    const p = path.join(ROOT, d);
    if (fs.existsSync(p)) copyRecursive(p, path.join(OUT, d));
  }
  // 去掉 Electron 专属的 devDependencies / electron main 入口，避免误装
  const slimPkg = { ...pkg };
  delete slimPkg.main;
  delete slimPkg.devDependencies;
  delete slimPkg.scripts.electron;
  delete slimPkg.scripts['build:mac'];
  delete slimPkg.scripts['build:win'];
  delete slimPkg.scripts['build:all'];
  slimPkg.scripts['start:headless'] = 'node server.js';
  fs.writeFileSync(path.join(OUT, 'package.json'), JSON.stringify(slimPkg, null, 2) + '\n', 'utf8');

  // README 增加 headless 启动说明
  const readme = path.join(OUT, 'README.md');
  if (fs.existsSync(readme)) {
    fs.appendFileSync(readme, '\n\n---\n\n## 轻量 headless 分发版说明\n\n此包不含 Electron / Chromium，体积约数 MB。运行 `node server.js`（或双击 `start.command` / `start.bat`），然后用系统浏览器打开 `http://127.0.0.1:3210`。\n\n能力差异：无全局快捷键、无桌面叠加层与悬浮小图标，Skydive 全屏模式需在桌面版使用；其余终端、文件、文档、浏览器自动化、Astra Bridge、MCP 扩展均可用。\n', 'utf8');
  }

  try {
    execFileSync('zip', ['-r', '-q', ZIP, path.basename(OUT)], { cwd: DIST, stdio: 'inherit' });
  } catch (_) {
    execFileSync('powershell', ['-NoProfile', '-Command', `Compress-Archive -Path '${path.join(OUT, '*')}' -DestinationPath '${ZIP}' -Force`], { stdio: 'inherit' });
  }
  const mb = (fs.statSync(ZIP).size / 1024 / 1024).toFixed(2);
  console.log(`✅ headless 轻量版：${ZIP}（${mb} MB）`);
  console.log('   运行：解压后执行 node server.js，浏览器打开 http://127.0.0.1:3210');
}

main();
