'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { listTools, executeTool } = require('../src/tools');

let passed = 0;
function ok(cond, name) { assert.ok(cond, name); passed += 1; console.log('✓', name); }

(async () => {
  const names = listTools().map((t) => t.name);
  ok(names.includes('run_script'), '已注册 run_script');
  const risky = Object.fromEntries(listTools().map((t) => [t.name, t.risky]));
  ok(risky.run_script === true, 'run_script 为高风险工具');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-script-'));
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello');

  // 纯表达式返回
  const r1 = await executeTool('run_script', { script: 'return 1 + 1;' }, dir);
  ok(!r1.error && r1.script.return === 2, '脚本返回常量表达式');

  // 循环
  const r2 = await executeTool('run_script', { script: 'let s = 0; for (let i = 0; i < 5; i++) s += i; return s;' }, dir);
  ok(!r2.error && r2.script.return === 10, '脚本循环累加');

  // 脚本内调用工具
  const r3 = await executeTool('run_script', { script: "const r = await tool('list_dir', { path: '.' }); return r.error ? 'err' : 'ok';" }, dir);
  ok(!r3.error && r3.script.return === 'ok', '脚本内 tool() 可调用已注册工具');

  // 传入参数
  const r4 = await executeTool('run_script', { script: 'return args.multiplier * 2;', args: { multiplier: 7 } }, dir);
  ok(!r4.error && r4.script.return === 14, '脚本可读入 args 参数');

  // 日志收集
  const r5 = await executeTool('run_script', { script: 'log("step1"); log("step2"); return true;' }, dir);
  ok(!r5.error && Array.isArray(r5.script.logs) && r5.script.logs.length === 2, '脚本 log 被收集');

  // 编译失败
  const r6 = await executeTool('run_script', { script: 'return {' }, dir);
  ok(r6.error && /编译失败/.test(r6.error), '语法错误如实报错');

  // 运行异常
  const r7 = await executeTool('run_script', { script: 'throw new Error("boom");' }, dir);
  ok(r7.error && /boom/.test(r7.error), '运行异常被捕获并返回');

  // 嵌套编排工具被拒
  const r8 = await executeTool('run_script', { script: "const r = await tool('run_script', { script: 'return 1;' }); return r.error;" }, dir);
  ok(!r8.error && r8.script.return, '沙箱内嵌套 run_script 被拒绝');

  // 空脚本报错
  const r9 = await executeTool('run_script', { script: '   ' }, dir);
  ok(r9.error, '空脚本如实报错');

  // 前端静态断言
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'public/app.js'), 'utf8');
  ok(appJs.includes('run_script'), '前端提示词/清单含 run_script');
  ok(appJs.includes('resumeTraceAt') && appJs.includes('forkTraceAt') && appJs.includes('replayTraceTool'), '轨迹回放函数存在');

  console.log(`\n脚本沙箱测试全部通过（${passed} 项）`);
})().catch((e) => { console.error('✗', e.message || e); process.exit(1); });
