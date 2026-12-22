'use strict';

// 性能指标与目标验收脚本（不需要桌面权限，直接验证 p50/p95/成功率与阈值判断）
const assert = require('assert');
const Perf = require('../public/perf-metrics');

const t = Perf.createTracker();
[120, 80, 160, 300, 40].forEach((ms) => Perf.record(t, 'screenshot', ms));
[4200, 3800, 5100].forEach((ms) => Perf.record(t, 'plan', ms));
Perf.record(t, 'observe', 120);
Perf.recordTask(t, true);
Perf.recordTask(t, true);
Perf.recordTask(t, false);

const s = Perf.summarize(t);
assert.strictEqual(s.types.screenshot.count, 5, 'screenshot count');
assert.strictEqual(s.types.screenshot.p50_ms, 120, 'screenshot p50');
assert.strictEqual(s.types.screenshot.p95_ms, 300, 'screenshot p95');
assert.strictEqual(s.types.task.success_rate, 67, 'success rate');
assert.strictEqual(Perf.pct([], 0.5), null, 'empty pct');

const evalRows = Perf.evaluateTargets(t);
const byKey = Object.fromEntries(evalRows.map((r) => [r.key, r]));
assert.strictEqual(byKey.screenshot.status, 'fail', 'screenshot 300ms > 200ms');
assert.strictEqual(byKey.plan.status, 'fail', 'plan 5.1s > 5s');
assert.strictEqual(byKey.observe.status, 'pass', 'observe 120ms pass');
assert.strictEqual(byKey.act.status, 'no-data', 'no act data');
assert.strictEqual(byKey.task.status, 'fail', 'success rate 67% < 85%');

// 空 tracker 不应报错
assert.strictEqual(Perf.evaluateTargets(Perf.createTracker()).every((r) => r.status === 'no-data'), true);
assert.strictEqual(Perf.formatValue(null, 'ms'), '—');
assert.strictEqual(Perf.formatValue(1500, 'ms'), '1.50s');
assert.strictEqual(Perf.formatValue(90, '%'), '90%');

console.log('✅ perf-bench: 性能指标汇总与目标验收 12 项通过');