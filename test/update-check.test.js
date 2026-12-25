'use strict';

const assert = require('assert');
const { compareVersion, pickAsset } = require('../electron/update-check');

let passed = 0;
function ok(cond, name) { assert.ok(cond, name); passed += 1; console.log('✓', name); }

// 版本比对
ok(compareVersion('0.25.0', '0.24.0') > 0, '远端更新 → 判定有更新');
ok(compareVersion('0.24.0', '0.24.0') === 0, '版本相等');
ok(compareVersion('0.23.9', '0.24.0') < 0, '远端更旧 → 无更新');
ok(compareVersion('v0.25.1', '0.25.0') > 0, '带 v 前缀可正确比较');
ok(compareVersion('0.25', '0.25.0') === 0, '缺位补零相等');

// 附件挑选：mac arm64 / x64
const macAssets = [
  { name: 'Astra-Workbench-0.25.0-mac-arm64.dmg', browser_download_url: 'https://x/arm.dmg' },
  { name: 'Astra-Workbench-0.25.0-mac-x64.dmg', browser_download_url: 'https://x/x64.dmg' },
];
ok(pickAsset(macAssets, 'darwin', 'arm64') === 'https://x/arm.dmg', 'mac arm64 选 arm64 DMG');
ok(pickAsset(macAssets, 'darwin', 'x64') === 'https://x/x64.dmg', 'mac x64 选 x64 DMG');

// 附件挑选：win 优先安装包，回退便携包
const winAssets = [
  { name: 'Astra-Workbench-0.25.0-win-x64-portable.zip', browser_download_url: 'https://x/portable.zip' },
  { name: 'Astra-Workbench-0.25.0-win-x64-setup.exe', browser_download_url: 'https://x/setup.exe' },
];
ok(pickAsset(winAssets, 'win32', 'x64') === 'https://x/setup.exe', 'win 优先 setup.exe');
const portableOnly = [{ name: 'Astra-Workbench-0.25.0-win-x64-portable.zip', browser_download_url: 'https://x/portable.zip' }];
ok(pickAsset(portableOnly, 'win32', 'x64') === 'https://x/portable.zip', 'win 无安装包回退便携 zip');
ok(pickAsset([], 'linux', 'x64') === null, '未知平台返回 null');

console.log(`\n更新检查测试全部通过（${passed} 项）`);
