/**
 * crash-log.test.js — 进程级异常兜底单测
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { install } = require('../src/crash-log');

let passed = 0;
let failed = 0;
function ok(cond, name) {
  if (cond) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    console.log(`  ✗ ${name}`);
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-crash-'));
const { logPath } = install(tmp, 'test');

// 触发两类异常（异步，让事件循环跑一轮）
process.emit('uncaughtException', new Error('boom-test-uncaught'));
Promise.reject(new Error('boom-test-rejection'));

setTimeout(() => {
  const content = fs.readFileSync(logPath, 'utf8');
  ok(fs.existsSync(logPath), 'crash.log 已创建');
  ok(content.includes('[test] uncaughtException') && content.includes('boom-test-uncaught'), 'uncaughtException 已记录（含 label 与堆栈）');
  ok(content.includes('[test] unhandledRejection') && content.includes('boom-test-rejection'), 'unhandledRejection 已记录');
  ok(/\[\d{4}-\d{2}-\d{2}T/.test(content), '带 ISO 时间戳');

  // 同一错误 60s 内限流：再次触发不新增记录
  const before = content.length;
  process.emit('uncaughtException', new Error('boom-test-uncaught'));
  setTimeout(() => {
    const after = fs.readFileSync(logPath, 'utf8');
    ok(after.length === before, '同一错误 60 秒内只记录一次');
    // 不同错误仍然记录
    process.emit('uncaughtException', new Error('boom-test-other'));
    setTimeout(() => {
      const final = fs.readFileSync(logPath, 'utf8');
      ok(final.includes('boom-test-other'), '不同错误正常记录');
      console.log(`\ncrash-log: ${passed} 项通过, ${failed} 项失败`);
      process.exit(failed ? 1 : 0);
    }, 30);
  }, 30);
}, 60);
