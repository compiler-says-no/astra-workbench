/**
 * secrets.test.js — safeStorage 密钥加密链路测试
 * 纯逻辑（splitSecrets）单测 + 桌面桥接源码级集成断言（Electron IPC 无法在 CI 内真实运行）。
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const AstraStorage = require('../public/storage');

let passed = 0;
let failed = 0;
function ok(cond, name) {
  if (cond) {
    passed += 1;
    console.log('  ✓ ' + name);
  } else {
    failed += 1;
    console.log('  ✗ ' + name);
  }
}
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

/* ---------------- splitSecrets 纯函数 ---------------- */
{
  const profiles = [
    { id: 'a', apiKey: 'sk-plain-1' },
    { id: 'b', apiKey: AstraStorage.SECRET_SENTINEL },
    { id: 'c', apiKey: '' },
    { id: 'd' },
  ];
  const r = AstraStorage.splitSecrets(profiles, true);
  ok(r.writes.length === 1 && r.writes[0].key === 'a:apiKey' && r.writes[0].value === 'sk-plain-1', 'splitSecrets：只挑出明文密钥');
  ok(profiles[0].apiKey === AstraStorage.SECRET_SENTINEL, 'splitSecrets：明文原位换哨兵');
  ok(profiles[1].apiKey === AstraStorage.SECRET_SENTINEL, 'splitSecrets：已有哨兵不动');
  ok(r.changed === true, 'splitSecrets：changed 标记');

  const untouched = [{ id: 'x', apiKey: 'sk-keep' }];
  const r2 = AstraStorage.splitSecrets(untouched, false);
  ok(r2.writes.length === 0 && r2.changed === false && untouched[0].apiKey === 'sk-keep', 'splitSecrets：useSecrets=false 不做任何事');

  const r3 = AstraStorage.splitSecrets(null, true);
  ok(r3.writes.length === 0, 'splitSecrets：空入参不崩溃');
}

/* ---------------- 集成断言（源码级） ---------------- */
const mainJs = read('electron/main.js');
const preloadJs = read('electron/preload.js');
const appJs = read('public/app.js');

ok(/safeStorage\.isEncryptionAvailable\(\)/.test(mainJs) && /safeStorage\.encryptString/.test(mainJs) && /safeStorage\.decryptString/.test(mainJs), '主进程：safeStorage 加解密已接入');
ok(/secrets\.json/.test(mainJs) && /mode: 0o600/.test(mainJs), '主进程：secrets.json 落盘且权限 0600');
for (const ch of ['secrets:available', 'secrets:set', 'secrets:get', 'secrets:delete']) {
  ok(mainJs.includes(`'${ch}'`), `主进程：注册 ${ch}`);
}
ok(/secrets:\s*\{/.test(preloadJs) && preloadJs.includes("invoke('secrets:get'"), 'preload：暴露 secrets 桥接');
ok(appJs.includes('DESKTOP_SECRETS') && appJs.includes('initSecrets'), 'app.js：桌面密钥初始化接入');
ok(appJs.includes('persistProfileSecrets') && appJs.includes('restoreSecret'), 'app.js：保存时迁移 + 失败回填明文');
ok(appJs.includes('DESKTOP_SECRETS.delete(`${p.id}:apiKey`)'), 'app.js：删除档案时清理加密密钥');
// 哨兵回填：loadState 后 initSecrets 从加密存储取回真实密钥（仅内存）
ok(/p\.apiKey === SECRET_SENTINEL/.test(appJs), 'app.js：哨兵识别与回填路径存在');

console.log(`\nsecrets: ${passed} 项通过, ${failed} 项失败`);
process.exit(failed ? 1 : 0);
